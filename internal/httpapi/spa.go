package httpapi

import (
	"bytes"
	"html"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
)

const (
	immutableCacheControl = "public, max-age=31536000, immutable"
	iosAppStoreID         = "6850414235"
	mobileAppCustomScheme = "com.tumbleweedlabs.outpost"
)

// SPAHandler serves the embedded static SPA with immutable cache headers on
// hashed /assets/* files and index.html deep-link fallback on non-API/non-DAV
// GET/HEAD routes. Unknown /api/* paths always receive RFC 9457 404 JSON.
//
// When authFn resolves an authenticated Workspace session on a Workspace HTML
// route (excluding /s/*, /setup*, /login*, /oauth/*, and standalone auth
// routes), SPAHandler injects Apple's Smart App Banner <meta> tag into <head>
// and serves personalized HTML with Cache-Control: private, no-store and
// Vary: Cookie (skipping 304/Range caching).
func SPAHandler(distFS fs.FS, authFn func() authctx.Authenticator) http.Handler {
	return HTMLSecurityHeadersMiddleware()(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := path.Clean("/" + r.URL.Path)

		// Never serve SPA HTML for API routes.
		if p == "/api" || strings.HasPrefix(p, "/api/") {
			WriteProblem(w, r, NewProblem(http.StatusNotFound, "not_found", "API endpoint not found"))
			return
		}
		// Never serve SPA HTML for CalDAV/CardDAV routes.
		if p == "/dav" || strings.HasPrefix(p, "/dav/") {
			http.NotFound(w, r)
			return
		}
		// Never serve SPA HTML for MCP or OAuth well-known discovery routes so
		// disabled endpoints and trailing-slash paths like /mcp/ return true 404s.
		if isMCPSPAExcludedPath(p) {
			http.NotFound(w, r)
			return
		}

		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
			return
		}

		rel := strings.TrimPrefix(p, "/")

		// Hashed asset routes under /assets/ get immutable long-cache headers and
		// return 404 (never index.html) if an asset is missing.
		if strings.HasPrefix(p, "/assets/") {
			if !serveStaticFile(w, r, distFS, rel, immutableCacheControl) {
				http.NotFound(w, r)
			}
			return
		}

		// Serve an exact static file if present (e.g. favicon, manifest).
		if rel != "" && rel != "index.html" {
			if serveStaticFile(w, r, distFS, rel, "no-cache") {
				return
			}
		}

		// Deep-link fallback to index.html, injecting iOS Smart App Banner only on
		// authenticated Workspace HTML loads.
		if !isSmartAppBannerExcludedPath(p) && authFn != nil {
			if authenticator := authFn(); authenticator != nil {
				w.Header().Add("Vary", "Cookie")
				if isAuthenticatedWorkspaceRequest(r, authenticator) {
					if servePersonalizedIndexHTML(w, r, distFS, p) {
						return
					}
					http.NotFound(w, r)
					return
				}
			}
		}

		if !serveStaticFile(w, r, distFS, "index.html", "no-cache") {
			http.NotFound(w, r)
		}
	}))
}

func isSmartAppBannerExcludedPath(cleanPath string) bool {
	return matchPathPrefix(cleanPath, "/s") ||
		matchPathPrefix(cleanPath, "/setup") ||
		matchPathPrefix(cleanPath, "/login") ||
		matchPathPrefix(cleanPath, "/oauth") ||
		matchPathPrefix(cleanPath, "/forgot-password") ||
		matchPathPrefix(cleanPath, "/register") ||
		matchPathPrefix(cleanPath, "/invite") ||
		matchPathPrefix(cleanPath, "/reset")
}

func matchPathPrefix(cleanPath, prefix string) bool {
	return cleanPath == prefix || strings.HasPrefix(cleanPath, prefix+"/")
}

func isAuthenticatedWorkspaceRequest(r *http.Request, authenticator authctx.Authenticator) bool {
	if r == nil || authenticator == nil {
		return false
	}
	principal, err := authenticator.Authenticate(r.Context(), r)
	if err != nil || principal == nil || principal.WorkspaceID == "" {
		return false
	}
	return principal.AuthKind != authctx.AuthKindMCP
}

func requestOriginForHandoff(r *http.Request) (string, bool) {
	if r == nil {
		return "", false
	}
	info := ClientInfoFromContext(r.Context())
	scheme := info.Scheme
	host := info.Host
	if scheme == "" {
		if r.TLS != nil {
			scheme = "https"
		} else {
			scheme = "http"
		}
	}
	if host == "" {
		host = r.Host
	}
	if host == "" || strings.ContainsAny(host, " \t\r\n/\\@") {
		return "", false
	}
	return normalizeOriginFromParts(scheme, host)
}

func encodeQueryComponent(s string) string {
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}

func buildSmartAppBannerMetaTag(origin, cleanPath, rawQuery string) string {
	targetPath := cleanPath
	if targetPath == "" || targetPath == "/index.html" {
		targetPath = "/"
	}
	if rawQuery != "" {
		targetPath += "?" + rawQuery
	}
	appArg := mobileAppCustomScheme + "://open?instance=" + encodeQueryComponent(origin) + "&path=" + encodeQueryComponent(targetPath)
	content := "app-id=" + iosAppStoreID + ", app-argument=" + appArg
	return `<meta name="apple-itunes-app" content="` + html.EscapeString(content) + `">`
}

func injectHeadMetaTag(htmlDoc []byte, metaTag string) []byte {
	lower := bytes.ToLower(htmlDoc)
	if idx := bytes.Index(lower, []byte("</head>")); idx >= 0 {
		out := make([]byte, 0, len(htmlDoc)+len(metaTag))
		out = append(out, htmlDoc[:idx]...)
		out = append(out, metaTag...)
		out = append(out, htmlDoc[idx:]...)
		return out
	}
	if idx := bytes.Index(lower, []byte("<head>")); idx >= 0 {
		insertAt := idx + len("<head>")
		out := make([]byte, 0, len(htmlDoc)+len(metaTag))
		out = append(out, htmlDoc[:insertAt]...)
		out = append(out, metaTag...)
		out = append(out, htmlDoc[insertAt:]...)
		return out
	}
	return htmlDoc
}

func servePersonalizedIndexHTML(w http.ResponseWriter, r *http.Request, fsys fs.FS, cleanPath string) bool {
	if fsys == nil {
		return false
	}
	f, err := fsys.Open("index.html")
	if err != nil {
		return false
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || info.IsDir() {
		return false
	}

	body, err := io.ReadAll(f)
	if err != nil {
		return false
	}

	if origin, ok := requestOriginForHandoff(r); ok {
		metaTag := buildSmartAppBannerMetaTag(origin, cleanPath, r.URL.RawQuery)
		body = injectHeadMetaTag(body, metaTag)
	}

	// Personalized HTML must never be shared by intermediaries or served via
	// 304/Range from the unpersonalized static file timestamps.
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
	return true
}

func isMCPSPAExcludedPath(cleanPath string) bool {
	return cleanPath == "/mcp" || strings.HasPrefix(cleanPath, "/mcp/") ||
		cleanPath == "/.well-known/oauth-protected-resource" ||
		strings.HasPrefix(cleanPath, "/.well-known/oauth-protected-resource/") ||
		cleanPath == "/.well-known/oauth-authorization-server" ||
		strings.HasPrefix(cleanPath, "/.well-known/oauth-authorization-server/")
}

func serveStaticFile(w http.ResponseWriter, r *http.Request, fsys fs.FS, name, cacheControl string) bool {
	if fsys == nil {
		return false
	}
	f, err := fsys.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || info.IsDir() {
		return false
	}

	if cacheControl != "" {
		w.Header().Set("Cache-Control", cacheControl)
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if ct := mime.TypeByExtension(path.Ext(name)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}

	if rs, ok := f.(io.ReadSeeker); ok {
		http.ServeContent(w, r, info.Name(), info.ModTime(), rs)
		return true
	}

	data, err := io.ReadAll(f)
	if err != nil {
		return false
	}
	modTime := info.ModTime()
	if modTime.IsZero() {
		modTime = time.Time{}
	}
	http.ServeContent(w, r, info.Name(), modTime, bytes.NewReader(data))
	return true
}
