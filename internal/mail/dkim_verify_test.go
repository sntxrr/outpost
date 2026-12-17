package mail

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-msgauth/dkim"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

type fixtureDKIMDNS struct {
	records map[string][]string
	lookups atomic.Int64
}

func (f *fixtureDKIMDNS) LookupTXT(_ context.Context, name string) ([]string, error) {
	f.lookups.Add(1)
	key := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), "."))
	if recs, ok := f.records[key]; ok {
		return recs, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
}

func generateTestDKIMKey(t *testing.T) (*rsa.PrivateKey, string) {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	txt := "v=DKIM1; k=rsa; p=" + base64.StdEncoding.EncodeToString(pubDER)
	return priv, txt
}

func signTestMessage(t *testing.T, priv *rsa.PrivateKey, domain, selector string, headerKeys []string, exp time.Time, rawMsg string) []byte {
	t.Helper()
	var buf bytes.Buffer
	opts := &dkim.SignOptions{
		Domain:                 domain,
		Selector:               selector,
		Signer:                 priv,
		HeaderCanonicalization: dkim.CanonicalizationRelaxed,
		BodyCanonicalization:   dkim.CanonicalizationRelaxed,
		HeaderKeys:             headerKeys,
		Expiration:             exp,
	}
	if err := dkim.Sign(&buf, strings.NewReader(rawMsg), opts); err != nil {
		t.Fatalf("dkim.Sign(%s): %v", domain, err)
	}
	return buf.Bytes()
}

func TestDKIMVerifierDirectChecksAndCaching(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	clk := clock.NewFake(now)
	priv, pubTXT := generateTestDKIMKey(t)
	dns := &fixtureDKIMDNS{
		records: map[string][]string{
			"s1._domainkey.brand.example": {pubTXT},
			"s1._domainkey.other.example": {pubTXT},
		},
	}
	v := newDKIMVerifier(dns, clk)

	baseMsg := strings.Join([]string{
		"From: Brand Digest <news@mail.brand.example>",
		"To: alice@example.test",
		"Subject: Weekly Update",
		"List-Id: <digest.brand.example>",
		"List-Unsubscribe: <https://brand.example/unsub/1>",
		"List-Unsubscribe-Post: List-Unsubscribe=One-Click",
		"",
		"Hello subscribers!",
		"",
	}, "\r\n")

	// 1. Aligned signature covering both List-Unsubscribe headers -> SenderVerified + ListUnsubscribeDKIMOK.
	signed := signTestMessage(t, priv, "brand.example", "s1", []string{
		"From", "Subject", "List-Unsubscribe", "List-Unsubscribe-Post",
	}, time.Time{}, baseMsg)
	res := v.VerifyMessage(t.Context(), signed)
	if !res.Evaluated || !res.SenderVerified || !res.ListUnsubscribeDKIMOK {
		t.Fatalf("aligned full signature = %+v, want Evaluated=true SenderVerified=true ListUnsubscribeDKIMOK=true", res)
	}
	if len(res.CryptoFailedDomains) != 0 {
		t.Fatalf("unexpected CryptoFailedDomains: %v", res.CryptoFailedDomains)
	}
	if got := dns.lookups.Load(); got != 1 {
		t.Fatalf("DNS lookups after first verify = %d, want 1", got)
	}

	// 2. Second verify hits in-process TXT cache (zero additional DNS lookups).
	res2 := v.VerifyMessage(t.Context(), signed)
	if !res2.SenderVerified || !res2.ListUnsubscribeDKIMOK {
		t.Fatalf("cached verify = %+v, want verified", res2)
	}
	if got := dns.lookups.Load(); got != 1 {
		t.Fatalf("DNS lookups after cached verify = %d, want 1", got)
	}

	// 3. Valid aligned signature that omits List-Unsubscribe-Post -> SenderVerified=true, ListUnsubscribeDKIMOK=false.
	signedPartial := signTestMessage(t, priv, "brand.example", "s1", []string{
		"From", "Subject", "List-Unsubscribe",
	}, time.Time{}, baseMsg)
	resPartial := v.VerifyMessage(t.Context(), signedPartial)
	if !resPartial.SenderVerified || resPartial.ListUnsubscribeDKIMOK {
		t.Fatalf("partial header coverage = %+v, want SenderVerified=true ListUnsubscribeDKIMOK=false", resPartial)
	}

	// 4. Valid signature from unaligned domain -> SenderVerified=false, no crypto failure.
	signedUnaligned := signTestMessage(t, priv, "other.example", "s1", []string{
		"From", "Subject",
	}, time.Time{}, baseMsg)
	resUnaligned := v.VerifyMessage(t.Context(), signedUnaligned)
	if resUnaligned.SenderVerified {
		t.Fatalf("unaligned signature should not verify sender: %+v", resUnaligned)
	}
	if len(resUnaligned.CryptoFailedDomains) != 0 {
		t.Fatalf("valid unaligned signature should not record crypto failure: %v", resUnaligned.CryptoFailedDomains)
	}

	// 5. Tampered body with live DNS key -> recorded as CryptoFailedDomains contradiction.
	tampered := bytes.ReplaceAll(signed, []byte("Hello subscribers!"), []byte("Tampered body!"))
	resTampered := v.VerifyMessage(t.Context(), tampered)
	if resTampered.SenderVerified || resTampered.ListUnsubscribeDKIMOK {
		t.Fatalf("tampered message should not verify: %+v", resTampered)
	}
	if len(resTampered.CryptoFailedDomains) != 1 || resTampered.CryptoFailedDomains[0] != "brand.example" {
		t.Fatalf("tampered CryptoFailedDomains = %v, want [brand.example]", resTampered.CryptoFailedDomains)
	}

	// 6. Rotated/deleted selector (NXDOMAIN) -> not verified, NOT a contradiction.
	signedRotated := signTestMessage(t, priv, "brand.example", "old-rotated", []string{
		"From", "Subject",
	}, time.Time{}, baseMsg)
	resRotated := v.VerifyMessage(t.Context(), signedRotated)
	if resRotated.SenderVerified {
		t.Fatalf("rotated key should not verify: %+v", resRotated)
	}
	if len(resRotated.CryptoFailedDomains) != 0 {
		t.Fatalf("rotated NXDOMAIN selector must not record CryptoFailedDomains: %v", resRotated.CryptoFailedDomains)
	}

	// 7. Expired signature (x= in past) with key still in DNS -> not verified, NOT a contradiction.
	signedExpired := signTestMessage(t, priv, "brand.example", "s1", []string{
		"From", "Subject",
	}, time.Now().Add(-24*time.Hour), baseMsg)
	resExpired := v.VerifyMessage(t.Context(), signedExpired)
	if resExpired.SenderVerified {
		t.Fatalf("expired signature should not verify: %+v", resExpired)
	}
	if len(resExpired.CryptoFailedDomains) != 0 {
		t.Fatalf("expired signature must not record CryptoFailedDomains: %v", resExpired.CryptoFailedDomains)
	}
}

func TestBuildAuthFilterObservationContradictionWhenNoDKIMSignatureHeader(t *testing.T) {
	t.Parallel()

	raw := []byte(strings.Join([]string{
		"Authentication-Results: evil.filter.example; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example",
		"From: alerts@bank.example",
		"Subject: Forged",
		"",
		"No DKIM signature at all.",
	}, "\r\n"))

	staticMatcher := AuthservMatcherForAccount(ProviderGeneric, "imap.dreamhost.com")
	top := extractTopAuthResults(raw, staticMatcher.allowBareExchange)
	dkimRes := dkimVerifyOutcome{Evaluated: true} // zero PresentSigDomains

	obs := buildAuthFilterObservation("msg-forged-1", top, staticMatcher, dkimRes)
	if !obs.contradicted {
		t.Fatalf("expected contradiction when filter claims dkim=pass with no DKIM-Signature header: %+v", obs)
	}
}
