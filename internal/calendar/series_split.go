package calendar

import (
	"context"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-ical"
)

// SplitSeries partitions the series by original recurrence identity, even for
// an occurrence that has moved. A nil result for either half means that half
// has no events. With no fields this is a truncation for "delete following",
// returning both the truncated past half and (when splittable) the future half
// snapshot for Calendar Trash, with a safe fallback to past-only truncation so
// exotic unsplittable rules never regress existing deletes.
func SplitSeries(ctx context.Context, raw, key string, fields *Fields) (*Payload, *Payload, error) {
	s, err := readSeriesSelection(ctx, raw, key)
	if err != nil {
		return nil, nil, err
	}
	if s.master.event.Component == nil {
		return nil, nil, ErrSeriesSplit
	}
	if fields == nil {
		if pastPart, futurePart, err := s.partitionSeries(ctx, true); err == nil {
			past, pastErr := s.buildPast(pastPart)
			if pastErr != nil {
				return nil, nil, pastErr
			}
			if past == nil {
				orig, origErr := Inspect(s.raw)
				if origErr != nil {
					return nil, nil, origErr
				}
				return nil, &orig, nil
			}
			if future, futErr := s.buildFuture(ctx, futurePart, Fields{}, true); futErr == nil && future != nil {
				return past, future, nil
			}
		}
		pastPart, _, err := s.partitionSeries(ctx, false)
		if err != nil {
			return nil, nil, err
		}
		past, err := s.buildPast(pastPart)
		return past, nil, err
	}
	retainSchedule := fields.Recurrence == nil
	pastPart, futurePart, err := s.partitionSeries(ctx, retainSchedule)
	if err != nil {
		return nil, nil, err
	}
	past, err := s.buildPast(pastPart)
	if err != nil {
		return nil, nil, err
	}
	future, err := s.buildFuture(ctx, futurePart, *fields, retainSchedule)
	if err != nil {
		return nil, nil, err
	}
	return past, future, nil
}

type seriesHalf struct {
	anchor     occurrenceDate
	exceptions []eventComponent
	edits      map[string]contentEdit
}

func (s *seriesSelection) partitionSeries(ctx context.Context, retainSchedule bool) (seriesHalf, seriesHalf, error) {
	past, future := seriesHalf{edits: clearSchedule()}, seriesHalf{edits: clearSchedule()}
	for _, component := range s.exceptions {
		at, err := s.clocks.parse(component.event.Props.Get(ical.PropRecurrenceID))
		if err != nil {
			return past, future, ErrSeriesSplit
		}
		if at.at.Before(s.pivot.at) {
			past.exceptions = append(past.exceptions, component)
		} else {
			future.exceptions = append(future.exceptions, component)
		}
	}
	if s.anchor.at.Before(s.pivot.at) {
		past.anchor = s.anchor
	} else {
		future.anchor = s.anchor
	}
	budget := maxCandidates
	for _, name := range []string{ical.PropRecurrenceRule, "EXRULE"} {
		rules := s.master.event.Props.Values(name)
		if len(rules) > 1 {
			return past, future, ErrSeriesSplit
		}
		for _, rule := range rules {
			parts, err := s.splitRule(ctx, rule.Value, retainSchedule, &budget)
			if err != nil {
				return past, future, err
			}
			if parts.lastPast.valid {
				past.edits[name] = replaceRuleLimit(rule, "UNTIL", recurrenceLimit(parts.lastPast))
			}
			if !retainSchedule || !parts.firstFuture.valid {
				continue
			}
			if name == ical.PropRecurrenceRule {
				future.anchor = parts.firstFuture
			} else if !future.anchor.valid || parts.firstFuture.key() != future.anchor.key() {
				// EXRULE cannot carry its own DTSTART. Reanchoring it to a
				// different phase would change which occurrences are skipped.
				return past, future, ErrSeriesSplit
			}
			future.edits[name] = keepRuleLimit(rule, parts.pastCount)
		}
	}

	for _, name := range []string{ical.PropRecurrenceDates, ical.PropExceptionDates} {
		for _, prop := range s.master.event.Props.Values(name) {
			left, right, first, err := s.partitionDates(prop)
			if err != nil {
				return past, future, err
			}
			past.edits[name] = addDateList(past.edits[name], prop, left)
			future.edits[name] = addDateList(future.edits[name], prop, right)
			if name == ical.PropRecurrenceDates && !s.anchor.at.Before(s.pivot.at) && first.valid &&
				(!past.anchor.valid || first.at.Before(past.anchor.at)) {
				past.anchor = first
			}
		}
	}
	return past, future, nil
}

func (s *seriesSelection) buildPast(part seriesHalf) (*Payload, error) {
	if !part.anchor.valid {
		if len(part.exceptions) != 0 {
			return nil, ErrSeriesSplit
		}
		return nil, nil
	}
	master, err := s.rebaseMaster(part.anchor)
	if err != nil {
		return nil, err
	}
	var events strings.Builder
	events.WriteString(editComponent(s.master.event, master, part.edits))
	for _, component := range part.exceptions {
		events.WriteString(component.raw)
	}
	return inspectSplit(s.object(events.String()))
}

func (s *seriesSelection) buildFuture(ctx context.Context, part seriesHalf, fields Fields, retainSchedule bool) (*Payload, error) {
	if !retainSchedule || !part.anchor.valid {
		part.anchor = s.pivot
	}
	master, err := s.rebaseMaster(part.anchor)
	if err != nil {
		return nil, err
	}
	master = editComponent(s.master.event, master, clearSchedule())
	edit := fields
	if retainSchedule {
		edit, err = s.rebaseFields(edit, part.anchor)
		if err != nil {
			return nil, err
		}
	}
	// The split is already an explicit schedule change. Patch the new master
	// separately so the editor won't clear its partitioned exceptions.
	edited, err := Patch(s.object(master), edit, false)
	if err != nil {
		return nil, err
	}
	if fields.Recurrence != nil {
		return &edited, nil
	}

	// The offsets in a following edit refer to the new master. Detached
	// occurrences keep the alarms explicitly authored for them.
	fields.AlarmOffsets = nil
	shift, err := s.shiftFuture(edited.Raw, part)
	if err != nil {
		return nil, err
	}
	var futureExceptions strings.Builder
	for _, component := range part.exceptions {
		override := component.raw
		if s.exact != nil && component.start == s.exact.start {
			// Apply the requested changes at the selected override, retaining
			// its other fields, moved start, and nested components.
			override, err = s.patchSplitOverride(component, withMovedEnd(fields, s.start, s.end, component.event.Props.Get(ical.PropDateTimeEnd) != nil))
			if err != nil {
				return nil, err
			}
		}
		if shift != nil {
			override, err = s.shiftOverride(component, override, shift)
			if err != nil {
				return nil, err
			}
		}
		futureExceptions.WriteString(override)
	}
	if s.inherited != nil && (s.exact == nil || !isRange(s.exact.event)) {
		if shift != nil || fields.Timezone != nil {
			return nil, ErrSeriesSplit
		}
		var continuation string
		if s.exact == nil {
			continuation, err = s.rangeContinuation(*s.inherited, s.pivot, s.start, s.end, fields)
		} else {
			continuation, err = s.continueRangeAfterPivot(ctx, *s.inherited, fields)
		}
		if err != nil {
			return nil, err
		}
		futureExceptions.WriteString(continuation)
	}
	for _, name := range []string{ical.PropRecurrenceRule, "EXRULE"} {
		edit := part.edits[name]
		if len(edit.lines) != 0 {
			prop := *s.master.event.Props.Get(name)
			prop.Value = edit.lines[0]
			part.edits[name] = contentEdit{lines: []string{propertyLine(prop)}}
		}
	}
	futureRaw := applyContentEdits(ical.Event{Component: ical.NewComponent(ical.CompEvent)}, edited.Raw, part.edits)
	futureRaw = appendEventComponents(futureRaw, futureExceptions.String())
	// The isolated patch may have dropped a generated zone referenced only
	// by a detached future event. Restore the definitions those events need.
	futureCal, err := decodeCalendar(futureRaw)
	if err != nil {
		return nil, err
	}
	futureRaw = spliceEditorTimezones(futureRaw, nil, addedEventTimezones(futureCal, s.raw))
	future, err := inspectSplit(futureRaw)
	if err != nil {
		return nil, err
	}
	if fields.Start != nil || fields.End != nil || fields.Timezone != nil {
		future.Raw = refreshMutationTimezones(future.Raw, future.Recurring)
	}
	return future, nil
}

func inspectSplit(raw string) (*Payload, error) {
	payload, err := Inspect(raw)
	if err != nil {
		return nil, err
	}
	return &payload, nil
}

type splitRuleParts struct {
	lastPast, firstFuture occurrenceDate
	pastCount             int
}

func (s *seriesSelection) splitRule(ctx context.Context, value string, retainFuture bool, budget *int) (splitRuleParts, error) {
	var parts splitRuleParts
	through := s.pivot.wall.AddDate(0, 0, 2)
	if retainFuture {
		// The visitor stops at the first candidate in the future half, even
		// for an unbounded rule. The work cap also bounds historical counts.
		through = time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)
	}
	complete := walkRule(ctx, value, s.anchor, s.clock, through, budget, func(at occurrenceDate) bool {
		if at.at.Before(s.pivot.at) {
			parts.lastPast = at
			parts.pastCount++
			return true
		}
		parts.firstFuture = at
		return false
	})
	if err := ctx.Err(); err != nil {
		return parts, err
	}
	if (!complete && !parts.firstFuture.valid) || s.clocks.incomplete {
		return parts, ErrSeriesSplit
	}
	return parts, nil
}

func recurrenceLimit(at occurrenceDate) string {
	if at.date {
		return at.wall.Format("20060102")
	}
	if at.absolute {
		return at.at.Format(icalDateTime + "Z")
	}
	return at.wall.Format(icalDateTime)
}

func replaceRuleLimit(rule ical.Prop, name, limit string) contentEdit {
	var parts []string
	for _, part := range strings.Split(strings.TrimRight(rule.Value, ";"), ";") {
		key, _, _ := strings.Cut(part, "=")
		if !strings.EqualFold(key, "COUNT") && !strings.EqualFold(key, "UNTIL") {
			parts = append(parts, part)
		}
	}
	parts = append(parts, name+"="+limit)
	return contentEdit{keepHeader: true, lines: []string{strings.Join(parts, ";")}}
}

func keepRuleLimit(rule ical.Prop, pastCount int) contentEdit {
	if count, _ := strconv.Atoi(ruleParts(rule.Value)["COUNT"]); count > 0 {
		return replaceRuleLimit(rule, "COUNT", strconv.Itoa(count-pastCount))
	}
	return contentEdit{keepHeader: true, lines: []string{rule.Value}}
}

func (s *seriesSelection) partitionDates(prop ical.Prop) (left, right []string, first occurrenceDate, err error) {
	for _, value := range strings.Split(prop.Value, ",") {
		at, err := s.parseDateListValue(prop, value)
		if err != nil {
			return nil, nil, first, err
		}
		before := at.at.Before(s.pivot.at)
		if at.date && !s.pivot.date {
			day := dateFloor(s.pivot.wall)
			if prop.Name == ical.PropExceptionDates && at.wall.Equal(day) {
				// A legacy date-only exclusion affects both sides of an
				// intraday split. Exact overrides still take priority.
				left, right = append(left, value), append(right, value)
				continue
			}
			before = at.wall.Before(day)
		}
		if before {
			left = append(left, value)
			if !first.valid || at.at.Before(first.at) {
				first = at
			}
		} else {
			right = append(right, value)
		}
	}
	return left, right, first, nil
}

func (s *seriesSelection) parseDateListValue(prop ical.Prop, value string) (occurrenceDate, error) {
	prop.Value, _, _ = strings.Cut(value, "/")
	if prop.ValueType() == ical.ValuePeriod {
		zone := prop.Params.Get(ical.ParamTimezoneID)
		prop.Params = make(ical.Params)
		if zone != "" {
			prop.Params.Set(ical.ParamTimezoneID, zone)
		}
	}
	at, err := s.clocks.parse(&prop)
	if err != nil {
		return occurrenceDate{}, ErrSeriesSplit
	}
	if prop.Name == ical.PropExceptionDates && !at.date && !at.absolute && s.anchor.absolute {
		at = s.clock.resolve(at.wall)
	}
	return at, nil
}

func addDateList(edit contentEdit, prop ical.Prop, values []string) contentEdit {
	if len(values) == 0 {
		return edit
	}
	prop.Value = strings.Join(values, ",")
	edit.lines = append(edit.lines, propertyLine(prop))
	return edit
}

func propertyLine(prop ical.Prop) string {
	var out strings.Builder
	out.WriteString(prop.Name)
	for _, name := range slices.Sorted(maps.Keys(prop.Params)) {
		out.WriteString(";" + name + "=")
		for i, value := range prop.Params[name] {
			if i > 0 {
				out.WriteByte(',')
			}
			if strings.ContainsAny(value, ";:,") {
				value = `"` + value + `"`
			}
			out.WriteString(value)
		}
	}
	out.WriteString(":" + prop.Value)
	return out.String()
}

func (s *seriesSelection) rebaseMaster(at occurrenceDate) (string, error) {
	if at.key() == s.anchor.key() {
		return s.master.raw, nil
	}
	if at.date != s.anchor.date || at.absolute != s.anchor.absolute {
		return "", ErrSeriesSplit
	}
	if at.zone != s.anchor.zone {
		at = s.clock.fromInstant(at.at)
	}
	duration := s.clocks.duration(s.master.event, s.anchor, s.clock)
	return rebaseComponent(s.master, at, duration.apply(at, s.clock), false)
}

func (s *seriesSelection) patchSplitOverride(component eventComponent, fields Fields) (string, error) {
	// Keep the override's own timing unless it was explicitly edited.
	detached := editComponent(component.event, component.raw, clearSchedule())
	edited, err := Patch(s.object(detached), fields, false)
	if err != nil {
		return "", err
	}
	prop := component.event.Props.Get(ical.PropRecurrenceID)
	return editComponent(ical.Event{Component: ical.NewComponent(ical.CompEvent)}, calendarComponents(edited.Raw, ical.CompEvent)[0].raw,
		map[string]contentEdit{ical.PropRecurrenceID: {lines: []string{propertyLine(*prop)}}}), nil
}

func (s *seriesSelection) rebaseFields(fields Fields, anchor occurrenceDate) (Fields, error) {
	duration := s.clocks.duration(s.master.event, s.anchor, s.clock)
	end := duration.apply(anchor, s.clock)
	if fields.Start != nil {
		value, err := rebaseWallField(*fields.Start, s.start, anchor)
		if err != nil {
			return fields, err
		}
		fields.Start = &value
	}
	if fields.End != nil && *fields.End != "" {
		value, err := rebaseWallField(*fields.End, s.end, end)
		if err != nil {
			return fields, err
		}
		fields.End = &value
	}
	return withMovedEnd(fields, anchor, end, s.master.event.Props.Get(ical.PropDateTimeEnd) != nil), nil
}

func rebaseWallField(value string, selected, anchor occurrenceDate) (string, error) {
	if selected.wall.Equal(anchor.wall) {
		return value, nil
	}
	prop, _, err := editorDate(ical.PropDateTimeStart, value, "")
	if err != nil {
		return "", err
	}
	wall, err := recurrenceWall(prop)
	if err != nil {
		return "", err
	}
	return fieldWallTime(wall.Add(anchor.wall.Sub(selected.wall)), prop.ValueType() == ical.ValueDate), nil
}

func withMovedEnd(fields Fields, start, end occurrenceDate, hasEnd bool) Fields {
	if fields.Start == nil || fields.End != nil || !hasEnd {
		return fields
	}
	prop, _, err := editorDate(ical.PropDateTimeStart, *fields.Start, "")
	if err != nil || (prop.ValueType() == ical.ValueDate) != start.date {
		return fields
	}
	wall, err := recurrenceWall(prop)
	if err != nil || wall.Equal(start.wall) {
		return fields
	}
	value := fieldWallTime(end.wall.Add(wall.Sub(start.wall)), end.date)
	fields.End = &value
	return fields
}

func fieldWallTime(wall time.Time, date bool) string {
	if date {
		return wall.Format(time.DateOnly)
	}
	return wall.Format("2006-01-02T15:04:05")
}

func (s *seriesSelection) rangeContinuation(component eventComponent, boundary, start, end occurrenceDate, fields Fields) (string, error) {
	raw, err := rebaseComponent(component, start, end, false)
	if err != nil {
		return "", err
	}
	rid, err := s.identity(ical.PropRecurrenceID, boundary)
	if err != nil {
		return "", err
	}
	raw = editComponent(component.event, raw, map[string]contentEdit{
		ical.PropRecurrenceID: {lines: []string{rangeIDLine(rid)}},
	})
	cal, err := decodeCalendar(s.object(raw))
	if err != nil {
		return "", err
	}
	component.raw, component.event = raw, cal.Events()[0]
	return s.patchSplitOverride(component, withMovedEnd(fields, start, end, component.event.Props.Get(ical.PropDateTimeEnd) != nil))
}

func rangeIDLine(line string) string {
	return strings.Replace(line, "RECURRENCE-ID", "RECURRENCE-ID;RANGE=THISANDFUTURE", 1)
}
