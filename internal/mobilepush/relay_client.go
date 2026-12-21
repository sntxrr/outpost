package mobilepush

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	relayRequestTimeout  = 15 * time.Second
	maxRelayResponseBody = 64 * 1024
)

// RelayError describes a non-2xx HTTP error returned by the Push Relay.
type RelayError struct {
	StatusCode int
	Code       string
	Message    string
	RetryAfter time.Duration
}

func (e *RelayError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("mobilepush: relay HTTP %d (%s): %s", e.StatusCode, e.Code, e.Message)
	}
	if e.Code != "" {
		return fmt.Sprintf("mobilepush: relay HTTP %d (%s)", e.StatusCode, e.Code)
	}
	return fmt.Sprintf("mobilepush: relay HTTP %d", e.StatusCode)
}

// IsInstanceRevoked reports whether err is a Push Relay 403 instance_revoked response.
func IsInstanceRevoked(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusForbidden && rerr.Code == wire.ErrCodeInstanceRevoked
}

// IsInstanceNotFound reports whether err is a Push Relay 404 instance_not_found response.
func IsInstanceNotFound(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusNotFound && rerr.Code == wire.ErrCodeInstanceNotFound
}

// IsStaleKeyCounter reports whether err is a Push Relay 409 stale_key_counter response.
func IsStaleKeyCounter(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusConflict && rerr.Code == wire.ErrCodeStaleKeyCounter
}

// IsChallengeInvalid reports whether err is a Push Relay 403 challenge_invalid response.
func IsChallengeInvalid(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusForbidden && rerr.Code == wire.ErrCodeChallengeInvalid
}

// IsDeviceUnregistered reports whether err is a Push Relay 410 device_unregistered response.
func IsDeviceUnregistered(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusGone && rerr.Code == wire.ErrCodeDeviceUnregistered
}

// IsDeviceRebound reports whether err is a Push Relay 410 device_rebound response.
func IsDeviceRebound(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusGone && rerr.Code == wire.ErrCodeDeviceRebound
}

// IsDeviceNotRegistered reports whether err is a Push Relay 410 device_not_registered response.
func IsDeviceNotRegistered(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusGone && rerr.Code == wire.ErrCodeDeviceNotRegistered
}

// IsRateLimited reports whether err is a Push Relay 429 rate_limited response.
func IsRateLimited(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusTooManyRequests
}

// IsBadRequest reports whether err is a Push Relay 400 bad_request response.
func IsBadRequest(err error) bool {
	var rerr *RelayError
	return errors.As(err, &rerr) && rerr.StatusCode == http.StatusBadRequest
}

// IsRetryableRelayError reports whether err represents a transient Push Relay
// failure (429, 5xx, or transport error) that should be retried with backoff.
func IsRetryableRelayError(err error) bool {
	if err == nil {
		return false
	}
	var rerr *RelayError
	if errors.As(err, &rerr) {
		return rerr.StatusCode == http.StatusTooManyRequests || rerr.StatusCode >= 500
	}
	return true
}

// RelayClient sends Ed25519-signed zero-content requests to the configured
// Outpost Push Relay over HTTPS (supporting public, private/LAN/Tailscale, and
// loopback addresses as well as an optional custom PEM CA bundle).
type RelayClient struct {
	cfgFn           func() *config.Config
	clock           clock.Clock
	providerNetwork outbound.Network

	mu            sync.Mutex
	cachedCAFile  string
	cachedClient  *http.Client
	cachedTranspt *http.Transport
}

// NewRelayClient constructs a RelayClient bound to cfgFn, clk, and providerNetwork.
func NewRelayClient(cfgFn func() *config.Config, clk clock.Clock, providerNetwork outbound.Network) *RelayClient {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &RelayClient{
		cfgFn:           cfgFn,
		clock:           clk,
		providerNetwork: providerNetwork,
	}
}

// Close closes idle connections held by the underlying HTTP transport.
func (c *RelayClient) Close() {
	c.mu.Lock()
	tr := c.cachedTranspt
	c.cachedTranspt = nil
	c.cachedClient = nil
	c.cachedCAFile = ""
	c.mu.Unlock()
	if tr != nil {
		tr.CloseIdleConnections()
	}
}

// Enroll calls POST /v1/instances/enroll with proof-of-possession Ed25519 signing.
func (c *RelayClient) Enroll(ctx context.Context, privKey ed25519.PrivateKey, req wire.EnrollRequest) (wire.EnrollResponse, error) {
	var resp wire.EnrollResponse
	if err := c.DoSignedJSON(ctx, privKey, "", http.MethodPost, "/v1/instances/enroll", req, &resp); err != nil {
		return wire.EnrollResponse{}, err
	}
	if strings.TrimSpace(resp.RelayInstanceID) == "" {
		return wire.EnrollResponse{}, errors.New("mobilepush: relay enroll response missing relay_instance_id")
	}
	return resp, nil
}

// Heartbeat calls POST /v1/instances/heartbeat for an enrolled Instance.
func (c *RelayClient) Heartbeat(ctx context.Context, privKey ed25519.PrivateKey, req wire.HeartbeatRequest) (wire.HeartbeatResponse, error) {
	var resp wire.HeartbeatResponse
	if err := c.DoSignedJSON(ctx, privKey, req.RelayInstanceID, http.MethodPost, "/v1/instances/heartbeat", req, &resp); err != nil {
		return wire.HeartbeatResponse{}, err
	}
	return resp, nil
}

// RegisterDevice calls POST /v1/devices/register for an enrolled Instance.
func (c *RelayClient) RegisterDevice(ctx context.Context, privKey ed25519.PrivateKey, req wire.RegisterDeviceRequest) (wire.RegisterDeviceResponse, error) {
	var resp wire.RegisterDeviceResponse
	if err := c.DoSignedJSON(ctx, privKey, req.RelayInstanceID, http.MethodPost, "/v1/devices/register", req, &resp); err != nil {
		return wire.RegisterDeviceResponse{}, err
	}
	if resp.Status != wire.DeviceStatusActive && resp.Status != wire.DeviceStatusPendingChallenge {
		return wire.RegisterDeviceResponse{}, fmt.Errorf("mobilepush: unexpected relay register status %q", resp.Status)
	}
	return resp, nil
}

// VerifyDevice calls POST /v1/devices/verify for an enrolled Instance.
func (c *RelayClient) VerifyDevice(ctx context.Context, privKey ed25519.PrivateKey, req wire.VerifyDeviceRequest) (wire.VerifyDeviceResponse, error) {
	var resp wire.VerifyDeviceResponse
	if err := c.DoSignedJSON(ctx, privKey, req.RelayInstanceID, http.MethodPost, "/v1/devices/verify", req, &resp); err != nil {
		return wire.VerifyDeviceResponse{}, err
	}
	return resp, nil
}

// UnregisterDevice calls POST /v1/devices/unregister for an enrolled Instance.
func (c *RelayClient) UnregisterDevice(ctx context.Context, privKey ed25519.PrivateKey, req wire.UnregisterDeviceRequest) (wire.UnregisterDeviceResponse, error) {
	var resp wire.UnregisterDeviceResponse
	if err := c.DoSignedJSON(ctx, privKey, req.RelayInstanceID, http.MethodPost, "/v1/devices/unregister", req, &resp); err != nil {
		return wire.UnregisterDeviceResponse{}, err
	}
	return resp, nil
}

// SendPush calls POST /v1/push/send for an enrolled Instance.
func (c *RelayClient) SendPush(ctx context.Context, privKey ed25519.PrivateKey, req wire.SendPushRequest) (wire.SendPushResponse, error) {
	var resp wire.SendPushResponse
	if err := c.DoSignedJSON(ctx, privKey, req.RelayInstanceID, http.MethodPost, "/v1/push/send", req, &resp); err != nil {
		return wire.SendPushResponse{}, err
	}
	return resp, nil
}

// DoSignedJSON marshals reqBody, signs the request with privKey using the
// canonical Push Relay signing headers, executes the HTTPS request against
// mobile_push.relay_url + endpointPath, and decodes the 2xx JSON response into
// respDst when non-nil.
func (c *RelayClient) DoSignedJSON(
	ctx context.Context,
	privKey ed25519.PrivateKey,
	relayInstanceID string,
	method string,
	endpointPath string,
	reqBody any,
	respDst any,
) error {
	if len(privKey) != ed25519.PrivateKeySize {
		return errors.New("mobilepush: invalid Ed25519 signing key")
	}
	baseURL, caFile, err := c.endpointConfig()
	if err != nil {
		return err
	}
	client, err := c.httpClient(caFile)
	if err != nil {
		return err
	}

	rawBody, err := json.Marshal(reqBody)
	if err != nil {
		return fmt.Errorf("mobilepush: marshal relay request: %w", err)
	}

	timestamp := strconv.FormatInt(c.clock.Now().UTC().Unix(), 10)
	nonce, err := wire.NewChallengeNonce()
	if err != nil {
		return fmt.Errorf("mobilepush: generate request nonce: %w", err)
	}

	fullURL := baseURL + endpointPath
	req, err := http.NewRequestWithContext(ctx, method, fullURL, bytes.NewReader(rawBody))
	if err != nil {
		return fmt.Errorf("mobilepush: build relay request: %w", err)
	}

	// Sign the exact request URL path sent to the relay (including any base path prefix).
	sig := wire.SignRequest(privKey, method, req.URL.Path, timestamp, nonce, rawBody)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set(wire.HeaderTimestamp, timestamp)
	req.Header.Set(wire.HeaderNonce, nonce)
	req.Header.Set(wire.HeaderSignature, sig)
	if relayInstanceID != "" {
		req.Header.Set(wire.HeaderInstance, relayInstanceID)
	}

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("mobilepush: relay request %s %s failed: %w", method, endpointPath, err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRelayResponseBody+1))
	if err != nil {
		return fmt.Errorf("mobilepush: read relay response %s %s: %w", method, endpointPath, err)
	}
	if len(body) > maxRelayResponseBody {
		return fmt.Errorf("mobilepush: relay response %s %s exceeded %d bytes", method, endpointPath, maxRelayResponseBody)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		rerr := &RelayError{
			StatusCode: resp.StatusCode,
			RetryAfter: parseRetryAfter(resp.Header.Get("Retry-After")),
		}
		var wireErr wire.ErrorResponse
		if json.Unmarshal(body, &wireErr) == nil {
			rerr.Code = strings.TrimSpace(wireErr.Error)
			rerr.Message = strings.TrimSpace(wireErr.Message)
		}
		return rerr
	}

	if respDst != nil && len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, respDst); err != nil {
			return fmt.Errorf("mobilepush: decode relay response %s %s: %w", method, endpointPath, err)
		}
	}
	return nil
}

func (c *RelayClient) endpointConfig() (baseURL, caFile string, err error) {
	baseURL = config.DefaultMobilePushRelayURL
	if c.cfgFn != nil {
		if cfg := c.cfgFn(); cfg != nil {
			if cfg.MobilePush.RelayURL != "" {
				baseURL = cfg.MobilePush.RelayURL
			}
			caFile = cfg.MobilePush.RelayCAFile
		}
	}
	normalized, err := config.ValidateMobilePushRelayURL(baseURL)
	if err != nil {
		return "", "", fmt.Errorf("mobilepush: invalid relay_url: %w", err)
	}
	return normalized, strings.TrimSpace(caFile), nil
}

func (c *RelayClient) httpClient(caFile string) (*http.Client, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cachedClient != nil && c.cachedCAFile == caFile {
		return c.cachedClient, nil
	}

	rootCAs, err := loadRelayRootCAs(caFile, c.providerNetwork.RootCAs)
	if err != nil {
		return nil, err
	}

	dialCtx := c.providerNetwork.Dial
	if dialCtx == nil {
		dialer := &net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		dialCtx = dialer.DialContext
	}

	tr := &http.Transport{
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			RootCAs:    rootCAs,
		},
		DialContext:            dialCtx,
		ForceAttemptHTTP2:      true,
		MaxIdleConns:           8,
		MaxIdleConnsPerHost:    4,
		IdleConnTimeout:        90 * time.Second,
		TLSHandshakeTimeout:    10 * time.Second,
		MaxResponseHeaderBytes: 32 << 10,
	}
	client := &http.Client{
		Transport: tr,
		Timeout:   relayRequestTimeout,
		// Push Relay never redirects API POSTs; refusing redirects prevents
		// signed request headers from leaking to another origin.
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("mobilepush: redirects are not allowed")
		},
	}

	if c.cachedTranspt != nil {
		c.cachedTranspt.CloseIdleConnections()
	}
	c.cachedCAFile = caFile
	c.cachedTranspt = tr
	c.cachedClient = client
	return client, nil
}

func loadRelayRootCAs(caFile string, overridePool *x509.CertPool) (*x509.CertPool, error) {
	if caFile == "" {
		return overridePool, nil
	}
	pemBytes, err := os.ReadFile(caFile)
	if err != nil {
		return nil, fmt.Errorf("mobilepush: read relay_ca_file %q: %w", caFile, err)
	}
	var pool *x509.CertPool
	if overridePool != nil {
		pool = overridePool.Clone()
	} else {
		sysPool, sysErr := x509.SystemCertPool()
		if sysErr == nil && sysPool != nil {
			pool = sysPool
		} else {
			pool = x509.NewCertPool()
		}
	}
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, fmt.Errorf("mobilepush: relay_ca_file %q contains no valid PEM certificates", caFile)
	}
	return pool, nil
}

func parseRetryAfter(raw string) time.Duration {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0
	}
	if secs, err := strconv.Atoi(trimmed); err == nil && secs > 0 {
		return time.Duration(secs) * time.Second
	}
	return 0
}
