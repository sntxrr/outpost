package mail

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestAuthservMatcherForAccount(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		provider string
		host     string
		trust    []string
		reject   []string
	}{
		{
			name:     "gmail preset trusts only mx.google.com and rejects imap/gmail hosts",
			provider: ProviderGmail,
			host:     "imap.gmail.com",
			trust:    []string{"mx.google.com", "MX.GOOGLE.COM."},
			reject:   []string{"imap.gmail.com", "gmail.com", "mail.gmail.com", "evil.example", "mx.google.com.evil.example", "notmx.google.com", "google.com", ""},
		},
		{
			name:     "microsoft365 preset trusts Exchange Online protection and prod domains only",
			provider: ProviderMicrosoft365,
			host:     "outlook.office365.com",
			trust: []string{
				"spf.protection.outlook.com",
				"sn6nam10ft012.mail.protection.outlook.com",
				"dm6pr01mb4123.prod.exchangelabs.com",
			},
			reject: []string{"outlook.office365.com", "office365.com", "outlook.com", "evil.example", "eviloutlook.com", "mx.google.com", "protection.outlook.com.evil.test"},
		},
		{
			name:     "fastmail preset trusts messagingengine.com only",
			provider: ProviderFastmail,
			host:     "imap.fastmail.com",
			trust:    []string{"mx1.messagingengine.com", "in1-smtp.messagingengine.com", "messagingengine.com"},
			reject:   []string{"imap.fastmail.com", "fastmail.com", "mail.fastmail.fm", "evil.example", "evilfastmail.com", "mx.google.com"},
		},
		{
			name:     "icloud preset trusts me.com and icloud.com only",
			provider: ProviderICloud,
			host:     "imap.mail.me.com",
			trust:    []string{"mr85p00im-qujn11040201.me.com", "mail.icloud.com", "me.com"},
			reject:   []string{"mac.com", "evil.example", "evilme.com", "mx.google.com"},
		},
		{
			name:     "pop3 gmail host derives gmail authserv-id only",
			provider: ProviderPOP3,
			host:     "pop.gmail.com",
			trust:    []string{"mx.google.com"},
			reject:   []string{"pop.gmail.com", "gmail.com", "evil.example", "mx1.messagingengine.com"},
		},
		{
			name:     "pop3 fastmail host derives messagingengine authserv-id only",
			provider: ProviderPOP3,
			host:     "pop.fastmail.com",
			trust:    []string{"mx1.messagingengine.com"},
			reject:   []string{"pop.fastmail.com", "fastmail.com", "evil.example", "mx.google.com"},
		},
		{
			name:     "generic IMAP trusts incoming host and its registrable domain",
			provider: ProviderGeneric,
			host:     "imap.example.test",
			trust:    []string{"imap.example.test", "mx.example.test", "mail.example.test", "example.test", "MX.EXAMPLE.TEST."},
			reject:   []string{"evil.test", "example.test.evil.com", "notexample.test", "mx.google.com", "test"},
		},
		{
			name:     "generic POP3 with multi-part public suffix does not trust the public suffix",
			provider: ProviderPOP3,
			host:     "pop.company.co.uk",
			trust:    []string{"pop.company.co.uk", "mx.company.co.uk", "company.co.uk"},
			reject:   []string{"evil.co.uk", "co.uk", "uk", "mx.google.com"},
		},
		{
			name:     "bare public suffix never trusts sibling domains",
			provider: ProviderGeneric,
			host:     "co.uk",
			trust:    []string{"co.uk"},
			reject:   []string{"evil.co.uk", "bank.co.uk"},
		},
		{
			name:     "private public suffix isolates tenant subdomain",
			provider: ProviderGeneric,
			host:     "mail.mybox.github.io",
			trust:    []string{"mail.mybox.github.io", "mx.mybox.github.io", "mybox.github.io"},
			reject:   []string{"attacker.github.io", "github.io"},
		},
		{
			name:     "local bridge IP trusts nothing",
			provider: ProviderGeneric,
			host:     "127.0.0.1",
			reject:   []string{"127.0.0.1", "localhost", "mx.google.com", "example.test"},
		},
		{
			name:     "localhost matches only exact localhost",
			provider: ProviderGeneric,
			host:     "localhost",
			trust:    []string{"localhost", "LOCALHOST"},
			reject:   []string{"sub.localhost", "mx.google.com", "example.test"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			m := AuthservMatcherForAccount(tc.provider, tc.host)
			for _, id := range tc.trust {
				if !m.Match(id) {
					t.Errorf("Match(%q) = false, want true", id)
				}
			}
			for _, id := range tc.reject {
				if m.Match(id) {
					t.Errorf("Match(%q) = true, want false", id)
				}
			}
		})
	}
}

func TestParseTrustedAuthResults(t *testing.T) {
	t.Parallel()

	gmail := AuthservMatcherForAccount(ProviderGmail, "imap.gmail.com")
	generic := AuthservMatcherForAccount(ProviderGeneric, "imap.example.test")
	m365 := AuthservMatcherForAccount(ProviderMicrosoft365, "outlook.office365.com")
	icloud := AuthservMatcherForAccount(ProviderICloud, "imap.mail.me.com")

	msg := func(headers ...string) []byte {
		return []byte(strings.Join(headers, "\r\n") + "\r\n\r\nHello body.\r\n")
	}

	cases := []struct {
		name    string
		matcher AuthservMatcher
		raw     []byte
		want    TrustedAuthResult
	}{
		{
			name:    "trusted Gmail folded header with DMARC pass and BIMI selector",
			matcher: gmail,
			raw: msg(
				"Delivered-To: alice@gmail.com",
				"Received: from mail.brand.example by mx.google.com with ESMTPS",
				"Authentication-Results: mx.google.com;\r\n"+
					"       dkim=pass header.i=@brand.example header.s=s1 header.b=\"AbCd+Ef/==\";\r\n"+
					"       spf=pass (google.com: domain of bounce@brand.example designates 198.51.100.1 as permitted sender) smtp.mailfrom=bounce@brand.example;\r\n"+
					"       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=brand.example;\r\n"+
					"       bimi=pass header.d=brand.example header.selector=brand2026",
				"From: Brand Security <security@brand.example>",
				"To: alice@gmail.com",
				"Subject: Verified",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "brand2026", SenderVerified: true},
		},
		{
			name:    "trusted header without BIMI entry falls back to BIMI-Selector header",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example",
				"BIMI-Selector: v=BIMI1; s=Spring2026;",
				"From: Billing <billing@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "spring2026", SenderVerified: true},
		},
		{
			name:    "trusted header with DMARC pass and no BIMI selector stores empty selector",
			matcher: generic,
			raw: msg(
				"Authentication-Results: imap.example.test; dmarc=pass header.from=brand.example",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "trusted header with omitted header.from still passes for single valid From",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=pass",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "trusted M365 header with authserv-id, action=none and no spaces after semicolons",
			matcher: m365,
			raw: msg(
				"Authentication-Results: spf.protection.outlook.com;spf=pass (sender IP is 198.51.100.1) smtp.mailfrom=brand.example;dkim=pass header.d=brand.example;dmarc=pass action=none header.from=brand.example;",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "trusted M365 Exchange Online bare header without authserv-id",
			matcher: m365,
			raw: msg(
				"Authentication-Results: spf=pass (sender IP is 198.51.100.1) smtp.mailfrom=brand.example; dkim=pass (signature was verified) header.d=brand.example;dmarc=pass action=none header.from=brand.example;compauth=pass reason=100",
				"BIMI-Selector: v=BIMI1; s=o365brand;",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "o365brand", SenderVerified: true},
		},
		{
			name:    "M365 rejects untrusted explicit authserv-id even with bare mode enabled",
			matcher: m365,
			raw: msg(
				"Authentication-Results: evil.example; dmarc=pass header.from=brand.example",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "bare header without authserv-id is rejected on Gmail and generic accounts",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: spf=pass smtp.mailfrom=brand.example; dmarc=pass action=none header.from=brand.example",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "versioned authres and method version with quoted authserv-id and DSN empty mailfrom",
			matcher: gmail,
			raw: msg(
				`Authentication-Results: "mx.google.com" 1; spf=none smtp.mailfrom=; dkim=pass header.i="john doe"@brand.example; dmarc/1=pass header.from="BRAND.EXAMPLE."; bimi/1=pass header.d=brand.example header.selector=custom`,
				"From: =?UTF-8?Q?Caf=C3=A9_Brand?= <hello@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "custom", SenderVerified: true},
		},
		{
			name:    "topmost trusted header lacking dmarc does not fall through to lower spoofed header",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dkim=pass header.d=brand.example",
				"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example; bimi=pass header.selector=forged",
				"From: hello@brand.example",
			),
			want: TrustedAuthResult{DMARCPass: false, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "topmost untrusted Authentication-Results stops scan before lower matching header",
			matcher: generic,
			raw: msg(
				"Authentication-Results: evil.example; spf=pass",
				"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example",
				"From: hello@brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "spoofed imap.gmail.com authserv-id on Gmail account is rejected",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: imap.gmail.com; dmarc=pass header.from=brand.example; bimi=pass header.selector=evil",
				"From: security@brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "BIMI header.d matches organizational parent domain of subdomain From",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=pass header.from=mail.brand.example; bimi=pass header.d=brand.example header.selector=corp",
				"From: alerts@mail.brand.example",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "corp", SenderVerified: true},
		},
		{
			name:    "spoofed untrusted authserv-id is completely ignored",
			matcher: generic,
			raw: msg(
				"Authentication-Results: attacker.example; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=evil",
				"From: security@brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "spoofed Gmail authserv-id on a generic account is rejected",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=pass header.from=brand.example; bimi=pass header.selector=evil",
				"From: security@brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "topmost trusted dmarc=fail beats lower forged header claiming same authserv-id",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=fail header.from=brand.example",
				"Authentication-Results: mx.google.com; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=forged",
				"BIMI-Selector: v=BIMI1; s=forged;",
				"From: security@brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "forged bimi=pass below Received hop cannot attach selector after trusted dmarc=pass",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example",
				"Received: from external.attacker.example by mx.example.test",
				"Authentication-Results: mx.example.test; bimi=pass header.d=brand.example header.selector=forged",
				"From: security@brand.example",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "comment injection containing semicolon and dmarc=pass cannot spoof DMARC",
			matcher: gmail,
			raw: msg(
				`Authentication-Results: mx.google.com; spf=pass (note (nested); dmarc=pass header.from=brand.example) smtp.mailfrom=a@evil.example; dmarc=fail header.from=brand.example`,
				"From: security@brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "quoted string injection containing semicolon and dmarc=pass cannot spoof DMARC",
			matcher: gmail,
			raw: msg(
				`Authentication-Results: mx.google.com; dkim=fail reason="bad\"; dmarc=pass header.from=brand.example"; dmarc=fail header.from=brand.example`,
				"From: security@brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "mismatched header.from vs From domain is rejected",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=pass header.from=evil.example; bimi=pass header.d=evil.example header.selector=evil",
				"From: security@bank.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "duplicate From headers are rejected",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=pass header.from=bank.example",
				"From: security@bank.example",
				"From: attacker@evil.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "multiple addresses in single From header are rejected",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=pass header.from=bank.example",
				"From: security@bank.example, attacker@evil.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "unrelated BIMI header.d drops selector while keeping DMARC pass",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=pass header.from=bank.example; bimi=pass header.d=other.example header.selector=evil",
				"From: security@bank.example",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "explicit provider bimi=declined suppresses BIMI-Selector fallback",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=pass header.from=bank.example; bimi=declined",
				"BIMI-Selector: v=BIMI1; s=brand2026;",
				"From: security@bank.example",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "duplicate BIMI-Selector headers are ignored",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=pass header.from=bank.example",
				"BIMI-Selector: v=BIMI1; s=first;",
				"BIMI-Selector: v=BIMI1; s=second;",
				"From: security@bank.example",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "DNS-injection BIMI selector is rejected",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=pass header.from=bank.example; bimi=pass header.d=bank.example header.selector=evil.attacker.com",
				"From: security@bank.example",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "X-Original-Authentication-Results and ARC-Authentication-Results are ignored",
			matcher: gmail,
			raw: msg(
				"X-Original-Authentication-Results: mx.google.com; dmarc=pass header.from=bank.example",
				"ARC-Authentication-Results: i=1; mx.google.com; dmarc=pass header.from=bank.example",
				"From: security@bank.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "Authentication-Results in message body is never read as a header",
			matcher: gmail,
			raw: []byte(strings.Join([]string{
				"From: security@bank.example",
				"Subject: Body smuggling",
				"",
				"Authentication-Results: mx.google.com; dmarc=pass header.from=bank.example; bimi=pass header.selector=evil",
				"",
			}, "\r\n")),
			want: TrustedAuthResult{},
		},
		{
			name:    "malformed unclosed comment fails closed",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; (unclosed comment; dmarc=pass header.from=bank.example",
				"From: security@bank.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "header with none result does not pass DMARC",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; none",
				"From: security@bank.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "dmarc=pass verifies sender even when spf=fail on forwarded mail",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; spf=fail smtp.mailfrom=forwarder@relay.example; dkim=pass header.d=brand.example; dmarc=pass header.from=brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, SenderVerified: true},
		},
		{
			name:    "dmarc=none with relaxed-aligned dkim=pass header.d verifies sender",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=none; dkim=pass header.d=mail.brand.example",
				"From: Organizer <org@calendar.brand.example>",
			),
			want: TrustedAuthResult{SenderVerified: true},
		},
		{
			name:    "dmarc=none with Gmail dkim=pass header.i relaxed-aligned verifies sender",
			matcher: gmail,
			raw: msg(
				"Authentication-Results: mx.google.com; dmarc=none; dkim=pass header.i=@sub.brand.example header.s=s1",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{SenderVerified: true},
		},
		{
			name:    "dmarc=none with relaxed-aligned spf=pass smtp.mailfrom address verifies sender",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=none; spf=pass smtp.mailfrom=bounces@mail.brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{SenderVerified: true},
		},
		{
			name:    "dmarc=none with relaxed-aligned spf=pass bare smtp.mailfrom domain verifies sender",
			matcher: m365,
			raw: msg(
				"Authentication-Results: spf=pass smtp.mailfrom=sub.brand.example; dmarc=none",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{SenderVerified: true},
		},
		{
			name:    "spf=pass with header.from only (no smtp.mailfrom) is rejected",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; spf=pass header.from=brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "spf=pass with smtp.helo only (no smtp.mailfrom) is rejected",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; spf=pass smtp.helo=mail.brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "spf=pass with misaligned smtp.mailfrom is rejected even if header.from matches",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; spf=pass smtp.mailfrom=bounce@other.example header.from=brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "spf=pass with empty smtp.mailfrom DSN is rejected",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; spf=pass smtp.mailfrom=",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "misaligned dkim=pass header.d is rejected",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dkim=pass header.d=other.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "misaligned dkim=pass header.d is rejected even if header.i looks aligned",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dkim=pass header.d=other.example header.i=@brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "sibling domains under multi-part public suffix are not aligned",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dkim=pass header.d=evil.co.uk; spf=pass smtp.mailfrom=a@evil.co.uk",
				"From: Organizer <org@company.co.uk>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "bare public suffix never aligns",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dkim=pass header.d=co.uk",
				"From: Organizer <org@co.uk>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "sibling tenants under private public suffix are not aligned",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dkim=pass header.d=evil.github.io",
				"From: Organizer <org@good.github.io>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "any spf=fail without dmarc=pass rejects aligned dkim=pass",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=none; spf=fail smtp.mailfrom=org@brand.example; dkim=pass header.d=brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "any dkim=fail without dmarc=pass rejects aligned dkim=pass and spf=pass",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dkim=fail header.d=other.example; dkim=pass header.d=brand.example; spf=pass smtp.mailfrom=org@brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "dmarc=fail rejects aligned dkim=pass and spf=pass",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=fail header.from=brand.example; dkim=pass header.d=brand.example; spf=pass smtp.mailfrom=org@brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "mismatched dmarc=pass header.from rejects aligned dkim=pass fallback",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dmarc=pass header.from=other.example; dkim=pass header.d=brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "untrusted authserv-id with aligned dkim=pass and spf=pass is rejected",
			matcher: generic,
			raw: msg(
				"Authentication-Results: attacker.example; dkim=pass header.d=brand.example; spf=pass smtp.mailfrom=org@brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "lower aligned dkim=pass does not pass when topmost trusted header has no pass",
			matcher: generic,
			raw: msg(
				"Authentication-Results: mx.example.test; dkim=none; spf=none",
				"Authentication-Results: mx.example.test; dkim=pass header.d=brand.example",
				"From: Organizer <org@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "iCloud multi-header ingress block with interleaved Apple metadata headers passes DMARC and captures BIMI selector",
			matcher: icloud,
			raw: msg(
				"Received: from mail.brand.example by mx01.mail.icloud.com with ESMTPS",
				"Authentication-Results: bimi.icloud.com; bimi=pass header.d=brand.example header.selector=apple2026",
				"X-ARC-Info: policy=fail; arc=none",
				"Authentication-Results: arc.icloud.com; arc=none",
				"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=brand.example",
				"X-DMARC-Policy: v=DMARC1; p=reject; fo=1",
				"X-DMARC-Info: pass=pass; dmarc-policy=reject; pdomain=brand.example",
				"Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=brand.example",
				"Authentication-Results: spf.icloud.com; spf=pass smtp.mailfrom=bounce@brand.example",
				"Received: from internal.brand.example by mail.brand.example with ESMTPS",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "apple2026", SenderVerified: true},
		},
		{
			name:    "iCloud multi-header ingress block with bimi=none still passes DMARC from dmarc.icloud.com",
			matcher: icloud,
			raw: msg(
				"Received: from mail.brand.example by mx01.mail.icloud.com with ESMTPS",
				"Authentication-Results: bimi.icloud.com; bimi=none",
				"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=brand.example",
				"Received: from sender.brand.example by mail.brand.example",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{DMARCPass: true, BIMISelector: "", SenderVerified: true},
		},
		{
			name:    "iCloud rejects forged dmarc.icloud.com header placed below external Received hop",
			matcher: icloud,
			raw: msg(
				"Received: from attacker.example by mx01.mail.icloud.com with ESMTPS",
				"Authentication-Results: bimi.icloud.com; bimi=none",
				"Received: from forged.internal by attacker.example with ESMTP",
				"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=brand.example",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "iCloud rejects forged dkim-verifier.icloud.com header placed after From with no Received separator",
			matcher: icloud,
			raw: msg(
				"Authentication-Results: bimi.icloud.com; bimi=none",
				"From: Brand <hello@brand.example>",
				"Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "iCloud rejects forged dmarc.icloud.com header placed after From with no Received separator",
			matcher: icloud,
			raw: msg(
				"Authentication-Results: bimi.icloud.com; bimi=none",
				"From: Brand <hello@brand.example>",
				"Subject: Forged",
				"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=brand.example",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "iCloud stops at repeated authserv-id so duplicate dmarc.icloud.com or dkim-verifier.icloud.com cannot spoof",
			matcher: icloud,
			raw: msg(
				"Authentication-Results: bimi.icloud.com; bimi=none",
				"Authentication-Results: dkim-verifier.icloud.com; dkim=none",
				"Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=brand.example",
				"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=brand.example",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "iCloud stops at untrusted Authentication-Results header before lower dmarc.icloud.com",
			matcher: icloud,
			raw: msg(
				"Authentication-Results: bimi.icloud.com; bimi=none",
				"Authentication-Results: evil.example; spf=pass",
				"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=brand.example",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{},
		},
		{
			name:    "iCloud dmarc=fail is never overridden by a lower dmarc=pass header",
			matcher: icloud,
			raw: msg(
				"Authentication-Results: bimi.icloud.com; bimi=none",
				"Authentication-Results: dmarc.icloud.com; dmarc=fail header.from=brand.example",
				"Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=brand.example",
				"From: Brand <hello@brand.example>",
			),
			want: TrustedAuthResult{},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ParseTrustedAuthResults(tc.raw, tc.matcher)
			if got != tc.want {
				t.Fatalf("ParseTrustedAuthResults() = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestParseTrustedAuthResultsLargeFoldedHeaders(t *testing.T) {
	t.Parallel()
	gmail := AuthservMatcherForAccount(ProviderGmail, "imap.gmail.com")

	// Unrelated oversized folded header (hundreds of KiB of continuation lines)
	// must unfold in linear time without interfering with valid auth headers.
	pad := "X-Pad: start\r\n" + strings.Repeat(" x\r\n", 40_000)
	withPad := []byte(
		"Authentication-Results: mx.google.com; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=fast\r\n" +
			pad +
			"From: Brand <hello@brand.example>\r\n\r\nBody.\r\n",
	)
	if got := ParseTrustedAuthResults(withPad, gmail); got != (TrustedAuthResult{DMARCPass: true, BIMISelector: "fast", SenderVerified: true}) {
		t.Fatalf("large unrelated folded header got %+v, want DMARCPass=true selector=fast SenderVerified=true", got)
	}

	// Oversized Authentication-Results (>64 KiB) fails closed safely.
	oversizedAuth := []byte(
		"Authentication-Results: mx.google.com; dmarc=pass header.from=brand.example; " +
			strings.Repeat(" (pad)\r\n", 12_000) +
			"From: Brand <hello@brand.example>\r\n\r\nBody.\r\n",
	)
	if got := ParseTrustedAuthResults(oversizedAuth, gmail); got != (TrustedAuthResult{}) {
		t.Fatalf("oversized Authentication-Results got %+v, want zero (fail closed)", got)
	}
}

func rawAuthTestMessage(from, to, subject string, date time.Time, extraHeaders ...string) []byte {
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
		"Body of "+subject,
		"",
	)
	return []byte(strings.Join(lines, "\r\n"))
}

func TestIMAPSyncStoresTrustedAuthResults(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:   []string{"imap.example.test"},
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	recent := now.AddDate(0, 0, -5)
	old := now.AddDate(0, 0, -200) // outside default 90d local-copy window -> headers-only path

	deliver := func(subject string, date time.Time, headers ...string) {
		t.Helper()
		raw := rawAuthTestMessage("Brand <hello@brand.example>", "alice@example.test", subject, date, headers...)
		if _, err := box.Deliver("INBOX", raw, fakemail.WithInternalDate(date)); err != nil {
			t.Fatalf("Deliver %q: %v", subject, err)
		}
	}

	deliver("Trusted full body", recent,
		"Authentication-Results: mx.example.test; dmarc=pass (p=REJECT) header.from=brand.example; bimi=pass header.d=brand.example header.selector=brand2026",
	)
	deliver("Trusted BIMI-Selector fallback", recent,
		"Authentication-Results: imap.example.test; dmarc=pass header.from=brand.example",
		"BIMI-Selector: v=BIMI1; s=alt2026;",
	)
	deliver("Trusted headers only", old,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=oldbrand",
	)
	deliver("Spoofed untrusted host", recent,
		"Authentication-Results: evil.example; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=evil",
	)
	deliver("Spoofed headers only", old,
		"Authentication-Results: mx.google.com; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=evil",
	)
	deliver("Fail above spoofed pass", recent,
		"Authentication-Results: mx.example.test; dmarc=fail header.from=brand.example",
		"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=forged",
	)
	deliver("Mismatched header.from", recent,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=other.example; bimi=pass header.d=other.example header.selector=other",
	)
	deliver("Trusted DKIM-only no DMARC", recent,
		"Authentication-Results: mx.example.test; dmarc=none; dkim=pass header.d=sub.brand.example",
	)
	deliver("Trusted SPF-only headers only", old,
		"Authentication-Results: mx.example.test; spf=pass smtp.mailfrom=bounce@brand.example",
	)
	deliver("Unverified SPF header.from only", recent,
		"Authentication-Results: mx.example.test; spf=pass header.from=brand.example",
	)

	dir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir})
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(now)
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	userID := id.MustNew(id.PrefixUser)
	ws := "wks_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(now)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: ws, UserID: userID, CreatedAt: nowStr}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	cfg := &config.Config{DataDir: dir}
	svc, err := NewService(Options{
		Config:          func() *config.Config { return cfg },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            wsync.NewService(store, clk),
		ProviderNetwork: fake.ProviderNetwork(true, "imap.example.test"),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	acctRes, err := svc.CreateAccount(t.Context(), ws, userID, CreateAccountParams{
		Name: "IMAP", Email: "alice@example.test", Provider: ProviderGeneric,
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test", IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	acct, err := store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: ws, ID: acctRes.ID,
	})
	if err != nil {
		t.Fatalf("GetMailAccountForSync: %v", err)
	}
	creds, err := svc.AccountCredentials(t.Context(), ws, userID, acctRes.ID)
	if err != nil {
		t.Fatalf("AccountCredentials: %v", err)
	}
	if _, err := svc.runSyncAccountIMAP(t.Context(), acct, creds); err != nil {
		t.Fatalf("runSyncAccountIMAP: %v", err)
	}

	gotBySubject := map[string]sqlcgen.MailMessage{}
	msgs, err := store.Queries().ListMailMessages(t.Context(), sqlcgen.ListMailMessagesParams{
		WorkspaceID:  ws,
		AccountID:    acctRes.ID,
		FolderID:     "",
		ViewFilter:   "",
		CursorSortAt: "",
		CursorID:     "",
		PageSize:     50,
	})
	if err != nil {
		t.Fatalf("ListMailMessages: %v", err)
	}
	for _, m := range msgs {
		gotBySubject[m.Subject] = m
	}

	want := map[string]struct {
		pass           int64
		selector       string
		senderVerified int64
		bodyFetched    int64
	}{
		"Trusted full body":               {1, "brand2026", 1, 1},
		"Trusted BIMI-Selector fallback":  {1, "alt2026", 1, 1},
		"Trusted headers only":            {1, "oldbrand", 1, 0},
		"Spoofed untrusted host":          {0, "", 0, 1},
		"Spoofed headers only":            {0, "", 0, 0},
		"Fail above spoofed pass":         {0, "", 0, 1},
		"Mismatched header.from":          {0, "", 0, 1},
		"Trusted DKIM-only no DMARC":      {0, "", 1, 1},
		"Trusted SPF-only headers only":   {0, "", 1, 0},
		"Unverified SPF header.from only": {0, "", 0, 1},
	}
	for subj, w := range want {
		m, ok := gotBySubject[subj]
		if !ok {
			var gotSubjects []string
			for k := range gotBySubject {
				gotSubjects = append(gotSubjects, k)
			}
			t.Fatalf("missing synced message %q (have %d messages: %q)", subj, len(gotBySubject), gotSubjects)
		}
		if m.AuthDmarcPass != w.pass || m.AuthBimiSelector != w.selector || m.AuthSenderVerified != w.senderVerified || m.BodyFetched != w.bodyFetched {
			t.Errorf("%q = (dmarc_pass=%d, selector=%q, sender_verified=%d, body_fetched=%d), want (%d, %q, %d, %d)",
				subj, m.AuthDmarcPass, m.AuthBimiSelector, m.AuthSenderVerified, m.BodyFetched, w.pass, w.selector, w.senderVerified, w.bodyFetched)
		}
	}
}

func TestPOP3SyncStoresTrustedAuthResults(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	date := h.clk.Now().UTC()

	h.box.DeliverPOP3(rawAuthTestMessage("Brand <hello@brand.example>", "alice@example.test", "POP3 trusted", date,
		"Authentication-Results: pop.example.test; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=popbrand",
	))
	h.box.DeliverPOP3(rawAuthTestMessage("Brand <hello@brand.example>", "alice@example.test", "POP3 trusted mx fallback", date,
		"Authentication-Results: mx.example.test; dmarc=pass header.from=brand.example",
		"BIMI-Selector: v=BIMI1; s=mxselector;",
	))
	h.box.DeliverPOP3(rawAuthTestMessage("Brand <hello@brand.example>", "alice@example.test", "POP3 spoofed host", date,
		"Authentication-Results: evil.example; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=evil",
	))
	h.box.DeliverPOP3(rawAuthTestMessage("Brand <hello@brand.example>", "alice@example.test", "POP3 fail above spoof", date,
		"Authentication-Results: pop.example.test; dmarc=fail header.from=brand.example",
		"Authentication-Results: pop.example.test; dmarc=pass header.from=brand.example; bimi=pass header.selector=forged",
	))
	h.box.DeliverPOP3(rawAuthTestMessage("Brand <hello@brand.example>", "alice@example.test", "POP3 DKIM aligned no DMARC", date,
		"Authentication-Results: pop.example.test; dmarc=none; dkim=pass header.d=brand.example",
	))
	h.box.DeliverPOP3(rawAuthTestMessage("Brand <hello@brand.example>", "alice@example.test", "POP3 SPF header.from rejected", date,
		"Authentication-Results: pop.example.test; spf=pass header.from=brand.example",
	))

	h.mustSync()

	// Locally saved sent copies must never record a trusted receiving-provider DMARC pass.
	acct, err := h.store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: h.ws, ID: h.acctID,
	})
	if err != nil {
		t.Fatalf("GetMailAccountForSync: %v", err)
	}
	sentRaw := rawAuthTestMessage("Alice <alice@example.test>", "bob@example.test", "POP3 local sent copy", date,
		"Authentication-Results: pop.example.test; dmarc=pass header.from=example.test; bimi=pass header.selector=self",
	)
	if state, err := h.svc.saveLocalSentCopy(t.Context(), acct, sqlcgen.MailOutbox{
		MessageIDHeader: "pop3-local-sent@example.test",
		RawMessage:      sentRaw,
	}); err != nil || state != SentCopyAppended {
		t.Fatalf("saveLocalSentCopy = (%q, %v), want (%q, nil)", state, err, SentCopyAppended)
	}

	gotBySubject := map[string]sqlcgen.MailMessage{}
	for _, m := range h.messages() {
		gotBySubject[m.Subject] = m
	}

	want := map[string]struct {
		pass           int64
		selector       string
		senderVerified int64
	}{
		"POP3 trusted":                  {1, "popbrand", 1},
		"POP3 trusted mx fallback":      {1, "mxselector", 1},
		"POP3 spoofed host":             {0, "", 0},
		"POP3 fail above spoof":         {0, "", 0},
		"POP3 DKIM aligned no DMARC":    {0, "", 1},
		"POP3 SPF header.from rejected": {0, "", 0},
		"POP3 local sent copy":          {0, "", 0},
	}
	for subj, w := range want {
		m, ok := gotBySubject[subj]
		if !ok {
			t.Fatalf("missing POP3 message %q", subj)
		}
		if m.AuthDmarcPass != w.pass || m.AuthBimiSelector != w.selector || m.AuthSenderVerified != w.senderVerified {
			t.Errorf("%q = (dmarc_pass=%d, selector=%q, sender_verified=%d), want (%d, %q, %d)",
				subj, m.AuthDmarcPass, m.AuthBimiSelector, m.AuthSenderVerified, w.pass, w.selector, w.senderVerified)
		}
	}
}
