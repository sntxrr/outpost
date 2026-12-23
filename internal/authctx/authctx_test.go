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

func TestPrincipalIsDriveScoped(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		p    *authctx.Principal
		want bool
	}{
		{name: "nil principal", p: nil, want: false},
		{name: "session principal", p: &authctx.Principal{AuthKind: authctx.AuthKindSession}, want: false},
		{name: "mcp principal", p: &authctx.Principal{AuthKind: authctx.AuthKindMCP, Scopes: []string{"mcp"}}, want: false},
		{name: "workspace bearer principal", p: &authctx.Principal{AuthKind: authctx.AuthKindOAuthBearer, OAuthClientID: "outpost-desktop", Scopes: []string{"workspace:read", "workspace:write"}}, want: false},
		{name: "drive:read bearer principal", p: &authctx.Principal{AuthKind: authctx.AuthKindOAuthBearer, OAuthClientID: "outpost-drive", Scopes: []string{"drive:read"}}, want: true},
		{name: "drive:write bearer principal", p: &authctx.Principal{AuthKind: authctx.AuthKindOAuthBearer, OAuthClientID: "outpost-drive", Scopes: []string{"drive:write"}}, want: true},
		{name: "outpost-drive client with only offline_access", p: &authctx.Principal{AuthKind: authctx.AuthKindOAuthBearer, OAuthClientID: "outpost-drive", Scopes: []string{"offline_access"}}, want: true},
		{name: "drive scope without client id still drive scoped", p: &authctx.Principal{AuthKind: authctx.AuthKindOAuthBearer, Scopes: []string{"drive:read"}}, want: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := tc.p.IsDriveScoped(); got != tc.want {
				t.Fatalf("IsDriveScoped() = %v, want %v", got, tc.want)
			}
		})
	}
}
