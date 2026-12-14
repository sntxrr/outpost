package drive_test

import (
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func TestDriveSearchBodySnippetsAndWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	plain := successfulUpload(t, f, files.ID, "report.txt", []byte("Résumé <em>caféheliotrope</em> summary"), nil)

	query := url.Values{"q": {"cafeheliotrope"}}
	waitForDriveBodyHit(t, f, "cafeheliotrope", plain.ID)
	matches := searchDrive(t, f.TI, f.AliceCookie, nil, query)
	result := matches.Items[0].BodySnippet
	if result == nil || result.Text != "Résumé <em>caféheliotrope</em> summary" || len(result.Spans) != 1 {
		t.Fatalf("unexpected body snippet: %+v", result)
	}
	span := result.Spans[0]
	if got := string([]rune(result.Text)[span.Start:span.End]); got != "caféheliotrope" {
		t.Fatalf("body snippet highlighted %q", got)
	}
	if bob := searchDrive(t, f.TI, f.BobCookie, nil, query); bob.TotalCount != 0 || len(bob.Items) != 0 {
		t.Fatalf("another Workspace could see the body: %+v", bob)
	}

	status, tokens := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.BobCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth token exchange status %d", status)
	}
	if bob := searchDrive(t, f.TI, nil, apiclient.BearerHeader(tokens.Access), query); bob.TotalCount != 0 || len(bob.Items) != 0 {
		t.Fatalf("another Workspace's Bearer token could see the body: %+v", bob)
	}

	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = plain.ETag
	successfulUpload(t, f, files.ID, plain.Name, []byte("replacementbloom"), headers)
	if old := searchDrive(t, f.TI, f.AliceCookie, nil, query); old.TotalCount != 0 {
		t.Fatalf("overwritten text remained searchable: %+v", old)
	}
	waitForDriveBodyHit(t, f, "replacementbloom", plain.ID)
}

func TestDriveSearchBodyFollowsNoteFolderMembership(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	vault := driveCreateFolder(t, f, "", "Vault", nil)
	const term = "evergreenquartz"
	item := successfulUpload(t, f, vault.ID, "Field Journal.md", []byte("# Field notes\n\n"+term), nil)
	waitForDriveBodyHit(t, f, term, item.ID)

	notes := defaultNoteFolder(t, f.TI, f.AliceCookie)
	driveTransfer(t, f, notes.ID, "move", []string{vault.ID})
	if got := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {term}}); got.TotalCount != 0 {
		t.Fatalf("registered Note body remained in Drive search: %+v", got)
	}
	if got := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"Field Journal"}}); got.TotalCount != 1 || got.Items[0].ID != item.ID {
		t.Fatalf("registered Note metadata was lost: %+v", got)
	}

	files := driveCreateFolder(t, f, "", "Files", nil)
	driveTransfer(t, f, files.ID, "move", []string{item.ID})
	waitForDriveBodyHit(t, f, term, item.ID)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	if err := os.Rename(filepath.Join(root, "Files", item.Name), filepath.Join(root, "Notes", "Vault", item.Name)); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	if got := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {term}}); got.TotalCount != 0 {
		t.Fatalf("external move into a Note Folder left a body hit: %+v", got)
	}
	driveTransfer(t, f, "", "move", []string{vault.ID})
	waitForDriveBodyHit(t, f, term, item.ID)
}

func TestDriveSearchCapsTextExtraction(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	capped := successfulUpload(t, f, files.ID, "excerpt.txt",
		[]byte("earlycornflower "+strings.Repeat("padding ", 40_000)+"latersundew"), nil)
	oversize := successfulUpload(t, f, files.ID, "oversize.txt",
		[]byte("oversizemoss "+strings.Repeat("z", 2<<20)), nil)
	waitForDriveBodyHit(t, f, "earlycornflower", capped.ID)
	for _, term := range []string{"latersundew", "oversizemoss"} {
		if got := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {term}}); got.TotalCount != 0 {
			t.Fatalf("extraction limit admitted %q: %+v", term, got)
		}
	}
	if got := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"oversize"}}); got.TotalCount != 1 || got.Items[0].ID != oversize.ID {
		t.Fatalf("oversized file metadata was lost: %+v", got)
	}
}

func TestDriveSearchIndexesS3TextAndReplacesStaleBody(t *testing.T) {
	t.Parallel()
	const bucket = "search-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	modified := time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC)
	s3.Put(bucket, "team/manual.csv", []byte("Product,Price\nredcurrantmap,2"), modified)
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "team")
	item := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "manual.csv")
	waitForDriveBodyHit(t, f, "redcurrantmap", item.ID)

	s3.Put(bucket, "team/manual.csv", []byte("Product,Price\ngoldenrodtrail,4"), modified.Add(time.Hour))
	scanDriveDownloads(t, f.TI)
	waitForDriveBodyHit(t, f, "goldenrodtrail", item.ID)
	if stale := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"redcurrantmap"}}); stale.TotalCount != 0 {
		t.Fatalf("replaced S3 body remained searchable: %+v", stale)
	}
}

func TestDriveSearchEmbeddedPDF(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("pdftotext"); err != nil {
		t.Skip("pdftotext is an optional standalone dependency")
	}
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	item := successfulUpload(t, f, files.ID, "itinerary.pdf", driveSearchPDF(t), nil)
	waitForDriveBodyHit(t, f, "marigoldcompass", item.ID)
	result := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"marigoldcompass"}}).Items[0].BodySnippet
	if result == nil || result.Text != "Packaged PDF search gives marigoldcompass directions." || len(result.Spans) != 1 {
		t.Fatalf("unexpected PDF excerpt: %+v", result)
	}
}

func TestDriveSearchExtractionSurvivesRestartAndReusesMovedPDF(t *testing.T) {
	// This fixture owns PATH until its real job workers exit.
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	calls := filepath.Join(bin, "calls")
	tool := "#!/bin/sh\nprintf 'called\n' >> " + calls + "\nprintf '%s\n' 'extractorbluebell'\n"
	if err := os.WriteFile(filepath.Join(bin, "pdftotext"), []byte(tool), 0o700); err != nil {
		t.Fatal(err)
	}
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	if err := f.TI.Jobs.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	item := successfulUpload(t, f, files.ID, "original.pdf", driveSearchPDF(t), nil)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	move := func(old, next string) {
		t.Helper()
		if err := os.Rename(filepath.Join(root, "Files", old), filepath.Join(root, "Files", next)); err != nil {
			t.Fatal(err)
		}
		scanDriveDownloads(t, f.TI)
	}
	move("original.pdf", "queued.pdf")
	// Verify deduplication while the original job is guaranteed to be queued.
	checkSingleJob := func() string {
		t.Helper()
		var jobID string
		var count int
		err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT COALESCE(MIN(id), ''), COUNT(*) FROM jobs
			WHERE workspace_id = ? AND kind = 'drive.search.extract'`, f.Alice.WorkspaceID).Scan(&jobID, &count)
		if err != nil || count != 1 {
			t.Fatalf("expected one extraction job, got %d: %v", count, err)
		}
		return jobID
	}
	jobID := checkSingleJob()
	start := f.TI.Clock.Now()
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir), testutil.WithStartTime(start))
	listDrive(t, f.TI, f.AliceCookie, "")
	waitForDriveBodyHit(t, f, "extractorbluebell", item.ID)
	var completed jobs.Job
	eventuallyDrive(t, "extraction job did not complete after restart", func() bool {
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/jobs/"+jobID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		completed = apiclient.Decode[jobs.Job](t, raw)
		return completed.Status == jobs.StatusSucceeded
	})
	if completed.Attempts != 1 {
		t.Fatalf("extraction job attempts = %d, want 1", completed.Attempts)
	}

	move("queued.pdf", "finished.pdf")
	result := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"extractorbluebell"}})
	if result.TotalCount != 1 || result.Items[0].Path != "Files/finished.pdf" {
		t.Fatalf("moved PDF lost its body hit: %+v", result)
	}
	checkSingleJob()
	if invoked, err := os.ReadFile(calls); err != nil || string(invoked) != "called\n" {
		t.Fatalf("pdftotext calls = %q, %v", invoked, err)
	}
}

func TestDriveSearchPDFWithoutPopplerKeepsMetadata(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	item := successfulUpload(t, f, files.ID, "manual.pdf", driveSearchPDF(t), nil)
	eventuallyDrive(t, "fallback extraction did not complete", func() bool {
		var completed bool
		err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT EXISTS (
			SELECT 1 FROM jobs WHERE workspace_id = ? AND kind = 'drive.search.extract' AND status = 'succeeded'
		)`, f.Alice.WorkspaceID).Scan(&completed)
		if err != nil {
			t.Fatal(err)
		}
		return completed
	})
	result := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {"manual"}})
	if result.TotalCount != 1 || result.Items[0].ID != item.ID || result.Items[0].BodySnippet != nil {
		t.Fatalf("PDF metadata fallback returned %+v", result)
	}
	// Installing the optional tool and restarting backfills existing PDFs.
	tool := "#!/bin/sh\nprintf '%s\n' 'restoredpoppler'\n"
	if err := os.WriteFile(filepath.Join(bin, "pdftotext"), []byte(tool), 0o700); err != nil {
		t.Fatal(err)
	}
	start := f.TI.Clock.Now()
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir), testutil.WithStartTime(start))
	listDrive(t, f.TI, f.AliceCookie, "")
	waitForDriveBodyHit(t, f, "restoredpoppler", item.ID)

}

func driveSearchPDF(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/search/embedded-text.pdf")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}
