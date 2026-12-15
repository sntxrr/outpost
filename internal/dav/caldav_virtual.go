package dav

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

const (
	// BirthdaysDisplayName is the CalDAV displayname of the built-in Birthdays collection.
	BirthdaysDisplayName = "Birthdays"
	// BirthdaysColor is the CalDAV apple:calendar-color base hex for Birthdays.
	BirthdaysColor = "#a855f7"

	// TasksDisplayName is the CalDAV displayname of the built-in Tasks collection.
	TasksDisplayName = "Tasks"
	// TasksColor is the CalDAV apple:calendar-color base hex for Tasks.
	TasksColor = "#0891b2"
)

// VirtualCalendarPreferences describes which built-in read-only virtual
// calendars are enabled and exposed over CalDAV for a Workspace.
type VirtualCalendarPreferences struct {
	BirthdaysEnabled    bool
	BirthdaysDAVExposed bool
	TasksEnabled        bool
	TasksDAVExposed     bool
	CalendarTimezone    string
}

// VirtualCalendarPreferencesFunc loads a Workspace's virtual calendar
// preferences inside the caller's read transaction.
type VirtualCalendarPreferencesFunc func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (VirtualCalendarPreferences, error)

type virtualCalendar struct {
	kind        string
	slug        string
	displayName string
	color       string
	order       int64
	state       virtualdav.State
	calendarTZ  string
}

type virtualEvent struct {
	name       string
	etag       string
	byteLength int64
	ical       string
}

func isVirtualCalendarSlug(slug string) bool {
	return slug == virtualdav.SlugBirthdays || slug == virtualdav.SlugTasks
}

func (d calDAVRequest) isVirtualCalendar() bool {
	return d.target.kind >= davCalendarResource && isVirtualCalendarSlug(d.target.slug)
}

func (d calDAVRequest) ensureTasksRollover(ctx context.Context) error {
	if d.handler.tasks == nil || d.handler.virtualPrefs == nil {
		return nil
	}
	prefs, err := d.handler.virtualPrefs(ctx, d.handler.store.Queries(), d.caller.workspaceID)
	if err != nil {
		return err
	}
	if !prefs.TasksEnabled || !prefs.TasksDAVExposed {
		return nil
	}
	return d.handler.tasks.EnsureTasksDAVRollover(ctx, d.caller.workspaceID, prefs.CalendarTimezone, func(txCtx context.Context, q *sqlcgen.Queries) (string, error) {
		txPrefs, pErr := d.virtualPrefsTx(txCtx, q)
		if pErr != nil {
			return "", pErr
		}
		return txPrefs.CalendarTimezone, nil
	})
}

func (d calDAVRequest) virtualPrefsTx(ctx context.Context, q *sqlcgen.Queries) (VirtualCalendarPreferences, error) {
	if d.handler.virtualPrefs == nil {
		return VirtualCalendarPreferences{}, nil
	}
	return d.handler.virtualPrefs(ctx, q, d.caller.workspaceID)
}

func (d calDAVRequest) exposedVirtualCalendarsTx(ctx context.Context, q *sqlcgen.Queries) ([]virtualCalendar, error) {
	prefs, err := d.virtualPrefsTx(ctx, q)
	if err != nil {
		return nil, err
	}
	var out []virtualCalendar
	if prefs.BirthdaysEnabled && prefs.BirthdaysDAVExposed {
		state, err := virtualdav.ReadStateTx(ctx, q, d.caller.workspaceID, virtualdav.KindBirthdays)
		if err != nil {
			return nil, err
		}
		out = append(out, virtualCalendar{
			kind:        virtualdav.KindBirthdays,
			slug:        virtualdav.SlugBirthdays,
			displayName: BirthdaysDisplayName,
			color:       BirthdaysColor,
			order:       0,
			state:       state,
		})
	}
	if d.handler.tasks != nil && prefs.TasksEnabled && prefs.TasksDAVExposed {
		state, err := virtualdav.ReadStateTx(ctx, q, d.caller.workspaceID, virtualdav.KindTasks)
		if err != nil {
			return nil, err
		}
		out = append(out, virtualCalendar{
			kind:        virtualdav.KindTasks,
			slug:        virtualdav.SlugTasks,
			displayName: TasksDisplayName,
			color:       TasksColor,
			order:       1,
			state:       state,
			calendarTZ:  prefs.CalendarTimezone,
		})
	}
	return out, nil
}

func (d calDAVRequest) virtualCalendarTx(ctx context.Context, q *sqlcgen.Queries, slug string) (virtualCalendar, error) {
	switch slug {
	case virtualdav.SlugBirthdays:
		prefs, err := d.virtualPrefsTx(ctx, q)
		if err != nil {
			return virtualCalendar{}, err
		}
		if !prefs.BirthdaysEnabled || !prefs.BirthdaysDAVExposed {
			return virtualCalendar{}, sql.ErrNoRows
		}
		state, err := virtualdav.ReadStateTx(ctx, q, d.caller.workspaceID, virtualdav.KindBirthdays)
		if err != nil {
			return virtualCalendar{}, err
		}
		return virtualCalendar{
			kind:        virtualdav.KindBirthdays,
			slug:        virtualdav.SlugBirthdays,
			displayName: BirthdaysDisplayName,
			color:       BirthdaysColor,
			order:       0,
			state:       state,
		}, nil
	case virtualdav.SlugTasks:
		if d.handler.tasks == nil {
			return virtualCalendar{}, sql.ErrNoRows
		}
		prefs, err := d.virtualPrefsTx(ctx, q)
		if err != nil {
			return virtualCalendar{}, err
		}
		if !prefs.TasksEnabled || !prefs.TasksDAVExposed {
			return virtualCalendar{}, sql.ErrNoRows
		}
		state, err := virtualdav.ReadStateTx(ctx, q, d.caller.workspaceID, virtualdav.KindTasks)
		if err != nil {
			return virtualCalendar{}, err
		}
		return virtualCalendar{
			kind:        virtualdav.KindTasks,
			slug:        virtualdav.SlugTasks,
			displayName: TasksDisplayName,
			color:       TasksColor,
			order:       1,
			state:       state,
			calendarTZ:  prefs.CalendarTimezone,
		}, nil
	default:
		return virtualCalendar{}, sql.ErrNoRows
	}
}

func (d calDAVRequest) virtualEventTx(ctx context.Context, q *sqlcgen.Queries, vcal virtualCalendar, name string) (virtualEvent, error) {
	switch vcal.kind {
	case virtualdav.KindBirthdays:
		member, err := contacts.BirthdayDAVMemberTx(ctx, q, d.caller.workspaceID, name)
		if err != nil {
			return virtualEvent{}, err
		}
		return virtualEvent{
			name:       member.Name,
			etag:       member.ETag,
			byteLength: int64(len(member.ICal)),
			ical:       member.ICal,
		}, nil
	case virtualdav.KindTasks:
		if d.handler.tasks == nil {
			return virtualEvent{}, sql.ErrNoRows
		}
		member, err := tasks.TaskDAVMemberTx(ctx, q, d.caller.workspaceID, name, vcal.calendarTZ, d.handler.tasks.Clock().Now())
		if err != nil {
			return virtualEvent{}, err
		}
		return virtualEvent{
			name:       member.Name,
			etag:       member.ETag,
			byteLength: int64(len(member.ICal)),
			ical:       member.ICal,
		}, nil
	default:
		return virtualEvent{}, sql.ErrNoRows
	}
}

func (d calDAVRequest) walkVirtualEventsTx(ctx context.Context, q *sqlcgen.Queries, vcal virtualCalendar, fn func(virtualEvent) error) error {
	switch vcal.kind {
	case virtualdav.KindBirthdays:
		return contacts.WalkBirthdayDAVMembersTx(ctx, q, d.caller.workspaceID, func(member contacts.BirthdayDAVMember) error {
			return fn(virtualEvent{
				name:       member.Name,
				etag:       member.ETag,
				byteLength: int64(len(member.ICal)),
				ical:       member.ICal,
			})
		})
	case virtualdav.KindTasks:
		if d.handler.tasks == nil {
			return sql.ErrNoRows
		}
		return tasks.WalkTaskDAVMembersTx(ctx, q, d.caller.workspaceID, vcal.calendarTZ, d.handler.tasks.Clock().Now(), func(member tasks.TaskDAVMember) error {
			return fn(virtualEvent{
				name:       member.Name,
				etag:       member.ETag,
				byteLength: int64(len(member.ICal)),
				ical:       member.ICal,
			})
		})
	default:
		return sql.ErrNoRows
	}
}

func (d calDAVRequest) virtualSyncToken(vcal virtualCalendar, revision int64) string {
	return virtualdav.SyncToken(calDAVSyncScheme, vcal.kind, d.caller.workspaceID, vcal.state.TokenEpoch, revision)
}

func (d calDAVRequest) virtualCollectionETag(vcal virtualCalendar) string {
	return virtualdav.CollectionETag(vcal.kind, d.caller.workspaceID, vcal.state.TokenEpoch, vcal.state.Revision)
}

func (d calDAVRequest) checkVirtualVisible(ctx context.Context) error {
	return d.handler.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := d.virtualCalendarTx(ctx, q, d.target.slug)
		return err
	})
}

func (d calDAVRequest) readVirtualEvent(w http.ResponseWriter, r *http.Request) error {
	if d.target.slug == virtualdav.SlugTasks {
		if err := d.ensureTasksRollover(r.Context()); err != nil {
			return err
		}
	}
	var ev virtualEvent
	err := d.handler.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		vcal, err := d.virtualCalendarTx(ctx, q, d.target.slug)
		if err != nil {
			return err
		}
		ev, err = d.virtualEventTx(ctx, q, vcal, d.target.name)
		if err != nil {
			return err
		}
		_, err = d.checkVirtualDAVIf(r, q, vcal, ev.etag)
		return err
	})
	if err != nil {
		return err
	}
	w.Header().Set("ETag", ev.etag)
	status := davPreconditionStatus(r, ev.etag, false, false)
	if status == http.StatusNotModified {
		w.WriteHeader(status)
		return nil
	}
	if status != 0 {
		return davFailure{status: status}
	}
	w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(ev.ical)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = io.WriteString(w, ev.ical)
	}
	return nil
}

func (d calDAVRequest) reportVirtual(w http.ResponseWriter, r *http.Request, doc Element, raw []byte) error {
	var handler func(context.Context, *sqlcgen.Queries, virtualCalendar) (MultiStatus, error)
	switch doc.XMLName {
	case calDAVProperty("calendar-query").XMLName:
		handler = func(ctx context.Context, q *sqlcgen.Queries, vcal virtualCalendar) (MultiStatus, error) {
			return d.queryVirtualCalendar(ctx, q, vcal, doc, r.Header.Get("Depth"))
		}
	case calDAVProperty("calendar-multiget").XMLName:
		if d.target.kind == davCalendarResource {
			handler = func(ctx context.Context, q *sqlcgen.Queries, vcal virtualCalendar) (MultiStatus, error) {
				return d.multigetVirtualCalendar(ctx, q, vcal, doc, r.Host)
			}
		}
	case Property("sync-collection").XMLName:
		if d.target.kind == davCalendarResource {
			handler = func(ctx context.Context, q *sqlcgen.Queries, vcal virtualCalendar) (MultiStatus, error) {
				return d.syncVirtualCalendar(ctx, q, vcal, r, doc, raw)
			}
		}
	}
	if handler == nil {
		return davFailure{status: http.StatusForbidden, condition: Property("supported-report")}
	}
	if d.target.slug == virtualdav.SlugTasks {
		if err := d.ensureTasksRollover(r.Context()); err != nil {
			return err
		}
	}
	var response MultiStatus
	if err := d.handler.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		vcal, err := d.virtualCalendarTx(ctx, q, d.target.slug)
		if err != nil {
			return err
		}
		if err := d.checkReadVirtualDAVIf(r, q, vcal); err != nil {
			return err
		}
		response, err = handler(ctx, q, vcal)
		return err
	}); err != nil {
		return err
	}
	return WriteXML(w, http.StatusMultiStatus, response)
}

func (d calDAVRequest) reportVirtualEvent(req PropertyRequest, href string, ev virtualEvent) Response {
	props := d.eventDAVPropertiesWithETag(ev.etag, ev.byteLength)
	if _, ok := req.Requested(calendarDataName); ok {
		data := calDAVProperty("calendar-data")
		data.Text = ev.ical
		props = append(props, data)
	}
	return req.Response(href, props)
}

func (d calDAVRequest) queryVirtualCalendar(requestCtx context.Context, q *sqlcgen.Queries, vcal virtualCalendar, doc Element, depth string) (_ MultiStatus, err error) {
	const queryTimeout = 5 * time.Second
	const maxMetadataMatches = 4096
	const maxCalendarScanBytes = 128 << 20

	ctx, cancel := context.WithTimeout(requestCtx, queryTimeout)
	defer cancel()
	defer func() {
		if ctx.Err() == context.DeadlineExceeded && requestCtx.Err() == nil {
			err = davReportLimit()
		}
	}()
	var out MultiStatus
	switch depth {
	case "", "0", "1", "infinity":
	default:
		return out, davFailure{status: http.StatusBadRequest}
	}
	req, children, err := reportProperties(doc)
	if err != nil {
		return out, err
	}
	query, err := readCalendarQuery(ctx, children)
	if err != nil {
		return out, err
	}
	_, withData := req.Requested(calendarDataName)
	maxMatches := maxMetadataMatches
	if withData {
		maxMatches = maxDAVReportMembers
	}
	var returnBytes, scannedBytes int
	addIfMatch := func(href string, ev virtualEvent) error {
		if query.never {
			return nil
		}
		if query.rangeFilter != nil {
			scannedBytes += len(ev.ical)
			if scannedBytes > maxCalendarScanBytes {
				return davReportLimit()
			}
			match, complete, err := query.rangeFilter.Matches(ctx, ev.ical)
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err == nil && complete && !match {
				return nil
			}
		}
		if withData {
			returnBytes += len(ev.ical)
		}
		if len(out.Responses) == maxMatches || returnBytes > maxDAVReportData {
			return davReportLimit()
		}
		out.Responses = append(out.Responses, d.reportVirtualEvent(req, href, ev))
		return nil
	}
	if d.target.kind == davEventResource {
		ev, err := d.virtualEventTx(ctx, q, vcal, d.target.name)
		if err != nil {
			return out, err
		}
		err = addIfMatch(d.target.href, ev)
		return out, err
	}
	if query.never || depth == "" || depth == "0" {
		return out, nil
	}
	err = d.walkVirtualEventsTx(ctx, q, vcal, func(ev virtualEvent) error {
		href := d.target.href + url.PathEscape(ev.name)
		return addIfMatch(href, ev)
	})
	return out, err
}

func (d calDAVRequest) multigetVirtualCalendar(ctx context.Context, q *sqlcgen.Queries, vcal virtualCalendar, doc Element, host string) (MultiStatus, error) {
	var out MultiStatus
	req, hrefs, err := reportProperties(doc)
	if err != nil {
		return out, err
	}
	if len(hrefs) == 0 {
		return out, davFailure{status: http.StatusBadRequest}
	}
	if len(hrefs) > maxDAVReportMembers {
		return out, davReportLimit()
	}
	_, withData := req.Requested(calendarDataName)
	size := 0
	for _, href := range hrefs {
		path, target, err := d.reportHref(href, host)
		if err != nil {
			return out, err
		}
		if target.kind != davEventResource || target.slug != vcal.slug {
			out.Responses = append(out.Responses, StatusResponse(path, http.StatusNotFound))
			continue
		}
		ev, err := d.virtualEventTx(ctx, q, vcal, target.name)
		if errors.Is(err, sql.ErrNoRows) {
			out.Responses = append(out.Responses, StatusResponse(path, http.StatusNotFound))
			continue
		}
		if err != nil {
			return out, err
		}
		if withData {
			size += len(ev.ical)
			if size > maxDAVReportData {
				return out, davReportLimit()
			}
		}
		out.Responses = append(out.Responses, d.reportVirtualEvent(req, path, ev))
	}
	return out, nil
}

func (d calDAVRequest) syncVirtualCalendar(ctx context.Context, q *sqlcgen.Queries, vcal virtualCalendar, r *http.Request, doc Element, raw []byte) (MultiStatus, error) {
	var out MultiStatus
	syncReq, err := d.parseSyncCollection(r, doc, raw, reportProperties)
	if err != nil {
		return out, err
	}
	req, limit, value := syncReq.props, syncReq.limit, syncReq.token
	after, ok := virtualdav.ParseSyncToken(value, calDAVSyncScheme, vcal.kind, d.caller.workspaceID, vcal.state.TokenEpoch, vcal.state.Revision)
	if !ok {
		return out, davFailure{status: http.StatusForbidden, condition: Property("valid-sync-token")}
	}
	_, withData := req.Requested(calendarDataName)
	pageSize := limit + 1
	if withData {
		pageSize = min(pageSize, maxDAVReportData/maxDAVEventBytes+1)
	}
	rows, err := q.ListVirtualDAVChanges(ctx, sqlcgen.ListVirtualDAVChangesParams{
		WorkspaceID:   d.caller.workspaceID,
		Kind:          vcal.kind,
		AfterRevision: after,
		Initial:       value == "",
		PageSize:      pageSize,
	})
	if err != nil {
		return out, err
	}
	bytes := 0
	included := int64(0)
	lastRev := after
	next := vcal.state.Revision
	truncated := false
	for _, row := range rows {
		href := d.target.href + url.PathEscape(row.Name)
		var ev virtualEvent
		live := !row.Deleted
		if live {
			ev, err = d.virtualEventTx(ctx, q, vcal, row.Name)
			if errors.Is(err, sql.ErrNoRows) {
				if value == "" {
					lastRev = row.Revision
					continue
				}
				live = false
			} else if err != nil {
				return out, err
			}
		}
		rowBytes := 0
		if live && withData {
			rowBytes = len(ev.ical)
		}
		if included == limit || bytes+rowBytes > maxDAVReportData || (withData && included == pageSize-1) {
			if included == 0 {
				return out, davReportLimit()
			}
			next = lastRev
			truncated = true
			out.Responses = append(out.Responses, StatusResponse(d.target.href, http.StatusInsufficientStorage, Property("number-of-matches-within-limits")))
			break
		}
		if live {
			out.Responses = append(out.Responses, d.reportVirtualEvent(req, href, ev))
		} else {
			out.Responses = append(out.Responses, StatusResponse(href, http.StatusNotFound))
		}
		bytes += rowBytes
		included++
		lastRev = row.Revision
	}
	if !truncated && int64(len(rows)) == pageSize {
		next = lastRev
		out.Responses = append(out.Responses, StatusResponse(d.target.href, http.StatusInsufficientStorage, Property("number-of-matches-within-limits")))
	}
	out.SyncToken = d.virtualSyncToken(vcal, next)
	return out, nil
}
