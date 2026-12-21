package wire

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"
)

const (
	deviceRegisterSigningDomain  = "outpost-push-register-v1"
	deviceChallengeSigningDomain = "outpost-push-challenge-v1"
)

// RequestSigningPayload builds the canonical Ed25519 signing input:
//
//	METHOD + "\n" + PATH + "\n" + TIMESTAMP + "\n" + NONCE + "\n" + SHA256_HEX(BODY)
func RequestSigningPayload(method, path, timestamp, nonce string, body []byte) []byte {
	sum := sha256.Sum256(body)
	var b strings.Builder
	b.Grow(len(method) + len(path) + len(timestamp) + len(nonce) + 68)
	b.WriteString(strings.ToUpper(method))
	b.WriteByte('\n')
	b.WriteString(path)
	b.WriteByte('\n')
	b.WriteString(timestamp)
	b.WriteByte('\n')
	b.WriteString(nonce)
	b.WriteByte('\n')
	b.WriteString(hex.EncodeToString(sum[:]))
	return []byte(b.String())
}

// SignRequest signs an HTTP request with an Instance Ed25519 private key and
// returns the unpadded base64url signature.
func SignRequest(priv ed25519.PrivateKey, method, path, timestamp, nonce string, body []byte) string {
	payload := RequestSigningPayload(method, path, timestamp, nonce, body)
	sig := ed25519.Sign(priv, payload)
	return base64.RawURLEncoding.EncodeToString(sig)
}

// VerifyRequestSignature verifies an unpadded base64url Ed25519 request signature.
func VerifyRequestSignature(pub ed25519.PublicKey, method, path, timestamp, nonce string, body []byte, sigB64URL string) bool {
	if len(pub) != ed25519.PublicKeySize {
		return false
	}
	sig, err := base64.RawURLEncoding.DecodeString(sigB64URL)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	payload := RequestSigningPayload(method, path, timestamp, nonce, body)
	return ed25519.Verify(pub, payload, sig)
}

// EncodeEd25519PublicKey encodes an Ed25519 public key as unpadded base64url.
func EncodeEd25519PublicKey(pub ed25519.PublicKey) string {
	return base64.RawURLEncoding.EncodeToString(pub)
}

// DecodeEd25519PublicKey decodes an unpadded base64url 32-byte Ed25519 public key.
func DecodeEd25519PublicKey(encoded string) (ed25519.PublicKey, error) {
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return nil, fmt.Errorf("invalid base64url: %w", err)
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("expected %d bytes, got %d", ed25519.PublicKeySize, len(raw))
	}
	return ed25519.PublicKey(raw), nil
}

// DeviceRegisterSigningPayload returns the canonical domain-separated bytes a
// mobile device signs with its ECDSA P-256 key on registration:
//
//	"outpost-push-register-v1\n" + platform + "\n" + tokenHashHex + "\n" + appID + "\n" + keyCounter
func DeviceRegisterSigningPayload(platform, tokenHashHex, appID string, keyCounter uint64) []byte {
	return []byte(deviceRegisterSigningDomain + "\n" +
		platform + "\n" +
		tokenHashHex + "\n" +
		appID + "\n" +
		strconv.FormatUint(keyCounter, 10))
}

// DeviceChallengeSigningPayload returns the canonical domain-separated bytes a
// mobile device signs with its ECDSA P-256 key when answering an Instance-bound
// ownership challenge:
//
//	"outpost-push-challenge-v1\n" + challengeNonce + "\n" + tokenHashHex + "\n" + instanceIDHashHex
func DeviceChallengeSigningPayload(challengeNonce, tokenHashHex, instanceIDHashHex string) []byte {
	return []byte(deviceChallengeSigningDomain + "\n" +
		challengeNonce + "\n" +
		tokenHashHex + "\n" +
		instanceIDHashHex)
}

// ParseES256PublicKey decodes a base64url-encoded ECDSA P-256 public key in
// either 65-byte uncompressed SEC1 format (0x04 || X || Y) or SubjectPublicKeyInfo
// (PKIX) DER format.
func ParseES256PublicKey(encoded string) (*ecdsa.PublicKey, error) {
	if encoded == "" {
		return nil, errors.New("empty ES256 public key")
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return nil, fmt.Errorf("invalid base64url: %w", err)
	}
	// Format 1: 65-byte uncompressed SEC1 point (validated on P-256 via crypto/ecdh).
	if len(raw) == 65 && raw[0] == 0x04 {
		ecdhKey, err := ecdh.P256().NewPublicKey(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid P-256 point: %w", err)
		}
		b := ecdhKey.Bytes()
		return &ecdsa.PublicKey{
			Curve: elliptic.P256(),
			X:     new(big.Int).SetBytes(b[1:33]),
			Y:     new(big.Int).SetBytes(b[33:65]),
		}, nil
	}
	// Format 2: PKIX/SPKI DER.
	parsed, err := x509.ParsePKIXPublicKey(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid ES256 public key (expected uncompressed P-256 point or PKIX DER): %w", err)
	}
	pub, ok := parsed.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P256() {
		return nil, errors.New("public key is not ECDSA P-256")
	}
	// Validate on-curve via crypto/ecdh conversion.
	if _, err := pub.ECDH(); err != nil {
		return nil, fmt.Errorf("invalid P-256 public key: %w", err)
	}
	return pub, nil
}

// EncodeES256PublicKey encodes an ECDSA P-256 public key in canonical 65-byte
// uncompressed SEC1 format as unpadded base64url.
func EncodeES256PublicKey(pub *ecdsa.PublicKey) (string, error) {
	if pub == nil || pub.Curve != elliptic.P256() {
		return "", errors.New("expected ECDSA P-256 public key")
	}
	ecdhKey, err := pub.ECDH()
	if err != nil {
		return "", fmt.Errorf("encode P-256 public key: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(ecdhKey.Bytes()), nil
}

// CanonicalES256PublicKey parses an ES256 public key (SEC1 uncompressed or PKIX
// DER) and returns its canonical uncompressed base64url representation so key
// equality checks are invariant to wire encoding.
func CanonicalES256PublicKey(encoded string) (string, error) {
	pub, err := ParseES256PublicKey(encoded)
	if err != nil {
		return "", err
	}
	return EncodeES256PublicKey(pub)
}

// SignES256 hashes payload with SHA-256 and signs it with priv in ASN.1 DER
// format, encoded as unpadded base64url.
func SignES256(priv *ecdsa.PrivateKey, payload []byte) (string, error) {
	if priv == nil || priv.Curve != elliptic.P256() {
		return "", errors.New("expected ECDSA P-256 private key")
	}
	digest := sha256.Sum256(payload)
	sig, err := ecdsa.SignASN1(rand.Reader, priv, digest[:])
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(sig), nil
}

// VerifyES256 verifies a base64url-encoded ECDSA P-256 SHA-256 signature in
// either ASN.1 DER format (iOS Security.framework / Android Keystore default)
// or 64-byte raw IEEE P1363 r||s format (JWS ES256).
func VerifyES256(pub *ecdsa.PublicKey, payload []byte, sigB64URL string) bool {
	if pub == nil || pub.Curve != elliptic.P256() {
		return false
	}
	sig, err := base64.RawURLEncoding.DecodeString(sigB64URL)
	if err != nil || len(sig) == 0 {
		return false
	}
	digest := sha256.Sum256(payload)
	if ecdsa.VerifyASN1(pub, digest[:], sig) {
		return true
	}
	if len(sig) == 64 {
		r := new(big.Int).SetBytes(sig[:32])
		s := new(big.Int).SetBytes(sig[32:])
		return ecdsa.Verify(pub, digest[:], r, s)
	}
	return false
}
