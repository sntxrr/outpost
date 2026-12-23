package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func reqWithRoutePattern(method, pattern string) *http.Request {
	r := httptest.NewRequest(method, pattern, nil)
	rctx := chi.NewRouteContext()
	rctx.RoutePatterns = []string{pattern}
	return r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
}

func TestDriveRouteAllowlistDenyByDefault(t *testing.T) {
	t.Parallel()

	allowed := []struct {
		method  string
		pattern string
		scope   string
	}{
		// Drive reads
		{http.MethodGet, "/api/v1/drive/items", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/items/{id}", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/items/{id}/summary", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/items/{id}/metadata", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/items/{id}/content", auth.ScopeDriveRead},
		{http.MethodHead, "/api/v1/drive/items/{id}/content", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/items/{id}/download", auth.ScopeDriveRead},
		{http.MethodHead, "/api/v1/drive/items/{id}/download", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/downloads", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/items/{id}/thumbnail", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/items/{id}/preview", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/search", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/tags", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/trash", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/watch", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/drive/jobs", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/shares", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/shares/{id}", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/jobs/{id}", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/sync/changes", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/events", auth.ScopeDriveRead},
		{http.MethodGet, "/api/v1/me/capabilities", auth.ScopeDriveRead},

		// Drive writes
		{http.MethodPost, "/api/v1/drive/items/folders", auth.ScopeDriveWrite},
		{http.MethodPatch, "/api/v1/drive/items/{id}", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/drive/items/transfer", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/drive/items/upload", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/drive/trash", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/drive/trash/impact", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/drive/trash/{id}/restore", auth.ScopeDriveWrite},
		{http.MethodPut, "/api/v1/drive/items/stars", auth.ScopeDriveWrite},
		{http.MethodPut, "/api/v1/drive/items/{id}/layout", auth.ScopeDriveWrite},
		{http.MethodPut, "/api/v1/drive/items/{id}/tags", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/drive/items/tags", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/drive/jobs/{id}/retry", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/drive/rescan", auth.ScopeDriveWrite},
		{http.MethodOptions, "/api/v1/uploads", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/uploads", auth.ScopeDriveWrite},
		{http.MethodHead, "/api/v1/uploads/{id}", auth.ScopeDriveWrite},
		{http.MethodPatch, "/api/v1/uploads/{id}", auth.ScopeDriveWrite},
		{http.MethodDelete, "/api/v1/uploads/{id}", auth.ScopeDriveWrite},
		{http.MethodPost, "/api/v1/shares", auth.ScopeDriveWrite},
		{http.MethodPatch, "/api/v1/shares/{id}", auth.ScopeDriveWrite},
		{http.MethodDelete, "/api/v1/shares/{id}", auth.ScopeDriveWrite},
	}

	for _, tc := range allowed {
		scope, ok := driveRouteRequiredScope(reqWithRoutePattern(tc.method, tc.pattern))
		if !ok || scope != tc.scope {
			t.Fatalf("driveRouteRequiredScope(%s %s) = (%q, %v), want (%q, true)", tc.method, tc.pattern, scope, ok, tc.scope)
		}
	}

	denied := []struct {
		method  string
		pattern string
	}{
		{http.MethodDelete, "/api/v1/drive/trash"},
		{http.MethodDelete, "/api/v1/drive/trash/{id}"},
		{http.MethodPost, "/api/v1/shares/{id}/password/reveal"},
		{http.MethodGet, "/api/v1/me/devices"},
		{http.MethodDelete, "/api/v1/me/devices/{id}"},
		{http.MethodPost, "/api/v1/me/devices/sign-out-others"},
		{http.MethodPost, "/api/v1/me/devices/{id}/wipe"},
		{http.MethodPost, "/api/v1/auth/logout"},
		{http.MethodGet, "/api/v1/me"},
		{http.MethodGet, "/api/v1/me/preferences"},
		{http.MethodGet, "/api/v1/notes"},
		{http.MethodGet, "/api/v1/notes/{id}"},
		{http.MethodGet, "/api/v1/mail/accounts"},
		{http.MethodGet, "/api/v1/calendars"},
		{http.MethodGet, "/api/v1/contacts"},
		{http.MethodGet, "/api/v1/tasks"},
		{http.MethodGet, "/api/v1/admin/users"},
		{http.MethodGet, "/api/v1/drive/unknown-future-route"},
	}

	for _, tc := range denied {
		if scope, ok := driveRouteRequiredScope(reqWithRoutePattern(tc.method, tc.pattern)); ok {
			t.Fatalf("driveRouteRequiredScope(%s %s) = (%q, true), want denied", tc.method, tc.pattern, scope)
		}
	}

	// Missing chi RouteContext fails closed.
	noCtxReq := httptest.NewRequest(http.MethodGet, "/api/v1/drive/items", nil)
	if scope, ok := driveRouteRequiredScope(noCtxReq); ok {
		t.Fatalf("driveRouteRequiredScope without RouteContext = (%q, true), want denied", scope)
	}
}

func TestDriveRouteAllowlistMatchesRegisteredRoutes(t *testing.T) {
	t.Parallel()

	router, err := NewRouter(Dependencies{})
	if err != nil {
		t.Fatalf("NewRouter: %v", err)
	}
	routes := router.Handler.(chi.Routes)

	registered := make(map[driveRouteKey]bool)
	err = chi.Walk(routes, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		registered[driveRouteKey{method: method, pattern: route}] = true
		return nil
	})
	if err != nil {
		t.Fatalf("chi.Walk: %v", err)
	}

	// Every entry in driveRouteAllowlist MUST correspond to a real registered route.
	for key := range driveRouteAllowlist {
		if !registered[key] {
			t.Errorf("stale entry in driveRouteAllowlist: %s %s is not registered on router", key.method, key.pattern)
		}
		if strings.HasPrefix(key.pattern, "/api/v1/admin") ||
			strings.HasPrefix(key.pattern, "/api/v1/mail") ||
			strings.HasPrefix(key.pattern, "/api/v1/calendar") ||
			strings.HasPrefix(key.pattern, "/api/v1/contacts") ||
			strings.HasPrefix(key.pattern, "/api/v1/address-books") ||
			strings.HasPrefix(key.pattern, "/api/v1/contact-groups") ||
			strings.HasPrefix(key.pattern, "/api/v1/tasks") ||
			strings.HasPrefix(key.pattern, "/api/v1/notes") ||
			strings.HasPrefix(key.pattern, "/api/v1/me/devices") {
			t.Errorf("forbidden surface in driveRouteAllowlist: %s %s", key.method, key.pattern)
		}
	}
}

func TestIsDriveJobKind(t *testing.T) {
	t.Parallel()

	for _, kind := range []string{"drive.s3_mutation", "drive.s3_seed", "drive.search.extract", "drive.search.rebuild"} {
		if !jobs.IsDriveJobKind(kind) {
			t.Fatalf("jobs.IsDriveJobKind(%q) = false, want true", kind)
		}
	}
	for _, kind := range []string{"", "drive", "mail.send_message", "calendar.import", "syncconn.sync", "backup.manual", "embeddings.drain_dirty"} {
		if jobs.IsDriveJobKind(kind) {
			t.Fatalf("jobs.IsDriveJobKind(%q) = true, want false", kind)
		}
	}
}
