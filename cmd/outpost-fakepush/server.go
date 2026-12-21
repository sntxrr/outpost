package main

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	fcmMessagingScope = "https://www.googleapis.com/auth/firebase.messaging"
	jwtBearerGrant    = "urn:ietf:params:oauth:grant-type:jwt-bearer"
	maxUpstreamBody   = 64 * 1024
)

type recordedRequest struct {
	Service     string            `json:"service"` // "apns" | "fcm"
	Environment string            `json:"environment,omitempty"`
	Proto       string            `json:"proto"`
	Method      string            `json:"method"`
	Path        string            `json:"path"`
	ProjectID   string            `json:"project_id,omitempty"`
	DeviceToken string            `json:"device_token"`
	Headers     map[string]string `json:"headers"`
	Body        json.RawMessage   `json:"body,omitempty"`
	RawBody     string            `json:"raw_body"`
	Status      int               `json:"status"`
	Reason      string            `json:"reason,omitempty"`
	ReceivedAt  string            `json:"received_at"`
}

type faultRule struct {
	Service     string `json:"service"` // "apns" | "fcm" | "oauth"
	DeviceToken string `json:"device_token,omitempty"`
	Status      int    `json:"status"`
	Reason      string `json:"reason,omitempty"`
	Count       int    `json:"count,omitempty"` // 0 = persistent, >0 = remaining matches
}

type fakePushState struct {
	apnsKey        *ecdsa.PrivateKey
	apnsTeamID     string
	apnsKeyID      string
	fcmRSAKey      *rsa.PrivateKey
	fcmProjectID   string
	fcmClientEmail string
	skipAuthVerify bool

	msgSeq atomic.Uint64

	mu            sync.Mutex
	requests      []recordedRequest
	faults        []faultRule
	validTokens   map[string]struct{}
	oauthReqCount int
}

func newFakePushState(apnsTeamID, apnsKeyID, fcmProjectID string, skipAuthVerify bool) (*fakePushState, []byte, error) {
	apnsKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, fmt.Errorf("generate APNs P-256 key: %w", err)
	}
	apnsDER, err := x509.MarshalPKCS8PrivateKey(apnsKey)
	if err != nil {
		return nil, nil, fmt.Errorf("marshal APNs key: %w", err)
	}
	apnsKeyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: apnsDER})

	fcmKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, nil, fmt.Errorf("generate FCM RSA key: %w", err)
	}

	st := &fakePushState{
		apnsKey:        apnsKey,
		apnsTeamID:     apnsTeamID,
		apnsKeyID:      apnsKeyID,
		fcmRSAKey:      fcmKey,
		fcmProjectID:   fcmProjectID,
		fcmClientEmail: "fakepush@" + fcmProjectID + ".iam.gserviceaccount.com",
		skipAuthVerify: skipAuthVerify,
		validTokens:    make(map[string]struct{}),
	}
	return st, apnsKeyPEM, nil
}

func (s *fakePushState) fcmServiceAccountJSON(oauthTokenURL string) ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(s.fcmRSAKey)
	if err != nil {
		return nil, err
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	doc := map[string]string{
		"type":                        "service_account",
		"project_id":                  s.fcmProjectID,
		"private_key_id":              "fakepush-key-1",
		"private_key":                 string(pemBytes),
		"client_email":                s.fcmClientEmail,
		"client_id":                   "100000000000000000001",
		"auth_uri":                    oauthTokenURL,
		"token_uri":                   oauthTokenURL,
		"auth_provider_x509_cert_url": oauthTokenURL,
	}
	return json.MarshalIndent(doc, "", "  ")
}

func (s *fakePushState) apnsHandler(environment string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 2 {
			writeJSON(w, http.StatusUpgradeRequired, map[string]string{"reason": "HTTP2Required"})
			return
		}
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"reason": "MethodNotAllowed"})
			return
		}
		const prefix = "/3/device/"
		if !strings.HasPrefix(r.URL.Path, prefix) {
			writeJSON(w, http.StatusNotFound, map[string]string{"reason": "BadPath"})
			return
		}
		rawTok := strings.TrimPrefix(r.URL.Path, prefix)
		deviceToken, err := url.PathUnescape(rawTok)
		if err != nil || deviceToken == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"reason": "BadDeviceToken"})
			return
		}

		rawBody, err := io.ReadAll(io.LimitReader(r.Body, maxUpstreamBody+1))
		if err != nil || len(rawBody) > maxUpstreamBody {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"reason": "PayloadTooLarge"})
			return
		}

		headersMap := map[string]string{
			"apns-topic":       r.Header.Get("apns-topic"),
			"apns-push-type":   r.Header.Get("apns-push-type"),
			"apns-priority":    r.Header.Get("apns-priority"),
			"apns-collapse-id": r.Header.Get("apns-collapse-id"),
			"apns-expiration":  r.Header.Get("apns-expiration"),
		}

		if !s.skipAuthVerify {
			if err := s.verifyAPNsJWT(r.Header.Get("Authorization")); err != nil {
				rec := recordedRequest{
					Service:     "apns",
					Environment: environment,
					Proto:       r.Proto,
					Method:      r.Method,
					Path:        r.URL.Path,
					DeviceToken: deviceToken,
					Headers:     headersMap,
					RawBody:     string(rawBody),
					Status:      http.StatusForbidden,
					Reason:      "InvalidProviderToken",
					ReceivedAt:  time.Now().UTC().Format(time.RFC3339Nano),
				}
				if json.Valid(rawBody) {
					rec.Body = append(json.RawMessage(nil), rawBody...)
				}
				s.record(rec)
				writeJSON(w, http.StatusForbidden, map[string]string{"reason": "InvalidProviderToken"})
				return
			}
		}

		if strings.TrimSpace(r.Header.Get("apns-topic")) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"reason": "MissingTopic"})
			return
		}

		if !json.Valid(rawBody) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"reason": "PayloadEmpty"})
			return
		}

		status := http.StatusOK
		reason := ""
		if fault, ok := s.consumeFault("apns", deviceToken); ok {
			status = fault.Status
			reason = fault.Reason
			if status == 0 {
				status = http.StatusInternalServerError
			}
		}

		rec := recordedRequest{
			Service:     "apns",
			Environment: environment,
			Proto:       r.Proto,
			Method:      r.Method,
			Path:        r.URL.Path,
			DeviceToken: deviceToken,
			Headers:     headersMap,
			Body:        append(json.RawMessage(nil), rawBody...),
			RawBody:     string(rawBody),
			Status:      status,
			Reason:      reason,
			ReceivedAt:  time.Now().UTC().Format(time.RFC3339Nano),
		}
		s.record(rec)

		seq := s.msgSeq.Add(1)
		w.Header().Set("apns-id", fmt.Sprintf("fakepush-apns-%d", seq))
		if status == http.StatusOK {
			w.WriteHeader(http.StatusOK)
			return
		}
		if reason == "" && status == http.StatusGone {
			reason = "Unregistered"
		}
		writeJSON(w, status, map[string]string{"reason": reason})
	})
}

func (s *fakePushState) fcmAndOAuthHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/oauth2/token", s.handleOAuthToken)
	mux.HandleFunc("/v1/projects/", s.handleFCMSend)
	return mux
}

func (s *fakePushState) handleOAuthToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method_not_allowed"})
		return
	}
	if err := r.ParseForm(); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
		return
	}

	s.mu.Lock()
	s.oauthReqCount++
	s.mu.Unlock()

	if fault, ok := s.consumeFault("oauth", ""); ok {
		st := fault.Status
		if st == 0 {
			st = http.StatusInternalServerError
		}
		reason := fault.Reason
		if reason == "" {
			reason = "server_error"
		}
		writeJSON(w, st, map[string]string{"error": reason})
		return
	}

	if !s.skipAuthVerify {
		if r.FormValue("grant_type") != jwtBearerGrant {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported_grant_type"})
			return
		}
		if err := s.verifyGoogleOAuthAssertion(r.FormValue("assertion")); err != nil {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid_grant", "error_description": err.Error()})
			return
		}
	}

	var raw [24]byte
	_, _ = rand.Read(raw[:])
	token := "ya29.fakepush-" + hex.EncodeToString(raw[:])

	s.mu.Lock()
	s.validTokens[token] = struct{}{}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"access_token": token,
		"token_type":   "Bearer",
		"expires_in":   3600,
	})
}

func (s *fakePushState) handleFCMSend(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{
			"error": map[string]any{"code": 405, "status": "METHOD_NOT_ALLOWED"},
		})
		return
	}

	if !s.skipAuthVerify {
		auth := r.Header.Get("Authorization")
		tok := strings.TrimPrefix(auth, "Bearer ")
		s.mu.Lock()
		_, valid := s.validTokens[tok]
		s.mu.Unlock()
		if !strings.HasPrefix(auth, "Bearer ") || !valid {
			rawBody, _ := io.ReadAll(io.LimitReader(r.Body, maxUpstreamBody+1))
			rec := recordedRequest{
				Service: "fcm",
				Proto:   r.Proto,
				Method:  r.Method,
				Path:    r.URL.Path,
				Headers: map[string]string{
					"content-type": r.Header.Get("Content-Type"),
				},
				RawBody:    string(rawBody),
				Status:     http.StatusUnauthorized,
				Reason:     "UNAUTHENTICATED",
				ReceivedAt: time.Now().UTC().Format(time.RFC3339Nano),
			}
			if json.Valid(rawBody) {
				rec.Body = append(json.RawMessage(nil), rawBody...)
			}
			s.record(rec)
			writeJSON(w, http.StatusUnauthorized, map[string]any{
				"error": map[string]any{
					"code":    401,
					"message": "Request had invalid authentication credentials.",
					"status":  "UNAUTHENTICATED",
				},
			})
			return
		}
	}

	// Expected path: /v1/projects/{project_id}/messages:send
	trimmed := strings.TrimPrefix(r.URL.Path, "/v1/projects/")
	projectID, suffix, ok := strings.Cut(trimmed, "/")
	if !ok || suffix != "messages:send" || projectID == "" {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": map[string]any{"code": 404, "message": "Endpoint not found.", "status": "NOT_FOUND"},
		})
		return
	}
	if projectID != s.fcmProjectID {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": map[string]any{"code": 404, "message": "Project not found.", "status": "NOT_FOUND"},
		})
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, maxUpstreamBody+1))
	if err != nil || len(rawBody) > maxUpstreamBody || !json.Valid(rawBody) {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]any{"code": 400, "message": "Invalid JSON body.", "status": "INVALID_ARGUMENT"},
		})
		return
	}

	var parsed struct {
		Message struct {
			Token string `json:"token"`
		} `json:"message"`
	}
	_ = json.Unmarshal(rawBody, &parsed)
	deviceToken := parsed.Message.Token

	status := http.StatusOK
	reason := ""
	if fault, ok := s.consumeFault("fcm", deviceToken); ok {
		status = fault.Status
		reason = fault.Reason
		if status == 0 {
			status = http.StatusInternalServerError
		}
	}

	rec := recordedRequest{
		Service:     "fcm",
		Proto:       r.Proto,
		Method:      r.Method,
		Path:        r.URL.Path,
		ProjectID:   projectID,
		DeviceToken: deviceToken,
		Headers: map[string]string{
			"content-type": r.Header.Get("Content-Type"),
		},
		Body:       append(json.RawMessage(nil), rawBody...),
		RawBody:    string(rawBody),
		Status:     status,
		Reason:     reason,
		ReceivedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	s.record(rec)

	if status == http.StatusOK {
		seq := s.msgSeq.Add(1)
		writeJSON(w, http.StatusOK, map[string]string{
			"name": fmt.Sprintf("projects/%s/messages/%d", projectID, seq),
		})
		return
	}

	fcmStatus := "INTERNAL"
	switch status {
	case http.StatusNotFound:
		fcmStatus = "NOT_FOUND"
	case http.StatusBadRequest:
		fcmStatus = "INVALID_ARGUMENT"
	case http.StatusTooManyRequests:
		fcmStatus = "RESOURCE_EXHAUSTED"
	case http.StatusServiceUnavailable:
		fcmStatus = "UNAVAILABLE"
	}
	errObj := map[string]any{
		"code":    status,
		"message": "Simulated FCM error",
		"status":  fcmStatus,
	}
	if reason != "" {
		errObj["details"] = []map[string]any{
			{
				"@type":     "type.googleapis.com/google.firebase.fcm.v1.FcmError",
				"errorCode": reason,
			},
		}
	}
	writeJSON(w, status, map[string]any{"error": errObj})
}

func (s *fakePushState) controlHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /requests", func(w http.ResponseWriter, r *http.Request) {
		serviceFilter := strings.TrimSpace(r.URL.Query().Get("service"))
		tokenFilter := strings.TrimSpace(r.URL.Query().Get("device_token"))

		s.mu.Lock()
		all := make([]recordedRequest, 0, len(s.requests))
		apns := make([]recordedRequest, 0)
		fcm := make([]recordedRequest, 0)
		for _, req := range s.requests {
			if serviceFilter != "" && req.Service != serviceFilter {
				continue
			}
			if tokenFilter != "" && req.DeviceToken != tokenFilter {
				continue
			}
			all = append(all, req)
			if req.Service == "apns" {
				apns = append(apns, req)
			} else if req.Service == "fcm" {
				fcm = append(fcm, req)
			}
		}
		oauthCount := s.oauthReqCount
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{
			"requests":             all,
			"apns":                 apns,
			"fcm":                  fcm,
			"oauth_token_requests": oauthCount,
		})
	})
	mux.HandleFunc("GET /apns/requests", func(w http.ResponseWriter, r *http.Request) {
		tokenFilter := strings.TrimSpace(r.URL.Query().Get("device_token"))
		s.mu.Lock()
		out := make([]recordedRequest, 0)
		for _, req := range s.requests {
			if req.Service != "apns" {
				continue
			}
			if tokenFilter != "" && req.DeviceToken != tokenFilter {
				continue
			}
			out = append(out, req)
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"requests": out})
	})
	mux.HandleFunc("GET /fcm/requests", func(w http.ResponseWriter, r *http.Request) {
		tokenFilter := strings.TrimSpace(r.URL.Query().Get("device_token"))
		s.mu.Lock()
		out := make([]recordedRequest, 0)
		for _, req := range s.requests {
			if req.Service != "fcm" {
				continue
			}
			if tokenFilter != "" && req.DeviceToken != tokenFilter {
				continue
			}
			out = append(out, req)
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"requests": out})
	})
	mux.HandleFunc("POST /faults", func(w http.ResponseWriter, r *http.Request) {
		var rule faultRule
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&rule); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		switch rule.Service {
		case "apns", "fcm", "oauth":
		default:
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "service must be apns, fcm, or oauth"})
			return
		}
		if rule.Status < 400 || rule.Status > 599 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "status must be 400..599"})
			return
		}
		if rule.Count < 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "count must be >= 0"})
			return
		}
		s.mu.Lock()
		s.faults = append(s.faults, rule)
		s.mu.Unlock()
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true})
	})
	mux.HandleFunc("DELETE /faults", func(w http.ResponseWriter, _ *http.Request) {
		s.mu.Lock()
		s.faults = nil
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("POST /reset", func(w http.ResponseWriter, _ *http.Request) {
		s.mu.Lock()
		s.requests = nil
		s.faults = nil
		s.oauthReqCount = 0
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	return mux
}

func (s *fakePushState) record(rec recordedRequest) {
	s.mu.Lock()
	s.requests = append(s.requests, rec)
	s.mu.Unlock()
}

func (s *fakePushState) consumeFault(service, deviceToken string) (faultRule, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.faults {
		f := &s.faults[i]
		if f.Service != service {
			continue
		}
		if f.DeviceToken != "" && f.DeviceToken != deviceToken {
			continue
		}
		matched := *f
		if f.Count > 0 {
			f.Count--
			if f.Count == 0 {
				s.faults = append(s.faults[:i], s.faults[i+1:]...)
			}
		}
		return matched, true
	}
	return faultRule{}, false
}

func (s *fakePushState) verifyAPNsJWT(authHeader string) error {
	var tok string
	switch {
	case strings.HasPrefix(authHeader, "bearer "):
		tok = strings.TrimPrefix(authHeader, "bearer ")
	case strings.HasPrefix(authHeader, "Bearer "):
		tok = strings.TrimPrefix(authHeader, "Bearer ")
	default:
		return fmt.Errorf("missing bearer prefix")
	}

	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return fmt.Errorf("invalid JWT structure")
	}
	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return err
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil {
		return err
	}
	if hdr.Alg != "ES256" || hdr.Kid != s.apnsKeyID {
		return fmt.Errorf("unexpected header alg=%q kid=%q", hdr.Alg, hdr.Kid)
	}

	claimsBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return err
	}
	var claims struct {
		Iss string `json:"iss"`
		Iat int64  `json:"iat"`
	}
	if err := json.Unmarshal(claimsBytes, &claims); err != nil {
		return err
	}
	if claims.Iss != s.apnsTeamID || claims.Iat <= 0 {
		return fmt.Errorf("unexpected claims iss=%q iat=%d", claims.Iss, claims.Iat)
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sigBytes) != 64 {
		return fmt.Errorf("invalid ES256 signature")
	}
	r := new(big.Int).SetBytes(sigBytes[:32])
	sv := new(big.Int).SetBytes(sigBytes[32:])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(&s.apnsKey.PublicKey, digest[:], r, sv) {
		return fmt.Errorf("ES256 signature verification failed")
	}
	return nil
}

func (s *fakePushState) verifyGoogleOAuthAssertion(assertion string) error {
	parts := strings.Split(assertion, ".")
	if len(parts) != 3 {
		return fmt.Errorf("invalid JWT assertion")
	}
	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return err
	}
	var hdr struct {
		Alg string `json:"alg"`
	}
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil || hdr.Alg != "RS256" {
		return fmt.Errorf("unsupported JWT alg")
	}

	claimsBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return err
	}
	var claims struct {
		Iss   string `json:"iss"`
		Scope string `json:"scope"`
	}
	if err := json.Unmarshal(claimsBytes, &claims); err != nil {
		return err
	}
	if claims.Iss != s.fcmClientEmail {
		return fmt.Errorf("unexpected iss %q", claims.Iss)
	}
	if !strings.Contains(claims.Scope, fcmMessagingScope) {
		return fmt.Errorf("missing required scope")
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return err
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(&s.fcmRSAKey.PublicKey, crypto.SHA256, digest[:], sigBytes); err != nil {
		return fmt.Errorf("RS256 signature verification failed")
	}
	return nil
}

func generateLoopbackTLS() (tls.Certificate, []byte, error) {
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	now := time.Now().UTC()
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Outpost FakePush Test CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(7 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return tls.Certificate{}, nil, err
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "localhost"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(7 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"localhost"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	leafKeyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		return tls.Certificate{}, nil, err
	}

	leafCertPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
	leafKeyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: leafKeyDER})
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})

	tlsCert, err := tls.X509KeyPair(leafCertPEM, leafKeyPEM)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	return tlsCert, caPEM, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
