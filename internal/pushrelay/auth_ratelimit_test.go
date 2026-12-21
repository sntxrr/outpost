package pushrelay_test

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net/http"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func TestRequestAuthenticatorSkewReplayAndNoPoisoning(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	auth := pushrelay.NewRequestAuthenticator(fc, pushrelay.AuthConfig{})

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey() error = %v", err)
	}
	body := []byte(`{"hello":"world"}`)

	makeHeaders := func(ts time.Time, nonce string, signKey ed25519.PrivateKey) http.Header {
		h := http.Header{}
		tsStr := strconv.FormatInt(ts.Unix(), 10)
		h.Set(wire.HeaderTimestamp, tsStr)
		h.Set(wire.HeaderNonce, nonce)
		h.Set(wire.HeaderSignature, wire.SignRequest(signKey, http.MethodPost, "/v1/push/send", tsStr, nonce, body))
		return h
	}

	// Boundary skew: -5m and +5m succeed.
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now().Add(-5*time.Minute), "nonce-minus-5min-0001", priv), body); err != nil {
		t.Fatalf("-5m boundary failed: %v", err)
	}
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now().Add(5*time.Minute), "nonce-plus-5min-00001", priv), body); err != nil {
		t.Fatalf("+5m boundary failed: %v", err)
	}

	// Beyond ±5m rejected.
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now().Add(-5*time.Minute-time.Second), "nonce-too-old-000001", priv), body); !errors.Is(err, pushrelay.ErrUnauthorized) {
		t.Fatalf("-5m1s err = %v, want ErrUnauthorized", err)
	}
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now().Add(5*time.Minute+time.Second), "nonce-too-new-000001", priv), body); !errors.Is(err, pushrelay.ErrUnauthorized) {
		t.Fatalf("+5m1s err = %v, want ErrUnauthorized", err)
	}

	// Invalid signature must NOT poison the nonce cache.
	_, wrongPriv, _ := ed25519.GenerateKey(rand.Reader)
	const sharedNonce = "nonce-unpoisoned-0001"
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now(), sharedNonce, wrongPriv), body); !errors.Is(err, pushrelay.ErrUnauthorized) {
		t.Fatalf("wrong key err = %v, want ErrUnauthorized", err)
	}
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now(), sharedNonce, priv), body); err != nil {
		t.Fatalf("valid request after failed bad-sig attempt with same nonce failed: %v", err)
	}

	// Replaying the same nonce immediately or after 10 minutes must be rejected.
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now(), sharedNonce, priv), body); !errors.Is(err, pushrelay.ErrUnauthorized) {
		t.Fatalf("immediate replay err = %v, want ErrUnauthorized", err)
	}

	// Advance 9m59s with a fresh timestamp (within skew) and same nonce -> still blocked (>=10m cache).
	fc.Advance(9*time.Minute + 59*time.Second)
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now(), sharedNonce, priv), body); !errors.Is(err, pushrelay.ErrUnauthorized) {
		t.Fatalf("replay at +9m59s err = %v, want ErrUnauthorized", err)
	}

	// Advance past 11m TTL -> nonce evicted, fresh timestamp with same nonce allowed again.
	fc.Advance(2 * time.Minute)
	if err := auth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now(), sharedNonce, priv), body); err != nil {
		t.Fatalf("post-TTL nonce reuse failed: %v", err)
	}

	// Custom larger skew (8m) automatically stretches nonceTTL >= 2*skew+1s (16m1s) so no replay window opens.
	wideAuth := pushrelay.NewRequestAuthenticator(fc, pushrelay.AuthConfig{
		MaxTimestampSkew: 8 * time.Minute,
		NonceTTL:         10 * time.Minute,
	})
	wideNonce := "nonce-wide-skew-00001"
	tsStart := fc.Now()
	if err := wideAuth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(tsStart, wideNonce, priv), body); err != nil {
		t.Fatalf("wide skew initial request failed: %v", err)
	}
	fc.Advance(15 * time.Minute)
	if err := wideAuth.VerifySignedRequest(pub, http.MethodPost, "/v1/push/send", makeHeaders(fc.Now(), wideNonce, priv), body); !errors.Is(err, pushrelay.ErrUnauthorized) {
		t.Fatalf("wide skew replay at +15m err = %v, want ErrUnauthorized", err)
	}
}

func TestEnrollRateLimiterPerIPAndSubnet(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	lim := pushrelay.NewEnrollRateLimiter(fc, pushrelay.EnrollRateLimitConfig{
		PerIPLimit:     2,
		PerSubnetLimit: 3,
		Window:         time.Hour,
	})

	// Same IPv4 hits per-IP limit (2/hr).
	if err := lim.Allow("203.0.113.10:12345"); err != nil {
		t.Fatalf("1st IP allow error = %v", err)
	}
	if err := lim.Allow("203.0.113.10:54321"); err != nil {
		t.Fatalf("2nd IP allow error = %v", err)
	}
	var rlErr *pushrelay.RateLimitError
	if err := lim.Allow("203.0.113.10:9999"); !errors.As(err, &rlErr) || rlErr.RetryAfterSeconds() < 1 {
		t.Fatalf("3rd same-IP err = %v, want RateLimitError", err)
	}

	// Different IP in same /24 uses 3rd subnet slot, then 4th in /24 hits subnet limit.
	if err := lim.Allow("203.0.113.11:1111"); err != nil {
		t.Fatalf("3rd /24 allow error = %v", err)
	}
	if err := lim.Allow("203.0.113.12:1111"); !errors.As(err, &rlErr) {
		t.Fatalf("4th /24 err = %v, want RateLimitError", err)
	}

	// Different /24 is unaffected.
	if err := lim.Allow("198.51.100.5:1111"); err != nil {
		t.Fatalf("different /24 allow error = %v", err)
	}

	// IPv6 /48 subnet limit works identically.
	for i, ip := range []string{"[2001:db8:abcd:0001::1]:1", "[2001:db8:abcd:0002::1]:1", "[2001:db8:abcd:0003::1]:1"} {
		if err := lim.Allow(ip); err != nil {
			t.Fatalf("ipv6 %d allow error = %v", i, err)
		}
	}
	if err := lim.Allow("[2001:db8:abcd:0004::1]:1"); !errors.As(err, &rlErr) {
		t.Fatalf("4th ipv6 /48 err = %v, want RateLimitError", err)
	}

	// After 1 hour window passes, original IP is allowed again.
	fc.Advance(time.Hour + time.Second)
	if err := lim.Allow("203.0.113.10:12345"); err != nil {
		t.Fatalf("post-window allow error = %v", err)
	}
}

func TestPushRateLimiterDeviceAndInstanceBounds(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	lim := pushrelay.NewPushRateLimiter(fc, pushrelay.PushRateLimitConfig{
		DevicePerMinute:   30,
		DevicePerDay:      500,
		InstancePerMinute: 1000,
		InstancePerDay:    10000,
	})

	const instID = "rli_aaaaaaaaaaaaaaaaaaaaaaaa"
	const tokHash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

	// 30 per minute allowed; 31st blocked with RetryAfter.
	for i := 0; i < 30; i++ {
		if err := lim.Allow(instID, tokHash); err != nil {
			t.Fatalf("burst %d error = %v", i, err)
		}
	}
	var rlErr *pushrelay.RateLimitError
	if err := lim.Allow(instID, tokHash); !errors.As(err, &rlErr) || rlErr.RetryAfterSeconds() <= 0 {
		t.Fatalf("31st in minute err = %v, want RateLimitError", err)
	}

	// Send up to 500/day across minutes (already sent 30).
	sent := 30
	for sent < 500 {
		fc.Advance(61 * time.Second)
		for i := 0; i < 30 && sent < 500; i++ {
			if err := lim.Allow(instID, tokHash); err != nil {
				t.Fatalf("daily send %d error = %v", sent+1, err)
			}
			sent++
		}
	}
	fc.Advance(61 * time.Second)
	if err := lim.Allow(instID, tokHash); !errors.As(err, &rlErr) || rlErr.RetryAfterSeconds() <= 0 {
		t.Fatalf("501st in day err = %v, want RateLimitError", err)
	}

	// Advance past 24h from the first send -> allowed again.
	fc.Advance(24 * time.Hour)
	if err := lim.Allow(instID, tokHash); err != nil {
		t.Fatalf("post-24h allow error = %v", err)
	}

	// Concurrent race safety check on a separate instance limiter.
	instLim := pushrelay.NewPushRateLimiter(fc, pushrelay.PushRateLimitConfig{
		DevicePerMinute:   30,
		DevicePerDay:      500,
		InstancePerMinute: 10,
		InstancePerDay:    100,
	})
	var wg sync.WaitGroup
	var allowedCount int
	var mu sync.Mutex
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			tok := wire.SHA256Hex("concurrent-tok-" + strconv.Itoa(idx))
			if err := instLim.Allow("rli_concurrent", tok); err == nil {
				mu.Lock()
				allowedCount++
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	if allowedCount != 10 {
		t.Fatalf("concurrent instance allowedCount = %d, want 10", allowedCount)
	}
}
