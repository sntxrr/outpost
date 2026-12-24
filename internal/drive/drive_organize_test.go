package drive_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestDriveOrganizeCommitsBytesAndStableIdentities(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	folders := listDrive(t, f.TI, f.AliceCookie, "").Items
	files := driveItemNamed(t, folders, "Files")
	photos := driveItemNamed(t, folders, "Photos")
	music := driveItemNamed(t, folders, "Music")

	folder := driveCreateFolder(t, f, files.ID, "Cafe\u0301", nil)
	if folder.Name != "Café" || folder.ParentID != files.ID {
		t.Fatalf("normalized folder = %+v", folder)
	}
	service := f.TI.Instance.Drive()
	sample, err := service.CreateFile(ctx, f.Alice.WorkspaceID, folder.ID, "Draft.txt", strings.NewReader("example\x00bytes"))
	if err != nil {
		t.Fatal(err)
	}
	second, err := service.CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "Loose.txt", strings.NewReader("second file"))
	if err != nil {
		t.Fatal(err)
	}
	rename := func(item drive.Item, name string) drive.Item {
		t.Helper()
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+item.ID, map[string]string{"name": name}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		updated := apiclient.Decode[drive.Item](t, raw)
		if updated.ID != item.ID || updated.Name != name || updated.ParentID != item.ParentID {
			t.Fatalf("renamed item = %+v; expected ID and parent from %+v", updated, item)
		}
		return updated
	}
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	sample = rename(sample, "draft.txt")
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != sample.ID {
		t.Fatalf("rename plus scan should record one change for the renamed item: %+v", changes)
	}
	folder = rename(folder, "Project")
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "Project", sample.Name), []byte("example\x00bytes"))
	if _, err := os.Stat(filepath.Join(root, "Files", "Café")); !os.IsNotExist(err) {
		t.Fatalf("old folder still exists: %v", err)
	}
	if child := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, sample.Name); child.ID != sample.ID {
		t.Fatalf("folder rename changed descendant ID: %+v", child)
	}

	selection := []string{folder.ID, second.ID}
	before = apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	moved := driveTransfer(t, f, photos.ID, "move", selection)
	if len(moved) != len(selection) {
		t.Fatalf("moved = %+v", moved)
	}
	for i, item := range moved {
		if item.ID != selection[i] || item.ParentID != photos.ID {
			t.Fatalf("wrong moved item %+v", item)
		}
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Photos", "Project", sample.Name), []byte("example\x00bytes"))
	apiclient.AssertFileBytes(t, filepath.Join(root, "Photos", second.Name), []byte("second file"))
	if items := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items; len(items) != 0 {
		t.Fatalf("source listing after move: %+v", items)
	}
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	changes := driveChangesSince(t, f, before)
	if len(changes) != 3 || !slices.ContainsFunc(changes, func(change httpapi.SyncChangeItem) bool {
		return change.ResourceID == sample.ID && change.ParentID != nil && *change.ParentID == folder.ID
	}) {
		t.Fatalf("expected one upsert per moved identity including the descendant: %+v", changes)
	}

	// A file edited externally after our move is a fresh change even if
	// the external tool preserves the previous file size and mtime.
	source := filepath.Join(root, "Photos", "Project", sample.Name)
	info, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	before = apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, source, []byte("updated\x00bytes"))
	if err := os.Chtimes(source, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != sample.ID {
		t.Fatalf("expected the subsequent external edit to be indexed: %+v", changes)
	}

	copied := driveTransfer(t, f, music.ID, "copy", selection)
	if len(copied) != len(selection) {
		t.Fatalf("copied = %+v", copied)
	}
	for i, item := range copied {
		if item.ID == selection[i] || item.ParentID != music.ID {
			t.Fatalf("wrong copied item %+v", item)
		}
	}
	child := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+copied[0].ID).Items, sample.Name)
	if child.ID == sample.ID {
		t.Fatal("copy reused original descendant identity")
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Music", "Project", sample.Name), []byte("updated\x00bytes"))
	apiclient.AssertFileBytes(t, filepath.Join(root, "Music", second.Name), []byte("second file"))
	apiclient.AssertFileBytes(t, filepath.Join(root, "Photos", "Project", sample.Name), []byte("updated\x00bytes"))
	if err := service.ScanExisting(ctx); err != nil {
		t.Fatal(err)
	}
	if again := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+copied[0].ID).Items, sample.Name); again.ID != child.ID {
		t.Fatalf("scan replaced copied identity: %+v", again)
	}

	// Force index rollback after rename has changed the filesystem.
	if _, err := f.TI.DB.Writer().ExecContext(ctx, `CREATE TRIGGER fail_drive_rename
		BEFORE UPDATE OF rel_path ON drive_items WHEN NEW.name = 'Failed.txt'
		BEGIN SELECT RAISE(ABORT, 'fixture index failure'); END`); err != nil {
		t.Fatal(err)
	}
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+sample.ID,
		map[string]string{"name": "Failed.txt"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusInternalServerError, "internal_error")
	apiclient.AssertFileBytes(t, source, []byte("updated\x00bytes"))
	if _, err := os.Stat(filepath.Join(filepath.Dir(source), "Failed.txt")); !os.IsNotExist(err) {
		t.Fatalf("failed rename left a destination on disk: %v", err)
	}
	if item := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, sample.Name); item.ID != sample.ID {
		t.Fatalf("failed rename changed item identity: %+v", item)
	}

}

func TestDriveOrganizeRejectsUnsafeAndForeignDestinationsBeforeWriting(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	folders := listDrive(t, f.TI, f.AliceCookie, "").Items
	files := driveItemNamed(t, folders, "Files")
	photos := driveItemNamed(t, folders, "Photos")
	foreign := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	first := driveCreateFolder(t, f, files.ID, "First", nil)
	project := driveCreateFolder(t, f, files.ID, "Café", nil)
	child := driveCreateFolder(t, f, project.ID, "Child", nil)
	// Index the external collision before recording the rejected requests' baseline.
	collision := filepath.Join(root, "Photos", "CAFE\u0301")
	apiclient.WriteFixtureFile(t, collision, []byte("outside Outpost"))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+photos.ID).Items, filepath.Base(collision))
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	selection := []string{first.ID, project.ID}

	for _, tc := range []struct {
		method, endpoint string
		body             any
		status           int
		code             string
	}{
		{http.MethodPost, "/folders", map[string]string{"parent_id": foreign.ID, "name": "Explained"}, 404, "not_found"},
		{http.MethodPatch, "/" + foreign.ID, map[string]string{"name": "Explained"}, 404, "not_found"},
		{http.MethodPatch, "/" + project.ID, map[string]string{"name": "LPT².txt"}, 422, "invalid_name"},
		{http.MethodPost, "/folders", map[string]string{"parent_id": files.ID, "name": "../escape"}, 422, "invalid_name"},
		{http.MethodPost, "/folders", map[string]string{"parent_id": photos.ID, "name": "Café"}, 409, "already_exists"},
		{http.MethodPatch, "/" + first.ID, map[string]string{"name": "CAFE\u0301"}, 409, "already_exists"},
		{http.MethodPost, "/transfer", transferBody(foreign.ID, "move", selection), 404, "not_found"},
		{http.MethodPost, "/transfer", transferBody(foreign.ID, "copy", selection), 404, "not_found"},
		{http.MethodPost, "/transfer", transferBody(photos.ID, "move", append([]string{foreign.ID}, selection...)), 404, "not_found"},
		{http.MethodPost, "/transfer", transferBody(photos.ID, "move", selection), 409, "already_exists"},
		{http.MethodPost, "/transfer", transferBody(photos.ID, "copy", selection), 409, "already_exists"},
		{http.MethodPost, "/transfer", transferBody(child.ID, "move", selection), 409, "invalid_destination"},
		{http.MethodPost, "/transfer", transferBody(child.ID, "copy", selection), 409, "invalid_destination"},
		{http.MethodPost, "/transfer", transferBody("", "move", []string{project.ID, child.ID}), 422, "invalid_selection"},
	} {
		res, raw := apiclient.DoJSON(t, f.TI, tc.method, driveItemsPath+tc.endpoint, tc.body, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, res, raw, tc.status, tc.code)
	}
	if after := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID); before != after {
		t.Fatalf("rejected actions changed index sequence from %d to %d", before, after)
	}
	apiclient.AssertFileBytes(t, collision, []byte("outside Outpost"))
	if _, err := os.Stat(filepath.Join(root, "Photos", first.Name)); !os.IsNotExist(err) {
		t.Fatalf("batch collision left the first item at the destination: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "Files", first.Name)); err != nil {
		t.Fatal(err)
	}
}

func TestDriveFolderCreateCanReuseAnExistingBatchDestination(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	project := driveCreateFolder(t, f, files.ID, "Café", nil)
	file := successfulUpload(t, f, files.ID, "Blocked", []byte("existing file"), nil)
	foreign := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	if err := os.Symlink("Café", filepath.Join(f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID), "Files", "Alias")); err != nil {
		t.Fatal(err)
	}
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)

	ensure := func(parent, name string) (*http.Response, []byte) {
		return apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders",
			map[string]any{"parent_id": parent, "name": name, "reuse_existing": true},
			f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	}
	res, raw := ensure(files.ID, "CAFE\u0301")
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if got := apiclient.Decode[drive.Item](t, raw); got.ID != project.ID || got.Name != "Café" {
		t.Fatalf("wanted existing folder %+v, got %+v", project, got)
	}
	res, raw = ensure(files.ID, "Blocked")
	apiclient.AssertStatus(t, res, raw, http.StatusConflict, "already_exists")
	res, raw = ensure(files.ID, "Alias")
	apiclient.AssertStatus(t, res, raw, http.StatusConflict, "already_exists")
	res, raw = ensure(foreign.ID, "Child")
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	res, raw = ensure(project.ID, "../escape")
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_name")
	res, raw = ensure(project.ID, "Child")
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	child := apiclient.Decode[drive.Item](t, raw)
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != child.ID {
		t.Fatalf("only the new child should emit a change, got %+v", changes)
	}
	if got := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "Blocked"); got.ID != file.ID {
		t.Fatalf("folder reuse replaced an existing file: %+v", got)
	}
}

func TestDriveFolderCreateReplaysWithoutAnotherWrite(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	before := apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID)
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = "2d4428b4-f7a3-475a-a5e5-cf2afe335c00"
	first := driveCreateFolder(t, f, "", "Working", headers)
	retried := driveCreateFolder(t, f, "", "Working", headers)
	if retried.ID != first.ID {
		t.Fatalf("retry gave ID %q instead of %q", retried.ID, first.ID)
	}
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders", map[string]string{"name": "Different"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if changes := driveChangesSince(t, f, before); len(changes) != 1 || changes[0].ResourceID != first.ID {
		t.Fatalf("creation and retries should record one change for the new folder: %+v", changes)
	}
}

func TestDriveCopyReportsSkippedEntriesAndRecoversIndexWithoutRestart(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	folders := listDrive(t, f.TI, f.AliceCookie, "").Items
	files := driveItemNamed(t, folders, "Files")
	photos := driveItemNamed(t, folders, "Photos")
	music := driveItemNamed(t, folders, "Music")
	source := driveCreateFolder(t, f, files.ID, "Project", nil)
	sourcePath := filepath.Join(root, "Files", "Project")
	apiclient.WriteFixtureFile(t, filepath.Join(sourcePath, ".git", "config"), []byte("[core]\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(sourcePath, "Notes.txt"), []byte("keep these bytes"))
	if err := os.Symlink("Notes.txt", filepath.Join(sourcePath, "Link.txt")); err != nil {
		t.Fatal(err)
	}
	badName := "external:name.txt"
	apiclient.WriteFixtureFile(t, filepath.Join(sourcePath, badName), []byte("external bytes"))
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(photos.ID, "copy", []string{source.ID}), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_source_name")
	if problem := apiclient.Decode[httpapi.Problem](t, raw); !strings.Contains(problem.Detail, "Files/Project/"+badName) {
		t.Fatalf("problem should identify the original filename: %+v", problem)
	}
	if err := os.Remove(filepath.Join(sourcePath, badName)); err != nil {
		t.Fatal(err)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(photos.ID, "copy", []string{source.ID}), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if result := apiclient.Decode[drive.TransferResult](t, raw); len(result.Items) != 1 || result.SkippedEntries != 2 {
		t.Fatalf("copy must report ignored entries: %+v", result)
	}
	apiclient.AssertFileBytes(t, filepath.Join(sourcePath, ".git", "config"), []byte("[core]\n"))
	apiclient.AssertFileBytes(t, filepath.Join(root, "Photos", "Project", "Notes.txt"), []byte("keep these bytes"))

	if _, err := f.TI.DB.Writer().ExecContext(ctx, `CREATE TRIGGER fail_drive_copy
		BEFORE INSERT ON drive_items WHEN NEW.rel_path = 'Music/Project/Notes.txt' AND NEW.self_write <> ''
		BEGIN SELECT RAISE(ABORT, 'fixture mutation index failure'); END`); err != nil {
		t.Fatal(err)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(music.ID, "copy", []string{source.ID}), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusInternalServerError, "drive_partial_mutation")
	recovered := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+music.ID).Items, "Project")
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+recovered.ID).Items, "Notes.txt")
	apiclient.AssertFileBytes(t, filepath.Join(root, "Music", "Project", "Notes.txt"), []byte("keep these bytes"))
}

func TestDriveOrganizeUsesAttachedWorkspaceStorage(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	original := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	attached := t.TempDir()
	body := []byte("original attachment bytes")
	apiclient.WriteFixtureFile(t, filepath.Join(attached, "Draft.txt"), body)
	res, raw := apiclient.PutWorkspaceStorage(t, f.TI, f.AdminCookie, adminUserPath+"/"+f.Alice.ID+"/storage", attached)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	listing := listDrive(t, f.TI, f.AliceCookie, "").Items
	source := driveItemNamed(t, listing, "Draft.txt")
	folder := driveCreateFolder(t, f, "", "Project", nil)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+source.ID,
		map[string]string{"name": "Report.txt"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if renamed := apiclient.Decode[drive.Item](t, raw); renamed.ID != source.ID {
		t.Fatalf("rename changed the attached item's ID: %+v", renamed)
	}

	copies := driveTransfer(t, f, folder.ID, "copy", []string{source.ID})
	if len(copies) != 1 || copies[0].ID == source.ID {
		t.Fatalf("copy did not create a new ID: %+v", copies)
	}
	moved := driveTransfer(t, f, driveCreateFolder(t, f, "", "Files", nil).ID, "move", []string{source.ID})
	if len(moved) != 1 || moved[0].ID != source.ID {
		t.Fatalf("move did not preserve the attached item's ID: %+v", moved)
	}
	apiclient.AssertFileBytes(t, filepath.Join(attached, "Project", "Report.txt"), body)
	apiclient.AssertFileBytes(t, filepath.Join(attached, "Files", "Report.txt"), body)
	for _, name := range []string{"Project", "Report.txt", filepath.Join("Files", "Report.txt")} {
		if _, err := os.Stat(filepath.Join(original, name)); !os.IsNotExist(err) {
			t.Fatalf("organizing attached storage changed the default root at %q: %v", name, err)
		}
	}
}

func TestDriveStartupReapsOnlyOwnedCopyStages(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	marker, err := os.ReadFile(filepath.Join(f.TI.DataDir, "storage", ".outpost-storage-id"))
	if err != nil {
		t.Fatal(err)
	}
	tail := uuid.NewString() + ".tmp"
	owned := filepath.Join(root, "Files", ".outpost.copy."+strings.TrimSpace(string(marker))+"."+tail)
	unrelated := filepath.Join(root, "Files", ".outpost.copy."+uuid.NewString()+"."+tail)
	for _, folder := range []string{owned, unrelated} {
		if err := os.Mkdir(folder, 0o700); err != nil {
			t.Fatal(err)
		}
		apiclient.WriteFixtureFile(t, filepath.Join(folder, "Staged.txt"), []byte("incomplete copy"))
	}
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	apiclient.AssertFileBytes(t, filepath.Join(owned, "Staged.txt"), []byte("incomplete copy"))
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	driveItemNamed(t, listDrive(t, restarted, f.AliceCookie, "").Items, "Files")
	if _, err := os.Stat(owned); !os.IsNotExist(err) {
		t.Fatalf("startup did not remove abandoned stage: %v", err)
	}
	apiclient.AssertFileBytes(t, filepath.Join(unrelated, "Staged.txt"), []byte("incomplete copy"))
}

func TestDriveHiddenAndObsidianWriteLifecycleAndReservedNames(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	notes := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")

	// 1. Creating .obsidian inside Notes succeeds and is classified as hidden (excluded from default list).
	obsidian := driveCreateFolder(t, f, notes.ID, ".obsidian", nil)
	if !obsidian.Hidden || obsidian.Path != "Notes/.obsidian" {
		t.Fatalf("created .obsidian = %+v, want hidden at Notes/.obsidian", obsidian)
	}
	defaultNotesList := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+notes.ID)
	for _, item := range defaultNotesList.Items {
		if item.Name == ".obsidian" {
			t.Fatalf("default show_hidden=false listing leaked .obsidian: %+v", item)
		}
	}
	hiddenNotesList := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+notes.ID+"&show_hidden=true")
	driveItemNamed(t, hiddenNotesList.Items, ".obsidian")

	// 2. Creating a nested folder and uploading a file inside .obsidian both succeed and inherit hidden.
	plugins := driveCreateFolder(t, f, obsidian.ID, "plugins", nil)
	if !plugins.Hidden || plugins.Path != "Notes/.obsidian/plugins" {
		t.Fatalf("created nested folder = %+v, want hidden at Notes/.obsidian/plugins", plugins)
	}
	uploaded := successfulUpload(t, f, obsidian.ID, "app.json", []byte(`{"livePreview":true}`), nil)
	if !uploaded.Hidden || uploaded.Path != "Notes/.obsidian/app.json" {
		t.Fatalf("uploaded inside .obsidian = %+v, want hidden at Notes/.obsidian/app.json", uploaded)
	}

	// 3. Editing/replacing the file inside .obsidian with If-Match succeeds and preserves hidden classification.
	editHeaders := apiclient.SameOriginHeaders(f.TI)
	editHeaders["If-Match"] = uploaded.ETag
	edited := successfulUpload(t, f, obsidian.ID, "app.json", []byte(`{"livePreview":false}`), editHeaders)
	if edited.ID != uploaded.ID || !edited.Hidden || edited.Path != "Notes/.obsidian/app.json" {
		t.Fatalf("edited inside .obsidian = %+v, want same ID %s hidden", edited, uploaded.ID)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Notes", ".obsidian", "app.json"), []byte(`{"livePreview":false}`))

	// 4. Renaming the file inside .obsidian succeeds and stays hidden.
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+edited.ID,
		map[string]string{"name": "workspace.json"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	renamed := apiclient.Decode[drive.RenameResult](t, raw)
	if !renamed.Hidden || renamed.Path != "Notes/.obsidian/workspace.json" {
		t.Fatalf("renamed inside .obsidian = %+v, want hidden at Notes/.obsidian/workspace.json", renamed)
	}

	// 5. Moving the file into .obsidian/plugins succeeds and stays hidden.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer",
		transferBody(plugins.ID, "move", []string{renamed.ID}), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	moved := apiclient.Decode[drive.TransferResult](t, raw)
	if len(moved.Items) != 1 || !moved.Items[0].Hidden || moved.Items[0].Path != "Notes/.obsidian/plugins/workspace.json" {
		t.Fatalf("moved inside .obsidian = %+v, want hidden at Notes/.obsidian/plugins/workspace.json", moved)
	}

	// 6. Trash impact and Trash succeed on hidden files and .obsidian folders.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/trash/impact",
		map[string]any{"item_ids": []string{moved.Items[0].ID}}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/trash",
		map[string]any{"item_ids": []string{moved.Items[0].ID}}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")

	// A trashed hidden item must not be accepted by subsequent write paths (GetActiveDriveItem excludes .trash/).
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+moved.Items[0].ID,
		map[string]string{"name": "should-fail.json"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/trash",
		map[string]any{"item_ids": []string{obsidian.ID}}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")

	// 7. Reserved tool, internal, and transient names (including .outpost-drive-status.json) are still refused.
	for _, forbidden := range []string{
		".git", ".trash", ".outpost", ".stfolder",
		".outpost-drive-status.json", ".OUTPOST-DRIVE-STATUS.JSON",
	} {
		res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders",
			map[string]string{"name": forbidden}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_name")

		upReq := newUploadRequest(t, f.TI, "/api/v1/drive/items/upload?name="+url.QueryEscape(forbidden),
			strings.NewReader("blocked"), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
		upResp := doUploadRequest(f.TI, upReq)
		if upResp.err != nil {
			t.Fatalf("upload %q error: %v", forbidden, upResp.err)
		}
		apiclient.AssertStatus(t, upResp.response, upResp.body, http.StatusUnprocessableEntity, "invalid_name")
	}

	// 8. Externally discovered external_tool (.git) remains unwritable via Drive write endpoints (404).
	apiclient.WriteFixtureFile(t, filepath.Join(root, ".git", "HEAD"), []byte("ref: refs/heads/main\n"))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
	gitRow, err := f.TI.DB.Queries().GetDriveItemByPath(t.Context(), sqlcgen.GetDriveItemByPathParams{
		WorkspaceID: f.Alice.WorkspaceID, RelPath: ".git",
	})
	if err != nil || gitRow.Classification != "external_tool" {
		t.Fatalf("expected .git external_tool row, got (%+v, %v)", gitRow, err)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders",
		map[string]string{"parent_id": gitRow.ID, "name": "hooks"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/trash",
		map[string]any{"item_ids": []string{gitRow.ID}}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
}
