package httpapi

import (
	"net/http"
	"reflect"
	"strconv"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

func documentDriveDownloads(api huma.API) {
	oas := api.OpenAPI()
	problem := oas.Components.Schemas.Schema(reflect.TypeFor[Problem](), true, "Problem")
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	stringType := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringType}
	}
	zipHeaders := map[string]*huma.Header{
		"Accept-Ranges":          {Description: "ZIP is streamed without range support.", Schema: stringType},
		"Cache-Control":          header("Private, no-store."),
		"Content-Disposition":    header("Attachment filename."),
		"X-Content-Type-Options": header("nosniff."),
	}
	fileHeaders := map[string]*huma.Header{
		"Accept-Ranges":          header("Bytes for a file, none for an archive."),
		"Cache-Control":          header("Private, no-store."),
		"Content-Disposition":    header("Attachment filename."),
		"Content-Length":         {Description: "Size of a file response in bytes. Omitted for streamed ZIPs.", Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
		"ETag":                   header("Strong validator for the live file version. Omitted for ZIPs."),
		"X-Content-Type-Options": header("nosniff."),
		"X-Outpost-Write-ETag":   header("Strong write validator for conditional If-Match replacements on files. Omitted for ZIPs."),
	}

	operation := func(id, method, path, summary string, params []*huma.Param, ok *huma.Response, errors ...int) *huma.Operation {
		op := &huma.Operation{
			OperationID: id, Method: method, Path: path, Summary: summary, Tags: []string{"Drive"},
			Security: authenticatedSecurity, Parameters: params, Responses: map[string]*huma.Response{"200": ok},
		}
		for _, status := range errors {
			response := &huma.Response{Description: http.StatusText(status)}
			if method != http.MethodHead {
				response.Content = map[string]*huma.MediaType{ProblemContentType: {Schema: problem}}
			}
			op.Responses[strconv.Itoa(status)] = response
		}
		oas.AddOperation(op)
		return op
	}
	downloadErrors := []int{401, 403, 404, 413, 422, 500, 503}
	itemParam := &huma.Param{Name: "id", In: "path", Required: true, Schema: stringType}
	checkParam := &huma.Param{
		Name: "check", In: "query", Schema: &huma.Schema{Type: huma.TypeBoolean},
		Description: "Check live availability, selection rules, and archive limits. Returns 204 without starting the download.",
	}
	showHiddenParam := &huma.Param{
		Name: "show_hidden", In: "query", Schema: &huma.Schema{Type: huma.TypeBoolean},
		Description: "Allow downloading an indexed hidden file when hidden files are enabled.",
	}
	checkOK := &huma.Response{Description: "Download check succeeded. No file bytes were sent."}
	ifNoneMatch := &huma.Param{Name: "If-None-Match", In: "header", Description: "Return 304 if the file ETag matches.", Schema: stringType}
	ifMatch := &huma.Param{Name: "If-Match", In: "header", Description: "Return 412 if the file ETag has changed.", Schema: stringType}
	file := operation("downloadDriveItem", http.MethodGet, driveDownloadPath, "Download a file or a folder ZIP",
		[]*huma.Param{itemParam, checkParam, showHiddenParam,
			{Name: "Range", In: "header", Description: "Byte ranges for a file.", Schema: stringType},
			{Name: "If-Range", In: "header", Description: "Resume a range if this strong ETag still matches. Otherwise return the full file.", Schema: stringType},
			ifNoneMatch, ifMatch,
		},
		&huma.Response{
			Description: "File bytes or a bounded ZIP of the named folder’s contents, with paths relative to that folder.",
			Headers:     fileHeaders, Content: map[string]*huma.MediaType{"application/octet-stream": binary, "application/zip": binary},
		}, append(downloadErrors, 412, 416)...)
	file.Responses["204"] = checkOK
	file.Responses["206"] = &huma.Response{
		Description: "Partial file content.",
		Headers: map[string]*huma.Header{
			"Content-Range": header("Returned byte interval for a single range."),
			"Accept-Ranges": fileHeaders["Accept-Ranges"], "Cache-Control": fileHeaders["Cache-Control"],
			"Content-Disposition": fileHeaders["Content-Disposition"], "Content-Length": fileHeaders["Content-Length"],
			"ETag": fileHeaders["ETag"], "X-Content-Type-Options": fileHeaders["X-Content-Type-Options"],
			"X-Outpost-Write-ETag": fileHeaders["X-Outpost-Write-ETag"],
		},
		Content: map[string]*huma.MediaType{"application/octet-stream": binary, "multipart/byteranges": binary},
	}
	file.Responses["304"] = &huma.Response{
		Description: "The file still matches the supplied ETag.",
		Headers: map[string]*huma.Header{
			"ETag":                 fileHeaders["ETag"],
			"X-Outpost-Write-ETag": fileHeaders["X-Outpost-Write-ETag"],
		},
	}
	file.Responses["416"].Headers = map[string]*huma.Header{
		"Content-Range": header("Total size in the form bytes */<size>."),
		"ETag":          fileHeaders["ETag"],
	}
	head := operation("headDriveDownload", http.MethodHead, driveDownloadPath, "Inspect download headers",
		[]*huma.Param{itemParam, showHiddenParam, ifNoneMatch, ifMatch},
		&huma.Response{Description: "Headers for the live file or bounded ZIP. A folder is checked against archive limits. ZIP responses omit ETag and file size.", Headers: fileHeaders},
		append(downloadErrors, 412)...)
	head.Responses["304"] = file.Responses["304"]
	maxSelection, minSelection := drive.MaxArchiveSelection, 1
	selection := operation("downloadDriveSelection", http.MethodGet, driveArchivePath, "Download selected files and folders as a ZIP",
		[]*huma.Param{{
			Name: "item_id", In: "query", Required: true, Style: "form",
			Description: "Repeat for distinct Workspace item IDs. Omit descendants of selected folders. A multi-item selection cannot include every visible top-level item.",
			Schema:      &huma.Schema{Type: huma.TypeArray, Items: stringType, MinItems: &minSelection, MaxItems: &maxSelection},
		}, checkParam},
		&huma.Response{
			Description: "Bounded ZIP of the selection.", Headers: zipHeaders,
			Content: map[string]*huma.MediaType{"application/zip": binary},
		}, downloadErrors...)
	selection.Responses["204"] = checkOK
}
