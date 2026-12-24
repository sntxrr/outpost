package auth

import (
	"context"
	"database/sql"
	"net/http"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// SessionCookieName is the HTTP cookie name for web sessions on plain HTTP
	// Instances (and the one-release legacy fallback name on HTTPS Instances).
	// TODO(v1.2): remove the HTTPS legacy outpost_session fallback and reissue
	// after one release cycle (#793, #799).
	SessionCookieName = "outpost_session"
	// HostSessionCookieName is the __Host-prefixed cookie name for web sessions
	// on HTTPS Instances.
	HostSessionCookieName = "__Host-outpost_session"

	sessionTokenBytes = 32
)

// SessionCookieNameForHTTPS returns the canonical session cookie name for the
// given HTTPS configuration.
func SessionCookieNameForHTTPS(isHTTPS bool) string {
	if isHTTPS {
		return HostSessionCookieName
	}
	return SessionCookieName
}

// ResolveSessionCookieToken extracts the active browser session token from r.
// On HTTPS Instances it checks __Host-outpost_session first and falls back to
// legacy outpost_session only when __Host-outpost_session is absent or empty
// and exactly one non-empty outpost_session cookie is present (rejecting
// ambiguous duplicate legacy cookies so a sibling-subdomain cookie cannot win
// cookie ordering and be promoted into __Host-outpost_session).
func ResolveSessionCookieToken(r *http.Request, isHTTPS bool) (token string, isLegacy bool, ok bool) {
	if r == nil {
		return "", false, false
	}
	if isHTTPS {
		if cookie, err := r.Cookie(HostSessionCookieName); err == nil && strings.TrimSpace(cookie.Value) != "" {
			return cookie.Value, false, true
		}
		legacyCookies := r.CookiesNamed(SessionCookieName)
		if len(legacyCookies) != 1 || strings.TrimSpace(legacyCookies[0].Value) == "" {
			return "", false, false
		}
		return legacyCookies[0].Value, true, true
	}
	if cookie, err := r.Cookie(SessionCookieName); err == nil && strings.TrimSpace(cookie.Value) != "" {
		return cookie.Value, false, true
	}
	return "", false, false
}

// UseSecureCookies reports whether cookies emitted or resolved for r must use
// the Secure attribute (and __Host- prefix for session cookies).
//
// Verified HTTPS requests (direct TLS or trusted proxy X-Forwarded-Proto: https)
// and Instances configured with an https:// OUTPOST_PUBLIC_URL always use Secure
// cookies. Under OUTPOST_HTTPS_ENFORCEMENT=enforce, unprefixed non-Secure
// cookies are permitted solely on the permanent same-machine plain-http://
// loopback exception; under warn, existing plain-HTTP cookie behavior is
// preserved for the notice release.
func UseSecureCookies(r *http.Request, cfg *config.Config) bool {
	if cfg == nil {
		return httpx.IsSecureRequest(r, nil)
	}
	trusted := cfg.TrustedProxyPrefixes()
	if httpx.IsSecureRequest(r, trusted) || cfg.IsHTTPS() {
		return true
	}
	if cfg.HTTPSEnforced() {
		return !httpx.IsSameMachineLoopback(r, cfg.ParsedPublicURL(), trusted)
	}
	return false
}

// UseSecureCookiesContext is the context-based equivalent of UseSecureCookies
// for Huma handlers whose ctx was populated by httpx.TrustedProxyMiddleware.
func UseSecureCookiesContext(ctx context.Context, cfg *config.Config) bool {
	if cfg == nil {
		return httpx.IsSecureContext(ctx)
	}
	if httpx.IsSecureContext(ctx) || cfg.IsHTTPS() {
		return true
	}
	if cfg.HTTPSEnforced() {
		return !httpx.IsSameMachineLoopbackContext(ctx, cfg.ParsedPublicURL())
	}
	return false
}

func (s *Service) sessionCookieToken(r *http.Request) (string, bool) {
	var cfg *config.Config
	if s.cfgFn != nil {
		cfg = s.cfgFn()
	}
	token, _, ok := ResolveSessionCookieToken(r, UseSecureCookies(r, cfg))
	return token, ok
}

// Session represents a revocable server-side web session.
type Session struct {
	ID                string     `json:"id"`
	UserAgent         string     `json:"user_agent"`
	ClientIP          string     `json:"client_ip"`
	CreatedAt         time.Time  `json:"created_at"`
	LastSeenAt        time.Time  `json:"last_seen_at"`
	IdleExpiresAt     time.Time  `json:"idle_expires_at"`
	AbsoluteExpiresAt time.Time  `json:"absolute_expires_at"`
	StepUpAt          *time.Time `json:"step_up_at,omitempty"`
	Current           bool       `json:"current"`
}

type preparedSession struct {
	id       string
	rawToken string
	nowStr   string
	idleExp  time.Time
	absExp   time.Time
	clientIP string
	ua       string
	stepUpAt sql.NullString
}

// AuthenticateSession accepts only the browser session cookie.
// On HTTPS Instances it checks __Host-outpost_session first and falls back to
// legacy outpost_session only when __Host-outpost_session is absent or empty.
func (s *Service) AuthenticateSession(ctx context.Context, r *http.Request) (*authctx.Principal, error) {
	rawToken, ok := s.sessionCookieToken(r)
	if !ok {
		return nil, authctx.ErrUnauthenticated
	}

	tokenHash := hashOpaqueToken("session", rawToken)
	row, err := s.store.Queries().GetActiveSessionWithUserByTokenHash(ctx, tokenHash)
	if err != nil || row.UserStatus != "active" {
		return nil, authctx.ErrUnauthenticated
	}

	now := s.clock.Now().UTC()
	idleExp, err := parseTimestamp(row.IdleExpiresAt)
	if err != nil {
		return nil, authctx.ErrUnauthenticated
	}
	absExp, err := parseTimestamp(row.AbsoluteExpiresAt)
	if err != nil {
		return nil, authctx.ErrUnauthenticated
	}
	if !now.Before(idleExp) || !now.Before(absExp) {
		return nil, authctx.ErrUnauthenticated
	}

	// Slide idle expiration forward on activity (capped at absolute expiration).
	lastSeen, _ := parseTimestamp(row.LastSeenAt)
	idleDur, _ := s.sessionDurations()
	newIdleExp := now.Add(idleDur)
	if newIdleExp.After(absExp) {
		newIdleExp = absExp
	}
	if now.After(lastSeen) || newIdleExp.After(idleExp) {
		if err := s.store.WriteQueries().TouchSession(ctx, sqlcgen.TouchSessionParams{
			LastSeenAt:    db.FormatTime(now),
			IdleExpiresAt: db.FormatTime(newIdleExp),
			ID:            row.ID,
		}); err == nil {
			idleExp = newIdleExp
		}
	}

	effectiveExp := idleExp
	if absExp.Before(effectiveExp) {
		effectiveExp = absExp
	}

	var stepUpAt *time.Time
	if row.StepUpAt.Valid && row.StepUpAt.String != "" {
		if t, perr := parseTimestamp(row.StepUpAt.String); perr == nil {
			stepUpAt = &t
		}
	}

	return &authctx.Principal{
		UserID:                 row.UserID,
		WorkspaceID:            row.WorkspaceID,
		IsAdmin:                row.IsAdmin != 0,
		AuthKind:               authctx.AuthKindSession,
		TokenID:                row.ID,
		DeviceName:             authctx.FormatBrowserDeviceLabel(row.UserAgent),
		ExpiresAt:              &effectiveExp,
		SessionCookieExpiresAt: &absExp,
		StepUpAt:               stepUpAt,
	}, nil
}

// Logout revokes the current session, disconnects any live SSE streams bound to
// that session, clears session-bound OAuth families, pending approvals, and
// unexchanged authorization codes (leaving session-decoupled MCP OAuth families
// intact), and writes an audit_logs entry.
func (s *Service) Logout(ctx context.Context, userID, workspaceID, sessionID, clientIP string) error {
	nowStr := db.FormatTime(s.clock.Now())
	var (
		families    []RevokedOAuthFamily
		pushChanges []wsync.Change
	)
	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if _, rerr := q.RevokeSessionByIDForUser(ctx, sqlcgen.RevokeSessionByIDForUserParams{
			RevokedAt: sql.NullString{String: nowStr, Valid: true},
			ID:        sessionID,
			UserID:    userID,
		}); rerr != nil {
			return rerr
		}
		var err error
		families, err = teardownSessionOAuthFamiliesTx(ctx, q, userID, sessionID, oauthTeardownParams{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Reason:      OAuthTeardownReasonSessionRevoked,
			ClientIP:    clientIP,
			NowStr:      nowStr,
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		})
		if err != nil {
			return err
		}
		if err := deletePendingOAuthForSessionTx(ctx, tx, sessionID); err != nil {
			return err
		}
		if err := q.DeleteSessionMobilePairingCodes(ctx, sessionID); err != nil {
			return err
		}
		if err := deletePushSubscriptionsForSessionTx(ctx, q, s.clock, userID, sessionID, &pushChanges); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Action:      "auth.logout",
			TargetType:  "session",
			TargetID:    sessionID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return err
	}
	s.disconnectCredential(sessionID, OAuthTeardownReasonLogout)
	s.finishOAuthFamilyTeardown(families)
	s.notifyWorkspaceChanges(pushChanges)
	return nil
}

// ListSessions returns keyset-paginated active sessions belonging to userID.
func (s *Service) ListSessions(ctx context.Context, userID, currentSessionID, rawCursor string, limit int) (pagination.Page[Session], error) {
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[Session]{}, err
	}
	nowStr := db.FormatTime(s.clock.Now())

	var rows []sqlcgen.Session
	if strings.TrimSpace(rawCursor) == "" {
		rows, err = s.store.Queries().ListActiveSessionsFirstPage(ctx, sqlcgen.ListActiveSessionsFirstPageParams{
			UserID:            userID,
			IdleExpiresAt:     nowStr,
			AbsoluteExpiresAt: nowStr,
			Limit:             int64(normLimit + 1),
		})
	} else {
		cur, cerr := pagination.DecodeCursor(rawCursor)
		if cerr != nil {
			return pagination.Page[Session]{}, cerr
		}
		rows, err = s.store.Queries().ListActiveSessionsAfterCursor(ctx, sqlcgen.ListActiveSessionsAfterCursorParams{
			UserID:            userID,
			IdleExpiresAt:     nowStr,
			AbsoluteExpiresAt: nowStr,
			CreatedAt:         cur.Timestamp,
			CreatedAt_2:       cur.Timestamp,
			ID:                cur.ID,
			Limit:             int64(normLimit + 1),
		})
	}
	if err != nil {
		return pagination.Page[Session]{}, err
	}

	items := make([]Session, 0, len(rows))
	rawByID := make(map[string]string, len(rows))
	for _, r := range rows {
		items = append(items, sessionFromRow(r, currentSessionID))
		rawByID[r.ID] = r.CreatedAt
	}

	return pagination.BuildPage(items, normLimit, func(sess Session) pagination.Cursor {
		return pagination.Cursor{
			Timestamp: rawByID[sess.ID],
			ID:        sess.ID,
		}
	})
}

// RevokeSession revokes sessionID if and only if it belongs to userID.
// Unknown or cross-User session IDs return ErrNotFound.
func (s *Service) RevokeSession(ctx context.Context, userID, workspaceID, sessionID, clientIP string) error {
	return s.revokeSession(ctx, nil, userID, workspaceID, sessionID, clientIP)
}

func (s *Service) revokeSession(ctx context.Context, p *authctx.Principal, userID, workspaceID, sessionID, clientIP string) error {
	if !id.IsValid(id.PrefixSession, sessionID) {
		return ErrNotFound
	}
	nowStr := db.FormatTime(s.clock.Now())
	var (
		families    []RevokedOAuthFamily
		pushChanges []wsync.Change
	)
	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if p != nil {
			if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				return err
			}
		}
		n, rerr := q.RevokeSessionByIDForUser(ctx, sqlcgen.RevokeSessionByIDForUserParams{
			RevokedAt: sql.NullString{String: nowStr, Valid: true},
			ID:        sessionID,
			UserID:    userID,
		})
		if rerr != nil {
			return rerr
		}
		if n == 0 {
			return ErrNotFound
		}
		var err error
		families, err = teardownSessionOAuthFamiliesTx(ctx, q, userID, sessionID, oauthTeardownParams{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Reason:      OAuthTeardownReasonSessionRevoked,
			ClientIP:    clientIP,
			NowStr:      nowStr,
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		})
		if err != nil {
			return err
		}
		if err := deletePendingOAuthForSessionTx(ctx, tx, sessionID); err != nil {
			return err
		}
		if err := q.DeleteSessionMobilePairingCodes(ctx, sessionID); err != nil {
			return err
		}
		if err := deletePushSubscriptionsForSessionTx(ctx, q, s.clock, userID, sessionID, &pushChanges); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Action:      "auth.session_revoked",
			TargetType:  "session",
			TargetID:    sessionID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return err
	}
	s.disconnectCredential(sessionID, OAuthTeardownReasonSessionRevoked)
	s.finishOAuthFamilyTeardown(families)
	s.notifyWorkspaceChanges(pushChanges)
	return nil
}

// deletePendingOAuthForSessionTx deletes session-bound pending OAuth approvals
// and unexchanged authorization codes (family_id IS NULL) when a browser
// session ends. Already-exchanged codes retain their rows until expiry so
// code-replay detection continues to revoke their families.
func deletePendingOAuthForSessionTx(ctx context.Context, tx *sql.Tx, sessionID string) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM oauth_approvals WHERE session_id = ?`, sessionID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM oauth_auth_codes WHERE session_id = ? AND family_id IS NULL`, sessionID); err != nil {
		return err
	}
	return nil
}

func (s *Service) prepareSession(now time.Time, clientIP, userAgent string) (*preparedSession, error) {
	rawToken, err := generateOpaqueToken(sessionTokenBytes)
	if err != nil {
		return nil, err
	}
	sessID, err := id.New(id.PrefixSession)
	if err != nil {
		return nil, err
	}
	idleDur, maxDur := s.sessionDurations()
	return &preparedSession{
		id:       sessID,
		rawToken: rawToken,
		nowStr:   db.FormatTime(now),
		idleExp:  now.Add(idleDur),
		absExp:   now.Add(maxDur),
		clientIP: strings.TrimSpace(clientIP),
		ua:       sanitizeUserAgent(userAgent),
		stepUpAt: nullStr(db.FormatTime(now)),
	}, nil
}

func createSessionInTx(ctx context.Context, q *sqlcgen.Queries, userID, workspaceID string, ps *preparedSession) (Session, error) {
	sRow, err := q.InsertSession(ctx, sqlcgen.InsertSessionParams{
		ID:                ps.id,
		UserID:            userID,
		WorkspaceID:       workspaceID,
		TokenHash:         hashOpaqueToken("session", ps.rawToken),
		UserAgent:         ps.ua,
		ClientIp:          ps.clientIP,
		CreatedAt:         ps.nowStr,
		LastSeenAt:        ps.nowStr,
		IdleExpiresAt:     db.FormatTime(ps.idleExp),
		AbsoluteExpiresAt: db.FormatTime(ps.absExp),
		StepUpAt:          ps.stepUpAt,
	})
	if err != nil {
		return Session{}, err
	}
	return sessionFromRow(sRow, sRow.ID), nil
}

func (s *Service) sessionDurations() (idle, max time.Duration) {
	idleDays := 30
	maxDays := 90
	if cfg := s.cfgFn(); cfg != nil {
		if cfg.AuthSessionIdleDays > 0 {
			idleDays = cfg.AuthSessionIdleDays
		}
		if cfg.AuthSessionMaxDays > 0 {
			maxDays = cfg.AuthSessionMaxDays
		}
	}
	if maxDays < idleDays {
		maxDays = idleDays
	}
	return time.Duration(idleDays) * 24 * time.Hour, time.Duration(maxDays) * 24 * time.Hour
}

func sessionFromRow(r sqlcgen.Session, currentSessionID string) Session {
	createdAt, _ := parseTimestamp(r.CreatedAt)
	lastSeenAt, _ := parseTimestamp(r.LastSeenAt)
	idleExp, _ := parseTimestamp(r.IdleExpiresAt)
	absExp, _ := parseTimestamp(r.AbsoluteExpiresAt)
	var stepUp *time.Time
	if r.StepUpAt.Valid && r.StepUpAt.String != "" {
		if t, err := parseTimestamp(r.StepUpAt.String); err == nil {
			stepUp = &t
		}
	}
	return Session{
		ID:                r.ID,
		UserAgent:         r.UserAgent,
		ClientIP:          r.ClientIp,
		CreatedAt:         createdAt,
		LastSeenAt:        lastSeenAt,
		IdleExpiresAt:     idleExp,
		AbsoluteExpiresAt: absExp,
		StepUpAt:          stepUp,
		Current:           currentSessionID != "" && r.ID == currentSessionID,
	}
}
