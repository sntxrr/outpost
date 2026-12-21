package app_test

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/hkdf"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

type testutilInstance = testutil.TestInstance

func init() {
	registerAdminContentCheck("admin_web_push_settings", func(t *testing.T, f adminContentFixture) []byte {
		// Plant a private Workspace marker in Alice's push subscription label and endpoint path.
		sub, _, _ := createTestPushSubscriptionHTTP(
			t, f.ti, f.aliceCookie,
			"https://fcm.googleapis.com/fcm/send/private-"+f.markers.DAVHandle,
			"Browser "+f.markers.MailSubject,
		)
		body := f.getAdmin(t, "/api/v1/admin/settings")
		for name, leak := range map[string]string{
			"subscription id": sub.ID,
			"endpoint host":   "fcm.googleapis.com",
			"vapid key":       "internal.web_push.vapid_key",
		} {
			if bytes.Contains(body, []byte(leak)) {
				t.Errorf("Admin settings leaked %s: %s", name, body)
			}
		}
		return body
	})
}

type capturedPushRequest struct {
	Host            string
	Path            string
	Authorization   string
	ContentEncoding string
	ContentType     string
	TTL             string
	Urgency         string
	Body            []byte
}

type fakePushService struct {
	srv      *httptest.Server
	caCert   *x509.Certificate
	rootCAs  *x509.CertPool
	mu       sync.Mutex
	requests []capturedPushRequest
	notify   chan capturedPushRequest
	handler  func(w http.ResponseWriter, r *http.Request, body []byte)
}

func newFakePushService(t *testing.T, hosts []string, handler func(w http.ResponseWriter, r *http.Request, body []byte)) *fakePushService {
	t.Helper()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Fake Push Test CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatal(err)
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: hosts[0]},
		DNSNames:     hosts,
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	tlsCert := tls.Certificate{
		Certificate: [][]byte{leafDER, caDER},
		PrivateKey:  leafKey,
	}
	pool := x509.NewCertPool()
	pool.AddCert(caCert)

	fp := &fakePushService{
		caCert:  caCert,
		rootCAs: pool,
		notify:  make(chan capturedPushRequest, 64),
		handler: handler,
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		rec := capturedPushRequest{
			Host:            r.Host,
			Path:            r.URL.Path,
			Authorization:   r.Header.Get("Authorization"),
			ContentEncoding: r.Header.Get("Content-Encoding"),
			ContentType:     r.Header.Get("Content-Type"),
			TTL:             r.Header.Get("TTL"),
			Urgency:         r.Header.Get("Urgency"),
			Body:            body,
		}
		fp.mu.Lock()
		fp.requests = append(fp.requests, rec)
		fp.mu.Unlock()
		if fp.handler != nil {
			fp.handler(w, r, body)
		} else {
			w.WriteHeader(http.StatusCreated)
		}
		select {
		case fp.notify <- rec:
		default:
		}
	}))
	srv.TLS = &tls.Config{
		Certificates: []tls.Certificate{tlsCert},
		NextProtos:   []string{"http/1.1"},
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	fp.srv = srv
	return fp
}

func (f *fakePushService) network(hosts []string) outbound.Network {
	allowed := make(map[string]struct{}, len(hosts))
	for _, h := range hosts {
		allowed[strings.ToLower(strings.TrimSuffix(h, "."))+"."] = struct{}{}
	}
	targetAddr := f.srv.Listener.Addr().String()
	return outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if _, ok := allowed[strings.ToLower(host)]; !ok {
				return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
			}
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, network, targetAddr)
		},
		RootCAs: f.rootCAs,
	}
}

// mergeNetwork combines base (e.g. fakemail or Dovecot interop) with this fake
// push service so outbound push requests route to f while mail traffic routes
// to base, with both TLS CAs trusted.
func (f *fakePushService) mergeNetwork(base outbound.Network, hosts []string) outbound.Network {
	const pushFakeIP = "93.184.216.200"
	allowed := make(map[string]struct{}, len(hosts))
	for _, h := range hosts {
		allowed[strings.ToLower(strings.TrimSuffix(h, "."))+"."] = struct{}{}
	}
	targetAddr := f.srv.Listener.Addr().String()
	var pool *x509.CertPool
	if base.RootCAs != nil {
		pool = base.RootCAs.Clone()
	} else {
		pool = x509.NewCertPool()
	}
	pool.AddCert(f.caCert)
	return outbound.Network{
		LookupIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			if _, ok := allowed[strings.ToLower(host)]; ok {
				return []netip.Addr{netip.MustParseAddr(pushFakeIP)}, nil
			}
			if base.LookupIP != nil {
				return base.LookupIP(ctx, network, host)
			}
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		},
		Dial: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if host, _, err := net.SplitHostPort(addr); err == nil && host == pushFakeIP {
				return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, network, targetAddr)
			}
			if base.Dial != nil {
				return base.Dial(ctx, network, addr)
			}
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, network, addr)
		},
		LookupSRV: base.LookupSRV,
		RootCAs:   pool,
	}
}

func (f *fakePushService) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.requests)
}

func (f *fakePushService) waitForPath(t *testing.T, wantPath string, wantCount int) []capturedPushRequest {
	t.Helper()
	for {
		f.mu.Lock()
		var matched []capturedPushRequest
		for _, r := range f.requests {
			if r.Path == wantPath {
				matched = append(matched, r)
			}
		}
		f.mu.Unlock()
		if len(matched) >= wantCount {
			return matched
		}
		select {
		case <-f.notify:
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for %d push requests to %s (got %d)", wantCount, wantPath, len(matched))
		}
	}
}

func decryptPushCiphertext(t *testing.T, uaPriv *ecdh.PrivateKey, authSecret, body []byte) []byte {
	t.Helper()
	if len(body) < 16+4+1+65+17 {
		t.Fatalf("ciphertext too short: %d bytes", len(body))
	}
	salt := body[0:16]
	_ = binary.BigEndian.Uint32(body[16:20])
	idLen := int(body[20])
	asPubBytes := body[21 : 21+idLen]
	enc := body[21+idLen:]

	asPub, err := ecdh.P256().NewPublicKey(asPubBytes)
	if err != nil {
		t.Fatalf("parse ephemeral pubkey: %v", err)
	}
	ecdhSecret, err := uaPriv.ECDH(asPub)
	if err != nil {
		t.Fatalf("ECDH: %v", err)
	}
	keyInfo := append([]byte("WebPush: info\x00"), uaPriv.PublicKey().Bytes()...)
	keyInfo = append(keyInfo, asPubBytes...)
	ikm := make([]byte, 32)
	if _, err := io.ReadFull(hkdf.New(sha256.New, ecdhSecret, authSecret, keyInfo), ikm); err != nil {
		t.Fatal(err)
	}
	prk := hkdf.Extract(sha256.New, ikm, salt)
	cek := make([]byte, 16)
	if _, err := io.ReadFull(hkdf.Expand(sha256.New, prk, []byte("Content-Encoding: aes128gcm\x00")), cek); err != nil {
		t.Fatal(err)
	}
	nonce := make([]byte, 12)
	if _, err := io.ReadFull(hkdf.Expand(sha256.New, prk, []byte("Content-Encoding: nonce\x00")), nonce); err != nil {
		t.Fatal(err)
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	padded, err := gcm.Open(nil, nonce, enc, nil)
	if err != nil {
		t.Fatalf("GCM open failed: %v", err)
	}
	end := len(padded)
	for end > 0 && padded[end-1] == 0 {
		end--
	}
	if end == 0 || padded[end-1] != 0x02 {
		t.Fatal("missing RFC 8188 final record delimiter")
	}
	return padded[:end-1]
}

func verifyVAPIDHeaderForTest(t *testing.T, authHeader, expectedPubKeyB64, expectedAud string) {
	t.Helper()
	if !strings.HasPrefix(authHeader, "vapid t=") {
		t.Fatalf("Authorization header missing vapid scheme: %q", authHeader)
	}
	parts := strings.Split(strings.TrimPrefix(authHeader, "vapid "), ", ")
	if len(parts) != 2 || !strings.HasPrefix(parts[0], "t=") || !strings.HasPrefix(parts[1], "k=") {
		t.Fatalf("unexpected vapid header format: %q", authHeader)
	}
	jwt := strings.TrimPrefix(parts[0], "t=")
	pubB64 := strings.TrimPrefix(parts[1], "k=")
	if pubB64 != expectedPubKeyB64 {
		t.Fatalf("VAPID k = %q, want %q", pubB64, expectedPubKeyB64)
	}
	jwtParts := strings.Split(jwt, ".")
	if len(jwtParts) != 3 {
		t.Fatalf("JWT parts = %d, want 3", len(jwtParts))
	}
	claimsRaw, err := base64.RawURLEncoding.DecodeString(jwtParts[1])
	if err != nil {
		t.Fatalf("decode claims: %v", err)
	}
	var claims struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}
	if err := json.Unmarshal(claimsRaw, &claims); err != nil {
		t.Fatalf("unmarshal claims: %v", err)
	}
	if claims.Aud != expectedAud {
		t.Fatalf("VAPID aud = %q, want %q", claims.Aud, expectedAud)
	}
	if claims.Sub == "" {
		t.Fatal("VAPID sub is empty")
	}

	pubBytes, err := base64.RawURLEncoding.DecodeString(pubB64)
	if err != nil || len(pubBytes) != 65 || pubBytes[0] != 0x04 {
		t.Fatalf("invalid VAPID public key: len=%d err=%v", len(pubBytes), err)
	}
	pub := &ecdsa.PublicKey{
		Curve: elliptic.P256(),
		X:     new(big.Int).SetBytes(pubBytes[1:33]),
		Y:     new(big.Int).SetBytes(pubBytes[33:65]),
	}
	sig, err := base64.RawURLEncoding.DecodeString(jwtParts[2])
	if err != nil || len(sig) != 64 {
		t.Fatalf("invalid VAPID signature: len=%d err=%v", len(sig), err)
	}
	digest := sha256.Sum256([]byte(jwtParts[0] + "." + jwtParts[1]))
	if !ecdsa.Verify(pub, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("VAPID JWT ECDSA signature verification failed")
	}
}

func TestWebPushHTTP(t *testing.T) {
	t.Parallel()

	var retryAttempts atomic.Int32
	pushHosts := []string{"fcm.googleapis.com", "updates.push.services.mozilla.com"}
	fakePush := newFakePushService(t, pushHosts, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		switch r.URL.Path {
		case "/fcm/send/alice-ok":
			w.WriteHeader(http.StatusCreated)
		case "/wpush/v2/alice-retry":
			if retryAttempts.Add(1) < 3 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusCreated)
		case "/fcm/send/alice-gone":
			w.WriteHeader(http.StatusGone)
		case "/fcm/send/alice-missing":
			w.WriteHeader(http.StatusNotFound)
		default:
			w.WriteHeader(http.StatusCreated)
		}
	})

	f := newIsolationFixture(t,
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
		testutil.WithJobBaseBackoff(10*time.Millisecond),
	)

	// 1. VAPID public key is generated on first start and stored encrypted in SQLite.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushVAPIDKeyPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	vapidResp := decodeIsolation[struct {
		Enabled   bool   `json:"enabled"`
		PublicKey string `json:"public_key"`
	}](t, body)
	if !vapidResp.Enabled || vapidResp.PublicKey == "" {
		t.Fatalf("expected enabled VAPID key, got %+v", vapidResp)
	}
	pubRaw, err := base64.RawURLEncoding.DecodeString(vapidResp.PublicKey)
	if err != nil || len(pubRaw) != 65 || pubRaw[0] != 0x04 {
		t.Fatalf("invalid VAPID public key %q: len=%d err=%v", vapidResp.PublicKey, len(pubRaw), err)
	}
	settingRow, err := f.ti.Instance.DB().Queries().GetSetting(context.Background(), "internal.web_push.vapid_key")
	if err != nil {
		t.Fatalf("read stored VAPID setting: %v", err)
	}
	if !strings.Contains(settingRow.Value, `"ciphertext"`) || strings.Contains(settingRow.Value, vapidResp.PublicKey) {
		t.Fatalf("expected encrypted envelope in instance_settings, got %q", settingRow.Value)
	}

	// 2. Allowlist & key validation refuse disallowed hosts and invalid keys.
	_, _, validP256, validAuth := generateTestPushKeys(t)
	disallowedCases := []struct {
		name     string
		endpoint string
		p256dh   string
		auth     string
		wantCode string
	}{
		{"arbitrary host", "https://attacker.example/push/abc", validP256, validAuth, "push_service_not_allowed"},
		{"loopback IP", "https://127.0.0.1/fcm/send/abc", validP256, validAuth, "push_service_not_allowed"},
		{"metadata IP", "https://169.254.169.254/latest/meta-data", validP256, validAuth, "push_service_not_allowed"},
		{"http scheme", "http://fcm.googleapis.com/fcm/send/abc", validP256, validAuth, "validation_error"},
		{"custom port", "https://fcm.googleapis.com:8443/fcm/send/abc", validP256, validAuth, "validation_error"},
		{"bad p256dh", "https://fcm.googleapis.com/fcm/send/abc", "not-a-valid-key", validAuth, "validation_error"},
		{"short auth", "https://fcm.googleapis.com/fcm/send/abc", validP256, "AAAA", "validation_error"},
	}
	for _, tc := range disallowedCases {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, pushSubscriptionsPath, map[string]any{
			"endpoint": tc.endpoint,
			"p256dh":   tc.p256dh,
			"auth":     tc.auth,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, tc.wantCode)
	}

	// 3. Subscription create, upsert, list, and sign-out session cleanup.
	okSub, okPriv, okAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-ok", "Alice Chrome")
	if !okSub.Current || okSub.DeviceLabel != "Alice Chrome" || okSub.EndpointHost != "fcm.googleapis.com" {
		t.Fatalf("unexpected created subscription: %+v", okSub)
	}
	okSubUpdated, okPriv, okAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-ok", "Alice Chrome Updated")
	if okSubUpdated.ID != okSub.ID || okSubUpdated.DeviceLabel != "Alice Chrome Updated" {
		t.Fatalf("upsert created new ID or lost label: got %+v want ID %s", okSubUpdated, okSub.ID)
	}

	aliceSecondCookie, _ := f.loginAlice(t)
	tempSub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, aliceSecondCookie, "https://fcm.googleapis.com/fcm/send/alice-temp-logout", "Alice Temp Browser")
	listedBeforeLogout := listPushSubscriptionsHTTP(t, f.ti, f.aliceCookie)
	if len(listedBeforeLogout) != 2 {
		t.Fatalf("expected 2 subscriptions before logout, got %d", len(listedBeforeLogout))
	}
	for _, item := range listedBeforeLogout {
		if item.ID == okSub.ID && !item.Current {
			t.Fatal("expected okSub to be current on Alice's first session")
		}
		if item.ID == tempSub.ID && item.Current {
			t.Fatal("expected tempSub not to be current on Alice's first session")
		}
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/logout", nil, aliceSecondCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	listedAfterLogout := listPushSubscriptionsHTTP(t, f.ti, f.aliceCookie)
	if len(listedAfterLogout) != 1 || listedAfterLogout[0].ID != okSub.ID {
		t.Fatalf("sign-out should remove only signed-out session's subscription: got %+v", listedAfterLogout)
	}

	// 4. Notification detail route for Calendar events & Mail messages + 401 on revoked session + 404 cross-Workspace.
	cal := createCalendarHTTP(t, f)
	evResp, evBody := doJSONReq(t, f.ti, http.MethodPost, calendarEventsPath, map[string]any{
		"calendar_id": cal.ID,
		"summary":     "Top Secret Acquisition Review",
		"start":       "2027-05-01T09:00:00",
		"timezone":    "UTC",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, evResp, evBody, http.StatusCreated, "")
	ev := decodeIsolation[struct{ ID string }](t, evBody)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+ev.ID+"?type=calendar_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	evDetail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if evDetail.Title != "Top Secret Acquisition Review" || evDetail.Body != "Calendar reminder" || !strings.Contains(evDetail.URL, "event="+ev.ID) {
		t.Fatalf("unexpected calendar notification detail: %+v", evDetail)
	}
	// Revoked session receives 401 so the service worker falls back cleanly to generic -> /login.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+ev.ID, nil, aliceSecondCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Work", "email": "alice@example.test", "color": "#3b82f6",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "mail-pass",
	})
	folderID := id.MustNew(id.PrefixMailFolder)
	msgID := id.MustNew(id.PrefixMessage)
	threadID := id.MustNew(id.PrefixThread)
	now := f.ti.Instance.Clock().Now().UTC().Format("2006-01-02T15:04:05.000000Z")
	if err := f.ti.Instance.DB().WriteTx(context.Background(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: folderID, WorkspaceID: f.alice.WorkspaceID, MailAccountID: acct.ID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			Uidvalidity: 1, LastSyncedUid: 42, UnreadCount: 1, TotalCount: 1,
			LastSyncedAt: now, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID: msgID, WorkspaceID: f.alice.WorkspaceID, MailAccountID: acct.ID, FolderID: folderID,
			Uidvalidity: 1, Uid: 42, ThreadID: threadID, MessageIDHeader: "<m1@example.test>",
			Subject: "Quarterly results", FromName: "Ada Lovelace", FromAddress: "ada@example.test",
			FromJson: `[{"name":"Ada Lovelace","address":"ada@example.test"}]`,
			ToJson:   `[{"address":"alice@example.test"}]`,
			CcJson:   "[]", BccJson: "[]", ReplyToJson: "[]", ReferencesJson: "[]",
			FlagsJson: "[]", BodyStructureJson: "{}", AttachmentsJson: "[]",
			SentAt: now, ReceivedAt: now, CreatedAt: now, UpdatedAt: now,
		})
		return err
	}); err != nil {
		t.Fatalf("seed mail message: %v", err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+msgID+"?type=mail", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	mailDetail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if mailDetail.Type != webpush.EventTypeMail || mailDetail.Title != "Ada Lovelace" || mailDetail.Body != "Quarterly results" || mailDetail.URL != "/mail?message="+threadID {
		t.Fatalf("unexpected mail detail: %+v", mailDetail)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+msgID+"?type=mail", nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 5. Delivery worker: zero-content payload, VAPID signature, retries on 503, 404/410 cleanup, cross-Workspace isolation.
	retrySub, retryPriv, retryAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://updates.push.services.mozilla.com/wpush/v2/alice-retry", "Alice Firefox")
	goneSub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-gone", "Alice Old Chrome")
	missingSub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-missing", "Alice Stale Chrome")
	_, _, _ = createTestPushSubscriptionHTTP(t, f.ti, f.bobCookie, "https://fcm.googleapis.com/fcm/send/bob-sub", "Bob Chrome")

	sseStream := openMailSSE(t, f, f.aliceCookie)
	enqueued, err := f.ti.Instance.WebPush().EnqueueNotification(context.Background(), f.alice.WorkspaceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeCalendarReminder,
		ResourceID: ev.ID,
	}, "evt:"+ev.ID)
	if err != nil || enqueued != 4 {
		t.Fatalf("EnqueueNotification: enqueued=%d err=%v, want 4", enqueued, err)
	}
	succeeded := 0
	for succeeded < 4 {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for 4 webpush jobs (got %d succeeded): %v", succeeded, t.Context().Err())
		case err := <-sseStream.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-sseStream.events:
			if !ok {
				t.Fatalf("SSE stream closed after %d/4 webpush jobs", succeeded)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var je sse.JobUpdatedEvent
			if err := json.Unmarshal([]byte(frame.Data), &je); err != nil || je.Kind != webpush.JobKindDeliverPush {
				continue
			}
			switch je.Status {
			case "succeeded":
				succeeded++
			case "queued":
				if je.LastError != nil {
					f.ti.Clock.Advance(time.Minute)
				}
			case "failed", "cancelled":
				t.Fatalf("webpush job %s ended unexpectedly: status=%q err=%v", je.JobID, je.Status, je.LastError)
			}
		}
	}

	okReqs := fakePush.waitForPath(t, "/fcm/send/alice-ok", 1)
	retryReqs := fakePush.waitForPath(t, "/wpush/v2/alice-retry", 3)
	fakePush.waitForPath(t, "/fcm/send/alice-gone", 1)
	fakePush.waitForPath(t, "/fcm/send/alice-missing", 1)

	req := okReqs[0]
	if req.ContentEncoding != "aes128gcm" || req.ContentType != "application/octet-stream" || req.TTL == "" {
		t.Fatalf("unexpected push headers: %+v", req)
	}
	verifyVAPIDHeaderForTest(t, req.Authorization, vapidResp.PublicKey, "https://fcm.googleapis.com")
	plain := decryptPushCiphertext(t, okPriv, okAuth, req.Body)
	if strings.Contains(string(plain), "Top Secret") || strings.Contains(string(req.Body), "Top Secret") || strings.Contains(string(plain), ev.ID) {
		t.Fatalf("push payload leaked event content or item ID: %q", plain)
	}
	var gotPayload webpush.Payload
	if err := json.Unmarshal(plain, &gotPayload); err != nil {
		t.Fatalf("decode decrypted payload %q: %v", plain, err)
	}
	if gotPayload.Type != webpush.EventTypeCalendarReminder ||
		wire.ValidateReference(gotPayload.Reference) != nil ||
		wire.ValidateCollapseID(gotPayload.CollapseID) != nil {
		t.Fatalf("unexpected decrypted payload: %+v", gotPayload)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+gotPayload.Reference+"?type=calendar_reminder", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	refDetail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if refDetail.ID != ev.ID ||
		refDetail.Reference != gotPayload.Reference ||
		refDetail.CollapseID != gotPayload.CollapseID ||
		refDetail.TargetKind != "calendar_event" ||
		refDetail.Title != "Top Secret Acquisition Review" {
		t.Fatalf("unexpected hydrated reference detail: %+v", refDetail)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+gotPayload.Reference+"?type=calendar_reminder", nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	verifyVAPIDHeaderForTest(t, retryReqs[2].Authorization, vapidResp.PublicKey, "https://updates.push.services.mozilla.com")
	if !bytes.Equal(decryptPushCiphertext(t, retryPriv, retryAuth, retryReqs[2].Body), plain) {
		t.Fatal("retry decrypted payload mismatch")
	}

	remaining := listPushSubscriptionsHTTP(t, f.ti, f.aliceCookie)
	if len(remaining) != 2 {
		t.Fatalf("expected 2 remaining subscriptions after 404/410 cleanup, got %d: %+v", len(remaining), remaining)
	}
	ids := map[string]bool{}
	for _, item := range remaining {
		ids[item.ID] = true
		if item.LastUsedAt == nil {
			t.Fatalf("expected last_used_at to be set on delivered subscription %s", item.ID)
		}
	}
	if !ids[okSub.ID] || !ids[retrySub.ID] || ids[goneSub.ID] || ids[missingSub.ID] {
		t.Fatalf("unexpected remaining subscriptions after 404/410 cleanup: %+v", remaining)
	}
	fakePush.mu.Lock()
	for _, r := range fakePush.requests {
		if r.Path == "/fcm/send/bob-sub" {
			fakePush.mu.Unlock()
			t.Fatal("Alice's push leaked to Bob's subscription")
		}
	}
	fakePush.mu.Unlock()

	// 6. Admin off-switch disables capabilities, omits VAPID key, refuses sign-ups, and sends no pushes.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings", map[string]any{
		"web_push_enabled": false,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/capabilities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	caps := decodeIsolation[struct {
		Features struct {
			WebPush bool `json:"web_push"`
		} `json:"features"`
	}](t, body)
	if caps.Features.WebPush {
		t.Fatal("expected capabilities.features.web_push to be false when turned off")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, pushVAPIDKeyPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	vapidOff := decodeIsolation[struct {
		Enabled   bool   `json:"enabled"`
		PublicKey string `json:"public_key"`
	}](t, body)
	if vapidOff.Enabled || vapidOff.PublicKey != "" {
		t.Fatalf("expected disabled VAPID response with no key, got %+v", vapidOff)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushSubscriptionsPath, map[string]any{
		"endpoint": "https://fcm.googleapis.com/fcm/send/blocked-while-off",
		"p256dh":   validP256,
		"auth":     validAuth,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusForbidden, "web_push_disabled")

	beforeOffCount := fakePush.count()
	n, err := f.ti.Instance.WebPush().EnqueueNotification(context.Background(), f.alice.WorkspaceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeMail,
		ResourceID: msgID,
	}, "off-test")
	if err != nil || n != 0 || fakePush.count() != beforeOffCount {
		t.Fatalf("expected no push activity while off: n=%d count=%d want=%d err=%v", n, fakePush.count(), beforeOffCount, err)
	}

	// Explicit DELETE still works while off (Users can clean up browsers), second DELETE returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, pushSubscriptionsPath+"/"+okSub.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, pushSubscriptionsPath+"/"+okSub.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
}
