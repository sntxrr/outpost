package crypto

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	// RotateAuditAction is the audit_logs.action written when Master Key rotation commits.
	RotateAuditAction = "cli.keys_rotate"
	// RotateAppPasswordRevokedAction is the per-Workspace audit_logs.action written
	// when generated-file Master Key rotation revokes App Passwords tied to retired key IDs.
	RotateAppPasswordRevokedAction = "auth.app_passwords_revoked_master_key_rotation"
	// RotateMCPTokenRevokedAction is the per-Workspace audit_logs.action written
	// when generated-file Master Key rotation revokes MCP Access Tokens tied to retired key IDs.
	RotateMCPTokenRevokedAction = "mcp.tokens_revoked_master_key_rotation"

	keyFileTempPrefix = ".master.key.tmp-"
)

// RotateResult contains non-sensitive metadata recorded for a completed offline
// Master Key rotation. It never contains raw key bytes or Workspace data.
type RotateResult struct {
	OldKeyIDs            []string `json:"old_key_ids"`
	NewKeyID             string   `json:"new_key_id"`
	DEKsRewrapped        int      `json:"deks_rewrapped"`
	DEKsAlreadyCurrent   int      `json:"deks_already_current"`
	AppPasswordsRevoked  int64    `json:"app_passwords_revoked,omitempty"`
	AppPasswordOldKeyIDs []string `json:"app_password_old_key_ids,omitempty"`
	MCPTokensRevoked     int64    `json:"mcp_tokens_revoked,omitempty"`
	MCPTokenOldKeyIDs    []string `json:"mcp_token_old_key_ids,omitempty"`
}

// RotateMasterKeyOffline re-wraps every stored Instance and per-User DEK in
// encryption_keys under the new Master Key inside one SQLite transaction and
// records a CLI audit entry in the same transaction. Data encrypted under those
// DEKs is never re-encrypted.
//
// The caller must hold the data-directory lock (db.LockDataDir) with the server
// stopped.
//
// Two modes are supported:
//   - targetRing != nil: targetRing must contain a single Master Key with a
//     fresh key_id (not already in currentRing) and key bytes distinct from
//     every key in currentRing. Every stored DEK is unwrapped using currentRing
//     and re-wrapped under targetRing's primary key.
//   - targetRing == nil: currentRing must be a multi-key ring (at least two
//     keys) whose primary key differs from its secondary keys. Every stored DEK
//     is verified with currentRing, and DEKs not already wrapped under
//     currentRing's primary key are re-wrapped under it.
func RotateMasterKeyOffline(ctx context.Context, store *db.Store, currentRing, targetRing *KeyRing, clk clock.Clock) (RotateResult, error) {
	return rotateMasterKeyOffline(ctx, store, currentRing, targetRing, clk, false)
}

func rotateMasterKeyOffline(ctx context.Context, store *db.Store, currentRing, targetRing *KeyRing, clk clock.Clock, revokeRetiredHMACCredentials bool) (RotateResult, error) {
	if store == nil {
		return RotateResult{}, errors.New("crypto: db store is required")
	}
	if currentRing == nil {
		return RotateResult{}, errors.New("crypto: current key ring is required")
	}
	if clk == nil {
		clk = clock.RealClock{}
	}

	var (
		wrapRing       *KeyRing
		forceRewrapAll bool
	)
	if targetRing != nil {
		if len(targetRing.KeyIDs()) != 1 {
			return RotateResult{}, fmt.Errorf("%w: new Master Key must contain exactly one key", ErrInvalidMasterKey)
		}
		if currentRing.HasKeyID(targetRing.PrimaryKeyID()) {
			suggested := NextGeneratedKeyID(currentRing.KeyIDs())
			return RotateResult{}, fmt.Errorf(
				"%w: new Master Key must use a fresh key ID (cannot reuse %q; use %q format, for example %q)",
				ErrInvalidMasterKey, targetRing.PrimaryKeyID(), "<key_id>:<base64>", suggested+":<base64>",
			)
		}
		if currentRing.ContainsPrimaryKeyOf(targetRing) {
			return RotateResult{}, fmt.Errorf("%w: new Master Key must differ from the current Master Key ring", ErrInvalidMasterKey)
		}
		wrapRing = targetRing
		forceRewrapAll = true
	} else {
		if len(currentRing.KeyIDs()) < 2 {
			return RotateResult{}, fmt.Errorf("%w: multi-key rotation requires at least two keys in the ring", ErrInvalidMasterKey)
		}
		if currentRing.PrimaryMatchesAnySecondary() {
			return RotateResult{}, fmt.Errorf("%w: primary Master Key must differ from the old key(s) in the ring", ErrInvalidMasterKey)
		}
		wrapRing = currentRing
		forceRewrapAll = false
	}

	newKeyID := wrapRing.PrimaryKeyID()
	result := RotateResult{
		OldKeyIDs: []string{},
		NewKeyID:  newKeyID,
	}

	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListEncryptionKeys(ctx)
		if err != nil {
			return fmt.Errorf("crypto: list encryption keys: %w", err)
		}
		now := db.FormatTime(clk.Now())
		oldIDSet := make(map[string]struct{})

		for _, row := range rows {
			dek, uerr := unwrapDEK(currentRing, row)
			if uerr != nil {
				return fmt.Errorf(
					"%w: failed to unwrap DEK for %q (key_id=%q): %v; "+
						"ensure OUTPOST_MASTER_KEY or OUTPOST_MASTER_KEY_FILE includes key_id %q "+
						"(or restore the original %s file from backup); %s",
					ErrMasterKeyMismatch, row.OwnerID, row.KeyID, uerr, row.KeyID, AutoGeneratedKeyFileName, recoveryGuidance,
				)
			}
			if !forceRewrapAll && row.KeyID == newKeyID {
				clear(dek)
				result.DEKsAlreadyCurrent++
				continue
			}

			env, werr := wrapRing.Wrap(dek, BuildAAD(row.OwnerID, dekWrapRecordID, dekWrapPurpose))
			clear(dek)
			if werr != nil {
				return fmt.Errorf("crypto: wrap DEK for %q during rotation: %w", row.OwnerID, werr)
			}
			encoded, eerr := EncodeEnvelope(env)
			if eerr != nil {
				return eerr
			}
			if uerr := q.UpdateEncryptionKey(ctx, sqlcgen.UpdateEncryptionKeyParams{
				WrappedDek: encoded,
				KeyID:      env.KeyID,
				UpdatedAt:  now,
				OwnerID:    row.OwnerID,
			}); uerr != nil {
				return fmt.Errorf("crypto: update wrapped DEK for %q: %w", row.OwnerID, uerr)
			}
			oldIDSet[row.KeyID] = struct{}{}
			result.DEKsRewrapped++
		}

		for id := range oldIDSet {
			result.OldKeyIDs = append(result.OldKeyIDs, id)
		}
		slices.Sort(result.OldKeyIDs)

		result.AppPasswordOldKeyIDs, result.AppPasswordsRevoked, err = rotateHMACCredentialsTx(
			ctx, q, newKeyID, now, revokeRetiredHMACCredentials,
			"app password", RotateAppPasswordRevokedAction, "app_password",
			q.ListAppPasswordKeyIDs, q.ListAppPasswordWorkspacesForMasterKey, q.DeleteAppPasswordsForMasterKey,
		)
		if err != nil {
			return err
		}

		result.MCPTokenOldKeyIDs, result.MCPTokensRevoked, err = rotateHMACCredentialsTx(
			ctx, q, newKeyID, now, revokeRetiredHMACCredentials,
			"MCP access token", RotateMCPTokenRevokedAction, "mcp_access_token",
			q.ListMCPAccessTokenKeyIDs, q.ListMCPAccessTokenWorkspacesForMasterKey, q.DeleteMCPAccessTokensForMasterKey,
		)
		if err != nil {
			return err
		}

		// Record the rotation audit entry whenever DEKs changed, HMAC-signed
		// credentials were revoked, or the database had no DEKs yet (so
		// empty-DB rotations are audited consistently across modes). Repeat
		// idempotent multi-key runs where all existing DEKs are already current
		// do not duplicate entries.
		if result.DEKsRewrapped == 0 && result.AppPasswordsRevoked == 0 && result.MCPTokensRevoked == 0 && len(rows) > 0 {
			return nil
		}

		metadata, err := json.Marshal(result)
		if err != nil {
			return err
		}
		return recordRecoveryAudit(ctx, q, sqlcgen.InsertAuditLogParams{
			Action:       RotateAuditAction,
			TargetType:   sql.NullString{String: "instance", Valid: true},
			MetadataJson: string(metadata),
			CreatedAt:    now,
		})
	})
	if err != nil {
		return RotateResult{}, fmt.Errorf("rotate Master Key: %w", err)
	}
	return result, nil
}

func rotateHMACCredentialsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	newKeyID, now string,
	revoke bool,
	label, auditAction, targetType string,
	listKeyIDs func(context.Context) ([]string, error),
	listWorkspaces func(context.Context, string) ([]string, error),
	deleteForKey func(context.Context, string) (int64, error),
) ([]string, int64, error) {
	keyIDs, err := listKeyIDs(ctx)
	if err != nil {
		return nil, 0, fmt.Errorf("crypto: list %s key IDs: %w", label, err)
	}
	var oldKeyIDs []string
	for _, keyID := range keyIDs {
		if keyID != newKeyID {
			oldKeyIDs = append(oldKeyIDs, keyID)
		}
	}
	slices.Sort(oldKeyIDs)

	if !revoke || len(oldKeyIDs) == 0 {
		return oldKeyIDs, 0, nil
	}

	var revoked int64
	workspaces := make(map[string]struct{})
	for _, oldKeyID := range oldKeyIDs {
		affected, err := listWorkspaces(ctx, oldKeyID)
		if err != nil {
			return nil, 0, fmt.Errorf("crypto: list %s workspaces for key %q: %w", label, oldKeyID, err)
		}
		n, err := deleteForKey(ctx, oldKeyID)
		if err != nil {
			return nil, 0, fmt.Errorf("crypto: revoke %ss for key %q: %w", label, oldKeyID, err)
		}
		revoked += n
		for _, wsID := range affected {
			workspaces[wsID] = struct{}{}
		}
	}
	wsIDs := make([]string, 0, len(workspaces))
	for wsID := range workspaces {
		wsIDs = append(wsIDs, wsID)
	}
	slices.Sort(wsIDs)
	for _, wsID := range wsIDs {
		if err := recordRecoveryAudit(ctx, q, sqlcgen.InsertAuditLogParams{
			WorkspaceID:  sql.NullString{String: wsID, Valid: true},
			Action:       auditAction,
			TargetType:   sql.NullString{String: targetType, Valid: true},
			MetadataJson: "{}",
			CreatedAt:    now,
		}); err != nil {
			return nil, 0, err
		}
	}
	return oldKeyIDs, revoked, nil
}

// RotateGeneratedKeyFileOffline rotates an Outpost-managed Master Key file
// (<data_dir>/master.key) using a crash-safe three-step sequence:
//
//  1. Atomically replace keyPath with a combined ring containing the new key
//     first and the existing key(s) second (mode 0600, fsynced).
//  2. Re-wrap every DEK, revoke App Passwords and MCP Access Tokens tied to
//     retired key IDs, and write the audit entries in one SQLite transaction. If
//     the transaction fails, keyPath is restored to its original contents only
//     after verifying that every stored DEK still unwraps under the old ring; if
//     the commit outcome is ambiguous, the staged combined ring is kept on disk
//     so Outpost can still start.
//  3. Atomically replace keyPath with only the new key (mode 0600, fsynced).
//
// If interrupted at any point (including a power cut), keyPath and the database
// remain mutually compatible so Outpost can start with either the old or the
// new key, never neither.
//
// When targetRing is nil:
//   - If currentRing has one key, a fresh 256-bit key is generated under the
//     next unused "k<n>" key ID.
//   - If currentRing already has multiple keys (for example, after an
//     interrupted rotation or manual edit), rotation completes to the primary
//     key and trims the old key(s) from keyPath.
func RotateGeneratedKeyFileOffline(ctx context.Context, store *db.Store, currentRing, targetRing *KeyRing, keyPath string, clk clock.Clock) (RotateResult, error) {
	if store == nil {
		return RotateResult{}, errors.New("crypto: db store is required")
	}
	if currentRing == nil {
		return RotateResult{}, errors.New("crypto: current key ring is required")
	}
	if strings.TrimSpace(keyPath) == "" {
		return RotateResult{}, errors.New("crypto: key file path is required")
	}

	// Caller holds the exclusive data-directory lock, so any leftover temp files
	// from an earlier crashed rotation are safe to remove.
	if resolvedPath, err := resolveKeyFileTarget(keyPath); err == nil {
		cleanupTempKeyFiles(filepath.Dir(resolvedPath))
	}

	if targetRing == nil && len(currentRing.KeyIDs()) == 1 {
		genRing, err := GenerateMasterKey(NextGeneratedKeyID(currentRing.KeyIDs()))
		if err != nil {
			return RotateResult{}, err
		}
		defer genRing.Zeroize()
		targetRing = genRing
	}

	// Case 1: finishing a multi-key generated file (manual edit or crash recovery).
	if targetRing == nil {
		result, err := rotateMasterKeyOffline(ctx, store, currentRing, nil, clk, true)
		if err != nil {
			return RotateResult{}, err
		}
		finalEntry := currentRing.FormatPrimaryEntry()
		defer clear(finalEntry)
		if err := ReplaceKeyFileAtomic(keyPath, finalEntry); err != nil {
			return result, fmt.Errorf(
				"database rotated to Master Key %q, but failed to trim old key(s) from %q (%w); "+
					"%q still contains both keys so Outpost can start, remove the old key entry manually",
				currentRing.PrimaryKeyID(), keyPath, err, keyPath,
			)
		}
		return result, nil
	}

	// Case 2: rotating to a distinct new key (auto-generated or caller-supplied).
	if len(targetRing.KeyIDs()) != 1 {
		return RotateResult{}, fmt.Errorf("%w: new Master Key must contain exactly one key", ErrInvalidMasterKey)
	}
	if currentRing.HasKeyID(targetRing.PrimaryKeyID()) {
		suggested := NextGeneratedKeyID(currentRing.KeyIDs())
		return RotateResult{}, fmt.Errorf(
			"%w: new Master Key must use a fresh key ID (cannot reuse %q in %q; use %q format, for example %q)",
			ErrInvalidMasterKey, targetRing.PrimaryKeyID(), keyPath, "<key_id>:<base64>", suggested+":<base64>",
		)
	}
	if currentRing.ContainsPrimaryKeyOf(targetRing) {
		return RotateResult{}, fmt.Errorf("%w: new Master Key must differ from the current Master Key ring", ErrInvalidMasterKey)
	}

	// Verify the current ring unwraps every stored DEK before touching keyPath on disk.
	if err := verifyStoredDEKsWithRing(ctx, store, currentRing); err != nil {
		return RotateResult{}, err
	}

	origBytes, err := os.ReadFile(keyPath)
	if err != nil {
		return RotateResult{}, fmt.Errorf("crypto: read current key file %q: %w", keyPath, err)
	}
	defer clear(origBytes)

	newEntry := targetRing.FormatPrimaryEntry()
	defer clear(newEntry)
	oldEntries := currentRing.FormatAllEntries()
	defer clear(oldEntries)

	stagedBytes := make([]byte, 0, len(newEntry)+len(oldEntries))
	stagedBytes = append(stagedBytes, newEntry...)
	stagedBytes = append(stagedBytes, oldEntries...)
	defer clear(stagedBytes)

	// Step 1: stage {new, old...} atomically on disk before mutating the database.
	if err := ReplaceKeyFileAtomic(keyPath, stagedBytes); err != nil {
		return RotateResult{}, err
	}

	// Step 2: atomically re-wrap all DEKs, revoke retired App Passwords and MCP
	// Access Tokens, and write the audit entries in SQLite.
	result, err := rotateMasterKeyOffline(ctx, store, currentRing, targetRing, clk, true)
	if err != nil {
		// Only restore the old-only key file if we can prove every stored DEK
		// still unwraps under currentRing. On an ambiguous commit failure where
		// the database may already have committed the new key, keeping the staged
		// combined ring on disk guarantees Outpost can still start.
		if verr := verifyStoredDEKsWithRing(ctx, store, currentRing); verr != nil {
			return RotateResult{}, fmt.Errorf(
				"%w (kept both keys in %q because database rollback could not be verified: %v)",
				err, keyPath, verr,
			)
		}
		if rerr := ReplaceKeyFileAtomic(keyPath, origBytes); rerr != nil {
			return RotateResult{}, fmt.Errorf(
				"%w (additionally failed to restore %q: %v; %q still contains both keys so the old Master Key remains valid)",
				err, keyPath, rerr, keyPath,
			)
		}
		return RotateResult{}, err
	}

	// Step 3: finalize keyPath to contain only the new key.
	if err := ReplaceKeyFileAtomic(keyPath, newEntry); err != nil {
		return result, fmt.Errorf(
			"database rotated to Master Key %q, but failed to remove old key(s) from %q (%w); "+
				"%q still contains both keys so Outpost can start, remove the old key entry manually",
			targetRing.PrimaryKeyID(), keyPath, err, keyPath,
		)
	}
	return result, nil
}

// ReplaceKeyFileAtomic atomically replaces path with content using 0600
// permissions. If path is a symlink, it replaces the symlink's target while
// preserving the symlink itself. When an existing file is present, its owner
// and group are preserved if permitted (for example, when run under sudo).
// It writes to a unique temporary file in the target's directory, fsyncs the
// file, renames it over the target, and fsyncs the parent directory.
func ReplaceKeyFileAtomic(path string, content []byte) error {
	targetPath, err := resolveKeyFileTarget(path)
	if err != nil {
		return fmt.Errorf("crypto: resolve key file %q: %w", path, err)
	}

	var (
		hasOwner bool
		origUID  int
		origGID  int
	)
	if info, statErr := os.Stat(targetPath); statErr == nil {
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			hasOwner = true
			origUID = int(st.Uid)
			origGID = int(st.Gid)
		}
	}

	dir := filepath.Dir(targetPath)
	tmp, err := os.CreateTemp(dir, keyFileTempPrefix+"*")
	if err != nil {
		return fmt.Errorf("crypto: create temporary key file in %q: %w", dir, err)
	}
	tmpPath := tmp.Name()
	renamed := false
	defer func() {
		if !renamed {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("crypto: chmod temporary key file: %w", err)
	}
	if hasOwner && (origUID != os.Geteuid() || origGID != os.Getegid()) {
		if err := tmp.Chown(origUID, origGID); err != nil {
			_ = tmp.Close()
			return fmt.Errorf("crypto: preserve owner (%d:%d) on key file %q: %w", origUID, origGID, targetPath, err)
		}
	}
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("crypto: write temporary key file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("crypto: sync temporary key file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("crypto: close temporary key file: %w", err)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("crypto: replace key file %q: %w", targetPath, err)
	}
	renamed = true
	if err := syncDir(dir); err != nil {
		return fmt.Errorf("crypto: sync key file directory %q: %w", dir, err)
	}
	return nil
}

func resolveKeyFileTarget(path string) (string, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return path, nil
	}
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return filepath.EvalSymlinks(path)
	}
	return path, nil
}

func cleanupTempKeyFiles(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasPrefix(entry.Name(), keyFileTempPrefix) {
			_ = os.Remove(filepath.Join(dir, entry.Name()))
		}
	}
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	syncErr := d.Sync()
	closeErr := d.Close()
	if syncErr != nil {
		return syncErr
	}
	return closeErr
}

func verifyStoredDEKsWithRing(ctx context.Context, store *db.Store, ring *KeyRing) error {
	rows, err := store.Queries().ListEncryptionKeys(ctx)
	if err != nil {
		return fmt.Errorf("crypto: list encryption keys: %w", err)
	}
	for _, row := range rows {
		dek, err := unwrapDEK(ring, row)
		if err != nil {
			return fmt.Errorf(
				"%w: failed to unwrap DEK for %q (key_id=%q): %v; "+
					"ensure OUTPOST_MASTER_KEY or OUTPOST_MASTER_KEY_FILE includes key_id %q "+
					"(or restore the original %s file from backup before restarting); %s",
				ErrMasterKeyMismatch, row.OwnerID, row.KeyID, err, row.KeyID, AutoGeneratedKeyFileName, recoveryGuidance,
			)
		}
		clear(dek)
	}
	return nil
}
