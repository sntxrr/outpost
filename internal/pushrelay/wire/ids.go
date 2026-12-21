// Package wire defines the zero-content HTTP/JSON wire contract, canonical
// random reference and collapse-ID generators/validators, and cryptographic
// signing helpers shared between the Outpost Push Relay and Outpost Instances.
package wire

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

const (
	// PrefixReference is the canonical prefix for random push notification references.
	PrefixReference = "prf_"
	// PrefixCollapseID is the canonical prefix for random per-active-item collapse IDs.
	PrefixCollapseID = "op_"
	// PrefixRelayInstance is the canonical prefix for opaque relay Instance IDs.
	PrefixRelayInstance = "rli_"

	// randomIDBytes is 18 random bytes = 144 bits = exactly 24 unpadded base64url chars.
	randomIDBytes = 18
	// challengeNonceBytes is 32 random bytes = 256 bits = 43 unpadded base64url chars.
	challengeNonceBytes = 32

	minReferenceSuffixLen = 24
	maxReferenceSuffixLen = 43
	collapseIDSuffixLen   = 24
)

var (
	// ErrInvalidReference is returned when a notification reference fails validation.
	ErrInvalidReference = errors.New("invalid push notification reference")
	// ErrLegacyItemID is returned when a legacy time-sorted Outpost item ID is supplied
	// where a random push reference is required.
	ErrLegacyItemID = errors.New("legacy item IDs are not permitted on push relay")
	// ErrInvalidCollapseID is returned when a collapse ID fails validation.
	ErrInvalidCollapseID = errors.New("invalid push collapse_id")
)

var legacyItemIDPrefixes = []string{"msg_", "mfu_", "evt_", "tsk_"}

// NewReference generates a cryptographically random push notification reference
// of the form prf_<24 base64url chars> (18 random bytes).
func NewReference() (string, error) {
	s, err := randomBase64URL(randomIDBytes)
	if err != nil {
		return "", fmt.Errorf("wire: generate reference: %w", err)
	}
	return PrefixReference + s, nil
}

// MustNewReference generates a random push notification reference or panics on
// entropy failure.
func MustNewReference() string {
	ref, err := NewReference()
	if err != nil {
		panic(err)
	}
	return ref
}

// IsLegacyItemID reports whether s starts with a legacy Outpost item-ID prefix
// (msg_, mfu_, evt_, tsk_) that must never be sent through the Push Relay.
func IsLegacyItemID(s string) bool {
	for _, p := range legacyItemIDPrefixes {
		if strings.HasPrefix(s, p) {
			return true
		}
	}
	return false
}

// ValidateReference validates that s is a canonical random push reference
// matching prf_<24..43 base64url chars> and never a legacy item ID.
func ValidateReference(s string) error {
	if IsLegacyItemID(s) {
		return fmt.Errorf("%w: %w", ErrInvalidReference, ErrLegacyItemID)
	}
	if !strings.HasPrefix(s, PrefixReference) {
		return fmt.Errorf("%w: missing %q prefix", ErrInvalidReference, PrefixReference)
	}
	suffix := s[len(PrefixReference):]
	if len(suffix) < minReferenceSuffixLen || len(suffix) > maxReferenceSuffixLen {
		return fmt.Errorf("%w: suffix length must be %d..%d", ErrInvalidReference, minReferenceSuffixLen, maxReferenceSuffixLen)
	}
	if !isRawBase64URL(suffix) {
		return fmt.Errorf("%w: suffix must be unpadded base64url", ErrInvalidReference)
	}
	if _, err := base64.RawURLEncoding.Strict().DecodeString(suffix); err != nil {
		return fmt.Errorf("%w: suffix is not canonical unpadded base64url", ErrInvalidReference)
	}
	return nil
}

// IsValidReference reports whether s passes ValidateReference.
func IsValidReference(s string) bool {
	return ValidateReference(s) == nil
}

// NewCollapseID generates a cryptographically random per-active-item collapse ID
// of the form op_<24 base64url chars> (18 random bytes).
func NewCollapseID() (string, error) {
	s, err := randomBase64URL(randomIDBytes)
	if err != nil {
		return "", fmt.Errorf("wire: generate collapse_id: %w", err)
	}
	return PrefixCollapseID + s, nil
}

// MustNewCollapseID generates a random collapse ID or panics on entropy failure.
func MustNewCollapseID() string {
	cid, err := NewCollapseID()
	if err != nil {
		panic(err)
	}
	return cid
}

// ValidateCollapseID validates that s matches op_<24 base64url chars>.
func ValidateCollapseID(s string) error {
	if !strings.HasPrefix(s, PrefixCollapseID) {
		return fmt.Errorf("%w: missing %q prefix", ErrInvalidCollapseID, PrefixCollapseID)
	}
	suffix := s[len(PrefixCollapseID):]
	if len(suffix) != collapseIDSuffixLen {
		return fmt.Errorf("%w: suffix length must be %d", ErrInvalidCollapseID, collapseIDSuffixLen)
	}
	if !isRawBase64URL(suffix) {
		return fmt.Errorf("%w: suffix must be unpadded base64url", ErrInvalidCollapseID)
	}
	if _, err := base64.RawURLEncoding.Strict().DecodeString(suffix); err != nil {
		return fmt.Errorf("%w: suffix is not canonical unpadded base64url", ErrInvalidCollapseID)
	}
	return nil
}

// IsValidCollapseID reports whether s passes ValidateCollapseID.
func IsValidCollapseID(s string) bool {
	return ValidateCollapseID(s) == nil
}

// NewRelayInstanceID generates an opaque random relay Instance ID of the form
// rli_<24 base64url chars>.
func NewRelayInstanceID() (string, error) {
	s, err := randomBase64URL(randomIDBytes)
	if err != nil {
		return "", fmt.Errorf("wire: generate relay_instance_id: %w", err)
	}
	return PrefixRelayInstance + s, nil
}

// NewChallengeNonce generates a 256-bit random unpadded base64url challenge nonce.
func NewChallengeNonce() (string, error) {
	s, err := randomBase64URL(challengeNonceBytes)
	if err != nil {
		return "", fmt.Errorf("wire: generate challenge_nonce: %w", err)
	}
	return s, nil
}

// SHA256Hex returns the canonical lowercase hex-encoded SHA-256 digest of s.
func SHA256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// IsValidSHA256Hex reports whether s is a 64-character lowercase hex string.
func IsValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func randomBase64URL(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func isRawBase64URL(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_') {
			return false
		}
	}
	return true
}
