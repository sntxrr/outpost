package drive_test

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestDriveUpgradesPhaseZeroAndDiscoversPlainFiles(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	user, legacySlug := phaseZeroDriveAccount(t, dataDir)
	root := filepath.Join(dataDir, "storage", "users", legacySlug)
	original := []byte{0x43, 0x52, 0x0d, 0x0a, 0x0, 0xff}
	oddName := "old: report [final]?.txt"
	decomposed := "cafe\u0301.md"
	for _, file := range []string{
		oddName, "Notes", filepath.Join("Files", "Projects", decomposed), ".private",
		".DS_Store", ".outpost-drive-status.json", ".syncthing.test.tmp", ".outpost.stage.tmp", "~$office.txt",
		filepath.Join(".trash", "trashed.txt"), filepath.Join(".obsidian", "configuration.json"),
		filepath.Join(".git", "config"), filepath.Join(".stfolder", "marker"),
	} {
		apiclient.WriteFixtureFile(t, filepath.Join(root, file), original)
	}
	outside := t.TempDir()
	apiclient.WriteFixtureFile(t, filepath.Join(outside, "outside.txt"), original)
	if err := os.Symlink(outside, filepath.Join(root, "Videos")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("Files", filepath.Join(root, "also-ignore")); err != nil {
		t.Fatal(err)
	}
	for i := range 140 {
		apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", fmt.Sprintf("page-%03d.txt", i)), original)
	}

	ti := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	cookie := apiclient.Login(t, ti, user.Email, testPassword)
	if got := ti.WorkspaceStoragePath(t, user.WorkspaceID); got != root {
		t.Fatalf("legacy slug changed: %q", got)
	}
	assertPhaseZeroBackup(t, ti, user.ID, legacySlug)

	rootPage := listDrive(t, ti, cookie, "")
	names := make([]string, 0, len(rootPage.Items))
	for _, item := range rootPage.Items {
		names = append(names, item.Name)
	}
	if !slices.Equal(names, []string{"Files", "Notes", oddName}) {
		t.Fatalf("unexpected visible names: %q", names)
	}
	files := driveItemNamed(t, rootPage.Items, "Files")
	if item := driveItemNamed(t, rootPage.Items, "Notes"); item.Kind != "file" {
		t.Fatalf("occupied Notes path changed: %+v", item)
	}
	query := "?parent_id=" + files.ID + "&limit=13"
	var all []drive.Item
	for page := listDrive(t, ti, cookie, query); ; page = listDrive(t, ti, cookie, query+"&cursor="+url.QueryEscape(*page.NextCursor)) {
		all = append(all, page.Items...)
		if !page.HasMore {
			if page.NextCursor != nil {
				t.Fatal("terminal page has a cursor")
			}
			break
		}
		if page.NextCursor == nil || len(all) > 141 {
			t.Fatal("pagination lost its position")
		}
	}
	if len(all) != 141 || all[0].Name != "Projects" {
		t.Fatalf("incorrect folders-first listing: %d rows", len(all))
	}
	for i, item := range all[1:] {
		if item.Name != fmt.Sprintf("page-%03d.txt", i) {
			t.Fatalf("wrong page order at %d: %q", i, item.Name)
		}
	}
	projects := all[0]
	tree := listDrive(t, ti, cookie, "?parent_id="+files.ID+"&folders_only=true")
	if len(tree.Items) != 1 || tree.Items[0].ID != projects.ID {
		t.Fatalf("folder tree contains %+v", tree.Items)
	}
	nested := listDrive(t, ti, cookie, "?parent_id="+projects.ID)
	if len(nested.Breadcrumbs) != 2 || nested.Breadcrumbs[0].ID != files.ID || nested.Breadcrumbs[1].ID != projects.ID {
		t.Fatalf("wrong breadcrumbs: %+v", nested.Breadcrumbs)
	}
	note := driveItemNamed(t, nested.Items, decomposed)
	if note.SizeBytes != int64(len(original)) || note.ParentID != projects.ID {
		t.Fatalf("incorrect original file metadata: %+v", note)
	}
	for rel, want := range map[string]string{".private": "hidden", ".obsidian/configuration.json": "hidden",
		".git/config": "external_tool", ".stfolder/marker": "external_tool"} {
		row, err := ti.DB.Queries().GetDriveItemByPath(t.Context(), sqlcgen.GetDriveItemByPathParams{WorkspaceID: user.WorkspaceID, RelPath: rel})
		if err != nil || row.Classification != want {
			t.Fatalf("discovery of %q = %+v, error %v", rel, row, err)
		}
		res, raw := apiclient.DoJSON(t, ti, http.MethodGet, driveItemsPath+"/"+row.ID, nil, cookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	}
	if _, err := ti.DB.Writer().ExecContext(t.Context(), "UPDATE users SET storage_slug = 'elsewhere' WHERE id = ?", user.ID); err == nil {
		t.Fatal("storage slug could be changed")
	}

	// Restart on the same directory. New scans keep IDs for known paths, and
	// remove old index entries without touching any file bytes.
	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, "Files", "page-000.txt")); err != nil {
		t.Fatal(err)
	}
	after := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	nestedAfter := listDrive(t, after, cookie, "?parent_id="+projects.ID)
	if got := driveItemNamed(t, nestedAfter.Items, decomposed); got.ID != note.ID {
		t.Fatalf("same file has a different ID after restart: %q != %q", got.ID, note.ID)
	}
	res, raw := driveGetAfterIndex(t, after, cookie, driveItemsPath+"/"+all[1].ID)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	for _, file := range []string{oddName, "Notes", filepath.Join("Files", "Projects", decomposed), ".DS_Store", filepath.Join(".trash", "trashed.txt"),
		filepath.Join(".obsidian", "configuration.json"), filepath.Join(".git", "config"), filepath.Join(".stfolder", "marker")} {
		apiclient.AssertFileBytes(t, filepath.Join(root, file), original)
	}
	apiclient.AssertFileBytes(t, filepath.Join(outside, "outside.txt"), original)
}

func TestDriveNewAccountsDoNotClaimExistingDirectories(t *testing.T) {
	t.Parallel()
	localRoot := t.TempDir()
	orphan := filepath.Join(localRoot, "users", "dev-team", "old.dat")
	apiclient.WriteFixtureFile(t, orphan, []byte("old account"))
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{"OUTPOST_STORAGE_LOCAL_ROOT": localRoot}))
	admin, cookie := apiclient.SetupAdmin(t, ti, "admin@example.test", "admin", testPassword)
	f := driveFixture{TI: ti, Admin: admin, AdminCookie: cookie}
	for _, test := range []struct{ username, slug string }{{"dev.team", "dev-team-2"}, {"dev_team", "dev-team-3"}} {
		user := f.CreateUser(t, test.username)
		if got := ti.WorkspaceStoragePath(t, user.WorkspaceID); got != filepath.Join(localRoot, "users", test.slug) {
			t.Fatalf("Workspace root = %q, want slug %q", got, test.slug)
		}
		session := apiclient.Login(t, ti, test.username, testPassword)
		items := listDrive(t, ti, session, "").Items
		if len(items) != 1 {
			t.Fatalf("new Workspace has %d items", len(items))
		}
		for _, seed := range []string{"Notes"} {
			item := driveItemNamed(t, items, seed)
			if item.Kind != "folder" {
				t.Fatalf("seed %q is not a folder", seed)
			}
		}
	}
	apiclient.AssertFileBytes(t, orphan, []byte("old account"))
}

func TestDriveListingIsScopedForSessionsAndBearer(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	first := listDrive(t, f.TI, f.AliceCookie, "?limit=1")
	if first.NextCursor == nil {
		t.Fatal("expected a cursor for Alice")
	}
	privateFolder := driveItemNamed(t, first.Items, "Files")
	status, bobToken := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, auth.ScopeRead))
	if status != http.StatusOK || bobToken.Access == "" {
		t.Fatalf("Bob OAuth exchange returned %d", status)
	}
	status, aliceToken := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.AliceCookie, auth.ScopeWrite))
	if status != http.StatusOK || aliceToken.Access == "" {
		t.Fatalf("Alice OAuth exchange returned %d", status)
	}
	for _, principal := range []struct {
		cookie  *http.Cookie
		headers map[string]string
	}{{f.BobCookie, nil}, {f.AdminCookie, nil}, {nil, apiclient.BearerHeader(bobToken.Access)}} {
		for _, endpoint := range []string{driveItemsPath + "?parent_id=" + privateFolder.ID, driveItemsPath + "/" + privateFolder.ID} {
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, principal.cookie, principal.headers)
			apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
		}
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"?cursor="+url.QueryEscape(*first.NextCursor), nil, principal.cookie, principal.headers)
		apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_cursor")
		problem := apiclient.Decode[httpapi.Problem](t, raw)
		if problem.RequestID == "" || len(problem.Errors) != 1 || problem.Errors[0].Location != "query.cursor" {
			t.Fatalf("invalid cursor did not return its request and field information: %+v", problem)
		}
	}
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"?parent_id="+privateFolder.ID, nil, nil, apiclient.BearerHeader(aliceToken.Access))
	apiclient.AssertStatus(t, res, raw, http.StatusForbidden, "insufficient_scope")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"?workspace_id="+f.Alice.WorkspaceID, nil, nil, apiclient.BearerHeader(bobToken.Access))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	for _, item := range apiclient.Decode[drive.Listing](t, raw).Items {
		if item.ID == privateFolder.ID {
			t.Fatal("client-selected Workspace leaked Alice's item")
		}
	}
}

func TestLocalStorageSettingUsesExistingPrecedence(t *testing.T) {
	t.Parallel()
	dataDir, dbRoot, tomlRoot, envRoot := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	before := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	admin, cookie := apiclient.SetupAdmin(t, before, "settings@example.test", "settings", testPassword)
	const settingsPath = "/api/v1/admin/settings"
	change := func(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, root string, status int, code string) {
		t.Helper()
		res, raw := apiclient.DoJSON(t, ti, http.MethodPatch, settingsPath, map[string]string{"storage_local_root": root}, cookie, apiclient.SameOriginHeaders(ti))
		apiclient.AssertStatus(t, res, raw, status, code)
	}
	change(t, before, cookie, "relative/path", http.StatusUnprocessableEntity, "validation_failed")
	change(t, before, cookie, dbRoot, http.StatusUnprocessableEntity, "validation_failed")
	storage := before.Instance.Config().LocalStorageRoot()
	apiclient.WriteFixtureFile(t, filepath.Join(before.WorkspaceStoragePath(t, admin.WorkspaceID), "original.txt"), []byte("original"))
	for _, root := range []string{dbRoot, tomlRoot, envRoot} {
		if err := os.CopyFS(root, os.DirFS(storage)); err != nil {
			t.Fatal(err)
		}
		apiclient.WriteFixtureFile(t, filepath.Join(root, "users", "settings", filepath.Base(root)+"-drive.txt"), []byte(root))
	}
	change(t, before, cookie, dbRoot, http.StatusOK, "")
	if before.Instance.Config().LocalStorageRoot() != dbRoot {
		t.Fatal("validated root setting was not persisted")
	}
	if _, err := before.Instance.Drive().CreateFile(t.Context(), admin.WorkspaceID, "", "still-on-old-root.txt", strings.NewReader("pinned")); err != nil {
		t.Fatal(err)
	}
	apiclient.AssertFileBytes(t, filepath.Join(storage, "users", "settings", "still-on-old-root.txt"), []byte("pinned"))
	if err := before.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	toml := testutil.WithTOMLBytes(fmt.Appendf(nil, "[storage]\nlocal_root = %q\n", tomlRoot))
	for _, trial := range []struct {
		root   string
		source config.Source
		opts   []testutil.Option
	}{
		{dbRoot, config.SourceDB, nil},
		{tomlRoot, config.SourceTOML, []testutil.Option{toml}},
		{envRoot, config.SourceEnv, []testutil.Option{toml, testutil.WithEnv(map[string]string{"OUTPOST_STORAGE_LOCAL_ROOT": envRoot})}},
	} {
		ti := testutil.NewTestInstance(t, append([]testutil.Option{testutil.WithDataDir(dataDir)}, trial.opts...)...)
		res, raw := apiclient.DoJSON(t, ti, http.MethodGet, settingsPath, nil, cookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		settings := apiclient.Decode[struct {
			Settings []settings.GeneralSetting `json:"settings"`
		}](t, raw).Settings
		for _, setting := range settings {
			if setting.Key == "storage.local_root" {
				if setting.Source != trial.source || setting.Value != trial.root || setting.Locked != (trial.source != config.SourceDB) || !setting.RestartRequired {
					t.Fatalf("wrong storage setting: %+v", setting)
				}
				break
			}
		}
		driveItemNamed(t, listDrive(t, ti, cookie, "").Items, filepath.Base(trial.root)+"-drive.txt")
		if trial.source != config.SourceDB {
			change(t, ti, cookie, dbRoot, http.StatusConflict, "managed_by_config")
		}
		if err := ti.Instance.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDriveRefusesMissingAndDifferentStorageRoots(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	root := filepath.Join(t.TempDir(), "mount")
	if err := os.Mkdir(root, 0o750); err != nil {
		t.Fatal(err)
	}
	opts := []testutil.Option{testutil.WithDataDir(dataDir), testutil.WithEnv(map[string]string{"OUTPOST_STORAGE_LOCAL_ROOT": root})}
	before := testutil.NewTestInstance(t, opts...)
	admin, cookie := apiclient.SetupAdmin(t, before, "mount@example.test", "mount", testPassword)
	original := filepath.Join(before.WorkspaceStoragePath(t, admin.WorkspaceID), "original.txt")
	apiclient.WriteFixtureFile(t, original, []byte("preserve me"))
	if err := before.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root, root+"-offline"); err != nil {
		t.Fatal(err)
	}
	refuse := func() {
		t.Helper()
		ti := testutil.NewTestInstance(t, append(opts, testutil.WithDeferStart())...)
		if err := ti.Instance.Start(t.Context()); err == nil || !strings.Contains(err.Error(), "local Drive storage") {
			t.Fatalf("expected a storage-root error, got %v", err)
		}
	}
	refuse()
	if _, err := os.Lstat(root); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("startup recreated missing mount path: %v", err)
	}
	if err := os.Mkdir(root, 0o750); err != nil {
		t.Fatal(err)
	}
	refuse()
	if _, err := os.Lstat(filepath.Join(root, "users")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("startup provisioned on the underlying disk: %v", err)
	}
	foreign := filepath.Join(root, ".outpost-storage-id")
	apiclient.WriteFixtureFile(t, foreign, []byte("11111111-2222-4333-8444-555555555555"))
	refuse()
	if _, err := os.Lstat(filepath.Join(root, "users")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("startup provisioned into another Instance's root: %v", err)
	}
	if err := os.Remove(foreign); err != nil {
		t.Fatal(err)
	}
	// Replace the empty mount point with the same marked tree.
	if err := os.Remove(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root+"-offline", root); err != nil {
		t.Fatal(err)
	}
	restored := testutil.NewTestInstance(t, opts...)
	driveItemNamed(t, listDrive(t, restored, cookie, "").Items, "original.txt")
	apiclient.AssertFileBytes(t, original, []byte("preserve me"))
}

func TestDriveAdoptsExistingProvisionedRoot(t *testing.T) {
	t.Parallel()
	before := testutil.NewTestInstance(t)
	admin, cookie := apiclient.SetupAdmin(t, before, "legacy-drive@example.test", "legacy-drive", testPassword)
	storage := before.Instance.Config().LocalStorageRoot()
	file := filepath.Join(before.WorkspaceStoragePath(t, admin.WorkspaceID), "original.txt")
	apiclient.WriteFixtureFile(t, file, []byte("original data"))

	// Recreate the on-disk and database state of an Instance from #49.
	if err := os.Remove(filepath.Join(storage, ".outpost-storage-id")); err != nil {
		t.Fatal(err)
	}
	if err := before.DB.WriteQueries().DeleteSetting(t.Context(), "drive.local_root_id"); err != nil {
		t.Fatal(err)
	}
	if err := before.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(before.DataDir))
	driveItemNamed(t, listDrive(t, upgraded, cookie, "").Items, "original.txt")
	apiclient.AssertFileBytes(t, file, []byte("original data"))
	if _, err := os.Stat(filepath.Join(storage, ".outpost-storage-id")); err != nil {
		t.Fatal(err)
	}
}

func TestDriveMutationStagesBytesAndRecordsOneChange(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	service := f.TI.Instance.Drive()
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	otherFolder := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	initial := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	for _, name := range []string{"../escape", "a\\b", "a:b", "COM1.txt", "LPT².TXT", ".trash", ".git", "tail ", "tail.", "~$temp", "a\x00b"} {
		if _, err := service.CreateFile(ctx, f.Alice.WorkspaceID, files.ID, name, strings.NewReader("bytes")); !errors.Is(err, drive.ErrInvalidName) {
			t.Errorf("invalid name %q: %v", name, err)
		}
	}
	if _, err := service.CreateFile(ctx, f.Alice.WorkspaceID, otherFolder.ID, "escape.txt", strings.NewReader("private")); !errors.Is(err, drive.ErrNotFound) {
		t.Fatalf("cross-Workspace mutation: %v", err)
	}
	disconnected := errors.New("fixture stream interrupted")
	if _, err := service.CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "interrupted.txt",
		io.MultiReader(strings.NewReader("partial"), iotest.ErrReader(disconnected))); !errors.Is(err, disconnected) {
		t.Fatalf("interrupted commit: %v", err)
	}
	dir := filepath.Join(root, "Files")
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("interrupted commit left entries %v, error %v", entries, err)
	}

	body := []byte("complete binary bytes\x00\xff")
	item, err := service.CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "Cafe\u0301.txt", bytes.NewReader(body))
	if err != nil || item.Name != "Café.txt" {
		t.Fatalf("file commit = %+v, error %v", item, err)
	}
	apiclient.AssertFileBytes(t, filepath.Join(dir, "Café.txt"), body)
	if _, err := service.CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "CAFE\u0301.TXT", strings.NewReader("replace")); !errors.Is(err, drive.ErrNameTaken) {
		t.Fatalf("normalization/case collision: %v", err)
	}
	apiclient.AssertFileBytes(t, filepath.Join(dir, "Café.txt"), body)
	row, err := f.TI.DB.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: f.Alice.WorkspaceID, RelPath: "Files/Café.txt"})
	if err != nil || row.ID != item.ID || row.SelfWrite == "" {
		t.Fatalf("missing watcher registration: %+v, error %v", row, err)
	}
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, fmt.Sprintf("/api/v1/sync/changes?since=%d&pillars=drive", initial), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	delta := apiclient.Decode[httpapi.SyncChangesResponseBody](t, raw)
	if len(delta.Items) != 1 || delta.Items[0].ResourceID != item.ID || delta.Items[0].ParentID == nil || *delta.Items[0].ParentID != files.ID {
		t.Fatalf("expected exactly one committed change, got %+v", delta)
	}
	apiclient.WriteFixtureFile(t, filepath.Join(dir, "Café.txt"), []byte("external follow-up"))
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	row, err = f.TI.DB.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: f.Alice.WorkspaceID, RelPath: "Files/Café.txt"})
	if err != nil || row.ID != item.ID || row.SelfWrite != "" || row.SizeBytes != int64(len("external follow-up")) {
		t.Fatalf("external edit was suppressed: %+v, error %v", row, err)
	}

	// Stop the running Instance before replacing dir with a symlink so its
	// background file watcher cannot follow the renamed folder by inode and
	// update files.ID's rel_path before CreateFile runs.
	cfg := f.TI.Instance.Config()
	otherRoot := f.TI.WorkspaceStoragePath(t, f.Bob.WorkspaceID)
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := db.Open(ctx, db.OpenOptions{DataDir: f.TI.DataDir})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	quietService, err := drive.Open(ctx, cfg, store, f.TI.Clock, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer quietService.Close()
	if err := os.Rename(dir, dir+"-renamed"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(otherRoot, "Files"), dir); err != nil {
		t.Fatal(err)
	}
	if _, err := quietService.CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "escape.txt", strings.NewReader("private")); !errors.Is(err, drive.ErrUnsafePath) {
		t.Fatalf("symlink path mutation: %v", err)
	}
	if _, err := os.Stat(filepath.Join(otherRoot, "Files", "escape.txt")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("mutation touched the other Workspace: %v", err)
	}
}

func TestDriveCommitRechecksNamesAfterStaging(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	service := f.TI.Instance.Drive()
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	dir := filepath.Join(root, "Files")

	reader, writer := io.Pipe()
	defer writer.Close()
	defer reader.Close()
	result := make(chan error, 1)
	go func() {
		_, err := service.CreateFile(t.Context(), f.Alice.WorkspaceID, files.ID, "report.txt", reader)
		result <- err
	}()
	if _, err := io.WriteString(writer, "complete import"); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("staging touched the Workspace while streaming: %v, %v", entries, err)
	}
	path := filepath.Join(dir, "REPORT.TXT")
	apiclient.WriteFixtureFile(t, path, []byte("externally created during the import"))
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, drive.ErrNameTaken) {
		t.Fatalf("expected a commit-time name collision, got %v", err)
	}
	apiclient.AssertFileBytes(t, path, []byte("externally created during the import"))
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 {
		t.Fatalf("colliding commit left entries %v, error %v", entries, err)
	}
}

func TestDriveCancellationAndRecreation(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	service := f.TI.Instance.Drive()

	request, cancel := context.WithCancel(ctx)
	defer cancel()
	reader, writer := io.Pipe()
	defer writer.Close()
	defer reader.Close()
	result := make(chan error, 1)
	go func() {
		_, err := service.CreateFile(request, f.Alice.WorkspaceID, "", "cancelled.txt", reader)
		result <- err
	}()
	if _, err := io.WriteString(writer, "complete but cancelled"); err != nil {
		t.Fatal(err)
	}
	cancel()
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled commit returned %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, "cancelled.txt")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("cancelled stream published bytes: %v", err)
	}

	first, err := service.CreateFile(ctx, f.Alice.WorkspaceID, "", "recreated.txt", strings.NewReader("first"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, first.Name)); err != nil {
		t.Fatal(err)
	}
	second, err := service.CreateFile(ctx, f.Alice.WorkspaceID, "", first.Name, strings.NewReader("second"))
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == second.ID {
		t.Fatalf("recreated path inherited old ID %q", first.ID)
	}
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+first.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	apiclient.AssertFileBytes(t, filepath.Join(root, first.Name), []byte("second"))
}

func TestDriveScanFailureStaysInItsWorkspace(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	aliceRoot := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	bobRoot := f.TI.WorkspaceStoragePath(t, f.Bob.WorkspaceID)
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(aliceRoot, aliceRoot+"-offline"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(bobRoot, aliceRoot); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	res, raw := driveGetAfterIndex(t, restarted, f.AliceCookie, driveItemsPath)
	apiclient.AssertStatus(t, res, raw, http.StatusServiceUnavailable, "storage_unavailable")
	if bytes.Contains(raw, []byte(bobRoot)) {
		t.Fatal("storage error exposed a host path")
	}
	driveItemNamed(t, listDrive(t, restarted, f.BobCookie, "").Items, "Notes")
}

func TestDriveRecoversPublishedBytesAfterIndexFailure(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	_, err := f.TI.DB.Writer().ExecContext(ctx, `CREATE TRIGGER test_abort_drive_index
		BEFORE INSERT ON drive_items WHEN NEW.name = 'committed.txt'
		BEGIN SELECT RAISE(ABORT, 'test index failure'); END`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, "", "committed.txt", strings.NewReader("complete bytes"))
	if err == nil {
		t.Fatal("expected index failure")
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "committed.txt"), []byte("complete bytes"))
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusServiceUnavailable, "storage_unavailable")
	driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	if _, err := f.TI.DB.Writer().ExecContext(ctx, "DROP TRIGGER test_abort_drive_index"); err != nil {
		t.Fatal(err)
	}
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	driveItemNamed(t, listDrive(t, restarted, f.AliceCookie, "").Items, "committed.txt")
	apiclient.AssertFileBytes(t, filepath.Join(root, "committed.txt"), []byte("complete bytes"))
}

func TestDriveServesHTTPWhileIndexing(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t)
	user, cookie := apiclient.SetupAdmin(t, ti, "scan@example.test", "scan", testPassword)
	apiclient.WriteFixtureFile(t, filepath.Join(ti.WorkspaceStoragePath(t, user.WorkspaceID), "from-disk.txt"), []byte("scanned later"))

	// Hold SQLite's single writer connection. The scan can be scheduled
	// and its state reported, but it cannot yet advance its generation.
	conn, err := ti.DB.Writer().Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	startup, cancel := context.WithCancel(t.Context())
	defer cancel()
	if err := ti.Instance.Drive().StartInitialScan(startup); err != nil {
		t.Fatal(err)
	}
	cancel()
	res, raw := apiclient.DoJSON(t, ti, http.MethodGet, "/healthz", nil, nil, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	res, raw = apiclient.DoJSON(t, ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	res, raw = apiclient.DoJSON(t, ti, http.MethodGet, driveItemsPath, nil, cookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusServiceUnavailable, "drive_indexing")
	if retry := res.Header.Get("Retry-After"); retry != "1" {
		t.Fatalf("Retry-After = %q, want 1", retry)
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	driveItemNamed(t, listDrive(t, ti, cookie, "").Items, "from-disk.txt")
}

func TestDriveRetainsIndexForUnreadableSubtree(t *testing.T) {
	t.Parallel()
	if os.Geteuid() == 0 {
		t.Skip("root can read the directory despite its permissions")
	}
	ti := testutil.NewTestInstance(t)
	user, cookie := apiclient.SetupAdmin(t, ti, "partial@example.test", "partial", testPassword)
	root := ti.WorkspaceStoragePath(t, user.WorkspaceID)
	blocked := filepath.Join(root, "Unreadable%_")
	neighbor := filepath.Join(root, "Unreadable%_ sibling.txt")
	apiclient.WriteFixtureFile(t, filepath.Join(blocked, "keep.txt"), []byte("original"))
	apiclient.WriteFixtureFile(t, neighbor, []byte("delete me"))
	if err := ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	items := listDrive(t, ti, cookie, "").Items
	folder := driveItemNamed(t, items, filepath.Base(blocked))
	deleted := driveItemNamed(t, items, filepath.Base(neighbor))
	query := "?parent_id=" + folder.ID
	keep := driveItemNamed(t, listDrive(t, ti, cookie, query).Items, "keep.txt")
	if err := ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(neighbor); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(blocked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(blocked, 0o750) })
	apiclient.WriteFixtureFile(t, filepath.Join(root, "healthy.txt"), []byte("can still scan"))
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(ti.DataDir))
	after := listDrive(t, restarted, cookie, "").Items
	driveItemNamed(t, after, "healthy.txt")
	if actual := driveItemNamed(t, after, folder.Name); actual.ID != folder.ID {
		t.Fatalf("unreadable folder changed ID from %s to %s", folder.ID, actual.ID)
	}
	if actual := driveItemNamed(t, listDrive(t, restarted, cookie, query).Items, keep.Name); actual.ID != keep.ID {
		t.Fatalf("unreadable descendant changed ID from %s to %s", keep.ID, actual.ID)
	}
	res, raw := apiclient.DoJSON(t, restarted, http.MethodGet, driveItemsPath+"/"+deleted.ID, nil, cookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	if err := os.Chmod(blocked, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(blocked, "keep.txt")); err != nil {
		t.Fatal(err)
	}
	if err := restarted.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	res, raw = apiclient.DoJSON(t, restarted, http.MethodGet, driveItemsPath+"/"+keep.ID, nil, cookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
}

func phaseZeroDriveAccount(t *testing.T, dir string) (auth.User, string) {
	t.Helper()
	migrations := testutil.MigrationsBefore(t, "local_drive")
	ctx := t.Context()
	dbtest.SeedMigratedDBForFS(t, dir, migrations)
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dir, MigrationsFS: migrations})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dir, true)
	if err != nil {
		t.Fatal(err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer cryptoSvc.Close()
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatal(err)
	}
	svc, err := auth.NewService(auth.Options{Store: store, Crypto: cryptoSvc, Argon2Params: auth.Argon2Params{
		Memory: 64, Iterations: 1, Parallelism: 1, SaltLength: 16, KeyLength: 32,
	}})
	if err != nil {
		t.Fatal(err)
	}
	user, _, err := svc.BootstrapHeadless(ctx, auth.SetupInput{
		Email: "legacy@example.test", Username: "legacy", Password: testPassword, Source: "cli",
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	slug, err := store.Queries().GetDriveStorageSlug(ctx, user.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	return *user, slug
}

func assertPhaseZeroBackup(t *testing.T, ti *testutil.TestInstance, userID, slug string) {
	t.Helper()
	want := testutil.MigrationVersionBefore(t, "local_drive")
	backups, err := filepath.Glob(filepath.Join(ti.DB.PreMigrationBackupDir(), fmt.Sprintf("outpost-pre-migration-v%d-*.db", want)))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one pre-upgrade backup: %v, %v", backups, err)
	}
	dsn := url.URL{Scheme: "file", Path: backups[0], RawQuery: "mode=ro"}
	backup, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		t.Fatal(err)
	}
	defer backup.Close()
	var version int64
	var backupSlug string
	ctx := t.Context()
	if err := backup.QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version").Scan(&version); err != nil || version != want {
		t.Fatalf("backup schema version = %d, error %v", version, err)
	}
	if err := backup.QueryRowContext(ctx, "SELECT storage_slug FROM users WHERE id = ?", userID).Scan(&backupSlug); err != nil || backupSlug != slug {
		t.Fatalf("backup lost the legacy account mapping: %q, error %v", backupSlug, err)
	}
}

func TestDriveReadEndpointsEmitLatestSeqHeaderMatchingSSE(t *testing.T) {
	t.Parallel()

	f := newDriveFixture(t)
	folder := driveCreateFolder(t, f, "", "SeqCheck", nil)

	parseSeqHeader := func(res *http.Response, label string) int64 {
		t.Helper()
		raw := res.Header.Get(wsync.HeaderLatestSeq)
		seq, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || seq < 0 {
			t.Fatalf("%s: invalid %s header %q (err=%v)", label, wsync.HeaderLatestSeq, raw, err)
		}
		return seq
	}

	sseSeq := func(cookie *http.Cookie) int64 {
		t.Helper()
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.TI.URL+"/api/v1/events", nil)
		if err != nil {
			t.Fatalf("NewRequest SSE: %v", err)
		}
		req.AddCookie(cookie)
		resp, err := f.TI.Client.Do(req)
		if err != nil {
			t.Fatalf("GET /api/v1/events: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/events status = %d", resp.StatusCode)
		}
		seq := parseSeqHeader(resp, "GET /api/v1/events")
		cancel()
		return seq
	}

	// All four Drive read endpoints emit the same snapshot sequence as SSE when quiet.
	listRes, listRaw := driveGetAfterIndex(t, f.TI, f.AliceCookie, driveItemsPath)
	apiclient.AssertStatus(t, listRes, listRaw, http.StatusOK, "")
	listSeq := parseSeqHeader(listRes, "GET /api/v1/drive/items")

	itemRes, itemRaw := driveGetAfterIndex(t, f.TI, f.AliceCookie, driveItemsPath+"/"+folder.ID)
	apiclient.AssertStatus(t, itemRes, itemRaw, http.StatusOK, "")
	itemSeq := parseSeqHeader(itemRes, "GET /api/v1/drive/items/{id}")

	searchRes, searchRaw := driveGetAfterIndex(t, f.TI, f.AliceCookie, driveSearchPath+"?q=SeqCheck")
	apiclient.AssertStatus(t, searchRes, searchRaw, http.StatusOK, "")
	searchSeq := parseSeqHeader(searchRes, "GET /api/v1/drive/search")

	trashRes, trashRaw := driveGetAfterIndex(t, f.TI, f.AliceCookie, driveTrashPath)
	apiclient.AssertStatus(t, trashRes, trashRaw, http.StatusOK, "")
	trashSeq := parseSeqHeader(trashRes, "GET /api/v1/drive/trash")

	initialSSESeq := sseSeq(f.AliceCookie)
	if listSeq != initialSSESeq || itemSeq != initialSSESeq || searchSeq != initialSSESeq || trashSeq != initialSSESeq {
		t.Fatalf("quiet read seqs (list=%d item=%d search=%d trash=%d) != SSE seq (%d)",
			listSeq, itemSeq, searchSeq, trashSeq, initialSSESeq)
	}

	// A Drive mutation in Bob's workspace must NOT advance Alice's sequence.
	bobRes, bobRaw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders",
		map[string]string{"name": "BobOnly"}, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, bobRes, bobRaw, http.StatusCreated, "")
	if got := sseSeq(f.AliceCookie); got != initialSSESeq {
		t.Fatalf("Bob mutation advanced Alice SSE seq: got %d, want %d", got, initialSSESeq)
	}

	// A Drive mutation in Alice's workspace between a Drive read and SSE open
	// produces a strictly newer SSE sequence, and the catch-up read matches it.
	driveCreateFolder(t, f, folder.ID, "RaceChild", nil)
	afterMutationSSESeq := sseSeq(f.AliceCookie)
	if afterMutationSSESeq <= listSeq {
		t.Fatalf("expected SSE seq (%d) > stale listing seq (%d) after Drive mutation", afterMutationSSESeq, listSeq)
	}

	catchUpRes, catchUpRaw := driveGetAfterIndex(t, f.TI, f.AliceCookie, driveItemsPath+"?parent_id="+folder.ID)
	apiclient.AssertStatus(t, catchUpRes, catchUpRaw, http.StatusOK, "")
	if got := parseSeqHeader(catchUpRes, "catch-up GET /api/v1/drive/items"); got != afterMutationSSESeq {
		t.Fatalf("catch-up listing seq = %d, want %d", got, afterMutationSSESeq)
	}
}
