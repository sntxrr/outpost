package dav_test

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

type failingBodyReader struct {
	err error
}

func (f failingBodyReader) Read([]byte) (int, error) { return 0, f.err }
func (f failingBodyReader) Close() error             { return nil }

func TestSyncCollectionIOSCompatibility(t *testing.T) {
	t.Parallel()
	h := newDAVHarnessWithOptions(t, nil, func(context.Context, *sqlcgen.Queries, string) (dav.VirtualCalendarPreferences, error) {
		return dav.VirtualCalendarPreferences{
			BirthdaysEnabled:    true,
			BirthdaysDAVExposed: true,
		}, nil
	})

	bookPath := "/dav/alice/contacts/" + h.bookSlug + "/"
	calPath := "/dav/alice/calendars/" + h.calendarSlug + "/"
	virtualPath := "/dav/alice/calendars/_birthdays/"

	cardV1 := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ios-sync-1\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nBDAY:1815-12-10\r\nEND:VCARD\r\n"
	cardV2 := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ios-sync-2\r\nFN:Grace Hopper\r\nN:Hopper;Grace;;;\r\nEND:VCARD\r\n"
	eventV1 := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VEVENT\r\nUID:ios-evt-1\r\nDTSTAMP:20270501T100000Z\r\nDTSTART:20270510T140000Z\r\nDTEND:20270510T150000Z\r\nSUMMARY:Initial Event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	eventV2 := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VEVENT\r\nUID:ios-evt-2\r\nDTSTAMP:20270501T100000Z\r\nDTSTART:20270511T140000Z\r\nDTEND:20270511T150000Z\r\nSUMMARY:Added Event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

	rec := h.doBasic(t, http.MethodPut, bookPath+"ada.vcf", "rw-pass", cardV1, map[string]string{
		"Content-Type":  "text/vcard; charset=utf-8",
		"If-None-Match": "*",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("PUT initial card: got %d %s", rec.Code, rec.Body.String())
	}
	rec = h.doBasic(t, http.MethodPut, calPath+"evt1.ics", "rw-pass", eventV1, map[string]string{
		"Content-Type":  "text/calendar; charset=utf-8",
		"If-None-Match": "*",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("PUT initial event: got %d %s", rec.Code, rec.Body.String())
	}

	runSync := func(t *testing.T, path, depth, body string) dav.MultiStatus {
		t.Helper()
		headers := map[string]string{"Content-Type": "text/xml; charset=utf-8"}
		if depth != "" {
			headers["Depth"] = depth
		}
		rec := h.doBasic(t, "REPORT", path, "rw-pass", body, headers)
		if rec.Code != http.StatusMultiStatus {
			t.Fatalf("REPORT %s (Depth=%q): got %d %s", path, depth, rec.Code, rec.Body.String())
		}
		var ms dav.MultiStatus
		if err := xml.Unmarshal(rec.Body.Bytes(), &ms); err != nil {
			t.Fatalf("unmarshal multistatus: %v\n%s", err, rec.Body.String())
		}
		return ms
	}

	// 1. iOS Contacts initial sync: Depth: 1, no <sync-level>, unknown Apple/vendor child element.
	iosCardInit := `<?xml version="1.0" encoding="UTF-8"?>
<A:sync-collection xmlns:A="DAV:" xmlns:B="http://calendarserver.org/ns/">
  <A:sync-token/>
  <B:sync-hint>ios-contacts</B:sync-hint>
  <A:prop>
    <A:getetag/>
  </A:prop>
</A:sync-collection>`
	cardInitMS := runSync(t, bookPath, "1", iosCardInit)
	if cardInitMS.SyncToken == "" || len(cardInitMS.Responses) != 1 || cardInitMS.Responses[0].Href != bookPath+"ada.vcf" {
		t.Fatalf("unexpected CardDAV iOS initial sync: %+v", cardInitMS)
	}

	// Add a second contact and verify incremental iOS sync-collection picks it up.
	rec = h.doBasic(t, http.MethodPut, bookPath+"grace.vcf", "rw-pass", cardV2, map[string]string{
		"Content-Type":  "text/vcard; charset=utf-8",
		"If-None-Match": "*",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("PUT second card: got %d %s", rec.Code, rec.Body.String())
	}

	iosCardDelta := `<?xml version="1.0" encoding="UTF-8"?>
<A:sync-collection xmlns:A="DAV:" xmlns:B="http://calendarserver.org/ns/">
  <A:sync-token>` + cardInitMS.SyncToken + `</A:sync-token>
  <B:sync-hint>ios-contacts</B:sync-hint>
  <A:prop>
    <A:getetag/>
  </A:prop>
</A:sync-collection>`
	cardDeltaMS := runSync(t, bookPath, "1", iosCardDelta)
	if cardDeltaMS.SyncToken == "" || cardDeltaMS.SyncToken == cardInitMS.SyncToken ||
		len(cardDeltaMS.Responses) != 1 || cardDeltaMS.Responses[0].Href != bookPath+"grace.vcf" {
		t.Fatalf("unexpected CardDAV iOS delta sync: %+v", cardDeltaMS)
	}

	// 2. CalDAV uses the same readSyncCollection path: verify Depth: 1, missing sync-level, and unknown child.
	iosCalInit := `<?xml version="1.0" encoding="UTF-8"?>
<A:sync-collection xmlns:A="DAV:" xmlns:B="http://calendarserver.org/ns/">
  <A:sync-token/>
  <B:sync-hint>ios-calendar</B:sync-hint>
  <A:prop>
    <A:getetag/>
  </A:prop>
</A:sync-collection>`
	calInitMS := runSync(t, calPath, "1", iosCalInit)
	if calInitMS.SyncToken == "" || len(calInitMS.Responses) != 1 || calInitMS.Responses[0].Href != calPath+"evt1.ics" {
		t.Fatalf("unexpected CalDAV iOS initial sync: %+v", calInitMS)
	}

	rec = h.doBasic(t, http.MethodPut, calPath+"evt2.ics", "rw-pass", eventV2, map[string]string{
		"Content-Type":  "text/calendar; charset=utf-8",
		"If-None-Match": "*",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("PUT second event: got %d %s", rec.Code, rec.Body.String())
	}

	iosCalDelta := `<?xml version="1.0" encoding="UTF-8"?>
<A:sync-collection xmlns:A="DAV:">
  <A:sync-token>` + calInitMS.SyncToken + `</A:sync-token>
  <A:sync-level>infinite</A:sync-level>
  <A:prop>
    <A:getetag/>
  </A:prop>
</A:sync-collection>`
	calDeltaMS := runSync(t, calPath, "1", iosCalDelta)
	if calDeltaMS.SyncToken == "" || calDeltaMS.SyncToken == calInitMS.SyncToken ||
		len(calDeltaMS.Responses) != 1 || calDeltaMS.Responses[0].Href != calPath+"evt2.ics" {
		t.Fatalf("unexpected CalDAV iOS delta sync: %+v", calDeltaMS)
	}

	// 3. Virtual calendars share the same sync-collection path.
	virtualInitMS := runSync(t, virtualPath, "1", iosCalInit)
	if virtualInitMS.SyncToken == "" || len(virtualInitMS.Responses) != 1 {
		t.Fatalf("unexpected virtual calendar iOS initial sync: %+v", virtualInitMS)
	}
	iosVirtualDelta := `<?xml version="1.0" encoding="UTF-8"?>
<A:sync-collection xmlns:A="DAV:" xmlns:B="http://calendarserver.org/ns/">
  <A:sync-token>` + virtualInitMS.SyncToken + `</A:sync-token>
  <B:sync-hint>ios-virtual</B:sync-hint>
  <A:prop>
    <A:getetag/>
  </A:prop>
</A:sync-collection>`
	virtualDeltaMS := runSync(t, virtualPath, "1", iosVirtualDelta)
	if virtualDeltaMS.SyncToken != virtualInitMS.SyncToken || len(virtualDeltaMS.Responses) != 0 {
		t.Fatalf("unexpected virtual calendar iOS delta sync: %+v", virtualDeltaMS)
	}

	// 4. Explicit unsupported sync-level still returns 403 sync-traversal-supported (never defaulted to 1).
	for _, badLevel := range []string{"<D:sync-level/>", "<D:sync-level>0</D:sync-level>", "<D:sync-level>2</D:sync-level>"} {
		body := `<D:sync-collection xmlns:D="DAV:"><D:sync-token/>` + badLevel + `<D:prop><D:getetag/></D:prop></D:sync-collection>`
		rec := h.doBasic(t, "REPORT", bookPath, "rw-pass", body, map[string]string{
			"Depth":        "1",
			"Content-Type": "application/xml",
		})
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "sync-traversal-supported") {
			t.Fatalf("bad sync-level %s: got %d %s, want 403 sync-traversal-supported", badLevel, rec.Code, rec.Body.String())
		}
	}
}

func TestDAVBadRequestLogging(t *testing.T) {
	t.Parallel()

	var logBuf bytes.Buffer
	tailBuf := logging.NewTailBuffer(100)
	baseLogger, err := logging.New(logging.Options{
		Writer: &logBuf,
		Level:  "info",
		Format: "json",
		Tail:   tailBuf,
	})
	if err != nil {
		t.Fatalf("logging.New: %v", err)
	}
	logger := logging.WithSubsystem(baseLogger, "dav")

	h := newDAVHarnessWithOptions(t, logger, nil)
	bookPath := "/dav/alice/contacts/" + h.bookSlug + "/"
	calPath := "/dav/alice/calendars/" + h.calendarSlug + "/"

	parseLastLog := func(t *testing.T) (string, map[string]any) {
		t.Helper()
		lines := strings.Split(strings.TrimSpace(logBuf.String()), "\n")
		if len(lines) == 0 || lines[len(lines)-1] == "" {
			t.Fatalf("expected structured log record, got empty log output")
		}
		rawLine := lines[len(lines)-1]
		var rec map[string]any
		if err := json.Unmarshal([]byte(rawLine), &rec); err != nil {
			t.Fatalf("unmarshal log line %q: %v", rawLine, err)
		}
		return rawLine, rec
	}

	cases := []struct {
		name         string
		depth        string
		body         string
		wantOp       string
		wantErrorKey bool
	}{
		{
			name:         "invalid_xml_sync_collection",
			depth:        "1",
			body:         `<D:sync-collection xmlns:D="DAV:"><D:sync-token>`,
			wantOp:       "invalid_xml",
			wantErrorKey: true,
		},
		{
			name:   "invalid_depth",
			depth:  "infinity",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
			wantOp: "sync_collection_invalid_depth",
		},
		{
			name:   "missing_sync_token",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
			wantOp: "sync_collection_missing_sync_token",
		},
		{
			name:   "duplicate_sync_token",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-token/><D:prop><D:getetag/></D:prop></D:sync-collection>`,
			wantOp: "sync_collection_duplicate_sync_token",
		},
		{
			name:   "malformed_sync_token",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token><D:x/></D:sync-token><D:prop><D:getetag/></D:prop></D:sync-collection>`,
			wantOp: "sync_collection_malformed_sync_token",
		},
		{
			name:   "duplicate_sync_level",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
			wantOp: "sync_collection_duplicate_sync_level",
		},
		{
			name:   "malformed_sync_level",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level><D:x/></D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
			wantOp: "sync_collection_malformed_sync_level",
		},
		{
			name:   "duplicate_limit",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:limit><D:nresults>10</D:nresults></D:limit><D:limit><D:nresults>5</D:nresults></D:limit><D:prop><D:getetag/></D:prop></D:sync-collection>`,
			wantOp: "sync_collection_duplicate_limit",
		},
		{
			name:   "malformed_limit",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:limit><D:nresults>0</D:nresults></D:limit><D:prop><D:getetag/></D:prop></D:sync-collection>`,
			wantOp: "sync_collection_malformed_limit",
		},
		{
			name:   "missing_prop",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level></D:sync-collection>`,
			wantOp: "sync_collection_missing_prop",
		},
		{
			name:   "unsupported_allprop",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:allprop/></D:sync-collection>`,
			wantOp: "sync_collection_unsupported_allprop",
		},
		{
			name:   "unsupported_propname",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:propname/></D:sync-collection>`,
			wantOp: "sync_collection_unsupported_propname",
		},
		{
			name:   "multiple_property_selections",
			depth:  "0",
			body:   `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:prop><D:getetag/></D:prop><D:prop><D:displayname/></D:prop></D:sync-collection>`,
			wantOp: "multiple_property_selections",
		},
	}

	for _, tc := range cases {
		logBuf.Reset()
		headers := map[string]string{"Content-Type": "application/xml"}
		if tc.depth != "" {
			headers["Depth"] = tc.depth
		}
		rec := h.doBasic(t, "REPORT", bookPath, "rw-pass", tc.body, headers)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: got %d %s, want 400", tc.name, rec.Code, rec.Body.String())
		}
		rawLine, entry := parseLastLog(t)
		if strings.Count(rawLine, `"subsystem":`) != 1 {
			t.Fatalf("%s: expected exactly one subsystem key in JSON line: %s", tc.name, rawLine)
		}
		if entry["level"] != "WARN" || entry["msg"] != "DAV request rejected" {
			t.Fatalf("%s: unexpected log header: %+v", tc.name, entry)
		}
		if entry["op"] != tc.wantOp {
			t.Fatalf("%s: op = %v, want %q", tc.name, entry["op"], tc.wantOp)
		}
		if entry["depth"] != tc.depth {
			t.Fatalf("%s: depth = %v, want %q", tc.name, entry["depth"], tc.depth)
		}
		if entry["body"] != tc.body {
			t.Fatalf("%s: body = %q, want %q", tc.name, entry["body"], tc.body)
		}
		if entry["body_truncated"] != false {
			t.Fatalf("%s: body_truncated = %v, want false", tc.name, entry["body_truncated"])
		}
		if tc.wantErrorKey {
			if errStr, _ := entry["error"].(string); errStr == "" {
				t.Fatalf("%s: expected non-empty error field, got %+v", tc.name, entry)
			}
		}
	}

	// Non-sync-collection invalid XML (PROPPATCH, addressbook-query) must NOT log raw body
	// because those requests can carry private Workspace content (calendar names, search terms).
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   string
		secret string
	}{
		{
			name:   "proppatch_invalid_xml",
			method: "PROPPATCH",
			path:   calPath,
			body:   `<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>Private &SecretCal</D:displayname></D:prop></D:set></D:propertyupdate>`,
			secret: "SecretCal",
		},
		{
			name:   "addressbook_query_invalid_xml",
			method: "REPORT",
			path:   bookPath,
			body:   `<C:addressbook-query xmlns:C="urn:ietf:params:xml:ns:carddav"><C:filter><C:prop-filter name="FN"><C:text-match>Secret Contact Name`,
			secret: "Secret Contact Name",
		},
	} {
		logBuf.Reset()
		rec := h.doBasic(t, tc.method, tc.path, "rw-pass", tc.body, map[string]string{
			"Depth":        "1",
			"Content-Type": "application/xml",
		})
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: got %d, want 400", tc.name, rec.Code)
		}
		rawLine, entry := parseLastLog(t)
		if entry["op"] != "invalid_xml" {
			t.Fatalf("%s: op = %v, want invalid_xml", tc.name, entry["op"])
		}
		if _, hasBody := entry["body"]; hasBody || strings.Contains(rawLine, tc.secret) {
			t.Fatalf("%s: server log leaked private XML body: %s", tc.name, rawLine)
		}
	}

	// Verify body truncation caps at 4 KiB without splitting a 2-byte UTF-8 rune
	// straddling byte 4096 (35-byte odd prefix + 2-byte "é"s -> byte 4096 falls mid-rune).
	logBuf.Reset()
	oversized := `<D:sync-collection xmlns:D="DAV:">x` + strings.Repeat("é", 2500)
	rec := h.doBasic(t, "REPORT", bookPath, "rw-pass", oversized, map[string]string{
		"Depth":        "1",
		"Content-Type": "application/xml",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("oversized invalid xml: got %d, want 400", rec.Code)
	}
	_, entry := parseLastLog(t)
	bodyStr, _ := entry["body"].(string)
	if entry["op"] != "invalid_xml" || entry["body_truncated"] != true {
		t.Fatalf("oversized log entry unexpected: %+v", entry)
	}
	if len(bodyStr) != 4095 || !utf8.ValidString(bodyStr) || strings.ContainsRune(bodyStr, utf8.RuneError) {
		t.Fatalf("truncated body invalid: len=%d validUTF8=%v hasRuneError=%v", len(bodyStr), utf8.ValidString(bodyStr), strings.ContainsRune(bodyStr, utf8.RuneError))
	}

	// Verify read_body_failed logs underlying error on broken request body.
	logBuf.Reset()
	req := httptest.NewRequest("REPORT", bookPath, failingBodyReader{err: errors.New("connection reset by peer")})
	req.SetBasicAuth("alice", "rw-pass")
	req.Header.Set("Depth", "1")
	req.Header.Set("Content-Type", "application/xml")
	w := httptest.NewRecorder()
	h.handler.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("failing body reader: got %d, want 400", w.Code)
	}
	_, entry = parseLastLog(t)
	if entry["op"] != "read_body_failed" || !strings.Contains(entry["error"].(string), "connection reset by peer") {
		t.Fatalf("read_body_failed log entry unexpected: %+v", entry)
	}

	// Verify Admin log tail shows the safe constant op code while redacting raw body and Depth.
	snap := tailBuf.Snapshot(logging.TailFilter{Subsystem: "dav"})
	if len(snap.Entries) == 0 {
		t.Fatal("expected dav entries in Admin log tail")
	}
	sawOp := false
	for _, e := range snap.Entries {
		if e.Attrs["op"] == "sync_collection_invalid_depth" {
			sawOp = true
		}
		if body := e.Attrs["body"]; body != "" && body != logging.RedactedValue {
			t.Fatalf("Admin log tail leaked raw DAV body: %q", body)
		}
		if depth := e.Attrs["depth"]; depth != "" && depth != logging.RedactedValue {
			t.Fatalf("Admin log tail leaked raw Depth header: %q", depth)
		}
	}
	if !sawOp {
		t.Fatalf("Admin log tail did not preserve safe op code sync_collection_invalid_depth: %+v", snap.Entries)
	}
}
