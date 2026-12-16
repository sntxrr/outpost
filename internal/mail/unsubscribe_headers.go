package mail

import (
	"errors"
	"net/netip"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// AutoSubmittedNone indicates an ordinary non-automated message.
	AutoSubmittedNone = "none"
	// AutoSubmittedReplied indicates an RFC 3834 / X-Autoreply out-of-office or
	// automated reply message.
	AutoSubmittedReplied = "auto_replied"
	// AutoSubmittedGenerated indicates an RFC 3834 auto-generated system message.
	AutoSubmittedGenerated = "auto_generated"
	// AutoSubmittedBulk indicates a bulk or mailing-list message (Precedence).
	AutoSubmittedBulk = "bulk"

	// ListUnsubscribePostOneClick is the exact canonical RFC 8058 header value.
	ListUnsubscribePostOneClick = "List-Unsubscribe=One-Click"

	maxUnsubscribeURLBytes        = 2048
	maxUnsubscribeMailtoBodyRunes = 4096
	maxListDisplayLabelRunes      = 200
)

var (
	// ErrInvalidUnsubscribeURL is returned when an unsubscribe HTTPS URL fails
	// strict scheme, syntax, or outbound policy checks.
	ErrInvalidUnsubscribeURL = errors.New("invalid unsubscribe HTTPS URL")
	// ErrInvalidUnsubscribeMailto is returned when a List-Unsubscribe mailto:
	// URI fails strict RFC 6068 validation.
	ErrInvalidUnsubscribeMailto = errors.New("invalid unsubscribe mailto URI")
)

// UnsubscribeMailto holds a strictly validated RFC 6068 mailto: unsubscribe target.
type UnsubscribeMailto struct {
	To      string
	Subject string
	Body    string
}

// ParsedListUnsubscribe holds the validated RFC 2369 entries extracted from a
// single-instance List-Unsubscribe header.
type ParsedListUnsubscribe struct {
	// Entries stores canonicalized angle-bracketed entries ("<...>"), containing
	// only validated https:// and mailto: URIs in their original order.
	Entries   []string
	HTTPSURL  string
	HTTPSHost string
	Mailto    *UnsubscribeMailto
}

// CanonicalHeader returns the stored comma-separated "<...>" representation
// (or empty string if no valid https:// or mailto: entries exist).
func (p ParsedListUnsubscribe) CanonicalHeader() string {
	if len(p.Entries) == 0 {
		return ""
	}
	return strings.Join(p.Entries, ", ")
}

// ValidateUnsubscribeHTTPSURL validates raw as a strict https:// URL suitable
// for RFC 8058 one-click POST or manual web fallback. Only https:// is allowed
// (never http://, javascript:, file:, data:, etc.), with no credentials,
// control characters, fragments, or disallowed/private hosts.
func ValidateUnsubscribeHTTPSURL(raw string) (string, string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > maxUnsubscribeURLBytes {
		return "", "", ErrInvalidUnsubscribeURL
	}
	if strings.ContainsFunc(raw, unicode.IsControl) {
		return "", "", ErrInvalidUnsubscribeURL
	}
	// Normalize case-insensitive https:// scheme before outbound.URL check.
	if len(raw) < len("https://") || !strings.EqualFold(raw[:len("https://")], "https://") {
		return "", "", ErrInvalidUnsubscribeURL
	}
	norm := "https://" + raw[len("https://"):]
	u, err := outbound.URL(norm)
	if err != nil || u.Scheme != "https" {
		return "", "", ErrInvalidUnsubscribeURL
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return "", "", ErrInvalidUnsubscribeURL
	}
	if _, err := netip.ParseAddr(host); err == nil {
		// Reject raw IP literals for List-Unsubscribe URLs; legitimate mailing
		// lists use DNS hostnames and IP literals are an SSRF/phishing vector.
		return "", "", ErrInvalidUnsubscribeURL
	}
	if _, err := url.Parse(u.String()); err != nil {
		return "", "", ErrInvalidUnsubscribeURL
	}
	return u.String(), host, nil
}

// ParseUnsubscribeMailto strictly validates an RFC 6068 mailto: URI:
//   - Single valid recipient address only (multiple comma-separated recipients rejected).
//   - Preserves literal '+' in subaddresses and query values (never treated as space).
//   - Allows only 'subject' and 'body' query parameters (case-insensitive); all
//     other parameters (to, cc, bcc, in-reply-to, etc.) are dropped.
//   - Strips CR, LF, and all control characters from subject and body.
func ParseUnsubscribeMailto(rawURI string) (UnsubscribeMailto, error) {
	rawURI = strings.TrimSpace(rawURI)
	if len(rawURI) < len("mailto:") || !strings.EqualFold(rawURI[:len("mailto:")], "mailto:") {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	if len(rawURI) > maxUnsubscribeURLBytes*2 {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	if strings.ContainsFunc(rawURI, unicode.IsControl) {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	rest := rawURI[len("mailto:"):]
	// Reject fragments; RFC 6068 mailto URIs do not carry fragments.
	if strings.ContainsRune(rest, '#') {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	rawTo, rawQuery, hasQuery := strings.Cut(rest, "?")
	// Reject multiple recipients before and after percent-decoding.
	if rawTo == "" || strings.ContainsRune(rawTo, ',') {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	// Use PathUnescape (not QueryUnescape) so literal '+' stays '+' per RFC 6068.
	decodedTo, err := url.PathUnescape(rawTo)
	if err != nil {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	if decodedTo == "" || strings.ContainsRune(decodedTo, ',') || strings.ContainsFunc(decodedTo, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r)
	}) {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	checked, err := checkAddress(MailAddress{Address: decodedTo})
	if err != nil {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	at := strings.LastIndexByte(checked.Address, '@')
	if at <= 0 || at >= len(checked.Address)-1 {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	localPart := checked.Address[:at]
	domain, ok := normalizeDomain(checked.Address[at+1:])
	if !ok || domain == "localhost" || strings.HasSuffix(domain, ".localhost") {
		return UnsubscribeMailto{}, ErrInvalidUnsubscribeMailto
	}
	out := UnsubscribeMailto{
		To: localPart + "@" + domain,
	}

	if !hasQuery || rawQuery == "" {
		return out, nil
	}

	var hasSubject, hasBody bool
	for _, pair := range strings.Split(rawQuery, "&") {
		if pair == "" {
			continue
		}
		rawKey, rawVal, hasEq := strings.Cut(pair, "=")
		if !hasEq {
			continue
		}
		key, err := url.PathUnescape(rawKey)
		if err != nil {
			continue
		}
		key = strings.ToLower(strings.TrimSpace(key))
		// RFC 6068 §2 allows arbitrary header fields including 'to=', 'cc=',
		// and 'bcc=' in query strings. Deliberately drop all parameters other
		// than 'subject' and 'body' so a List-Unsubscribe mailto URI can never
		// inject extra recipients or forge mail headers.
		if key != "subject" && key != "body" {
			continue
		}
		val, err := url.PathUnescape(rawVal)
		if err != nil {
			continue
		}
		cleaned := stripCRAndControls(val)
		switch key {
		case "subject":
			if !hasSubject {
				out.Subject = truncateRunes(strings.TrimSpace(cleaned), maxComposeSubject)
				hasSubject = true
			}
		case "body":
			if !hasBody {
				out.Body = truncateRunes(strings.TrimSpace(cleaned), maxUnsubscribeMailtoBodyRunes)
				hasBody = true
			}
		}
	}
	return out, nil
}

// ParseListUnsubscribeValue parses a single List-Unsubscribe header body using
// strict RFC 2369 "<...>" rules. Whitespace inside angle brackets is ignored
// per RFC 2369 §2. Only validated https:// and mailto: URIs are retained;
// http://, javascript:, file:, data:, bare unbracketed URLs, and malformed
// syntax are rejected.
func ParseListUnsubscribeValue(raw string) ParsedListUnsubscribe {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ParsedListUnsubscribe{}
	}

	tokens, ok := parseRFC2369AngleBracketList(raw)
	if !ok || len(tokens) == 0 {
		return ParsedListUnsubscribe{}
	}

	var out ParsedListUnsubscribe
	for _, tok := range tokens {
		uri := stripAllWhitespace(tok)
		if uri == "" {
			continue
		}
		switch {
		case len(uri) >= len("https://") && strings.EqualFold(uri[:len("https://")], "https://"):
			cleanURL, host, err := ValidateUnsubscribeHTTPSURL(uri)
			if err != nil {
				continue
			}
			out.Entries = append(out.Entries, "<"+cleanURL+">")
			if out.HTTPSURL == "" {
				out.HTTPSURL = cleanURL
				out.HTTPSHost = host
			}
		case len(uri) >= len("mailto:") && strings.EqualFold(uri[:len("mailto:")], "mailto:"):
			mt, err := ParseUnsubscribeMailto(uri)
			if err != nil {
				continue
			}
			// Preserve normalized lowercase scheme while keeping original query/subaddress intact.
			cleanEntry := "mailto:" + uri[len("mailto:"):]
			out.Entries = append(out.Entries, "<"+cleanEntry+">")
			if out.Mailto == nil {
				mtCopy := mt
				out.Mailto = &mtCopy
			}
		default:
			// Reject http://, javascript:, file:, data:, ftp:, etc.
			continue
		}
	}
	return out
}

// parseRFC2369AngleBracketList parses a comma-separated list of "<...>" entries,
// ignoring RFC 5322 comments and whitespace outside angle brackets. Any stray
// non-comment text outside "<...>", missing comma between entries, or unclosed
// delimiter fails closed and returns ok=false.
func parseRFC2369AngleBracketList(s string) ([]string, bool) {
	var (
		out         []string
		i           int
		expectEntry = true
	)
	skipCFWS := func() bool {
		for i < len(s) {
			c := s[i]
			if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
				i++
				continue
			}
			if c == '(' {
				depth := 1
				i++
				for i < len(s) && depth > 0 {
					switch s[i] {
					case '\\':
						i += 2
						if i > len(s) {
							return false
						}
						continue
					case '(':
						depth++
					case ')':
						depth--
					}
					i++
				}
				if depth != 0 {
					return false
				}
				continue
			}
			break
		}
		return true
	}

	for {
		if !skipCFWS() {
			return nil, false
		}
		if i >= len(s) {
			if expectEntry {
				return nil, false
			}
			return out, true
		}
		if expectEntry {
			if s[i] != '<' {
				return nil, false
			}
			i++ // consume '<'
			start := i
			for i < len(s) && s[i] != '>' {
				if s[i] == '<' {
					return nil, false
				}
				i++
			}
			if i >= len(s) || s[i] != '>' {
				return nil, false
			}
			inner := s[start:i]
			if strings.TrimSpace(inner) == "" {
				return nil, false
			}
			out = append(out, inner)
			i++ // consume '>'
			expectEntry = false
			continue
		}
		if s[i] != ',' {
			return nil, false
		}
		i++ // consume ','
		expectEntry = true
	}
}

// ParseListUnsubscribePostValue validates a single List-Unsubscribe-Post header
// value per RFC 8058 §3.1: case-insensitive exact match to
// "List-Unsubscribe=One-Click" with no extra parameters.
func ParseListUnsubscribePostValue(raw string) string {
	cleaned, ok := stripRFC5322Comments(raw)
	if !ok {
		return ""
	}
	cleaned = strings.TrimSpace(cleaned)
	if strings.EqualFold(cleaned, ListUnsubscribePostOneClick) {
		return ListUnsubscribePostOneClick
	}
	return ""
}

// DeriveListKey computes the 3-tier canonical mailing-list identity key:
//  1. list_id:<token> — lowercased RFC 2919 §6 <list-id> angle-bracket token
//     (ignoring display phrase and internal whitespace; rejecting .localhost).
//  2. sender_unsub:<from_domain>|<unsub_authority> — normalized From domain
//     paired with the List-Unsubscribe https:// host or mailto: address
//     (stripping rotating +token local-parts).
//  3. sender:<from_address> — normalized lowercase From address fallback.
func DeriveListKey(listID, listUnsubscribe, fromAddress string) string {
	if tok := extractCanonicalListIDToken(listID); tok != "" {
		return "list_id:" + tok
	}

	normFrom, fromDomain := normalizeSenderForListKey(fromAddress)
	if fromDomain != "" && strings.TrimSpace(listUnsubscribe) != "" {
		parsed := ParseListUnsubscribeValue(listUnsubscribe)
		if auth := extractUnsubscribeAuthority(parsed); auth != "" {
			return "sender_unsub:" + fromDomain + "|" + auth
		}
	}

	if normFrom != "" {
		return "sender:" + normFrom
	}
	return ""
}

// extractCanonicalListIDToken extracts and validates the RFC 2919 §6
// angle-bracket <list-id> token, lowercased with internal whitespace removed
// and .localhost / localhost rejected.
func extractCanonicalListIDToken(listID string) string {
	listID = strings.TrimSpace(listID)
	if listID == "" {
		return ""
	}
	openIdx := strings.LastIndexByte(listID, '<')
	closeIdx := strings.LastIndexByte(listID, '>')
	if openIdx < 0 || closeIdx <= openIdx {
		return ""
	}
	tok := strings.ToLower(stripAllWhitespace(listID[openIdx+1 : closeIdx]))
	tok = strings.TrimSuffix(tok, ".")
	if tok == "" || len(tok) > 253 {
		return ""
	}
	if tok == "localhost" || strings.HasSuffix(tok, ".localhost") {
		return ""
	}
	if strings.HasPrefix(tok, ".") || strings.Contains(tok, "..") || !strings.Contains(tok, ".") {
		return ""
	}
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		if c <= 32 || c >= 127 || c == '<' || c == '>' || c == ',' || c == ';' || c == '"' || c == '\\' || c == '|' {
			return ""
		}
	}
	return tok
}

func extractUnsubscribeAuthority(parsed ParsedListUnsubscribe) string {
	if parsed.HTTPSHost != "" {
		return strings.ToLower(strings.TrimSuffix(parsed.HTTPSHost, "."))
	}
	if parsed.Mailto != nil && parsed.Mailto.To != "" {
		addr := strings.ToLower(strings.TrimSpace(parsed.Mailto.To))
		at := strings.LastIndexByte(addr, '@')
		if at <= 0 || at >= len(addr)-1 {
			return ""
		}
		local := addr[:at]
		domain := strings.TrimSuffix(addr[at+1:], ".")
		if domain == "" {
			return ""
		}
		if plus := strings.IndexByte(local, '+'); plus >= 0 {
			local = local[:plus]
		}
		if local == "" {
			return domain
		}
		return local + "@" + domain
	}
	return ""
}

func normalizeSenderForListKey(fromAddress string) (addr, domain string) {
	raw := strings.TrimSpace(fromAddress)
	if raw == "" {
		return "", ""
	}
	if parsed, err := authAddressParser.Parse(raw); err == nil && parsed != nil && strings.TrimSpace(parsed.Address) != "" {
		raw = strings.TrimSpace(parsed.Address)
	}
	raw = strings.ToLower(raw)
	at := strings.LastIndexByte(raw, '@')
	if at <= 0 || at >= len(raw)-1 {
		return "", ""
	}
	dom := strings.TrimSuffix(strings.TrimSpace(raw[at+1:]), ".")
	if dom == "" || strings.ContainsFunc(raw, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return "", ""
	}
	return raw[:at] + "@" + dom, dom
}

// ExtractListDisplayLabel builds a clean human-readable label for a mailing
// list from List-Id display phrase, From name, List-Id token, From address, or
// unsubscribe target.
func ExtractListDisplayLabel(listID, fromName, fromAddress, target string) string {
	if listID = strings.TrimSpace(listID); listID != "" {
		if openIdx := strings.LastIndexByte(listID, '<'); openIdx > 0 {
			phrase := strings.TrimSpace(listID[:openIdx])
			phrase = strings.Trim(phrase, `"`)
			phrase = strings.TrimSpace(stripCRAndControls(phrase))
			if phrase != "" {
				return truncateRunes(phrase, maxListDisplayLabelRunes)
			}
		}
	}
	if name := strings.TrimSpace(stripCRAndControls(fromName)); name != "" {
		return truncateRunes(name, maxListDisplayLabelRunes)
	}
	if tok := extractCanonicalListIDToken(listID); tok != "" {
		return truncateRunes(tok, maxListDisplayLabelRunes)
	}
	if normFrom, _ := normalizeSenderForListKey(fromAddress); normFrom != "" {
		return truncateRunes(normFrom, maxListDisplayLabelRunes)
	}
	if t := strings.TrimSpace(stripCRAndControls(target)); t != "" {
		return truncateRunes(t, maxListDisplayLabelRunes)
	}
	return ""
}

// ExtractAutoSubmittedKind inspects Auto-Submitted, X-Autoreply, and Precedence
// headers in raw RFC 5322 header or message bytes and returns one of:
// none, auto_replied, auto_generated, bulk.
func ExtractAutoSubmittedKind(raw []byte) string {
	if len(raw) == 0 {
		return AutoSubmittedNone
	}
	return extractAutoSubmittedKindFromHeaders(scanRawHeaders(raw))
}

func extractAutoSubmittedKindFromHeaders(headers []rawHeader) string {
	var (
		hasAutoSubmitted bool
		autoSubmittedNo  bool
		sawGenerated     bool
		sawXAutoreply    bool
		sawPrecReplied   bool
		sawBulk          bool
	)
	for _, h := range headers {
		if h.truncated {
			continue
		}
		switch {
		case strings.EqualFold(h.name, "Auto-Submitted"):
			cleaned, ok := stripRFC5322Comments(h.value)
			if !ok {
				cleaned = h.value
			}
			// RFC 3834 §5: value before any ';' parameter.
			val, _, _ := strings.Cut(cleaned, ";")
			val = strings.ToLower(strings.TrimSpace(val))
			if val == "" {
				continue
			}
			hasAutoSubmitted = true
			switch {
			case val == "auto-replied":
				return AutoSubmittedReplied
			case val == "no":
				autoSubmittedNo = true
			case val == "auto-generated" || val == "auto-notified" || strings.HasPrefix(val, "auto-"):
				sawGenerated = true
			}
		case strings.EqualFold(h.name, "X-Autoreply"):
			val := strings.ToLower(strings.TrimSpace(h.value))
			if val == "yes" || val == "true" || val == "1" {
				sawXAutoreply = true
			}
		case strings.EqualFold(h.name, "Precedence"):
			cleaned, ok := stripRFC5322Comments(h.value)
			if !ok {
				cleaned = h.value
			}
			val := strings.ToLower(strings.TrimSpace(cleaned))
			switch val {
			case "auto_reply", "auto-reply":
				sawPrecReplied = true
			case "bulk", "list", "junk":
				sawBulk = true
			}
		}
	}
	if sawGenerated {
		return AutoSubmittedGenerated
	}
	if (!hasAutoSubmitted || !autoSubmittedNo) && (sawXAutoreply || sawPrecReplied) {
		return AutoSubmittedReplied
	}
	if sawBulk {
		return AutoSubmittedBulk
	}
	return AutoSubmittedNone
}

func normalizeAutoSubmittedKind(kind string) string {
	switch kind {
	case AutoSubmittedReplied, AutoSubmittedGenerated, AutoSubmittedBulk:
		return kind
	default:
		return AutoSubmittedNone
	}
}

func stripAllWhitespace(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if !unicode.IsSpace(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func stripCRAndControls(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
}

func truncateRunes(s string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(s) <= limit {
		return s
	}
	runes := []rune(s)
	return strings.TrimSpace(string(runes[:limit]))
}
