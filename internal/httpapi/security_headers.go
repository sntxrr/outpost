package httpapi

import (
	"mime"
	"net/http"
	"path"
	"strings"
)

const (
	// HTMLEnforcedCSP is the enforced Content-Security-Policy sent on HTML shell
	// responses (SPA shell and public Share Link pages) to prevent clickjacking.
	HTMLEnforcedCSP = "frame-ancestors 'none'"

	// HTMLReportOnlyCSP is the full Report-Only Content-Security-Policy sent on
	// HTML shell responses to validate zero violations before enforcement.
	// Note for future enforcement: Mail srcdoc iframes inherit this policy, so
	// direct-mode remote images (when an Admin disables mail.remote_image_proxy)
	// will report img-src violations under img-src 'self' data: blob:.
	HTMLReportOnlyCSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
)

// HTMLSecurityHeadersMiddleware adds enforced clickjacking/referrer headers and
// the full Report-Only CSP to HTML shell responses (SPAHandler and public Share
// Link HTML pages). Non-HTML responses (unmatched /api/* JSON, /dav/* 404s,
// hashed /assets/* files, /sw.js, icons) are left untouched, and any stricter
// header already set by the inner handler (such as Referrer-Policy: no-referrer
// on /s/* Share Link pages) is preserved without overwriting or duplicating it.
func HTMLSecurityHeadersMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			sw := &htmlSecurityHeadersWriter{
				ResponseWriter: w,
				requestPath:    r.URL.Path,
			}
			next.ServeHTTP(sw, r)
		})
	}
}

type htmlSecurityHeadersWriter struct {
	http.ResponseWriter
	requestPath string
	wroteHeader bool
}

func (w *htmlSecurityHeadersWriter) WriteHeader(statusCode int) {
	if statusCode >= 100 && statusCode <= 199 && statusCode != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(statusCode)
		return
	}
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	if w.shouldApply(statusCode, nil) {
		applyHTMLSecurityHeaders(w.Header(), w.requestPath)
	}
	w.ResponseWriter.WriteHeader(statusCode)
}

func (w *htmlSecurityHeadersWriter) Write(b []byte) (int, error) {
	if !w.wroteHeader {
		w.wroteHeader = true
		if w.shouldApply(http.StatusOK, b) {
			applyHTMLSecurityHeaders(w.Header(), w.requestPath)
		}
	}
	return w.ResponseWriter.Write(b)
}

func (w *htmlSecurityHeadersWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *htmlSecurityHeadersWriter) shouldApply(statusCode int, body []byte) bool {
	ct := w.Header().Get("Content-Type")
	if ct == "" && len(body) > 0 {
		ct = http.DetectContentType(body)
	}
	if isHTMLContentType(ct) {
		return true
	}
	// http.ServeContent deletes Content-Type before writing 304 Not Modified.
	if statusCode == http.StatusNotModified && ct == "" && isHTMLShellPath(w.requestPath) {
		return true
	}
	return false
}

func isHTMLContentType(contentType string) bool {
	if contentType == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return false
	}
	return strings.EqualFold(mediaType, "text/html")
}

func isHTMLShellPath(rawPath string) bool {
	p := path.Clean("/" + rawPath)
	if p == "/api" || strings.HasPrefix(p, "/api/") ||
		p == "/dav" || strings.HasPrefix(p, "/dav/") ||
		isMCPSPAExcludedPath(p) ||
		strings.HasPrefix(p, "/assets/") {
		return false
	}
	ext := strings.ToLower(path.Ext(p))
	return ext == "" || ext == ".html" || ext == ".htm"
}

func isOAuthConsentPath(rawPath string) bool {
	p := path.Clean("/" + rawPath)
	return p == "/oauth/consent" || strings.HasPrefix(p, "/oauth/consent/")
}

func applyHTMLSecurityHeaders(h http.Header, requestPath string) {
	if h.Get("Content-Security-Policy") == "" {
		h.Set("Content-Security-Policy", HTMLEnforcedCSP)
	}
	if h.Get("Content-Security-Policy-Report-Only") == "" {
		h.Set("Content-Security-Policy-Report-Only", HTMLReportOnlyCSP)
	}
	if h.Get("X-Frame-Options") == "" {
		h.Set("X-Frame-Options", "DENY")
	}
	if h.Get("Referrer-Policy") == "" {
		h.Set("Referrer-Policy", "same-origin")
	}
	if isOAuthConsentPath(requestPath) {
		h.Set("Cache-Control", "no-store")
		h.Set("Pragma", "no-cache")
	}
}
