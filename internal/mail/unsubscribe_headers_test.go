package mail

import (
	"context"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func TestParseListUnsubscribeValue(t *testing.T) {
	t.Parallel()

	t.Run("accepts strict RFC 2369 angle-bracket https and mailto with folding whitespace and comments", func(t *testing.T) {
		raw := `(click to leave) <HTTPS://Lists.Example.Test/unsub?id=123` + "\r\n\t" + `&tok=abc> , <mailto:unsub+tag@lists.example.test?subject=Leave+now>`
		got := ParseListUnsubscribeValue(raw)
		if got.HTTPSURL != "https://lists.example.test/unsub?id=123&tok=abc" {
			t.Fatalf("HTTPSURL = %q", got.HTTPSURL)
		}
		if got.HTTPSHost != "lists.example.test" {
			t.Fatalf("HTTPSHost = %q", got.HTTPSHost)
		}
		if got.Mailto == nil || got.Mailto.To != "unsub+tag@lists.example.test" || got.Mailto.Subject != "Leave+now" {
			t.Fatalf("Mailto = %+v", got.Mailto)
		}
		wantCanonical := "<https://lists.example.test/unsub?id=123&tok=abc>, <mailto:unsub+tag@lists.example.test?subject=Leave+now>"
		if got.CanonicalHeader() != wantCanonical {
			t.Fatalf("CanonicalHeader() = %q, want %q", got.CanonicalHeader(), wantCanonical)
		}
	})

	t.Run("filters out disallowed schemes while keeping valid https and mailto entries", func(t *testing.T) {
		raw := "<http://insecure.example.test/u>, <javascript:alert(1)>, <file:///etc/passwd>, <data:text/html,hi>, <https://safe.example.test/unsub>"
		got := ParseListUnsubscribeValue(raw)
		if got.HTTPSURL != "https://safe.example.test/unsub" || got.Mailto != nil {
			t.Fatalf("got = %+v, want only safe https entry", got)
		}
		if got.CanonicalHeader() != "<https://safe.example.test/unsub>" {
			t.Fatalf("CanonicalHeader() = %q", got.CanonicalHeader())
		}
	})

	rejectCases := []struct {
		name string
		raw  string
	}{
		{name: "bare unbracketed https URL", raw: "https://lists.example.test/unsub"},
		{name: "bare unbracketed mailto URI", raw: "mailto:unsub@lists.example.test"},
		{name: "http only", raw: "<http://lists.example.test/unsub>"},
		{name: "javascript only", raw: "<javascript:alert(1)>"},
		{name: "file only", raw: "<file:///etc/hosts>"},
		{name: "data only", raw: "<data:text/plain,unsub>"},
		{name: "raw IP literal", raw: "<https://127.0.0.1/unsub>"},
		{name: "private IP literal", raw: "<https://10.0.0.1/unsub>"},
		{name: "localhost", raw: "<https://localhost/unsub>"},
		{name: "sub localhost", raw: "<https://lists.localhost/unsub>"},
		{name: "userinfo in URL", raw: "<https://user:pass@lists.example.test/unsub>"},
		{name: "fragment in URL", raw: "<https://lists.example.test/unsub#frag>"},
		{name: "missing comma between entries", raw: "<https://a.example.test/u> <https://b.example.test/u>"},
		{name: "unclosed angle bracket", raw: "<https://lists.example.test/unsub"},
		{name: "stray text outside brackets", raw: "click <https://lists.example.test/unsub>"},
		{name: "empty brackets", raw: "<>"},
	}
	for _, tc := range rejectCases {
		t.Run("rejects "+tc.name, func(t *testing.T) {
			t.Parallel()
			got := ParseListUnsubscribeValue(tc.raw)
			if got.HTTPSURL != "" || got.Mailto != nil || got.CanonicalHeader() != "" {
				t.Fatalf("ParseListUnsubscribeValue(%q) = %+v, want empty", tc.raw, got)
			}
		})
	}
}

func TestParseListUnsubscribePostValue(t *testing.T) {
	t.Parallel()

	valid := []string{
		"List-Unsubscribe=One-Click",
		"list-unsubscribe=one-click",
		"  LIST-UNSUBSCRIBE=ONE-CLICK  ",
		"(rfc8058) List-Unsubscribe=One-Click",
	}
	for _, raw := range valid {
		if got := ParseListUnsubscribePostValue(raw); got != ListUnsubscribePostOneClick {
			t.Fatalf("ParseListUnsubscribePostValue(%q) = %q, want %q", raw, got, ListUnsubscribePostOneClick)
		}
	}

	invalid := []string{
		"",
		"List-Unsubscribe=One-Click; extra=1",
		"List-Unsubscribe=One-Click, Other=Value",
		"List-Unsubscribe = One-Click",
		"List-Unsubscribe=Two-Click",
		"One-Click",
	}
	for _, raw := range invalid {
		if got := ParseListUnsubscribePostValue(raw); got != "" {
			t.Fatalf("ParseListUnsubscribePostValue(%q) = %q, want empty", raw, got)
		}
	}
}

func TestExtractListHeadersCardinalityAndAutoSubmitted(t *testing.T) {
	t.Parallel()

	t.Run("single-instance headers populate ListUnsubscribe, ListUnsubscribePost, and auto_submitted_kind", func(t *testing.T) {
		raw := "From: News <news@brand.test>\r\n" +
			"List-Id: Brand Weekly <weekly.brand.test>\r\n" +
			"List-Unsubscribe: <https://brand.test/unsub/1>, <mailto:unsub@brand.test>\r\n" +
			"List-Unsubscribe-Post: list-unsubscribe=one-click\r\n" +
			"Precedence: bulk\r\n" +
			"\r\nHello\r\n"

		lh := ExtractListHeaders([]byte(raw))
		if lh.ListID != "Brand Weekly <weekly.brand.test>" {
			t.Fatalf("ListID = %q", lh.ListID)
		}
		if lh.ListUnsubscribe != "<https://brand.test/unsub/1>, <mailto:unsub@brand.test>" {
			t.Fatalf("ListUnsubscribe = %q", lh.ListUnsubscribe)
		}
		if lh.ListUnsubscribePost != ListUnsubscribePostOneClick {
			t.Fatalf("ListUnsubscribePost = %q", lh.ListUnsubscribePost)
		}
		if lh.AutoSubmittedKind != AutoSubmittedBulk {
			t.Fatalf("AutoSubmittedKind = %q, want %q", lh.AutoSubmittedKind, AutoSubmittedBulk)
		}
	})

	t.Run("duplicate List-Unsubscribe rejects unsubscribe headers", func(t *testing.T) {
		raw := "From: News <news@brand.test>\r\n" +
			"List-Unsubscribe: <https://evil.test/unsub>\r\n" +
			"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
			"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n" +
			"\r\nBody\r\n"

		lh := ExtractListHeaders([]byte(raw))
		if lh.ListUnsubscribe != "" || lh.ListUnsubscribePost != "" {
			t.Fatalf("duplicate List-Unsubscribe should reject both: got %+v", lh)
		}
		parsed, err := ParseMIME([]byte(raw))
		if err != nil {
			t.Fatalf("ParseMIME: %v", err)
		}
		if parsed.ListUnsubscribe != "" || parsed.ListUnsubscribePost != "" {
			t.Fatalf("ParseMIME duplicate List-Unsubscribe should reject both: got %+v", parsed)
		}
	})

	t.Run("duplicate List-Unsubscribe-Post rejects one-click post header", func(t *testing.T) {
		raw := "From: News <news@brand.test>\r\n" +
			"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
			"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n" +
			"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n" +
			"\r\nBody\r\n"

		lh := ExtractListHeaders([]byte(raw))
		if lh.ListUnsubscribePost != "" {
			t.Fatalf("duplicate List-Unsubscribe-Post should be rejected, got %q", lh.ListUnsubscribePost)
		}
		if lh.ListUnsubscribe != "<https://brand.test/unsub>" {
			t.Fatalf("single List-Unsubscribe should still parse, got %q", lh.ListUnsubscribe)
		}
	})

	t.Run("fallback scanner also rejects duplicate headers", func(t *testing.T) {
		raw := "Malformed-Line-Without-Colon\r\n" +
			"List-Unsubscribe: <https://evil.test/unsub>\r\n" +
			"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
			"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n" +
			"Auto-Submitted: auto-replied\r\n" +
			"\r\nBody\r\n"

		lh := ExtractListHeaders([]byte(raw))
		if lh.ListUnsubscribe != "" || lh.ListUnsubscribePost != "" {
			t.Fatalf("fallback scanner should reject duplicates, got %+v", lh)
		}
		if lh.AutoSubmittedKind != AutoSubmittedReplied {
			t.Fatalf("AutoSubmittedKind = %q, want auto_replied", lh.AutoSubmittedKind)
		}
	})

	autoCases := []struct {
		name    string
		headers string
		want    string
	}{
		{name: "none", headers: "From: a@example.test\r\nSubject: Hi\r\n", want: AutoSubmittedNone},
		{name: "Auto-Submitted auto-replied", headers: "Auto-Submitted: auto-replied\r\n", want: AutoSubmittedReplied},
		{name: "Auto-Submitted auto-replied with param", headers: "Auto-Submitted: Auto-Replied; owner-email=a@b.test\r\n", want: AutoSubmittedReplied},
		{name: "Auto-Submitted auto-generated", headers: "Auto-Submitted: auto-generated\r\n", want: AutoSubmittedGenerated},
		{name: "Auto-Submitted auto-notified", headers: "Auto-Submitted: auto-notified\r\n", want: AutoSubmittedGenerated},
		{name: "Auto-Submitted no overrides X-Autoreply", headers: "Auto-Submitted: no\r\nX-Autoreply: yes\r\n", want: AutoSubmittedNone},
		{name: "Auto-Submitted no still allows Precedence bulk", headers: "Auto-Submitted: no\r\nPrecedence: bulk\r\n", want: AutoSubmittedBulk},
		{name: "X-Autoreply yes", headers: "X-Autoreply: yes\r\n", want: AutoSubmittedReplied},
		{name: "Precedence list", headers: "Precedence: list\r\n", want: AutoSubmittedBulk},
		{name: "Precedence junk", headers: "Precedence: junk\r\n", want: AutoSubmittedBulk},
		{name: "Precedence auto_reply", headers: "Precedence: auto_reply\r\n", want: AutoSubmittedReplied},
	}
	for _, tc := range autoCases {
		t.Run("auto_submitted_kind/"+tc.name, func(t *testing.T) {
			t.Parallel()
			raw := []byte(tc.headers + "\r\nBody\r\n")
			if got := ExtractAutoSubmittedKind(raw); got != tc.want {
				t.Fatalf("ExtractAutoSubmittedKind() = %q, want %q", got, tc.want)
			}
			if got := ExtractListHeaders(raw).AutoSubmittedKind; got != tc.want {
				t.Fatalf("ExtractListHeaders().AutoSubmittedKind = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestParseTrustedAuthResultsListUnsubscribeDKIM(t *testing.T) {
	t.Parallel()

	gmail := AuthservMatcherForAccount(ProviderGmail, "imap.gmail.com")
	m365 := AuthservMatcherForAccount(ProviderMicrosoft365, "outlook.office365.com")
	generic := AuthservMatcherForAccount(ProviderGeneric, "imap.example.test")

	cases := []struct {
		name    string
		matcher AuthservMatcher
		raw     string
		want    TrustedAuthResult
	}{
		{
			name:    "Gmail header.i + header.s + header.b correlates with DKIM-Signature covering both headers",
			matcher: gmail,
			raw: "Authentication-Results: mx.google.com;\r\n" +
				" dkim=pass header.i=@news.brand.test header.s=s2026 header.b=AbCdEfGh;\r\n" +
				" dmarc=pass (p=REJECT) header.from=news.brand.test\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=news.brand.test; s=s2026;\r\n" +
				" h=from:to:subject:list-unsubscribe:list-unsubscribe-post;\r\n" +
				" b=AbCdEfGhIjKlMnOpQrStUvWxYz==\r\n" +
				"From: Brand <digest@news.brand.test>\r\n" +
				"List-Unsubscribe: <https://brand.test/unsub/1>\r\n" +
				"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHi\r\n",
			want: TrustedAuthResult{DMARCPass: true, SenderVerified: true, ListUnsubscribeDKIMOK: true},
		},
		{
			name:    "M365 bare Authentication-Results with header.d + header.s correlates without DMARC",
			matcher: m365,
			raw: "Authentication-Results: dkim=pass header.d=brand.test header.s=sel1\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=sel1;\r\n" +
				" h=From:List-Unsubscribe:List-Unsubscribe-Post:Subject;\r\n" +
				" b=Z1234567890==\r\n" +
				"From: news@brand.test\r\n" +
				"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
				"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHi\r\n",
			want: TrustedAuthResult{DMARCPass: false, SenderVerified: true, ListUnsubscribeDKIMOK: true},
		},
		{
			name:    "DKIM-Signature missing list-unsubscribe-post in h= fails closed",
			matcher: gmail,
			raw: "Authentication-Results: mx.google.com;\r\n" +
				" dkim=pass header.i=@brand.test header.s=s1 header.b=AbCdEfGh;\r\n" +
				" dmarc=pass header.from=brand.test\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:subject:list-unsubscribe; b=AbCdEfGh111==\r\n" +
				"From: news@brand.test\r\n" +
				"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
				"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHi\r\n",
			want: TrustedAuthResult{DMARCPass: true, SenderVerified: true, ListUnsubscribeDKIMOK: false},
		},
		{
			name:    "duplicate List-Unsubscribe header defeats RFC 6376 prepending bypass",
			matcher: gmail,
			raw: "Authentication-Results: mx.google.com;\r\n" +
				" dkim=pass header.i=@brand.test header.s=s1 header.b=AbCdEfGh;\r\n" +
				" dmarc=pass header.from=brand.test\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:list-unsubscribe:list-unsubscribe-post; b=AbCdEfGh111==\r\n" +
				"From: news@brand.test\r\n" +
				"List-Unsubscribe: <https://attacker.test/steal>\r\n" +
				"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
				"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHi\r\n",
			want: TrustedAuthResult{DMARCPass: true, SenderVerified: true, ListUnsubscribeDKIMOK: false},
		},
		{
			name:    "injected fake DKIM-Signature with different header.b does not fool correlation",
			matcher: gmail,
			raw: "Authentication-Results: mx.google.com;\r\n" +
				" dkim=pass header.i=@brand.test header.s=s1 header.b=RealSig1;\r\n" +
				" dmarc=pass header.from=brand.test\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:list-unsubscribe:list-unsubscribe-post; b=FakeSig222==\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:subject; b=RealSig111==\r\n" +
				"From: news@brand.test\r\n" +
				"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
				"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHi\r\n",
			want: TrustedAuthResult{DMARCPass: true, SenderVerified: true, ListUnsubscribeDKIMOK: false},
		},
		{
			name:    "ambiguous duplicate d=/s= DKIM-Signatures without header.b fail closed",
			matcher: generic,
			raw: "Authentication-Results: mx.example.test;\r\n" +
				" dkim=pass header.d=brand.test header.s=s1;\r\n" +
				" dmarc=pass header.from=brand.test\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:list-unsubscribe:list-unsubscribe-post; b=ForgedSig==\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:subject; b=RealSig==\r\n" +
				"From: news@brand.test\r\n" +
				"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
				"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHi\r\n",
			want: TrustedAuthResult{DMARCPass: true, SenderVerified: true, ListUnsubscribeDKIMOK: false},
		},
		{
			name:    "multiple passing signatures where one distinct domain covers both succeeds",
			matcher: gmail,
			raw: "Authentication-Results: mx.google.com;\r\n" +
				" dkim=pass header.i=@brand.test header.s=b1 header.b=BrandSig;\r\n" +
				" dkim=pass header.i=@esp.test header.s=e1 header.b=EspSig12;\r\n" +
				" dmarc=pass header.from=brand.test\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=b1; h=from:subject; b=BrandSig99==\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=esp.test; s=e1; h=from:list-unsubscribe:list-unsubscribe-post; b=EspSig1299==\r\n" +
				"From: news@brand.test\r\n" +
				"List-Unsubscribe: <https://esp.test/unsub>\r\n" +
				"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHi\r\n",
			want: TrustedAuthResult{DMARCPass: true, SenderVerified: true, ListUnsubscribeDKIMOK: true},
		},
		{
			name:    "dkim=fail never sets ListUnsubscribeDKIMOK",
			matcher: gmail,
			raw: "Authentication-Results: mx.google.com;\r\n" +
				" dkim=fail header.i=@brand.test header.s=s1 header.b=AbCdEfGh;\r\n" +
				" dmarc=pass header.from=brand.test\r\n" +
				"DKIM-Signature: v=1; a=rsa-sha256; d=brand.test; s=s1; h=from:list-unsubscribe:list-unsubscribe-post; b=AbCdEfGh111==\r\n" +
				"From: news@brand.test\r\n" +
				"List-Unsubscribe: <https://brand.test/unsub>\r\n" +
				"List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nHi\r\n",
			want: TrustedAuthResult{DMARCPass: true, SenderVerified: true, ListUnsubscribeDKIMOK: false},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ParseTrustedAuthResults([]byte(tc.raw), tc.matcher)
			if got != tc.want {
				t.Fatalf("ParseTrustedAuthResults() = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestDeriveListKey(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		listID    string
		listUnsub string
		fromAddr  string
		want      string
	}{
		{
			name:      "tier 1 uses lowercased List-Id token ignoring display phrase and whitespace",
			listID:    `"Engineering Weekly" < Eng-Weekly . Lists.Example.Test >`,
			listUnsub: "<https://lists.example.test/unsub>",
			fromAddr:  "news@example.test",
			want:      "list_id:eng-weekly.lists.example.test",
		},
		{
			name:      "tier 1 keeps shared notifications@github.com split per List-Id",
			listID:    "tumbleweedlabs/outpost <outpost.tumbleweedlabs.github.com>",
			listUnsub: "<https://github.com/notifications/unsubscribe/1>",
			fromAddr:  "notifications@github.com",
			want:      "list_id:outpost.tumbleweedlabs.github.com",
		},
		{
			name:      "tier 1 rejects .localhost and falls back to tier 2 sender_unsub",
			listID:    "Local <12345.localhost>",
			listUnsub: "<https://u1.ct.sendgrid.net/unsub/abc>",
			fromAddr:  "Newsletter <news@merchant-a.test>",
			want:      "sender_unsub:merchant-a.test|u1.ct.sendgrid.net",
		},
		{
			name:      "tier 2 prevents shared ESP collision across unrelated merchants",
			listID:    "",
			listUnsub: "<https://u1.ct.sendgrid.net/unsub/xyz>",
			fromAddr:  "news@merchant-b.test",
			want:      "sender_unsub:merchant-b.test|u1.ct.sendgrid.net",
		},
		{
			name:      "tier 2 mailto strips +token subaddress for stability across campaigns",
			listID:    "",
			listUnsub: "<mailto:unsub+campaign9981@mail.brand.test?subject=Unsubscribe>",
			fromAddr:  "digest@brand.test",
			want:      "sender_unsub:brand.test|unsub@mail.brand.test",
		},
		{
			name:      "tier 3 falls back to normalized sender address when List-Id and List-Unsubscribe are absent",
			listID:    "",
			listUnsub: "",
			fromAddr:  "Weekly Digest <Digest@SmallBlog.Test>",
			want:      "sender:digest@smallblog.test",
		},
		{
			name:      "tier 3 falls back when List-Id is .localhost and List-Unsubscribe is invalid",
			listID:    "<local.localhost>",
			listUnsub: "<http://insecure.example.test/unsub>",
			fromAddr:  "news@smallblog.test",
			want:      "sender:news@smallblog.test",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := DeriveListKey(tc.listID, tc.listUnsub, tc.fromAddr); got != tc.want {
				t.Fatalf("DeriveListKey(%q, %q, %q) = %q, want %q", tc.listID, tc.listUnsub, tc.fromAddr, got, tc.want)
			}
		})
	}
}

func TestParseUnsubscribeMailto(t *testing.T) {
	t.Parallel()

	t.Run("preserves + subaddress and subject/body while stripping CR/LF, controls, and other params", func(t *testing.T) {
		raw := "MAILTO:unsub+tok123@Lists.Example.Test?subject=Unsub+now%20please%0D%0ABcc:evil@x.test&body=remove+me%00%0Anow&cc=spy@evil.test&bcc=spy2@evil.test&to=extra@evil.test&in-reply-to=%3Cabc%3E"
		got, err := ParseUnsubscribeMailto(raw)
		if err != nil {
			t.Fatalf("ParseUnsubscribeMailto: %v", err)
		}
		if got.To != "unsub+tok123@lists.example.test" {
			t.Fatalf("To = %q", got.To)
		}
		if got.Subject != "Unsub+now pleaseBcc:evil@x.test" {
			t.Fatalf("Subject = %q", got.Subject)
		}
		if got.Body != "remove+menow" {
			t.Fatalf("Body = %q", got.Body)
		}
		if strings.ContainsAny(got.Subject+got.Body, "\r\n\x00") {
			t.Fatalf("control chars survived: %+v", got)
		}
	})

	rejects := []string{
		"",
		"https://lists.example.test/unsub",
		"mailto:",
		"mailto:a@example.test,b@example.test",
		"mailto:a@example.test%2Cb@example.test",
		"mailto:unsub@localhost",
		"mailto:unsub@foo.localhost",
		"mailto:unsub@example.test#frag",
		"mailto:bad address@example.test",
		"mailto:unsub@example.test\r\nBcc:evil@x.test",
	}
	for _, raw := range rejects {
		if _, err := ParseUnsubscribeMailto(raw); err == nil {
			t.Fatalf("ParseUnsubscribeMailto(%q) unexpectedly succeeded", raw)
		}
	}
}

func TestOneClickUnsubscribeClientSSRF(t *testing.T) {
	t.Parallel()

	var (
		hitCount   atomic.Int64
		gotMethod  atomic.Value
		gotCT      atomic.Value
		gotUA      atomic.Value
		gotBody    atomic.Value
		gotCookie  atomic.Value
		gotAuth    atomic.Value
		gotReferer atomic.Value
	)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitCount.Add(1)
		gotMethod.Store(r.Method)
		gotCT.Store(r.Header.Get("Content-Type"))
		gotUA.Store(r.Header.Get("User-Agent"))
		gotCookie.Store(r.Header.Get("Cookie"))
		gotAuth.Store(r.Header.Get("Authorization"))
		gotReferer.Store(r.Header.Get("Referer"))
		body, _ := io.ReadAll(r.Body)
		gotBody.Store(string(body))

		switch r.URL.Path {
		case "/ok":
			http.SetCookie(w, &http.Cookie{Name: "session", Value: "should-never-persist"})
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
		case "/accepted":
			w.WriteHeader(http.StatusAccepted)
		case "/redirect-302":
			w.Header().Set("Location", "https://example.com/ok")
			w.WriteHeader(http.StatusFound)
		case "/redirect-307":
			w.Header().Set("Location", "https://example.com/ok")
			w.WriteHeader(http.StatusTemporaryRedirect)
		case "/fail-500":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("SECRET_RESPONSE_BODY_MARKER"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	srvAddr := srv.Listener.Addr().String()

	publicIP := netip.MustParseAddr("93.184.216.34")
	var dialAttempts atomic.Int64
	client := OneClickUnsubscribeClient{
		Timeout: 5 * time.Second,
		Network: outbound.Network{
			RootCAs: pool,
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				switch strings.TrimSuffix(strings.ToLower(host), ".") {
				case "example.com":
					return []netip.Addr{publicIP}, nil
				case "loopback.example.test":
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				case "rfc1918.example.test":
					return []netip.Addr{netip.MustParseAddr("10.0.0.5")}, nil
				case "metadata.example.test":
					return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
				case "cgnat.example.test":
					return []netip.Addr{netip.MustParseAddr("100.64.0.1")}, nil
				case "ipv6loop.example.test":
					return []netip.Addr{netip.MustParseAddr("::1")}, nil
				default:
					return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
				}
			},
			Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
				dialAttempts.Add(1)
				var d net.Dialer
				return d.DialContext(ctx, network, srvAddr)
			},
		},
	}

	// 1. 2xx POST succeeds with exact RFC 8058 contract and zero identifying headers.
	if err := client.Post(t.Context(), "https://example.com/ok?token=SECRET_URL_TOKEN"); err != nil {
		t.Fatalf("Post(/ok) error = %v", err)
	}
	if gotMethod.Load() != http.MethodPost {
		t.Fatalf("method = %v, want POST", gotMethod.Load())
	}
	if gotCT.Load() != "application/x-www-form-urlencoded" {
		t.Fatalf("Content-Type = %v", gotCT.Load())
	}
	if gotUA.Load() != unsubscribePostUserAgent {
		t.Fatalf("User-Agent = %v, want %q", gotUA.Load(), unsubscribePostUserAgent)
	}
	if gotBody.Load() != ListUnsubscribePostOneClick {
		t.Fatalf("body = %v, want %q", gotBody.Load(), ListUnsubscribePostOneClick)
	}
	if gotCookie.Load() != "" || gotAuth.Load() != "" || gotReferer.Load() != "" {
		t.Fatalf("unexpected identifying headers: cookie=%v auth=%v referer=%v", gotCookie.Load(), gotAuth.Load(), gotReferer.Load())
	}

	// Second call must NOT send back the Set-Cookie from the first response.
	if err := client.Post(t.Context(), "https://example.com/accepted"); err != nil {
		t.Fatalf("Post(/accepted) error = %v", err)
	}
	if gotCookie.Load() != "" {
		t.Fatalf("second request leaked cookie %v", gotCookie.Load())
	}

	// 2. Strict zero redirects: 302 and 307 fail immediately without following to /ok.
	for _, path := range []string{"/redirect-302", "/redirect-307"} {
		beforeHits := hitCount.Load()
		err := client.Post(t.Context(), "https://example.com"+path+"?tok=SECRET_REDIR_TOK")
		if !errors.Is(err, ErrUnsubscribeRedirect) {
			t.Fatalf("Post(%s) err = %v, want ErrUnsubscribeRedirect", path, err)
		}
		if hitCount.Load() != beforeHits+1 {
			t.Fatalf("Post(%s) followed redirect: hits went from %d to %d", path, beforeHits, hitCount.Load())
		}
		if strings.Contains(err.Error(), "SECRET_REDIR_TOK") {
			t.Fatalf("redirect error leaked URL token: %v", err)
		}
	}

	// 3. 5xx fails with generic error leaking neither URL token nor response body.
	err := client.Post(t.Context(), "https://example.com/fail-500?tok=SECRET_500_TOK")
	if !errors.Is(err, ErrUnsubscribeHTTPStatus) {
		t.Fatalf("Post(/fail-500) err = %v, want ErrUnsubscribeHTTPStatus", err)
	}
	if strings.Contains(err.Error(), "SECRET_500_TOK") || strings.Contains(err.Error(), "SECRET_RESPONSE_BODY_MARKER") {
		t.Fatalf("500 error leaked sensitive data: %v", err)
	}

	// 4. Non-HTTPS schemes and private/loopback/metadata/CGNAT destinations are rejected without dialing.
	blockedURLs := []string{
		"http://example.com/ok",
		"https://127.0.0.1/ok",
		"https://10.0.0.1/ok",
		"https://169.254.169.254/latest/meta-data",
		"https://localhost/ok",
		"https://loopback.example.test/ok",
		"https://rfc1918.example.test/ok",
		"https://metadata.example.test/ok",
		"https://cgnat.example.test/ok",
		"https://ipv6loop.example.test/ok",
	}
	dialsBefore := dialAttempts.Load()
	for _, u := range blockedURLs {
		if err := client.Post(t.Context(), u); !errors.Is(err, ErrUnsubscribeBlocked) {
			t.Fatalf("Post(%q) err = %v, want ErrUnsubscribeBlocked", u, err)
		}
	}
	if dialAttempts.Load() != dialsBefore {
		t.Fatalf("blocked destinations triggered %d dial attempts", dialAttempts.Load()-dialsBefore)
	}
}
