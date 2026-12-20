package mail

import (
	"bytes"
	"errors"
	"mime"
	"net"
	netmail "net/mail"
	"slices"
	"strings"

	"github.com/emersion/go-message/charset"
	"golang.org/x/net/publicsuffix"
)

const (
	// maxAuthHeaderBytes caps how much of a raw message header block is scanned
	// for Authentication-Results, From, and BIMI-Selector headers.
	maxAuthHeaderBytes = 1 << 20 // 1 MiB
	// maxAuthHeaderValueBytes caps the unfolded length of a single header value.
	// Any header over this cap is marked truncated so auth parsing fails closed.
	maxAuthHeaderValueBytes = 64 << 10 // 64 KiB
	// maxAuthHeaderCount caps the number of header fields scanned.
	maxAuthHeaderCount = 4096
)

var authAddressParser = netmail.AddressParser{
	WordDecoder: &mime.WordDecoder{CharsetReader: charset.Reader},
}

// TrustedAuthResult holds the authentication outcomes extracted from the
// receiving mail provider's own Authentication-Results header at ingestion
// time. Unmatched or sender-injected Authentication-Results headers are
// ignored so a sender cannot forge DMARC, BIMI, or verified-sender status.
type TrustedAuthResult struct {
	DMARCPass             bool
	BIMISelector          string
	SenderVerified        bool
	ListUnsubscribeDKIMOK bool
}

func mergeTrustedAuthResults(a, b TrustedAuthResult) TrustedAuthResult {
	out := a
	if b.DMARCPass {
		out.DMARCPass = true
	}
	if out.BIMISelector == "" && b.BIMISelector != "" {
		out.BIMISelector = b.BIMISelector
	}
	if b.SenderVerified {
		out.SenderVerified = true
	}
	if b.ListUnsubscribeDKIMOK {
		out.ListUnsubscribeDKIMOK = true
	}
	return out
}

// AuthservMatcher matches RFC 8601 Authentication-Results authserv-id values
// belonging to one Mail Account's receiving mail provider.
type AuthservMatcher struct {
	exact    []string
	suffixes []string
	// allowBareExchange permits Microsoft 365 / Exchange Online's documented
	// Authentication-Results format that omits the leading authserv-id
	// ("spf=pass ...; dkim=pass ...; dmarc=pass action=none header.from=...").
	// Exchange Online renames any incoming Authentication-Results header to
	// Authentication-Results-Original before prepending its own, so only the
	// topmost Authentication-Results header is ever accepted.
	allowBareExchange bool
	// allowMultiTrustedTopHeaders permits iCloud Mail's documented multi-header
	// ingress block where separate trusted Authentication-Results headers
	// (bimi.icloud.com, arc.icloud.com, dmarc.icloud.com, dkim-verifier.icloud.com,
	// spf.icloud.com) are stamped consecutively before any lower Received hop.
	allowMultiTrustedTopHeaders bool
}

// IsEmpty reports whether the matcher trusts no authserv-id values.
func (m AuthservMatcher) IsEmpty() bool {
	return len(m.exact) == 0 && len(m.suffixes) == 0 && !m.allowBareExchange
}

// Match reports whether authservID belongs to the trusted mail provider.
func (m AuthservMatcher) Match(authservID string) bool {
	host, ok := normalizeHostname(authservID)
	if !ok {
		return false
	}
	if slices.Contains(m.exact, host) {
		return true
	}
	for _, suf := range m.suffixes {
		if host == suf || strings.HasSuffix(host, "."+suf) {
			return true
		}
	}
	return false
}

// AuthservMatcherForAccount derives the trusted Authentication-Results
// authserv-id matcher for a Mail Account from its provider preset and
// configured incoming server hostname (IMAP or POP3).
//
// Well-known provider presets (Gmail, Microsoft 365, Fastmail, iCloud) trust
// only their documented ingress authserv-id hostnames/domains (for example
// mx.google.com for Gmail, *.messagingengine.com for Fastmail) and never
// inherit their IMAP/POP3 host or its eTLD+1, because providers only strip
// incoming headers claiming their own ingress authserv-id.
//
// Custom/generic IMAP and POP3 accounts trust their incoming host and its
// registrable domain (eTLD+1) so mail delivered through mx.<provider> and
// fetched from imap.<provider> or pop.<provider> matches without ever trusting
// public suffixes or raw IPs.
func AuthservMatcherForAccount(provider, incomingHost string) AuthservMatcher {
	var m AuthservMatcher
	addExact := func(h string) {
		if h != "" && !slices.Contains(m.exact, h) {
			m.exact = append(m.exact, h)
		}
	}
	addSuffix := func(s string) {
		if s != "" && !slices.Contains(m.suffixes, s) {
			m.suffixes = append(m.suffixes, s)
		}
	}

	prov := strings.ToLower(strings.TrimSpace(provider))
	host, hostOK := normalizeHostname(incomingHost)

	switch {
	case prov == ProviderGmail || hostMatchesAny(host, "gmail.com", "googlemail.com", "google.com"):
		addExact("mx.google.com")
		return m
	case prov == ProviderMicrosoft365 || hostMatchesAny(host, "office365.com", "outlook.com", "hotmail.com", "live.com"):
		addSuffix("protection.outlook.com")
		addSuffix("prod.outlook.com")
		addSuffix("prod.exchangelabs.com")
		m.allowBareExchange = true
		return m
	case prov == ProviderFastmail || hostMatchesAny(host, "fastmail.com", "fastmail.fm", "messagingengine.com"):
		addSuffix("messagingengine.com")
		return m
	case prov == ProviderICloud || hostMatchesAny(host, "me.com", "icloud.com", "mac.com"):
		addSuffix("me.com")
		addSuffix("icloud.com")
		m.allowMultiTrustedTopHeaders = true
		return m
	}

	if hostOK {
		addExact(host)
		if strings.Contains(host, ".") {
			if reg, err := publicsuffix.EffectiveTLDPlusOne(host); err == nil && reg != "" {
				addSuffix(reg)
			}
		}
	}

	return m
}

// AuthservMatcherForAccountWithLearned extends AuthservMatcherForAccount with
// a single per-Mail Account learned authserv-id (when non-empty and valid).
// Learned hostnames are matched strictly by exact normalized hostname and never
// widen to parent domains or public suffixes.
func AuthservMatcherForAccountWithLearned(provider, incomingHost, learnedAuthservID string) AuthservMatcher {
	m := AuthservMatcherForAccount(provider, incomingHost)
	host, ok := normalizeLearnableAuthservID(learnedAuthservID)
	if ok && !slices.Contains(m.exact, host) {
		m.exact = append(m.exact, host)
	}
	return m
}

// normalizeLearnableAuthservID normalizes a candidate or learned RFC 8601
// authserv-id hostname, rejecting empty values, raw IPs, single-label names,
// and bare public suffixes.
func normalizeLearnableAuthservID(raw string) (string, bool) {
	host, ok := normalizeHostname(raw)
	if !ok || !strings.Contains(host, ".") {
		return "", false
	}
	if reg, err := publicsuffix.EffectiveTLDPlusOne(host); err != nil || reg == "" {
		return "", false
	}
	return host, true
}

// topAuthResultsSummary holds the normalized topmost Authentication-Results
// header metadata used by Part B filter learning.
type topAuthResultsSummary struct {
	topAuthserv     string
	bare            bool
	hasTopHeader    bool
	claimedDKIMPass []string // normalized header.d / @domain from header.i for dkim=pass entries
}

// extractTopAuthResults inspects raw message headers and returns the topmost
// Authentication-Results authserv-id (empty when absent, malformed, or bare)
// together with every normalized domain for which that header claims dkim=pass.
func extractTopAuthResults(raw []byte, allowBareExchange bool) topAuthResultsSummary {
	if len(raw) == 0 {
		return topAuthResultsSummary{}
	}
	headers := scanRawHeaders(raw)
	if len(headers) == 0 {
		return topAuthResultsSummary{}
	}
	var topAuth *rawHeader
	for i := range headers {
		if strings.EqualFold(headers[i].name, "Authentication-Results") {
			topAuth = &headers[i]
			break
		}
	}
	if topAuth == nil || topAuth.truncated {
		return topAuthResultsSummary{}
	}
	parsed, err := parseAuthResultsHeader(topAuth.value, allowBareExchange)
	if err != nil {
		return topAuthResultsSummary{hasTopHeader: true}
	}
	summary := topAuthResultsSummary{
		bare:         parsed.bare,
		hasTopHeader: true,
	}
	if !parsed.bare {
		if host, ok := normalizeLearnableAuthservID(parsed.authservID); ok {
			summary.topAuthserv = host
		}
	}
	for _, r := range parsed.results {
		if r.method != "dkim" || r.result != "pass" {
			continue
		}
		if d, ok := extractDKIMAuthEntryDomain(r.props); ok && !slices.Contains(summary.claimedDKIMPass, d) {
			summary.claimedDKIMPass = append(summary.claimedDKIMPass, d)
		}
	}
	return summary
}

func extractDKIMAuthEntryDomain(props []authResProp) (string, bool) {
	var (
		dCount int
		dVal   string
		iCount int
		iVal   string
	)
	for _, p := range props {
		if p.ptype != "header" {
			continue
		}
		switch p.property {
		case "d":
			dCount++
			dVal = p.value
		case "i":
			iCount++
			iVal = p.value
		}
	}
	if dCount > 0 {
		if dCount > 1 {
			return "", false
		}
		return normalizeDomain(dVal)
	}
	if iCount != 1 {
		return "", false
	}
	at := strings.LastIndexByte(iVal, '@')
	if at < 0 || at >= len(iVal)-1 {
		return "", false
	}
	return normalizeDomain(iVal[at+1:])
}

func hostMatchesAny(host string, domains ...string) bool {
	if host == "" {
		return false
	}
	for _, d := range domains {
		if host == d || strings.HasSuffix(host, "."+d) {
			return true
		}
	}
	return false
}

// isAllowedICloudIngressHeader reports whether name is one of iCloud Mail's
// documented ingress authentication metadata headers that may sit between
// consecutive Authentication-Results headers (bimi.icloud.com, arc.icloud.com,
// dmarc.icloud.com, dkim-verifier.icloud.com, spf.icloud.com). Any other
// header (including From, To, Subject, Date, Received, or arbitrary X-* headers)
// terminates the top ingress block immediately.
func isAllowedICloudIngressHeader(name string) bool {
	switch strings.ToLower(name) {
	case "x-arc-info",
		"x-dmarc-info",
		"x-dmarc-policy",
		"x-spf-info",
		"received-spf",
		"arc-authentication-results",
		"arc-message-signature",
		"arc-seal":
		return true
	default:
		return false
	}
}

// ParseTrustedAuthResults extracts the trusted DMARC pass status and optional
// BIMI selector from raw RFC 5322 message (or header-only) bytes.
//
// Security invariants:
//   - Only top-level headers before the header/body boundary are read.
//   - Only the single topmost Authentication-Results header is evaluated;
//     lower headers (whether spoofed with the same authserv-id, from an
//     earlier hop, or after a provider header that lacked a DMARC verdict)
//     are never consulted, and X-Original-Authentication-Results /
//     ARC-Authentication-Results are ignored.
//   - That topmost header's authserv-id must match trusted (or, for Microsoft
//     365 only, use Exchange Online's bare method=result format without an
//     authserv-id).
//   - DMARC pass requires a single From header with a single valid domain, and
//     if header.from is present it must match that domain.
//   - BIMI selector is recorded only when DMARC passed, validated as a single
//     DNS label, and aligned with the From domain when header.d is present.
func ParseTrustedAuthResults(raw []byte, trusted AuthservMatcher) TrustedAuthResult {
	if len(raw) == 0 || trusted.IsEmpty() {
		return TrustedAuthResult{}
	}

	headers := scanRawHeaders(raw)
	if len(headers) == 0 {
		return TrustedAuthResult{}
	}

	fromDomain, ok := extractSingleFromDomain(headers)
	if !ok {
		return TrustedAuthResult{}
	}

	// Only the topmost Authentication-Results header is authoritative (or, for
	// iCloud Mail only, the contiguous top ingress block of distinct trusted
	// Authentication-Results headers before any non-ingress header, repeated
	// authserv-id, or untrusted/malformed Authentication-Results header).
	// Any lower Authentication-Results header could be sender-injected.
	var allResults []authResEntry
	seenAuth := false
	var seenAuthserv map[string]struct{}
	for i := range headers {
		h := &headers[i]
		if !strings.EqualFold(h.name, "Authentication-Results") {
			if seenAuth && !isAllowedICloudIngressHeader(h.name) {
				break
			}
			continue
		}
		if h.truncated {
			if !seenAuth {
				return TrustedAuthResult{}
			}
			break
		}
		parsed, err := parseAuthResultsHeader(h.value, trusted.allowBareExchange)
		if err != nil {
			if !seenAuth {
				return TrustedAuthResult{}
			}
			break
		}
		if !parsed.bare && !trusted.Match(parsed.authservID) {
			if !seenAuth {
				return TrustedAuthResult{}
			}
			break
		}
		if trusted.allowMultiTrustedTopHeaders && !parsed.bare {
			normHost, ok := normalizeHostname(parsed.authservID)
			if !ok {
				if !seenAuth {
					return TrustedAuthResult{}
				}
				break
			}
			if seenAuthserv == nil {
				seenAuthserv = make(map[string]struct{}, 6)
			}
			if _, dup := seenAuthserv[normHost]; dup {
				break
			}
			seenAuthserv[normHost] = struct{}{}
		}
		seenAuth = true
		allResults = append(allResults, parsed.results...)
		if !trusted.allowMultiTrustedTopHeaders {
			break
		}
	}
	if !seenAuth {
		return TrustedAuthResult{}
	}

	foundDMARC, dmarcPass := evaluateDMARC(allResults, fromDomain)
	senderVerified := evaluateSenderVerified(allResults, fromDomain, foundDMARC && dmarcPass)
	listUnsubDKIMOK := evaluateListUnsubscribeDKIM(headers, allResults)
	if !foundDMARC || !dmarcPass {
		return TrustedAuthResult{
			SenderVerified:        senderVerified,
			ListUnsubscribeDKIMOK: listUnsubDKIMOK,
		}
	}

	seenBIMI, bimiSelector := evaluateBIMI(allResults, fromDomain)

	// If the provider validated DMARC without emitting a BIMI result, honor
	// a valid, unambiguous BIMI-Selector header from the DMARC-authenticated
	// message so Outpost can perform its own BIMI DNS + VMC/CMC verification.
	// Note for downstream BIMI lookup: when DMARC passed via SPF alone,
	// BIMI-Selector may not be DKIM-signed; however, it is restricted here to
	// a single DNS label and only selects among records published under the
	// DMARC-authenticated From domain, which Outpost independently verifies
	// against a valid VMC/CMC certificate.
	if !seenBIMI && bimiSelector == "" {
		bimiSelector = extractBIMISelectorHeader(headers)
	}

	return TrustedAuthResult{
		DMARCPass:             true,
		BIMISelector:          bimiSelector,
		SenderVerified:        true,
		ListUnsubscribeDKIMOK: listUnsubDKIMOK,
	}
}

type dkimSignature struct {
	d          string
	i          string
	s          string
	b          string
	coversBoth bool
}

// evaluateListUnsubscribeDKIM reports whether the message has single-instance
// List-Unsubscribe (with a valid https:// URI) and single-instance
// List-Unsubscribe-Post: List-Unsubscribe=One-Click headers covered by a
// passing DKIM signature correlated against the single topmost trusted
// Authentication-Results header.
func evaluateListUnsubscribeDKIM(headers []rawHeader, results []authResEntry) bool {
	var (
		unsubCount int
		unsubVal   string
		postCount  int
		postVal    string
		sigs       []dkimSignature
	)
	for _, h := range headers {
		switch {
		case strings.EqualFold(h.name, "List-Unsubscribe"):
			unsubCount++
			if unsubCount > 1 || h.truncated {
				return false
			}
			unsubVal = h.value
		case strings.EqualFold(h.name, "List-Unsubscribe-Post"):
			postCount++
			if postCount > 1 || h.truncated {
				return false
			}
			postVal = h.value
		case strings.EqualFold(h.name, "DKIM-Signature"):
			if h.truncated {
				// Fail closed if any DKIM-Signature header was truncated so we
				// never miscorrelate against a partial signature list.
				return false
			}
			if sig, ok := parseDKIMSignatureHeader(h.value); ok {
				sigs = append(sigs, sig)
			}
		}
	}
	if unsubCount != 1 || postCount != 1 || len(sigs) == 0 {
		return false
	}
	if ParseListUnsubscribePostValue(postVal) != ListUnsubscribePostOneClick {
		return false
	}
	if ParseListUnsubscribeValue(unsubVal).HTTPSURL == "" {
		return false
	}

	for _, r := range results {
		if r.method != "dkim" || r.result != "pass" {
			continue
		}
		var (
			dCount, iCount, sCount, bCount int
			dVal, iVal, sVal, bVal         string
		)
		for _, p := range r.props {
			if p.ptype != "header" {
				continue
			}
			switch p.property {
			case "d":
				dCount++
				dVal = p.value
			case "i":
				iCount++
				iVal = p.value
			case "s":
				sCount++
				sVal = p.value
			case "b":
				bCount++
				bVal = stripAllWhitespace(p.value)
			}
		}
		if dCount > 1 || iCount > 1 || sCount > 1 || bCount > 1 {
			continue
		}
		if dCount == 0 && iCount == 0 {
			// Require at least header.d or header.i to correlate against a signature.
			continue
		}
		var normD string
		if dCount == 1 {
			d, ok := normalizeDomain(dVal)
			if !ok {
				continue
			}
			normD = d
		}
		sVal = strings.ToLower(strings.TrimSpace(sVal))
		iVal = strings.TrimSpace(iVal)

		matched := 0
		allCover := true
		for _, sig := range sigs {
			if !dkimSignatureMatchesAuthProp(sig, normD, iVal, sVal, bVal) {
				continue
			}
			matched++
			if !sig.coversBoth {
				allCover = false
			}
		}
		if matched > 0 && allCover {
			return true
		}
	}
	return false
}

func dkimSignatureMatchesAuthProp(sig dkimSignature, propD, propI, propS, propB string) bool {
	if propD != "" && sig.d != propD {
		return false
	}
	if propI != "" {
		if sig.i != "" {
			if !strings.EqualFold(sig.i, propI) {
				return false
			}
		} else {
			// RFC 6376 §3.5: when i= is omitted, its default is "@" + d=.
			if !strings.EqualFold("@"+sig.d, propI) {
				return false
			}
		}
	}
	if propS != "" && !strings.EqualFold(sig.s, propS) {
		return false
	}
	if propB != "" && (sig.b == "" || !strings.HasPrefix(sig.b, propB)) {
		return false
	}
	return true
}

// parseDKIMSignatureHeader parses the tag-list of a raw DKIM-Signature header
// (RFC 6376 §3.5) to extract d=, i=, s=, b=, and whether h= covers both
// list-unsubscribe and list-unsubscribe-post.
func parseDKIMSignatureHeader(val string) (dkimSignature, bool) {
	var (
		out      dkimSignature
		seenTags = make(map[string]bool, 12)
		hasV     bool
		hasH     bool
	)
	for _, part := range strings.Split(val, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		k, v, ok := strings.Cut(part, "=")
		if !ok {
			return dkimSignature{}, false
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		if k == "" || seenTags[k] {
			return dkimSignature{}, false
		}
		seenTags[k] = true
		switch k {
		case "v":
			if v != "1" {
				return dkimSignature{}, false
			}
			hasV = true
		case "d":
			d, ok := normalizeDomain(v)
			if !ok {
				return dkimSignature{}, false
			}
			out.d = d
		case "i":
			out.i = strings.TrimSpace(v)
		case "s":
			s := strings.ToLower(strings.TrimSpace(v))
			if s == "" {
				return dkimSignature{}, false
			}
			out.s = s
		case "b":
			b := stripAllWhitespace(v)
			if b == "" {
				return dkimSignature{}, false
			}
			out.b = b
		case "h":
			hasH = true
			var hasUnsub, hasPost bool
			for _, field := range strings.Split(v, ":") {
				name := strings.ToLower(strings.TrimSpace(field))
				switch name {
				case "list-unsubscribe":
					hasUnsub = true
				case "list-unsubscribe-post":
					hasPost = true
				}
			}
			out.coversBoth = hasUnsub && hasPost
		}
	}
	if !hasV || !hasH || out.d == "" || out.s == "" || out.b == "" {
		return dkimSignature{}, false
	}
	return out, true
}

// evaluateSenderVerified reports whether the single topmost trusted
// Authentication-Results header cryptographically authenticates the From
// domain: either DMARC passed, or there are zero fail verdicts across
// dmarc/dkim/spf and at least one relaxed-aligned dkim=pass or relaxed-aligned
// spf=pass (from smtp.mailfrom only, never header.from).
func evaluateSenderVerified(results []authResEntry, fromDomain string, dmarcPass bool) bool {
	if dmarcPass {
		return true
	}
	hasAlignedPass := false
	for _, r := range results {
		switch r.method {
		case "dmarc":
			// Any explicit DMARC failure, or a dmarc=pass that evaluateDMARC
			// rejected (for example mismatched or duplicate header.from),
			// disqualifies fallback verification.
			if isFailVerdict(r.result) || r.result == "pass" {
				return false
			}
		case "dkim":
			if isFailVerdict(r.result) {
				return false
			}
			if r.result == "pass" && dkimEntryAligns(r.props, fromDomain) {
				hasAlignedPass = true
			}
		case "spf":
			if isFailVerdict(r.result) {
				return false
			}
			if r.result == "pass" && spfEntryAligns(r.props, fromDomain) {
				hasAlignedPass = true
			}
		}
	}
	return hasAlignedPass
}

func isFailVerdict(result string) bool {
	return result == "fail" || result == "hardfail"
}

func dkimEntryAligns(props []authResProp, fromDomain string) bool {
	var (
		dCount int
		dVal   string
		iCount int
		iVal   string
	)
	for _, p := range props {
		if p.ptype != "header" {
			continue
		}
		switch p.property {
		case "d":
			dCount++
			dVal = p.value
		case "i":
			iCount++
			iVal = p.value
		}
	}
	if dCount > 0 {
		if dCount > 1 {
			return false
		}
		return domainsRelaxedAligned(dVal, fromDomain)
	}
	// Providers such as Gmail emit dkim=pass with header.i=@domain and omit
	// header.d. RFC 6376 §3.5 guarantees the i= domain is equal to or a
	// subdomain of d=, so relaxed alignment on i= implies relaxed alignment on d=.
	if iCount != 1 {
		return false
	}
	at := strings.LastIndexByte(iVal, '@')
	if at < 0 || at >= len(iVal)-1 {
		return false
	}
	return domainsRelaxedAligned(iVal[at+1:], fromDomain)
}

func spfEntryAligns(props []authResProp, fromDomain string) bool {
	var (
		mailfromCount int
		mailfromVal   string
	)
	for _, p := range props {
		if p.ptype == "smtp" && p.property == "mailfrom" {
			mailfromCount++
			mailfromVal = p.value
		}
	}
	if mailfromCount != 1 {
		return false
	}
	domain, ok := extractMailfromDomain(mailfromVal)
	if !ok {
		return false
	}
	return domainsRelaxedAligned(domain, fromDomain)
}

func extractMailfromDomain(val string) (string, bool) {
	val = strings.TrimSpace(val)
	if val == "" {
		return "", false
	}
	if at := strings.LastIndexByte(val, '@'); at >= 0 {
		if at == 0 || at >= len(val)-1 {
			return "", false
		}
		return normalizeDomain(val[at+1:])
	}
	return normalizeDomain(val)
}

// domainsRelaxedAligned reports whether candidate and fromDomain are valid
// domains sharing the same registrable organizational domain (eTLD+1).
func domainsRelaxedAligned(candidate, fromDomain string) bool {
	c, ok := normalizeDomain(candidate)
	if !ok {
		return false
	}
	f, ok := normalizeDomain(fromDomain)
	if !ok {
		return false
	}
	regC, errC := publicsuffix.EffectiveTLDPlusOne(c)
	regF, errF := publicsuffix.EffectiveTLDPlusOne(f)
	if errC != nil || errF != nil || regC == "" || regF == "" {
		return false
	}
	return regC == regF
}

func evaluateDMARC(results []authResEntry, fromDomain string) (found bool, pass bool) {
	allPass := true
	for _, r := range results {
		if r.method != "dmarc" {
			continue
		}
		found = true
		if r.result != "pass" {
			allPass = false
			continue
		}
		// If header.from is present, it must appear at most once and match
		// the message's RFC 5322 From domain.
		headerFromCount := 0
		for _, p := range r.props {
			if p.ptype == "header" && p.property == "from" {
				headerFromCount++
				if headerFromCount > 1 {
					allPass = false
					break
				}
				d, ok := normalizeDomain(p.value)
				if !ok || d != fromDomain {
					allPass = false
					break
				}
			}
		}
	}
	return found, found && allPass
}

func evaluateBIMI(results []authResEntry, fromDomain string) (found bool, selector string) {
	var (
		hasValidPass bool
		invalid      bool
	)
	for _, r := range results {
		if r.method != "bimi" {
			continue
		}
		found = true
		if r.result != "pass" {
			invalid = true
			continue
		}
		var (
			dCount   int
			selCount int
			entrySel string
			aligned  = true
		)
		for _, p := range r.props {
			if p.ptype != "header" {
				continue
			}
			switch p.property {
			case "d":
				dCount++
				if dCount > 1 {
					aligned = false
					continue
				}
				d, ok := normalizeDomain(p.value)
				if !ok || !bimiDomainAligns(d, fromDomain) {
					aligned = false
				}
			case "selector":
				selCount++
				if selCount > 1 {
					aligned = false
					continue
				}
				sel, ok := normalizeBIMISelector(p.value)
				if !ok {
					aligned = false
					continue
				}
				entrySel = sel
			}
		}
		if !aligned {
			invalid = true
			continue
		}
		if hasValidPass && selector != entrySel {
			// Conflicting selectors in the same header: fail closed to default.
			invalid = true
			continue
		}
		hasValidPass = true
		selector = entrySel
	}
	if !found || invalid || !hasValidPass {
		return found, ""
	}
	return true, selector
}

// bimiDomainAligns reports whether bimiDomain (header.d) matches fromDomain
// or is a valid parent (organizational) domain of fromDomain.
func bimiDomainAligns(bimiDomain, fromDomain string) bool {
	if bimiDomain == fromDomain {
		return true
	}
	if !strings.HasSuffix(fromDomain, "."+bimiDomain) {
		return false
	}
	// Never treat a bare public suffix (e.g. "co.uk" or "com") as an aligned parent.
	_, err := publicsuffix.EffectiveTLDPlusOne(bimiDomain)
	return err == nil
}

type rawHeader struct {
	name      string
	value     string
	truncated bool
}

// scanRawHeaders reads RFC 5322 top-level headers from raw in exact
// top-to-bottom order, stopping at the first empty line (header/body boundary)
// or invalid header line. Continuation lines are unfolded in linear time
// without RFC 2047 decoding so structured Authentication-Results syntax stays
// intact and oversized headers cannot stall sync.
func scanRawHeaders(raw []byte) []rawHeader {
	if len(raw) > maxAuthHeaderBytes {
		raw = raw[:maxAuthHeaderBytes]
	}
	var (
		out      []rawHeader
		curName  string
		curVal   strings.Builder
		curTrunc bool
		hasCur   bool
	)
	flush := func() {
		if !hasCur {
			return
		}
		out = append(out, rawHeader{
			name:      curName,
			value:     curVal.String(),
			truncated: curTrunc,
		})
		curName = ""
		curVal.Reset()
		curTrunc = false
		hasCur = false
	}
	appendSegment := func(seg string, withSpace bool) {
		if curTrunc || seg == "" {
			return
		}
		need := len(seg)
		if withSpace {
			need++
		}
		if curVal.Len()+need > maxAuthHeaderValueBytes {
			curTrunc = true
			return
		}
		if withSpace {
			curVal.WriteByte(' ')
		}
		curVal.WriteString(seg)
	}

	pos := 0
	for pos < len(raw) {
		end := bytes.IndexByte(raw[pos:], '\n')
		var line []byte
		if end < 0 {
			line = raw[pos:]
			pos = len(raw)
		} else {
			line = raw[pos : pos+end]
			pos += end + 1
		}
		if len(line) > 0 && line[len(line)-1] == '\r' {
			line = line[:len(line)-1]
		}
		if len(line) == 0 {
			// Blank line ends the header section; body begins after this.
			break
		}
		if line[0] == ' ' || line[0] == '\t' {
			if !hasCur {
				// Leading continuation without a header name: malformed.
				return nil
			}
			trimmed := strings.TrimSpace(string(line))
			appendSegment(trimmed, curVal.Len() > 0)
			continue
		}
		colon := bytes.IndexByte(line, ':')
		if colon <= 0 {
			// Malformed non-header line: stop scanning so body text cannot
			// smuggle fake headers.
			break
		}
		nameBytes := line[:colon]
		if !isValidHeaderFieldName(nameBytes) {
			break
		}
		flush()
		if len(out) >= maxAuthHeaderCount {
			break
		}
		hasCur = true
		curName = string(nameBytes)
		appendSegment(strings.TrimSpace(string(line[colon+1:])), false)
	}
	flush()
	return out
}

func isValidHeaderFieldName(b []byte) bool {
	if len(b) == 0 {
		return false
	}
	for _, c := range b {
		// RFC 5322 ftext: printable US-ASCII except colon.
		if c < 33 || c > 126 || c == ':' {
			return false
		}
	}
	return true
}

func extractSingleFromDomain(headers []rawHeader) (string, bool) {
	var fromVal string
	count := 0
	for _, h := range headers {
		if strings.EqualFold(h.name, "From") {
			count++
			if count > 1 || h.truncated {
				return "", false
			}
			fromVal = h.value
		}
	}
	if count != 1 || strings.TrimSpace(fromVal) == "" {
		return "", false
	}
	addrs, err := authAddressParser.ParseList(fromVal)
	if err != nil || len(addrs) != 1 {
		return "", false
	}
	addr := strings.TrimSpace(addrs[0].Address)
	at := strings.LastIndexByte(addr, '@')
	if at <= 0 || at >= len(addr)-1 {
		return "", false
	}
	return normalizeDomain(addr[at+1:])
}

// extractBIMISelectorHeader parses a single BIMI-Selector header of the form
// "v=BIMI1; s=<selector>". Multiple BIMI-Selector headers are ignored per the
// BIMI specification.
func extractBIMISelectorHeader(headers []rawHeader) string {
	var rawVal string
	count := 0
	for _, h := range headers {
		if strings.EqualFold(h.name, "BIMI-Selector") {
			count++
			if count > 1 || h.truncated {
				return ""
			}
			rawVal = h.value
		}
	}
	if count != 1 || strings.TrimSpace(rawVal) == "" {
		return ""
	}
	// Strip RFC 5322 comments before splitting tag=value pairs.
	cleaned, ok := stripRFC5322Comments(rawVal)
	if !ok {
		return ""
	}
	var (
		hasVersion bool
		selector   string
		vCount     int
		sCount     int
	)
	for _, part := range strings.Split(cleaned, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		k, v, ok := strings.Cut(part, "=")
		if !ok {
			return ""
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		switch k {
		case "v":
			vCount++
			if vCount > 1 || v != "BIMI1" {
				return ""
			}
			hasVersion = true
		case "s":
			sCount++
			if sCount > 1 {
				return ""
			}
			sel, valid := normalizeBIMISelector(v)
			if !valid {
				return ""
			}
			selector = sel
		}
	}
	if !hasVersion || selector == "" {
		return ""
	}
	return selector
}

func stripRFC5322Comments(s string) (string, bool) {
	var b strings.Builder
	depth := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if depth > 0 {
			switch c {
			case '\\':
				i++
				if i >= len(s) {
					return "", false
				}
			case '(':
				depth++
			case ')':
				depth--
				if depth == 0 {
					b.WriteByte(' ')
				}
			}
			continue
		}
		if c == '(' {
			depth = 1
			continue
		}
		if c == ')' {
			return "", false
		}
		b.WriteByte(c)
	}
	if depth != 0 {
		return "", false
	}
	return b.String(), true
}

// normalizeHostname validates and normalizes an RFC 1035 / RFC 1123 hostname
// (1 or more labels, no IP literals). Strips at most one trailing dot.
func normalizeHostname(s string) (string, bool) {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return "", false
	}
	if strings.HasSuffix(s, ".") {
		s = s[:len(s)-1]
	}
	if s == "" || len(s) > 253 {
		return "", false
	}
	if net.ParseIP(s) != nil {
		return "", false
	}
	labels := strings.Split(s, ".")
	for _, label := range labels {
		if !isValidDNSLabel(label) {
			return "", false
		}
	}
	return s, true
}

// normalizeDomain validates and normalizes an internet domain name with at
// least two DNS labels (used for From, header.from, and header.d).
func normalizeDomain(s string) (string, bool) {
	h, ok := normalizeHostname(s)
	if !ok || !strings.Contains(h, ".") {
		return "", false
	}
	return h, true
}

func normalizeBIMISelector(s string) (string, bool) {
	s = strings.ToLower(strings.TrimSpace(s))
	if !isValidDNSLabel(s) {
		return "", false
	}
	return s, true
}

func isValidDNSLabel(label string) bool {
	if len(label) == 0 || len(label) > 63 {
		return false
	}
	if label[0] == '-' || label[len(label)-1] == '-' {
		return false
	}
	for i := 0; i < len(label); i++ {
		c := label[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return false
		}
	}
	return true
}

type authResultsHeader struct {
	authservID string
	bare       bool
	results    []authResEntry
}

type authResEntry struct {
	method string
	result string
	props  []authResProp
}

type authResProp struct {
	ptype    string
	property string
	value    string
}

type authResParser struct {
	s   string
	pos int
}

var errMalformedAuthResults = errors.New("malformed Authentication-Results header")

// parseAuthResultsHeader parses one RFC 8601 Authentication-Results field body.
// When allowBare is true (Microsoft 365 / Exchange Online only), a header that
// omits the leading authserv-id and begins directly with "method=result" is
// also accepted with bare=true.
func parseAuthResultsHeader(value string, allowBare bool) (authResultsHeader, error) {
	p := &authResParser{s: value}
	if err := p.skipCFWS(); err != nil {
		return authResultsHeader{}, err
	}

	var out authResultsHeader
	startPos := p.pos

	// Look ahead to see if the header starts with Exchange Online's bare
	// "method[/version]=result" form (no leading authserv-id).
	if allowBare && p.pos < len(p.s) && p.s[p.pos] != '"' {
		peek := *p
		firstTok := peek.readToken("/=;")
		if firstTok != "" && peek.skipCFWS() == nil && peek.pos < len(peek.s) && (peek.s[peek.pos] == '=' || peek.s[peek.pos] == '/') {
			out.bare = true
		}
	}

	if !out.bare {
		p.pos = startPos
		authservID, err := p.readValue(";=")
		if err != nil || authservID == "" {
			return authResultsHeader{}, errMalformedAuthResults
		}
		if err := p.skipCFWS(); err != nil {
			return authResultsHeader{}, err
		}
		// Optional authres-version (RFC 8601 §2.2: 1*DIGIT).
		if p.pos < len(p.s) && p.s[p.pos] >= '0' && p.s[p.pos] <= '9' {
			ver := p.readToken(";")
			if !isAllDigits(ver) {
				return authResultsHeader{}, errMalformedAuthResults
			}
			if err := p.skipCFWS(); err != nil {
				return authResultsHeader{}, err
			}
		}
		if p.pos >= len(p.s) || p.s[p.pos] != ';' {
			return authResultsHeader{}, errMalformedAuthResults
		}
		out.authservID = authservID
	}

	firstSegment := true
	for p.pos < len(p.s) {
		if !out.bare || !firstSegment {
			if p.s[p.pos] != ';' {
				return authResultsHeader{}, errMalformedAuthResults
			}
			p.pos++ // consume ';'
		}
		firstSegment = false
		if err := p.skipCFWS(); err != nil {
			return authResultsHeader{}, err
		}
		if p.pos >= len(p.s) {
			break
		}
		if p.s[p.pos] == ';' {
			continue
		}

		method := strings.ToLower(p.readToken("/=;"))
		if method == "" {
			return authResultsHeader{}, errMalformedAuthResults
		}
		if err := p.skipCFWS(); err != nil {
			return authResultsHeader{}, err
		}
		if method == "none" && (p.pos >= len(p.s) || p.s[p.pos] == ';') {
			continue
		}
		// Optional method-version: "/" 1*DIGIT.
		if p.pos < len(p.s) && p.s[p.pos] == '/' {
			p.pos++
			if err := p.skipCFWS(); err != nil {
				return authResultsHeader{}, err
			}
			ver := p.readToken("=;")
			if !isAllDigits(ver) {
				return authResultsHeader{}, errMalformedAuthResults
			}
			if err := p.skipCFWS(); err != nil {
				return authResultsHeader{}, err
			}
		}
		if p.pos >= len(p.s) || p.s[p.pos] != '=' {
			return authResultsHeader{}, errMalformedAuthResults
		}
		p.pos++ // consume '='
		if err := p.skipCFWS(); err != nil {
			return authResultsHeader{}, err
		}
		result := strings.ToLower(p.readToken(";"))
		if result == "" {
			return authResultsHeader{}, errMalformedAuthResults
		}

		entry := authResEntry{method: method, result: result}
		for {
			if err := p.skipCFWS(); err != nil {
				return authResultsHeader{}, err
			}
			if p.pos >= len(p.s) || p.s[p.pos] == ';' {
				break
			}
			part1 := strings.ToLower(p.readToken(".=;"))
			if part1 == "" {
				return authResultsHeader{}, errMalformedAuthResults
			}
			if err := p.skipCFWS(); err != nil {
				return authResultsHeader{}, err
			}
			if p.pos >= len(p.s) {
				return authResultsHeader{}, errMalformedAuthResults
			}
			switch p.s[p.pos] {
			case '.':
				p.pos++
				if err := p.skipCFWS(); err != nil {
					return authResultsHeader{}, err
				}
				prop := strings.ToLower(p.readToken("=;"))
				if prop == "" {
					return authResultsHeader{}, errMalformedAuthResults
				}
				if err := p.skipCFWS(); err != nil {
					return authResultsHeader{}, err
				}
				if p.pos >= len(p.s) || p.s[p.pos] != '=' {
					return authResultsHeader{}, errMalformedAuthResults
				}
				p.pos++
				val, err := p.readPropValue(";")
				if err != nil {
					return authResultsHeader{}, err
				}
				entry.props = append(entry.props, authResProp{
					ptype:    part1,
					property: prop,
					value:    val,
				})
			case '=':
				// Non-dotted keyword property such as reason="..." or action=none.
				p.pos++
				if _, err := p.readPropValue(";"); err != nil {
					return authResultsHeader{}, err
				}
			default:
				return authResultsHeader{}, errMalformedAuthResults
			}
		}
		out.results = append(out.results, entry)
	}
	return out, nil
}

func (p *authResParser) skipCFWS() error {
	for p.pos < len(p.s) {
		c := p.s[p.pos]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			p.pos++
			continue
		}
		if c == '(' {
			depth := 1
			p.pos++
			for p.pos < len(p.s) && depth > 0 {
				switch p.s[p.pos] {
				case '\\':
					p.pos += 2
					if p.pos > len(p.s) {
						return errMalformedAuthResults
					}
					continue
				case '(':
					depth++
				case ')':
					depth--
				}
				p.pos++
			}
			if depth != 0 {
				return errMalformedAuthResults
			}
			continue
		}
		break
	}
	return nil
}

func (p *authResParser) readValue(stopChars string) (string, error) {
	if err := p.skipCFWS(); err != nil {
		return "", err
	}
	if p.pos >= len(p.s) {
		return "", errMalformedAuthResults
	}
	if p.s[p.pos] == '"' {
		q, err := p.readQuotedString()
		if err != nil {
			return "", err
		}
		// RFC 8601 pvalue allows a quoted local-part followed by @domain.
		if p.pos < len(p.s) && p.s[p.pos] == '@' {
			q += p.readToken(stopChars)
		}
		return q, nil
	}
	tok := p.readToken(stopChars)
	if tok == "" {
		return "", errMalformedAuthResults
	}
	return tok, nil
}

// readPropValue reads an RFC 8601 property value, tolerating an empty value
// immediately before ';' or EOF (for example "smtp.mailfrom=;" on DSNs).
func (p *authResParser) readPropValue(stopChars string) (string, error) {
	if err := p.skipCFWS(); err != nil {
		return "", err
	}
	if p.pos >= len(p.s) || strings.IndexByte(stopChars, p.s[p.pos]) >= 0 {
		return "", nil
	}
	return p.readValue(stopChars)
}

func (p *authResParser) readQuotedString() (string, error) {
	if p.pos >= len(p.s) || p.s[p.pos] != '"' {
		return "", errMalformedAuthResults
	}
	p.pos++
	var b strings.Builder
	for p.pos < len(p.s) {
		c := p.s[p.pos]
		p.pos++
		switch c {
		case '\\':
			if p.pos >= len(p.s) {
				return "", errMalformedAuthResults
			}
			b.WriteByte(p.s[p.pos])
			p.pos++
		case '"':
			return b.String(), nil
		default:
			b.WriteByte(c)
		}
	}
	return "", errMalformedAuthResults
}

func (p *authResParser) readToken(stopChars string) string {
	start := p.pos
	for p.pos < len(p.s) {
		c := p.s[p.pos]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '(' || c == ')' || c == '"' {
			break
		}
		if strings.IndexByte(stopChars, c) >= 0 {
			break
		}
		p.pos++
	}
	return p.s[start:p.pos]
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
