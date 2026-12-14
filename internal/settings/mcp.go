package settings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// Operational instance_settings keys for Admin-managed MCP policy beyond
	// the config-lockable [mcp] keys (mcp.enabled, mcp.allow_mail_send, mcp.max_tier).
	MCPAccessTokensEnabledKey   = "mcp.access_tokens_enabled"
	MCPCeilingKey               = "mcp.ceiling"
	MCPCIMDModeKey              = "mcp.cimd_mode"
	MCPDCRModeKey               = "mcp.dcr_mode"
	MCPCIMDAllowlistKey         = "mcp.cimd_allowlist"
	MCPRedirectHostAllowlistKey = "mcp.redirect_host_allowlist"

	maxMCPAllowlistEntries = 100

	mcpHTTPSProxyWarningMessage = "OUTPOST_PUBLIC_URL uses https:// without direct TLS or OUTPOST_TRUSTED_PROXIES configured. Configure OUTPOST_TRUSTED_PROXIES (and forward X-Forwarded-Proto: https) or direct TLS so /mcp and MCP OAuth token requests are not rejected."
)

// MCPRegistrationMode controls how CIMD or DCR client onboarding operates on an
// Instance. v1 intentionally omits open registration mode.
type MCPRegistrationMode string

const (
	MCPRegistrationOff         MCPRegistrationMode = "off"
	MCPRegistrationAllowlisted MCPRegistrationMode = "allowlisted"
)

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
		case config.MCPTierRead:
			return p.Mail.Read
		case config.MCPTierWrite:
			return p.Mail.Write
		case config.MCPTierDelete:
			return p.Mail.Delete
		case config.MCPTierSend:
			return p.Mail.Send
		}
	case "drive":
		return allowsAppTier(p.Drive, t)
	case "notes":
		return allowsAppTier(p.Notes, t)
	case "calendar":
		return allowsAppTier(p.Calendar, t)
	case "contacts":
		return allowsAppTier(p.Contacts, t)
	case "tasks":
		return allowsAppTier(p.Tasks, t)
	}
	return false
}

func allowsAppTier(a MCPAppPermissions, tier string) bool {
	switch tier {
	case config.MCPTierRead:
		return a.Read
	case config.MCPTierWrite:
		return a.Write
	case config.MCPTierDelete:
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

// ApplyConfig applies [mcp] allow_mail_send and [mcp] max_tier constraints to p
// and returns the effective Admin ceiling.
func (p MCPPermissions) ApplyConfig(mcpCfg config.MCPSettings, prov config.MCPConfigProvenance) MCPPermissions {
	out := p
	if prov.AllowMailSend.Locked {
		out.Mail.Send = mcpCfg.AllowMailSend
	}
	if !mcpCfg.AllowsTier(config.MCPTierRead) {
		out.Mail.Read = false
		out.Drive.Read = false
		out.Notes.Read = false
		out.Calendar.Read = false
		out.Contacts.Read = false
		out.Tasks.Read = false
	}
	if !mcpCfg.AllowsTier(config.MCPTierWrite) {
		out.Mail.Write = false
		out.Drive.Write = false
		out.Notes.Write = false
		out.Calendar.Write = false
		out.Contacts.Write = false
		out.Tasks.Write = false
	}
	if !mcpCfg.AllowsTier(config.MCPTierDelete) {
		out.Mail.Delete = false
		out.Drive.Delete = false
		out.Notes.Delete = false
		out.Calendar.Delete = false
		out.Contacts.Delete = false
		out.Tasks.Delete = false
	}
	if !mcpCfg.AllowsTier(config.MCPTierSend) {
		out.Mail.Send = false
	}
	return out
}

func (p MCPPermissions) hasRead() bool {
	return p.Mail.Read || p.Drive.Read || p.Notes.Read || p.Calendar.Read || p.Contacts.Read || p.Tasks.Read
}

func (p MCPPermissions) hasWrite() bool {
	return p.Mail.Write || p.Drive.Write || p.Notes.Write || p.Calendar.Write || p.Contacts.Write || p.Tasks.Write
}

func (p MCPPermissions) hasDelete() bool {
	return p.Mail.Delete || p.Drive.Delete || p.Notes.Delete || p.Calendar.Delete || p.Contacts.Delete || p.Tasks.Delete
}

func (p MCPPermissions) exceedsMaxTier(maxTier string) bool {
	s := config.MCPSettings{AllowMailSend: true, MaxTier: maxTier}
	if p.hasRead() && !s.AllowsTier(config.MCPTierRead) {
		return true
	}
	if p.hasWrite() && !s.AllowsTier(config.MCPTierWrite) {
		return true
	}
	if p.hasDelete() && !s.AllowsTier(config.MCPTierDelete) {
		return true
	}
	if p.Mail.Send && !s.AllowsTier(config.MCPTierSend) {
		return true
	}
	return false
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

// MCPActiveCounts reports live Instance-wide MCP usage counts shown in Admin
// turn-off/purge confirmation dialogs and CLI previews.
type MCPActiveCounts struct {
	ActiveConnections  int64 `json:"active_connections" doc:"Active OAuth MCP Connections across all Users on the Instance."`
	ActiveAccessTokens int64 `json:"active_access_tokens" doc:"Active MCP Access Tokens across all Users on the Instance."`
	EnabledUsers       int64 `json:"enabled_users" doc:"Users who currently have MCP enabled on their Workspace."`
	AffectedUsers      int64 `json:"affected_users" doc:"Distinct Users with MCP enabled or at least one active MCP Connection or MCP Access Token."`
}

// MCPPurgeSummary reports the records hard-deleted by an explicit Instance MCP
// disable or purge operation.
type MCPPurgeSummary struct {
	RevokedConnections      int64 `json:"revoked_connections" doc:"Number of MCP Connections revoked and deleted."`
	RevokedAccessTokens     int64 `json:"revoked_access_tokens" doc:"Number of MCP Access Tokens revoked and deleted."`
	AffectedUsers           int64 `json:"affected_users" doc:"Number of distinct Users affected by the teardown."`
	PendingApprovalsCleared int64 `json:"pending_approvals_cleared" doc:"Number of pending MCP OAuth consent approvals deleted."`
	PendingCodesCleared     int64 `json:"pending_codes_cleared" doc:"Number of unexchanged MCP OAuth authorization codes deleted."`
}

// MCPRuntimePolicy is the resolved live Instance MCP policy read by /mcp, OAuth
// onboarding, and AuthKindMCP transactional permission checks.
type MCPRuntimePolicy struct {
	Enabled                  bool
	AccessTokensEnabled      bool
	Ceiling                  MCPPermissions
	CIMDMode                 MCPRegistrationMode
	DCRMode                  MCPRegistrationMode
	CIMDAllowlist            []string
	RedirectHostAllowlist    []string
	LoopbackRedirectsAllowed bool
}

// MCPAdminResource is the full Admin API view of Instance MCP settings,
// effective 6-App × Tier ceiling, CIMD/DCR modes and allowlists, config locks,
// live counts, and HTTPS/trusted-proxy diagnostics.
type MCPAdminResource struct {
	Enabled                      bool                       `json:"enabled" doc:"Effective Instance-wide MCP enabled state."`
	DBEnabled                    bool                       `json:"db_enabled" doc:"Whether SQLite currently stores mcp.enabled=true (differs from enabled when overridden by OUTPOST_MCP_ENABLED or outpost.toml)."`
	AccessTokensEnabled          bool                       `json:"access_tokens_enabled" doc:"Whether static MCP Access Tokens (op_mcp_...) are permitted while MCP is on (default true)."`
	Ceiling                      MCPPermissions             `json:"ceiling" doc:"Effective Instance-wide 6-App x Tier permission ceiling after applying [mcp] allow_mail_send and [mcp] max_tier locks."`
	CeilingEmpty                 bool                       `json:"ceiling_empty" doc:"True when every App and tier in the effective ceiling is off."`
	MaxTier                      string                     `json:"max_tier" doc:"Effective [mcp] max_tier cap (empty for no cap, or none, read, write, delete, send)."`
	CIMDMode                     MCPRegistrationMode        `json:"cimd_mode" enum:"off,allowlisted" doc:"Client ID Metadata Documents onboarding mode (default allowlisted)."`
	DCRMode                      MCPRegistrationMode        `json:"dcr_mode" enum:"off,allowlisted" doc:"Dynamic Client Registration onboarding mode (default off)."`
	CIMDAllowlist                []string                   `json:"cimd_allowlist" doc:"Editable CIMD metadata allowlist (normalized HTTPS origins or exact metadata URLs)."`
	RedirectHostAllowlist        []string                   `json:"redirect_host_allowlist" doc:"Editable Allowed web apps HTTPS redirect-host allowlist."`
	DefaultCIMDAllowlist         []string                   `json:"default_cimd_allowlist" doc:"Seeded default CIMD metadata allowlist used by restore defaults."`
	DefaultRedirectHostAllowlist []string                   `json:"default_redirect_host_allowlist" doc:"Seeded default Allowed web apps redirect-host allowlist used by restore defaults."`
	LoopbackRedirectsAllowed     bool                       `json:"loopback_redirects_allowed" doc:"True when CIMD or DCR is enabled; loopback redirects (127.0.0.1, [::1], localhost) are allowed automatically."`
	Provenance                   config.MCPConfigProvenance `json:"provenance" doc:"Per-field configuration provenance and Managed-by-config lock state for [mcp] settings."`
	ManagedFields                []string                   `json:"managed_fields" doc:"Field names currently locked by OUTPOST_MCP_* environment variables or outpost.toml."`
	Counts                       MCPActiveCounts            `json:"counts" doc:"Live active MCP Connection, MCP Access Token, and affected User counts."`
	HTTPSProxyWarning            bool                       `json:"https_proxy_warning" doc:"True when OUTPOST_PUBLIC_URL uses https:// without direct TLS or configured OUTPOST_TRUSTED_PROXIES."`
	HTTPSProxyWarningMessage     string                     `json:"https_proxy_warning_message,omitempty" doc:"Plain-English reverse-proxy HTTPS diagnostic message when https_proxy_warning is true."`
}

// MCPAdminPatch is the partial update payload for PATCH /api/v1/admin/ai/mcp.
type MCPAdminPatch struct {
	Enabled                             *bool                `json:"enabled,omitempty" doc:"Turn Instance MCP on or off. Turning off requires confirm_disable=true (or POST /api/v1/admin/ai/mcp/disable)."`
	ConfirmDisable                      bool                 `json:"confirm_disable,omitempty" doc:"Must be true when setting enabled=false to confirm hard-deleting all MCP credentials and pending approvals/codes."`
	AccessTokensEnabled                 *bool                `json:"access_tokens_enabled,omitempty" doc:"Enable or disable static MCP Access Tokens. Turning off requires confirm_disable_access_tokens=true (or POST /api/v1/admin/ai/mcp/access-tokens/disable)."`
	ConfirmDisableAccessTokens          bool                 `json:"confirm_disable_access_tokens,omitempty" doc:"Must be true when setting access_tokens_enabled=false to confirm revoking all active MCP Access Tokens."`
	Ceiling                             *MCPPermissions      `json:"ceiling,omitempty" doc:"Updated 6-App x Tier Instance permission ceiling."`
	MaxTier                             *string              `json:"max_tier,omitempty" maxLength:"16" doc:"Optional Instance max_tier cap (empty string clears cap, or none, read, write, delete, send)."`
	CIMDMode                            *MCPRegistrationMode `json:"cimd_mode,omitempty" enum:"off,allowlisted" doc:"CIMD onboarding mode (off or allowlisted)."`
	DCRMode                             *MCPRegistrationMode `json:"dcr_mode,omitempty" enum:"off,allowlisted" doc:"DCR onboarding mode (off or allowlisted)."`
	CIMDAllowlist                       *[]string            `json:"cimd_allowlist,omitempty" doc:"Replacement CIMD metadata allowlist (normalized HTTPS hosts/origins or exact metadata URLs)."`
	RedirectHostAllowlist               *[]string            `json:"redirect_host_allowlist,omitempty" doc:"Replacement Allowed web apps HTTPS redirect-host allowlist."`
	RestoreDefaultCIMDAllowlist         bool                 `json:"restore_default_cimd_allowlist,omitempty" doc:"Restore the CIMD metadata allowlist to Outpost's seeded defaults."`
	RestoreDefaultRedirectHostAllowlist bool                 `json:"restore_default_redirect_host_allowlist,omitempty" doc:"Restore the Allowed web apps redirect-host allowlist to Outpost's seeded defaults."`
}

// MCPConfirmRequest is the confirmation payload for destructive Admin MCP
// disable/purge actions.
type MCPConfirmRequest struct {
	Confirm bool `json:"confirm,omitempty" doc:"Must be true to execute the destructive revocation and deletion. Omit or pass false to inspect live counts."`
}

// MCPDisableResponse is returned by POST /api/v1/admin/ai/mcp/disable and
// POST /api/v1/admin/ai/mcp/purge after confirmation.
type MCPDisableResponse struct {
	Settings MCPAdminResource `json:"settings" doc:"Updated Admin MCP settings after disable/purge."`
	Purged   MCPPurgeSummary  `json:"purged" doc:"Counts of MCP credentials and pending OAuth state hard-deleted by this operation."`
}

// MCPDisableAccessTokensResponse is returned by
// POST /api/v1/admin/ai/mcp/access-tokens/disable after confirmation.
type MCPDisableAccessTokensResponse struct {
	Settings            MCPAdminResource `json:"settings" doc:"Updated Admin MCP settings with access_tokens_enabled=false."`
	RevokedAccessTokens int64            `json:"revoked_access_tokens" doc:"Number of MCP Access Tokens revoked and deleted."`
}

// MCPDisableConfirmationError is returned when turning Instance MCP off without
// explicit confirmation. It carries live counts for the confirmation dialog.
type MCPDisableConfirmationError struct {
	Counts MCPActiveCounts
}

func (e *MCPDisableConfirmationError) Error() string {
	return fmt.Sprintf(
		"turning MCP off permanently revokes %d MCP Connection(s) and %d MCP Access Token(s) affecting %d User(s); confirm to proceed",
		e.Counts.ActiveConnections,
		e.Counts.ActiveAccessTokens,
		e.Counts.AffectedUsers,
	)
}

// MCPPurgeConfirmationError is returned when invoking MCP purge without
// explicit confirmation. It carries live counts for the confirmation dialog.
type MCPPurgeConfirmationError struct {
	Counts MCPActiveCounts
}

func (e *MCPPurgeConfirmationError) Error() string {
	return fmt.Sprintf(
		"purging MCP permanently revokes %d MCP Connection(s) and %d MCP Access Token(s) affecting %d User(s); confirm to proceed",
		e.Counts.ActiveConnections,
		e.Counts.ActiveAccessTokens,
		e.Counts.AffectedUsers,
	)
}

// MCPAccessTokensDisableConfirmationError is returned when turning off MCP
// Access Tokens without explicit confirmation.
type MCPAccessTokensDisableConfirmationError struct {
	ActiveAccessTokens int64
	AffectedUsers      int64
}

func (e *MCPAccessTokensDisableConfirmationError) Error() string {
	return fmt.Sprintf(
		"turning off MCP Access Tokens permanently revokes %d active MCP Access Token(s); confirm to proceed",
		e.ActiveAccessTokens,
	)
}

// MCPNeedsHTTPSProxyWarning reports whether OUTPOST_PUBLIC_URL uses https://
// without direct TLS or configured OUTPOST_TRUSTED_PROXIES, which causes /mcp
// and MCP OAuth token exchanges to reject requests behind a reverse proxy.
func MCPNeedsHTTPSProxyWarning(cfg *config.Config) bool {
	if cfg == nil || !cfg.IsHTTPS() {
		return false
	}
	hasDirectTLS := strings.TrimSpace(cfg.TLSCertFile) != "" && strings.TrimSpace(cfg.TLSKeyFile) != ""
	hasTrustedProxies := len(cfg.TrustedProxies) > 0
	return !hasDirectTLS && !hasTrustedProxies
}

type storedMCPSettings struct {
	dbEnabled                bool
	dbAllowMailSend          bool
	dbAllowMailSendSet       bool
	dbMaxTier                string
	dbMaxTierSet             bool
	accessTokensEnabled      bool
	ceiling                  MCPPermissions
	ceilingSet               bool
	cimdMode                 MCPRegistrationMode
	dcrMode                  MCPRegistrationMode
	cimdAllowlist            []string
	cimdAllowlistSet         bool
	redirectHostAllowlist    []string
	redirectHostAllowlistSet bool
}

func loadStoredMCPSettings(ctx context.Context, q *sqlcgen.Queries) (storedMCPSettings, error) {
	rows, err := q.ListSettings(ctx)
	if err != nil {
		return storedMCPSettings{}, err
	}
	kv := make(map[string]string, len(rows))
	for _, r := range rows {
		kv[r.Key] = r.Value
	}
	return parseStoredMCPSettings(kv), nil
}

func parseStoredMCPSettings(kv map[string]string) storedMCPSettings {
	st := storedMCPSettings{
		accessTokensEnabled:   true,
		cimdMode:              MCPRegistrationAllowlisted,
		dcrMode:               MCPRegistrationOff,
		cimdAllowlist:         outbound.DefaultCIMDMetadataAllowlist(),
		redirectHostAllowlist: outbound.DefaultRedirectHostAllowlist(),
	}

	if v, ok := kv[config.MCPEnabledKey]; ok {
		st.dbEnabled = strings.EqualFold(strings.TrimSpace(v), "true")
	}
	if v, ok := kv[config.MCPAllowMailSendKey]; ok {
		st.dbAllowMailSendSet = true
		st.dbAllowMailSend = strings.EqualFold(strings.TrimSpace(v), "true")
	}
	if v, ok := kv[config.MCPMaxTierKey]; ok {
		st.dbMaxTierSet = true
		st.dbMaxTier = strings.ToLower(strings.TrimSpace(v))
	}
	if v, ok := kv[MCPAccessTokensEnabledKey]; ok {
		st.accessTokensEnabled = strings.EqualFold(strings.TrimSpace(v), "true")
	}
	if raw, ok := kv[MCPCeilingKey]; ok {
		if parsed, err := ParseMCPPermissions(raw); err == nil {
			st.ceiling = parsed
			st.ceilingSet = true
		}
	}
	if raw, ok := kv[MCPCIMDModeKey]; ok {
		if m, valid := normalizeMCPRegistrationMode(MCPRegistrationMode(raw)); valid {
			st.cimdMode = m
		}
	}
	if raw, ok := kv[MCPDCRModeKey]; ok {
		if m, valid := normalizeMCPRegistrationMode(MCPRegistrationMode(raw)); valid {
			st.dcrMode = m
		}
	}
	if raw, ok := kv[MCPCIMDAllowlistKey]; ok {
		var list []string
		if err := json.Unmarshal([]byte(raw), &list); err == nil {
			if list == nil {
				list = []string{}
			}
			st.cimdAllowlist = list
			st.cimdAllowlistSet = true
		}
	}
	if raw, ok := kv[MCPRedirectHostAllowlistKey]; ok {
		var list []string
		if err := json.Unmarshal([]byte(raw), &list); err == nil {
			if list == nil {
				list = []string{}
			}
			st.redirectHostAllowlist = list
			st.redirectHostAllowlistSet = true
		}
	}
	return st
}

// ResolveMCPRuntimePolicy computes the effective live Instance MCP policy from
// cfg and SQLite instance_settings inside the caller's read or write transaction.
func ResolveMCPRuntimePolicy(ctx context.Context, q *sqlcgen.Queries, cfg *config.Config) (MCPRuntimePolicy, error) {
	stored, err := loadStoredMCPSettings(ctx, q)
	if err != nil {
		return MCPRuntimePolicy{}, err
	}
	var mcpCfg config.MCPSettings
	var prov config.MCPConfigProvenance
	if cfg != nil {
		mcpCfg = cfg.MCP
		prov = cfg.MCPProvenance()
	}
	ceiling := stored.ceiling.ApplyConfig(mcpCfg, prov)
	return MCPRuntimePolicy{
		Enabled:                  mcpCfg.Enabled,
		AccessTokensEnabled:      stored.accessTokensEnabled,
		Ceiling:                  ceiling,
		CIMDMode:                 stored.cimdMode,
		DCRMode:                  stored.dcrMode,
		CIMDAllowlist:            slices.Clone(stored.cimdAllowlist),
		RedirectHostAllowlist:    slices.Clone(stored.redirectHostAllowlist),
		LoopbackRedirectsAllowed: stored.cimdMode != MCPRegistrationOff || stored.dcrMode != MCPRegistrationOff,
	}, nil
}

func readMCPActiveCounts(ctx context.Context, q *sqlcgen.Queries) (MCPActiveCounts, error) {
	conns, err := q.CountAllMCPConnections(ctx)
	if err != nil {
		return MCPActiveCounts{}, err
	}
	tokens, err := q.CountAllMCPAccessTokens(ctx)
	if err != nil {
		return MCPActiveCounts{}, err
	}
	enabledUsers, err := q.CountMCPEnabledUsers(ctx)
	if err != nil {
		return MCPActiveCounts{}, err
	}
	affectedUsers, err := q.CountMCPAffectedUsers(ctx)
	if err != nil {
		return MCPActiveCounts{}, err
	}
	return MCPActiveCounts{
		ActiveConnections:  conns,
		ActiveAccessTokens: tokens,
		EnabledUsers:       enabledUsers,
		AffectedUsers:      affectedUsers,
	}, nil
}

func buildMCPAdminResource(cfg *config.Config, stored storedMCPSettings, counts MCPActiveCounts) MCPAdminResource {
	var mcpCfg config.MCPSettings
	var prov config.MCPConfigProvenance
	if cfg != nil {
		mcpCfg = cfg.MCP
		prov = cfg.MCPProvenance()
	}
	managed := []string{}
	if prov.Enabled.Locked {
		managed = append(managed, "enabled")
	}
	if prov.AllowMailSend.Locked {
		managed = append(managed, "allow_mail_send")
	}
	if prov.MaxTier.Locked {
		managed = append(managed, "max_tier")
	}

	effectiveCeiling := stored.ceiling.ApplyConfig(mcpCfg, prov)
	warn := MCPNeedsHTTPSProxyWarning(cfg)
	warnMsg := ""
	if warn {
		warnMsg = mcpHTTPSProxyWarningMessage
	}

	cimdList := slices.Clone(stored.cimdAllowlist)
	if cimdList == nil {
		cimdList = []string{}
	}
	redirectList := slices.Clone(stored.redirectHostAllowlist)
	if redirectList == nil {
		redirectList = []string{}
	}

	return MCPAdminResource{
		Enabled:                      mcpCfg.Enabled,
		DBEnabled:                    stored.dbEnabled,
		AccessTokensEnabled:          stored.accessTokensEnabled,
		Ceiling:                      effectiveCeiling,
		CeilingEmpty:                 effectiveCeiling.IsAllZero(),
		MaxTier:                      mcpCfg.MaxTier,
		CIMDMode:                     stored.cimdMode,
		DCRMode:                      stored.dcrMode,
		CIMDAllowlist:                cimdList,
		RedirectHostAllowlist:        redirectList,
		DefaultCIMDAllowlist:         outbound.DefaultCIMDMetadataAllowlist(),
		DefaultRedirectHostAllowlist: outbound.DefaultRedirectHostAllowlist(),
		LoopbackRedirectsAllowed:     stored.cimdMode != MCPRegistrationOff || stored.dcrMode != MCPRegistrationOff,
		Provenance:                   prov,
		ManagedFields:                managed,
		Counts:                       counts,
		HTTPSProxyWarning:            warn,
		HTTPSProxyWarningMessage:     warnMsg,
	}
}

// GetAdminMCP returns the Instance-level Admin MCP configuration, effective
// permission ceiling, allowlists, config provenance, live counts, and HTTPS
// reverse-proxy warning state.
func (s *Service) GetAdminMCP(ctx context.Context) (MCPAdminResource, error) {
	cfg := s.cfgFn()
	var res MCPAdminResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		stored, err := loadStoredMCPSettings(ctx, q)
		if err != nil {
			return err
		}
		counts, err := readMCPActiveCounts(ctx, q)
		if err != nil {
			return err
		}
		res = buildMCPAdminResource(cfg, stored, counts)
		return nil
	})
	if err != nil {
		return MCPAdminResource{}, err
	}
	return res, nil
}

// UpdateAdminMCP validates, persists, and atomically applies Instance-level
// Admin MCP settings under WithOperationalSettingsLock, enforcing [mcp] config
// locks (returning config.ErrSettingLocked -> 409 managed_by_config) and
// writing audit_logs entries. Requires Admin role and fresh Step-up.
func (s *Service) UpdateAdminMCP(ctx context.Context, p *authctx.Principal, patch MCPAdminPatch, clientIP string) (MCPAdminResource, error) {
	if s.applyConfig == nil {
		return MCPAdminResource{}, errors.New("settings: runtime configuration updates are unavailable")
	}

	// Pre-validate syntax before taking the operational settings lock.
	normCIMDMode, normDCRMode, normMaxTier, normCIMDAllowlist, normRedirectAllowlist, err := validateMCPAdminPatchSyntax(patch)
	if err != nil {
		return MCPAdminResource{}, err
	}

	var result MCPAdminResource
	err = s.WithOperationalSettingsLock(func() error {
		var resolved *config.Config
		var configChanged bool
		txErr := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
			if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
				return err
			}

			current := s.cfgFn()
			prov := current.MCPProvenance()
			stored, err := loadStoredMCPSettings(ctx, q)
			if err != nil {
				return err
			}

			// Enforce [mcp] config locks.
			if patch.Enabled != nil && prov.Enabled.Locked {
				return fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MCPEnabledKey)
			}
			if patch.MaxTier != nil && prov.MaxTier.Locked {
				return fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MCPMaxTierKey)
			}

			nextMaxTier := current.MCP.MaxTier
			if patch.MaxTier != nil {
				nextMaxTier = normMaxTier
			}

			if patch.Ceiling != nil {
				if prov.AllowMailSend.Locked {
					lockedMailSend := current.MCP.AllowMailSend && (config.MCPSettings{AllowMailSend: true, MaxTier: nextMaxTier}).AllowsTier(config.MCPTierSend)
					if patch.Ceiling.Mail.Send != lockedMailSend {
						return fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MCPAllowMailSendKey)
					}
				}
				if patch.Ceiling.exceedsMaxTier(nextMaxTier) {
					if prov.MaxTier.Locked {
						return fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MCPMaxTierKey)
					}
					return fmt.Errorf("%w: ceiling exceeds max_tier %q", ErrValidation, nextMaxTier)
				}
			}

			now := db.FormatTime(s.clock.Now())
			configChanges := make(map[string]string, 3)

			// Handle explicit turn-off via PATCH.
			if patch.Enabled != nil && !*patch.Enabled {
				counts, err := readMCPActiveCounts(ctx, q)
				if err != nil {
					return err
				}
				turningOff := current.MCP.Enabled || stored.dbEnabled || counts.ActiveConnections > 0 || counts.ActiveAccessTokens > 0 || counts.EnabledUsers > 0
				if turningOff && !patch.ConfirmDisable {
					return &MCPDisableConfirmationError{Counts: counts}
				}
				if turningOff {
					summary, err := purgeMCPStateTx(ctx, tx, q, now, true, !prov.AllowMailSend.Locked)
					if err != nil {
						return err
					}
					configChanges[config.MCPEnabledKey] = "false"
					if !prov.AllowMailSend.Locked {
						configChanges[config.MCPAllowMailSendKey] = "false"
					}
					resolved, err = current.WithOperationalSettings(configChanges)
					if err != nil {
						return err
					}
					configChanged = true
					if err := insertAuditLog(ctx, q, now, auditEntry{
						WorkspaceID: p.WorkspaceID,
						ActorType:   "user",
						ActorID:     p.UserID,
						Action:      "admin.mcp_disabled",
						TargetType:  "instance",
						ClientIP:    clientIP,
						Metadata: map[string]any{
							"source":                    "admin_ui",
							"revoked_connections":       summary.RevokedConnections,
							"revoked_access_tokens":     summary.RevokedAccessTokens,
							"affected_users":            summary.AffectedUsers,
							"pending_approvals_cleared": summary.PendingApprovalsCleared,
							"pending_codes_cleared":     summary.PendingCodesCleared,
						},
					}); err != nil {
						return err
					}
					stored, err = loadStoredMCPSettings(ctx, q)
					if err != nil {
						return err
					}
					afterCounts, err := readMCPActiveCounts(ctx, q)
					if err != nil {
						return err
					}
					result = buildMCPAdminResource(resolved, stored, afterCounts)
					return nil
				}
				// Already off with nothing to purge: pure no-op.
				resolved = current
				result = buildMCPAdminResource(resolved, stored, counts)
				return nil
			}

			var (
				auditEnabled            bool
				auditPermissionsUpdated bool
				auditSettingsUpdated    bool
				revokedAccessTokens     int64
				changedSettingsFields   []string
			)

			// Handle MCP Access Tokens toggle turn-off confirmation & revocation.
			if patch.AccessTokensEnabled != nil && !*patch.AccessTokensEnabled && stored.accessTokensEnabled {
				activeTokens, tokenUsers, err := readMCPAccessTokenCountsTx(ctx, tx, q)
				if err != nil {
					return err
				}
				if !patch.ConfirmDisableAccessTokens {
					return &MCPAccessTokensDisableConfirmationError{
						ActiveAccessTokens: activeTokens,
						AffectedUsers:      tokenUsers,
					}
				}
				revoked, err := q.DeleteAllMCPAccessTokens(ctx)
				if err != nil {
					return err
				}
				revokedAccessTokens = revoked
				if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
					Key:       MCPAccessTokensEnabledKey,
					Value:     "false",
					UpdatedAt: now,
				}); err != nil {
					return err
				}
				stored.accessTokensEnabled = false
				auditSettingsUpdated = true
				changedSettingsFields = append(changedSettingsFields, "access_tokens_enabled")
			} else if patch.AccessTokensEnabled != nil && *patch.AccessTokensEnabled && !stored.accessTokensEnabled {
				if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
					Key:       MCPAccessTokensEnabledKey,
					Value:     "true",
					UpdatedAt: now,
				}); err != nil {
					return err
				}
				stored.accessTokensEnabled = true
				auditSettingsUpdated = true
				changedSettingsFields = append(changedSettingsFields, "access_tokens_enabled")
			}

			// Handle turning MCP ON (fresh or re-enabled).
			if patch.Enabled != nil && *patch.Enabled && !current.MCP.Enabled {
				configChanges[config.MCPEnabledKey] = "true"
				auditEnabled = true
				// Ensure fresh enables persist an explicit all-zero ceiling without
				// silently wiping a ceiling the Admin saved before turning MCP on.
				if patch.Ceiling == nil && !stored.ceilingSet {
					zero := MCPPermissions{}
					if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
						Key:       MCPCeilingKey,
						Value:     MarshalMCPPermissions(zero),
						UpdatedAt: now,
					}); err != nil {
						return err
					}
					stored.ceiling = zero
					stored.ceilingSet = true
					if !prov.AllowMailSend.Locked {
						configChanges[config.MCPAllowMailSendKey] = "false"
					}
				}
			}

			// Handle max_tier update when unlocked.
			if patch.MaxTier != nil && normMaxTier != current.MCP.MaxTier {
				configChanges[config.MCPMaxTierKey] = normMaxTier
				auditPermissionsUpdated = true
			}

			// Handle ceiling matrix update.
			if patch.Ceiling != nil {
				prevEffective := stored.ceiling.ApplyConfig(current.MCP, prov)
				nextCeiling := *patch.Ceiling
				if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
					Key:       MCPCeilingKey,
					Value:     MarshalMCPPermissions(nextCeiling),
					UpdatedAt: now,
				}); err != nil {
					return err
				}
				stored.ceiling = nextCeiling
				if !prov.AllowMailSend.Locked {
					configChanges[config.MCPAllowMailSendKey] = strconv.FormatBool(nextCeiling.Mail.Send)
				}
				nextMCPCfg := current.MCP
				nextMCPCfg.MaxTier = nextMaxTier
				if !prov.AllowMailSend.Locked {
					nextMCPCfg.AllowMailSend = nextCeiling.Mail.Send
				}
				if nextCeiling.ApplyConfig(nextMCPCfg, prov) != prevEffective {
					auditPermissionsUpdated = true
				}
			}

			// Handle CIMD / DCR modes.
			if patch.CIMDMode != nil && normCIMDMode != stored.cimdMode {
				if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
					Key:       MCPCIMDModeKey,
					Value:     string(normCIMDMode),
					UpdatedAt: now,
				}); err != nil {
					return err
				}
				stored.cimdMode = normCIMDMode
				auditSettingsUpdated = true
				changedSettingsFields = append(changedSettingsFields, "cimd_mode")
			}
			if patch.DCRMode != nil && normDCRMode != stored.dcrMode {
				if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
					Key:       MCPDCRModeKey,
					Value:     string(normDCRMode),
					UpdatedAt: now,
				}); err != nil {
					return err
				}
				stored.dcrMode = normDCRMode
				auditSettingsUpdated = true
				changedSettingsFields = append(changedSettingsFields, "dcr_mode")
			}

			// Handle CIMD metadata allowlist and restore defaults.
			if patch.RestoreDefaultCIMDAllowlist {
				defaults := outbound.DefaultCIMDMetadataAllowlist()
				if err := q.DeleteSetting(ctx, MCPCIMDAllowlistKey); err != nil {
					return err
				}
				if !slices.Equal(stored.cimdAllowlist, defaults) || stored.cimdAllowlistSet {
					auditSettingsUpdated = true
					changedSettingsFields = append(changedSettingsFields, "cimd_allowlist")
				}
				stored.cimdAllowlist = defaults
				stored.cimdAllowlistSet = false
			} else if patch.CIMDAllowlist != nil {
				if !slices.Equal(stored.cimdAllowlist, normCIMDAllowlist) || !stored.cimdAllowlistSet {
					encoded, err := json.Marshal(normCIMDAllowlist)
					if err != nil {
						return err
					}
					if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
						Key:       MCPCIMDAllowlistKey,
						Value:     string(encoded),
						UpdatedAt: now,
					}); err != nil {
						return err
					}
					stored.cimdAllowlist = normCIMDAllowlist
					stored.cimdAllowlistSet = true
					auditSettingsUpdated = true
					changedSettingsFields = append(changedSettingsFields, "cimd_allowlist")
				}
			}

			// Handle Allowed web apps redirect-host allowlist and restore defaults.
			if patch.RestoreDefaultRedirectHostAllowlist {
				defaults := outbound.DefaultRedirectHostAllowlist()
				if err := q.DeleteSetting(ctx, MCPRedirectHostAllowlistKey); err != nil {
					return err
				}
				if !slices.Equal(stored.redirectHostAllowlist, defaults) || stored.redirectHostAllowlistSet {
					auditSettingsUpdated = true
					changedSettingsFields = append(changedSettingsFields, "redirect_host_allowlist")
				}
				stored.redirectHostAllowlist = defaults
				stored.redirectHostAllowlistSet = false
			} else if patch.RedirectHostAllowlist != nil {
				if !slices.Equal(stored.redirectHostAllowlist, normRedirectAllowlist) || !stored.redirectHostAllowlistSet {
					encoded, err := json.Marshal(normRedirectAllowlist)
					if err != nil {
						return err
					}
					if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
						Key:       MCPRedirectHostAllowlistKey,
						Value:     string(encoded),
						UpdatedAt: now,
					}); err != nil {
						return err
					}
					stored.redirectHostAllowlist = normRedirectAllowlist
					stored.redirectHostAllowlistSet = true
					auditSettingsUpdated = true
					changedSettingsFields = append(changedSettingsFields, "redirect_host_allowlist")
				}
			}

			// Persist config-managed keys through WithOperationalSettings for
			// second-line validation and lock checks.
			resolved = current
			if len(configChanges) > 0 {
				resolved, err = current.WithOperationalSettings(configChanges)
				if err != nil {
					if errors.Is(err, config.ErrSettingLocked) {
						return err
					}
					return fmt.Errorf("%w: %v", ErrValidation, err)
				}
				for key, value := range configChanges {
					if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
						Key:       key,
						Value:     value,
						UpdatedAt: now,
					}); err != nil {
						return err
					}
				}
				if v, ok := configChanges[config.MCPEnabledKey]; ok {
					stored.dbEnabled = v == "true"
				}
				configChanged = true
			}

			// Emit privacy-safe audit entries inside the same transaction.
			if auditEnabled {
				if err := insertAuditLog(ctx, q, now, auditEntry{
					WorkspaceID: p.WorkspaceID,
					ActorType:   "user",
					ActorID:     p.UserID,
					Action:      "admin.mcp_enabled",
					TargetType:  "instance",
					ClientIP:    clientIP,
					Metadata: map[string]any{
						"enabled": true,
					},
				}); err != nil {
					return err
				}
			}
			if auditPermissionsUpdated {
				effective := stored.ceiling.ApplyConfig(resolved.MCP, resolved.MCPProvenance())
				if err := insertAuditLog(ctx, q, now, auditEntry{
					WorkspaceID: p.WorkspaceID,
					ActorType:   "user",
					ActorID:     p.UserID,
					Action:      "admin.mcp_permissions_updated",
					TargetType:  "instance",
					ClientIP:    clientIP,
					Metadata: map[string]any{
						"ceiling_empty": effective.IsAllZero(),
						"mail_send":     effective.Mail.Send,
						"max_tier":      resolved.MCP.MaxTier,
					},
				}); err != nil {
					return err
				}
			}
			if auditSettingsUpdated {
				meta := map[string]any{
					"fields":                        changedSettingsFields,
					"access_tokens_enabled":         stored.accessTokensEnabled,
					"cimd_mode":                     string(stored.cimdMode),
					"dcr_mode":                      string(stored.dcrMode),
					"cimd_allowlist_count":          len(stored.cimdAllowlist),
					"redirect_host_allowlist_count": len(stored.redirectHostAllowlist),
				}
				if revokedAccessTokens > 0 || (patch.AccessTokensEnabled != nil && !*patch.AccessTokensEnabled) {
					meta["revoked_access_tokens"] = revokedAccessTokens
				}
				if err := insertAuditLog(ctx, q, now, auditEntry{
					WorkspaceID: p.WorkspaceID,
					ActorType:   "user",
					ActorID:     p.UserID,
					Action:      "admin.mcp_settings_updated",
					TargetType:  "instance",
					ClientIP:    clientIP,
					Metadata:    meta,
				}); err != nil {
					return err
				}
			}

			counts, err := readMCPActiveCounts(ctx, q)
			if err != nil {
				return err
			}
			result = buildMCPAdminResource(resolved, stored, counts)
			return nil
		})
		if txErr != nil {
			return txErr
		}
		if configChanged && resolved != nil {
			s.applyConfig(resolved)
		}
		return nil
	})
	if err != nil {
		return MCPAdminResource{}, err
	}
	return result, nil
}

// DisableAdminMCP explicitly turns Instance MCP off and hard-deletes all MCP
// credentials and pending approvals/codes (while preserving pending_approval
// Mail Outbox rows) after explicit confirmation. Returns config.ErrSettingLocked
// when [mcp] enabled is locked by env or outpost.toml.
func (s *Service) DisableAdminMCP(ctx context.Context, p *authctx.Principal, confirm bool, clientIP string) (MCPDisableResponse, error) {
	if s.applyConfig == nil {
		return MCPDisableResponse{}, errors.New("settings: runtime configuration updates are unavailable")
	}

	var resp MCPDisableResponse
	err := s.WithOperationalSettingsLock(func() error {
		var resolved *config.Config
		var configChanged bool
		txErr := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
			if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
				return err
			}
			current := s.cfgFn()
			prov := current.MCPProvenance()
			if prov.Enabled.Locked {
				return fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MCPEnabledKey)
			}
			counts, err := readMCPActiveCounts(ctx, q)
			if err != nil {
				return err
			}
			if !confirm {
				return &MCPDisableConfirmationError{Counts: counts}
			}

			now := db.FormatTime(s.clock.Now())
			summary, err := purgeMCPStateTx(ctx, tx, q, now, true, !prov.AllowMailSend.Locked)
			if err != nil {
				return err
			}
			configChanges := map[string]string{
				config.MCPEnabledKey: "false",
			}
			if !prov.AllowMailSend.Locked {
				configChanges[config.MCPAllowMailSendKey] = "false"
			}
			resolved, err = current.WithOperationalSettings(configChanges)
			if err != nil {
				return err
			}
			configChanged = true

			if err := insertAuditLog(ctx, q, now, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      "admin.mcp_disabled",
				TargetType:  "instance",
				ClientIP:    clientIP,
				Metadata: map[string]any{
					"source":                    "admin_ui",
					"revoked_connections":       summary.RevokedConnections,
					"revoked_access_tokens":     summary.RevokedAccessTokens,
					"affected_users":            summary.AffectedUsers,
					"pending_approvals_cleared": summary.PendingApprovalsCleared,
					"pending_codes_cleared":     summary.PendingCodesCleared,
				},
			}); err != nil {
				return err
			}

			stored, err := loadStoredMCPSettings(ctx, q)
			if err != nil {
				return err
			}
			afterCounts, err := readMCPActiveCounts(ctx, q)
			if err != nil {
				return err
			}
			resp = MCPDisableResponse{
				Settings: buildMCPAdminResource(resolved, stored, afterCounts),
				Purged:   summary,
			}
			return nil
		})
		if txErr != nil {
			return txErr
		}
		if configChanged && resolved != nil {
			s.applyConfig(resolved)
		}
		return nil
	})
	if err != nil {
		return MCPDisableResponse{}, err
	}
	return resp, nil
}

// PurgeAdminMCP explicitly hard-deletes all MCP credentials, pending
// approvals/codes, and User opt-ins on the Instance while preserving
// pending_approval Mail Outbox rows. Unlike DisableAdminMCP, PurgeAdminMCP is
// also permitted when OUTPOST_MCP_ENABLED=false is locked by config so an Admin
// can explicitly tear down hidden credentials after non-destructive config
// hiding. It still refuses with config.ErrSettingLocked when [mcp] enabled is
// locked to true.
func (s *Service) PurgeAdminMCP(ctx context.Context, p *authctx.Principal, confirm bool, clientIP string) (MCPDisableResponse, error) {
	if s.applyConfig == nil {
		return MCPDisableResponse{}, errors.New("settings: runtime configuration updates are unavailable")
	}

	var resp MCPDisableResponse
	err := s.WithOperationalSettingsLock(func() error {
		var resolved *config.Config
		var configChanged bool
		txErr := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
			if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
				return err
			}
			current := s.cfgFn()
			prov := current.MCPProvenance()
			if prov.Enabled.Locked && current.MCP.Enabled {
				return fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MCPEnabledKey)
			}
			counts, err := readMCPActiveCounts(ctx, q)
			if err != nil {
				return err
			}
			if !confirm {
				return &MCPPurgeConfirmationError{Counts: counts}
			}

			now := db.FormatTime(s.clock.Now())
			summary, err := purgeMCPStateTx(ctx, tx, q, now, true, !prov.AllowMailSend.Locked)
			if err != nil {
				return err
			}

			configChanges := make(map[string]string, 2)
			if !prov.Enabled.Locked {
				configChanges[config.MCPEnabledKey] = "false"
			}
			if !prov.AllowMailSend.Locked {
				configChanges[config.MCPAllowMailSendKey] = "false"
			}
			resolved = current
			if len(configChanges) > 0 {
				resolved, err = current.WithOperationalSettings(configChanges)
				if err != nil {
					return err
				}
				configChanged = true
			}

			if err := insertAuditLog(ctx, q, now, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      "admin.mcp_disabled",
				TargetType:  "instance",
				ClientIP:    clientIP,
				Metadata: map[string]any{
					"source":                    "admin_purge",
					"revoked_connections":       summary.RevokedConnections,
					"revoked_access_tokens":     summary.RevokedAccessTokens,
					"affected_users":            summary.AffectedUsers,
					"pending_approvals_cleared": summary.PendingApprovalsCleared,
					"pending_codes_cleared":     summary.PendingCodesCleared,
				},
			}); err != nil {
				return err
			}

			stored, err := loadStoredMCPSettings(ctx, q)
			if err != nil {
				return err
			}
			afterCounts, err := readMCPActiveCounts(ctx, q)
			if err != nil {
				return err
			}
			resp = MCPDisableResponse{
				Settings: buildMCPAdminResource(resolved, stored, afterCounts),
				Purged:   summary,
			}
			return nil
		})
		if txErr != nil {
			return txErr
		}
		if configChanged && resolved != nil {
			s.applyConfig(resolved)
		}
		return nil
	})
	if err != nil {
		return MCPDisableResponse{}, err
	}
	return resp, nil
}

// DisableAdminMCPAccessTokens turns off the top-level MCP Access Tokens toggle
// and revokes all active MCP Access Tokens on the Instance upon confirmation,
// preserving already-queued pending_approval Mail Outbox rows and writing an
// admin.mcp_settings_updated audit entry.
func (s *Service) DisableAdminMCPAccessTokens(ctx context.Context, p *authctx.Principal, confirm bool, clientIP string) (MCPDisableAccessTokensResponse, error) {
	var resp MCPDisableAccessTokensResponse
	err := s.WithOperationalSettingsLock(func() error {
		return s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
			if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
				return err
			}
			activeTokens, tokenUsers, err := readMCPAccessTokenCountsTx(ctx, tx, q)
			if err != nil {
				return err
			}
			if !confirm {
				return &MCPAccessTokensDisableConfirmationError{
					ActiveAccessTokens: activeTokens,
					AffectedUsers:      tokenUsers,
				}
			}

			now := db.FormatTime(s.clock.Now())
			revoked, err := q.DeleteAllMCPAccessTokens(ctx)
			if err != nil {
				return err
			}
			if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
				Key:       MCPAccessTokensEnabledKey,
				Value:     "false",
				UpdatedAt: now,
			}); err != nil {
				return err
			}

			stored, err := loadStoredMCPSettings(ctx, q)
			if err != nil {
				return err
			}
			if err := insertAuditLog(ctx, q, now, auditEntry{
				WorkspaceID: p.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Action:      "admin.mcp_settings_updated",
				TargetType:  "instance",
				ClientIP:    clientIP,
				Metadata: map[string]any{
					"fields":                        []string{"access_tokens_enabled"},
					"access_tokens_enabled":         false,
					"revoked_access_tokens":         revoked,
					"cimd_mode":                     string(stored.cimdMode),
					"dcr_mode":                      string(stored.dcrMode),
					"cimd_allowlist_count":          len(stored.cimdAllowlist),
					"redirect_host_allowlist_count": len(stored.redirectHostAllowlist),
				},
			}); err != nil {
				return err
			}

			afterCounts, err := readMCPActiveCounts(ctx, q)
			if err != nil {
				return err
			}
			resp = MCPDisableAccessTokensResponse{
				Settings:            buildMCPAdminResource(s.cfgFn(), stored, afterCounts),
				RevokedAccessTokens: revoked,
			}
			return nil
		})
	})
	if err != nil {
		return MCPDisableAccessTokensResponse{}, err
	}
	return resp, nil
}

// EnforceBootMCPConfig records an admin.mcp_config_enforced audit entry on boot
// whenever env or outpost.toml [mcp] locks override stored SQLite settings or
// non-destructively hide stored MCP credentials/opt-ins. It never deletes any
// stored credentials, pending approvals/codes, or SQLite settings.
func (s *Service) EnforceBootMCPConfig(ctx context.Context) error {
	cfg := s.cfgFn()
	if cfg == nil {
		return nil
	}
	prov := cfg.MCPProvenance()
	if !prov.Enabled.Locked && !prov.AllowMailSend.Locked && !prov.MaxTier.Locked {
		return nil
	}

	var stored storedMCPSettings
	var counts MCPActiveCounts
	if err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		stored, err = loadStoredMCPSettings(ctx, q)
		if err != nil {
			return err
		}
		counts, err = readMCPActiveCounts(ctx, q)
		return err
	}); err != nil {
		return err
	}

	var enforced []string
	if prov.Enabled.Locked {
		hidingStored := !cfg.MCP.Enabled && (stored.dbEnabled || counts.ActiveConnections > 0 || counts.ActiveAccessTokens > 0 || counts.EnabledUsers > 0)
		forcingEnabled := cfg.MCP.Enabled && !stored.dbEnabled
		if hidingStored || forcingEnabled {
			enforced = append(enforced, "enabled")
		}
	}
	if prov.AllowMailSend.Locked {
		if stored.ceiling.Mail.Send != cfg.MCP.AllowMailSend || (stored.dbAllowMailSendSet && stored.dbAllowMailSend != cfg.MCP.AllowMailSend) {
			enforced = append(enforced, "allow_mail_send")
		}
	}
	if prov.MaxTier.Locked && cfg.MCP.MaxTier != "" {
		clamped := stored.ceiling.ApplyConfig(config.MCPSettings{AllowMailSend: true, MaxTier: cfg.MCP.MaxTier}, config.MCPConfigProvenance{})
		if clamped != stored.ceiling || (stored.dbMaxTierSet && stored.dbMaxTier != cfg.MCP.MaxTier) {
			enforced = append(enforced, "max_tier")
		}
	}
	if len(enforced) == 0 {
		return nil
	}

	meta := map[string]any{
		"enforced_fields":       enforced,
		"enabled":               cfg.MCP.Enabled,
		"allow_mail_send":       cfg.MCP.AllowMailSend,
		"max_tier":              cfg.MCP.MaxTier,
		"preserved_connections": counts.ActiveConnections,
		"preserved_tokens":      counts.ActiveAccessTokens,
		"preserved_users":       counts.AffectedUsers,
	}
	wantJSONBytes, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	wantJSON := string(wantJSONBytes)

	now := db.FormatTime(s.clock.Now())
	return s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		var lastMeta string
		err := tx.QueryRowContext(ctx, `
SELECT metadata_json
FROM audit_logs
WHERE action = 'admin.mcp_config_enforced'
ORDER BY created_at DESC, id DESC
LIMIT 1`).Scan(&lastMeta)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil && lastMeta == wantJSON {
			return nil
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			ActorType:  "system",
			ActorID:    "system",
			Action:     "admin.mcp_config_enforced",
			TargetType: "instance",
			Metadata:   meta,
		})
	})
}

func readMCPAccessTokenCountsTx(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) (activeTokens, affectedUsers int64, err error) {
	activeTokens, err = q.CountAllMCPAccessTokens(ctx)
	if err != nil {
		return 0, 0, err
	}
	if err = tx.QueryRowContext(ctx, `SELECT COUNT(DISTINCT user_id) FROM mcp_access_tokens`).Scan(&affectedUsers); err != nil {
		return 0, 0, err
	}
	return activeTokens, affectedUsers, nil
}

// CountMCPOffline returns live active MCP Connection, MCP Access Token, and
// affected User counts directly from SQLite for offline CLI inspection.
func CountMCPOffline(ctx context.Context, store *db.Store) (MCPActiveCounts, error) {
	if store == nil {
		return MCPActiveCounts{}, errors.New("settings: db store is required")
	}
	var counts MCPActiveCounts
	err := store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		counts, err = readMCPActiveCounts(ctx, q)
		return err
	})
	return counts, err
}

// PurgeMCPOffline executes the complete Instance MCP teardown from the CLI
// (`outpost admin purge-mcp --confirm`), hard-deleting all MCP Connections,
// MCP Access Tokens, pending MCP OAuth approvals/codes, orphaned MCP OAuth
// clients, and User MCP opt-ins while preserving pending_approval Mail Outbox
// rows, setting DB mcp.enabled=false and an all-zero ceiling, and writing an
// admin.mcp_disabled audit entry.
func PurgeMCPOffline(ctx context.Context, store *db.Store, clk clock.Clock) (MCPPurgeSummary, error) {
	if store == nil {
		return MCPPurgeSummary{}, errors.New("settings: db store is required")
	}
	if clk == nil {
		clk = clock.RealClock{}
	}
	var summary MCPPurgeSummary
	err := store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		now := db.FormatTime(clk.Now())
		var err error
		summary, err = purgeMCPStateTx(ctx, tx, q, now, true, true)
		if err != nil {
			return err
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			ActorType:  "cli",
			ActorID:    "cli",
			Action:     "admin.mcp_disabled",
			TargetType: "instance",
			Metadata: map[string]any{
				"source":                    "cli",
				"revoked_connections":       summary.RevokedConnections,
				"revoked_access_tokens":     summary.RevokedAccessTokens,
				"affected_users":            summary.AffectedUsers,
				"pending_approvals_cleared": summary.PendingApprovalsCleared,
				"pending_codes_cleared":     summary.PendingCodesCleared,
			},
		})
	})
	return summary, err
}

func purgeMCPStateTx(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries, now string, writeDBEnabledFalse, writeDBAllowMailSendFalse bool) (MCPPurgeSummary, error) {
	counts, err := readMCPActiveCounts(ctx, q)
	if err != nil {
		return MCPPurgeSummary{}, err
	}

	if _, err := q.DeleteAllMCPOAuthFamilies(ctx); err != nil {
		return MCPPurgeSummary{}, err
	}
	revokedTokens, err := q.DeleteAllMCPAccessTokens(ctx)
	if err != nil {
		return MCPPurgeSummary{}, err
	}
	approvalsCleared, err := q.DeleteAllPendingMCPApprovals(ctx)
	if err != nil {
		return MCPPurgeSummary{}, err
	}
	codesCleared, err := q.DeleteAllPendingMCPCodes(ctx)
	if err != nil {
		return MCPPurgeSummary{}, err
	}

	// Clean up dynamically registered CIMD/DCR MCP clients no longer referenced
	// by any OAuth family or code, leaving built-in 'api' clients intact.
	if _, err := tx.ExecContext(ctx, `
DELETE FROM oauth_clients
WHERE purpose = 'mcp'
  AND NOT EXISTS (SELECT 1 FROM oauth_families f WHERE f.client_id = oauth_clients.id)
  AND NOT EXISTS (SELECT 1 FROM oauth_auth_codes c WHERE c.client_id = oauth_clients.id)
`); err != nil {
		return MCPPurgeSummary{}, err
	}

	// Reset per-User MCP opt-in flags so teardown is complete. Already-queued
	// pending_approval Mail Outbox rows are deliberately preserved.
	if _, err := tx.ExecContext(ctx, `UPDATE users SET mcp_enabled = 0, updated_at = ? WHERE mcp_enabled = 1`, now); err != nil {
		return MCPPurgeSummary{}, err
	}

	if writeDBEnabledFalse {
		if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
			Key:       config.MCPEnabledKey,
			Value:     "false",
			UpdatedAt: now,
		}); err != nil {
			return MCPPurgeSummary{}, err
		}
	}
	if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
		Key:       MCPCeilingKey,
		Value:     MarshalMCPPermissions(MCPPermissions{}),
		UpdatedAt: now,
	}); err != nil {
		return MCPPurgeSummary{}, err
	}
	if writeDBAllowMailSendFalse {
		if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
			Key:       config.MCPAllowMailSendKey,
			Value:     "false",
			UpdatedAt: now,
		}); err != nil {
			return MCPPurgeSummary{}, err
		}
	}

	return MCPPurgeSummary{
		RevokedConnections:      counts.ActiveConnections,
		RevokedAccessTokens:     revokedTokens,
		AffectedUsers:           counts.AffectedUsers,
		PendingApprovalsCleared: approvalsCleared,
		PendingCodesCleared:     codesCleared,
	}, nil
}

func validateMCPAdminPatchSyntax(patch MCPAdminPatch) (
	cimdMode MCPRegistrationMode,
	dcrMode MCPRegistrationMode,
	maxTier string,
	cimdAllowlist []string,
	redirectAllowlist []string,
	err error,
) {
	if patch.Enabled != nil && !*patch.Enabled {
		if patch.Ceiling != nil || patch.MaxTier != nil || patch.AccessTokensEnabled != nil ||
			patch.CIMDMode != nil || patch.DCRMode != nil || patch.CIMDAllowlist != nil ||
			patch.RedirectHostAllowlist != nil || patch.RestoreDefaultCIMDAllowlist ||
			patch.RestoreDefaultRedirectHostAllowlist {
			return "", "", "", nil, nil, fmt.Errorf("%w: turning MCP off cannot be combined with other setting updates", ErrValidation)
		}
	}
	if patch.CIMDMode != nil {
		m, ok := normalizeMCPRegistrationMode(*patch.CIMDMode)
		if !ok {
			return "", "", "", nil, nil, fmt.Errorf("%w: cimd_mode must be \"off\" or \"allowlisted\"", ErrValidation)
		}
		cimdMode = m
	}
	if patch.DCRMode != nil {
		m, ok := normalizeMCPRegistrationMode(*patch.DCRMode)
		if !ok {
			return "", "", "", nil, nil, fmt.Errorf("%w: dcr_mode must be \"off\" or \"allowlisted\"", ErrValidation)
		}
		dcrMode = m
	}
	if patch.MaxTier != nil {
		raw := *patch.MaxTier
		if strings.ContainsFunc(raw, unicode.IsControl) {
			return "", "", "", nil, nil, fmt.Errorf("%w: max_tier must not contain control characters", ErrValidation)
		}
		maxTier = strings.ToLower(strings.TrimSpace(raw))
		switch maxTier {
		case "", config.MCPTierNone, config.MCPTierRead, config.MCPTierWrite, config.MCPTierDelete, config.MCPTierSend:
		default:
			return "", "", "", nil, nil, fmt.Errorf("%w: max_tier %q must be empty or one of none, read, write, delete, send", ErrValidation, maxTier)
		}
	}
	if patch.RestoreDefaultCIMDAllowlist && patch.CIMDAllowlist != nil {
		return "", "", "", nil, nil, fmt.Errorf("%w: cannot set both cimd_allowlist and restore_default_cimd_allowlist", ErrValidation)
	}
	if patch.RestoreDefaultRedirectHostAllowlist && patch.RedirectHostAllowlist != nil {
		return "", "", "", nil, nil, fmt.Errorf("%w: cannot set both redirect_host_allowlist and restore_default_redirect_host_allowlist", ErrValidation)
	}
	if patch.CIMDAllowlist != nil {
		list, err := normalizeAllowlist(*patch.CIMDAllowlist, "cimd_allowlist", outbound.NormalizeCIMDAllowlistEntry)
		if err != nil {
			return "", "", "", nil, nil, err
		}
		cimdAllowlist = list
	}
	if patch.RedirectHostAllowlist != nil {
		list, err := normalizeAllowlist(*patch.RedirectHostAllowlist, "redirect_host_allowlist", outbound.NormalizeRedirectHostEntry)
		if err != nil {
			return "", "", "", nil, nil, err
		}
		redirectAllowlist = list
	}
	return cimdMode, dcrMode, maxTier, cimdAllowlist, redirectAllowlist, nil
}

func normalizeMCPRegistrationMode(mode MCPRegistrationMode) (MCPRegistrationMode, bool) {
	switch MCPRegistrationMode(strings.ToLower(strings.TrimSpace(string(mode)))) {
	case MCPRegistrationOff:
		return MCPRegistrationOff, true
	case MCPRegistrationAllowlisted:
		return MCPRegistrationAllowlisted, true
	default:
		return "", false
	}
}

func normalizeAllowlist(rawEntries []string, field string, normalize func(string) (string, error)) ([]string, error) {
	if len(rawEntries) > maxMCPAllowlistEntries {
		return nil, fmt.Errorf("%w: %s supports at most %d entries", ErrValidation, field, maxMCPAllowlistEntries)
	}
	out := make([]string, 0, len(rawEntries))
	seen := make(map[string]struct{}, len(rawEntries))
	for _, raw := range rawEntries {
		norm, err := normalize(raw)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid %s entry %q: %v", ErrValidation, field, raw, err)
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	return out, nil
}
