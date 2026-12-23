package crypto

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	recoveryGuidance = "if the original Master Key is permanently lost, stop Outpost and see 'outpost keys reset-unreadable --help'"

	// RecoveryMCPTokenRevokedAction is the per-Workspace audit_logs.action written
	// when Master Key loss recovery revokes unreadable MCP Access Tokens.
	RecoveryMCPTokenRevokedAction = "mcp.tokens_revoked_master_key_loss"
)

// RecoveryResult contains the redacted counts recorded for a successful reset.
type RecoveryResult struct {
	DEKs             int   `json:"deks"`
	TOTP             int64 `json:"totp_enrollments"`
	AppPasswords     int64 `json:"app_passwords"`
	MCPTokens        int64 `json:"mcp_tokens"`
	ShareLinkCopies  int64 `json:"share_link_copies_cleared,omitempty"`
	OIDCClientSecret bool  `json:"oidc_client_secret_removed"`
	// SMTPPassword reports whether a stored outbound SMTP password was removed.
	SMTPPassword bool `json:"smtp_password_removed,omitempty"`
	// AIEmbeddingsAPIKey reports whether a stored external embeddings API key was removed.
	AIEmbeddingsAPIKey bool `json:"ai_embeddings_api_key_removed,omitempty"`
	// SyncOAuthClientSecrets counts provider OAuth application secrets removed.
	SyncOAuthClientSecrets int64 `json:"sync_oauth_client_secrets_removed,omitempty"`
	// MailAccounts counts Mail Accounts whose unreadable credentials were cleared.
	MailAccounts int64 `json:"mail_accounts_reset,omitempty"`
	// AccountEmailJobs counts queued/pending account email jobs purged because
	// their Instance-DEK ciphertext could no longer be read.
	AccountEmailJobs int64 `json:"account_email_jobs_purged,omitempty"`
	// InviteS3Assignments counts pending/expired invite S3 storage assignments
	// purged because their Instance-DEK ciphertext could no longer be read.
	InviteS3Assignments int64 `json:"invite_s3_assignments_purged,omitempty"`
}

// ResetUnreadableOffline removes unreadable wrapped DEKs and their dependent
// ciphertext in one transaction. The caller must hold the data directory lock.
// A nil ring means no Master Key material is available.
func ResetUnreadableOffline(ctx context.Context, store *db.Store, ring *KeyRing) (RecoveryResult, error) {
	var result RecoveryResult
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListEncryptionKeys(ctx)
		if err != nil {
			return err
		}
		now := db.FormatTime(time.Now())
		for _, row := range rows {
			if ring != nil {
				dek, err := unwrapDEK(ring, row)
				if err == nil {
					clear(dek)
					continue
				}
			}

			if row.OwnerID == InstanceOwnerID {
				removed, err := q.ClearStoredOIDCClientSecret(ctx)
				if err != nil {
					return err
				}
				result.OIDCClientSecret = removed > 0
				if removed > 0 {
					// The provider no longer works, so its sign-in button
					// waits for the Admin's next passing test sign-in.
					if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: config.OIDCAwaitingTestKey, Value: "true", UpdatedAt: now}); err != nil {
						return err
					}
				}
				smtpRemoved, err := q.ClearStoredSMTPPassword(ctx)
				if err != nil {
					return err
				}
				result.SMTPPassword = smtpRemoved > 0
				if aiKeyRow, err := q.GetSetting(ctx, config.AIEmbeddingsAPIKeyKey); err == nil && aiKeyRow.Value != "" {
					if err := q.DeleteSetting(ctx, config.AIEmbeddingsAPIKeyKey); err != nil {
						return err
					}
					result.AIEmbeddingsAPIKey = true
				} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				// An Admin enters provider OAuth client secrets again.
				result.SyncOAuthClientSecrets, err = q.ClearSyncOAuthClientSecrets(ctx)
				if err != nil {
					return err
				}
				if err := q.DeleteOIDCLogoutHints(ctx); err != nil {
					return err
				}
				if err := q.ClearAllOAuthRetryEnvelopes(ctx); err != nil {
					return err
				}
				if err := q.DeleteSetting(ctx, config.WebPushVAPIDKeySetting); err != nil {
					return err
				}
				deletedSubs, err := q.DeleteAllPushSubscriptions(ctx)
				if err != nil {
					return err
				}
				for _, sub := range deletedSubs {
					if _, err := wsync.AppendChangeTx(ctx, q, nil, wsync.AppendInput{
						WorkspaceID:  sub.WorkspaceID,
						Pillar:       wsync.PillarSettings,
						ResourceType: wsync.ResourcePushDevice,
						ResourceID:   sub.ID,
						Op:           wsync.OpDelete,
					}); err != nil {
						return err
					}
				}
				result.AccountEmailJobs, err = q.DeleteUnreadableAccountEmailJobs(ctx)
				if err != nil {
					return err
				}
				if _, err := q.RevokePendingS3InvitesForRecovery(ctx, sqlcgen.RevokePendingS3InvitesForRecoveryParams{
					RevokedAt: sql.NullString{String: now, Valid: true},
					Now:       now,
				}); err != nil {
					return err
				}
				result.InviteS3Assignments, err = q.DeleteS3InviteStorageAssignments(ctx)
				if err != nil {
					return err
				}
			} else {
				n, clearedShares, resetMail, err := resetUserCiphertext(ctx, q, row.OwnerID, now)
				if err != nil {
					return err
				}
				result.TOTP += n
				result.ShareLinkCopies += clearedShares
				result.MailAccounts += resetMail
			}
			if err := q.DeleteEncryptionKey(ctx, row.OwnerID); err != nil {
				return err
			}
			result.DEKs++
		}

		var availableKeyIDs []string
		if ring != nil {
			availableKeyIDs = ring.KeyIDs()
		}
		result.AppPasswords, err = resetAppPasswords(ctx, q, availableKeyIDs, now)
		if err != nil {
			return err
		}
		result.MCPTokens, err = resetMCPAccessTokens(ctx, q, availableKeyIDs, now)
		if err != nil {
			return err
		}
		if result.DEKs == 0 && result.AppPasswords == 0 && result.MCPTokens == 0 {
			return nil
		}
		metadata, err := json.Marshal(result)
		if err != nil {
			return err
		}
		return recordRecoveryAudit(ctx, q, sqlcgen.InsertAuditLogParams{
			Action:     "cli.keys_reset_unreadable",
			TargetType: sql.NullString{String: "instance", Valid: true}, MetadataJson: string(metadata), CreatedAt: now,
		})
	})
	if err != nil {
		return RecoveryResult{}, fmt.Errorf("reset unreadable credentials: %w", err)
	}
	return result, nil
}

func resetUserCiphertext(ctx context.Context, q *sqlcgen.Queries, userID, now string) (int64, int64, int64, error) {
	user, err := q.GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, 0, 0, nil
	}
	if err != nil {
		return 0, 0, 0, err
	}
	var n int64
	if user.TotpEnabled != 0 || user.TotpSecretEncrypted.Valid || user.TotpPendingSecretEncrypted.Valid {
		if err := q.DisableUserTOTP(ctx, sqlcgen.DisableUserTOTPParams{ID: userID, UpdatedAt: now}); err != nil {
			return 0, 0, 0, err
		}
		if err := q.DeleteUserRecoveryCodes(ctx, userID); err != nil {
			return 0, 0, 0, err
		}
		if err := q.DeleteUserMFAChallenges(ctx, userID); err != nil {
			return 0, 0, 0, err
		}
		if err := recordRecoveryAudit(ctx, q, sqlcgen.InsertAuditLogParams{
			WorkspaceID: sql.NullString{String: user.WorkspaceID, Valid: true}, Action: "auth.totp_reset_master_key_loss",
			TargetType: sql.NullString{String: "user", Valid: true}, TargetID: sql.NullString{String: userID, Valid: true},
			MetadataJson: "{}", CreatedAt: now,
		}); err != nil {
			return 0, 0, 0, err
		}
		n = 1
	}
	if err := q.ClearUnreadableSubscriptionURLs(ctx, userID); err != nil {
		return 0, 0, 0, err
	}
	if err := q.MarkSubscriptionsForRecovery(ctx, userID); err != nil {
		return 0, 0, 0, err
	}
	// Provider accounts keep their mirrored Calendars and wait for the User
	// to reauthorize them.
	if err := q.ClearUnreadableDAVCredentials(ctx, userID); err != nil {
		return 0, 0, 0, err
	}
	if err := q.MarkDAVConnectionsForRecovery(ctx, userID); err != nil {
		return 0, 0, 0, err
	}
	if err := q.DeleteUserSyncOAuthGrants(ctx, userID); err != nil {
		return 0, 0, 0, err
	}
	resetMail, err := q.ClearUnreadableMailCredentials(ctx, sqlcgen.ClearUnreadableMailCredentialsParams{
		UserID: userID, UpdatedAt: now,
	})
	if err != nil {
		return 0, 0, 0, err
	}
	clearedShares, err := q.ClearUserShareLinkTokenCiphertext(ctx, userID)
	if err != nil {
		return 0, 0, 0, err
	}
	if err := q.InvalidateWorkspaceIdempotencyResponses(ctx, user.WorkspaceID); err != nil {
		return 0, 0, 0, err
	}
	deletedSubs, err := q.DeletePushSubscriptionsForUser(ctx, userID)
	if err != nil {
		return 0, 0, 0, err
	}
	for _, sub := range deletedSubs {
		if _, err := wsync.AppendChangeTx(ctx, q, nil, wsync.AppendInput{
			WorkspaceID:  sub.WorkspaceID,
			Pillar:       wsync.PillarSettings,
			ResourceType: wsync.ResourcePushDevice,
			ResourceID:   sub.ID,
			Op:           wsync.OpDelete,
		}); err != nil {
			return 0, 0, 0, err
		}
	}
	return n, clearedShares, resetMail, nil
}

func resetAppPasswords(ctx context.Context, q *sqlcgen.Queries, availableKeyIDs []string, now string) (int64, error) {
	keyIDs, err := q.ListAppPasswordKeyIDs(ctx)
	if err != nil {
		return 0, err
	}
	var count int64
	workspaces := make(map[string]struct{})
	for _, keyID := range keyIDs {
		// Wrapped DEKs cannot prove which key bytes signed an App Password.
		// Operators assign replacement keys fresh IDs to avoid ambiguity.
		if slices.Contains(availableKeyIDs, keyID) {
			continue
		}
		affected, err := q.ListAppPasswordWorkspacesForMasterKey(ctx, keyID)
		if err != nil {
			return 0, err
		}
		n, err := q.DeleteAppPasswordsForMasterKey(ctx, keyID)
		if err != nil {
			return 0, err
		}
		count += n
		for _, workspaceID := range affected {
			workspaces[workspaceID] = struct{}{}
		}
	}
	for workspaceID := range workspaces {
		if err := recordRecoveryAudit(ctx, q, sqlcgen.InsertAuditLogParams{
			WorkspaceID: sql.NullString{String: workspaceID, Valid: true}, Action: "auth.app_passwords_revoked_master_key_loss",
			TargetType: sql.NullString{String: "app_password", Valid: true}, MetadataJson: "{}", CreatedAt: now,
		}); err != nil {
			return 0, err
		}
	}
	return count, nil
}

func resetMCPAccessTokens(ctx context.Context, q *sqlcgen.Queries, availableKeyIDs []string, now string) (int64, error) {
	keyIDs, err := q.ListMCPAccessTokenKeyIDs(ctx)
	if err != nil {
		return 0, err
	}
	var count int64
	workspaces := make(map[string]struct{})
	for _, keyID := range keyIDs {
		if slices.Contains(availableKeyIDs, keyID) {
			continue
		}
		affected, err := q.ListMCPAccessTokenWorkspacesForMasterKey(ctx, keyID)
		if err != nil {
			return 0, err
		}
		n, err := q.DeleteMCPAccessTokensForMasterKey(ctx, keyID)
		if err != nil {
			return 0, err
		}
		count += n
		for _, workspaceID := range affected {
			workspaces[workspaceID] = struct{}{}
		}
	}
	wsIDs := make([]string, 0, len(workspaces))
	for workspaceID := range workspaces {
		wsIDs = append(wsIDs, workspaceID)
	}
	slices.Sort(wsIDs)
	for _, workspaceID := range wsIDs {
		if err := recordRecoveryAudit(ctx, q, sqlcgen.InsertAuditLogParams{
			WorkspaceID:  sql.NullString{String: workspaceID, Valid: true},
			Action:       RecoveryMCPTokenRevokedAction,
			TargetType:   sql.NullString{String: "mcp_access_token", Valid: true},
			MetadataJson: "{}",
			CreatedAt:    now,
		}); err != nil {
			return 0, err
		}
	}
	return count, nil
}

func recordRecoveryAudit(ctx context.Context, q *sqlcgen.Queries, entry sqlcgen.InsertAuditLogParams) error {
	auditID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	entry.ID = auditID
	entry.ActorID = "cli"
	entry.ActorType = "cli"
	return q.InsertAuditLog(ctx, entry)
}

// EnsureMissingUserDEKs provisions fresh DEKs at startup for Users whose lost
// DEKs were removed offline. Existing wrapped DEKs remain in place.
func (s *Service) EnsureMissingUserDEKs(ctx context.Context) error {
	users, err := s.store.Queries().ListUsersMissingDEK(ctx)
	if err != nil || len(users) == 0 {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, userID := range users {
			if err := s.EnsureUserDEKTx(ctx, q, userID); err != nil {
				return err
			}
		}
		return nil
	})
}
