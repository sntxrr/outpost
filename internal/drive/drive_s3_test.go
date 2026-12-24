package drive_test

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func TestDriveS3DefaultReapsLocalUploadStaging(t *testing.T) {
	t.Parallel()
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "stage-bucket")
	env := testutil.WithEnv(map[string]string{
		"OUTPOST_STORAGE_BACKEND":              "s3",
		"OUTPOST_STORAGE_S3_ENDPOINT":          s3.URL(),
		"OUTPOST_STORAGE_S3_BUCKET":            "stage-bucket",
		"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     fakes3.TestAccessKey,
		"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": fakes3.TestSecretKey,
	})
	client := testutil.WithS3HTTPClient(s3.Client())
	f := newSingleUserDriveFixture(t, env, client)
	eventuallyDrive(t, "S3 starter folders are indexed", func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath, nil, f.AliceCookie, nil)
		if res.StatusCode != http.StatusOK {
			return false
		}
		items := apiclient.Decode[drive.Listing](t, raw).Items
		return len(items) == 1 && items[0].Name == "Notes" && items[0].Kind == "folder"
	})
	// The seed job indexes Notes before it finishes, and an active S3 storage
	// job turns a storage switch down with 409 storage_job_conflict.
	waitS3SeedSucceeded(t, f.TI, f.Alice.WorkspaceID)
	local := t.TempDir()
	res, raw := putWorkspaceStorageBody(t, f.TI, f.AdminCookie, adminUserPath+"/"+f.Alice.ID+"/storage", map[string]any{
		"backend": "local", "local_root": local,
	})
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	var stageID string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), "SELECT value FROM instance_settings WHERE key = 'drive.stage_id'").Scan(&stageID); err != nil {
		t.Fatal(err)
	}
	if err := uuid.Validate(stageID); err != nil {
		t.Fatalf("invalid staging namespace: %v", err)
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	staging := filepath.Join(f.TI.DataDir, "uploads")
	abandoned := filepath.Join(staging, ".outpost.upload."+stageID+"."+uuid.NewString()+".tmp")
	foreign := filepath.Join(staging, ".outpost.upload."+uuid.NewString()+"."+uuid.NewString()+".tmp")
	apiclient.WriteFixtureFile(t, abandoned, []byte("abandoned"))
	apiclient.WriteFixtureFile(t, foreign, []byte("another namespace"))
	ti := testutil.NewTestInstance(t, env, client, testutil.WithDataDir(f.TI.DataDir))
	if _, err := os.Stat(abandoned); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("abandoned upload stage was not removed: %v", err)
	}
	apiclient.AssertFileBytes(t, foreign, []byte("another namespace"))
	driveItemNamed(t, listDrive(t, ti, f.AliceCookie, "").Items, "Notes")
}

// waitS3SeedSucceeded waits for the Workspace's starter S3 job to finish. It
// fails at once if the job ends in any state other than succeeded.
func waitS3SeedSucceeded(t *testing.T, ti *testutil.TestInstance, workspaceID string) {
	t.Helper()
	eventuallyDrive(t, "S3 starter job did not finish", func() bool {
		var status string
		var lastError sql.NullString
		err := ti.DB.Reader().QueryRowContext(t.Context(), `
			SELECT status, last_error FROM jobs
			WHERE workspace_id = ? AND kind = 'drive.s3_seed'
			ORDER BY created_at DESC, id DESC LIMIT 1
		`, workspaceID).Scan(&status, &lastError)
		if err != nil {
			t.Fatal(err)
		}
		switch status {
		case "succeeded":
			return true
		case "failed", "cancelled":
			t.Fatalf("S3 starter job %s: %s", status, lastError.String)
		}
		return false
	})
}

func TestDriveS3ConfigPrecedenceEncryptionAndOverlap(t *testing.T) {
	t.Parallel()
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "main-bucket", "alice-bucket", "toml-bucket", "env-bucket")
	s3.Put("main-bucket", "shared/users/alice/default.txt", []byte("from instance default"), time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))
	s3.Put("alice-bucket", "team/db-file.txt", []byte("from db override"), time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))
	s3.Put("toml-bucket", "toml-prefix/toml-file.txt", []byte("from toml override"), time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))
	s3.Put("env-bucket", "env-prefix/env-file.txt", []byte("from env override"), time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC))

	f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	aliceStorage := adminUserPath + "/" + f.Alice.ID + "/storage"
	bobStorage := adminUserPath + "/" + f.Bob.ID + "/storage"

	// 1. Instance default storage settings via Admin API (step-up gated, encrypted at rest, no credential leaks).
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/admin/settings/storage", nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	view := apiclient.Decode[settings.StorageSettingsView](t, raw)
	if view.Backend != "local" || view.AccessKeyIDSet || view.SecretAccessKeySet {
		t.Fatalf("unexpected initial storage settings: %+v", view)
	}

	// Non-admin cannot access storage settings.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/admin/settings/storage", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusForbidden, "admin_required")

	// Step-up required after 15m window.
	f.TI.Clock.Advance(16 * time.Minute)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{"backend": "s3"}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusForbidden, "step_up_required")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": testPassword}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	// Bad credentials fail connection check (502 storage_connection_failed).
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":           "s3",
		"endpoint":          s3.URL(),
		"region":            fakes3.TestRegion,
		"bucket":            "main-bucket",
		"prefix":            "shared",
		"path_style":        true,
		"access_key_id":     fakes3.TestAccessKey,
		"secret_access_key": "wrong-secret",
	}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")

	// Valid Instance default S3 config saves cleanly and encrypts credentials in SQLite.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"backend":           "s3",
		"endpoint":          s3.URL(),
		"region":            fakes3.TestRegion,
		"bucket":            "main-bucket",
		"prefix":            "shared",
		"path_style":        true,
		"access_key_id":     fakes3.TestAccessKey,
		"secret_access_key": fakes3.TestSecretKey,
	}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if bytes.Contains(raw, []byte(fakes3.TestAccessKey)) || bytes.Contains(raw, []byte(fakes3.TestSecretKey)) {
		t.Fatalf("storage settings response leaked S3 credentials: %s", raw)
	}
	view = apiclient.Decode[settings.StorageSettingsView](t, raw)
	if view.Backend != "s3" || !view.AccessKeyIDSet || !view.SecretAccessKeySet || !view.RestartRequired {
		t.Fatalf("unexpected updated storage settings: %+v", view)
	}

	// Changing bucket without replacing credentials must be rejected.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"bucket": "alice-bucket",
	}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/admin/settings/storage", map[string]any{
		"endpoint": strings.Replace(s3.URL(), "http:", "https:", 1),
	}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")

	// 2. Attach per-Workspace S3 override for Alice and verify overlap checks.
	attached := attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, "alice-bucket", "team")
	if attached.Backend != "s3" || attached.Source != config.SourceDB || attached.S3 == nil || !attached.S3.AccessKeyIDSet {
		t.Fatalf("unexpected attached S3 storage: %+v", attached)
	}

	// Overlapping S3 locations for Bob must fail with 409 workspace_storage_overlap without leaking Alice's bucket/prefix.
	for _, attempt := range []struct {
		bucket string
		prefix string
	}{
		{"alice-bucket", "team"},
		{"alice-bucket", "team/nested"},
		{"alice-bucket", ""},
		{"main-bucket", "shared/users"},
		{"main-bucket", "shared"},
	} {
		res, raw = putWorkspaceStorageBody(t, f.TI, f.AdminCookie, bobStorage, map[string]any{
			"backend": "s3",
			"s3": map[string]any{
				"endpoint":          s3.URL(),
				"region":            fakes3.TestRegion,
				"bucket":            attempt.bucket,
				"prefix":            attempt.prefix,
				"path_style":        true,
				"access_key_id":     fakes3.TestAccessKey,
				"secret_access_key": fakes3.TestSecretKey,
			},
		})
		apiclient.AssertStatus(t, res, raw, http.StatusConflict, "workspace_storage_overlap")
		if bytes.Contains(raw, []byte("alice-bucket")) || bytes.Contains(raw, []byte("team")) {
			t.Fatalf("overlap response leaked conflicting bucket/prefix: %s", raw)
		}
	}

	// Sibling non-overlapping prefix ("team-2") in the same bucket succeeds!
	bobAttached := attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Bob.ID, s3, "alice-bucket", "team-2")
	if bobAttached.Backend != "s3" || bobAttached.S3 == nil || bobAttached.S3.Prefix != "team-2" {
		t.Fatalf("expected sibling prefix team-2 to succeed: %+v", bobAttached)
	}

	// Check raw SQLite tables & logs never contain plaintext S3 credentials.
	for _, query := range []string{
		"SELECT value FROM instance_settings WHERE key IN ('storage.s3.access_key_id', 'storage.s3.secret_access_key')",
		"SELECT access_key_id_enc, secret_access_key_enc FROM workspace_s3_overrides",
	} {
		rows, err := f.TI.DB.Reader().QueryContext(t.Context(), query)
		if err != nil {
			t.Fatal(err)
		}
		cols, _ := rows.Columns()
		for rows.Next() {
			vals := make([]string, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			for _, v := range vals {
				if strings.Contains(v, fakes3.TestAccessKey) || strings.Contains(v, fakes3.TestSecretKey) {
					t.Fatalf("plaintext S3 credential stored in SQLite (%s)", query)
				}
			}
		}
		_ = rows.Close()
	}
	if logs := f.TI.Logs.String(); strings.Contains(logs, fakes3.TestAccessKey) || strings.Contains(logs, fakes3.TestSecretKey) {
		t.Fatal("S3 credentials appeared in structured logs")
	}

	// 3. Restart precedence: DB -> TOML -> Env -> DB.
	dbItem := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "db-file.txt")
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	tomlCfg := fmt.Sprintf(`
[storage.workspace_s3_overrides.alice]
endpoint = %q
region = %q
bucket = "toml-bucket"
prefix = "toml-prefix"
path_style = true
access_key_id = %q
secret_access_key = %q
`, s3.URL(), fakes3.TestRegion, fakes3.TestAccessKey, fakes3.TestSecretKey)
	envOverrideJSON, err := json.Marshal(map[string]any{
		"alice": map[string]any{
			"endpoint":          s3.URL(),
			"region":            fakes3.TestRegion,
			"bucket":            "env-bucket",
			"prefix":            "env-prefix",
			"path_style":        true,
			"access_key_id":     fakes3.TestAccessKey,
			"secret_access_key": fakes3.TestSecretKey,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	trials := []struct {
		wantFile string
		source   config.Source
		opts     []testutil.Option
	}{
		{wantFile: "db-file.txt", source: config.SourceDB},
		{wantFile: "toml-file.txt", source: config.SourceTOML, opts: []testutil.Option{testutil.WithTOMLBytes([]byte(tomlCfg))}},
		{wantFile: "env-file.txt", source: config.SourceEnv, opts: []testutil.Option{
			testutil.WithTOMLBytes([]byte(tomlCfg)),
			testutil.WithEnv(map[string]string{"OUTPOST_WORKSPACE_S3_OVERRIDES": string(envOverrideJSON)}),
		}},
		{wantFile: "db-file.txt", source: config.SourceDB},
	}
	for i, trial := range trials {
		opts := append([]testutil.Option{testutil.WithDataDir(f.TI.DataDir), testutil.WithS3HTTPClient(s3.Client())}, trial.opts...)
		ti := testutil.NewTestInstance(t, opts...)
		res, raw := apiclient.DoJSON(t, ti, http.MethodGet, aliceStorage, nil, f.AdminCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		st := apiclient.Decode[drive.WorkspaceStorage](t, raw)
		if st.Source != trial.source || st.Locked != (trial.source != config.SourceDB) {
			t.Fatalf("trial %d: storage = %+v", i, st)
		}
		if st.Locked {
			// Re-verify step-up on the restarted instance so the lock check (409) runs.
			res, raw = apiclient.DoJSON(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{"password": testPassword}, f.AdminCookie, apiclient.SameOriginHeaders(ti))
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			// Locked override cannot be changed via API.
			res, raw = putWorkspaceStorageBody(t, ti, f.AdminCookie, aliceStorage, map[string]any{"backend": "default"})
			apiclient.AssertStatus(t, res, raw, http.StatusConflict, "managed_by_config")
		}
		item := driveItemNamed(t, listDrive(t, ti, f.AliceCookie, "").Items, trial.wantFile)
		if i == 0 && item.ID != dbItem.ID {
			t.Fatal("same persisted S3 override changed item ID on restart")
		}
		if i == 1 && item.ID == dbItem.ID {
			t.Fatal("different S3 bucket/prefix reused old item ID")
		}
		if err := ti.Instance.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

// TestDriveBackendReadConformance runs the same read, Range, conditional,
// archive, classification, view-metadata, and isolation assertions against BOTH
// a local Workspace and an S3-backed Workspace.
func TestDriveBackendReadConformance(t *testing.T) {
	t.Parallel()
	const (
		fileName = "résumé [draft].html"
		original = "<script>0123456789</script>"
		edited   = "<script>abcdefghij</script>"
	)

	type backendFixture struct {
		name        string
		isS3        bool
		s3          *fakes3.Server
		f           driveFixture
		mutateFile  func(t *testing.T, data []byte)
		deleteFile  func(t *testing.T)
		rescanOrGet func(t *testing.T)
	}

	makeLocal := func(t *testing.T) backendFixture {
		f := newDriveFixture(t)
		root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Reports", fileName), []byte(original))
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Reports", "Summary.txt"), []byte("summary bytes"))
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Reports", "Nested", "Detail.txt"), []byte("nested bytes"))
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Reports", ".hidden.txt"), []byte("hidden"))
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Reports", ".git", "config"), []byte("git"))
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Reports", ".DS_Store"), []byte("junk"))
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Reports", "~$lock.docx"), []byte("junk"))
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Reports", ".syncthing.a.tmp"), []byte("junk"))
		apiclient.WriteFixtureFile(t, filepath.Join(root, ".trash", "ignored.txt"), []byte("trash"))
		apiclient.WriteFixtureFile(t, filepath.Join(root, ".outpost", "ignored.txt"), []byte("internal"))
		if err := os.MkdirAll(filepath.Join(root, "EmptyFolder"), 0o755); err != nil {
			t.Fatal(err)
		}
		scanDriveDownloads(t, f.TI)
		target := filepath.Join(root, "Reports", fileName)
		return backendFixture{
			name: "local",
			f:    f,
			mutateFile: func(t *testing.T, data []byte) {
				info, err := os.Stat(target)
				if err != nil {
					t.Fatal(err)
				}
				apiclient.WriteFixtureFile(t, target, data)
				if err := os.Chtimes(target, info.ModTime(), info.ModTime()); err != nil {
					t.Fatal(err)
				}
			},
			deleteFile: func(t *testing.T) {
				if err := os.Remove(target); err != nil {
					t.Fatal(err)
				}
			},
			rescanOrGet: func(t *testing.T) { scanDriveDownloads(t, f.TI) },
		}
	}

	makeS3 := func(t *testing.T) backendFixture {
		s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "conformance")
		s3.SetMaxPageKeys(2) // Exercise ListObjectsV2 pagination across every scan!
		mod := time.Date(2026, 4, 2, 12, 0, 0, 123400000, time.UTC)
		s3.Put("conformance", "ws/Reports/"+fileName, []byte(original), mod)
		s3.Put("conformance", "ws/Reports/Summary.txt", []byte("summary bytes"), mod)
		s3.Put("conformance", "ws/Reports/Nested/Detail.txt", []byte("nested bytes"), mod)
		s3.Put("conformance", "ws/Reports/.hidden.txt", []byte("hidden"), mod)
		s3.Put("conformance", "ws/Reports/.git/config", []byte("git"), mod)
		s3.Put("conformance", "ws/Reports/.DS_Store", []byte("junk"), mod)
		s3.Put("conformance", "ws/Reports/~$lock.docx", []byte("junk"), mod)
		s3.Put("conformance", "ws/Reports/.syncthing.a.tmp", []byte("junk"), mod)
		s3.Put("conformance", "ws/.trash/ignored.txt", []byte("trash"), mod)
		s3.Put("conformance", "ws/.outpost/ignored.txt", []byte("internal"), mod)
		s3.Put("conformance", "ws/EmptyFolder/", nil, mod) // Explicit trailing-slash empty folder placeholder

		f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
		attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, "conformance", "ws")
		return backendFixture{
			name: "s3",
			isS3: true,
			s3:   s3,
			f:    f,
			mutateFile: func(t *testing.T, data []byte) {
				s3.Put("conformance", "ws/Reports/"+fileName, data, mod.Add(time.Minute))
			},
			deleteFile: func(t *testing.T) {
				s3.Delete("conformance", "ws/Reports/"+fileName)
			},
			rescanOrGet: func(t *testing.T) {
				if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
					t.Fatal(err)
				}
			},
		}
	}

	for _, ctor := range []func(*testing.T) backendFixture{makeLocal, makeS3} {
		bf := ctor(t)
		t.Run(bf.name, func(t *testing.T) {
			f := bf.f
			rootItems := listDrive(t, f.TI, f.AliceCookie, "").Items
			reports := driveItemNamed(t, rootItems, "Reports")
			emptyDir := driveItemNamed(t, rootItems, "EmptyFolder")
			if emptyDir.Kind != "folder" {
				t.Fatalf("EmptyFolder kind = %q, want folder", emptyDir.Kind)
			}
			for _, hiddenName := range []string{".trash", ".outpost"} {
				if slices.ContainsFunc(rootItems, func(i drive.Item) bool { return i.Name == hiddenName }) {
					t.Fatalf("ignored internal entry %q appeared in root listing", hiddenName)
				}
			}

			// Default listing hides dotfiles and transient junk.
			visible := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+reports.ID).Items
			item := driveItemNamed(t, visible, fileName)
			summary := driveItemNamed(t, visible, "Summary.txt")
			if slices.ContainsFunc(visible, func(i drive.Item) bool { return strings.HasPrefix(i.Name, ".") || strings.HasPrefix(i.Name, "~$") }) {
				t.Fatalf("hidden/junk files leaked into default listing: %+v", visible)
			}

			// show_hidden=true shows .hidden.txt and .git, never .DS_Store, ~$lock.docx, or .syncthing.*.tmp.
			withHidden := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+reports.ID+"&show_hidden=true").Items
			hiddenItem := driveItemNamed(t, withHidden, ".hidden.txt")
			gitDir := driveItemNamed(t, withHidden, ".git")
			if !hiddenItem.Hidden || !gitDir.Hidden {
				t.Fatalf("expected hidden flag on .hidden.txt and .git")
			}
			for _, junk := range []string{".DS_Store", "~$lock.docx", ".syncthing.a.tmp"} {
				if slices.ContainsFunc(withHidden, func(i drive.Item) bool { return i.Name == junk }) {
					t.Fatalf("transient junk %q appeared even with show_hidden=true", junk)
				}
			}

			// SQLite view metadata (stars + folder layout) works on both local & S3.
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodPut, driveItemsPath+"/stars", map[string]any{
				"item_ids": []string{item.ID}, "starred": true,
			}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
			apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
			starred := listDrive(t, f.TI, f.AliceCookie, "?view=starred").Items
			driveItemNamed(t, starred, fileName)

			res, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, driveItemsPath+"/"+reports.ID+"/layout", map[string]string{
				"layout": "grid",
			}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
			apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")

			// Cross-Workspace isolation (Bob and Admin get 404).
			for _, cookie := range []*http.Cookie{f.BobCookie, f.AdminCookie} {
				res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDownloadPath(item.ID), nil, cookie, nil)
				apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
			}

			// Full GET + HEAD + Range + If-Range + multipart + 416 + 304.
			endpoint := itemDownloadPath(item.ID)
			get := func(method string, headers map[string]string) (*http.Response, []byte) {
				t.Helper()
				return apiclient.DoJSON(t, f.TI, method, endpoint, nil, f.AliceCookie, headers)
			}
			seqBeforeOpen := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
			res, raw = get(http.MethodGet, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			assertAttachment(t, res, fileName, "application/octet-stream")
			tag := res.Header.Get("ETag")
			if string(raw) != original || res.ContentLength != int64(len(original)) || res.Header.Get("Accept-Ranges") != "bytes" {
				t.Fatalf("unexpected GET: %q %v", raw, res.Header)
			}
			if bf.isS3 && apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID) != seqBeforeOpen {
				t.Fatal("opening unchanged S3 bytes rewrote the Drive index")
			}

			res, raw = get(http.MethodHead, map[string]string{"Range": "bytes=1-6"})
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			if len(raw) != 0 || res.ContentLength != int64(len(original)) || res.Header.Get("ETag") != tag {
				t.Fatalf("unexpected HEAD: %q %v", raw, res.Header)
			}

			if bf.isS3 {
				bf.s3.ResetStats()
			}
			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=1-6", "If-Range": tag})
			apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
			if string(raw) != "script" || res.Header.Get("Content-Range") != fmt.Sprintf("bytes 1-6/%d", len(original)) {
				t.Fatalf("unexpected single Range: %q %v", raw, res.Header)
			}
			if bf.isS3 {
				if got := bf.s3.RangeHeaders(); len(got) != 1 || got[0] != "bytes=1-6" {
					t.Fatalf("S3 did not receive exact bounded Range passthrough: %v", got)
				}
			}

			link := createShareLinkForTest(t, f, item.ID, "Backend conformance")
			token := extractShareToken(t, link.URL)
			public := "/api/v1/public/shares/" + token
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, public, nil, nil, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, public+"/download", nil, nil, map[string]string{"Range": "bytes=1-6"})
			apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
			if string(raw) != "script" || res.Header.Get("ETag") != tag {
				t.Fatalf("unexpected shared Range: %q %v", raw, res.Header)
			}

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=-9"})
			apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
			if string(raw) != "</script>" {
				t.Fatalf("unexpected suffix range: %q", raw)
			}

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=1-6", "If-Range": `"stale"`})
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			if string(raw) != original {
				t.Fatalf("stale If-Range did not return full body: %q", raw)
			}

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=0-1,8-11"})
			apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
			media, params, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
			if err != nil || media != "multipart/byteranges" {
				t.Fatalf("expected multipart/byteranges, got %q (%v)", media, err)
			}
			mr := multipart.NewReader(bytes.NewReader(raw), params["boundary"])
			for _, want := range []string{original[:2], original[8:12]} {
				p, err := mr.NextPart()
				if err != nil {
					t.Fatal(err)
				}
				gotPart, _ := io.ReadAll(p)
				if string(gotPart) != want {
					t.Fatalf("part = %q, want %q", gotPart, want)
				}
			}

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=999-"})
			apiclient.AssertStatus(t, res, raw, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")
			if res.Header.Get("Content-Type") != httpapi.ProblemContentType {
				t.Fatalf("416 content-type = %q", res.Header.Get("Content-Type"))
			}

			res, raw = get(http.MethodGet, map[string]string{"If-None-Match": tag})
			apiclient.AssertStatus(t, res, raw, http.StatusNotModified, "")

			// Check direct and preflight requests against the effective Workspace root.
			var rootIDs []string
			for _, item := range rootItems {
				rootIDs = append(rootIDs, item.ID)
			}
			fullRoot := selectionDownloadPath(rootIDs...)
			for _, endpoint := range []string{fullRoot, fullRoot + "&check=true"} {
				res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, f.AliceCookie, nil)
				apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "workspace_root_export")
				downloadProblem(t, res, raw)
			}
			for _, rootID := range []string{"root", "."} {
				res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDownloadPath(rootID), nil, f.AliceCookie, nil)
				apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
			}
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, selectionDownloadPath(emptyDir.ID, driveItemNamed(t, rootItems, "Notes").ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			assertArchiveEntries(t, raw, map[string]string{"EmptyFolder/": "", "Notes/": ""})

			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDownloadPath(reports.ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			assertArchiveEntries(t, raw, map[string]string{
				fileName: original, "Summary.txt": "summary bytes", "Nested/": "", "Nested/Detail.txt": "nested bytes",
			})

			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, selectionDownloadPath(item.ID, summary.ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			assertArchiveEntries(t, raw, map[string]string{fileName: original, "Summary.txt": "summary bytes"})

			// Mid-read change detection (ErrContentChanged) + stale If-Match / If-Range.
			opened, err := f.TI.Instance.Drive().OpenContent(t.Context(), f.Alice.WorkspaceID, item.ID)
			if err != nil {
				t.Fatal(err)
			}
			bf.mutateFile(t, []byte(edited))
			data, err := io.ReadAll(opened.Reader)
			_ = opened.Reader.Close()
			if !errors.Is(err, drive.ErrContentChanged) || len(data) != 0 {
				t.Fatalf("expected ErrContentChanged on mutated stream, got data=%q err=%v", data, err)
			}

			res, raw = get(http.MethodGet, map[string]string{"If-Match": tag})
			apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

			res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=1-6", "If-Range": tag})
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			if string(raw) != edited || res.Header.Get("ETag") == tag {
				t.Fatalf("expected fresh full body on stale If-Range: %q %v", raw, res.Header)
			}

			// External deletion returns 404.
			bf.deleteFile(t)
			res, raw = get(http.MethodGet, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
		})
	}
}

func TestS3NotesMetadataBackfillAllowsConcurrentDriveRead(t *testing.T) {
	t.Parallel()
	const bucket, key = "notes-bucket", "ws/Notes/Entry.md"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	now := time.Date(2026, 4, 5, 9, 0, 0, 0, time.UTC)
	s3.Put(bucket, key, []byte("# Old version\n\n#old-tag\n"), now)
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(now))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", time.Time{})
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	note := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, "Entry.md")

	started, release := s3.HoldNextObjectGet()
	defer release()
	s3.Put(bucket, key, []byte("# Intermediate version\n\n#intermediate-tag\n"), now.Add(time.Second))
	scanned := make(chan error, 1)
	go func() { scanned <- f.TI.Instance.Drive().ScanExisting(t.Context()) }()
	select {
	case <-started:
	case <-time.After(driveWaitLimit):
		t.Fatal("metadata refresh did not request the remote Note bytes")
	}

	updated := []byte("# New version\n\n#new-tag\n")
	s3.Put(bucket, key, updated, now.Add(2*time.Second))
	readCtx, cancel := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancel()
	req, err := http.NewRequestWithContext(readCtx, http.MethodGet, f.TI.URL+driveItemsPath+"/"+note.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.AliceCookie)
	resp, err := f.TI.Client.Do(req)
	if err != nil {
		t.Fatalf("Drive read blocked behind the S3 Notes GET: %v", err)
	}
	raw, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")

	release()
	select {
	case err := <-scanned:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(driveWaitLimit):
		t.Fatal("metadata refresh did not finish after the remote response was released")
	}
	metadataPath := notesBasePath + "/" + note.ID + "/metadata"
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, metadataPath, nil, f.AliceCookie, nil)
	// The read-through can wake the monitor and publish the newer version
	// before our manual scan returns. The old tags must never be current.
	if resp.StatusCode == http.StatusOK {
		got := apiclient.Decode[struct{ Tags []string }](t, raw)
		if !slices.Equal(got.Tags, []string{"new-tag"}) {
			t.Fatalf("stale remote Note metadata became current: %+v", got)
		}
	} else {
		apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"?tag=new-tag", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	items := apiclient.Decode[drive.NoteList](t, raw).Items
	if len(items) != 1 || items[0].ID != note.ID {
		t.Fatalf("latest remote Note did not contribute its tags: %+v", items)
	}
}

func TestDriveS3AdaptivePollingRescanReadThroughAndMoves(t *testing.T) {
	t.Parallel()
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "poll-bucket")
	baseTime := time.Date(2026, 4, 5, 9, 0, 0, 0, time.UTC)
	s3.Put("poll-bucket", "ws/Reports/alpha.txt", []byte("alpha content unique"), baseTime)
	s3.Put("poll-bucket", "ws/Reports/dup1.txt", []byte("duplicate payload"), baseTime)
	s3.Put("poll-bucket", "ws/Reports/dup2.txt", []byte("duplicate payload"), baseTime)
	s3.Put("poll-bucket", "ws/Project/note.txt", []byte("project note body"), baseTime)

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(baseTime))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, "poll-bucket", "ws")
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", time.Time{})

	reports := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Reports")
	project := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Project")
	alpha := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+reports.ID).Items, "alpha.txt")
	dup1 := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+reports.ID).Items, "dup1.txt")
	dup2 := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+reports.ID).Items, "dup2.txt")
	projNote := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+project.ID).Items, "note.txt")

	// 1. Read-through validation on GET /items/{id} (external edit without waiting for poll).
	s3.Put("poll-bucket", "ws/Reports/alpha.txt", []byte("alpha edited externally!"), baseTime.Add(10*time.Second))
	updatedAlpha := getDriveItem(t, f.TI, f.AliceCookie, alpha.ID)
	if updatedAlpha.SizeBytes != int64(len("alpha edited externally!")) {
		t.Fatalf("read-through GET did not refresh size: %+v", updatedAlpha)
	}

	// 2. Same-poll recognizable external move (file rename & 1:1 folder move) preserves itm_ identity.
	s3.Rename("poll-bucket", "ws/Reports/alpha.txt", "ws/Archive/alpha-moved.txt")
	s3.Rename("poll-bucket", "ws/Project/note.txt", "ws/RenamedProject/note.txt")
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveRescanPath, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	eventuallyDrive(t, "rescan to observe external moves", func() bool {
		items := listDrive(t, f.TI, f.AliceCookie, "").Items
		observed := slices.ContainsFunc(items, func(i drive.Item) bool { return i.Name == "Archive" }) &&
			slices.ContainsFunc(items, func(i drive.Item) bool { return i.Name == "RenamedProject" })
		if !observed {
			// A scan superseded by a Workspace change retries on the Instance clock.
			f.TI.Clock.Advance(100 * time.Millisecond)
		}
		return observed
	})
	movedAlpha := getDriveItem(t, f.TI, f.AliceCookie, alpha.ID)
	if movedAlpha.Name != "alpha-moved.txt" {
		t.Fatalf("same-poll external move lost file identity: %+v", movedAlpha)
	}
	movedProject := getDriveItem(t, f.TI, f.AliceCookie, project.ID)
	movedProjNote := getDriveItem(t, f.TI, f.AliceCookie, projNote.ID)
	if movedProject.Name != "RenamedProject" || movedProjNote.ParentID != project.ID {
		t.Fatalf("1:1 folder move lost identity: folder=%+v note=%+v", movedProject, movedProjNote)
	}

	// 3. Two-poll external move within grace window preserves identity; ambiguous duplicates do not steal identity.
	s3.Delete("poll-bucket", "ws/Archive/alpha-moved.txt")
	s3.Delete("poll-bucket", "ws/Reports/dup1.txt")
	s3.Delete("poll-bucket", "ws/Reports/dup2.txt")
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+alpha.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")

	// Advance 30s (within 2m grace), re-add alpha at new path and one duplicate payload at new path.
	f.TI.Clock.Advance(30 * time.Second)
	s3.Put("poll-bucket", "ws/Recovered/alpha-back.txt", []byte("alpha edited externally!"), baseTime.Add(time.Minute))
	s3.Put("poll-bucket", "ws/Recovered/ambiguous.txt", []byte("duplicate payload"), baseTime.Add(time.Minute))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	recoveredAlpha := getDriveItem(t, f.TI, f.AliceCookie, alpha.ID)
	if recoveredAlpha.Name != "alpha-back.txt" {
		t.Fatalf("two-poll move within grace window lost identity: %+v", recoveredAlpha)
	}
	recoveredDir := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Recovered")
	ambiguous := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+recoveredDir.ID).Items, "ambiguous.txt")
	if ambiguous.ID == dup1.ID || ambiguous.ID == dup2.ID {
		t.Fatalf("ambiguous duplicate bytes stole an existing identity: %s", ambiguous.ID)
	}

	// 4. Adaptive polling cadence: active (30s with SSE) vs idle (10m without SSE or recent Drive activity).
	// First test active cadence with live SSE connection.
	streamCtx, cancelStream := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancelStream()
	since := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	live := apiclient.OpenWorkspaceStream(t, streamCtx, f.TI, f.AliceCookie, nil, since)
	s3.Put("poll-bucket", "ws/ActivePoll.txt", []byte("active poll file"), baseTime.Add(2*time.Minute))
	f.TI.Clock.Advance(drive.S3ActivePollInterval + time.Second)
	ev := apiclient.ReadWorkspaceEvent(t, live)
	activeItem := getDriveItem(t, f.TI, f.AliceCookie, ev.ResourceID)
	if activeItem.Name != "ActivePoll.txt" {
		t.Fatalf("active 30s poll did not deliver ActivePoll.txt: %+v", activeItem)
	}
	cancelStream()

	// Wait for SSE connection count to drop to 0, then advance past activity window so workspace becomes idle.
	eventuallyDrive(t, "SSE disconnect", func() bool {
		return f.TI.SSE.WorkspaceConnections(f.Alice.WorkspaceID) == 0
	})
	// Wait for a scan completed at the post-advance idle clock, not the
	// earlier active-poll scan whose LastChecked may still be flushing.
	beforeIdle := f.TI.Clock.Now().UTC()
	f.TI.Clock.Advance(6 * time.Minute)
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", beforeIdle)
	s3.ResetStats()
	f.TI.Clock.Advance(drive.S3ActivePollInterval + 5*time.Second)
	if checked := getDriveWatch(t, f.TI, f.AliceCookie).LastChecked; checked.Equal(f.TI.Clock.Now()) || s3.ListCount() != 0 {
		t.Fatal("idle Workspace polled on the active cadence")
	}
	s3.Put("poll-bucket", "ws/IdlePoll.txt", []byte("idle poll file"), baseTime.Add(15*time.Minute))
	f.TI.Clock.Advance(drive.S3IdlePollInterval + time.Second)
	eventuallyDrive(t, "idle poll to pick up IdlePoll.txt", func() bool {
		return slices.ContainsFunc(listDrive(t, f.TI, f.AliceCookie, "").Items, func(i drive.Item) bool {
			return i.Name == "IdlePoll.txt"
		})
	})

	// 5. An in-flight listing neither blocks a download nor overwrites newer live metadata.
	listStarted, releaseList := s3.HoldListing()
	defer releaseList()
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveRescanPath, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	select {
	case <-listStarted:
	case <-time.After(driveWaitLimit):
		t.Fatal("S3 listing did not start")
	}
	s3.Put("poll-bucket", "ws/Recovered/alpha-back.txt", []byte("newer than the listing"), baseTime.Add(16*time.Minute))
	readCtx, cancelRead := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancelRead()
	req, err := http.NewRequestWithContext(readCtx, http.MethodGet, f.TI.URL+itemDownloadPath(alpha.ID), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.AliceCookie)
	res, err = f.TI.Client.Do(req)
	if err != nil {
		t.Fatalf("download while listing was held: %v", err)
	}
	raw, err = io.ReadAll(res.Body)
	res.Body.Close()
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if err != nil || string(raw) != "newer than the listing" {
		t.Fatalf("unexpected download while listing was held: %q, %v", raw, err)
	}
	releaseList()
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", time.Time{})
	indexed := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+recoveredDir.ID).Items, "alpha-back.txt")
	if indexed.SizeBytes != int64(len(raw)) {
		t.Fatalf("stale listing overwrote newer live metadata: %+v", indexed)
	}

	// 6. A listing error reports failed watch status while live reads still work.
	s3.SetListFail(http.StatusServiceUnavailable)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveRescanPath, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "failed", time.Time{})
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+recoveredDir.ID).Items, "alpha-back.txt")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDownloadPath(alpha.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	s3.SetListFail(0)
	s3.Put("poll-bucket", "ws/RecoveredAfterOutage.txt", []byte("back online"), baseTime.Add(20*time.Minute))
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveRescanPath, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", time.Time{})
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "RecoveredAfterOutage.txt")
}

func TestDriveS3CapabilitiesAndConditionalWrites(t *testing.T) {
	t.Parallel()
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "ro-bucket", "ro-bucket-2")
	mod := time.Date(2026, 4, 6, 8, 0, 0, 0, time.UTC)
	s3.Put("ro-bucket", "ws/ledger.txt", []byte("readonly doc"), mod)
	s3.Put("ro-bucket-2", "other/next.txt", []byte("next bucket doc"), mod)

	f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, "ro-bucket", "ws")

	type capResp struct {
		Features struct {
			Drive      bool `json:"drive"`
			DriveWrite bool `json:"drive_write"`
			Uploads    bool `json:"uploads"`
		} `json:"features"`
		Drive struct {
			Backend  string `json:"backend"`
			ReadOnly bool   `json:"read_only"`
		} `json:"drive"`
	}

	// The background scan checks write conformance before indexing the new binding.
	doc := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "ledger.txt")
	// Both storage backends expose the same write capabilities once ready.
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me/capabilities", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("capabilities Cache-Control = %q, want private, no-store", res.Header.Get("Cache-Control"))
	}
	aliceCap := apiclient.Decode[capResp](t, raw)
	if aliceCap.Drive.Backend != "s3" || aliceCap.Drive.ReadOnly || !aliceCap.Features.DriveWrite || !aliceCap.Features.Uploads || !aliceCap.Features.Drive {
		t.Fatalf("unexpected S3 capabilities: %+v", aliceCap)
	}

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me/capabilities", nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	bobCap := apiclient.Decode[capResp](t, raw)
	if bobCap.Drive.Backend != "local" || bobCap.Drive.ReadOnly || !bobCap.Features.DriveWrite || !bobCap.Features.Uploads {
		t.Fatalf("unexpected local capabilities: %+v", bobCap)
	}

	docSearch := url.Values{"q": {"ledger"}}
	if hits := searchDrive(t, f.TI, f.AliceCookie, nil, docSearch).Items; len(hits) != 1 || hits[0].ID != doc.ID {
		t.Fatalf("S3 file missing from Workspace search: %+v", hits)
	}
	if hits := searchDrive(t, f.TI, f.BobCookie, nil, docSearch).Items; len(hits) != 0 {
		t.Fatalf("S3 search hit leaked to another Workspace: %+v", hits)
	}
	created, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders",
		map[string]string{"name": "Empty"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, created, raw, http.StatusCreated, "")
	if _, ok := s3.Object("ro-bucket", "ws/Empty/"); !ok {
		t.Fatal("empty folder placeholder was not stored")
	}

	upload := uploadURL("", "draft.md", "")
	response, raw := uploadBytes(t, f.TI, upload, []byte("---\nkind: draft\n---\n[[Other]]\n"), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, response, raw, http.StatusCreated, "")
	first := apiclient.Decode[drive.UploadResult](t, raw)
	initial, ok := s3.Object("ro-bucket", "ws/draft.md")
	if !ok || string(initial) != "---\nkind: draft\n---\n[[Other]]\n" || first.ETag == "" {
		t.Fatalf("initial Markdown bytes or ETag missing: %q, %+v", initial, first)
	}

	s3.BeforeWrite(http.MethodPut, "ws/draft.md", func() {
		s3.Put("ro-bucket", "ws/draft.md", []byte("external edit"), mod)
	})
	response, raw = uploadBytes(t, f.TI, upload, []byte("stale rewrite"), f.AliceCookie, map[string]string{"Origin": f.TI.URL, "If-Match": first.ETag})
	apiclient.AssertStatus(t, response, raw, http.StatusPreconditionFailed, "version_conflict")
	conflict, ok := s3.Object("ro-bucket", "ws/draft.md")
	if !ok || string(conflict) != "external edit" {
		t.Fatalf("conditional commit overwrote the external edit: %q", conflict)
	}
	get, _ := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+first.ID+"/content", nil, f.AliceCookie, nil)
	etag := get.Header.Get("ETag")
	response, raw = uploadBytes(t, f.TI, upload, []byte("updated [[Renamed]]\n"), f.AliceCookie, map[string]string{"Origin": f.TI.URL, "If-Match": etag})
	apiclient.AssertStatus(t, response, raw, http.StatusOK, "")
	result := apiclient.Decode[drive.UploadResult](t, raw)
	if result.ID != first.ID {
		t.Fatalf("conditional save changed the item ID: %q != %q", result.ID, first.ID)
	}
	if data, _ := s3.Object("ro-bucket", "ws/draft.md"); string(data) != "updated [[Renamed]]\n" {
		t.Fatalf("rewritten Markdown = %q", data)
	}

	// Rebind Alice to a different S3 bucket -> old ID invalidates, new file appears.
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, "ro-bucket-2", "other")
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "next.txt")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+doc.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	if hits := searchDrive(t, f.TI, f.AliceCookie, nil, docSearch).Items; len(hits) != 0 {
		t.Fatalf("S3 search retained a hit from the previous binding: %+v", hits)
	}

	// Detach Alice back to local Instance default -> write capabilities restored!
	res, raw = putWorkspaceStorageBody(t, f.TI, f.AdminCookie, adminUserPath+"/"+f.Alice.ID+"/storage", map[string]any{
		"backend": "default", "local_root": "",
	})
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me/capabilities", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	aliceCap = apiclient.Decode[capResp](t, raw)
	if aliceCap.Drive.Backend != "local" || aliceCap.Drive.ReadOnly || !aliceCap.Features.DriveWrite || !aliceCap.Features.Uploads {
		t.Fatalf("expected local writable capabilities after detach: %+v", aliceCap)
	}
}

func TestDriveS3FolderMoveRecoversAfterRestart(t *testing.T) {
	t.Parallel()
	const bucket = "jobs-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Project/Markdown.md", []byte("# Heading\n[[Asset]]\n"), time.Time{})
	s3.Put(bucket, "ws/Project/Empty/", nil, time.Time{})
	s3.Put(bucket, "ws/Archive/", nil, time.Time{})

	f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithJobBaseBackoff(time.Minute))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	root := listDrive(t, f.TI, f.AliceCookie, "")
	project := driveItemNamed(t, root.Items, "Project")
	archive := driveItemNamed(t, root.Items, "Archive")
	note := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+project.ID).Items, "Markdown.md")

	s3.FailWrite(http.MethodDelete, "ws/Project/Markdown.md", http.StatusServiceUnavailable)
	response, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "move", "item_ids": []string{project.ID}, "destination_id": archive.ID,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, response, raw, http.StatusAccepted, "")
	loc := response.Header.Get("Location")
	if !strings.HasPrefix(loc, "/api/v1/jobs/job_") {
		t.Fatalf("job Location = %q", loc)
	}
	job := func(ti *testutil.TestInstance, cookie *http.Cookie, status int) httpapi.JobResponseBody {
		res, body := apiclient.DoJSON(t, ti, http.MethodGet, loc, nil, cookie, nil)
		apiclient.AssertStatus(t, res, body, status, "")
		if status != http.StatusOK {
			return httpapi.JobResponseBody{}
		}
		return apiclient.Decode[httpapi.JobResponseBody](t, body)
	}
	eventuallyDrive(t, "folder move is queued again after interrupted deletion", func() bool {
		current := job(f.TI, f.AliceCookie, http.StatusOK)
		return current.Status == "queued" && current.Attempts == 1
	})
	job(f.TI, f.BobCookie, http.StatusNotFound)
	if data, ok := s3.Object(bucket, "ws/Archive/Project/Markdown.md"); !ok || string(data) != "# Heading\n[[Asset]]\n" {
		t.Fatalf("copied Markdown missing from S3: %q", data)
	}
	if _, ok := s3.Object(bucket, "ws/Project/Markdown.md"); !ok {
		t.Fatal("failed deletion removed source bytes")
	}

	dataDir := f.TI.DataDir
	now := f.TI.Clock.Now()
	f.TI.Server.Close()
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	s3.FailWrite(http.MethodDelete, "ws/Project/Markdown.md", 0)
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithStartTime(now.Add(2*time.Minute)), testutil.WithS3HTTPClient(s3.Client()))
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", testPassword)
	eventuallyDrive(t, "folder move finishes after restart", func() bool {
		current := job(f.TI, f.AliceCookie, http.StatusOK)
		return current.Status == "succeeded" && current.Attempts == 2
	})
	moved := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+archive.ID).Items, "Project")
	if moved.ID != project.ID || driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+moved.ID).Items, "Markdown.md").ID != note.ID {
		t.Fatal("remote move changed item identities")
	}
	if _, ok := s3.Object(bucket, "ws/Archive/Project/Empty/"); !ok {
		t.Fatal("move lost the empty folder placeholder")
	}
	if _, ok := s3.Object(bucket, "ws/Project/Markdown.md"); ok {
		t.Fatal("move left original Markdown bytes after recovery")
	}
}

func TestDriveS3TUSAndNoteBytes(t *testing.T) {
	t.Parallel()
	const bucket = "notes-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/", nil, time.Time{})
	f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	createNoteHTTP(t, f, map[string]any{"name": "Old storage.md", "content": "---\nOldStorage: local\n---\n"}, nil)
	if names := notePropertySuggestionsHTTP(t, f, f.AliceCookie, "old"); !slices.Equal(names, []string{"OldStorage"}) {
		t.Fatalf("local storage suggestions = %v", names)
	}
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")

	if names := notePropertySuggestionsHTTP(t, f, f.AliceCookie, "old"); len(names) != 0 {
		t.Fatalf("storage reassignment left stale suggestions: %v", names)
	}

	markdown := "---\r\nstatus: draft\r\n---\r\n![[Attachment.bin]]\r\n[[Previous title]]\r\n\r\nparchmentrose\r\n"
	note := createNoteHTTP(t, f, map[string]any{"parent_id": vault.ID, "name": "Links.md", "content": markdown}, nil)
	if data, _ := s3.Object(bucket, "ws/Notes/Links.md"); string(data) != markdown {
		t.Fatalf("created Markdown = %q", data)
	}
	if got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"parchmentrose"}}); got.TotalCount != 1 || got.Items[0].ID != note.ID {
		t.Fatalf("S3 creation was not immediately searchable: %+v", got)
	}
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, note.ID); got.Content != markdown || got.ETag != note.ETag {
		t.Fatalf("Note read disagrees with committed version: %+v", got)
	}
	rewritten := strings.NewReplacer("[[Previous title]]", "[[New title]]", "parchmentrose", "paperbloom", "status: draft", "status: published").Replace(markdown)
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = note.ETag
	res, body := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": rewritten}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, body, http.StatusOK, "")
	if data, _ := s3.Object(bucket, "ws/Notes/Links.md"); string(data) != rewritten {
		t.Fatalf("link rewrite changed unrelated Markdown bytes: %q", data)
	}
	if got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"paperbloom"}}); got.TotalCount != 1 || got.Items[0].ID != note.ID {
		t.Fatalf("S3 autosave was not immediately searchable: %+v", got)
	}
	if got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"parchmentrose"}}); got.TotalCount != 0 {
		t.Fatalf("S3 autosave left stale search results: %+v", got)
	}
	if got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"status = published"}}); got.TotalCount != 1 || got.Items[0].ID != note.ID {
		t.Fatalf("S3 autosave did not update the property: %+v", got)
	}
	if got := searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"status = draft"}}); got.TotalCount != 0 {
		t.Fatalf("S3 autosave left a stale property: %+v", got)
	}
	saved := apiclient.Decode[drive.NoteSaveResult](t, body)
	s3.Rename(bucket, "ws/Notes/Links.md", "ws/Notes/links.md")
	headers["If-Match"] = saved.ETag
	res, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "unsaved"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, body, http.StatusNotFound, "not_found")
	if data, _ := s3.Object(bucket, "ws/Notes/links.md"); string(data) != rewritten {
		t.Fatalf("saving a missing Note ID changed a case-equivalent S3 key: %q", data)
	}
	recovered := createNoteHTTP(t, f, map[string]any{
		"name": "Recovered.md", "content": rewritten, "drive_destination": true, "auto_number": true,
	}, nil)
	if recovered.InNoteFolder || recovered.ParentID != "" || recovered.Path != "Recovered.md" {
		t.Fatalf("recovery did not use the S3 Workspace root: %+v", recovered)
	}
	if data, _ := s3.Object(bucket, "ws/Recovered.md"); string(data) != rewritten {
		t.Fatalf("recovery changed Markdown bytes: %q", data)
	}

	s3.Put(bucket, "ws/Notes/External.md", []byte("---\nRemoteStatus: Remotewillow\n---\n"), time.Time{})
	res, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/rescan", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, body, http.StatusAccepted, "")
	eventuallyDrive(t, "S3 external Note search", func() bool {
		return searchNotesHTTP(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"remotestatus = remotewillow"}}).TotalCount == 1
	})

	attachment := []byte{0x00, 0xff, 0x01, 0x80, 0x09, 0x04}
	uploadID := createTUSUploadID(t, f, f.AliceCookie, vault.ID, "Attachment.bin", int64(len(attachment)), "", "")
	loc := tusUploadsPath + "/" + uploadID
	res, body = tusPatch(t, f.TI, loc, 0, attachment[:3], f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, http.StatusNoContent, "")
	if _, ok := s3.Object(bucket, "ws/Notes/Attachment.bin"); ok {
		t.Fatal("tus stage was visible before completion")
	}
	res, body = apiclient.DoJSON(t, f.TI, http.MethodHead, loc, nil, f.BobCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, res, body, http.StatusNotFound, "")
	res, body = apiclient.DoJSON(t, f.TI, http.MethodHead, loc, nil, f.AliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
	apiclient.AssertStatus(t, res, body, http.StatusOK, "")
	if res.Header.Get("Upload-Offset") != "3" {
		t.Fatalf("resumable offset = %s", res.Header.Get("Upload-Offset"))
	}
	res, body = tusPatch(t, f.TI, loc, 3, attachment[3:], f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, http.StatusNoContent, "")
	if data, _ := s3.Object(bucket, "ws/Notes/Attachment.bin"); !bytes.Equal(data, attachment) {
		t.Fatalf("committed attachment = %x", data)
	}

	etag := res.Header.Get("ETag")
	replacement := createTUSUploadID(t, f, f.AliceCookie, vault.ID, "Attachment.bin", 4, "", etag)
	s3.BeforeWrite(http.MethodPut, "ws/Notes/Attachment.bin", func() {
		s3.Put(bucket, "ws/Notes/Attachment.bin", []byte("external"), time.Time{})
	})
	res, body = tusPatch(t, f.TI, tusUploadsPath+"/"+replacement, 0, []byte("ours"), f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, http.StatusPreconditionFailed, "version_conflict")
	if data, _ := s3.Object(bucket, "ws/Notes/Attachment.bin"); string(data) != "external" {
		t.Fatalf("stale resumable upload replaced %q", data)
	}
}

func TestDriveS3CopyTrashRestorePurgeAndRetention(t *testing.T) {
	t.Parallel()
	const bucket = "trash-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Project/Keep.md", []byte("[[Reference]]\n"), time.Time{})
	s3.Put(bucket, "ws/Project/.git/config", []byte("git config"), time.Time{})
	s3.Put(bucket, "ws/Destination/", nil, time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	root := listDrive(t, f.TI, f.AliceCookie, "")
	project := driveItemNamed(t, root.Items, "Project")
	dest := driveItemNamed(t, root.Items, "Destination")
	run := func(method, route string, input any) {
		t.Helper()
		res, body := apiclient.DoJSON(t, f.TI, method, route, input, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, res, body, http.StatusAccepted, "")
		loc := res.Header.Get("Location")
		eventuallyDrive(t, "durable S3 mutation completes", func() bool {
			res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, loc, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, body, http.StatusOK, "")
			job := apiclient.Decode[httpapi.JobResponseBody](t, body)
			if job.LastError != nil {
				t.Fatalf("S3 job interrupted: %s", *job.LastError)
			}
			return job.Status == "succeeded"
		})
	}
	run(http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "copy", "item_ids": []string{project.ID}, "destination_id": dest.ID,
	})
	copy := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+dest.ID).Items, "Project")
	if project.ID == copy.ID {
		t.Fatal("copy reused the source identity")
	}
	if data, _ := s3.Object(bucket, "ws/Destination/Project/Keep.md"); string(data) != "[[Reference]]\n" {
		t.Fatalf("copied Markdown = %q", data)
	}
	if _, ok := s3.Object(bucket, "ws/Destination/Project/.git/config"); ok {
		t.Fatal("copy included an ignored tool directory")
	}

	const trash = "/api/v1/drive/trash"
	run(http.MethodPost, trash, map[string]any{"item_ids": []string{project.ID}})
	stash := "ws/.trash/" + project.ID
	if data, _ := s3.Object(bucket, stash+"/.git/config"); string(data) != "git config" {
		t.Fatalf("Trash lost tool data: %q", data)
	}
	if _, ok := s3.Object(bucket, "ws/Project/Keep.md"); ok {
		t.Fatal("trashed bytes remain at their original key")
	}
	s3.Put(bucket, "ws/Project/new.md", []byte("external"), time.Time{})
	run(http.MethodPost, trash+"/"+project.ID+"/restore", nil)
	restored := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Project (restored)")
	if restored.ID != project.ID {
		t.Fatalf("restore changed ID: %s != %s", restored.ID, project.ID)
	}
	if data, _ := s3.Object(bucket, "ws/Project (restored)/Keep.md"); string(data) != "[[Reference]]\n" {
		t.Fatalf("restored Markdown = %q", data)
	}
	if data, _ := s3.Object(bucket, "ws/Project/new.md"); string(data) != "external" {
		t.Fatalf("restore touched external bytes: %q", data)
	}
	run(http.MethodPost, trash, map[string]any{"item_ids": []string{copy.ID}})
	run(http.MethodDelete, trash+"/"+copy.ID, nil)
	if _, ok := s3.Object(bucket, "ws/.trash/"+copy.ID+"/Keep.md"); ok {
		t.Fatal("permanent deletion left copied bytes in Trash")
	}
	run(http.MethodPost, trash, map[string]any{"item_ids": []string{restored.ID}})
	f.TI.Clock.Advance(100 * 24 * time.Hour)
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", testPassword)
	res, body := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/rescan", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, body, http.StatusAccepted, "")
	eventuallyDrive(t, "expired S3 Trash bytes are removed", func() bool {
		_, exists := s3.Object(bucket, stash+"/Keep.md")
		if exists {
			// A scan superseded by a Workspace change retries on the Instance clock.
			f.TI.Clock.Advance(100 * time.Millisecond)
		}
		return !exists
	})
}

// A provider that carries out a write whatever its condition says is not
// refused: Outpost compares the object itself before each write (#458).
func TestDriveS3IgnoredWriteConditionsUseTheLockedCompare(t *testing.T) {
	t.Parallel()
	const bucket = "ignore-conditions"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Existing.md", []byte("keep"), time.Time{})
	s3.IgnoreWriteConditions()
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws", true)
	// A pre-permission assignment receives zero during the schema migration.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		"UPDATE workspace_s3_overrides SET permissions = 0 WHERE workspace_id = ?", f.Alice.WorkspaceID); err != nil {
		t.Fatal(err)
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir), testutil.WithS3HTTPClient(s3.Client()))
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", time.Time{})

	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Existing.md")

	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me/capabilities", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	var capabilities struct {
		Features struct {
			DriveWrite bool `json:"drive_write"`
			Uploads    bool `json:"uploads"`
		} `json:"features"`
		Drive struct {
			ReadOnly bool `json:"read_only"`
		} `json:"drive"`
	}
	if err := json.Unmarshal(raw, &capabilities); err != nil {
		t.Fatal(err)
	}
	if capabilities.Drive.ReadOnly || !capabilities.Features.DriveWrite || !capabilities.Features.Uploads {
		t.Fatalf("endpoint that ignores conditions was not made writable through the locked compare: %s", raw)
	}
	if logs := f.TI.Logs.String(); !strings.Contains(logs, "S3 provider gets conditional writes wrong") ||
		!strings.Contains(logs, `"condition_step":"refuse_create_over_existing"`) || !strings.Contains(logs, `"condition_problem":"ignored"`) ||
		!strings.Contains(logs, `"condition_status":200`) {
		t.Fatalf("server log does not record the step that put writes on the locked compare:\n%s", logs)
	}
	if data, _ := s3.Object(bucket, "ws/Existing.md"); string(data) != "keep" {
		t.Fatalf("probe touched original bytes: %q", data)
	}

	headers := apiclient.SameOriginHeaders(f.TI)
	upload := uploadURL("", "draft.md", "")
	res, raw = uploadBytes(t, f.TI, upload, []byte("first"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	first := apiclient.Decode[drive.UploadResult](t, raw)
	// The provider would carry these out. Outpost refuses them before sending.
	res, raw = uploadBytes(t, f.TI, upload, []byte("again"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusConflict, "")
	s3.Put(bucket, "ws/draft.md", []byte("external edit"), time.Time{})
	res, raw = uploadBytes(t, f.TI, upload, []byte("stale"), f.AliceCookie, map[string]string{"Origin": f.TI.URL, "If-Match": first.ETag})
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if data, _ := s3.Object(bucket, "ws/draft.md"); string(data) != "external edit" {
		t.Fatalf("a stale upload replaced the object: %q", data)
	}
}

func TestDriveS3JobManualRetrySignalsAcrossWorkspaceBoundary(t *testing.T) {
	t.Parallel()
	const bucket = "retry"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Project/A.md", []byte("copied first"), time.Time{})
	s3.Put(bucket, "ws/Project/Note.md", []byte("[[Page]]"), time.Time{})
	s3.Put(bucket, "ws/Destination/", nil, time.Time{})
	s3.FailWrite(http.MethodPut, "ws/Destination/Project/Note.md", http.StatusServiceUnavailable)
	f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithJobBaseBackoff(time.Second))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	root := listDrive(t, f.TI, f.AliceCookie, "")
	project := driveItemNamed(t, root.Items, "Project")
	dest := driveItemNamed(t, root.Items, "Destination")
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "copy", "item_ids": []string{project.ID}, "destination_id": dest.ID,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	loc := res.Header.Get("Location")
	jobID := strings.TrimPrefix(loc, "/api/v1/jobs/")
	eventuallyDrive(t, "job exhausts automatic retries", func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, loc, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		job := apiclient.Decode[httpapi.JobResponseBody](t, raw)
		if job.Status == "queued" && job.LastError != nil {
			f.TI.Clock.Advance(time.Minute)
		}
		return job.Status == "failed"
	})

	eventuallyDrive(t, "terminal failure removed the unpublished partial copy", func() bool {
		_, exists := s3.Object(bucket, "ws/Destination/Project/A.md")
		return !exists
	})

	const list = "/api/v1/drive/jobs"
	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("Bob OAuth exchange returned %d", status)
	}
	for _, v := range []struct {
		cookie *http.Cookie
		auth   map[string]string
	}{
		{cookie: f.BobCookie},
		{cookie: f.AdminCookie},
		{auth: apiclient.BearerHeader(tokens.Access)},
	} {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, list, nil, v.cookie, v.auth)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		if got := apiclient.Decode[struct{ Jobs []drive.S3JobActivity }](t, raw); len(got.Jobs) != 0 {
			t.Fatalf("job list leaked another Workspace: %+v", got.Jobs)
		}
		res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, loc, nil, v.cookie, v.auth)
		apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	}

	ctx, cancel := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancel()
	aliceEvents := apiclient.OpenWorkspaceStream(t, ctx, f.TI, f.AliceCookie, nil, apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID))
	bobEvents := apiclient.OpenWorkspaceStream(t, ctx, f.TI, nil, apiclient.BearerHeader(tokens.Access), apiclient.LatestWorkspaceChange(t, f.TI, f.Bob.WorkspaceID))
	s3.FailWrite(http.MethodPut, "ws/Destination/Project/Note.md", 0)
	retryPath := list + "/" + jobID + "/retry"
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, retryPath, nil, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, retryPath, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	if res.Header.Get("Location") != loc {
		t.Fatal("manual retry changed the job identity")
	}
	if event := untilS3JobSignal(t, aliceEvents, jobID, ""); event.Status != "succeeded" {
		t.Fatalf("owner did not receive job completion: %+v", event)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/me/preferences", map[string]string{"mode": "dark"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	untilS3JobSignal(t, bobEvents, jobID, f.Bob.ID)
	if data, _ := s3.Object(bucket, "ws/Destination/Project/Note.md"); string(data) != "[[Page]]" {
		t.Fatalf("manual retry copied %q", data)
	}
}

func untilS3JobSignal(t *testing.T, stream *bufio.Scanner, jobID, sentinel string) sse.JobUpdatedEvent {
	t.Helper()
	var event string
	for stream.Scan() {
		if name, ok := strings.CutPrefix(stream.Text(), "event: "); ok {
			event = name
			continue
		}
		data, ok := strings.CutPrefix(stream.Text(), "data: ")
		if !ok {
			continue
		}
		switch event {
		case "job.updated":
			update := apiclient.Decode[sse.JobUpdatedEvent](t, []byte(data))
			if update.JobID == jobID {
				if sentinel != "" {
					t.Fatal("job event leaked to another Workspace")
				}
				if update.Status == "succeeded" {
					return update
				}
			}
		case "item.changed":
			change := apiclient.Decode[httpapi.SyncChangeItem](t, []byte(data))
			if sentinel != "" && change.ResourceID == sentinel {
				return sse.JobUpdatedEvent{}
			}
		}
	}
	t.Fatalf("expected Workspace event: %v", stream.Err())
	return sse.JobUpdatedEvent{}
}

func TestDriveS3FailedTrashKeepsDeletedBytesRecoverable(t *testing.T) {
	t.Parallel()
	const bucket = "recover-trash"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Project/A.md", []byte("delete first"), time.Time{})
	s3.Put(bucket, "ws/Project/Z.md", []byte("snapshot"), time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	project := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Project")
	s3.BeforeWrite(http.MethodDelete, "ws/Project/Z.md", func() {
		s3.Put(bucket, "ws/Project/Z.md", []byte("external edit"), time.Time{})
	})
	const trash = "/api/v1/drive/trash"
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, trash, map[string]any{"item_ids": []string{project.ID}}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	failed := awaitS3Job(t, f, res.Header.Get("Location"), "failed")
	if failed.Attempts != 1 {
		t.Fatalf("permanent source conflict was automatically retried: %+v", failed)
	}
	if _, exists := s3.Object(bucket, "ws/Project/A.md"); exists {
		t.Fatal("fixture did not interrupt Trash after the first deletion")
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, trash, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if entries := apiclient.Decode[drive.TrashListing](t, raw).Items; len(entries) != 1 || entries[0].ID != project.ID {
		t.Fatalf("Trash cannot recover the deleted bytes: %+v", entries)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, trash+"/"+project.ID+"/restore", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	awaitS3Job(t, f, res.Header.Get("Location"), "succeeded")
	restored := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Project (restored)")
	if restored.ID != project.ID {
		t.Fatalf("restore lost identity: %s != %s", restored.ID, project.ID)
	}
	for key, want := range map[string]string{
		"ws/Project (restored)/A.md": "delete first",
		"ws/Project (restored)/Z.md": "snapshot",
		"ws/Project/Z.md":            "external edit",
	} {
		if data, _ := s3.Object(bucket, key); string(data) != want {
			t.Errorf("%s = %q, want %q", key, data, want)
		}
	}
}

func TestDriveS3FailedRetentionDoesNotBlockOtherWrites(t *testing.T) {
	t.Parallel()
	const bucket = "failed-retention"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Original.txt", []byte("before trash"), time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	doc := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Original.txt")
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/trash", map[string]any{"item_ids": []string{doc.ID}}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	awaitS3Job(t, f, res.Header.Get("Location"), "succeeded")
	key := "ws/.trash/" + doc.ID
	s3.Put(bucket, key, []byte("external replacement"), time.Time{})
	f.TI.Clock.Advance(100 * 24 * time.Hour)
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", testPassword)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/rescan", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	list := func() []drive.S3JobActivity {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/drive/jobs", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		return apiclient.Decode[struct{ Jobs []drive.S3JobActivity }](t, raw).Jobs
	}
	eventuallyDrive(t, "retention records a terminal conflict", func() bool {
		for _, job := range list() {
			if job.Operation == drive.S3Purge && job.Status == "failed" && job.Attempts == 1 {
				return true
			}
		}
		// A scan superseded by a Workspace change retries on the Instance clock.
		f.TI.Clock.Advance(100 * time.Millisecond)
		return false
	})
	res, raw = uploadBytes(t, f.TI, uploadURL("", "Unrelated.txt", ""), []byte("new file"), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	if data, _ := s3.Object(bucket, key); string(data) != "external replacement" {
		t.Fatalf("retention removed the outside replacement: %q", data)
	}
	var purgeJobs []drive.S3JobActivity
	for _, job := range list() {
		if job.Operation == drive.S3Purge {
			purgeJobs = append(purgeJobs, job)
		}
	}
	if len(purgeJobs) != 1 || purgeJobs[0].Status != "failed" || purgeJobs[0].Attempts != 1 {
		t.Fatalf("retention requeued the same failed cleanup: %+v", purgeJobs)
	}
}

func TestDriveS3ManualMoveRetryKeepsPublishedIdentity(t *testing.T) {
	t.Parallel()
	const bucket = "retry-move"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Project/A.md", []byte("first"), time.Time{})
	s3.Put(bucket, "ws/Project/Z.md", []byte("second"), time.Time{})
	s3.Put(bucket, "ws/Archive/", nil, time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithJobBaseBackoff(time.Second))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	root := listDrive(t, f.TI, f.AliceCookie, "")
	project := driveItemNamed(t, root.Items, "Project")
	archive := driveItemNamed(t, root.Items, "Archive")
	note := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+project.ID).Items, "A.md")
	s3.FailWrite(http.MethodDelete, "ws/Project/Z.md", http.StatusServiceUnavailable)
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "move", "item_ids": []string{project.ID}, "destination_id": archive.ID,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	location := res.Header.Get("Location")
	eventuallyDrive(t, "move is terminally interrupted after publishing", func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, location, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		job := apiclient.Decode[httpapi.JobResponseBody](t, raw)
		if job.Status == "queued" && job.LastError != nil {
			f.TI.Clock.Advance(time.Minute)
		}
		return job.Status == "failed"
	})
	if _, exists := s3.Object(bucket, "ws/Project/A.md"); exists {
		t.Fatal("fixture did not interrupt the move after a deletion")
	}
	moved := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+archive.ID).Items, "Project")
	if moved.ID != project.ID || driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+moved.ID).Items, "A.md").ID != note.ID {
		t.Fatal("terminal failure changed the published folder or file identity")
	}
	s3.FailWrite(http.MethodDelete, "ws/Project/Z.md", 0)
	jobID := strings.TrimPrefix(location, "/api/v1/jobs/")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/jobs/"+jobID+"/retry", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	awaitS3Job(t, f, location, "succeeded")
	if _, exists := s3.Object(bucket, "ws/Project/Z.md"); exists {
		t.Fatal("manual retry left the original object")
	}
}

func TestDriveS3ProvisioningFailureLeavesAccountUsable(t *testing.T) {
	t.Parallel()
	const bucket = "seed-failure"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.FailWrite(http.MethodPut, "users/alice/Notes/", http.StatusServiceUnavailable)
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithEnv(map[string]string{
		"OUTPOST_STORAGE_BACKEND":              "s3",
		"OUTPOST_STORAGE_S3_ENDPOINT":          s3.URL(),
		"OUTPOST_STORAGE_S3_BUCKET":            bucket,
		"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     fakes3.TestAccessKey,
		"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": fakes3.TestSecretKey,
	}))
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if _, exists := s3.Object(bucket, "users/alice/Notes/"); exists {
		t.Fatal("fixture did not fail the starter-folder PUT")
	}
}

func TestDriveS3AssignmentPermissions(t *testing.T) {
	t.Parallel()
	const bucket = "workspace-permissions"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.FailWrite(http.MethodDelete, "*", http.StatusForbidden)
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	storagePath := adminUserPath + "/" + f.Alice.ID + "/storage"
	settings := map[string]any{
		"endpoint": s3.URL(), "region": fakes3.TestRegion, "bucket": bucket,
		"prefix": "", "access_key_id": fakes3.TestAccessKey, "secret_access_key": fakes3.TestSecretKey,
		"write": false, "delete": true,
	}
	save := func() (*http.Response, []byte) {
		return putWorkspaceStorageBody(t, f.TI, f.AdminCookie, storagePath, map[string]any{"backend": "s3", "s3": settings})
	}
	res, raw := save()
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")
	settings["delete"] = false
	res, raw = save()
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	root := apiclient.Decode[drive.WorkspaceStorage](t, raw)
	if root.S3.Prefix != "" || root.S3.Write || root.S3.Delete {
		t.Fatalf("unexpected Read assignment: %+v", root.S3)
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	upload := uploadURL("", "Permissions.txt", "")
	listDrive(t, f.TI, f.AliceCookie, "")
	res, raw = uploadBytes(t, f.TI, upload, []byte("one"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusForbidden, "storage_read_only")

	settings["write"] = true
	res, raw = save()
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	listDrive(t, f.TI, f.AliceCookie, "")
	res, raw = uploadBytes(t, f.TI, upload, []byte("one"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	item := apiclient.Decode[drive.UploadResult](t, raw)
	if stored, _ := s3.Object(bucket, "Permissions.txt"); string(stored) != "one" {
		t.Fatalf("upload did not reach bucket root: %q", stored)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/trash", map[string]any{
		"item_ids": []string{item.ID},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusForbidden, "storage_read_only")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+item.ID,
		map[string]any{"name": "Renamed.txt"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusForbidden, "storage_read_only")

	s3.SetListFail(http.StatusForbidden)
	res, raw = save()
	apiclient.AssertStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")
	if !bytes.Contains(raw, []byte("Read check failed")) || bytes.Contains(raw, []byte(fakes3.TestSecretKey)) {
		t.Fatalf("unexpected Read diagnostic: %s", raw)
	}
	s3.SetListFail(0)

	s3.Put(bucket, "External.txt", []byte("external"), time.Now().UTC())
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "External.txt")

	settings["delete"] = true
	res, raw = save()
	apiclient.AssertStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")
	if !bytes.Contains(raw, []byte("Delete check failed")) || bytes.Contains(raw, []byte(fakes3.TestSecretKey)) ||
		bytes.Contains(raw, []byte(fakes3.TestAccessKey)) || bytes.Contains(raw, []byte("Permissions.txt")) {
		t.Fatalf("unexpected capability diagnostic: %s", raw)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, storagePath, nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	active := apiclient.Decode[drive.WorkspaceStorage](t, raw)
	if !active.S3.Write || active.S3.Delete || active.S3.Prefix != "" {
		t.Fatalf("failed validation changed the assignment: %+v", active.S3)
	}
}

func TestDriveS3CopyClonesExplicitTagsAcrossFileFolderAndCheckpointResume(t *testing.T) {
	t.Parallel()
	const bucket = "copy-tags-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	readmeBody := "---\ntags:\n  - md-yaml\n---\n# Readme\n\nBody #md-inline\n"
	s3.Put(bucket, "ws/Single.txt", []byte("single payload"), time.Time{})
	// Virtual subfolders (no trailing-slash placeholders for Project, Sub, or Deep).
	s3.Put(bucket, "ws/Project/Sub/Deep/plan.txt", []byte("plan payload"), time.Time{})
	s3.Put(bucket, "ws/Project/Sub/Deep/plain.txt", []byte("plain payload"), time.Time{})
	s3.Put(bucket, "ws/Project/Sub/readme.md", []byte(readmeBody), time.Time{})
	s3.Put(bucket, "ws/Project/Empty/", nil, time.Time{})
	s3.Put(bucket, "ws/Dest/", nil, time.Time{})

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithJobBaseBackoff(time.Minute))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")

	setTags := func(ti *testutil.TestInstance, cookie *http.Cookie, itemID string, tags []string) drive.ItemTags {
		t.Helper()
		res, body := apiclient.DoJSON(t, ti, http.MethodPut, driveItemsPath+"/"+itemID+"/tags",
			map[string]any{"tags": tags}, cookie, apiclient.SameOriginHeaders(ti))
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
		return apiclient.Decode[drive.ItemTags](t, body)
	}
	getItem := func(ti *testutil.TestInstance, cookie *http.Cookie, itemID string) drive.Item {
		t.Helper()
		res, body := apiclient.DoJSON(t, ti, http.MethodGet, driveItemsPath+"/"+itemID, nil, cookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
		return apiclient.Decode[drive.Item](t, body)
	}

	root := listDrive(t, f.TI, f.AliceCookie, "")
	single := driveItemNamed(t, root.Items, "Single.txt")
	project := driveItemNamed(t, root.Items, "Project")
	dest := driveItemNamed(t, root.Items, "Dest")

	projectChildren := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+project.ID).Items
	sub := driveItemNamed(t, projectChildren, "Sub")
	emptyDir := driveItemNamed(t, projectChildren, "Empty")
	subChildren := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+sub.ID).Items
	deep := driveItemNamed(t, subChildren, "Deep")
	readme := driveItemNamed(t, subChildren, "readme.md")
	deepChildren := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+deep.ID).Items
	planFile := driveItemNamed(t, deepChildren, "plan.txt")

	// Wait for initial S3 body extraction to populate content tags on standalone readme.md.
	eventuallyDrive(t, "S3 standalone .md content tags extracted", func() bool {
		got := getItem(f.TI, f.AliceCookie, readme.ID)
		return slices.Equal(got.ContentTags, []string{"md-inline", "md-yaml"})
	})

	setTags(f.TI, f.AliceCookie, single.ID, []string{"single-tag", "work/s3"})
	setTags(f.TI, f.AliceCookie, project.ID, []string{"project-root"})
	setTags(f.TI, f.AliceCookie, sub.ID, []string{"virtual-sub"})
	setTags(f.TI, f.AliceCookie, deep.ID, []string{"virtual-deep"})
	setTags(f.TI, f.AliceCookie, emptyDir.ID, []string{"empty-folder"})
	setTags(f.TI, f.AliceCookie, planFile.ID, []string{"plan-leaf/v1"})
	setTags(f.TI, f.AliceCookie, readme.ID, []string{"md-explicit"})

	// Explicit tagging on S3 standalone .md must never mutate S3 object bytes.
	if data, ok := s3.Object(bucket, "ws/Project/Sub/readme.md"); !ok || string(data) != readmeBody {
		t.Fatalf("explicit tagging mutated S3 .md bytes: %q", data)
	}

	// 1. S3 single-file Copy clones explicit tags onto a new item_id.
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "copy", "item_ids": []string{single.ID}, "destination_id": dest.ID,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	singleLoc := res.Header.Get("Location")
	eventuallyDrive(t, "S3 single-file copy succeeds", func() bool {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, singleLoc, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
		job := apiclient.Decode[httpapi.JobResponseBody](t, body)
		if job.LastError != nil {
			t.Fatalf("single-file copy job failed: %s", *job.LastError)
		}
		return job.Status == "succeeded"
	})
	copiedSingle := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+dest.ID).Items, "Single.txt")
	if copiedSingle.ID == single.ID {
		t.Fatal("S3 single-file copy reused source item_id")
	}
	if !slices.Equal(copiedSingle.ExplicitTags, []string{"single-tag", "work/s3"}) || !slices.Equal(copiedSingle.Tags, []string{"single-tag", "work/s3"}) {
		t.Fatalf("copied single file tags = %+v", copiedSingle)
	}
	setTags(f.TI, f.AliceCookie, copiedSingle.ID, []string{"copy-edited"})
	if orig := getItem(f.TI, f.AliceCookie, single.ID); !slices.Equal(orig.ExplicitTags, []string{"single-tag", "work/s3"}) {
		t.Fatalf("mutating copy changed original S3 tags: %+v", orig)
	}

	// 2. S3 folder Copy interrupted mid-copy survives restart + checkpoint/resume and clones explicit tags onto root, virtual folders, and tagged children.
	s3.FailWrite(http.MethodPut, "ws/Dest/Project/Sub/Deep/plan.txt", http.StatusServiceUnavailable)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "copy", "item_ids": []string{project.ID}, "destination_id": dest.ID,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	folderLoc := res.Header.Get("Location")

	eventuallyDrive(t, "S3 folder copy checkpoints and requeues after transient PUT failure", func() bool {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, folderLoc, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
		job := apiclient.Decode[httpapi.JobResponseBody](t, body)
		return job.Status == "queued" && job.Attempts == 1
	})

	// Restart Instance to prove durable checkpoint/resume preserves source->target tag cloning.
	dataDir := f.TI.DataDir
	now := f.TI.Clock.Now()
	f.TI.Server.Close()
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	s3.FailWrite(http.MethodPut, "ws/Dest/Project/Sub/Deep/plan.txt", 0)
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithStartTime(now.Add(2*time.Minute)), testutil.WithS3HTTPClient(s3.Client()))
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", testPassword)

	eventuallyDrive(t, "S3 folder copy finishes after restart", func() bool {
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, folderLoc, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
		job := apiclient.Decode[httpapi.JobResponseBody](t, body)
		return job.Status == "succeeded" && job.Attempts == 2
	})

	copiedProject := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+dest.ID).Items, "Project")
	if copiedProject.ID == project.ID || !slices.Equal(copiedProject.ExplicitTags, []string{"project-root"}) {
		t.Fatalf("copied Project = %+v, want new ID and explicit [project-root]", copiedProject)
	}
	copiedProjChildren := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+copiedProject.ID).Items
	copiedSub := driveItemNamed(t, copiedProjChildren, "Sub")
	copiedEmpty := driveItemNamed(t, copiedProjChildren, "Empty")
	if copiedSub.ID == sub.ID || !slices.Equal(copiedSub.ExplicitTags, []string{"virtual-sub"}) {
		t.Fatalf("copied virtual Sub = %+v, want [virtual-sub]", copiedSub)
	}
	if copiedEmpty.ID == emptyDir.ID || !slices.Equal(copiedEmpty.ExplicitTags, []string{"empty-folder"}) {
		t.Fatalf("copied Empty = %+v, want [empty-folder]", copiedEmpty)
	}

	copiedSubChildren := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+copiedSub.ID).Items
	copiedDeep := driveItemNamed(t, copiedSubChildren, "Deep")
	copiedReadme := driveItemNamed(t, copiedSubChildren, "readme.md")
	if copiedDeep.ID == deep.ID || !slices.Equal(copiedDeep.ExplicitTags, []string{"virtual-deep"}) {
		t.Fatalf("copied virtual Deep = %+v, want [virtual-deep]", copiedDeep)
	}
	if copiedReadme.ID == readme.ID || !slices.Equal(copiedReadme.ExplicitTags, []string{"md-explicit"}) {
		t.Fatalf("copied readme.md explicit tags = %+v, want [md-explicit]", copiedReadme)
	}

	copiedDeepChildren := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+copiedDeep.ID).Items
	copiedPlan := driveItemNamed(t, copiedDeepChildren, "plan.txt")
	copiedPlain := driveItemNamed(t, copiedDeepChildren, "plain.txt")
	if copiedPlan.ID == planFile.ID || !slices.Equal(copiedPlan.ExplicitTags, []string{"plan-leaf/v1"}) {
		t.Fatalf("copied plan.txt tags = %+v, want [plan-leaf/v1]", copiedPlan)
	}
	if len(copiedPlain.Tags) != 0 || len(copiedPlain.ExplicitTags) != 0 {
		t.Fatalf("copied untagged plain.txt inherited folder tags: %+v", copiedPlain)
	}

	// Copied standalone .md gets its content-sourced tags from indexing while keeping cloned explicit tags.
	eventuallyDrive(t, "copied S3 standalone .md content tags extracted", func() bool {
		got := getItem(f.TI, f.AliceCookie, copiedReadme.ID)
		return slices.Equal(got.ExplicitTags, []string{"md-explicit"}) &&
			slices.Equal(got.ContentTags, []string{"md-inline", "md-yaml"}) &&
			slices.Equal(got.Tags, []string{"md-explicit", "md-inline", "md-yaml"})
	})

	// 3. Saving S3 standalone .md updates content tags immediately without altering explicit tags.
	doc := getNoteHTTP(t, f.TI, f.AliceCookie, copiedReadme.ID)
	saveHeaders := apiclient.SameOriginHeaders(f.TI)
	saveHeaders["If-Match"] = doc.ETag
	updatedBody := "---\ntags:\n  - md-yaml\n---\n# Readme\n\nBody #md-s3-saved\n"
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+copiedReadme.ID,
		map[string]string{"content": updatedBody}, f.AliceCookie, saveHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	savedReadme := getItem(f.TI, f.AliceCookie, copiedReadme.ID)
	if !slices.Equal(savedReadme.ExplicitTags, []string{"md-explicit"}) ||
		!slices.Equal(savedReadme.ContentTags, []string{"md-s3-saved", "md-yaml"}) ||
		!slices.Equal(savedReadme.Tags, []string{"md-explicit", "md-s3-saved", "md-yaml"}) {
		t.Fatalf("saved S3 standalone .md tags = %+v", savedReadme)
	}
	if data, ok := s3.Object(bucket, "ws/Dest/Project/Sub/readme.md"); !ok || string(data) != updatedBody {
		t.Fatalf("saved S3 .md bytes = %q", data)
	}

	// 4. S3 move across the Note Folder boundary (out of Notes extracts via async extraction;
	//    back into Notes hides at query time while preserving explicit tags).
	runS3Transfer := func(op, destID string, ids []string) {
		t.Helper()
		res, body := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
			"operation": op, "item_ids": ids, "destination_id": destID,
		}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, res, body, http.StatusAccepted, "")
		loc := res.Header.Get("Location")
		eventuallyDrive(t, "S3 "+op+" job succeeds", func() bool {
			res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, loc, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, body, http.StatusOK, "")
			job := apiclient.Decode[httpapi.JobResponseBody](t, body)
			if job.LastError != nil {
				t.Fatalf("S3 %s job failed: %s", op, *job.LastError)
			}
			return job.Status == "succeeded"
		})
	}
	notesFolder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	s3Note := createNoteHTTP(t, f, map[string]any{
		"parent_id": notesFolder.ID,
		"name":      "Boundary.md",
		"content":   "# Boundary\n\n#s3-note-boundary\n",
	}, nil)
	if inNotes := getItem(f.TI, f.AliceCookie, s3Note.ID); len(inNotes.Tags) != 0 || len(inNotes.ContentTags) != 0 {
		t.Fatalf("S3 Note inside Notes/ exposed Drive tags: %+v", inNotes)
	}

	// Move out of Notes/ -> async extraction populates content_tags.
	runS3Transfer("move", dest.ID, []string{s3Note.ID})
	eventuallyDrive(t, "S3 .md moved out of Notes extracts content tags", func() bool {
		got := getItem(f.TI, f.AliceCookie, s3Note.ID)
		return slices.Equal(got.ContentTags, []string{"s3-note-boundary"})
	})

	// Add explicit tag, move back into Notes/ -> hidden immediately; move back out -> explicit + content restored.
	setTags(f.TI, f.AliceCookie, s3Note.ID, []string{"s3-roundtrip"})
	runS3Transfer("move", notesFolder.ID, []string{s3Note.ID})
	if backInNotes := getItem(f.TI, f.AliceCookie, s3Note.ID); len(backInNotes.Tags) != 0 || len(backInNotes.ExplicitTags) != 0 {
		t.Fatalf("S3 .md moved back into Notes/ exposed Drive tags: %+v", backInNotes)
	}
	runS3Transfer("move", "", []string{s3Note.ID})
	eventuallyDrive(t, "S3 .md moved out of Notes again preserves explicit and content tags", func() bool {
		got := getItem(f.TI, f.AliceCookie, s3Note.ID)
		return slices.Equal(got.ExplicitTags, []string{"s3-roundtrip"}) &&
			slices.Equal(got.ContentTags, []string{"s3-note-boundary"})
	})
}

func TestDriveWriteETagMIMETypeAndDownloadHeaderS3(t *testing.T) {
	t.Parallel()
	const bucket = "write-etag-s3-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "alice/Docs/spec.md", []byte("# S3 Spec s3specv1token\n"), time.Date(2026, 3, 7, 9, 0, 0, 0, time.UTC))
	s3.Put(bucket, "alice/Docs/bundle.zip", []byte("PK\x05\x06"+strings.Repeat("\x00", 18)), time.Date(2026, 3, 7, 9, 0, 0, 0, time.UTC))

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(time.Date(2026, 3, 7, 9, 0, 0, 0, time.UTC)))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "alice")

	rootItems := listDrive(t, f.TI, f.AliceCookie, "").Items
	docs := driveItemNamed(t, rootItems, "Docs")
	if docs.WriteETag != "" || docs.MIMEType != "" {
		t.Fatalf("S3 folder should omit write_etag and mime_type: %+v", docs)
	}
	spec := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+docs.ID).Items, "spec.md")
	// Wait for background S3 body extraction to settle before asserting zero S3 HEAD calls during List.
	waitForDriveBodyHit(t, f, "s3specv1token", spec.ID)

	// Prove List derives write_etag and mime_type strictly from SQLite with zero S3 HEAD calls.
	s3.ResetStats()
	for _, query := range []string{"?parent_id=" + docs.ID, "?parent_id=" + docs.ID + "&sort=modified"} {
		children := listDrive(t, f.TI, f.AliceCookie, query).Items
		listedSpec := driveItemNamed(t, children, "spec.md")
		bundle := driveItemNamed(t, children, "bundle.zip")
		if listedSpec.WriteETag == "" || listedSpec.MIMEType != "text/markdown" {
			t.Fatalf("S3 List(%s) spec.md = write_etag=%q mime_type=%q", query, listedSpec.WriteETag, listedSpec.MIMEType)
		}
		if bundle.WriteETag == "" || bundle.MIMEType != "application/zip" {
			t.Fatalf("S3 List(%s) bundle.zip = write_etag=%q mime_type=%q", query, bundle.WriteETag, bundle.MIMEType)
		}
	}
	if heads := s3.HeadCount(); heads != 0 {
		t.Fatalf("S3 List triggered %d HEAD calls, want 0", heads)
	}

	// Single-item GET returns write_etag matching List and storage metadata.
	fetched := getDriveItem(t, f.TI, f.AliceCookie, spec.ID)
	if fetched.WriteETag != spec.WriteETag || fetched.MIMEType != "text/markdown" {
		t.Fatalf("S3 GET item = write_etag=%q mime_type=%q, want %q / text/markdown", fetched.WriteETag, fetched.MIMEType, spec.WriteETag)
	}

	// GET /download (200), HEAD /download (200), 206 Partial Content, and 304 Not Modified emit X-Outpost-Write-ETag.
	dlEndpoint := itemDownloadPath(spec.ID)
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, dlEndpoint, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	contentTag := res.Header.Get("ETag")
	writeTag := res.Header.Get("X-Outpost-Write-ETag")
	if contentTag == "" || writeTag != spec.WriteETag {
		t.Fatalf("S3 GET /download headers: ETag=%q X-Outpost-Write-ETag=%q, want %q", contentTag, writeTag, spec.WriteETag)
	}

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodHead, dlEndpoint, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("ETag") != contentTag || res.Header.Get("X-Outpost-Write-ETag") != writeTag {
		t.Fatalf("S3 HEAD /download headers: ETag=%q X-Outpost-Write-ETag=%q", res.Header.Get("ETag"), res.Header.Get("X-Outpost-Write-ETag"))
	}

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, dlEndpoint, nil, f.AliceCookie, map[string]string{"Range": "bytes=0-3"})
	apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
	if res.Header.Get("ETag") != contentTag || res.Header.Get("X-Outpost-Write-ETag") != writeTag {
		t.Fatalf("S3 206 /download headers: ETag=%q X-Outpost-Write-ETag=%q", res.Header.Get("ETag"), res.Header.Get("X-Outpost-Write-ETag"))
	}

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		res, raw = apiclient.DoJSON(t, f.TI, method, dlEndpoint, nil, f.AliceCookie, map[string]string{"If-None-Match": contentTag})
		apiclient.AssertStatus(t, res, raw, http.StatusNotModified, "")
		if res.Header.Get("ETag") != contentTag || res.Header.Get("X-Outpost-Write-ETag") != writeTag {
			t.Fatalf("S3 304 %s /download headers: ETag=%q X-Outpost-Write-ETag=%q", method, res.Header.Get("ETag"), res.Header.Get("X-Outpost-Write-ETag"))
		}
	}

	// Folder ZIP omits X-Outpost-Write-ETag.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDownloadPath(docs.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if got := res.Header.Get("X-Outpost-Write-ETag"); got != "" {
		t.Fatalf("S3 folder ZIP unexpectedly emitted X-Outpost-Write-ETag=%q", got)
	}

	// Round-trip edit-in-place: X-Outpost-Write-ETag succeeds with collision=replace If-Match; stale returns 412.
	replaceHeaders := apiclient.SameOriginHeaders(f.TI)
	replaceHeaders["If-Match"] = writeTag
	res, raw = uploadBytes(t, f.TI, uploadURL(docs.ID, "spec.md", "replace"), []byte("# S3 Spec s3specv2token\n"), f.AliceCookie, replaceHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	replaced := apiclient.Decode[drive.UploadResult](t, raw)
	if replaced.ID != spec.ID || replaced.WriteETag == "" || replaced.WriteETag != replaced.ETag || replaced.WriteETag == writeTag {
		t.Fatalf("S3 replace result = %+v (old write_etag=%q)", replaced, writeTag)
	}
	if replaced.MIMEType != "text/markdown" {
		t.Fatalf("S3 replace mime_type = %q, want text/markdown", replaced.MIMEType)
	}

	// Reusing stale X-Outpost-Write-ETag returns 412 version_conflict.
	res, raw = uploadBytes(t, f.TI, uploadURL(docs.ID, "spec.md", "replace"), []byte("# S3 Spec stale\n"), f.AliceCookie, replaceHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	// Wait for background S3 extraction of the replaced spec.md to finish before checking List HEAD count.
	waitForDriveBodyHit(t, f, "s3specv2token", spec.ID)

	// Unknown SQLite version metadata omits write_etag in List with zero S3 HEAD calls.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`UPDATE drive_items SET local_version = '' WHERE workspace_id = ? AND id = ?`,
		f.Alice.WorkspaceID, spec.ID,
	); err != nil {
		t.Fatalf("clear S3 local_version: %v", err)
	}
	s3.ResetStats()
	unknownListed := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+docs.ID).Items, "spec.md")
	if unknownListed.WriteETag != "" {
		t.Fatalf("S3 List with empty local_version returned write_etag=%q, want empty", unknownListed.WriteETag)
	}
	if heads := s3.HeadCount(); heads != 0 {
		t.Fatalf("S3 List with empty local_version triggered %d HEAD calls, want 0", heads)
	}
}

func TestDriveS3CreateFolderReuseEnsuresPlaceholderAndRevivesMissing(t *testing.T) {
	t.Parallel()
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "reuse-bucket")
	mod := time.Date(2026, 4, 6, 8, 0, 0, 0, time.UTC)
	// Seed an excluded transient file under "new folder/" with no 0-byte
	// folder placeholder. ListObjectsV2(delimiter="/") reports "new folder/" as
	// a CommonPrefix while buildS3Discovery skips the excluded file.
	s3.Put("reuse-bucket", "ws/new folder/.DS_Store", []byte("junk"), mod)

	f := newDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, "reuse-bucket", "ws")
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", time.Time{})

	// Create "new folder" with reuse_existing=true.
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"name":           "new folder",
		"reuse_existing": true,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	created := apiclient.Decode[drive.Item](t, raw)
	if created.Name != "new folder" {
		t.Fatalf("created folder = %+v, want name %q", created, "new folder")
	}

	// Trigger a full S3 rescan: the 0-byte placeholder must keep "new folder" alive.
	beforeRescan := f.TI.Clock.Now().UTC()
	f.TI.Clock.Advance(time.Second)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveRescanPath, nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", beforeRescan)
	surviving := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "new folder")
	if surviving.ID != created.ID {
		t.Fatalf("rescan changed folder ID from %q to %q", created.ID, surviving.ID)
	}

	// Simulate the folder entering the missing grace window, then reviving it
	// via reuse_existing=true; indexItemTx must emit an upsert change.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`UPDATE drive_items SET missing_since = ? WHERE workspace_id = ? AND id = ?`,
		f.TI.Clock.Now().Unix(), f.Alice.WorkspaceID, created.ID,
	); err != nil {
		t.Fatalf("mark missing_since: %v", err)
	}
	beforeRevive := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"name":           "new folder",
		"reuse_existing": true,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	afterRevive := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	if afterRevive <= beforeRevive {
		t.Fatalf("reviving missing folder did not emit a workspace change (before=%d after=%d)", beforeRevive, afterRevive)
	}
	revived := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "new folder")
	if revived.ID != created.ID {
		t.Fatalf("revived folder ID = %q, want %q", revived.ID, created.ID)
	}
}
