package app_test

import (
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

// Cross-Workspace isolation cases for Drive items, Trash and uploads.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, "/api/v1/drive/jobs/{id}/retry"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				job, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
					WorkspaceID: f.alice.WorkspaceID, Kind: "drive.s3_mutation",
					RunAt: f.ti.Clock.Now().Add(time.Hour),
				})
				if err != nil {
					t.Fatal(err)
				}
				return isolationTarget{id: job.ID}
			},
			allowed: http.StatusConflict, // The fixture Workspace is currently local.
		},
		{http.MethodPost, "/api/v1/drive/jobs/{id}/dismiss"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				job, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
					WorkspaceID: f.alice.WorkspaceID, Kind: "drive.s3_mutation",
					RunAt: f.ti.Clock.Now().Add(time.Hour),
				})
				if err != nil {
					t.Fatal(err)
				}
				return isolationTarget{id: job.ID}
			},
			allowed: http.StatusConflict, // The enqueued job is not in failed state.
		},
		{http.MethodGet, driveItemsPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID}
			},
			queryID: "parent_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveSearchPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID, query: url.Values{"q": {"Files"}}}
			},
			queryID: "folder_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/summary"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPut, driveItemsPath + "/{id}/layout"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{id: folder.ID, payload: map[string]string{"layout": "grid"}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodGet, driveItemsPath + "/{id}/download"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodHead, driveItemsPath + "/{id}/download"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/metadata"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/thumbnail"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: seedPreviewBytes(t, f, "isolation.png", makeTestPNG(t, 20, 10)).ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/preview"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				data := append(makeTestPNG(t, 24, 12), make([]byte, 10_000_001)...)
				return isolationTarget{id: seedPreviewBytes(t, f, "isolation-large.png", data).ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, driveItemsPath + "/{id}/content"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodHead, driveItemsPath + "/{id}/content"}: {
			target:  driveDownloadIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodGet, "/api/v1/drive/downloads"}: {
			target:  driveDownloadIsolationTarget,
			queryID: "item_id",
			allowed: http.StatusOK,
		},
		{http.MethodPatch, driveItemsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Private file.txt", "private")
				live := getDriveItem(t, f.ti, f.aliceCookie, file.ID)
				return isolationTarget{
					id:      file.ID,
					payload: map[string]string{"name": "Renamed file.txt"},
					headers: map[string]string{
						"If-Match":        live.WriteETag,
						"Idempotency-Key": uuid.NewString(),
					},
					assertUnchanged: func(t *testing.T) {
						current := getDriveItem(t, f.ti, f.aliceCookie, file.ID)
						if current.ID != file.ID || current.Name != file.Name {
							t.Fatalf("denied request changed Drive item identity/name: %+v", current)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, driveItemsPath + "/transfer"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Transfer selection.txt", "private")
				live := getDriveItem(t, f.ti, f.aliceCookie, file.ID)
				folder := driveCreateFolder(t, f, "", "Transfer destination", nil)
				return isolationTarget{
					id: file.ID,
					payload: map[string]any{
						"item_ids":            []string{file.ID},
						"destination_id":      folder.ID,
						"operation":           "move",
						"expected_write_etag": map[string]string{file.ID: live.WriteETag},
					},
					headers: map[string]string{
						"Idempotency-Key": uuid.NewString(),
					},
					assertUnchanged: func(t *testing.T) {
						current := getDriveItem(t, f.ti, f.aliceCookie, file.ID)
						if current.ParentID == folder.ID {
							t.Fatalf("denied transfer moved Alice's file: %+v", current)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPut, driveItemsPath + "/stars"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Star selection.txt", "private")
				return isolationTarget{id: file.ID, payload: map[string]any{"item_ids": []string{file.ID}, "starred": true}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPut, driveItemsPath + "/{id}/tags"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Tag single.txt", "private")
				return isolationTarget{
					id:      file.ID,
					payload: map[string]any{"tags": []string{"private-tag"}},
					assertUnchanged: func(t *testing.T) {
						got := getDriveItem(t, f.ti, f.aliceCookie, file.ID)
						if len(got.Tags) != 0 {
							t.Fatalf("denied tag PUT mutated Alice's file tags: %v", got.Tags)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, driveItemsPath + "/tags"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Tag bulk.txt", "private")
				return isolationTarget{
					id:      file.ID,
					payload: map[string]any{"item_ids": []string{file.ID}, "add": []string{"private-bulk-tag"}},
					assertUnchanged: func(t *testing.T) {
						got := getDriveItem(t, f.ti, f.aliceCookie, file.ID)
						if len(got.Tags) != 0 {
							t.Fatalf("denied bulk tag POST mutated Alice's file tags: %v", got.Tags)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, driveTrashPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Trash selection.txt", "private")
				live := getDriveItem(t, f.ti, f.aliceCookie, file.ID)
				return isolationTarget{
					id: file.ID,
					payload: map[string]any{
						"item_ids":            []string{file.ID},
						"expected_write_etag": map[string]string{file.ID: live.WriteETag},
					},
					headers: map[string]string{
						"Idempotency-Key": uuid.NewString(),
					},
					assertUnchanged: func(t *testing.T) {
						got := getDriveItem(t, f.ti, f.aliceCookie, file.ID)
						if got.ID != file.ID {
							t.Fatalf("denied trash removed Alice's file: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, driveTrashPath + "/impact"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Trash impact.txt", "private")
				return isolationTarget{id: file.ID, payload: trashSelection(file.ID)}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, driveTrashPath + "/{id}/restore"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Restore selection.txt", "private")
				trashDriveSelection(t, f, file.ID)
				return isolationTarget{id: file.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, driveTrashPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Purge selection.txt", "private")
				trashDriveSelection(t, f, file.ID)
				return isolationTarget{id: file.ID}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, driveUploadPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
				return isolationTarget{
					id: folder.ID, query: url.Values{"name": {"private-upload.txt"}},
					payload: rawRequestBody{contentType: "application/octet-stream", bytes: []byte("private bytes")},
					assertUnchanged: func(t *testing.T) {
						if items := listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items; len(items) != 0 {
							t.Fatalf("denied uploads changed the private folder: %+v", items)
						}
					},
				}
			},
			queryID: "parent_id",
			allowed: http.StatusCreated,
		},
		{http.MethodHead, tusUploadsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				id := createTUSUploadID(t, f, f.aliceCookie, "", "head-iso.bin", 16, "", "")
				return isolationTarget{
					id:      id,
					headers: map[string]string{"Tus-Resumable": "1.0.0"},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, tusUploadsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				id := createTUSUploadID(t, f, f.aliceCookie, "", "patch-iso.bin", 16, "", "")
				return isolationTarget{
					id:      id,
					payload: rawRequestBody{contentType: "application/offset+octet-stream", bytes: []byte("part")},
					headers: map[string]string{"Tus-Resumable": "1.0.0", "Upload-Offset": "0"},
					assertUnchanged: func(t *testing.T) {
						resp, _ := doJSONReq(t, f.ti, http.MethodHead, tusUploadsPath+"/"+id, nil, f.aliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
						if resp.StatusCode != http.StatusOK || resp.Header.Get("Upload-Offset") != "0" {
							t.Fatalf("denied PATCH modified upload offset: status=%d offset=%q", resp.StatusCode, resp.Header.Get("Upload-Offset"))
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodDelete, tusUploadsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				id := createTUSUploadID(t, f, f.aliceCookie, "", "delete-iso.bin", 16, "", "")
				return isolationTarget{
					id:      id,
					headers: map[string]string{"Tus-Resumable": "1.0.0"},
					assertUnchanged: func(t *testing.T) {
						resp, _ := doJSONReq(t, f.ti, http.MethodHead, tusUploadsPath+"/"+id, nil, f.aliceCookie, map[string]string{"Tus-Resumable": "1.0.0"})
						if resp.StatusCode != http.StatusOK {
							t.Fatalf("denied DELETE removed Alice's upload: status=%d", resp.StatusCode)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
	})
}

func TestDriveRecursiveListingWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)

	aliceRoot := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	bobRoot := f.ti.WorkspaceStoragePath(t, f.bob.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(aliceRoot, "Files", "AliceSecret.txt"), []byte("alice-only"))
	apiclient.WriteFixtureFile(t, filepath.Join(aliceRoot, "Notes", ".obsidian", "alice-vault.json"), []byte(`{"owner":"alice"}`))
	apiclient.WriteFixtureFile(t, filepath.Join(bobRoot, "Notes", "BobOwn.md"), []byte("# Bob"))
	apiclient.WriteFixtureFile(t, filepath.Join(bobRoot, "Notes", ".obsidian", "bob-vault.json"), []byte(`{"owner":"bob"}`))
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}

	aliceFiles := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")

	// Issue least-privilege Outpost Drive tokens (drive:read and drive:read drive:write)
	// plus workspace:read tokens to verify recursive listing works cleanly under all of them.
	aliceDriveRead, _ := issueDriveOAuthTokens(t, f.ti, f.aliceCookie, driveIPv4Redirect, auth.ScopeDriveRead)
	aliceDriveRW, _ := issueDriveOAuthTokens(t, f.ti, f.aliceCookie, driveIPv6Redirect, auth.ScopeDriveRead+" "+auth.ScopeDriveWrite)
	bobDriveRead, _ := issueDriveOAuthTokens(t, f.ti, f.bobCookie, driveIPv4Redirect, auth.ScopeDriveRead)
	status, bobWSRead := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, auth.ScopeRead))
	if status != http.StatusOK || bobWSRead.Access == "" {
		t.Fatalf("Bob workspace:read token exchange = %d", status)
	}

	// Alice paginates recursive listing with limit=1 to obtain a Workspace-scoped cursor.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"?recursive=true&limit=1", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	alicePage1 := decodeIsolation[drive.Listing](t, body)
	if !alicePage1.HasMore || alicePage1.NextCursor == nil {
		t.Fatalf("expected Alice recursive page 1 cursor: %+v", alicePage1)
	}

	// Alice succeeds with session cookie, drive:read Bearer, and drive:read drive:write Bearer,
	// never seeing Bob's files.
	for _, actor := range []struct {
		name    string
		cookie  *http.Cookie
		headers map[string]string
	}{
		{"Alice cookie", f.aliceCookie, nil},
		{"Alice drive:read", nil, driveBearerHeaders(aliceDriveRead.Access)},
		{"Alice drive:read+write", nil, driveBearerHeaders(aliceDriveRW.Access)},
	} {
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"?recursive=true&show_hidden=true&limit=500", nil, actor.cookie, actor.headers)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		if resp.Header.Get("X-Outpost-Latest-Seq") == "" {
			t.Fatalf("%s missing X-Outpost-Latest-Seq", actor.name)
		}
		listing := decodeIsolation[drive.Listing](t, raw)
		if !slices.ContainsFunc(listing.Items, func(i drive.Item) bool { return i.Path == "Files/AliceSecret.txt" }) {
			t.Fatalf("%s missing AliceSecret.txt: %+v", actor.name, listing.Items)
		}
		if !slices.ContainsFunc(listing.Items, func(i drive.Item) bool { return i.Path == "Notes/.obsidian/alice-vault.json" }) {
			t.Fatalf("%s missing alice-vault.json: %+v", actor.name, listing.Items)
		}
		if strings.Contains(string(raw), "BobOwn.md") || strings.Contains(string(raw), "bob-vault.json") {
			t.Fatalf("%s leaked Bob's Drive items: %s", actor.name, raw)
		}
	}

	// Bob and Admin never see Alice's items, cannot replay Alice's recursive cursor (400),
	// and cannot probe Alice's folder ID via recursive=true&parent_id= (422).
	for _, actor := range []struct {
		name    string
		cookie  *http.Cookie
		headers map[string]string
		wantBob bool
	}{
		{"Bob cookie", f.bobCookie, nil, true},
		{"Bob drive:read", nil, driveBearerHeaders(bobDriveRead.Access), true},
		{"Bob workspace:read", nil, bearer(bobWSRead.Access), true},
		{"Admin cookie", f.adminCookie, nil, false},
	} {
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"?recursive=true&show_hidden=true&limit=500", nil, actor.cookie, actor.headers)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		if strings.Contains(string(raw), "AliceSecret.txt") || strings.Contains(string(raw), "alice-vault.json") || strings.Contains(string(raw), aliceFiles.ID) {
			t.Fatalf("%s leaked Alice's Drive items: %s", actor.name, raw)
		}
		if actor.wantBob && !strings.Contains(string(raw), "BobOwn.md") {
			t.Fatalf("%s missing BobOwn.md: %s", actor.name, raw)
		}

		// Cross-workspace cursor replay returns 400 invalid_cursor.
		resp, raw = doJSONReq(t, f.ti, http.MethodGet,
			driveItemsPath+"?recursive=true&limit=1&cursor="+url.QueryEscape(*alicePage1.NextCursor), nil, actor.cookie, actor.headers)
		assertAccountStatus(t, resp, raw, http.StatusBadRequest, "invalid_cursor")

		// Passing Alice's folder ID on recursive=true fails validation with 422 without revealing existence.
		resp, raw = doJSONReq(t, f.ti, http.MethodGet,
			driveItemsPath+"?recursive=true&parent_id="+url.QueryEscape(aliceFiles.ID), nil, actor.cookie, actor.headers)
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_drive_view")
	}
}

func TestDriveMutationPreconditionsAndIdempotencyWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)

	aliceRoot := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	bobRoot := f.ti.WorkspaceStoragePath(t, f.bob.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(aliceRoot, "Files", "alice-doc.txt"), []byte("alice v1"))
	apiclient.WriteFixtureFile(t, filepath.Join(bobRoot, "Notes", "bob-doc.md"), []byte("bob v1"))
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}

	aliceFiles := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	alicePhotos := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Photos")
	aliceDoc := getDriveItem(t, f.ti, f.aliceCookie, driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+aliceFiles.ID).Items, "alice-doc.txt").ID)

	bobNotes := driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "").Items, "Notes")
	bobDestResp, bobDestRaw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "BobDest"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, bobDestResp, bobDestRaw, http.StatusCreated, "")
	bobDest := decodeIsolation[drive.Item](t, bobDestRaw)
	bobDoc := getDriveItem(t, f.ti, f.bobCookie, driveItemNamed(t, listDrive(t, f.ti, f.bobCookie, "?parent_id="+bobNotes.ID).Items, "bob-doc.md").ID)

	// Issue least-privilege outpost-drive OAuth tokens.
	aliceDriveRead, _ := issueDriveOAuthTokens(t, f.ti, f.aliceCookie, driveIPv4Redirect, auth.ScopeDriveRead)
	aliceDriveRW, _ := issueDriveOAuthTokens(t, f.ti, f.aliceCookie, driveIPv6Redirect, auth.ScopeDriveRead+" "+auth.ScopeDriveWrite)

	// 1. Bob probing Alice's file with stale OR live If-Match gets 404 not_found (never 412), leaving Alice's file untouched.
	for _, tag := range []string{aliceDoc.WriteETag, `"stale-probe"`} {
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = tag
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+aliceDoc.ID, map[string]string{"name": "hijacked.txt"}, f.bobCookie, h)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	// 2. Bob passing Alice's ID in item_ids + expected_write_etag gets 404 not_found (never 412).
	resp, body := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id":      bobDest.ID,
		"item_ids":            []string{aliceDoc.ID},
		"operation":           "move",
		"expected_write_etag": map[string]string{aliceDoc.ID: `"stale-probe"`},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids":            []string{aliceDoc.ID},
		"expected_write_etag": map[string]string{aliceDoc.ID: `"stale-probe"`},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 3. Bob passing Bob's own file in item_ids + Alice's ID in expected_write_etag gets 422 without probing Alice's Workspace.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids":            []string{bobDoc.ID},
		"expected_write_etag": map[string]string{aliceDoc.ID: aliceDoc.WriteETag},
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_expected_write_etag")

	// 4. Shared Idempotency-Key UUIDs are strictly Workspace-isolated across rename, transfer, and trash.
	// Also proves least-privilege drive:write OAuth tokens work while drive:read-only tokens are rejected with 403.
	sharedRenameKey := uuid.NewString()
	aliceReadHeaders := driveBearerHeaders(aliceDriveRead.Access)
	aliceReadHeaders["If-Match"] = aliceDoc.WriteETag
	aliceReadHeaders["Idempotency-Key"] = sharedRenameKey
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+aliceDoc.ID, map[string]string{"name": "alice-renamed.txt"}, nil, aliceReadHeaders)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	aliceRWHeaders := driveBearerHeaders(aliceDriveRW.Access)
	aliceRWHeaders["If-Match"] = aliceDoc.WriteETag
	aliceRWHeaders["Idempotency-Key"] = sharedRenameKey
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+aliceDoc.ID, map[string]string{"name": "alice-renamed.txt"}, nil, aliceRWHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceRenamed := decodeIsolation[drive.RenameResult](t, body)

	// Bob uses the EXACT SAME Idempotency-Key UUID to rename Bob's own file without colliding with Alice's key.
	bobRenameHeaders := sameOriginHeaders(f.ti)
	bobRenameHeaders["If-Match"] = bobDoc.WriteETag
	bobRenameHeaders["Idempotency-Key"] = sharedRenameKey
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+bobDoc.ID, map[string]string{"name": "bob-renamed.md"}, f.bobCookie, bobRenameHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobRenamed := decodeIsolation[drive.RenameResult](t, body)
	if bobRenamed.ID != bobDoc.ID || bobRenamed.Name != "bob-renamed.md" {
		t.Fatalf("Bob rename with shared Idempotency-Key leaked or failed: %+v", bobRenamed)
	}

	// Same shared Idempotency-Key isolation for bulk transfer (with drive:write for Alice) and bulk trash.
	sharedTransferKey := uuid.NewString()
	aliceMoveHeaders := driveBearerHeaders(aliceDriveRW.Access)
	aliceMoveHeaders["Idempotency-Key"] = sharedTransferKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id":      alicePhotos.ID,
		"item_ids":            []string{aliceDoc.ID},
		"operation":           "move",
		"expected_write_etag": map[string]string{aliceDoc.ID: aliceRenamed.WriteETag},
	}, nil, aliceMoveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceMoved := decodeIsolation[drive.TransferResult](t, body)

	bobMoveHeaders := sameOriginHeaders(f.ti)
	bobMoveHeaders["Idempotency-Key"] = sharedTransferKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id":      bobDest.ID,
		"item_ids":            []string{bobDoc.ID},
		"operation":           "move",
		"expected_write_etag": map[string]string{bobDoc.ID: bobRenamed.WriteETag},
	}, f.bobCookie, bobMoveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bobMoved := decodeIsolation[drive.TransferResult](t, body)
	if len(bobMoved.Items) != 1 || bobMoved.Items[0].ID != bobDoc.ID {
		t.Fatalf("Bob move with shared Idempotency-Key leaked or failed: %+v", bobMoved)
	}

	sharedTrashKey := uuid.NewString()
	aliceTrashHeaders := driveBearerHeaders(aliceDriveRW.Access)
	aliceTrashHeaders["Idempotency-Key"] = sharedTrashKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids":            []string{aliceDoc.ID},
		"expected_write_etag": map[string]string{aliceDoc.ID: aliceMoved.Items[0].WriteETag},
	}, nil, aliceTrashHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	bobTrashHeaders := sameOriginHeaders(f.ti)
	bobTrashHeaders["Idempotency-Key"] = sharedTrashKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids":            []string{bobDoc.ID},
		"expected_write_etag": map[string]string{bobDoc.ID: bobMoved.Items[0].WriteETag},
	}, f.bobCookie, bobTrashHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
}
