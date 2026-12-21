// Command outpost-push-relay runs the standalone zero-content Outpost Push
// Relay HTTP/HTTPS server, forwarding validated /v1/ requests directly to
// Apple APNs HTTP/2 and Google FCM HTTP v1.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	defaultDeviceMaxAge   = pushrelay.DefaultDeviceMaxAge
	defaultInstanceMaxAge = pushrelay.DefaultInstanceMaxAge
	defaultPruneInterval  = pushrelay.DefaultPruneInterval
)

type listeningEvent struct {
	Msg       string `json:"msg"`
	Addr      string `json:"addr"`
	URL       string `json:"url"`
	TLS       bool   `json:"tls"`
	CAFile    string `json:"ca_file,omitempty"`
	AdminAddr string `json:"admin_addr,omitempty"`
	AdminURL  string `json:"admin_url,omitempty"`
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "outpost-push-relay: %v\n", err)
		os.Exit(1)
	}
}

func envOrDefault(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envBoolOrDefault(key string, def bool) (bool, error) {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def, nil
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return false, fmt.Errorf("invalid %s=%q: %w", key, v, err)
	}
	return b, nil
}

func envIntOrDefault(key string, def int) (int, error) {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return 0, fmt.Errorf("invalid %s=%q: %w", key, v, err)
	}
	return n, nil
}

func envDurationOrDefault(key string, def time.Duration) (time.Duration, error) {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return 0, fmt.Errorf("invalid %s=%q: %w", key, v, err)
	}
	return d, nil
}

func run(parentCtx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		switch args[0] {
		case "serve":
			return runServe(parentCtx, args[1:], stdout, stderr)
		case "revoke":
			return runRevoke(parentCtx, args[1:], stdout, stderr)
		case "unrevoke":
			return runUnrevoke(parentCtx, args[1:], stdout, stderr)
		case "notice":
			return runNotice(parentCtx, args[1:], stdout, stderr)
		case "diagnostics":
			return runDiagnostics(parentCtx, args[1:], stdout, stderr)
		case "metrics":
			return runMetrics(parentCtx, args[1:], stdout, stderr)
		case "prune":
			return runPrune(parentCtx, args[1:], stdout, stderr)
		case "help":
			printUsage(stdout)
			return nil
		default:
			printUsage(stderr)
			return fmt.Errorf("unknown command %q", args[0])
		}
	}
	return runServe(parentCtx, args, stdout, stderr)
}

func runServe(parentCtx context.Context, args []string, stdout, stderr io.Writer) error {
	defaultTLSSelfSigned, err := envBoolOrDefault("OUTPOST_PUSH_RELAY_TLS_SELF_SIGNED", false)
	if err != nil {
		return err
	}
	defaultAllowInsecure, err := envBoolOrDefault("OUTPOST_PUSH_RELAY_ALLOW_INSECURE_NON_LOOPBACK", false)
	if err != nil {
		return err
	}
	defaultTrustProxy, err := envBoolOrDefault("OUTPOST_PUSH_RELAY_TRUST_PROXY_HEADERS", false)
	if err != nil {
		return err
	}
	defaultTrustedHops, err := envIntOrDefault("OUTPOST_PUSH_RELAY_TRUSTED_PROXY_HOPS", 0)
	if err != nil {
		return err
	}
	defaultPrune, err := envDurationOrDefault("OUTPOST_PUSH_RELAY_PRUNE_INTERVAL", defaultPruneInterval)
	if err != nil {
		return err
	}

	fs := flag.NewFlagSet("outpost-push-relay", flag.ContinueOnError)
	fs.SetOutput(stderr)

	listenAddr := fs.String("listen", envOrDefault("OUTPOST_PUSH_RELAY_LISTEN", "127.0.0.1:8080"), "listen address (host:port)")
	dbPath := fs.String("db", envOrDefault("OUTPOST_PUSH_RELAY_DB", "./push-relay.db"), "SQLite database path")

	adminListen := fs.String("admin-listen", envOrDefault("OUTPOST_PUSH_RELAY_ADMIN_LISTEN", ""), "optional plaintext HTTP operator admin/metrics listen address (e.g. 127.0.0.1:9090); disabled when empty")
	adminToken := fs.String("admin-token", envOrDefault("OUTPOST_PUSH_RELAY_ADMIN_TOKEN", ""), "optional bearer token protecting -admin-listen (required if non-loopback)")
	adminTokenFile := fs.String("admin-token-file", envOrDefault("OUTPOST_PUSH_RELAY_ADMIN_TOKEN_FILE", ""), "optional file containing bearer token protecting -admin-listen")

	tlsCert := fs.String("tls-cert", envOrDefault("OUTPOST_PUSH_RELAY_TLS_CERT", ""), "path to TLS certificate PEM")
	tlsKey := fs.String("tls-key", envOrDefault("OUTPOST_PUSH_RELAY_TLS_KEY", ""), "path to TLS private key PEM")
	tlsSelfSigned := fs.Bool("tls-self-signed", defaultTLSSelfSigned, "generate ephemeral loopback TLS certificate for local testing")
	tlsCAOut := fs.String("tls-ca-out", envOrDefault("OUTPOST_PUSH_RELAY_TLS_CA_OUT", ""), "optional file path to write self-signed CA PEM")
	allowInsecureNonLoopback := fs.Bool("allow-insecure-non-loopback", defaultAllowInsecure, "allow binding a non-loopback address without TLS (e.g. behind a TLS-terminating reverse proxy)")

	trustProxyHeaders := fs.Bool("trust-proxy-headers", defaultTrustProxy, "trust X-Forwarded-For / X-Real-IP headers from reverse proxies for in-memory rate limiting")
	trustedProxyHops := fs.Int("trusted-proxy-hops", defaultTrustedHops, "number of trusted reverse proxy hops")
	pruneInterval := fs.Duration("prune-interval", defaultPrune, "interval for pruning inactive devices (90d) and quiet instances (30d); 0 disables")

	apnsKeyFile := fs.String("apns-key-file", envOrDefault("OUTPOST_PUSH_RELAY_APNS_KEY_FILE", ""), "path to Apple APNs .p8 ECDSA P-256 private key PEM")
	apnsTeamID := fs.String("apns-team-id", envOrDefault("OUTPOST_PUSH_RELAY_APNS_TEAM_ID", ""), "Apple Developer Team ID")
	apnsKeyID := fs.String("apns-key-id", envOrDefault("OUTPOST_PUSH_RELAY_APNS_KEY_ID", ""), "Apple APNs Key ID")
	apnsBundleIDs := fs.String("apns-bundle-ids", envOrDefault("OUTPOST_PUSH_RELAY_APNS_BUNDLE_IDS", ""), "comma-separated allowed iOS bundle IDs")
	apnsProdURL := fs.String("apns-production-url", envOrDefault("OUTPOST_PUSH_RELAY_APNS_PRODUCTION_URL", ""), "optional APNs production base URL override")
	apnsDevURL := fs.String("apns-development-url", envOrDefault("OUTPOST_PUSH_RELAY_APNS_DEVELOPMENT_URL", ""), "optional APNs development/sandbox base URL override")
	apnsCAFile := fs.String("apns-ca-file", envOrDefault("OUTPOST_PUSH_RELAY_APNS_CA_FILE", ""), "optional CA PEM file for APNs TLS verification")

	fcmCredsFile := fs.String("fcm-credentials-file", envOrDefault("OUTPOST_PUSH_RELAY_FCM_CREDENTIALS_FILE", ""), "path to Google service account JSON credentials for FCM HTTP v1")
	fcmProjectID := fs.String("fcm-project-id", envOrDefault("OUTPOST_PUSH_RELAY_FCM_PROJECT_ID", ""), "optional Firebase/GCP project ID override")
	fcmPackageIDs := fs.String("fcm-package-ids", envOrDefault("OUTPOST_PUSH_RELAY_FCM_PACKAGE_IDS", ""), "comma-separated allowed Android package IDs")
	fcmEndpoint := fs.String("fcm-endpoint", envOrDefault("OUTPOST_PUSH_RELAY_FCM_ENDPOINT", ""), "optional FCM HTTP v1 base URL override")
	fcmCAFile := fs.String("fcm-ca-file", envOrDefault("OUTPOST_PUSH_RELAY_FCM_CA_FILE", ""), "optional CA PEM file for FCM and OAuth TLS verification")

	upstreamCAFile := fs.String("upstream-ca-file", envOrDefault("OUTPOST_PUSH_RELAY_UPSTREAM_CA_FILE", ""), "optional shared CA PEM file for APNs and FCM TLS verification")

	if err := fs.Parse(args); err != nil {
		return err
	}

	// Validate TLS vs loopback safety.
	hasCert := strings.TrimSpace(*tlsCert) != ""
	hasKey := strings.TrimSpace(*tlsKey) != ""
	if hasCert != hasKey {
		return errors.New("-tls-cert and -tls-key must both be set")
	}
	if *tlsSelfSigned && hasCert {
		return errors.New("-tls-self-signed cannot be combined with -tls-cert/-tls-key")
	}
	if *tlsSelfSigned && !isLoopbackListenAddr(*listenAddr) {
		return fmt.Errorf("-tls-self-signed requires a loopback -listen address (got %q)", *listenAddr)
	}
	useTLS := hasCert || *tlsSelfSigned

	if !useTLS && !*allowInsecureNonLoopback && !isLoopbackListenAddr(*listenAddr) {
		return fmt.Errorf("-listen %q is non-loopback without TLS; configure -tls-cert/-tls-key or pass -allow-insecure-non-loopback behind a TLS proxy", *listenAddr)
	}

	// Validate optional admin/metrics listener configuration only when enabled.
	var resolvedAdminToken string
	adminAddrCfg := strings.TrimSpace(*adminListen)
	if adminAddrCfg != "" {
		resolvedAdminToken, err = resolveAdminToken(*adminToken, *adminTokenFile)
		if err != nil {
			return err
		}
		if resolvedAdminToken == "" && !isLoopbackListenAddr(adminAddrCfg) {
			return fmt.Errorf("-admin-listen %q is non-loopback without -admin-token/-admin-token-file", adminAddrCfg)
		}
	}

	// Load optional shared upstream CA pool.
	var sharedCA *x509.CertPool
	if p := strings.TrimSpace(*upstreamCAFile); p != "" {
		var err error
		sharedCA, err = pushrelay.LoadRootCAsFromFile(p)
		if err != nil {
			return fmt.Errorf("-upstream-ca-file: %w", err)
		}
	}

	clk := clock.RealClock{}
	allowedAppIDs := make(map[string][]string)

	// Configure APNs sender if any APNs flag is supplied.
	var iosSender pushrelay.UpstreamSender
	apnsAny := strings.TrimSpace(*apnsKeyFile) != "" ||
		strings.TrimSpace(*apnsTeamID) != "" ||
		strings.TrimSpace(*apnsKeyID) != "" ||
		strings.TrimSpace(*apnsBundleIDs) != ""
	if apnsAny {
		keyPath := strings.TrimSpace(*apnsKeyFile)
		if keyPath == "" {
			return errors.New("APNs configuration requires -apns-key-file")
		}
		keyPEM, err := os.ReadFile(keyPath)
		if err != nil {
			return fmt.Errorf("read -apns-key-file: %w", err)
		}
		bundles := splitCSV(*apnsBundleIDs)
		if len(bundles) == 0 {
			return errors.New("APNs configuration requires -apns-bundle-ids")
		}
		caPool := sharedCA
		if p := strings.TrimSpace(*apnsCAFile); p != "" {
			caPool, err = pushrelay.LoadRootCAsFromFile(p)
			if err != nil {
				return fmt.Errorf("-apns-ca-file: %w", err)
			}
		}
		apnsClient, err := pushrelay.NewAPNsClient(pushrelay.APNsConfig{
			KeyPEM:           keyPEM,
			TeamID:           *apnsTeamID,
			KeyID:            *apnsKeyID,
			AllowedBundleIDs: bundles,
			ProductionURL:    *apnsProdURL,
			DevelopmentURL:   *apnsDevURL,
			RootCAs:          caPool,
			Clock:            clk,
		})
		if err != nil {
			return fmt.Errorf("configure APNs client: %w", err)
		}
		iosSender = apnsClient
		allowedAppIDs[wire.PlatformIOS] = bundles
	}

	// Configure FCM sender if any FCM flag is supplied.
	var androidSender pushrelay.UpstreamSender
	fcmAny := strings.TrimSpace(*fcmCredsFile) != "" ||
		strings.TrimSpace(*fcmPackageIDs) != "" ||
		strings.TrimSpace(*fcmProjectID) != ""
	if fcmAny {
		credsPath := strings.TrimSpace(*fcmCredsFile)
		if credsPath == "" {
			return errors.New("FCM configuration requires -fcm-credentials-file")
		}
		credsJSON, err := os.ReadFile(credsPath)
		if err != nil {
			return fmt.Errorf("read -fcm-credentials-file: %w", err)
		}
		pkgs := splitCSV(*fcmPackageIDs)
		if len(pkgs) == 0 {
			return errors.New("FCM configuration requires -fcm-package-ids")
		}
		caPool := sharedCA
		if p := strings.TrimSpace(*fcmCAFile); p != "" {
			caPool, err = pushrelay.LoadRootCAsFromFile(p)
			if err != nil {
				return fmt.Errorf("-fcm-ca-file: %w", err)
			}
		}
		fcmClient, err := pushrelay.NewFCMClient(pushrelay.FCMConfig{
			ServiceAccountJSON: credsJSON,
			ProjectID:          *fcmProjectID,
			AllowedPackageIDs:  pkgs,
			Endpoint:           *fcmEndpoint,
			RootCAs:            caPool,
		})
		if err != nil {
			return fmt.Errorf("configure FCM client: %w", err)
		}
		androidSender = fcmClient
		allowedAppIDs[wire.PlatformAndroid] = pkgs
	}

	// Open SQLite store.
	store, err := pushrelay.OpenStore(parentCtx, pushrelay.StoreOptions{
		DBPath: *dbPath,
		Clock:  clk,
	})
	if err != nil {
		return fmt.Errorf("open store: %w", err)
	}
	defer func() { _ = store.Close() }()

	logger := slog.New(slog.NewJSONHandler(stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	metrics := pushrelay.NewMetrics(pushrelay.MetricsConfig{
		Store:  store,
		Clock:  clk,
		Logger: logger,
	})

	var sender pushrelay.UpstreamSender
	if iosSender != nil || androidSender != nil {
		sender = pushrelay.NewPlatformRouter(iosSender, androidSender)
	}

	relayServer := pushrelay.NewServer(pushrelay.ServerConfig{
		Store:             store,
		Clock:             clk,
		Sender:            sender,
		Logger:            logger,
		Metrics:           metrics,
		TrustProxyHeaders: *trustProxyHeaders,
		TrustedProxyHops:  *trustedProxyHops,
		AllowedAppIDs:     allowedAppIDs,
	})

	rootMux := http.NewServeMux()
	healthHandler := func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte(`{"status":"ok"}` + "\n"))
		}
	}
	rootMux.HandleFunc("/healthz", healthHandler)
	rootMux.HandleFunc("/readyz", healthHandler)
	rootMux.Handle("/", relayServer)

	// Prepare TLS configuration if requested.
	var (
		tlsConfig     *tls.Config
		caFilePath    string
		cleanupCAFile bool
	)
	if hasCert {
		cert, err := tls.LoadX509KeyPair(*tlsCert, *tlsKey)
		if err != nil {
			return fmt.Errorf("load TLS keypair: %w", err)
		}
		tlsConfig = &tls.Config{
			MinVersion:   tls.VersionTLS12,
			Certificates: []tls.Certificate{cert},
			NextProtos:   []string{"h2", "http/1.1"},
		}
	} else if *tlsSelfSigned {
		cert, caPEM, err := generateLoopbackSelfSignedTLS()
		if err != nil {
			return fmt.Errorf("generate self-signed TLS: %w", err)
		}
		tlsConfig = &tls.Config{
			MinVersion:   tls.VersionTLS12,
			Certificates: []tls.Certificate{cert},
			NextProtos:   []string{"h2", "http/1.1"},
		}
		caOut := strings.TrimSpace(*tlsCAOut)
		if caOut == "" {
			tmpFile, err := os.CreateTemp("", "outpost-push-relay-ca-*.pem")
			if err != nil {
				return fmt.Errorf("create temp CA file: %w", err)
			}
			caOut = tmpFile.Name()
			if _, err := tmpFile.Write(caPEM); err != nil {
				_ = tmpFile.Close()
				_ = os.Remove(caOut)
				return fmt.Errorf("write temp CA file: %w", err)
			}
			if err := tmpFile.Close(); err != nil {
				_ = os.Remove(caOut)
				return fmt.Errorf("close temp CA file: %w", err)
			}
			cleanupCAFile = true
		} else {
			if err := os.WriteFile(caOut, caPEM, 0o600); err != nil {
				return fmt.Errorf("write -tls-ca-out: %w", err)
			}
		}
		caFilePath = caOut
	}
	if cleanupCAFile {
		defer func() { _ = os.Remove(caFilePath) }()
	}

	ln, err := net.Listen("tcp", *listenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", *listenAddr, err)
	}
	defer func() { _ = ln.Close() }()

	actualAddr := ln.Addr().String()
	serveLn := ln
	scheme := "http"
	if tlsConfig != nil {
		serveLn = tls.NewListener(ln, tlsConfig)
		scheme = "https"
	}

	httpSrv := &http.Server{
		Handler:           rootMux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       120 * time.Second,
		// Suppress Go net/http's default ErrorLog so client IP addresses from
		// handshake or connection errors are never written to relay logs.
		ErrorLog: log.New(io.Discard, "", 0),
	}

	serveErrCh := make(chan error, 2)
	go func() {
		err := httpSrv.Serve(serveLn)
		if errors.Is(err, http.ErrServerClosed) {
			serveErrCh <- nil
			return
		}
		serveErrCh <- err
	}()

	// Optional localhost/bearer-protected admin and Prometheus metrics listener.
	var (
		adminSrv  *http.Server
		adminLn   net.Listener
		adminAddr string
		adminURL  string
	)
	if adminAddrCfg != "" {
		adminHandler, err := pushrelay.NewAdminHandler(pushrelay.AdminConfig{
			Store:          store,
			Metrics:        metrics,
			Clock:          clk,
			Logger:         logger,
			BearerToken:    resolvedAdminToken,
			DeviceMaxAge:   defaultDeviceMaxAge,
			InstanceMaxAge: defaultInstanceMaxAge,
		})
		if err != nil {
			_ = httpSrv.Close()
			return err
		}
		adminLn, err = net.Listen("tcp", adminAddrCfg)
		if err != nil {
			_ = httpSrv.Close()
			return fmt.Errorf("listen admin %s: %w", adminAddrCfg, err)
		}
		defer func() { _ = adminLn.Close() }()
		adminAddr = adminLn.Addr().String()
		adminURL = "http://" + adminAddr
		adminSrv = &http.Server{
			Handler:           adminHandler,
			ReadHeaderTimeout: 10 * time.Second,
			ReadTimeout:       30 * time.Second,
			WriteTimeout:      30 * time.Second,
			IdleTimeout:       120 * time.Second,
			ErrorLog:          log.New(io.Discard, "", 0),
		}
		go func() {
			err := adminSrv.Serve(adminLn)
			if errors.Is(err, http.ErrServerClosed) {
				serveErrCh <- nil
				return
			}
			serveErrCh <- err
		}()
	}

	// Optional background pruning loop for 90d inactive devices and 30d quiet instances.
	stopPrune := func() {}
	if *pruneInterval > 0 {
		pruner, err := pushrelay.NewPruner(pushrelay.PrunerConfig{
			Store:          store,
			Clock:          clk,
			Interval:       *pruneInterval,
			DeviceMaxAge:   defaultDeviceMaxAge,
			InstanceMaxAge: defaultInstanceMaxAge,
			Logger:         logger,
			Metrics:        metrics,
		})
		if err != nil {
			_ = httpSrv.Close()
			if adminSrv != nil {
				_ = adminSrv.Close()
			}
			return err
		}
		stopPrune = pruner.Start(parentCtx)
	}

	ev := listeningEvent{
		Msg:       "listening",
		Addr:      actualAddr,
		URL:       scheme + "://" + actualAddr,
		TLS:       tlsConfig != nil,
		CAFile:    caFilePath,
		AdminAddr: adminAddr,
		AdminURL:  adminURL,
	}
	if err := json.NewEncoder(stdout).Encode(ev); err != nil {
		stopPrune()
		_ = httpSrv.Close()
		if adminSrv != nil {
			_ = adminSrv.Close()
		}
		return err
	}

	serversRunning := 1
	if adminSrv != nil {
		serversRunning = 2
	}
	shutdownAll := func() {
		stopPrune()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutdownCtx)
		if adminSrv != nil {
			_ = adminSrv.Shutdown(shutdownCtx)
		}
	}

	var serveErr error
	select {
	case <-parentCtx.Done():
		shutdownAll()
		for range serversRunning {
			if err := <-serveErrCh; err != nil && serveErr == nil {
				serveErr = err
			}
		}
	case firstErr := <-serveErrCh:
		serveErr = firstErr
		shutdownAll()
		for range serversRunning - 1 {
			if err := <-serveErrCh; err != nil && serveErr == nil {
				serveErr = err
			}
		}
	}
	return serveErr
}

func splitCSV(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func isLoopbackListenAddr(addr string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.Unmap().IsLoopback()
}

func generateLoopbackSelfSignedTLS() (tls.Certificate, []byte, error) {
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	now := time.Now().UTC()
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Outpost Push Relay Test CA"},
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
