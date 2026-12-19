package app_test

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func createShareLinkForTest(t *testing.T, f isolationFixture, itemID, label string) shares.ShareLink {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": itemID,
		"label":   label,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	return decodeIsolation[shares.ShareLink](t, raw)
}

func getShareLinkForTest(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, id string) shares.ShareLink {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, sharesAPIPath+"/"+id, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[shares.ShareLink](t, raw)
}

func listShareLinksForTest(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, query string) pagination.Page[shares.ShareLink] {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, sharesAPIPath+query, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[pagination.Page[shares.ShareLink]](t, raw)
}

func extractShareToken(t *testing.T, shareURL string) string {
	t.Helper()
	u, err := url.Parse(shareURL)
	if err != nil {
		t.Fatalf("parse share url %q: %v", shareURL, err)
	}
	token, ok := strings.CutPrefix(u.Path, "/s/")
	if !ok || token == "" || strings.Contains(token, "/") {
		t.Fatalf("unexpected share URL path %q", u.Path)
	}
	return token
}

func assertPublicSharePrivacyHeaders(t *testing.T, res *http.Response) {
	t.Helper()
	if got := res.Header.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("Referrer-Policy = %q, want no-referrer", got)
	}
	if got := res.Header.Get("X-Robots-Tag"); got != "noindex, nofollow" {
		t.Fatalf("X-Robots-Tag = %q, want noindex, nofollow", got)
	}
	if got := res.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", got)
	}
	if got := res.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
}

func assertPublicUnavailable(t *testing.T, ti *testutil.TestInstance, token string) {
	t.Helper()
	res, body := doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, nil)
	assertAccountStatus(t, res, body, http.StatusNotFound, "share_unavailable")
	assertPublicSharePrivacyHeaders(t, res)
	if !bytes.Contains(body, []byte("This link is no longer available")) {
		t.Fatalf("unexpected unavailable body: %s", body)
	}

	res, body = doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, nil)
	assertAccountStatus(t, res, body, http.StatusNotFound, "share_unavailable")
	assertPublicSharePrivacyHeaders(t, res)

	res, body = doJSONReq(t, ti, http.MethodGet, "/s/"+token, nil, nil, nil)
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /s/%s status = %d, want 404; body: %s", token, res.StatusCode, body)
	}
	assertPublicSharePrivacyHeaders(t, res)
	htmlBody := string(body)
	if !strings.Contains(htmlBody, "This link is no longer available") ||
		strings.Contains(htmlBody, "og:image") ||
		strings.Contains(htmlBody, "twitter:image") {
		t.Fatalf("unexpected unavailable /s HTML: %s", htmlBody)
	}
}

func TestShareLinksMultipleNamedEditCopyRevokeAndAnonymousDownload(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")

	// Seed a scriptable HTML file to verify safe download headers and text-only unfurls.
	report, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, filesFolder.ID, "Quarterly & Report.html", strings.NewReader("<script>alert('xss')</script>secret-body-excerpt"))
	if err != nil {
		t.Fatal(err)
	}

	// Idempotent creation with expiration + label.
	exp1 := f.ti.Clock.Now().Add(2 * time.Hour).UTC()
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = "2c7f7c4f-51ef-4f16-a0a8-d01f1f720f9e"
	res, raw1 := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id":    report.ID,
		"label":      "Board copy",
		"expires_at": exp1.Format(time.RFC3339),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw1, http.StatusCreated, "")
	link1 := decodeIsolation[shares.ShareLink](t, raw1)

	// Replay returns the exact same Share Link.
	res, rawReplay := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id":    report.ID,
		"label":      "Board copy",
		"expires_at": exp1.Format(time.RFC3339),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, res, rawReplay, http.StatusCreated, "")
	if !bytes.Equal(raw1, rawReplay) {
		t.Fatalf("idempotent replay mismatch:\nwant: %s\ngot:  %s", raw1, rawReplay)
	}

	// Second independent link on the same file with no expiration.
	link2 := createShareLinkForTest(t, f, report.ID, "Auditor copy")
	if link1.ID == link2.ID || link1.URL == link2.URL {
		t.Fatalf("expected distinct independent Share Links: %+v vs %+v", link1, link2)
	}
	token1 := extractShareToken(t, link1.URL)
	token2 := extractShareToken(t, link2.URL)
	if len(token1) != 22 || len(token2) != 22 {
		t.Fatalf("expected 22-char opaque 128-bit base64url tokens, got %q and %q", token1, token2)
	}

	// Verify SQLite stores SHA-256 token_hash and DEK-encrypted ciphertext, never plaintext token.
	var storedHash, storedCipher string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		"SELECT token_hash, token_ciphertext FROM share_links WHERE id = ?", link1.ID,
	).Scan(&storedHash, &storedCipher); err != nil {
		t.Fatal(err)
	}
	wantHash := sha256.Sum256([]byte(token1))
	if storedHash != hex.EncodeToString(wantHash[:]) {
		t.Fatalf("stored token_hash = %q, want sha256(%q)", storedHash, token1)
	}
	if strings.Contains(storedCipher, token1) || !strings.Contains(storedCipher, `"alg"`) {
		t.Fatalf("stored token_ciphertext does not look envelope-encrypted: %q", storedCipher)
	}

	// Owner can list and re-copy both links independently.
	listed := listShareLinksForTest(t, f.ti, f.aliceCookie, "?item_id="+report.ID)
	if len(listed.Items) != 2 {
		t.Fatalf("expected 2 links for file, got %+v", listed.Items)
	}
	for _, item := range listed.Items {
		if !item.CanCopy || item.URL == "" || item.Status != shares.StatusActive {
			t.Fatalf("expected active copyable link, got %+v", item)
		}
	}

	// Edit link2 label (including multibyte Unicode > 128 bytes but <= 128 chars) and expiration in place without rotating its URL.
	exp2 := f.ti.Clock.Now().Add(48 * time.Hour).UTC()
	unicodeLabel := strings.Repeat("共有", 40) // 80 chars, 240 UTF-8 bytes
	res, raw := doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link2.ID, map[string]any{
		"label":      unicodeLabel,
		"expires_at": exp2.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	editedUnicode := decodeIsolation[shares.ShareLink](t, raw)
	if editedUnicode.URL != link2.URL || editedUnicode.Label != unicodeLabel {
		t.Fatalf("unicode label edit failed: %+v", editedUnicode)
	}

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link2.ID, map[string]any{
		"label":      "External auditor",
		"expires_at": exp2.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	edited := decodeIsolation[shares.ShareLink](t, raw)
	if edited.URL != link2.URL || edited.Label != "External auditor" || edited.ExpiresAt == nil || !edited.ExpiresAt.Equal(exp2) {
		t.Fatalf("in-place edit changed URL or fields unexpectedly: %+v", edited)
	}

	// Clear expiration in place.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link2.ID, map[string]any{
		"clear_expiration": true,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	cleared := decodeIsolation[shares.ShareLink](t, raw)
	if cleared.URL != link2.URL || cleared.ExpiresAt != nil {
		t.Fatalf("clear_expiration did not remove expiry cleanly: %+v", cleared)
	}

	// Anonymous recipient opens metadata, /s/<token> unfurl page, full download, and Range download.
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token1, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertPublicSharePrivacyHeaders(t, res)
	pub := decodeIsolation[shares.PublicShare](t, raw)
	if pub.Name != report.Name || pub.Kind != "file" || pub.DownloadURL != "/api/v1/public/shares/"+token1+"/download" {
		t.Fatalf("unexpected public metadata: %+v", pub)
	}
	if bytes.Contains(raw, []byte(f.alice.Email)) || bytes.Contains(raw, []byte(f.alice.WorkspaceID)) || bytes.Contains(raw, []byte("Files/")) {
		t.Fatalf("public share metadata leaked private owner or path info: %s", raw)
	}

	// /s/<token> injects conservative text-only unfurl tags without og:image, owner, path, or body.
	res, pageBody := doJSONReq(t, f.ti, http.MethodGet, "/s/"+token1, nil, nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /s/%s status = %d, want 200", token1, res.StatusCode)
	}
	assertPublicSharePrivacyHeaders(t, res)
	pageHTML := string(pageBody)
	if !strings.Contains(pageHTML, "Quarterly &amp; Report.html") ||
		!strings.Contains(pageHTML, "Shared via Outpost") ||
		!strings.Contains(pageHTML, `name="referrer" content="no-referrer"`) ||
		strings.Contains(pageHTML, "og:image") ||
		strings.Contains(pageHTML, "twitter:image") ||
		strings.Contains(pageHTML, "secret-body-excerpt") ||
		strings.Contains(pageHTML, f.alice.Email) ||
		strings.Contains(pageHTML, "Files/") {
		t.Fatalf("unexpected /s/<token> HTML unfurl: %s", pageHTML)
	}

	// Download serves attachment + sandbox CSP + nosniff + Range passthrough.
	res, dlBody := doJSONReq(t, f.ti, http.MethodGet, pub.DownloadURL, nil, nil, nil)
	assertAccountStatus(t, res, dlBody, http.StatusOK, "")
	assertPublicSharePrivacyHeaders(t, res)
	if !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment;") {
		t.Fatalf("Content-Disposition = %q, want attachment", res.Header.Get("Content-Disposition"))
	}
	if res.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
		t.Fatalf("Content-Security-Policy = %q", res.Header.Get("Content-Security-Policy"))
	}
	if res.Header.Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("Content-Type = %q, want application/octet-stream", res.Header.Get("Content-Type"))
	}
	if string(dlBody) != "<script>alert('xss')</script>secret-body-excerpt" {
		t.Fatalf("unexpected downloaded bytes: %q", dlBody)
	}
	etag := res.Header.Get("ETag")
	res, partial := doJSONReq(t, f.ti, http.MethodGet, pub.DownloadURL, nil, nil, map[string]string{
		"Range":    "bytes=0-7",
		"If-Range": etag,
	})
	if res.StatusCode != http.StatusPartialContent || string(partial) != "<script>" {
		t.Fatalf("range download status=%d body=%q", res.StatusCode, partial)
	}
	assertPublicSharePrivacyHeaders(t, res)

	// At the exact deadline, expiry is final even if an owner tries to edit it.
	f.ti.Clock.Advance(2 * time.Hour)
	assertPublicUnavailable(t, f.ti, token1)
	for _, patch := range []map[string]any{
		{"expires_at": exp1.Add(time.Hour)},
		{"clear_expiration": true},
		{"label": "After expiry"},
	} {
		res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link1.ID, patch, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, http.StatusConflict, "share_expired")
		assertPublicUnavailable(t, f.ti, token1)
	}
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link1.ID); got.Status != shares.StatusExpired ||
		got.ExpiresAt == nil || !got.ExpiresAt.Equal(exp1) || got.Label != link1.Label || got.CanCopy || got.URL != "" {
		t.Fatalf("expired link changed or is still copyable: %+v", got)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token2, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	// Revoke link2 independently; revoked link cannot be edited and returns generic 404.
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, sharesAPIPath+"/"+link2.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPublicUnavailable(t, f.ti, token2)
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, sharesAPIPath+"/"+link2.ID, map[string]string{"label": "Nope"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusConflict, "share_revoked")

	archived := listShareLinksForTest(t, f.ti, f.aliceCookie, "?lifecycle=archived&item_id="+report.ID)
	byID := make(map[string]shares.ShareLink)
	for _, item := range archived.Items {
		byID[item.ID] = item
	}
	revoked, expired := byID[link2.ID], byID[link1.ID]
	if len(archived.Items) != 2 || revoked.Status != shares.StatusRevoked ||
		revoked.RevokedAt == nil || !revoked.RevokedAt.Equal(exp1) ||
		expired.Status != shares.StatusExpired || expired.ExpiresAt == nil || !expired.ExpiresAt.Equal(exp1) {
		t.Fatalf("archive lacks effective dates: %+v", archived)
	}
	if got := listShareLinksForTest(t, f.ti, f.aliceCookie, "?lifecycle=current&include_revoked=true&item_id="+report.ID); len(got.Items) != 0 {
		t.Fatalf("current listing includes archived links: %+v", got)
	}

	// Metadata-only audit logs record share lifecycle without leaking filenames, labels, or tokens.
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/security/activity", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	activityText := string(raw)
	for _, action := range []string{"share.created", "share.updated", "share.revoked"} {
		if !strings.Contains(activityText, action) {
			t.Fatalf("expected %q in user security activity: %s", action, activityText)
		}
	}
	for _, secret := range []string{token1, token2, report.Name, "Board copy", "External auditor"} {
		if strings.Contains(activityText, secret) {
			t.Fatalf("audit activity leaked sensitive value %q: %s", secret, activityText)
		}
	}

	// Verify OAuth Bearer scope enforcement: workspace:read allows GET, blocks writes.
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("oauth token exchange failed: %d", status)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, sharesAPIPath+"?item_id="+report.ID, nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{"item_id": report.ID}, nil, bearer(tokens.Access))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "insufficient_scope")
}

func TestShareLinksPreservedAcrossReplaceAndMovesAndRevokedOnTrashAndDelete(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	project := driveCreateFolder(t, f, filesFolder.ID, "Project", nil)

	// Upload v1 via simple upload endpoint, share it, then replace in place with If-Match.
	res, raw := doJSONReq(t, f.ti, http.MethodPost,
		driveUploadPath+"?parent_id="+project.ID+"&name=Spec.txt",
		rawRequestBody{contentType: "application/octet-stream", bytes: []byte("version one")},
		f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	etagV1 := res.Header.Get("ETag")
	spec := decodeIsolation[struct {
		ID string `json:"id"`
	}](t, raw)

	link := createShareLinkForTest(t, f, spec.ID, "")
	token := extractShareToken(t, link.URL)

	replaceHeaders := sameOriginHeaders(f.ti)
	replaceHeaders["If-Match"] = etagV1
	res, raw = doJSONReq(t, f.ti, http.MethodPost,
		driveUploadPath+"?parent_id="+project.ID+"&name=Spec.txt&collision=replace",
		rawRequestBody{contentType: "application/octet-stream", bytes: []byte("version two updated")},
		f.aliceCookie, replaceHeaders)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	res, dl := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, nil)
	assertAccountStatus(t, res, dl, http.StatusOK, "")
	if string(dl) != "version two updated" {
		t.Fatalf("replaced file bytes = %q, want version two updated", dl)
	}

	// Rename inside Outpost: link survives and reflects new filename.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, driveItemsPath+"/"+spec.ID,
		map[string]string{"name": "Spec-v2.txt"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if pub := decodeIsolation[shares.PublicShare](t, raw); pub.Name != "Spec-v2.txt" {
		t.Fatalf("renamed file public name = %q, want Spec-v2.txt", pub.Name)
	}
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); got.Label != "" || got.ItemName != "Spec-v2.txt" {
		t.Fatalf("unnamed link did not retain a blank label and current target name: %+v", got)
	}

	// External move with temporary disappearance: immediately returns 404 while missing,
	// then resumes under the new name after reconciliation matches content hash.
	// The item stays missing, not deleted, until the test brings its bytes back.
	f.ti.Instance.Drive().SetLocalMissingGrace(driveMissingHeld)
	detached := filepath.Join(t.TempDir(), "moved-out.txt")
	if err := os.Rename(filepath.Join(root, "Files", "Project", "Spec-v2.txt"), detached); err != nil {
		t.Fatal(err)
	}
	// Immediate denial even before watcher scan finishes.
	assertPublicUnavailable(t, f.ti, token)
	eventuallyDrive(t, "owner sees target_missing during grace window", func() bool {
		return getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID).Status == shares.StatusTargetMissing
	})
	// Re-create with same bytes in Project folder within grace window -> reconciled by size+hash.
	// Write the copy outside Drive and rename it in whole: a scan that saw the
	// file created but still empty would index it as a new item.
	copied := filepath.Join(filepath.Dir(detached), "copied.txt")
	driveFixtureFile(t, copied, []byte("version two updated"))
	if err := os.Rename(copied, filepath.Join(root, "Files", "Project", "Spec-v3.txt")); err != nil {
		t.Fatal(err)
	}
	eventuallyDrive(t, "matched external move restores share link", func() bool {
		got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
		if got.Status == shares.StatusRevoked {
			t.Fatalf("a scan deleted the missing item inside its held grace window: %+v", got)
		}
		return got.Status == shares.StatusActive
	})
	// The final deletion below needs the real window to run out.
	f.ti.Instance.Drive().SetLocalMissingGrace(drive.LocalMissingGrace)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if pub := decodeIsolation[shares.PublicShare](t, raw); pub.Name != "Spec-v3.txt" {
		t.Fatalf("externally moved file public name = %q, want Spec-v3.txt", pub.Name)
	}

	// Check Trash impact on ancestor folder: counts descendant file's active link!
	res, raw = doJSONReq(t, f.ti, http.MethodPost, driveTrashPath+"/impact",
		trashSelection(project.ID), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	impact := decodeIsolation[shares.TrashImpact](t, raw)
	if impact.ActiveShareCount != 1 || impact.AffectedItemCount != 1 {
		t.Fatalf("unexpected ancestor folder Trash impact: %+v", impact)
	}

	// Trashing the ancestor folder immediately and permanently revokes descendant Share Links.
	trashDriveSelection(t, f, project.ID)
	assertPublicUnavailable(t, f.ti, token)
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); got.Status != shares.StatusRevoked || got.RevokedReason != "trashed" {
		t.Fatalf("descendant link after folder trash = %+v, want revoked/trashed", got)
	}

	// Restoring the folder keeps restored descendants strictly private.
	restoreDriveItem(t, f, project.ID)
	assertPublicUnavailable(t, f.ti, token)
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); got.Status != shares.StatusRevoked {
		t.Fatalf("restored item reactivated old link: %+v", got)
	}

	// External final deletion: grace window expires -> permanently revokes link,
	// and recreating a file at the same path gets a new item_id and never reactivates the link.
	doomed, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, filesFolder.ID, "Ephemeral.txt", strings.NewReader("temporary"))
	if err != nil {
		t.Fatal(err)
	}
	doomedLink := createShareLinkForTest(t, f, doomed.ID, "")
	doomedToken := extractShareToken(t, doomedLink.URL)
	if err := os.Remove(filepath.Join(root, "Files", "Ephemeral.txt")); err != nil {
		t.Fatal(err)
	}
	assertPublicUnavailable(t, f.ti, doomedToken)
	var doomedStatus string
	eventuallyDrive(t, "a scan notices the deleted target", func() bool {
		doomedStatus = getShareLinkForTest(t, f.ti, f.aliceCookie, doomedLink.ID).Status
		return doomedStatus == shares.StatusTargetMissing || doomedStatus == shares.StatusRevoked
	})
	if doomedStatus == shares.StatusTargetMissing {
		// Wait for a scan that began after the grace window, however slow
		// the runner, instead of guessing how long the scans take.
		var missingSince int64
		err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT missing_since FROM drive_items WHERE id = ?", doomed.ID).Scan(&missingSince)
		switch {
		case err == nil:
			awaitDriveScanStartedAfter(t, f.ti, f.aliceCookie, time.Unix(0, missingSince).Add(drive.LocalMissingGrace))
		case !errors.Is(err, sql.ErrNoRows): // A scan may expire the item first.
			t.Fatal(err)
		}
	}
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, doomedLink.ID); got.Status != shares.StatusRevoked || got.RevokedReason != "target_deleted" || got.ItemName != "" {
		t.Fatalf("link after final external deletion = %+v, want revoked/target_deleted without a target name", got)
	}
	driveFixtureFile(t, filepath.Join(root, "Files", "Ephemeral.txt"), []byte("brand new file at same path"))
	scanDriveDownloads(t, f.ti)
	assertPublicUnavailable(t, f.ti, doomedToken)
}

func TestShareLinkSurvivesLocalIdentityUpgradeAndMoveButNotInodeReuse(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	dataDir := f.ti.DataDir
	const original = "shared bytes"
	file := seedDownloadFile(t, f, "original.txt", original)
	link := createShareLinkForTest(t, f, file.ID, "Report")
	token := extractShareToken(t, link.URL)
	publicDownload := "/api/v1/public/shares/" + token + "/download"
	var identity string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT local_identity FROM drive_items WHERE id = ?", file.ID).Scan(&identity); err != nil {
		t.Fatal(err)
	}
	legacy, _, hasIncarnation := strings.Cut(identity, "@")

	// Simulate a pre-upgrade index with the original device/inode encoding.
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	setStoppedDriveIdentity(t, dataDir, file.ID, legacy)
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	if got := getDriveItem(t, f.ti, f.aliceCookie, file.ID); got.Name != file.Name {
		t.Fatalf("upgraded item = %+v, want %s", got, file.Name)
	}
	res, body := doJSONReq(t, f.ti, http.MethodGet, publicDownload, nil, nil, nil)
	assertAccountStatus(t, res, body, http.StatusOK, "")

	// A recognized incarnation preserves an offline move even if the bytes
	// change before the same scan. With only a legacy identity, content must match.
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	moved := filepath.Join(root, "moved.txt")
	if err := os.Rename(filepath.Join(root, file.Name), moved); err != nil {
		t.Fatal(err)
	}
	sharedBytes := original
	if hasIncarnation {
		sharedBytes = "shared bytes after the local move and edit"
		driveFixtureFile(t, moved, []byte(sharedBytes))
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	if got := getDriveItem(t, f.ti, f.aliceCookie, file.ID); got.Name != "moved.txt" {
		t.Fatalf("moved item = %+v, want moved.txt", got)
	}
	res, body = doJSONReq(t, f.ti, http.MethodGet, publicDownload, nil, nil, nil)
	assertAccountStatus(t, res, body, http.StatusOK, "")
	if string(body) != sharedBytes {
		t.Fatalf("moved Share Link downloaded %q, want %q", body, sharedBytes)
	}

	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(moved); err != nil {
		t.Fatal(err)
	}
	replacement := filepath.Join(root, "private-copy.txt")
	if hasIncarnation {
		// Replay an inode reuse regardless of how the filesystem allocates
		// inode numbers. Even identical bytes are unrelated in this case.
		driveFixtureFile(t, replacement, []byte(sharedBytes))
		info, err := os.Lstat(replacement)
		if err != nil {
			t.Fatal(err)
		}
		stat := info.Sys().(*syscall.Stat_t)
		setStoppedDriveIdentity(t, dataDir, file.ID, fmt.Sprintf("%d:%d@1:1", uint64(stat.Dev), stat.Ino))
	} else {
		driveFixtureFile(t, replacement, []byte("unrelated private bytes"))
	}
	f.ti = testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	waitDriveWatch(t, f.ti, f.aliceCookie, "watch", "ready", time.Time{})
	if got := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "private-copy.txt"); got.ID == file.ID {
		t.Fatalf("replacement inherited the deleted item's ID %s", got.ID)
	}
	res, body = doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+file.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, body, http.StatusNotFound, "not_found")
	assertPublicUnavailable(t, f.ti, token)
	eventuallyDrive(t, "deletion revokes the old Share Link", func() bool {
		got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
		return got.Status == shares.StatusRevoked && got.RevokedReason == "target_deleted"
	})
}

func setStoppedDriveIdentity(t *testing.T, dataDir, itemID, identity string) {
	t.Helper()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	_, updateErr := store.Writer().ExecContext(t.Context(), "UPDATE drive_items SET local_identity = ? WHERE id = ?", identity, itemID)
	if closeErr := store.Close(); updateErr != nil || closeErr != nil {
		t.Fatalf("set stored Drive identity: %v, close: %v", updateErr, closeErr)
	}
}

func TestShareLinksOwnerSuspensionDeletionAndMasterKeyRecovery(t *testing.T) {
	t.Parallel()
	key1Bytes := make([]byte, 32)
	key2Bytes := make([]byte, 32)
	_, _ = rand.Read(key1Bytes)
	_, _ = rand.Read(key2Bytes)
	key1 := "k1:" + base64.StdEncoding.EncodeToString(key1Bytes)
	key2 := "k2:" + base64.StdEncoding.EncodeToString(key2Bytes)

	f := newIsolationFixture(t, testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": key1}))
	file := seedDownloadFile(t, f, "Manual.txt", "owner lifecycle content")
	link := createShareLinkForTest(t, f, file.ID, "Pre-reset link")
	token := extractShareToken(t, link.URL)

	// Suspending owner pauses links immediately; unsuspending resumes active links.
	res, raw := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID,
		map[string]string{"status": "suspended"}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertPublicUnavailable(t, f.ti, token)

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID,
		map[string]string{"status": "active"}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, dl := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, nil)
	assertAccountStatus(t, res, dl, http.StatusOK, "")
	if string(dl) != "owner lifecycle content" {
		t.Fatalf("download after unsuspension = %q", dl)
	}

	// Master Key loss & offline recovery: existing link remains resolvable and revocable
	// via token_hash, losing only encrypted URL copy; newly created links copy normally.
	dataDir := f.ti.DataDir
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	ring2, err := crypto.ParseKeyRing(key2)
	if err != nil {
		t.Fatal(err)
	}
	result, err := crypto.ResetUnreadableOffline(t.Context(), store, ring2)
	ring2.Zeroize()
	_ = store.Close()
	if err != nil || result.ShareLinkCopies != 1 {
		t.Fatalf("ResetUnreadableOffline = %+v, err = %v", result, err)
	}

	f.ti = testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithEnv(map[string]string{"OUTPOST_MASTER_KEY": key2}),
	)
	f.adminCookie = loginAccount(t, f.ti, "admin", isolationPassword)
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)

	// Pre-reset link still serves anonymously via token_hash!
	res, dl = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, nil)
	assertAccountStatus(t, res, dl, http.StatusOK, "")
	if string(dl) != "owner lifecycle content" {
		t.Fatalf("pre-reset link download after Master Key recovery = %q", dl)
	}
	// Owner sees active link with can_copy=false and empty URL, and can still revoke it.
	recoveredView := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
	if recoveredView.Status != shares.StatusActive || recoveredView.CanCopy || recoveredView.URL != "" {
		t.Fatalf("pre-reset link view after Master Key recovery = %+v", recoveredView)
	}
	// New link created after recovery uses the fresh DEK and is copyable.
	postReset := createShareLinkForTest(t, f, file.ID, "Post-reset link")
	if !postReset.CanCopy || postReset.URL == "" {
		t.Fatalf("post-reset link should be copyable: %+v", postReset)
	}
	postToken := extractShareToken(t, postReset.URL)
	// Revoke pre-reset link by ID.
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, sharesAPIPath+"/"+link.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPublicUnavailable(t, f.ti, token)

	// Deleting owner permanently purges all Share Links.
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.alice.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPublicUnavailable(t, f.ti, postToken)
	var remaining int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT COUNT(*) FROM share_links WHERE user_id = ?", f.alice.ID).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("expected 0 share_links after owner deletion, got %d", remaining)
	}
}

func TestShareLinkExpiryPolicyConfigPrecedence(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	file := seedDownloadFile(t, f, "Policy.txt", "governed content")
	const key = "shares_max_lifetime_hours"
	const endpoint = "/api/v1/admin/settings"
	for _, bad := range []int{-1, 3_000_000} {
		res, raw := doJSONReq(t, f.ti, http.MethodPatch, endpoint, map[string]int{key: bad}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "validation_failed")
	}
	res, raw := doJSONReq(t, f.ti, http.MethodPatch, endpoint, map[string]int{key: 5}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	var metadata string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT metadata_json FROM audit_logs
		WHERE action = 'admin.share_expiry_policy_updated' AND workspace_id = ? AND actor_id = ? AND target_type = 'instance'`,
		f.admin.WorkspaceID, f.admin.ID).Scan(&metadata); err != nil || metadata != `{"max_lifetime_hours":5}` {
		t.Fatalf("policy audit = %s, err = %v", metadata, err)
	}
	dataDir := f.ti.DataDir
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatal(err)
	}
	toml := testutil.WithTOMLBytes([]byte("[shares]\nmax_lifetime_hours = 3\n"))
	for _, tc := range []struct {
		source string
		hours  int
		opts   []testutil.Option
	}{
		{"env", 0, []testutil.Option{toml, testutil.WithEnv(map[string]string{"OUTPOST_SHARES_MAX_LIFETIME_HOURS": "0"})}},
		{"toml", 3, []testutil.Option{toml}},
		{"db", 5, nil},
	} {
		t.Run(tc.source, func(t *testing.T) {
			f := f
			f.ti = testutil.NewTestInstance(t, append([]testutil.Option{testutil.WithDataDir(dataDir)}, tc.opts...)...)
			f.adminCookie = loginAccount(t, f.ti, "admin", isolationPassword)
			f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
			res, raw := doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, f.adminCookie, nil)
			assertAccountStatus(t, res, raw, http.StatusOK, "")
			rows := decodeIsolation[struct {
				Settings []settings.GeneralSetting `json:"settings"`
			}](t, raw).Settings
			locked := tc.source != "db"
			i := slices.IndexFunc(rows, func(setting settings.GeneralSetting) bool { return setting.Key == "shares.max_lifetime_hours" })
			if i < 0 {
				t.Fatal("missing Share Link policy setting")
			}
			if setting := rows[i]; string(setting.Source) != tc.source || setting.Value != float64(tc.hours) || setting.Locked != locked || setting.ManagedByConfig != locked {
				t.Fatalf("effective policy = %+v", setting)
			}
			if locked {
				res, raw = doJSONReq(t, f.ti, http.MethodPatch, endpoint, map[string]int{key: 7}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, res, raw, http.StatusConflict, "managed_by_config")
			}
			link := createShareLinkForTest(t, f, file.ID, tc.source)
			if tc.hours == 0 {
				if link.ExpiresAt != nil {
					t.Fatalf("zero override must remove the cap, got %s", link.ExpiresAt)
				}
			} else if want := f.ti.Clock.Now().Add(time.Duration(tc.hours) * time.Hour); link.ExpiresAt == nil || !link.ExpiresAt.Equal(want) {
				t.Fatalf("expiration = %v, want %s", link.ExpiresAt, want)
			}
		})
	}
}

func TestAdminRevokeUserShareLinks(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const filename = "alice-private-note.md"
	const content = "# A private title\n\nPrivate payload"
	const password = "private share password"
	file := seedDownloadFile(t, f, filename, content)
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
		"item_id": file.ID, "password": password, "label": "Private password link",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	protected := decodeIsolation[shares.ShareLink](t, raw)
	other := createShareLinkForTest(t, f, file.ID, "Private sibling link")
	bob := f
	bob.alice, bob.aliceCookie = f.bob, f.bobCookie
	bobFile := seedDownloadFile(t, bob, "bob-file.txt", "unrelated bytes")
	bobLink := createShareLinkForTest(t, bob, bobFile.ID, "Bob's link")
	f.ti.Clock.Advance(16 * time.Minute)
	public := "/api/v1/public/shares/" + extractShareToken(t, protected.URL)
	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock",
		map[string]string{"password": password}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	if len(res.Cookies()) != 1 {
		t.Fatal("expected an unlock cookie")
	}
	unlock := res.Cookies()[0]
	assertUnlocked := func() {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodGet, public+"/download", nil, unlock, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		if string(raw) != content {
			t.Fatalf("unlocked download = %q", raw)
		}
	}
	assertUnlocked()

	adminSession := f.adminCookie
	endpoint := adminUserPath + "/" + f.alice.ID + "/share-links/revoke"
	revoke := func(cookie *http.Cookie, status int, code string) {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodPost, endpoint, nil, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, status, code)
		if status == http.StatusNoContent && len(raw) != 0 {
			t.Fatalf("Admin revocation disclosed a response body: %s", raw)
		}
	}
	revoke(f.bobCookie, http.StatusForbidden, "admin_required")
	revoke(adminSession, http.StatusForbidden, "step_up_required")
	assertUnlocked()
	stepUpAccount(t, f.ti, adminSession, isolationPassword)
	revoke(adminSession, http.StatusNoContent, "")
	revoke(adminSession, http.StatusNoContent, "")

	for _, path := range []string{public, public + "/download"} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, unlock, nil)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock",
		map[string]string{"password": password}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	if len(res.Cookies()) != 0 {
		t.Fatal("revoked link issued a new unlock cookie")
	}
	assertPublicUnavailable(t, f.ti, extractShareToken(t, other.URL))
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+extractShareToken(t, bobLink.URL)+"/download", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if string(raw) != "unrelated bytes" {
		t.Fatalf("unrelated link download = %q", raw)
	}
	for _, link := range []shares.ShareLink{protected, other} {
		if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); got.Status != shares.StatusRevoked || got.URL != "" || got.CanCopy {
			t.Fatalf("owner sees a usable link after revocation: %+v", got)
		}
	}
	for _, path := range []string{sharesAPIPath + "/" + protected.ID, sharesAPIPath + "?item_id=" + file.ID, itemDownloadPath(file.ID)} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, adminSession, nil)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "not_found")
	}
	for _, cookie := range []*http.Cookie{f.aliceCookie, adminSession, f.bobCookie} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?pillars=shares", nil, cookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		want := map[string]bool{}
		if cookie == f.aliceCookie {
			want[protected.ID], want[other.ID] = true, true
		}
		for _, change := range decodeIsolation[httpapi.SyncChangesResponseBody](t, raw).Items {
			if change.Op == "delete" {
				if !want[change.ResourceID] {
					t.Fatalf("unexpected Share Link deletion: %+v", change)
				}
				delete(want, change.ResourceID)
			}
		}
		if len(want) != 0 {
			t.Fatalf("missing Share Link deletions: %v", want)
		}
	}
	var adminEvents int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM audit_logs
		WHERE action = 'admin.user_share_links_revoked' AND workspace_id = ? AND actor_id = ?
		AND target_type = 'user' AND target_id = ? AND metadata_json = '{"revoked_count":2}'`,
		f.admin.WorkspaceID, f.admin.ID, f.alice.ID).Scan(&adminEvents); err != nil || adminEvents != 1 {
		t.Fatalf("Admin revocation audit events = %d, err = %v", adminEvents, err)
	}

	securityActivity := func(cookie *http.Cookie) []auth.SecurityActivityItem {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/security/activity", nil, cookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		for _, secret := range []string{filename, "A private title", "Private payload", password, extractShareToken(t, protected.URL), "Private password link"} {
			if bytes.Contains(raw, []byte(secret)) {
				t.Fatalf("security activity disclosed private share metadata: %s", raw)
			}
		}
		return decodeIsolation[pagination.Page[auth.SecurityActivityItem]](t, raw).Items
	}
	for _, tc := range []struct {
		cookie *http.Cookie
		want   int
	}{{f.aliceCookie, 2}, {adminSession, 0}, {f.bobCookie, 0}} {
		var count int
		for _, event := range securityActivity(tc.cookie) {
			if event.Action == "share.revoked" {
				count++
				if event.ActorID != f.admin.ID || event.TargetID == nil || (*event.TargetID != protected.ID && *event.TargetID != other.ID) {
					t.Fatalf("unexpected owner revocation event: %+v", event)
				}
			}
		}
		if count != tc.want {
			t.Fatalf("security activity has %d revocations, want %d", count, tc.want)
		}
	}
}

func TestShareLinksInstancePauseAndRateLimits(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t,
		testutil.WithEnv(map[string]string{"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32"}),
		testutil.WithShareRateLimit(shares.RateLimitConfig{
			MaxLookupFailuresPerIP: 3,
			MaxRequestsPerIP:       50,
			Window:                 time.Minute,
		}),
	)
	file := seedDownloadFile(t, f, "Policy.txt", "governed content")
	link := createShareLinkForTest(t, f, file.ID, "Governed link")
	token := extractShareToken(t, link.URL)

	// Capabilities initially advertise share_links=true.
	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if !strings.Contains(string(raw), `"share_links":true`) {
		t.Fatalf("expected share_links:true in capabilities: %s", raw)
	}

	// Admin pauses sharing Instance-wide (audited).
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"shares_enabled": false}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if !strings.Contains(string(raw), `"share_links":false`) {
		t.Fatalf("expected share_links:false while paused: %s", raw)
	}

	// New links are blocked while paused.
	res, raw = doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath,
		map[string]string{"item_id": file.ID, "label": "Blocked"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusForbidden, "sharing_paused")

	// Existing link returns generic 404 on public endpoints, and owner sees status "paused".
	assertPublicUnavailable(t, f.ti, token)
	if got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); got.Status != shares.StatusPaused {
		t.Fatalf("owner link status while paused = %q, want paused", got.Status)
	}

	// Admin resumes sharing: link works again and both pause/resume were audited.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
		map[string]any{"shares_enabled": true}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, dl := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token+"/download", nil, nil, map[string]string{"X-Forwarded-For": "203.0.113.5"})
	assertAccountStatus(t, res, dl, http.StatusOK, "")
	if string(dl) != "governed content" {
		t.Fatalf("download after resume = %q", dl)
	}

	for _, action := range []string{"admin.sharing_paused", "admin.sharing_resumed"} {
		var count int
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			"SELECT COUNT(*) FROM audit_logs WHERE action = ?", action,
		).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 1 {
			t.Fatalf("expected 1 audit_logs row for %s, got %d", action, count)
		}
	}

	// Per-IP token probing rate limit triggers 429 + Retry-After, isolated by trusted client IP.
	attacker := map[string]string{"X-Forwarded-For": "203.0.113.10"}
	otherIP := map[string]string{"X-Forwarded-For": "203.0.113.20"}
	for range 3 {
		res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/AAAAAAAAAAAAAAAAAAAAAA", nil, nil, attacker)
		assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, attacker)
	assertAccountStatus(t, res, raw, http.StatusTooManyRequests, "rate_limited")
	if res.Header.Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header on 429")
	}
	// Another IP is unaffected.
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, otherIP)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	// Advancing clock past window lifts the rate limit.
	f.ti.Clock.Advance(61 * time.Second)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+token, nil, nil, attacker)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
}

func TestProtectedShareUnlockAndPasswordChanges(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	file := seedDownloadFile(t, f, "Private report.txt", "recipient payload")
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
		"item_id": file.ID, "password": "initial share password",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	link := decodeIsolation[shares.ShareLink](t, raw)
	if !strings.Contains(string(raw), `"password_protected":true`) || strings.Contains(string(raw), "initial share password") {
		t.Fatalf("expected protection flag and no password: %s", raw)
	}
	token := extractShareToken(t, link.URL)
	public := "/api/v1/public/shares/" + token

	res, raw = doJSONReq(t, f.ti, http.MethodGet, public, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
	assertPublicSharePrivacyHeaders(t, res)
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/download", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")

	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", map[string]string{"password": "incorrect"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
	if len(res.Cookies()) != 0 {
		t.Fatal("incorrect password issued an unlock cookie")
	}

	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", map[string]string{"password": "initial share password"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	assertPublicSharePrivacyHeaders(t, res)
	cookies := res.Cookies()
	if len(cookies) != 1 || cookies[0].Path != public || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteLaxMode || cookies[0].MaxAge <= 0 || !cookies[0].Secure {
		t.Fatalf("unexpected unlock cookie attributes: %v", res.Header.Values("Set-Cookie"))
	}
	unlock := cookies[0]

	res, raw = doJSONReq(t, f.ti, http.MethodGet, public, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if decoded := decodeIsolation[shares.PublicShare](t, raw); decoded.Name != file.Name {
		t.Fatalf("unlocked file = %q, want %q", decoded.Name, file.Name)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/download", nil, unlock, map[string]string{"Range": "bytes=0-8"})
	assertAccountStatus(t, res, raw, http.StatusPartialContent, "")
	if string(raw) != "recipient" {
		t.Fatalf("unlocked range = %q", raw)
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, "/s/"+token, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if strings.Contains(string(raw), file.Name) || !strings.Contains(string(raw), "Shared via Outpost") {
		t.Fatal("protected page should emit only a generic unfurl")
	}

	owner := sharesAPIPath + "/" + link.ID
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, owner, map[string]string{"label": "New label"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public, nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, owner, map[string]string{"password": "replacement password"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if updated := decodeIsolation[shares.ShareLink](t, raw); updated.URL != link.URL {
		t.Fatal("password change rotated the Share Link")
	}
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public+"/download", nil, unlock, nil)
	assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, owner, map[string]bool{"clear_password": true}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	res, raw = doJSONReq(t, f.ti, http.MethodGet, public, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
}

func TestShareActivityBatchesSuccessfulRecipientRequests(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	file := seedDownloadFile(t, f, "Activity.txt", "tracked bytes")
	link := createShareLinkForTest(t, f, file.ID, "Activity")
	token := extractShareToken(t, link.URL)
	public := "/api/v1/public/shares/" + token

	for _, op := range []struct {
		method, path, byteRange string
		status                  int
	}{
		{http.MethodGet, "/s/" + token, "", http.StatusOK},
		{http.MethodGet, public, "", http.StatusOK},
		{http.MethodHead, public + "/download", "", http.StatusOK},
		{http.MethodGet, public + "/download", "bytes=200-300", http.StatusRequestedRangeNotSatisfiable},
		{http.MethodGet, public + "/download", "", http.StatusOK},
	} {
		headers := map[string]string{}
		if op.byteRange != "" {
			headers["Range"] = op.byteRange
		}
		res, raw := doJSONReq(t, f.ti, op.method, op.path, nil, nil, headers)
		assertAccountStatus(t, res, raw, op.status, "")
	}
	counters := func(query string) map[string]any {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodGet, sharesAPIPath+query, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		rows := decodeIsolation[pagination.Page[map[string]any]](t, raw).Items
		if len(rows) != 1 {
			t.Fatalf("expected one owner Share Link, got %v", rows)
		}
		return rows[0]
	}
	if row := counters(""); row["view_count"] != float64(0) || row["download_count"] != float64(0) || row["last_accessed_at"] != nil {
		t.Fatalf("expected activity buffered before flush, got %v", row)
	}

	accessed := f.ti.Clock.Now().UTC().Format(time.RFC3339Nano)
	f.ti.Clock.Advance(time.Minute)
	var latestRow map[string]any
	apiclient.EventuallyDesc(t, driveWaitLimit, func() string {
		return fmt.Sprintf("one view and one download after flush, got %v", latestRow)
	}, func() bool {
		latestRow = counters("")
		return latestRow["view_count"] == float64(1) && latestRow["download_count"] == float64(1) && latestRow["last_accessed_at"] == accessed
	})
	if row := counters("?item_id=" + file.ID); row["view_count"] != float64(1) || row["download_count"] != float64(1) || row["last_accessed_at"] != accessed {
		t.Fatalf("item Share Links should report the same activity as Shared, got %v", row)
	}
	if other := listShareLinksForTest(t, f.ti, f.bobCookie, ""); len(other.Items) != 0 {
		t.Fatal("recipient activity crossed the Workspace boundary")
	}
}

func TestShareUnlocksExpireAndStayInvalidAfterPolicyChanges(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32"}))
	file := seedDownloadFile(t, f, "Policy report.txt", "private file")
	password := map[string]string{"password": "policy share password"}
	create := func() string {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
			"item_id": file.ID, "password": password["password"],
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, http.StatusCreated, "")
		return extractShareToken(t, decodeIsolation[shares.ShareLink](t, raw).URL)
	}
	token := create()
	sibling := create()
	public := "/api/v1/public/shares/" + token
	download := public + "/download"
	unlock := func(secure bool) *http.Cookie {
		t.Helper()
		headers := sameOriginHeaders(f.ti)
		if secure {
			headers["X-Forwarded-Proto"] = "https"
			headers["Origin"] = strings.Replace(headers["Origin"], "http:", "https:", 1)
		}
		res, raw := doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", password, nil, headers)
		assertAccountStatus(t, res, raw, http.StatusNoContent, "")
		cookies := res.Cookies()
		if len(cookies) != 1 || cookies[0].Secure != secure {
			t.Fatalf("unexpected Secure policy on unlock cookie: %v", res.Header.Values("Set-Cookie"))
		}
		return cookies[0]
	}
	assertLocked := func(path string, cookie *http.Cookie) {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
		assertAccountStatus(t, res, raw, http.StatusUnauthorized, "share_locked")
	}
	assertLive := func(cookie *http.Cookie) {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodGet, download, nil, cookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
	}

	cookie := unlock(true)
	assertLive(cookie)
	assertLocked("/api/v1/public/shares/"+sibling, cookie)
	tampered := *cookie
	tampered.Value += "x"
	assertLocked(download, &tampered)

	f.ti.Clock.Advance(31 * time.Minute)
	assertLocked(download, cookie)
	cookie = unlock(false)

	// Reauthenticate after advancing the fake clock beyond the Admin step-up window.
	f.adminCookie = loginAccount(t, f.ti, "admin", isolationPassword)
	for _, enabled := range []bool{false, true} {
		res, raw := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings",
			map[string]bool{"shares_enabled": enabled}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		if !enabled {
			assertPublicUnavailable(t, f.ti, token)
			res, raw := doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", password, nil, sameOriginHeaders(f.ti))
			assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
		}
	}
	assertLocked(download, cookie)
	cookie = unlock(false)
	assertLive(cookie)

	for _, ownerStatus := range []string{"suspended", "active"} {
		res, raw := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID,
			map[string]string{"status": ownerStatus}, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		if ownerStatus == "suspended" {
			res, raw := doJSONReq(t, f.ti, http.MethodGet, download, nil, cookie, nil)
			assertAccountStatus(t, res, raw, http.StatusNotFound, "share_unavailable")
		}
	}
	assertLocked(download, cookie)
	assertLive(unlock(false))

	// Idempotent protected Share Link create + conflict + log redaction.
	// Full 21-attempt per-IP/per-link password rate-limit matrix is covered in internal/shares/ratelimit_test.go.
	f.aliceCookie = loginAccount(t, f.ti, "alice", isolationPassword)
	idemHeaders := sameOriginHeaders(f.ti)
	idemHeaders["Idempotency-Key"] = "b32b4901-bc20-43ff-9a6b-1e523bc26c2b"
	createBody := map[string]string{"item_id": file.ID, "password": "attempt limits password"}
	res, initial := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, createBody, f.aliceCookie, idemHeaders)
	assertAccountStatus(t, res, initial, http.StatusCreated, "")
	res, replay := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, createBody, f.aliceCookie, idemHeaders)
	assertAccountStatus(t, res, replay, http.StatusCreated, "")
	if !bytes.Equal(initial, replay) {
		t.Fatal("idempotent protected Share Link was not replayed")
	}
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath,
		map[string]string{"item_id": file.ID, "password": "different valid password"}, f.aliceCookie, idemHeaders)
	assertAccountStatus(t, res, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")
	idemToken := extractShareToken(t, decodeIsolation[shares.ShareLink](t, initial).URL)
	for _, secret := range []string{token, idemToken, password["password"], createBody["password"]} {
		if strings.Contains(f.ti.Logs.String(), secret) {
			t.Fatal("public Share Link request logs disclosed a credential or token")
		}
	}
}

func TestShareLinkPasswordRevealRequiresRecentOwnerVerification(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	file := seedDownloadFile(t, f, "password-reveal.txt", "shared payload")
	const original = "custom share password"
	const replacement = "replacement share password"
	headers := sameOriginHeaders(f.ti)
	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
		"item_id": file.ID, "password": original,
	}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	link := decodeIsolation[shares.ShareLink](t, raw)
	if !link.CanRevealPassword || bytes.Contains(raw, []byte(original)) {
		t.Fatal("creation should advertise reveal without returning the password")
	}

	owner := sharesAPIPath + "/" + link.ID
	reveal := func(cookie *http.Cookie, status int, code, want string) {
		t.Helper()
		res, raw := doJSONReq(t, f.ti, http.MethodPost, owner+"/password/reveal", nil, cookie, headers)
		assertAccountStatus(t, res, raw, status, code)
		if status == http.StatusOK {
			if res.Header.Get("Cache-Control") != "private, no-store" ||
				decodeIsolation[map[string]string](t, raw)["password"] != want {
				t.Fatal("reveal should return the saved password in a non-cacheable response")
			}
		} else if bytes.Contains(raw, []byte(original)) || bytes.Contains(raw, []byte(replacement)) {
			t.Fatal("failed reveal disclosed a password")
		}
	}
	ciphertextCleared := func() {
		t.Helper()
		var cleared bool
		err := f.ti.DB.Writer().QueryRowContext(t.Context(),
			"SELECT password_ciphertext IS NULL FROM share_links WHERE id = ?", link.ID).Scan(&cleared)
		if err != nil || !cleared {
			t.Fatalf("encrypted copy was not cleared: %v", err)
		}
	}

	reveal(f.aliceCookie, http.StatusOK, "", original)
	f.ti.Clock.Advance(16 * time.Minute)
	reveal(f.aliceCookie, http.StatusForbidden, "step_up_required", "")
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	stepUpAccount(t, f.ti, f.bobCookie, isolationPassword)
	reveal(f.adminCookie, http.StatusNotFound, "not_found", "")
	reveal(f.bobCookie, http.StatusNotFound, "not_found", "")
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	reveal(f.aliceCookie, http.StatusOK, "", original)

	for _, path := range []string{sharesAPIPath, owner} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		if !bytes.Contains(raw, []byte("\"can_reveal_password\":true")) ||
			bytes.Contains(raw, []byte(original)) || bytes.Contains(raw, []byte("password_ciphertext")) {
			t.Fatal("routine responses should only advertise password reveal")
		}
	}

	// Simulate a password created before the encrypted copy column existed.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		"UPDATE share_links SET password_ciphertext = NULL WHERE id = ?", link.ID); err != nil {
		t.Fatal(err)
	}
	legacy := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
	if !legacy.PasswordProtected || legacy.CanRevealPassword {
		t.Fatal("a hash-only password must still protect the link")
	}
	reveal(f.aliceCookie, http.StatusConflict, "share_password_unavailable", "")
	public := "/api/v1/public/shares/" + extractShareToken(t, link.URL)
	res, raw = doJSONReq(t, f.ti, http.MethodPost, public+"/unlock", map[string]string{"password": original}, nil, headers)
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, owner, map[string]string{"password": replacement}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	reveal(f.aliceCookie, http.StatusOK, "", replacement)
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, owner, map[string]bool{"clear_password": true}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	reveal(f.aliceCookie, http.StatusConflict, "share_password_unavailable", "")
	ciphertextCleared()

	res, raw = doJSONReq(t, f.ti, http.MethodPatch, owner, map[string]any{
		"password": replacement, "expires_at": f.ti.Clock.Now().Add(time.Minute),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	f.ti.Clock.Advance(time.Minute)
	if expired := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID); expired.Status != shares.StatusExpired || expired.CanRevealPassword {
		t.Fatal("the Archive must not advertise password reveal")
	}
	reveal(f.aliceCookie, http.StatusConflict, "share_expired", "")
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, owner, nil, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
	reveal(f.aliceCookie, http.StatusConflict, "share_password_unavailable", "")
	ciphertextCleared()
	if logs := f.ti.Logs.String(); strings.Contains(logs, original) || strings.Contains(logs, replacement) {
		t.Fatal("logs disclosed a Share Link password")
	}
}

func TestPublicShareLinksAndPreviewNeverExposeDriveTags(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	folder := driveCreateFolder(t, f, "", "Shared Folder", nil)
	child := successfulUpload(t, f, folder.ID, "brief.txt", []byte("Public brief content"), nil).Item
	single := successfulUpload(t, f, "", "handout.txt", []byte("Public handout content"), nil).Item

	const (
		secretFolderTag = "private-client-folder-tag"
		secretChildTag  = "private-child-review-tag"
		secretFileTag   = "private-handout-secret-tag"
	)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, folder.ID, []string{secretFolderTag}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, child.ID, []string{secretChildTag}, false)
	setDriveItemTagsHTTP(t, f, f.aliceCookie, single.ID, []string{secretFileTag}, false)

	fileShare := createShareLinkForTest(t, f, single.ID, "Handout")
	fileToken := extractShareToken(t, fileShare.URL)
	folderShare := createShareLinkForTest(t, f, folder.ID, "Folder")
	folderToken := extractShareToken(t, folderShare.URL)

	assertNoTagLeak := func(label string, raw []byte) {
		t.Helper()
		for _, secret := range []string{secretFolderTag, secretChildTag, secretFileTag, `"tags"`, `"explicit_tags"`, `"content_tags"`} {
			if bytes.Contains(raw, []byte(secret)) {
				t.Fatalf("%s leaked %s: %s", label, secret, raw)
			}
		}
	}

	// 1. Public Share Link HTML pages (/s/{token}) never expose Drive tags.
	for _, endpoint := range []string{"/s/" + fileToken, "/s/" + folderToken} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, nil, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		assertPublicSharePrivacyHeaders(t, res)
		assertNoTagLeak("GET "+endpoint, raw)
	}

	// 2. Public Share Link JSON endpoints (/api/v1/public/shares/{token}*) never expose Drive tags.
	for _, endpoint := range []string{
		"/api/v1/public/shares/" + fileToken,
		"/api/v1/public/shares/" + fileToken + "/metadata",
		"/api/v1/public/shares/" + folderToken,
		"/api/v1/public/shares/" + folderToken + "/entries",
		"/api/v1/public/shares/" + folderToken + "/metadata?path=brief.txt",
	} {
		res, raw := doJSONReq(t, f.ti, http.MethodGet, endpoint, nil, nil, nil)
		assertAccountStatus(t, res, raw, http.StatusOK, "")
		assertPublicSharePrivacyHeaders(t, res)
		assertNoTagLeak("GET "+endpoint, raw)
	}

	// 3. PreviewDetails / GET /api/v1/drive/items/{id}/metadata never includes Drive tags.
	res, raw := doJSONReq(t, f.ti, http.MethodGet, driveItemsPath+"/"+single.ID+"/metadata", nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertNoTagLeak("GET /api/v1/drive/items/{id}/metadata", raw)
}
