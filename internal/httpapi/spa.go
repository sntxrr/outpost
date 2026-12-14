package httpapi

import (
	"bytes"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"
)

const immutableCacheControl = "public, max-age=31536000, immutable"

// SPAHandler serves the embedded static SPA with immutable cache headers on
// hashed /assets/* files and index.html deep-link fallback on non-API/non-DAV
// GET/HEAD routes. Unknown /api/* paths always receive RFC 9457 404 JSON.
func SPAHandler(distFS fs.FS) http.Handler {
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

		// Deep-link fallback to index.html.
		if !serveStaticFile(w, r, distFS, "index.html", "no-cache") {
			http.NotFound(w, r)
		}
	}))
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
