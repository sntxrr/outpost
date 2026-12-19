package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/version"
)

const devicePath = "/api/v1/me/devices"

// Cross-Workspace isolation cases for sessions, unified devices, and App Passwords.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, sessionPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cookie, id := f.loginAlice(t)
				return isolationTarget{id: id, assertUnchanged: func(t *testing.T) {
					resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, cookie, nil)
					assertAccountStatus(t, resp, body, http.StatusOK, "")
				}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodDelete, devicePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				// Pair a mobile OAuth family (oaf_*) for Alice so TestOpenAPIWorkspaceIDIsolation
				// proves cross-User isolation on a mobile device ID (companion tests in
				// mobile_devices_test.go additionally prove both ses_* and oaf_* isolation).
				pairing := createMobilePairingHTTP(t, f.ti, f.aliceCookie, nil)
				exResp, exBody := exchangeMobilePairingHTTP(t, f.ti, map[string]any{
					"code":                     pairing.Code,
					"device_name":              "Alice Isolation Phone",
					"device_platform":          "ios",
					"app_version":              "0.2.0",
					"mobile_protocol_revision": version.MobileProtocolRevision,
				}, nil, nil)
				assertAccountStatus(t, exResp, exBody, http.StatusOK, "")
				tokens := decodeOAuthTokens(t, exBody)
				return isolationTarget{
					id: tokens.FamilyID,
					assertUnchanged: func(t *testing.T) {
						resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(tokens.AccessToken))
						assertAccountStatus(t, resp, body, http.StatusOK, "")
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodPatch, appPasswordPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				credential, _ := f.createAppPassword(t, f.aliceCookie, "before rename", "")
				return isolationTarget{
					id: credential.ID, payload: map[string]string{"label": "after rename"},
					assertUnchanged: func(t *testing.T) { f.assertAppPasswordUnchanged(t, credential.AppPassword) },
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, appPasswordPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				credential, _ := f.createAppPassword(t, f.aliceCookie, "before revoke", "")
				return isolationTarget{
					id:              credential.ID,
					assertUnchanged: func(t *testing.T) { f.assertAppPasswordUnchanged(t, credential.AppPassword) },
				}
			},
			allowed: http.StatusNoContent,
		},
	})
}
