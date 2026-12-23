package pushrelay

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	// APNsProductionURL is Apple's production APNs HTTP/2 endpoint.
	APNsProductionURL = "https://api.push.apple.com"
	// APNsDevelopmentURL is Apple's sandbox/development APNs HTTP/2 endpoint.
	APNsDevelopmentURL = "https://api.sandbox.push.apple.com"

	// Apple requires provider tokens to be refreshed at most once every 20 min
	// and expires them after 60 min; rotating at 45 min stays safely inside both.
	apnsTokenRefreshInterval = 45 * time.Minute
	apnsDefaultTimeout       = 15 * time.Second
	apnsMaxResponseBytes     = 4096
)

// APNsConfig configures the direct APNs HTTP/2 client.
type APNsConfig struct {
	// KeyPEM is the PKCS#8 PEM-encoded Apple .p8 ECDSA P-256 private key.
	// Either KeyPEM or PrivateKey must be provided.
	KeyPEM     []byte
	PrivateKey *ecdsa.PrivateKey

	TeamID           string
	KeyID            string
	AllowedBundleIDs []string

	// Optional overrides for local testing (default to Apple's APNs endpoints).
	ProductionURL  string
	DevelopmentURL string

	// Optional custom CA bundle for TLS verification against local test servers.
	RootCAs *x509.CertPool
	// Optional custom HTTP client override. When nil, an HTTP/2-only TLS client
	// is created automatically.
	HTTPClient *http.Client
	Clock      clock.Clock
}

// APNsClient delivers zero-content iOS pushes directly over APNs HTTP/2 using
// Go stdlib crypto/ecdsa ES256 provider JWTs.
type APNsClient struct {
	key              *ecdsa.PrivateKey
	teamID           string
	keyID            string
	allowedBundleIDs map[string]struct{}
	productionURL    string
	developmentURL   string
	httpClient       *http.Client
	clock            clock.Clock

	tokenMu       sync.Mutex
	cachedToken   string
	cachedAt      time.Time
	hasCachedAuth bool
}

// NewAPNsClient constructs a direct APNs HTTP/2 UpstreamSender.
func NewAPNsClient(cfg APNsConfig) (*APNsClient, error) {
	priv := cfg.PrivateKey
	if priv == nil {
		if len(cfg.KeyPEM) == 0 {
			return nil, errors.New("pushrelay: apns private key (.p8 PEM) is required")
		}
		var err error
		priv, err = ParseAPNsKeyPEM(cfg.KeyPEM)
		if err != nil {
			return nil, err
		}
	} else if priv.Curve != elliptic.P256() {
		return nil, errors.New("pushrelay: apns private key must use P-256 (ES256)")
	}

	teamID := strings.TrimSpace(cfg.TeamID)
	if teamID == "" {
		return nil, errors.New("pushrelay: apns team_id is required")
	}
	keyID := strings.TrimSpace(cfg.KeyID)
	if keyID == "" {
		return nil, errors.New("pushrelay: apns key_id is required")
	}

	allowed := make(map[string]struct{}, len(cfg.AllowedBundleIDs))
	for _, id := range cfg.AllowedBundleIDs {
		id = strings.TrimSpace(id)
		if id != "" {
			allowed[id] = struct{}{}
		}
	}
	if len(allowed) == 0 {
		return nil, errors.New("pushrelay: at least one allowed iOS bundle ID is required")
	}

	prodURL := strings.TrimRight(strings.TrimSpace(cfg.ProductionURL), "/")
	if prodURL == "" {
		prodURL = APNsProductionURL
	}
	devURL := strings.TrimRight(strings.TrimSpace(cfg.DevelopmentURL), "/")
	if devURL == "" {
		devURL = APNsDevelopmentURL
	}
	if _, err := url.ParseRequestURI(prodURL); err != nil {
		return nil, fmt.Errorf("pushrelay: invalid apns production URL: %w", err)
	}
	if _, err := url.ParseRequestURI(devURL); err != nil {
		return nil, fmt.Errorf("pushrelay: invalid apns development URL: %w", err)
	}

	clk := cfg.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		var protocols http.Protocols
		protocols.SetHTTP2(true)
		tr := &http.Transport{
			ForceAttemptHTTP2: true,
			Protocols:         &protocols,
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS12,
				RootCAs:    cfg.RootCAs,
			},
			MaxIdleConns:        64,
			IdleConnTimeout:     90 * time.Second,
			TLSHandshakeTimeout: 10 * time.Second,
		}
		httpClient = &http.Client{
			Transport: tr,
			Timeout:   apnsDefaultTimeout,
		}
	}

	return &APNsClient{
		key:              priv,
		teamID:           teamID,
		keyID:            keyID,
		allowedBundleIDs: allowed,
		productionURL:    prodURL,
		developmentURL:   devURL,
		httpClient:       httpClient,
		clock:            clk,
	}, nil
}

// ParseAPNsKeyPEM parses an Apple APNs .p8 PKCS#8 PEM-encoded ECDSA P-256 key.
func ParseAPNsKeyPEM(pemBytes []byte) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("pushrelay: failed to decode apns .p8 PEM block")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		// Fall back to SEC1 EC private key if supplied in that format.
		ecKey, ecErr := x509.ParseECPrivateKey(block.Bytes)
		if ecErr != nil {
			return nil, fmt.Errorf("pushrelay: parse apns private key: %w", err)
		}
		parsed = ecKey
	}
	ecKey, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("pushrelay: apns private key is not ECDSA")
	}
	if ecKey.Curve != elliptic.P256() {
		return nil, errors.New("pushrelay: apns private key must use P-256 curve")
	}
	return ecKey, nil
}

type apnsAlert struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}

type apnsNotifyAPS struct {
	Alert            apnsAlert `json:"alert"`
	MutableContent   int       `json:"mutable-content"`
	ContentAvailable int       `json:"content-available,omitempty"`
	Sound            string    `json:"sound"`
	Badge            *int      `json:"badge,omitempty"`
}

type apnsNotifyPayload struct {
	APS        apnsNotifyAPS `json:"aps"`
	Op         string        `json:"op"`
	EventType  string        `json:"event_type"`
	Reference  string        `json:"reference"`
	CollapseID string        `json:"collapse_id"`
}

type apnsBackgroundAPS struct {
	ContentAvailable int `json:"content-available"`
}

type apnsSweepPayload struct {
	APS apnsBackgroundAPS `json:"aps"`
	Op  string            `json:"op"`
}

type apnsChallengePayload struct {
	APS            apnsBackgroundAPS `json:"aps"`
	Op             string            `json:"op"`
	ChallengeNonce string            `json:"challenge_nonce"`
	InstanceIDHash string            `json:"instance_id_hash"`
}

type apnsErrorBody struct {
	Reason string `json:"reason"`
}

// Send dispatches a zero-content push message to Apple APNs over HTTP/2.
func (c *APNsClient) Send(ctx context.Context, msg UpstreamMessage) error {
	if _, ok := c.allowedBundleIDs[msg.AppID]; !ok {
		return fmt.Errorf("%w: %s", ErrAppIDNotAllowed, msg.AppID)
	}
	if strings.TrimSpace(msg.DeviceToken) == "" {
		return errors.New("pushrelay: apns device_token is required")
	}

	var baseURL string
	switch msg.APNsEnvironment {
	case "", wire.APNsEnvProduction:
		baseURL = c.productionURL
	case wire.APNsEnvDevelopment:
		baseURL = c.developmentURL
	default:
		return fmt.Errorf("pushrelay: unsupported apns_environment %q", msg.APNsEnvironment)
	}

	var (
		pushType   string
		priority   string
		expiration string
		collapseID string
		payload    any
	)

	switch msg.Op {
	case wire.OpNotify:
		alert, ok := apnsFallbackAlert(msg.EventType)
		if !ok {
			return fmt.Errorf("pushrelay: unsupported apns event_type %q", msg.EventType)
		}
		if msg.Reference == "" || msg.CollapseID == "" {
			return errors.New("pushrelay: apns notify requires reference and collapse_id")
		}
		ttl := resolveTTLSeconds(msg)
		expUnix := c.clock.Now().UTC().Unix() + int64(ttl)
		pushType = "alert"
		priority = "10"
		expiration = strconv.FormatInt(expUnix, 10)
		collapseID = msg.CollapseID
		var contentAvailable int
		if msg.EventType == wire.EventTypeMail {
			contentAvailable = 1
		}
		payload = apnsNotifyPayload{
			APS: apnsNotifyAPS{
				Alert:            alert,
				MutableContent:   1,
				ContentAvailable: contentAvailable,
				Sound:            "default",
				Badge:            msg.Badge,
			},
			Op:         wire.OpNotify,
			EventType:  msg.EventType,
			Reference:  msg.Reference,
			CollapseID: msg.CollapseID,
		}

	case wire.OpSweep:
		pushType = "background"
		priority = "5"
		expiration = "0"
		payload = apnsSweepPayload{
			APS: apnsBackgroundAPS{ContentAvailable: 1},
			Op:  wire.OpSweep,
		}

	case wire.OpChallenge:
		if msg.ChallengeNonce == "" || msg.InstanceIDHash == "" {
			return errors.New("pushrelay: apns challenge requires challenge_nonce and instance_id_hash")
		}
		pushType = "background"
		priority = "5"
		expiration = "0"
		payload = apnsChallengePayload{
			APS:            apnsBackgroundAPS{ContentAvailable: 1},
			Op:             wire.OpChallenge,
			ChallengeNonce: msg.ChallengeNonce,
			InstanceIDHash: msg.InstanceIDHash,
		}

	default:
		return fmt.Errorf("pushrelay: unsupported apns op %q", msg.Op)
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("pushrelay: marshal apns payload: %w", err)
	}

	jwtToken, err := c.providerToken()
	if err != nil {
		return fmt.Errorf("pushrelay: sign apns jwt: %w", err)
	}

	endpoint := baseURL + "/3/device/" + url.PathEscape(msg.DeviceToken)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return fmt.Errorf("pushrelay: build apns request: %w", err)
	}
	req.Header.Set("Authorization", "bearer "+jwtToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("apns-topic", msg.AppID)
	req.Header.Set("apns-push-type", pushType)
	req.Header.Set("apns-priority", priority)
	req.Header.Set("apns-expiration", expiration)
	if collapseID != "" {
		req.Header.Set("apns-collapse-id", collapseID)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return sanitizeTransportError("apns", err)
	}
	defer func() { _ = resp.Body.Close() }()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, apnsMaxResponseBytes))
	if resp.StatusCode == http.StatusOK {
		return nil
	}

	var errBody apnsErrorBody
	_ = json.Unmarshal(respBody, &errBody)
	reason := strings.TrimSpace(errBody.Reason)

	if resp.StatusCode == http.StatusGone ||
		(resp.StatusCode == http.StatusBadRequest && reason == "BadDeviceToken") {
		if reason == "" {
			reason = "Unregistered"
		}
		return fmt.Errorf("%w: apns %d %s", ErrDeviceUnregistered, resp.StatusCode, reason)
	}

	if resp.StatusCode == http.StatusForbidden &&
		(reason == "ExpiredProviderToken" || reason == "InvalidProviderToken") {
		c.invalidateProviderToken(jwtToken)
	}

	return &UpstreamError{
		Service:    "apns",
		StatusCode: resp.StatusCode,
		Reason:     reason,
	}
}

func (c *APNsClient) invalidateProviderToken(rejectedToken string) {
	c.tokenMu.Lock()
	defer c.tokenMu.Unlock()
	if c.hasCachedAuth && c.cachedToken == rejectedToken {
		c.cachedToken = ""
		c.hasCachedAuth = false
	}
}

func (c *APNsClient) providerToken() (string, error) {
	now := c.clock.Now().UTC()

	c.tokenMu.Lock()
	defer c.tokenMu.Unlock()

	if c.hasCachedAuth && !now.Before(c.cachedAt) && now.Sub(c.cachedAt) < apnsTokenRefreshInterval {
		return c.cachedToken, nil
	}

	tok, err := signAPNsJWT(c.key, c.teamID, c.keyID, now)
	if err != nil {
		return "", err
	}
	c.cachedToken = tok
	c.cachedAt = now
	c.hasCachedAuth = true
	return tok, nil
}

func signAPNsJWT(key *ecdsa.PrivateKey, teamID, keyID string, now time.Time) (string, error) {
	hdrBytes, err := json.Marshal(struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}{
		Alg: "ES256",
		Kid: keyID,
	})
	if err != nil {
		return "", err
	}
	claimsBytes, err := json.Marshal(struct {
		Iss string `json:"iss"`
		Iat int64  `json:"iat"`
	}{
		Iss: teamID,
		Iat: now.Unix(),
	})
	if err != nil {
		return "", err
	}

	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(claimsBytes)
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return "", err
	}

	// RFC 7515 ES256 signature is fixed-width 64-byte raw R || S (32 bytes each).
	var rawSig [64]byte
	r.FillBytes(rawSig[:32])
	s.FillBytes(rawSig[32:])

	return signingInput + "." + base64.RawURLEncoding.EncodeToString(rawSig[:]), nil
}

func apnsFallbackAlert(eventType string) (apnsAlert, bool) {
	const fallbackBody = "Open Outpost to view."
	switch eventType {
	case wire.EventTypeMail:
		return apnsAlert{Title: "New mail", Body: fallbackBody}, true
	case wire.EventTypeMailFollowUp:
		return apnsAlert{Title: "Follow-up reminder", Body: fallbackBody}, true
	case wire.EventTypeCalendarReminder:
		return apnsAlert{Title: "Calendar reminder", Body: fallbackBody}, true
	case wire.EventTypeTaskReminder:
		return apnsAlert{Title: "Task reminder", Body: fallbackBody}, true
	default:
		return apnsAlert{}, false
	}
}
