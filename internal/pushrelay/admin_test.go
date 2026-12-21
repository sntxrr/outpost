package pushrelay_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func TestAdminHandlerAuthGuards(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)

	t.Run("no bearer token allows loopback and blocks non-loopback", func(t *testing.T) {
		t.Parallel()
		h, err := pushrelay.NewAdminHandler(pushrelay.AdminConfig{Store: st, Clock: fc})
		if err != nil {
			t.Fatalf("NewAdminHandler() error = %v", err)
		}

		reqRemote := httptest.NewRequest(http.MethodGet, "/admin/v1/diagnostics", nil)
		reqRemote.RemoteAddr = "203.0.113.10:54321"
		recRemote := httptest.NewRecorder()
		h.ServeHTTP(recRemote, reqRemote)
		if recRemote.Code != http.StatusForbidden {
			t.Fatalf("non-loopback without token status = %d, want 403", recRemote.Code)
		}

		reqLocal := httptest.NewRequest(http.MethodGet, "/admin/v1/diagnostics", nil)
		reqLocal.RemoteAddr = "127.0.0.1:54321"
		recLocal := httptest.NewRecorder()
		h.ServeHTTP(recLocal, reqLocal)
		if recLocal.Code != http.StatusOK {
			t.Fatalf("loopback without token status = %d, want 200", recLocal.Code)
		}
	})

	t.Run("configured bearer token required even on loopback", func(t *testing.T) {
		t.Parallel()
		h, err := pushrelay.NewAdminHandler(pushrelay.AdminConfig{
			Store:       st,
			Clock:       fc,
			BearerToken: "op-secret-token-123",
		})
		if err != nil {
			t.Fatalf("NewAdminHandler() error = %v", err)
		}

		reqNoAuth := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		reqNoAuth.RemoteAddr = "127.0.0.1:12345"
		recNoAuth := httptest.NewRecorder()
		h.ServeHTTP(recNoAuth, reqNoAuth)
		if recNoAuth.Code != http.StatusUnauthorized {
			t.Fatalf("missing bearer token status = %d, want 401", recNoAuth.Code)
		}

		reqBad := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		reqBad.RemoteAddr = "127.0.0.1:12345"
		reqBad.Header.Set("Authorization", "Bearer wrong-token")
		recBad := httptest.NewRecorder()
		h.ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusUnauthorized {
			t.Fatalf("wrong bearer token status = %d, want 401", recBad.Code)
		}

		reqGood := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		reqGood.RemoteAddr = "198.51.100.7:12345"
		reqGood.Header.Set("Authorization", "Bearer op-secret-token-123")
		recGood := httptest.NewRecorder()
		h.ServeHTTP(recGood, reqGood)
		if recGood.Code != http.StatusOK {
			t.Fatalf("valid bearer token status = %d, want 200", recGood.Code)
		}
	})
}

func TestAdminHandlerRevokeNoticesDiagnosticsAndPrune(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC))
	st := openTestStore(t, fc)
	metrics := pushrelay.NewMetrics(pushrelay.MetricsConfig{Store: st, Clock: fc})
	srv := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:   st,
		Clock:   fc,
		Metrics: metrics,
	})
	admin, err := pushrelay.NewAdminHandler(pushrelay.AdminConfig{
		Store:       st,
		Metrics:     metrics,
		Clock:       fc,
		BearerToken: "admin-tok",
	})
	if err != nil {
		t.Fatalf("NewAdminHandler() error = %v", err)
	}

	// Enroll an Instance via the public /v1/ server.
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519 key: %v", err)
	}
	doRelay := func(path, instID string, payload any) *httptest.ResponseRecorder {
		t.Helper()
		raw, _ := json.Marshal(payload)
		ts := strconv.FormatInt(fc.Now().Unix(), 10)
		nonce := "admin-test-nonce-" + strconv.FormatInt(fc.Now().UnixNano(), 10) + "-" + path
		fc.Advance(time.Millisecond)
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
		req.RemoteAddr = "127.0.0.1:40000"
		req.Header.Set(wire.HeaderTimestamp, ts)
		req.Header.Set(wire.HeaderNonce, nonce)
		req.Header.Set(wire.HeaderSignature, wire.SignRequest(priv, http.MethodPost, path, ts, nonce, raw))
		if instID != "" {
			req.Header.Set(wire.HeaderInstance, instID)
		}
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	doAdmin := func(method, path string, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:40001"
		req.Header.Set("Authorization", "Bearer admin-tok")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		admin.ServeHTTP(rec, req)
		return rec
	}

	er := doRelay("/v1/instances/enroll", "", wire.EnrollRequest{
		PublicKeyEd25519:  wire.EncodeEd25519PublicKey(pub),
		OutpostVersion:    "1.0.5",
		AdminContactEmail: "ops-hidden@example.org",
	})
	if er.Code != http.StatusCreated {
		t.Fatalf("enroll status = %d body=%s", er.Code, er.Body.String())
	}
	var enrolled wire.EnrollResponse
	_ = json.Unmarshal(er.Body.Bytes(), &enrolled)

	// Publish 6 notices via admin API: max 5 active capped, >500 runes rejected.
	tooLong := `{"id":"bad","text":"` + strings.Repeat("a", wire.MaxNoticeTextLen+1) + `"}`
	if rec := doAdmin(http.MethodPost, "/admin/v1/notices", tooLong); rec.Code != http.StatusBadRequest {
		t.Fatalf("publish >500 runes status = %d, want 400", rec.Code)
	}
	for i := 1; i <= 6; i++ {
		fc.Advance(time.Second)
		id := "n" + strconv.Itoa(i)
		body := `{"id":"` + id + `","text":"Notice ` + id + `"}`
		rec := doAdmin(http.MethodPost, "/admin/v1/notices", body)
		if rec.Code != http.StatusCreated {
			t.Fatalf("publish %s status = %d body=%s", id, rec.Code, rec.Body.String())
		}
		if i == 6 {
			var pubResp struct {
				ID         string   `json:"id"`
				RetiredIDs []string `json:"retired_ids"`
			}
			_ = json.Unmarshal(rec.Body.Bytes(), &pubResp)
			if len(pubResp.RetiredIDs) != 1 || pubResp.RetiredIDs[0] != "n1" {
				t.Fatalf("expected 6th notice to report retired_ids=[n1], got %+v", pubResp)
			}
		}
	}

	// Active notices list returns 5 (n6..n2); n1 was auto-retired by the 5-notice cap.
	recList := doAdmin(http.MethodGet, "/admin/v1/notices", "")
	if recList.Code != http.StatusOK {
		t.Fatalf("list notices status = %d", recList.Code)
	}
	var noticeList struct {
		Notices []pushrelay.NoticeRecord `json:"notices"`
	}
	_ = json.Unmarshal(recList.Body.Bytes(), &noticeList)
	if len(noticeList.Notices) != wire.MaxNotices || noticeList.Notices[0].ID != "n6" || noticeList.Notices[4].ID != "n2" {
		t.Fatalf("unexpected capped active notices: %+v", noticeList.Notices)
	}

	// Retire n6 via DELETE and verify heartbeat receives n5..n2 (4 notices, n1 stays retired).
	if rec := doAdmin(http.MethodDelete, "/admin/v1/notices/n6", ""); rec.Code != http.StatusOK {
		t.Fatalf("retire n6 status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doAdmin(http.MethodDelete, "/admin/v1/notices/does-not-exist", ""); rec.Code != http.StatusNotFound {
		t.Fatalf("retire missing notice status = %d, want 404", rec.Code)
	}

	hb := doRelay("/v1/instances/heartbeat", enrolled.RelayInstanceID, wire.HeartbeatRequest{
		RelayInstanceID: enrolled.RelayInstanceID,
		OutpostVersion:  "1.0.6",
	})
	if hb.Code != http.StatusOK {
		t.Fatalf("heartbeat status = %d body=%s", hb.Code, hb.Body.String())
	}
	var hbResp wire.HeartbeatResponse
	_ = json.Unmarshal(hb.Body.Bytes(), &hbResp)
	if len(hbResp.Notices) != 4 || hbResp.Notices[0].ID != "n5" {
		t.Fatalf("unexpected heartbeat notices after retiring n6: %+v", hbResp.Notices)
	}

	// Revoke Instance -> heartbeat immediately fails with 403 instance_revoked.
	recRevoke := doAdmin(http.MethodPost, "/admin/v1/instances/"+enrolled.RelayInstanceID+"/revoke", `{"reason":"rate abuse"}`)
	if recRevoke.Code != http.StatusOK {
		t.Fatalf("revoke status = %d body=%s", recRevoke.Code, recRevoke.Body.String())
	}
	hbRevoked := doRelay("/v1/instances/heartbeat", enrolled.RelayInstanceID, wire.HeartbeatRequest{
		RelayInstanceID: enrolled.RelayInstanceID,
		OutpostVersion:  "1.0.6",
	})
	if hbRevoked.Code != http.StatusForbidden {
		t.Fatalf("revoked heartbeat status = %d, want 403", hbRevoked.Code)
	}
	var errResp wire.ErrorResponse
	_ = json.Unmarshal(hbRevoked.Body.Bytes(), &errResp)
	if errResp.Error != wire.ErrCodeInstanceRevoked {
		t.Fatalf("revoked error code = %q, want %q", errResp.Error, wire.ErrCodeInstanceRevoked)
	}

	// Diagnostics reflect revoked state, outpost_version 1.0.6, and omit contact email.
	recDiag := doAdmin(http.MethodGet, "/admin/v1/diagnostics", "")
	if recDiag.Code != http.StatusOK {
		t.Fatalf("diagnostics status = %d", recDiag.Code)
	}
	if strings.Contains(recDiag.Body.String(), "ops-hidden@example.org") {
		t.Fatalf("diagnostics leaked contact email: %s", recDiag.Body.String())
	}
	var diag pushrelay.DiagnosticsSnapshot
	_ = json.Unmarshal(recDiag.Body.Bytes(), &diag)
	if diag.RevokedInstances != 1 || len(diag.Instances) != 1 || diag.Instances[0].OutpostVersion != "1.0.6" || !diag.Instances[0].Revoked {
		t.Fatalf("unexpected diagnostics: %+v", diag)
	}

	// Unrevoke Instance -> heartbeat succeeds again.
	if rec := doAdmin(http.MethodPost, "/admin/v1/instances/"+enrolled.RelayInstanceID+"/unrevoke", ""); rec.Code != http.StatusOK {
		t.Fatalf("unrevoke status = %d body=%s", rec.Code, rec.Body.String())
	}
	hbUnrevoked := doRelay("/v1/instances/heartbeat", enrolled.RelayInstanceID, wire.HeartbeatRequest{
		RelayInstanceID: enrolled.RelayInstanceID,
		OutpostVersion:  "1.0.6",
	})
	if hbUnrevoked.Code != http.StatusOK {
		t.Fatalf("unrevoked heartbeat status = %d, want 200", hbUnrevoked.Code)
	}

	// Manual prune via admin endpoint removes quiet Instances after 30d.
	quietInst, err := st.EnrollInstance(ctx, mustNewEd25519Pub(t), "1.0.4", "")
	if err != nil {
		t.Fatalf("EnrollInstance(quiet) error = %v", err)
	}
	fc.Advance(31 * 24 * time.Hour)
	_ = st.UpdateHeartbeat(ctx, enrolled.RelayInstanceID, "1.0.6")
	recPrune := doAdmin(http.MethodPost, "/admin/v1/prune", "")
	if recPrune.Code != http.StatusOK {
		t.Fatalf("prune status = %d body=%s", recPrune.Code, recPrune.Body.String())
	}
	var pruneOut struct {
		InstancesPruned int64 `json:"instances_pruned"`
	}
	_ = json.Unmarshal(recPrune.Body.Bytes(), &pruneOut)
	if pruneOut.InstancesPruned != 1 {
		t.Fatalf("prune instances_pruned = %d, want 1", pruneOut.InstancesPruned)
	}
	if _, err := st.GetInstance(ctx, quietInst.RelayInstanceID); err == nil {
		t.Fatal("expected quietInst to be pruned")
	}
}
