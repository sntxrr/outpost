package bimi

import (
	"bytes"
	"compress/gzip"
	"crypto/sha1" //nolint:gosec // RFC 3709 VMCs commonly embed SHA-1 logotypeHash inside the CA-signed certificate
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"hash"
	"io"
	"strings"
	"time"
)

// BIMI and RFC 3709 / RFC 9399 ASN.1 Object Identifiers.
var (
	// OIDExtKeyUsageBIMI is id-kp-BrandIndicatorforMessageIdentification
	// (1.3.6.1.5.5.7.3.31), required in BIMI VMC and CMC leaf certificates.
	OIDExtKeyUsageBIMI = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 31}

	// OIDExtKeyUsageAny is anyExtendedKeyUsage (2.5.29.37.0).
	OIDExtKeyUsageAny = asn1.ObjectIdentifier{2, 5, 29, 37, 0}

	// OIDLogotypeExtension is id-pe-logotype (1.3.6.1.5.5.7.1.12) from RFC 3709 / RFC 9399.
	OIDLogotypeExtension = asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 1, 12}

	// OIDMarkType is subject:markType (1.3.6.1.4.1.53087.1.13) from the BIMI
	// Mark Certificate Requirements.
	OIDMarkType = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 53087, 1, 13}

	oidHashSHA1   = asn1.ObjectIdentifier{1, 3, 14, 3, 2, 26}
	oidHashSHA256 = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 2, 1}
	oidHashSHA384 = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 2, 2}
	oidHashSHA512 = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 2, 3}
)

// MaxCertChainLen caps the number of certificates accepted in a single PEM
// bundle fetched from a BIMI a= URL.
const MaxCertChainLen = 10

// MaxEncodedLogotypeBytes caps the decoded (possibly gzipped) binary payload
// inside a certificate's data: URI before decompression.
const MaxEncodedLogotypeBytes = 64 * 1024

// MarkType identifies the mark classification asserted in a BIMI certificate's
// subject:markType attribute (OID 1.3.6.1.4.1.53087.1.13).
type MarkType string

const (
	MarkTypeRegistered         MarkType = "Registered Mark"
	MarkTypeGovernment         MarkType = "Government Mark"
	MarkTypePriorUse           MarkType = "Prior Use Mark"
	MarkTypeModifiedRegistered MarkType = "Modified Registered Mark"
)

// CertKind classifies a validated BIMI Mark Certificate as a VMC or CMC.
type CertKind string

const (
	CertKindVMC CertKind = "vmc"
	CertKindCMC CertKind = "cmc"
)

// Kind returns whether the MarkType corresponds to a VMC or CMC, and reports
// whether it is a recognized BIMI mark type.
func (m MarkType) Kind() (CertKind, bool) {
	switch m {
	case MarkTypeRegistered, MarkTypeGovernment:
		return CertKindVMC, true
	case MarkTypePriorUse, MarkTypeModifiedRegistered:
		return CertKindCMC, true
	default:
		return "", false
	}
}

var (
	// ErrInvalidCertificate means the PEM bundle could not be parsed as an X.509 chain.
	ErrInvalidCertificate = errors.New("bimi: invalid mark certificate PEM")
	// ErrUntrustedCertificate means the certificate chain did not validate
	// against the configured BIMI trust roots or validity window.
	ErrUntrustedCertificate = errors.New("bimi: certificate chain validation failed")
	// ErrMissingBIMIUsage means the certificate (or its issuing chain) is not
	// authorized for the BIMI Extended Key Usage OID.
	ErrMissingBIMIUsage = errors.New("bimi: certificate missing BIMI extended key usage")
	// ErrInvalidMarkType means the certificate is missing a valid VMC/CMC
	// subject:markType attribute.
	ErrInvalidMarkType = errors.New("bimi: certificate missing valid VMC/CMC mark type")
	// ErrDomainMismatch means the certificate's SAN dNSName entries do not
	// cover the sender/record domain (wildcards are prohibited).
	ErrDomainMismatch = errors.New("bimi: certificate SAN does not match domain")
	// ErrMissingLogotype means the certificate lacks a valid RFC 3709 / RFC 9399
	// subjectLogo direct SVG logotype extension.
	ErrMissingLogotype = errors.New("bimi: certificate missing valid SVG logotype extension")
	// ErrLogotypeHashMismatch means the embedded logotype's cryptographic hash
	// did not match the decoded data: URI bytes.
	ErrLogotypeHashMismatch = errors.New("bimi: embedded logotype hash mismatch")
	// ErrLogoMismatch means the SVG fetched from the DNS l= URL does not match
	// the SVG embedded in the mark certificate.
	ErrLogoMismatch = errors.New("bimi: fetched SVG does not match certificate logotype")
)

// VerifyOptions configures Mark Certificate validation.
type VerifyOptions struct {
	// Domain is the normalized author domain from the message's From header.
	Domain string
	// RecordDomain is the domain where the BIMI DNS record was found (either
	// Domain or its organizational domain). If empty, Domain is used.
	RecordDomain string
	// Roots is the trusted BIMI MVA root pool. If nil, DefaultRoots() is used.
	Roots *x509.CertPool
	// Now is the verification timestamp. If zero, time.Now().UTC() is used.
	Now time.Time
}

// VerifiedCert holds the validated properties extracted from a VMC or CMC.
type VerifiedCert struct {
	Leaf      *x509.Certificate
	Kind      CertKind
	MarkType  MarkType
	SVG       []byte
	SVGSHA256 [sha256.Size]byte
	NotBefore time.Time
	NotAfter  time.Time
	DNSNames  []string
}

// ParseCertificateChain parses a PEM-encoded certificate chain (leaf first,
// followed by any intermediates). Non-certificate PEM blocks and trailing
// non-whitespace garbage are rejected.
func ParseCertificateChain(pemData []byte) (leaf *x509.Certificate, intermediates *x509.CertPool, err error) {
	rest := bytes.TrimSpace(pemData)
	if len(rest) == 0 {
		return nil, nil, fmt.Errorf("%w: empty PEM", ErrInvalidCertificate)
	}

	var certs []*x509.Certificate
	for len(rest) > 0 {
		block, next := pem.Decode(rest)
		if block == nil {
			return nil, nil, fmt.Errorf("%w: trailing non-PEM data", ErrInvalidCertificate)
		}
		if block.Type != "CERTIFICATE" {
			return nil, nil, fmt.Errorf("%w: unexpected PEM block %q", ErrInvalidCertificate, block.Type)
		}
		if len(certs) >= MaxCertChainLen {
			return nil, nil, fmt.Errorf("%w: certificate chain exceeds %d entries", ErrInvalidCertificate, MaxCertChainLen)
		}
		cert, parseErr := x509.ParseCertificate(block.Bytes)
		if parseErr != nil {
			return nil, nil, fmt.Errorf("%w: %v", ErrInvalidCertificate, parseErr)
		}
		certs = append(certs, cert)
		rest = bytes.TrimSpace(next)
	}

	if len(certs) == 0 {
		return nil, nil, fmt.Errorf("%w: no certificates found", ErrInvalidCertificate)
	}
	leaf = certs[0]
	if leaf.IsCA {
		return nil, nil, fmt.Errorf("%w: leaf certificate must not be a CA", ErrInvalidCertificate)
	}

	intermediates = x509.NewCertPool()
	for _, c := range certs[1:] {
		intermediates.AddCert(c)
	}
	return leaf, intermediates, nil
}

// VerifyCertificate validates a BIMI Mark Certificate (VMC or CMC) end-to-end:
//   - Leaf is not a CA and carries the BIMI EKU OID (1.3.6.1.5.5.7.3.31).
//   - Certificate chain verifies against Roots at Now, and every intermediate
//     in at least one verified chain permits the BIMI EKU.
//   - Subject carries a recognized VMC or CMC subject:markType attribute.
//   - SAN dNSName entries contain no wildcards and include an exact match for
//     Domain or OrgDomain(Domain) (when Domain is a subdomain). When
//     RecordDomain is set, it must equal Domain or OrgDomain(Domain).
//   - Logotype extension (RFC 3709 / RFC 9399) contains a valid, hash-verified
//     direct SVG data: URI whose decompressed SVG passes SVG Tiny P/S validation.
//
// Live CRL/OCSP revocation lookups are intentionally not performed here;
// certificate validity is bounded by NotBefore/NotAfter and cache expiry.
func VerifyCertificate(leaf *x509.Certificate, intermediates *x509.CertPool, opts VerifyOptions) (*VerifiedCert, error) {
	if leaf == nil {
		return nil, fmt.Errorf("%w: nil leaf certificate", ErrInvalidCertificate)
	}
	if leaf.IsCA {
		return nil, fmt.Errorf("%w: leaf certificate must not be a CA", ErrInvalidCertificate)
	}

	authorDomain, err := NormalizeDomain(opts.Domain)
	if err != nil {
		return nil, err
	}
	allowedDomains := []string{authorDomain}
	org, orgDiffers := OrgDomain(authorDomain)
	if orgDiffers {
		allowedDomains = append(allowedDomains, org)
	}
	if opts.RecordDomain != "" {
		recDomain, err := NormalizeDomain(opts.RecordDomain)
		if err != nil {
			return nil, err
		}
		if recDomain != authorDomain && recDomain != org {
			return nil, fmt.Errorf("%w: record domain %q is not authorized for author domain %q", ErrDomainMismatch, recDomain, authorDomain)
		}
	}

	if !hasBIMIEKU(leaf) {
		return nil, ErrMissingBIMIUsage
	}

	markType, kind, ok := extractMarkType(leaf)
	if !ok {
		return nil, ErrInvalidMarkType
	}

	matchedDomain, err := verifySAN(leaf, allowedDomains)
	if err != nil {
		return nil, err
	}

	roots := opts.Roots
	if roots == nil {
		roots = DefaultRoots()
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}

	chains, err := leaf.Verify(x509.VerifyOptions{
		DNSName:       matchedDomain,
		Roots:         roots,
		Intermediates: intermediates,
		CurrentTime:   now,
		KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageAny},
	})
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUntrustedCertificate, err)
	}

	if !hasAuthorizedBIMIChain(chains) {
		return nil, fmt.Errorf("%w: no verified chain permits BIMI EKU", ErrMissingBIMIUsage)
	}

	svgBytes, err := ExtractLogotypeSVG(leaf)
	if err != nil {
		return nil, err
	}
	if err := ValidateSVG(svgBytes); err != nil {
		return nil, err
	}

	dnsNames := make([]string, len(leaf.DNSNames))
	copy(dnsNames, leaf.DNSNames)

	return &VerifiedCert{
		Leaf:      leaf,
		Kind:      kind,
		MarkType:  markType,
		SVG:       svgBytes,
		SVGSHA256: sha256.Sum256(svgBytes),
		NotBefore: leaf.NotBefore.UTC(),
		NotAfter:  leaf.NotAfter.UTC(),
		DNSNames:  dnsNames,
	}, nil
}

// hasBIMIEKU reports whether cert explicitly includes the BIMI EKU OID.
func hasBIMIEKU(cert *x509.Certificate) bool {
	for _, oid := range cert.UnknownExtKeyUsage {
		if oid.Equal(OIDExtKeyUsageBIMI) {
			return true
		}
	}
	return false
}

// chainCertPermitsBIMI reports whether an intermediate or root CA certificate
// allows BIMI EKU (either it carries no EKU extension at all, or it includes
// anyExtendedKeyUsage or OIDExtKeyUsageBIMI).
func chainCertPermitsBIMI(cert *x509.Certificate) bool {
	if len(cert.ExtKeyUsage) == 0 && len(cert.UnknownExtKeyUsage) == 0 {
		return true
	}
	for _, ku := range cert.ExtKeyUsage {
		if ku == x509.ExtKeyUsageAny {
			return true
		}
	}
	for _, oid := range cert.UnknownExtKeyUsage {
		if oid.Equal(OIDExtKeyUsageBIMI) || oid.Equal(OIDExtKeyUsageAny) {
			return true
		}
	}
	return false
}

func hasAuthorizedBIMIChain(chains [][]*x509.Certificate) bool {
	for _, chain := range chains {
		if len(chain) == 0 || !hasBIMIEKU(chain[0]) {
			continue
		}
		ok := true
		for _, ca := range chain[1:] {
			if !chainCertPermitsBIMI(ca) {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

// extractMarkType reads OIDMarkType (1.3.6.1.4.1.53087.1.13) from the leaf's
// Subject distinguished name and verifies it is a recognized VMC or CMC type.
func extractMarkType(cert *x509.Certificate) (MarkType, CertKind, bool) {
	var found MarkType
	count := 0
	for _, atv := range cert.Subject.Names {
		if !atv.Type.Equal(OIDMarkType) {
			continue
		}
		s, ok := atv.Value.(string)
		if !ok {
			return "", "", false
		}
		count++
		found = MarkType(strings.TrimSpace(s))
	}
	if count != 1 {
		return "", "", false
	}
	kind, ok := found.Kind()
	if !ok {
		return "", "", false
	}
	return found, kind, true
}

// verifySAN checks that the certificate's SAN dNSName entries contain no
// wildcards (prohibited by BIMI Mark Certificate Requirements) and include an
// exact case-insensitive match for one of allowedDomains. It returns the
// matched domain.
func verifySAN(cert *x509.Certificate, allowedDomains []string) (string, error) {
	if len(cert.DNSNames) == 0 {
		return "", fmt.Errorf("%w: certificate has no SAN dNSName entries", ErrDomainMismatch)
	}
	if len(cert.IPAddresses) > 0 {
		return "", fmt.Errorf("%w: mark certificate must not contain IP address SANs", ErrDomainMismatch)
	}
	matched := ""
	for _, raw := range cert.DNSNames {
		name := strings.ToLower(strings.TrimSpace(raw))
		if strings.Contains(name, "*") {
			return "", fmt.Errorf("%w: wildcard SAN %q is not permitted in mark certificates", ErrDomainMismatch, raw)
		}
		if matched == "" {
			for _, candidate := range allowedDomains {
				if name == candidate {
					matched = candidate
					break
				}
			}
		}
	}
	if matched == "" {
		return "", fmt.Errorf("%w: %v not in certificate SANs", ErrDomainMismatch, allowedDomains)
	}
	return matched, nil
}

// LogosMatch reports whether the fetched SVG bytes from the DNS l= URL match
// the SVG bytes extracted from the mark certificate's logotype extension.
func LogosMatch(fetchedSVG, certSVG []byte) bool {
	if len(fetchedSVG) == 0 || len(certSVG) == 0 {
		return false
	}
	return bytes.Equal(fetchedSVG, certSVG)
}

// RFC 3709 / RFC 9399 ASN.1 structures (DEFINITIONS IMPLICIT TAGS).
type asn1LogotypeExtn struct {
	CommunityLogos asn1.RawValue `asn1:"explicit,optional,tag:0"`
	IssuerLogo     asn1.RawValue `asn1:"explicit,optional,tag:1"`
	SubjectLogo    asn1.RawValue `asn1:"explicit,optional,tag:2"`
	OtherLogos     asn1.RawValue `asn1:"explicit,optional,tag:3"`
}

type asn1LogotypeData struct {
	Image []asn1LogotypeImage `asn1:"optional"`
	Audio asn1.RawValue       `asn1:"optional,tag:1"`
}

type asn1LogotypeImage struct {
	ImageDetails asn1LogotypeDetails
	ImageInfo    asn1.RawValue `asn1:"optional"`
}

type asn1LogotypeDetails struct {
	MediaType    string `asn1:"ia5"`
	LogotypeHash []asn1HashAlgAndValue
	LogotypeURI  []asn1.RawValue
}

type asn1HashAlgAndValue struct {
	HashAlg   pkix.AlgorithmIdentifier
	HashValue []byte
}

// ExtractLogotypeSVG extracts and hash-verifies the embedded SVG logo from
// cert's RFC 3709 / RFC 9399 id-pe-logotype (1.3.6.1.5.5.7.1.12) extension.
// Both uncompressed and gzip-compressed data:image/svg+xml base64 URIs are
// supported, with strict size bounds against decompression bombs.
func ExtractLogotypeSVG(cert *x509.Certificate) ([]byte, error) {
	if cert == nil {
		return nil, fmt.Errorf("%w: nil certificate", ErrMissingLogotype)
	}
	var extValue []byte
	foundExt := false
	for _, ext := range cert.Extensions {
		if ext.Id.Equal(OIDLogotypeExtension) {
			if foundExt {
				return nil, fmt.Errorf("%w: duplicate logotype extension", ErrMissingLogotype)
			}
			extValue = ext.Value
			foundExt = true
		}
	}
	if !foundExt {
		return nil, fmt.Errorf("%w: extension %s absent", ErrMissingLogotype, OIDLogotypeExtension)
	}

	var extn asn1LogotypeExtn
	rest, err := asn1.Unmarshal(extValue, &extn)
	if err != nil {
		return nil, fmt.Errorf("%w: ASN.1 decode failed: %v", ErrMissingLogotype, err)
	}
	if len(rest) > 0 {
		return nil, fmt.Errorf("%w: trailing bytes in logotype extension", ErrMissingLogotype)
	}
	if len(extn.SubjectLogo.FullBytes) == 0 {
		return nil, fmt.Errorf("%w: subjectLogo absent", ErrMissingLogotype)
	}
	// extn.SubjectLogo is the [2] EXPLICIT wrapper; unwrap it to read the
	// inner LogotypeInfo CHOICE:
	//   direct   [0] LogotypeData (IMPLICIT constructed)
	//   indirect [1] LogotypeReference (IMPLICIT constructed - not allowed for BIMI)
	var info asn1.RawValue
	rest, err = asn1.Unmarshal(extn.SubjectLogo.Bytes, &info)
	if err != nil {
		return nil, fmt.Errorf("%w: subjectLogo LogotypeInfo decode failed: %v", ErrMissingLogotype, err)
	}
	if len(rest) > 0 {
		return nil, fmt.Errorf("%w: trailing bytes in subjectLogo", ErrMissingLogotype)
	}
	if info.Class != asn1.ClassContextSpecific || !info.IsCompound || info.Tag != 0 {
		return nil, fmt.Errorf("%w: subjectLogo must use direct addressing", ErrMissingLogotype)
	}

	var data asn1LogotypeData
	rest, err = asn1.UnmarshalWithParams(info.FullBytes, &data, "tag:0")
	if err != nil {
		return nil, fmt.Errorf("%w: direct LogotypeData decode failed: %v", ErrMissingLogotype, err)
	}
	if len(rest) > 0 {
		return nil, fmt.Errorf("%w: trailing bytes in LogotypeData", ErrMissingLogotype)
	}
	if len(data.Image) == 0 {
		return nil, fmt.Errorf("%w: subjectLogo has no image entries", ErrMissingLogotype)
	}

	var lastErr error
	for _, img := range data.Image {
		if !isSVGMediaType(img.ImageDetails.MediaType) {
			continue
		}
		svg, err := decodeLogotypeDetails(img.ImageDetails)
		if err != nil {
			lastErr = err
			continue
		}
		return svg, nil
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, fmt.Errorf("%w: no SVG image entry in subjectLogo", ErrMissingLogotype)
}

func isSVGMediaType(mt string) bool {
	base := strings.ToLower(strings.TrimSpace(mt))
	if semi := strings.IndexByte(base, ';'); semi >= 0 {
		base = strings.TrimSpace(base[:semi])
	}
	return base == "image/svg+xml" || base == "image/svg+xml+gzip"
}

func decodeLogotypeDetails(details asn1LogotypeDetails) ([]byte, error) {
	if len(details.LogotypeHash) == 0 {
		return nil, fmt.Errorf("%w: logotypeHash is empty", ErrMissingLogotype)
	}
	if len(details.LogotypeURI) == 0 {
		return nil, fmt.Errorf("%w: logotypeURI is empty", ErrMissingLogotype)
	}

	var payload []byte
	var dataMediaType string
	foundDataURI := false
	for _, rawURI := range details.LogotypeURI {
		if rawURI.Class != asn1.ClassUniversal || rawURI.IsCompound || rawURI.Tag != asn1.TagIA5String {
			return nil, fmt.Errorf("%w: logotypeURI entry is not an IA5String", ErrMissingLogotype)
		}
		mt, raw, ok, err := parseSVGDataURI(string(rawURI.Bytes))
		if !ok {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrMissingLogotype, err)
		}
		dataMediaType = mt
		payload = raw
		foundDataURI = true
		break
	}
	if !foundDataURI {
		return nil, fmt.Errorf("%w: logotypeURI must contain a data:image/svg+xml base64 URI", ErrMissingLogotype)
	}

	// RFC 3709 / RFC 9399 embeds either raw SVG or gzip-compressed SVG inside
	// data:image/svg+xml;base64,... or data:image/svg+xml+gzip;base64,...
	isGzipMagic := len(payload) >= 2 && payload[0] == 0x1f && payload[1] == 0x8b
	isGzipped := isGzipMagic || strings.HasSuffix(dataMediaType, "+gzip") || strings.HasSuffix(strings.ToLower(strings.TrimSpace(details.MediaType)), "+gzip")

	var svg []byte
	if isGzipped {
		var err error
		svg, err = gunzipLimited(payload, MaxSVGBytes)
		if err != nil {
			if errors.Is(err, ErrInvalidSVG) {
				return nil, err
			}
			return nil, fmt.Errorf("%w: gzip decode failed: %v", ErrMissingLogotype, err)
		}
	} else {
		if len(payload) > MaxSVGBytes {
			return nil, fmt.Errorf("%w: embedded SVG exceeds %d bytes", ErrInvalidSVG, MaxSVGBytes)
		}
		svg = payload
	}

	// Real-world RFC 3709 VMCs compute logotypeHash over the decompressed SVG
	// bytes; RFC 9399 Section 4.1 specifies hashing the raw decoded data: URI
	// octets. Accept when all supported hashes match the decompressed SVG, or
	// (when gzipped) when all supported hashes match the compressed payload.
	if err := verifyLogotypeHashes(svg, details.LogotypeHash); err != nil {
		if !isGzipped || verifyLogotypeHashes(payload, details.LogotypeHash) != nil {
			return nil, err
		}
	}
	return svg, nil
}

func parseSVGDataURI(rawURI string) (mediaType string, decoded []byte, isDataURI bool, err error) {
	trimmed := strings.TrimSpace(rawURI)
	if len(trimmed) < 5 || !strings.EqualFold(trimmed[:5], "data:") {
		return "", nil, false, nil
	}
	comma := strings.IndexByte(trimmed, ',')
	if comma < 0 {
		return "", nil, true, errors.New("malformed data URI: missing comma")
	}
	header := trimmed[5:comma]
	encoded := trimmed[comma+1:]

	parts := strings.Split(header, ";")
	if len(parts) < 2 {
		return "", nil, true, errors.New("data URI must be base64-encoded")
	}
	mt := strings.ToLower(strings.TrimSpace(parts[0]))
	if mt != "image/svg+xml" && mt != "image/svg+xml+gzip" {
		return "", nil, true, fmt.Errorf("unsupported data URI media type %q", mt)
	}
	hasBase64 := false
	for _, p := range parts[1:] {
		if strings.EqualFold(strings.TrimSpace(p), "base64") {
			hasBase64 = true
		}
	}
	if !hasBase64 {
		return "", nil, true, errors.New("data URI must specify ;base64")
	}

	// Bound base64 input size before allocating decode buffer.
	maxBase64Len := base64.StdEncoding.EncodedLen(MaxEncodedLogotypeBytes) + 1024
	if len(encoded) > maxBase64Len {
		return "", nil, true, errors.New("data URI payload exceeds maximum size")
	}
	raw, decErr := base64.StdEncoding.DecodeString(encoded)
	if decErr != nil {
		return "", nil, true, fmt.Errorf("invalid base64 in data URI: %v", decErr)
	}
	if len(raw) == 0 || len(raw) > MaxEncodedLogotypeBytes {
		return "", nil, true, errors.New("decoded data URI payload size out of bounds")
	}
	return mt, raw, true, nil
}

// verifyLogotypeHashes requires at least one supported hash algorithm
// (SHA-1, SHA-256, SHA-384, or SHA-512) to be present and requires every
// supported hash entry in logotypeHash to match data.
//
// SHA-1 is accepted here because production RFC 3709 VMCs carry SHA-1
// logotypeHash entries and both the hash and data: URI are protected by the
// CA's signature over the X.509 certificate.
func verifyLogotypeHashes(data []byte, hashes []asn1HashAlgAndValue) error {
	verified := 0
	for _, h := range hashes {
		var hasher hash.Hash
		switch {
		case h.HashAlg.Algorithm.Equal(oidHashSHA1):
			hasher = sha1.New() //nolint:gosec // see function doc
		case h.HashAlg.Algorithm.Equal(oidHashSHA256):
			hasher = sha256.New()
		case h.HashAlg.Algorithm.Equal(oidHashSHA384):
			hasher = sha512.New384()
		case h.HashAlg.Algorithm.Equal(oidHashSHA512):
			hasher = sha512.New()
		default:
			continue
		}
		_, _ = hasher.Write(data)
		sum := hasher.Sum(nil)
		if subtle.ConstantTimeCompare(sum, h.HashValue) != 1 {
			return ErrLogotypeHashMismatch
		}
		verified++
	}
	if verified == 0 {
		return fmt.Errorf("%w: no supported logotypeHash algorithm entry", ErrLogotypeHashMismatch)
	}
	return nil
}

func gunzipLimited(compressed []byte, maxBytes int64) ([]byte, error) {
	gr, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return nil, err
	}
	defer func() { _ = gr.Close() }()

	out, err := io.ReadAll(io.LimitReader(gr, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(out)) > maxBytes {
		return nil, fmt.Errorf("%w: decompressed SVG exceeds %d bytes", ErrInvalidSVG, maxBytes)
	}
	if len(out) == 0 {
		return nil, errors.New("decompressed SVG is empty")
	}
	return out, nil
}

// BuildLogotypeExtension encodes svg as an RFC 3709 / RFC 9399 id-pe-logotype
// X.509 extension using direct data: URI addressing and a SHA-256 logotypeHash
// over the uncompressed SVG (matching production BIMI VMCs). When compress is
// true, the embedded data: URI payload is gzip-compressed before base64 encoding.
func BuildLogotypeExtension(svg []byte, compress bool) (pkix.Extension, error) {
	payload := svg
	mediaType := "image/svg+xml"
	if compress {
		var buf bytes.Buffer
		gw := gzip.NewWriter(&buf)
		if _, err := gw.Write(svg); err != nil {
			return pkix.Extension{}, err
		}
		if err := gw.Close(); err != nil {
			return pkix.Extension{}, err
		}
		payload = buf.Bytes()
		mediaType = "image/svg+xml+gzip"
	}
	sum := sha256.Sum256(svg)
	dataURI := "data:" + mediaType + ";base64," + base64.StdEncoding.EncodeToString(payload)

	details := asn1LogotypeDetails{
		MediaType: mediaType,
		LogotypeHash: []asn1HashAlgAndValue{
			{
				HashAlg:   pkix.AlgorithmIdentifier{Algorithm: oidHashSHA256},
				HashValue: sum[:],
			},
		},
		LogotypeURI: []asn1.RawValue{
			{Class: asn1.ClassUniversal, Tag: asn1.TagIA5String, Bytes: []byte(dataURI)},
		},
	}
	data := asn1LogotypeData{
		Image: []asn1LogotypeImage{{ImageDetails: details}},
	}
	directDER, err := asn1.MarshalWithParams(data, "tag:0")
	if err != nil {
		return pkix.Extension{}, err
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
		return pkix.Extension{}, err
	}
	return pkix.Extension{
		Id:       OIDLogotypeExtension,
		Critical: false,
		Value:    extDER,
	}, nil
}
