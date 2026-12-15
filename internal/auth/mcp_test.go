package auth_test

import (
	"encoding/base64"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/clock"
)

func TestMCPAuthFailureRateLimiterSlidingWindowAndOncePerWindowAudit(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC))
	lim := auth.NewMCPAuthFailureRateLimiter(clk)

	const ip = "203.0.113.42"
	const otherIP = "198.51.100.7"

	// 29 failures must not block.
	for i := 0; i < auth.MCPAuthFailureLimit-1; i++ {
		if ok, retry, audit := lim.Check(ip); !ok || retry != 0 || audit {
			t.Fatalf("before failure %d: Check = (%v, %v, %v), want (true, 0, false)", i+1, ok, retry, audit)
		}
		lim.RecordFailure(ip)
	}

	// 30th failure hits the cap.
	if ok, _, _ := lim.Check(ip); !ok {
		t.Fatal("expected attempt #30 to still be allowed before recording failure #30")
	}
	lim.RecordFailure(ip)

	// Next check must reject with Retry-After and audit exactly once for this window.
	ok, retry, shouldAudit := lim.Check(ip)
	if ok || retry <= 0 || !shouldAudit {
		t.Fatalf("first blocked check = (%v, %v, %v), want (false, >0, true)", ok, retry, shouldAudit)
	}

	// Subsequent blocked checks within the same 5m window stay blocked without re-auditing.
	clk.Advance(time.Minute)
	ok, retry2, shouldAudit2 := lim.Check(ip)
	if ok || retry2 <= 0 || retry2 >= retry || shouldAudit2 {
		t.Fatalf("second blocked check = (%v, %v, %v), want (false, <prev, false)", ok, retry2, shouldAudit2)
	}

	// Independent IP is unaffected.
	if okOther, _, auditOther := lim.Check(otherIP); !okOther || auditOther {
		t.Fatalf("other IP Check = (%v, %v), want (true, false)", okOther, auditOther)
	}

	// Advancing past the 5m window clears the lockout and allows a future lockout to audit once again.
	clk.Advance(auth.MCPAuthFailureWindow)
	if okAfter, retryAfter, auditAfter := lim.Check(ip); !okAfter || retryAfter != 0 || auditAfter {
		t.Fatalf("after window Check = (%v, %v, %v), want (true, 0, false)", okAfter, retryAfter, auditAfter)
	}

	for i := 0; i < auth.MCPAuthFailureLimit; i++ {
		lim.RecordFailure(ip)
	}
	if okNew, retryNew, auditNew := lim.Check(ip); okNew || retryNew <= 0 || !auditNew {
		t.Fatalf("new window lockout Check = (%v, %v, %v), want (false, >0, true)", okNew, retryNew, auditNew)
	}
}

func TestParseMCPAccessTokenStrictFormat(t *testing.T) {
	t.Parallel()

	secret32 := make([]byte, 32)
	for i := range secret32 {
		secret32[i] = byte(i + 1)
	}
	validSecret := base64.RawURLEncoding.EncodeToString(secret32)
	validPrefix := "0123456789abcdef01234567"
	valid := auth.MCPAccessTokenScheme + validPrefix + "_" + validSecret

	prefix, secret, ok := auth.ParseMCPAccessToken(valid)
	if !ok || prefix != validPrefix || len(secret) != 32 {
		t.Fatalf("ParseMCPAccessToken(valid) = (%q, len=%d, %v), want (%q, 32, true)", prefix, len(secret), ok, validPrefix)
	}

	badCases := []string{
		"",
		"op_dav_" + validPrefix + "_" + validSecret,
		auth.MCPAccessTokenScheme + strings.ToUpper(validPrefix) + "_" + validSecret,
		auth.MCPAccessTokenScheme + "0123456789abcdef0123456_" + validSecret,   // 23 hex
		auth.MCPAccessTokenScheme + "0123456789abcdef012345678_" + validSecret, // 25 hex
		auth.MCPAccessTokenScheme + "0123456789abcdef0123456g_" + validSecret,  // non-hex
		auth.MCPAccessTokenScheme + validPrefix + "_short",
		auth.MCPAccessTokenScheme + validPrefix + "_" + validSecret + "=", // padding
		auth.MCPAccessTokenScheme + validPrefix + validSecret,             // missing separator
	}
	for _, tc := range badCases {
		if p, s, ok := auth.ParseMCPAccessToken(tc); ok || p != "" || s != nil {
			t.Errorf("ParseMCPAccessToken(%q) = (%q, %v, %v), want rejection", tc, p, s, ok)
		}
	}
}

func TestMCPPermissionsMergePreservingAdminMutedAndCanonicalResourceURL(t *testing.T) {
	t.Parallel()

	stored := auth.MCPPermissions{
		Mail:  auth.MCPMailPermissions{Read: true, Send: true},
		Notes: auth.MCPAppPermissions{Read: true, Write: true},
	}
	// Admin disables Mail:Send and Notes:Write, while allowing Tasks:Read and Notes:Read.
	ceiling := auth.MCPPermissions{
		Mail:  auth.MCPMailPermissions{Read: true, Send: false},
		Notes: auth.MCPAppPermissions{Read: true, Write: false},
		Tasks: auth.MCPAppPermissions{Read: true, Write: false},
	}
	if !stored.HasMutedCells(ceiling) {
		t.Fatal("expected stored permissions to report MutedByAdmin=true")
	}

	// User enables Tasks:Read, disables Mail:Read, sends false for muted cells, and tries to pre-grant Tasks:Write.
	requested := auth.MCPPermissions{
		Mail:  auth.MCPMailPermissions{Read: false, Send: false},
		Notes: auth.MCPAppPermissions{Read: true, Write: false},
		Tasks: auth.MCPAppPermissions{Read: true, Write: true},
	}
	merged := stored.MergePreservingAdminMuted(requested, ceiling)
	if merged.Mail.Read {
		t.Fatal("expected allowed cell Mail.Read to update to false")
	}
	if !merged.Mail.Send {
		t.Fatal("expected Admin-muted cell Mail.Send to be preserved as true")
	}
	if !merged.Notes.Write {
		t.Fatal("expected Admin-muted cell Notes.Write to be preserved as true")
	}
	if !merged.Tasks.Read {
		t.Fatal("expected allowed cell Tasks.Read to update to true")
	}
	if merged.Tasks.Write {
		t.Fatal("expected Admin-disabled cell Tasks.Write to stay false (cannot pre-grant)")
	}

	if got := auth.CanonicalMCPResourceURL("https://outpost.example.com///"); got != "https://outpost.example.com/mcp" {
		t.Fatalf("CanonicalMCPResourceURL = %q, want https://outpost.example.com/mcp", got)
	}
}
