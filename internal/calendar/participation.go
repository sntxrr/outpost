package calendar

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

// Participation statuses an account can give an event invitation.
const (
	ParticipationAccepted    = "accepted"
	ParticipationTentative   = "tentative"
	ParticipationDeclined    = "declined"
	ParticipationNeedsAction = "needs_action"
)

var participationStatus = map[string]string{
	ParticipationAccepted:    "ACCEPTED",
	ParticipationTentative:   "TENTATIVE",
	ParticipationDeclined:    "DECLINED",
	ParticipationNeedsAction: "NEEDS-ACTION",
}

// AttendeeStatus is one attendee's identity, role and participation status for
// an event or a single occurrence.
type AttendeeStatus struct {
	Email  string `json:"email"`
	Name   string `json:"name,omitempty"`
	Role   string `json:"role,omitempty" enum:"required,optional,chair,non_participant"`
	Status string `json:"status" enum:"accepted,tentative,declined,needs_action"`
	IsSelf bool   `json:"is_self" required:"false" doc:"Whether this attendee matches the User (case-insensitively across ORGANIZER, Workspace Sending Identities, and synced Calendar account emails)."`
}

// ErrNotInvited means the account is not among the event's attendees.
var ErrNotInvited = errors.New("this Calendar's account is not invited to the event")

// Participation is the response the attendee with this address gave the
// event, or "" when the address is not an attendee. A missing PARTSTAT
// means the invitation has no response yet.
func Participation(raw, address string) string {
	return ParticipationForOccurrence(raw, address, "")
}

// ParticipationForOccurrence is the response the attendee with this address
// gave for the named occurrence, reading a matching RECURRENCE-ID override
// first and falling back to the series master. Empty recurrenceID reads the
// master.
func ParticipationForOccurrence(raw, address, recurrenceID string) string {
	if address == "" {
		return ""
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return ""
	}
	return componentParticipation(componentForOccurrence(cal, recurrenceID), address)
}

type rangeParticipation struct {
	at     time.Time
	status string
}

func newParticipationLookup(raw, address string) func(recurrenceID string) string {
	if address == "" || !containsFoldASCII(raw, "ATTENDEE") {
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
	masterStatus := ""
	if master != nil {
		masterStatus = componentParticipation(master, address)
	}
	emptyIDStatus := componentParticipation(fallback, address)
	if overrideCount == 0 {
		if emptyIDStatus == "" {
			return nil
		}
		return func(string) string { return emptyIDStatus }
	}
	clocks := newOccurrenceClocks(cal, maxWall.AddDate(0, 0, 2))
	exactStatuses := make(map[string]string, overrideCount)
	var rangeStatuses []rangeParticipation
	for _, event := range events {
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil {
			continue
		}
		status := componentParticipation(event.Component, address)
		if value, _, err := projectDateTime(rid); err == nil {
			exactStatuses[utcInstant(value)] = status
		}
		if oid, err := clocks.parse(rid); err == nil {
			exactStatuses[oid.key()] = status
			if strings.EqualFold(rid.Params.Get("RANGE"), "THISANDFUTURE") {
				rangeStatuses = append(rangeStatuses, rangeParticipation{at: oid.at, status: status})
			}
		}
	}
	slices.SortFunc(rangeStatuses, func(a, b rangeParticipation) int { return a.at.Compare(b.at) })
	return func(recurrenceID string) string {
		recurrenceID = strings.TrimSpace(recurrenceID)
		if recurrenceID == "" {
			return emptyIDStatus
		}
		want := utcInstant(recurrenceID)
		if status, ok := exactStatuses[want]; ok {
			return status
		}
		if len(rangeStatuses) > 0 {
			if through, err := recurrenceKeyTime(want); err == nil {
				i, _ := slices.BinarySearchFunc(rangeStatuses, through, func(r rangeParticipation, at time.Time) int {
					return r.at.Compare(at)
				})
				if i > 0 {
					return rangeStatuses[i-1].status
				}
			}
		}
		return masterStatus
	}
}

func containsFoldASCII(s, upperSub string) bool {
	n := len(upperSub)
	if n == 0 {
		return true
	}
	if len(s) < n {
		return false
	}
	first := upperSub[0]
	firstLower := first + ('a' - 'A')
	for i := 0; i <= len(s)-n; i++ {
		if s[i] != first && s[i] != firstLower {
			continue
		}
		match := true
		for j := 1; j < n; j++ {
			c := s[i+j]
			if c >= 'a' && c <= 'z' {
				c -= 'a' - 'A'
			}
			if c != upperSub[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

// AttendeeStatusesForOccurrence returns every attendee's email, display name,
// role, participation status, and organizer-derived is_self flag for the named
// occurrence, reading a matching RECURRENCE-ID override first and falling back
// to the series master.
func AttendeeStatusesForOccurrence(raw, recurrenceID string) []AttendeeStatus {
	return AttendeeStatusesWithSelfForOccurrence(raw, recurrenceID, nil, false)
}

func componentForOccurrence(cal *ical.Calendar, recurrenceID string) *ical.Component {
	events := cal.Events()
	if len(events) == 0 {
		return nil
	}
	var master *ical.Component
	for _, event := range events {
		if event.Props.Get(ical.PropRecurrenceID) == nil {
			master = event.Component
			break
		}
	}
	fallback := master
	if fallback == nil {
		fallback = events[0].Component
	}
	recurrenceID = strings.TrimSpace(recurrenceID)
	if recurrenceID == "" {
		return fallback
	}
	want := utcInstant(recurrenceID)
	through, parseErr := recurrenceKeyTime(want)
	var clocks occurrenceClocks
	if parseErr == nil {
		clocks = newOccurrenceClocks(cal, through.AddDate(0, 0, 2))
	}
	var rangeOverrides []overrideOccurrence
	for _, event := range events {
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil {
			continue
		}
		if sameRecurrenceID(rid, want) {
			return event.Component
		}
		if parseErr == nil {
			if oid, err := clocks.parse(rid); err == nil {
				if oid.key() == want {
					return event.Component
				}
				if strings.EqualFold(rid.Params.Get("RANGE"), "THISANDFUTURE") {
					rangeOverrides = append(rangeOverrides, overrideOccurrence{event: event, id: oid})
				}
			}
		}
	}
	if len(rangeOverrides) > 0 && parseErr == nil {
		slices.SortFunc(rangeOverrides, func(a, b overrideOccurrence) int { return a.id.at.Compare(b.id.at) })
		target := occurrenceDate{at: through, wall: through}
		if r, ok := latestRange(rangeOverrides, target); ok {
			return r.event.Component
		}
	}
	return master
}

func componentParticipation(comp *ical.Component, address string) string {
	if comp == nil || address == "" {
		return ""
	}
	key := AttendeeKey(address)
	for _, prop := range comp.Props.Values(ical.PropAttendee) {
		email, ok := attendeeEmail(prop.Value)
		if !ok || AttendeeKey(email) != key {
			continue
		}
		return propParticipation(prop)
	}
	return ""
}

func propParticipation(prop ical.Prop) string {
	status := strings.ToUpper(prop.Params.Get(ical.ParamParticipationStatus))
	for name, value := range participationStatus {
		if value == status {
			return name
		}
	}
	return ParticipationNeedsAction
}

func attendeeRole(role string) string {
	switch strings.ToUpper(strings.TrimSpace(role)) {
	case "OPT-PARTICIPANT":
		return "optional"
	case "CHAIR":
		return "chair"
	case "NON-PARTICIPANT":
		return "non_participant"
	default:
		return "required"
	}
}

func componentAttendeeStatusesWithSelf(comp *ical.Component, profile selfProfile) []AttendeeStatus {
	if comp == nil {
		return nil
	}
	props := comp.Props.Values(ical.PropAttendee)
	if len(props) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(props))
	out := make([]AttendeeStatus, 0, len(props))
	for _, prop := range props {
		email, ok := attendeeEmail(prop.Value)
		if !ok {
			continue
		}
		key := AttendeeKey(email)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, AttendeeStatus{
			Email:  email,
			Name:   prop.Params.Get(ical.ParamCommonName),
			Role:   attendeeRole(prop.Params.Get(ical.ParamRole)),
			Status: propParticipation(prop),
			IsSelf: profile.isSelfForComponent(comp, email),
		})
	}
	return out
}

// anyVEventParticipation reports the participation status of address on any
// VEVENT in raw (master or override), or "" when address is not invited on
// any VEVENT.
func anyVEventParticipation(raw, address string) string {
	if address == "" {
		return ""
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return ""
	}
	for _, event := range cal.Events() {
		if status := componentParticipation(event.Component, address); status != "" {
			return status
		}
	}
	return ""
}

// allVEventsHaveParticipation reports whether every VEVENT in raw that invites
// address already records status for that attendee.
func allVEventsHaveParticipation(raw, address, status string) bool {
	if address == "" || status == "" {
		return false
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return false
	}
	found := false
	for _, event := range cal.Events() {
		got := componentParticipation(event.Component, address)
		if got == "" {
			continue
		}
		found = true
		if got != status {
			return false
		}
	}
	return found
}

// Respond records the attendee's response on every VEVENT of the object, so
// the answer covers the whole series. Every other line is kept as it was.
func Respond(raw, address, status string) (Payload, error) {
	partstat, ok := participationStatus[status]
	if !ok || status == ParticipationNeedsAction {
		return Payload{}, errors.New("choose accepted, tentative or declined")
	}
	if Participation(raw, address) == "" {
		return Payload{}, ErrNotInvited
	}
	key := AttendeeKey(address)
	edited := rewriteEventLines(raw, false, func(out *strings.Builder, line, name string, delimiter int) bool {
		if name != ical.PropAttendee {
			return false
		}
		email, ok := attendeeEmail(line[delimiter+1:])
		if !ok || AttendeeKey(email) != key {
			return false
		}
		header := withoutParam(line[:delimiter], ical.ParamParticipationStatus)
		writeContentLine(out, header+";"+ical.ParamParticipationStatus+"="+partstat+line[delimiter:])
		return true
	})
	return Inspect(edited)
}

// RespondOccurrence records the attendee's response on a single occurrence of a
// recurring event. When no detached RECURRENCE-ID override exists for that
// occurrence, it materializes one from the effective event and sets PARTSTAT
// only on that override VEVENT, leaving the series master and other overrides
// unchanged.
func RespondOccurrence(raw, address, recurrenceID, status string) (Payload, error) {
	return respondOccurrence(context.Background(), raw, address, recurrenceID, status)
}

func respondOccurrence(ctx context.Context, raw, address, recurrenceID, status string) (Payload, error) {
	partstat, ok := participationStatus[status]
	if !ok || status == ParticipationNeedsAction {
		return Payload{}, errors.New("choose accepted, tentative or declined")
	}
	key := utcInstant(strings.TrimSpace(recurrenceID))
	s, err := readSeriesSelection(ctx, raw, key)
	if err != nil {
		return Payload{}, err
	}
	source := s.master
	if s.effective != nil {
		source = *s.effective
	}
	if componentParticipation(source.event.Component, address) == "" {
		return Payload{}, ErrNotInvited
	}
	base := s.withoutSelected()
	if s.exact != nil && isRange(s.exact.event) {
		continued, err := s.continueRangeAfterPivot(ctx, *s.exact, Fields{})
		if err != nil {
			return Payload{}, err
		}
		base = appendEventComponents(base, continued)
	}
	var rid string
	if s.exact != nil {
		prop := *s.exact.event.Props.Get(ical.PropRecurrenceID)
		prop.Params = copyDateParams(prop.Params, "RANGE")
		rid = propertyLine(prop)
	} else {
		rid, err = s.identity(ical.PropRecurrenceID, s.pivot)
		if err != nil {
			return Payload{}, err
		}
	}
	eventRaw := source.raw
	if s.exact != nil {
		if isRange(s.exact.event) {
			eventRaw = editComponent(source.event, eventRaw, map[string]contentEdit{
				ical.PropRecurrenceID: {lines: []string{rid}},
			})
		}
	} else {
		eventRaw, err = rebaseComponent(source, s.start, s.end, s.period)
		if err != nil {
			return Payload{}, err
		}
		eventRaw = editComponent(source.event, eventRaw, clearSchedule())
		eventRaw = editComponent(ical.Event{Component: ical.NewComponent(ical.CompEvent)}, eventRaw,
			map[string]contentEdit{ical.PropRecurrenceID: {lines: []string{rid}}})
	}
	eventRaw = setAttendeePartstat(eventRaw, address, partstat)
	updated := appendEventComponents(base, eventRaw)
	updated = refreshMutationTimezones(updated, true)
	return Inspect(updated)
}

func setAttendeePartstat(componentRaw, address, partstat string) string {
	const begin = "BEGIN:VCALENDAR\r\n"
	const end = "END:VCALENDAR\r\n"
	key := AttendeeKey(address)
	result := rewriteEventLines(begin+componentRaw+end, false, func(out *strings.Builder, line, name string, delimiter int) bool {
		if name != ical.PropAttendee {
			return false
		}
		email, ok := attendeeEmail(line[delimiter+1:])
		if !ok || AttendeeKey(email) != key {
			return false
		}
		header := withoutParam(line[:delimiter], ical.ParamParticipationStatus)
		writeContentLine(out, header+";"+ical.ParamParticipationStatus+"="+partstat+line[delimiter:])
		return true
	})
	return result[len(begin) : len(result)-len(end)]
}

// setCounterAcceptedAttendees sets the proposing attendee to PARTSTAT=ACCEPTED
// and resets every other non-organizer attendee to PARTSTAT=NEEDS-ACTION with
// RSVP=TRUE (clearing stale reply version markers) on every VEVENT in raw.
func setCounterAcceptedAttendees(raw, proposerAddress, organizerAddress string) string {
	proposerKey := AttendeeKey(proposerAddress)
	organizerKey := AttendeeKey(organizerAddress)
	return rewriteEventLines(raw, false, func(out *strings.Builder, line, name string, delimiter int) bool {
		if name != ical.PropAttendee {
			return false
		}
		email, ok := attendeeEmail(line[delimiter+1:])
		if !ok {
			return false
		}
		key := AttendeeKey(email)
		if organizerKey != "" && key == organizerKey {
			return false
		}
		header := withoutParam(
			withoutParam(
				withoutParam(
					withoutParam(line[:delimiter], ical.ParamParticipationStatus),
					ical.ParamRSVP,
				),
				replySequenceParam,
			),
			replyStampParam,
		)
		if key == proposerKey {
			writeContentLine(out, header+";"+ical.ParamParticipationStatus+"=ACCEPTED"+line[delimiter:])
		} else {
			writeContentLine(out, header+";"+ical.ParamParticipationStatus+"=NEEDS-ACTION;"+ical.ParamRSVP+"=TRUE"+line[delimiter:])
		}
		return true
	})
}

// setCounterAcceptedAttendeesForOccurrence sets the proposing attendee to
// PARTSTAT=ACCEPTED and resets other non-organizer attendees to
// PARTSTAT=NEEDS-ACTION on the matching RECURRENCE-ID override VEVENT only,
// leaving the series master and other overrides unchanged.
func setCounterAcceptedAttendeesForOccurrence(raw, recurrenceID, proposerAddress, organizerAddress string) (string, error) {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return "", ErrInvitation
	}
	want := utcInstant(strings.TrimSpace(recurrenceID))
	clocks := newOccurrenceClocks(cal, maxCalendarWall(cal).AddDate(0, 0, 2))
	components := calendarComponents(raw, ical.CompEvent)
	for i, event := range cal.Events() {
		if i >= len(components) {
			break
		}
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil || strings.EqualFold(rid.Params.Get("RANGE"), "THISANDFUTURE") {
			continue
		}
		matched := sameRecurrenceID(rid, want)
		if !matched {
			if oid, err := clocks.parse(rid); err == nil && oid.key() == want {
				matched = true
			}
		}
		if !matched {
			continue
		}
		const begin = "BEGIN:VCALENDAR\r\n"
		const end = "END:VCALENDAR\r\n"
		wrapped := setCounterAcceptedAttendees(begin+components[i].raw+end, proposerAddress, organizerAddress)
		updated := wrapped[len(begin) : len(wrapped)-len(end)]
		return raw[:components[i].start] + updated + raw[components[i].end:], nil
	}
	return "", ErrOccurrenceNotFound
}

// withoutParam drops one parameter from a property header, keeping quoted
// values intact.
func withoutParam(header, param string) string {
	start := strings.IndexByte(header, ';')
	if start < 0 {
		return header
	}
	var out strings.Builder
	out.WriteString(header[:start])
	quoted := false
	for end := start + 1; end <= len(header); end++ {
		if end < len(header) {
			if header[end] == '"' {
				quoted = !quoted
			}
			if quoted || header[end] != ';' {
				continue
			}
		}
		name, _, _ := strings.Cut(header[start+1:end], "=")
		if !strings.EqualFold(name, param) {
			out.WriteString(header[start:end])
		}
		start = end
	}
	return out.String()
}
