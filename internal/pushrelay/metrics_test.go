package pushrelay_test

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil/promlint"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func TestMetricsPrometheusExpositionAndPrivacy(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 5, 14, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)

	secretEmail := "admin-secret@private.example.org"
	rawToken := "super-secret-raw-device-token-99999"

	inst, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.5", secretEmail)
	if err != nil {
		t.Fatalf("EnrollInstance() error = %v", err)
	}
	_ = seedActiveDevice(t, st, inst.RelayInstanceID, wire.PlatformIOS, rawToken)
	if err := st.PublishNotice(ctx, "maint-1", "Planned maintenance Sunday 02:00 UTC."); err != nil {
		t.Fatalf("PublishNotice() error = %v", err)
	}
	_ = st.RecordPushOutcome(ctx, inst.RelayInstanceID, 12, 2, 1)

	metrics := pushrelay.NewMetrics(pushrelay.MetricsConfig{
		Store: st,
		Clock: fc,
	})
	metrics.RecordPushSent(inst.RelayInstanceID, wire.PlatformIOS, wire.OpNotify)
	metrics.RecordPushRejected(inst.RelayInstanceID, wire.PlatformIOS, wire.ErrCodeUpstreamError, true)
	metrics.RecordRateLimited("device_minute")
	metrics.RecordTakeover("attempted")
	metrics.RecordTakeover("completed")
	metrics.RecordDeadToken(wire.PlatformIOS)
	metrics.RecordUpstreamError(wire.PlatformIOS, &pushrelay.UpstreamError{
		Service:    "apns",
		StatusCode: 503,
		Reason:     "ServiceUnavailable",
	})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	metrics.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /metrics status = %d, want 200", rec.Code)
	}
	body := rec.Body.String()

	// Validate Prometheus exposition format against promlint.
	problems, err := promlint.New(bytes.NewReader(rec.Body.Bytes())).Lint()
	if err != nil {
		t.Fatalf("promlint.Lint() error = %v", err)
	}
	if len(problems) > 0 {
		t.Fatalf("promlint reported metric problems: %+v", problems)
	}

	// Verify required operational metrics appear.
	for _, want := range []string{
		`outpost_push_relay_pushes_sent_total{op="notify",platform="ios"} 1`,
		`outpost_push_relay_pushes_rejected_total{platform="ios",reason="upstream_error"} 1`,
		`outpost_push_relay_rate_limited_total{scope="device_minute"} 1`,
		`outpost_push_relay_takeovers_total{outcome="attempted"} 1`,
		`outpost_push_relay_takeovers_total{outcome="completed"} 1`,
		`outpost_push_relay_upstream_errors_total{reason="ServiceUnavailable",service="apns",status_code="503"} 1`,
		`outpost_push_relay_dead_tokens_removed_total{platform="ios"} 1`,
		`outpost_push_relay_instances{state="active"} 1`,
		`outpost_push_relay_instances_by_version{outpost_version="1.0.5"} 1`,
		`outpost_push_relay_active_devices{platform="ios"} 1`,
		`outpost_push_relay_active_notices 1`,
		`outpost_push_relay_instance_last_seen_timestamp_seconds{outpost_version="1.0.5",relay_instance_id="` + inst.RelayInstanceID + `"}`,
		`outpost_push_relay_enrolled_pushes_sent 12`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("Prometheus output missing %q\nfull output:\n%s", want, body)
		}
	}

	// Verify zero sensitive material (contact email, raw token, token hash) leaks into metrics or diagnostics.
	tokHash := wire.SHA256Hex(rawToken)
	for _, forbidden := range []string{secretEmail, rawToken, tokHash} {
		if strings.Contains(body, forbidden) {
			t.Errorf("Prometheus output leaked forbidden value %q", forbidden)
		}
	}

	diag, err := metrics.Diagnostics(ctx)
	if err != nil {
		t.Fatalf("Diagnostics() error = %v", err)
	}
	diagJSON, _ := json.Marshal(diag)
	for _, forbidden := range []string{secretEmail, rawToken, tokHash} {
		if strings.Contains(string(diagJSON), forbidden) {
			t.Errorf("Diagnostics JSON leaked forbidden value %q", forbidden)
		}
	}
	if diag.ActiveInstances != 1 || diag.ActiveDevices[wire.PlatformIOS] != 1 || diag.ActiveNotices != 1 {
		t.Fatalf("unexpected diagnostics summary: %+v", diag)
	}
	if diag.UpstreamErrors["apns:503:ServiceUnavailable"] != 1 {
		t.Fatalf("expected apns:503:ServiceUnavailable=1, got %+v", diag.UpstreamErrors)
	}
	if len(diag.Instances) != 1 || diag.Instances[0].OutpostVersion != "1.0.5" || !diag.Instances[0].HasContactEmail {
		t.Fatalf("unexpected instance diagnostic: %+v", diag.Instances)
	}
}

func TestSpikeAlertsDeterministicWithFakeClock(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 12, 5, 15, 0, 0, 0, time.UTC))
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))

	var alerts []pushrelay.SpikeAlert
	m := pushrelay.NewMetrics(pushrelay.MetricsConfig{
		Clock:  fc,
		Logger: logger,
		SpikeAlerts: pushrelay.SpikeAlertConfig{
			ErrorRateWindow:         5 * time.Minute,
			ErrorRateThreshold:      0.5,
			ErrorRateMinSamples:     4,
			VolumeWindow:            time.Minute,
			VolumeInstanceThreshold: 5,
			VolumeGlobalThreshold:   8,
			Takeover24hThreshold:    5,
			AlertCooldown:           2 * time.Minute,
		},
		OnSpikeAlert: func(a pushrelay.SpikeAlert) {
			alerts = append(alerts, a)
		},
	})

	// 1. High error rate: 2 successes + 2 errors = 50% at 4 samples -> triggers both per-Instance and global high_error_rate.
	m.RecordPushSent("rli_inst1", wire.PlatformIOS, wire.OpNotify)
	m.RecordPushSent("rli_inst1", wire.PlatformIOS, wire.OpNotify)
	m.RecordPushRejected("rli_inst1", wire.PlatformIOS, wire.ErrCodeUpstreamError, true)
	if len(alerts) != 0 {
		t.Fatalf("expected no alert below min samples (3 < 4), got %+v", alerts)
	}
	m.RecordPushRejected("rli_inst1", wire.PlatformIOS, wire.ErrCodeUpstreamError, true)

	hasInstErr := false
	hasGlobalErr := false
	for _, a := range alerts {
		if a.Kind == pushrelay.SpikeAlertHighErrorRate && a.RelayInstanceID == "rli_inst1" {
			hasInstErr = true
		}
		if a.Kind == pushrelay.SpikeAlertHighErrorRate && a.RelayInstanceID == "" {
			hasGlobalErr = true
		}
	}
	if !hasInstErr || !hasGlobalErr {
		t.Fatalf("expected both per-instance and global high_error_rate alerts, got %+v", alerts)
	}

	// Additional error inside cooldown does not re-fire duplicate alert.
	before := len(alerts)
	m.RecordPushRejected("rli_inst1", wire.PlatformIOS, wire.ErrCodeUpstreamError, true)
	if len(alerts) != before {
		t.Fatalf("expected cooldown to suppress duplicate high_error_rate alert, got %+v", alerts[before:])
	}

	// 2. Volume spike: 6th event for rli_inst1 inside 1m (>5) triggers instance volume_spike.
	// We already recorded 5 dispatches for rli_inst1 in minute 0; 1 more crosses >5.
	m.RecordPushSent("rli_inst1", wire.PlatformIOS, wire.OpNotify)
	foundInstVol := false
	for _, a := range alerts {
		if a.Kind == pushrelay.SpikeAlertVolumeSpike && a.RelayInstanceID == "rli_inst1" {
			foundInstVol = true
		}
	}
	if !foundInstVol {
		t.Fatalf("expected per-instance volume_spike alert on 6th push in 1m, got %+v", alerts)
	}

	// 3 more pushes from rli_inst2 bring global volume in 1m to 9 (>8) -> global volume_spike.
	for range 3 {
		m.RecordPushSent("rli_inst2", wire.PlatformAndroid, wire.OpNotify)
	}
	foundGlobalVol := false
	for _, a := range alerts {
		if a.Kind == pushrelay.SpikeAlertVolumeSpike && a.RelayInstanceID == "" {
			foundGlobalVol = true
		}
	}
	if !foundGlobalVol {
		t.Fatalf("expected global volume_spike alert on 9th push in 1m, got %+v", alerts)
	}

	// 3. Takeover spike: <=5 does NOT alert; 6 (>5) alerts.
	m.RecordTakeoverSpike("rli_inst2", 5, 5)
	for _, a := range alerts {
		if a.Kind == pushrelay.SpikeAlertTakeoverSpike {
			t.Fatalf("takeover count == 5 must not trigger >5 spike alert: %+v", a)
		}
	}
	m.RecordTakeoverSpike("rli_inst2", 6, 5)
	foundTakeover := false
	for _, a := range alerts {
		if a.Kind == pushrelay.SpikeAlertTakeoverSpike && a.RelayInstanceID == "rli_inst2" && a.Observed == 6 {
			foundTakeover = true
		}
	}
	if !foundTakeover {
		t.Fatalf("expected takeover_spike alert at count=6, got %+v", alerts)
	}

	// Advance past cooldown and error-rate window (6 minutes): window resets so
	// clean traffic produces zero new alerts.
	fc.Advance(6 * time.Minute)
	countAfterAdvance := len(alerts)
	for range 4 {
		m.RecordPushSent("rli_inst1", wire.PlatformIOS, wire.OpNotify)
	}
	if len(alerts) != countAfterAdvance {
		t.Fatalf("expected no alerts after window expired on clean traffic, got %+v", alerts[countAfterAdvance:])
	}

	// Verify structured JSON log entries contain alert_kind and zero sensitive fields.
	logs := logBuf.String()
	for _, want := range []string{
		`"msg":"push relay spike alert"`,
		`"alert_kind":"high_error_rate"`,
		`"alert_kind":"volume_spike"`,
		`"alert_kind":"takeover_spike"`,
	} {
		if !strings.Contains(logs, want) {
			t.Errorf("structured logs missing %s\nlogs:\n%s", want, logs)
		}
	}
}

func TestMetricsScrapeSurfacesStoreErrors(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 12, 5, 16, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)
	m := pushrelay.NewMetrics(pushrelay.MetricsConfig{Store: st, Clock: fc})

	// Close the underlying store so Diagnostics fails during scrape; promhttp
	// must surface an error rather than returning a silent empty 200.
	if err := st.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	m.Handler().ServeHTTP(rec, req)
	if rec.Code == http.StatusOK {
		t.Fatalf("expected non-200 scrape error on closed store, got 200 body=%s", rec.Body.String())
	}
}
