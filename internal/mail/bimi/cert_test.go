package bimi

import (
	"bytes"
	"compress/gzip"
	"crypto/sha1" //nolint:gosec // testing RFC 3709 SHA-1 logotype hashes
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

func TestVerifyRealWorldDigiCertVMC(t *testing.T) {
	t.Parallel()

	pemBytes, err := os.ReadFile(filepath.Join("testdata", "digicert", "vmc.pem"))
	if err != nil {
		t.Fatalf("read testdata vmc.pem: %v", err)
	}
	svgBytes, err := os.ReadFile(filepath.Join("testdata", "digicert", "logo.svg"))
	if err != nil {
		t.Fatalf("read testdata logo.svg: %v", err)
	}

	// Fixed timestamp inside DigiCert VMC validity window (2026-03-05 .. 2027-03-04).
	validAt := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

	leaf, intermediates, err := ParseCertificateChain(pemBytes)
	if err != nil {
		t.Fatalf("ParseCertificateChain: %v", err)
	}
	vc, err := VerifyCertificate(leaf, intermediates, VerifyOptions{
		Domain: "digicert.com",
		Now:    validAt,
	})
	if err != nil {
		t.Fatalf("VerifyCertificate on real DigiCert VMC failed: %v", err)
	}
	if vc.Kind != CertKindVMC || vc.MarkType != MarkTypeRegistered {
		t.Errorf("got kind=%q markType=%q, want vmc / Registered Mark", vc.Kind, vc.MarkType)
	}
	if err := ValidateSVG(svgBytes); err != nil {
		t.Fatalf("ValidateSVG on real DigiCert SVG failed: %v", err)
	}
	if !LogosMatch(svgBytes, vc.SVG) {
		t.Fatalf("real DigiCert SVG did not match embedded VMC logotype")
	}

	// Also verify end-to-end through Resolver using DefaultRoots() and fake DNS/HTTP.
	dns := newFakeDNS(map[string][]string{
		"default._bimi.digicert.com": {
			"v=BIMI1; l=https://vmc.digicert.com/logo.svg; a=https://vmc.digicert.com/vmc.pem",
		},
	})
	fetcher := newFakeFetcher(map[string]fakeResponse{
		"https://vmc.digicert.com/vmc.pem":  {body: pemBytes},
		"https://vmc.digicert.com/logo.svg": {body: svgBytes, contentType: SVGContentType},
	})
	res := NewResolver(Config{
		DNS:     dns,
		Fetcher: fetcher,
		Clock:   clock.NewFake(validAt),
	})
	got := res.Lookup(t.Context(), "news.digicert.com", "")
	if got.Status != StatusVerified || got.Err != nil {
		t.Fatalf("Resolver on real DigiCert VMC failed: %+v", got)
	}
	if got.RecordDomain != "digicert.com" || !LogosMatch(svgBytes, got.SVG) {
		t.Errorf("unexpected Resolver result: recordDomain=%q svgLen=%d", got.RecordDomain, len(got.SVG))
	}
}

func TestDefaultRootsLoaded(t *testing.T) {
	t.Parallel()
	if got := DefaultRootCount(); got != 6 {
		t.Fatalf("DefaultRootCount() = %d, want 6", got)
	}
	r1 := DefaultRoots()
	r2 := DefaultRoots()
	if r1 == nil || r2 == nil {
		t.Fatal("DefaultRoots() returned nil")
	}
	if r1 == r2 {
		t.Fatal("DefaultRoots() must return an isolated clone")
	}
}

func TestLogotypeExtensionDERWireLayout(t *testing.T) {
	t.Parallel()

	ext, err := BuildLogotypeExtension([]byte(validSampleSVG), true)
	if err != nil {
		t.Fatalf("BuildLogotypeExtension: %v", err)
	}
	if !ext.Id.Equal(OIDLogotypeExtension) {
		t.Fatalf("ext.Id = %v, want %v", ext.Id, OIDLogotypeExtension)
	}

	// Verify RFC 3709 / RFC 9399 DER tag layout explicitly:
	// SEQUENCE (0x30) -> [2] EXPLICIT (0xA2) -> [0] IMPLICIT LogotypeData (0xA0) -> SEQUENCE OF LogotypeImage (0x30)
	var seq asn1.RawValue
	rest, err := asn1.Unmarshal(ext.Value, &seq)
	if err != nil || len(rest) != 0 {
		t.Fatalf("outer SEQUENCE decode: err=%v rest=%d", err, len(rest))
	}
	if seq.Class != asn1.ClassUniversal || seq.Tag != asn1.TagSequence || !seq.IsCompound {
		t.Fatalf("outer tag = (class=%d tag=%d compound=%v), want universal SEQUENCE", seq.Class, seq.Tag, seq.IsCompound)
	}
	var subjectTag asn1.RawValue
	rest, err = asn1.Unmarshal(seq.Bytes, &subjectTag)
	if err != nil || len(rest) != 0 {
		t.Fatalf("subjectLogo [2] EXPLICIT decode: err=%v rest=%d", err, len(rest))
	}
	if subjectTag.Class != asn1.ClassContextSpecific || subjectTag.Tag != 2 || !subjectTag.IsCompound {
		t.Fatalf("subjectLogo tag = (class=%d tag=%d compound=%v), want [2] EXPLICIT constructed", subjectTag.Class, subjectTag.Tag, subjectTag.IsCompound)
	}
	var directTag asn1.RawValue
	rest, err = asn1.Unmarshal(subjectTag.Bytes, &directTag)
	if err != nil || len(rest) != 0 {
		t.Fatalf("direct [0] IMPLICIT decode: err=%v rest=%d", err, len(rest))
	}
	if directTag.Class != asn1.ClassContextSpecific || directTag.Tag != 0 || !directTag.IsCompound {
		t.Fatalf("direct tag = (class=%d tag=%d compound=%v), want [0] IMPLICIT constructed", directTag.Class, directTag.Tag, directTag.IsCompound)
	}
}

func TestParseCertificateChain(t *testing.T) {
	t.Parallel()
	pki := newTestPKI(t)
	_, _, chainPEM := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}})

	leaf, intermediates, err := ParseCertificateChain(chainPEM)
	if err != nil {
		t.Fatalf("ParseCertificateChain: %v", err)
	}
	if leaf == nil || intermediates == nil {
		t.Fatal("expected non-nil leaf and intermediates")
	}

	t.Run("rejects empty and malformed PEM", func(t *testing.T) {
		t.Parallel()
		for name, raw := range map[string][]byte{
			"empty":          nil,
			"garbage":        []byte("not a pem"),
			"trailing":       append(append([]byte(nil), chainPEM...), []byte("\nextra junk")...),
			"wrong block":    pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: []byte{1, 2, 3}}),
			"ca leaf":        pki.rootPEM,
			"too many certs": bytes.Repeat(chainPEM, 6),
		} {
			if _, _, err := ParseCertificateChain(raw); !errors.Is(err, ErrInvalidCertificate) {
				t.Errorf("%s: err = %v, want ErrInvalidCertificate", name, err)
			}
		}
	})
}

func TestVerifyCertificate(t *testing.T) {
	t.Parallel()

	t.Run("valid VMC with gzipped logotype", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)
		leaf, inter, _ := pki.issueLeaf(t, leafOptions{
			dnsNames:    []string{"example.com"},
			markType:    MarkTypeRegistered,
			compressSVG: true,
		})
		vc, err := VerifyCertificate(leaf, inter, VerifyOptions{
			Domain: "example.com",
			Roots:  pki.roots,
			Now:    fixtureBaseTime,
		})
		if err != nil {
			t.Fatalf("VerifyCertificate: %v", err)
		}
		if vc.Kind != CertKindVMC || vc.MarkType != MarkTypeRegistered {
			t.Errorf("got kind=%q markType=%q, want vmc / Registered Mark", vc.Kind, vc.MarkType)
		}
		if !LogosMatch([]byte(validSampleSVG), vc.SVG) {
			t.Errorf("extracted SVG mismatch: %q", string(vc.SVG))
		}
	})

	t.Run("valid Government Mark VMC and CMC mark types", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)
		cases := []struct {
			mt   MarkType
			kind CertKind
		}{
			{MarkTypeGovernment, CertKindVMC},
			{MarkTypePriorUse, CertKindCMC},
			{MarkTypeModifiedRegistered, CertKindCMC},
		}
		for _, tc := range cases {
			leaf, inter, _ := pki.issueLeaf(t, leafOptions{
				dnsNames:    []string{"Example.COM"},
				markType:    tc.mt,
				compressSVG: false,
			})
			vc, err := VerifyCertificate(leaf, inter, VerifyOptions{
				Domain: "example.com",
				Roots:  pki.roots,
				Now:    fixtureBaseTime,
			})
			if err != nil {
				t.Fatalf("markType=%q VerifyCertificate error: %v", tc.mt, err)
			}
			if vc.Kind != tc.kind || vc.MarkType != tc.mt {
				t.Errorf("got (%q, %q), want (%q, %q)", vc.Kind, vc.MarkType, tc.kind, tc.mt)
			}
		}
	})

	t.Run("valid org-domain fallback authorization", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)
		leaf, inter, _ := pki.issueLeaf(t, leafOptions{
			dnsNames:    []string{"example.com"},
			compressSVG: true,
		})
		vc, err := VerifyCertificate(leaf, inter, VerifyOptions{
			Domain:       "mail.example.com",
			RecordDomain: "example.com",
			Roots:        pki.roots,
			Now:          fixtureBaseTime,
		})
		if err != nil {
			t.Fatalf("VerifyCertificate org-domain fallback: %v", err)
		}
		if vc.Kind != CertKindVMC {
			t.Errorf("Kind = %q, want vmc", vc.Kind)
		}

		// Subdomain publishing its own BIMI TXT record (RecordDomain == author subdomain)
		// pointing to the organizational domain's VMC (e.g. email.apple.com -> apple.com VMC)
		// must also verify cleanly.
		if vcSubRec, err := VerifyCertificate(leaf, inter, VerifyOptions{
			Domain:       "email.example.com",
			RecordDomain: "email.example.com",
			Roots:        pki.roots,
			Now:          fixtureBaseTime,
		}); err != nil || vcSubRec.Kind != CertKindVMC {
			t.Errorf("subdomain record using org-domain VMC failed: vc=%+v err=%v", vcSubRec, err)
		}

		// Org-domain record fallback where cert SAN lists only the author subdomain also matches.
		leafSub, interSub, _ := pki.issueLeaf(t, leafOptions{
			dnsNames:    []string{"mail.example.com"},
			compressSVG: true,
		})
		if _, err := VerifyCertificate(leafSub, interSub, VerifyOptions{
			Domain:       "mail.example.com",
			RecordDomain: "example.com",
			Roots:        pki.roots,
			Now:          fixtureBaseTime,
		}); err != nil {
			t.Errorf("author subdomain SAN with org-domain record failed: %v", err)
		}
		// Conversely, an apex domain cannot use a cert issued only for a subdomain.
		if _, err := VerifyCertificate(leafSub, interSub, VerifyOptions{
			Domain: "example.com",
			Roots:  pki.roots,
			Now:    fixtureBaseTime,
		}); !errors.Is(err, ErrDomainMismatch) {
			t.Errorf("apex domain with subdomain-only SAN err = %v, want ErrDomainMismatch", err)
		}

		// Unrelated RecordDomain must be rejected.
		if _, err := VerifyCertificate(leaf, inter, VerifyOptions{
			Domain:       "victim.org",
			RecordDomain: "example.com",
			Roots:        pki.roots,
			Now:          fixtureBaseTime,
		}); !errors.Is(err, ErrDomainMismatch) {
			t.Errorf("unrelated RecordDomain err = %v, want ErrDomainMismatch", err)
		}
	})

	t.Run("rejects untrusted root, missing intermediate, and expired/future certs", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)
		otherPKI := newTestPKI(t)
		leaf, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}})

		if _, err := VerifyCertificate(leaf, inter, VerifyOptions{
			Domain: "example.com",
			Roots:  otherPKI.roots,
			Now:    fixtureBaseTime,
		}); !errors.Is(err, ErrUntrustedCertificate) {
			t.Errorf("wrong root err = %v, want ErrUntrustedCertificate", err)
		}

		if _, err := VerifyCertificate(leaf, nil, VerifyOptions{
			Domain: "example.com",
			Roots:  pki.roots,
			Now:    fixtureBaseTime,
		}); !errors.Is(err, ErrUntrustedCertificate) {
			t.Errorf("missing intermediate err = %v, want ErrUntrustedCertificate", err)
		}

		if _, err := VerifyCertificate(leaf, inter, VerifyOptions{
			Domain: "example.com",
			Roots:  pki.roots,
			Now:    fixtureBaseTime.Add(400 * 24 * time.Hour),
		}); !errors.Is(err, ErrUntrustedCertificate) {
			t.Errorf("expired leaf err = %v, want ErrUntrustedCertificate", err)
		}

		if _, err := VerifyCertificate(leaf, inter, VerifyOptions{
			Domain: "example.com",
			Roots:  pki.roots,
			Now:    fixtureBaseTime.Add(-48 * time.Hour),
		}); !errors.Is(err, ErrUntrustedCertificate) {
			t.Errorf("not-yet-valid leaf err = %v, want ErrUntrustedCertificate", err)
		}
	})

	t.Run("enforces BIMI EKU on leaf and intermediate", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)
		leafNoEKU, inter, _ := pki.issueLeaf(t, leafOptions{
			dnsNames:    []string{"example.com"},
			omitBIMIEKU: true,
		})
		if _, err := VerifyCertificate(leafNoEKU, inter, VerifyOptions{
			Domain: "example.com",
			Roots:  pki.roots,
			Now:    fixtureBaseTime,
		}); !errors.Is(err, ErrMissingBIMIUsage) {
			t.Errorf("missing leaf BIMI EKU err = %v, want ErrMissingBIMIUsage", err)
		}

		// Intermediate restricted to TLS ServerAuth must fail BIMI verification.
		tlsOnlyPKI := newTestPKI(t, interOptions{
			extKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		})
		leafTLSInter, interTLS, _ := tlsOnlyPKI.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}})
		if _, err := VerifyCertificate(leafTLSInter, interTLS, VerifyOptions{
			Domain: "example.com",
			Roots:  tlsOnlyPKI.roots,
			Now:    fixtureBaseTime,
		}); !errors.Is(err, ErrMissingBIMIUsage) {
			t.Errorf("TLS-only intermediate err = %v, want ErrMissingBIMIUsage", err)
		}

		// Intermediate explicitly constrained to BIMI EKU must pass.
		bimiPKI := newTestPKI(t, interOptions{
			unknownExtKeyUsage: []asn1.ObjectIdentifier{OIDExtKeyUsageBIMI},
		})
		leafBIMIInter, interBIMI, _ := bimiPKI.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}})
		if _, err := VerifyCertificate(leafBIMIInter, interBIMI, VerifyOptions{
			Domain: "example.com",
			Roots:  bimiPKI.roots,
			Now:    fixtureBaseTime,
		}); err != nil {
			t.Errorf("BIMI-constrained intermediate unexpected err: %v", err)
		}
	})

	t.Run("enforces markType and SAN rules", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)

		leafNoMT, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, omitMarkType: true})
		if _, err := VerifyCertificate(leafNoMT, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrInvalidMarkType) {
			t.Errorf("missing markType err = %v, want ErrInvalidMarkType", err)
		}

		leafBadMT, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, markType: MarkType("Self Claimed")})
		if _, err := VerifyCertificate(leafBadMT, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrInvalidMarkType) {
			t.Errorf("unknown markType err = %v, want ErrInvalidMarkType", err)
		}

		leafDupMT, inter, _ := pki.issueLeaf(t, leafOptions{
			dnsNames:       []string{"example.com"},
			markType:       MarkTypeRegistered,
			extraMarkTypes: []string{string(MarkTypePriorUse)},
		})
		if _, err := VerifyCertificate(leafDupMT, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrInvalidMarkType) {
			t.Errorf("duplicate markType err = %v, want ErrInvalidMarkType", err)
		}

		leafWildcard, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"*.example.com", "example.com"}})
		if _, err := VerifyCertificate(leafWildcard, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrDomainMismatch) {
			t.Errorf("wildcard SAN err = %v, want ErrDomainMismatch", err)
		}

		leafIP, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, ipAddresses: []net.IP{net.ParseIP("93.184.216.34")}})
		if _, err := VerifyCertificate(leafIP, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrDomainMismatch) {
			t.Errorf("IP SAN err = %v, want ErrDomainMismatch", err)
		}

		leafWrongDom, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"other.example"}})
		if _, err := VerifyCertificate(leafWrongDom, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrDomainMismatch) {
			t.Errorf("domain mismatch err = %v, want ErrDomainMismatch", err)
		}
	})

	t.Run("logotype edge cases, hashes, and gzip bomb defense", func(t *testing.T) {
		t.Parallel()
		pki := newTestPKI(t)

		// Missing logotype extension.
		leafNoLogo, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, omitLogotype: true})
		if _, err := VerifyCertificate(leafNoLogo, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrMissingLogotype) {
			t.Errorf("missing logotype err = %v, want ErrMissingLogotype", err)
		}

		// Tampered hash.
		badHashExt := mustBuildCustomLogotype(t, "image/svg+xml", "data:image/svg+xml;base64,"+base64.StdEncoding.EncodeToString([]byte(validSampleSVG)), []asn1HashAlgAndValue{
			{HashAlg: pkix.AlgorithmIdentifier{Algorithm: oidHashSHA256}, HashValue: make([]byte, sha256.Size)},
		})
		leafBadHash, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, customLogotype: &badHashExt})
		if _, err := VerifyCertificate(leafBadHash, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrLogotypeHashMismatch) {
			t.Errorf("bad hash err = %v, want ErrLogotypeHashMismatch", err)
		}

		// Production RFC 3709 pattern: SHA-1-only hash over the decompressed SVG
		// inside a gzipped data:image/svg+xml;base64,... URI must succeed.
		var gzBuf bytes.Buffer
		gw := gzip.NewWriter(&gzBuf)
		_, _ = gw.Write([]byte(validSampleSVG))
		_ = gw.Close()
		gzPayload := gzBuf.Bytes()
		sha1SVG := sha1.Sum([]byte(validSampleSVG))
		sha1OnlyExt := mustBuildCustomLogotype(t, "image/svg+xml", "data:image/svg+xml;base64,"+base64.StdEncoding.EncodeToString(gzPayload), []asn1HashAlgAndValue{
			{HashAlg: pkix.AlgorithmIdentifier{Algorithm: oidHashSHA1}, HashValue: sha1SVG[:]},
		})
		leafSHA1, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, customLogotype: &sha1OnlyExt})
		if vc, err := VerifyCertificate(leafSHA1, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); err != nil || !LogosMatch([]byte(validSampleSVG), vc.SVG) {
			t.Errorf("RFC 3709 SHA-1 over decompressed SVG failed: err=%v", err)
		}

		// Unsupported-only hash algorithm (e.g. MD5) must be rejected.
		md5OnlyExt := mustBuildCustomLogotype(t, "image/svg+xml", "data:image/svg+xml;base64,"+base64.StdEncoding.EncodeToString([]byte(validSampleSVG)), []asn1HashAlgAndValue{
			{HashAlg: pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 5}}, HashValue: make([]byte, 16)},
		})
		leafMD5, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, customLogotype: &md5OnlyExt})
		if _, err := VerifyCertificate(leafMD5, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrLogotypeHashMismatch) {
			t.Errorf("MD5-only err = %v, want ErrLogotypeHashMismatch", err)
		}

		// RFC 9399 Section 4.1 pattern: SHA-384 + SHA-512 computed over the compressed payload also succeeds.
		s384 := sha512.Sum384(gzPayload)
		s512 := sha512.Sum512(gzPayload)
		multiHashExt := mustBuildCustomLogotype(t, "image/svg+xml", "data:image/svg+xml;base64,"+base64.StdEncoding.EncodeToString(gzPayload), []asn1HashAlgAndValue{
			{HashAlg: pkix.AlgorithmIdentifier{Algorithm: oidHashSHA384}, HashValue: s384[:]},
			{HashAlg: pkix.AlgorithmIdentifier{Algorithm: oidHashSHA512}, HashValue: s512[:]},
		})
		leafMulti, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, customLogotype: &multiHashExt})
		if vc, err := VerifyCertificate(leafMulti, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); err != nil || !LogosMatch([]byte(validSampleSVG), vc.SVG) {
			t.Errorf("SHA-384/512 gzipped SVG failed: err=%v", err)
		}

		// Indirect external HTTPS URI inside cert rejected.
		sum := sha256.Sum256([]byte(validSampleSVG))
		httpsURIExt := mustBuildCustomLogotype(t, "image/svg+xml", "https://cdn.example.com/logo.svg", []asn1HashAlgAndValue{
			{HashAlg: pkix.AlgorithmIdentifier{Algorithm: oidHashSHA256}, HashValue: sum[:]},
		})
		leafHTTPSURI, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, customLogotype: &httpsURIExt})
		if _, err := VerifyCertificate(leafHTTPSURI, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrMissingLogotype) {
			t.Errorf("external URI in cert err = %v, want ErrMissingLogotype", err)
		}

		// Gzip bomb inside certificate logotype rejected.
		var bombBuf bytes.Buffer
		bgw := gzip.NewWriter(&bombBuf)
		_, _ = bgw.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>Bomb</title><desc>` + strings.Repeat("A", 200*1024) + `</desc></svg>`))
		_ = bgw.Close()
		bombSum := sha256.Sum256(bombBuf.Bytes())
		bombExt := mustBuildCustomLogotype(t, "image/svg+xml+gzip", "data:image/svg+xml+gzip;base64,"+base64.StdEncoding.EncodeToString(bombBuf.Bytes()), []asn1HashAlgAndValue{
			{HashAlg: pkix.AlgorithmIdentifier{Algorithm: oidHashSHA256}, HashValue: bombSum[:]},
		})
		leafBomb, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, customLogotype: &bombExt})
		if _, err := VerifyCertificate(leafBomb, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrInvalidSVG) {
			t.Errorf("gzip bomb err = %v, want ErrInvalidSVG", err)
		}

		// Unsafe SVG embedded in otherwise valid cert is rejected.
		unsafeSVG := []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>XSS</title><script>alert(1)</script></svg>`)
		leafXSS, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, svg: unsafeSVG, compressSVG: true})
		if _, err := VerifyCertificate(leafXSS, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrInvalidSVG) {
			t.Errorf("unsafe embedded SVG err = %v, want ErrInvalidSVG", err)
		}

		// Indirect [1] subjectLogo addressing rejected.
		indirectInner, err := asn1.MarshalWithParams(struct{ Dummy []byte }{Dummy: []byte("ref")}, "tag:1")
		if err != nil {
			t.Fatalf("marshal indirect: %v", err)
		}
		indirectExtDER, err := asn1.Marshal(struct{ SubjectLogo asn1.RawValue }{
			SubjectLogo: asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 2, IsCompound: true, Bytes: indirectInner},
		})
		if err != nil {
			t.Fatalf("marshal indirect ext: %v", err)
		}
		indirectExt := pkix.Extension{Id: OIDLogotypeExtension, Value: indirectExtDER}
		leafIndirect, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, customLogotype: &indirectExt})
		if _, err := VerifyCertificate(leafIndirect, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrMissingLogotype) {
			t.Errorf("indirect logotype err = %v, want ErrMissingLogotype", err)
		}

		// Untrusted root bundled inside the PEM chain must NOT grant trust.
		otherPKI := newTestPKI(t)
		_, _, bundledUntrustedPEM := otherPKI.issueLeaf(t, leafOptions{
			dnsNames:         []string{"example.com"},
			includeRootInPEM: true,
		})
		bundledLeaf, bundledInter, err := ParseCertificateChain(bundledUntrustedPEM)
		if err != nil {
			t.Fatalf("ParseCertificateChain bundled: %v", err)
		}
		if _, err := VerifyCertificate(bundledLeaf, bundledInter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); !errors.Is(err, ErrUntrustedCertificate) {
			t.Errorf("bundled untrusted root err = %v, want ErrUntrustedCertificate", err)
		}

		// LogotypeExtn with issuerLogo + subjectLogo + optional ImageInfo parses cleanly.
		sumValid := sha256.Sum256([]byte(validSampleSVG))
		imgInfoDER, err := asn1.Marshal(struct {
			FileSize int
			XSize    int
			YSize    int
		}{FileSize: len(validSampleSVG), XSize: 100, YSize: 100})
		if err != nil {
			t.Fatalf("marshal imageInfo: %v", err)
		}
		directWithInfo, err := asn1.MarshalWithParams(asn1LogotypeData{
			Image: []asn1LogotypeImage{{
				ImageDetails: asn1LogotypeDetails{
					MediaType:    "image/svg+xml",
					LogotypeHash: []asn1HashAlgAndValue{{HashAlg: pkix.AlgorithmIdentifier{Algorithm: oidHashSHA256}, HashValue: sumValid[:]}},
					LogotypeURI:  []asn1.RawValue{{Class: asn1.ClassUniversal, Tag: asn1.TagIA5String, Bytes: []byte("data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(validSampleSVG)))}},
				},
				ImageInfo: asn1.RawValue{FullBytes: imgInfoDER},
			}},
		}, "tag:0")
		if err != nil {
			t.Fatalf("marshal directWithInfo: %v", err)
		}
		multiFieldExtDER, err := asn1.Marshal(struct {
			IssuerLogo  asn1.RawValue
			SubjectLogo asn1.RawValue
		}{
			IssuerLogo:  asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 1, IsCompound: true, Bytes: indirectInner},
			SubjectLogo: asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 2, IsCompound: true, Bytes: directWithInfo},
		})
		if err != nil {
			t.Fatalf("marshal multiFieldExt: %v", err)
		}
		multiFieldExt := pkix.Extension{Id: OIDLogotypeExtension, Value: multiFieldExtDER}
		leafMultiField, inter, _ := pki.issueLeaf(t, leafOptions{dnsNames: []string{"example.com"}, customLogotype: &multiFieldExt})
		if vc, err := VerifyCertificate(leafMultiField, inter, VerifyOptions{Domain: "example.com", Roots: pki.roots, Now: fixtureBaseTime}); err != nil || !LogosMatch([]byte(validSampleSVG), vc.SVG) {
			t.Errorf("issuerLogo+subjectLogo+ImageInfo failed: err=%v", err)
		}
	})
}

func mustBuildCustomLogotype(t *testing.T, mediaType, uri string, hashes []asn1HashAlgAndValue) pkix.Extension {
	t.Helper()
	details := asn1LogotypeDetails{
		MediaType:    mediaType,
		LogotypeHash: hashes,
		LogotypeURI: []asn1.RawValue{
			{Class: asn1.ClassUniversal, Tag: asn1.TagIA5String, Bytes: []byte(uri)},
		},
	}
	data := asn1LogotypeData{
		Image: []asn1LogotypeImage{{ImageDetails: details}},
	}
	directDER, err := asn1.MarshalWithParams(data, "tag:0")
	if err != nil {
		t.Fatalf("marshal direct logotype: %v", err)
	}
	extDER, err := asn1.Marshal(struct {
		SubjectLogo asn1.RawValue
	}{
		SubjectLogo: asn1.RawValue{
			Class:      asn1.ClassContextSpecific,
			Tag:        2,
			IsCompound: true,
			Bytes:      directDER,
		},
	})
	if err != nil {
		t.Fatalf("marshal logotype extn: %v", err)
	}
	return pkix.Extension{Id: OIDLogotypeExtension, Value: extDER}
}
