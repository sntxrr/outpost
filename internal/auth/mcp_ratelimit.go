package auth

import (
	"context"
	"math"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	// MCPAuthFailureLimit is the fixed v1 cap on failed authentication attempts
	// per client IP within MCPAuthFailureWindow, shared across /mcp and
	// /api/v1/oauth/token.
	MCPAuthFailureLimit = 30
	// MCPAuthFailureWindow is the fixed v1 sliding window for per-IP MCP and
	// OAuth token auth-failure rate limiting.
	MCPAuthFailureWindow = 5 * time.Minute

	// MCPCIMDFetchIPLimit is the fixed v1 cap on CIMD metadata fetch attempts
	// per client IP within MCPCIMDFetchIPWindow on GET /api/v1/oauth/authorize.
	MCPCIMDFetchIPLimit = 20
	// MCPCIMDFetchIPWindow is the sliding window for per-IP CIMD fetch limiting.
	MCPCIMDFetchIPWindow = 5 * time.Minute

	// MCPDCRHourlyLimit is the fixed v1 cap on Dynamic Client Registration
	// requests per client IP per hour (10 registrations/hour/IP).
	MCPDCRHourlyLimit = 10
	// MCPDCRBurstLimit is the fixed v1 immediate burst cap per client IP for
	// Dynamic Client Registration (burst 3).
	MCPDCRBurstLimit = 3
	// MCPDCRWindow is the 1-hour window for per-IP DCR rate limiting.
	MCPDCRWindow = time.Hour
)

// MCPAuthFailureRateLimiter enforces the shared fixed in-memory per-IP
// auth-failure rate limit (30 failures / 5m) across /mcp and /api/v1/oauth/token,
// tracking once-per-window audit emission so lockout bursts write at most one
// mcp.auth_rate_limited audit row per IP window.
type MCPAuthFailureRateLimiter struct {
	clk    clock.Clock
	limit  int
	window time.Duration

	mu               sync.Mutex
	buckets          map[string][]time.Time
	auditWindowUntil map[string]time.Time
	lastPrune        time.Time
}

// NewMCPAuthFailureRateLimiter constructs the fixed 30-failures/5m per-IP
// auth-failure limiter backed by clk.
func NewMCPAuthFailureRateLimiter(clk clock.Clock) *MCPAuthFailureRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &MCPAuthFailureRateLimiter{
		clk:              clk,
		limit:            MCPAuthFailureLimit,
		window:           MCPAuthFailureWindow,
		buckets:          make(map[string][]time.Time),
		auditWindowUntil: make(map[string]time.Time),
	}
}

// Check reports whether clientIP is currently permitted to attempt
// authentication. When blocked, it returns (false, retryAfter, shouldAudit),
// where shouldAudit is true at most once per lockout window for clientIP.
func (l *MCPAuthFailureRateLimiter) Check(clientIP string) (allowed bool, retryAfter time.Duration, shouldAudit bool) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	key := ipBucketKey(clientIP)
	entries := pruneSlidingBucket(l.buckets, key, l.window, now)
	if len(entries) < l.limit {
		return true, 0, false
	}

	oldest := entries[len(entries)-l.limit]
	retry := oldest.Add(l.window).Sub(now)
	if retry < time.Second {
		retry = time.Second
	}
	retryAfter = time.Duration(math.Ceil(retry.Seconds())) * time.Second

	if until, ok := l.auditWindowUntil[key]; !ok || !now.Before(until) {
		l.auditWindowUntil[key] = now.Add(l.window)
		shouldAudit = true
	}
	return false, retryAfter, shouldAudit
}

// RecordFailure records a single failed authentication attempt for clientIP.
func (l *MCPAuthFailureRateLimiter) RecordFailure(clientIP string) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	l.maybePruneLocked(now)
	appendSlidingBucket(l.buckets, ipBucketKey(clientIP), l.window, now)
}

func (l *MCPAuthFailureRateLimiter) maybePruneLocked(now time.Time) {
	if len(l.buckets) < maxRateLimitBuckets && len(l.auditWindowUntil) < maxRateLimitBuckets {
		return
	}
	if !l.lastPrune.IsZero() && now.Before(l.lastPrune.Add(rateLimitPruneMinInterval)) {
		return
	}
	l.lastPrune = now
	pruneAllSlidingBuckets(l.buckets, l.window, now)
	for k, until := range l.auditWindowUntil {
		if !now.Before(until) {
			delete(l.auditWindowUntil, k)
		}
	}
}

// CheckMCPAuthRateLimit checks the shared 30-failures/5m per-IP auth-failure
// limiter used by /mcp and /api/v1/oauth/token. When rate-limited it returns a
// *RateLimitedError carrying RetryAfter and writes mcp.auth_rate_limited once
// per window.
func (s *Service) CheckMCPAuthRateLimit(ctx context.Context, clientIP, surface string) error {
	if s.mcpAuthLimiter == nil {
		return nil
	}
	allowed, retryAfter, shouldAudit := s.mcpAuthLimiter.Check(clientIP)
	if allowed {
		return nil
	}
	if shouldAudit {
		meta := map[string]any{
			"retry_after_seconds": int(retryAfter.Seconds()),
		}
		if surface != "" {
			meta["surface"] = surface
		}
		s.recordAuditBestEffort(ctx, auditEntry{
			ActorType: "anonymous",
			ActorID:   "anonymous",
			Action:    AuditActionMCPAuthRateLimited,
			ClientIP:  clientIP,
			Metadata:  meta,
		})
	}
	return &RateLimitedError{
		RetryAfter: retryAfter,
		Message:    "too many failed authentication attempts; please try again later",
	}
}

// RecordMCPAuthFailure records one failed authentication attempt for clientIP
// against the shared 30-failures/5m per-IP limiter.
func (s *Service) RecordMCPAuthFailure(clientIP string) {
	if s.mcpAuthLimiter == nil {
		return
	}
	s.mcpAuthLimiter.RecordFailure(clientIP)
}

type dcrTokenBucket struct {
	tokens     float64
	lastRefill time.Time
}

// MCPDCRRateLimiter enforces 10 registrations/hour/IP with an immediate burst
// of 3 using an injectable clock.Clock so tests remain deterministic.
type MCPDCRRateLimiter struct {
	clk           clock.Clock
	hourlyLimit   int
	burstLimit    int
	window        time.Duration
	refillPerNano float64

	mu        sync.Mutex
	tokens    map[string]dcrTokenBucket
	history   map[string][]time.Time
	lastPrune time.Time
}

// NewMCPDCRRateLimiter constructs a per-IP DCR rate limiter (10/hour, burst 3).
func NewMCPDCRRateLimiter(clk clock.Clock) *MCPDCRRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &MCPDCRRateLimiter{
		clk:           clk,
		hourlyLimit:   MCPDCRHourlyLimit,
		burstLimit:    MCPDCRBurstLimit,
		window:        MCPDCRWindow,
		refillPerNano: float64(MCPDCRHourlyLimit) / float64(MCPDCRWindow),
		tokens:        make(map[string]dcrTokenBucket),
		history:       make(map[string][]time.Time),
	}
}

// Allow atomically checks both the burst-3 token bucket and the rolling
// 10/hour sliding window for clientIP. On rejection it consumes no slot and
// returns a deterministic retryAfter (>= 1s).
func (l *MCPDCRRateLimiter) Allow(clientIP string) (bool, time.Duration) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	key := ipBucketKey(clientIP)
	bucket, ok := l.tokens[key]
	if !ok {
		bucket = dcrTokenBucket{tokens: float64(l.burstLimit), lastRefill: now}
	} else if elapsed := now.Sub(bucket.lastRefill); elapsed > 0 {
		bucket.tokens += float64(elapsed) * l.refillPerNano
		if bucket.tokens > float64(l.burstLimit) {
			bucket.tokens = float64(l.burstLimit)
		}
		bucket.lastRefill = now
	}

	var maxRetry time.Duration
	if bucket.tokens < 1.0 {
		needed := 1.0 - bucket.tokens
		wait := time.Duration(math.Ceil(needed / l.refillPerNano))
		if wait < time.Second {
			wait = time.Second
		}
		wait = time.Duration(math.Ceil(wait.Seconds())) * time.Second
		if wait > maxRetry {
			maxRetry = wait
		}
	}
	if okWin, winRetry := checkSlidingBucket(l.history, key, l.hourlyLimit, l.window, now); !okWin && winRetry > maxRetry {
		maxRetry = winRetry
	}
	if maxRetry > 0 {
		l.tokens[key] = bucket
		return false, maxRetry
	}

	l.maybePruneLocked(now)
	bucket.tokens -= 1.0
	if bucket.tokens < 0 {
		bucket.tokens = 0
	}
	l.tokens[key] = bucket
	appendSlidingBucket(l.history, key, l.window, now)
	return true, 0
}

func (l *MCPDCRRateLimiter) maybePruneLocked(now time.Time) {
	if len(l.tokens) < maxRateLimitBuckets && len(l.history) < maxRateLimitBuckets {
		return
	}
	if !l.lastPrune.IsZero() && now.Before(l.lastPrune.Add(rateLimitPruneMinInterval)) {
		return
	}
	l.lastPrune = now
	pruneAllSlidingBuckets(l.history, l.window, now)
	for k, b := range l.tokens {
		if _, hasHistory := l.history[k]; !hasHistory && now.Sub(b.lastRefill) >= l.window {
			delete(l.tokens, k)
		}
	}
}

// CheckCIMDFetchRateLimit enforces per-IP rate limiting before fetching any
// remote CIMD metadata document on GET /api/v1/oauth/authorize.
func (s *Service) CheckCIMDFetchRateLimit(clientIP string) error {
	if s.cimdFetchLimiter == nil {
		return nil
	}
	allowed, retryAfter := s.cimdFetchLimiter.Allow(clientIP)
	if allowed {
		return nil
	}
	return &RateLimitedError{
		RetryAfter: retryAfter,
		Message:    "too many OAuth client metadata requests; please try again later",
	}
}

// CheckDCRRateLimit enforces the 10 registrations/hour/IP (burst 3) limit on
// POST /api/v1/oauth/register.
func (s *Service) CheckDCRRateLimit(clientIP string) error {
	if s.dcrLimiter == nil {
		return nil
	}
	allowed, retryAfter := s.dcrLimiter.Allow(clientIP)
	if allowed {
		return nil
	}
	return &RateLimitedError{
		RetryAfter: retryAfter,
		Message:    "too many dynamic client registration requests; please try again later",
	}
}
