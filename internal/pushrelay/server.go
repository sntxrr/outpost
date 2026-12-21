package pushrelay

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

// TakeoverSpikeEvent is emitted when an Instance exceeds the 24-hour takeover
// threshold (>5 takeovers in 24h by default). It carries zero user/token data.
type TakeoverSpikeEvent struct {
	RelayInstanceID string
	Takeovers24h    int
	Threshold       int
	OccurredAt      time.Time
}

// ServerConfig configures the Push Relay HTTP server.
type ServerConfig struct {
	Store             *Store
	Clock             clock.Clock
	Sender            UpstreamSender
	Logger            *slog.Logger
	Auth              AuthConfig
	EnrollRateLimit   EnrollRateLimitConfig
	PushRateLimit     PushRateLimitConfig
	ChallengeTTL      time.Duration
	TrustProxyHeaders bool
	// TrustedProxyHops is the number of reverse proxies in front of the relay
	// that append to X-Forwarded-For. When TrustProxyHeaders is true and
	// TrustedProxyHops <= 0, it defaults to 1 (selecting the rightmost XFF entry
	// so clients cannot spoof their own rate-limit IP).
	TrustedProxyHops int
	AllowedAppIDs    map[string][]string // optional platform -> allowed app_ids
	Metrics          *Metrics            // optional; defaults to a fresh Metrics instance
	OnTakeoverSpike  func(TakeoverSpikeEvent)
}

// Server implements the strict zero-content /v1/ HTTP API for the Push Relay.
type Server struct {
	store             *Store
	clock             clock.Clock
	sender            UpstreamSender
	logger            *slog.Logger
	metrics           *Metrics
	auth              *RequestAuthenticator
	enrollLimiter     *EnrollRateLimiter
	pushLimiter       *PushRateLimiter
	challengeTTL      time.Duration
	trustProxyHeaders bool
	trustedProxyHops  int
	allowedAppIDs     map[string]map[string]struct{}
	onTakeoverSpike   func(TakeoverSpikeEvent)
	mux               *http.ServeMux
}

// NewServer constructs a Push Relay HTTP server.
func NewServer(cfg ServerConfig) *Server {
	clk := cfg.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	chalTTL := cfg.ChallengeTTL
	if chalTTL <= 0 {
		chalTTL = DefaultChallengeTTL
	}

	var allowed map[string]map[string]struct{}
	if len(cfg.AllowedAppIDs) > 0 {
		allowed = make(map[string]map[string]struct{}, len(cfg.AllowedAppIDs))
		for platform, ids := range cfg.AllowedAppIDs {
			m := make(map[string]struct{}, len(ids))
			for _, id := range ids {
				m[id] = struct{}{}
			}
			allowed[platform] = m
		}
	}

	trustedHops := cfg.TrustedProxyHops
	if cfg.TrustProxyHeaders && trustedHops <= 0 {
		trustedHops = 1
	}

	metrics := cfg.Metrics
	if metrics == nil {
		metrics = NewMetrics(MetricsConfig{
			Store:  cfg.Store,
			Clock:  clk,
			Logger: logger,
		})
	}

	s := &Server{
		store:             cfg.Store,
		clock:             clk,
		sender:            cfg.Sender,
		logger:            logger,
		metrics:           metrics,
		auth:              NewRequestAuthenticator(clk, cfg.Auth),
		enrollLimiter:     NewEnrollRateLimiter(clk, cfg.EnrollRateLimit),
		pushLimiter:       NewPushRateLimiter(clk, cfg.PushRateLimit),
		challengeTTL:      chalTTL,
		trustProxyHeaders: cfg.TrustProxyHeaders || trustedHops > 0,
		trustedProxyHops:  trustedHops,
		allowedAppIDs:     allowed,
		onTakeoverSpike:   cfg.OnTakeoverSpike,
		mux:               http.NewServeMux(),
	}

	s.mux.HandleFunc("/v1/instances/enroll", s.postOnly(s.handleEnroll))
	s.mux.HandleFunc("/v1/instances/heartbeat", s.postOnly(s.handleHeartbeat))
	s.mux.HandleFunc("/v1/devices/register", s.postOnly(s.handleRegister))
	s.mux.HandleFunc("/v1/devices/verify", s.postOnly(s.handleVerify))
	s.mux.HandleFunc("/v1/devices/unregister", s.postOnly(s.handleUnregister))
	s.mux.HandleFunc("/v1/push/send", s.postOnly(s.handleSend))
	s.mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusNotFound, "not_found", "endpoint not found")
	})

	return s
}

// ServeHTTP dispatches incoming HTTP requests to the /v1/ relay endpoints.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

// Metrics returns the content-free Prometheus metrics and spike-alert collector.
func (s *Server) Metrics() *Metrics {
	return s.metrics
}

func (s *Server) postOnly(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only POST is supported")
			return
		}
		next(w, r)
	}
}

func (s *Server) handleEnroll(w http.ResponseWriter, r *http.Request) {
	// In-memory-only IP/subnet rate limit. Client IPs are never logged or persisted.
	if err := s.enrollLimiter.Allow(s.clientRemoteAddr(r)); err != nil {
		var rlErr *RateLimitError
		if errors.As(err, &rlErr) {
			s.metrics.RecordRateLimited(rlErr.Scope)
			writeRateLimited(w, rlErr)
			return
		}
		s.metrics.RecordRateLimited("enroll_ip")
		writeError(w, http.StatusTooManyRequests, wire.ErrCodeRateLimited, "rate limit exceeded")
		return
	}

	if _, err := s.auth.ValidateHeaders(r.Header); err != nil {
		writeError(w, http.StatusUnauthorized, wire.ErrCodeUnauthorized, "invalid signing headers")
		return
	}

	rawBody, err := readBoundedBody(r.Body, wire.MaxRequestBodyBytes)
	if err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return
	}

	var req wire.EnrollRequest
	if err := wire.DecodeStrictJSONBytes(rawBody, &req); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}
	if err := req.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return
	}

	pubKey, err := wire.DecodeEd25519PublicKey(req.PublicKeyEd25519)
	if err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid public_key_ed25519")
		return
	}
	if err := s.auth.VerifySignedRequest(pubKey, r.Method, r.URL.Path, r.Header, rawBody); err != nil {
		writeError(w, http.StatusUnauthorized, wire.ErrCodeUnauthorized, "proof-of-possession signature verification failed")
		return
	}

	inst, err := s.store.EnrollInstance(r.Context(), req.PublicKeyEd25519, req.OutpostVersion, req.AdminContactEmail)
	if err != nil {
		if errors.Is(err, ErrInstanceRevoked) {
			writeError(w, http.StatusForbidden, wire.ErrCodeInstanceRevoked, "instance key has been revoked")
			return
		}
		s.logger.Error("enroll instance failed", "error_code", wire.ErrCodeInternalError)
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to enroll instance")
		return
	}

	s.logger.Info("instance enrolled",
		"relay_instance_id", inst.RelayInstanceID,
		"outpost_version", inst.OutpostVersion,
	)
	writeJSON(w, http.StatusCreated, wire.EnrollResponse{
		RelayInstanceID: inst.RelayInstanceID,
	})
}

func (s *Server) handleHeartbeat(w http.ResponseWriter, r *http.Request) {
	inst, rawBody, ok := s.authenticateInstance(w, r)
	if !ok {
		return
	}

	var req wire.HeartbeatRequest
	if err := wire.DecodeStrictJSONBytes(rawBody, &req); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}
	if err := req.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return
	}
	if req.RelayInstanceID != inst.RelayInstanceID {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "relay_instance_id does not match header")
		return
	}

	if err := s.store.UpdateHeartbeat(r.Context(), inst.RelayInstanceID, req.OutpostVersion); err != nil {
		if errors.Is(err, ErrInstanceNotFound) {
			writeError(w, http.StatusNotFound, wire.ErrCodeInstanceNotFound, "instance not found")
			return
		}
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to update heartbeat")
		return
	}

	notices, err := s.store.ListActiveNotices(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to load notices")
		return
	}
	if notices == nil {
		notices = []wire.OperatorNotice{}
	}

	writeJSON(w, http.StatusOK, wire.HeartbeatResponse{
		OK:      true,
		Notices: notices,
	})
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	inst, rawBody, ok := s.authenticateInstance(w, r)
	if !ok {
		return
	}

	var req wire.RegisterDeviceRequest
	if err := wire.DecodeStrictJSONBytes(rawBody, &req); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}
	if err := req.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return
	}
	if req.RelayInstanceID != inst.RelayInstanceID {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "relay_instance_id does not match header")
		return
	}
	if !s.isAppIDAllowed(req.Platform, req.AppID) {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "app_id is not allowed for platform")
		return
	}

	tokenHash := wire.SHA256Hex(req.DeviceToken)
	devPub, err := wire.ParseES256PublicKey(req.DevicePublicKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid device_public_key")
		return
	}
	canonicalPub, err := wire.EncodeES256PublicKey(devPub)
	if err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid device_public_key")
		return
	}

	regPayload := wire.DeviceRegisterSigningPayload(req.Platform, tokenHash, req.AppID, req.KeyCounter)
	if !wire.VerifyES256(devPub, regPayload, req.DeviceSignature) {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid device_signature")
		return
	}

	apnsEnv := wire.NormalizeAPNsEnv(req.Platform, req.APNsEnvironment)
	regRes, err := s.store.BeginDeviceRegistration(r.Context(), DeviceRegistrationParams{
		RelayInstanceID:    inst.RelayInstanceID,
		Platform:           req.Platform,
		TokenHash:          tokenHash,
		AppID:              req.AppID,
		APNsEnvironment:    apnsEnv,
		DevicePublicKeyAlg: req.DevicePublicKeyAlg,
		DevicePublicKey:    canonicalPub,
		KeyCounter:         req.KeyCounter,
		ChallengeTTL:       s.challengeTTL,
	})
	if err != nil {
		if errors.Is(err, ErrStaleKeyCounter) {
			writeError(w, http.StatusConflict, wire.ErrCodeStaleKeyCounter, "key_counter must strictly increase")
			return
		}
		var rlErr *RateLimitError
		if errors.As(err, &rlErr) {
			s.metrics.RecordRateLimited(rlErr.Scope)
			s.metrics.RecordTakeover("rate_limited")
			s.logger.Warn("takeover rate limit exceeded",
				"relay_instance_id", inst.RelayInstanceID,
				"platform", req.Platform,
				"scope", rlErr.Scope,
			)
			writeRateLimited(w, rlErr)
			return
		}
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to register device")
		return
	}

	instanceIDHash := wire.SHA256Hex(inst.RelayInstanceID)

	if regRes.Status == wire.DeviceStatusPendingChallenge {
		// Rate-limit silent challenge pushes through the same per-device and
		// per-Instance limiter so registration cannot be abused for unlimited
		// silent push spam to arbitrary tokens.
		if err := s.pushLimiter.Allow(inst.RelayInstanceID, tokenHash); err != nil {
			_ = s.store.CancelPendingChallenge(r.Context(), inst.RelayInstanceID, tokenHash, regRes.TakeoverEventID)
			_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 0, 1)
			var rlErr *RateLimitError
			if errors.As(err, &rlErr) {
				s.metrics.RecordRateLimited(rlErr.Scope)
				writeRateLimited(w, rlErr)
				return
			}
			s.metrics.RecordRateLimited("push")
			writeError(w, http.StatusTooManyRequests, wire.ErrCodeRateLimited, "rate limit exceeded")
			return
		}

		if s.sender == nil {
			_ = s.store.CancelPendingChallenge(r.Context(), inst.RelayInstanceID, tokenHash, regRes.TakeoverEventID)
			s.metrics.RecordUpstreamError(req.Platform, ErrUpstreamNotConfigured)
			writeError(w, http.StatusServiceUnavailable, wire.ErrCodeUpstreamError, "upstream push sender unavailable")
			return
		}

		sendErr := s.sender.Send(r.Context(), UpstreamMessage{
			Op:              wire.OpChallenge,
			Platform:        req.Platform,
			DeviceToken:     req.DeviceToken,
			AppID:           req.AppID,
			APNsEnvironment: apnsEnv,
			ChallengeNonce:  regRes.ChallengeNonce,
			InstanceIDHash:  instanceIDHash,
		})
		if sendErr != nil {
			// On register, only cancel the caller's own pending challenge (and
			// roll back any recorded takeover event). Never delete another
			// Instance's verified active binding on an unverified caller's
			// challenge failure (e.g., mismatched apns_environment).
			_ = s.store.CancelPendingChallenge(r.Context(), inst.RelayInstanceID, tokenHash, regRes.TakeoverEventID)
			s.metrics.RecordUpstreamError(req.Platform, sendErr)
			if errors.Is(sendErr, ErrDeviceUnregistered) {
				writeError(w, http.StatusGone, wire.ErrCodeDeviceUnregistered, "device token unregistered upstream")
				return
			}
			if errors.Is(sendErr, ErrAppIDNotAllowed) {
				writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "app_id is not allowed")
				return
			}
			writeError(w, http.StatusBadGateway, wire.ErrCodeUpstreamError, "failed to dispatch ownership challenge")
			return
		}

		if regRes.IsTakeover {
			s.metrics.RecordTakeover("attempted")
			s.logger.Info("device takeover challenge issued",
				"relay_instance_id", inst.RelayInstanceID,
				"platform", req.Platform,
				"takeovers_24h", regRes.TakeoverCount24h,
			)
			if regRes.TakeoverCount24h > s.store.TakeoverSpikeThreshold() {
				s.metrics.RecordTakeoverSpike(inst.RelayInstanceID, regRes.TakeoverCount24h, s.store.TakeoverSpikeThreshold())
				if s.onTakeoverSpike != nil {
					s.onTakeoverSpike(TakeoverSpikeEvent{
						RelayInstanceID: inst.RelayInstanceID,
						Takeovers24h:    regRes.TakeoverCount24h,
						Threshold:       s.store.TakeoverSpikeThreshold(),
						OccurredAt:      s.clock.Now().UTC(),
					})
				}
			}
		}
	}

	writeJSON(w, http.StatusOK, wire.RegisterDeviceResponse{
		Status:         regRes.Status,
		InstanceIDHash: instanceIDHash,
	})
}

func (s *Server) handleVerify(w http.ResponseWriter, r *http.Request) {
	inst, rawBody, ok := s.authenticateInstance(w, r)
	if !ok {
		return
	}

	var req wire.VerifyDeviceRequest
	if err := wire.DecodeStrictJSONBytes(rawBody, &req); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}
	if err := req.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return
	}
	if req.RelayInstanceID != inst.RelayInstanceID {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "relay_instance_id does not match header")
		return
	}

	devPub, err := wire.ParseES256PublicKey(req.DevicePublicKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid device_public_key")
		return
	}
	canonicalPub, err := wire.EncodeES256PublicKey(devPub)
	if err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid device_public_key")
		return
	}

	tokenHash := wire.SHA256Hex(req.DeviceToken)
	instanceIDHash := wire.SHA256Hex(inst.RelayInstanceID)
	chalPayload := wire.DeviceChallengeSigningPayload(req.ChallengeNonce, tokenHash, instanceIDHash)
	if !wire.VerifyES256(devPub, chalPayload, req.DeviceSignature) {
		writeError(w, http.StatusForbidden, wire.ErrCodeChallengeInvalid, "invalid challenge signature")
		return
	}

	verifyRes, err := s.store.VerifyDeviceChallengeWithResult(
		r.Context(),
		inst.RelayInstanceID,
		req.Platform,
		tokenHash,
		req.DevicePublicKeyAlg,
		canonicalPub,
		req.ChallengeNonce,
	)
	if err != nil {
		if errors.Is(err, ErrChallengeInvalid) {
			writeError(w, http.StatusForbidden, wire.ErrCodeChallengeInvalid, "invalid or expired challenge")
			return
		}
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to verify device challenge")
		return
	}
	if verifyRes.WasTakeover {
		s.metrics.RecordTakeover("completed")
	}

	writeJSON(w, http.StatusOK, wire.VerifyDeviceResponse{
		Status: wire.DeviceStatusActive,
	})
}

func (s *Server) handleUnregister(w http.ResponseWriter, r *http.Request) {
	inst, rawBody, ok := s.authenticateInstance(w, r)
	if !ok {
		return
	}

	var req wire.UnregisterDeviceRequest
	if err := wire.DecodeStrictJSONBytes(rawBody, &req); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}
	if err := req.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return
	}
	if req.RelayInstanceID != inst.RelayInstanceID {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "relay_instance_id does not match header")
		return
	}

	if err := s.store.UnregisterDevice(r.Context(), inst.RelayInstanceID, req.Platform, req.TokenHash); err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to unregister device")
		return
	}

	writeJSON(w, http.StatusOK, wire.UnregisterDeviceResponse{OK: true})
}

func (s *Server) handleSend(w http.ResponseWriter, r *http.Request) {
	inst, rawBody, ok := s.authenticateInstance(w, r)
	if !ok {
		return
	}

	var req wire.SendPushRequest
	if err := wire.DecodeStrictJSONBytes(rawBody, &req); err != nil {
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
		s.metrics.RecordPushRejected(inst.RelayInstanceID, "unknown", wire.ErrCodeBadRequest, true)
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}
	if err := req.Validate(); err != nil {
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
		s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, wire.ErrCodeBadRequest, true)
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return
	}
	if req.RelayInstanceID != inst.RelayInstanceID {
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
		s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, wire.ErrCodeBadRequest, true)
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "relay_instance_id does not match header")
		return
	}
	if !s.isAppIDAllowed(req.Platform, req.AppID) {
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
		s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, "app_id_not_allowed", true)
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "app_id is not allowed for platform")
		return
	}

	tokenHash := wire.SHA256Hex(req.DeviceToken)
	state, binding, err := s.store.LookupDeviceForSend(r.Context(), inst.RelayInstanceID, req.Platform, tokenHash)
	if err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to look up device binding")
		return
	}
	switch state {
	case SendTargetRebound:
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
		s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, wire.ErrCodeDeviceRebound, false)
		writeError(w, http.StatusGone, wire.ErrCodeDeviceRebound, "device token was rebound to another instance")
		return
	case SendTargetNotRegistered:
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
		s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, wire.ErrCodeDeviceNotRegistered, false)
		writeError(w, http.StatusGone, wire.ErrCodeDeviceNotRegistered, "device token is not registered for this instance")
		return
	}

	if binding.AppID != req.AppID {
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
		s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, wire.ErrCodeBadRequest, true)
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "app_id does not match registered device")
		return
	}

	apnsEnv := binding.APNsEnvironment
	if req.Platform == wire.PlatformIOS && req.APNsEnvironment != "" {
		if req.APNsEnvironment != binding.APNsEnvironment {
			_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
			s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, wire.ErrCodeBadRequest, true)
			writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "apns_environment does not match registered device")
			return
		}
		apnsEnv = req.APNsEnvironment
	}

	if err := s.pushLimiter.Allow(inst.RelayInstanceID, tokenHash); err != nil {
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 0, 1)
		var rlErr *RateLimitError
		if errors.As(err, &rlErr) {
			s.metrics.RecordRateLimited(rlErr.Scope)
			writeRateLimited(w, rlErr)
			return
		}
		s.metrics.RecordRateLimited("push")
		writeError(w, http.StatusTooManyRequests, wire.ErrCodeRateLimited, "rate limit exceeded")
		return
	}

	if s.sender == nil {
		s.metrics.RecordUpstreamError(req.Platform, ErrUpstreamNotConfigured)
		s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, wire.ErrCodeUpstreamError, true)
		writeError(w, http.StatusServiceUnavailable, wire.ErrCodeUpstreamError, "upstream push sender unavailable")
		return
	}

	sendErr := s.sender.Send(r.Context(), UpstreamMessage{
		Op:              req.Op,
		Platform:        req.Platform,
		DeviceToken:     req.DeviceToken,
		AppID:           req.AppID,
		APNsEnvironment: apnsEnv,
		EventType:       req.EventType,
		Reference:       req.Reference,
		CollapseID:      req.CollapseID,
		Badge:           req.Badge,
		TTLSeconds:      req.TTLSeconds,
	})
	if sendErr != nil {
		s.metrics.RecordUpstreamError(req.Platform, sendErr)
		if errors.Is(sendErr, ErrDeviceUnregistered) {
			_ = s.store.DeleteDeadDevice(r.Context(), inst.RelayInstanceID, tokenHash)
			s.metrics.RecordDeadToken(req.Platform)
			writeError(w, http.StatusGone, wire.ErrCodeDeviceUnregistered, "device token unregistered upstream")
			return
		}
		_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 0, 1, 0)
		if errors.Is(sendErr, ErrAppIDNotAllowed) {
			s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, "app_id_not_allowed", true)
			writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "app_id is not allowed")
			return
		}
		s.metrics.RecordPushRejected(inst.RelayInstanceID, req.Platform, wire.ErrCodeUpstreamError, true)
		var upErr *UpstreamError
		if errors.As(sendErr, &upErr) {
			s.logger.Warn("upstream push dispatch failed",
				"relay_instance_id", inst.RelayInstanceID,
				"platform", req.Platform,
				"op", req.Op,
				"upstream_service", upErr.Service,
				"upstream_status", upErr.StatusCode,
				"upstream_reason", upErr.Reason,
			)
		} else {
			s.logger.Warn("upstream push dispatch failed",
				"relay_instance_id", inst.RelayInstanceID,
				"platform", req.Platform,
				"op", req.Op,
			)
		}
		writeError(w, http.StatusBadGateway, wire.ErrCodeUpstreamError, "upstream push delivery failed")
		return
	}

	_ = s.store.TouchDeviceActivity(r.Context(), inst.RelayInstanceID, tokenHash)
	_ = s.store.RecordPushOutcome(r.Context(), inst.RelayInstanceID, 1, 0, 0)
	s.metrics.RecordPushSent(inst.RelayInstanceID, req.Platform, req.Op)
	writeJSON(w, http.StatusOK, wire.SendPushResponse{OK: true})
}

func (s *Server) authenticateInstance(w http.ResponseWriter, r *http.Request) (*InstanceRecord, []byte, bool) {
	instanceID := strings.TrimSpace(r.Header.Get(wire.HeaderInstance))
	if instanceID == "" {
		writeError(w, http.StatusUnauthorized, wire.ErrCodeUnauthorized, "missing instance header")
		return nil, nil, false
	}
	if _, err := s.auth.ValidateHeaders(r.Header); err != nil {
		writeError(w, http.StatusUnauthorized, wire.ErrCodeUnauthorized, "invalid signing headers")
		return nil, nil, false
	}

	rawBody, err := readBoundedBody(r.Body, wire.MaxRequestBodyBytes)
	if err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return nil, nil, false
	}

	inst, err := s.store.GetInstance(r.Context(), instanceID)
	if err != nil {
		if errors.Is(err, ErrInstanceNotFound) {
			writeError(w, http.StatusNotFound, wire.ErrCodeInstanceNotFound, "instance not found")
			return nil, nil, false
		}
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to load instance")
		return nil, nil, false
	}

	pubKey, err := wire.DecodeEd25519PublicKey(inst.PublicKeyEd25519)
	if err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "stored instance key invalid")
		return nil, nil, false
	}

	if err := s.auth.VerifySignedRequest(pubKey, r.Method, r.URL.Path, r.Header, rawBody); err != nil {
		writeError(w, http.StatusUnauthorized, wire.ErrCodeUnauthorized, "signature verification failed")
		return nil, nil, false
	}

	if inst.IsRevoked() {
		writeError(w, http.StatusForbidden, wire.ErrCodeInstanceRevoked, "instance has been revoked")
		return nil, nil, false
	}

	return inst, rawBody, true
}

func (s *Server) isAppIDAllowed(platform, appID string) bool {
	if len(s.allowedAppIDs) == 0 {
		return true
	}
	m, ok := s.allowedAppIDs[platform]
	if !ok {
		return false
	}
	_, allowed := m[appID]
	return allowed
}

func (s *Server) clientRemoteAddr(r *http.Request) string {
	if s.trustProxyHeaders && s.trustedProxyHops > 0 {
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			rawParts := strings.Split(xff, ",")
			parts := make([]string, 0, len(rawParts))
			for _, p := range rawParts {
				if trimmed := strings.TrimSpace(p); trimmed != "" {
					parts = append(parts, trimmed)
				}
			}
			if len(parts) > 0 {
				idx := len(parts) - s.trustedProxyHops
				if idx < 0 {
					idx = 0
				}
				return parts[idx]
			}
		}
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
			return xri
		}
	}
	return r.RemoteAddr
}

func readBoundedBody(body io.Reader, maxBytes int64) ([]byte, error) {
	if body == nil {
		return nil, errors.New("empty request body")
	}
	raw, err := io.ReadAll(io.LimitReader(body, maxBytes+1))
	if err != nil {
		return nil, errors.New("failed to read request body")
	}
	if int64(len(raw)) > maxBytes {
		return nil, errors.New("request body too large")
	}
	return raw, nil
}

func writeRateLimited(w http.ResponseWriter, rlErr *RateLimitError) {
	w.Header().Set("Retry-After", strconv.Itoa(rlErr.RetryAfterSeconds()))
	writeError(w, http.StatusTooManyRequests, wire.ErrCodeRateLimited, "rate limit exceeded")
}

func writeError(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, wire.ErrorResponse{
		Error:   code,
		Message: msg,
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
