package pushrelay

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"

	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	// FCMEndpoint is Google's production FCM HTTP v1 API base URL.
	FCMEndpoint = "https://fcm.googleapis.com"

	fcmMessagingScope   = "https://www.googleapis.com/auth/firebase.messaging"
	fcmDefaultTimeout   = 15 * time.Second
	fcmMaxResponseBytes = 8192
)

// FCMConfig configures the direct FCM HTTP v1 client.
type FCMConfig struct {
	// ServiceAccountJSON is the raw Google Cloud service account key JSON.
	// Either ServiceAccountJSON or TokenSource must be provided.
	ServiceAccountJSON []byte
	// TokenSource overrides the OAuth2 token source (primarily for tests).
	TokenSource oauth2.TokenSource

	// ProjectID overrides the Firebase/GCP project ID. When empty, it is read
	// from ServiceAccountJSON's project_id field.
	ProjectID string

	// AllowedPackageIDs is the required non-empty allowlist of Android
	// applicationId / package names permitted in android.restricted_package_name.
	AllowedPackageIDs []string

	// Endpoint overrides FCMEndpoint for local testing against outpost-fakepush.
	Endpoint string

	// RootCAs optionally provides a custom CA pool for TLS verification against
	// local fake FCM and OAuth token endpoints.
	RootCAs *x509.CertPool
	// HTTPClient optionally overrides the HTTP client used for FCM and OAuth calls.
	HTTPClient *http.Client
}

// FCMClient delivers zero-content Android data-only pushes directly over FCM
// HTTP v1 using golang.org/x/oauth2/google (zero Firebase Admin SDK).
type FCMClient struct {
	projectID         string
	endpoint          string
	allowedPackageIDs map[string]struct{}
	httpClient        *http.Client

	tokenMu         sync.Mutex
	newTokenSource  func() oauth2.TokenSource
	tokenSource     oauth2.TokenSource
	lastAccessToken string
}

// NewFCMClient constructs a direct FCM HTTP v1 UpstreamSender.
func NewFCMClient(cfg FCMConfig) (*FCMClient, error) {
	allowed := make(map[string]struct{}, len(cfg.AllowedPackageIDs))
	for _, id := range cfg.AllowedPackageIDs {
		id = strings.TrimSpace(id)
		if id != "" {
			allowed[id] = struct{}{}
		}
	}
	if len(allowed) == 0 {
		return nil, errors.New("pushrelay: at least one allowed Android package ID is required")
	}

	endpoint := strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	if endpoint == "" {
		endpoint = FCMEndpoint
	}
	if _, err := url.ParseRequestURI(endpoint); err != nil {
		return nil, fmt.Errorf("pushrelay: invalid fcm endpoint URL: %w", err)
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		tr := &http.Transport{
			ForceAttemptHTTP2: true,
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
			Timeout:   fcmDefaultTimeout,
		}
	}

	projectID := strings.TrimSpace(cfg.ProjectID)
	var newTS func() oauth2.TokenSource
	if cfg.TokenSource != nil {
		base := cfg.TokenSource
		newTS = func() oauth2.TokenSource {
			return oauth2.ReuseTokenSource(nil, base)
		}
	} else {
		if len(cfg.ServiceAccountJSON) == 0 {
			return nil, errors.New("pushrelay: fcm service_account_json or token_source is required")
		}
		var meta struct {
			ProjectID string `json:"project_id"`
		}
		if err := json.Unmarshal(cfg.ServiceAccountJSON, &meta); err != nil {
			return nil, fmt.Errorf("pushrelay: parse fcm service account JSON: %w", err)
		}
		if projectID == "" {
			projectID = strings.TrimSpace(meta.ProjectID)
		}
		jwtCfg, err := google.JWTConfigFromJSON(cfg.ServiceAccountJSON, fcmMessagingScope)
		if err != nil {
			return nil, fmt.Errorf("pushrelay: load fcm service account credentials: %w", err)
		}
		// Bind the custom HTTP client (with any custom RootCAs) into the OAuth2
		// token-exchange context so local fake OAuth endpoints validate cleanly.
		oauthCtx := context.WithValue(context.Background(), oauth2.HTTPClient, httpClient)
		newTS = func() oauth2.TokenSource {
			return jwtCfg.TokenSource(oauthCtx)
		}
	}

	if projectID == "" {
		return nil, errors.New("pushrelay: fcm project_id is required")
	}

	return &FCMClient{
		projectID:         projectID,
		endpoint:          endpoint,
		allowedPackageIDs: allowed,
		httpClient:        httpClient,
		newTokenSource:    newTS,
		tokenSource:       newTS(),
	}, nil
}

// fcmSendPayload intentionally omits any "notification" block and intentionally
// omits android.collapse_key (see ADR-0026: FCM collapse_key can silently drop
// or coalesce queued high-priority messages before native code runs).
type fcmSendPayload struct {
	Message fcmMessage `json:"message"`
}

type fcmMessage struct {
	Token   string            `json:"token"`
	Data    map[string]string `json:"data"`
	Android fcmAndroidConfig  `json:"android"`
}

type fcmAndroidConfig struct {
	Priority              string `json:"priority"`
	RestrictedPackageName string `json:"restricted_package_name"`
	TTL                   string `json:"ttl,omitempty"`
}

type fcmErrorEnvelope struct {
	Error struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Status  string `json:"status"`
		Details []struct {
			Type      string `json:"@type"`
			ErrorCode string `json:"errorCode"`
		} `json:"details"`
	} `json:"error"`
}

// Send dispatches a zero-content Android data-only push message to FCM HTTP v1.
func (c *FCMClient) Send(ctx context.Context, msg UpstreamMessage) error {
	if _, ok := c.allowedPackageIDs[msg.AppID]; !ok {
		return fmt.Errorf("%w: %s", ErrAppIDNotAllowed, msg.AppID)
	}
	if strings.TrimSpace(msg.DeviceToken) == "" {
		return errors.New("pushrelay: fcm device_token is required")
	}

	var (
		priority string
		ttlStr   string
		data     map[string]string
	)

	switch msg.Op {
	case wire.OpNotify:
		if !wire.IsValidEventType(msg.EventType) {
			return fmt.Errorf("pushrelay: unsupported fcm event_type %q", msg.EventType)
		}
		if msg.Reference == "" || msg.CollapseID == "" {
			return errors.New("pushrelay: fcm notify requires reference and collapse_id")
		}
		priority = "HIGH"
		ttlStr = fmt.Sprintf("%ds", resolveTTLSeconds(msg))
		data = map[string]string{
			"op":          wire.OpNotify,
			"event_type":  msg.EventType,
			"reference":   msg.Reference,
			"collapse_id": msg.CollapseID,
		}

	case wire.OpDismiss:
		if msg.CollapseID == "" {
			return errors.New("pushrelay: fcm dismiss requires collapse_id")
		}
		priority = "NORMAL"
		data = map[string]string{
			"op":          wire.OpDismiss,
			"collapse_id": msg.CollapseID,
		}

	case wire.OpSweep:
		priority = "NORMAL"
		data = map[string]string{
			"op": wire.OpSweep,
		}

	case wire.OpChallenge:
		if msg.ChallengeNonce == "" || msg.InstanceIDHash == "" {
			return errors.New("pushrelay: fcm challenge requires challenge_nonce and instance_id_hash")
		}
		priority = "NORMAL"
		data = map[string]string{
			"op":               wire.OpChallenge,
			"challenge_nonce":  msg.ChallengeNonce,
			"instance_id_hash": msg.InstanceIDHash,
		}

	default:
		return fmt.Errorf("pushrelay: unsupported fcm op %q", msg.Op)
	}

	payload := fcmSendPayload{
		Message: fcmMessage{
			Token: msg.DeviceToken,
			Data:  data,
			Android: fcmAndroidConfig{
				Priority:              priority,
				RestrictedPackageName: msg.AppID,
				TTL:                   ttlStr,
			},
		},
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("pushrelay: marshal fcm payload: %w", err)
	}

	accessToken, err := c.accessToken()
	if err != nil {
		return formatOAuthError(err)
	}
	if strings.TrimSpace(accessToken) == "" {
		return errors.New("pushrelay: oauth token source returned empty access token")
	}

	sendURL := c.endpoint + "/v1/projects/" + url.PathEscape(c.projectID) + "/messages:send"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sendURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return fmt.Errorf("pushrelay: build fcm request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Content-Type", "application/json; charset=utf-8")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return sanitizeTransportError("fcm", err)
	}
	defer func() { _ = resp.Body.Close() }()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, fcmMaxResponseBytes))
	if resp.StatusCode == http.StatusOK {
		return nil
	}

	var env fcmErrorEnvelope
	_ = json.Unmarshal(respBody, &env)

	var fcmErrorCode string
	for _, d := range env.Error.Details {
		if d.ErrorCode != "" {
			fcmErrorCode = d.ErrorCode
			break
		}
	}
	reason := fcmErrorCode
	if reason == "" {
		reason = strings.TrimSpace(env.Error.Status)
	}

	if resp.StatusCode == http.StatusUnauthorized {
		c.invalidateAccessToken(accessToken)
	}

	if resp.StatusCode == http.StatusNotFound &&
		(fcmErrorCode == "UNREGISTERED" || strings.EqualFold(env.Error.Status, "UNREGISTERED")) {
		return fmt.Errorf("%w: fcm 404 UNREGISTERED", ErrDeviceUnregistered)
	}

	return &UpstreamError{
		Service:    "fcm",
		StatusCode: resp.StatusCode,
		Reason:     reason,
	}
}

func (c *FCMClient) accessToken() (string, error) {
	c.tokenMu.Lock()
	ts := c.tokenSource
	c.tokenMu.Unlock()

	tok, err := ts.Token()
	if err != nil {
		return "", err
	}
	c.tokenMu.Lock()
	c.lastAccessToken = tok.AccessToken
	c.tokenMu.Unlock()
	return tok.AccessToken, nil
}

func (c *FCMClient) invalidateAccessToken(rejectedToken string) {
	c.tokenMu.Lock()
	defer c.tokenMu.Unlock()
	if c.lastAccessToken == rejectedToken {
		c.lastAccessToken = ""
		c.tokenSource = c.newTokenSource()
	}
}

func formatOAuthError(err error) error {
	var retrieveErr *oauth2.RetrieveError
	if errors.As(err, &retrieveErr) {
		status := 0
		if retrieveErr.Response != nil {
			status = retrieveErr.Response.StatusCode
		}
		reason := strings.TrimSpace(retrieveErr.ErrorCode)
		return &UpstreamError{
			Service:    "oauth",
			StatusCode: status,
			Reason:     reason,
		}
	}
	return sanitizeTransportError("oauth", err)
}
