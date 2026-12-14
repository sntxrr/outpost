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
