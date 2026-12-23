package app_test

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func waitUntilRestoreCondition(t *testing.T, desc string, check func() bool) {
	t.Helper()
	if check() {
		return
	}
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("context canceled while waiting for %s: %v", desc, t.Context().Err())
		case <-ticker.C:
			if check() {
				return
			}
		}
	}
}

func queryRestoreReconcileJobStatus(t *testing.T, ti *testutil.TestInstance) (status string, attempts int64, progressJSON, lastErr string, found bool) {
	t.Helper()
	var nullableProgress, nullableErr sql.NullString
	err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT status, attempts, progress_json, last_error
		 FROM jobs
		 WHERE kind = ?
		 ORDER BY created_at DESC, id DESC
		 LIMIT 1`,
		backup.KindRestoreReconcile,
	).Scan(&status, &attempts, &nullableProgress, &nullableErr)
	if errors.Is(err, sql.ErrNoRows) {
		return "", 0, "", "", false
	}
	if err != nil {
		t.Fatalf("query restore reconcile job: %v", err)
	}
	return status, attempts, nullableProgress.String, nullableErr.String, true
}

func waitForRestoreReconcileSucceeded(t *testing.T, ti *testutil.TestInstance, dataDir string) string {
	t.Helper()
	var progressJSON string
	waitUntilRestoreCondition(t, "restore reconcile job succeeded and marker cleared", func() bool {
		status, _, progress, lastErr, found := queryRestoreReconcileJobStatus(t, ti)
		if !found {
			return false
		}
		if status == string(jobs.StatusFailed) {
			t.Fatalf("restore reconcile job failed unexpectedly: %q", lastErr)
		}
		if status != string(jobs.StatusSucceeded) {
			return false
		}
		present, err := backup.HasReconcileMarker(dataDir)
		if err != nil {
			t.Fatalf("HasReconcileMarker: %v", err)
		}
		if present {
			return false
		}
		progressJSON = progress
		return true
	})
	return progressJSON
}

func downloadPublicShareBytes(t *testing.T, ti *testutil.TestInstance, token string) []byte {
	t.Helper()
	resp, err := ti.Client.Get(ti.URL + "/api/v1/public/shares/" + token + "/download")
	if err != nil {
		t.Fatalf("GET public share download: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read public share download: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("public share download status = %d, want 200 (body=%s)", resp.StatusCode, string(body))
	}
	return body
}

func TestRestoreReconcileAfterStartup(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := newIsolationFixture(t)
	dataDir := f.ti.DataDir
	aliceRoot := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	bobRoot := f.ti.WorkspaceStoragePath(t, f.bob.WorkspaceID)

	// Seed files and Share Links across two Workspaces before taking the backup.
	kept, err := f.ti.Instance.Drive().CreateFile(ctx, f.alice.WorkspaceID, "", "kept.txt", strings.NewReader("original kept bytes"))
	if err != nil {
		t.Fatal(err)
	}
	edited, err := f.ti.Instance.Drive().CreateFile(ctx, f.alice.WorkspaceID, "", "edited.txt", strings.NewReader("before backup edit"))
	if err != nil {
		t.Fatal(err)
	}
	removed, err := f.ti.Instance.Drive().CreateFile(ctx, f.alice.WorkspaceID, "", "removed.txt", strings.NewReader("removed after backup"))
	if err != nil {
		t.Fatal(err)
	}
	bobKept, err := f.ti.Instance.Drive().CreateFile(ctx, f.bob.WorkspaceID, "", "bob-kept.txt", strings.NewReader("bob original bytes"))
	if err != nil {
		t.Fatal(err)
	}

	keptLink := createShareLinkForTest(t, f, kept.ID, "Kept link")
	keptToken := extractShareToken(t, keptLink.URL)
	editedLink := createShareLinkForTest(t, f, edited.ID, "Edited link")
	editedToken := extractShareToken(t, editedLink.URL)
	removedLink := createShareLinkForTest(t, f, removed.ID, "Removed link")
	removedToken := extractShareToken(t, removedLink.URL)

	bobFixture := isolationFixture{ti: f.ti, alice: f.bob, aliceCookie: f.bobCookie}
	bobLink := createShareLinkForTest(t, bobFixture, bobKept.ID, "Bob link")
	bobToken := extractShareToken(t, bobLink.URL)

	// Take a backup while the Instance is populated.
	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: dataDir,
		Kind:    backup.KindManual,
		Clock:   f.ti.Clock,
	})
	if err != nil {
		t.Fatalf("backup.Create: %v", err)
	}

	// Mutate DB state after the backup so restore has real work to undo.
	if err := f.ti.DB.SetOperationalSetting(ctx, "instance.name", "After Backup Drift"); err != nil {
		t.Fatal(err)
	}

	// Stop the Instance before running offline restore.
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	// Mutate both Workspaces' Storage Backends to simulate post-backup file drift:
	// - Alice: add added.txt, edit edited.txt in place, delete removed.txt.
	// - Bob: add bob-added.txt.
	driveFixtureFile(t, filepath.Join(aliceRoot, "added.txt"), []byte("added after backup"))
	driveFixtureFile(t, filepath.Join(aliceRoot, "edited.txt"), []byte("edited after backup content"))
	if err := os.Remove(filepath.Join(aliceRoot, "removed.txt")); err != nil {
		t.Fatal(err)
	}
	driveFixtureFile(t, filepath.Join(bobRoot, "bob-added.txt"), []byte("bob added after backup"))

	// Restore from the archive (uses auto-generated <dataDir>/master.key).
	restoredRes, err := backup.Restore(ctx, backup.RestoreOptions{
		DataDir:     dataDir,
		ArchivePath: created.Entry.Path,
	})
	if err != nil {
		t.Fatalf("backup.Restore: %v", err)
	}
	if restoredRes.SafetyCopyPath == "" || !restoredRes.AuditRecorded {
		t.Fatalf("unexpected restore result: %+v", restoredRes)
	}
	if present, err := backup.HasReconcileMarker(dataDir); err != nil || !present {
		t.Fatalf("expected reconcile marker after restore: (%v, %v)", present, err)
	}

	// Start a harness Instance on the restored data directory and shorten the
	// missing-file grace period through the existing setter.
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	const shortGrace = time.Millisecond
	restarted.Instance.Drive().SetLocalMissingGrace(shortGrace)

	// Wait on stored job state and marker absence (never on SSE or sleep).
	progressJSON := waitForRestoreReconcileSucceeded(t, restarted, dataDir)
	var progress struct {
		WorkspacesScanned int `json:"workspaces_scanned"`
	}
	if err := json.Unmarshal([]byte(progressJSON), &progress); err != nil {
		t.Fatalf("decode reconcile job progress %q: %v", progressJSON, err)
	}
	if progress.WorkspacesScanned != 3 {
		t.Fatalf("reconcile job workspaces_scanned = %d, want 3 (admin, alice, bob)", progress.WorkspacesScanned)
	}

	// Re-login on the restarted Instance.
	aliceCookie := loginAccount(t, restarted, "alice", isolationPassword)
	bobCookie := loginAccount(t, restarted, "bob", isolationPassword)
	adminCookie := loginAccount(t, restarted, "admin", isolationPassword)

	// Verify Alice's files: added.txt present, kept.txt & edited.txt preserved IDs, removed.txt absent.
	aliceItems := listDrive(t, restarted, aliceCookie, "").Items
	addedItem := driveItemNamed(t, aliceItems, "added.txt")
	if addedItem.SizeBytes != int64(len("added after backup")) {
		t.Fatalf("added.txt size = %d, want %d", addedItem.SizeBytes, len("added after backup"))
	}
	keptAfter := driveItemNamed(t, aliceItems, "kept.txt")
	if keptAfter.ID != kept.ID {
		t.Fatalf("kept.txt ID changed after restore reconcile: got %s, want %s", keptAfter.ID, kept.ID)
	}
	editedAfter := driveItemNamed(t, aliceItems, "edited.txt")
	if editedAfter.ID != edited.ID || editedAfter.SizeBytes != int64(len("edited after backup content")) {
		t.Fatalf("edited.txt after restore reconcile = %+v, want ID=%s size=%d", editedAfter, edited.ID, len("edited after backup content"))
	}
	for _, item := range aliceItems {
		if item.ID == removed.ID || item.Name == "removed.txt" {
			t.Fatalf("removed.txt still listed after restore reconcile: %+v", item)
		}
	}
	res, raw := doJSONReq(t, restarted, http.MethodGet, driveItemsPath+"/"+removed.ID, nil, aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")

	// Verify Bob's Workspace was also reconciled.
	bobItems := listDrive(t, restarted, bobCookie, "").Items
	bobAdded := driveItemNamed(t, bobItems, "bob-added.txt")
	if bobAdded.SizeBytes != int64(len("bob added after backup")) {
		t.Fatalf("bob-added.txt size = %d, want %d", bobAdded.SizeBytes, len("bob added after backup"))
	}
	bobKeptAfter := driveItemNamed(t, bobItems, "bob-kept.txt")
	if bobKeptAfter.ID != bobKept.ID {
		t.Fatalf("bob-kept.txt ID changed after restore reconcile: got %s, want %s", bobKeptAfter.ID, bobKept.ID)
	}

	// Verify Share Links stay attached for matching paths (both unchanged and edited) across Workspaces.
	if got := getShareLinkForTest(t, restarted, aliceCookie, keptLink.ID); got.Status != shares.StatusActive {
		t.Fatalf("kept.txt Share Link status = %q, want active", got.Status)
	}
	if body := downloadPublicShareBytes(t, restarted, keptToken); string(body) != "original kept bytes" {
		t.Fatalf("kept.txt public download = %q, want original kept bytes", string(body))
	}
	if got := getShareLinkForTest(t, restarted, aliceCookie, editedLink.ID); got.Status != shares.StatusActive {
		t.Fatalf("edited.txt Share Link status = %q, want active", got.Status)
	}
	if body := downloadPublicShareBytes(t, restarted, editedToken); string(body) != "edited after backup content" {
		t.Fatalf("edited.txt public download = %q, want edited after backup content", string(body))
	}
	if got := getShareLinkForTest(t, restarted, bobCookie, bobLink.ID); got.Status != shares.StatusActive {
		t.Fatalf("bob-kept.txt Share Link status = %q, want active", got.Status)
	}
	if body := downloadPublicShareBytes(t, restarted, bobToken); string(body) != "bob original bytes" {
		t.Fatalf("bob-kept.txt public download = %q, want bob original bytes", string(body))
	}

	// Verify DB state rolled back to the backup snapshot while the safety copy kept post-backup drift.
	if gotName := restarted.Instance.Config().InstanceName; gotName == "After Backup Drift" {
		t.Fatalf("restored instance.name still has post-backup drift %q", gotName)
	}
	safetyConn, err := sql.Open("sqlite", restoredRes.SafetyCopyPath)
	if err != nil {
		t.Fatal(err)
	}
	var safetyName string
	if err := safetyConn.QueryRowContext(ctx, "SELECT value FROM instance_settings WHERE key = 'instance.name'").Scan(&safetyName); err != nil || safetyName != "After Backup Drift" {
		_ = safetyConn.Close()
		t.Fatalf("safety copy instance.name = %q (%v), want After Backup Drift", safetyName, err)
	}
	_ = safetyConn.Close()

	// Verify removed.txt's Share Link is immediately unavailable publicly and
	// becomes permanently revoked once the shortened missing-file grace expires.
	assertPublicUnavailable(t, restarted, removedToken)
	waitUntilRestoreCondition(t, "removed link revoked after shortened missing-file grace", func() bool {
		if getShareLinkForTest(t, restarted, aliceCookie, removedLink.ID).Status == shares.StatusRevoked {
			return true
		}
		if getDriveWatch(t, restarted, aliceCookie).State != "checking" {
			resp, body := doJSONReq(t, restarted, http.MethodPost, driveRescanPath, nil, aliceCookie, sameOriginHeaders(restarted))
			assertAccountStatus(t, resp, body, http.StatusAccepted, "")
		}
		return getShareLinkForTest(t, restarted, aliceCookie, removedLink.ID).Status == shares.StatusRevoked
	})
	if got := getShareLinkForTest(t, restarted, aliceCookie, removedLink.ID); got.Status != shares.StatusRevoked || got.RevokedReason != "target_deleted" {
		t.Fatalf("removed.txt Share Link after grace = %+v, want revoked/target_deleted", got)
	}
	var remainingRemoved int
	if err := restarted.DB.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM drive_items WHERE id = ?", removed.ID).Scan(&remainingRemoved); err != nil || remainingRemoved != 0 {
		t.Fatalf("removed.txt drive_items count = %d (%v), want 0", remainingRemoved, err)
	}

	// Verify the CLI restore audit entry is visible through the Admin Audit Log API.
	res, raw = doJSONReq(t, restarted, http.MethodGet, adminAuditLogPath+"?action="+backup.AuditActionBackupRestored, nil, adminCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	auditPage := decodeIsolation[httpapi.AdminAuditLogPage](t, raw)
	if len(auditPage.Items) != 1 || auditPage.Items[0].ActorType != "cli" || auditPage.Items[0].ActorID != "cli" {
		t.Fatalf("unexpected restore audit log page: %+v", auditPage.Items)
	}

	// Restarting again without the marker must NOT enqueue another reconcile job.
	if err := restarted.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	third := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	var totalReconcileJobs int
	if err := third.DB.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM jobs WHERE kind = ?", backup.KindRestoreReconcile).Scan(&totalReconcileJobs); err != nil {
		t.Fatal(err)
	}
	if totalReconcileJobs != 1 {
		t.Fatalf("restore reconcile job count after clean restart = %d, want 1", totalReconcileJobs)
	}
}

func TestRestoreOlderSchemaMigratesAndReconcilesOnNextStart(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	oldFS := testutil.MigrationsBefore(t, "storage_warnings")
	oldVersion := testutil.MigrationVersionBefore(t, "storage_warnings")

	// Seed an older-schema data directory without starting the current binary's
	// job manager (whose queries expect newer columns on the jobs table).
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":   dataDir,
			"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	testutil.LendStartupColumns(t, dataDir, oldFS, fc)
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: oldFS, Clock: fc})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx); err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dataDir, true)
	if err != nil {
		_ = store.Close()
		t.Fatal(err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		ring.Zeroize()
		_ = store.Close()
		t.Fatal(err)
	}
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	syncSvc := wsync.NewService(store, fc)
	driveSvc, err := drive.Open(ctx, cfg, store, fc, syncSvc, nil)
	if err != nil {
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	authSvc, err := auth.NewService(auth.Options{
		Store:        store,
		Crypto:       cryptoSvc,
		Drive:        app.NewWorkspaceStorageBridge(driveSvc, nil),
		Clock:        fc,
		Config:       func() *config.Config { return cfg },
		Argon2Params: auth.Argon2Params{Memory: 64, Iterations: 1, Parallelism: 1, SaltLength: 16, KeyLength: 32},
	})
	if err != nil {
		_ = driveSvc.Close()
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	admin, _, err := authSvc.BootstrapHeadless(ctx, auth.SetupInput{
		Email:       "admin@example.test",
		Username:    "admin",
		DisplayName: "Admin",
		Password:    isolationPassword,
		Source:      "cli",
	}, true)
	if err != nil {
		_ = driveSvc.Close()
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	if _, err := driveSvc.CreateFile(ctx, admin.WorkspaceID, "", "legacy.txt", strings.NewReader("before upgrade")); err != nil {
		_ = driveSvc.Close()
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	slug, err := store.Queries().GetDriveStorageSlug(ctx, admin.WorkspaceID)
	if err != nil {
		_ = driveSvc.Close()
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatal(err)
	}
	adminRoot := filepath.Join(cfg.LocalStorageRoot(), "users", slug)

	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: dataDir,
		Kind:    backup.KindManual,
		Clock:   fc,
	})
	if err != nil {
		_ = driveSvc.Close()
		cryptoSvc.Close()
		_ = store.Close()
		t.Fatalf("backup.Create older schema: %v", err)
	}
	if created.Manifest.SchemaVersion != oldVersion {
		t.Fatalf("archive schema = %d, want %d", created.Manifest.SchemaVersion, oldVersion)
	}
	if err := driveSvc.Close(); err != nil {
		t.Fatal(err)
	}
	cryptoSvc.Close()
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	// Add a file on disk after the backup and restore the older-schema archive.
	driveFixtureFile(t, filepath.Join(adminRoot, "post-backup.txt"), []byte("discovered on upgrade start"))
	if _, err := backup.Restore(ctx, backup.RestoreOptions{
		DataDir:     dataDir,
		ArchivePath: created.Entry.Path,
	}); err != nil {
		t.Fatalf("backup.Restore older schema: %v", err)
	}

	// Start the current binary on the restored older-schema data directory:
	// migrations run as usual, and the restore reconcile job scans the Workspace.
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	waitForRestoreReconcileSucceeded(t, upgraded, dataDir)

	maxSchema, err := backup.MaxKnownSchemaVersion(nil)
	if err != nil {
		t.Fatal(err)
	}
	var currentVer int64
	if err := upgraded.DB.Reader().QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&currentVer); err != nil {
		t.Fatal(err)
	}
	if currentVer != maxSchema {
		t.Fatalf("upgraded schema version = %d, want %d", currentVer, maxSchema)
	}

	adminCookie := loginAccount(t, upgraded, "admin", isolationPassword)
	items := listDrive(t, upgraded, adminCookie, "").Items
	driveItemNamed(t, items, "legacy.txt")
	driveItemNamed(t, items, "post-backup.txt")
}

func TestRestoreReconcileKeepsMarkerAndRedactsErrorUntilRetrySucceeds(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	f := newIsolationFixture(t)
	dataDir := f.ti.DataDir
	bobRoot := f.ti.WorkspaceStoragePath(t, f.bob.WorkspaceID)

	created, err := backup.Create(ctx, backup.CreateOptions{
		DataDir: dataDir,
		Kind:    backup.KindManual,
		Clock:   f.ti.Clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	if _, err := backup.Restore(ctx, backup.RestoreOptions{
		DataDir:     dataDir,
		ArchivePath: created.Entry.Path,
	}); err != nil {
		t.Fatal(err)
	}

	// Temporarily detach Bob's Workspace directory so the first reconcile attempt fails.
	detached := filepath.Join(t.TempDir(), "bob-detached")
	if err := os.Rename(bobRoot, detached); err != nil {
		t.Fatal(err)
	}

	restarted := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithJobBaseBackoff(time.Second),
	)

	// Wait for attempt 1 to fail and re-queue with a redacted error while keeping the marker.
	var firstErr string
	waitUntilRestoreCondition(t, "first restore reconcile attempt recorded error", func() bool {
		status, attempts, _, lastErr, found := queryRestoreReconcileJobStatus(t, restarted)
		if !found || attempts < 1 || status != string(jobs.StatusQueued) || lastErr == "" {
			return false
		}
		firstErr = lastErr
		return true
	})
	if strings.Contains(firstErr, bobRoot) || strings.Contains(firstErr, "bob") {
		t.Fatalf("restore reconcile last_error leaked Workspace path or username: %q", firstErr)
	}
	if present, err := backup.HasReconcileMarker(dataDir); err != nil || !present {
		t.Fatalf("reconcile marker was cleared despite failed scan: (%v, %v)", present, err)
	}

	// Restore Bob's directory and advance the test clock past backoff so retry succeeds.
	if err := os.Rename(detached, bobRoot); err != nil {
		t.Fatal(err)
	}
	driveFixtureFile(t, filepath.Join(bobRoot, "after-recovery.txt"), []byte("recovered"))
	restarted.Clock.Advance(time.Minute)
	restarted.Jobs.Wake()

	waitForRestoreReconcileSucceeded(t, restarted, dataDir)

	bobCookie := loginAccount(t, restarted, "bob", isolationPassword)
	driveItemNamed(t, listDrive(t, restarted, bobCookie, "").Items, "after-recovery.txt")
}

// A restore that stopped after moving the database aside leaves no
// outpost.db. Starting then must not create an empty database in its place.
func TestStartRefusesAnInterruptedRestore(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	safety := filepath.Join(dataDir, "outpost-pre-restore-20261203T090000Z.db")
	archive := filepath.Join(dataDir, "backups", "manual", "outpost-backup-20261202T030000Z.tar.gz")
	intent, err := json.Marshal(backup.RestoreIntent{StartedAt: time.Now(), ArchivePath: archive, SafetyCopyPath: safety})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(backup.RestoreIntentPath(dataDir), intent, 0o600); err != nil {
		t.Fatal(err)
	}

	inst, err := app.New(app.Options{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":   dataDir,
			"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080",
		},
		LogSink: io.Discard,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = inst.Close() }()

	startErr := inst.Start(t.Context())
	if !errors.Is(startErr, backup.ErrRestoreInterrupted) {
		t.Fatalf("Start = %v, want ErrRestoreInterrupted", startErr)
	}
	for _, want := range []string{safety, "outpost restore " + archive, "outpost restore --undo"} {
		if !strings.Contains(startErr.Error(), want) {
			t.Errorf("Start error %q does not name %q", startErr, want)
		}
	}
	if _, err := os.Stat(filepath.Join(dataDir, "outpost.db")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Start created outpost.db during an interrupted restore: %v", err)
	}
}
