package drive_test

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func folderSummaryHTTP(t *testing.T, f driveFixture, itemID, query string) (*http.Response, []byte) {
	t.Helper()
	path := driveItemsPath + "/" + itemID + "/summary"
	if query != "" {
		path += "?" + query
	}
	return apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
}

func assertFolderSummary(t *testing.T, f driveFixture, itemID, query string, want drive.FolderSummary) {
	t.Helper()
	resp, raw := folderSummaryHTTP(t, f, itemID, query)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if got := apiclient.Decode[drive.FolderSummary](t, raw); got != want {
		t.Fatalf("summary of %s?%s = %+v, want %+v", itemID, query, got, want)
	}
}

func TestDriveFolderSummaryCountsLiveDescendants(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	for rel, size := range map[string]int{
		"Projects/a.txt":           10,
		"Projects/Sub/b.bin":       100,
		"Projects/Sub/Deep/c.txt":  1,
		"Projects/.hidden.txt":     7,  // counts only with show_hidden
		"Projects/.git/HEAD":       3,  // tool folder: counts only with show_hidden
		"Projects/.DS_Store":       50, // transient: never indexed
		"Projects-old/outside.txt": 1000,
		"Projectsz/outside.txt":    1000,
		"Unrelated/outside.txt":    1000,
	} {
		apiclient.WriteFixtureFile(t, filepath.Join(storage, filepath.FromSlash(rel)), []byte(strings.Repeat("x", size)))
	}
	if err := os.MkdirAll(filepath.Join(storage, "Empty"), 0o750); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	empty := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Empty")
	assertFolderSummary(t, f, empty.ID, "", drive.FolderSummary{})
	projects := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Projects")
	sub := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+projects.ID).Items, "Sub")
	file := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+projects.ID).Items, "a.txt")

	assertFolderSummary(t, f, projects.ID, "", drive.FolderSummary{FileCount: 3, FolderCount: 2, TotalBytes: 111})
	assertFolderSummary(t, f, projects.ID, "show_hidden=true", drive.FolderSummary{FileCount: 5, FolderCount: 3, TotalBytes: 121})
	assertFolderSummary(t, f, sub.ID, "", drive.FolderSummary{FileCount: 2, FolderCount: 1, TotalBytes: 101})

	// Trash leaves the count, and a trashed folder is no longer found.
	trashDriveSelection(t, f, sub.ID)
	assertFolderSummary(t, f, projects.ID, "", drive.FolderSummary{FileCount: 1, FolderCount: 0, TotalBytes: 10})
	resp, raw := folderSummaryHTTP(t, f, sub.ID, "")
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")

	resp, raw = folderSummaryHTTP(t, f, file.ID, "")
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "not_a_folder")

	unknown, err := id.New(id.PrefixItem)
	if err != nil {
		t.Fatal(err)
	}
	resp, raw = folderSummaryHTTP(t, f, unknown, "")
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
}

func TestDriveFolderSummaryHiddenFolderNeedsShowHidden(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	storage := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(storage, ".private", "inner", "note.txt"), []byte("12345"))
	scanDriveDownloads(t, f.TI)
	hidden := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?show_hidden=true").Items, ".private")

	resp, raw := folderSummaryHTTP(t, f, hidden.ID, "")
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "not_found")
	assertFolderSummary(t, f, hidden.ID, "show_hidden=true", drive.FolderSummary{FileCount: 1, FolderCount: 1, TotalBytes: 5})
}
