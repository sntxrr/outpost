package config_test

import (
	"errors"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestMCPDefaultsAndProvenance(t *testing.T) {
	t.Parallel()

	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("Resolve() error = %v", err)
	}
	if cfg.MCP.Enabled {
		t.Fatal("MCP.Enabled default = true, want false")
	}
	if cfg.MCP.AllowMailSend {
		t.Fatal("MCP.AllowMailSend default = true, want false")
	}
	if cfg.MCP.MaxTier != "" {
		t.Fatalf("MCP.MaxTier default = %q, want empty", cfg.MCP.MaxTier)
	}

	prov := cfg.MCPProvenance()
	for name, field := range map[string]config.MCPFieldProvenance{
		"enabled":         prov.Enabled,
		"allow_mail_send": prov.AllowMailSend,
		"max_tier":        prov.MaxTier,
	} {
		if field.Source != config.SourceDefault || field.Locked || field.ManagedByConfig {
			t.Errorf("default provenance[%s] = %+v, want default unlocked", name, field)
		}
	}
}

func TestMCPPrecedenceAndPerFieldLocks(t *testing.T) {
	t.Parallel()

	// DB overrides default and stays unlocked.
	cfgDB, err := config.Resolve(config.Input{
		DBSettings: map[string]string{
			config.MCPEnabledKey:       "true",
			config.MCPAllowMailSendKey: "true",
			config.MCPMaxTierKey:       "write",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(DB) error = %v", err)
	}
	if !cfgDB.MCP.Enabled || !cfgDB.MCP.AllowMailSend || cfgDB.MCP.MaxTier != config.MCPTierWrite {
		t.Fatalf("DB values = %+v", cfgDB.MCP)
	}
	provDB := cfgDB.MCPProvenance()
	if provDB.Enabled.Source != config.SourceDB || provDB.Enabled.Locked ||
		provDB.AllowMailSend.Source != config.SourceDB || provDB.AllowMailSend.Locked ||
		provDB.MaxTier.Source != config.SourceDB || provDB.MaxTier.Locked {
		t.Fatalf("DB provenance = %+v, want SourceDB and unlocked", provDB)
	}

	// TOML overrides DB and locks only the fields declared in TOML.
	cfgTOML, err := config.Resolve(config.Input{
		TOMLBytes: []byte(`
[mcp]
enabled = false
max_tier = " READ "
`),
		DBSettings: map[string]string{
			config.MCPEnabledKey:       "true",
			config.MCPAllowMailSendKey: "true",
			config.MCPMaxTierKey:       "delete",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(TOML+DB) error = %v", err)
	}
	if cfgTOML.MCP.Enabled || !cfgTOML.MCP.AllowMailSend || cfgTOML.MCP.MaxTier != config.MCPTierRead {
		t.Fatalf("TOML+DB values = %+v", cfgTOML.MCP)
	}
	provTOML := cfgTOML.MCPProvenance()
	if provTOML.Enabled.Source != config.SourceTOML || !provTOML.Enabled.Locked || !provTOML.Enabled.ManagedByConfig {
		t.Fatalf("TOML enabled provenance = %+v, want locked toml", provTOML.Enabled)
	}
	if provTOML.AllowMailSend.Source != config.SourceDB || provTOML.AllowMailSend.Locked || provTOML.AllowMailSend.ManagedByConfig {
		t.Fatalf("DB allow_mail_send provenance = %+v, want unlocked db", provTOML.AllowMailSend)
	}
	if provTOML.MaxTier.Source != config.SourceTOML || !provTOML.MaxTier.Locked || !provTOML.MaxTier.ManagedByConfig {
		t.Fatalf("TOML max_tier provenance = %+v, want locked toml", provTOML.MaxTier)
	}

	// Operational patch cannot mutate TOML-locked fields, but can mutate unlocked DB fields.
	if _, err := cfgTOML.WithOperationalSettings(map[string]string{config.MCPEnabledKey: "true"}); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("WithOperationalSettings(locked enabled) = %v, want ErrSettingLocked", err)
	}
	if _, err := cfgTOML.WithOperationalSettings(map[string]string{config.MCPMaxTierKey: "write"}); !errors.Is(err, config.ErrSettingLocked) {
		t.Fatalf("WithOperationalSettings(locked max_tier) = %v, want ErrSettingLocked", err)
	}
	patched, err := cfgTOML.WithOperationalSettings(map[string]string{config.MCPAllowMailSendKey: "false"})
	if err != nil {
		t.Fatalf("WithOperationalSettings(unlocked allow_mail_send) error = %v", err)
	}
	if patched.MCP.AllowMailSend {
		t.Fatal("expected allow_mail_send to update to false")
	}

	// Env overrides TOML and DB, locking each env-provided field.
	cfgEnv, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_MCP_ENABLED":         "true",
			"OUTPOST_MCP_ALLOW_MAIL_SEND": "false",
			"OUTPOST_MCP_MAX_TIER":        "WRITE",
		},
		TOMLBytes: []byte(`
[mcp]
enabled = false
allow_mail_send = true
max_tier = "read"
`),
		DBSettings: map[string]string{
			config.MCPEnabledKey:       "false",
			config.MCPAllowMailSendKey: "true",
			config.MCPMaxTierKey:       "delete",
		},
	})
	if err != nil {
		t.Fatalf("Resolve(Env+TOML+DB) error = %v", err)
	}
	if !cfgEnv.MCP.Enabled || cfgEnv.MCP.AllowMailSend || cfgEnv.MCP.MaxTier != config.MCPTierWrite {
		t.Fatalf("Env+TOML+DB values = %+v", cfgEnv.MCP)
	}
	provEnv := cfgEnv.MCPProvenance()
	for name, field := range map[string]config.MCPFieldProvenance{
		"enabled":         provEnv.Enabled,
		"allow_mail_send": provEnv.AllowMailSend,
		"max_tier":        provEnv.MaxTier,
	} {
		if field.Source != config.SourceEnv || !field.Locked || !field.ManagedByConfig {
			t.Errorf("env provenance[%s] = %+v, want locked env", name, field)
		}
	}

	// EffectiveSettings exposes normalized lowercase max_tier.
	found := false
	for _, s := range cfgEnv.EffectiveSettings() {
		if s.Key == config.MCPMaxTierKey {
			found = true
			if s.Value != config.MCPTierWrite {
				t.Errorf("EffectiveSettings()[%s] = %#v, want %q", config.MCPMaxTierKey, s.Value, config.MCPTierWrite)
			}
		}
	}
	if !found {
		t.Fatalf("EffectiveSettings() missing %s", config.MCPMaxTierKey)
	}
}

func TestMCPMaxTierValidationAndAllowsTier(t *testing.T) {
	t.Parallel()

	for _, bad := range []string{"admin", "full", "read\nwrite", "rw"} {
		if _, err := config.Resolve(config.Input{
			Env: map[string]string{"OUTPOST_MCP_MAX_TIER": bad},
		}); err == nil {
			t.Errorf("Resolve(max_tier=%q) succeeded, want validation error", bad)
		}
	}

	cases := []struct {
		maxTier string
		read    bool
		write   bool
		del     bool
		send    bool
	}{
		{"", true, true, true, true},
		{config.MCPTierNone, false, false, false, false},
		{config.MCPTierRead, true, false, false, false},
		{config.MCPTierWrite, true, true, false, false},
		{config.MCPTierDelete, true, true, true, false},
		{config.MCPTierSend, true, true, true, true},
	}
	for _, tc := range cases {
		s := config.MCPSettings{AllowMailSend: true, MaxTier: tc.maxTier}
		if got := s.AllowsTier(config.MCPTierRead); got != tc.read {
			t.Errorf("maxTier=%q AllowsTier(read) = %v, want %v", tc.maxTier, got, tc.read)
		}
		if got := s.AllowsTier(config.MCPTierWrite); got != tc.write {
			t.Errorf("maxTier=%q AllowsTier(write) = %v, want %v", tc.maxTier, got, tc.write)
		}
		if got := s.AllowsTier(config.MCPTierDelete); got != tc.del {
			t.Errorf("maxTier=%q AllowsTier(delete) = %v, want %v", tc.maxTier, got, tc.del)
		}
		if got := s.AllowsTier(config.MCPTierSend); got != tc.send {
			t.Errorf("maxTier=%q AllowsTier(send) = %v, want %v", tc.maxTier, got, tc.send)
		}
		if got := s.EffectiveAllowMailSend(); got != tc.send {
			t.Errorf("maxTier=%q EffectiveAllowMailSend() = %v, want %v", tc.maxTier, got, tc.send)
		}
		if s.AllowsTier("unknown") || s.AllowsTier(config.MCPTierNone) {
			t.Errorf("maxTier=%q AllowsTier(invalid/none) should be false", tc.maxTier)
		}
	}
}
