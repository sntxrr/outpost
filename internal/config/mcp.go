package config

import (
	"fmt"
	"strings"
	"unicode"
)

const (
	MCPEnabledKey       = "mcp.enabled"
	MCPAllowMailSendKey = "mcp.allow_mail_send"
	MCPMaxTierKey       = "mcp.max_tier"

	MCPTierNone   = "none"
	MCPTierRead   = "read"
	MCPTierWrite  = "write"
	MCPTierDelete = "delete"
	MCPTierSend   = "send"
)

// MCPSettings holds runtime operational configuration and operator policy locks
// for the built-in Model Context Protocol (MCP) server at /mcp.
type MCPSettings struct {
	Enabled       bool
	AllowMailSend bool
	MaxTier       string
}

// MCPFieldProvenance reports which configuration layer supplied a [mcp] setting
// and whether it is locked ("Managed by config") against live Admin UI edits.
type MCPFieldProvenance struct {
	Source          Source `json:"source"`
	Locked          bool   `json:"locked"`
	ManagedByConfig bool   `json:"managed_by_config"`
}

// MCPConfigProvenance reports per-field provenance and lock state for all [mcp]
// runtime settings.
type MCPConfigProvenance struct {
	Enabled       MCPFieldProvenance `json:"enabled"`
	AllowMailSend MCPFieldProvenance `json:"allow_mail_send"`
	MaxTier       MCPFieldProvenance `json:"max_tier"`
}

// AllowsTier reports whether tier ("read", "write", "delete", or "send") is
// permitted by MaxTier. An empty MaxTier imposes no tier cap.
func (s MCPSettings) AllowsTier(tier string) bool {
	targetRank, ok := mcpTierRank(strings.ToLower(strings.TrimSpace(tier)))
	if !ok || targetRank == 0 {
		return false
	}
	capVal := strings.ToLower(strings.TrimSpace(s.MaxTier))
	if capVal == "" {
		return true
	}
	capRank, ok := mcpTierRank(capVal)
	if !ok {
		return false
	}
	return targetRank <= capRank
}

// EffectiveAllowMailSend reports whether Mail: Send is allowed after applying
// both AllowMailSend and MaxTier.
func (s MCPSettings) EffectiveAllowMailSend() bool {
	return s.AllowMailSend && s.AllowsTier(MCPTierSend)
}

// MCPProvenance returns per-field provenance and Managed-by-config lock state
// for all [mcp] runtime settings.
func (c *Config) MCPProvenance() MCPConfigProvenance {
	field := func(key string) MCPFieldProvenance {
		s, ok := c.Setting(key)
		if !ok {
			return MCPFieldProvenance{Source: SourceDefault}
		}
		return MCPFieldProvenance{
			Source:          s.Source,
			Locked:          s.Locked,
			ManagedByConfig: s.Locked,
		}
	}
	return MCPConfigProvenance{
		Enabled:       field(MCPEnabledKey),
		AllowMailSend: field(MCPAllowMailSendKey),
		MaxTier:       field(MCPMaxTierKey),
	}
}

func mcpTierRank(tier string) (int, bool) {
	switch tier {
	case MCPTierNone:
		return 0, true
	case MCPTierRead:
		return 1, true
	case MCPTierWrite:
		return 2, true
	case MCPTierDelete:
		return 3, true
	case MCPTierSend:
		return 4, true
	default:
		return 0, false
	}
}

func mcpFields() []FieldSpec {
	return []FieldSpec{
		{
			Key:             MCPEnabledKey,
			EnvVar:          "OUTPOST_MCP_ENABLED",
			Type:            TypeBool,
			Default:         false,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Enable the built-in Model Context Protocol (MCP) server at /mcp Instance-wide. Disabled by default; setting false via environment or outpost.toml hides /mcp and rejects tokens without deleting stored connections.",
		},
		{
			Key:             MCPAllowMailSendKey,
			EnvVar:          "OUTPOST_MCP_ALLOW_MAIL_SEND",
			Type:            TypeBool,
			Default:         false,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Allow the Mail: Send permission tier (staging outbound emails into Mail Outbox for human approval) on the Instance MCP ceiling. Disabled by default; setting this via environment or outpost.toml locks Mail: Send as Managed by config.",
		},
		{
			Key:             MCPMaxTierKey,
			EnvVar:          "OUTPOST_MCP_MAX_TIER",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Optional cap on the highest MCP permission tier allowed on the Instance: empty (no cap), none, read, write, delete, or send. Setting this via environment or outpost.toml locks higher tiers off as Managed by config.",
		},
	}
}

func (s *MCPSettings) assign(key string, val any) bool {
	switch key {
	case MCPEnabledKey:
		s.Enabled = val.(bool)
	case MCPAllowMailSendKey:
		s.AllowMailSend = val.(bool)
	case MCPMaxTierKey:
		s.MaxTier = val.(string)
	default:
		return false
	}
	return true
}

func (s *MCPSettings) validate() error {
	if strings.ContainsFunc(s.MaxTier, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", MCPMaxTierKey)
	}
	s.MaxTier = strings.ToLower(strings.TrimSpace(s.MaxTier))
	if s.MaxTier == "" {
		return nil
	}
	if _, ok := mcpTierRank(s.MaxTier); !ok {
		return fmt.Errorf("config %s %q must be empty or one of none, read, write, delete, send", MCPMaxTierKey, s.MaxTier)
	}
	return nil
}
