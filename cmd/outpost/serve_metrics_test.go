package main_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

type serveLogLine struct {
	Msg  string `json:"msg"`
	Addr string `json:"addr"`
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func startServeProcess(t *testing.T, binary string, extraEnv []string) (
	cmd *exec.Cmd,
	logs <-chan serveLogLine,
	waitExit func() (error, string),
) {
	t.Helper()
	for _, entry := range extraEnv {
		if dir, ok := strings.CutPrefix(entry, "OUTPOST_DATA_DIR="); ok && dir != "" {
			dbtest.SeedMigratedDB(t, dir)
		}
	}
	cmd = exec.CommandContext(t.Context(), binary, "serve")
	cmd.Env = append(os.Environ(), extraEnv...)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	var stdoutBuf lockedBuffer
	var stderrBuf lockedBuffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		t.Fatalf("start outpost serve: %v", err)
	}

	logCh := make(chan serveLogLine, 64)
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		defer close(logCh)
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			line := scanner.Text()
			_, _ = stdoutBuf.Write([]byte(line + "\n"))
			var parsed serveLogLine
			if json.Unmarshal([]byte(line), &parsed) == nil && parsed.Msg != "" {
				logCh <- parsed
			}
		}
	}()

	var waitOnce sync.Once
	var waitErr error
	waitExit = func() (error, string) {
		waitOnce.Do(func() {
			go func() {
				for range logCh {
				}
			}()
			<-scanDone
			waitErr = cmd.Wait()
		})
		return waitErr, stdoutBuf.String() + stderrBuf.String()
	}

	t.Cleanup(func() {
		if cmd.Process != nil && cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
		}
		_, _ = waitExit()
		if t.Failed() {
			t.Logf("serve stdout:\n%s\nserve stderr:\n%s", stdoutBuf.String(), stderrBuf.String())
		}
	})

	return cmd, logCh, waitExit
}

func TestServePrometheusMetricsListener(t *testing.T) {
	t.Parallel()

	binary := sharedOutpostBinary(t)

	t.Run("opens dedicated listener on free port and shuts down cleanly on SIGTERM", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		cmd, logCh, waitExit := startServeProcess(t, binary, []string{
			"OUTPOST_DATA_DIR=" + dataDir,
			"OUTPOST_LISTEN_ADDR=127.0.0.1:0",
			"OUTPOST_PUBLIC_URL=https://127.0.0.1:8080",
			"OUTPOST_LOG_FORMAT=json",
			"OUTPOST_METRICS_ENABLED=true",
			"OUTPOST_METRICS_LISTEN_ADDR=127.0.0.1:0",
			"OUTPOST_BOOTSTRAP_ADMIN_EMAIL=",
			"OUTPOST_BOOTSTRAP_ADMIN_PASSWORD=",
		})

		var mainAddr, metricsAddr string
		for entry := range logCh {
			switch entry.Msg {
			case "listening":
				mainAddr = entry.Addr
			case "listening for prometheus metrics":
				metricsAddr = entry.Addr
			}
			if mainAddr != "" && metricsAddr != "" {
				break
			}
		}
		if mainAddr == "" || metricsAddr == "" {
			err, out := waitExit()
			t.Fatalf("expected both listening log lines, got main=%q metrics=%q (exit=%v)\n%s", mainAddr, metricsAddr, err, out)
		}
		if mainAddr == metricsAddr {
			t.Fatalf("metrics listener shared main address %q", mainAddr)
		}

		// Drain remaining log lines in the background so the stdout pipe never blocks shutdown.
		go func() {
			for range logCh {
			}
		}()

		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
		t.Cleanup(client.CloseIdleConnections)

		// Main port serves /readyz = 200 and /metrics = 404.
		readyResp, err := client.Get("http://" + mainAddr + "/readyz")
		if err != nil {
			t.Fatalf("GET main /readyz: %v", err)
		}
		readyResp.Body.Close()
		if readyResp.StatusCode != http.StatusOK {
			t.Fatalf("GET main /readyz status = %d, want 200", readyResp.StatusCode)
		}

		mainMetricsResp, err := client.Get("http://" + mainAddr + "/metrics")
		if err != nil {
			t.Fatalf("GET main /metrics: %v", err)
		}
		mainMetricsBody, _ := io.ReadAll(mainMetricsResp.Body)
		mainMetricsResp.Body.Close()
		if mainMetricsResp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET main /metrics status = %d, want 404 (body=%q)", mainMetricsResp.StatusCode, mainMetricsBody)
		}

		// Metrics port serves Prometheus text at /metrics and 404 elsewhere.
		metricsResp, err := client.Get("http://" + metricsAddr + "/metrics")
		if err != nil {
			t.Fatalf("GET metrics /metrics: %v", err)
		}
		metricsBody, _ := io.ReadAll(metricsResp.Body)
		metricsResp.Body.Close()
		if metricsResp.StatusCode != http.StatusOK {
			t.Fatalf("GET metrics /metrics status = %d, want 200 (body=%q)", metricsResp.StatusCode, metricsBody)
		}
		text := string(metricsBody)
		for _, want := range []string{
			"outpost_build_info{",
			"outpost_ready 1",
			"outpost_http_requests_total{",
			"outpost_job_queue_jobs{",
		} {
			if !strings.Contains(text, want) {
				t.Errorf("metrics output missing %q:\n%s", want, text)
			}
		}

		otherResp, err := client.Get("http://" + metricsAddr + "/readyz")
		if err != nil {
			t.Fatalf("GET metrics /readyz: %v", err)
		}
		otherResp.Body.Close()
		if otherResp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET metrics /readyz status = %d, want 404", otherResp.StatusCode)
		}

		// SIGTERM shuts down both listeners cleanly with exit code 0.
		if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatalf("send SIGTERM: %v", err)
		}
		if err, out := waitExit(); err != nil {
			t.Fatalf("outpost serve did not exit cleanly on SIGTERM: %v\n%s", err, out)
		}
	})

	t.Run("disabled by default does not bind metrics listener", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()

		// Hold a local port open; if serve tried to bind metrics.listen_addr while
		// metrics.enabled is false (default), startup would fail with address in use.
		held, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("hold port: %v", err)
		}
		defer held.Close()

		cmd, logCh, waitExit := startServeProcess(t, binary, []string{
			"OUTPOST_DATA_DIR=" + dataDir,
			"OUTPOST_LISTEN_ADDR=127.0.0.1:0",
			"OUTPOST_PUBLIC_URL=https://127.0.0.1:8080",
			"OUTPOST_LOG_FORMAT=json",
			"OUTPOST_METRICS_LISTEN_ADDR=" + held.Addr().String(),
			"OUTPOST_BOOTSTRAP_ADMIN_EMAIL=",
			"OUTPOST_BOOTSTRAP_ADMIN_PASSWORD=",
		})

		var mainAddr string
		for entry := range logCh {
			if entry.Msg == "listening for prometheus metrics" {
				t.Fatalf("unexpected metrics listener started when disabled by default: %+v", entry)
			}
			if entry.Msg == "listening" {
				mainAddr = entry.Addr
				break
			}
		}
		if mainAddr == "" {
			err, out := waitExit()
			t.Fatalf("expected main listening log line (exit=%v)\n%s", err, out)
		}
		go func() {
			for range logCh {
			}
		}()

		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
		t.Cleanup(client.CloseIdleConnections)

		resp, err := client.Get("http://" + mainAddr + "/metrics")
		if err != nil {
			t.Fatalf("GET main /metrics: %v", err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET main /metrics status = %d, want 404", resp.StatusCode)
		}

		if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatalf("send SIGTERM: %v", err)
		}
		if err, out := waitExit(); err != nil {
			t.Fatalf("outpost serve did not exit cleanly on SIGTERM: %v\n%s", err, out)
		}
	})

	t.Run("fails fast when enabled metrics port is already in use", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()

		held, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("hold port: %v", err)
		}
		defer held.Close()

		_, logCh, waitExit := startServeProcess(t, binary, []string{
			"OUTPOST_DATA_DIR=" + dataDir,
			"OUTPOST_LISTEN_ADDR=127.0.0.1:0",
			"OUTPOST_PUBLIC_URL=https://127.0.0.1:8080",
			"OUTPOST_LOG_FORMAT=json",
			"OUTPOST_METRICS_ENABLED=true",
			"OUTPOST_METRICS_LISTEN_ADDR=" + held.Addr().String(),
			"OUTPOST_BOOTSTRAP_ADMIN_EMAIL=",
			"OUTPOST_BOOTSTRAP_ADMIN_PASSWORD=",
		})
		go func() {
			for range logCh {
			}
		}()

		exitErr, out := waitExit()
		if exitErr == nil {
			t.Fatalf("expected non-zero exit when metrics port is already in use:\n%s", out)
		}
		if !strings.Contains(out, "listen metrics") {
			t.Fatalf("expected listen metrics error in output, got:\n%s", out)
		}
	})
}
