package seed

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/mail/bimi"
)

const (
	// ShowcaseBIMISenderAddress is the Showcase Inbox brand sender wired as a
	// verified BIMI fixture (DMARC pass + BIMI selector + remote-image allowlist).
	ShowcaseBIMISenderAddress = "orders@cedarroasters.example"
	ShowcaseBIMIDomain        = "cedarroasters.example"
	ShowcaseBIMISelector      = "default"
)

// ShowcaseBIMISVG returns a valid, license-clean SVG Tiny P/S brand mark for
// Cedar Roasters (the Showcase Workspace's verified BIMI sender fixture).
func ShowcaseBIMISVG() []byte {
	return []byte(`<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 120 120">
  <title>Cedar Roasters</title>
  <rect width="120" height="120" rx="24" fill="#2f4a3c"/>
  <circle cx="60" cy="60" r="42" fill="#e8d6bc"/>
  <polygon points="60,24 38,62 82,62" fill="#2f4a3c"/>
  <polygon points="60,44 33,84 87,84" fill="#2f4a3c"/>
  <rect x="55" y="84" width="10" height="14" fill="#6b4423"/>
</svg>`)
}

// NewShowcaseBIMIResolver constructs an offline, hermetic bimi.Resolver backed
// by a valid VMC certificate chain and SVG Tiny P/S logo for ShowcaseBIMIDomain.
// Tests and local review harnesses can attach it via inst.Mail().SetBIMIResolver
// to exercise end-to-end BIMI verification without external DNS or HTTPS traffic.
func NewShowcaseBIMIResolver(clk clock.Clock) (*bimi.Resolver, error) {
	if clk == nil {
		clk = clock.RealClock{}
	}
	now := clk.Now().UTC()
	svg := ShowcaseBIMISVG()
	if err := bimi.ValidateSVG(svg); err != nil {
		return nil, fmt.Errorf("seed: showcase BIMI SVG invalid: %w", err)
	}

	roots, vmcPEM, err := issueShowcaseBIMIVMC(now, ShowcaseBIMIDomain, svg)
	if err != nil {
		return nil, fmt.Errorf("seed: issue showcase BIMI VMC: %w", err)
	}

	const (
		logoURL = "https://assets.cedarroasters.example/bimi-logo.svg"
		vmcURL  = "https://assets.cedarroasters.example/bimi-vmc.pem"
	)
	dns := showcaseBIMIDNS{
		records: map[string][]string{
			ShowcaseBIMISelector + "._bimi." + ShowcaseBIMIDomain: {
				fmt.Sprintf("v=BIMI1; l=%s; a=%s", logoURL, vmcURL),
			},
		},
	}
	fetcher := showcaseBIMIFetcher{
		responses: map[string]struct {
			body        []byte
			contentType string
		}{
			logoURL: {body: svg, contentType: bimi.SVGContentType},
			vmcURL:  {body: vmcPEM, contentType: "application/x-pem-file"},
		},
	}

	return bimi.NewResolver(bimi.Config{
		DNS:     dns,
		Fetcher: fetcher,
		Roots:   roots,
		Clock:   clk,
	}), nil
}

func issueShowcaseBIMIVMC(now time.Time, domain string, svg []byte) (*x509.CertPool, []byte, error) {
	rootKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	rootTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject: pkix.Name{
			CommonName:   "Outpost Showcase BIMI MVA Root CA",
			Organization: []string{"Outpost Showcase Fixture"},
		},
		NotBefore:             now.Add(-365 * 24 * time.Hour),
		NotAfter:              now.Add(10 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            2,
	}
	rootDER, err := x509.CreateCertificate(rand.Reader, rootTmpl, rootTmpl, &rootKey.PublicKey, rootKey)
	if err != nil {
		return nil, nil, err
	}
	rootCert, err := x509.ParseCertificate(rootDER)
	if err != nil {
		return nil, nil, err
	}
	roots := x509.NewCertPool()
	roots.AddCert(rootCert)

	interKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	interTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject: pkix.Name{
			CommonName:   "Outpost Showcase BIMI Intermediate CA",
			Organization: []string{"Outpost Showcase Fixture"},
		},
		NotBefore:             now.Add(-180 * 24 * time.Hour),
		NotAfter:              now.Add(5 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		UnknownExtKeyUsage:    []asn1.ObjectIdentifier{bimi.OIDExtKeyUsageBIMI},
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
	}
	interDER, err := x509.CreateCertificate(rand.Reader, interTmpl, rootCert, &interKey.PublicKey, rootKey)
	if err != nil {
		return nil, nil, err
	}
	interCert, err := x509.ParseCertificate(interDER)
	if err != nil {
		return nil, nil, err
	}
	interPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: interDER})

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	logotypeExt, err := bimi.BuildLogotypeExtension(svg, true)
	if err != nil {
		return nil, nil, err
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(100),
		Subject: pkix.Name{
			CommonName:   domain,
			Organization: []string{"Cedar Roasters"},
			ExtraNames: []pkix.AttributeTypeAndValue{
				{Type: bimi.OIDMarkType, Value: string(bimi.MarkTypeRegistered)},
			},
		},
		DNSNames:              []string{domain},
		NotBefore:             now.Add(-30 * 24 * time.Hour),
		NotAfter:              now.Add(365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		UnknownExtKeyUsage:    []asn1.ObjectIdentifier{bimi.OIDExtKeyUsageBIMI},
		ExtraExtensions:       []pkix.Extension{logotypeExt},
		BasicConstraintsValid: true,
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, interCert, &leafKey.PublicKey, interKey)
	if err != nil {
		return nil, nil, err
	}
	leafPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
	return roots, append(leafPEM, interPEM...), nil
}

type showcaseBIMIDNS struct {
	records map[string][]string
}

func (d showcaseBIMIDNS) LookupTXT(_ context.Context, name string) ([]string, error) {
	key := strings.TrimSuffix(strings.ToLower(name), ".")
	recs, ok := d.records[key]
	if !ok {
		return nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
	}
	return append([]string(nil), recs...), nil
}

type showcaseBIMIFetcher struct {
	responses map[string]struct {
		body        []byte
		contentType string
	}
}

func (f showcaseBIMIFetcher) Fetch(_ context.Context, rawURL string, maxBytes int64) ([]byte, string, error) {
	resp, ok := f.responses[rawURL]
	if !ok {
		return nil, "", bimi.ErrFetchUnavailable
	}
	if int64(len(resp.body)) > maxBytes {
		return nil, "", bimi.ErrFetchTooLarge
	}
	return append([]byte(nil), resp.body...), resp.contentType, nil
}
