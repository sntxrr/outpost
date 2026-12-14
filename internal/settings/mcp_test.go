package settings_test

import (
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

func TestMCPPermissionsMatrixAndConfigLocks(t *testing.T) {
	t.Parallel()

	var zero settings.MCPPermissions
	if !zero.IsAllZero() {
		t.Fatal("zero MCPPermissions should report IsAllZero() == true")
	}
	if zero.Allows("mail", "read") || zero.Allows("notes", "write") || zero.Allows("unknown", "read") {
		t.Fatal("zero MCPPermissions must not allow any app/tier")
	}

	ro := settings.ReadOnlyMCPPermissions()
	if ro.IsAllZero() {
		t.Fatal("ReadOnlyMCPPermissions should not be all-zero")
	}
	for _, app := range []string{"mail", "email", "drive", "notes", "calendar", "contacts", "tasks"} {
		if !ro.Allows(app, config.MCPTierRead) {
			t.Errorf("ReadOnlyMCPPermissions should allow %s:read", app)
		}
		if ro.Allows(app, config.MCPTierWrite) || ro.Allows(app, config.MCPTierDelete) || ro.Allows(app, config.MCPTierSend) {
			t.Errorf("ReadOnlyMCPPermissions should deny write/delete/send on %s", app)
		}
	}

	full := settings.MCPPermissions{
		Mail:     settings.MCPMailPermissions{Read: true, Write: true, Delete: true, Send: true},
		Drive:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Notes:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Calendar: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Contacts: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Tasks:    settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}

	// Intersection computes ceiling ∩ connection.
	conn := settings.MCPPermissions{
		Mail:  settings.MCPMailPermissions{Read: true, Send: true},
		Notes: settings.MCPAppPermissions{Read: true, Write: true},
	}
	ceiling := settings.MCPPermissions{
		Mail:  settings.MCPMailPermissions{Read: true, Send: false},
		Notes: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}
	eff := ceiling.Intersect(conn)
	if !eff.Mail.Read || eff.Mail.Send || !eff.Notes.Read || !eff.Notes.Write || eff.Notes.Delete {
		t.Fatalf("Intersect() = %+v, want mail.read+notes.read/write only", eff)
	}

	// ApplyConfig: locked allow_mail_send=false clears mail.send.
	lockedNoSend := full.ApplyConfig(
		config.MCPSettings{Enabled: true, AllowMailSend: false},
		config.MCPConfigProvenance{AllowMailSend: config.MCPFieldProvenance{Source: config.SourceEnv, Locked: true, ManagedByConfig: true}},
	)
	if lockedNoSend.Mail.Send || !lockedNoSend.Mail.Delete || !lockedNoSend.Notes.Write {
		t.Fatalf("ApplyConfig(allow_mail_send=false) = %+v", lockedNoSend)
	}

	// ApplyConfig: locked allow_mail_send=true enables mail.send unless capped by max_tier.
	lockedSend := zero.ApplyConfig(
		config.MCPSettings{Enabled: true, AllowMailSend: true},
		config.MCPConfigProvenance{AllowMailSend: config.MCPFieldProvenance{Source: config.SourceEnv, Locked: true, ManagedByConfig: true}},
	)
	if !lockedSend.Mail.Send {
		t.Fatalf("ApplyConfig(allow_mail_send=true) = %+v, want Mail.Send=true", lockedSend)
	}

	// ApplyConfig: max_tier=read caps write, delete, and even locked allow_mail_send=true.
	cappedRead := full.ApplyConfig(
		config.MCPSettings{Enabled: true, AllowMailSend: true, MaxTier: config.MCPTierRead},
		config.MCPConfigProvenance{
			AllowMailSend: config.MCPFieldProvenance{Source: config.SourceEnv, Locked: true, ManagedByConfig: true},
			MaxTier:       config.MCPFieldProvenance{Source: config.SourceEnv, Locked: true, ManagedByConfig: true},
		},
	)
	if cappedRead != ro {
		t.Fatalf("ApplyConfig(max_tier=read) = %+v, want %+v", cappedRead, ro)
	}

	// ApplyConfig: max_tier=none zeroes everything.
	cappedNone := full.ApplyConfig(
		config.MCPSettings{Enabled: true, AllowMailSend: true, MaxTier: config.MCPTierNone},
		config.MCPConfigProvenance{MaxTier: config.MCPFieldProvenance{Source: config.SourceTOML, Locked: true, ManagedByConfig: true}},
	)
	if !cappedNone.IsAllZero() {
		t.Fatalf("ApplyConfig(max_tier=none) = %+v, want all-zero", cappedNone)
	}

	// Marshal/Parse round-trip.
	parsed, err := settings.ParseMCPPermissions(settings.MarshalMCPPermissions(eff))
	if err != nil {
		t.Fatalf("ParseMCPPermissions: %v", err)
	}
	if parsed != eff {
		t.Fatalf("round-trip = %+v, want %+v", parsed, eff)
	}
	emptyParsed, err := settings.ParseMCPPermissions("")
	if err != nil || !emptyParsed.IsAllZero() {
		t.Fatalf("ParseMCPPermissions('') = (%+v, %v), want zero nil", emptyParsed, err)
	}
}

func TestMCPNeedsHTTPSProxyWarning(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		env  map[string]string
		want bool
	}{
		{
			name: "default localhost http",
			env:  nil,
			want: false,
		},
		{
			name: "https without direct TLS or trusted_proxies warns",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL": "https://cloud.example.test",
			},
			want: true,
		},
		{
			name: "https with trusted_proxies does not warn",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":      "https://cloud.example.test",
				"OUTPOST_TRUSTED_PROXIES": "127.0.0.1",
			},
			want: false,
		},
		{
			name: "https with direct TLS does not warn",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL":    "https://cloud.example.test",
				"OUTPOST_TLS_CERT_FILE": "/etc/outpost/cert.pem",
				"OUTPOST_TLS_KEY_FILE":  "/etc/outpost/key.pem",
			},
			want: false,
		},
		{
			name: "non-loopback http does not trigger reverse-proxy https warning",
			env: map[string]string{
				"OUTPOST_PUBLIC_URL": "http://192.168.1.50:8080",
			},
			want: false,
		},
	}

	if settings.MCPNeedsHTTPSProxyWarning(nil) {
		t.Fatal("nil config should not warn")
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cfg, err := config.Resolve(config.Input{Env: tc.env})
			if err != nil {
				t.Fatalf("config.Resolve: %v", err)
			}
			if got := settings.MCPNeedsHTTPSProxyWarning(cfg); got != tc.want {
				t.Fatalf("MCPNeedsHTTPSProxyWarning() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestMCPAdminServiceDefaultsAndAllowlistNormalization(t *testing.T) {
	t.Parallel()

	h := newSettingsHarness(t, nil, false)
	ctx := t.Context()

	got, err := h.settings.GetAdminMCP(ctx)
	if err != nil {
		t.Fatalf("GetAdminMCP: %v", err)
	}
	if got.Enabled || got.DBEnabled {
		t.Fatalf("fresh Instance should have MCP disabled, got enabled=%v db_enabled=%v", got.Enabled, got.DBEnabled)
	}
	if !got.AccessTokensEnabled {
		t.Fatal("access_tokens_enabled should default to true")
	}
	if !got.CeilingEmpty || !got.Ceiling.IsAllZero() {
		t.Fatalf("fresh ceiling should be all-zero, got %+v", got.Ceiling)
	}
	if got.CIMDMode != settings.MCPRegistrationAllowlisted || got.DCRMode != settings.MCPRegistrationOff {
		t.Fatalf("modes = (cimd=%q, dcr=%q), want (allowlisted, off)", got.CIMDMode, got.DCRMode)
	}
	if !got.LoopbackRedirectsAllowed {
		t.Fatal("loopback_redirects_allowed should be true when CIMD is allowlisted")
	}
	if !got.HTTPSProxyWarning || got.HTTPSProxyWarningMessage == "" {
		t.Fatalf("expected https_proxy_warning on https:// without TLS or trusted_proxies, got %+v", got)
	}
	if !slices.Equal(got.CIMDAllowlist, outbound.DefaultCIMDMetadataAllowlist()) {
		t.Fatalf("cimd_allowlist = %v, want %v", got.CIMDAllowlist, outbound.DefaultCIMDMetadataAllowlist())
	}
	if !slices.Equal(got.RedirectHostAllowlist, outbound.DefaultRedirectHostAllowlist()) {
		t.Fatalf("redirect_host_allowlist = %v, want %v", got.RedirectHostAllowlist, outbound.DefaultRedirectHostAllowlist())
	}

	// Normalization, deduplication, and restore-defaults.
	cimdInput := []string{
		"https://Claude.AI:443/",
		"claude.ai",
		"https://Example.COM/oauth/client-metadata.json",
	}
	redirectInput := []string{
		"https://ChatGPT.COM:443",
		"chatgpt.com",
		"app.example.com:8443",
	}
	cimdOff := settings.MCPRegistrationOff
	dcrOff := settings.MCPRegistrationOff
	updated, err := h.settings.UpdateAdminMCP(ctx, h.adminPrin, settings.MCPAdminPatch{
		CIMDMode:              &cimdOff,
		DCRMode:               &dcrOff,
		CIMDAllowlist:         &cimdInput,
		RedirectHostAllowlist: &redirectInput,
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("UpdateAdminMCP: %v", err)
	}
	if updated.LoopbackRedirectsAllowed {
		t.Fatal("loopback_redirects_allowed should be false when both CIMD and DCR are off")
	}
	wantCIMD := []string{"claude.ai", "https://example.com/oauth/client-metadata.json"}
	if !slices.Equal(updated.CIMDAllowlist, wantCIMD) {
		t.Fatalf("normalized cimd_allowlist = %v, want %v", updated.CIMDAllowlist, wantCIMD)
	}
	wantRedirect := []string{"chatgpt.com", "app.example.com:8443"}
	if !slices.Equal(updated.RedirectHostAllowlist, wantRedirect) {
		t.Fatalf("normalized redirect_host_allowlist = %v, want %v", updated.RedirectHostAllowlist, wantRedirect)
	}

	// Invalid entries rejected with ErrValidation.
	for _, bad := range [][]string{
		{"http://claude.ai"},
		{"127.0.0.1"},
		{"*.claude.ai"},
		{"localhost"},
	} {
		b := bad
		if _, err := h.settings.UpdateAdminMCP(ctx, h.adminPrin, settings.MCPAdminPatch{CIMDAllowlist: &b}, "127.0.0.1"); err == nil {
			t.Errorf("expected validation error for CIMDAllowlist=%v", bad)
		}
		if _, err := h.settings.UpdateAdminMCP(ctx, h.adminPrin, settings.MCPAdminPatch{RedirectHostAllowlist: &b}, "127.0.0.1"); err == nil {
			t.Errorf("expected validation error for RedirectHostAllowlist=%v", bad)
		}
	}
	badRedirectWithPath := []string{"https://claude.ai/callback"}
	if _, err := h.settings.UpdateAdminMCP(ctx, h.adminPrin, settings.MCPAdminPatch{RedirectHostAllowlist: &badRedirectWithPath}, "127.0.0.1"); err == nil {
		t.Error("expected validation error for redirect host with path")
	}

	// Restore defaults.
	restored, err := h.settings.UpdateAdminMCP(ctx, h.adminPrin, settings.MCPAdminPatch{
		RestoreDefaultCIMDAllowlist:         true,
		RestoreDefaultRedirectHostAllowlist: true,
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("restore defaults: %v", err)
	}
	if !slices.Equal(restored.CIMDAllowlist, outbound.DefaultCIMDMetadataAllowlist()) {
		t.Fatalf("restored cimd_allowlist = %v, want defaults", restored.CIMDAllowlist)
	}
	if !slices.Equal(restored.RedirectHostAllowlist, outbound.DefaultRedirectHostAllowlist()) {
		t.Fatalf("restored redirect_host_allowlist = %v, want defaults", restored.RedirectHostAllowlist)
	}
}
