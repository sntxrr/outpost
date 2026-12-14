package config

import (
	"encoding/json"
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

// MCPAppPermissions holds Read, Write, and Delete permissions for one App.
type MCPAppPermissions struct {
	Read   bool `json:"read"`
	Write  bool `json:"write"`
	Delete bool `json:"delete"`
}

// MCPMailPermissions holds Read, Write, Delete, and Send permissions for Email.
type MCPMailPermissions struct {
	Read   bool `json:"read"`
	Write  bool `json:"write"`
	Delete bool `json:"delete"`
	Send   bool `json:"send"`
}

// MCPPermissions is the 6-App × Tier permission matrix shared by the Instance
// Admin ceiling and per-connection/token grants.
type MCPPermissions struct {
	Mail     MCPMailPermissions `json:"mail"`
	Drive    MCPAppPermissions  `json:"drive"`
	Notes    MCPAppPermissions  `json:"notes"`
	Calendar MCPAppPermissions  `json:"calendar"`
	Contacts MCPAppPermissions  `json:"contacts"`
	Tasks    MCPAppPermissions  `json:"tasks"`
}

// ReadOnlyMCPPermissions returns an MCPPermissions matrix granting Read across
// all six Apps with Write, Delete, and Send disabled.
func ReadOnlyMCPPermissions() MCPPermissions {
	return MCPPermissions{
		Mail:     MCPMailPermissions{Read: true},
		Drive:    MCPAppPermissions{Read: true},
		Notes:    MCPAppPermissions{Read: true},
		Calendar: MCPAppPermissions{Read: true},
		Contacts: MCPAppPermissions{Read: true},
		Tasks:    MCPAppPermissions{Read: true},
	}
}

// IsAllZero reports whether every permission cell across all six Apps is false.
func (p MCPPermissions) IsAllZero() bool {
	return p == (MCPPermissions{})
}

// Allows reports whether the given (app, tier) cell is enabled.
func (p MCPPermissions) Allows(app, tier string) bool {
	a := strings.ToLower(strings.TrimSpace(app))
	t := strings.ToLower(strings.TrimSpace(tier))
	switch a {
	case "mail", "email":
		switch t {
		case MCPTierRead:
			return p.Mail.Read
		case MCPTierWrite:
			return p.Mail.Write
		case MCPTierDelete:
			return p.Mail.Delete
		case MCPTierSend:
			return p.Mail.Send
		}
	case "drive":
		return allowsMCPAppTier(p.Drive, t)
	case "notes":
		return allowsMCPAppTier(p.Notes, t)
	case "calendar":
		return allowsMCPAppTier(p.Calendar, t)
	case "contacts":
		return allowsMCPAppTier(p.Contacts, t)
	case "tasks":
		return allowsMCPAppTier(p.Tasks, t)
	}
	return false
}

func allowsMCPAppTier(a MCPAppPermissions, tier string) bool {
	switch tier {
	case MCPTierRead:
		return a.Read
	case MCPTierWrite:
		return a.Write
	case MCPTierDelete:
		return a.Delete
	default:
		return false
	}
}

// Intersect returns the element-wise intersection (p ∩ other) of two permission
// matrices, used to compute effective permissions (Admin ceiling ∩ connection).
func (p MCPPermissions) Intersect(other MCPPermissions) MCPPermissions {
	return MCPPermissions{
		Mail: MCPMailPermissions{
			Read:   p.Mail.Read && other.Mail.Read,
			Write:  p.Mail.Write && other.Mail.Write,
			Delete: p.Mail.Delete && other.Mail.Delete,
			Send:   p.Mail.Send && other.Mail.Send,
		},
		Drive: MCPAppPermissions{
			Read:   p.Drive.Read && other.Drive.Read,
			Write:  p.Drive.Write && other.Drive.Write,
			Delete: p.Drive.Delete && other.Drive.Delete,
		},
		Notes: MCPAppPermissions{
			Read:   p.Notes.Read && other.Notes.Read,
			Write:  p.Notes.Write && other.Notes.Write,
			Delete: p.Notes.Delete && other.Notes.Delete,
		},
		Calendar: MCPAppPermissions{
			Read:   p.Calendar.Read && other.Calendar.Read,
			Write:  p.Calendar.Write && other.Calendar.Write,
			Delete: p.Calendar.Delete && other.Calendar.Delete,
		},
		Contacts: MCPAppPermissions{
			Read:   p.Contacts.Read && other.Contacts.Read,
			Write:  p.Contacts.Write && other.Contacts.Write,
			Delete: p.Contacts.Delete && other.Contacts.Delete,
		},
		Tasks: MCPAppPermissions{
			Read:   p.Tasks.Read && other.Tasks.Read,
			Write:  p.Tasks.Write && other.Tasks.Write,
			Delete: p.Tasks.Delete && other.Tasks.Delete,
		},
	}
}

// HasMutedCells reports whether p has at least one granted cell that is
// currently disabled in adminCeiling.
func (p MCPPermissions) HasMutedCells(adminCeiling MCPPermissions) bool {
	return p != p.Intersect(adminCeiling)
}

// MergePreservingAdminMuted updates stored permissions with requested values
// for cells permitted by adminCeiling while preserving existing stored values
// for cells currently muted ("Disabled by Admin") in adminCeiling.
func (p MCPPermissions) MergePreservingAdminMuted(requested, adminCeiling MCPPermissions) MCPPermissions {
	mergeApp := func(cur, req, ceil MCPAppPermissions) MCPAppPermissions {
		out := cur
		if ceil.Read {
			out.Read = req.Read
		}
		if ceil.Write {
			out.Write = req.Write
		}
		if ceil.Delete {
			out.Delete = req.Delete
		}
		return out
	}
	out := MCPPermissions{
		Mail:     p.Mail,
		Drive:    mergeApp(p.Drive, requested.Drive, adminCeiling.Drive),
		Notes:    mergeApp(p.Notes, requested.Notes, adminCeiling.Notes),
		Calendar: mergeApp(p.Calendar, requested.Calendar, adminCeiling.Calendar),
		Contacts: mergeApp(p.Contacts, requested.Contacts, adminCeiling.Contacts),
		Tasks:    mergeApp(p.Tasks, requested.Tasks, adminCeiling.Tasks),
	}
	if adminCeiling.Mail.Read {
		out.Mail.Read = requested.Mail.Read
	}
	if adminCeiling.Mail.Write {
		out.Mail.Write = requested.Mail.Write
	}
	if adminCeiling.Mail.Delete {
		out.Mail.Delete = requested.Mail.Delete
	}
	if adminCeiling.Mail.Send {
		out.Mail.Send = requested.Mail.Send
	}
	return out
}

// ApplyConfig applies [mcp] allow_mail_send and [mcp] max_tier constraints to p
// and returns the effective Admin ceiling.
func (p MCPPermissions) ApplyConfig(mcpCfg MCPSettings, prov MCPConfigProvenance) MCPPermissions {
	out := p
	if prov.AllowMailSend.Locked {
		out.Mail.Send = mcpCfg.AllowMailSend
	}
	if !mcpCfg.AllowsTier(MCPTierRead) {
		out.Mail.Read = false
		out.Drive.Read = false
		out.Notes.Read = false
		out.Calendar.Read = false
		out.Contacts.Read = false
		out.Tasks.Read = false
	}
	if !mcpCfg.AllowsTier(MCPTierWrite) {
		out.Mail.Write = false
		out.Drive.Write = false
		out.Notes.Write = false
		out.Calendar.Write = false
		out.Contacts.Write = false
		out.Tasks.Write = false
	}
	if !mcpCfg.AllowsTier(MCPTierDelete) {
		out.Mail.Delete = false
		out.Drive.Delete = false
		out.Notes.Delete = false
		out.Calendar.Delete = false
		out.Contacts.Delete = false
		out.Tasks.Delete = false
	}
	if !mcpCfg.AllowsTier(MCPTierSend) {
		out.Mail.Send = false
	}
	return out
}

// ParseMCPPermissions decodes a JSON-encoded MCPPermissions value. Empty or
// whitespace-only input returns the all-zero matrix.
func ParseMCPPermissions(raw string) (MCPPermissions, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "{}" {
		return MCPPermissions{}, nil
	}
	var p MCPPermissions
	if err := json.Unmarshal([]byte(trimmed), &p); err != nil {
		return MCPPermissions{}, err
	}
	return p, nil
}

// MarshalMCPPermissions encodes p into canonical JSON for SQLite storage.
func MarshalMCPPermissions(p MCPPermissions) string {
	b, err := json.Marshal(p)
	if err != nil {
		return "{}"
	}
	return string(b)
}
