package httpapi

import (
	"context"
	"errors"
	"net/http"
	"net/url"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

const (
	syncOAuthCallbackPath = provideroauth.CallbackPath
	syncOAuthAppsPath     = "/api/v1/admin/sync/oauth-applications"
	syncSettingsPage      = syncconn.SyncSettingsPage
)

type SyncOAuthApplication struct {
	ID               string `json:"id"`
	Provider         string `json:"provider" enum:"fastmail,generic,google,microsoft365"`
	Name             string `json:"name"`
	AuthorizationURL string `json:"authorization_url"`
	TokenURL         string `json:"token_url"`
	ClientID         string `json:"client_id"`
	ClientSecretSet  bool   `json:"client_secret_set"`
	Scopes           string `json:"scopes" doc:"Space-separated OAuth scopes."`
	ServerURL        string `json:"server_url" doc:"CalDAV discovery URL for accounts signed in with this application. For Google, an optional Calendar API address that replaces Google's own."`
	RedirectURI      string `json:"redirect_uri" doc:"Callback URL to register with the provider."`
	ETag             string `json:"etag"`
}

type syncOAuthApplicationInput struct {
	Provider         string  `json:"provider" enum:"fastmail,generic,google,microsoft365"`
	Name             string  `json:"name" minLength:"1" maxLength:"64"`
	AuthorizationURL string  `json:"authorization_url" minLength:"1" maxLength:"2048"`
	TokenURL         string  `json:"token_url" minLength:"1" maxLength:"2048"`
	ClientID         string  `json:"client_id" minLength:"1" maxLength:"512"`
	ClientSecret     *string `json:"client_secret,omitempty" maxLength:"2048" writeOnly:"true" doc:"Omit to keep the stored secret. An empty string removes it."`
	Scopes           string  `json:"scopes" maxLength:"1024"`
	ServerURL        string  `json:"server_url,omitempty" maxLength:"2048" doc:"Required for generic DAV servers. Optional for Google, where it replaces the Calendar API address."`
}

type syncOAuthApplicationOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         SyncOAuthApplication
}

// SyncOAuthChoice is what a User sees of an OAuth application.
type SyncOAuthChoice struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	Name     string `json:"name"`
}

func availableProviderOAuth(deps Dependencies) (*provideroauth.Service, error) {
	if deps.ProviderOAuth == nil || deps.ProviderOAuth() == nil {
		return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "provider oauth service unavailable")
	}
	return deps.ProviderOAuth(), nil
}

func oauthApplicationJSON(app provideroauth.Application) SyncOAuthApplication {
	return SyncOAuthApplication{
		ID:               app.ID,
		Provider:         app.Provider,
		Name:             app.Name,
		AuthorizationURL: app.AuthorizationURL,
		TokenURL:         app.TokenURL,
		ClientID:         app.ClientID,
		ClientSecretSet:  app.ClientSecretSet,
		Scopes:           app.Scopes,
		ServerURL:        app.ServerURL,
		RedirectURI:      app.RedirectURI,
		ETag:             app.ETag,
	}
}

func toProviderOAuthInput(in syncOAuthApplicationInput) provideroauth.ApplicationInput {
	return provideroauth.ApplicationInput{
		Provider:         in.Provider,
		Name:             in.Name,
		AuthorizationURL: in.AuthorizationURL,
		TokenURL:         in.TokenURL,
		ClientID:         in.ClientID,
		ClientSecret:     in.ClientSecret,
		Scopes:           in.Scopes,
		ServerURL:        in.ServerURL,
	}
}

func oauthAppError(ctx context.Context, deps Dependencies, err error) error {
	if errors.Is(err, provideroauth.ErrApplicationNotFound) {
		return NewProblem(http.StatusNotFound, "not_found", "Calendar item not found.")
	}
	return calendarError(ctx, deps, err)
}

func registerSyncOAuthApplications(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	huma.Register(adminAPI, accountOperation("listSyncOAuthApplications", http.MethodGet, syncOAuthAppsPath, "List provider OAuth applications", adminTag), func(ctx context.Context, _ *struct{}) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			Items []SyncOAuthApplication `json:"items"`
		}
	}, error) {
		if _, err := requirePrincipal(ctx); err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		apps, err := oauthSvc.ListApplications(ctx)
		if err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		out := &struct {
			CacheControl string `header:"Cache-Control"`
			Body         struct {
				Items []SyncOAuthApplication `json:"items"`
			}
		}{CacheControl: privateCalendar}
		out.Body.Items = make([]SyncOAuthApplication, 0, len(apps))
		for _, app := range apps {
			out.Body.Items = append(out.Body.Items, oauthApplicationJSON(app))
		}
		return out, nil
	})

	create := accountOperation("createSyncOAuthApplication", http.MethodPost, syncOAuthAppsPath, "Add a provider OAuth application", adminTag)
	create.DefaultStatus = http.StatusCreated
	create.Errors = []int{http.StatusUnprocessableEntity}
	huma.Register(adminStepUpAPI, create, func(ctx context.Context, in *struct{ Body syncOAuthApplicationInput }) (*syncOAuthApplicationOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		app, err := oauthSvc.CreateApplication(ctx, p, toProviderOAuthInput(in.Body))
		if err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		resource := oauthApplicationJSON(app)
		return &syncOAuthApplicationOutput{ETag: resource.ETag, CacheControl: privateCalendar, Body: resource}, nil
	})

	update := accountOperation("updateSyncOAuthApplication", http.MethodPut, syncOAuthAppsPath+"/{id}", "Replace a provider OAuth application", adminTag)
	update.Errors = []int{http.StatusNotFound, http.StatusPreconditionFailed, http.StatusPreconditionRequired, http.StatusUnprocessableEntity}
	huma.Register(adminStepUpAPI, update, func(ctx context.Context, in *struct {
		CalendarConditional
		Body syncOAuthApplicationInput
	}) (*syncOAuthApplicationOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		app, err := oauthSvc.UpdateApplication(ctx, p, in.ID, in.IfMatch, toProviderOAuthInput(in.Body))
		if err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		resource := oauthApplicationJSON(app)
		return &syncOAuthApplicationOutput{ETag: resource.ETag, CacheControl: privateCalendar, Body: resource}, nil
	})

	remove := accountOperation("deleteSyncOAuthApplication", http.MethodDelete, syncOAuthAppsPath+"/{id}", "Remove a provider OAuth application", adminTag)
	remove.DefaultStatus = http.StatusNoContent
	remove.Errors = []int{http.StatusNotFound}
	huma.Register(adminStepUpAPI, remove, func(ctx context.Context, in *CalendarPath) (*struct{}, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		if err := oauthSvc.DeleteApplication(ctx, p, in.ID); err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		return nil, nil
	})
}

func registerSyncOAuthFlow(root chi.Router, api huma.API, deps Dependencies) {
	huma.Register(api, syncOperation("listSyncOAuthChoices", http.MethodGet, "/api/v1/sync/oauth-applications", "List the OAuth sign-in options an Admin configured"), func(ctx context.Context, _ *struct{}) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			Items []SyncOAuthChoice `json:"items"`
		}
	}, error) {
		if _, err := requirePrincipal(ctx); err != nil {
			return nil, err
		}
		oauthSvc, err := availableProviderOAuth(deps)
		if err != nil {
			return nil, err
		}
		apps, err := oauthSvc.ListApplicationsForPurpose(ctx, provideroauth.PurposeSync)
		if err != nil {
			return nil, oauthAppError(ctx, deps, err)
		}
		out := &struct {
			CacheControl string `header:"Cache-Control"`
			Body         struct {
				Items []SyncOAuthChoice `json:"items"`
			}
		}{CacheControl: privateCalendar}
		out.Body.Items = make([]SyncOAuthChoice, 0, len(apps))
		for _, app := range apps {
			out.Body.Items = append(out.Body.Items, SyncOAuthChoice{ID: app.ID, Provider: app.Provider, Name: app.Name})
		}
		return out, nil
	})

	start := syncOperation("startSyncOAuth", http.MethodPost, "/api/v1/sync/oauth/authorizations", "Start a provider OAuth sign-in")
	start.DefaultStatus = http.StatusCreated
	huma.Register(api, start, func(ctx context.Context, in *struct {
		Body struct {
			ApplicationID string `json:"application_id" maxLength:"64"`
			ConnectionID  string `json:"connection_id,omitempty" maxLength:"64" doc:"Reauthorize this existing connection instead of starting a new one."`
		}
	}) (*struct {
		CacheControl string `header:"Cache-Control"`
		Body         struct {
			AuthorizationURL string `json:"authorization_url"`
		}
	}, error) {
		svc, p, err := syncConnService(ctx, deps)
		if err != nil {
			return nil, err
		}
		authURL, err := svc.StartOAuth(ctx, p, in.Body.ApplicationID, in.Body.ConnectionID)
		if err != nil {
			return nil, calendarError(ctx, deps, err)
		}
		out := &struct {
			CacheControl string `header:"Cache-Control"`
			Body         struct {
				AuthorizationURL string `json:"authorization_url"`
			}
		}{CacheControl: privateCalendar}
		out.Body.AuthorizationURL = authURL
		return out, nil
	})

	root.With(RequireHTTPSMiddleware(deps.Config)).Get(syncOAuthCallbackPath, func(w http.ResponseWriter, r *http.Request) {
		authFlowNoStore(w)
		fail := func(reason string) {
			http.Redirect(w, r, syncSettingsPage+"?"+url.Values{"oauth_error": {reason}}.Encode(), http.StatusFound)
		}
		authSvc := routeAuthService(deps)
		oauthSvc, err := availableProviderOAuth(deps)
		if authSvc == nil || err != nil {
			fail("unavailable")
			return
		}
		p, err := authSvc.AuthenticateSession(r.Context(), r)
		if err != nil || p == nil {
			http.Redirect(w, r, "/login", http.StatusFound)
			return
		}
		reissueLegacySessionCookieWithClock(w, r, p, deps.Config(), deps.Clock)
		query, err := url.ParseQuery(r.URL.RawQuery)
		state := query.Get("state")
		if err != nil || !singleFormValues(query) || state == "" || len(state) > 128 {
			fail("invalid")
			return
		}
		redirect := oauthSvc.CompleteCallback(r.Context(), p, provideroauth.CallbackInput{
			State: state,
			Code:  query.Get("code"),
			Error: query.Get("error"),
		})
		http.Redirect(w, r, redirect, http.StatusFound)
	})
}
