package config_test

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestPrecedenceEnvOverTOMLOverSQLiteOverDefault(t *testing.T) {
	t.Parallel()

	tomlPath := filepath.Join(t.TempDir(), "outpost.toml")
	tomlContent := `
[server]
listen_addr = "127.0.0.1:9000"
trusted_proxies = ["10.0.0.0/8"]

[instance]
name = "TOML Instance"
`
	if err := os.WriteFile(tomlPath, []byte(tomlContent), 0o600); err != nil {
		t.Fatalf("write toml: %v", err)
	}

	// 1. Default only
	cfgDefault, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("Resolve(default) error = %v", err)
	}
	if cfgDefault.InstanceName != "Outpost" {
		t.Fatalf("default InstanceName = %q, want Outpost", cfgDefault.InstanceName)
	}
	if s, ok := cfgDefault.Setting("instance.name"); !ok || s.Source != config.SourceDefault || s.Locked {
		t.Fatalf("default instance.name setting = %+v, want source=default locked=false", s)
	}

	// 2. SQLite overrides default and stays unlocked
	cfgDB, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			"instance.name":      "SQLite Instance",
			"server.listen_addr": "0.0.0.0:9999", // infra key must NOT be overridable from DB
		},
	})
	if err != nil {
		t.Fatalf("Resolve(db) error = %v", err)
	}
	if cfgDB.InstanceName != "SQLite Instance" {
		t.Fatalf("db InstanceName = %q, want SQLite Instance", cfgDB.InstanceName)
	}
	if cfgDB.ListenAddr != ":8080" {
		t.Fatalf("infra listen_addr should ignore DB override, got %q", cfgDB.ListenAddr)
	}
	if s, _ := cfgDB.Setting("instance.name"); s.Source != config.SourceDB || s.Locked {
		t.Fatalf("db instance.name setting = %+v, want source=db locked=false", s)
	}

	// 3. TOML overrides SQLite and locks operational setting
	cfgTOML, err := config.Resolve(config.Input{
		TOMLPath: tomlPath,
		DBSettings: map[string]string{
			"instance.name": "SQLite Instance",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(toml) error = %v", err)
	}
	if cfgTOML.InstanceName != "TOML Instance" {
		t.Fatalf("toml InstanceName = %q, want TOML Instance", cfgTOML.InstanceName)
	}
	if cfgTOML.ListenAddr != "127.0.0.1:9000" {
		t.Fatalf("toml ListenAddr = %q, want 127.0.0.1:9000", cfgTOML.ListenAddr)
	}
	if s, _ := cfgTOML.Setting("instance.name"); s.Source != config.SourceTOML || !s.Locked {
		t.Fatalf("toml instance.name setting = %+v, want source=toml locked=true", s)
	}

	// 4. Env overrides TOML and SQLite and locks operational setting
	cfgEnv, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_INSTANCE_NAME":   "Env Instance",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32, ::1",
		},
		TOMLPath: tomlPath,
		DBSettings: map[string]string{
			"instance.name": "SQLite Instance",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(env) error = %v", err)
	}
	if cfgEnv.InstanceName != "Env Instance" {
		t.Fatalf("env InstanceName = %q, want Env Instance", cfgEnv.InstanceName)
	}
	if s, _ := cfgEnv.Setting("instance.name"); s.Source != config.SourceEnv || !s.Locked {
		t.Fatalf("env instance.name setting = %+v, want source=env locked=true", s)
	}
	if got := len(cfgEnv.TrustedProxyPrefixes()); got != 2 {
		t.Fatalf("TrustedProxyPrefixes len = %d, want 2", got)
	}
}

func TestPublicURLSchemeHelpers(t *testing.T) {
	t.Parallel()

	cases := []struct {
		url             string
		wantHTTPS       bool
		wantLoopHTTP    bool
		wantNonLoopHTTP bool
	}{
		{url: "https://outpost.example.com", wantHTTPS: true, wantLoopHTTP: false, wantNonLoopHTTP: false},
		{url: "http://localhost:8080", wantHTTPS: false, wantLoopHTTP: true, wantNonLoopHTTP: false},
		{url: "http://127.0.0.1:8080", wantHTTPS: false, wantLoopHTTP: true, wantNonLoopHTTP: false},
		{url: "http://[::1]:8080", wantHTTPS: false, wantLoopHTTP: true, wantNonLoopHTTP: false},
		{url: "http://app.localhost:8080", wantHTTPS: false, wantLoopHTTP: true, wantNonLoopHTTP: false},
		{url: "http://192.168.1.50:8080", wantHTTPS: false, wantLoopHTTP: false, wantNonLoopHTTP: true},
		{url: "http://outpost.lan:8080", wantHTTPS: false, wantLoopHTTP: false, wantNonLoopHTTP: true},
	}

	for _, tc := range cases {
		cfg, err := config.Resolve(config.Input{
			Env: map[string]string{"OUTPOST_PUBLIC_URL": tc.url},
		})
		if err != nil {
			t.Fatalf("Resolve(%q) error = %v", tc.url, err)
		}
		if cfg.IsHTTPS() != tc.wantHTTPS {
			t.Fatalf("%q: IsHTTPS() = %v, want %v", tc.url, cfg.IsHTTPS(), tc.wantHTTPS)
		}
		if cfg.IsLoopbackHTTP() != tc.wantLoopHTTP {
			t.Fatalf("%q: IsLoopbackHTTP() = %v, want %v", tc.url, cfg.IsLoopbackHTTP(), tc.wantLoopHTTP)
		}
		if cfg.IsNonLoopbackHTTP() != tc.wantNonLoopHTTP {
			t.Fatalf("%q: IsNonLoopbackHTTP() = %v, want %v", tc.url, cfg.IsNonLoopbackHTTP(), tc.wantNonLoopHTTP)
		}
	}
}

func TestPublicURLInvalidRefusesToStart(t *testing.T) {
	t.Parallel()

	badURLs := []string{
		"ftp://example.com",
		"https://",
		"http://",
		"http://:8080",
		"example.com",
		"http://[::1",
		"https://example.com:notaport",
	}
	for _, raw := range badURLs {
		_, err := config.Resolve(config.Input{
			Env: map[string]string{"OUTPOST_PUBLIC_URL": raw},
		})
		if err == nil {
			t.Fatalf("Resolve(OUTPOST_PUBLIC_URL=%q) succeeded, want error", raw)
		}
		if !strings.Contains(err.Error(), "OUTPOST_PUBLIC_URL") {
			t.Fatalf("Resolve(OUTPOST_PUBLIC_URL=%q) error %q does not name OUTPOST_PUBLIC_URL", raw, err.Error())
		}
	}
}

func TestHTTPSEnforcementConfig(t *testing.T) {
	t.Parallel()

	// Default is warn, infra-only and locked.
	defCfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("Resolve(default): %v", err)
	}
	if defCfg.HTTPSEnforcement != config.HTTPSEnforcementWarn || defCfg.HTTPSEnforced() || defCfg.InLimitedHTTPState() {
		t.Fatalf("default enforcement = %q (enforced=%v limited=%v), want warn/false/false",
			defCfg.HTTPSEnforcement, defCfg.HTTPSEnforced(), defCfg.InLimitedHTTPState())
	}
	setting, ok := defCfg.Setting(config.HTTPSEnforcementKey)
	if !ok || setting.Scope != config.ScopeInfra || !setting.Locked || !setting.RestartRequired {
		t.Fatalf("security.https_enforcement metadata = %+v, want infra/locked/restart", setting)
	}

	// DB override is ignored and runtime patch is rejected with ErrSettingLocked.
	dbCfg, err := config.Resolve(config.Input{
		DBSettings: map[string]string{config.HTTPSEnforcementKey: "enforce"},
	})
	if err != nil {
		t.Fatalf("Resolve(db): %v", err)
	}
	if dbCfg.HTTPSEnforced() {
		t.Fatal("infra security.https_enforcement must ignore DB overrides")
	}
	if _, err := dbCfg.WithOperationalSettings(map[string]string{config.HTTPSEnforcementKey: "enforce"}); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("WithOperationalSettings(https_enforcement) = %v, want ErrSettingLocked", err)
	}

	// TOML [security] https_enforcement = "enforce" is accepted, and env overrides TOML.
	tomlCfg, err := config.Resolve(config.Input{
		TOMLBytes: []byte("[security]\nhttps_enforcement = \" ENFORCE \"\n"),
		Env:       map[string]string{"OUTPOST_PUBLIC_URL": "http://outpost.lan:8080"},
	})
	if err != nil {
		t.Fatalf("Resolve(toml enforce): %v", err)
	}
	if tomlCfg.HTTPSEnforcement != config.HTTPSEnforcementEnforce || !tomlCfg.HTTPSEnforced() || !tomlCfg.InLimitedHTTPState() {
		t.Fatalf("toml enforce = %q (enforced=%v limited=%v), want enforce/true/true",
			tomlCfg.HTTPSEnforcement, tomlCfg.HTTPSEnforced(), tomlCfg.InLimitedHTTPState())
	}
	envCfg, err := config.Resolve(config.Input{
		TOMLBytes: []byte("[security]\nhttps_enforcement = \"enforce\"\n"),
		Env:       map[string]string{"OUTPOST_HTTPS_ENFORCEMENT": "WARN"},
	})
	if err != nil {
		t.Fatalf("Resolve(env warn over toml): %v", err)
	}
	if envCfg.HTTPSEnforced() {
		t.Fatal("env OUTPOST_HTTPS_ENFORCEMENT=WARN should override TOML enforce")
	}

	// Unknown value fails with a clear error naming OUTPOST_HTTPS_ENFORCEMENT.
	if _, err := config.Resolve(config.Input{
		Env: map[string]string{"OUTPOST_HTTPS_ENFORCEMENT": "strict"},
	}); err == nil || !strings.Contains(err.Error(), "OUTPOST_HTTPS_ENFORCEMENT") {
		t.Fatalf("Resolve(invalid OUTPOST_HTTPS_ENFORCEMENT) err = %v, want error naming OUTPOST_HTTPS_ENFORCEMENT", err)
	}
}

func TestValidationRejectsBadInputs(t *testing.T) {
	t.Parallel()

	badInputs := []config.Input{
		{Env: map[string]string{"OUTPOST_PUBLIC_URL": "ftp://example.com"}},
		{Env: map[string]string{"OUTPOST_TRUSTED_PROXIES": "not-an-ip"}},
		{Env: map[string]string{"OUTPOST_TLS_CERT_FILE": "/tmp/cert.pem"}}, // missing key
		{Env: map[string]string{"OUTPOST_LOG_LEVEL": "verbose"}},
		{Env: map[string]string{"OUTPOST_LOG_FORMAT": "yaml"}},
		{Env: map[string]string{"OUTPOST_SYNC_CHANGE_LOG_RETENTION_DAYS": "0"}},
		{Env: map[string]string{"OUTPOST_AUTH_LOGIN_MODE": "saml"}},
		{Env: map[string]string{"OUTPOST_AUTH_REGISTRATION_MODE": "public"}},
		{Env: map[string]string{"OUTPOST_AUTH_SESSION_IDLE_DAYS": "0"}},
		{Env: map[string]string{"OUTPOST_AUTH_SESSION_IDLE_DAYS": "40", "OUTPOST_AUTH_SESSION_MAX_DAYS": "30"}},
		{Env: map[string]string{"OUTPOST_BOOTSTRAP_ADMIN_EMAIL": "admin@example.com"}}, // missing password
		{TOMLBytes: []byte("[unknown]\nfoo = 1\n")},
	}

	for i, in := range badInputs {
		if _, err := config.Resolve(in); err == nil {
			t.Fatalf("case %d: expected validation error, got nil", i)
		}
	}
}

func TestExternalLookupsEnabledPrecedenceAndRuntimeLock(t *testing.T) {
	t.Parallel()

	defCfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("Resolve(default): %v", err)
	}
	if !defCfg.ExternalLookupsEnabled {
		t.Fatal("default ExternalLookupsEnabled = false, want true")
	}
	setting, ok := defCfg.Setting(config.ExternalLookupsEnabledKey)
	if !ok || setting.Scope != config.ScopeRuntime || setting.Source != config.SourceDefault || setting.Locked || setting.RestartRequired {
		t.Fatalf("default %s metadata = %+v, want runtime/default/unlocked/no-restart", config.ExternalLookupsEnabledKey, setting)
	}

	dbCfg, err := config.Resolve(config.Input{
		DBSettings: map[string]string{config.ExternalLookupsEnabledKey: "false"},
	})
	if err != nil {
		t.Fatalf("Resolve(db): %v", err)
	}
	if dbCfg.ExternalLookupsEnabled {
		t.Fatal("db ExternalLookupsEnabled = true, want false")
	}
	if s, _ := dbCfg.Setting(config.ExternalLookupsEnabledKey); s.Source != config.SourceDB || s.Locked {
		t.Fatalf("db setting = %+v, want source=db locked=false", s)
	}

	updated, err := dbCfg.WithOperationalSettings(map[string]string{config.ExternalLookupsEnabledKey: "true"})
	if err != nil {
		t.Fatalf("WithOperationalSettings(true): %v", err)
	}
	if !updated.ExternalLookupsEnabled {
		t.Fatal("updated ExternalLookupsEnabled = false, want true")
	}

	tomlCfg, err := config.Resolve(config.Input{
		TOMLBytes:  []byte("[external_lookups]\nenabled = false\n"),
		DBSettings: map[string]string{config.ExternalLookupsEnabledKey: "true"},
	})
	if err != nil {
		t.Fatalf("Resolve(toml): %v", err)
	}
	if tomlCfg.ExternalLookupsEnabled {
		t.Fatal("toml ExternalLookupsEnabled = true, want false")
	}
	if s, _ := tomlCfg.Setting(config.ExternalLookupsEnabledKey); s.Source != config.SourceTOML || !s.Locked {
		t.Fatalf("toml setting = %+v, want source=toml locked=true", s)
	}

	envCfg, err := config.Resolve(config.Input{
		Env:        map[string]string{"OUTPOST_EXTERNAL_LOOKUPS_ENABLED": "true"},
		TOMLBytes:  []byte("[external_lookups]\nenabled = false\n"),
		DBSettings: map[string]string{config.ExternalLookupsEnabledKey: "false"},
	})
	if err != nil {
		t.Fatalf("Resolve(env): %v", err)
	}
	if !envCfg.ExternalLookupsEnabled {
		t.Fatal("env ExternalLookupsEnabled = false, want true")
	}
	if s, _ := envCfg.Setting(config.ExternalLookupsEnabledKey); s.Source != config.SourceEnv || !s.Locked {
		t.Fatalf("env setting = %+v, want source=env locked=true", s)
	}
	if _, err := envCfg.WithOperationalSettings(map[string]string{config.ExternalLookupsEnabledKey: "false"}); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("WithOperationalSettings(locked) = %v, want ErrSettingLocked", err)
	}
}
