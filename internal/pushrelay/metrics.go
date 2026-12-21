package pushrelay

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	// DefaultErrorRateWindow is the sliding window used to evaluate high error rate alerts.
	DefaultErrorRateWindow = 5 * time.Minute
	// DefaultErrorRateThreshold is the fraction of failed dispatches (0..1) that
	// triggers a high_error_rate spike alert once ErrorRateMinSamples is reached.
	DefaultErrorRateThreshold = 0.25
	// DefaultErrorRateMinSamples is the minimum dispatch sample count inside the
	// window before a high_error_rate alert can fire.
	DefaultErrorRateMinSamples = 20

	// DefaultVolumeWindow is the sliding window used to evaluate volume spike alerts.
	DefaultVolumeWindow = time.Minute
	// DefaultVolumeInstanceThreshold is the per-Instance push count in VolumeWindow
	// above which a volume_spike alert fires.
	DefaultVolumeInstanceThreshold = 200
	// DefaultVolumeGlobalThreshold is the relay-wide push count in VolumeWindow
	// above which a volume_spike alert fires.
	DefaultVolumeGlobalThreshold = 1000

	// DefaultAlertCooldown suppresses duplicate alerts for the same (kind, scope)
	// within the cooldown window.
	DefaultAlertCooldown = 5 * time.Minute

	maxRecentAlerts      = 50
	metricsSweepInterval = 5 * time.Minute
	maxLabelReasonLen    = 64
)

// SpikeAlertKind identifies a structured Push Relay anomaly alert.
type SpikeAlertKind string

const (
	SpikeAlertHighErrorRate SpikeAlertKind = "high_error_rate"
	SpikeAlertVolumeSpike   SpikeAlertKind = "volume_spike"
	SpikeAlertTakeoverSpike SpikeAlertKind = "takeover_spike"
)

// SpikeAlert is a content-free structured alert emitted on high error rate,
// volume spikes, or >5 takeovers in 24h from one Instance.
type SpikeAlert struct {
	Kind            SpikeAlertKind `json:"kind"`
	RelayInstanceID string         `json:"relay_instance_id,omitempty"`
	WindowSeconds   int            `json:"window_seconds"`
	Observed        float64        `json:"observed"`
	Threshold       float64        `json:"threshold"`
	SampleCount     int            `json:"sample_count,omitempty"`
	OccurredAt      time.Time      `json:"occurred_at"`
}

// SpikeAlertConfig configures sliding-window anomaly detection thresholds.
type SpikeAlertConfig struct {
	ErrorRateWindow         time.Duration
	ErrorRateThreshold      float64
	ErrorRateMinSamples     int
	VolumeWindow            time.Duration
	VolumeInstanceThreshold int
	VolumeGlobalThreshold   int
	Takeover24hThreshold    int
	AlertCooldown           time.Duration
}

// MetricsConfig configures Push Relay Prometheus metrics, diagnostics, and spike alerts.
type MetricsConfig struct {
	Store        *Store
	Clock        clock.Clock
	Logger       *slog.Logger
	SpikeAlerts  SpikeAlertConfig
	OnSpikeAlert func(SpikeAlert)
}

// DiagnosticsSnapshot combines persisted Store diagnostics with live
// process-lifetime upstream error counts and recent spike alerts.
type DiagnosticsSnapshot struct {
	GeneratedAt      time.Time            `json:"generated_at"`
	ActiveInstances  int                  `json:"active_instances"`
	RevokedInstances int                  `json:"revoked_instances"`
	ActiveDevices    map[string]int       `json:"active_devices"`
	ActiveNotices    int                  `json:"active_notices"`
	Totals           AggregateCounters    `json:"totals"`
	UpstreamErrors   map[string]int64     `json:"upstream_errors"`
	RecentAlerts     []SpikeAlert         `json:"recent_alerts"`
	Instances        []InstanceDiagnostic `json:"instances"`
}

type dispatchOutcome struct {
	at      time.Time
	isError bool
}

type alertKey struct {
	kind       SpikeAlertKind
	instanceID string
}

// Metrics collects content-free Push Relay Prometheus metrics, serves
// diagnostics, and emits structured spike alerts using an injectable clock.
type Metrics struct {
	store        *Store
	clock        clock.Clock
	logger       *slog.Logger
	cfg          SpikeAlertConfig
	onSpikeAlert func(SpikeAlert)

	registry *prometheus.Registry

	pushesSent        *prometheus.CounterVec
	pushesRejected    *prometheus.CounterVec
	pushesRateLimited *prometheus.CounterVec
	takeovers         *prometheus.CounterVec
	upstreamErrors    *prometheus.CounterVec
	deadTokensRemoved *prometheus.CounterVec
	spikeAlerts       *prometheus.CounterVec
	pruneRuns         *prometheus.CounterVec
	prunedItems       *prometheus.CounterVec

	mu                 sync.Mutex
	globalOutcomes     []dispatchOutcome
	instanceOutcomes   map[string][]dispatchOutcome
	globalVolume       []time.Time
	instanceVolume     map[string][]time.Time
	lastAlertAt        map[alertKey]time.Time
	recentAlerts       []SpikeAlert
	upstreamErrorCount map[string]int64
	lastSweep          time.Time
}

// NewMetrics builds a Metrics collector with a pedantic Prometheus registry.
func NewMetrics(cfg MetricsConfig) *Metrics {
	clk := cfg.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	sc := cfg.SpikeAlerts
	if sc.ErrorRateWindow <= 0 {
		sc.ErrorRateWindow = DefaultErrorRateWindow
	}
	if sc.ErrorRateThreshold <= 0 {
		sc.ErrorRateThreshold = DefaultErrorRateThreshold
	}
	if sc.ErrorRateMinSamples <= 0 {
		sc.ErrorRateMinSamples = DefaultErrorRateMinSamples
	}
	if sc.VolumeWindow <= 0 {
		sc.VolumeWindow = DefaultVolumeWindow
	}
	if sc.VolumeInstanceThreshold <= 0 {
		sc.VolumeInstanceThreshold = DefaultVolumeInstanceThreshold
	}
	if sc.VolumeGlobalThreshold <= 0 {
		sc.VolumeGlobalThreshold = DefaultVolumeGlobalThreshold
	}
	if sc.Takeover24hThreshold <= 0 {
		sc.Takeover24hThreshold = DefaultTakeoverSpikeThreshold
	}
	if sc.AlertCooldown <= 0 {
		sc.AlertCooldown = DefaultAlertCooldown
	}

	reg := prometheus.NewPedanticRegistry()

	m := &Metrics{
		store:        cfg.Store,
		clock:        clk,
		logger:       logger,
		cfg:          sc,
		onSpikeAlert: cfg.OnSpikeAlert,
		registry:     reg,

		pushesSent: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_pushes_sent_total",
			Help: "Total zero-content pushes forwarded to upstream push services.",
		}, []string{"platform", "op"}),
		pushesRejected: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_pushes_rejected_total",
			Help: "Total push send requests rejected due to validation, binding state, or upstream errors.",
		}, []string{"platform", "reason"}),
		pushesRateLimited: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_rate_limited_total",
			Help: "Total requests rejected by Push Relay rate limits (enrollment, registration/takeover, and push send).",
		}, []string{"scope"}),
		takeovers: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_takeovers_total",
			Help: "Total cross-Instance device-token takeover attempts, completions, and rate-limited requests.",
		}, []string{"outcome"}),
		upstreamErrors: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_upstream_errors_total",
			Help: "Total upstream APNs, FCM, or OAuth errors by service, status code, and reason.",
		}, []string{"service", "status_code", "reason"}),
		deadTokensRemoved: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_dead_tokens_removed_total",
			Help: "Total dead device bindings removed after APNs or FCM reported the token unregistered.",
		}, []string{"platform"}),
		spikeAlerts: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_spike_alerts_total",
			Help: "Total structured spike alerts emitted by the Push Relay.",
		}, []string{"kind"}),
		pruneRuns: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_prune_runs_total",
			Help: "Total background pruning runs by outcome.",
		}, []string{"outcome"}),
		prunedItems: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "outpost_push_relay_pruned_items_total",
			Help: "Total expired bindings, quiet Instances, and challenges removed by pruning.",
		}, []string{"kind"}),

		instanceOutcomes:   make(map[string][]dispatchOutcome),
		instanceVolume:     make(map[string][]time.Time),
		lastAlertAt:        make(map[alertKey]time.Time),
		upstreamErrorCount: make(map[string]int64),
		lastSweep:          clk.Now().UTC(),
	}

	reg.MustRegister(
		m.pushesSent,
		m.pushesRejected,
		m.pushesRateLimited,
		m.takeovers,
		m.upstreamErrors,
		m.deadTokensRemoved,
		m.spikeAlerts,
		m.pruneRuns,
		m.prunedItems,
	)
	if cfg.Store != nil {
		reg.MustRegister(newStoreCollector(cfg.Store))
	}

	return m
}

// Handler returns an http.Handler serving content-free Prometheus metrics.
func (m *Metrics) Handler() http.Handler {
	return promhttp.HandlerFor(m.registry, promhttp.HandlerOpts{})
}

// RecordPushSent records a successfully forwarded push and evaluates volume and
// error-rate sliding windows.
func (m *Metrics) RecordPushSent(relayInstanceID, platform, op string) {
	if m == nil {
		return
	}
	m.pushesSent.WithLabelValues(sanitizeLabel(platform), sanitizeLabel(op)).Inc()
	m.recordDispatch(relayInstanceID, false)
}

// RecordPushRejected records a rejected push request and evaluates the
// error-rate sliding window when countTowardsErrorRate is true.
func (m *Metrics) RecordPushRejected(relayInstanceID, platform, reason string, countTowardsErrorRate bool) {
	if m == nil {
		return
	}
	m.pushesRejected.WithLabelValues(sanitizeLabel(platform), sanitizeLabel(reason)).Inc()
	if countTowardsErrorRate {
		m.recordDispatch(relayInstanceID, true)
	}
}

// RecordRateLimited records a rate-limited request under scope.
func (m *Metrics) RecordRateLimited(scope string) {
	if m == nil {
		return
	}
	m.pushesRateLimited.WithLabelValues(sanitizeLabel(scope)).Inc()
}

// RecordTakeover records a takeover outcome ("attempted", "completed", "rate_limited").
func (m *Metrics) RecordTakeover(outcome string) {
	if m == nil {
		return
	}
	m.takeovers.WithLabelValues(sanitizeLabel(outcome)).Inc()
}

// RecordDeadToken records removal of an unregistered device token.
func (m *Metrics) RecordDeadToken(platform string) {
	if m == nil {
		return
	}
	m.deadTokensRemoved.WithLabelValues(sanitizeLabel(platform)).Inc()
}

// RecordUpstreamError classifies and records an upstream APNs/FCM/OAuth error
// without exposing raw tokens, URLs, or payloads.
func (m *Metrics) RecordUpstreamError(platform string, err error) {
	if m == nil || err == nil {
		return
	}
	service := "unknown"
	switch platform {
	case "ios":
		service = "apns"
	case "android":
		service = "fcm"
	}
	statusCode := "0"
	reason := "transport_error"

	var upErr *UpstreamError
	switch {
	case errors.As(err, &upErr):
		if upErr.Service != "" {
			service = sanitizeLabel(upErr.Service)
		}
		statusCode = strconv.Itoa(upErr.StatusCode)
		if upErr.Reason != "" {
			reason = sanitizeLabel(upErr.Reason)
		} else {
			reason = "http_error"
		}
	case errors.Is(err, ErrDeviceUnregistered):
		statusCode = "410"
		reason = "device_unregistered"
	case errors.Is(err, ErrAppIDNotAllowed):
		statusCode = "400"
		reason = "app_id_not_allowed"
	case errors.Is(err, ErrUpstreamNotConfigured):
		statusCode = "503"
		reason = "upstream_not_configured"
	}

	m.upstreamErrors.WithLabelValues(service, statusCode, reason).Inc()
	key := service + ":" + statusCode + ":" + reason
	m.mu.Lock()
	m.upstreamErrorCount[key]++
	m.mu.Unlock()
}

// RecordTakeoverSpike emits a structured takeover_spike alert when an Instance
// exceeds the 24-hour takeover threshold (>5 by default).
func (m *Metrics) RecordTakeoverSpike(relayInstanceID string, takeovers24h, threshold int) {
	if m == nil {
		return
	}
	if threshold <= 0 {
		threshold = m.cfg.Takeover24hThreshold
	}
	if takeovers24h <= threshold {
		return
	}
	now := m.clock.Now().UTC()
	m.mu.Lock()
	alert := SpikeAlert{
		Kind:            SpikeAlertTakeoverSpike,
		RelayInstanceID: relayInstanceID,
		WindowSeconds:   int((24 * time.Hour).Seconds()),
		Observed:        float64(takeovers24h),
		Threshold:       float64(threshold),
		SampleCount:     takeovers24h,
		OccurredAt:      now,
	}
	emit := m.recordAlertLocked(alert)
	m.mu.Unlock()
	if emit {
		m.dispatchAlert(alert)
	}
}

// RecordPrune records one background prune pass and its removed counts.
func (m *Metrics) RecordPrune(res PruneResult, err error) {
	if m == nil {
		return
	}
	if err != nil {
		m.pruneRuns.WithLabelValues("error").Inc()
		return
	}
	m.pruneRuns.WithLabelValues("ok").Inc()
	if res.DevicesPruned > 0 {
		m.prunedItems.WithLabelValues("devices").Add(float64(res.DevicesPruned))
	}
	if res.InstancesPruned > 0 {
		m.prunedItems.WithLabelValues("instances").Add(float64(res.InstancesPruned))
	}
	if res.ChallengesPruned > 0 {
		m.prunedItems.WithLabelValues("challenges").Add(float64(res.ChallengesPruned))
	}
}

// RecentAlerts returns a copy of the most recent content-free spike alerts.
func (m *Metrics) RecentAlerts() []SpikeAlert {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]SpikeAlert, len(m.recentAlerts))
	copy(out, m.recentAlerts)
	return out
}

// UpstreamErrorCounts returns a copy of process-lifetime upstream error counts.
func (m *Metrics) UpstreamErrorCounts() map[string]int64 {
	if m == nil {
		return map[string]int64{}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]int64, len(m.upstreamErrorCount))
	for k, v := range m.upstreamErrorCount {
		out[k] = v
	}
	return out
}

// Diagnostics combines persisted Store diagnostics with live upstream error
// counts and recent spike alerts.
func (m *Metrics) Diagnostics(ctx context.Context) (*DiagnosticsSnapshot, error) {
	if m == nil || m.store == nil {
		return nil, errors.New("pushrelay: metrics store is not configured")
	}
	stDiag, err := m.store.Diagnostics(ctx)
	if err != nil {
		return nil, err
	}
	recent := m.RecentAlerts()
	if recent == nil {
		recent = []SpikeAlert{}
	}
	return &DiagnosticsSnapshot{
		GeneratedAt:      stDiag.GeneratedAt,
		ActiveInstances:  stDiag.ActiveInstances,
		RevokedInstances: stDiag.RevokedInstances,
		ActiveDevices:    stDiag.ActiveDevices,
		ActiveNotices:    stDiag.ActiveNotices,
		Totals:           stDiag.Totals,
		UpstreamErrors:   m.UpstreamErrorCounts(),
		RecentAlerts:     recent,
		Instances:        stDiag.Instances,
	}, nil
}

func (m *Metrics) recordDispatch(relayInstanceID string, isError bool) {
	now := m.clock.Now().UTC()
	var alerts []SpikeAlert

	m.mu.Lock()
	if now.Sub(m.lastSweep) >= metricsSweepInterval {
		m.sweepLocked(now)
	}

	// 1. Update global & per-Instance error-rate sliding windows.
	m.globalOutcomes = append(pruneOutcomes(m.globalOutcomes, now, m.cfg.ErrorRateWindow), dispatchOutcome{
		at:      now,
		isError: isError,
	})
	if isError {
		if a, ok := m.checkErrorRateLocked("", m.globalOutcomes, now); ok {
			alerts = append(alerts, a)
		}
	}

	if relayInstanceID != "" {
		instOut := append(pruneOutcomes(m.instanceOutcomes[relayInstanceID], now, m.cfg.ErrorRateWindow), dispatchOutcome{
			at:      now,
			isError: isError,
		})
		m.instanceOutcomes[relayInstanceID] = instOut
		if isError {
			if a, ok := m.checkErrorRateLocked(relayInstanceID, instOut, now); ok {
				alerts = append(alerts, a)
			}
		}
	}

	// 2. Update global & per-Instance volume sliding windows.
	m.globalVolume = append(pruneWindow(m.globalVolume, now, m.cfg.VolumeWindow), now)
	if len(m.globalVolume) > m.cfg.VolumeGlobalThreshold {
		a := SpikeAlert{
			Kind:          SpikeAlertVolumeSpike,
			WindowSeconds: int(m.cfg.VolumeWindow.Seconds()),
			Observed:      float64(len(m.globalVolume)),
			Threshold:     float64(m.cfg.VolumeGlobalThreshold),
			SampleCount:   len(m.globalVolume),
			OccurredAt:    now,
		}
		if m.recordAlertLocked(a) {
			alerts = append(alerts, a)
		}
	}

	if relayInstanceID != "" {
		instVol := append(pruneWindow(m.instanceVolume[relayInstanceID], now, m.cfg.VolumeWindow), now)
		m.instanceVolume[relayInstanceID] = instVol
		if len(instVol) > m.cfg.VolumeInstanceThreshold {
			a := SpikeAlert{
				Kind:            SpikeAlertVolumeSpike,
				RelayInstanceID: relayInstanceID,
				WindowSeconds:   int(m.cfg.VolumeWindow.Seconds()),
				Observed:        float64(len(instVol)),
				Threshold:       float64(m.cfg.VolumeInstanceThreshold),
				SampleCount:     len(instVol),
				OccurredAt:      now,
			}
			if m.recordAlertLocked(a) {
				alerts = append(alerts, a)
			}
		}
	}
	m.mu.Unlock()

	for _, a := range alerts {
		m.dispatchAlert(a)
	}
}

func (m *Metrics) checkErrorRateLocked(instanceID string, outcomes []dispatchOutcome, now time.Time) (SpikeAlert, bool) {
	if len(outcomes) < m.cfg.ErrorRateMinSamples {
		return SpikeAlert{}, false
	}
	errCount := 0
	for _, o := range outcomes {
		if o.isError {
			errCount++
		}
	}
	rate := float64(errCount) / float64(len(outcomes))
	if rate < m.cfg.ErrorRateThreshold {
		return SpikeAlert{}, false
	}
	alert := SpikeAlert{
		Kind:            SpikeAlertHighErrorRate,
		RelayInstanceID: instanceID,
		WindowSeconds:   int(m.cfg.ErrorRateWindow.Seconds()),
		Observed:        rate,
		Threshold:       m.cfg.ErrorRateThreshold,
		SampleCount:     len(outcomes),
		OccurredAt:      now,
	}
	if !m.recordAlertLocked(alert) {
		return SpikeAlert{}, false
	}
	return alert, true
}

func (m *Metrics) recordAlertLocked(alert SpikeAlert) bool {
	key := alertKey{kind: alert.Kind, instanceID: alert.RelayInstanceID}
	if last, ok := m.lastAlertAt[key]; ok && alert.OccurredAt.Sub(last) < m.cfg.AlertCooldown {
		return false
	}
	m.lastAlertAt[key] = alert.OccurredAt
	if len(m.recentAlerts) >= maxRecentAlerts {
		copy(m.recentAlerts, m.recentAlerts[1:])
		m.recentAlerts[len(m.recentAlerts)-1] = alert
	} else {
		m.recentAlerts = append(m.recentAlerts, alert)
	}
	return true
}

func (m *Metrics) dispatchAlert(alert SpikeAlert) {
	m.spikeAlerts.WithLabelValues(string(alert.Kind)).Inc()
	args := []any{
		"alert_kind", string(alert.Kind),
		"window_seconds", alert.WindowSeconds,
		"observed", alert.Observed,
		"threshold", alert.Threshold,
		"sample_count", alert.SampleCount,
	}
	if alert.RelayInstanceID != "" {
		args = append(args, "relay_instance_id", alert.RelayInstanceID)
	}
	m.logger.Warn("push relay spike alert", args...)
	if m.onSpikeAlert != nil {
		m.onSpikeAlert(alert)
	}
}

func (m *Metrics) sweepLocked(now time.Time) {
	m.globalOutcomes = pruneOutcomes(m.globalOutcomes, now, m.cfg.ErrorRateWindow)
	for k, ev := range m.instanceOutcomes {
		pruned := pruneOutcomes(ev, now, m.cfg.ErrorRateWindow)
		if len(pruned) == 0 {
			delete(m.instanceOutcomes, k)
		} else {
			m.instanceOutcomes[k] = pruned
		}
	}
	m.globalVolume = pruneWindow(m.globalVolume, now, m.cfg.VolumeWindow)
	for k, ev := range m.instanceVolume {
		pruned := pruneWindow(ev, now, m.cfg.VolumeWindow)
		if len(pruned) == 0 {
			delete(m.instanceVolume, k)
		} else {
			m.instanceVolume[k] = pruned
		}
	}
	for k, at := range m.lastAlertAt {
		if now.Sub(at) >= m.cfg.AlertCooldown {
			delete(m.lastAlertAt, k)
		}
	}
	m.lastSweep = now
}

func pruneOutcomes(events []dispatchOutcome, now time.Time, window time.Duration) []dispatchOutcome {
	cutoff := now.Add(-window)
	i := 0
	for i < len(events) && !events[i].at.After(cutoff) {
		i++
	}
	if i == 0 {
		return events
	}
	if i >= len(events) {
		return nil
	}
	remaining := make([]dispatchOutcome, len(events)-i)
	copy(remaining, events[i:])
	return remaining
}

func sanitizeLabel(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "unknown"
	}
	var b strings.Builder
	b.Grow(min(len(s), maxLabelReasonLen))
	for i := 0; i < len(s) && b.Len() < maxLabelReasonLen; i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.' {
			b.WriteByte(c)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "unknown"
	}
	return b.String()
}

type storeCollector struct {
	store *Store

	instances            *prometheus.Desc
	instancesByVersion   *prometheus.Desc
	activeDevices        *prometheus.Desc
	activeNotices        *prometheus.Desc
	instanceLastSeen     *prometheus.Desc
	storedPushesSent     *prometheus.Desc
	storedPushesRejected *prometheus.Desc
	storedPushesLimited  *prometheus.Desc
	storedTakeoversAtt   *prometheus.Desc
	storedTakeoversComp  *prometheus.Desc
	storedDeadTokens     *prometheus.Desc
}

func newStoreCollector(store *Store) *storeCollector {
	return &storeCollector{
		store: store,
		instances: prometheus.NewDesc(
			"outpost_push_relay_instances",
			"Number of enrolled Outpost Instances by revocation state.",
			[]string{"state"}, nil,
		),
		instancesByVersion: prometheus.NewDesc(
			"outpost_push_relay_instances_by_version",
			"Number of enrolled Outpost Instances reporting each outpost_version.",
			[]string{"outpost_version"}, nil,
		),
		activeDevices: prometheus.NewDesc(
			"outpost_push_relay_active_devices",
			"Number of active verified device bindings by platform.",
			[]string{"platform"}, nil,
		),
		activeNotices: prometheus.NewDesc(
			"outpost_push_relay_active_notices",
			"Number of active plain-text operator notices returned on heartbeat.",
			nil, nil,
		),
		instanceLastSeen: prometheus.NewDesc(
			"outpost_push_relay_instance_last_seen_timestamp_seconds",
			"Unix timestamp when each enrolled Instance was last seen.",
			[]string{"relay_instance_id", "outpost_version"}, nil,
		),
		storedPushesSent: prometheus.NewDesc(
			"outpost_push_relay_enrolled_pushes_sent",
			"Total pushes sent recorded in SQLite across currently enrolled Instances (may decrease when quiet Instances are pruned).",
			nil, nil,
		),
		storedPushesRejected: prometheus.NewDesc(
			"outpost_push_relay_enrolled_pushes_rejected",
			"Total pushes rejected recorded in SQLite across currently enrolled Instances (may decrease when quiet Instances are pruned).",
			nil, nil,
		),
		storedPushesLimited: prometheus.NewDesc(
			"outpost_push_relay_enrolled_pushes_rate_limited",
			"Total pushes rate-limited recorded in SQLite across currently enrolled Instances (may decrease when quiet Instances are pruned).",
			nil, nil,
		),
		storedTakeoversAtt: prometheus.NewDesc(
			"outpost_push_relay_enrolled_takeovers_attempted",
			"Total device-token takeovers attempted recorded in SQLite across currently enrolled Instances (may decrease when quiet Instances are pruned).",
			nil, nil,
		),
		storedTakeoversComp: prometheus.NewDesc(
			"outpost_push_relay_enrolled_takeovers_completed",
			"Total device-token takeovers completed recorded in SQLite across currently enrolled Instances (may decrease when quiet Instances are pruned).",
			nil, nil,
		),
		storedDeadTokens: prometheus.NewDesc(
			"outpost_push_relay_enrolled_dead_tokens_removed",
			"Total dead tokens removed recorded in SQLite across currently enrolled Instances (may decrease when quiet Instances are pruned).",
			nil, nil,
		),
	}
}

func (c *storeCollector) Describe(ch chan<- *prometheus.Desc) {
	ch <- c.instances
	ch <- c.instancesByVersion
	ch <- c.activeDevices
	ch <- c.activeNotices
	ch <- c.instanceLastSeen
	ch <- c.storedPushesSent
	ch <- c.storedPushesRejected
	ch <- c.storedPushesLimited
	ch <- c.storedTakeoversAtt
	ch <- c.storedTakeoversComp
	ch <- c.storedDeadTokens
}

func (c *storeCollector) Collect(ch chan<- prometheus.Metric) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	snap, err := c.store.Diagnostics(ctx)
	if err != nil {
		ch <- prometheus.NewInvalidMetric(c.instances, err)
		return
	}

	ch <- prometheus.MustNewConstMetric(c.instances, prometheus.GaugeValue, float64(snap.ActiveInstances), "active")
	ch <- prometheus.MustNewConstMetric(c.instances, prometheus.GaugeValue, float64(snap.RevokedInstances), "revoked")
	ch <- prometheus.MustNewConstMetric(c.activeNotices, prometheus.GaugeValue, float64(snap.ActiveNotices))

	byVersion := make(map[string]int)
	for _, inst := range snap.Instances {
		v := inst.OutpostVersion
		if v == "" {
			v = "unknown"
		}
		byVersion[v]++
		ch <- prometheus.MustNewConstMetric(
			c.instanceLastSeen,
			prometheus.GaugeValue,
			float64(inst.LastSeenAt.UTC().Unix()),
			inst.RelayInstanceID,
			v,
		)
	}
	for version, count := range byVersion {
		ch <- prometheus.MustNewConstMetric(c.instancesByVersion, prometheus.GaugeValue, float64(count), version)
	}
	for _, platform := range []string{"ios", "android"} {
		ch <- prometheus.MustNewConstMetric(c.activeDevices, prometheus.GaugeValue, float64(snap.ActiveDevices[platform]), platform)
	}

	ch <- prometheus.MustNewConstMetric(c.storedPushesSent, prometheus.GaugeValue, float64(snap.Totals.PushesSent))
	ch <- prometheus.MustNewConstMetric(c.storedPushesRejected, prometheus.GaugeValue, float64(snap.Totals.PushesRejected))
	ch <- prometheus.MustNewConstMetric(c.storedPushesLimited, prometheus.GaugeValue, float64(snap.Totals.PushesRateLimited))
	ch <- prometheus.MustNewConstMetric(c.storedTakeoversAtt, prometheus.GaugeValue, float64(snap.Totals.TakeoversAttempted))
	ch <- prometheus.MustNewConstMetric(c.storedTakeoversComp, prometheus.GaugeValue, float64(snap.Totals.TakeoversCompleted))
	ch <- prometheus.MustNewConstMetric(c.storedDeadTokens, prometheus.GaugeValue, float64(snap.Totals.DeadTokensRemoved))
}
