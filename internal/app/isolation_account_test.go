package app_test

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const devicePath = "/api/v1/me/devices"

// Cross-Workspace isolation cases for sessions, unified devices, locked Drive
// device remote wipe, and App Passwords.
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
		{http.MethodPost, devicePath + "/{id}/wipe"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				// Mint an outpost-drive family for Alice and lock it via bulk sign-out
				// so TestOpenAPIWorkspaceIDIsolation proves Bob cannot wipe Alice's
				// locked Drive device and cannot upgrade its revocation_action from lock to wipe.
				driveTokens, _ := issueDriveOAuthTokensWithMeta(t, f.ti, f.aliceCookie, driveIPv4Redirect, "drive:read drive:write offline_access", "Alice Isolation Laptop", "linux", "0.1.0")
				bulkResp, bulkBody := doJSONReq(t, f.ti, http.MethodPost, devicePath+"/sign-out-others", nil, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, bulkResp, bulkBody, http.StatusNoContent, "")
				return isolationTarget{
					id: driveTokens.FamilyID,
					assertUnchanged: func(t *testing.T) {
						// Alice still sees the device listed as status="locked" and refresh still reports "lock".
						listResp, listBody := doJSONReq(t, f.ti, http.MethodGet, devicePath, nil, f.aliceCookie, nil)
						assertAccountStatus(t, listResp, listBody, http.StatusOK, "")
						var page struct {
							Items []httpapi.DeviceResponse `json:"items"`
						}
						if err := json.Unmarshal(listBody, &page); err != nil {
							t.Fatalf("decode Alice devices: %v", err)
						}
						foundLocked := false
						for _, d := range page.Items {
							if d.ID == driveTokens.FamilyID && d.Status == auth.DeviceStatusLocked {
								foundLocked = true
								break
							}
						}
						if !foundLocked {
							t.Fatalf("Alice locked Drive device %s disappeared after Bob's wipe attempt: %+v", driveTokens.FamilyID, page.Items)
						}
						st, ref := oauthPostWithHeaders(t, f.ti, "token", url.Values{
							"grant_type":    {"refresh_token"},
							"client_id":     {auth.ClientIDDrive},
							"refresh_token": {driveTokens.Refresh},
							"attempt_id":    {"iso-check"},
						}, map[string]string{
							httpapi.HeaderDriveProtocolRevision: strconv.Itoa(version.DriveProtocolRevision),
						})
						if st != http.StatusBadRequest || ref.Error != "invalid_grant" || ref.RevocationAction != string(auth.DriveRevocationActionLock) {
							t.Fatalf("Alice locked Drive refresh after Bob wipe = (%d, %+v), want (400, invalid_grant, lock)", st, ref)
						}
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
