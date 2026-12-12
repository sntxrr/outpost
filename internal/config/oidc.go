package config

import (
	"fmt"
	"net/url"
	"strings"
)

type OIDCSettings struct {
	Issuer, ClientID, ClientSecret, DisplayName                        string
	AutoLinkEmail, JITProvisioning, SyncAdminGroups, RPInitiatedLogout bool
	AllowedGroups, AdminGroups                                         []string
}

func oidcFields() []FieldSpec {
	return []FieldSpec{
		{Key: "auth.oidc.issuer", EnvVar: "OUTPOST_OIDC_ISSUER", Type: TypeString, Default: "", Scope: ScopeRuntime, Description: "Exact HTTPS OpenID Connect issuer URL."},
		{Key: "auth.oidc.client_id", EnvVar: "OUTPOST_OIDC_CLIENT_ID", Type: TypeString, Default: "", Scope: ScopeRuntime, Description: "Outpost's registered client ID at the provider."},
		{Key: "auth.oidc.client_secret", EnvVar: "OUTPOST_OIDC_CLIENT_SECRET", Type: TypeString, Default: "", Scope: ScopeRuntime, Sensitive: true, Description: "Client secret, encrypted when stored in SQLite."},
		{Key: "auth.oidc.display_name", EnvVar: "OUTPOST_OIDC_DISPLAY_NAME", Type: TypeString, Default: "Single sign-on", Scope: ScopeRuntime, Description: "Provider label shown on the sign-in page."},
		{Key: "auth.oidc.auto_link_email", EnvVar: "OUTPOST_OIDC_AUTO_LINK_EMAIL", Type: TypeBool, Default: false, Scope: ScopeRuntime, Description: "Automatically link an existing account on verified email match. Enable only with an identity provider whose email verification you trust."},
		{Key: "auth.oidc.jit_provisioning", EnvVar: "OUTPOST_OIDC_JIT_PROVISIONING", Type: TypeBool, Default: false, Scope: ScopeRuntime, Description: "Create accounts for eligible new OIDC identities with verified email."},
		{Key: "auth.oidc.allowed_groups", EnvVar: "OUTPOST_OIDC_ALLOWED_GROUPS", Type: TypeStringList, Default: []string{}, Scope: ScopeRuntime, Description: "Groups permitted to sign in via the provider."},
		{Key: "auth.oidc.admin_groups", EnvVar: "OUTPOST_OIDC_ADMIN_GROUPS", Type: TypeStringList, Default: []string{}, Scope: ScopeRuntime, Description: "Provider groups mapped to the Outpost Admin role when sync is enabled."},
		{Key: "auth.oidc.sync_admin_groups", EnvVar: "OUTPOST_OIDC_SYNC_ADMIN_GROUPS", Type: TypeBool, Default: false, Scope: ScopeRuntime, Description: "Sync the Outpost Admin role from the provider's groups claim."},
		{Key: "auth.oidc.rp_initiated_logout", EnvVar: "OUTPOST_OIDC_RP_INITIATED_LOGOUT", Type: TypeBool, Default: false, Scope: ScopeRuntime, Description: "Offer provider sign-out when an OIDC session logs out."},
	}
}

func (o *OIDCSettings) assign(key string, val any) {
	switch key {
	case "auth.oidc.issuer":
		o.Issuer = val.(string)
	case "auth.oidc.client_id":
		o.ClientID = val.(string)
	case "auth.oidc.client_secret":
		o.ClientSecret = val.(string)
	case "auth.oidc.display_name":
		o.DisplayName = val.(string)
	case "auth.oidc.auto_link_email":
		o.AutoLinkEmail = val.(bool)
	case "auth.oidc.jit_provisioning":
		o.JITProvisioning = val.(bool)
	case "auth.oidc.allowed_groups":
		o.AllowedGroups = val.([]string)
	case "auth.oidc.admin_groups":
		o.AdminGroups = val.([]string)
	case "auth.oidc.sync_admin_groups":
		o.SyncAdminGroups = val.(bool)
	case "auth.oidc.rp_initiated_logout":
		o.RPInitiatedLogout = val.(bool)
	}
}

func (o OIDCSettings) validate() error {
	if o.Issuer != "" {
		u, err := url.Parse(o.Issuer)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
			strings.ContainsAny(o.Issuer, "?#\\") {
			return fmt.Errorf("config auth.oidc.issuer must be an HTTPS URL without userinfo, query, or fragment")
		}
	}
	if o.ClientID != strings.TrimSpace(o.ClientID) || len(o.ClientID) > 255 {
		return fmt.Errorf("config auth.oidc.client_id must contain at most 255 bytes without surrounding whitespace")
	}
	if strings.TrimSpace(o.DisplayName) == "" || len(o.DisplayName) > 128 {
		return fmt.Errorf("config auth.oidc.display_name must contain 1 to 128 bytes")
	}
	if o.SyncAdminGroups && len(o.AdminGroups) == 0 {
		return fmt.Errorf("config auth.oidc.sync_admin_groups requires at least one admin group")
	}
	return nil
}

// OIDCAwaitingTestKey is the instance_settings row an Admin's change to the
// provider sets and a successful Admin test sign-in deletes. It is internal
// state, not a setting: no environment variable or config file can set it.
const OIDCAwaitingTestKey = "auth.oidc.awaiting_test"

// OIDCConfigured reports whether a provider is named, whatever the login mode.
// An Admin can run a test sign-in against it before anyone else sees it.
func (c *Config) OIDCConfigured() bool {
	return c.OIDC.Issuer != "" && c.OIDC.ClientID != ""
}

// OIDCAwaitingTest reports whether the provider changed in Admin since the
// last successful Admin test sign-in.
func (c *Config) OIDCAwaitingTest() bool {
	return c.oidcAwaitingTest
}

// WithOIDCAwaitingTest returns a copy of c with the test record set. Only a
// provider Admin saved can wait for a test, so setting it for one set wholly
// in env or TOML leaves it unset, as Resolve would after a restart.
func (c *Config) WithOIDCAwaitingTest(awaiting bool) *Config {
	next := *c
	next.oidcAwaitingTest = awaiting && c.oidcProviderSavedInAdmin()
	return &next
}

// oidcProviderSavedInAdmin reports whether any of the keys that decide that
// the provider works (issuer, client ID, client secret) was saved in Admin.
func (c *Config) oidcProviderSavedInAdmin() bool {
	for _, key := range []string{"auth.oidc.issuer", "auth.oidc.client_id", "auth.oidc.client_secret"} {
		if c.resolved[key].Source == SourceDB {
			return true
		}
	}
	return false
}

// OIDCEnabled reports whether people can sign in with the provider: the login
// mode allows it and no untested provider change is waiting. With passwords
// off (oidc_only) the provider stays available even when untested, since
// hiding it would lock everyone out.
func (c *Config) OIDCEnabled() bool {
	if c.AuthLoginMode == "built_in" || !c.OIDCConfigured() {
		return false
	}
	return !c.oidcAwaitingTest || c.AuthLoginMode == "oidc_only"
}
