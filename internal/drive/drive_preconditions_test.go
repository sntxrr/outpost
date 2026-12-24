package drive_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func waitDriveJobStatus(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, loc string, want string) httpapi.JobResponseBody {
	t.Helper()
	var got httpapi.JobResponseBody
	eventuallyDriveDesc(t, func() string {
		return "drive job " + loc + " did not reach " + want + " (last=" + got.Status + ")"
	}, func() bool {
		res, body := apiclient.DoJSON(t, ti, http.MethodGet, loc, nil, cookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
		got = apiclient.Decode[httpapi.JobResponseBody](t, body)
		if got.Status == want {
			return true
		}
		if (want == "succeeded" && (got.Status == "failed" || got.Status == "cancelled")) ||
			(want == "failed" && got.Status == "succeeded") {
			t.Fatalf("drive job %s ended in %s, want %s (body=%s)", loc, got.Status, want, body)
		}
		return false
	})
	return got
}

func countDriveS3Jobs(t *testing.T, ti *testutil.TestInstance, workspaceID string) int {
	t.Helper()
	var count int
	if err := ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = 'drive.s3_mutation'
	`, workspaceID).Scan(&count); err != nil {
		t.Fatalf("count drive.s3_mutation jobs: %v", err)
	}
	return count
}

func decodeConflictProblem(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode conflict problem: %v (%s)", err, raw)
	}
	return out
}

func TestDriveRenamePreconditionsAndIdempotencyLocal(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")

	file, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "report.txt", strings.NewReader("v1 content"))
	if err != nil {
		t.Fatal(err)
	}
	live := getDriveItem(t, f.TI, f.AliceCookie, file.ID)
	if live.WriteETag == "" {
		t.Fatalf("expected live write_etag on file: %+v", live)
	}

	// 1. Malformed and duplicate If-Match / Idempotency-Key headers fail with 422.
	for _, tc := range []struct {
		name     string
		header   string
		values   []string
		wantCode string
	}{
		{"empty If-Match", "If-Match", []string{""}, "invalid_if_match"},
		{"weak If-Match", "If-Match", []string{`W/"abc"`}, "invalid_if_match"},
		{"unquoted If-Match", "If-Match", []string{"abc"}, "invalid_if_match"},
		{"duplicate If-Match", "If-Match", []string{live.WriteETag, live.WriteETag}, "invalid_if_match"},
		{"empty Idempotency-Key", "Idempotency-Key", []string{""}, "invalid_idempotency_key"},
		{"malformed Idempotency-Key", "Idempotency-Key", []string{"not-a-uuid"}, "invalid_idempotency_key"},
		{"duplicate Idempotency-Key", "Idempotency-Key", []string{uuid.NewString(), uuid.NewString()}, "invalid_idempotency_key"},
	} {
		req, err := http.NewRequestWithContext(ctx, http.MethodPatch, f.TI.URL+driveItemsPath+"/"+file.ID, bytes.NewReader([]byte(`{"name":"bad.txt"}`)))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", f.TI.URL)
		req.AddCookie(f.AliceCookie)
		for _, v := range tc.values {
			req.Header.Add(tc.header, v)
		}
		res, err := f.TI.Server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, tc.wantCode)
	}

	// 2. If-Match against a folder returns 412 version_conflict without renaming it.
	folderHeaders := apiclient.SameOriginHeaders(f.TI)
	folderHeaders["If-Match"] = live.WriteETag
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+files.ID, map[string]string{"name": "RenamedFiles"}, f.AliceCookie, folderHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")

	// 3. Stale If-Match after an external modification returns 412 version_conflict with
	// live current_etag/etag/item_id and leaves the file unrenamed, WITHOUT poisoning the Idempotency-Key.
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "report.txt"), []byte("v2 external edit"))
	staleKey := uuid.NewString()
	staleHeaders := apiclient.SameOriginHeaders(f.TI)
	staleHeaders["If-Match"] = live.WriteETag
	staleHeaders["Idempotency-Key"] = staleKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "report-renamed.txt"}, f.AliceCookie, staleHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	conflict := decodeConflictProblem(t, raw)
	fresh := getDriveItem(t, f.TI, f.AliceCookie, file.ID)
	if conflict["item_id"] != file.ID || conflict["etag"] != fresh.WriteETag || conflict["current_etag"] != fresh.WriteETag || res.Header.Get("ETag") != fresh.WriteETag {
		t.Fatalf("unexpected 412 conflict payload/header: body=%v headerETag=%q want=%q", conflict, res.Header.Get("ETag"), fresh.WriteETag)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "report.txt"), []byte("v2 external edit"))

	// 4. Retrying with fresh If-Match (reusing staleKey since the failed 412 was not cached)
	// succeeds and returns the new write_etag at the renamed path.
	freshHeaders := apiclient.SameOriginHeaders(f.TI)
	freshHeaders["If-Match"] = fresh.WriteETag
	freshHeaders["Idempotency-Key"] = staleKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "report-renamed.txt"}, f.AliceCookie, freshHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	renamed := apiclient.Decode[drive.RenameResult](t, raw)
	if renamed.ID != file.ID || renamed.Name != "report-renamed.txt" || renamed.WriteETag == "" || renamed.WriteETag == fresh.WriteETag {
		t.Fatalf("unexpected rename result: %+v (prev etag=%q)", renamed, fresh.WriteETag)
	}
	apiclient.AssertFileBytes(t, filepath.Join(root, "Files", "report-renamed.txt"), []byte("v2 external edit"))

	// 5. Replaying the EXACT same request (even though If-Match is now stale!) returns the exact saved 200 OK.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "report-renamed.txt"}, f.AliceCookie, freshHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	replayed := apiclient.Decode[drive.RenameResult](t, raw)
	if replayed.ID != renamed.ID || replayed.Name != renamed.Name || replayed.WriteETag != renamed.WriteETag {
		t.Fatalf("replayed rename mismatch: got %+v, want %+v", replayed, renamed)
	}

	// 6. Reusing the same Idempotency-Key with a different target name OR different If-Match returns 422 idempotency_key_reused.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "other-name.txt"}, f.AliceCookie, freshHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")

	diffMatchHeaders := apiclient.SameOriginHeaders(f.TI)
	diffMatchHeaders["If-Match"] = renamed.WriteETag
	diffMatchHeaders["Idempotency-Key"] = staleKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "report-renamed.txt"}, f.AliceCookie, diffMatchHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 7. Same-name no-op rename STILL validates If-Match (412 on stale) and remembers Idempotency-Key (200 replay + 422 on mismatch).
	noopStale := apiclient.SameOriginHeaders(f.TI)
	noopStale["If-Match"] = fresh.WriteETag // stale
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "report-renamed.txt"}, f.AliceCookie, noopStale)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	noopKey := uuid.NewString()
	noopFresh := apiclient.SameOriginHeaders(f.TI)
	noopFresh["If-Match"] = renamed.WriteETag
	noopFresh["Idempotency-Key"] = noopKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "report-renamed.txt"}, f.AliceCookie, noopFresh)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	noopFirst := apiclient.Decode[drive.RenameResult](t, raw)
	if noopFirst.WriteETag != renamed.WriteETag {
		t.Fatalf("same-name rename write_etag = %q, want %q", noopFirst.WriteETag, renamed.WriteETag)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "different.txt"}, f.AliceCookie, noopFresh)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 8. Concurrent retries with the same Idempotency-Key serialize cleanly and return identical results.
	concKey := uuid.NewString()
	concHeaders := apiclient.SameOriginHeaders(f.TI)
	concHeaders["If-Match"] = renamed.WriteETag
	concHeaders["Idempotency-Key"] = concKey
	type httpResult struct {
		res *http.Response
		raw []byte
	}
	concResults := make([]httpResult, 4)
	var wg sync.WaitGroup
	for i := range concResults {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r, b := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "report-concurrent.txt"}, f.AliceCookie, concHeaders)
			concResults[idx] = httpResult{res: r, raw: b}
		}(i)
	}
	wg.Wait()
	results := make([]drive.RenameResult, len(concResults))
	for i, got := range concResults {
		apiclient.AssertStatus(t, got.res, got.raw, http.StatusOK, "")
		results[i] = apiclient.Decode[drive.RenameResult](t, got.raw)
	}
	for i := 1; i < len(results); i++ {
		if results[i].Name != "report-concurrent.txt" || results[i].WriteETag != results[0].WriteETag {
			t.Fatalf("concurrent replay[%d] = %+v, want %+v", i, results[i], results[0])
		}
	}
}

func TestDriveRenamePreconditionsAndIdempotencyS3(t *testing.T) {
	t.Parallel()
	const bucket = "rename-precond-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	baseTime := time.Date(2026, 4, 10, 12, 0, 0, 0, time.UTC)
	s3.Put(bucket, "ws/Files/report.txt", []byte("s3 v1"), baseTime)

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	file := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "report.txt")
	live := getDriveItem(t, f.TI, f.AliceCookie, file.ID)
	if live.WriteETag == "" {
		t.Fatalf("expected S3 live write_etag: %+v", live)
	}

	// 1. External S3 edit invalidates live.WriteETag -> 412 version_conflict BEFORE enqueuing any job.
	s3.Put(bucket, "ws/Files/report.txt", []byte("s3 v2 external"), baseTime.Add(time.Minute))
	jobsBefore := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID)
	idemKey := uuid.NewString()
	staleHeaders := apiclient.SameOriginHeaders(f.TI)
	staleHeaders["If-Match"] = live.WriteETag
	staleHeaders["Idempotency-Key"] = idemKey
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "renamed.txt"}, f.AliceCookie, staleHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if gotJobs := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); gotJobs != jobsBefore {
		t.Fatalf("stale S3 rename enqueued a job: before=%d after=%d", jobsBefore, gotJobs)
	}
	fresh := getDriveItem(t, f.TI, f.AliceCookie, file.ID)
	conflict := decodeConflictProblem(t, raw)
	if conflict["item_id"] != file.ID || conflict["etag"] != fresh.WriteETag || res.Header.Get("ETag") != fresh.WriteETag {
		t.Fatalf("unexpected S3 412 conflict: body=%v header=%q want=%q", conflict, res.Header.Get("ETag"), fresh.WriteETag)
	}

	// 2. Fresh If-Match + Idempotency-Key returns 202 Accepted + Location + job_id.
	freshHeaders := apiclient.SameOriginHeaders(f.TI)
	freshHeaders["If-Match"] = fresh.WriteETag
	freshHeaders["Idempotency-Key"] = idemKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "renamed.txt"}, f.AliceCookie, freshHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	firstLoc := res.Header.Get("Location")
	var firstAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &firstAccepted); err != nil || firstAccepted.JobID == "" || firstLoc != "/api/v1/jobs/"+firstAccepted.JobID {
		t.Fatalf("unexpected 202 response: loc=%q body=%s", firstLoc, raw)
	}

	// 3. Immediate retry (while job may still be active!) AND retry after job finishes
	// BOTH replay the exact same 202 + Location + job_id without enqueuing a duplicate job.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "renamed.txt"}, f.AliceCookie, freshHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	if res.Header.Get("Location") != firstLoc {
		t.Fatalf("in-flight replay Location = %q, want %q", res.Header.Get("Location"), firstLoc)
	}
	var replayAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &replayAccepted); err != nil || replayAccepted.JobID != firstAccepted.JobID {
		t.Fatalf("in-flight replay job_id = %q, want %q", replayAccepted.JobID, firstAccepted.JobID)
	}

	waitDriveJobStatus(t, f.TI, f.AliceCookie, firstLoc, "succeeded")
	if gotJobs := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); gotJobs != jobsBefore+1 {
		t.Fatalf("expected exactly 1 S3 rename job, got %d (before=%d)", gotJobs, jobsBefore)
	}

	// Retry AFTER job succeeded (so old key is gone and If-Match would be stale!) still replays 202 + same job_id.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "renamed.txt"}, f.AliceCookie, freshHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	if res.Header.Get("Location") != firstLoc {
		t.Fatalf("post-completion replay Location = %q, want %q", res.Header.Get("Location"), firstLoc)
	}
	if err := json.Unmarshal(raw, &replayAccepted); err != nil || replayAccepted.JobID != firstAccepted.JobID {
		t.Fatalf("post-completion replay job_id = %q, want %q", replayAccepted.JobID, firstAccepted.JobID)
	}
	if gotJobs := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); gotJobs != jobsBefore+1 {
		t.Fatalf("post-completion replay enqueued duplicate S3 job: got %d, want %d", gotJobs, jobsBefore+1)
	}

	// 4. Reusing same Idempotency-Key with a different payload returns 422 idempotency_key_reused without enqueuing a job.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+file.ID, map[string]string{"name": "other.txt"}, f.AliceCookie, freshHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if gotJobs := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); gotJobs != jobsBefore+1 {
		t.Fatalf("mismatched replay enqueued duplicate S3 job: got %d, want %d", gotJobs, jobsBefore+1)
	}
}

func TestDriveTransferPreconditionsAndIdempotencyLocal(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	folders := listDrive(t, f.TI, f.AliceCookie, "").Items
	files := driveItemNamed(t, folders, "Files")
	photos := driveItemNamed(t, folders, "Photos")
	music := driveItemNamed(t, folders, "Music")

	subFolder := driveCreateFolder(t, f, files.ID, "Sub", nil)
	fileA, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "a.txt", strings.NewReader("alpha v1"))
	if err != nil {
		t.Fatal(err)
	}
	fileB, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "b.txt", strings.NewReader("beta v1"))
	if err != nil {
		t.Fatal(err)
	}
	liveA := getDriveItem(t, f.TI, f.AliceCookie, fileA.ID)
	liveB := getDriveItem(t, f.TI, f.AliceCookie, fileB.ID)

	// 1. Validation: unknown key in expected_write_etag, malformed ETag, malformed/duplicate Idempotency-Key -> 422.
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id":      photos.ID,
		"item_ids":            []string{fileA.ID},
		"operation":           "move",
		"expected_write_etag": map[string]string{fileB.ID: liveB.WriteETag},
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_expected_write_etag")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id":      photos.ID,
		"item_ids":            []string{fileA.ID},
		"operation":           "move",
		"expected_write_etag": map[string]string{fileA.ID: `W/"weak"`},
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_if_match")

	badKeyHeaders := apiclient.SameOriginHeaders(f.TI)
	badKeyHeaders["Idempotency-Key"] = "not-a-uuid"
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": photos.ID,
		"item_ids":       []string{fileA.ID},
		"operation":      "move",
	}, f.AliceCookie, badKeyHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_idempotency_key")

	// Folder entry in expected_write_etag returns 412 version_conflict without moving anything.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id":      photos.ID,
		"item_ids":            []string{subFolder.ID, fileA.ID},
		"operation":           "move",
		"expected_write_etag": map[string]string{subFolder.ID: liveA.WriteETag},
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	// 2. Stale expected_write_etag on ONE item in a multi-item batch fails the ENTIRE move with 412
	// without moving ANY item, and does not poison Idempotency-Key.
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "b.txt"), []byte("beta v2 external"))
	moveKey := uuid.NewString()
	moveHeaders := apiclient.SameOriginHeaders(f.TI)
	moveHeaders["Idempotency-Key"] = moveKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": photos.ID,
		"item_ids":       []string{subFolder.ID, fileA.ID, fileB.ID},
		"operation":      "move",
		"expected_write_etag": map[string]string{
			fileA.ID: liveA.WriteETag,
			fileB.ID: liveB.WriteETag, // stale!
		},
	}, f.AliceCookie, moveHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	freshB := getDriveItem(t, f.TI, f.AliceCookie, fileB.ID)
	conflict := decodeConflictProblem(t, raw)
	if conflict["item_id"] != fileB.ID || conflict["etag"] != freshB.WriteETag || res.Header.Get("ETag") != freshB.WriteETag {
		t.Fatalf("unexpected bulk move 412 conflict: body=%v header=%q want=%q", conflict, res.Header.Get("ETag"), freshB.WriteETag)
	}
	// Verify ZERO items moved.
	filesItems := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items
	driveItemNamed(t, filesItems, "Sub")
	driveItemNamed(t, filesItems, "a.txt")
	driveItemNamed(t, filesItems, "b.txt")
	if got := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+photos.ID).Items; len(got) != 0 {
		t.Fatalf("stale bulk move mutated destination: %+v", got)
	}

	// 3. Retrying with fresh expected_write_etag (reusing moveKey) moves all items cleanly.
	moveBody := map[string]any{
		"destination_id": photos.ID,
		"item_ids":       []string{subFolder.ID, fileA.ID, fileB.ID},
		"operation":      "move",
		"expected_write_etag": map[string]string{
			fileA.ID: liveA.WriteETag,
			fileB.ID: freshB.WriteETag,
		},
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", moveBody, f.AliceCookie, moveHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	moved := apiclient.Decode[drive.TransferResult](t, raw)
	if len(moved.Items) != 3 || moved.Items[1].WriteETag == "" || moved.Items[1].WriteETag == liveA.WriteETag {
		t.Fatalf("unexpected moved transfer result: %+v", moved)
	}

	// 4. Replaying identical Idempotency-Key returns the exact saved 200 OK (even though items moved and ETags changed!).
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", moveBody, f.AliceCookie, moveHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	replayed := apiclient.Decode[drive.TransferResult](t, raw)
	if len(replayed.Items) != len(moved.Items) || replayed.Items[1].WriteETag != moved.Items[1].WriteETag {
		t.Fatalf("replayed move mismatch: got %+v, want %+v", replayed, moved)
	}

	// 5. Reusing moveKey with different destination OR different expected_write_etag returns 422 idempotency_key_reused.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": music.ID,
		"item_ids":       []string{subFolder.ID, fileA.ID, fileB.ID},
		"operation":      "move",
		"expected_write_etag": map[string]string{
			fileA.ID: liveA.WriteETag,
			fileB.ID: freshB.WriteETag,
		},
	}, f.AliceCookie, moveHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 6. Copy also enforces expected_write_etag and replays cleanly on Idempotency-Key without creating duplicate copies.
	copyKey := uuid.NewString()
	copyHeaders := apiclient.SameOriginHeaders(f.TI)
	copyHeaders["Idempotency-Key"] = copyKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id":      music.ID,
		"item_ids":            []string{fileA.ID},
		"operation":           "copy",
		"expected_write_etag": map[string]string{fileA.ID: liveA.WriteETag}, // stale (old path)
	}, f.AliceCookie, copyHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	copyBody := map[string]any{
		"destination_id":      music.ID,
		"item_ids":            []string{fileA.ID},
		"operation":           "copy",
		"expected_write_etag": map[string]string{fileA.ID: moved.Items[1].WriteETag},
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", copyBody, f.AliceCookie, copyHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	copied := apiclient.Decode[drive.TransferResult](t, raw)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", copyBody, f.AliceCookie, copyHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	copiedReplay := apiclient.Decode[drive.TransferResult](t, raw)
	if len(copied.Items) != 1 || len(copiedReplay.Items) != 1 || copiedReplay.Items[0].ID != copied.Items[0].ID {
		t.Fatalf("copy replay mismatch: first=%+v replay=%+v", copied, copiedReplay)
	}
}

func TestDriveTransferPreconditionsAndIdempotencyS3(t *testing.T) {
	t.Parallel()
	const bucket = "transfer-precond-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	baseTime := time.Date(2026, 4, 11, 12, 0, 0, 0, time.UTC)
	s3.Put(bucket, "ws/Files/a.txt", []byte("s3 alpha v1"), baseTime)
	s3.Put(bucket, "ws/Files/b.txt", []byte("s3 beta v1"), baseTime)
	s3.Put(bucket, "ws/Archive/", nil, baseTime)

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	rootItems := listDrive(t, f.TI, f.AliceCookie, "").Items
	files := driveItemNamed(t, rootItems, "Files")
	archive := driveItemNamed(t, rootItems, "Archive")
	fileA := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "a.txt")
	fileB := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "b.txt")
	liveA := getDriveItem(t, f.TI, f.AliceCookie, fileA.ID)
	liveB := getDriveItem(t, f.TI, f.AliceCookie, fileB.ID)

	// 1. Stale expected_write_etag on one item returns 412 version_conflict BEFORE enqueuing any S3 job.
	s3.Put(bucket, "ws/Files/b.txt", []byte("s3 beta v2"), baseTime.Add(time.Minute))
	jobsBefore := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID)
	moveKey := uuid.NewString()
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = moveKey
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": archive.ID,
		"item_ids":       []string{fileA.ID, fileB.ID},
		"operation":      "move",
		"expected_write_etag": map[string]string{
			fileA.ID: liveA.WriteETag,
			fileB.ID: liveB.WriteETag,
		},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore {
		t.Fatalf("stale S3 transfer enqueued a job: before=%d after=%d", jobsBefore, got)
	}
	freshB := getDriveItem(t, f.TI, f.AliceCookie, fileB.ID)
	conflict := decodeConflictProblem(t, raw)
	if conflict["item_id"] != fileB.ID || conflict["etag"] != freshB.WriteETag {
		t.Fatalf("unexpected S3 bulk move 412 conflict: %v (want %q)", conflict, freshB.WriteETag)
	}

	// 2. Fresh expected_write_etag + Idempotency-Key enqueues one S3 job (202 + Location + job_id).
	moveBody := map[string]any{
		"destination_id": archive.ID,
		"item_ids":       []string{fileA.ID, fileB.ID},
		"operation":      "move",
		"expected_write_etag": map[string]string{
			fileA.ID: liveA.WriteETag,
			fileB.ID: freshB.WriteETag,
		},
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", moveBody, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	firstLoc := res.Header.Get("Location")
	var firstAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &firstAccepted); err != nil || firstAccepted.JobID == "" || firstLoc != "/api/v1/jobs/"+firstAccepted.JobID {
		t.Fatalf("unexpected S3 move 202: loc=%q body=%s", firstLoc, raw)
	}

	// 3. Retry while active AND after completion replays the exact same 202 + job_id with zero duplicate jobs.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", moveBody, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	if res.Header.Get("Location") != firstLoc {
		t.Fatalf("in-flight S3 move replay Location = %q, want %q", res.Header.Get("Location"), firstLoc)
	}
	waitDriveJobStatus(t, f.TI, f.AliceCookie, firstLoc, "succeeded")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", moveBody, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	var postAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &postAccepted); err != nil || postAccepted.JobID != firstAccepted.JobID || res.Header.Get("Location") != firstLoc {
		t.Fatalf("post-completion S3 move replay mismatch: loc=%q body=%s want=%q", res.Header.Get("Location"), raw, firstAccepted.JobID)
	}
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore+1 {
		t.Fatalf("expected exactly 1 S3 move job, got %d (before=%d)", got, jobsBefore)
	}

	// 4. Mismatched payload with same Idempotency-Key returns 422 idempotency_key_reused without enqueuing a job.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": archive.ID,
		"item_ids":       []string{fileA.ID},
		"operation":      "move",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore+1 {
		t.Fatalf("mismatched S3 move replay enqueued a job: got %d, want %d", got, jobsBefore+1)
	}
}

func TestDriveTrashPreconditionsAndIdempotencyLocal(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")

	folder := driveCreateFolder(t, f, files.ID, "FolderToTrash", nil)
	childFile, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, folder.ID, "nested.txt", strings.NewReader("nested v1"))
	if err != nil {
		t.Fatal(err)
	}
	siblingFile, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "sibling.txt", strings.NewReader("sibling v1"))
	if err != nil {
		t.Fatal(err)
	}
	liveChild := getDriveItem(t, f.TI, f.AliceCookie, childFile.ID)
	liveSibling := getDriveItem(t, f.TI, f.AliceCookie, siblingFile.ID)

	// 1. Validation: unknown key, malformed ETag, malformed Idempotency-Key -> 422.
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids":            []string{siblingFile.ID},
		"expected_write_etag": map[string]string{childFile.ID: liveChild.WriteETag},
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_expected_write_etag")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids":            []string{siblingFile.ID},
		"expected_write_etag": map[string]string{siblingFile.ID: "not-quoted"},
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_if_match")

	badKeyHeaders := apiclient.SameOriginHeaders(f.TI)
	badKeyHeaders["Idempotency-Key"] = "bad-key"
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{siblingFile.ID},
	}, f.AliceCookie, badKeyHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_idempotency_key")

	// Folder entry in expected_write_etag -> 412 version_conflict.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids":            []string{folder.ID},
		"expected_write_etag": map[string]string{folder.ID: liveChild.WriteETag},
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	// 2. Stale expected_write_etag on a selected DESCENDANT file under a selected ancestor folder
	// MUST still fail the whole batch with 412 version_conflict without trashing ANY item,
	// and without poisoning Idempotency-Key.
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "FolderToTrash", "nested.txt"), []byte("nested v2 external"))
	trashKey := uuid.NewString()
	trashHeaders := apiclient.SameOriginHeaders(f.TI)
	trashHeaders["Idempotency-Key"] = trashKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{folder.ID, childFile.ID, siblingFile.ID},
		"expected_write_etag": map[string]string{
			childFile.ID:   liveChild.WriteETag, // stale descendant!
			siblingFile.ID: liveSibling.WriteETag,
		},
	}, f.AliceCookie, trashHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	freshChild := getDriveItem(t, f.TI, f.AliceCookie, childFile.ID)
	conflict := decodeConflictProblem(t, raw)
	if conflict["item_id"] != childFile.ID || conflict["etag"] != freshChild.WriteETag || res.Header.Get("ETag") != freshChild.WriteETag {
		t.Fatalf("unexpected trash 412 conflict: body=%v header=%q want=%q", conflict, res.Header.Get("ETag"), freshChild.WriteETag)
	}
	// Verify nothing was trashed.
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "FolderToTrash")
	driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "sibling.txt")

	// 3. Retrying with fresh expected_write_etag (reusing trashKey) succeeds with 204 No Content.
	trashBody := map[string]any{
		"item_ids": []string{folder.ID, childFile.ID, siblingFile.ID},
		"expected_write_etag": map[string]string{
			childFile.ID:   freshChild.WriteETag,
			siblingFile.ID: liveSibling.WriteETag,
		},
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashBody, f.AliceCookie, trashHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
	if len(raw) != 0 {
		t.Fatalf("expected empty 204 body, got %q", raw)
	}
	if items := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items; len(items) != 0 {
		t.Fatalf("expected Files folder empty after trash: %+v", items)
	}

	// 4. Replaying identical Idempotency-Key returns 204 No Content even though items are now in Trash!
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashBody, f.AliceCookie, trashHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
	if len(raw) != 0 {
		t.Fatalf("expected empty replayed 204 body, got %q", raw)
	}

	// 5. Reusing trashKey with a different payload returns 422 idempotency_key_reused.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{siblingFile.ID},
	}, f.AliceCookie, trashHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")
}

func TestDriveTrashPreconditionsAndIdempotencyS3(t *testing.T) {
	t.Parallel()
	const bucket = "trash-precond-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	baseTime := time.Date(2026, 4, 12, 12, 0, 0, 0, time.UTC)
	s3.Put(bucket, "ws/Files/FolderToTrash/nested.txt", []byte("s3 nested v1"), baseTime)
	s3.Put(bucket, "ws/Files/sibling.txt", []byte("s3 sibling v1"), baseTime)

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "FolderToTrash")
	childFile := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, "nested.txt")
	siblingFile := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "sibling.txt")
	liveChild := getDriveItem(t, f.TI, f.AliceCookie, childFile.ID)
	liveSibling := getDriveItem(t, f.TI, f.AliceCookie, siblingFile.ID)

	// 1. Stale descendant expected_write_etag fails with 412 version_conflict BEFORE enqueuing any S3 job.
	s3.Put(bucket, "ws/Files/FolderToTrash/nested.txt", []byte("s3 nested v2"), baseTime.Add(time.Minute))
	jobsBefore := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID)
	trashKey := uuid.NewString()
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = trashKey
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{folder.ID, childFile.ID, siblingFile.ID},
		"expected_write_etag": map[string]string{
			childFile.ID:   liveChild.WriteETag, // stale!
			siblingFile.ID: liveSibling.WriteETag,
		},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore {
		t.Fatalf("stale S3 trash enqueued a job: before=%d after=%d", jobsBefore, got)
	}
	freshChild := getDriveItem(t, f.TI, f.AliceCookie, childFile.ID)
	conflict := decodeConflictProblem(t, raw)
	if conflict["item_id"] != childFile.ID || conflict["etag"] != freshChild.WriteETag {
		t.Fatalf("unexpected S3 trash 412 conflict: %v (want %q)", conflict, freshChild.WriteETag)
	}

	// 2. Fresh expected_write_etag + Idempotency-Key enqueues one S3 job (202 + Location + job_id).
	trashBody := map[string]any{
		"item_ids": []string{folder.ID, childFile.ID, siblingFile.ID},
		"expected_write_etag": map[string]string{
			childFile.ID:   freshChild.WriteETag,
			siblingFile.ID: liveSibling.WriteETag,
		},
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashBody, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	firstLoc := res.Header.Get("Location")
	var firstAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &firstAccepted); err != nil || firstAccepted.JobID == "" || firstLoc != "/api/v1/jobs/"+firstAccepted.JobID {
		t.Fatalf("unexpected S3 trash 202: loc=%q body=%s", firstLoc, raw)
	}

	// 3. Retry while active AND after completion replays the exact same 202 + Location + job_id with zero duplicate jobs.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashBody, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	if res.Header.Get("Location") != firstLoc {
		t.Fatalf("in-flight S3 trash replay Location = %q, want %q", res.Header.Get("Location"), firstLoc)
	}
	waitDriveJobStatus(t, f.TI, f.AliceCookie, firstLoc, "succeeded")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashBody, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	var postAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &postAccepted); err != nil || postAccepted.JobID != firstAccepted.JobID || res.Header.Get("Location") != firstLoc {
		t.Fatalf("post-completion S3 trash replay mismatch: loc=%q body=%s want=%q", res.Header.Get("Location"), raw, firstAccepted.JobID)
	}
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore+1 {
		t.Fatalf("expected exactly 1 S3 trash job, got %d (before=%d)", got, jobsBefore)
	}

	// 4. Mismatched payload with same Idempotency-Key returns 422 idempotency_key_reused without enqueuing a job.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{siblingFile.ID},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore+1 {
		t.Fatalf("mismatched S3 trash replay enqueued a job: got %d, want %d", got, jobsBefore+1)
	}
}

func TestDriveMutationIdempotencyConcurrencyRestartAndExpiry(t *testing.T) {
	t.Parallel()

	// 1. Concurrent S3 bulk trash retries with the same Idempotency-Key enqueue ONLY ONE S3 job,
	// survive a server restart, and expire after 24 hours.
	const bucket = "idem-s3-restart-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	baseTime := time.Date(2026, 4, 15, 10, 0, 0, 0, time.UTC)
	s3.Put(bucket, "ws/Files/concurrent.txt", []byte("s3 concurrent"), baseTime)

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(baseTime))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	file := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "concurrent.txt")
	live := getDriveItem(t, f.TI, f.AliceCookie, file.ID)

	jobsBefore := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID)
	idemKey := uuid.NewString()
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = idemKey
	trashBody := map[string]any{
		"item_ids":            []string{file.ID},
		"expected_write_etag": map[string]string{file.ID: live.WriteETag},
	}

	type httpResult struct {
		res *http.Response
		raw []byte
	}
	concResults := make([]httpResult, 4)
	var wg sync.WaitGroup
	for i := range concResults {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashBody, f.AliceCookie, headers)
			concResults[idx] = httpResult{res: res, raw: raw}
		}(i)
	}
	wg.Wait()
	jobIDs := make([]string, len(concResults))
	locs := make([]string, len(concResults))
	for i, got := range concResults {
		apiclient.AssertStatus(t, got.res, got.raw, http.StatusAccepted, "")
		var accepted struct {
			JobID string `json:"job_id"`
		}
		if err := json.Unmarshal(got.raw, &accepted); err != nil {
			t.Fatalf("decode 202[%d]: %v (%s)", i, err, got.raw)
		}
		jobIDs[i] = accepted.JobID
		locs[i] = got.res.Header.Get("Location")
	}
	for i := 1; i < len(jobIDs); i++ {
		if jobIDs[i] == "" || jobIDs[i] != jobIDs[0] || locs[i] != locs[0] {
			t.Fatalf("concurrent S3 trash replay[%d] = (%q, %q), want (%q, %q)", i, jobIDs[i], locs[i], jobIDs[0], locs[0])
		}
	}
	waitDriveJobStatus(t, f.TI, f.AliceCookie, locs[0], "succeeded")
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore+1 {
		t.Fatalf("concurrent S3 trash enqueued %d jobs, want 1 (before=%d)", got-jobsBefore, jobsBefore)
	}

	// Restart the server within the 24h TTL: replay STILL returns the same 202 + job_id.
	dataDir := f.TI.DataDir
	now := f.TI.Clock.Now()
	f.TI.Server.Close()
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	ti2 := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithStartTime(now.Add(1*time.Hour)), testutil.WithS3HTTPClient(s3.Client()))
	restartHeaders := apiclient.SameOriginHeaders(ti2)
	restartHeaders["Idempotency-Key"] = idemKey
	res, raw := apiclient.DoJSON(t, ti2, http.MethodPost, driveTrashPath, trashBody, f.AliceCookie, restartHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	var afterRestart struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &afterRestart); err != nil || afterRestart.JobID != jobIDs[0] || res.Header.Get("Location") != locs[0] {
		t.Fatalf("post-restart S3 202 replay mismatch: loc=%q body=%s want=(%q, %q)", res.Header.Get("Location"), raw, locs[0], jobIDs[0])
	}

	// Wait for the restarted instance's background startup scan to finish so
	// the post-expiry trash request reaches the Drive handler instead of
	// racing against 503 drive_indexing.
	driveGetAfterIndex(t, ti2, f.AliceCookie, driveItemsPath)

	// Advance clock past the 24h IdempotencyTTL: key expires, so the item (now trashed) returns 404 not_found.
	ti2.Clock.Advance(24 * time.Hour)
	res, raw = apiclient.DoJSON(t, ti2, http.MethodPost, driveTrashPath, trashBody, f.AliceCookie, restartHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
}

func TestDriveMutationPreconditionsCriticEdgeCases(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	ctx := t.Context()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	folders := listDrive(t, f.TI, f.AliceCookie, "").Items
	files := driveItemNamed(t, folders, "Files")
	photos := driveItemNamed(t, folders, "Photos")
	notes := driveItemNamed(t, folders, "Notes")

	// 1. Partial Local batch failure (drive_partial_mutation) MUST NOT record the Idempotency-Key.
	f1, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "partial-1.txt", strings.NewReader("one"))
	if err != nil {
		t.Fatal(err)
	}
	f2, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "partial-2.txt", strings.NewReader("two"))
	if err != nil {
		t.Fatal(err)
	}
	// Pre-occupy .trash/<f2.ID> so item 1 moves to Trash and item 2 fails mid-batch.
	blockerPath := filepath.Join(root, ".trash", f2.ID)
	apiclient.WriteFixtureFile(t, blockerPath, []byte("blocker"))

	partialKey := uuid.NewString()
	partialHeaders := apiclient.SameOriginHeaders(f.TI)
	partialHeaders["Idempotency-Key"] = partialKey
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{f1.ID, f2.ID},
	}, f.AliceCookie, partialHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusInternalServerError, "drive_partial_mutation")

	// Remove the blocker and retry ONLY f2 with the same partialKey: must succeed (NOT replay a fake 204 or 422 idempotency_key_reused).
	if err := os.Remove(blockerPath); err != nil {
		t.Fatal(err)
	}
	liveF2 := getDriveItem(t, f.TI, f.AliceCookie, f2.ID)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids":            []string{f2.ID},
		"expected_write_etag": map[string]string{f2.ID: liveF2.WriteETag},
	}, f.AliceCookie, partialHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")

	// 2. Rename and Move replay preserve link_updates when incoming Note wikilinks were rewritten.
	subNotes := driveCreateFolder(t, f, notes.ID, "SubNotes", nil)
	targetNote, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, notes.ID, "Target.md", strings.NewReader("# Target\n"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, notes.ID, "Referrer.md", strings.NewReader("See [rel](Target.md)\n")); err != nil {
		t.Fatal(err)
	}
	liveTarget := getDriveItem(t, f.TI, f.AliceCookie, targetNote.ID)

	renameLinkKey := uuid.NewString()
	renameLinkHeaders := apiclient.SameOriginHeaders(f.TI)
	renameLinkHeaders["If-Match"] = liveTarget.WriteETag
	renameLinkHeaders["Idempotency-Key"] = renameLinkKey
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+targetNote.ID, map[string]string{"name": "RenamedTarget.md"}, f.AliceCookie, renameLinkHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	firstRename := apiclient.Decode[drive.RenameResult](t, raw)
	if firstRename.LinkUpdates == nil || firstRename.LinkUpdates.Updated != 1 {
		t.Fatalf("expected rename link_updates.updated=1, got %+v", firstRename.LinkUpdates)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+targetNote.ID, map[string]string{"name": "RenamedTarget.md"}, f.AliceCookie, renameLinkHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	replayRename := apiclient.Decode[drive.RenameResult](t, raw)
	if replayRename.LinkUpdates == nil || replayRename.LinkUpdates.Updated != 1 {
		t.Fatalf("expected replayed rename link_updates.updated=1, got %+v", replayRename.LinkUpdates)
	}

	moveLinkKey := uuid.NewString()
	moveLinkHeaders := apiclient.SameOriginHeaders(f.TI)
	moveLinkHeaders["Idempotency-Key"] = moveLinkKey
	moveLinkBody := map[string]any{
		"destination_id":      subNotes.ID,
		"item_ids":            []string{targetNote.ID},
		"operation":           "move",
		"expected_write_etag": map[string]string{targetNote.ID: firstRename.WriteETag},
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", moveLinkBody, f.AliceCookie, moveLinkHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	firstMove := apiclient.Decode[drive.TransferResult](t, raw)
	if firstMove.LinkUpdates == nil || firstMove.LinkUpdates.Updated != 1 {
		t.Fatalf("expected move link_updates.updated=1, got %+v", firstMove.LinkUpdates)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", moveLinkBody, f.AliceCookie, moveLinkHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	replayMove := apiclient.Decode[drive.TransferResult](t, raw)
	if replayMove.LinkUpdates == nil || replayMove.LinkUpdates.Updated != 1 {
		t.Fatalf("expected replayed move link_updates.updated=1, got %+v", replayMove.LinkUpdates)
	}

	// 3. Trashing a folder plus an already-missing child WITHOUT expected_write_etag still succeeds.
	staleFolder := driveCreateFolder(t, f, files.ID, "StaleFolder", nil)
	staleChild, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, staleFolder.ID, "gone.txt", strings.NewReader("bye"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, "Files", "StaleFolder", "gone.txt")); err != nil {
		t.Fatal(err)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{staleFolder.ID, staleChild.ID},
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")

	// 4. Concurrent Local copy retries with identical Idempotency-Key return 200 with the same copied ID (never 409).
	copySrc, err := f.TI.Instance.Drive().CreateFile(ctx, f.Alice.WorkspaceID, files.ID, "concurrent-copy.txt", strings.NewReader("copy payload"))
	if err != nil {
		t.Fatal(err)
	}
	liveCopySrc := getDriveItem(t, f.TI, f.AliceCookie, copySrc.ID)
	copyKey := uuid.NewString()
	copyHeaders := apiclient.SameOriginHeaders(f.TI)
	copyHeaders["Idempotency-Key"] = copyKey
	copyBody := map[string]any{
		"destination_id":      photos.ID,
		"item_ids":            []string{copySrc.ID},
		"operation":           "copy",
		"expected_write_etag": map[string]string{copySrc.ID: liveCopySrc.WriteETag},
	}
	type httpResult struct {
		res *http.Response
		raw []byte
	}
	copyResults := make([]httpResult, 4)
	var wg sync.WaitGroup
	for i := range copyResults {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r, b := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", copyBody, f.AliceCookie, copyHeaders)
			copyResults[idx] = httpResult{res: r, raw: b}
		}(i)
	}
	wg.Wait()
	var copiedID string
	for i, got := range copyResults {
		apiclient.AssertStatus(t, got.res, got.raw, http.StatusOK, "")
		dec := apiclient.Decode[drive.TransferResult](t, got.raw)
		if len(dec.Items) != 1 || dec.Items[0].ID == "" {
			t.Fatalf("concurrent copy[%d] unexpected items: %+v", i, dec)
		}
		if copiedID == "" {
			copiedID = dec.Items[0].ID
		} else if dec.Items[0].ID != copiedID {
			t.Fatalf("concurrent copy[%d] created duplicate ID %q, want %q", i, dec.Items[0].ID, copiedID)
		}
	}

	// 5. Replay after session logout is rejected with 401 unauthenticated.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/auth/logout", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", copyBody, f.AliceCookie, copyHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusUnauthorized, "unauthenticated")
}

func TestDriveCopyPreconditionsAndIdempotencyS3(t *testing.T) {
	t.Parallel()
	const bucket = "copy-precond-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	baseTime := time.Date(2026, 4, 16, 12, 0, 0, 0, time.UTC)
	s3.Put(bucket, "ws/Files/src.txt", []byte("s3 copy v1"), baseTime)
	s3.Put(bucket, "ws/Archive/", nil, baseTime)

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	rootItems := listDrive(t, f.TI, f.AliceCookie, "").Items
	files := driveItemNamed(t, rootItems, "Files")
	archive := driveItemNamed(t, rootItems, "Archive")
	src := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items, "src.txt")
	liveSrc := getDriveItem(t, f.TI, f.AliceCookie, src.ID)

	// Stale expected_write_etag rejects S3 copy with 412 before enqueuing.
	s3.Put(bucket, "ws/Files/src.txt", []byte("s3 copy v2"), baseTime.Add(time.Minute))
	jobsBefore := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID)
	copyKey := uuid.NewString()
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = copyKey
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id":      archive.ID,
		"item_ids":            []string{src.ID},
		"operation":           "copy",
		"expected_write_etag": map[string]string{src.ID: liveSrc.WriteETag},
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore {
		t.Fatalf("stale S3 copy enqueued a job: before=%d after=%d", jobsBefore, got)
	}

	// Fresh expected_write_etag + Idempotency-Key enqueues 1 job and replays the same 202 + job_id.
	freshSrc := getDriveItem(t, f.TI, f.AliceCookie, src.ID)
	copyBody := map[string]any{
		"destination_id":      archive.ID,
		"item_ids":            []string{src.ID},
		"operation":           "copy",
		"expected_write_etag": map[string]string{src.ID: freshSrc.WriteETag},
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", copyBody, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	firstLoc := res.Header.Get("Location")
	var firstAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &firstAccepted); err != nil || firstAccepted.JobID == "" {
		t.Fatalf("unexpected S3 copy 202: %s", raw)
	}
	waitDriveJobStatus(t, f.TI, f.AliceCookie, firstLoc, "succeeded")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", copyBody, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
	var replayAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(raw, &replayAccepted); err != nil || replayAccepted.JobID != firstAccepted.JobID || res.Header.Get("Location") != firstLoc {
		t.Fatalf("S3 copy replay mismatch: loc=%q body=%s want=(%q, %q)", res.Header.Get("Location"), raw, firstLoc, firstAccepted.JobID)
	}
	if got := countDriveS3Jobs(t, f.TI, f.Alice.WorkspaceID); got != jobsBefore+1 {
		t.Fatalf("expected 1 S3 copy job, got %d (before=%d)", got, jobsBefore)
	}
}
