package mail

import (
	"bytes"
	"context"
	"errors"
	"net"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-msgauth/dkim"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	// dkimMaxVerifications caps how many DKIM-Signature headers Outpost verifies
	// per message so pathological messages cannot stall mail sync.
	dkimMaxVerifications = 8
	// dkimLookupTimeout bounds a single DNS TXT lookup for a DKIM selector key.
	dkimLookupTimeout = 3 * time.Second
	// dkimTXTCacheMaxEntries bounds memory used by the in-process DKIM DNS cache.
	dkimTXTCacheMaxEntries = 2048
	// dkimTXTCacheHitTTL caches resolved DKIM public-key TXT records.
	dkimTXTCacheHitTTL = 15 * time.Minute
	// dkimTXTCacheMissTTL caches negative (NXDOMAIN) selector lookups briefly.
	dkimTXTCacheMissTTL = 2 * time.Minute
)

// DKIMTXTResolver resolves DNS TXT records for DKIM public keys
// (<selector>._domainkey.<domain>). Tests can inject a fixture implementation
// via Service.SetDKIMResolver.
type DKIMTXTResolver interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
}

type dkimLookupStatus uint8

const (
	dkimDNSUnknown dkimLookupStatus = iota
	dkimDNSFound
	dkimDNSNotFound
	dkimDNSTempErr
)

type dkimTXTCacheEntry struct {
	records   []string
	notFound  bool
	expiresAt time.Time
}

// dkimVerifier performs direct cryptographic DKIM verification (Part A of
// hybrid sender verification) with bounded DNS TXT caching.
type dkimVerifier struct {
	dns DKIMTXTResolver
	clk clock.Clock

	mu    sync.Mutex
	cache map[string]dkimTXTCacheEntry
}

func newDKIMVerifier(dns DKIMTXTResolver, clk clock.Clock) *dkimVerifier {
	if dns == nil {
		dns = net.DefaultResolver
	}
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &dkimVerifier{
		dns:   dns,
		clk:   clk,
		cache: make(map[string]dkimTXTCacheEntry),
	}
}

// dkimVerifyOutcome summarizes direct cryptographic DKIM verification for one
// complete raw RFC 5322 message.
type dkimVerifyOutcome struct {
	// SenderVerified is true when at least one cryptographically valid DKIM
	// signature has a signing domain relaxed-aligned (eTLD+1) with the single
	// RFC 5322 From domain.
	SenderVerified bool
	// ListUnsubscribeDKIMOK is true when the message carries single-instance
	// valid List-Unsubscribe (https://) and List-Unsubscribe-Post (One-Click)
	// headers covered by a cryptographically valid DKIM signature.
	ListUnsubscribeDKIMOK bool
	// PassingDomains holds normalized domains (d=) with a valid DKIM signature.
	PassingDomains []string
	// CryptoFailedDomains holds normalized domains (d=) whose DNS public key
	// was fetched successfully (not NXDOMAIN/tempfail) and whose non-expired
	// signature or body hash failed cryptographic verification.
	CryptoFailedDomains []string
	// PresentSigDomains holds normalized domains (d=) for which a well-formed
	// DKIM-Signature header exists on the message.
	PresentSigDomains []string
	// Evaluated reports whether direct DKIM verification actually ran.
	Evaluated bool
}

func (v *dkimVerifier) lookupTXT(ctx context.Context, name string) ([]string, dkimLookupStatus, error) {
	key := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), "."))
	now := v.clk.Now().UTC()

	v.mu.Lock()
	if entry, ok := v.cache[key]; ok && now.Before(entry.expiresAt) {
		v.mu.Unlock()
		if entry.notFound {
			return nil, dkimDNSNotFound, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
		}
		return slices.Clone(entry.records), dkimDNSFound, nil
	}
	v.mu.Unlock()

	lookupCtx, cancel := context.WithTimeout(ctx, dkimLookupTimeout)
	defer cancel()

	records, err := v.dns.LookupTXT(lookupCtx, name)
	if err != nil {
		var dnsErr *net.DNSError
		if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
			v.storeCache(key, dkimTXTCacheEntry{
				notFound:  true,
				expiresAt: now.Add(dkimTXTCacheMissTTL),
			}, now)
			return nil, dkimDNSNotFound, err
		}
		return nil, dkimDNSTempErr, err
	}

	v.storeCache(key, dkimTXTCacheEntry{
		records:   slices.Clone(records),
		expiresAt: now.Add(dkimTXTCacheHitTTL),
	}, now)
	return records, dkimDNSFound, nil
}

func (v *dkimVerifier) storeCache(key string, entry dkimTXTCacheEntry, now time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if len(v.cache) >= dkimTXTCacheMaxEntries {
		for k, e := range v.cache {
			if !now.Before(e.expiresAt) {
				delete(v.cache, k)
			}
		}
	}
	if len(v.cache) >= dkimTXTCacheMaxEntries {
		// Evict oldest expiring entry when all entries are still fresh.
		var oldestKey string
		var oldestExp time.Time
		for k, e := range v.cache {
			if oldestKey == "" || e.expiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = e.expiresAt
			}
		}
		if oldestKey != "" {
			delete(v.cache, oldestKey)
		}
	}
	v.cache[key] = entry
}

// VerifyMessage performs direct cryptographic DKIM verification over a full raw
// RFC 5322 message (headers + body).
func (v *dkimVerifier) VerifyMessage(ctx context.Context, raw []byte) dkimVerifyOutcome {
	if len(raw) == 0 {
		return dkimVerifyOutcome{}
	}
	headers := scanRawHeaders(raw)
	if len(headers) == 0 {
		return dkimVerifyOutcome{}
	}

	fromDomain, hasFrom := extractSingleFromDomain(headers)
	hasOneClickHeaders := hasValidSingleOneClickUnsubscribeHeaders(headers)

	out := dkimVerifyOutcome{Evaluated: true}
	for _, h := range headers {
		if strings.EqualFold(h.name, "DKIM-Signature") && !h.truncated {
			if sig, ok := parseDKIMSignatureHeader(h.value); ok && !slices.Contains(out.PresentSigDomains, sig.d) {
				out.PresentSigDomains = append(out.PresentSigDomains, sig.d)
			}
		}
	}
	if len(out.PresentSigDomains) == 0 {
		return out
	}

	// Track per-domain DNS lookup status during this single message check so we
	// distinguish rotated/deleted keys (NXDOMAIN) and transient DNS failures
	// from genuine cryptographic mismatches against a live public key.
	domainKeyFound := make(map[string]bool)
	verifications, verifyErr := dkim.VerifyWithOptions(bytes.NewReader(raw), &dkim.VerifyOptions{
		MaxVerifications: dkimMaxVerifications,
		LookupTXT: func(domain string) ([]string, error) {
			recs, status, err := v.lookupTXT(ctx, domain)
			if status == dkimDNSFound && len(recs) > 0 {
				if sigDomain, ok := dkimDomainFromTXTQuery(domain); ok {
					domainKeyFound[sigDomain] = true
				}
			}
			return recs, err
		},
	})
	if verifyErr != nil && !errors.Is(verifyErr, dkim.ErrTooManySignatures) && len(verifications) == 0 {
		return out
	}

	now := v.clk.Now().UTC()
	for _, ver := range verifications {
		if ver == nil {
			continue
		}
		d, ok := normalizeDomain(ver.Domain)
		if !ok {
			continue
		}
		if ver.Err == nil {
			if !slices.Contains(out.PassingDomains, d) {
				out.PassingDomains = append(out.PassingDomains, d)
			}
			if hasFrom && domainsRelaxedAligned(d, fromDomain) {
				out.SenderVerified = true
			}
			if hasOneClickHeaders && dkimHeaderKeysCoverUnsubscribe(ver.HeaderKeys) {
				out.ListUnsubscribeDKIMOK = true
			}
			continue
		}
		// Only record a cryptographic contradiction when:
		//   1. We actually fetched a TXT key record for this domain (not NXDOMAIN or tempfail),
		//   2. The error is not a temporary failure, and
		//   3. The failure is not merely an expired historical signature (x=).
		if domainKeyFound[d] && !dkim.IsTempFail(ver.Err) && !isDKIMExpiredError(ver, now) {
			if !slices.Contains(out.CryptoFailedDomains, d) {
				out.CryptoFailedDomains = append(out.CryptoFailedDomains, d)
			}
		}
	}

	return out
}

func dkimDomainFromTXTQuery(query string) (string, bool) {
	q := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(query), "."))
	_, after, ok := strings.Cut(q, "._domainkey.")
	if !ok || after == "" {
		return "", false
	}
	return normalizeDomain(after)
}

func isDKIMExpiredError(ver *dkim.Verification, now time.Time) bool {
	if ver == nil || ver.Err == nil {
		return false
	}
	if !ver.Expiration.IsZero() && now.After(ver.Expiration) {
		return true
	}
	return strings.Contains(strings.ToLower(ver.Err.Error()), "expired")
}

func dkimHeaderKeysCoverUnsubscribe(keys []string) bool {
	var hasUnsub, hasPost bool
	for _, k := range keys {
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "list-unsubscribe":
			hasUnsub = true
		case "list-unsubscribe-post":
			hasPost = true
		}
	}
	return hasUnsub && hasPost
}

func hasValidSingleOneClickUnsubscribeHeaders(headers []rawHeader) bool {
	var (
		unsubCount int
		unsubVal   string
		postCount  int
		postVal    string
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
		}
	}
	if unsubCount != 1 || postCount != 1 {
		return false
	}
	if ParseListUnsubscribePostValue(postVal) != ListUnsubscribePostOneClick {
		return false
	}
	return ParseListUnsubscribeValue(unsubVal).HTTPSURL != ""
}
