package httpapi

import (
	"context"
	"errors"
	"fmt"
	"html"
	"io/fs"
	"net/http"
	"path"
	"reflect"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/shares"
)

const (
	publicSharesBasePath     = "/api/v1/public/shares/{token}"
	publicShareDownloadPath  = publicSharesBasePath + "/download"
	publicShareUnlockPath    = publicSharesBasePath + "/unlock"
	publicShareUnlockCookie  = "outpost_share_unlock"
	publicSharesTag          = "Public Shares"
	publicShareCacheControl  = "private, no-store"
	publicShareReferrer      = "no-referrer"
	publicShareRobots        = "noindex, nofollow"
	publicUnavailableMessage = "This link is no longer available"
)

type PublicShareInput struct {
	Token  string `path:"token" doc:"Opaque 128-bit Share Link token."`
	Unlock string `cookie:"outpost_share_unlock" required:"false" doc:"Unlock cookie for a password-protected Share Link."`
}

type publicShareOutput struct {
	CacheControl        string `header:"Cache-Control"`
	ReferrerPolicy      string `header:"Referrer-Policy"`
	XRobotsTag          string `header:"X-Robots-Tag"`
	XContentTypeOptions string `header:"X-Content-Type-Options"`
	Body                shares.PublicShare
}

type unlockShareInput struct {
	Token string `path:"token" doc:"Opaque 128-bit Share Link token."`
	Body  struct {
		Password string `json:"password" writeOnly:"true" doc:"Password set by the Share Link owner."`
	}
}

type unlockShareOutput struct {
	Cookie string `header:"Set-Cookie"`
}

func registerPublicShares(root chi.Router, api huma.API, deps Dependencies) {
	httpsAPI := newHTTPSEnforcedGroup(api, deps.Config)
	httpsRoot := root.With(RequireHTTPSMiddleware(deps.Config))

	// Public JSON metadata endpoint under /api/v1/public/shares/{token}.
	getOp := huma.Operation{
		OperationID: "getPublicShare",
		Method:      http.MethodGet,
		Path:        publicSharesBasePath,
		Summary:     "Read public Share Link metadata",
		Description: "Resolves an opaque Share Link token against live storage without an account. Password-protected links require an unlock cookie. Invalid, expired, revoked, trashed, missing, suspended-owner, or paused links all return the same generic 404 response.",
		Tags:        []string{publicSharesTag},
		Security:    []map[string][]string{},
		Errors:      []int{http.StatusUnauthorized, http.StatusNotFound, http.StatusTooManyRequests, http.StatusInternalServerError},
	}
	huma.Register(httpsAPI, getOp, func(ctx context.Context, input *PublicShareInput) (*publicShareOutput, error) {
		svc := resolveSharesService(deps)
		if svc == nil {
			return nil, publicUnavailableProblem(ctx)
		}
		resolved, err := svc.ResolvePublic(ctx, input.Token, ClientInfoFromContext(ctx).IP, input.Unlock)
		if err != nil {
			return nil, mapPublicShareProblem(ctx, deps, err)
		}
		svc.RecordView(resolved.ShareID)
		return &publicShareOutput{
			CacheControl:        publicShareCacheControl,
			ReferrerPolicy:      publicShareReferrer,
			XRobotsTag:          publicShareRobots,
			XContentTypeOptions: "nosniff",
			Body:                resolved.Share,
		}, nil
	})

	huma.Register(httpsAPI, huma.Operation{
		OperationID:   "unlockPublicShare",
		Method:        http.MethodPost,
		Path:          publicShareUnlockPath,
		Summary:       "Unlock a password-protected Share Link",
		Description:   "Verifies the password and sets a short-lived, path-scoped HttpOnly cookie. Send a same-origin Origin or Sec-Fetch-Site header.",
		Tags:          []string{publicSharesTag},
		Security:      []map[string][]string{},
		DefaultStatus: http.StatusNoContent,
		Errors:        []int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusTooManyRequests, http.StatusInternalServerError},
		MaxBodyBytes:  16 * 1024,
		Middlewares: huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
			r, w := humachi.Unwrap(hc)
			setPublicSharePrivacyHeaders(w)
			if p := verifyCookieCSRF(r, deps.Config); p != nil {
				WriteProblem(w, r, p)
				return
			}
			next(hc)
		}},
	}, func(ctx context.Context, input *unlockShareInput) (*unlockShareOutput, error) {
		svc := resolveSharesService(deps)
		if svc == nil {
			return nil, publicUnavailableProblem(ctx)
		}
		client := ClientInfoFromContext(ctx)
		grant, err := svc.UnlockPublic(ctx, input.Token, client.IP, input.Body.Password)
		if err != nil {
			return nil, mapPublicShareProblem(ctx, deps, err)
		}
		var cfg *config.Config
		if deps.Config != nil {
			cfg = deps.Config()
		}
		cookie := http.Cookie{
			Name: publicShareUnlockCookie, Value: grant,
			Path:     strings.Replace(publicSharesBasePath, "{token}", input.Token, 1),
			HttpOnly: true, Secure: auth.UseSecureCookiesContext(ctx, cfg), SameSite: http.SameSiteLaxMode,
			MaxAge: int(shares.UnlockLifetime.Seconds()),
		}
		return &unlockShareOutput{Cookie: cookie.String()}, nil
	})

	// Raw chi streaming download endpoint with Range passthrough and attachment isolation.
	downloadHandler := func(w http.ResponseWriter, r *http.Request) {
		setPublicSharePrivacyHeaders(w)
		svc := resolveSharesService(deps)
		if svc == nil {
			writePublicShareProblem(w, r, publicUnavailableProblem(r.Context()))
			return
		}
		resolved, content, err := svc.OpenPublicDownload(r.Context(), chi.URLParam(r, "token"), ClientInfoFromContext(r.Context()).IP, publicUnlockCookie(r), r.URL.Query().Get("path"), r.Method == http.MethodHead)
		if errors.Is(err, context.Canceled) {
			return
		}
		if err != nil {
			writePublicShareProblem(w, r, mapPublicShareProblem(r.Context(), deps, err))
			return
		}
		defer content.Reader.Close()
		setAttachmentHeaders(w, content.Name, "application/octet-stream")
		status := serveByteContent(w, r, content)
		if r.Method == http.MethodGet && (status == http.StatusOK || status == http.StatusPartialContent) {
			svc.RecordDownload(resolved.ShareID)
		}
	}
	httpsRoot.Get(publicShareDownloadPath, downloadHandler)
	httpsRoot.Head(publicShareDownloadPath, downloadHandler)
	documentPublicShareDownload(api)
	registerPublicSharePreview(httpsRoot, httpsAPI, deps)
	registerPublicShareFolders(httpsRoot, httpsAPI, deps)

	// Standalone /s/<token> shell entry with conservative server-side text unfurls.
	sharePageHandler := func(w http.ResponseWriter, r *http.Request) {
		servePublicSharePage(w, r, deps, chi.URLParam(r, "token"))
	}
	shareUnavailableHandler := func(w http.ResponseWriter, r *http.Request) {
		servePublicSharePage(w, r, deps, "")
	}
	sharePages := root.With(HTMLSecurityHeadersMiddleware())
	sharePages.Get("/s/{token}", sharePageHandler)
	sharePages.Head("/s/{token}", sharePageHandler)
	sharePages.Get("/s", shareUnavailableHandler)
	sharePages.Head("/s", shareUnavailableHandler)
	sharePages.Get("/s/", shareUnavailableHandler)
	sharePages.Head("/s/", shareUnavailableHandler)
	sharePages.Get("/s/*", shareUnavailableHandler)
	sharePages.Head("/s/*", shareUnavailableHandler)
}

func publicUnlockCookie(r *http.Request) string {
	if cookie, err := r.Cookie(publicShareUnlockCookie); err == nil {
		return cookie.Value
	}
	return ""
}

func resolveSharesService(deps Dependencies) *shares.Service {
	if deps.Shares == nil {
		return nil
	}
	return deps.Shares()
}

func setPublicSharePrivacyHeaders(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Referrer-Policy", publicShareReferrer)
	h.Set("X-Robots-Tag", publicShareRobots)
	h.Set("Cache-Control", publicShareCacheControl)
	h.Set("X-Content-Type-Options", "nosniff")
}

func publicUnavailableProblem(ctx context.Context) *Problem {
	p := NewProblem(http.StatusNotFound, "share_unavailable", publicUnavailableMessage).
		WithHeader("Referrer-Policy", publicShareReferrer).
		WithHeader("X-Robots-Tag", publicShareRobots).
		WithHeader("Cache-Control", publicShareCacheControl).
		WithHeader("X-Content-Type-Options", "nosniff")
	p.RequestID = logging.RequestIDFromContext(ctx)
	return p
}

func mapPublicShareProblem(ctx context.Context, deps Dependencies, err error) *Problem {
	return mapSharesError(ctx, deps, err).
		WithHeader("Referrer-Policy", publicShareReferrer).
		WithHeader("X-Robots-Tag", publicShareRobots).
		WithHeader("Cache-Control", publicShareCacheControl).
		WithHeader("X-Content-Type-Options", "nosniff")
}

func writePublicShareProblem(w http.ResponseWriter, r *http.Request, p *Problem) {
	setPublicSharePrivacyHeaders(w)
	if r.Method == http.MethodHead {
		for k, vals := range p.Headers {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(p.Status)
		return
	}
	WriteProblem(w, r, p)
}

type shareUnfurlMeta struct {
	Title       string
	OGTitle     string
	Description string
	Heading     string
	BodyText    string
}

func servePublicSharePage(w http.ResponseWriter, r *http.Request, deps Dependencies, token string) {
	setPublicSharePrivacyHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")

	var cfg *config.Config
	if deps.Config != nil {
		cfg = deps.Config()
	}
	if !EvaluateHTTPSPolicy(r, cfg).Allowed {
		body := renderShareHTTPSRefusalShell(deps.StaticFS)
		w.WriteHeader(http.StatusForbidden)
		if r.Method == http.MethodHead {
			return
		}
		_, _ = w.Write(body)
		return
	}

	instanceName := "Outpost"
	if cfg != nil && strings.TrimSpace(cfg.InstanceName) != "" {
		instanceName = cfg.InstanceName
	}

	status := http.StatusNotFound
	meta := unavailableUnfurl(instanceName)

	svc := resolveSharesService(deps)
	if svc != nil {
		resolved, err := svc.ResolvePublicPage(r.Context(), token, ClientInfoFromContext(r.Context()).IP)
		var rlErr *shares.RateLimitedError
		switch {
		case errors.As(err, &rlErr):
			sec := max(1, int(rlErr.RetryAfter.Seconds()))
			w.Header().Set("Retry-After", strconv.Itoa(sec))
			status = http.StatusTooManyRequests
			meta = shareUnfurlMeta{
				Title:       "Too many requests · " + instanceName,
				OGTitle:     "Too many requests",
				Description: "Please try again shortly.",
				Heading:     "Too many requests",
				BodyText:    "Please wait a moment and try again.",
			}
		case err == nil:
			status = http.StatusOK
			if resolved.PasswordProtected {
				meta = shareUnfurlMeta{
					Title:       "Shared via " + resolved.Share.InstanceName,
					OGTitle:     "Shared via " + resolved.Share.InstanceName,
					Description: "Protected link · Shared via " + resolved.Share.InstanceName,
					Heading:     "Shared via " + resolved.Share.InstanceName,
					BodyText:    "This link is password protected.",
				}
			} else {
				desc := "Folder · Shared via " + resolved.Share.InstanceName
				if resolved.Share.Kind == "file" {
					desc = fmt.Sprintf("%s · %s · Shared via %s",
						describeFileType(resolved.Share.Name, resolved.Share.ContentType),
						formatHumanBytes(resolved.Share.SizeBytes), resolved.Share.InstanceName)
				}
				meta = shareUnfurlMeta{
					Title:       fmt.Sprintf("%s · Shared via %s", resolved.Share.Name, resolved.Share.InstanceName),
					OGTitle:     resolved.Share.Name,
					Description: desc,
					Heading:     resolved.Share.Name,
					BodyText:    desc,
				}
			}
		}
	}

	body := renderSharePageHTML(deps.StaticFS, meta)
	w.WriteHeader(status)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(body)
}

func unavailableUnfurl(instanceName string) shareUnfurlMeta {
	return shareUnfurlMeta{
		Title:       publicUnavailableMessage + " · " + instanceName,
		OGTitle:     "Link unavailable",
		Description: publicUnavailableMessage + ".",
		Heading:     publicUnavailableMessage,
		BodyText:    "This Share Link may have expired, been revoked, or been removed.",
	}
}

func renderShareHTTPSRefusalShell(staticFS fs.FS) []byte {
	const privacyTags = `<meta name="referrer" content="no-referrer">` + "\n    " +
		`<meta name="robots" content="noindex, nofollow">`
	if staticFS != nil {
		if raw, err := fs.ReadFile(staticFS, "index.html"); err == nil && len(raw) > 0 {
			doc := string(raw)
			doc = strings.Replace(doc, `<meta name="referrer" content="same-origin">`, "", 1)
			doc = strings.Replace(doc, `<meta name="referrer" content="same-origin" />`, "", 1)
			if strings.Contains(doc, `<title>Outpost</title>`) {
				doc = strings.Replace(doc, `<title>Outpost</title>`, privacyTags+"\n    <title>Outpost</title>", 1)
			} else if idx := strings.Index(strings.ToLower(doc), "</head>"); idx >= 0 {
				doc = doc[:idx] + privacyTags + "\n" + doc[idx:]
			}
			return []byte(doc)
		}
	}
	return []byte(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    ` + privacyTags + `
    <title>Outpost</title>
  </head>
  <body>
    <main>
      <h1>HTTPS is required</h1>
      <p>Open this link over HTTPS to continue.</p>
    </main>
  </body>
</html>
`)
}

func renderSharePageHTML(staticFS fs.FS, meta shareUnfurlMeta) []byte {
	tags := buildUnfurlHeadTags(meta)
	if staticFS != nil {
		if raw, err := fs.ReadFile(staticFS, "index.html"); err == nil && len(raw) > 0 {
			doc := string(raw)
			doc = strings.Replace(doc, `<meta name="referrer" content="same-origin">`, "", 1)
			doc = strings.Replace(doc, `<meta name="referrer" content="same-origin" />`, "", 1)
			if strings.Contains(doc, `<title>Outpost</title>`) {
				doc = strings.Replace(doc, `<title>Outpost</title>`, tags, 1)
			} else if idx := strings.Index(strings.ToLower(doc), "</head>"); idx >= 0 {
				doc = doc[:idx] + tags + "\n" + doc[idx:]
			}
			return []byte(doc)
		}
	}
	return []byte(fmt.Sprintf(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    %s
  </head>
  <body>
    <main>
      <h1>%s</h1>
      <p>%s</p>
    </main>
  </body>
</html>
`, tags, html.EscapeString(meta.Heading), html.EscapeString(meta.BodyText)))
}

func buildUnfurlHeadTags(meta shareUnfurlMeta) string {
	escTitle := html.EscapeString(meta.Title)
	escOGTitle := html.EscapeString(meta.OGTitle)
	escDesc := html.EscapeString(meta.Description)
	return strings.Join([]string{
		`<meta name="referrer" content="no-referrer">`,
		`<title>` + escTitle + `</title>`,
		`<meta name="robots" content="noindex, nofollow">`,
		`<meta name="description" content="` + escDesc + `">`,
		`<meta property="og:type" content="website">`,
		`<meta property="og:title" content="` + escOGTitle + `">`,
		`<meta property="og:description" content="` + escDesc + `">`,
		`<meta name="twitter:card" content="summary">`,
	}, "\n    ")
}

func describeFileType(name, contentType string) string {
	ext := strings.ToLower(path.Ext(name))
	switch ext {
	case ".pdf":
		return "PDF document"
	case ".md", ".markdown":
		return "Markdown file"
	case ".txt":
		return "Text file"
	case ".csv":
		return "CSV file"
	case ".tsv":
		return "TSV file"
	case ".json":
		return "JSON file"
	case ".zip", ".tar", ".gz", ".7z":
		return "Archive"
	}
	switch {
	case strings.HasPrefix(contentType, "image/"):
		return "Image"
	case strings.HasPrefix(contentType, "audio/"):
		return "Audio"
	case strings.HasPrefix(contentType, "video/"):
		return "Video"
	case strings.HasPrefix(contentType, "text/"):
		return "Text file"
	default:
		return "File"
	}
}

func formatHumanBytes(n int64) string {
	if n < 0 {
		n = 0
	}
	if n < 1000 {
		return fmt.Sprintf("%d B", n)
	}
	units := []string{"KB", "MB", "GB", "TB"}
	val := float64(n)
	idx := -1
	for val >= 1000 && idx < len(units)-1 {
		val /= 1000
		idx++
	}
	return fmt.Sprintf("%.1f %s", val, units[idx])
}

func documentPublicShareDownload(api huma.API) {
	oas := api.OpenAPI()
	problem := oas.Components.Schemas.Schema(reflect.TypeFor[Problem](), true, "Problem")
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	stringType := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringType}
	}
	headers := map[string]*huma.Header{
		"Accept-Ranges":           header("Bytes."),
		"Cache-Control":           header("private, no-store."),
		"Content-Disposition":     header("Attachment filename."),
		"Content-Length":          {Description: "Size of the response in bytes.", Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
		"Content-Security-Policy": header("default-src 'none'; sandbox."),
		"ETag":                    header("Strong validator for the live file version."),
		"Referrer-Policy":         header("no-referrer."),
		"X-Content-Type-Options":  header("nosniff."),
		"X-Robots-Tag":            header("noindex, nofollow."),
	}
	tokenParam := &huma.Param{Name: "token", In: "path", Required: true, Schema: stringType, Description: "Opaque 128-bit Share Link token."}
	unlockParam := &huma.Param{Name: publicShareUnlockCookie, In: "cookie", Schema: stringType, Description: "Unlock cookie for a password-protected Share Link."}
	ifNoneMatch := &huma.Param{Name: "If-None-Match", In: "header", Description: "Return 304 if the file ETag matches.", Schema: stringType}
	ifMatch := &huma.Param{Name: "If-Match", In: "header", Description: "Return 412 if the file ETag has changed.", Schema: stringType}

	addOp := func(id, method, summary string, params []*huma.Param, ok *huma.Response, errCodes ...int) *huma.Operation {
		op := &huma.Operation{
			OperationID: id,
			Method:      method,
			Path:        publicShareDownloadPath,
			Summary:     summary,
			Tags:        []string{publicSharesTag},
			Security:    []map[string][]string{},
			Parameters:  params,
			Responses:   map[string]*huma.Response{"200": ok},
		}
		for _, status := range errCodes {
			resp := &huma.Response{Description: http.StatusText(status)}
			if method != http.MethodHead {
				resp.Content = map[string]*huma.MediaType{ProblemContentType: {Schema: problem}}
			}
			op.Responses[strconv.Itoa(status)] = resp
		}
		oas.AddOperation(op)
		return op
	}

	getOp := addOp("downloadPublicShare", http.MethodGet, "Download a publicly shared file",
		[]*huma.Param{
			tokenParam, unlockParam, publicShareRelativeFileParam(),
			{Name: "Range", In: "header", Description: "Optional byte ranges.", Schema: stringType},
			{Name: "If-Range", In: "header", Description: "Resume a range if this strong ETag still matches.", Schema: stringType},
			ifNoneMatch, ifMatch,
		},
		&huma.Response{
			Description: "Shared file bytes as an isolated attachment.",
			Headers:     headers,
			Content:     map[string]*huma.MediaType{"application/octet-stream": binary},
		},
		http.StatusUnauthorized, http.StatusNotFound, http.StatusPreconditionFailed, http.StatusRequestedRangeNotSatisfiable, http.StatusTooManyRequests, http.StatusInternalServerError,
	)
	getOp.Responses["206"] = &huma.Response{
		Description: "Partial file content.",
		Headers:     headers,
		Content:     map[string]*huma.MediaType{"application/octet-stream": binary, "multipart/byteranges": binary},
	}
	getOp.Responses["304"] = &huma.Response{
		Description: "The file still matches the supplied ETag.",
		Headers:     map[string]*huma.Header{"ETag": headers["ETag"]},
	}

	headOp := addOp("headPublicShareDownload", http.MethodHead, "Inspect public Share Link download headers",
		[]*huma.Param{tokenParam, unlockParam, publicShareRelativeFileParam(), ifNoneMatch, ifMatch},
		&huma.Response{Description: "Headers for the live shared file.", Headers: headers},
		http.StatusUnauthorized, http.StatusNotFound, http.StatusPreconditionFailed, http.StatusTooManyRequests, http.StatusInternalServerError,
	)
	headOp.Responses["304"] = getOp.Responses["304"]
}
