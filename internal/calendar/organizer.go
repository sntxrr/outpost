package calendar

import (
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

// OrganizerUpdate is what an organizer's save means for the event's
// attendees (RFC 5546 section 3.2): who is newly invited, who is told about
// a change, and who is told the event is off for them.
type OrganizerUpdate struct {
	// Raw is the event as the messages describe it. After a create or an
	// edit it is the event to store: SEQUENCE and DTSTAMP move on when the
	// change matters to attendees, and ORGANIZER names the sender. After a
	// delete it is the deleted event, versioned for its cancellation.
	Raw string
	// Significant reports a change attendees are told about: when, where,
	// what, how it repeats, or who is invited.
	Significant bool
	// Invite, Update and Cancel are attendee addresses, never the
	// organizer's own.
	Invite []string
	Update []string
	Cancel []string
}

// Organize compares an organizer's event before and after a save. before is
// empty for a new event and after is empty for a deleted one. organizer is
// the address the attendees are emailed from, or nil when nobody is emailed;
// the change is versioned either way, so a later message is still newer.
// The whole calendar object is compared and versioned: a change to one
// occurrence goes to attendees as an update of the series.
func Organize(before, after string, organizer *Party, now time.Time) (OrganizerUpdate, error) {
	return OrganizeWithSelf(before, after, organizer, nil, now)
}

// OrganizeWithSelf is Organize with an optional set of normalized lowercase
// Workspace self addresses (Sending Identities and synced Calendar account
// emails). Any attendee matching the organizer or selfAddrs case-insensitively
// is excluded from Invite, Update, and Cancel so outgoing emails never target
// self.
func OrganizeWithSelf(before, after string, organizer *Party, selfAddrs map[string]bool, now time.Time) (OrganizerUpdate, error) {
	if before == "" && after == "" {
		return OrganizerUpdate{}, errors.New("nothing to organize")
	}
	var old, next *ical.Calendar
	var err error
	if before != "" {
		if old, err = decodeCalendar(before); err != nil {
			return OrganizerUpdate{}, err
		}
	}
	if after != "" {
		if next, err = decodeCalendar(after); err != nil {
			return OrganizerUpdate{}, err
		}
	}
	self := ""
	if organizer != nil {
		self = organizer.Address
	} else if next != nil {
		self = eventOrganizer(next)
	} else {
		self = eventOrganizer(old)
	}
	had := eventAttendeesWithSelf(old, self, selfAddrs)
	has := eventAttendeesWithSelf(next, self, selfAddrs)
	update := OrganizerUpdate{
		Raw:         after,
		Significant: old == nil || next == nil || significantShape(old) != significantShape(next),
	}
	target := next
	if next == nil {
		update.Raw, target = before, old
	}
	if len(had)+len(has) == 0 {
		return update, nil
	}
	set := map[string]string{}
	if update.Significant {
		set[ical.PropDateTimeStamp] = ical.PropDateTimeStamp + ":" + now.UTC().Format("20060102T150405Z")
		if old != nil {
			sequence := max(highestSequence(old)+1, highestSequence(target))
			set[ical.PropSequence] = ical.PropSequence + ":" + strconv.Itoa(sequence)
		}
	}
	if organizer != nil {
		set[ical.PropOrganizer] = organizerLine(*organizer)
	}
	if len(set) > 0 || organizer != nil {
		update.Raw = versionEventLines(update.Raw, set, organizer != nil)
	}
	hadKeys, hasKeys := addressKeys(had), addressKeys(has)
	for _, address := range has {
		if !hadKeys[AttendeeKey(address)] {
			update.Invite = append(update.Invite, address)
		} else if update.Significant {
			update.Update = append(update.Update, address)
		}
	}
	for _, address := range had {
		if !hasKeys[AttendeeKey(address)] {
			update.Cancel = append(update.Cancel, address)
		}
	}
	return update, nil
}

// BuildRequest writes the METHOD:REQUEST invitation for an organized event:
// its events and the time zones they use, without the organizer's own
// reminders or Outpost's private marks. An occurrence left with no
// attendees is off for everyone invited, so the series skips it.
func BuildRequest(raw string) ([]byte, error) {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return nil, err
	}
	request := ical.NewCalendar()
	request.Props.SetText(ical.PropProductID, "-//Outpost//Calendar//EN")
	request.Props.SetText(ical.PropVersion, "2.0")
	request.Props.SetText(ical.PropMethod, "REQUEST")
	var master *ical.Component
	var skipped []ical.Prop
	for _, child := range cal.Children {
		switch child.Name {
		case ical.CompTimezone:
			request.Children = append(request.Children, publicComponent(child))
		case ical.CompEvent:
			recurrence := child.Props.Get(ical.PropRecurrenceID)
			if recurrence != nil && len(child.Props.Values(ical.PropAttendee)) == 0 {
				skipped = append(skipped, *recurrence)
				continue
			}
			event := publicComponent(withoutAlarms(child))
			if recurrence == nil {
				master = event
			}
			request.Children = append(request.Children, event)
		}
	}
	if master != nil {
		for _, recurrence := range skipped {
			exdate := ical.NewProp(ical.PropExceptionDates)
			exdate.Value, exdate.Params = recurrence.Value, publicProps([]ical.Prop{recurrence})[0].Params
			master.Props.Add(exdate)
		}
	}
	if eventOrganizer(request) == "" {
		return nil, errors.New("an invitation needs an organizer")
	}
	return encodeMessage(request)
}

// cancelProperties identify the cancelled event in a CANCEL (RFC 5546
// section 3.2.5).
var cancelProperties = []string{
	ical.PropUID, ical.PropSequence, ical.PropOrganizer, ical.PropDateTimeStart, ical.PropDateTimeEnd,
	ical.PropDuration, ical.PropSummary, ical.PropLocation, ical.PropDateTimeStamp, ical.PropRecurrenceRule,
}

// BuildCancel writes the METHOD:CANCEL that tells attendees the event is off
// for them: the series and every occurrence, at the event's SEQUENCE. whole
// marks the event itself cancelled, for everyone; without it the attendees
// are only taken off the guest list (RFC 5546 section 3.2.5).
func BuildCancel(raw string, attendees []string, whole bool) ([]byte, error) {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return nil, err
	}
	var master *ical.Component
	for _, event := range cal.Events() {
		if event.Props.Get(ical.PropRecurrenceID) == nil {
			master = event.Component
		}
	}
	if master == nil || master.Props.Get(ical.PropOrganizer) == nil || len(attendees) == 0 {
		return nil, errors.New("a cancellation needs the series, its organizer and an attendee")
	}
	cancel := ical.NewCalendar()
	cancel.Props.SetText(ical.PropProductID, "-//Outpost//Calendar//EN")
	cancel.Props.SetText(ical.PropVersion, "2.0")
	cancel.Props.SetText(ical.PropMethod, "CANCEL")
	event := ical.NewComponent(ical.CompEvent)
	zones := map[string]bool{}
	for _, name := range cancelProperties {
		if props := master.Props.Values(name); len(props) > 0 {
			event.Props[name] = publicProps(props)
			for _, prop := range props {
				if zone := prop.Params.Get(ical.ParamTimezoneID); zone != "" {
					zones[zone] = true
				}
			}
		}
	}
	if whole {
		event.Props.SetText(ical.PropStatus, "CANCELLED")
	}
	names := map[string]string{}
	for _, prop := range master.Props.Values(ical.PropAttendee) {
		if address, ok := attendeeEmail(prop.Value); ok {
			names[AttendeeKey(address)] = prop.Params.Get(ical.ParamCommonName)
		}
	}
	for _, address := range attendees {
		if !ValidAttendee(address) {
			return nil, fmt.Errorf("invalid attendee %q", address)
		}
		prop := ical.NewProp(ical.PropAttendee)
		prop.Value = mailtoURI(address)
		if name := paramText(names[AttendeeKey(address)]); name != "" {
			prop.Params.Set(ical.ParamCommonName, name)
		}
		event.Props.Add(prop)
	}
	for _, child := range cal.Children {
		if child.Name != ical.CompTimezone {
			continue
		}
		if tzid, _ := child.Props.Text(ical.PropTimezoneID); zones[tzid] {
			cancel.Children = append(cancel.Children, publicComponent(child))
		}
	}
	cancel.Children = append(cancel.Children, event)
	return encodeMessage(cancel)
}

// encodeMessage writes an iMIP message with its long lines folded at 75
// octets (RFC 5545 section 3.1), which the encoder leaves whole.
func encodeMessage(cal *ical.Calendar) ([]byte, error) {
	var encoded strings.Builder
	if err := ical.NewEncoder(&encoded).Encode(cal); err != nil {
		return nil, fmt.Errorf("encode invitation: %w", err)
	}
	var out strings.Builder
	for _, line := range strings.Split(strings.TrimSuffix(encoded.String(), "\r\n"), "\r\n") {
		writeContentLine(&out, line)
	}
	return []byte(out.String()), nil
}

// privateParamPrefix marks parameters Outpost keeps for itself, such as when
// it last took an attendee's reply. They are never mailed.
const privateParamPrefix = "X-OUTPOST-"

// publicComponent copies a component and everything in it without
// Outpost's private properties and parameters.
func publicComponent(c *ical.Component) *ical.Component {
	out := ical.NewComponent(c.Name)
	for name, props := range c.Props {
		if !strings.HasPrefix(strings.ToUpper(name), privateParamPrefix) {
			out.Props[name] = publicProps(props)
		}
	}
	for _, child := range c.Children {
		out.Children = append(out.Children, publicComponent(child))
	}
	return out
}

func withoutAlarms(c *ical.Component) *ical.Component {
	out := &ical.Component{Name: c.Name, Props: c.Props}
	for _, child := range c.Children {
		if child.Name != ical.CompAlarm {
			out.Children = append(out.Children, child)
		}
	}
	return out
}

func publicProps(props []ical.Prop) []ical.Prop {
	out := make([]ical.Prop, len(props))
	for i, prop := range props {
		params := ical.Params{}
		for name, values := range prop.Params {
			if !strings.HasPrefix(strings.ToUpper(name), privateParamPrefix) {
				params[name] = values
			}
		}
		prop.Params = params
		out[i] = prop
	}
	return out
}

func mailtoURI(address string) string {
	uri := url.URL{Scheme: "mailto", Opaque: strings.ReplaceAll(url.PathEscape(address), "%40", "@")}
	return uri.String()
}

func eventOrganizer(cal *ical.Calendar) string {
	for _, event := range cal.Events() {
		if prop := event.Props.Get(ical.PropOrganizer); prop != nil {
			if address, ok := attendeeEmail(prop.Value); ok {
				return address
			}
		}
	}
	return ""
}

// eventAttendeesWithSelf lists every attendee address in the calendar object
// once, in order, leaving out self and any address in selfAddrs
// case-insensitively.
func eventAttendeesWithSelf(cal *ical.Calendar, self string, selfAddrs map[string]bool) []string {
	if cal == nil {
		return nil
	}
	seen := map[string]bool{}
	selfKey := selfAddressKey(self)
	var out []string
	for _, event := range cal.Events() {
		for _, prop := range event.Props.Values(ical.PropAttendee) {
			address, ok := attendeeEmail(prop.Value)
			if !ok {
				continue
			}
			normSelf := selfAddressKey(address)
			if (selfKey != "" && normSelf == selfKey) || selfAddrs[normSelf] {
				continue
			}
			key := AttendeeKey(address)
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, address)
		}
	}
	return out
}

func addressKeys(addresses []string) map[string]bool {
	keys := make(map[string]bool, len(addresses))
	for _, address := range addresses {
		keys[AttendeeKey(address)] = true
	}
	return keys
}

// significantProperties are what attendees are told about when they change.
var significantProperties = []string{
	ical.PropSummary, ical.PropDateTimeStart, ical.PropDateTimeEnd, ical.PropDuration, ical.PropLocation,
	ical.PropURL, "CONFERENCE", "X-GOOGLE-CONFERENCE", ical.PropRecurrenceRule, ical.PropRecurrenceDates, ical.PropExceptionDates, ical.PropStatus,
	ical.PropRecurrenceID,
}

// significantShape summarises the parts of every VEVENT attendees care
// about, so two versions differ exactly when an attendee would notice.
func significantShape(cal *ical.Calendar) string {
	var events []string
	for _, event := range cal.Events() {
		var parts []string
		for _, name := range significantProperties {
			for _, prop := range event.Props.Values(name) {
				parts = append(parts, name+";"+prop.Params.Get(ical.ParamTimezoneID)+";"+prop.Params.Get(ical.ParamValue)+":"+prop.Value)
			}
		}
		var attendees []string
		for _, prop := range event.Props.Values(ical.PropAttendee) {
			if address, ok := attendeeEmail(prop.Value); ok {
				attendees = append(attendees, AttendeeKey(address))
			}
		}
		slices.Sort(attendees)
		parts = append(parts, "ATTENDEES:"+strings.Join(attendees, ","))
		events = append(events, strings.Join(parts, "\n"))
	}
	slices.Sort(events)
	return strings.Join(events, "\n--\n")
}

func highestSequence(cal *ical.Calendar) int {
	highest := 0
	for _, event := range cal.Events() {
		sequence, _ := componentVersion(event.Component)
		highest = max(highest, sequence)
	}
	return highest
}

// versionEventLines replaces the given properties in every VEVENT of raw,
// adding any that are missing before the event's nested components, and with
// ask set, asks each attendee who has not answered to reply. Every other
// line stays exactly as it was.
func versionEventLines(raw string, set map[string]string, ask bool) string {
	names := make([]string, 0, len(set))
	for name := range set {
		names = append(names, name)
	}
	slices.Sort(names)
	written := map[string]bool{}
	return rewriteEventLines(raw, false, func(out *strings.Builder, line, name string, delimiter int) bool {
		switch {
		case name == "BEGIN" || name == "END":
			for _, field := range names {
				if !written[field] {
					writeContentLine(out, set[field])
					written[field] = true
				}
			}
			if name == "END" {
				clear(written)
			}
			return false
		case set[name] != "":
			if !written[name] {
				writeContentLine(out, set[name])
				written[name] = true
			}
			return true
		case ask && name == ical.PropAttendee && !hasParam(line[:delimiter], ical.ParamParticipationStatus):
			header := line[:delimiter] + ";" + ical.ParamParticipationStatus + "=NEEDS-ACTION"
			if !hasParam(line[:delimiter], ical.ParamRSVP) {
				header += ";" + ical.ParamRSVP + "=TRUE"
			}
			writeContentLine(out, header+line[delimiter:])
			return true
		}
		return false
	})
}

// hasParam reports whether a content line's name and parameters include the
// named parameter.
func hasParam(header, param string) bool {
	quoted, start := false, -1
	for i := 0; i <= len(header); i++ {
		if i < len(header) {
			if header[i] == '"' {
				quoted = !quoted
			}
			if quoted || header[i] != ';' {
				continue
			}
		}
		if start >= 0 {
			name, _, _ := strings.Cut(header[start+1:i], "=")
			if strings.EqualFold(name, param) {
				return true
			}
		}
		start = i
	}
	return false
}

// organizerLine is the ORGANIZER content line naming the sender. paramText
// has already dropped quotes and control characters from the name.
func organizerLine(organizer Party) string {
	line := ical.PropOrganizer
	if name := paramText(organizer.Name); name != "" {
		if strings.ContainsAny(name, ":;,") {
			name = `"` + name + `"`
		}
		line += ";" + ical.ParamCommonName + "=" + name
	}
	return line + ":" + mailtoURI(organizer.Address)
}

// OrganizerAddress is the address an event names as its ORGANIZER, or empty
// when it names none or does not parse.
func OrganizerAddress(raw string) string {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return ""
	}
	return eventOrganizer(cal)
}

// OrganizerInviteAttendee is one invited guest in a Mail-first invitation.
type OrganizerInviteAttendee struct {
	Name     string
	Address  string
	Optional bool
}

// OrganizerInviteInput holds the fields for building a canonical organizer
// VEVENT once at queue time (shared between SMTP iMIP delivery and local
// Calendar storage).
type OrganizerInviteInput struct {
	UID           string
	Summary       string
	Start         string
	End           string
	AllDay        bool
	Timezone      string
	Location      string
	Description   string
	ConferenceURL string
	Recurrence    *RecurrenceRule
	Organizer     Party
	Attendees     []OrganizerInviteAttendee
	Now           time.Time
}

// ValidateOrganizerInviteTiming validates the start, end, all_day, and timezone
// fields of a Mail-first invitation. Empty start or end values are allowed when
// requireBoth is false (for draft autosaves); both are required when
// requireBoth is true (for sending).
func ValidateOrganizerInviteTiming(start, end string, allDay bool, timezone string, requireBoth bool) error {
	start = strings.TrimSpace(start)
	end = strings.TrimSpace(end)
	timezone = strings.TrimSpace(timezone)
	if requireBoth && (start == "" || end == "") {
		return errors.New("start and end are required for a calendar invite")
	}
	if allDay {
		var startDate, endDate time.Time
		if start != "" {
			d, err := time.Parse(time.DateOnly, start)
			if err != nil {
				return errors.New("enter a valid all-day start date (YYYY-MM-DD)")
			}
			startDate = d
		}
		if end != "" {
			d, err := time.Parse(time.DateOnly, end)
			if err != nil {
				return errors.New("enter a valid all-day end date (YYYY-MM-DD)")
			}
			endDate = d
		}
		if start != "" && end != "" && !endDate.After(startDate) {
			return errors.New("end must follow start")
		}
		return nil
	}
	if timezone == "" {
		if requireBoth {
			return errors.New("choose an IANA time zone for timed invites")
		}
	} else {
		if _, err := time.LoadLocation(timezone); err != nil || timezone == "Local" {
			return errors.New("choose an IANA time zone")
		}
	}
	parseWall := func(val string) (*ical.Prop, error) {
		if _, err := time.Parse(time.DateOnly, val); err == nil {
			return nil, errors.New("enter a valid event date and time")
		}
		prop, _, err := editorDate(ical.PropDateTimeStart, val, timezone)
		if err != nil {
			return nil, err
		}
		return prop, nil
	}
	var startProp, endProp *ical.Prop
	if start != "" {
		p, err := parseWall(start)
		if err != nil {
			return err
		}
		startProp = p
	}
	if end != "" {
		p, err := parseWall(end)
		if err != nil {
			return err
		}
		endProp = p
	}
	if startProp != nil && endProp != nil {
		startVal, startZone, startErr := projectDateTime(startProp)
		endVal, endZone, endErr := projectDateTime(endProp)
		if startErr != nil || endErr != nil || startProp.ValueType() != endProp.ValueType() ||
			startZone != endZone || strings.HasSuffix(startVal, "Z") != strings.HasSuffix(endVal, "Z") || endVal <= startVal {
			return errors.New("end must follow start using compatible date and time values")
		}
	}
	return nil
}

// BuildOrganizerInviteEvent builds one canonical VCALENDAR/VEVENT (UID,
// ORGANIZER, SEQUENCE:0, DTSTAMP, ATTENDEEs with ROLE/PARTSTAT/RSVP,
// DESCRIPTION, CONFERENCE, VTIMEZONEs) suitable for both local Calendar
// storage and generating the emailed iMIP payload via BuildRequest.
func BuildOrganizerInviteEvent(in OrganizerInviteInput) (Payload, error) {
	uid := strings.TrimSpace(in.UID)
	if uid == "" || strings.ContainsAny(uid, "\r\n") {
		return Payload{}, errors.New("invalid event UID")
	}
	if !ValidAttendee(strings.TrimSpace(in.Organizer.Address)) {
		return Payload{}, errors.New("an invitation needs a valid organizer address")
	}
	organizer := Party{
		Name:    strings.TrimSpace(in.Organizer.Name),
		Address: strings.TrimSpace(in.Organizer.Address),
	}
	start := strings.TrimSpace(in.Start)
	end := strings.TrimSpace(in.End)
	tz := strings.TrimSpace(in.Timezone)
	if in.AllDay {
		tz = ""
	}
	if err := ValidateOrganizerInviteTiming(start, end, in.AllDay, tz, true); err != nil {
		return Payload{}, err
	}

	// Deduplicate attendees by AttendeeKey, letting required (To) take
	// precedence over optional (Cc) if the same address appears in both, and
	// skipping the organizer's own address so they are never asked to RSVP to
	// their own meeting.
	organizerSelfKey := selfAddressKey(organizer.Address)
	ordered := make([]OrganizerInviteAttendee, 0, len(in.Attendees))
	indexByKey := make(map[string]int, len(in.Attendees))
	for _, a := range in.Attendees {
		addr := strings.TrimSpace(a.Address)
		if !ValidAttendee(addr) {
			return Payload{}, fmt.Errorf("invalid attendee %q", a.Address)
		}
		if selfAddressKey(addr) == organizerSelfKey {
			continue
		}
		key := AttendeeKey(addr)
		if idx, exists := indexByKey[key]; exists {
			if ordered[idx].Optional && !a.Optional {
				ordered[idx].Optional = false
			}
			if ordered[idx].Name == "" && strings.TrimSpace(a.Name) != "" {
				ordered[idx].Name = strings.TrimSpace(a.Name)
			}
			continue
		}
		indexByKey[key] = len(ordered)
		ordered = append(ordered, OrganizerInviteAttendee{
			Name:     strings.TrimSpace(a.Name),
			Address:  addr,
			Optional: a.Optional,
		})
	}
	if len(ordered) == 0 {
		return Payload{}, errors.New("add at least one To or Cc recipient other than yourself for a calendar invite")
	}

	summary := strings.TrimSpace(in.Summary)
	if summary == "" {
		summary = "(No title)"
	}
	fields := Fields{
		Summary:  &summary,
		Start:    &start,
		End:      &end,
		Timezone: &tz,
	}
	if loc := strings.TrimSpace(in.Location); loc != "" {
		fields.Location = &loc
	}
	if desc := strings.TrimSpace(in.Description); desc != "" {
		fields.Description = &desc
	}
	if conf := strings.TrimSpace(in.ConferenceURL); conf != "" {
		fields.ConferenceURL = &conf
	}
	if in.Recurrence != nil && strings.TrimSpace(in.Recurrence.Frequency) != "" && !strings.EqualFold(in.Recurrence.Frequency, "none") {
		rule := *in.Recurrence
		fields.Recurrence = &rule
	}

	now := in.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	created, err := Create("", uid, fields, now)
	if err != nil {
		return Payload{}, err
	}
	_, master, _, err := decode(created.Raw)
	if err != nil {
		return Payload{}, err
	}
	attendeeLines := make([]string, len(ordered))
	for i, a := range ordered {
		attendeeLines[i] = attendeeInviteLine(a)
	}
	edits := map[string]contentEdit{
		ical.PropSequence:  {lines: []string{ical.PropSequence + ":0"}},
		ical.PropOrganizer: {lines: []string{organizerLine(organizer)}},
		ical.PropAttendee:  {lines: attendeeLines},
	}
	raw := applyContentEdits(master, created.Raw, edits)
	return Inspect(raw)
}

func attendeeInviteLine(a OrganizerInviteAttendee) string {
	role := "REQ-PARTICIPANT"
	if a.Optional {
		role = "OPT-PARTICIPANT"
	}
	line := ical.PropAttendee + ";ROLE=" + role + ";" + ical.ParamParticipationStatus + "=NEEDS-ACTION;" + ical.ParamRSVP + "=TRUE"
	if name := paramText(a.Name); name != "" {
		if strings.ContainsAny(name, ":;,") {
			name = `"` + name + `"`
		}
		line += ";" + ical.ParamCommonName + "=" + name
	}
	return line + ":" + mailtoURI(a.Address)
}

// HasGuests reports whether raw names at least one attendee other than its
// organizer (case-insensitively). Unreadable payloads return false.
func HasGuests(raw string) bool {
	return HasGuestsWithSelf(raw, nil, SelfMatchOptions{AllowOrganizerFallback: true})
}
