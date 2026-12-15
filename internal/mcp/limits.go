package mcp

import (
	"math"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	// Fixed v1 built-in in-memory /mcp rate & concurrency limits.
	MaxRequestsPerMinutePerCredential = 120
	MaxRequestsPerMinutePerWorkspace  = 240
	RateLimitWindow                   = time.Minute

	MaxConcurrentPerCredential = 4
	MaxConcurrentPerWorkspace  = 8

	// Separate concurrency caps for long-lived 2026-07-28 subscriptions/listen
	// SSE streams so open listeners never starve regular RPC concurrency slots.
	MaxListenersPerCredential = 4
	MaxListenersPerWorkspace  = 16

	maxLimiterBuckets       = 10_000
	limiterPruneMinInterval = time.Minute
)

// trafficLimiter enforces fixed v1 per-credential and per-Workspace rate limits
// (120/min/cred, 240/min/Workspace), RPC concurrency caps (4/cred, 8/Workspace),
// and long-lived subscriptions/listen concurrency caps (4/cred, 16/Workspace)
// entirely in memory using an injectable clock.Clock.
type trafficLimiter struct {
	clk           clock.Clock
	credRateCap   int
	wsRateCap     int
	rateWindow    time.Duration
	credConcCap   int
	wsConcCap     int
	credListenCap int
	wsListenCap   int

	mu            sync.Mutex
	credHits      map[string][]time.Time
	wsHits        map[string][]time.Time
	credInFlight  map[string]int
	wsInFlight    map[string]int
	credListeners map[string]int
	wsListeners   map[string]int
	lastPrune     time.Time
}

func newTrafficLimiter(clk clock.Clock) *trafficLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &trafficLimiter{
		clk:           clk,
		credRateCap:   MaxRequestsPerMinutePerCredential,
		wsRateCap:     MaxRequestsPerMinutePerWorkspace,
		rateWindow:    RateLimitWindow,
		credConcCap:   MaxConcurrentPerCredential,
		wsConcCap:     MaxConcurrentPerWorkspace,
		credListenCap: MaxListenersPerCredential,
		wsListenCap:   MaxListenersPerWorkspace,
		credHits:      make(map[string][]time.Time),
		wsHits:        make(map[string][]time.Time),
		credInFlight:  make(map[string]int),
		wsInFlight:    make(map[string]int),
		credListeners: make(map[string]int),
		wsListeners:   make(map[string]int),
	}
}

// Acquire atomically verifies both sliding-window rate caps and RPC concurrency
// caps for (credID, workspaceID). On success it returns a release func that
// MUST be called (typically via defer) when the request finishes.
// On rejection it consumes neither a rate slot nor a concurrency slot and
// returns allowed=false with retryAfter >= 1s (Retry-After: 1 for concurrency).
func (l *trafficLimiter) Acquire(credID, workspaceID string) (release func(), allowed bool, retryAfter time.Duration, reason string) {
	return l.acquire(credID, workspaceID, false)
}

// AcquireListen atomically verifies sliding-window rate caps and long-lived
// listener concurrency caps for a 2026-07-28 subscriptions/listen stream.
func (l *trafficLimiter) AcquireListen(credID, workspaceID string) (release func(), allowed bool, retryAfter time.Duration, reason string) {
	return l.acquire(credID, workspaceID, true)
}

func (l *trafficLimiter) acquire(credID, workspaceID string, listen bool) (release func(), allowed bool, retryAfter time.Duration, reason string) {
	now := l.clk.Now().UTC()
	l.mu.Lock()
	defer l.mu.Unlock()

	l.maybePruneLocked(now)

	credConc := l.credInFlight
	wsConc := l.wsInFlight
	credCap := l.credConcCap
	wsCap := l.wsConcCap
	if listen {
		credConc = l.credListeners
		wsConc = l.wsListeners
		credCap = l.credListenCap
		wsCap = l.wsListenCap
	}

	// 1. Check concurrency limits first (does not consume rate budget when saturated).
	if credID != "" && credConc[credID] >= credCap {
		return nil, false, time.Second, "credential_concurrency"
	}
	if workspaceID != "" && wsConc[workspaceID] >= wsCap {
		return nil, false, time.Second, "workspace_concurrency"
	}

	// 2. Check per-credential and per-Workspace sliding-window rate limits.
	var maxRetry time.Duration
	var rateReason string
	if credID != "" {
		if ok, retry := checkSlidingWindow(l.credHits, credID, l.credRateCap, l.rateWindow, now); !ok {
			maxRetry = retry
			rateReason = "credential_rate"
		}
	}
	if workspaceID != "" {
		if ok, retry := checkSlidingWindow(l.wsHits, workspaceID, l.wsRateCap, l.rateWindow, now); !ok && retry > maxRetry {
			maxRetry = retry
			rateReason = "workspace_rate"
		}
	}
	if maxRetry > 0 {
		return nil, false, maxRetry, rateReason
	}

	// 3. Commit both rate hits and concurrency slots atomically.
	if credID != "" {
		appendSlidingWindow(l.credHits, credID, l.rateWindow, now)
		credConc[credID]++
	}
	if workspaceID != "" {
		appendSlidingWindow(l.wsHits, workspaceID, l.rateWindow, now)
		wsConc[workspaceID]++
	}

	var once sync.Once
	release = func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			if credID != "" {
				if cur := credConc[credID] - 1; cur <= 0 {
					delete(credConc, credID)
				} else {
					credConc[credID] = cur
				}
			}
			if workspaceID != "" {
				if cur := wsConc[workspaceID] - 1; cur <= 0 {
					delete(wsConc, workspaceID)
				} else {
					wsConc[workspaceID] = cur
				}
			}
		})
	}
	return release, true, 0, ""
}

func (l *trafficLimiter) maybePruneLocked(now time.Time) {
	if len(l.credHits) < maxLimiterBuckets && len(l.wsHits) < maxLimiterBuckets {
		return
	}
	if !l.lastPrune.IsZero() && now.Before(l.lastPrune.Add(limiterPruneMinInterval)) {
		return
	}
	l.lastPrune = now
	pruneAllWindows(l.credHits, l.rateWindow, now)
	pruneAllWindows(l.wsHits, l.rateWindow, now)
}

func pruneWindow(buckets map[string][]time.Time, key string, window time.Duration, now time.Time) []time.Time {
	entries := buckets[key]
	if len(entries) == 0 {
		return nil
	}
	cutoff := now.Add(-window)
	keep := 0
	for keep < len(entries) && !entries[keep].After(cutoff) {
		keep++
	}
	if keep == 0 {
		return entries
	}
	if keep == len(entries) {
		delete(buckets, key)
		return nil
	}
	trimmed := append([]time.Time(nil), entries[keep:]...)
	buckets[key] = trimmed
	return trimmed
}

func pruneAllWindows(buckets map[string][]time.Time, window time.Duration, now time.Time) {
	for k := range buckets {
		pruneWindow(buckets, k, window, now)
	}
}

func checkSlidingWindow(buckets map[string][]time.Time, key string, limit int, window time.Duration, now time.Time) (bool, time.Duration) {
	entries := pruneWindow(buckets, key, window, now)
	if len(entries) < limit {
		return true, 0
	}
	oldest := entries[len(entries)-limit]
	retry := oldest.Add(window).Sub(now)
	if retry < time.Second {
		retry = time.Second
	}
	return false, time.Duration(math.Ceil(retry.Seconds())) * time.Second
}

func appendSlidingWindow(buckets map[string][]time.Time, key string, window time.Duration, now time.Time) {
	entries := pruneWindow(buckets, key, window, now)
	buckets[key] = append(entries, now)
}
