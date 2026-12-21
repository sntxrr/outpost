package app_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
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
				folder := driveCreateFolder(t, f, "", "Private folder", nil)
				return isolationTarget{
					id: folder.ID, payload: map[string]string{"name": "Renamed folder"},
					assertUnchanged: func(t *testing.T) {
						current := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, folder.Name)
						if current.ID != folder.ID {
							t.Fatalf("denied request changed Drive item identity: %+v", current)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, driveItemsPath + "/transfer"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Transfer selection.txt", "private")
				folder := driveCreateFolder(t, f, "", "Transfer destination", nil)
				return isolationTarget{id: file.ID, payload: map[string]any{
					"item_ids": []string{file.ID}, "destination_id": folder.ID, "operation": "move",
				}}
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
				return isolationTarget{id: file.ID, payload: trashSelection(file.ID)}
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
