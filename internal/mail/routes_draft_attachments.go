package mail

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"

	"io"
	"mime"
	"net/http"
	"reflect"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const draftAttachmentPath = draftAttachmentsPath + "/{attachment_id}"

// registerDraftAttachmentRoutes mounts the upload and download of a draft's
// files. Both carry raw bytes, so they are plain handlers documented by hand.
func registerDraftAttachmentRoutes(deps RouteDeps) {
	documentDraftAttachmentRoutes(deps.AuthedAPI)
	if deps.Root == nil || deps.RequireAuth == nil {
		return
	}
	deps.Root.With(deps.RequireAuth).Post(draftAttachmentsPath, func(w http.ResponseWriter, r *http.Request) {
		uploadDraftAttachment(w, r, deps)
	})
	deps.Root.With(deps.RequireAuth).Get(draftAttachmentPath, func(w http.ResponseWriter, r *http.Request) {
		serveDraftAttachment(w, r, deps)
	})
}

func uploadDraftAttachment(w http.ResponseWriter, r *http.Request, deps RouteDeps) {
	ctx := r.Context()
	w.Header().Set("Cache-Control", privateNoStore)
	svc, principal, err := requireMailService(ctx, deps)
	if err != nil {
		writeRawProblem(w, r, err)
		return
	}
	query := r.URL.Query()
	inline := query.Get("inline")
	if inline != "" && inline != "true" && inline != "false" {
		writeRawProblem(w, r, newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", "inline must be true or false"))
		return
	}
	limit := svc.MaxSimpleUploadBytes()
	if r.ContentLength > limit {
		writeRawProblem(w, r, mapComposeError(ctx, deps, ErrAttachmentTooLarge))
		return
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		writeRawProblem(w, r, newProblem(ctx, http.StatusBadRequest, "bad_request", "The upload did not arrive in full."))
		return
	}
	if int64(len(data)) > limit {
		writeRawProblem(w, r, mapComposeError(ctx, deps, ErrAttachmentTooLarge))
		return
	}
	att, err := svc.UploadDraftAttachment(ctx, principal.WorkspaceID, principal.UserID, chi.URLParam(r, "id"), AttachmentUpload{
		Filename: query.Get("name"), ContentType: r.Header.Get("Content-Type"), Inline: inline == "true", Data: data,
	})
	if err != nil {
		writeRawProblem(w, r, mapComposeError(ctx, deps, err))
		return
	}
	body, err := json.Marshal(att)
	if err != nil {
		writeRawProblem(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Location", att.ContentURL)
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write(body)
}

func serveDraftAttachment(w http.ResponseWriter, r *http.Request, deps RouteDeps) {
	ctx := r.Context()
	w.Header().Set("Cache-Control", privateNoStore)
	svc, principal, err := requireMailService(ctx, deps)
	if err != nil {
		writeRawProblem(w, r, err)
		return
	}
	att, err := svc.GetDraftAttachment(ctx, principal.WorkspaceID, chi.URLParam(r, "id"), chi.URLParam(r, "attachment_id"))
	if err != nil {
		writeRawProblem(w, r, mapComposeError(ctx, deps, err))
		return
	}
	sum := sha256.Sum256(att.Data)
	etag := `"` + hex.EncodeToString(sum[:16]) + `"`
	h := w.Header()
	// Only an image a browser shows safely is served as itself, and only
	// inline. Everything else downloads as bytes.
	if sniffed := cleanAttachmentType(http.DetectContentType(att.Data)); composeImageTypes[sniffed] {
		h.Set("Content-Type", sniffed)
		h.Set("Content-Disposition", "inline")
	} else {
		h.Set("Content-Type", "application/octet-stream")
		h.Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": att.Filename}))
	}
	h.Set("ETag", etag)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", inlineImageCSP)
	response := &inlineImageResponse{ResponseWriter: w, request: r, size: len(att.Data), etag: etag}
	http.ServeContent(response, r, "", time.Time{}, bytes.NewReader(att.Data))
}

func documentDraftAttachmentRoutes(api huma.API) {
	if api == nil {
		return
	}
	stringSchema := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringSchema}
	}
	binary := map[string]*huma.MediaType{"application/octet-stream": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}}
	problem := map[string]*huma.MediaType{httpx.ProblemContentType: {Schema: &huma.Schema{Ref: "#/components/schemas/Problem"}}}
	pathParams := []*huma.Param{
		{Name: "id", In: "path", Required: true, Description: "Draft identifier (drf_...).", Schema: stringSchema},
	}
	attachmentSchema := api.OpenAPI().Components.Schemas.Schema(reflect.TypeFor[MailDraftAttachment](), true, "")

	upload := mailOperation("uploadMailDraftAttachment", http.MethodPost, draftAttachmentsPath, "Store a file on a draft")
	upload.Description = "Stores the request body as a file of the draft, named by name. " +
		"It is sent once a draft save lists it in attachments; with inline=true it is an image for the body, sent when body_html shows its content_url. " +
		"Inline images must be PNG, JPEG, GIF or WebP, judged from the bytes. " +
		"One file may be up to the upload limit /me/capabilities reports (413 above it), regular attachments as sent in base64 stay within what the account's mail server accepts, and raw inline images allow up to 2x that limit (422 message_too_large above it). " +
		"Storing a file does not change the draft's ETag."
	upload.Errors = nil
	upload.MaxBodyBytes = 0
	upload.Parameters = append(append([]*huma.Param{}, pathParams...),
		&huma.Param{Name: "name", In: "query", Description: "The file's name.", Schema: &huma.Schema{Type: huma.TypeString, MaxLength: intPtr(1024)}},
		&huma.Param{Name: "inline", In: "query", Description: "true for an image shown in the message body.", Schema: &huma.Schema{Type: huma.TypeBoolean}},
		&huma.Param{Name: "Content-Type", In: "header", Description: "The file's type.", Schema: stringSchema},
	)
	upload.RequestBody = &huma.RequestBody{Required: true, Content: map[string]*huma.MediaType{"*/*": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}}}
	upload.Responses = map[string]*huma.Response{
		"201": {Description: "The stored file.", Headers: map[string]*huma.Header{"Location": header("The file's content_url.")},
			Content: map[string]*huma.MediaType{"application/json": {Schema: attachmentSchema}}},
	}
	for _, status := range []int{400, 401, 403, 404, 413, 422, 500, 503} {
		upload.Responses[strconv.Itoa(status)] = &huma.Response{Description: http.StatusText(status), Content: problem}
	}
	api.OpenAPI().AddOperation(&upload)

	get := mailOperation("getMailDraftAttachment", http.MethodGet, draftAttachmentPath, "Download a file stored on a draft")
	get.Description = "Streams a draft's file. PNG, JPEG, GIF and WebP images are served inline as themselves, so the composer can show them; " +
		"anything else is an application/octet-stream attachment. Supports Range, If-Range, If-Match and If-None-Match."
	get.Errors = nil
	get.MaxBodyBytes = 0
	get.Parameters = append(append([]*huma.Param{}, pathParams...),
		&huma.Param{Name: "attachment_id", In: "path", Required: true, Description: "Attachment identifier (att_...).", Schema: stringSchema},
		&huma.Param{Name: "If-Match", In: "header", Description: "Send the file only if this strong ETag still matches.", Schema: stringSchema},
		&huma.Param{Name: "Range", In: "header", Description: "A byte range of the file.", Schema: stringSchema},
		&huma.Param{Name: "If-Range", In: "header", Description: "Send the range only if this strong ETag still matches.", Schema: stringSchema},
		&huma.Param{Name: "If-None-Match", In: "header", Description: "Return 304 if the file's ETag matches.", Schema: stringSchema},
	)
	fileHeaders := map[string]*huma.Header{
		"Accept-Ranges":                header("bytes."),
		"Cache-Control":                header("Private, no-store."),
		"Content-Disposition":          header("inline for an image, otherwise attachment with the filename."),
		"Content-Length":               {Description: "Size of the response in bytes.", Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
		"Content-Security-Policy":      header("default-src 'none'; sandbox."),
		"Cross-Origin-Resource-Policy": header("same-origin."),
		"ETag":                         header("Strong validator for the file's bytes."),
		"X-Content-Type-Options":       header("nosniff."),
	}
	get.Responses = map[string]*huma.Response{
		"200": {Description: "The file's bytes.", Headers: fileHeaders, Content: binary},
		"206": {Description: "Part of the file's bytes.", Headers: fileHeaders, Content: binary},
		"304": {Description: "The file is unchanged."},
		"412": {Description: "An If-Match precondition failed."},
		"416": {Description: http.StatusText(http.StatusRequestedRangeNotSatisfiable), Content: problem},
	}
	for _, status := range []int{401, 404, 500, 503} {
		get.Responses[strconv.Itoa(status)] = &huma.Response{Description: http.StatusText(status), Content: problem}
	}
	api.OpenAPI().AddOperation(&get)
}
