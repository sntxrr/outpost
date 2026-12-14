package authctx_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
)

func TestPrincipalContextRoundTripAndDefaultDeny(t *testing.T) {
	t.Parallel()

	if p, ok := authctx.FromContext(context.Background()); ok || p != nil {
		t.Fatalf("expected empty context to have no principal, got %+v, %v", p, ok)
	}

	exp := time.Date(2026, 11, 26, 12, 15, 0, 0, time.UTC)
	want := &authctx.Principal{
		UserID:      "usr_0195a7e2-1234-7000-8000-000000000001",
		WorkspaceID: "ws_1",
		IsAdmin:     true,
		AuthKind:    authctx.AuthKindOAuthBearer,
		TokenID:     "tok_1",
		ExpiresAt:   &exp,
		Scopes:      []string{"workspace:read"},
	}

	ctx := authctx.WithPrincipal(context.Background(), want)
	got, ok := authctx.FromContext(ctx)
	if !ok || got == nil {
		t.Fatal("expected principal in context")
	}
	if got.UserID != want.UserID || got.WorkspaceID != want.WorkspaceID || !got.IsAdmin || got.TokenID != want.TokenID {
		t.Fatalf("unexpected principal: got %+v, want %+v", got, want)
	}
	if !got.HasScope("workspace:read") || got.HasScope("workspace:write") {
		t.Fatalf("unexpected scope checks for bearer principal: %+v", got.Scopes)
	}

	sessionP := &authctx.Principal{AuthKind: authctx.AuthKindSession}
	if !sessionP.HasScope("workspace:write") {
		t.Fatal("expected session principal to implicitly have workspace scopes")
	}

	req := httptest.NewRequest(http.MethodGet, "/api/v1/sync/changes", nil)
	p, err := (authctx.DenyAllAuthenticator{}).Authenticate(context.Background(), req)
	if p != nil || !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("DenyAllAuthenticator = (%+v, %v), want (nil, ErrUnauthenticated)", p, err)
	}
}

func TestPrincipalAuthKindMCPAndWithMCPRequired(t *testing.T) {
	t.Parallel()

	base := &authctx.Principal{
		UserID:            "usr_0195a7e2-1234-7000-8000-000000000001",
		WorkspaceID:       "wsp_1",
		AuthKind:          authctx.AuthKindMCP,
		TokenID:           "mct_1",
		MCPCredentialKind: authctx.MCPCredentialToken,
		MCPCredentialID:   "mct_1",
		Scopes:            []string{"mcp"},
	}

	if base.HasScope("workspace:read") || base.HasScope("admin") || !base.HasScope("mcp") {
		t.Fatalf("AuthKindMCP HasScope unexpected: scopes=%v", base.Scopes)
	}

	stamped := base.WithMCPRequired("tasks", "write")
	if stamped == base {
		t.Fatal("WithMCPRequired must return a shallow copy so base Principal is not mutated")
	}
	if base.MCPRequired != (authctx.MCPPermissionRequirement{}) {
		t.Fatalf("base Principal mutated: %+v", base.MCPRequired)
	}
	if stamped.MCPRequired.App != "tasks" || stamped.MCPRequired.Tier != "write" {
		t.Fatalf("stamped.MCPRequired = %+v, want {tasks write}", stamped.MCPRequired)
	}
	if (*authctx.Principal)(nil).WithMCPRequired("tasks", "write") != nil {
		t.Fatal("nil Principal.WithMCPRequired must return nil")
	}
}
