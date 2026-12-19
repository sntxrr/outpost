package main_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

func TestServeDirectTLS(t *testing.T) {
	t.Parallel()

	binary := sharedOutpostBinary(t)

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	rotatedKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	initial := serveCertificate(t, key, 1)
	renewed := serveCertificate(t, key, 2)
	rotated := serveCertificate(t, rotatedKey, 3)
	certOnly := serveCertificate(t, rotatedKey, 4)
	roots := x509.NewCertPool()
	for _, cert := range [][]byte{initial, renewed, rotated, certOnly} {
		if !roots.AppendCertsFromPEM(cert) {
			t.Fatal("load test certificate")
		}
	}

	t.Run("reload and SIGTERM", func(t *testing.T) {
		target := startDirectTLS(t, binary, initial, key, roots)
		target.checkCertificate(t, 1)

		// Preserve the mtime so only SIGHUP can trigger this renewal.
		target.writeCertificate(t, renewed, target.certMtime)
		if err := target.cmd.Process.Signal(syscall.SIGHUP); err != nil {
			t.Fatal(err)
		}
		target.waitForCertificate(t, 1, 2)

		// A mismatched pair during renewal keeps serving the last good certificate.
		target.writeCertificate(t, rotated, target.certMtime.Add(time.Minute))
		target.waitForReloadFailure(t, 2)
		writeTLSKey(t, target.keyFile, rotatedKey, target.certMtime.Add(time.Minute))
		target.waitForCertificate(t, 2, 3)

		// A cert-only mtime change must work as well.
		target.writeCertificate(t, certOnly, target.certMtime.Add(2*time.Minute))
		target.waitForCertificate(t, 3, 4)
		target.verifyShutdown(t, syscall.SIGTERM)
	})

	t.Run("SIGINT", func(t *testing.T) {
		target := startDirectTLS(t, binary, initial, key, roots)
		target.verifyShutdown(t, syscall.SIGINT)
	})

	t.Run("process deadline", func(t *testing.T) {
		verifyProcessShutdownDeadline(t, binary)
	})
}

func verifyProcessShutdownDeadline(t *testing.T, binary string) {
	t.Helper()
	// Keep a real config read blocked across SIGTERM to test the process-level
	// limit independently of whether blocked application work honors cancellation.
	path := filepath.Join(t.TempDir(), "blocked-config.toml")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "serve", "--config", path)
	var output bytes.Buffer
	cmd.Stderr = &output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()

	var pipe *os.File
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		var err error
		pipe, err = os.OpenFile(path, os.O_WRONLY|syscall.O_NONBLOCK, 0)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.ENXIO) || ctx.Err() != nil {
			t.Fatalf("wait for the binary to open its config: %v", err)
		}
		select {
		case <-ctx.Done():
			t.Fatalf("wait for the binary to open its config: %v", ctx.Err())
		case <-ticker.C:
		}
	}
	defer pipe.Close()
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	err := cmd.Wait()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 ||
		!strings.Contains(output.String(), "outpost shutdown deadline exceeded") {
		t.Fatalf("expected a bounded CLI shutdown error, got %v: %s", err, output.String())
	}
}

type tlsSubprocess struct {
	cmd          *exec.Cmd
	exited       chan struct{}
	exitErr      error
	output       *lockedBuffer
	addr         string
	client       *http.Client
	streamClient *http.Client
	tlsConfig    *tls.Config
	certFile     string
	keyFile      string
	certMtime    time.Time
}

func startDirectTLS(t *testing.T, binary string, cert []byte, key *ecdsa.PrivateKey, roots *x509.CertPool) *tlsSubprocess {
	t.Helper()
	dir := t.TempDir()
	dbtest.SeedMigratedDB(t, dir)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 120*time.Second)
	t.Cleanup(cancel)
	config := &tls.Config{RootCAs: roots, ServerName: "127.0.0.1", MinVersion: tls.VersionTLS12}
	transport := &http.Transport{TLSClientConfig: config, DisableKeepAlives: true}
	t.Cleanup(transport.CloseIdleConnections)
	output := &lockedBuffer{}
	target := &tlsSubprocess{
		cmd:          exec.CommandContext(ctx, binary, "serve"),
		exited:       make(chan struct{}),
		output:       output,
		addr:         addr,
		client:       &http.Client{Transport: transport, Timeout: 15 * time.Second},
		streamClient: &http.Client{Transport: transport},
		tlsConfig:    config,
		certFile:     filepath.Join(dir, "tls.crt"),
		keyFile:      filepath.Join(dir, "tls.key"),
		certMtime:    time.Now().Truncate(time.Second),
	}
	target.writeCertificate(t, cert, target.certMtime)
	writeTLSKey(t, target.keyFile, key, target.certMtime)
	target.cmd.Env = append(os.Environ(),
		"OUTPOST_LISTEN_ADDR="+addr,
		"OUTPOST_PUBLIC_URL=https://"+addr,
		"OUTPOST_DATA_DIR="+dir,
		"OUTPOST_TLS_CERT_FILE="+target.certFile,
		"OUTPOST_TLS_KEY_FILE="+target.keyFile,
		"OUTPOST_BOOTSTRAP_ADMIN_EMAIL=",
		"OUTPOST_BOOTSTRAP_ADMIN_PASSWORD=",
	)
	target.cmd.Stdout = output
	target.cmd.Stderr = output
	if err := target.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() {
		target.exitErr = target.cmd.Wait()
		close(target.exited)
	}()
	t.Cleanup(func() {
		select {
		case <-target.exited:
		default:
			_ = target.cmd.Process.Kill()
			<-target.exited
		}
		if t.Failed() {
			t.Log(output.String())
		}
	})
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	var lastErr error
	for {
		select {
		case <-target.exited:
			t.Fatalf("direct TLS process exited before becoming ready: %v", target.exitErr)
		default:
		}
		reqCtx, reqCancel := context.WithTimeout(ctx, 10*time.Second)
		req, reqErr := http.NewRequestWithContext(reqCtx, http.MethodGet, "https://"+addr+"/readyz", nil)
		if reqErr != nil {
			reqCancel()
			t.Fatal(reqErr)
		}
		resp, err := target.streamClient.Do(req)
		reqCancel()
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return target
			}
			lastErr = fmt.Errorf("status %d", resp.StatusCode)
		} else {
			lastErr = err
		}
		select {
		case <-target.exited:
			t.Fatalf("direct TLS process exited before becoming ready: %v", target.exitErr)
		case <-timer.C:
			t.Fatalf("direct TLS did not become ready: %v", lastErr)
		case <-ticker.C:
		}
	}
}

func (s *tlsSubprocess) checkCertificate(t *testing.T, acceptable ...int64) int64 {
	t.Helper()
	resp, err := s.client.Get("https://" + s.addr + "/api/v1/meta")
	if err != nil {
		select {
		case <-s.exited:
			t.Fatalf("direct TLS process exited during certificate rotation: %v", s.exitErr)
		default:
		}
		t.Fatalf("HTTPS request during certificate rotation: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Strict-Transport-Security") != "" {
		t.Fatalf("HTTPS loopback meta returned %d and HSTS %q (want empty HSTS on loopback)", resp.StatusCode, resp.Header.Get("Strict-Transport-Security"))
	}
	serial := resp.TLS.PeerCertificates[0].SerialNumber.Int64()
	for _, want := range acceptable {
		if serial == want {
			return serial
		}
	}
	t.Fatalf("certificate serial %d, want one of %v", serial, acceptable)
	return 0
}

func (s *tlsSubprocess) waitForReloadFailure(t *testing.T, keep int64) {
	t.Helper()
	timer := time.NewTimer(20 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-s.exited:
			t.Fatalf("direct TLS process exited during mismatched certificate reload: %v", s.exitErr)
		default:
		}
		s.checkCertificate(t, keep)
		if strings.Contains(s.output.String(), "direct TLS certificate reload failed; keeping the previous certificate") {
			s.checkCertificate(t, keep)
			return
		}
		select {
		case <-s.exited:
			t.Fatalf("direct TLS process exited during mismatched certificate reload: %v", s.exitErr)
		case <-timer.C:
			t.Fatalf("direct TLS did not log mismatched certificate reload failure while keeping certificate %d", keep)
		case <-ticker.C:
		}
	}
}

func (s *tlsSubprocess) waitForCertificate(t *testing.T, old, want int64) {
	t.Helper()
	timer := time.NewTimer(20 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-s.exited:
			t.Fatalf("direct TLS process exited while waiting for certificate %d: %v", want, s.exitErr)
		default:
		}
		if s.checkCertificate(t, old, want) == want {
			return
		}
		select {
		case <-s.exited:
			t.Fatalf("direct TLS process exited while waiting for certificate %d: %v", want, s.exitErr)
		case <-timer.C:
			t.Fatalf("certificate %d did not replace certificate %d", want, old)
		case <-ticker.C:
		}
	}
}

func (s *tlsSubprocess) verifyShutdown(t *testing.T, stop os.Signal) {
	t.Helper()
	baseURL := "https://" + s.addr
	setup, err := s.client.Post(baseURL+"/api/v1/auth/setup", "application/json", strings.NewReader(
		`{"email":"tls@example.test","username":"tlsadmin","password":"a long test password"}`))
	if err != nil {
		t.Fatal(err)
	}
	setup.Body.Close()
	var session *http.Cookie
	for _, cookie := range setup.Cookies() {
		if cookie.Name == auth.HostSessionCookieName {
			session = cookie
		}
		if cookie.Name == auth.SessionCookieName {
			t.Fatalf("HTTPS setup unexpectedly issued legacy %s cookie", auth.SessionCookieName)
		}
	}
	if setup.StatusCode != http.StatusCreated || session == nil || !session.Secure || !session.HttpOnly ||
		session.SameSite != http.SameSiteLaxMode || session.Path != "/" || session.Domain != "" {
		t.Fatalf("HTTPS setup returned %d with cookie %+v, expected %s with Secure/HttpOnly/SameSite=Lax/Path=/ and empty Domain",
			setup.StatusCode, session, auth.HostSessionCookieName)
	}

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, baseURL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(session)
	stream, err := s.streamClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK || stream.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("open SSE before shutdown: %d", stream.StatusCode)
	}

	// 100 Continue confirms an HTTP handler is already waiting for this request body.
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 10 * time.Second}, "tcp", s.addr, s.tlsConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(20 * time.Second)); err != nil {
		t.Fatal(err)
	}
	const payload = `{"identifier":"tlsadmin","password":"a long test password"}`
	if _, err := fmt.Fprintf(conn, "POST /api/v1/auth/login HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n", s.addr, len(payload)); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(conn)
	readStatus := func(want int) {
		t.Helper()
		resp, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("in-flight login status %d, want %d", resp.StatusCode, want)
		}
		if _, err := io.Copy(io.Discard, resp.Body); err != nil {
			t.Fatal(err)
		}
	}

	readStatus(http.StatusContinue)
	if err := s.cmd.Process.Signal(stop); err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(io.Discard, stream.Body); err != nil {
		t.Fatalf("shutdown did not close SSE cleanly: %v", err)
	}
	if _, err := io.WriteString(conn, payload); err != nil {
		t.Fatal(err)
	}
	readStatus(http.StatusOK)
	<-s.exited
	if s.exitErr != nil {
		t.Fatalf("Outpost did not exit cleanly after %v: %v", stop, s.exitErr)
	}
}

func serveCertificate(t *testing.T, key *ecdsa.PrivateKey, serial int64) []byte {
	t.Helper()
	cert := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		NotBefore:    time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")},
		KeyUsage:    x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func (s *tlsSubprocess) writeCertificate(t *testing.T, cert []byte, mtime time.Time) {
	t.Helper()
	writeTLSFile(t, s.certFile, cert, mtime)
}

func writeTLSKey(t *testing.T, path string, key *ecdsa.PrivateKey, mtime time.Time) {
	t.Helper()
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	writeTLSFile(t, path, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}), mtime)
}

func writeTLSFile(t *testing.T, path string, data []byte, mtime time.Time) {
	t.Helper()
	replacement := path + ".new"
	if err := os.WriteFile(replacement, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(replacement, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, path); err != nil {
		t.Fatal(err)
	}
}
