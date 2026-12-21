// Command outpost-fakepush runs a loopback-only standalone fake upstream push
// server serving APNs HTTP/2 (production & sandbox), FCM HTTP v1, and Google
// OAuth2 token endpoints alongside a JSON inspection, fault-injection, and
// reset control API. Node TLS and Playwright integration suites start it next
// to outpost-push-relay to verify zero content reaches upstream push services.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

type listeningEvent struct {
	Msg                string `json:"msg"`
	APNsURL            string `json:"apns_url"`
	APNsSandboxURL     string `json:"apns_sandbox_url"`
	FCMURL             string `json:"fcm_url"`
	OAuthTokenURL      string `json:"oauth_token_url"`
	ControlURL         string `json:"control_url"`
	CAFile             string `json:"ca_file"`
	APNsKeyFile        string `json:"apns_key_file"`
	APNsTeamID         string `json:"apns_team_id"`
	APNsKeyID          string `json:"apns_key_id"`
	FCMCredentialsFile string `json:"fcm_credentials_file"`
	FCMProjectID       string `json:"fcm_project_id"`
}

func main() {
	if err := run(context.Background(), os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "outpost-fakepush: %v\n", err)
		os.Exit(1)
	}
}

func run(parentCtx context.Context, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("outpost-fakepush", flag.ContinueOnError)
	apnsAddr := fs.String("apns-addr", "127.0.0.1:0", "loopback HTTPS HTTP/2 address for fake APNs production endpoint")
	apnsSandboxAddr := fs.String("apns-sandbox-addr", "127.0.0.1:0", "loopback HTTPS HTTP/2 address for fake APNs development/sandbox endpoint")
	fcmAddr := fs.String("fcm-addr", "127.0.0.1:0", "loopback HTTPS address for fake FCM HTTP v1 and Google OAuth2 token endpoints")
	controlAddr := fs.String("control-addr", "127.0.0.1:0", "loopback HTTP address for JSON inspection/fault/reset control API")
	artifactsDir := fs.String("artifacts-dir", "", "optional directory to write ca.pem, apns.p8, and fcm-service-account.json (defaults to a temp dir cleaned up on exit)")
	apnsTeamID := fs.String("apns-team-id", "TESTTEAM01", "fake APNs Team ID for JWT verification")
	apnsKeyID := fs.String("apns-key-id", "TESTKEY001", "fake APNs Key ID for JWT verification")
	fcmProjectID := fs.String("fcm-project-id", "outpost-test-project", "fake FCM/GCP project ID")
	skipAuthVerify := fs.Bool("skip-auth-verify", false, "skip JWT/OAuth2 signature checks on fake upstream endpoints")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if err := requireLoopbackListenAddr(*apnsAddr); err != nil {
		return fmt.Errorf("-apns-addr: %w", err)
	}
	if err := requireLoopbackListenAddr(*apnsSandboxAddr); err != nil {
		return fmt.Errorf("-apns-sandbox-addr: %w", err)
	}
	if err := requireLoopbackListenAddr(*fcmAddr); err != nil {
		return fmt.Errorf("-fcm-addr: %w", err)
	}
	if err := requireLoopbackListenAddr(*controlAddr); err != nil {
		return fmt.Errorf("-control-addr: %w", err)
	}

	state, apnsKeyPEM, err := newFakePushState(
		strings.TrimSpace(*apnsTeamID),
		strings.TrimSpace(*apnsKeyID),
		strings.TrimSpace(*fcmProjectID),
		*skipAuthVerify,
	)
	if err != nil {
		return err
	}

	tlsCert, caPEM, err := generateLoopbackTLS()
	if err != nil {
		return fmt.Errorf("generate loopback TLS: %w", err)
	}

	apnsTLSConfig := &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{tlsCert},
		NextProtos:   []string{"h2"},
	}
	fcmTLSConfig := &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{tlsCert},
		NextProtos:   []string{"h2", "http/1.1"},
	}

	apnsLn, err := net.Listen("tcp", *apnsAddr)
	if err != nil {
		return fmt.Errorf("listen apns: %w", err)
	}
	defer func() { _ = apnsLn.Close() }()

	apnsSandboxLn, err := net.Listen("tcp", *apnsSandboxAddr)
	if err != nil {
		return fmt.Errorf("listen apns sandbox: %w", err)
	}
	defer func() { _ = apnsSandboxLn.Close() }()

	fcmLn, err := net.Listen("tcp", *fcmAddr)
	if err != nil {
		return fmt.Errorf("listen fcm: %w", err)
	}
	defer func() { _ = fcmLn.Close() }()

	controlLn, err := net.Listen("tcp", *controlAddr)
	if err != nil {
		return fmt.Errorf("listen control: %w", err)
	}
	defer func() { _ = controlLn.Close() }()

	outDir := strings.TrimSpace(*artifactsDir)
	cleanupDir := false
	if outDir == "" {
		tmp, err := os.MkdirTemp("", "outpost-fakepush-*")
		if err != nil {
			return fmt.Errorf("create temp artifacts dir: %w", err)
		}
		outDir = tmp
		cleanupDir = true
	} else {
		if err := os.MkdirAll(outDir, 0o700); err != nil {
			return fmt.Errorf("create artifacts dir: %w", err)
		}
	}
	if cleanupDir {
		defer func() { _ = os.RemoveAll(outDir) }()
	}

	apnsURL := "https://" + apnsLn.Addr().String()
	apnsSandboxURL := "https://" + apnsSandboxLn.Addr().String()
	fcmURL := "https://" + fcmLn.Addr().String()
	oauthTokenURL := fcmURL + "/oauth2/token"
	controlURL := "http://" + controlLn.Addr().String()

	caFile := filepath.Join(outDir, "ca.pem")
	if err := os.WriteFile(caFile, caPEM, 0o600); err != nil {
		return fmt.Errorf("write ca.pem: %w", err)
	}
	apnsKeyFile := filepath.Join(outDir, "apns.p8")
	if err := os.WriteFile(apnsKeyFile, apnsKeyPEM, 0o600); err != nil {
		return fmt.Errorf("write apns.p8: %w", err)
	}
	fcmSAJSON, err := state.fcmServiceAccountJSON(oauthTokenURL)
	if err != nil {
		return fmt.Errorf("generate fcm service account json: %w", err)
	}
	fcmCredsFile := filepath.Join(outDir, "fcm-service-account.json")
	if err := os.WriteFile(fcmCredsFile, fcmSAJSON, 0o600); err != nil {
		return fmt.Errorf("write fcm-service-account.json: %w", err)
	}

	var h2Only http.Protocols
	h2Only.SetHTTP2(true)

	apnsSrv := &http.Server{
		Handler:           state.apnsHandler("production"),
		Protocols:         &h2Only,
		ReadHeaderTimeout: 5 * time.Second,
	}
	apnsSandboxSrv := &http.Server{
		Handler:           state.apnsHandler("development"),
		Protocols:         &h2Only,
		ReadHeaderTimeout: 5 * time.Second,
	}
	fcmSrv := &http.Server{
		Handler:           state.fcmAndOAuthHandler(),
		ReadHeaderTimeout: 5 * time.Second,
	}
	controlSrv := &http.Server{
		Handler:           state.controlHandler(),
		ReadHeaderTimeout: 5 * time.Second,
	}
	controlSrv.SetKeepAlivesEnabled(false)

	go func() { _ = apnsSrv.Serve(tls.NewListener(apnsLn, apnsTLSConfig)) }()
	go func() { _ = apnsSandboxSrv.Serve(tls.NewListener(apnsSandboxLn, apnsTLSConfig)) }()
	go func() { _ = fcmSrv.Serve(tls.NewListener(fcmLn, fcmTLSConfig)) }()
	go func() { _ = controlSrv.Serve(controlLn) }()

	ev := listeningEvent{
		Msg:                "listening",
		APNsURL:            apnsURL,
		APNsSandboxURL:     apnsSandboxURL,
		FCMURL:             fcmURL,
		OAuthTokenURL:      oauthTokenURL,
		ControlURL:         controlURL,
		CAFile:             caFile,
		APNsKeyFile:        apnsKeyFile,
		APNsTeamID:         state.apnsTeamID,
		APNsKeyID:          state.apnsKeyID,
		FCMCredentialsFile: fcmCredsFile,
		FCMProjectID:       state.fcmProjectID,
	}
	if err := json.NewEncoder(stdout).Encode(ev); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(parentCtx, syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = controlSrv.Shutdown(shutdownCtx)
	_ = fcmSrv.Shutdown(shutdownCtx)
	_ = apnsSandboxSrv.Shutdown(shutdownCtx)
	_ = apnsSrv.Shutdown(shutdownCtx)
	return nil
}

func requireLoopbackListenAddr(addr string) error {
	host, _, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return fmt.Errorf("invalid host:port %q", addr)
	}
	if strings.EqualFold(host, "localhost") {
		return nil
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.Unmap().IsLoopback() {
		return fmt.Errorf("listen address %q must be loopback (127.0.0.1, ::1, or localhost)", addr)
	}
	return nil
}
