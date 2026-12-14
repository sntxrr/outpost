package drive_test

import (
	"bufio"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

// A provider like Backblaze B2 answers If-Match and If-None-Match on writes
// with 501 NotImplemented. Outpost must still pass the write check and run
// every Drive write through its locked compare-and-write fallback.
func TestDriveS3WithoutConditionalWrites(t *testing.T) {
	t.Parallel()
	const bucket = "b2-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.RefuseConditionalWrites()
	s3.Put(bucket, "ws/Notes/", nil, time.Time{})
	s3.Put(bucket, "ws/Project/Keep.md", []byte("keep\n"), time.Time{})
	s3.Put(bucket, "ws/Destination/", nil, time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))

	view := attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	if !view.VerifiedWrite || !view.VerifiedDelete || s3.ConditionalRefusals() == 0 {
		t.Fatalf("write check did not grant Write and Delete through the fallback: %+v, %d refusals", view, s3.ConditionalRefusals())
	}
	root := listDrive(t, f.TI, f.AliceCookie, "")
	events := apiclient.OpenWorkspaceStream(t, t.Context(), f.TI, f.AliceCookie, nil, apiclient.LatestWorkspaceChange(t, f.TI, f.Alice.WorkspaceID))
	await := func(res *http.Response, raw []byte) {
		t.Helper()
		apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")
		untilS3JobFinished(t, events, strings.TrimPrefix(res.Header.Get("Location"), "/api/v1/jobs/"))
	}
	headers := apiclient.SameOriginHeaders(f.TI)
	refusals := s3.ConditionalRefusals()

	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders", map[string]string{"name": "Empty"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	if _, ok := s3.Object(bucket, "ws/Empty/"); !ok {
		t.Fatal("folder placeholder was not stored")
	}

	upload := uploadURL("", "draft.md", "")
	res, raw = uploadBytes(t, f.TI, upload, []byte("first"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	first := apiclient.Decode[drive.UploadResult](t, raw)
	res, raw = uploadBytes(t, f.TI, upload, []byte("again"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusConflict, "")

	// An outside edit lands first. The stale version token is still refused.
	s3.Put(bucket, "ws/draft.md", []byte("external edit"), time.Time{})
	res, raw = uploadBytes(t, f.TI, upload, []byte("stale"), f.AliceCookie, map[string]string{"Origin": f.TI.URL, "If-Match": first.ETag})
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if data, _ := s3.Object(bucket, "ws/draft.md"); string(data) != "external edit" {
		t.Fatalf("stale upload replaced %q", data)
	}
	get, _ := apiclient.DoJSON(t, f.TI, http.MethodGet, driveItemsPath+"/"+first.ID+"/content", nil, f.AliceCookie, nil)
	res, raw = uploadBytes(t, f.TI, upload, []byte("edited"), f.AliceCookie, map[string]string{"Origin": f.TI.URL, "If-Match": get.Header.Get("ETag")})
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if data, _ := s3.Object(bucket, "ws/draft.md"); string(data) != "edited" {
		t.Fatalf("fresh edit stored %q", data)
	}

	notes := driveItemNamed(t, root.Items, "Notes")
	note := createNoteHTTP(t, f, map[string]any{"parent_id": notes.ID, "name": "Plan.md", "content": "one"}, nil)
	noteHeaders := apiclient.SameOriginHeaders(f.TI)
	noteHeaders["If-Match"] = note.ETag
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "two"}, f.AliceCookie, noteHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/"+note.ID, map[string]string{"content": "stale"}, f.AliceCookie, noteHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if data, _ := s3.Object(bucket, "ws/Notes/Plan.md"); string(data) != "two" {
		t.Fatalf("stale Note save stored %q", data)
	}

	// Two Outpost uploads race for one new name. Exactly one may publish.
	statuses := make(chan int, 2)
	for _, body := range []string{"left", "right"} {
		go func() {
			res, _ := uploadBytes(t, f.TI, uploadURL("", "race.md", ""), []byte(body), f.AliceCookie, headers)
			statuses <- res.StatusCode
		}()
	}
	got := []int{<-statuses, <-statuses}
	slices.Sort(got)
	if data, _ := s3.Object(bucket, "ws/race.md"); !slices.Equal(got, []int{http.StatusCreated, http.StatusConflict}) ||
		(string(data) != "left" && string(data) != "right") {
		t.Fatalf("concurrent uploads returned %v and stored %q", got, data)
	}

	project := driveItemNamed(t, root.Items, "Project")
	keep := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+project.ID).Items, "Keep.md")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+keep.ID, map[string]string{"name": "Kept.md"}, f.AliceCookie, headers)
	if res.StatusCode == http.StatusAccepted {
		await(res, raw)
	} else {
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	}
	if data, _ := s3.Object(bucket, "ws/Project/Kept.md"); string(data) != "keep\n" {
		t.Fatalf("rename stored %q", data)
	}
	if _, ok := s3.Object(bucket, "ws/Project/Keep.md"); ok {
		t.Fatal("rename left the old key")
	}

	dest := driveItemNamed(t, root.Items, "Destination")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "move", "item_ids": []string{project.ID}, "destination_id": dest.ID,
	}, f.AliceCookie, headers)
	await(res, raw)
	if data, _ := s3.Object(bucket, "ws/Destination/Project/Kept.md"); string(data) != "keep\n" {
		t.Fatalf("move stored %q", data)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"operation": "copy", "item_ids": []string{project.ID}, "destination_id": "",
	}, f.AliceCookie, headers)
	await(res, raw)
	copied := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Project")
	if data, _ := s3.Object(bucket, "ws/Project/Kept.md"); string(data) != "keep\n" || copied.ID == project.ID {
		t.Fatalf("copy stored %q as %s", data, copied.ID)
	}

	const trash = "/api/v1/drive/trash"
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, trash, map[string]any{"item_ids": []string{copied.ID}}, f.AliceCookie, headers)
	await(res, raw)
	if _, ok := s3.Object(bucket, "ws/Project/Kept.md"); ok {
		t.Fatal("Trash left bytes at the original key")
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, trash+"/"+copied.ID+"/restore", nil, f.AliceCookie, headers)
	await(res, raw)
	if data, _ := s3.Object(bucket, "ws/Project/Kept.md"); string(data) != "keep\n" {
		t.Fatalf("restore stored %q", data)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, trash, map[string]any{"item_ids": []string{copied.ID}}, f.AliceCookie, headers)
	await(res, raw)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodDelete, trash+"/"+copied.ID, nil, f.AliceCookie, headers)
	await(res, raw)
	if _, ok := s3.Object(bucket, "ws/.trash/"+copied.ID+"/Kept.md"); ok {
		t.Fatal("permanent delete left bytes in Trash")
	}
	if s3.ConditionalRefusals() != refusals {
		t.Fatalf("Drive writes sent %d conditional requests after the write check chose the fallback", s3.ConditionalRefusals()-refusals)
	}
}

func TestDriveS3WriteCheckFallbackHandlesErrors(t *testing.T) {
	t.Parallel()
	const bucket = "check-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.RefuseConditionalWrites()
	s3.FailWrite(http.MethodPut, "*", http.StatusForbidden)
	f := apiclient.NewSingleUserFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	res, raw := putWorkspaceStorageBody(t, f.TI, f.AdminCookie, adminUserPath+"/"+f.Alice.ID+"/storage", map[string]any{
		"backend": "s3",
		"s3": map[string]any{
			"endpoint": s3.URL(), "region": fakes3.TestRegion, "bucket": bucket, "prefix": "ws",
			"write": true, "delete": true, "path_style": true,
			"access_key_id": fakes3.TestAccessKey, "secret_access_key": fakes3.TestSecretKey,
		},
	})
	apiclient.AssertStatus(t, res, raw, http.StatusBadGateway, "storage_connection_failed")
	if !strings.Contains(string(raw), "Write check failed: the provider denied access (HTTP 403)") {
		t.Fatalf("Admin message = %s", raw)
	}
}

// untilS3JobFinished reads the Workspace event stream until the job settles.
func untilS3JobFinished(t *testing.T, stream *bufio.Scanner, jobID string) {
	t.Helper()
	var event string
	for stream.Scan() {
		if name, ok := strings.CutPrefix(stream.Text(), "event: "); ok {
			event = name
			continue
		}
		data, ok := strings.CutPrefix(stream.Text(), "data: ")
		if !ok || event != "job.updated" {
			continue
		}
		update := apiclient.Decode[sse.JobUpdatedEvent](t, []byte(data))
		if update.JobID != jobID {
			continue
		}
		switch update.Status {
		case "succeeded":
			return
		case "failed", "cancelled":
			t.Fatalf("S3 job %s %s: %v", jobID, update.Status, update.LastError)
		}
		if update.LastError != nil {
			t.Fatalf("S3 job %s interrupted: %s", jobID, *update.LastError)
		}
	}
	t.Fatalf("Workspace stream ended before job %s finished: %v", jobID, stream.Err())
}
