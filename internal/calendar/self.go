package calendar

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-ical"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// SelfMatchOptions controls how an event's ORGANIZER and received-invitation
// status affect self-attendee classification.
type SelfMatchOptions struct {
	// ReceivedInvitation is true when the event has a local received-invitation
	// record (calendar_event_invitations).
	ReceivedInvitation bool
	// AllowOrganizerFallback permits matching the event's ORGANIZER as self
	// only when the Workspace has no known self addresses (e.g. a zero-SMTP
	// local writable Calendar). Must remain false for read-only/subscribed
	// Calendars, synced Calendars, and MCP safety checks so external organizers
	// on shared or username-labeled calendars are never misclassified as self.
	AllowOrganizerFallback bool
}

// selfAddressKey normalizes an email address for case-insensitive self
// matching across ORGANIZER, Workspace Sending Identities, and synced Calendar
// account emails.
func selfAddressKey(address string) string {
	return strings.ToLower(strings.TrimSpace(address))
}

// workspaceSelfAddressesTx resolves the Workspace's known self email addresses
// (Workspace Sending Identities and synced Calendar account emails) via the
// injected SelfAddressResolver.
func (s *Service) workspaceSelfAddressesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (map[string]bool, error) {
	if s == nil || s.selfResolver == nil {
		return nil, nil
	}
	addrs, err := s.selfResolver.SelfAddressesTx(ctx, q, workspaceID)
	if err != nil {
		return nil, err
	}
	return NormalizeSelfAddresses(addrs), nil
}

// eventSelfContextTx returns the normalized self-address set for one event
// (Workspace Sending Identities, synced Calendar account emails, and any
// locally received invitation attendee address) along with matching options
// derived from the event's Calendar and received-invitation status.
func (s *Service) eventSelfContextTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, eventID string) (map[string]bool, SelfMatchOptions, error) {
	base, err := s.workspaceSelfAddressesTx(ctx, q, workspaceID)
	if err != nil {
		return nil, SelfMatchOptions{}, err
	}
	isLocalWritable := false
	if calendarID != "" {
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{
			WorkspaceID: workspaceID,
			ID:          calendarID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, SelfMatchOptions{}, err
		}
		if err == nil {
			isLocalWritable = !cal.ReadOnly && !cal.SyncConnectionID.Valid
		}
	}
	var received bool
	if eventID != "" {
		invited, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{
			WorkspaceID: workspaceID,
			EventID:     eventID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, SelfMatchOptions{}, err
		}
		if err == nil {
			received = true
			base = mergeSelfAddresses(base, invited.AttendeeAddress)
		}
	}
	return base, SelfMatchOptions{
		ReceivedInvitation:     received,
		AllowOrganizerFallback: isLocalWritable && !received && len(base) == 0,
	}, nil
}

// HydrateEventGuestsTx populates server-computed AttendeeStatuses (including
// is_self) and HasGuests on detail for row at recurrenceID inside the caller's
// database transaction.
func (s *Service) HydrateEventGuestsTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, recurrenceID string, detail *EventDetail) error {
	if !containsFoldASCII(row.Ical, "ATTENDEE") {
		detail.AttendeeStatuses = nil
		detail.HasGuests = false
		return nil
	}
	selfAddrs, opts, err := s.eventSelfContextTx(ctx, q, row.WorkspaceID, row.CalendarID, row.ID)
	if err != nil {
		return err
	}
	detail.AttendeeStatuses = AttendeeStatusesWithSelfForOccurrence(row.Ical, recurrenceID, selfAddrs, opts)
	detail.HasGuests = HasGuestsForOccurrenceWithSelf(row.Ical, recurrenceID, selfAddrs, opts)
	return nil
}

// HydrateEventDetailTx builds an EventDetail for row with server-computed
// AttendeeStatuses (including is_self) and HasGuests inside the caller's
// transaction.
func (s *Service) HydrateEventDetailTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent, recurrenceID string) (EventDetail, error) {
	detail := EventDetail{Row: row}
	if err := s.HydrateEventGuestsTx(ctx, q, row, recurrenceID, &detail); err != nil {
		return EventDetail{}, err
	}
	return detail, nil
}

type rangeHasGuests struct {
	at        time.Time
	hasGuests bool
}

func newOccurrenceHasGuestsLookup(raw string, workspaceSelf map[string]bool, opts SelfMatchOptions) func(recurrenceID string) bool {
	if !containsFoldASCII(raw, "ATTENDEE") {
		return nil
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return nil
	}
	events := cal.Events()
	if len(events) == 0 {
		return nil
	}
	profile := buildSelfProfile(cal, workspaceSelf, opts)
	var master *ical.Component
	overrideCount := 0
	var maxWall time.Time
	for _, event := range events {
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil {
			if master == nil {
				master = event.Component
			}
			continue
		}
		overrideCount++
		if wall, err := recurrenceWall(rid); err == nil && wall.After(maxWall) {
			maxWall = wall
		}
	}
	fallback := master
	if fallback == nil {
		fallback = events[0].Component
	}
	masterHas := componentHasExternalGuest(master, profile)
	emptyIDHas := componentHasExternalGuest(fallback, profile)
	if overrideCount == 0 {
		if !emptyIDHas {
			return nil
		}
		return func(string) bool { return true }
	}
	clocks := newOccurrenceClocks(cal, maxWall.AddDate(0, 0, 2))
	exact := make(map[string]bool, overrideCount)
	var ranges []rangeHasGuests
	for _, event := range events {
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil {
			continue
		}
		has := componentHasExternalGuest(event.Component, profile)
		if value, _, err := projectDateTime(rid); err == nil {
			exact[utcInstant(value)] = has
		}
		if oid, err := clocks.parse(rid); err == nil {
			exact[oid.key()] = has
			if strings.EqualFold(rid.Params.Get("RANGE"), "THISANDFUTURE") {
				ranges = append(ranges, rangeHasGuests{at: oid.at, hasGuests: has})
			}
		}
	}
	slices.SortFunc(ranges, func(a, b rangeHasGuests) int { return a.at.Compare(b.at) })
	return func(recurrenceID string) bool {
		recurrenceID = strings.TrimSpace(recurrenceID)
		if recurrenceID == "" {
			return emptyIDHas
		}
		want := utcInstant(recurrenceID)
		if has, ok := exact[want]; ok {
			return has
		}
		if len(ranges) > 0 {
			if through, err := recurrenceKeyTime(want); err == nil {
				i, _ := slices.BinarySearchFunc(ranges, through, func(r rangeHasGuests, at time.Time) int {
					return r.at.Compare(at)
				})
				if i > 0 {
					return ranges[i-1].hasGuests
				}
			}
		}
		return masterHas
	}
}

// NormalizeSelfAddresses turns a list of candidate email addresses into a
// lowercased lookup set suitable for self-matching helpers. Non-email labels
// and empty strings are ignored.
func NormalizeSelfAddresses(addresses []string) map[string]bool {
	if len(addresses) == 0 {
		return nil
	}
	set := make(map[string]bool, len(addresses))
	for _, raw := range addresses {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || !ValidAttendee(trimmed) {
			continue
		}
		set[selfAddressKey(trimmed)] = true
	}
	if len(set) == 0 {
		return nil
	}
	return set
}

// mergeSelfAddresses returns a new set combining base with any valid extra
// email addresses without mutating base.
func mergeSelfAddresses(base map[string]bool, extras ...string) map[string]bool {
	var validExtras []string
	for _, raw := range extras {
		trimmed := strings.TrimSpace(raw)
		if trimmed != "" && ValidAttendee(trimmed) {
			key := selfAddressKey(trimmed)
			if !base[key] {
				validExtras = append(validExtras, key)
			}
		}
	}
	if len(validExtras) == 0 {
		return base
	}
	out := make(map[string]bool, len(base)+len(validExtras))
	for k, v := range base {
		if v {
			out[k] = true
		}
	}
	for _, key := range validExtras {
		out[key] = true
	}
	return out
}

type selfProfile struct {
	workspaceSelf          map[string]bool
	allowOrganizerFallback bool
	masterOrganizer        string
}

func componentOrganizer(comp *ical.Component) string {
	if comp == nil {
		return ""
	}
	prop := comp.Props.Get(ical.PropOrganizer)
	if prop == nil {
		return ""
	}
	address, ok := attendeeEmail(prop.Value)
	if !ok {
		return ""
	}
	return address
}

func buildSelfProfile(cal *ical.Calendar, workspaceSelf map[string]bool, opts SelfMatchOptions) selfProfile {
	p := selfProfile{
		workspaceSelf:          workspaceSelf,
		allowOrganizerFallback: opts.AllowOrganizerFallback && !opts.ReceivedInvitation && len(workspaceSelf) == 0,
	}
	if cal == nil {
		return p
	}
	var firstOrg string
	for _, event := range cal.Events() {
		if org := selfAddressKey(componentOrganizer(event.Component)); org != "" {
			if firstOrg == "" {
				firstOrg = org
			}
			if event.Props.Get(ical.PropRecurrenceID) == nil && p.masterOrganizer == "" {
				p.masterOrganizer = org
			}
		}
	}
	if p.masterOrganizer == "" {
		p.masterOrganizer = firstOrg
	}
	return p
}

func (p selfProfile) isSelfForComponent(comp *ical.Component, email string) bool {
	key := selfAddressKey(email)
	if key == "" {
		return false
	}
	if p.workspaceSelf[key] {
		return true
	}
	if !p.allowOrganizerFallback {
		return false
	}
	org := selfAddressKey(componentOrganizer(comp))
	if org == "" {
		org = p.masterOrganizer
	}
	return org != "" && key == org
}

func componentHasExternalGuest(comp *ical.Component, profile selfProfile) bool {
	if comp == nil {
		return false
	}
	for _, prop := range comp.Props.Values(ical.PropAttendee) {
		email, ok := attendeeEmail(prop.Value)
		if !ok {
			continue
		}
		if !profile.isSelfForComponent(comp, email) {
			return true
		}
	}
	return false
}

func calHasExternalGuest(cal *ical.Calendar, profile selfProfile) bool {
	if cal == nil {
		return false
	}
	for _, event := range cal.Events() {
		if componentHasExternalGuest(event.Component, profile) {
			return true
		}
	}
	return false
}

// AttendeeStatusesWithSelfForOccurrence returns every attendee's identity,
// role, participation status, and server-computed is_self flag for the named
// occurrence (or series master when recurrenceID is empty).
func AttendeeStatusesWithSelfForOccurrence(raw, recurrenceID string, workspaceSelf map[string]bool, opts SelfMatchOptions) []AttendeeStatus {
	if !containsFoldASCII(raw, "ATTENDEE") {
		return nil
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return nil
	}
	comp := componentForOccurrence(cal, recurrenceID)
	profile := buildSelfProfile(cal, workspaceSelf, opts)
	return componentAttendeeStatusesWithSelf(comp, profile)
}

// HasGuestsWithSelf reports whether any VEVENT in raw lists at least one
// external attendee.
func HasGuestsWithSelf(raw string, workspaceSelf map[string]bool, opts SelfMatchOptions) bool {
	return HasGuestsForOccurrenceWithSelf(raw, "", workspaceSelf, opts)
}

// HasGuestsForOccurrenceWithSelf reports whether the named occurrence (or any
// VEVENT in the calendar object when recurrenceID is empty) has at least one
// attendee other than self.
func HasGuestsForOccurrenceWithSelf(raw, recurrenceID string, workspaceSelf map[string]bool, opts SelfMatchOptions) bool {
	if !containsFoldASCII(raw, "ATTENDEE") {
		return false
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return false
	}
	profile := buildSelfProfile(cal, workspaceSelf, opts)
	if strings.TrimSpace(recurrenceID) == "" {
		return calHasExternalGuest(cal, profile)
	}
	return componentHasExternalGuest(componentForOccurrence(cal, recurrenceID), profile)
}

// CalendarHasExternalParticipants reports whether any VEVENT in raw involves
// another person for MCP safety enforcement. Unlike display helpers, MCP never
// trusts an unknown ORGANIZER as self: only addresses explicitly known to belong
// to the Workspace (Sending Identities, synced Calendar account emails, or
// received-invitation address) are treated as self. Any non-self ATTENDEE, any
// received invitation, any event with ATTENDEEs and a non-self ORGANIZER, or
// any unparseable non-empty payload fails closed.
func CalendarHasExternalParticipants(raw string, workspaceSelf map[string]bool, receivedInvitation bool) (bool, error) {
	if strings.TrimSpace(raw) == "" {
		return false, nil
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return false, err
	}
	if receivedInvitation {
		return true, nil
	}
	hasAnyAttendee := false
	for _, event := range cal.Events() {
		for _, prop := range event.Props.Values(ical.PropAttendee) {
			email, ok := attendeeEmail(prop.Value)
			if !ok {
				// Non-mailto or malformed ATTENDEE fails closed for MCP.
				return true, nil
			}
			hasAnyAttendee = true
			if !workspaceSelf[selfAddressKey(email)] {
				return true, nil
			}
		}
	}
	if hasAnyAttendee {
		for _, event := range cal.Events() {
			if org := selfAddressKey(componentOrganizer(event.Component)); org != "" && !workspaceSelf[org] {
				return true, nil
			}
		}
	}
	return false, nil
}
