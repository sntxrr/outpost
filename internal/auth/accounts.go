package auth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	ErrAlreadyExists            = errors.New("email or username already exists")
	ErrLastAdmin                = errors.New("at least one active Admin is required")
	ErrRegistrationClosed       = errors.New("open registration is disabled")
	ErrInvalidAccountLink       = errors.New("link is invalid, expired, or already used")
	ErrInviteNotRenewable       = errors.New("only pending or expired invites can be renewed")
	ErrInviteStoragePurged      = errors.New("invite storage assignment was purged")
	ErrInviteStorageUnavailable = errors.New("invite storage unavailable")
)

type storageProvisionError struct {
	err error
}

func (e *storageProvisionError) Error() string { return e.err.Error() }
func (e *storageProvisionError) Unwrap() error { return e.err }

type NewAccount struct {
	Email       string             `json:"email" format:"email" maxLength:"254"`
	Username    string             `json:"username,omitempty" maxLength:"64"`
	DisplayName string             `json:"display_name,omitempty" maxLength:"128"`
	Password    string             `json:"password" minLength:"8" maxLength:"1024"`
	Storage     *StorageAssignment `json:"storage,omitempty" doc:"Optional Storage Backend override for the new Workspace. Omit or use backend \"default\" for the Instance default."`
}

type preparedAccount struct {
	email, username, displayName, passwordHash string
}

func (s *Service) prepareAccount(input NewAccount) (preparedAccount, error) {
	var prepared preparedAccount
	var err error
	if input.Email != "" {
		prepared.email, err = normalizeAndValidateEmail(input.Email)
		if err != nil {
			return prepared, err
		}
	}
	if input.Username != "" {
		prepared.username, err = normalizeAndValidateUsername(input.Username)
		if err != nil {
			return prepared, err
		}
	}
	// A blank display name falls back to the username later; any other name
	// follows the same rule as a User changing their own.
	if strings.TrimSpace(input.DisplayName) != "" {
		if prepared.displayName, err = NormalizeDisplayName(input.DisplayName); err != nil {
			return prepared, err
		}
	}
	if err := ValidatePassword(input.Password); err != nil {
		return prepared, err
	}
	prepared.passwordHash, err = HashPassword(input.Password, s.argon2)
	return prepared, err
}

func (s *Service) insertAccount(ctx context.Context, q *sqlcgen.Queries, input preparedAccount, now string) (User, error) {
	user, _, err := s.insertAccountWithStorage(ctx, q, "", input, nil, now)
	return user, err
}

func (s *Service) insertAccountWithStorage(ctx context.Context, q *sqlcgen.Queries, wsID string, input preparedAccount, preparedStorage PreparedStorageAssignment, now string) (User, func(), error) {
	var user User
	if input.username == "" {
		var err error
		input.username, err = normalizeAndValidateUsername(deriveUsernameFromEmail(input.email))
		if err != nil {
			return user, nil, err
		}
	}
	if input.displayName == "" {
		input.displayName = input.username
	}
	userID, err := id.New(id.PrefixUser)
	if err != nil {
		return user, nil, err
	}
	if wsID == "" {
		wsID, err = newInternalID("wsp")
		if err != nil {
			return user, nil, err
		}
	}
	user, postCommit, err := s.provisionAccountWithStorage(ctx, q, wsID, sqlcgen.InsertUserParams{
		ID: userID, Email: input.email, Username: input.username, DisplayName: input.displayName,
		PasswordHash: nullStr(input.passwordHash), Status: "active", StorageSlug: buildStorageSlug(input.username, userID),
		CreatedAt: now, UpdatedAt: now,
	}, preparedStorage)
	if errors.Is(mapSetupWriteErr(err), ErrAlreadyInitialized) {
		return User{}, nil, ErrAlreadyExists
	}
	return user, postCommit, err
}

func (s *Service) provisionAccount(ctx context.Context, q *sqlcgen.Queries, workspaceID string, input sqlcgen.InsertUserParams) (User, error) {
	user, _, err := s.provisionAccountWithStorage(ctx, q, workspaceID, input, nil)
	return user, err
}

func (s *Service) provisionAccountWithStorage(ctx context.Context, q *sqlcgen.Queries, workspaceID string, input sqlcgen.InsertUserParams, preparedStorage PreparedStorageAssignment) (User, func(), error) {
	if s.drive != nil {
		slug, err := s.drive.AllocateSlug(ctx, q, input.Username)
		if err != nil {
			return User{}, nil, err
		}
		input.StorageSlug = slug
	}
	row, err := q.InsertUser(ctx, input)
	if err != nil {
		return User{}, nil, err
	}
	workspace, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
		ID: workspaceID, UserID: input.ID, CreatedAt: input.CreatedAt,
	})
	if err != nil {
		return User{}, nil, err
	}
	if err := s.crypto.EnsureUserDEKTx(ctx, q, input.ID); err != nil {
		return User{}, nil, err
	}
	var postCommit func()
	if s.drive != nil {
		if preparedStorage != nil {
			postCommit, err = s.drive.ProvisionNewWithStorageTx(ctx, q, input.ID, workspace.ID, input.StorageSlug, preparedStorage)
			if err != nil {
				return User{}, nil, &storageProvisionError{err: err}
			}
		} else if err := s.drive.ProvisionNewTx(ctx, q, workspace.ID, input.StorageSlug); err != nil {
			return User{}, nil, err
		}
	}
	for _, provision := range s.provisioners {
		if err := provision(ctx, q, workspace.ID); err != nil {
			return User{}, nil, err
		}
	}
	return userFromInsertRow(row, workspace.ID), postCommit, nil
}

func (s *Service) CreateUser(ctx context.Context, p *authctx.Principal, input NewAccount, clientIP string) (User, error) {
	var user User
	if strings.TrimSpace(input.Email) == "" {
		return user, fmt.Errorf("%w: email is required", ErrValidation)
	}
	prepared, err := s.prepareAccount(input)
	if err != nil {
		return user, err
	}
	var preparedStorage PreparedStorageAssignment
	if input.Storage != nil {
		// Authorize Admin + step-up before any local directory or outbound S3 probe.
		if err := s.AuthorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
			return user, err
		}
		// Reject duplicate email or username before running a 15s S3 probe.
		// InsertUser inside WriteTx remains the authoritative uniqueness guard.
		checkUsername := prepared.username
		if checkUsername == "" {
			checkUsername, err = normalizeAndValidateUsername(deriveUsernameFromEmail(prepared.email))
			if err != nil {
				return user, err
			}
		}
		if _, lookupErr := s.store.Queries().GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
			Email: prepared.email, Username: checkUsername,
		}); lookupErr == nil {
			return user, ErrAlreadyExists
		} else if !errors.Is(lookupErr, sql.ErrNoRows) {
			return user, lookupErr
		}
		if s.drive == nil {
			if !input.Storage.IsDefault() {
				return user, fmt.Errorf("%w: Workspace storage overrides require Drive", ErrValidation)
			}
		} else {
			preparedStorage, err = s.drive.PrepareStorageAssignment(ctx, *input.Storage)
			if err != nil {
				return user, err
			}
		}
	}
	wsID, err := newInternalID("wsp")
	if err != nil {
		return user, err
	}
	runCreate := func() error {
		var postCommit func()
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
				return err
			}
			now := db.FormatTime(s.clock.Now())
			var err error
			user, postCommit, err = s.insertAccountWithStorage(ctx, q, wsID, prepared, preparedStorage, now)
			if err != nil {
				return err
			}
			if err := insertAuditLog(ctx, q, now, userAudit(p.UserID, user, "admin.user_created", clientIP)); err != nil {
				return err
			}
			if preparedStorage != nil {
				if err := insertAuditLog(ctx, q, now, auditEntry{
					ActorType:  "user",
					ActorID:    p.UserID,
					Action:     "admin.workspace_storage_updated",
					TargetType: "workspace",
					TargetID:   user.WorkspaceID,
					ClientIP:   clientIP,
					Metadata:   map[string]any{"backend": input.Storage.EffectiveBackend()},
				}); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
		if postCommit != nil {
			postCommit()
		}
		return nil
	}
	if preparedStorage != nil {
		err = s.drive.WithStorageProvisioningLock(wsID, runCreate)
	} else {
		err = runCreate()
	}
	return user, err
}

func (s *Service) ListUsers(ctx context.Context, cursor string, limit int, search string) (pagination.Page[User], error) {
	var page pagination.Page[User]
	position, size, err := accountPage(cursor, limit, id.PrefixUser)
	if err != nil {
		return page, err
	}
	rows, err := s.store.Queries().ListAdminUsers(ctx, sqlcgen.ListAdminUsersParams{
		BeforeTime: position.Timestamp, BeforeID: position.ID, PageSize: int64(size + 1), Search: strings.ToLower(strings.TrimSpace(search)),
	})
	if err != nil {
		return page, err
	}
	return pageViews(rows, size, func(row sqlcgen.ListAdminUsersRow) pagination.Cursor {
		return pagination.Cursor{Timestamp: row.CreatedAt, ID: row.ID}
	}, func(row sqlcgen.ListAdminUsersRow) User {
		created, _ := parseTimestamp(row.CreatedAt)
		updated, _ := parseTimestamp(row.UpdatedAt)
		return User{ID: row.ID, WorkspaceID: row.WorkspaceID, Email: row.Email, Username: row.Username,
			DisplayName: row.DisplayName, IsAdmin: row.IsAdmin != 0, Status: row.Status, TOTPEnabled: row.TotpEnabled != 0,
			CreatedAt: created, UpdatedAt: updated}
	})
}

func accountPage(raw string, limit int, prefix id.Prefix) (pagination.Cursor, int, error) {
	limit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Cursor{}, 0, err
	}
	if raw == "" {
		return pagination.Cursor{Timestamp: "~", ID: "~"}, limit, nil
	}
	cursor, err := pagination.DecodeCursor(raw)
	if err != nil {
		return cursor, 0, err
	}
	if _, err := parseTimestamp(cursor.Timestamp); err != nil || !id.IsValid(prefix, cursor.ID) {
		return cursor, 0, pagination.ErrInvalidCursor
	}
	return cursor, limit, nil
}

func pageViews[Row, View any](rows []Row, limit int, key func(Row) pagination.Cursor, view func(Row) View) (pagination.Page[View], error) {
	page, err := pagination.BuildPage(rows, limit, key)
	out := pagination.Page[View]{Items: make([]View, 0, len(page.Items)), HasMore: page.HasMore, NextCursor: page.NextCursor}
	for _, row := range page.Items {
		out.Items = append(out.Items, view(row))
	}
	return out, err
}

type AdminUserPatch struct {
	IsAdmin *bool   `json:"is_admin,omitempty"`
	Status  *string `json:"status,omitempty" enum:"active,suspended"`
}

func (s *Service) UpdateUser(ctx context.Context, p *authctx.Principal, userID string, patch AdminUserPatch, clientIP string) (User, error) {
	var user User
	var suspended bool
	var adminRevoked bool
	var revokedAPI []RevokedOAuthFamily
	var revokedMCP []string
	var pushChanges []wsync.Change
	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		row, err := findAccount(ctx, q, userID)
		if err != nil {
			return err
		}
		user = row.toPublic()
		before := user
		if patch.Status != nil {
			user.Status = *patch.Status
			if user.Status != "active" && user.Status != "suspended" {
				return fmt.Errorf("%w: invalid User status", ErrValidation)
			}
		}
		if patch.IsAdmin != nil {
			user.IsAdmin = *patch.IsAdmin
		}
		if before.IsAdmin == user.IsAdmin && before.Status == user.Status {
			return nil
		}
		if !user.IsAdmin || user.Status != "active" {
			if err := protectLastAdmin(ctx, q, row); err != nil {
				return err
			}
		}
		user.UpdatedAt = s.clock.Now().UTC()
		now := db.FormatTime(user.UpdatedAt)
		isAdmin := int64(0)
		if user.IsAdmin {
			isAdmin = 1
		}
		if err := q.UpdateAdminUser(ctx, sqlcgen.UpdateAdminUserParams{
			ID: user.ID, IsAdmin: isAdmin, Status: user.Status, UpdatedAt: now,
		}); err != nil {
			return err
		}
		suspended = before.Status != user.Status && user.Status == "suspended"
		adminRevoked = before.IsAdmin && !user.IsAdmin
		if suspended {
			if err := q.InvalidateUserShareUnlocks(ctx, user.ID); err != nil {
				return err
			}
			// Omit the Admin's ClientIP from the User's workspace-scoped
			// auth.oauth_family_revoked entries so User Security Activity never
			// exposes an Admin's IP (admin.user_suspended retains clientIP).
			revokedAPI, revokedMCP, err = revokeAccountCredentials(ctx, q, user.ID, user.WorkspaceID, now, oauthTeardownParams{
				WorkspaceID: user.WorkspaceID,
				ActorType:   "user",
				ActorID:     p.UserID,
				Reason:      OAuthTeardownReasonUserSuspended,
				NowStr:      now,
				Clock:       s.clock,
				PushChanges: &pushChanges,
				TxHook:      s.pushRelayTxHook(),
			})
			if err != nil {
				return err
			}
			// Upgrade any previously locked Outpost Drive devices to full wipe
			// inside the same transaction so suspended Users' offline laptops
			// always execute terminal wipe within 90 days (ADR-0039).
			if err := upgradeUserLockedDriveRevocationsToWipeTx(ctx, q, user.ID, user.UpdatedAt, now); err != nil {
				return err
			}
			if err := q.SetUserMCPEnabled(ctx, sqlcgen.SetUserMCPEnabledParams{
				McpEnabled: 0,
				UpdatedAt:  now,
				ID:         user.ID,
			}); err != nil {
				return err
			}
			// Every pending_approval Outbox row is MCP-staged; delete all of
			// them atomically inside the suspend transaction.
			if _, err := tx.ExecContext(ctx, `DELETE FROM mail_outbox WHERE workspace_id = ? AND status = 'pending_approval'`, user.WorkspaceID); err != nil {
				return err
			}
		}
		if before.Status != user.Status {
			action := "admin.user_unsuspended"
			if suspended {
				action = "admin.user_suspended"
			}
			if err := insertAuditLog(ctx, q, now, userAudit(p.UserID, user, action, clientIP)); err != nil {
				return err
			}
		}
		if before.IsAdmin != user.IsAdmin {
			action := "admin.role_revoked"
			if user.IsAdmin {
				action = "admin.role_granted"
			}
			return insertAuditLog(ctx, q, now, userAudit(p.UserID, user, action, clientIP))
		}
		return nil
	})
	if err == nil && suspended {
		s.finishOAuthFamilyTeardown(revokedAPI)
		for _, fam := range revokedMCP {
			s.disconnectCredential(fam, OAuthTeardownReasonUserSuspended)
		}
		s.disconnectWorkspace(user.WorkspaceID)
		s.notifyWorkspaceChanges(pushChanges)
	}
	if err == nil && adminRevoked {
		s.disconnectAdmin(user.WorkspaceID)
	}
	return user, err
}

func (s *Service) DeleteUser(ctx context.Context, p *authctx.Principal, userID, clientIP string) error {
	var workspaceID string
	var revokedAPI []RevokedOAuthFamily
	var revokedMCP []string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		row, err := findAccount(ctx, q, userID)
		if err != nil {
			return err
		}
		if err := protectLastAdmin(ctx, q, row); err != nil {
			return err
		}
		workspaceID = row.WorkspaceID
		if s.drive != nil {
			if err := s.drive.RequireIdleS3StorageTx(ctx, q, workspaceID); err != nil {
				return err
			}
		}
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		// Tear down OAuth families explicitly BEFORE q.DeleteAccount so audit
		// entries, Wave 2 Push Relay hooks, and post-commit SSE disconnects
		// run instead of silent ON DELETE CASCADE. Omit the Admin's ClientIP
		// from workspace-scoped auth entries (admin.user_deleted retains it).
		revokedAPI, err = teardownAllAPIOAuthFamiliesForUserTx(ctx, q, userID, oauthTeardownParams{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     p.UserID,
			Reason:      OAuthTeardownReasonUserDeleted,
			NowStr:      nowStr,
			Clock:       s.clock,
			TxHook:      s.pushRelayTxHook(),
		})
		if err != nil {
			return err
		}
		// Upgrade any previously locked Outpost Drive devices to full wipe
		// inside the same transaction before q.DeleteAccount so deleted Users'
		// offline laptops always execute terminal wipe within 90 days (ADR-0039).
		if err := upgradeUserLockedDriveRevocationsToWipeTx(ctx, q, userID, now, nowStr); err != nil {
			return err
		}
		revokedMCP, err = q.DeleteUserMCPOAuthFamilies(ctx, userID)
		if err != nil {
			return err
		}
		for _, remove := range []func(context.Context, string) error{
			q.DeleteWorkspaceIdempotencyKeys, q.DeleteWorkspaceChanges, q.DeleteWorkspaceSyncState,
		} {
			if err := remove(ctx, workspaceID); err != nil {
				return err
			}
		}
		if err := q.DeleteWorkspaceJobs(ctx, nullStr(workspaceID)); err != nil {
			return err
		}
		if s.drive != nil {
			if err := s.drive.DeleteWorkspaceSearchIndexTx(ctx, q, workspaceID); err != nil {
				return err
			}
		}
		if err := q.DeleteUserInviteStorageAssignments(ctx, row.Email); err != nil {
			return err
		}
		if err := q.DeleteUserInvites(ctx, row.Email); err != nil {
			return err
		}
		if err := q.DeleteEncryptionKey(ctx, userID); err != nil {
			return err
		}
		if err := q.DeleteAccount(ctx, userID); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			ActorType: "user", ActorID: p.UserID, Action: "admin.user_deleted", TargetType: "user", TargetID: userID, ClientIP: clientIP,
		})
	})
	if err == nil {
		s.crypto.ForgetUserDEK(userID)
		if s.drive != nil {
			if rmErr := s.drive.DeleteWorkspaceScratchpad(workspaceID); rmErr != nil && s.logger != nil {
				s.logger.WarnContext(ctx, "failed to remove deleted Workspace Scratchpad file", "workspace_id", workspaceID, "error", rmErr)
			}
		}
		s.finishOAuthFamilyTeardown(revokedAPI)
		for _, fam := range revokedMCP {
			s.disconnectCredential(fam, OAuthTeardownReasonUserDeleted)
		}
		s.disconnectWorkspace(workspaceID)
	}
	return err
}

func findAccount(ctx context.Context, q *sqlcgen.Queries, userID string) (userRecord, error) {
	row, err := q.GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return userRecord{}, ErrNotFound
	}
	return userRecordFromByIDRow(row), err
}

func protectLastAdmin(ctx context.Context, q *sqlcgen.Queries, row userRecord) error {
	if !row.IsAdmin || row.Status != "active" {
		return nil
	}
	count, err := q.CountActiveAdmins(ctx)
	if err == nil && count <= 1 {
		return ErrLastAdmin
	}
	return err
}

// revokeAccountCredentials revokes all active sessions, App Passwords, OAuth
// families (API via unified teardown and MCP via DeleteUserMCPOAuthFamilies),
// MCP Access Tokens, and pending MCP approvals/codes for userID. Shared by
// User suspension, password/TOTP recovery links, and offline break-glass CLI
// so compromised-account recovery never leaves static MCP tokens active while
// preserving users.mcp_enabled on recovery (suspension resets mcp_enabled
// explicitly in its own branch).
func revokeAccountCredentials(ctx context.Context, q *sqlcgen.Queries, userID, workspaceID, now string, teardown oauthTeardownParams) ([]RevokedOAuthFamily, []string, error) {
	if err := q.RevokeUserSessions(ctx, sqlcgen.RevokeUserSessionsParams{UserID: userID, RevokedAt: nullStr(now)}); err != nil {
		return nil, nil, err
	}
	for _, revoke := range []func(context.Context, string) error{
		q.DeleteUserAppPasswords, q.DeleteUserMFAChallenges, q.DeleteUserResetLinks, q.DeleteUserMobilePairingCodes,
	} {
		if err := revoke(ctx, userID); err != nil {
			return nil, nil, err
		}
	}
	revokedAPI, err := teardownAllAPIOAuthFamiliesForUserTx(ctx, q, userID, teardown)
	if err != nil {
		return nil, nil, err
	}
	revokedMCP, err := q.DeleteUserMCPOAuthFamilies(ctx, userID)
	if err != nil {
		return nil, nil, err
	}
	if _, err := q.DeleteUserMCPAccessTokens(ctx, userID); err != nil {
		return nil, nil, err
	}
	if _, err := q.DeleteUserPendingMCPApprovals(ctx, userID); err != nil {
		return nil, nil, err
	}
	if _, err := q.DeleteUserPendingMCPCodes(ctx, userID); err != nil {
		return nil, nil, err
	}
	if err := deletePushSubscriptionsForUserTx(ctx, q, teardown.Clock, userID, teardown.PushChanges); err != nil {
		return nil, nil, err
	}
	if err := q.DeleteWorkspaceIdempotencyKeys(ctx, workspaceID); err != nil {
		return nil, nil, err
	}
	return revokedAPI, revokedMCP, nil
}

func (s *Service) disconnectWorkspace(workspaceID string) {
	if s.onWorkspaceRevoked != nil {
		s.onWorkspaceRevoked(workspaceID)
	}
}

func (s *Service) disconnectAdmin(workspaceID string) {
	if s.onAdminRevoked != nil {
		s.onAdminRevoked(workspaceID)
	}
}

func userAudit(actorID string, target User, action, clientIP string) auditEntry {
	return auditEntry{
		WorkspaceID: target.WorkspaceID, ActorType: "user", ActorID: actorID,
		Action: action, TargetType: "user", TargetID: target.ID, ClientIP: clientIP,
	}
}

func optionalTimestamp(raw sql.NullString) *time.Time {
	at, err := parseTimestamp(raw.String)
	if err != nil {
		return nil
	}
	return &at
}
