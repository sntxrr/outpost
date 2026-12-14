package httpapi

import (
	"bytes"
	"html/template"
	"net/http"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

var oauthConsentPage = template.Must(template.New("oauth-consent").Parse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Authorize {{.Client}}</title>
  <style>
    body { font: 1rem/1.5 system-ui, sans-serif; margin: 0; }
    main { max-inline-size: 32rem; margin-inline: auto; padding: clamp(1.25rem, 6vw, 3rem); }
    h1 { line-height: 1.15; }
    ul { padding-inline-start: 1.5rem; }
    form { display: flex; flex-wrap: wrap; gap: .75rem; margin-block-start: 1.5rem; }
    button { min-block-size: 3rem; padding-inline: 1rem; font: inherit; }
  </style>
</head>
<body>
  <main>
    <h1>Authorize {{.Client}}</h1>
    <p>Allow these permissions if you just requested them from the app.</p>
    <ul>{{range .Permissions}}<li>{{.}}</li>{{end}}</ul>
    <form method="post" action="{{.Action}}">
      <input type="hidden" name="approval" value="{{.Approval}}">
      <button type="submit" name="decision" value="deny">Deny access</button>
      <button type="submit" name="decision" value="allow">Allow access</button>
    </form>
  </main>
</body>
</html>`))

var oauthClientLabels = map[string]string{
	"outpost-desktop": "Outpost Desktop",
	"outpost-mobile":  "Outpost Mobile",
}

var oauthPermissionLabels = map[string]string{
	auth.ScopeRead:   "Read your Workspace",
	auth.ScopeWrite:  "Make changes to your Workspace",
	auth.ScopeAdmin:  "Act on your behalf as an Instance Admin",
	"dav":            "Access your calendars and contacts through DAV",
	"offline_access": "Keep access after you close the browser",
	auth.ScopeMCP:    "Access your Workspace through MCP",
}

func writeOAuthConsent(w http.ResponseWriter, approval string, client auth.OAuthClientInfo, scopes string) {
	clientLabel := strings.TrimSpace(client.ClientName)
	if clientLabel == "" {
		clientLabel = oauthClientLabels[client.ID]
	}
	if clientLabel == "" {
		clientLabel = client.ID
	}
	fields := struct {
		Action, Approval, Client string
		Permissions              []string
	}{Action: auth.OAuthAuthorizePath, Approval: approval, Client: clientLabel}
	for _, scope := range strings.Fields(scopes) {
		if label := oauthPermissionLabels[scope]; label != "" {
			fields.Permissions = append(fields.Permissions, label)
		}
	}

	var page bytes.Buffer
	if err := oauthConsentPage.Execute(&page, fields); err != nil {
		writeOAuthError(w, http.StatusInternalServerError, "server_error")
		return
	}
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
	// A navigation POST from a no-referrer page sends Origin: null.
	w.Header().Set("Referrer-Policy", "same-origin")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(page.Bytes())
}
