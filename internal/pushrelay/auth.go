package pushrelay

import (
	"crypto/ed25519"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	// DefaultMaxTimestampSkew is the ±5 minute clock-skew window for signed requests.
	DefaultMaxTimestampSkew = 5 * time.Minute
	// DefaultNonceTTL is 11 minutes (>= 10 minutes and > 2x skew) so no signed
	// request can be replayed anywhere inside its timestamp validity window.
	DefaultNonceTTL = 11 * time.Minute

	nonceSweepInterval = time.Minute
)

// ErrUnauthorized is returned when a signed request fails header, timestamp,
// signature, or nonce replay verification.
var ErrUnauthorized = errors.New("pushrelay: unauthorized request")

// AuthConfig configures RequestAuthenticator.
type AuthConfig struct {
	MaxTimestampSkew time.Duration
	NonceTTL         time.Duration
}

// RequestAuthenticator verifies Ed25519 request signatures, ±5m timestamp skew,
// and ≥10m nonce replay protection using an injectable clock.
type RequestAuthenticator struct {
	clock    clock.Clock
	maxSkew  time.Duration
	nonceTTL time.Duration

	mu        sync.Mutex
	nonces    map[string]time.Time
	lastSweep time.Time
}

// NewRequestAuthenticator creates a new RequestAuthenticator.
func NewRequestAuthenticator(clk clock.Clock, cfg AuthConfig) *RequestAuthenticator {
	if clk == nil {
		clk = clock.RealClock{}
	}
	maxSkew := cfg.MaxTimestampSkew
	if maxSkew <= 0 {
		maxSkew = DefaultMaxTimestampSkew
	}
	minNonceTTL := 10 * time.Minute
	if skewCover := 2*maxSkew + time.Second; skewCover > minNonceTTL {
		minNonceTTL = skewCover
	}
	nonceTTL := cfg.NonceTTL
	if nonceTTL <= 0 {
		nonceTTL = DefaultNonceTTL
	}
	if nonceTTL < minNonceTTL {
		nonceTTL = minNonceTTL
	}
	return &RequestAuthenticator{
		clock:     clk,
		maxSkew:   maxSkew,
		nonceTTL:  nonceTTL,
		nonces:    make(map[string]time.Time),
		lastSweep: clk.Now().UTC(),
	}
}

// ParsedAuthHeaders holds the pre-validated signing headers extracted from a request.
type ParsedAuthHeaders struct {
	TimestampRaw string
	Timestamp    time.Time
	Nonce        string
	Signature    string
}

// ValidateHeaders checks that timestamp, nonce, and signature headers are present,
// syntactically valid, and within the ±5 minute skew window.
func (a *RequestAuthenticator) ValidateHeaders(h http.Header) (ParsedAuthHeaders, error) {
	tsRaw := strings.TrimSpace(h.Get(wire.HeaderTimestamp))
	nonce := strings.TrimSpace(h.Get(wire.HeaderNonce))
	sig := strings.TrimSpace(h.Get(wire.HeaderSignature))
	if tsRaw == "" || nonce == "" || sig == "" {
		return ParsedAuthHeaders{}, fmt.Errorf("%w: missing signing headers", ErrUnauthorized)
	}
	tsSec, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return ParsedAuthHeaders{}, fmt.Errorf("%w: invalid timestamp", ErrUnauthorized)
	}
	if err := wire.ValidateHeaderNonce(nonce); err != nil {
		return ParsedAuthHeaders{}, fmt.Errorf("%w: invalid nonce", ErrUnauthorized)
	}

	now := a.clock.Now().UTC()
	reqTime := time.Unix(tsSec, 0).UTC()
	skew := now.Sub(reqTime)
	if skew < 0 {
		skew = -skew
	}
	if skew > a.maxSkew {
		return ParsedAuthHeaders{}, fmt.Errorf("%w: timestamp skew out of range", ErrUnauthorized)
	}

	return ParsedAuthHeaders{
		TimestampRaw: tsRaw,
		Timestamp:    reqTime,
		Nonce:        nonce,
		Signature:    sig,
	}, nil
}

// VerifySignedRequest validates headers, ±5m skew, Ed25519 signature over the
// canonical signing string, and atomically checks-and-records the nonce.
// Signature verification runs before nonce recording so invalid signatures
// cannot poison the replay cache.
func (a *RequestAuthenticator) VerifySignedRequest(
	pub ed25519.PublicKey,
	method, path string,
	headers http.Header,
	body []byte,
) error {
	parsed, err := a.ValidateHeaders(headers)
	if err != nil {
		return err
	}
	if !wire.VerifyRequestSignature(pub, method, path, parsed.TimestampRaw, parsed.Nonce, body, parsed.Signature) {
		return fmt.Errorf("%w: invalid signature", ErrUnauthorized)
	}

	signerKey := wire.EncodeEd25519PublicKey(pub) + ":" + parsed.Nonce
	if !a.claimNonce(signerKey) {
		return fmt.Errorf("%w: replayed nonce", ErrUnauthorized)
	}
	return nil
}

func (a *RequestAuthenticator) claimNonce(key string) bool {
	now := a.clock.Now().UTC()
	a.mu.Lock()
	defer a.mu.Unlock()

	if now.Sub(a.lastSweep) >= nonceSweepInterval {
		for k, exp := range a.nonces {
			if !now.Before(exp) {
				delete(a.nonces, k)
			}
		}
		a.lastSweep = now
	}

	if exp, exists := a.nonces[key]; exists && now.Before(exp) {
		return false
	}
	a.nonces[key] = now.Add(a.nonceTTL)
	return true
}
