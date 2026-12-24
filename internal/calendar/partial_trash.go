package calendar

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"

	"github.com/emersion/go-ical"
)

const (
	// TrashKindEvent identifies a whole event or whole recurring series in
	// calendar_event_trash.
	TrashKindEvent = "event"
	// TrashKindOccurrence identifies a single deleted occurrence (plain or
	// detached override) of a recurring series in calendar_event_trash.
	TrashKindOccurrence = "occurrence"
	// TrashKindFollowing identifies a truncated "this and following" tail of a
	// recurring series in calendar_event_trash.
	TrashKindFollowing = "following"
)

type partialTrashMeta struct {
	ParentUID            string   `json:"parent_uid"`
	MasterFingerprint    string   `json:"master_fingerprint"`
	TruncatedFingerprint string   `json:"truncated_fingerprint,omitempty"`
	CanReattach          bool     `json:"can_reattach"`
	FromRDATE            bool     `json:"from_rdate,omitempty"`
	DetachedOverrideRaw  string   `json:"detached_override_raw,omitempty"`
	ExtraTimezonesRaw    string   `json:"extra_timezones_raw,omitempty"`
	OriginalRRULEs       []string `json:"original_rrules,omitempty"`
	OriginalEXRULEs      []string `json:"original_exrules,omitempty"`
	OriginalRDATEs       []string `json:"original_rdates,omitempty"`
	FutureEXDATEs        []string `json:"future_exdates,omitempty"`
	FutureOverridesRaw   []string `json:"future_overrides_raw,omitempty"`
}

type partialTrashSnapshot struct {
	Kind         string
	RecurrenceID string
	Payload      Payload
	Meta         partialTrashMeta
}

// masterShapeFingerprint hashes the identity and schedule properties of the
// master VEVENT that define whether a parent recurring series is still intact
// for re-attachment. It deliberately excludes EXDATE, SEQUENCE, DTSTAMP, and
// LAST-MODIFIED so deleting sibling occurrences from the same series never
// invalidates re-attaching an earlier deleted occurrence, while any edit to
// title, timing, location, description, URL, or recurrence rule/truncation
// changes the fingerprint and triggers clean standalone/tail fallback.
func masterShapeFingerprint(raw string) string {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return ""
	}
	var master *ical.Event
	for _, ev := range cal.Events() {
		if ev.Props.Get(ical.PropRecurrenceID) == nil {
			copyEv := ev
			master = &copyEv
			break
		}
	}
	if master == nil {
		return ""
	}

	var b strings.Builder
	writeSingle := func(name string) {
		b.WriteString(name)
		b.WriteByte('=')
		if prop := master.Props.Get(name); prop != nil {
			b.WriteString(propertyLine(*prop))
		}
		b.WriteByte('\n')
	}
	writeSorted := func(name string) {
		props := master.Props.Values(name)
		lines := make([]string, 0, len(props))
		for _, prop := range props {
			lines = append(lines, propertyLine(prop))
		}
		slices.Sort(lines)
		b.WriteString(name)
		b.WriteByte('=')
		b.WriteString(strings.Join(lines, "\x1f"))
		b.WriteByte('\n')
	}

	writeSingle(ical.PropUID)
	writeSingle(ical.PropDateTimeStart)
	writeSingle(ical.PropDateTimeEnd)
	writeSingle(ical.PropDuration)
	writeSingle(ical.PropSummary)
	writeSingle(ical.PropLocation)
	writeSingle(ical.PropDescription)
	writeSingle(ical.PropURL)
	writeSorted("CONFERENCE")
	writeSorted("X-GOOGLE-CONFERENCE")
	writeSorted(ical.PropRecurrenceRule)
	writeSorted("EXRULE")
	writeSorted(ical.PropRecurrenceDates)

	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

func extractAllTimezonesRaw(raw string) string {
	parts := calendarComponents(raw, ical.CompTimezone)
	if len(parts) == 0 {
		return ""
	}
	var b strings.Builder
	for _, p := range parts {
		b.WriteString(p.raw)
	}
	return b.String()
}

func spliceMissingTimezones(targetRaw, extraTimezonesRaw string) string {
	if extraTimezonesRaw == "" {
		return targetRaw
	}
	cal, err := decodeCalendar(targetRaw)
	if err != nil {
		return targetRaw
	}
	wrapped := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + extraTimezonesRaw + "END:VCALENDAR\r\n"
	added := addedEventTimezones(cal, wrapped)
	if added == "" {
		return targetRaw
	}
	return spliceEditorTimezones(targetRaw, nil, added)
}

func propertyLines(event ical.Event, name string) []string {
	props := event.Props.Values(name)
	if len(props) == 0 {
		return nil
	}
	out := make([]string, 0, len(props))
	for _, prop := range props {
		out = append(out, propertyLine(prop))
	}
	return out
}

func isRDATEOnlyOccurrence(ctx context.Context, s *seriesSelection, key string) bool {
	if s.master.event.Component == nil {
		return false
	}
	if s.anchor.key() == key {
		return false
	}
	through := s.pivot.wall.AddDate(0, 0, 2)
	budget := maxCandidates
	inRule := false
	s.eachRule(ctx, ical.PropRecurrenceRule, through, &budget, func(at occurrenceDate) bool {
		if at.key() == key {
			inRule = true
			return false
		}
		return true
	})
	if inRule {
		return false
	}
	inRDATE := false
	s.clocks.eachDate(s.master.event, ical.PropRecurrenceDates, func(at occurrenceDate, _ string, _ *ical.Prop) {
		if at.key() == key {
			inRDATE = true
		}
	})
	return inRDATE
}

// prepareOccurrenceTrashSnapshot materializes a valid self-contained VCALENDAR
// snapshot and re-attach metadata for a single-occurrence ("This event only")
// delete BEFORE the live series is mutated.
func prepareOccurrenceTrashSnapshot(ctx context.Context, raw, key string) (*partialTrashSnapshot, error) {
	s, err := readSeriesSelection(ctx, raw, key)
	if err != nil {
		return nil, err
	}
	if s.master.event.Component == nil && len(s.exceptions) <= 1 {
		return nil, ErrDeleteStandaloneEvent
	}

	source := s.master
	var eventRaw string
	switch {
	case s.exact != nil:
		source = *s.exact
		eventRaw = s.exact.raw
	case s.effective != nil:
		source = *s.effective
		eventRaw, err = rebaseComponent(source, s.start, s.end, s.period)
		if err != nil {
			return nil, err
		}
	default:
		eventRaw, err = rebaseComponent(s.master, s.start, s.end, s.period)
		if err != nil {
			return nil, err
		}
	}
	eventRaw = editComponent(source.event, eventRaw, clearSchedule())
	snapPayload, err := Inspect(s.object(eventRaw))
	if err != nil {
		return nil, err
	}

	canReattach := s.master.event.Component != nil && (s.exact == nil || !isRange(s.exact.event))
	meta := partialTrashMeta{
		ParentUID:         snapPayload.UID,
		MasterFingerprint: masterShapeFingerprint(raw),
		CanReattach:       canReattach,
		FromRDATE:         isRDATEOnlyOccurrence(ctx, s, s.pivot.key()),
	}
	if s.exact != nil && !isRange(s.exact.event) {
		meta.DetachedOverrideRaw = s.exact.raw
		meta.ExtraTimezonesRaw = extractAllTimezonesRaw(raw)
	}

	return &partialTrashSnapshot{
		Kind:         TrashKindOccurrence,
		RecurrenceID: s.pivot.key(),
		Payload:      snapPayload,
		Meta:         meta,
	}, nil
}

// prepareFollowingTrashSnapshot builds the re-attach metadata and wraps the
// self-contained future-tail VCALENDAR produced by SplitSeries(ctx, raw, key, nil)
// BEFORE the live series is mutated.
func prepareFollowingTrashSnapshot(ctx context.Context, origRaw, pastRaw string, futurePayload Payload, key string) (*partialTrashSnapshot, error) {
	s, err := readSeriesSelection(ctx, origRaw, key)
	if err != nil {
		return nil, err
	}
	if s.master.event.Component == nil {
		return nil, ErrSeriesSplit
	}
	pastPart, futurePart, err := s.partitionSeries(ctx, true)
	if err != nil {
		return nil, err
	}

	futureOverrides := make([]string, 0, len(futurePart.exceptions))
	for _, component := range futurePart.exceptions {
		futureOverrides = append(futureOverrides, component.raw)
	}

	canReattach := pastPart.anchor.valid && pastPart.anchor.key() == s.anchor.key() && s.inherited == nil
	meta := partialTrashMeta{
		ParentUID:            futurePayload.UID,
		MasterFingerprint:    masterShapeFingerprint(origRaw),
		TruncatedFingerprint: masterShapeFingerprint(pastRaw),
		CanReattach:          canReattach,
		ExtraTimezonesRaw:    extractAllTimezonesRaw(origRaw),
		OriginalRRULEs:       propertyLines(s.master.event, ical.PropRecurrenceRule),
		OriginalEXRULEs:      propertyLines(s.master.event, "EXRULE"),
		OriginalRDATEs:       propertyLines(s.master.event, ical.PropRecurrenceDates),
		FutureEXDATEs:        append([]string(nil), futurePart.edits[ical.PropExceptionDates].lines...),
		FutureOverridesRaw:   futureOverrides,
	}

	return &partialTrashSnapshot{
		Kind:         TrashKindFollowing,
		RecurrenceID: s.pivot.key(),
		Payload:      futurePayload,
		Meta:         meta,
	}, nil
}

// reattachOccurrence attempts to restore a trashed single occurrence back into
// its intact live parent series by removing its EXDATE and re-adding any saved
// detached override VEVENT. Returning ok=false signals the caller to fall back
// cleanly to restoring the trashed snapshot as a standalone Event with a fresh UID.
func reattachOccurrence(ctx context.Context, parentRaw, recurrenceID string, meta partialTrashMeta) (Payload, bool, error) {
	if !meta.CanReattach || meta.MasterFingerprint == "" || recurrenceID == "" {
		return Payload{}, false, nil
	}
	if masterShapeFingerprint(parentRaw) != meta.MasterFingerprint {
		return Payload{}, false, nil
	}
	// If the occurrence is already live in the parent series, do not mutate it.
	if _, err := readSeriesSelection(ctx, parentRaw, recurrenceID); err == nil {
		return Payload{}, false, nil
	}

	cal, _, _, err := decode(parentRaw)
	if err != nil {
		return Payload{}, false, nil
	}
	through, err := recurrenceKeyTime(recurrenceID)
	if err != nil {
		return Payload{}, false, nil
	}
	sel := &seriesSelection{raw: parentRaw, cal: cal}
	sel.clocks = newOccurrenceClocks(cal, through.AddDate(0, 0, 2))
	components := calendarComponents(parentRaw, ical.CompEvent)
	for i, event := range cal.Events() {
		comp := components[i]
		comp.event = event
		if event.Props.Get(ical.PropRecurrenceID) == nil {
			sel.master = comp
		} else {
			sel.exceptions = append(sel.exceptions, comp)
		}
		for _, name := range []string{ical.PropDateTimeStart, ical.PropDateTimeEnd, ical.PropRecurrenceID} {
			if prop := event.Props.Get(name); prop != nil {
				if wall, err := recurrenceWall(prop); err == nil {
					sel.clocks.through = maxTime(sel.clocks.through, wall)
				}
			}
		}
	}
	if sel.master.event.Component == nil || cancelled(sel.master.event) {
		return Payload{}, false, nil
	}
	sel.includeScheduleDates(sel.master.event)
	startProp := sel.master.event.Props.Get(ical.PropDateTimeStart)
	sel.clock = sel.clocks.forProperty(startProp)
	sel.anchor, err = sel.clocks.parse(startProp)
	if err != nil {
		return Payload{}, false, nil
	}

	// Refuse re-attach if an exception already exists at recurrenceID.
	overrides, _ := readOverrides(cal, &sel.clocks)
	if _, exists := overrides[recurrenceID]; exists {
		return Payload{}, false, nil
	}

	// Strip ONLY the EXDATE value matching recurrenceID, keeping all other
	// EXDATE values (both on other lines and within comma-separated lines).
	var keptExdateLines []string
	removed := 0
	for _, prop := range sel.master.event.Props.Values(ical.PropExceptionDates) {
		var keptValues []string
		for _, value := range strings.Split(prop.Value, ",") {
			trimmed := strings.TrimSpace(value)
			if trimmed == "" {
				continue
			}
			at, parseErr := sel.parseDateListValue(prop, trimmed)
			if parseErr == nil && at.key() == recurrenceID {
				removed++
				continue
			}
			keptValues = append(keptValues, trimmed)
		}
		if len(keptValues) > 0 {
			updatedProp := prop
			updatedProp.Value = strings.Join(keptValues, ",")
			keptExdateLines = append(keptExdateLines, propertyLine(updatedProp))
		}
	}
	if removed == 0 {
		return Payload{}, false, nil
	}

	edits := map[string]contentEdit{
		ical.PropExceptionDates: {lines: keptExdateLines},
	}
	updatedRaw := applyContentEdits(sel.master.event, parentRaw, edits)

	if meta.DetachedOverrideRaw != "" {
		updatedRaw = spliceMissingTimezones(updatedRaw, meta.ExtraTimezonesRaw)
		updatedRaw = appendEventComponents(updatedRaw, meta.DetachedOverrideRaw)
	}

	restored, err := Inspect(updatedRaw)
	if err != nil {
		return Payload{}, false, nil
	}
	// Verify the restored occurrence is actually live in the parent series.
	if _, err := readSeriesSelection(ctx, restored.Raw, recurrenceID); err != nil {
		return Payload{}, false, nil
	}
	return restored, true, nil
}

// reattachFollowing attempts to restore a trashed "this and following" tail
// back into its intact truncated parent series by restoring the original
// RRULE/EXRULE (preserving COUNT or prior UNTIL), future RDATEs/EXDATEs, and
// future detached overrides. Returning ok=false signals the caller to fall back
// cleanly to restoring the trashed tail as an independent recurring series with
// a fresh UID.
func reattachFollowing(ctx context.Context, parentRaw, recurrenceID string, meta partialTrashMeta) (Payload, bool, error) {
	if !meta.CanReattach || meta.TruncatedFingerprint == "" || recurrenceID == "" {
		return Payload{}, false, nil
	}
	if masterShapeFingerprint(parentRaw) != meta.TruncatedFingerprint {
		return Payload{}, false, nil
	}
	// If the split boundary occurrence is already live in the parent, fall back.
	if _, err := readSeriesSelection(ctx, parentRaw, recurrenceID); err == nil {
		return Payload{}, false, nil
	}

	cal, _, _, err := decode(parentRaw)
	if err != nil {
		return Payload{}, false, nil
	}
	through, err := recurrenceKeyTime(recurrenceID)
	if err != nil {
		return Payload{}, false, nil
	}
	clocks := newOccurrenceClocks(cal, through.AddDate(0, 0, 2))
	var master ical.Event
	for _, ev := range cal.Events() {
		if ev.Props.Get(ical.PropRecurrenceID) == nil {
			master = ev
			break
		}
	}
	if master.Component == nil || cancelled(master) {
		return Payload{}, false, nil
	}

	existingOverrides, _ := readOverrides(cal, &clocks)
	// Verify none of the saved future overrides collide with existing exceptions.
	for _, rawOv := range meta.FutureOverridesRaw {
		ovCal, ovErr := decodeCalendar("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + meta.ExtraTimezonesRaw + rawOv + "END:VCALENDAR\r\n")
		if ovErr != nil || len(ovCal.Events()) == 0 {
			return Payload{}, false, nil
		}
		ovProp := ovCal.Events()[0].Props.Get(ical.PropRecurrenceID)
		if ovProp == nil {
			return Payload{}, false, nil
		}
		ovClocks := newOccurrenceClocks(ovCal, through.AddDate(0, 0, 2))
		ovAt, parseErr := ovClocks.parse(ovProp)
		if parseErr != nil {
			return Payload{}, false, nil
		}
		if _, collision := existingOverrides[ovAt.key()]; collision {
			return Payload{}, false, nil
		}
	}

	existingEXDATEs := map[string]bool{}
	for _, line := range propertyLines(master, ical.PropExceptionDates) {
		existingEXDATEs[line] = true
	}
	var addEXDATEs []string
	for _, line := range meta.FutureEXDATEs {
		if !existingEXDATEs[line] {
			addEXDATEs = append(addEXDATEs, line)
		}
	}

	// Restore original RDATE lines verbatim so multi-value RDATE lines that
	// spanned the split keep their exact original shape and fingerprint.
	edits := map[string]contentEdit{
		ical.PropRecurrenceRule:  {lines: meta.OriginalRRULEs},
		"EXRULE":                 {lines: meta.OriginalEXRULEs},
		ical.PropRecurrenceDates: {lines: meta.OriginalRDATEs},
	}
	if len(addEXDATEs) > 0 {
		edits[ical.PropExceptionDates] = contentEdit{
			lines: addEXDATEs,
			keep:  func(string) bool { return true },
		}
	}

	updatedRaw := applyContentEdits(master, parentRaw, edits)
	if len(meta.FutureOverridesRaw) > 0 {
		updatedRaw = spliceMissingTimezones(updatedRaw, meta.ExtraTimezonesRaw)
		updatedRaw = appendEventComponents(updatedRaw, strings.Join(meta.FutureOverridesRaw, ""))
	}

	restored, err := Inspect(updatedRaw)
	if err != nil {
		return Payload{}, false, nil
	}
	if _, err := readSeriesSelection(ctx, restored.Raw, recurrenceID); err != nil {
		return Payload{}, false, nil
	}
	return restored, true, nil
}
