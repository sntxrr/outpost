package dav

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/xml"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	maxDAVReportMembers = 512
	maxDAVReportData    = 16 << 20
	maxDAVLogBodyBytes  = 4 << 10
)

var calendarDataName = calDAVProperty("calendar-data").XMLName

func (d calDAVRequest) report(w http.ResponseWriter, r *http.Request) error {
	doc, raw, err := d.readDAVDocument(w, r)
	if err != nil {
		return err
	}
	if d.isVirtualCalendar() {
		return d.reportVirtual(w, r, doc, raw)
	}
	var handler func(context.Context, *sqlcgen.Queries, sqlcgen.Calendar) (MultiStatus, error)
	switch doc.XMLName {
	case calDAVProperty("calendar-query").XMLName:
		handler = func(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar) (MultiStatus, error) {
			return d.queryCalendar(ctx, q, cal, doc, r.Header.Get("Depth"))
		}
	case calDAVProperty("calendar-multiget").XMLName:
		if d.target.kind == davCalendarResource {
			handler = func(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar) (MultiStatus, error) {
				return d.multigetCalendar(ctx, q, cal, doc, r.Host)
			}
		}
	case Property("sync-collection").XMLName:
		if d.target.kind == davCalendarResource {
			handler = func(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar) (MultiStatus, error) {
				return d.syncCalendar(ctx, q, cal, r, doc, raw)
			}
		}
	}
	if handler == nil {
		return davFailure{status: http.StatusForbidden, condition: Property("supported-report")}
	}
	var response MultiStatus
	if err := d.handler.store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		cal, err := d.calendar(ctx, q)
		if err != nil {
			return err
		}
		if err := d.checkReadDAVIf(r, q, cal); err != nil {
			return err
		}
		response, err = handler(ctx, q, cal)
		return err
	}); err != nil {
		return err
	}
	return WriteXML(w, http.StatusMultiStatus, response)
}

func truncateDAVLogBody(raw []byte) (string, bool) {
	if len(raw) <= maxDAVLogBodyBytes {
		return string(raw), false
	}
	n := maxDAVLogBodyBytes
	for n > maxDAVLogBodyBytes-utf8.UTFMax && !utf8.RuneStart(raw[n]) {
		n--
	}
	if !utf8.RuneStart(raw[n]) {
		n = maxDAVLogBodyBytes
	}
	return string(raw[:n]), true
}

// isSyncCollectionXML reports whether raw starts with a DAV sync-collection
// root element, even when the rest of the document fails to parse. Other DAV
// documents (PROPPATCH, queries, multigets) can carry private Workspace content
// such as calendar names, search terms, or object hrefs and must not be logged.
func isSyncCollectionXML(raw []byte) bool {
	d := xml.NewDecoder(bytes.NewReader(raw))
	for {
		tok, err := d.Token()
		if err != nil {
			return false
		}
		if start, ok := tok.(xml.StartElement); ok {
			return start.Name == Property("sync-collection").XMLName
		}
	}
}

func (d calDAVRequest) logDAVBadRequest(r *http.Request, op string, raw []byte, logBody bool, cause error) {
	if d.handler == nil || d.handler.logger == nil {
		return
	}
	attrs := []any{
		"method", r.Method,
		"op", op,
		"depth", r.Header.Get("Depth"),
		"body_bytes", len(raw),
	}
	if logBody {
		body, truncated := truncateDAVLogBody(raw)
		attrs = append(attrs, "body", body, "body_truncated", truncated)
	}
	if cause != nil {
		attrs = append(attrs, "error", cause)
	}
	logging.FromContext(r.Context(), d.handler.logger).WarnContext(r.Context(), "DAV request rejected", attrs...)
}

func (d calDAVRequest) readDAVDocument(w http.ResponseWriter, r *http.Request) (Element, []byte, error) {
	raw, err := readDAVBody(w, r, maxDAVPropertyBytes)
	if err != nil {
		var failure davFailure
		if errors.As(err, &failure) && failure.status == http.StatusBadRequest {
			op := failure.reason
			if op == "" {
				op = "read_body_failed"
			}
			d.logDAVBadRequest(r, op, nil, false, failure.cause)
		}
		return Element{}, nil, err
	}
	if r.Header.Get("Content-Type") != "" && !hasDAVMediaType(r, "application/xml", "text/xml") {
		return Element{}, nil, davFailure{status: http.StatusUnsupportedMediaType}
	}
	doc, err := ReadElement(raw)
	if err != nil {
		logBody := r.Method == "REPORT" && isSyncCollectionXML(raw)
		var cause error
		if logBody {
			cause = err
		}
		d.logDAVBadRequest(r, "invalid_xml", raw, logBody, cause)
		return doc, nil, davFailure{status: http.StatusBadRequest}
	}
	return doc, raw, nil
}

// Report marshalling allows at most one property selection. The CalDAV and
// CardDAV reports default to allprop.
func reportSelection(doc Element) (req PropertyRequest, children []Element, err error) {
	seen := false
	for _, child := range doc.Children {
		selection, ok := SelectProperties(child)
		if !ok {
			children = append(children, child)
			continue
		}
		if seen {
			return req, nil, davFailure{status: http.StatusBadRequest, reason: "multiple_property_selections"}
		}
		req, seen = selection, true
	}
	if !seen {
		req, _ = SelectProperties(Property("allprop"))
	}
	return req, children, nil
}

// Calendar data is delivered only by explicit request.
func reportProperties(doc Element) (req PropertyRequest, children []Element, err error) {
	req, children, err = reportSelection(doc)
	if err != nil {
		return req, nil, err
	}
	if data, ok := req.Requested(calendarDataName); ok {
		if len(data.Children) != 0 || strings.TrimSpace(data.Text) != "" {
			return req, nil, calDAVError(http.StatusForbidden, "supported-calendar-data")
		}
		for _, attribute := range data.Attrs {
			if (attribute.Name.Local == "content-type" && attribute.Value != "text/calendar") ||
				(attribute.Name.Local == "version" && attribute.Value != "2.0") {
				return req, nil, calDAVError(http.StatusForbidden, "supported-calendar-data")
			}
		}
	}
	return req, children, nil
}

func davReportLimit() davFailure {
	return davFailure{status: http.StatusInsufficientStorage, condition: Property("number-of-matches-within-limits")}
}

func (d calDAVRequest) multigetCalendar(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar, doc Element, host string) (MultiStatus, error) {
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
		if target.kind != davEventResource || target.slug != cal.Slug {
			out.Responses = append(out.Responses, StatusResponse(path, http.StatusNotFound))
			continue
		}
		member := d
		member.target = target
		event, err := member.event(ctx, q, cal.ID)
		if errors.Is(err, sql.ErrNoRows) {
			out.Responses = append(out.Responses, StatusResponse(path, http.StatusNotFound))
			continue
		}
		if err != nil {
			return out, err
		}
		if withData {
			size += len(event.Ical)
			if size > maxDAVReportData {
				return out, davReportLimit()
			}
		}
		out.Responses = append(out.Responses, d.reportEvent(req, path, event.ID, event.Version, int64(len(event.Ical)), event.Ical))
	}
	return out, nil
}

// reportHref reads one multiget href. A foreign or unknown href returns the
// zero resource so the caller reports it as missing.
func (d calDAVRequest) reportHref(href Element, host string) (string, davResource, error) {
	if href.XMLName != Property("href").XMLName || len(href.Children) != 0 {
		return "", davResource{}, davFailure{status: http.StatusBadRequest}
	}
	u, err := url.Parse(strings.TrimSpace(href.Text))
	if err != nil || u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		!strings.HasPrefix(u.EscapedPath(), "/") || (u.IsAbs() && u.Scheme != "https" && u.Scheme != "http") {
		return "", davResource{}, davFailure{status: http.StatusBadRequest}
	}
	path := u.EscapedPath()
	target, err := parseDAVPath(path, d.handle)
	if err != nil || (u.Host != "" && !strings.EqualFold(u.Host, host)) {
		return path, davResource{}, nil
	}
	return path, target, nil
}

func (d calDAVRequest) reportEvent(req PropertyRequest, href, eventID string, version, size int64, raw string) Response {
	props := d.eventDAVProperties(eventID, version, size)
	if _, ok := req.Requested(calendarDataName); ok {
		data := calDAVProperty("calendar-data")
		data.Text = raw
		props = append(props, data)
	}
	return req.Response(href, props)
}

const (
	calDAVSyncScheme  = "urn:outpost:caldav:sync:"
	cardDAVSyncScheme = "urn:outpost:carddav:sync:"
)

func davSyncToken(collectionID string, revision int64) string {
	return calDAVSyncScheme + collectionID + ":" + strconv.FormatInt(revision, 10)
}

func cardDAVSyncToken(collectionID string, revision int64) string {
	return cardDAVSyncScheme + collectionID + ":" + strconv.FormatInt(revision, 10)
}

// parseDAVSyncToken returns the revision after which to report changes. A
// token from another scheme, collection or a future revision, including one
// from a deleted and recreated collection, is invalid.
func parseDAVSyncToken(value, scheme, collectionID string, current int64) (int64, error) {
	if value == "" {
		return 0, nil
	}
	prefix, rev, ok := strings.Cut(value, collectionID+":")
	version, err := strconv.ParseInt(rev, 10, 64)
	if !ok || prefix != scheme || err != nil || version < 0 || version > current ||
		value != scheme+collectionID+":"+strconv.FormatInt(version, 10) {
		return 0, davFailure{status: http.StatusForbidden, condition: Property("valid-sync-token")}
	}
	return version, nil
}

type syncCollectionRequest struct {
	props PropertyRequest
	token string
	limit int64
}

func hasChildElement(doc Element, name xml.Name) bool {
	for _, child := range doc.Children {
		if child.XMLName == name {
			return true
		}
	}
	return false
}

// readSyncCollection validates an RFC 6578 report body. selection reads the
// property selection, including any protocol-specific data property. Depth 1
// is treated as Depth 0, unknown child elements are ignored, and a missing
// sync-level defaults to 1 for compatibility with Apple CoreDAV / iOS clients.
func readSyncCollection(doc Element, depth string, selection func(Element) (PropertyRequest, []Element, error)) (syncCollectionRequest, error) {
	var out syncCollectionRequest
	switch strings.TrimSpace(depth) {
	case "", "0", "1":
	default:
		return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_invalid_depth"}
	}
	req, children, err := selection(doc)
	if err != nil {
		return out, err
	}
	limit := int64(maxDAVReportMembers)
	var token, level *Element
	limited := false
	for i := range children {
		el := &children[i]
		switch el.XMLName {
		case Property("sync-token").XMLName:
			if token != nil {
				return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_duplicate_sync_token"}
			}
			if len(el.Children) != 0 {
				return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_malformed_sync_token"}
			}
			token = el
		case Property("sync-level").XMLName:
			if level != nil {
				return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_duplicate_sync_level"}
			}
			if len(el.Children) != 0 {
				return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_malformed_sync_level"}
			}
			level = el
		case Property("limit").XMLName:
			if limited {
				return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_duplicate_limit"}
			}
			if len(el.Children) != 1 || el.Children[0].XMLName != Property("nresults").XMLName || len(el.Children[0].Children) != 0 {
				return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_malformed_limit"}
			}
			n, err := strconv.ParseInt(strings.TrimSpace(el.Children[0].Text), 10, 64)
			if err != nil || n <= 0 {
				return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_malformed_limit"}
			}
			limited = true
			limit = min(n, limit)
		default:
			// Ignore unknown extension elements sent by DAV clients.
		}
	}
	if token == nil {
		return out, davFailure{status: http.StatusBadRequest, reason: "sync_collection_missing_sync_token"}
	}
	if !req.HasExplicitProperties() {
		reason := "sync_collection_missing_prop"
		if req.PropName != nil {
			reason = "sync_collection_unsupported_propname"
		} else if hasChildElement(doc, Property("allprop").XMLName) {
			reason = "sync_collection_unsupported_allprop"
		}
		return out, davFailure{status: http.StatusBadRequest, reason: reason}
	}
	levelText := "1"
	if level != nil {
		levelText = strings.TrimSpace(level.Text)
	}
	if levelText != "1" && levelText != "infinite" {
		return out, davFailure{status: http.StatusForbidden, condition: Property("sync-traversal-supported")}
	}
	return syncCollectionRequest{props: req, token: strings.TrimSpace(token.Text), limit: limit}, nil
}

func (d calDAVRequest) parseSyncCollection(r *http.Request, doc Element, raw []byte, selection func(Element) (PropertyRequest, []Element, error)) (syncCollectionRequest, error) {
	req, err := readSyncCollection(doc, r.Header.Get("Depth"), selection)
	if err != nil {
		var failure davFailure
		if errors.As(err, &failure) && failure.status == http.StatusBadRequest {
			op := failure.reason
			if op == "" {
				op = "invalid_sync_collection"
			}
			d.logDAVBadRequest(r, op, raw, true, failure.cause)
		}
		return req, err
	}
	return req, nil
}

func (d calDAVRequest) syncCalendar(ctx context.Context, q *sqlcgen.Queries, cal sqlcgen.Calendar, r *http.Request, doc Element, raw []byte) (MultiStatus, error) {
	var out MultiStatus
	sync, err := d.parseSyncCollection(r, doc, raw, reportProperties)
	if err != nil {
		return out, err
	}
	req, limit, value := sync.props, sync.limit, sync.token
	after, err := parseDAVSyncToken(value, calDAVSyncScheme, cal.ID, cal.DavRevision)
	if err != nil {
		return out, err
	}
	_, withData := req.Requested(calendarDataName)
	pageSize := limit + 1
	if withData {
		// Bound raw payloads held by the query as well as the response.
		pageSize = min(pageSize, maxDAVReportData/maxDAVEventBytes+1)
	}
	rows, err := q.ListDAVCalendarChanges(ctx, sqlcgen.ListDAVCalendarChangesParams{
		WorkspaceID: cal.WorkspaceID, CalendarID: cal.ID, AfterRevision: after,
		Initial: value == "", IncludeData: withData, PageSize: pageSize,
	})
	if err != nil {
		return out, err
	}
	bytes := 0
	next := cal.DavRevision
	for i, row := range rows {
		bytes += len(row.Ical)
		if int64(i) == limit || bytes > maxDAVReportData || (withData && int64(i) == pageSize-1) {
			if i == 0 {
				// One legacy or imported object can exceed the response budget.
				return out, davReportLimit()
			}
			next = rows[i-1].Revision
			out.Responses = append(out.Responses, StatusResponse(d.target.href, http.StatusInsufficientStorage, Property("number-of-matches-within-limits")))
			break
		}
		href := d.target.href + url.PathEscape(row.Name)
		if row.EventID.Valid {
			out.Responses = append(out.Responses, d.reportEvent(req, href, row.EventID.String, row.Version, row.ByteLength, row.Ical))
		} else {
			out.Responses = append(out.Responses, StatusResponse(href, http.StatusNotFound))
		}
	}
	out.SyncToken = davSyncToken(cal.ID, next)
	return out, nil
}
