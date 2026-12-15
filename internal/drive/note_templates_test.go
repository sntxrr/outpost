package drive_test

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func TestNoteTemplateCreateReplayAndInsert(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t, testutil.WithStartTime(time.Date(2026, 11, 1, 9, 30, 0, 0, time.UTC)))
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	existingDaily := filepath.Join(root, "Notes", "2026-11-01.md")
	apiclient.WriteFixtureFile(t, existingDaily, []byte("Keep existing daily note.\r\n"))

	folder := defaultNoteFolder(t, f.TI, f.AliceCookie)
	templates := driveCreateFolder(t, f, folder.ID, "Templates", nil)
	outside := createNoteHTTP(t, f, map[string]any{"name": "Outside.md", "content": "Private template"}, nil)
	const source = "# {{title}}\r\n{{date}} at {{time}}\r\n{{unknown}}\r\n"
	starter := createNoteHTTP(t, f, map[string]any{"parent_id": templates.ID, "name": "Starter.md", "content": source}, nil)
	patchNoteTemplatePreferences(t, f, map[string]string{"notes_templates_folder_id": templates.ID})

	// Legacy Daily Note preference keys remain accepted-and-ignored no-ops over HTTP.
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, "/api/v1/me/preferences", map[string]string{
		"notes_daily_folder_id":   folder.ID,
		"notes_daily_template_id": starter.ID,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if strings.Contains(string(raw), "notes_daily_folder_id") || strings.Contains(string(raw), "notes_daily_template_id") {
		t.Fatalf("preferences response exposed deprecated notes_daily_* keys: %s", raw)
	}

	// The removed Daily Notes endpoint is no longer registered and leaves existing YYYY-MM-DD.md files untouched.
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/today", map[string]string{"time_zone": "America/Los_Angeles"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	if resp.StatusCode != http.StatusNotFound && resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST %s/today: got status %d (%s), want 404 or 405", notesBasePath, resp.StatusCode, raw)
	}
	if got, err := os.ReadFile(existingDaily); err != nil || string(got) != "Keep existing daily note.\r\n" {
		t.Fatalf("existing dated note changed: %q (%v)", got, err)
	}

	payload := map[string]any{"template_id": starter.ID, "time_zone": "America/Los_Angeles"}
	key := map[string]string{"Idempotency-Key": uuid.NewString()}
	created := createNoteHTTP(t, f, payload, key)
	if created.Name != "Untitled.md" || created.Content != "# Untitled\r\n2026-11-01 at 01:30\r\n{{unknown}}\r\n" {
		t.Fatalf("unexpected initial content: %+v", created)
	}
	second := createNoteHTTP(t, f, payload, nil)
	if second.Name != "Untitled 2.md" || !strings.HasPrefix(second.Content, "# Untitled 2\r\n") {
		t.Fatalf("template did not use the final title: %+v", second)
	}
	body := map[string]string{"template_id": starter.ID, "time_zone": "Asia/Kathmandu"}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+second.ID+"/template", body, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if got := apiclient.Decode[map[string]string](t, raw)["content"]; got != "# Untitled 2\r\n2026-11-01 at 15:15\r\n{{unknown}}\r\n" {
		t.Fatalf("unexpected insertion: %q", got)
	}
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, second.ID).Content; got != second.Content {
		t.Fatalf("render request changed the stored note: %q", got)
	}
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, starter.ID).Content; got != source {
		t.Fatalf("template bytes changed: %q", got)
	}
	body["template_id"] = outside.ID
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+second.ID+"/template", body, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	other := f
	other.AliceCookie = f.BobCookie
	bobNote := createNoteHTTP(t, other, map[string]any{"name": "Bob Target.md"}, nil)
	patchNoteTemplatePreferences(t, other, map[string]string{"notes_templates_folder_id": templates.ID})
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, payload, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+bobNote.ID+"/template", payload, f.BobCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusNotFound, "note_template_not_found")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+second.ID+"/template", map[string]string{"template_id": starter.ID, "time_zone": "Local"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_time_zone")

	patchNoteTemplatePreferences(t, f, map[string]string{"notes_templates_folder_id": ""})
	if replay := createNoteHTTP(t, f, payload, key); replay.ID != created.ID || replay.Content != created.Content {
		t.Fatalf("idempotent replay changed after the template folder was cleared: %+v", replay)
	}
}

func TestS3NoteTemplatesAndConditionalCreate(t *testing.T) {
	t.Parallel()
	const bucket = "note-templates-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/Templates/Starter.md", []byte("# {{title}}\r\n{{date}} {{time}}\r\n"), time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(time.Date(2026, 3, 8, 8, 30, 0, 0, time.UTC)))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	templates := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+vault.ID).Items, "Templates")
	starter := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+templates.ID).Items, "Starter.md")
	patchNoteTemplatePreferences(t, f, map[string]string{
		"notes_templates_folder_id": templates.ID,
	})

	// Create a Note from a template and verify conditional create rejects filename collisions.
	created := createNoteHTTP(t, f, map[string]any{"name": "Project.md", "template_id": starter.ID}, nil)
	if created.Content != "# Project\r\n2026-03-08 08:30\r\n" {
		t.Fatalf("unexpected S3 template expansion: %+v", created)
	}
	other := createNoteHTTP(t, f, map[string]any{"name": "Other.md", "content": "Separate note.\r\n"}, nil)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath,
		map[string]string{"name": "Project.md", "template_id": starter.ID}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath,
		map[string]string{"name": "Project.md", "content": "Must not overwrite."}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+other.ID,
		map[string]string{"name": "Project.md"}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusConflict, "already_exists")
	if data, _ := s3.Object(bucket, "ws/Notes/Project.md"); string(data) != created.Content {
		t.Fatalf("a filename collision changed the original object: %q", data)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/"+other.ID+"/template",
		map[string]string{"template_id": starter.ID}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := apiclient.Decode[map[string]string](t, body)["content"]; got != "# Other\r\n2026-03-08 08:30\r\n" {
		t.Fatalf("unexpected S3 template insertion: %q", got)
	}

	// A provider that stops accepting writes rejects new templated Notes while serving reads.
	s3.FailWrite(http.MethodPut, "*", http.StatusForbidden)
	f.TI.Clock.Advance(2 * time.Hour)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/rescan", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusAccepted, "")
	eventuallyDrive(t, "S3 capabilities change to read-only", func() bool {
		resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/me/capabilities", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
		return apiclient.Decode[struct {
			Drive struct {
				ReadOnly bool `json:"read_only"`
			}
		}](t, body).Drive.ReadOnly
	})
	if existing := getNoteHTTP(t, f.TI, f.AliceCookie, created.ID); existing.Content != created.Content {
		t.Fatalf("read-only S3 failed to read existing Note: %+v", existing)
	}
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath,
		map[string]string{"name": "Blocked.md", "template_id": starter.ID}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusForbidden, "storage_read_only")
	if _, found := s3.Object(bucket, "ws/Notes/Blocked.md"); found {
		t.Fatal("Note create wrote to a read-only Storage Backend")
	}
}
