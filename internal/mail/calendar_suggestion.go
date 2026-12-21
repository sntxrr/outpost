package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"golang.org/x/net/html"
)

const (
	// URLKindConferencing indicates a recognized video/voice conferencing URL.
	URLKindConferencing = "conferencing"
	// URLKindLink indicates a clean non-footer fallback body link.
	URLKindLink = "link"

	maxSuggestionTextBytes = 64 << 10  // 64 KiB cap for deterministic text scanning
	maxSuggestionHTMLBytes = 512 << 10 // 512 KiB cap for HTML link/text scanning
	maxLocationRunes       = 200
)

// MailCalendarSuggestionResource holds deterministic, locally inferred calendar
// event fields extracted from a mail message. Raw email body text is never
// returned for description.
type MailCalendarSuggestionResource struct {
	Start    string `json:"start,omitempty" doc:"Suggested wall-clock start in YYYY-MM-DDTHH:MM:SS (timed) or YYYY-MM-DD (all-day) in the resolved timezone."`
	End      string `json:"end,omitempty" doc:"Suggested wall-clock end in YYYY-MM-DDTHH:MM:SS (timed) or exclusive YYYY-MM-DD (all-day) in the resolved timezone."`
	AllDay   bool   `json:"all_day,omitempty" doc:"True when only a date (no explicit time) was inferred."`
	Timezone string `json:"timezone,omitempty" doc:"Resolved IANA timezone used for timed start/end values."`
	URL      string `json:"url,omitempty" doc:"Recognized conferencing link or first clean non-footer body link."`
	URLKind  string `json:"url_kind,omitempty" enum:"conferencing,link" doc:"Classification of url: conferencing or link."`
	Location string `json:"location,omitempty" doc:"Explicit labeled location line (Location:, Where:, Venue:), excluding values that only repeat url."`
	Inferred bool   `json:"inferred" doc:"True when at least one field (date/time, url, or location) was inferred from the message."`
}

// GetCalendarSuggestion hydrates a Workspace-scoped message body on demand and
// deterministically extracts suggested calendar event fields in the requested
// or preferred IANA timezone.
func (s *Service) GetCalendarSuggestion(ctx context.Context, workspaceID, messageID, requestedTZ string) (MailCalendarSuggestionResource, error) {
	locName, loc, dateFormat, err := s.resolveSuggestionPrefs(ctx, workspaceID, requestedTZ)
	if err != nil {
		return MailCalendarSuggestionResource{}, err
	}

	row, raw, err := s.messageRow(ctx, workspaceID, messageID)
	if err != nil {
		return MailCalendarSuggestionResource{}, err
	}

	htmlBody, _ := findHTMLBody(raw)
	anchor := parseSuggestionAnchor(row.SentAt, row.ReceivedAt, s.clock.Now().UTC())

	return extractCalendarSuggestion(calendarSuggestionInput{
		Subject:    row.Subject,
		TextBody:   row.TextBody,
		HTMLBody:   htmlBody,
		Anchor:     anchor,
		ZoneName:   locName,
		Zone:       loc,
		DateFormat: dateFormat,
	}), nil
}

func (s *Service) resolveSuggestionPrefs(ctx context.Context, workspaceID, requestedTZ string) (string, *time.Location, string, error) {
	tz := strings.TrimSpace(requestedTZ)
	var explicitLoc *time.Location
	if tz != "" {
		if tz == "Local" {
			return "", nil, "", fmt.Errorf("%w: invalid timezone %q", ErrInvalidMessage, requestedTZ)
		}
		loc, err := time.LoadLocation(tz)
		if err != nil {
			return "", nil, "", fmt.Errorf("%w: invalid timezone %q", ErrInvalidMessage, requestedTZ)
		}
		explicitLoc = loc
	}

	var prefTZ string
	var prefDateFormat string
	if s.store != nil {
		row, err := s.store.Queries().GetPreferences(ctx, workspaceID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", nil, "", err
		}
		if err == nil && strings.TrimSpace(row.Document) != "" {
			var doc struct {
				CalendarTimezone string `json:"calendar_timezone"`
				DateFormat       string `json:"date_format"`
			}
			if json.Unmarshal([]byte(row.Document), &doc) == nil {
				prefTZ = strings.TrimSpace(doc.CalendarTimezone)
				prefDateFormat = strings.ToLower(strings.TrimSpace(doc.DateFormat))
			}
		}
	}

	if explicitLoc != nil {
		return tz, explicitLoc, prefDateFormat, nil
	}
	if prefTZ != "" && prefTZ != "Local" {
		if loc, loadErr := time.LoadLocation(prefTZ); loadErr == nil {
			return prefTZ, loc, prefDateFormat, nil
		}
	}

	return "UTC", time.UTC, prefDateFormat, nil
}

func parseSuggestionAnchor(sentAt, receivedAt string, fallback time.Time) time.Time {
	for _, raw := range []string{sentAt, receivedAt} {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return t
		}
		if t, err := time.Parse(time.RFC3339, s); err == nil {
			return t
		}
	}
	return fallback
}

type calendarSuggestionInput struct {
	Subject    string
	TextBody   string
	HTMLBody   string
	Anchor     time.Time
	ZoneName   string
	Zone       *time.Location
	DateFormat string // optional Workspace date_format preference ("auto", "mdy", "dmy", "ymd")
}

func extractCalendarSuggestion(in calendarSuggestionInput) MailCalendarSuggestionResource {
	loc := in.Zone
	if loc == nil {
		loc = time.UTC
	}
	zoneName := strings.TrimSpace(in.ZoneName)
	if zoneName == "" {
		zoneName = "UTC"
	}
	anchor := in.Anchor
	if anchor.IsZero() {
		anchor = time.Now().UTC()
	}

	textBody := truncateSuggestionUTF8(in.TextBody, maxSuggestionTextBytes)
	htmlBody := truncateSuggestionUTF8(in.HTMLBody, maxSuggestionHTMLBytes)

	var htmlLinks []urlCandidate
	var htmlText string
	if htmlBody != "" {
		htmlLinks, htmlText = parseHTMLForSuggestion(htmlBody)
		htmlText = truncateSuggestionUTF8(htmlText, maxSuggestionTextBytes)
	}

	// Use text_body when present; fall back to extracted HTML text for HTML-only emails.
	primaryBody := textBody
	if strings.TrimSpace(primaryBody) == "" {
		primaryBody = htmlText
	}

	var out MailCalendarSuggestionResource

	// 1. Date & time extraction.
	if dt, ok := extractDateTimeSuggestion(in.Subject, primaryBody, anchor, loc, zoneName, in.DateFormat); ok {
		out.Start = dt.start
		out.End = dt.end
		out.AllDay = dt.allDay
		out.Timezone = dt.timezone
	}

	// 2. URL extraction (Priority 1 conferencing, Priority 2 clean non-footer body link).
	if foundURL, kind, ok := extractURLSuggestion(in.Subject, textBody, htmlLinks); ok {
		out.URL = foundURL
		out.URLKind = kind
	}

	// 3. Explicit labeled location extraction (skipping values that only repeat out.URL).
	if location := extractLocationSuggestion(primaryBody, htmlText, out.URL); location != "" {
		out.Location = location
	}

	out.Inferred = out.Start != "" || out.URL != "" || out.Location != ""
	return out
}

func truncateSuggestionUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	s = s[:maxBytes]
	for len(s) > 0 && (s[len(s)-1]&0xc0) == 0x80 {
		s = s[:len(s)-1]
	}
	if len(s) > 0 && (s[len(s)-1]&0x80) != 0 {
		s = s[:len(s)-1]
	}
	return s
}

// ---------------------------------------------------------------------------
// HTML parsing (links + visible text with block line breaks)
// ---------------------------------------------------------------------------

type urlCandidate struct {
	rawURL     string
	normalized string
	anchorText string
	lineText   string
	inFooter   bool
	iconOnly   bool
}

func parseHTMLForSuggestion(rawHTML string) ([]urlCandidate, string) {
	doc, err := html.Parse(strings.NewReader(rawHTML))
	if err != nil {
		return nil, ""
	}

	var links []urlCandidate
	var textBuf strings.Builder

	var walk func(n *html.Node, inFooter bool)
	walk = func(n *html.Node, inFooter bool) {
		if n.Type == html.ElementNode {
			tag := strings.ToLower(n.Data)
			switch tag {
			case "script", "style", "head", "title", "noscript", "blockquote":
				return
			case "footer":
				inFooter = true
			case "br":
				if !inFooter {
					textBuf.WriteByte('\n')
				}
				return
			}
			if nodeIsQuotedReply(n) {
				return
			}
			if !inFooter && nodeLooksLikeFooter(n) {
				inFooter = true
			}
			if tag == "a" {
				if href := suggestionHTMLAttr(n, "href"); href != "" {
					anchorText, hasMedia := collectAnchorContent(n)
					if norm, ok := normalizeHTTPURL(href); ok {
						links = append(links, urlCandidate{
							rawURL:     href,
							normalized: norm,
							anchorText: anchorText,
							inFooter:   inFooter,
							iconOnly:   hasMedia && anchorText == "",
						})
					}
				}
			}
			if !inFooter {
				if isHTMLBlockTag(tag) {
					textBuf.WriteByte('\n')
				} else if tag == "td" || tag == "th" {
					textBuf.WriteByte(' ')
				}
			}
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				walk(c, inFooter)
			}
			if !inFooter && isHTMLBlockTag(tag) {
				textBuf.WriteByte('\n')
			}
			return
		}
		if n.Type == html.TextNode {
			if !inFooter {
				textBuf.WriteString(n.Data)
			}
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c, inFooter)
		}
	}

	walk(doc, false)
	return links, textBuf.String()
}

func nodeIsQuotedReply(n *html.Node) bool {
	isGmailQuote := false
	for _, a := range n.Attr {
		if !strings.EqualFold(a.Key, "class") && !strings.EqualFold(a.Key, "id") {
			continue
		}
		v := strings.ToLower(a.Val)
		if strings.Contains(v, "yahoo_quoted") ||
			strings.Contains(v, "divrplyfwdmsg") ||
			strings.Contains(v, "moz-cite-prefix") ||
			strings.Contains(v, "applemailquote") ||
			strings.Contains(v, "gmail_attr") {
			// Preserve gmail_attr only if it introduces a forwarded message so
			// primaryBodyLines sees the forwarded marker and skips its header block.
			if strings.Contains(v, "gmail_attr") && nodeContainsForwardedMarker(n) {
				return false
			}
			return true
		}
		if strings.Contains(v, "gmail_quote") {
			isGmailQuote = true
		}
	}
	if isGmailQuote && !nodeContainsForwardedMarker(n) {
		return true
	}
	return false
}

func nodeContainsForwardedMarker(n *html.Node) bool {
	var b strings.Builder
	var walk func(*html.Node)
	walk = func(cur *html.Node) {
		if b.Len() > 256 {
			return
		}
		if cur.Type == html.TextNode {
			b.WriteString(cur.Data)
			return
		}
		for c := cur.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(n)
	lower := strings.ToLower(b.String())
	return strings.Contains(lower, "forwarded message")
}

func isHTMLBlockTag(tag string) bool {
	switch tag {
	case "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "section", "article", "header", "footer", "hr", "pre":
		return true
	default:
		return false
	}
}

func suggestionHTMLAttr(n *html.Node, name string) string {
	for _, a := range n.Attr {
		if strings.EqualFold(a.Key, name) {
			return strings.TrimSpace(a.Val)
		}
	}
	return ""
}

func nodeLooksLikeFooter(n *html.Node) bool {
	for _, a := range n.Attr {
		if !strings.EqualFold(a.Key, "class") && !strings.EqualFold(a.Key, "id") && !strings.EqualFold(a.Key, "role") {
			continue
		}
		v := strings.ToLower(a.Val)
		if strings.Contains(v, "footer") || strings.Contains(v, "unsubscribe") || strings.Contains(v, "contentinfo") {
			return true
		}
	}
	return false
}

func collectAnchorContent(a *html.Node) (text string, hasMedia bool) {
	var b strings.Builder
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			tag := strings.ToLower(n.Data)
			switch tag {
			case "script", "style":
				return
			case "img", "svg":
				hasMedia = true
				return
			}
		} else if n.Type == html.TextNode {
			b.WriteString(n.Data)
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(a)
	return collapseSpaces(b.String()), hasMedia
}

// ---------------------------------------------------------------------------
// Body line cleaning (strip quoted reply blocks)
// ---------------------------------------------------------------------------

var (
	reOnWroteLine       = regexp.MustCompile(`(?i)^\s*on\s+.{4,240}\s+wrote:\s*$`)
	reOnPrefixLine      = regexp.MustCompile(`(?i)^\s*on\s+.{4,200}$`)
	reOriginalMsgLine   = regexp.MustCompile(`(?i)^\s*-{2,}\s*original message\s*-{2,}\s*$`)
	reForwardedMsgLine  = regexp.MustCompile(`(?i)^\s*(?:-{2,}\s*forwarded message\s*-{2,}|begin forwarded message:)\s*$`)
	reReplyHeaderLine   = regexp.MustCompile(`(?i)^\s*(?:from|sent|date|to|cc|subject|reply-to):\s+.+$`)
	rePlainTextURLToken = regexp.MustCompile(`(?i)https?://[^\s<>"'` + "`" + `]+`)
)

func primaryBodyLines(body string) []string {
	rawLines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	out := make([]string, 0, len(rawLines))
	hasNonEmpty := false
	for i := 0; i < len(rawLines); i++ {
		line := rawLines[i]
		trimmed := strings.TrimSpace(line)
		// Skip quoted lines starting with '>'.
		if strings.HasPrefix(trimmed, ">") {
			continue
		}
		// Skip single-line "On Mon, Dec 1, 2026 at 9:00 AM Alice wrote:" attribution lines.
		if reOnWroteLine.MatchString(trimmed) {
			continue
		}
		// Skip wrapped multi-line Gmail attribution lines:
		// "On Mon, Dec 7, 2026 at 9:00 AM Alice Smith <alice@example.com>\nwrote:"
		if reOnPrefixLine.MatchString(trimmed) {
			if skip := wrappedOnWroteSpan(rawLines, i); skip > 0 {
				i += skip - 1
				continue
			}
		}
		// Forwarded message marker: keep reading the forwarded body, but skip the
		// marker and the forwarded header block (From:/Date:/Subject:/To:/Cc:) so
		// the forwarded Date: header is not mistaken for the event date.
		if reForwardedMsgLine.MatchString(trimmed) {
			j := i + 1
			for j < len(rawLines) && strings.TrimSpace(rawLines[j]) == "" {
				j++
			}
			for j < len(rawLines) && reReplyHeaderLine.MatchString(strings.TrimSpace(rawLines[j])) {
				j++
			}
			i = j - 1
			continue
		}
		// Stop at Outlook-style "-----Original Message-----" once we already have primary text.
		if hasNonEmpty && reOriginalMsgLine.MatchString(trimmed) {
			break
		}
		// Stop at a multi-line quoted reply header block ("From: ... \n Sent: ...") if we already have primary content.
		if hasNonEmpty && strings.HasPrefix(strings.ToLower(trimmed), "from:") &&
			i+1 < len(rawLines) && reReplyHeaderLine.MatchString(strings.TrimSpace(rawLines[i+1])) {
			break
		}
		if trimmed != "" {
			hasNonEmpty = true
		}
		out = append(out, line)
	}
	return out
}

// wrappedOnWroteSpan checks whether rawLines[start] begins a wrapped "On ... wrote:"
// attribution line spanning 2 or 3 lines, or an "On ... <email>" line directly
// preceding '>' quoted lines. Returns the number of lines to skip (0 if not matched).
func wrappedOnWroteSpan(rawLines []string, start int) int {
	combined := strings.TrimSpace(rawLines[start])
	maxLook := min(len(rawLines), start+3)
	for end := start + 1; end < maxLook; end++ {
		nextTrimmed := strings.TrimSpace(rawLines[end])
		if nextTrimmed == "" {
			break
		}
		if strings.HasPrefix(nextTrimmed, ">") {
			// "On <date> ... <email>" directly above '>' quote lines.
			if strings.Contains(combined, "@") {
				return end - start
			}
			break
		}
		combined += " " + nextTrimmed
		if reOnWroteLine.MatchString(combined) {
			return end - start + 1
		}
	}
	return 0
}

// stripSignatureLines removes trailing lines starting from an RFC 3676 signature
// delimiter ("-- " or standalone "--") so signature support hours and addresses
// do not pollute date/time or location inference.
func stripSignatureLines(lines []string) []string {
	for i, line := range lines {
		if line == "-- " || strings.TrimSpace(line) == "--" {
			return lines[:i]
		}
	}
	return lines
}

func maskURLs(s string) string {
	return rePlainTextURLToken.ReplaceAllStringFunc(s, func(m string) string {
		return strings.Repeat(" ", len(m))
	})
}

// ---------------------------------------------------------------------------
// Date & time extraction
// ---------------------------------------------------------------------------

type dateTimeResult struct {
	start    string
	end      string
	allDay   bool
	timezone string
}

type civilDate struct {
	year  int
	month time.Month
	day   int
}

func (d civilDate) format() string {
	return fmt.Sprintf("%04d-%02d-%02d", d.year, int(d.month), d.day)
}

func (d civilDate) nextDay() civilDate {
	t := time.Date(d.year, d.month, d.day, 0, 0, 0, 0, time.UTC).AddDate(0, 0, 1)
	return civilDate{year: t.Year(), month: t.Month(), day: t.Day()}
}

func validCivilDate(y int, m time.Month, d int) (civilDate, bool) {
	if y < 1970 || y > 2100 || m < time.January || m > time.December || d < 1 || d > 31 {
		return civilDate{}, false
	}
	t := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	if t.Year() != y || t.Month() != m || t.Day() != d {
		return civilDate{}, false
	}
	return civilDate{year: y, month: m, day: d}, true
}

type dateKind int

const (
	dateKindExplicit dateKind = iota + 1 // ISO or named month
	dateKindRelative                     // tomorrow, this/next weekday, on weekday
	dateKindToday                        // "today"
)

type parsedDateMatch struct {
	date        civilDate
	endDate     *civilDate // inclusive end date when a multi-day range like "Dec 15-17, 2026" was matched
	kind        dateKind
	startIdx    int
	endIdx      int
	hasOffset   bool // true for full ISO datetime with offset/Z
	isoStart    time.Time
	hasFloatISO bool // true for floating ISO datetime (YYYY-MM-DDTHH:MM)
	isoHour     int
	isoMin      int
}

type parsedTimeMatch struct {
	startHour int
	startMin  int
	endHour   int
	endMin    int
	hasEnd    bool
	endNext   bool
	srcLoc    *time.Location // nil means viewer timezone
	startIdx  int
	endIdx    int
}

type scoredDateTime struct {
	tier     int // lower is better
	labeled  bool
	lineIdx  int
	startIdx int
	result   dateTimeResult
}

var (
	// Full ISO-8601 timestamp: 2026-12-15T14:00:00Z or 2026-12-15T14:00-05:00
	reISODateTime = regexp.MustCompile(`(?i)\b(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?\b`)
	// ISO date: 2026-12-15
	reISODate = regexp.MustCompile(`(?:^|[^0-9-])(\d{4})-(\d{2})-(\d{2})(?:[^0-9-]|$)`)
	// Year-first slash/dot date: 2026/12/22 or 2026.12.22 (checked for identical separator and clean boundaries)
	reNumericYMD = regexp.MustCompile(`(\d{4})([/.])(\d{1,2})([/.])(\d{1,2})`)
	// 4-digit year numeric date: 12/22/2026, 22/12/2026, 12-22-2026, 22.12.2026 (identical separator & clean boundaries)
	reNumericDate4Y = regexp.MustCompile(`(\d{1,2})([/.-])(\d{1,2})([/.-])(\d{4})`)
	// 2-digit year slash date: 12/22/26, 22/12/26 (slash-only to avoid version numbers like 1.2.26 or phone fragments)
	reNumericSlash2Y = regexp.MustCompile(`(\d{1,2})/(\d{1,2})/(\d{2})`)
	// Named month first: "Dec 15", "Dec. 15th", "December 15, 2026", "Dec 15-17, 2026"
	reMonthDay = regexp.MustCompile(`(?i)\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*[-–—]\s*(\d{1,2})(?:st|nd|rd|th)?)?(?:\s*,?\s*(\d{4}))?\b`)
	// Day first: "15 Dec", "15-17 Dec 2026", "15th of December, 2026", "15 December 2026"
	reDayMonth = regexp.MustCompile(`(?i)\b(\d{1,2})(?:st|nd|rd|th)?(?:\s*[-–—]\s*(\d{1,2})(?:st|nd|rd|th)?)?(?:\s+of)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:\s*,?\s*(\d{4}))?\b`)
	// Relative days & weekdays: today, tomorrow, this Thursday, next Monday, on Thursday
	reRelativeDay = regexp.MustCompile(`(?i)\b(today|tomorrow)\b`)
	reRelWeekday  = regexp.MustCompile(`(?i)\b(this|next|on)\s+(monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun)\b`)
	reBareWeekday = regexp.MustCompile(`(?i)\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b`)

	// Explicit labeled date/time lines.
	reLabeledDateLine = regexp.MustCompile(`(?i)^\s*(?:[-*•]\s*)?(?:\*\*|__)?(?:when|date)(?:\*\*|__)?\s*:`)
	reLabeledTimeLine = regexp.MustCompile(`(?i)^\s*(?:[-*•]\s*)?(?:\*\*|__)?(?:time|when)(?:\*\*|__)?\s*:`)
)

const meridiemPattern = `(?:a\.m\.|p\.m\.|am\b|pm\b)`

// Time range patterns (trailing timezone is parsed separately by parseTrailingTimezone
// so words like "today" or "on" after a time are never consumed into the time span).
// 12-hour or mixed range with dash/to: e.g. "2:00–3:30 PM", "10am - 11:30am EST", "from 2 to 3:30 pm"
var (
	reTimeRangeMeridiem = regexp.MustCompile(`(?i)(?:^|[^a-z0-9.:$])(\d{1,2})(?::([0-5]\d))?\s*(` + meridiemPattern + `)?(?:\s+(?:(?:UTC|GMT)[+-]\d{1,2}(?::\d{2})?|[A-Za-z]{2,5}))?\s*(?:[-–—]|to)\s*(\d{1,2})(?::([0-5]\d))?\s*(` + meridiemPattern + `)?`)
	// "between 2pm and 3:30pm" / "between 2:00 and 3:30 PM"
	reTimeRangeBetween = regexp.MustCompile(`(?i)\bbetween\s+(\d{1,2})(?::([0-5]\d))?\s*(` + meridiemPattern + `)?\s+and\s+(\d{1,2})(?::([0-5]\d))?\s*(` + meridiemPattern + `)?`)

	// 24-hour explicit range requiring :MM on both sides: e.g. "14:00-15:00", "09:30 – 10:15 CET"
	reTimeRange24h = regexp.MustCompile(`(?i)(?:^|[^a-z0-9.:$])([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\s*(?:[-–—]|to)\s*([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b`)
	// 24-hour range where start omits minutes and end has :MM (used when a date/label is on the line): e.g. "Dec 15 9-10:30"
	reTimeRange24hStartHour = regexp.MustCompile(`(?i)(?:^|[^a-z0-9.:$])([01]?\d|2[0-3])\s*(?:[-–—]|to)\s*([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b`)

	// Single 12-hour time: e.g. "at 3pm", "@ 9:30 AM PT", "3:00 PM", "9:30am"
	reSingleTime12h = regexp.MustCompile(`(?i)(?:^|[^a-z0-9.:$])(?:(?:at|@)\s*)?(\d{1,2})(?::([0-5]\d))?\s*(` + meridiemPattern + `)`)

	// Single 24-hour time with context ("at 14:00", "@ 14:30", or "14:00 UTC"/"14:00 +02:00", or bare when date is on same line).
	reSingleTime24h = regexp.MustCompile(`(?i)(?:^|[^a-z0-9.:$])(at|@)?\s*([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b`)

	// Noon / midnight with "at" or "@".
	reNoonMidnight = regexp.MustCompile(`(?i)\b(?:at|@)\s+(noon|midnight)\b`)

	// Optional timezone immediately following a parsed time: " EST", " (PT)", " UTC+2", " +05:30", " America/New_York".
	reTrailingTZ = regexp.MustCompile(`^[\t ]*(?:\([\t ]*(` + tzTokenPattern + `)[\t ]*\)|(` + tzTokenPattern + `))(?:\b|$|[\s,.;:!?)\]])`)
)

const tzTokenPattern = `(?:UTC|GMT)[+-]\d{1,2}(?::\d{2})?|[+-]\d{2}:?\d{2}|[A-Za-z]{2,5}(?:/[A-Za-z_+-]+)?`

type suggestionLineInfo struct {
	text    string
	cleaned string
	labeled bool
	isTime  bool
	dates   []parsedDateMatch
	times   []parsedTimeMatch
}

func extractDateTimeSuggestion(subject, body string, anchor time.Time, viewerLoc *time.Location, viewerZoneName, dateFormat string) (dateTimeResult, bool) {
	anchorInViewer := anchor.In(viewerLoc)
	anchorDate := civilDate{year: anchorInViewer.Year(), month: anchorInViewer.Month(), day: anchorInViewer.Day()}

	rawLines := make([]string, 0, 32)
	if strings.TrimSpace(subject) != "" {
		rawLines = append(rawLines, subject)
	}
	rawLines = append(rawLines, stripSignatureLines(primaryBodyLines(body))...)

	lines := make([]suggestionLineInfo, len(rawLines))
	for i, raw := range rawLines {
		cleaned := maskURLs(raw)
		labeledDate := reLabeledDateLine.MatchString(raw)
		labeledTime := reLabeledTimeLine.MatchString(raw)
		dates := findDateMatches(cleaned, anchorDate, dateFormat, viewerZoneName)
		allowBare24h := len(dates) > 0 || labeledTime
		times := findTimeMatches(cleaned, allowBare24h)
		// Also accept bare weekdays (e.g. "Thursday at 3pm") when a time is on the same line.
		if len(dates) == 0 && len(times) > 0 {
			dates = findBareWeekdayMatches(cleaned, anchorDate)
		}
		lines[i] = suggestionLineInfo{
			text:    raw,
			cleaned: cleaned,
			labeled: labeledDate || labeledTime,
			isTime:  labeledTime,
			dates:   dates,
			times:   times,
		}
	}

	var best *scoredDateTime
	consider := func(cand scoredDateTime) {
		if best == nil {
			c := cand
			best = &c
			return
		}
		if cand.tier != best.tier {
			if cand.tier < best.tier {
				c := cand
				best = &c
			}
			return
		}
		if cand.labeled != best.labeled {
			if cand.labeled {
				c := cand
				best = &c
			}
			return
		}
		if cand.lineIdx != best.lineIdx {
			if cand.lineIdx < best.lineIdx {
				c := cand
				best = &c
			}
			return
		}
		if cand.startIdx < best.startIdx {
			c := cand
			best = &c
		}
	}

	// Pass 1: Check same-line matches (ISO full datetime, date+time pairs) and adjacent Date:/Time: lines.
	for i, li := range lines {
		// Full ISO datetime on this line (zoned or floating).
		for _, dm := range li.dates {
			if dm.hasOffset {
				start := dm.isoStart.In(viewerLoc)
				end := start.Add(time.Hour)
				consider(scoredDateTime{
					tier:     2,
					labeled:  li.labeled,
					lineIdx:  i,
					startIdx: dm.startIdx,
					result: dateTimeResult{
						start:    start.Format("2006-01-02T15:04:05"),
						end:      end.Format("2006-01-02T15:04:05"),
						timezone: viewerZoneName,
					},
				})
			} else if dm.hasFloatISO {
				start := time.Date(dm.date.year, dm.date.month, dm.date.day, dm.isoHour, dm.isoMin, 0, 0, viewerLoc)
				end := start.Add(time.Hour)
				consider(scoredDateTime{
					tier:     2,
					labeled:  li.labeled,
					lineIdx:  i,
					startIdx: dm.startIdx,
					result: dateTimeResult{
						start:    start.Format("2006-01-02T15:04:05"),
						end:      end.Format("2006-01-02T15:04:05"),
						timezone: viewerZoneName,
					},
				})
			}
		}

		// Pair dates and times on the same line (skipping overlapping spans).
		for _, dm := range li.dates {
			if dm.hasOffset {
				continue
			}
			for _, tm := range li.times {
				if spansOverlap(dm.startIdx, dm.endIdx, tm.startIdx, tm.endIdx) {
					continue
				}
				res := buildTimedResult(dm.date, tm, viewerLoc, viewerZoneName)
				tier := pairTier(dm.kind, tm.hasEnd)
				consider(scoredDateTime{
					tier:     tier,
					labeled:  li.labeled,
					lineIdx:  i,
					startIdx: min(dm.startIdx, tm.startIdx),
					result:   res,
				})
			}
		}

		// Adjacent line pairing: e.g. "Date: Dec 15, 2026" followed by "Time: 2:00-3:30 PM" (within 2 lines).
		if len(li.dates) > 0 && len(li.times) == 0 {
			for j := i + 1; j < len(lines) && j <= i+2; j++ {
				if len(lines[j].times) == 0 {
					continue
				}
				// Don't cross over another explicit date line.
				if len(lines[j].dates) > 0 {
					break
				}
				dm := bestDateOnLine(li.dates)
				if dm.hasOffset {
					continue
				}
				tm := lines[j].times[0]
				res := buildTimedResult(dm.date, tm, viewerLoc, viewerZoneName)
				tier := pairTier(dm.kind, tm.hasEnd)
				consider(scoredDateTime{
					tier:     tier,
					labeled:  li.labeled || lines[j].labeled,
					lineIdx:  i,
					startIdx: dm.startIdx,
					result:   res,
				})
				break
			}
		}
	}

	// Pass 2: Cross-line pairing (e.g. Subject has date, Body has time, or vice versa) when no same-line/adjacent pair found.
	if best == nil {
		firstDate, firstDateLine, hasDate := findBestStandaloneDate(lines)
		firstTime, firstTimeLine, hasTime := findFirstStandaloneTime(lines)
		if hasDate && hasTime && !firstDate.hasOffset {
			tier := 5
			if firstDate.kind != dateKindExplicit {
				tier = 7
			}
			consider(scoredDateTime{
				tier:     tier,
				labeled:  lines[firstDateLine].labeled || lines[firstTimeLine].labeled,
				lineIdx:  min(firstDateLine, firstTimeLine),
				startIdx: firstDate.startIdx,
				result:   buildTimedResult(firstDate.date, firstTime, viewerLoc, viewerZoneName),
			})
		} else if hasDate {
			tier := 6
			if firstDate.kind == dateKindRelative {
				tier = 7
			} else if firstDate.kind == dateKindToday {
				tier = 8
			}
			endDate := firstDate.date.nextDay()
			if firstDate.endDate != nil {
				endDate = firstDate.endDate.nextDay()
			}
			consider(scoredDateTime{
				tier:     tier,
				labeled:  lines[firstDateLine].labeled,
				lineIdx:  firstDateLine,
				startIdx: firstDate.startIdx,
				result: dateTimeResult{
					start:  firstDate.date.format(),
					end:    endDate.format(),
					allDay: true,
				},
			})
		} else if hasTime {
			// Time-only mention: anchor to message's civil date in source timezone (or viewer timezone).
			srcLoc := firstTime.srcLoc
			if srcLoc == nil {
				srcLoc = viewerLoc
			}
			anchorInSrc := anchor.In(srcLoc)
			d := civilDate{year: anchorInSrc.Year(), month: anchorInSrc.Month(), day: anchorInSrc.Day()}
			consider(scoredDateTime{
				tier:     9,
				labeled:  lines[firstTimeLine].labeled,
				lineIdx:  firstTimeLine,
				startIdx: firstTime.startIdx,
				result:   buildTimedResult(d, firstTime, viewerLoc, viewerZoneName),
			})
		}
	}

	if best == nil {
		return dateTimeResult{}, false
	}
	return best.result, true
}

func pairTier(kind dateKind, hasEnd bool) int {
	if kind == dateKindExplicit {
		if hasEnd {
			return 1
		}
		return 2
	}
	if hasEnd {
		return 3
	}
	return 4
}

func bestDateOnLine(dates []parsedDateMatch) parsedDateMatch {
	best := dates[0]
	for _, d := range dates[1:] {
		if d.kind < best.kind {
			best = d
		}
	}
	return best
}

func findBestStandaloneDate(lines []suggestionLineInfo) (parsedDateMatch, int, bool) {
	var best parsedDateMatch
	bestLine := -1
	for i, li := range lines {
		for _, dm := range li.dates {
			if bestLine == -1 || dm.kind < best.kind {
				best = dm
				bestLine = i
			}
		}
	}
	if bestLine == -1 {
		return parsedDateMatch{}, -1, false
	}
	return best, bestLine, true
}

func findFirstStandaloneTime(lines []suggestionLineInfo) (parsedTimeMatch, int, bool) {
	var best parsedTimeMatch
	bestLine := -1
	for i, li := range lines {
		for _, tm := range li.times {
			if bestLine == -1 || (tm.hasEnd && !best.hasEnd) {
				best = tm
				bestLine = i
			}
		}
	}
	if bestLine == -1 {
		return parsedTimeMatch{}, -1, false
	}
	return best, bestLine, true
}

func buildTimedResult(d civilDate, tm parsedTimeMatch, viewerLoc *time.Location, viewerZoneName string) dateTimeResult {
	srcLoc := tm.srcLoc
	if srcLoc == nil {
		srcLoc = viewerLoc
	}
	startSrc := time.Date(d.year, d.month, d.day, tm.startHour, tm.startMin, 0, 0, srcLoc)
	var endSrc time.Time
	if tm.hasEnd {
		endDay := d
		if tm.endNext {
			endDay = d.nextDay()
		}
		endSrc = time.Date(endDay.year, endDay.month, endDay.day, tm.endHour, tm.endMin, 0, 0, srcLoc)
		if !endSrc.After(startSrc) {
			endSrc = startSrc.Add(time.Hour)
		}
	} else {
		endSrc = startSrc.Add(time.Hour)
	}
	startViewer := startSrc.In(viewerLoc)
	endViewer := endSrc.In(viewerLoc)
	return dateTimeResult{
		start:    startViewer.Format("2006-01-02T15:04:05"),
		end:      endViewer.Format("2006-01-02T15:04:05"),
		allDay:   false,
		timezone: viewerZoneName,
	}
}

func spansOverlap(aStart, aEnd, bStart, bEnd int) bool {
	return aStart < bEnd && bStart < aEnd
}

func findDateMatches(line string, anchorDate civilDate, dateFormat, zoneName string) []parsedDateMatch {
	var out []parsedDateMatch
	addIfNoOverlap := func(m parsedDateMatch) {
		for _, existing := range out {
			if spansOverlap(existing.startIdx, existing.endIdx, m.startIdx, m.endIdx) {
				return
			}
		}
		out = append(out, m)
	}

	// 1. Full ISO datetime: 2026-12-15T14:00:00Z / 2026-12-15T14:00-05:00
	for _, idx := range reISODateTime.FindAllStringSubmatchIndex(line, -1) {
		y, _ := strconv.Atoi(line[idx[2]:idx[3]])
		mo, _ := strconv.Atoi(line[idx[4]:idx[5]])
		day, _ := strconv.Atoi(line[idx[6]:idx[7]])
		hr, _ := strconv.Atoi(line[idx[8]:idx[9]])
		mn, _ := strconv.Atoi(line[idx[10]:idx[11]])
		sec := 0
		if idx[12] >= 0 {
			sec, _ = strconv.Atoi(line[idx[12]:idx[13]])
		}
		cd, ok := validCivilDate(y, time.Month(mo), day)
		if !ok || hr > 23 || mn > 59 || sec > 59 {
			continue
		}
		if idx[14] >= 0 {
			tzRaw := line[idx[14]:idx[15]]
			var loc *time.Location
			if strings.EqualFold(tzRaw, "Z") {
				loc = time.UTC
			} else {
				loc, ok = parseExplicitTimezone(tzRaw)
				if !ok {
					continue
				}
			}
			addIfNoOverlap(parsedDateMatch{
				date:      cd,
				kind:      dateKindExplicit,
				startIdx:  idx[0],
				endIdx:    idx[1],
				hasOffset: true,
				isoStart:  time.Date(cd.year, cd.month, cd.day, hr, mn, sec, 0, loc),
			})
		} else {
			addIfNoOverlap(parsedDateMatch{
				date:        cd,
				kind:        dateKindExplicit,
				startIdx:    idx[0],
				endIdx:      idx[1],
				hasFloatISO: true,
				isoHour:     hr,
				isoMin:      mn,
			})
		}
	}

	// 2. ISO date: 2026-12-15
	for _, idx := range reISODate.FindAllStringSubmatchIndex(line, -1) {
		y, _ := strconv.Atoi(line[idx[2]:idx[3]])
		mo, _ := strconv.Atoi(line[idx[4]:idx[5]])
		day, _ := strconv.Atoi(line[idx[6]:idx[7]])
		cd, ok := validCivilDate(y, time.Month(mo), day)
		if !ok {
			continue
		}
		addIfNoOverlap(parsedDateMatch{
			date:     cd,
			kind:     dateKindExplicit,
			startIdx: idx[2],
			endIdx:   idx[7],
		})
	}

	// 2b. Year-first numeric slash/dot date: 2026/12/22 or 2026.12.22
	for _, idx := range reNumericYMD.FindAllStringSubmatchIndex(line, -1) {
		if !hasCleanNumericDateBoundaries(line, idx[0], idx[1]) {
			continue
		}
		sep1 := line[idx[4]:idx[5]]
		sep2 := line[idx[8]:idx[9]]
		if sep1 != sep2 {
			continue
		}
		y, _ := strconv.Atoi(line[idx[2]:idx[3]])
		mo, _ := strconv.Atoi(line[idx[6]:idx[7]])
		day, _ := strconv.Atoi(line[idx[10]:idx[11]])
		cd, ok := validCivilDate(y, time.Month(mo), day)
		if !ok {
			continue
		}
		addIfNoOverlap(parsedDateMatch{
			date:     cd,
			kind:     dateKindExplicit,
			startIdx: idx[0],
			endIdx:   idx[1],
		})
	}

	// 2c. 4-digit year numeric date: 12/22/2026, 22/12/2026, 12-22-2026, 22.12.2026
	for _, idx := range reNumericDate4Y.FindAllStringSubmatchIndex(line, -1) {
		if !hasCleanNumericDateBoundaries(line, idx[0], idx[1]) {
			continue
		}
		sep1 := line[idx[4]:idx[5]]
		sep2 := line[idx[8]:idx[9]]
		if sep1 != sep2 {
			continue
		}
		first, _ := strconv.Atoi(line[idx[2]:idx[3]])
		second, _ := strconv.Atoi(line[idx[6]:idx[7]])
		year, _ := strconv.Atoi(line[idx[10]:idx[11]])
		cd, ok := resolveNumericDayMonth(first, second, year, sep1, dateFormat, zoneName)
		if !ok {
			continue
		}
		addIfNoOverlap(parsedDateMatch{
			date:     cd,
			kind:     dateKindExplicit,
			startIdx: idx[0],
			endIdx:   idx[1],
		})
	}

	// 2d. 2-digit year slash date: 12/22/26, 22/12/26
	for _, idx := range reNumericSlash2Y.FindAllStringSubmatchIndex(line, -1) {
		if !hasCleanNumericDateBoundaries(line, idx[0], idx[1]) {
			continue
		}
		first, _ := strconv.Atoi(line[idx[2]:idx[3]])
		second, _ := strconv.Atoi(line[idx[4]:idx[5]])
		yy, _ := strconv.Atoi(line[idx[6]:idx[7]])
		cd, ok := resolveNumericDayMonth(first, second, 2000+yy, "/", dateFormat, zoneName)
		if !ok {
			continue
		}
		addIfNoOverlap(parsedDateMatch{
			date:     cd,
			kind:     dateKindExplicit,
			startIdx: idx[0],
			endIdx:   idx[1],
		})
	}

	// 3. Month Day[-EndDay][, Year]: "Dec 15", "December 15, 2026", "Dec 15-17, 2026"
	for _, idx := range reMonthDay.FindAllStringSubmatchIndex(line, -1) {
		rawMonth := line[idx[2]:idx[3]]
		// Avoid false matches on lowercase modal verb "may" (e.g. "You may 2 tickets get")
		// unless an explicit 4-digit year is also present.
		if rawMonth == "may" && idx[8] < 0 {
			continue
		}
		mo, ok := parseMonthName(rawMonth)
		if !ok {
			continue
		}
		day, _ := strconv.Atoi(line[idx[4]:idx[5]])
		// Guard against matching a clock hour right before ':' (e.g. "May 3:00 PM").
		if idx[5] < len(line) && line[idx[5]] == ':' {
			continue
		}
		var cd civilDate
		if idx[8] >= 0 {
			y, _ := strconv.Atoi(line[idx[8]:idx[9]])
			cd, ok = validCivilDate(y, mo, day)
		} else {
			cd, ok = inferYearForMonthDay(mo, day, anchorDate)
		}
		if !ok {
			continue
		}
		matchEnd := idx[1]
		var endDate *civilDate
		if idx[6] >= 0 {
			// Ensure the second number is a day range (e.g. "Dec 15-17"), not a time ("Dec 15 - 2pm" or "Dec 15 - 10:30").
			afterSecond := line[idx[7]:]
			if !looksLikeTimeContinuation(afterSecond) {
				endDay, _ := strconv.Atoi(line[idx[6]:idx[7]])
				if endDay > day {
					if ed, edOK := validCivilDate(cd.year, cd.month, endDay); edOK {
						endDate = &ed
					}
				}
			} else {
				// Trim match span back to the first day so the following time is still free to pair.
				matchEnd = idx[5]
			}
		}
		addIfNoOverlap(parsedDateMatch{
			date:     cd,
			endDate:  endDate,
			kind:     dateKindExplicit,
			startIdx: idx[0],
			endIdx:   matchEnd,
		})
	}

	// 4. Day[-EndDay] [of] Month[, Year]: "15 Dec", "15-17 Dec 2026", "15th of December, 2026"
	for _, idx := range reDayMonth.FindAllStringSubmatchIndex(line, -1) {
		// Guard against matching minutes after ':' (e.g. "14:15 Dec").
		if idx[2] > 0 && line[idx[2]-1] == ':' {
			continue
		}
		rawMonth := line[idx[6]:idx[7]]
		if rawMonth == "may" && idx[8] < 0 {
			continue
		}
		day, _ := strconv.Atoi(line[idx[2]:idx[3]])
		mo, ok := parseMonthName(rawMonth)
		if !ok {
			continue
		}
		var cd civilDate
		if idx[8] >= 0 {
			y, _ := strconv.Atoi(line[idx[8]:idx[9]])
			cd, ok = validCivilDate(y, mo, day)
		} else {
			cd, ok = inferYearForMonthDay(mo, day, anchorDate)
		}
		if !ok {
			continue
		}
		var endDate *civilDate
		if idx[4] >= 0 {
			endDay, _ := strconv.Atoi(line[idx[4]:idx[5]])
			if endDay > day {
				if ed, edOK := validCivilDate(cd.year, cd.month, endDay); edOK {
					endDate = &ed
				}
			}
		}
		addIfNoOverlap(parsedDateMatch{
			date:     cd,
			endDate:  endDate,
			kind:     dateKindExplicit,
			startIdx: idx[0],
			endIdx:   idx[1],
		})
	}

	// 5. Relative weekdays: "this Thursday", "next Monday", "on Thursday"
	for _, idx := range reRelWeekday.FindAllStringSubmatchIndex(line, -1) {
		prep := strings.ToLower(line[idx[2]:idx[3]])
		wd, ok := parseWeekdayName(line[idx[4]:idx[5]])
		if !ok {
			continue
		}
		cd := resolveRelativeWeekday(anchorDate, prep, wd)
		addIfNoOverlap(parsedDateMatch{
			date:     cd,
			kind:     dateKindRelative,
			startIdx: idx[0],
			endIdx:   idx[1],
		})
	}

	// 6. "today" / "tomorrow"
	for _, idx := range reRelativeDay.FindAllStringSubmatchIndex(line, -1) {
		word := strings.ToLower(line[idx[2]:idx[3]])
		if word == "tomorrow" {
			addIfNoOverlap(parsedDateMatch{
				date:     anchorDate.nextDay(),
				kind:     dateKindRelative,
				startIdx: idx[0],
				endIdx:   idx[1],
			})
		} else {
			addIfNoOverlap(parsedDateMatch{
				date:     anchorDate,
				kind:     dateKindToday,
				startIdx: idx[0],
				endIdx:   idx[1],
			})
		}
	}

	return out
}

func isNumericDateDisallowedNeighbor(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '/' || b == '-' || b == '.'
}

func hasCleanNumericDateBoundaries(line string, start, end int) bool {
	if start > 0 && isNumericDateDisallowedNeighbor(line[start-1]) {
		return false
	}
	if end < len(line) && isNumericDateDisallowedNeighbor(line[end]) {
		// Allow a trailing sentence period (e.g. "on 12/22/2026.") as long as it is not
		// followed by a digit (which would be an IP/version like "10.12.2026.1").
		if line[end] == '.' && (end+1 >= len(line) || line[end+1] < '0' || line[end+1] > '9') {
			return true
		}
		return false
	}
	return true
}

func resolveNumericDayMonth(first, second, year int, sep, dateFormat, zoneName string) (civilDate, bool) {
	if first <= 0 || second <= 0 {
		return civilDate{}, false
	}
	// Unambiguous cases: one side exceeds 12.
	if first > 12 && second <= 12 {
		return validCivilDate(year, time.Month(second), first)
	}
	if second > 12 && first <= 12 {
		return validCivilDate(year, time.Month(first), second)
	}
	if first > 12 && second > 12 {
		return civilDate{}, false
	}

	// Ambiguous (both <= 12): respect explicit Workspace preference first.
	switch strings.ToLower(strings.TrimSpace(dateFormat)) {
	case "dmy":
		return validCivilDate(year, time.Month(second), first)
	case "mdy":
		return validCivilDate(year, time.Month(first), second)
	}

	// Dot-separated numeric dates (e.g. 05.04.2026) follow DD.MM.YYYY convention unless mdy is explicit.
	if sep == "." {
		return validCivilDate(year, time.Month(second), first)
	}

	// For auto/ymd/unset, infer MDY for US/Americas zones (and default UTC), DMY elsewhere.
	if isDefaultMDYTimezone(zoneName) {
		return validCivilDate(year, time.Month(first), second)
	}
	return validCivilDate(year, time.Month(second), first)
}

func isDefaultMDYTimezone(zoneName string) bool {
	z := strings.TrimSpace(zoneName)
	return z == "" || z == "UTC" || strings.HasPrefix(z, "America/") || strings.HasPrefix(z, "US/") || z == "Pacific/Honolulu"
}

func findBareWeekdayMatches(line string, anchorDate civilDate) []parsedDateMatch {
	var out []parsedDateMatch
	for _, idx := range reBareWeekday.FindAllStringSubmatchIndex(line, -1) {
		wd, ok := parseWeekdayName(line[idx[2]:idx[3]])
		if !ok {
			continue
		}
		out = append(out, parsedDateMatch{
			date:     resolveRelativeWeekday(anchorDate, "this", wd),
			kind:     dateKindRelative,
			startIdx: idx[0],
			endIdx:   idx[1],
		})
	}
	return out
}

func resolveRelativeWeekday(anchor civilDate, qualifier string, target time.Weekday) civilDate {
	anchorTime := time.Date(anchor.year, anchor.month, anchor.day, 0, 0, 0, 0, time.UTC)
	anchorWD := anchorTime.Weekday()
	var delta int
	switch qualifier {
	case "next":
		// Target weekday in the following Monday-to-Sunday week.
		aMon := (int(anchorWD) + 6) % 7
		tMon := (int(target) + 6) % 7
		delta = (7 - aMon) + tMon
	default:
		// "this" / "on": upcoming occurrence within 0..6 days.
		delta = (int(target) - int(anchorWD) + 7) % 7
	}
	res := anchorTime.AddDate(0, 0, delta)
	return civilDate{year: res.Year(), month: res.Month(), day: res.Day()}
}

func inferYearForMonthDay(mo time.Month, day int, anchor civilDate) (civilDate, bool) {
	anchorTime := time.Date(anchor.year, anchor.month, anchor.day, 0, 0, 0, 0, time.UTC)
	cd, ok := validCivilDate(anchor.year, mo, day)
	if ok {
		candTime := time.Date(cd.year, cd.month, cd.day, 0, 0, 0, 0, time.UTC)
		// If the date in the anchor year is more than 60 days in the past (e.g. Dec email mentioning Jan 5),
		// roll forward to next year.
		if anchorTime.Sub(candTime) > 60*24*time.Hour {
			if next, nextOK := validCivilDate(anchor.year+1, mo, day); nextOK {
				return next, true
			}
		}
		return cd, true
	}
	// Handle Feb 29 mentioned in a non-leap year by looking ahead to the next leap year.
	if mo == time.February && day == 29 {
		for offset := 1; offset <= 4; offset++ {
			if next, nextOK := validCivilDate(anchor.year+offset, mo, day); nextOK {
				return next, true
			}
		}
	}
	return civilDate{}, false
}

func parseMonthName(raw string) (time.Month, bool) {
	switch strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), ".")) {
	case "jan", "january":
		return time.January, true
	case "feb", "february":
		return time.February, true
	case "mar", "march":
		return time.March, true
	case "apr", "april":
		return time.April, true
	case "may":
		return time.May, true
	case "jun", "june":
		return time.June, true
	case "jul", "july":
		return time.July, true
	case "aug", "august":
		return time.August, true
	case "sep", "sept", "september":
		return time.September, true
	case "oct", "october":
		return time.October, true
	case "nov", "november":
		return time.November, true
	case "dec", "december":
		return time.December, true
	default:
		return 0, false
	}
}

func parseWeekdayName(raw string) (time.Weekday, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "sun", "sunday":
		return time.Sunday, true
	case "mon", "monday":
		return time.Monday, true
	case "tue", "tues", "tuesday":
		return time.Tuesday, true
	case "wed", "wednesday":
		return time.Wednesday, true
	case "thu", "thur", "thurs", "thursday":
		return time.Thursday, true
	case "fri", "friday":
		return time.Friday, true
	case "sat", "saturday":
		return time.Saturday, true
	default:
		return 0, false
	}
}

func parseTrailingTimezone(rest string) (*time.Location, int) {
	idx := reTrailingTZ.FindStringSubmatchIndex(rest)
	if idx == nil {
		return nil, 0
	}
	var token string
	var consumed int
	if idx[2] >= 0 {
		token = rest[idx[2]:idx[3]]
		// Advance through closing paren if present.
		consumed = idx[3]
		for consumed < len(rest) && (rest[consumed] == ' ' || rest[consumed] == '\t') {
			consumed++
		}
		if consumed < len(rest) && rest[consumed] == ')' {
			consumed++
		}
	} else if idx[4] >= 0 {
		token = rest[idx[4]:idx[5]]
		consumed = idx[5]
	}
	if token == "" {
		return nil, 0
	}
	loc, ok := parseExplicitTimezone(token)
	if !ok {
		return nil, 0
	}
	return loc, consumed
}

func findTimeMatches(line string, allowBare24h bool) []parsedTimeMatch {
	var out []parsedTimeMatch
	addIfNoOverlap := func(m parsedTimeMatch) {
		for _, existing := range out {
			if spansOverlap(existing.startIdx, existing.endIdx, m.startIdx, m.endIdx) {
				return
			}
		}
		out = append(out, m)
	}

	addMeridiemRange := func(idx []int, startIdx int) {
		sh, _ := strconv.Atoi(line[idx[2]:idx[3]])
		sm := 0
		if idx[4] >= 0 {
			sm, _ = strconv.Atoi(line[idx[4]:idx[5]])
		}
		sMer := ""
		if idx[6] >= 0 {
			sMer = normalizeMeridiem(line[idx[6]:idx[7]])
		}
		eh, _ := strconv.Atoi(line[idx[8]:idx[9]])
		em := 0
		if idx[10] >= 0 {
			em, _ = strconv.Atoi(line[idx[10]:idx[11]])
		}
		eMer := ""
		if idx[12] >= 0 {
			eMer = normalizeMeridiem(line[idx[12]:idx[13]])
		}
		// Require at least one meridiem in this matcher (24h-only ranges are matched below).
		if sMer == "" && eMer == "" {
			return
		}
		// Reject bare-integer starts preceded by non-time nouns like "Room 3 - 4pm".
		if sMer == "" && idx[4] < 0 && hasNonTimePrefix(line[:idx[2]]) {
			return
		}
		if sm > 59 || em > 59 {
			return
		}
		startH, endH, endNext, ok := resolveMeridiemRange(sh, sm, sMer, eh, em, eMer)
		if !ok {
			return
		}
		endIdx := idx[1]
		// Do not match if the end number is immediately followed by ':' (e.g. "2-3:30" parsed wrong).
		if endIdx < len(line) && line[endIdx] == ':' {
			return
		}
		srcLoc, tzLen := parseTrailingTimezone(line[endIdx:])
		endIdx += tzLen
		addIfNoOverlap(parsedTimeMatch{
			startHour: startH,
			startMin:  sm,
			endHour:   endH,
			endMin:    em,
			hasEnd:    true,
			endNext:   endNext,
			srcLoc:    srcLoc,
			startIdx:  startIdx,
			endIdx:    endIdx,
		})
	}

	// 1a. "between 2pm and 3:30pm"
	for _, idx := range reTimeRangeBetween.FindAllStringSubmatchIndex(line, -1) {
		addMeridiemRange(idx, idx[0])
	}

	// 1b. Time ranges with AM/PM on at least one side: "2:00–3:30 PM", "10am - 11:30am EST"
	for _, idx := range reTimeRangeMeridiem.FindAllStringSubmatchIndex(line, -1) {
		addMeridiemRange(idx, idx[2])
	}

	// 2. 24-hour explicit ranges (both sides have :MM): "14:00-15:00", "09:30 – 10:15 CET"
	for _, idx := range reTimeRange24h.FindAllStringSubmatchIndex(line, -1) {
		sh, _ := strconv.Atoi(line[idx[2]:idx[3]])
		sm, _ := strconv.Atoi(line[idx[4]:idx[5]])
		eh, _ := strconv.Atoi(line[idx[6]:idx[7]])
		em, _ := strconv.Atoi(line[idx[8]:idx[9]])
		if sh > 23 || sm > 59 || eh > 23 || em > 59 {
			continue
		}
		endNext := eh*60+em <= sh*60+sm
		endIdx := idx[1]
		srcLoc, tzLen := parseTrailingTimezone(line[endIdx:])
		endIdx += tzLen
		addIfNoOverlap(parsedTimeMatch{
			startHour: sh,
			startMin:  sm,
			endHour:   eh,
			endMin:    em,
			hasEnd:    true,
			endNext:   endNext,
			srcLoc:    srcLoc,
			startIdx:  idx[2],
			endIdx:    endIdx,
		})
	}

	// 2b. 24-hour range where start omits minutes and end has :MM (e.g. "Dec 15 9-10:30") when date/label is on the line.
	if allowBare24h {
		for _, idx := range reTimeRange24hStartHour.FindAllStringSubmatchIndex(line, -1) {
			if hasNonTimePrefix(line[:idx[2]]) {
				continue
			}
			sh, _ := strconv.Atoi(line[idx[2]:idx[3]])
			eh, _ := strconv.Atoi(line[idx[4]:idx[5]])
			em, _ := strconv.Atoi(line[idx[6]:idx[7]])
			if sh > 23 || eh > 23 || em > 59 {
				continue
			}
			endNext := eh*60+em <= sh*60
			endIdx := idx[1]
			srcLoc, tzLen := parseTrailingTimezone(line[endIdx:])
			endIdx += tzLen
			addIfNoOverlap(parsedTimeMatch{
				startHour: sh,
				startMin:  0,
				endHour:   eh,
				endMin:    em,
				hasEnd:    true,
				endNext:   endNext,
				srcLoc:    srcLoc,
				startIdx:  idx[2],
				endIdx:    endIdx,
			})
		}
	}

	// 3. Single 12-hour times: "at 3pm", "@ 9:30 AM PT", "3:00 PM"
	for _, idx := range reSingleTime12h.FindAllStringSubmatchIndex(line, -1) {
		sh, _ := strconv.Atoi(line[idx[2]:idx[3]])
		sm := 0
		if idx[4] >= 0 {
			sm, _ = strconv.Atoi(line[idx[4]:idx[5]])
		}
		mer := normalizeMeridiem(line[idx[6]:idx[7]])
		h24, ok := to24Hour(sh, mer)
		if !ok || sm > 59 {
			continue
		}
		endIdx := idx[1]
		srcLoc, tzLen := parseTrailingTimezone(line[endIdx:])
		endIdx += tzLen
		addIfNoOverlap(parsedTimeMatch{
			startHour: h24,
			startMin:  sm,
			srcLoc:    srcLoc,
			startIdx:  idx[2],
			endIdx:    endIdx,
		})
	}

	// 4. Single 24-hour times: "at 14:00", "@ 15:30 UTC", or "14:00" when date/label is on the same line.
	for _, idx := range reSingleTime24h.FindAllStringSubmatchIndex(line, -1) {
		hasPrefix := idx[2] >= 0
		sh, _ := strconv.Atoi(line[idx[4]:idx[5]])
		sm, _ := strconv.Atoi(line[idx[6]:idx[7]])
		if sh > 23 || sm > 59 {
			continue
		}
		endIdx := idx[1]
		srcLoc, tzLen := parseTrailingTimezone(line[endIdx:])
		endIdx += tzLen
		if !hasPrefix && srcLoc == nil && !allowBare24h {
			continue
		}
		addIfNoOverlap(parsedTimeMatch{
			startHour: sh,
			startMin:  sm,
			srcLoc:    srcLoc,
			startIdx:  idx[4],
			endIdx:    endIdx,
		})
	}

	// 5. "at noon" / "at midnight"
	for _, idx := range reNoonMidnight.FindAllStringSubmatchIndex(line, -1) {
		word := strings.ToLower(line[idx[2]:idx[3]])
		h := 12
		if word == "midnight" {
			h = 0
		}
		endIdx := idx[1]
		srcLoc, tzLen := parseTrailingTimezone(line[endIdx:])
		endIdx += tzLen
		addIfNoOverlap(parsedTimeMatch{
			startHour: h,
			startMin:  0,
			srcLoc:    srcLoc,
			startIdx:  idx[0],
			endIdx:    endIdx,
		})
	}

	return out
}

func normalizeMeridiem(raw string) string {
	s := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(raw), ".", ""))
	if s == "am" {
		return "am"
	}
	if s == "pm" {
		return "pm"
	}
	return ""
}

func to24Hour(hour int, mer string) (int, bool) {
	if hour < 1 || hour > 12 {
		return 0, false
	}
	if mer == "am" {
		if hour == 12 {
			return 0, true
		}
		return hour, true
	}
	if mer == "pm" {
		if hour == 12 {
			return 12, true
		}
		return hour + 12, true
	}
	return 0, false
}

func resolveMeridiemRange(sh, sm int, sMer string, eh, em int, eMer string) (startH, endH int, endNext bool, ok bool) {
	switch {
	case sMer != "" && eMer != "":
		var ok1, ok2 bool
		startH, ok1 = to24Hour(sh, sMer)
		endH, ok2 = to24Hour(eh, eMer)
		if !ok1 || !ok2 {
			return 0, 0, false, false
		}
		endNext = endH*60+em <= startH*60+sm
		return startH, endH, endNext, true
	case sMer == "" && eMer != "":
		var ok2 bool
		endH, ok2 = to24Hour(eh, eMer)
		if !ok2 || sh < 1 || sh > 12 {
			return 0, 0, false, false
		}
		// Try inheriting end's meridiem first (e.g. "2:00-3:30 PM" -> 14:00-15:30).
		sameMerH, _ := to24Hour(sh, eMer)
		if sameMerH*60+sm < endH*60+em {
			return sameMerH, endH, false, true
		}
		// Otherwise use the opposite meridiem (e.g. "11:00-1:00 PM" -> 11:00 AM - 1:00 PM).
		otherMer := "am"
		if eMer == "am" {
			otherMer = "pm"
		}
		otherH, _ := to24Hour(sh, otherMer)
		endNext = endH*60+em <= otherH*60+sm
		return otherH, endH, endNext, true
	case sMer != "" && eMer == "":
		var ok1 bool
		startH, ok1 = to24Hour(sh, sMer)
		if !ok1 || eh < 1 || eh > 12 {
			return 0, 0, false, false
		}
		sameMerH, _ := to24Hour(eh, sMer)
		if startH*60+sm < sameMerH*60+em {
			return startH, sameMerH, false, true
		}
		otherMer := "pm"
		if sMer == "pm" {
			otherMer = "am"
		}
		otherH, _ := to24Hour(eh, otherMer)
		endNext = otherH*60+em <= startH*60+sm
		return startH, otherH, endNext, true
	default:
		return 0, 0, false, false
	}
}

var (
	reNumericOffsetTZ = regexp.MustCompile(`(?i)^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$`)
	ianaAbbrevZones   = map[string]string{
		"ET":  "America/New_York",
		"CT":  "America/Chicago",
		"MT":  "America/Denver",
		"PT":  "America/Los_Angeles",
		"AKT": "America/Anchorage",
	}
	fixedAbbrevOffsets = map[string]int{
		"UTC":  0,
		"GMT":  0,
		"WET":  0,
		"WEST": 1 * 3600,
		"BST":  1 * 3600,
		"CET":  1 * 3600,
		"CEST": 2 * 3600,
		"EET":  2 * 3600,
		"EEST": 3 * 3600,
		"IST":  5*3600 + 30*60,
		"SGT":  8 * 3600,
		"HKT":  8 * 3600,
		"AWST": 8 * 3600,
		"JST":  9 * 3600,
		"KST":  9 * 3600,
		"ACST": 9*3600 + 30*60,
		"AEST": 10 * 3600,
		"ACDT": 10*3600 + 30*60,
		"AEDT": 11 * 3600,
		"NZST": 12 * 3600,
		"NZDT": 13 * 3600,
		"ADT":  -3 * 3600,
		"AST":  -4 * 3600,
		"EDT":  -4 * 3600,
		"EST":  -5 * 3600,
		"CDT":  -5 * 3600,
		"CST":  -6 * 3600,
		"MDT":  -6 * 3600,
		"MST":  -7 * 3600,
		"PDT":  -7 * 3600,
		"PST":  -8 * 3600,
		"AKDT": -8 * 3600,
		"AKST": -9 * 3600,
		"HST":  -10 * 3600,
	}
)

func parseExplicitTimezone(raw string) (*time.Location, bool) {
	s := strings.TrimSpace(raw)
	s = strings.Trim(s, "().,;:")
	if s == "" {
		return nil, false
	}

	if m := reNumericOffsetTZ.FindStringSubmatch(s); m != nil {
		sign := 1
		if m[1] == "-" {
			sign = -1
		}
		hours, err := strconv.Atoi(m[2])
		if err != nil || hours > 14 {
			return nil, false
		}
		mins := 0
		if m[3] != "" {
			mins, err = strconv.Atoi(m[3])
			if err != nil || mins > 59 {
				return nil, false
			}
		}
		offset := sign * (hours*3600 + mins*60)
		return time.FixedZone(strings.ToUpper(s), offset), true
	}

	upper := strings.ToUpper(s)
	if iana, ok := ianaAbbrevZones[upper]; ok {
		if loc, err := time.LoadLocation(iana); err == nil {
			return loc, true
		}
	}
	if offset, ok := fixedAbbrevOffsets[upper]; ok {
		if offset == 0 {
			return time.UTC, true
		}
		return time.FixedZone(upper, offset), true
	}

	// Explicit IANA timezone name (e.g. America/New_York, Europe/Berlin).
	if strings.Contains(s, "/") && s != "Local" {
		if loc, err := time.LoadLocation(s); err == nil {
			return loc, true
		}
	}

	return nil, false
}

// ---------------------------------------------------------------------------
// URL extraction (Priority 1 conferencing, Priority 2 clean non-footer link)
// ---------------------------------------------------------------------------

var (
	reZoomPath       = regexp.MustCompile(`(?i)^/(?:(?:j|s|w|my)/[^/]+|wc/(?:join/[^/]+|[^/]+/join)|meeting/[^/]+)`)
	reGoogleMeetPath = regexp.MustCompile(`(?i)^/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}(?:/|$)|lookup/[^/]+|_meet/[^/]+)`)
	reGCoMeetPath    = regexp.MustCompile(`(?i)^/meet/[^/]+`)
	reTeamsPath      = regexp.MustCompile(`(?i)^/(?:l/meetup-join/[^/]+|meet/[^/]+|dl/launcher/[^/]+)`)
	reWebexPath      = regexp.MustCompile(`(?i)^/(?:(?:meet|join|m)/[^/]+|[^/]+/(?:j|e)\.php|[^/]+/onstage/g\.php|wbxmjs/joinservice/[^/]+|webappng/sites/[^/]+\/meeting/[^/]+)`)
	reJitsiRoomPath  = regexp.MustCompile(`^/[^/]+`)
	reJaasRoomPath   = regexp.MustCompile(`^/[^/]+/[^/]+`)
	reWherebyRoom    = regexp.MustCompile(`^/[^/]+`)
	reDiscordPath    = regexp.MustCompile(`(?i)^/(?:invite/[^/]+|channels/[^/]+/[^/]+|events/[^/]+)`)

	wherebyNonRoomPrefixes = []string{
		"/information", "/pricing", "/blog", "/privacy", "/terms",
		"/about", "/careers", "/contact", "/support", "/login", "/signup",
	}

	socialProfileHosts = map[string]bool{
		"twitter.com":     true,
		"x.com":           true,
		"facebook.com":    true,
		"fb.com":          true,
		"instagram.com":   true,
		"linkedin.com":    true,
		"tiktok.com":      true,
		"threads.net":     true,
		"pinterest.com":   true,
		"snapchat.com":    true,
		"bsky.app":        true,
		"mastodon.social": true,
	}

	trackingHostSuffixes = []string{
		"sendgrid.net",
		"mandrillapp.com",
		"list-manage.com",
		"mailchi.mp",
		"hubspotlinks.com",
		"awstrack.me",
		"doubleclick.net",
		"google-analytics.com",
		"googletagmanager.com",
		"pardot.com",
		"exacttarget.com",
		"marketo.com",
		"klaviyomail.com",
	}

	trackingHostPrefixes = []string{
		"track.", "tracking.", "click.", "clicks.", "open.", "pixel.", "trk.", "beacon.",
	}

	excludedAssetExtensions = []string{
		".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".avif",
		".css", ".js", ".woff", ".woff2", ".ttf", ".eot",
	}

	reExcludedLinkKeywords = regexp.MustCompile(`(?i)\b(?:unsubscribe|opt[-_ ]?out|manage\s+preferences|email\s+preferences|notification\s+preferences|notification\s+settings|privacy\s+policy|privacy|terms\s+of\s+(?:service|use)|terms\s*&\s*conditions|cookie\s+policy|view\s+in\s+browser|view\s+online|web\s+version)\b`)
	reExcludedURLPath      = regexp.MustCompile(`(?i)(?:^|[/._?&=-])(?:unsubscribe|opt[-_]?out|preferences|manage[-_]?preferences|email[-_]?preferences|subscriptions|privacy|privacy[-_]?policy|terms|terms[-_]?of[-_]?(?:service|use)|tos|legal|cookies?|webversion|view[-_]?in[-_]?browser|list-manage)(?:$|[/._?&=-])`)
	reAuthURLPath          = regexp.MustCompile(`(?i)(?:^|/)(?:login|log-in|signin|sign-in|logout|log-out|reset|reset-password|forgot-password|verify|confirm|auth|oauth|oauth2|magic|magic-link|sso|activate)(?:/|$)`)
	reTrackingURLPath      = regexp.MustCompile(`(?i)(?:^|/)(?:wf/(?:open|click)|ls/click|track(?:ing)?|pixel|beacon|open\.(?:gif|png)|t/[co]/|e/[co]/|r/click|trk/|email-tracking)(?:/|$|\?)`)
	reTimeContinuation     = regexp.MustCompile(`(?i)^(?::\d{2}|\s*(?:a\.m\.|p\.m\.|am\b|pm\b))`)
	reNonTimePrefix        = regexp.MustCompile(`(?i)(?:(?:^|[^a-z])(?:room|rm|suite|ste|building|bldg|floor|fl|table|desk|booth|hall|gate|terminal|pier|unit|apt|level|lot|bay|track|stage|part|step|item|option|phase|tier|chapter|section|page|version|no|num)|#)\.?\s*$`)

	sensitiveQueryKeys = map[string]bool{
		"token":        true,
		"auth":         true,
		"signature":    true,
		"sig":          true,
		"key":          true,
		"code":         true,
		"otp":          true,
		"magic":        true,
		"access_token": true,
		"id_token":     true,
		"session":      true,
		"nonce":        true,
		"secret":       true,
		"jwt":          true,
		"password":     true,
		"reset":        true,
	}
)

func looksLikeTimeContinuation(rest string) bool {
	return reTimeContinuation.MatchString(rest)
}

func hasNonTimePrefix(before string) bool {
	return reNonTimePrefix.MatchString(before)
}

func extractURLSuggestion(subject, textBody string, htmlLinks []urlCandidate) (string, string, bool) {
	candidates := collectTextURLCandidates(subject, textBody)
	candidates = append(candidates, htmlLinks...)

	// Deduplicate by normalized URL while preserving order; if any duplicate is non-footer/non-icon, keep the cleanest metadata.
	deduped := make([]urlCandidate, 0, len(candidates))
	indexByNorm := make(map[string]int, len(candidates))
	for _, c := range candidates {
		if idx, exists := indexByNorm[c.normalized]; exists {
			if !c.inFooter {
				deduped[idx].inFooter = false
			}
			if !c.iconOnly {
				deduped[idx].iconOnly = false
			}
			if deduped[idx].anchorText == "" && c.anchorText != "" {
				deduped[idx].anchorText = c.anchorText
			}
			continue
		}
		indexByNorm[c.normalized] = len(deduped)
		deduped = append(deduped, c)
	}

	// Priority 1: Recognized conferencing links (Zoom, Google Meet, Microsoft Teams, Webex, Jitsi, Whereby, Discord).
	for _, c := range deduped {
		if isConferencingURL(c.normalized) {
			return c.normalized, URLKindConferencing, true
		}
	}

	// Priority 2: First clean non-footer body link.
	for _, c := range deduped {
		if isCleanBodyLink(c) {
			return c.normalized, URLKindLink, true
		}
	}

	return "", "", false
}

func collectTextURLCandidates(subject, textBody string) []urlCandidate {
	var out []urlCandidate
	extractFromLine := func(line string, inFooter bool) {
		for _, match := range rePlainTextURLToken.FindAllString(line, -1) {
			trimmed := trimTrailingURLDelimiters(match)
			norm, ok := normalizeHTTPURL(trimmed)
			if !ok {
				continue
			}
			out = append(out, urlCandidate{
				rawURL:     trimmed,
				normalized: norm,
				lineText:   line,
				inFooter:   inFooter,
			})
		}
	}

	if strings.TrimSpace(subject) != "" {
		extractFromLine(subject, false)
	}

	inFooter := false
	for _, line := range primaryBodyLines(textBody) {
		trimmed := strings.TrimSpace(line)
		// RFC 3676 signature delimiter "-- " or standalone "---" / "___" before footer boilerplate.
		if line == "-- " || trimmed == "--" {
			inFooter = true
			continue
		}
		lineFooter := inFooter || reExcludedLinkKeywords.MatchString(trimmed)
		extractFromLine(line, lineFooter)
	}
	return out
}

func trimTrailingURLDelimiters(raw string) string {
	s := raw
	for len(s) > 0 {
		last := s[len(s)-1]
		switch last {
		case '.', ',', ';', ':', '!', '?', '\'', '"', '>':
			s = s[:len(s)-1]
		case ')':
			if strings.Count(s, "(") < strings.Count(s, ")") {
				s = s[:len(s)-1]
			} else {
				return s
			}
		case ']':
			if strings.Count(s, "[") < strings.Count(s, "]") {
				s = s[:len(s)-1]
			} else {
				return s
			}
		case '}':
			if strings.Count(s, "{") < strings.Count(s, "}") {
				s = s[:len(s)-1]
			} else {
				return s
			}
		default:
			// Also trim common UTF-8 closing punctuation.
			trimmed := strings.TrimRight(s, "’”»›。，；：！？")
			if len(trimmed) < len(s) {
				s = trimmed
				continue
			}
			return s
		}
	}
	return s
}

func normalizeHTTPURL(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	for _, r := range s {
		if r <= 0x1f || r == 0x7f || unicode.IsSpace(r) {
			return "", false
		}
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	if u.User != nil {
		return "", false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "" || host == "." || host == ".." {
		return "", false
	}
	u.Scheme = scheme
	return u.String(), true
}

func hostMatchesDomain(host, domain string) bool {
	return host == domain || strings.HasSuffix(host, "."+domain)
}

func isConferencingURL(normalized string) bool {
	u, err := url.Parse(normalized)
	if err != nil {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	path := u.Path

	// 1. Zoom
	if (hostMatchesDomain(host, "zoom.us") || hostMatchesDomain(host, "zoom.com") || hostMatchesDomain(host, "zoomgov.com")) &&
		reZoomPath.MatchString(path) {
		return true
	}
	// 2. Google Meet
	if (host == "meet.google.com" && reGoogleMeetPath.MatchString(path)) ||
		(host == "g.co" && reGCoMeetPath.MatchString(path)) {
		return true
	}
	// 3. Microsoft Teams
	if (host == "teams.microsoft.com" || host == "teams.live.com" || host == "teams.cloud.microsoft" || hostMatchesDomain(host, "teams.microsoft.us")) &&
		reTeamsPath.MatchString(path) {
		return true
	}
	// 4. Webex
	if hostMatchesDomain(host, "webex.com") && reWebexPath.MatchString(path) {
		return true
	}
	// 5. Jitsi
	if (hostMatchesDomain(host, "jit.si") && reJitsiRoomPath.MatchString(path)) ||
		(host == "8x8.vc" && reJaasRoomPath.MatchString(path)) {
		return true
	}
	// 6. Whereby
	if hostMatchesDomain(host, "whereby.com") && reWherebyRoom.MatchString(path) {
		lowerPath := strings.ToLower(path)
		for _, nonRoom := range wherebyNonRoomPrefixes {
			if lowerPath == nonRoom || strings.HasPrefix(lowerPath, nonRoom+"/") {
				return false
			}
		}
		return true
	}
	// 7. Discord
	if (hostMatchesDomain(host, "discord.gg") && reJitsiRoomPath.MatchString(path)) ||
		((hostMatchesDomain(host, "discord.com") || hostMatchesDomain(host, "discordapp.com")) && reDiscordPath.MatchString(path)) {
		return true
	}

	return false
}

func isCleanBodyLink(c urlCandidate) bool {
	if c.inFooter || c.iconOnly {
		return false
	}
	if c.anchorText != "" && reExcludedLinkKeywords.MatchString(c.anchorText) {
		return false
	}
	u, err := url.Parse(c.normalized)
	if err != nil {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	bareHost := strings.TrimPrefix(host, "www.")
	lowerPath := strings.ToLower(u.Path)
	lowerPathAndQuery := lowerPath
	if u.RawQuery != "" {
		lowerPathAndQuery += "?" + strings.ToLower(u.RawQuery)
	}

	// Exclude social-profile hosts and YouTube channel/profile URLs.
	if socialProfileHosts[bareHost] {
		return false
	}
	if (bareHost == "youtube.com" || bareHost == "m.youtube.com") &&
		(strings.HasPrefix(lowerPath, "/@") || strings.HasPrefix(lowerPath, "/c/") ||
			strings.HasPrefix(lowerPath, "/channel/") || strings.HasPrefix(lowerPath, "/user/")) {
		return false
	}

	// Exclude tracking/click/pixel subdomains and known ESP trackers.
	for _, prefix := range trackingHostPrefixes {
		if strings.HasPrefix(host, prefix) {
			return false
		}
	}
	for _, suffix := range trackingHostSuffixes {
		if hostMatchesDomain(host, suffix) {
			return false
		}
	}
	if reTrackingURLPath.MatchString(lowerPathAndQuery) {
		return false
	}

	// Exclude direct image / static asset URLs.
	for _, ext := range excludedAssetExtensions {
		if strings.HasSuffix(lowerPath, ext) {
			return false
		}
	}

	// Exclude unsubscribe, preferences, privacy, terms, and legal links.
	if reExcludedURLPath.MatchString(lowerPathAndQuery) {
		return false
	}

	// Exclude personal sign-in, password-reset, verification, and tokenized auth links
	// so private mailbox credentials never sync to external calendars or attendees.
	if reAuthURLPath.MatchString(lowerPath) {
		return false
	}
	for paramKey := range u.Query() {
		if sensitiveQueryKeys[strings.ToLower(strings.TrimSpace(paramKey))] {
			return false
		}
	}

	return true
}

// ---------------------------------------------------------------------------
// Labeled location extraction
// ---------------------------------------------------------------------------

var reLabeledLocation = regexp.MustCompile(`(?i)^\s*(?:[-*•▪▸]\s*)?(?:\*\*|__)?(?:location|where|venue)(?:\*\*|__)?\s*:\s*(.+)$`)

func extractLocationSuggestion(primaryBody, htmlText, extractedURL string) string {
	sources := []string{primaryBody}
	if htmlText != "" && htmlText != primaryBody {
		sources = append(sources, htmlText)
	}
	for _, src := range sources {
		if strings.TrimSpace(src) == "" {
			continue
		}
		for _, line := range stripSignatureLines(primaryBodyLines(src)) {
			m := reLabeledLocation.FindStringSubmatch(line)
			if m == nil {
				continue
			}
			val := cleanLocationLine(m[1])
			if val == "" {
				continue
			}
			if locationOnlyRepeatsURL(val, extractedURL) {
				continue
			}
			return val
		}
	}
	return ""
}

func cleanLocationLine(raw string) string {
	s := strings.TrimSpace(raw)
	// Strip leading/trailing markdown bold markers if wrapped.
	s = strings.TrimPrefix(s, "**")
	s = strings.TrimSuffix(s, "**")
	s = strings.TrimPrefix(s, "__")
	s = strings.TrimSuffix(s, "__")
	s = collapseSpaces(s)
	if s == "" {
		return ""
	}
	runes := []rune(s)
	if len(runes) > maxLocationRunes {
		s = strings.TrimSpace(string(runes[:maxLocationRunes]))
	}
	return s
}

func collapseSpaces(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	inSpace := false
	for _, r := range s {
		if unicode.IsControl(r) && !unicode.IsSpace(r) {
			continue
		}
		if unicode.IsSpace(r) {
			if !inSpace && b.Len() > 0 {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		b.WriteRune(r)
		inSpace = false
	}
	return strings.TrimSpace(b.String())
}

func locationOnlyRepeatsURL(val, extractedURL string) bool {
	if extractedURL == "" {
		return false
	}
	trimmed := strings.TrimSpace(val)
	// Strip surrounding angle brackets, parens, quotes, or trailing punctuation.
	trimmed = strings.Trim(trimmed, "<>()[]\"'.,;:!?")
	trimmed = strings.TrimSpace(trimmed)
	if trimmed == "" {
		return true
	}
	normVal, ok := normalizeHTTPURL(trimmed)
	if !ok {
		return false
	}
	return canonicalURLCompare(normVal) == canonicalURLCompare(extractedURL)
}

func canonicalURLCompare(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return strings.TrimRight(strings.ToLower(raw), "/")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	u.Host = strings.ToLower(u.Host)
	u.Path = strings.TrimRight(u.Path, "/")
	return u.String()
}
