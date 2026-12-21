package pushrelay

import (
	"crypto/subtle"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	maxAdminBodyBytes = 16 * 1024
)

// AdminConfig configures the optional localhost/bearer-protected operator HTTP API.
type AdminConfig struct {
	Store          *Store
	Metrics        *Metrics
	Clock          clock.Clock
	Logger         *slog.Logger
	BearerToken    string
	DeviceMaxAge   time.Duration
	InstanceMaxAge time.Duration
}

// AdminHandler serves content-free operator endpoints (revocation, capped
// plain-text notices, diagnostics, manual prune, and Prometheus /metrics).
// When BearerToken is set, every request must present Authorization: Bearer <token>.
// When BearerToken is empty, only loopback clients are permitted.
type AdminHandler struct {
	store          *Store
	metrics        *Metrics
	clock          clock.Clock
	logger         *slog.Logger
	bearerToken    string
	deviceMaxAge   time.Duration
	instanceMaxAge time.Duration
	mux            *http.ServeMux
}

// NewAdminHandler creates an authenticated Push Relay operator HTTP handler.
func NewAdminHandler(cfg AdminConfig) (*AdminHandler, error) {
	if cfg.Store == nil {
		return nil, errors.New("pushrelay: admin handler store is required")
	}
	clk := cfg.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	metrics := cfg.Metrics
	if metrics == nil {
		metrics = NewMetrics(MetricsConfig{
			Store:  cfg.Store,
			Clock:  clk,
			Logger: logger,
		})
	}
	devMax := cfg.DeviceMaxAge
	if devMax <= 0 {
		devMax = DefaultDeviceMaxAge
	}
	instMax := cfg.InstanceMaxAge
	if instMax <= 0 {
		instMax = DefaultInstanceMaxAge
	}

	h := &AdminHandler{
		store:          cfg.Store,
		metrics:        metrics,
		clock:          clk,
		logger:         logger,
		bearerToken:    strings.TrimSpace(cfg.BearerToken),
		deviceMaxAge:   devMax,
		instanceMaxAge: instMax,
		mux:            http.NewServeMux(),
	}

	h.mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, r *http.Request) {
		h.metrics.Handler().ServeHTTP(w, r)
	})
	h.mux.HandleFunc("GET /healthz", h.handleHealth)
	h.mux.HandleFunc("HEAD /healthz", h.handleHealth)
	h.mux.HandleFunc("GET /readyz", h.handleHealth)
	h.mux.HandleFunc("HEAD /readyz", h.handleHealth)

	h.mux.HandleFunc("GET /admin/v1/diagnostics", h.handleDiagnostics)
	h.mux.HandleFunc("GET /admin/v1/instances", h.handleListInstances)
	h.mux.HandleFunc("POST /admin/v1/instances/{id}/revoke", h.handleRevokeInstance)
	h.mux.HandleFunc("POST /admin/v1/instances/{id}/unrevoke", h.handleUnrevokeInstance)
	h.mux.HandleFunc("GET /admin/v1/notices", h.handleListNotices)
	h.mux.HandleFunc("POST /admin/v1/notices", h.handlePublishNotice)
	h.mux.HandleFunc("DELETE /admin/v1/notices/{id}", h.handleRetireNotice)
	h.mux.HandleFunc("POST /admin/v1/notices/{id}/retire", h.handleRetireNotice)
	h.mux.HandleFunc("POST /admin/v1/prune", h.handlePrune)

	return h, nil
}

// ServeHTTP enforces localhost/bearer authentication before dispatching admin routes.
func (h *AdminHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.bearerToken != "" {
		const prefix = "Bearer "
		auth := r.Header.Get("Authorization")
		if !strings.HasPrefix(auth, prefix) {
			w.Header().Set("WWW-Authenticate", `Bearer realm="outpost-push-relay-admin"`)
			writeError(w, http.StatusUnauthorized, wire.ErrCodeUnauthorized, "missing bearer token")
			return
		}
		got := auth[len(prefix):]
		if subtle.ConstantTimeCompare([]byte(got), []byte(h.bearerToken)) != 1 {
			w.Header().Set("WWW-Authenticate", `Bearer realm="outpost-push-relay-admin"`)
			writeError(w, http.StatusUnauthorized, wire.ErrCodeUnauthorized, "invalid bearer token")
			return
		}
	} else {
		addr, ok := parseClientAddr(r.RemoteAddr)
		if !ok || !addr.IsLoopback() {
			writeError(w, http.StatusForbidden, "forbidden", "admin endpoint requires loopback access or a configured bearer token")
			return
		}
	}

	h.mux.ServeHTTP(w, r)
}

func (h *AdminHandler) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte(`{"status":"ok"}` + "\n"))
	}
}

func (h *AdminHandler) handleDiagnostics(w http.ResponseWriter, r *http.Request) {
	snap, err := h.metrics.Diagnostics(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to load diagnostics")
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (h *AdminHandler) handleListInstances(w http.ResponseWriter, r *http.Request) {
	snap, err := h.store.Diagnostics(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to list instances")
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Instances []InstanceDiagnostic `json:"instances"`
	}{
		Instances: snap.Instances,
	})
}

type adminRevokeRequest struct {
	Reason string `json:"reason,omitempty"`
}

func (h *AdminHandler) handleRevokeInstance(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "missing relay_instance_id")
		return
	}
	var req adminRevokeRequest
	if err := decodeOptionalStrictAdminJSON(r.Body, &req); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}
	if err := h.store.RevokeInstance(r.Context(), id, req.Reason); err != nil {
		if errors.Is(err, ErrInvalidRevokeReason) {
			writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
			return
		}
		if errors.Is(err, ErrInstanceNotFound) {
			writeError(w, http.StatusNotFound, wire.ErrCodeInstanceNotFound, "instance not found")
			return
		}
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to revoke instance")
		return
	}

	inst, err := h.store.GetInstance(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to load revoked instance")
		return
	}
	h.logger.Info("instance revoked by operator", "relay_instance_id", id)
	writeJSON(w, http.StatusOK, struct {
		RelayInstanceID string     `json:"relay_instance_id"`
		Revoked         bool       `json:"revoked"`
		RevokedAt       *time.Time `json:"revoked_at,omitempty"`
		RevokedReason   string     `json:"revoked_reason,omitempty"`
	}{
		RelayInstanceID: inst.RelayInstanceID,
		Revoked:         inst.IsRevoked(),
		RevokedAt:       inst.RevokedAt,
		RevokedReason:   inst.RevokedReason,
	})
}

func (h *AdminHandler) handleUnrevokeInstance(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "missing relay_instance_id")
		return
	}
	var empty struct{}
	if err := decodeOptionalStrictAdminJSON(r.Body, &empty); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}

	if err := h.store.UnrevokeInstance(r.Context(), id); err != nil {
		if errors.Is(err, ErrInstanceNotFound) {
			writeError(w, http.StatusNotFound, wire.ErrCodeInstanceNotFound, "instance not found")
			return
		}
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to unrevoke instance")
		return
	}

	h.logger.Info("instance unrevoked by operator", "relay_instance_id", id)
	writeJSON(w, http.StatusOK, struct {
		RelayInstanceID string `json:"relay_instance_id"`
		Revoked         bool   `json:"revoked"`
	}{
		RelayInstanceID: id,
		Revoked:         false,
	})
}

func (h *AdminHandler) handleListNotices(w http.ResponseWriter, r *http.Request) {
	includeRetired := r.URL.Query().Get("all") == "true" || r.URL.Query().Get("all") == "1"
	notices, err := h.store.ListNotices(r.Context(), includeRetired)
	if err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to list notices")
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Notices []NoticeRecord `json:"notices"`
	}{
		Notices: notices,
	})
}

type adminPublishNoticeRequest struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

func (h *AdminHandler) handlePublishNotice(w http.ResponseWriter, r *http.Request) {
	rawBody, err := readBoundedBody(r.Body, maxAdminBodyBytes)
	if err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
		return
	}
	var req adminPublishNoticeRequest
	if err := wire.DecodeStrictJSONBytes(rawBody, &req); err != nil {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "invalid request body")
		return
	}
	pubRes, err := h.store.PublishNoticeWithResult(r.Context(), req.ID, req.Text)
	if err != nil {
		if errors.Is(err, ErrInvalidNotice) {
			writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to publish notice")
		return
	}

	h.logger.Info("operator notice published",
		"notice_id", pubRes.Notice.ID,
		"retired_count", len(pubRes.RetiredIDs),
	)
	writeJSON(w, http.StatusCreated, struct {
		ID          string   `json:"id"`
		Text        string   `json:"text"`
		PublishedAt string   `json:"published_at"`
		Active      bool     `json:"active"`
		RetiredIDs  []string `json:"retired_ids,omitempty"`
	}{
		ID:          pubRes.Notice.ID,
		Text:        pubRes.Notice.Text,
		PublishedAt: pubRes.Notice.PublishedAt,
		Active:      pubRes.Notice.Active,
		RetiredIDs:  pubRes.RetiredIDs,
	})
}

func (h *AdminHandler) handleRetireNotice(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, wire.ErrCodeBadRequest, "missing notice id")
		return
	}
	if err := h.store.RetireNotice(r.Context(), id); err != nil {
		if errors.Is(err, ErrNoticeNotFound) {
			writeError(w, http.StatusNotFound, "notice_not_found", "operator notice not found")
			return
		}
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "failed to retire notice")
		return
	}
	h.logger.Info("operator notice retired", "notice_id", id)
	writeJSON(w, http.StatusOK, struct {
		ID     string `json:"id"`
		Active bool   `json:"active"`
	}{
		ID:     id,
		Active: false,
	})
}

func (h *AdminHandler) handlePrune(w http.ResponseWriter, r *http.Request) {
	res, err := h.store.Prune(r.Context(), h.deviceMaxAge, h.instanceMaxAge)
	h.metrics.RecordPrune(res, err)
	if err != nil {
		writeError(w, http.StatusInternalServerError, wire.ErrCodeInternalError, "prune failed")
		return
	}
	writeJSON(w, http.StatusOK, struct {
		DevicesPruned    int64 `json:"devices_pruned"`
		InstancesPruned  int64 `json:"instances_pruned"`
		ChallengesPruned int64 `json:"challenges_pruned"`
	}{
		DevicesPruned:    res.DevicesPruned,
		InstancesPruned:  res.InstancesPruned,
		ChallengesPruned: res.ChallengesPruned,
	})
}

func decodeOptionalStrictAdminJSON(body io.Reader, dst any) error {
	if body == nil {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(body, maxAdminBodyBytes+1))
	if err != nil {
		return err
	}
	if int64(len(raw)) > maxAdminBodyBytes {
		return errors.New("request body too large")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	return wire.DecodeStrictJSONBytes(raw, dst)
}
