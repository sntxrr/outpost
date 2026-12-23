package crypto_test

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestResetUnreadableKeepsDEKsWrappedBySurvivingKeys(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	newService := func(keyRing string) *crypto.Service {
		t.Helper()
		ring, err := crypto.ParseKeyRing(keyRing)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, nil)
		if err != nil {
			ring.Zeroize()
			t.Fatal(err)
		}
		t.Cleanup(svc.Close)
		return svc
	}

	lost := "lost:" + randomKeyBase64(t)
	surviving := "surviving:" + randomKeyBase64(t)
	old := newService(lost)
	const lostUser, survivingUser = "usr_lost", "usr_surviving"
	const record, purpose = "test-record", "test-credential"
	lostCiphertext, err := old.EncryptForUser(ctx, lostUser, record, purpose, []byte("lost example"))
	if err != nil {
		t.Fatal(err)
	}
	before := newService(surviving + "," + lost)
	survivingCiphertext, err := before.EncryptForUser(ctx, survivingUser, record, purpose, []byte("surviving example"))
	if err != nil {
		t.Fatal(err)
	}

	// Use a valid replacement that reuses the old key ID to exercise AEAD
	// detection of wrong key material, even though the ID is still present.
	recovered := newService(surviving + ",lost:" + randomKeyBase64(t))
	if err := recovered.VerifyStoredDEKs(ctx); !errors.Is(err, crypto.ErrMasterKeyMismatch) {
		t.Fatalf("verify with wrong key before reset: %v", err)
	}
	result, err := crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil || result.DEKs != 1 {
		t.Fatalf("recovered %d DEKs: %v", result.DEKs, err)
	}
	if err := recovered.VerifyStoredDEKs(ctx); err != nil {
		t.Fatalf("verify remaining DEKs: %v", err)
	}
	if _, err := recovered.DecryptForUser(ctx, lostUser, record, purpose, lostCiphertext); !errors.Is(err, crypto.ErrDEKNotFound) {
		t.Fatalf("decrypt after reset of lost DEK: %v", err)
	}
	plaintext, err := recovered.DecryptForUser(ctx, survivingUser, record, purpose, survivingCiphertext)
	if err != nil || string(plaintext) != "surviving example" {
		t.Fatalf("decrypt with surviving DEK: %v", err)
	}
	result, err = crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil || result != (crypto.RecoveryResult{}) {
		t.Fatalf("repeat recovery should be a no-op, got %+v, err %v", result, err)
	}
}

// TestResetUnreadableHoldsBackOIDCUntilTested: recovery deletes an OIDC client
// secret it can no longer read, so the sign-in button waits for the Admin's
// next passing test sign-in.
func TestResetUnreadableHoldsBackOIDCUntilTested(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	newService := func(keyRing string) *crypto.Service {
		t.Helper()
		ring, err := crypto.ParseKeyRing(keyRing)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, nil)
		if err != nil {
			ring.Zeroize()
			t.Fatal(err)
		}
		t.Cleanup(svc.Close)
		return svc
	}

	old := newService("lost:" + randomKeyBase64(t))
	secret, err := old.EncryptForInstance(ctx, "oidc_provider", "auth.oidc.client_secret", []byte("example secret"))
	if err != nil {
		t.Fatal(err)
	}
	aiKey, err := old.EncryptForInstance(ctx, config.AIEmbeddingsAPIKeyRecordID, config.AIEmbeddingsAPIKeyKey, []byte("sk-lost-ai-key"))
	if err != nil {
		t.Fatal(err)
	}
	now := db.FormatTime(time.Now())
	for key, value := range map[string]string{
		"auth.oidc.issuer":           "https://id.example.test",
		"auth.oidc.client_secret":    secret,
		config.AIEmbeddingsAPIKeyKey: aiKey,
	} {
		if err := store.WriteQueries().UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: key, Value: value, UpdatedAt: now}); err != nil {
			t.Fatal(err)
		}
	}
	recovered := newService("lost:" + randomKeyBase64(t))
	result, err := crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil || !result.OIDCClientSecret || !result.AIEmbeddingsAPIKey {
		t.Fatalf("recovery cleared secrets (oidc=%v, ai=%v): %v", result.OIDCClientSecret, result.AIEmbeddingsAPIKey, err)
	}
	if _, err := store.Queries().GetSetting(ctx, config.AIEmbeddingsAPIKeyKey); err == nil {
		t.Fatalf("expected %s to be deleted during unreadable key recovery", config.AIEmbeddingsAPIKeyKey)
	}
	awaiting, err := store.Queries().GetSetting(ctx, config.OIDCAwaitingTestKey)
	if err != nil || awaiting.Value != "true" {
		t.Fatalf("awaiting-test record after recovery: %+v, %v", awaiting, err)
	}
}

func TestResetUnreadablePurgesAccountEmailJobs(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	newService := func(keyRing string) *crypto.Service {
		t.Helper()
		ring, err := crypto.ParseKeyRing(keyRing)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, nil)
		if err != nil {
			ring.Zeroize()
			t.Fatal(err)
		}
		t.Cleanup(svc.Close)
		return svc
	}

	old := newService("lost:" + randomKeyBase64(t))
	enc, err := old.EncryptForInstance(ctx, "inv_1", "job.auth.send_invite_email", []byte(`{"link_url":"https://example.test/invite#token=abc"}`))
	if err != nil {
		t.Fatal(err)
	}
	now := db.FormatTime(time.Now().UTC())
	seedJob := func(id, kind, status, payload string) {
		t.Helper()
		if _, err := store.WriteQueries().InsertJob(ctx, sqlcgen.InsertJobParams{
			ID:          id,
			Pool:        "io",
			Kind:        kind,
			PayloadJson: payload,
			Status:      status,
			Attempts:    0,
			MaxAttempts: 3,
			RunAt:       now,
			CreatedAt:   now,
			UpdatedAt:   now,
		}); err != nil {
			t.Fatalf("insert job %s: %v", id, err)
		}
	}

	seedJob("job_invite_queued", "auth.send_invite_email", "queued", `{"record_id":"inv_1","envelope":"`+enc+`"}`)
	seedJob("job_pw_running", "auth.send_password_reset_email", "running", `{"record_id":"rst_1","envelope":"`+enc+`"}`)
	seedJob("job_totp_failed", "auth.send_totp_reset_email", "failed", `{"record_id":"rst_2","envelope":"`+enc+`"}`)
	seedJob("job_invite_cancelled", "auth.send_invite_email", "cancelled", `{"record_id":"inv_2","envelope":"`+enc+`"}`)
	seedJob("job_invite_done", "auth.send_invite_email", "succeeded", `{}`)
	seedJob("job_other_queued", "storage.send_warning_email", "queued", `{"workspace_id":"wsp_1"}`)

	recovered := newService("lost:" + randomKeyBase64(t))
	result, err := crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}
	if result.AccountEmailJobs != 4 {
		t.Fatalf("AccountEmailJobs purged = %d, want 4 (result=%+v)", result.AccountEmailJobs, result)
	}

	for _, id := range []string{"job_invite_queued", "job_pw_running", "job_totp_failed", "job_invite_cancelled"} {
		var count int
		if err := store.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM jobs WHERE id = ?", id).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("expected unreadable account email job %s to be purged, found %d", id, count)
		}
	}
	for _, id := range []string{"job_invite_done", "job_other_queued"} {
		var count int
		if err := store.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM jobs WHERE id = ?", id).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 1 {
			t.Fatalf("expected job %s to remain after recovery, found %d", id, count)
		}
	}
}

func TestResetUnreadablePurgesInviteS3AssignmentsAndRevokesPendingS3Invites(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	newService := func(keyRing string) *crypto.Service {
		t.Helper()
		ring, err := crypto.ParseKeyRing(keyRing)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, nil)
		if err != nil {
			ring.Zeroize()
			t.Fatal(err)
		}
		t.Cleanup(svc.Close)
		return svc
	}

	old := newService("lost:" + randomKeyBase64(t))
	now := time.Now().UTC()
	nowStr := db.FormatTime(now)
	futureStr := db.FormatTime(now.Add(72 * time.Hour))
	pastStr := db.FormatTime(now.Add(-24 * time.Hour))

	seedInvite := func(inviteID, email, tokenHash, expiresAt, storageBackend string) {
		t.Helper()
		if _, err := store.WriteQueries().InsertInvite(ctx, sqlcgen.InsertInviteParams{
			ID: inviteID, Email: email, TokenHash: tokenHash,
			CreatedAt: nowStr, ExpiresAt: expiresAt, StorageBackend: storageBackend,
		}); err != nil {
			t.Fatalf("insert invite %s: %v", inviteID, err)
		}
	}

	// 1. Pending S3 invite -> assignment deleted AND invite revoked.
	seedInvite("inv_pending_s3", "pending-s3@example.test", "hash-pending-s3", futureStr, "s3")
	ak1, err := old.EncryptForInstance(ctx, "inv_pending_s3", "invite_s3_access_key_id", []byte("AKIA1"))
	if err != nil {
		t.Fatal(err)
	}
	sk1, err := old.EncryptForInstance(ctx, "inv_pending_s3", "invite_s3_secret_access_key", []byte("SECRET1"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.WriteQueries().UpsertInviteStorageAssignment(ctx, sqlcgen.UpsertInviteStorageAssignmentParams{
		InviteID: "inv_pending_s3", Backend: "s3", S3Endpoint: "https://s3.example.test",
		S3Region: "us-east-1", S3Bucket: "b1", S3Prefix: "p1", S3PathStyle: 1, S3Permissions: 3,
		S3AccessKeyIDEnc: []byte(ak1), S3SecretAccessKeyEnc: []byte(sk1), UpdatedAt: now.Unix(),
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Expired S3 invite -> assignment deleted, invite remains expired (not revoked).
	seedInvite("inv_expired_s3", "expired-s3@example.test", "hash-expired-s3", pastStr, "s3")
	ak2, err := old.EncryptForInstance(ctx, "inv_expired_s3", "invite_s3_access_key_id", []byte("AKIA2"))
	if err != nil {
		t.Fatal(err)
	}
	sk2, err := old.EncryptForInstance(ctx, "inv_expired_s3", "invite_s3_secret_access_key", []byte("SECRET2"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.WriteQueries().UpsertInviteStorageAssignment(ctx, sqlcgen.UpsertInviteStorageAssignmentParams{
		InviteID: "inv_expired_s3", Backend: "s3", S3Endpoint: "https://s3.example.test",
		S3Region: "us-east-1", S3Bucket: "b2", S3Prefix: "p2", S3PathStyle: 1, S3Permissions: 1,
		S3AccessKeyIDEnc: []byte(ak2), S3SecretAccessKeyEnc: []byte(sk2), UpdatedAt: now.Unix(),
	}); err != nil {
		t.Fatal(err)
	}

	// 3. Pending local invite -> NO ciphertext, must remain intact and pending.
	seedInvite("inv_pending_local", "pending-local@example.test", "hash-pending-local", futureStr, "local")
	if err := store.WriteQueries().UpsertInviteStorageAssignment(ctx, sqlcgen.UpsertInviteStorageAssignmentParams{
		InviteID: "inv_pending_local", Backend: "local", LocalRoot: "/srv/local-invite", UpdatedAt: now.Unix(),
	}); err != nil {
		t.Fatal(err)
	}

	// 4. Pending default invite -> must remain pending.
	seedInvite("inv_pending_default", "pending-default@example.test", "hash-pending-default", futureStr, "default")

	recovered := newService("lost:" + randomKeyBase64(t))
	result, err := crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}
	if result.InviteS3Assignments != 2 {
		t.Fatalf("InviteS3Assignments purged = %d, want 2 (result=%+v)", result.InviteS3Assignments, result)
	}

	for _, id := range []string{"inv_pending_s3", "inv_expired_s3"} {
		if _, err := store.Queries().GetInviteStorageAssignment(ctx, id); !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("expected S3 invite_storage_assignments row for %s to be deleted, got err=%v", id, err)
		}
	}
	pendingS3, err := store.Queries().GetInviteByID(ctx, "inv_pending_s3")
	if err != nil || !pendingS3.RevokedAt.Valid {
		t.Fatalf("expected pending S3 invite to be revoked, got %+v err=%v", pendingS3, err)
	}
	expiredS3, err := store.Queries().GetInviteByID(ctx, "inv_expired_s3")
	if err != nil || expiredS3.RevokedAt.Valid {
		t.Fatalf("expected expired S3 invite to stay un-revoked, got %+v err=%v", expiredS3, err)
	}
	pendingLocal, err := store.Queries().GetInviteByID(ctx, "inv_pending_local")
	if err != nil || pendingLocal.RevokedAt.Valid {
		t.Fatalf("expected pending local invite to remain pending, got %+v err=%v", pendingLocal, err)
	}
	if row, err := store.Queries().GetInviteStorageAssignment(ctx, "inv_pending_local"); err != nil || row.LocalRoot != "/srv/local-invite" {
		t.Fatalf("expected local invite storage assignment to remain intact, got %+v err=%v", row, err)
	}
	pendingDefault, err := store.Queries().GetInviteByID(ctx, "inv_pending_default")
	if err != nil || pendingDefault.RevokedAt.Valid {
		t.Fatalf("expected pending default invite to remain pending, got %+v err=%v", pendingDefault, err)
	}
}

func TestResetUnreadableRevokesLostMCPAccessTokensAndKeepsSurvivingOnes(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	now := db.FormatTime(time.Now().UTC())
	const (
		userA = "usr_0195a7e2-0000-7000-8000-000000000401"
		wsA   = "ws_0195a7e2-0000-7000-8000-000000000401"
		userB = "usr_0195a7e2-0000-7000-8000-000000000402"
		wsB   = "ws_0195a7e2-0000-7000-8000-000000000402"
	)
	for _, u := range []struct{ id, ws, email, slug string }{
		{userA, wsA, "a@example.test", "user-a"},
		{userB, wsB, "b@example.test", "user-b"},
	} {
		if _, err := store.Writer().ExecContext(ctx,
			`INSERT INTO users (id, email, username, display_name, storage_slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			u.id, u.email, u.slug, u.slug, u.slug, now, now,
		); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Writer().ExecContext(ctx,
			`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
			u.ws, u.id, now,
		); err != nil {
			t.Fatal(err)
		}
	}

	lostRing, err := crypto.ParseKeyRing("lost:" + randomKeyBase64(t))
	if err != nil {
		t.Fatal(err)
	}
	defer lostRing.Zeroize()
	survivingRing, err := crypto.ParseKeyRing("surviving:" + randomKeyBase64(t))
	if err != nil {
		t.Fatal(err)
	}
	defer survivingRing.Zeroize()

	lostKeyID, lostMAC, err := lostRing.MCPTokenHMAC([]byte("secret-lost"))
	if err != nil {
		t.Fatal(err)
	}
	survKeyID, survMAC, err := survivingRing.MCPTokenHMAC([]byte("secret-surviving"))
	if err != nil {
		t.Fatal(err)
	}

	if _, err := store.WriteQueries().InsertMCPAccessToken(ctx, sqlcgen.InsertMCPAccessTokenParams{
		ID: "mct_lost_1", UserID: userA, WorkspaceID: wsA,
		Prefix: "aaaaaaaaaaaaaaaaaaaaaaaa", SecretMac: lostMAC, KeyID: lostKeyID,
		Label: "Lost Agent", PermissionsJson: "{}", AllowedIdentityIdsJson: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.WriteQueries().InsertMCPAccessToken(ctx, sqlcgen.InsertMCPAccessTokenParams{
		ID: "mct_surviving_1", UserID: userB, WorkspaceID: wsB,
		Prefix: "bbbbbbbbbbbbbbbbbbbbbbbb", SecretMac: survMAC, KeyID: survKeyID,
		Label: "Surviving Agent", PermissionsJson: "{}", AllowedIdentityIdsJson: "[]",
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	res, err := crypto.ResetUnreadableOffline(ctx, store, survivingRing)
	if err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}
	if res.MCPTokens != 1 {
		t.Fatalf("RecoveryResult.MCPTokens = %d, want 1 (res=%+v)", res.MCPTokens, res)
	}
	if _, err := store.Queries().GetMCPAccessTokenByID(ctx, sqlcgen.GetMCPAccessTokenByIDParams{ID: "mct_lost_1", UserID: userA}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected lost MCP Access Token to be deleted, got err=%v", err)
	}
	if _, err := store.Queries().GetMCPAccessTokenByID(ctx, sqlcgen.GetMCPAccessTokenByIDParams{ID: "mct_surviving_1", UserID: userB}); err != nil {
		t.Fatalf("expected surviving MCP Access Token to remain, got err=%v", err)
	}

	// Audit entry recorded for affected Workspace A only, with mcp.tokens_revoked_master_key_loss.
	var auditWS, auditTarget string
	if err := store.Reader().QueryRowContext(ctx,
		`SELECT workspace_id, target_type FROM audit_logs WHERE action = ?`,
		crypto.RecoveryMCPTokenRevokedAction,
	).Scan(&auditWS, &auditTarget); err != nil {
		t.Fatalf("query MCP recovery audit log: %v", err)
	}
	if auditWS != wsA || auditTarget != "mcp_access_token" {
		t.Fatalf("audit row = (%q, %q), want (%q, mcp_access_token)", auditWS, auditTarget, wsA)
	}

	// Repeat recovery is a no-op.
	res2, err := crypto.ResetUnreadableOffline(ctx, store, survivingRing)
	if err != nil || res2 != (crypto.RecoveryResult{}) {
		t.Fatalf("repeat recovery = (%+v, %v), want zero no-op", res2, err)
	}
}

func TestResetUnreadableOfflineRecordsPushDeviceChanges(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	newService := func(keyRing string) *crypto.Service {
		t.Helper()
		ring, err := crypto.ParseKeyRing(keyRing)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, nil)
		if err != nil {
			ring.Zeroize()
			t.Fatal(err)
		}
		t.Cleanup(svc.Close)
		return svc
	}

	lostKey := "lost:" + randomKeyBase64(t)
	survKey := "surv:" + randomKeyBase64(t)
	now := db.FormatTime(time.Now().UTC())

	// Seed two users and their Workspaces.
	userA, wsA := "usr_push_rec_a", "ws_push_rec_a"
	userB, wsB := "usr_push_rec_b", "ws_push_rec_b"
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, u := range []struct{ id, ws, name string }{
			{userA, wsA, "rec-a"},
			{userB, wsB, "rec-b"},
		} {
			if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
				ID: u.id, Email: u.name + "@example.test", Username: u.name, DisplayName: u.name,
				PasswordHash: sql.NullString{String: "hash", Valid: true},
				Status:       "active", StorageSlug: u.name, CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				return err
			}
			if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
				ID: u.ws, UserID: u.id, CreatedAt: now,
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Wrap User A's DEK with lostKey, User B's DEK and Instance DEK with survKey.
	lostSvc := newService(lostKey)
	if _, err := lostSvc.EncryptForUser(ctx, userA, "r1", "p1", []byte("a")); err != nil {
		t.Fatal(err)
	}
	survSvc := newService(survKey)
	if _, err := survSvc.EncryptForUser(ctx, userB, "r2", "p2", []byte("b")); err != nil {
		t.Fatal(err)
	}
	if err := survSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatal(err)
	}

	subA := id.MustNew(id.PrefixPushSub)
	subB := id.MustNew(id.PrefixPushSub)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertPushSubscription(ctx, sqlcgen.InsertPushSubscriptionParams{
			ID: subA, UserID: userA, WorkspaceID: wsA, SessionID: "ses_a",
			Endpoint: "https://fcm.googleapis.com/fcm/send/rec-a", KeysCipher: "c", DeviceLabel: "A", CreatedAt: now, Timezone: "UTC",
		}); err != nil {
			return err
		}
		_, err := q.InsertPushSubscription(ctx, sqlcgen.InsertPushSubscriptionParams{
			ID: subB, UserID: userB, WorkspaceID: wsB, SessionID: "ses_b",
			Endpoint: "https://fcm.googleapis.com/fcm/send/rec-b", KeysCipher: "c", DeviceLabel: "B", CreatedAt: now, Timezone: "UTC",
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	// 1. User A DEK unreadable (survKey still valid) -> only User A's push_subscription deleted & recorded.
	if _, err := crypto.ResetUnreadableOffline(ctx, store, survSvc.Ring()); err != nil {
		t.Fatalf("ResetUnreadableOffline(userA): %v", err)
	}
	changesA, err := store.Queries().ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: wsA, Seq: 0, Limit: 20,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(changesA) != 1 || changesA[0].Pillar != "settings" || changesA[0].ResourceType != "push_device" || changesA[0].ResourceID != subA || changesA[0].Op != string(wsync.OpDelete) {
		t.Fatalf("wsA changes = %+v, want 1 push_device delete for %s", changesA, subA)
	}
	changesB, err := store.Queries().ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: wsB, Seq: 0, Limit: 20,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(changesB) != 0 {
		t.Fatalf("wsB changes = %+v, want 0 while User B DEK survives", changesB)
	}

	// 2. Instance DEK unreadable (nil ring) -> DeleteAllPushSubscriptions removes subB and records wsB push_device delete.
	if _, err := crypto.ResetUnreadableOffline(ctx, store, nil); err != nil {
		t.Fatalf("ResetUnreadableOffline(instance): %v", err)
	}
	changesB, err = store.Queries().ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: wsB, Seq: 0, Limit: 20,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(changesB) != 1 || changesB[0].Pillar != "settings" || changesB[0].ResourceType != "push_device" || changesB[0].ResourceID != subB || changesB[0].Op != string(wsync.OpDelete) {
		t.Fatalf("wsB changes after instance DEK loss = %+v, want 1 push_device delete for %s", changesB, subB)
	}
}
