package auth

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var (
	ErrAdminRequired  = errors.New("Admin access required")
	ErrStepUpRequired = errors.New("recent re-authentication required for this action")
)

// AuthorizeMutation rechecks authorization in the same write transaction as the
// mutation so a concurrent suspension, role change, MCP permission change, or
// credential revocation wins when it commits first.
func (s *Service) AuthorizeMutation(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	row, err := q.GetUserWithWorkspaceByID(ctx, p.UserID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (row.Status != "active" || row.WorkspaceID != p.WorkspaceID)) {
		return authctx.ErrUnauthenticated
	}
	if err != nil {
		return err
	}
	if p.AuthKind == authctx.AuthKindMCP {
		if admin {
			return ErrAdminRequired
		}
		if stepUp {
			return ErrStepUpRequired
		}
		return s.checkMCPPrincipal(ctx, q, p)
	}
	if admin && (row.IsAdmin == 0 || !p.HasScope(ScopeAdmin)) {
		return ErrAdminRequired
	}
	if p.AuthKind != authctx.AuthKindSession {
		if stepUp {
			return ErrStepUpRequired
		}
		return s.checkOAuthPrincipal(ctx, q, p)
	}
	now := s.clock.Now().UTC()
	session, err := q.GetUsableSession(ctx, sqlcgen.GetUsableSessionParams{
		ID: p.TokenID, UserID: p.UserID, WorkspaceID: p.WorkspaceID, Now: db.FormatTime(now),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return authctx.ErrUnauthenticated
	}
	if err != nil {
		return err
	}
	if stepUp {
		checked := *p
		at, _ := parseTimestamp(session.StepUpAt.String)
		checked.StepUpAt = &at
		if !IsStepUpValidAt(&checked, now) {
			return ErrStepUpRequired
		}
	}
	return nil
}

// SessionStillActive rechecks a session after an SSE subscriber registers,
// covering revocation between HTTP authentication and stream registration.
func (s *Service) SessionStillActive(ctx context.Context, p *authctx.Principal) bool {
	if p == nil || p.AuthKind == authctx.AuthKindMCP {
		return false
	}
	if p.AuthKind != authctx.AuthKindSession {
		return s.checkOAuthPrincipal(ctx, s.store.Queries(), p) == nil
	}
	_, err := s.store.Queries().GetUsableSession(ctx, sqlcgen.GetUsableSessionParams{
		ID: p.TokenID, UserID: p.UserID, WorkspaceID: p.WorkspaceID, Now: db.FormatTime(s.clock.Now()),
	})
	return err == nil
}

// AdminSessionStillActive rechecks both session validity and current active
// Admin role for Admin-only SSE streams.
func (s *Service) AdminSessionStillActive(ctx context.Context, p *authctx.Principal) bool {
	if p == nil || !p.IsAdmin || !p.HasScope(ScopeAdmin) {
		return false
	}
	row, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, p.UserID)
	if err != nil || row.Status != "active" || row.WorkspaceID != p.WorkspaceID || row.IsAdmin == 0 {
		return false
	}
	return s.SessionStillActive(ctx, p)
}

func (s *Service) checkOAuthPrincipal(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
	row, err := q.GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: p.TokenID, Kind: "access"})
	if err == nil && row.Purpose == "api" && strings.TrimSpace(row.Resource) == "" && !hasOAuthScope(row.Scopes, ScopeMCP) &&
		row.UserID == p.UserID && row.WorkspaceID == p.WorkspaceID &&
		row.FamilyID == p.OAuthFamilyID &&
		(p.OAuthClientID == "" || row.ClientID == p.OAuthClientID) &&
		row.ExpiresAt > db.FormatTime(s.clock.Now()) {
		if _, serr := NormalizeOAuthScopesForClient(row.ClientID, "api", row.Scopes); serr == nil {
			return nil
		}
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return authctx.ErrUnauthenticated
}

// requireCurrentCredentials prevents login work that started before a reset or
// suspension from creating a new session or challenge after revocation.
func requireCurrentCredentials(ctx context.Context, q *sqlcgen.Queries, userID string, generation int64) error {
	row, err := q.GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrInvalidCredentials
	}
	if err != nil {
		return err
	}
	if row.Status != "active" {
		return ErrUserSuspended
	}
	if row.AuthGeneration != generation {
		return ErrInvalidCredentials
	}
	return nil
}
