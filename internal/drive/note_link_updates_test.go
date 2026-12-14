package drive_test

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func TestOutpostNoteRenameUpdatesIncomingLinks(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	notes := defaultNoteFolder(t, f.TI, f.AliceCookie)
	daily := driveCreateFolder(t, f, notes.ID, "Daily", nil)
	target := createNoteHTTP(t, f, map[string]any{
		"name": "2026-11-27.md", "parent_id": daily.ID, "content": "# Focus\n",
	}, nil)
	original, err := os.ReadFile(filepath.Join("..", "..", "testdata", "obsidian", "01-lf-frontmatter-ofm.md"))
	if err != nil {
		t.Fatal(err)
	}
	suffix := "\r\n[Go][daily] [Again][daily]\r\n\r\n[daily]: <Daily/2026-11-27.md#Focus> \"Title\"\r\n" +
		"`[[Daily/2026-11-27]]` %% [[Daily/2026-11-27]] %%\r\n"
	source := createNoteHTTP(t, f, map[string]any{"name": "Source.md", "content": string(original) + suffix}, nil)

	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = target.ETag
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+target.ID, map[string]string{
		"name": "Friday Plan.md",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	result := apiclient.Decode[rewriteResponse](t, raw)
	if result.LinkUpdates.Updated != 3 || result.LinkUpdates.Skipped != 0 {
		t.Fatalf("expected three updated occurrences, got %s", raw)
	}
	want := strings.Replace(string(original), "[[Daily/2026-11-27#", "[[Friday Plan#", 1) +
		strings.Replace(suffix, "Daily/2026-11-27.md#Focus", "Daily/Friday%20Plan.md#Focus", 1)
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, source.ID).Content; got != want {
		t.Fatalf("rewritten bytes differ:\ngot  %q\nwant %q", got, want)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+target.ID+"/related", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if got := apiclient.Decode[drive.RelatedNoteLinks](t, raw).Backlinks; len(got) != 3 {
		t.Fatalf("rewritten links did not resolve to the same Note: %+v", got)
	}
}

type rewriteResponse struct {
	LinkUpdates drive.LinkUpdateSummary `json:"link_updates"`
}

func TestOutpostAttachmentMoveUpdatesLinksUnlessOptedOut(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	notes := defaultNoteFolder(t, f.TI, f.AliceCookie)
	attachments := driveCreateFolder(t, f, notes.ID, "attachments", nil)
	archive := driveCreateFolder(t, f, "", "Image Archive", nil)
	image := successfulUpload(t, f, attachments.ID, "diagram.png", []byte("image"), nil)
	fixture, err := os.ReadFile(filepath.Join("..", "..", "testdata", "obsidian", "01-lf-frontmatter-ofm.md"))
	if err != nil {
		t.Fatal(err)
	}
	original := string(fixture) + "\r\n![Keep alt](<attachments/diagram.png#crop> \"Keep title\")"
	source := createNoteHTTP(t, f, map[string]any{"name": "Source.md", "content": original}, nil)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"item_ids": []string{image.ID}, "operation": "move", "destination_id": archive.ID,
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if got := apiclient.Decode[rewriteResponse](t, raw).LinkUpdates; got.Updated != 2 || got.Skipped != 0 {
		t.Fatalf("move summary = %+v", got)
	}
	want := strings.NewReplacer("![[attachments/diagram.png|", "![[diagram.png|",
		"<attachments/diagram.png#", "<../Image%20Archive/diagram.png#").Replace(original)
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, source.ID).Content; got != want {
		t.Fatalf("move bytes differ:\ngot  %q\nwant %q", got, want)
	}

	const prefsPath = "/api/v1/me/preferences"
	getAutoUpdate := func(cookie *http.Cookie) bool {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, prefsPath, nil, cookie, nil)
		apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
		return apiclient.Decode[settings.Preferences](t, raw).NotesAutoUpdateLinks
	}
	if !getAutoUpdate(f.AliceCookie) {
		t.Fatal("automatic updates should default to on")
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, prefsPath, map[string]bool{"notes_auto_update_links": false}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if getAutoUpdate(f.AliceCookie) || !getAutoUpdate(f.BobCookie) {
		t.Fatal("opt-out should apply only to the current User")
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+image.ID, map[string]string{"name": "renamed.png"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if result := apiclient.Decode[rewriteResponse](t, raw); result.LinkUpdates.Updated != 0 {
		t.Fatalf("opted-out rename reported updates: %s", raw)
	}
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, source.ID).Content; got != want {
		t.Fatalf("opted-out rename modified source: %q", got)
	}
}

func TestS3IncomingLinkUpdatesUseConditionalWrite(t *testing.T) {
	t.Parallel()
	const bucket = "note-link-updates"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/", nil, time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	headers := apiclient.SameOriginHeaders(f.TI)
	asset := successfulUpload(t, f, vault.ID, "Old.png", []byte("image"), nil)
	makeSource := func(name string) drive.NoteDocument {
		t.Helper()
		return createNoteHTTP(t, f, map[string]any{
			"name": name, "parent_id": vault.ID, "content": "\uFEFF# Heading\r\n![[Old.png|120]]\r\n![Alt](Old.png?query#Fragment)",
		}, nil)
	}
	source := makeSource("Changes.md")
	stable := makeSource("Stable.md")
	external := []byte("External edit won.\r\n![[Old.png]]")
	s3.BeforeWrite(http.MethodPut, "ws/"+source.Path, func() { s3.Put(bucket, "ws/"+source.Path, external, time.Time{}) })
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+asset.ID, map[string]string{"name": "New (image).png"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusAccepted, "")
	job := awaitS3Job(t, f, resp.Header.Get("Location"), "succeeded")
	progress := apiclient.Decode[rewriteResponse](t, job.Progress)
	if progress.LinkUpdates.Updated != 2 || progress.LinkUpdates.Skipped != 2 {
		t.Fatalf("expected two updates and two skips, got %s", job.Progress)
	}
	if got, _ := s3.Object(bucket, "ws/"+source.Path); string(got) != string(external) {
		t.Fatalf("S3 write overwrote the concurrent edit: %q", got)
	}
	want := "\uFEFF# Heading\r\n![[New (image).png|120]]\r\n![Alt](New%20%28image%29.png?query#Fragment)"
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, stable.ID).Content; got != want {
		t.Fatalf("S3 link rewrite bytes = %q, want %q", got, want)
	}
}

func TestS3AttachmentRenameRewritesExternallyEditedNote(t *testing.T) {
	t.Parallel()
	const bucket = "note-external-edit"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/", nil, time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", time.Time{})
	notes := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	headers := apiclient.SameOriginHeaders(f.TI)
	asset := successfulUpload(t, f, notes.ID, "Old.png", []byte("image"), nil)
	source := createNoteHTTP(t, f, map[string]any{
		"name": "Source.md", "parent_id": notes.ID, "content": "Before the external edit.",
	}, nil)
	const external = "\uFEFF# External edit\r\n![[Old.png|120]]\r\n![Alt](Old.png?query#Fragment)"
	s3.Put(bucket, "ws/"+source.Path, []byte(external), time.Time{})
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, source.ID).Content; got != external {
		t.Fatalf("opened Note = %q, want %q", got, external)
	}
	unreadable := createNoteHTTP(t, f, map[string]any{
		"name": "Changing.md", "parent_id": notes.ID, "content": "![[Old.png]]",
	}, nil)
	s3.Put(bucket, "ws/"+unreadable.Path, []byte("Observed edit. ![[Old.png]]"), time.Time{})
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, unreadable.ID).Content; got != "Observed edit. ![[Old.png]]" {
		t.Fatalf("opened changing Note = %q", got)
	}
	const newer = "Another external edit. ![[Old.png]]"
	s3.Put(bucket, "ws/"+unreadable.Path, []byte(newer), time.Time{})
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+asset.ID, map[string]string{"name": "New.png"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusAccepted, "")
	job := awaitS3Job(t, f, resp.Header.Get("Location"), "succeeded")
	progress := apiclient.Decode[rewriteResponse](t, job.Progress)
	if progress.LinkUpdates.Updated != 2 || progress.LinkUpdates.Skipped != 1 {
		t.Fatalf("expected two updates and one skip, got %s", job.Progress)
	}
	if renamed := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+notes.ID).Items, "New.png"); renamed.ID != asset.ID {
		t.Fatalf("renamed attachment ID = %s, want %s", renamed.ID, asset.ID)
	}
	const want = "\uFEFF# External edit\r\n![[New.png|120]]\r\n![Alt](New.png?query#Fragment)"
	if got, _ := s3.Object(bucket, "ws/"+source.Path); string(got) != want {
		t.Fatalf("S3 link rewrite bytes = %q, want %q", got, want)
	}
	if got, _ := s3.Object(bucket, "ws/"+unreadable.Path); string(got) != newer {
		t.Fatalf("S3 write overwrote the unobserved version: %q", got)
	}
}

func TestIncomingLinkRewritePreservesSharedObsidianCorpus(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	target := createNoteHTTP(t, f, map[string]any{"name": "Rewrite Target.md", "content": "# Heading\n"}, nil)
	dir := filepath.Join("..", "..", "testdata", "obsidian")
	rawManifest, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	manifest := apiclient.Decode[struct {
		Fixtures []struct{ File, LineEnding string }
	}](t, rawManifest)
	var sources []drive.NoteDocument
	var expected []string
	const link = "[[Rewrite Target#Heading|Title]]"
	for _, fixture := range manifest.Fixtures {
		content, err := os.ReadFile(filepath.Join(dir, fixture.File))
		if err != nil {
			t.Fatal(err)
		}
		newline := "\n"
		if fixture.LineEnding == "CRLF" {
			newline = "\r\n"
		}
		// Keep each fixture intact, including its byte-order mark and whether
		// the document ends in a newline.
		body := strings.TrimRight(string(content), "\r\n")
		suffix := string(content[len(body):])
		withLink := body + newline + newline + link + suffix
		sources = append(sources, createNoteHTTP(t, f, map[string]any{"name": fixture.File, "content": withLink}, nil))
		expected = append(expected, body+newline+newline+"[[Destination Ω#Heading|Title]]"+suffix)
	}
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+target.ID, map[string]string{
		"name": "Destination Ω.md",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if result := apiclient.Decode[rewriteResponse](t, raw); result.LinkUpdates.Updated != len(sources) || len(sources) == 0 {
		t.Fatalf("unexpected corpus rewrite summary: %s", raw)
	}
	for i, source := range sources {
		if got := getNoteHTTP(t, f.TI, f.AliceCookie, source.ID).Content; got != expected[i] {
			t.Errorf("%s changed outside its link path: got %q, want %q", source.Name, got, expected[i])
		}
	}
}

func TestS3InlineNoteRenameUpdatesSelfReference(t *testing.T) {
	t.Parallel()
	const bucket = "note-self-reference"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/", nil, time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	headers := apiclient.SameOriginHeaders(f.TI)
	source := createNoteHTTP(t, f, map[string]any{
		"name": "Before.md", "parent_id": vault.ID,
		"content": "# Heading\r\n[[Before#Heading|Explicit]] [[#Heading|Implicit]]",
	}, nil)
	headers["If-Match"] = source.ETag
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, notesBasePath+"/"+source.ID, map[string]string{"name": "After.md"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	result := apiclient.Decode[drive.NoteRenameResult](t, raw)
	want := "# Heading\r\n[[After#Heading|Explicit]] [[#Heading|Implicit]]"
	if result.Content == nil || *result.Content != want || result.LinkUpdates == nil || result.LinkUpdates.Updated != 1 {
		t.Fatalf("rename did not return rewritten content and summary: %s", raw)
	}
	got := getNoteHTTP(t, f.TI, f.AliceCookie, source.ID)
	if got.Content != want || got.ETag != result.ETag || resp.Header.Get("ETag") != result.ETag || got.Path != "Notes/After.md" {
		t.Fatalf("rename did not return the committed Note version: %+v", got)
	}
}

func TestS3PartialMoveUpdatesLinksToPublishedItems(t *testing.T) {
	t.Parallel()
	const bucket = "notes-partial-move"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "ws/Notes/", nil, time.Time{})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	vault := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Notes")
	headers := apiclient.SameOriginHeaders(f.TI)
	dest := driveCreateFolder(t, f, "", "Archive", nil)
	first := successfulUpload(t, f, vault.ID, "First.png", []byte("first"), nil)
	second := successfulUpload(t, f, vault.ID, "Second.png", []byte("second"), nil)
	source := createNoteHTTP(t, f, map[string]any{
		"name": "Source.md", "parent_id": vault.ID, "content": "![First](First.png) and ![Second](Second.png)\r\n",
	}, nil)
	s3.BeforeWrite(http.MethodPut, "ws/Archive/Second.png", func() {
		s3.Put(bucket, "ws/Archive/Second.png", []byte("external destination"), time.Time{})
	})
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"item_ids": []string{first.ID, second.ID}, "operation": "move", "destination_id": dest.ID,
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusAccepted, "")
	location := resp.Header.Get("Location")
	job := awaitS3Job(t, f, location, "failed")
	if progress := apiclient.Decode[rewriteResponse](t, job.Progress); progress.LinkUpdates.Updated != 1 || progress.LinkUpdates.Skipped != 0 {
		t.Fatalf("partial move summary = %s", job.Progress)
	}
	if want := "![First](../Archive/First.png) and ![Second](Second.png)\r\n"; getNoteHTTP(t, f.TI, f.AliceCookie, source.ID).Content != want {
		t.Fatalf("partial move did not preserve the links to both items")
	}

	// The retry uses the same source even though the first rewrite lengthened
	// the link before Second.png, shifting its original byte offsets.
	s3.Delete(bucket, "ws/Archive/Second.png")
	jobID := strings.TrimPrefix(location, "/api/v1/jobs/")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPost, "/api/v1/drive/jobs/"+jobID+"/retry", nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusAccepted, "")
	job = awaitS3Job(t, f, location, "succeeded")
	if progress := apiclient.Decode[rewriteResponse](t, job.Progress); progress.LinkUpdates.Updated != 2 || progress.LinkUpdates.Skipped != 0 {
		t.Fatalf("retried move summary = %s", job.Progress)
	}
	if want := "![First](../Archive/First.png) and ![Second](../Archive/Second.png)\r\n"; getNoteHTTP(t, f.TI, f.AliceCookie, source.ID).Content != want {
		t.Fatalf("retry did not update the second link at its new byte offset")
	}
}

func TestDriveAttachmentRenameKeepsRootedWikilinkForExtensionlessFile(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	vault := defaultNoteFolder(t, f.TI, f.AliceCookie)
	asset := successfulUpload(t, f, vault.ID, "Manual.pdf", []byte("document"), nil)
	source := createNoteHTTP(t, f, map[string]any{
		"name": "Source.md", "content": "[[Manual.pdf|Instructions]]",
	}, nil)
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, driveItemsPath+"/"+asset.ID, map[string]string{
		"name": "Manual",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	if res := apiclient.Decode[rewriteResponse](t, raw); res.LinkUpdates.Updated != 1 {
		t.Fatalf("extensionless rename did not update the link: %s", raw)
	}
	if got := getNoteHTTP(t, f.TI, f.AliceCookie, source.ID).Content; got != "[[/Notes/Manual|Instructions]]" {
		t.Fatalf("extensionless rename rewrote the source to %q", got)
	}
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/"+source.ID+"/wikilink?target="+url.QueryEscape("/Notes/Manual"), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	resolved := apiclient.Decode[drive.WikilinkResolution](t, raw)
	if resolved.Target == nil || resolved.Target.ID != asset.ID {
		t.Fatalf("rooted extensionless wikilink did not resolve to the attachment: %s", raw)
	}
}
