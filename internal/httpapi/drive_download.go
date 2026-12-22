package httpapi

import (
	"context"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	driveDownloadPath = driveItemsPath + "/{id}/download"
	driveArchivePath  = "/api/v1/drive/downloads"
	privateDownload   = "private, no-store"
)

func registerDriveDownloads(root chi.Router, api huma.API, deps Dependencies) {
	authed := root.With(RequireAuthMiddleware(deps.Authenticator, deps.Config))
	authed.Get(driveDownloadPath, func(w http.ResponseWriter, r *http.Request) {
		downloadDriveItem(w, r, deps)
	})
	authed.Head(driveDownloadPath, func(w http.ResponseWriter, r *http.Request) {
		downloadDriveItem(w, r, deps)
	})
	authed.Get(driveArchivePath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", privateDownload)
		svc, principal, err := driveRequest(r.Context(), deps)
		if err != nil {
			writeDownloadProblem(w, r, deps, err)
			return
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil {
			writeDownloadProblem(w, r, deps, drive.ErrInvalidSelection)
			return
		}
		downloadDriveArchive(w, r, deps, svc, principal.WorkspaceID, query["item_id"], "Drive selection.zip", false)
	})
	documentDriveDownloads(api)
}

func downloadDriveItem(w http.ResponseWriter, r *http.Request, deps Dependencies) {
	w.Header().Set("Cache-Control", privateDownload)
	svc, principal, err := driveRequest(r.Context(), deps)
	if err != nil {
		writeDownloadProblem(w, r, deps, err)
		return
	}
	showHidden := r.URL.Query().Get("show_hidden") == "true"
	item, err := svc.GetBrowsable(r.Context(), principal.WorkspaceID, chi.URLParam(r, "id"), showHidden)
	if err != nil {
		writeDownloadProblem(w, r, deps, err)
		return
	}
	if item.Kind == "folder" {
		if showHidden && item.Hidden {
			writeDownloadProblem(w, r, deps, drive.ErrNotFound)
			return
		}
		downloadDriveArchive(w, r, deps, svc, principal.WorkspaceID, []string{item.ID}, item.Name+".zip", true)
		return
	}
	content, err := svc.OpenBrowsableContent(r.Context(), principal.WorkspaceID, item.ID, showHidden)
	if err != nil {
		writeDownloadProblem(w, r, deps, err)
		return
	}
	defer content.Reader.Close()
	if downloadCheck(r) {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	setAttachmentHeaders(w, content.Name, "application/octet-stream")
	if content.WriteETag != "" {
		w.Header().Set("X-Outpost-Write-ETag", content.WriteETag)
	}
	serveByteContent(w, r, content)
}

func downloadDriveArchive(w http.ResponseWriter, r *http.Request, deps Dependencies, svc *drive.Service, workspaceID string, ids []string, name string, folderContents bool) {
	archive, err := svc.PrepareArchive(r.Context(), workspaceID, ids, deps.Config(), folderContents)
	if err != nil {
		writeDownloadProblem(w, r, deps, err)
		return
	}
	defer archive.Close()
	if downloadCheck(r) {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	setAttachmentHeaders(w, name, "application/zip")
	w.Header().Set("Accept-Ranges", "none")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	if err := archive.Write(r.Context(), w); err != nil {
		if deps.Logger != nil && r.Context().Err() == nil {
			logging.FromContext(r.Context(), deps.Logger).WarnContext(r.Context(), "Drive ZIP stream interrupted", "error", err)
		}
		// A finalized success response would leave a corrupt ZIP in the
		// browser's downloads. Abort the transfer once headers are committed.
		panic(http.ErrAbortHandler)
	}
}

func downloadCheck(r *http.Request) bool {
	return r.Method == http.MethodGet && r.URL.Query().Get("check") == "true"
}

func setAttachmentHeaders(w http.ResponseWriter, name, contentType string) {
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || strings.ContainsRune(`/\:*?"<>|`, r) {
			return '_'
		}
		return r
	}, name)
	name = strings.Trim(name, ". ")
	if name == "" {
		name = "download"
	}
	fallback := strings.Map(func(r rune) rune {
		if r > unicode.MaxASCII || r == '%' {
			return '_'
		}
		return r
	}, name)
	disposition := mime.FormatMediaType("attachment", map[string]string{"filename": fallback})
	if name != fallback {
		disposition += "; filename*=UTF-8''" + strings.ReplaceAll(url.QueryEscape(name), "+", "%20")
	}
	w.Header().Set("Content-Disposition", disposition)
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
}

// serveByteContent leaves disposition, content type, and cache policy to the
// caller. Only the current strong ETag can authorize a resumed range.
func serveByteContent(w http.ResponseWriter, r *http.Request, content *drive.Content) int {
	w.Header().Set("ETag", content.ETag)
	if r.Method == http.MethodHead && r.Header.Get("Range") != "" {
		r = r.Clone(r.Context())
		r.Header.Del("Range")
	}
	if r.Method == http.MethodGet {
		if rangeHeader := r.Header.Get("Range"); rangeHeader != "" {
			ifRange := strings.TrimSpace(r.Header.Get("If-Range"))
			if ifRange == "" || ifRange == content.ETag {
				if hinter, ok := content.Reader.(interface{ SetRangeHint(int64, int64) }); ok {
					if start, end, ok := drive.ParseSingleByteRange(rangeHeader, content.Size); ok {
						hinter.SetRangeHint(start, end)
					}
				}
			}
		}
	}
	response := &byteContentResponse{
		ResponseWriter: w, request: r, content: content, cache: w.Header().Get("Cache-Control"),
	}
	http.ServeContent(response, r, content.Name, time.Time{}, content.Reader)
	return response.status
}

type byteContentResponse struct {
	http.ResponseWriter
	request *http.Request
	content *drive.Content
	cache   string
	status  int
}

func (w *byteContentResponse) WriteHeader(status int) {
	w.status = status
	if status < 400 {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	header := w.Header()
	header.Del("Content-Disposition")
	header.Del("X-Outpost-Write-ETag")
	header.Set("Cache-Control", w.cache)
	var problem *Problem
	switch status {
	case http.StatusRequestedRangeNotSatisfiable:
		header.Set("ETag", w.content.ETag)
		header.Set("Accept-Ranges", "bytes")
		header.Set("Content-Range", fmt.Sprintf("bytes */%d", w.content.Size))
		problem = NewProblem(status, "range_not_satisfiable", "The requested byte range is unavailable")
	case http.StatusPreconditionFailed:
		problem = NewProblem(status, "version_conflict", "The file has a newer version")
	default:
		problem = NewProblem(status, "internal_error", "Could not stream the file")
	}
	WriteProblem(w.ResponseWriter, w.request, problem)
}

func (w *byteContentResponse) Write(data []byte) (int, error) {
	if w.status >= 400 {
		// ServeContent writes a plain-text error body after WriteHeader.
		return len(data), nil
	}
	return w.ResponseWriter.Write(data)
}

func writeDownloadProblem(w http.ResponseWriter, r *http.Request, deps Dependencies, err error) {
	var problem *Problem
	var archiveName *drive.ArchiveNameError
	switch {
	case errors.Is(err, drive.ErrWorkspaceRootExport):
		problem = NewProblem(http.StatusUnprocessableEntity, "workspace_root_export", "The entire Workspace cannot be downloaded as one ZIP. Choose a folder or a smaller selection.")
	case errors.Is(err, drive.ErrArchiveLimit):
		problem = NewProblem(http.StatusRequestEntityTooLarge, "archive_limit_exceeded", "The ZIP exceeds the file, folder, or byte limit. Download a smaller selection.")
	case errors.As(err, &archiveName):
		detail := fmt.Sprintf("Rename %q to a shorter or cross-platform name, or download the item separately.", archiveName.Path)
		if errors.Is(archiveName, drive.ErrNameTaken) {
			detail = fmt.Sprintf("The ZIP has conflicting names at %q. Rename the item, or download it separately.", archiveName.Path)
		}
		problem = NewProblem(http.StatusUnprocessableEntity, "invalid_archive_name", detail)
	case errors.Is(err, context.Canceled):
		return
	case !errors.As(err, &problem):
		_ = errors.As(mapDriveError(r.Context(), deps, err), &problem)
	}
	WriteProblem(w, r, problem)
}
