package auth

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// MCPMaxActiveDCRClients caps the total number of active dynamically
	// registered MCP clients on an Instance.
	MCPMaxActiveDCRClients = 100

	dcrMaxRedirectURIs = 16
	dcrMaxURILength    = 2048

	dcrUnapprovedRetention = 24 * time.Hour
	dcrIdleRetention       = 90 * 24 * time.Hour
)

// CIMDApprovalSnapshot holds validated Client ID Metadata Document fields
// snapshotted onto an expiring 10-minute oauth_approvals row so consent renders
// without re-fetching and oauth_clients is only written when the User clicks Allow.
type CIMDApprovalSnapshot struct {
	ClientID       string   `json:"client_id"`
	ClientName     string   `json:"client_name,omitempty"`
	ClientURI      string   `json:"client_uri,omitempty"`
	LogoURI        string   `json:"logo_uri,omitempty"`
	MetadataOrigin string   `json:"metadata_origin"`
	RedirectURIs   []string `json:"redirect_uris"`
	GrantTypes     []string `json:"grant_types,omitempty"`
}

// ResolvedOAuthAuthorizeClient is returned by ResolveOAuthAuthorizeClient once
// client_id and redirect_uri are verified against registered clients or a
// freshly fetched allowlisted CIMD metadata document.
type ResolvedOAuthAuthorizeClient struct {
	Client           OAuthClientInfo
	CIMDMetadataJSON string
}

// DCRRegistrationRequest is the RFC 7591 Dynamic Client Registration request
// payload accepted by POST /api/v1/oauth/register for public PKCE MCP clients.
type DCRRegistrationRequest struct {
	ClientName                        string   `json:"client_name,omitempty"`
	ClientURI                         string   `json:"client_uri,omitempty"`
	LogoURI                           string   `json:"logo_uri,omitempty"`
	RedirectURIs                      []string `json:"redirect_uris"`
	GrantTypes                        []string `json:"grant_types,omitempty"`
	ResponseTypes                     []string `json:"response_types,omitempty"`
	Scope                             string   `json:"scope,omitempty"`
	TokenEndpointAuthMethod           string   `json:"token_endpoint_auth_method,omitempty"`
	TokenEndpointAuthMethodsSupported []string `json:"token_endpoint_auth_methods_supported,omitempty"`
}

// DCRRegistrationResponse is the RFC 7591 §3.2.1 response returned with HTTP
// 201 Created by POST /api/v1/oauth/register.
type DCRRegistrationResponse struct {
	ClientID                string   `json:"client_id"`
	ClientIDIssuedAt        int64    `json:"client_id_issued_at"`
	ClientName              string   `json:"client_name,omitempty"`
	ClientURI               string   `json:"client_uri,omitempty"`
	LogoURI                 string   `json:"logo_uri,omitempty"`
	RedirectURIs            []string `json:"redirect_uris"`
	GrantTypes              []string `json:"grant_types"`
	ResponseTypes           []string `json:"response_types"`
	Scope                   string   `json:"scope"`
	TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
}

// OAuthConsentScope pairs a normalized OAuth scope with its plain-English label.
type OAuthConsentScope struct {
	Scope string `json:"scope"`
	Label string `json:"label"`
}

// OAuthConsentResource is the JSON payload backing React /oauth/consent for
// both MCP (CIMD / DCR) and built-in native Outpost apps.
type OAuthConsentResource struct {
	Purpose             string               `json:"purpose" enum:"api,mcp"`
	ClientID            string               `json:"client_id"`
	ClientName          string               `json:"client_name"`
	ClientNameSource    string               `json:"client_name_source" enum:"builtin,publisher_supplied,self_reported"`
	ClientURI           string               `json:"client_uri,omitempty"`
	LogoURI             string               `json:"logo_uri,omitempty"`
	RegistrationType    string               `json:"registration_type" enum:"builtin,cimd,dcr"`
	MetadataOrigin      string               `json:"metadata_origin,omitempty"`
	VerifiedOrigin      bool                 `json:"verified_origin"`
	RedirectURI         string               `json:"redirect_uri"`
	RedirectHost        string               `json:"redirect_host"`
	RedirectLoopback    bool                 `json:"redirect_loopback"`
	Scopes              []OAuthConsentScope  `json:"scopes" nullable:"false"`
	RequiresStepUp      bool                 `json:"requires_step_up"`
	StepUpSatisfied     bool                 `json:"step_up_satisfied"`
	ExpiresAt           time.Time            `json:"expires_at"`
	InstanceMCPEnabled  bool                 `json:"instance_mcp_enabled"`
	UserMCPEnabled      bool                 `json:"user_mcp_enabled"`
	AdminCeiling        MCPPermissions       `json:"admin_ceiling"`
	AdminCeilingEmpty   bool                 `json:"admin_ceiling_empty"`
	RefusalReason       string               `json:"refusal_reason,omitempty" enum:"instance_mcp_disabled,client_not_allowed,user_mcp_disabled,admin_ceiling_empty"`
	SelectedPermissions MCPPermissions       `json:"selected_permissions"`
	AllowedIdentityIDs  []string             `json:"allowed_identity_ids" nullable:"false"`
	DisplayName         string               `json:"display_name,omitempty"`
	DeviceName          string               `json:"device_name,omitempty" doc:"Sanitized human-readable device name shown during first-party mobile consent."`
	SendingIdentities   []MCPSendingIdentity `json:"sending_identities" nullable:"false"`
}

// OAuthConsentDraftPatch updates draft MCP permission selections, Sending
// Identity allowlist, and display name on a pending 10-minute approval row so
// user choices survive an OIDC Step-up round-trip.
type OAuthConsentDraftPatch struct {
	Permissions        *MCPPermissions `json:"permissions,omitempty"`
	AllowedIdentityIDs *[]string       `json:"allowed_identity_ids,omitempty"`
	DisplayName        *string         `json:"display_name,omitempty" maxLength:"128"`
}

// OAuthConsentDecisionInput submits a single-use Allow or Deny decision on a
// pending OAuth consent approval.
type OAuthConsentDecisionInput struct {
	Decision           string          `json:"decision" enum:"allow,deny" doc:"User decision: allow grants access; deny cancels and redirects with access_denied."`
	Permissions        *MCPPermissions `json:"permissions,omitempty" doc:"Initial 6-App x Tier MCP permission matrix (MCP approvals only). Defaults to the saved draft."`
	AllowedIdentityIDs *[]string       `json:"allowed_identity_ids,omitempty" doc:"Optional Mail Sending Identity allowlist for Mail: Send (empty means any Sending Identity)."`
	DisplayName        *string         `json:"display_name,omitempty" maxLength:"128" doc:"Optional display name override for the created MCP Connection."`
}

// OAuthConsentDecisionResult carries the validated client callback URL (with
// RFC 9207 iss, state, and code or error=access_denied) after single-use consent.
type OAuthConsentDecisionResult struct {
	RedirectTo string `json:"redirect_to"`
}

var builtinOAuthClientLabels = map[string]string{
	ClientIDDesktop: "Outpost Desktop",
	ClientIDMobile:  "Outpost Mobile",
	ClientIDDrive:   "Outpost Drive",
}

var oauthConsentScopeLabels = map[string]string{
	ScopeRead:        "Read your Workspace",
	ScopeWrite:       "Make changes to your Workspace",
	ScopeDriveRead:   "Read your Drive files, folders, and Share Links",
	ScopeDriveWrite:  "Create, edit, organize, share, and move Drive files to Trash",
	ScopeAdmin:       "Act on your behalf as an Instance Admin",
	ScopeDAV:         "Access your calendars and contacts through DAV",
	"offline_access": "Keep access after you close the browser",
	ScopeMCP:         "Access your Workspace through MCP",
}

// ResolveOAuthAuthorizeClient validates clientID and redirectURI for an
// authenticated browser session on GET /api/v1/oauth/authorize.
//
// Built-in and DCR clients validate against oauth_clients (plus live
// redirect-host allowlist/loopback checks for DCR). CIMD URLs require Instance
// MCP on, CIMD mode != off, a match in the CIMD metadata allowlist, and per-IP
// rate limiting BEFORE fetching the remote metadata document via
// internal/outbound/cimd.go. Validated CIMD metadata is returned as a JSON
// snapshot to store on oauth_approvals — oauth_clients is NEVER written here.
func (s *Service) ResolveOAuthAuthorizeClient(ctx context.Context, clientID, redirectURI, clientIP string) (ResolvedOAuthAuthorizeClient, error) {
	if clientID == "" {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthClient
	}
	if redirectURI == "" {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthRedirect
	}

	var existing *OAuthClientInfo
	var policy liveMCPPolicy
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, rerr := q.GetOAuthClient(ctx, clientID)
		if rerr == nil {
			info := oauthClientInfoFromRow(row)
			existing = &info
		} else if !errors.Is(rerr, sql.ErrNoRows) {
			return rerr
		}
		var perr error
		policy, perr = loadMCPPolicyTx(ctx, q, s.cfgFn())
		return perr
	})
	if err != nil {
		return ResolvedOAuthAuthorizeClient{}, err
	}

	// Built-in clients (native Outpost apps and any built-in MCP client) never
	// perform outbound CIMD fetches.
	if existing != nil && existing.RegistrationType == "builtin" {
		if existing.Purpose == "mcp" && !policy.enabled {
			return ResolvedOAuthAuthorizeClient{}, ErrOAuthClient
		}
		if !matchAnyRegisteredRedirectURI(*existing, redirectURI) {
			return ResolvedOAuthAuthorizeClient{}, ErrOAuthRedirect
		}
		return ResolvedOAuthAuthorizeClient{Client: *existing}, nil
	}

	// Pre-registered DCR clients must match both their registered redirect_uris
	// and the live Instance redirect-host allowlist / loopback policy.
	if existing != nil && existing.RegistrationType == "dcr" {
		if !policy.enabled || existing.Purpose != "mcp" {
			return ResolvedOAuthAuthorizeClient{}, ErrOAuthClient
		}
		if !matchAnyRegisteredRedirectURI(*existing, redirectURI) ||
			!outbound.MatchRedirectHostAllowlist(redirectURI, policy.redirectHostAllowlist, policy.loopbackRedirectsAllowed) {
			return ResolvedOAuthAuthorizeClient{}, ErrOAuthRedirect
		}
		return ResolvedOAuthAuthorizeClient{Client: *existing}, nil
	}

	// Otherwise, check whether clientID is an allowlisted CIMD metadata URL.
	if _, err := outbound.ValidateCIMDURL(clientID); err != nil {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthClient
	}
	if !policy.enabled || policy.cimdMode == mcpRegistrationModeOff {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthClient
	}
	if !outbound.MatchCIMDMetadataAllowlist(clientID, policy.cimdAllowlist) {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthClient
	}

	// Enforce per-IP rate limiting BEFORE any outbound CIMD fetch.
	if err := s.CheckCIMDFetchRateLimit(clientIP); err != nil {
		return ResolvedOAuthAuthorizeClient{}, err
	}
	if s.cimdFetcher == nil {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthClient
	}

	meta, err := s.cimdFetcher.Fetch(ctx, clientID)
	if err != nil {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthClient
	}

	if !outbound.MatchRedirectHostAllowlist(redirectURI, policy.redirectHostAllowlist, policy.loopbackRedirectsAllowed) {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthRedirect
	}
	matchedURI := false
	for _, reg := range meta.RedirectURIs {
		if matchRegisteredRedirectURI(reg, redirectURI, false, true) {
			matchedURI = true
			break
		}
	}
	if !matchedURI {
		return ResolvedOAuthAuthorizeClient{}, ErrOAuthRedirect
	}

	grants := normalizeMCPGrantTypes(meta.GrantTypes)
	snap := CIMDApprovalSnapshot{
		ClientID:       meta.ClientID,
		ClientName:     sanitizeCIMDClientName(meta.ClientName),
		ClientURI:      sanitizeOptionalHTTPSURI(meta.ClientURI),
		LogoURI:        sanitizeOptionalHTTPSURI(meta.LogoURI),
		MetadataOrigin: meta.Origin,
		RedirectURIs:   slices.Clone(meta.RedirectURIs),
		GrantTypes:     grants,
	}
	snapBytes, err := json.Marshal(snap)
	if err != nil {
		return ResolvedOAuthAuthorizeClient{}, err
	}

	hasLoopback := false
	for _, u := range snap.RedirectURIs {
		if outbound.IsLoopbackRedirectURI(u) {
			hasLoopback = true
			break
		}
	}

	return ResolvedOAuthAuthorizeClient{
		Client: OAuthClientInfo{
			ID:               snap.ClientID,
			Purpose:          "mcp",
			RegistrationType: "cimd",
			ClientName:       snap.ClientName,
			MetadataOrigin:   snap.MetadataOrigin,
			RedirectURIs:     snap.RedirectURIs,
			GrantTypes:       snap.GrantTypes,
			Loopback:         hasLoopback,
		},
		CIMDMetadataJSON: string(snapBytes),
	}, nil
}

// IsDCREnabled reports whether Instance MCP and allowlisted DCR are both enabled.
func (s *Service) IsDCREnabled(ctx context.Context) (bool, error) {
	var enabled bool
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return err
		}
		enabled = policy.enabled && policy.dcrMode != mcpRegistrationModeOff
		return nil
	})
	return enabled, err
}

// RegisterDCRClient implements allowlisted RFC 7591 Dynamic Client Registration
// for public PKCE MCP clients.
//
// Enforces:
//   - Instance MCP enabled and DCR mode == allowlisted (ErrDCRDisabled -> 404 when off)
//   - 10 registrations/hour/IP (burst 3) per-IP rate limiting
//   - Redirect-host allowlist + automatic loopback for every redirect_uri
//   - Public-client-only metadata ("none", code/authorization_code, mcp scope)
//   - 100-active-DCR-client Instance cap
//   - mcp.client_registered audit logging (opaque IDs/hosts only)
func (s *Service) RegisterDCRClient(ctx context.Context, req DCRRegistrationRequest, clientIP string) (DCRRegistrationResponse, error) {
	// Fast fail with 404 when Instance MCP or DCR is off without consuming rate limit.
	var initialPolicy liveMCPPolicy
	if err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		initialPolicy, err = loadMCPPolicyTx(ctx, q, s.cfgFn())
		return err
	}); err != nil {
		return DCRRegistrationResponse{}, err
	}
	if !initialPolicy.enabled || initialPolicy.dcrMode == mcpRegistrationModeOff {
		return DCRRegistrationResponse{}, ErrDCRDisabled
	}

	if err := s.CheckDCRRateLimit(clientIP); err != nil {
		return DCRRegistrationResponse{}, err
	}

	norm, err := validateDCRMetadataSyntax(req)
	if err != nil {
		return DCRRegistrationResponse{}, err
	}

	clientID, err := newInternalID("dcr")
	if err != nil {
		return DCRRegistrationResponse{}, err
	}

	var resp DCRRegistrationResponse
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		policy, perr := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if perr != nil {
			return perr
		}
		if !policy.enabled || policy.dcrMode == mcpRegistrationModeOff {
			return ErrDCRDisabled
		}

		hasLoopback := false
		hostSet := make(map[string]struct{}, len(norm.redirectURIs))
		redirectHosts := make([]string, 0, len(norm.redirectURIs))
		for _, uri := range norm.redirectURIs {
			if !outbound.MatchRedirectHostAllowlist(uri, policy.redirectHostAllowlist, policy.loopbackRedirectsAllowed) {
				return fmt.Errorf("%w: %q", ErrDCRInvalidRedirectURI, uri)
			}
			if outbound.IsLoopbackRedirectURI(uri) {
				hasLoopback = true
			}
			if host := parseRedirectHost(uri); host != "" {
				if _, seen := hostSet[host]; !seen {
					hostSet[host] = struct{}{}
					redirectHosts = append(redirectHosts, host)
				}
			}
		}

		activeCount, cerr := q.CountActiveDCRClients(ctx)
		if cerr != nil {
			return cerr
		}
		if activeCount >= MCPMaxActiveDCRClients {
			return ErrDCRClientCapReached
		}

		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		loopbackInt := int64(0)
		if hasLoopback {
			loopbackInt = 1
		}

		if _, err := q.InsertDCROAuthClient(ctx, sqlcgen.InsertDCROAuthClientParams{
			ID:               clientID,
			RedirectUri:      norm.redirectURIs[0],
			Loopback:         loopbackInt,
			RedirectUrisJson: marshalStringSliceJSON(norm.redirectURIs),
			ClientName:       norm.clientName,
			ClientUri:        norm.clientURI,
			LogoUri:          norm.logoURI,
			GrantTypesJson:   marshalStringSliceJSON(norm.grantTypes),
			CreatedAt:        nowStr,
		}); err != nil {
			return err
		}

		if err := insertAuditLog(ctx, q, nowStr, auditEntry{
			ActorType:  "anonymous",
			ActorID:    "anonymous",
			Action:     AuditActionMCPClientRegistered,
			TargetType: "oauth_client",
			TargetID:   clientID,
			ClientIP:   clientIP,
			Metadata: map[string]any{
				"registration_type": "dcr",
				"redirect_hosts":    redirectHosts,
				"has_loopback":      hasLoopback,
			},
		}); err != nil {
			return err
		}

		resp = DCRRegistrationResponse{
			ClientID:                clientID,
			ClientIDIssuedAt:        now.Unix(),
			ClientName:              norm.clientName,
			ClientURI:               norm.clientURI,
			LogoURI:                 norm.logoURI,
			RedirectURIs:            norm.redirectURIs,
			GrantTypes:              norm.grantTypes,
			ResponseTypes:           []string{"code"},
			Scope:                   ScopeMCP,
			TokenEndpointAuthMethod: "none",
		}
		return nil
	})
	return resp, err
}

// GetOAuthConsent returns the full consent view for a pending, session-bound
// OAuth approval (both MCP and built-in native Outpost apps).
func (s *Service) GetOAuthConsent(ctx context.Context, p *authctx.Principal, rawApproval string) (OAuthConsentResource, error) {
	if p == nil || p.AuthKind != authctx.AuthKindSession {
		return OAuthConsentResource{}, authctx.ErrUnauthenticated
	}
	if !ValidOpaqueToken(rawApproval) {
		return OAuthConsentResource{}, ErrNotFound
	}
	approvalHash := hashOpaqueToken("oauth.approval", rawApproval)
	var out OAuthConsentResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := s.clock.Now().UTC()
		approval, err := q.GetOAuthApproval(ctx, sqlcgen.GetOAuthApprovalParams{
			ApprovalHash: approvalHash,
			SessionID:    p.TokenID,
			Now:          db.FormatTime(now),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		out, err = s.buildOAuthConsentResourceTx(ctx, q, p, approval, now)
		return err
	})
	return out, err
}

// UpdateOAuthConsentDraft saves draft MCP permission selections, optional
// Sending Identity allowlist, and display name onto the pending 10-minute
// approval row so they persist across an OIDC Step-up round-trip.
func (s *Service) UpdateOAuthConsentDraft(ctx context.Context, p *authctx.Principal, rawApproval string, patch OAuthConsentDraftPatch) (OAuthConsentResource, error) {
	if p == nil || p.AuthKind != authctx.AuthKindSession {
		return OAuthConsentResource{}, authctx.ErrUnauthenticated
	}
	if !ValidOpaqueToken(rawApproval) {
		return OAuthConsentResource{}, ErrNotFound
	}
	var normIDs []string
	if patch.AllowedIdentityIDs != nil {
		var err error
		normIDs, err = normalizeMCPIdentityIDsSyntax(*patch.AllowedIdentityIDs)
		if err != nil {
			return OAuthConsentResource{}, err
		}
	}
	var normName string
	hasName := false
	if patch.DisplayName != nil {
		hasName = true
		trimmed := strings.TrimSpace(*patch.DisplayName)
		if trimmed != "" {
			var err error
			normName, err = validateMCPLabel(trimmed, "MCP Connection display_name")
			if err != nil {
				return OAuthConsentResource{}, err
			}
		}
	}

	approvalHash := hashOpaqueToken("oauth.approval", rawApproval)
	var out OAuthConsentResource
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		approval, err := q.GetOAuthApproval(ctx, sqlcgen.GetOAuthApprovalParams{
			ApprovalHash: approvalHash,
			SessionID:    p.TokenID,
			Now:          nowStr,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if approval.Purpose != "mcp" {
			return fmt.Errorf("%w: draft permission selection is only supported for MCP approvals", ErrValidation)
		}

		nextPermsJSON := approval.SelectedPermissionsJson
		if patch.Permissions != nil {
			nextPermsJSON = config.MarshalMCPPermissions(*patch.Permissions)
		}
		nextIDsJSON := approval.AllowedIdentityIdsJson
		if patch.AllowedIdentityIDs != nil {
			if err := verifyWorkspaceSendingIdentitiesTx(ctx, q, p.WorkspaceID, normIDs); err != nil {
				return err
			}
			nextIDsJSON = marshalStringSliceJSON(normIDs)
		}
		nextName := approval.DisplayName
		if hasName {
			nextName = normName
		}

		updatedRows, err := q.UpdateOAuthApprovalSelection(ctx, sqlcgen.UpdateOAuthApprovalSelectionParams{
			SelectedPermissionsJson: nextPermsJSON,
			AllowedIdentityIdsJson:  nextIDsJSON,
			DisplayName:             nextName,
			ApprovalHash:            approvalHash,
			SessionID:               p.TokenID,
			Now:                     nowStr,
		})
		if err != nil {
			return err
		}
		if updatedRows != 1 {
			return ErrNotFound
		}

		approval.SelectedPermissionsJson = nextPermsJSON
		approval.AllowedIdentityIdsJson = nextIDsJSON
		approval.DisplayName = nextName
		out, err = s.buildOAuthConsentResourceTx(ctx, q, p, approval, now)
		return err
	})
	return out, err
}

// SubmitOAuthConsent handles the single-use Allow or Deny decision from React
// /oauth/consent.
//
// Refusals that can be resolved by the User (missing Step-up, User MCP off,
// all-zero Admin ceiling, or zero effective permissions selected) leave the
// approval row intact so the User can complete Step-up (including OIDC
// round-trip with saved draft selections), adjust permissions, or click Cancel.
// On Allow with valid Step-up, the approval row is atomically consumed, CIMD
// metadata is persisted to multi-URI oauth_clients (or DCR is marked approved),
// and a single-use authorization code is returned in redirect_to with RFC 9207 iss.
func (s *Service) SubmitOAuthConsent(ctx context.Context, p *authctx.Principal, rawApproval string, input OAuthConsentDecisionInput) (OAuthConsentDecisionResult, error) {
	var result OAuthConsentDecisionResult
	if p == nil || p.AuthKind != authctx.AuthKindSession {
		return result, authctx.ErrUnauthenticated
	}
	if !ValidOpaqueToken(rawApproval) {
		return result, ErrNotFound
	}
	decision := strings.ToLower(strings.TrimSpace(input.Decision))
	if decision != "allow" && decision != "deny" {
		return result, fmt.Errorf("%w: decision must be allow or deny", ErrValidation)
	}

	var normIDs []string
	if input.AllowedIdentityIDs != nil {
		var err error
		normIDs, err = normalizeMCPIdentityIDsSyntax(*input.AllowedIdentityIDs)
		if err != nil {
			return result, err
		}
	}
	var normName string
	hasName := false
	if input.DisplayName != nil {
		hasName = true
		trimmed := strings.TrimSpace(*input.DisplayName)
		if trimmed != "" {
			var err error
			normName, err = validateMCPLabel(trimmed, "MCP Connection display_name")
			if err != nil {
				return result, err
			}
		}
	}

	approvalHash := hashOpaqueToken("oauth.approval", rawApproval)
	issuer := canonicalOAuthIssuer(s.cfgFn())
	var softErr error

	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		approval, err := q.GetOAuthApproval(ctx, sqlcgen.GetOAuthApprovalParams{
			ApprovalHash: approvalHash,
			SessionID:    p.TokenID,
			Now:          nowStr,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}

		// Cancel / Deny: never requires Step-up, never persists CIMD client,
		// atomically consumes the approval, and returns access_denied redirect.
		if decision == "deny" {
			if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				return err
			}
			res, err := tx.ExecContext(ctx, `DELETE FROM oauth_approvals WHERE approval_hash = ? AND session_id = ?`, approvalHash, p.TokenID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n != 1 {
				return ErrNotFound
			}
			result.RedirectTo = buildOAuthCallbackURL(issuer, approval.RedirectUri, approval.State, "error", "access_denied")
			return nil
		}

		// Allow — built-in native Outpost app (purpose == 'api').
		if approval.Purpose != "mcp" {
			normScopes, err := NormalizeOAuthScopesForClient(approval.ClientID, "api", approval.Scopes)
			if err != nil {
				return err
			}
			admin := hasOAuthScope(normScopes, ScopeAdmin)
			if err := s.AuthorizeMutation(ctx, q, p, admin, admin); err != nil {
				return err
			}
			res, err := tx.ExecContext(ctx, `DELETE FROM oauth_approvals WHERE approval_hash = ? AND session_id = ?`, approvalHash, p.TokenID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n != 1 {
				return ErrNotFound
			}
			code, err := generateOpaqueToken(32)
			if err != nil {
				return err
			}
			var meta OAuthDeviceMetadata
			if IsLongLivedDeviceClient(approval.ClientID) {
				meta = sanitizeOAuthDeviceMetadata(OAuthDeviceMetadata{
					DeviceName:     approval.DeviceName,
					DevicePlatform: approval.DevicePlatform,
					AppVersion:     approval.AppVersion,
				})
			}
			if err := q.InsertOAuthCode(ctx, sqlcgen.InsertOAuthCodeParams{
				CodeHash:       hashOpaqueToken("oauth.code", code),
				ClientID:       approval.ClientID,
				SessionID:      p.TokenID,
				RedirectUri:    approval.RedirectUri,
				Challenge:      approval.Challenge,
				Scopes:         normScopes,
				DeviceName:     meta.DeviceName,
				DevicePlatform: meta.DevicePlatform,
				AppVersion:     meta.AppVersion,
				ExpiresAt:      db.FormatTime(now.Add(codeLifetime)),
			}); err != nil {
				return err
			}
			result.RedirectTo = buildOAuthCallbackURL(issuer, approval.RedirectUri, approval.State, "code", code)
			return nil
		}

		// Allow — MCP Connection (purpose == 'mcp').
		// Verify session validity before checking MCP policy and Step-up.
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}

		selectedPerms, err := config.ParseMCPPermissions(approval.SelectedPermissionsJson)
		if err != nil {
			selectedPerms = MCPPermissions{}
		}
		if input.Permissions != nil {
			selectedPerms = *input.Permissions
		}

		selectedIDs := parseStringSliceJSON(approval.AllowedIdentityIdsJson)
		if input.AllowedIdentityIDs != nil {
			if err := verifyWorkspaceSendingIdentitiesTx(ctx, q, p.WorkspaceID, normIDs); err != nil {
				return err
			}
			selectedIDs = normIDs
		} else if len(selectedIDs) > 0 {
			if err := verifyWorkspaceSendingIdentitiesTx(ctx, q, p.WorkspaceID, selectedIDs); err != nil {
				return err
			}
		}

		selectedName := approval.DisplayName
		if hasName {
			selectedName = normName
		}

		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return err
		}
		if !policy.enabled {
			return ErrMCPDisabled
		}
		if err := reverifyMCPApprovalPolicyTx(ctx, q, approval, policy); err != nil {
			return err
		}

		userEnabled, err := q.GetUserMCPEnabled(ctx, p.UserID)
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if userEnabled == 0 {
			return ErrMCPUserDisabled
		}
		if policy.ceiling.IsAllZero() {
			return ErrMCPAdminCeilingEmpty
		}

		grantedPerms := selectedPerms.Intersect(policy.ceiling)
		if grantedPerms.IsAllZero() {
			return ErrMCPNoPermissionsSelected
		}

		// Require fresh Step-up Re-authentication. If missing, persist the
		// validated draft selections onto oauth_approvals and return
		// ErrStepUpRequired WITHOUT consuming the approval row so an inline or
		// OIDC Step-up round-trip preserves the User's choices.
		if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
			if errors.Is(err, ErrStepUpRequired) {
				if _, uerr := q.UpdateOAuthApprovalSelection(ctx, sqlcgen.UpdateOAuthApprovalSelectionParams{
					SelectedPermissionsJson: config.MarshalMCPPermissions(selectedPerms),
					AllowedIdentityIdsJson:  marshalStringSliceJSON(selectedIDs),
					DisplayName:             selectedName,
					ApprovalHash:            approvalHash,
					SessionID:               p.TokenID,
					Now:                     nowStr,
				}); uerr != nil {
					return uerr
				}
				softErr = ErrStepUpRequired
				return nil
			}
			return err
		}

		// Atomically consume approval, persist client, and issue auth code.
		res, err := tx.ExecContext(ctx, `DELETE FROM oauth_approvals WHERE approval_hash = ? AND session_id = ?`, approvalHash, p.TokenID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return ErrNotFound
		}

		if err := persistApprovedMCPClientTx(ctx, q, approval, nowStr); err != nil {
			return err
		}

		code, err := generateOpaqueToken(32)
		if err != nil {
			return err
		}
		if err := q.InsertMCPOAuthCode(ctx, sqlcgen.InsertMCPOAuthCodeParams{
			CodeHash:               hashOpaqueToken("oauth.code", code),
			ClientID:               approval.ClientID,
			SessionID:              p.TokenID,
			RedirectUri:            approval.RedirectUri,
			Challenge:              approval.Challenge,
			Scopes:                 ScopeMCP,
			Purpose:                "mcp",
			Resource:               approval.Resource,
			PermissionsJson:        config.MarshalMCPPermissions(grantedPerms),
			AllowedIdentityIdsJson: marshalStringSliceJSON(selectedIDs),
			DisplayName:            selectedName,
			ExpiresAt:              db.FormatTime(now.Add(codeLifetime)),
		}); err != nil {
			return err
		}
		result.RedirectTo = buildOAuthCallbackURL(issuer, approval.RedirectUri, approval.State, "code", code)
		return nil
	})
	if err != nil {
		return OAuthConsentDecisionResult{}, err
	}
	if softErr != nil {
		return OAuthConsentDecisionResult{}, softErr
	}
	return result, nil
}

func (s *Service) buildOAuthConsentResourceTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	p *authctx.Principal,
	approval sqlcgen.OauthApproval,
	now time.Time,
) (OAuthConsentResource, error) {
	expiresAt, _ := parseTimestamp(approval.ExpiresAt)
	purpose := approval.Purpose
	if purpose == "" {
		purpose = "api"
	}

	var (
		clientName       string
		clientNameSource string
		clientURI        string
		logoURI          string
		regType          string
		metadataOrigin   string
		verifiedOrigin   bool
	)

	if strings.TrimSpace(approval.CimdMetadataJson) != "" {
		var snap CIMDApprovalSnapshot
		if err := json.Unmarshal([]byte(approval.CimdMetadataJson), &snap); err != nil {
			return OAuthConsentResource{}, err
		}
		clientName = snap.ClientName
		clientNameSource = "publisher_supplied"
		clientURI = snap.ClientURI
		logoURI = snap.LogoURI
		regType = "cimd"
		metadataOrigin = snap.MetadataOrigin
		verifiedOrigin = true
	} else {
		row, err := q.GetOAuthClient(ctx, approval.ClientID)
		if errors.Is(err, sql.ErrNoRows) {
			return OAuthConsentResource{}, ErrNotFound
		}
		if err != nil {
			return OAuthConsentResource{}, err
		}
		regType = row.RegistrationType
		if regType == "" {
			regType = "builtin"
		}
		clientName = strings.TrimSpace(row.ClientName)
		clientURI = row.ClientUri
		logoURI = row.LogoUri
		metadataOrigin = row.MetadataOrigin
		switch regType {
		case "cimd":
			clientNameSource = "publisher_supplied"
			verifiedOrigin = metadataOrigin != ""
		case "dcr":
			clientNameSource = "self_reported"
			verifiedOrigin = false
			metadataOrigin = ""
		default:
			clientNameSource = "builtin"
			verifiedOrigin = false
			if clientName == "" {
				clientName = builtinOAuthClientLabels[row.ID]
			}
			if clientName == "" {
				clientName = row.ID
			}
		}
	}

	scopes := make([]OAuthConsentScope, 0, 4)
	for _, sc := range strings.Fields(approval.Scopes) {
		label := oauthConsentScopeLabels[sc]
		if label == "" {
			label = sc
		}
		scopes = append(scopes, OAuthConsentScope{Scope: sc, Label: label})
	}

	requiresStepUp := purpose == "mcp" || hasOAuthScope(approval.Scopes, ScopeAdmin)
	out := OAuthConsentResource{
		Purpose:            purpose,
		ClientID:           approval.ClientID,
		ClientName:         clientName,
		ClientNameSource:   clientNameSource,
		ClientURI:          clientURI,
		LogoURI:            logoURI,
		RegistrationType:   regType,
		MetadataOrigin:     metadataOrigin,
		VerifiedOrigin:     verifiedOrigin,
		RedirectURI:        approval.RedirectUri,
		RedirectHost:       parseRedirectHost(approval.RedirectUri),
		RedirectLoopback:   outbound.IsLoopbackRedirectURI(approval.RedirectUri),
		Scopes:             scopes,
		RequiresStepUp:     requiresStepUp,
		StepUpSatisfied:    IsStepUpValidAt(p, now),
		ExpiresAt:          expiresAt,
		AllowedIdentityIDs: []string{},
		DeviceName:         SanitizeOAuthDeviceName(approval.DeviceName),
		SendingIdentities:  []MCPSendingIdentity{},
	}

	if purpose == "mcp" {
		policy, err := loadMCPPolicyTx(ctx, q, s.cfgFn())
		if err != nil {
			return OAuthConsentResource{}, err
		}
		userEnabled, err := q.GetUserMCPEnabled(ctx, p.UserID)
		if errors.Is(err, sql.ErrNoRows) {
			return OAuthConsentResource{}, authctx.ErrUnauthenticated
		}
		if err != nil {
			return OAuthConsentResource{}, err
		}
		idRows, err := q.ListMailIdentities(ctx, p.WorkspaceID)
		if err != nil {
			return OAuthConsentResource{}, err
		}
		identities := make([]MCPSendingIdentity, 0, len(idRows))
		for _, r := range idRows {
			identities = append(identities, MCPSendingIdentity{
				ID:          r.ID,
				Email:       r.Email,
				DisplayName: r.DisplayName,
				IsPrimary:   r.IsPrimary,
			})
		}

		selectedPerms, _ := config.ParseMCPPermissions(approval.SelectedPermissionsJson)
		selectedIDs := parseStringSliceJSON(approval.AllowedIdentityIdsJson)
		displayName := strings.TrimSpace(approval.DisplayName)
		if displayName == "" {
			displayName = clientName
		}
		if displayName == "" {
			displayName = out.RedirectHost
		}
		if displayName == "" {
			displayName = approval.ClientID
		}

		refusal := ""
		switch {
		case !policy.enabled:
			refusal = "instance_mcp_disabled"
		case reverifyMCPApprovalPolicyTx(ctx, q, approval, policy) != nil:
			refusal = "client_not_allowed"
		case userEnabled == 0:
			refusal = "user_mcp_disabled"
		case policy.ceiling.IsAllZero():
			refusal = "admin_ceiling_empty"
		}

		out.InstanceMCPEnabled = policy.enabled
		out.UserMCPEnabled = userEnabled != 0
		out.AdminCeiling = policy.ceiling
		out.AdminCeilingEmpty = policy.ceiling.IsAllZero()
		out.RefusalReason = refusal
		out.SelectedPermissions = selectedPerms
		out.AllowedIdentityIDs = selectedIDs
		out.DisplayName = displayName
		out.SendingIdentities = identities
	}

	return out, nil
}

func reverifyMCPApprovalPolicyTx(ctx context.Context, q *sqlcgen.Queries, approval sqlcgen.OauthApproval, policy liveMCPPolicy) error {
	if strings.TrimSpace(approval.CimdMetadataJson) != "" {
		if policy.cimdMode == mcpRegistrationModeOff || !outbound.MatchCIMDMetadataAllowlist(approval.ClientID, policy.cimdAllowlist) {
			return ErrOAuthClient
		}
		if !outbound.MatchRedirectHostAllowlist(approval.RedirectUri, policy.redirectHostAllowlist, policy.loopbackRedirectsAllowed) {
			return ErrOAuthRedirect
		}
		return nil
	}
	row, err := q.GetOAuthClient(ctx, approval.ClientID)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrOAuthClient
	}
	if err != nil {
		return err
	}
	if row.Purpose != "mcp" {
		return ErrOAuthClient
	}
	if row.RegistrationType == "dcr" &&
		!outbound.MatchRedirectHostAllowlist(approval.RedirectUri, policy.redirectHostAllowlist, policy.loopbackRedirectsAllowed) {
		return ErrOAuthRedirect
	}
	return nil
}

func persistApprovedMCPClientTx(ctx context.Context, q *sqlcgen.Queries, approval sqlcgen.OauthApproval, nowStr string) error {
	if strings.TrimSpace(approval.CimdMetadataJson) == "" {
		return q.MarkOAuthClientApproved(ctx, sqlcgen.MarkOAuthClientApprovedParams{
			ApprovedAt: nullStr(nowStr),
			LastUsedAt: nullStr(nowStr),
			ID:         approval.ClientID,
		})
	}
	var snap CIMDApprovalSnapshot
	if err := json.Unmarshal([]byte(approval.CimdMetadataJson), &snap); err != nil {
		return err
	}
	if len(snap.RedirectURIs) == 0 {
		return ErrOAuthRedirect
	}
	hasLoopback := int64(0)
	for _, u := range snap.RedirectURIs {
		if outbound.IsLoopbackRedirectURI(u) {
			hasLoopback = 1
			break
		}
	}
	grants := normalizeMCPGrantTypes(snap.GrantTypes)
	_, err := q.UpsertMCPOAuthClient(ctx, sqlcgen.UpsertMCPOAuthClientParams{
		ID:               snap.ClientID,
		RedirectUri:      snap.RedirectURIs[0],
		Loopback:         hasLoopback,
		RedirectUrisJson: marshalStringSliceJSON(snap.RedirectURIs),
		RegistrationType: "cimd",
		ClientName:       snap.ClientName,
		ClientUri:        snap.ClientURI,
		LogoUri:          snap.LogoURI,
		MetadataOrigin:   snap.MetadataOrigin,
		GrantTypesJson:   marshalStringSliceJSON(grants),
		CreatedAt:        nowStr,
		ApprovedAt:       nullStr(nowStr),
		LastUsedAt:       nullStr(nowStr),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return ErrOAuthClient
	}
	return err
}

type validatedDCRMetadata struct {
	clientName   string
	clientURI    string
	logoURI      string
	redirectURIs []string
	grantTypes   []string
}

func validateDCRMetadataSyntax(req DCRRegistrationRequest) (validatedDCRMetadata, error) {
	if len(req.RedirectURIs) == 0 || len(req.RedirectURIs) > dcrMaxRedirectURIs {
		return validatedDCRMetadata{}, fmt.Errorf("%w: redirect_uris must contain between 1 and %d URIs", ErrDCRInvalidRedirectURI, dcrMaxRedirectURIs)
	}
	seenURIs := make(map[string]struct{}, len(req.RedirectURIs))
	uris := make([]string, 0, len(req.RedirectURIs))
	for _, raw := range req.RedirectURIs {
		if raw == "" || len(raw) > dcrMaxURILength {
			return validatedDCRMetadata{}, fmt.Errorf("%w: invalid redirect_uri length", ErrDCRInvalidRedirectURI)
		}
		if _, dup := seenURIs[raw]; dup {
			continue
		}
		seenURIs[raw] = struct{}{}
		uris = append(uris, raw)
	}

	// Public clients only ("none"), honoring SEP-3149 plural array if provided.
	if req.TokenEndpointAuthMethod != "" && req.TokenEndpointAuthMethod != "none" {
		return validatedDCRMetadata{}, fmt.Errorf("%w: only token_endpoint_auth_method \"none\" is supported", ErrDCRInvalidMetadata)
	}
	if req.TokenEndpointAuthMethodsSupported != nil && !slices.Contains(req.TokenEndpointAuthMethodsSupported, "none") {
		return validatedDCRMetadata{}, fmt.Errorf("%w: token_endpoint_auth_methods_supported must include \"none\"", ErrDCRInvalidMetadata)
	}

	grants := req.GrantTypes
	if len(grants) == 0 {
		grants = []string{"authorization_code", "refresh_token"}
	} else {
		seen := make(map[string]struct{}, len(grants))
		dedup := make([]string, 0, len(grants))
		hasAuthCode := false
		for _, g := range grants {
			switch g {
			case "authorization_code":
				hasAuthCode = true
			case "refresh_token":
			default:
				return validatedDCRMetadata{}, fmt.Errorf("%w: unsupported grant_type %q", ErrDCRInvalidMetadata, g)
			}
			if _, dup := seen[g]; !dup {
				seen[g] = struct{}{}
				dedup = append(dedup, g)
			}
		}
		if !hasAuthCode {
			return validatedDCRMetadata{}, fmt.Errorf("%w: grant_types must include authorization_code", ErrDCRInvalidMetadata)
		}
		grants = dedup
	}

	if len(req.ResponseTypes) > 0 {
		hasCode := false
		for _, rt := range req.ResponseTypes {
			if rt != "code" {
				return validatedDCRMetadata{}, fmt.Errorf("%w: unsupported response_type %q", ErrDCRInvalidMetadata, rt)
			}
			hasCode = true
		}
		if !hasCode {
			return validatedDCRMetadata{}, fmt.Errorf("%w: response_types must include code", ErrDCRInvalidMetadata)
		}
	}

	if strings.TrimSpace(req.Scope) != "" {
		if _, err := NormalizeOAuthScopesForPurpose("mcp", req.Scope); err != nil {
			return validatedDCRMetadata{}, fmt.Errorf("%w: scope must be \"mcp\"", ErrDCRInvalidMetadata)
		}
	}

	clientName := strings.TrimSpace(req.ClientName)
	if clientName != "" {
		if len(clientName) > 128 || !utf8.ValidString(clientName) || strings.ContainsFunc(clientName, unicode.IsControl) {
			return validatedDCRMetadata{}, fmt.Errorf("%w: client_name must be valid printable UTF-8 up to 128 bytes", ErrDCRInvalidMetadata)
		}
	}

	clientURI, err := validateOptionalDCRHTTPSURI(req.ClientURI, "client_uri")
	if err != nil {
		return validatedDCRMetadata{}, err
	}
	logoURI, err := validateOptionalDCRHTTPSURI(req.LogoURI, "logo_uri")
	if err != nil {
		return validatedDCRMetadata{}, err
	}

	return validatedDCRMetadata{
		clientName:   clientName,
		clientURI:    clientURI,
		logoURI:      logoURI,
		redirectURIs: uris,
		grantTypes:   grants,
	}, nil
}

func validateOptionalDCRHTTPSURI(raw, field string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if len(trimmed) > dcrMaxURILength || strings.ContainsFunc(trimmed, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) {
		return "", fmt.Errorf("%w: invalid %s", ErrDCRInvalidMetadata, field)
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || u.Scheme != "https" || u.Host == "" || u.User != nil || u.Fragment != "" {
		return "", fmt.Errorf("%w: %s must be an https:// URL", ErrDCRInvalidMetadata, field)
	}
	return trimmed, nil
}

func sanitizeCIMDClientName(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !utf8.ValidString(trimmed) {
		return ""
	}
	var b strings.Builder
	for _, r := range trimmed {
		if unicode.IsControl(r) {
			continue
		}
		if b.Len()+utf8.RuneLen(r) > 128 {
			break
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}

func sanitizeOptionalHTTPSURI(raw string) string {
	v, err := validateOptionalDCRHTTPSURI(raw, "uri")
	if err != nil {
		return ""
	}
	return v
}

func normalizeMCPGrantTypes(raw []string) []string {
	if len(raw) == 0 {
		return []string{"authorization_code", "refresh_token"}
	}
	out := make([]string, 0, len(raw))
	seen := make(map[string]struct{}, len(raw))
	for _, g := range raw {
		if g != "authorization_code" && g != "refresh_token" {
			continue
		}
		if _, dup := seen[g]; dup {
			continue
		}
		seen[g] = struct{}{}
		out = append(out, g)
	}
	if !slices.Contains(out, "authorization_code") {
		out = append([]string{"authorization_code"}, out...)
	}
	return out
}

func canonicalOAuthIssuer(cfg *config.Config) string {
	if cfg == nil {
		return ""
	}
	return strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
}

func buildOAuthCallbackURL(issuer, redirect, state, key, value string) string {
	params := url.Values{key: {value}}
	if issuer != "" {
		params.Set("iss", issuer)
	}
	if state != "" {
		params.Set("state", state)
	}
	base, _, _ := strings.Cut(redirect, "#")
	encoded := params.Encode()
	if encoded == "" {
		return base
	}
	sep := "?"
	if strings.Contains(base, "?") {
		if strings.HasSuffix(base, "?") || strings.HasSuffix(base, "&") {
			sep = ""
		} else {
			sep = "&"
		}
	}
	return base + sep + encoded
}
