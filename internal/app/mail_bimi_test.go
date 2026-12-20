package app_test

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"image/color"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/bimi"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func rawAuthMessageHTTP(from, to, subject, body string, date time.Time, extraHeaders ...string) []byte {
	lines := append([]string{}, extraHeaders...)
	lines = append(lines,
		"From: "+from,
		"To: "+to,
		"Subject: "+subject,
		"Date: "+date.UTC().Format(time.RFC1123Z),
		"Message-ID: <"+strings.ReplaceAll(strings.ToLower(subject), " ", "-")+"@brand.example>",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		body,
		"",
	)
	return []byte(strings.Join(lines, "\r\n"))
}

// TestMailBIMIHTTP exercises end-to-end BIMI verification and serving over real
// HTTP: IMAP sync of trusted vs spoofed Authentication-Results, two messages
// from the same domain with different auth outcomes against a hot domain cache,
// per-User remote-image gating (zero fetches when blocked and refusal on hot
// cache after revocation), Outpost Contact photo precedence, custom BIMI
// selectors, strict SVG/CSP response headers, and Workspace isolation.
func TestMailBIMIHTTP(t *testing.T) {
	t.Parallel()

	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{DisableIdle: true})
	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Brand <brand@example.com>", "alice@example.test", "Verified DMARC", "Trusted brand mail.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), localCopyRecent)
	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Brand <brand@example.com>", "alice@example.test", "Spoofed Auth", "Attacker stamped header.", localCopyRecent,
		"Authentication-Results: evil.example; dmarc=pass header.from=example.com",
	), localCopyRecent)
	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Brand <brand@example.com>", "alice@example.test", "Failed DMARC", "DMARC failed at provider.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=fail header.from=example.com",
	), localCopyRecent)
	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Alerts <alerts@example.com>", "alice@example.test", "Same Domain Other Sender", "Different sender on same domain.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com",
	), localCopyRecent)
	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Promo <promo@example.com>", "alice@example.test", "Custom Selector", "Brand promo mail.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=example.com; bimi=pass header.d=example.com header.selector=promo2026",
	), localCopyRecent)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	now := f.ti.Clock.Now().UTC()
	pki := newAppBIMITestPKI(t, now)
	defaultVMCPEM := pki.issueMarkCertPEM(t, now, []string{"example.com"}, bimi.MarkTypeRegistered, []byte(bimiTestSVG))
	promoCMCPEM := pki.issueMarkCertPEM(t, now, []string{"example.com"}, bimi.MarkTypePriorUse, []byte(bimiAltTestSVG))

	var assetHits atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("/vmc.pem", func(w http.ResponseWriter, _ *http.Request) {
		assetHits.Add(1)
		w.Header().Set("Content-Type", "application/x-pem-file")
		_, _ = w.Write(defaultVMCPEM)
	})
	mux.HandleFunc("/logo.svg", func(w http.ResponseWriter, _ *http.Request) {
		assetHits.Add(1)
		w.Header().Set("Content-Type", bimi.SVGContentType)
		_, _ = w.Write([]byte(bimiTestSVG))
	})
	mux.HandleFunc("/promo-cmc.pem", func(w http.ResponseWriter, _ *http.Request) {
		assetHits.Add(1)
		w.Header().Set("Content-Type", "application/x-pem-file")
		_, _ = w.Write(promoCMCPEM)
	})
	mux.HandleFunc("/promo-logo.svg", func(w http.ResponseWriter, _ *http.Request) {
		assetHits.Add(1)
		w.Header().Set("Content-Type", bimi.SVGContentType)
		_, _ = w.Write([]byte(bimiAltTestSVG))
	})

	// httptest's default TLS certificate covers example.com.
	srv := httptest.NewUnstartedServer(mux)
	srv.EnableHTTP2 = false
	srv.StartTLS()
	t.Cleanup(srv.Close)

	srvAddr := srv.Listener.Addr().String()
	_, srvPort, err := net.SplitHostPort(srvAddr)
	if err != nil {
		t.Fatalf("split host port: %v", err)
	}
	tlsRoots := x509.NewCertPool()
	tlsRoots.AddCert(srv.Certificate())

	bimiNet := outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if strings.TrimSuffix(strings.ToLower(host), ".") == "example.com" {
				return []netip.Addr{netip.MustParseAddr(fixturePublicIP)}, nil
			}
			return nil, errors.New("unknown host: " + host)
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srvAddr)
		},
		RootCAs: tlsRoots,
	}
	baseURL := fmt.Sprintf("https://example.com:%s", srvPort)
	dns := newAppBIMIFakeDNS(map[string][]string{
		"default._bimi.example.com": {
			fmt.Sprintf("v=BIMI1; l=%s/logo.svg; a=%s/vmc.pem", baseURL, baseURL),
		},
		"promo2026._bimi.example.com": {
			fmt.Sprintf("v=BIMI1; l=%s/promo-logo.svg; a=%s/promo-cmc.pem", baseURL, baseURL),
		},
	})
	f.ti.Mail.SetBIMIResolver(bimi.NewResolver(bimi.Config{
		DNS:     dns,
		Fetcher: bimi.HTTPFetcher{Policy: outbound.Policy{Network: bimiNet}},
		Roots:   pki.roots,
		Clock:   f.ti.Clock,
	}))

	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"?account_id="+acct.ID+"&limit=50", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	listed := decodeIsolation[struct {
		Items []mail.MailMessageSummary `json:"items"`
	}](t, body)
	bySubject := make(map[string]string, len(listed.Items))
	for _, m := range listed.Items {
		bySubject[m.Subject] = m.ID
	}
	msgPass := bySubject["Verified DMARC"]
	msgSpoof := bySubject["Spoofed Auth"]
	msgFail := bySubject["Failed DMARC"]
	msgOtherSender := bySubject["Same Domain Other Sender"]
	msgPromo := bySubject["Custom Selector"]
	for name, id := range map[string]string{
		"Verified DMARC":           msgPass,
		"Spoofed Auth":             msgSpoof,
		"Failed DMARC":             msgFail,
		"Same Domain Other Sender": msgOtherSender,
		"Custom Selector":          msgPromo,
	} {
		if id == "" {
			t.Fatalf("missing synced message %q in %+v", name, bySubject)
		}
	}

	type senderPhotoResp struct {
		Items []mail.SenderPhoto `json:"items"`
	}
	lookup := func(t *testing.T, cookie *http.Cookie, addresses, messageIDs []string) senderPhotoResp {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailSenderPhotosAPIPath, map[string]any{
			"addresses":   addresses,
			"message_ids": messageIDs,
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[senderPhotoResp](t, body)
	}

	allAddrs := []string{"brand@example.com", "alerts@example.com", "promo@example.com"}
	allMsgIDs := []string{msgPass, msgSpoof, msgFail, msgOtherSender, msgPromo}

	// 1. Remote images blocked by default: zero DNS/HTTPS fetches and 404 on logo route.
	blocked := lookup(t, f.aliceCookie, allAddrs, allMsgIDs)
	if len(blocked.Items) != 0 {
		t.Fatalf("blocked remote images returned items %+v, want empty", blocked.Items)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgPass+"/bimi-logo", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	if dns.calls.Load() != 0 || assetHits.Load() != 0 {
		t.Fatalf("blocked remote images triggered network calls: dns=%d http=%d", dns.calls.Load(), assetHits.Load())
	}

	// 2. Allow brand@example.com: ONLY the DMARC-passing message qualifies.
	allowedBrand := allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "brand@example.com", http.StatusCreated)
	res := lookup(t, f.aliceCookie, allAddrs, allMsgIDs)
	if len(res.Items) != 1 {
		t.Fatalf("got %d items (%+v), want 1 (only msgPass)", len(res.Items), res.Items)
	}
	bimiItem := res.Items[0]
	if bimiItem.Source != mail.SenderPhotoSourceBIMI ||
		bimiItem.MessageID != msgPass ||
		bimiItem.Email != "brand@example.com" ||
		!strings.HasPrefix(bimiItem.PhotoURL, mailMessagesPath+"/"+msgPass+"/bimi-logo?v=") {
		t.Fatalf("unexpected BIMI sender photo item: %+v", bimiItem)
	}
	if dns.calls.Load() != 1 || assetHits.Load() != 2 {
		t.Fatalf("expected 1 DNS + 2 HTTPS fetches (cert + svg), got dns=%d http=%d", dns.calls.Load(), assetHits.Load())
	}

	// 3. Direct GET on the qualifying message's logo route serves verified SVG with strict headers from hot cache.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, bimiItem.PhotoURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if string(body) != bimiTestSVG {
		t.Fatalf("logo body = %q, want %q", string(body), bimiTestSVG)
	}
	for header, want := range map[string]string{
		"Content-Type":                 bimi.SVGContentType,
		"X-Content-Type-Options":       "nosniff",
		"Content-Security-Policy":      bimi.LogoCSP,
		"Cross-Origin-Resource-Policy": "same-origin",
		"Cache-Control":                "private, no-store",
		"Content-Disposition":          "inline",
		"Referrer-Policy":              "no-referrer",
	} {
		if got := resp.Header.Get(header); got != want {
			t.Fatalf("header %s = %q, want %q", header, got, want)
		}
	}
	if dns.calls.Load() != 1 || assetHits.Load() != 2 {
		t.Fatalf("hot-cache logo GET triggered extra fetches: dns=%d http=%d", dns.calls.Load(), assetHits.Load())
	}

	// 4. Even with a hot domain cache for example.com, spoofed/failed-DMARC messages
	// from brand@example.com and unallowed alerts@example.com MUST be refused.
	for name, badID := range map[string]string{
		"spoofed auth":     msgSpoof,
		"failed dmarc":     msgFail,
		"unallowed sender": msgOtherSender,
		"unallowed promo":  msgPromo,
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+badID+"/bimi-logo", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		if cc := resp.Header.Get("Cache-Control"); cc != "private, no-store" {
			t.Fatalf("%s error Cache-Control = %q, want private, no-store", name, cc)
		}
	}

	// 5. Cross-Workspace isolation on hot cache: Bob and Admin are denied with 404.
	for name, cookie := range map[string]*http.Cookie{
		"bob":   f.bobCookie,
		"admin": f.adminCookie,
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, bimiItem.PhotoURL, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		resp, body = doJSONReq(t, f.ti, http.MethodPost, mailSenderPhotosAPIPath, map[string]any{
			"message_ids": []string{msgPass},
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		_ = name
	}

	// 5b. A stale/missing message_id in a batch skips only the missing ID instead
	// of 404ing and blanking the rest of the batch.
	staleID := id.MustNew(id.PrefixMessage)
	mixedBatch := lookup(t, f.aliceCookie, []string{"brand@example.com"}, []string{msgPass, staleID})
	if len(mixedBatch.Items) != 1 || mixedBatch.Items[0].MessageID != msgPass || mixedBatch.Items[0].Source != mail.SenderPhotoSourceBIMI {
		t.Fatalf("mixed batch with stale ID = %+v, want msgPass BIMI item preserved", mixedBatch.Items)
	}

	// 6. Custom BIMI selector with CMC certificate resolves its distinct logo once allowed.
	allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "promo@example.com", http.StatusCreated)
	promoRes := lookup(t, f.aliceCookie, []string{"promo@example.com"}, []string{msgPromo})
	if len(promoRes.Items) != 1 || promoRes.Items[0].Source != mail.SenderPhotoSourceBIMI || promoRes.Items[0].MessageID != msgPromo {
		t.Fatalf("promo lookup = %+v, want 1 BIMI item for msgPromo", promoRes.Items)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, promoRes.Items[0].PhotoURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if string(body) != bimiAltTestSVG {
		t.Fatalf("promo CMC logo body = %q, want %q", string(body), bimiAltTestSVG)
	}

	// 7. Revoking remote-image permission blocks BIMI immediately even on a hot cache.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, mailRemoteImageSendersPath+"/"+allowedBrand.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	revokedLookup := lookup(t, f.aliceCookie, []string{"brand@example.com"}, []string{msgPass})
	if len(revokedLookup.Items) != 0 {
		t.Fatalf("revoked sender still got BIMI item: %+v", revokedLookup.Items)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, bimiItem.PhotoURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 8. Outpost Contact photo always wins over BIMI and skips BIMI lookup completely.
	allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "brand@example.com", http.StatusCreated)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath, map[string]string{"name": "Contacts"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bookID := decodeIsolation[struct {
		ID string `json:"id"`
	}](t, body).ID
	pngBytes := contactPhotoPNG(t, color.NRGBA{R: 200, G: 80, B: 40, A: 255})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+bookID+"/contacts", map[string]any{
		"first_name": "Acme",
		"last_name":  "Brand",
		"details":    []map[string]any{{"line": -1, "kind": "EMAIL", "label": "Work", "value": "brand@example.com"}},
		"photo":      "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	contact := decodeIsolation[struct {
		ID       string `json:"id"`
		PhotoURL string `json:"photo_url"`
	}](t, body)

	f.ti.Mail.BIMIResolver().ClearCache()
	dnsBefore := dns.calls.Load()
	httpBefore := assetHits.Load()

	// Both combined lookup and message_ids-only lookup must return the Contact photo and make zero BIMI fetches.
	for name, addrs := range map[string][]string{
		"addresses+messages": {"brand@example.com"},
		"messages-only":      nil,
	} {
		got := lookup(t, f.aliceCookie, addrs, []string{msgPass})
		if len(got.Items) != 1 ||
			got.Items[0].Source != mail.SenderPhotoSourceContact ||
			got.Items[0].ContactID != contact.ID ||
			got.Items[0].PhotoURL != contact.PhotoURL {
			t.Fatalf("%s: got %+v, want Contact photo %+v", name, got.Items, contact)
		}
	}
	if dns.calls.Load() != dnsBefore || assetHits.Load() != httpBefore {
		t.Fatalf("Contact photo precedence still triggered BIMI fetches: dns %d->%d http %d->%d",
			dnsBefore, dns.calls.Load(), httpBefore, assetHits.Load())
	}

	// Verify the returned Contact photo bytes match the uploaded PNG.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, contact.PhotoURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !bytes.Equal(body, pngBytes) {
		t.Fatalf("contact photo bytes mismatch")
	}
}

// TestMailBIMIRealWorldRegressionHTTP verifies real-world BIMI failure modes end-to-end:
//  1. Subdomain BIMI TXT record pointing to an organizational-domain VMC whose
//     SVG Tiny P/S logo declares <?xml version="1.0" encoding="iso-8859-1"?>
//     (matching Adobe Illustrator BIMI exports such as apple.com / email.apple.com).
//  2. iCloud Mail multi-header ingress block where bimi.icloud.com appears above
//     dmarc.icloud.com, while still rejecting spoofed dmarc.icloud.com headers
//     placed below an external Received hop even against a hot BIMI cache.
func TestMailBIMIRealWorldRegressionHTTP(t *testing.T) {
	t.Parallel()

	const isoLatin1SVG = `<?xml version="1.0" encoding="iso-8859-1"?>` + "\r\n" +
		`<svg version="1.2" baseProfile="tiny-ps" id="bimi" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800" xml:space="preserve"><title>Fruit</title><rect fill="#ffffff" width="800" height="800"/><circle cx="400" cy="400" r="220" fill="#1d1d1f"/></svg>`

	fake, err := fakemail.Start(fakemail.Options{
		DisableIdle: true,
		Hostnames:   []string{"imap.mail.me.com"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	fakeAcct, err := fake.AddAccount("alice@icloud.com", "secret")
	if err != nil {
		t.Fatalf("fake.AddAccount: %v", err)
	}

	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Fruit Store <noreply@email.example.com>", "alice@icloud.com", "iCloud Verified Subdomain", "Trusted mail.", localCopyRecent,
		"Received: from outbound.example.com by mx01.mail.icloud.com with ESMTPS",
		"Authentication-Results: bimi.icloud.com; bimi=none",
		"Authentication-Results: arc.icloud.com; arc=none",
		"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=email.example.com",
		"Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=email.example.com",
		"Received: from app.internal by outbound.example.com with ESMTPS",
	), localCopyRecent)

	deliverRaw(t, fakeAcct, "INBOX", rawAuthMessageHTTP(
		"Fruit Store <noreply@email.example.com>", "alice@icloud.com", "iCloud Spoofed Below Received", "Spoofed mail.", localCopyRecent,
		"Received: from attacker.example by mx01.mail.icloud.com with ESMTPS",
		"Authentication-Results: bimi.icloud.com; bimi=none",
		"Received: from forged.internal by attacker.example with ESMTP",
		"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=email.example.com",
	), localCopyRecent)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.mail.me.com")))
	now := f.ti.Clock.Now().UTC()
	pki := newAppBIMITestPKI(t, now)
	// VMC SAN lists organizational domain example.com, NOT subdomain email.example.com.
	orgVMCPEM := pki.issueMarkCertPEM(t, now, []string{"example.com"}, bimi.MarkTypeRegistered, []byte(isoLatin1SVG))

	mux := http.NewServeMux()
	mux.HandleFunc("/org-vmc.pem", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-pem-file")
		_, _ = w.Write(orgVMCPEM)
	})
	mux.HandleFunc("/iso-logo.svg", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", bimi.SVGContentType)
		_, _ = w.Write([]byte(isoLatin1SVG))
	})
	srv := httptest.NewUnstartedServer(mux)
	srv.EnableHTTP2 = false
	srv.StartTLS()
	t.Cleanup(srv.Close)

	srvAddr := srv.Listener.Addr().String()
	_, srvPort, err := net.SplitHostPort(srvAddr)
	if err != nil {
		t.Fatalf("split host port: %v", err)
	}
	tlsRoots := x509.NewCertPool()
	tlsRoots.AddCert(srv.Certificate())
	bimiNet := outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if strings.TrimSuffix(strings.ToLower(host), ".") == "example.com" {
				return []netip.Addr{netip.MustParseAddr(fixturePublicIP)}, nil
			}
			return nil, errors.New("unknown host: " + host)
		},
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srvAddr)
		},
		RootCAs: tlsRoots,
	}
	baseURL := fmt.Sprintf("https://example.com:%s", srvPort)
	// Subdomain publishes its own BIMI record pointing to the org-domain VMC + iso-8859-1 SVG.
	dns := newAppBIMIFakeDNS(map[string][]string{
		"default._bimi.email.example.com": {
			fmt.Sprintf("v=BIMI1; l=%s/iso-logo.svg; a=%s/org-vmc.pem", baseURL, baseURL),
		},
	})
	f.ti.Mail.SetBIMIResolver(bimi.NewResolver(bimi.Config{
		DNS:     dns,
		Fetcher: bimi.HTTPFetcher{Policy: outbound.Policy{Network: bimiNet}},
		Roots:   pki.roots,
		Clock:   f.ti.Clock,
	}))

	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "iCloud",
		"email":         "alice@icloud.com",
		"provider":      mail.ProviderICloud,
		"imap_host":     "imap.mail.me.com",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@icloud.com",
		"imap_password": "secret",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"?account_id="+acct.ID+"&limit=20", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	listed := decodeIsolation[struct {
		Items []mail.MailMessageSummary `json:"items"`
	}](t, body)
	bySubject := make(map[string]string, len(listed.Items))
	for _, m := range listed.Items {
		bySubject[m.Subject] = m.ID
	}
	msgValid := bySubject["iCloud Verified Subdomain"]
	msgSpoof := bySubject["iCloud Spoofed Below Received"]
	if msgValid == "" || msgSpoof == "" {
		t.Fatalf("missing synced iCloud messages: %+v", bySubject)
	}

	allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "noreply@email.example.com", http.StatusCreated)

	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailSenderPhotosAPIPath, map[string]any{
		"addresses":   []string{"noreply@email.example.com"},
		"message_ids": []string{msgValid, msgSpoof},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	got := decodeIsolation[struct {
		Items []mail.SenderPhoto `json:"items"`
	}](t, body)
	if len(got.Items) != 1 || got.Items[0].Source != mail.SenderPhotoSourceBIMI || got.Items[0].MessageID != msgValid {
		t.Fatalf("sender-photos items = %+v, want only msgValid (%s) as BIMI", got.Items, msgValid)
	}

	// Verified logo serves cleanly with exact ISO-8859-1 SVG bytes.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, got.Items[0].PhotoURL, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if string(body) != isoLatin1SVG {
		t.Fatalf("served BIMI SVG = %q, want %q", string(body), isoLatin1SVG)
	}

	// Spoofed message below external Received hop is still refused with 404 even on hot cache.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgSpoof+"/bimi-logo", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
}
