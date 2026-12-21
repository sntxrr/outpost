package config_test

import (
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestMobilePushConfigDefaultsAndPrecedence(t *testing.T) {
	t.Parallel()

	// Defaults: disabled, empty contact email, official relay URL, empty CA file.
	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("Resolve(default): %v", err)
	}
	if cfg.MobilePush.Enabled {
		t.Fatal("MobilePush.Enabled default = true, want false")
	}
	if cfg.MobilePush.ContactEmail != "" {
		t.Fatalf("MobilePush.ContactEmail default = %q, want empty", cfg.MobilePush.ContactEmail)
	}
	if cfg.MobilePush.RelayURL != config.DefaultMobilePushRelayURL {
		t.Fatalf("MobilePush.RelayURL default = %q, want %q", cfg.MobilePush.RelayURL, config.DefaultMobilePushRelayURL)
	}
	if cfg.MobilePush.UsingCustomRelay() {
		t.Fatal("UsingCustomRelay() = true for default URL, want false")
	}
	if cfg.MobilePush.RelayCAFile != "" {
		t.Fatalf("MobilePush.RelayCAFile default = %q, want empty", cfg.MobilePush.RelayCAFile)
	}

	// Scope checks: enabled + contact_email are runtime; relay_url + relay_ca_file are infra.
	for key, wantScope := range map[string]config.Scope{
		config.MobilePushEnabledKey:      config.ScopeRuntime,
		config.MobilePushContactEmailKey: config.ScopeRuntime,
		config.MobilePushRelayURLKey:     config.ScopeInfra,
		config.MobilePushRelayCAFileKey:  config.ScopeInfra,
	} {
		s, ok := cfg.Setting(key)
		if !ok {
			t.Fatalf("missing schema setting %q", key)
		}
		if s.Scope != wantScope {
			t.Errorf("%s scope = %q, want %q", key, s.Scope, wantScope)
		}
	}

	// DB settings work for runtime keys, never for infra keys.
	cfg, err = config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.MobilePushEnabledKey:      "true",
			config.MobilePushContactEmailKey: "admin@example.com",
			config.MobilePushRelayURLKey:     "https://evil.example.com",
			config.MobilePushRelayCAFileKey:  "/etc/evil-ca.pem",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(db): %v", err)
	}
	if !cfg.MobilePush.Enabled {
		t.Fatal("MobilePush.Enabled from DB = false, want true")
	}
	if cfg.MobilePush.ContactEmail != "admin@example.com" {
		t.Fatalf("MobilePush.ContactEmail from DB = %q, want admin@example.com", cfg.MobilePush.ContactEmail)
	}
	if cfg.MobilePush.RelayURL != config.DefaultMobilePushRelayURL {
		t.Fatalf("DB unexpectedly overrode infra relay_url: got %q", cfg.MobilePush.RelayURL)
	}
	if cfg.MobilePush.RelayCAFile != "" {
		t.Fatalf("DB unexpectedly overrode infra relay_ca_file: got %q", cfg.MobilePush.RelayCAFile)
	}

	// TOML overrides DB and locks runtime settings; Env overrides TOML.
	tomlBytes := []byte(`
[mobile_push]
enabled = true
contact_email = "toml@example.com"
relay_url = "https://127.0.0.1:8443/"
relay_ca_file = "/tmp/toml-ca.pem"
`)
	cfg, err = config.Resolve(config.Input{
		TOMLBytes: tomlBytes,
		DBSettings: map[string]string{
			config.MobilePushEnabledKey:      "false",
			config.MobilePushContactEmailKey: "db@example.com",
		},
		Env: map[string]string{
			"OUTPOST_MOBILE_PUSH_CONTACT_EMAIL": "env@example.com",
			"OUTPOST_MOBILE_PUSH_RELAY_URL":     "https://100.64.0.10:9443/",
			"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": "/tmp/env-ca.pem",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(env+toml+db): %v", err)
	}
	if !cfg.MobilePush.Enabled {
		t.Fatal("MobilePush.Enabled from TOML = false, want true")
	}
	if s, _ := cfg.Setting(config.MobilePushEnabledKey); s.Source != config.SourceTOML || !s.Locked {
		t.Fatalf("enabled setting = %+v, want SourceTOML locked", s)
	}
	if cfg.MobilePush.ContactEmail != "env@example.com" {
		t.Fatalf("ContactEmail = %q, want env@example.com", cfg.MobilePush.ContactEmail)
	}
	if cfg.MobilePush.RelayURL != "https://100.64.0.10:9443" {
		t.Fatalf("RelayURL = %q, want trailing slash trimmed", cfg.MobilePush.RelayURL)
	}
	if !cfg.MobilePush.UsingCustomRelay() {
		t.Fatal("UsingCustomRelay() = false for custom URL, want true")
	}
	if cfg.MobilePush.RelayCAFile != "/tmp/env-ca.pem" {
		t.Fatalf("RelayCAFile = %q, want /tmp/env-ca.pem", cfg.MobilePush.RelayCAFile)
	}
}

func TestMobilePushRelayURLValidation(t *testing.T) {
	t.Parallel()

	valid := []string{
		"https://push.outpost.tumbleweedlabs.com",
		"https://push.outpost.tumbleweedlabs.com/",
		"https://127.0.0.1:8443",
		"https://[::1]:8443",
		"https://localhost:9443",
		"https://relay.localhost:8443",
		"https://192.168.1.25:8443",
		"https://10.0.0.5:8443",
		"https://100.64.0.42:8443",
		"https://push-relay:8443",
		"https://relay.tailnet.ts.net/",
	}
	for _, raw := range valid {
		t.Run("valid/"+raw, func(t *testing.T) {
			t.Parallel()
			cfg, err := config.Resolve(config.Input{
				Env: map[string]string{"OUTPOST_MOBILE_PUSH_RELAY_URL": raw},
			})
			if err != nil {
				t.Fatalf("Resolve(%q) unexpected error: %v", raw, err)
			}
			if strings.HasSuffix(cfg.MobilePush.RelayURL, "/") {
				t.Fatalf("RelayURL %q retained trailing slash", cfg.MobilePush.RelayURL)
			}
		})
	}

	invalid := []string{
		"http://push.outpost.tumbleweedlabs.com",
		"http://127.0.0.1:8080",
		"https://user:pass@relay.example.com",
		"https://relay.example.com?foo=bar",
		"https://relay.example.com/prefix",
		"https://relay.example.com#frag",
		"https://",
		"not-a-url",
		"https://relay.example.com:0",
		"https://relay.example.com:99999",
		"https://relay.example.com\n",
	}
	for _, raw := range invalid {
		t.Run("invalid/"+raw, func(t *testing.T) {
			t.Parallel()
			if _, err := config.Resolve(config.Input{
				Env: map[string]string{"OUTPOST_MOBILE_PUSH_RELAY_URL": raw},
			}); err == nil {
				t.Fatalf("Resolve(%q) succeeded, want validation error", raw)
			}
		})
	}
}

func TestMobilePushContactEmailAndCAFileValidation(t *testing.T) {
	t.Parallel()

	// Valid optional email (blank or well-formed up to 254 chars).
	maxEmail := strings.Repeat("a", 60) + "@" + strings.Repeat("b", 60) + "." + strings.Repeat("c", 60) + "." + strings.Repeat("d", 60) + ".com"
	if len(maxEmail) > 254 {
		maxEmail = maxEmail[:250] + ".com"
	}
	for _, raw := range []string{"", "admin@example.com", "ops+push@sub.example.org", maxEmail} {
		if _, err := config.Resolve(config.Input{
			DBSettings: map[string]string{config.MobilePushContactEmailKey: raw},
		}); err != nil {
			t.Fatalf("Resolve(contact_email=%q) unexpected error: %v", raw, err)
		}
	}

	tooLong := strings.Repeat("a", 245) + "@example.com" // 257 chars > 254
	for _, bad := range []string{"not-an-email", "admin@localhost", "a b@example.com", "admin@example.com\n", tooLong} {
		if _, err := config.Resolve(config.Input{
			DBSettings: map[string]string{config.MobilePushContactEmailKey: bad},
		}); err == nil {
			t.Fatalf("Resolve(contact_email=%q) succeeded, want error", bad)
		}
	}

	if _, err := config.Resolve(config.Input{
		Env: map[string]string{"OUTPOST_MOBILE_PUSH_RELAY_CA_FILE": "/tmp/bad\x00ca.pem"},
	}); err == nil {
		t.Fatal("Resolve(relay_ca_file with NUL) succeeded, want error")
	}
}
