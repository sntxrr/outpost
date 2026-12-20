package bimi

import (
	"context"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"net"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// Default cache TTLs and capacity.
const (
	DefaultPositiveTTL          = 24 * time.Hour
	DefaultNegativeTTL          = 1 * time.Hour
	DefaultTransientNegativeTTL = 5 * time.Minute
	DefaultMaxCacheEntries      = 1024
	DefaultLookupTimeout        = 20 * time.Second
)

// Status describes the outcome of a BIMI lookup for a domain and selector.
type Status string

const (
	// StatusVerified means DNS, VMC/CMC certificate chain, logotype match, and
	// SVG Tiny P/S checks all succeeded.
	StatusVerified Status = "verified"
	// StatusNotFound means no BIMI DNS record exists for the domain.
	StatusNotFound Status = "not_found"
	// StatusDeclined means the domain explicitly opted out of BIMI (l=; a=;).
	StatusDeclined Status = "declined"
	// StatusInvalid means a BIMI record existed, or lookup failed, without a
	// verifiable VMC/CMC-backed SVG logo.
	StatusInvalid Status = "invalid"
)

// Result is the outcome of resolving and verifying a domain's BIMI logo.
type Result struct {
	Status       Status
	Domain       string
	RecordDomain string
	Selector     string
	CertKind     CertKind
	MarkType     MarkType
	SVG          []byte
	ContentType  string
	SHA256       string
	NotAfter     time.Time
	ExpiresAt    time.Time
	Cached       bool
	Err          error
}

func (r Result) clone(cached bool) Result {
	out := r
	out.Cached = cached
	if len(r.SVG) > 0 {
		out.SVG = append([]byte(nil), r.SVG...)
	}
	return out
}

// Config configures a Resolver.
type Config struct {
	// DNS resolves BIMI TXT records. Nil uses net.DefaultResolver.
	DNS TXTResolver
	// Fetcher downloads VMC/CMC PEM chains and SVG logos. Nil uses HTTPFetcher
	// with a default outbound.Policy.
	Fetcher Fetcher
	// Roots is the trusted BIMI MVA root pool. Nil uses DefaultRoots().
	Roots *x509.CertPool
	// Clock supplies time for certificate validity and cache expiry. Nil uses
	// clock.RealClock{}.
	Clock clock.Clock
	// PositiveTTL bounds how long verified logos stay cached (also capped by
	// certificate NotAfter). Zero uses DefaultPositiveTTL.
	PositiveTTL time.Duration
	// NegativeTTL bounds how long permanent failures (no record, declined,
	// untrusted cert, logo mismatch) stay cached. Zero uses DefaultNegativeTTL.
	NegativeTTL time.Duration
	// TransientNegativeTTL bounds how long transient network/DNS failures stay
	// cached. Zero uses DefaultTransientNegativeTTL.
	TransientNegativeTTL time.Duration
	// MaxCacheEntries caps the number of cached entries. Zero uses
	// DefaultMaxCacheEntries.
	MaxCacheEntries int
	// LookupTimeout bounds a single uncached resolution when coalesced across
	// concurrent callers. Zero uses DefaultLookupTimeout.
	LookupTimeout time.Duration
}

type cacheKey struct {
	domain   string
	selector string
}

type cacheEntry struct {
	result    Result
	expiresAt time.Time
	lastUsed  time.Time
}

type inflightCall struct {
	done   chan struct{}
	result Result
}

// Resolver performs end-to-end BIMI lookup, VMC/CMC verification, SVG Tiny P/S
// checking, and per-domain caching with in-flight request coalescing.
type Resolver struct {
	dns                  TXTResolver
	fetcher              Fetcher
	roots                *x509.CertPool
	clk                  clock.Clock
	positiveTTL          time.Duration
	negativeTTL          time.Duration
	transientNegativeTTL time.Duration
	maxEntries           int
	lookupTimeout        time.Duration

	mu       sync.Mutex
	entries  map[cacheKey]*cacheEntry
	inflight map[cacheKey]*inflightCall
}

// NewResolver creates a Resolver with the provided Config.
func NewResolver(cfg Config) *Resolver {
	dns := cfg.DNS
	if dns == nil {
		dns = net.DefaultResolver
	}
	fetcher := cfg.Fetcher
	if fetcher == nil {
		fetcher = HTTPFetcher{Policy: outbound.Policy{}}
	}
	roots := cfg.Roots
	if roots == nil {
		roots = DefaultRoots()
	}
	clk := cfg.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	posTTL := cfg.PositiveTTL
	if posTTL <= 0 {
		posTTL = DefaultPositiveTTL
	}
	negTTL := cfg.NegativeTTL
	if negTTL <= 0 {
		negTTL = DefaultNegativeTTL
	}
	transTTL := cfg.TransientNegativeTTL
	if transTTL <= 0 {
		transTTL = DefaultTransientNegativeTTL
	}
	maxEntries := cfg.MaxCacheEntries
	if maxEntries <= 0 {
		maxEntries = DefaultMaxCacheEntries
	}
	lookupTimeout := cfg.LookupTimeout
	if lookupTimeout <= 0 {
		lookupTimeout = DefaultLookupTimeout
	}
	return &Resolver{
		dns:                  dns,
		fetcher:              fetcher,
		roots:                roots,
		clk:                  clk,
		positiveTTL:          posTTL,
		negativeTTL:          negTTL,
		transientNegativeTTL: transTTL,
		maxEntries:           maxEntries,
		lookupTimeout:        lookupTimeout,
		entries:              make(map[cacheKey]*cacheEntry),
		inflight:             make(map[cacheKey]*inflightCall),
	}
}

// Lookup resolves and verifies the BIMI logo for (domain, selector).
//
// Callers MUST check message DMARC authentication (via the provider's trusted
// Authentication-Results) and the User's remote-image preference before calling
// Lookup, including when a cached result might exist.
func (r *Resolver) Lookup(ctx context.Context, domain, selector string) Result {
	normDomain, err := NormalizeDomain(domain)
	if err != nil {
		return Result{Status: StatusInvalid, Domain: domain, Selector: selector, Err: err}
	}
	normSel, err := NormalizeSelector(selector)
	if err != nil {
		return Result{Status: StatusInvalid, Domain: normDomain, Selector: selector, Err: err}
	}
	if err := ctx.Err(); err != nil {
		return Result{Status: StatusInvalid, Domain: normDomain, Selector: normSel, Err: err}
	}

	key := cacheKey{domain: normDomain, selector: normSel}

	r.mu.Lock()
	now := r.clk.Now().UTC()
	if entry, ok := r.entries[key]; ok {
		if now.Before(entry.expiresAt) {
			entry.lastUsed = now
			res := entry.result.clone(true)
			r.mu.Unlock()
			return res
		}
		delete(r.entries, key)
	}

	if call, ok := r.inflight[key]; ok {
		r.mu.Unlock()
		select {
		case <-call.done:
			return call.result.clone(false)
		case <-ctx.Done():
			return Result{Status: StatusInvalid, Domain: normDomain, Selector: normSel, Err: ctx.Err()}
		}
	}

	call := &inflightCall{done: make(chan struct{})}
	r.inflight[key] = call
	r.mu.Unlock()

	// Run the shared lookup detached from any single caller's cancellation so
	// coalesced callers do not abort each other, bounded by lookupTimeout.
	workCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), r.lookupTimeout)
	go func() {
		defer cancel()
		res := r.resolveUncached(workCtx, normDomain, normSel)

		r.mu.Lock()
		delete(r.inflight, key)
		if !errors.Is(res.Err, context.Canceled) {
			r.putLocked(key, res)
		}
		call.result = res
		close(call.done)
		r.mu.Unlock()
	}()

	select {
	case <-call.done:
		return call.result.clone(false)
	case <-ctx.Done():
		return Result{Status: StatusInvalid, Domain: normDomain, Selector: normSel, Err: ctx.Err()}
	}
}

// ClearCache removes all cached BIMI entries.
func (r *Resolver) ClearCache() {
	r.mu.Lock()
	defer r.mu.Unlock()
	clear(r.entries)
}

func (r *Resolver) putLocked(key cacheKey, res Result) {
	now := r.clk.Now().UTC()
	if !res.ExpiresAt.After(now) {
		return
	}
	if len(r.entries) >= r.maxEntries {
		r.evictLocked(now)
	}
	r.entries[key] = &cacheEntry{
		result:    res.clone(false),
		expiresAt: res.ExpiresAt,
		lastUsed:  now,
	}
}

func (r *Resolver) evictLocked(now time.Time) {
	// First drop expired entries.
	for k, e := range r.entries {
		if !now.Before(e.expiresAt) {
			delete(r.entries, k)
		}
	}
	if len(r.entries) < r.maxEntries {
		return
	}
	// Evict least-recently-used entry.
	var oldestKey cacheKey
	var oldestTime time.Time
	first := true
	for k, e := range r.entries {
		if first || e.lastUsed.Before(oldestTime) {
			oldestKey = k
			oldestTime = e.lastUsed
			first = false
		}
	}
	if !first {
		delete(r.entries, oldestKey)
	}
}

func (r *Resolver) resolveUncached(ctx context.Context, domain, selector string) Result {
	now := r.clk.Now().UTC()
	fail := func(status Status, recordDomain string, err error) Result {
		ttl := r.negativeTTL
		if isTransientError(err) {
			ttl = r.transientNegativeTTL
		}
		return Result{
			Status:       status,
			Domain:       domain,
			RecordDomain: recordDomain,
			Selector:     selector,
			ExpiresAt:    now.Add(ttl),
			Err:          err,
		}
	}

	rec, recordDomain, err := LookupRecord(ctx, r.dns, domain, selector)
	if err != nil {
		if errors.Is(err, ErrNoRecord) {
			return fail(StatusNotFound, "", err)
		}
		return fail(StatusInvalid, "", err)
	}
	if rec.Declined {
		return fail(StatusDeclined, recordDomain, ErrDeclined)
	}
	if rec.LogoURL == "" {
		return fail(StatusInvalid, recordDomain, ErrNoLogo)
	}
	if rec.AuthorityURL == "" {
		return fail(StatusInvalid, recordDomain, ErrNoAuthority)
	}

	// Fetch the VMC/CMC PEM chain and SVG logo concurrently so cold lookups do
	// not pay two sequential TLS handshakes and HTTP round trips.
	var (
		certPEM    []byte
		certErr    error
		fetchedSVG []byte
		svgErr     error
		wg         sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		certPEM, _, certErr = r.fetcher.Fetch(ctx, rec.AuthorityURL, MaxCertBytes)
	}()
	go func() {
		defer wg.Done()
		fetchedSVG, _, svgErr = r.fetcher.Fetch(ctx, rec.LogoURL, MaxSVGBytes)
	}()
	wg.Wait()

	if certErr != nil {
		return fail(StatusInvalid, recordDomain, certErr)
	}
	leaf, intermediates, err := ParseCertificateChain(certPEM)
	if err != nil {
		return fail(StatusInvalid, recordDomain, err)
	}

	verified, err := VerifyCertificate(leaf, intermediates, VerifyOptions{
		Domain:       domain,
		RecordDomain: recordDomain,
		Roots:        r.roots,
		Now:          now,
	})
	if err != nil {
		return fail(StatusInvalid, recordDomain, err)
	}

	if svgErr != nil {
		return fail(StatusInvalid, recordDomain, svgErr)
	}
	if err := ValidateSVG(fetchedSVG); err != nil {
		return fail(StatusInvalid, recordDomain, err)
	}
	if !LogosMatch(fetchedSVG, verified.SVG) {
		return fail(StatusInvalid, recordDomain, ErrLogoMismatch)
	}

	expiresAt := now.Add(r.positiveTTL)
	if verified.NotAfter.Before(expiresAt) {
		expiresAt = verified.NotAfter
	}

	return Result{
		Status:       StatusVerified,
		Domain:       domain,
		RecordDomain: recordDomain,
		Selector:     selector,
		CertKind:     verified.Kind,
		MarkType:     verified.MarkType,
		SVG:          verified.SVG,
		ContentType:  SVGContentType,
		SHA256:       hex.EncodeToString(verified.SVGSHA256[:]),
		NotAfter:     verified.NotAfter,
		ExpiresAt:    expiresAt,
	}
}

func isTransientError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrFetchTimeout) || errors.Is(err, ErrFetchUnavailable) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) && !dnsErr.IsNotFound {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr)
}
