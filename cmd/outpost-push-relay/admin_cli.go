package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay"
)

type operatorTargetFlags struct {
	dbPath         string
	adminURL       string
	adminToken     string
	adminTokenFile string
}

func registerOperatorTargetFlags(fs *flag.FlagSet, target *operatorTargetFlags) {
	fs.StringVar(&target.dbPath, "db", envOrDefault("OUTPOST_PUSH_RELAY_DB", "./push-relay.db"), "SQLite database path (direct mode)")
	fs.StringVar(&target.adminURL, "admin-url", envOrDefault("OUTPOST_PUSH_RELAY_ADMIN_URL", ""), "optional running relay admin HTTP base URL (e.g. http://127.0.0.1:9090)")
	fs.StringVar(&target.adminToken, "admin-token", envOrDefault("OUTPOST_PUSH_RELAY_ADMIN_TOKEN", ""), "optional bearer token for -admin-url")
	fs.StringVar(&target.adminTokenFile, "admin-token-file", envOrDefault("OUTPOST_PUSH_RELAY_ADMIN_TOKEN_FILE", ""), "optional file containing bearer token for -admin-url")
}

func resolveAdminToken(tokenFlag, tokenFileFlag string) (string, error) {
	tok := strings.TrimSpace(tokenFlag)
	file := strings.TrimSpace(tokenFileFlag)
	if tok != "" && file != "" {
		return "", errors.New("-admin-token and -admin-token-file cannot both be set")
	}
	if file != "" {
		raw, err := os.ReadFile(file)
		if err != nil {
			return "", fmt.Errorf("read -admin-token-file: %w", err)
		}
		tok = strings.TrimSpace(string(raw))
		if tok == "" {
			return "", errors.New("-admin-token-file is empty")
		}
	}
	return tok, nil
}

func doAdminHTTP(ctx context.Context, baseURL, bearerToken, method, path string, body any) ([]byte, error) {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if _, err := url.ParseRequestURI(base); err != nil {
		return nil, fmt.Errorf("invalid -admin-url %q: %w", baseURL, err)
	}
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, base+path, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("admin HTTP %s %s returned %d: %s", method, path, resp.StatusCode, strings.TrimSpace(string(respBody)))
	}
	return respBody, nil
}

func writeIndentedJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func runRevoke(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("outpost-push-relay revoke", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var target operatorTargetFlags
	registerOperatorTargetFlags(fs, &target)
	id := fs.String("id", "", "relay_instance_id to revoke")
	reason := fs.String("reason", "", "optional operator reason for revocation")
	if err := fs.Parse(args); err != nil {
		return err
	}
	instanceID := strings.TrimSpace(*id)
	if instanceID == "" && fs.NArg() == 1 {
		instanceID = strings.TrimSpace(fs.Arg(0))
	}
	if instanceID == "" {
		return errors.New("revoke requires -id <relay_instance_id>")
	}

	if strings.TrimSpace(target.adminURL) != "" {
		tok, err := resolveAdminToken(target.adminToken, target.adminTokenFile)
		if err != nil {
			return err
		}
		out, err := doAdminHTTP(ctx, target.adminURL, tok, http.MethodPost, "/admin/v1/instances/"+url.PathEscape(instanceID)+"/revoke", map[string]string{
			"reason": strings.TrimSpace(*reason),
		})
		if err != nil {
			return err
		}
		_, err = stdout.Write(out)
		return err
	}

	st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: target.dbPath, Clock: clock.RealClock{}})
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	if err := st.RevokeInstance(ctx, instanceID, *reason); err != nil {
		return err
	}
	inst, err := st.GetInstance(ctx, instanceID)
	if err != nil {
		return err
	}
	return writeIndentedJSON(stdout, map[string]any{
		"relay_instance_id": inst.RelayInstanceID,
		"revoked":           inst.IsRevoked(),
		"revoked_at":        inst.RevokedAt,
		"revoked_reason":    inst.RevokedReason,
	})
}

func runUnrevoke(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("outpost-push-relay unrevoke", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var target operatorTargetFlags
	registerOperatorTargetFlags(fs, &target)
	id := fs.String("id", "", "relay_instance_id to unrevoke")
	if err := fs.Parse(args); err != nil {
		return err
	}
	instanceID := strings.TrimSpace(*id)
	if instanceID == "" && fs.NArg() == 1 {
		instanceID = strings.TrimSpace(fs.Arg(0))
	}
	if instanceID == "" {
		return errors.New("unrevoke requires -id <relay_instance_id>")
	}

	if strings.TrimSpace(target.adminURL) != "" {
		tok, err := resolveAdminToken(target.adminToken, target.adminTokenFile)
		if err != nil {
			return err
		}
		out, err := doAdminHTTP(ctx, target.adminURL, tok, http.MethodPost, "/admin/v1/instances/"+url.PathEscape(instanceID)+"/unrevoke", nil)
		if err != nil {
			return err
		}
		_, err = stdout.Write(out)
		return err
	}

	st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: target.dbPath, Clock: clock.RealClock{}})
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	if err := st.UnrevokeInstance(ctx, instanceID); err != nil {
		return err
	}
	return writeIndentedJSON(stdout, map[string]any{
		"relay_instance_id": instanceID,
		"revoked":           false,
	})
}

func runNotice(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("notice requires a subcommand: publish, retire, or list")
	}
	switch args[0] {
	case "publish":
		fs := flag.NewFlagSet("outpost-push-relay notice publish", flag.ContinueOnError)
		fs.SetOutput(stderr)
		var target operatorTargetFlags
		registerOperatorTargetFlags(fs, &target)
		id := fs.String("id", "", "notice ID (1..64 printable ASCII chars, no spaces or '/')")
		text := fs.String("text", "", "plain-text notice body (1..500 runes)")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		noticeID := strings.TrimSpace(*id)
		noticeText := strings.TrimSpace(*text)
		if noticeID == "" || noticeText == "" {
			return errors.New("notice publish requires -id and -text")
		}
		if strings.TrimSpace(target.adminURL) != "" {
			tok, err := resolveAdminToken(target.adminToken, target.adminTokenFile)
			if err != nil {
				return err
			}
			out, err := doAdminHTTP(ctx, target.adminURL, tok, http.MethodPost, "/admin/v1/notices", map[string]string{
				"id":   noticeID,
				"text": noticeText,
			})
			if err != nil {
				return err
			}
			_, err = stdout.Write(out)
			return err
		}
		st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: target.dbPath, Clock: clock.RealClock{}})
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		pubRes, err := st.PublishNoticeWithResult(ctx, noticeID, noticeText)
		if err != nil {
			return err
		}
		return writeIndentedJSON(stdout, struct {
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

	case "retire":
		fs := flag.NewFlagSet("outpost-push-relay notice retire", flag.ContinueOnError)
		fs.SetOutput(stderr)
		var target operatorTargetFlags
		registerOperatorTargetFlags(fs, &target)
		id := fs.String("id", "", "notice ID to retire")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		noticeID := strings.TrimSpace(*id)
		if noticeID == "" && fs.NArg() == 1 {
			noticeID = strings.TrimSpace(fs.Arg(0))
		}
		if noticeID == "" {
			return errors.New("notice retire requires -id <notice_id>")
		}
		if strings.TrimSpace(target.adminURL) != "" {
			tok, err := resolveAdminToken(target.adminToken, target.adminTokenFile)
			if err != nil {
				return err
			}
			out, err := doAdminHTTP(ctx, target.adminURL, tok, http.MethodDelete, "/admin/v1/notices/"+url.PathEscape(noticeID), nil)
			if err != nil {
				return err
			}
			_, err = stdout.Write(out)
			return err
		}
		st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: target.dbPath, Clock: clock.RealClock{}})
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		if err := st.RetireNotice(ctx, noticeID); err != nil {
			return err
		}
		return writeIndentedJSON(stdout, map[string]any{"id": noticeID, "active": false})

	case "list":
		fs := flag.NewFlagSet("outpost-push-relay notice list", flag.ContinueOnError)
		fs.SetOutput(stderr)
		var target operatorTargetFlags
		registerOperatorTargetFlags(fs, &target)
		includeAll := fs.Bool("all", false, "include retired notices")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if strings.TrimSpace(target.adminURL) != "" {
			tok, err := resolveAdminToken(target.adminToken, target.adminTokenFile)
			if err != nil {
				return err
			}
			p := "/admin/v1/notices"
			if *includeAll {
				p += "?all=true"
			}
			out, err := doAdminHTTP(ctx, target.adminURL, tok, http.MethodGet, p, nil)
			if err != nil {
				return err
			}
			_, err = stdout.Write(out)
			return err
		}
		st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: target.dbPath, Clock: clock.RealClock{}})
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		notices, err := st.ListNotices(ctx, *includeAll)
		if err != nil {
			return err
		}
		return writeIndentedJSON(stdout, map[string]any{"notices": notices})

	default:
		return fmt.Errorf("unknown notice subcommand %q (expected publish, retire, or list)", args[0])
	}
}

func runDiagnostics(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("outpost-push-relay diagnostics", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var target operatorTargetFlags
	registerOperatorTargetFlags(fs, &target)
	if err := fs.Parse(args); err != nil {
		return err
	}
	customAgeSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "device-max-age" || f.Name == "instance-max-age" {
			customAgeSet = true
		}
	})

	if strings.TrimSpace(target.adminURL) != "" {
		if customAgeSet {
			return errors.New("prune -device-max-age and -instance-max-age cannot be combined with -admin-url (use direct -db mode for custom retention ages)")
		}
		tok, err := resolveAdminToken(target.adminToken, target.adminTokenFile)
		if err != nil {
			return err
		}
		out, err := doAdminHTTP(ctx, target.adminURL, tok, http.MethodGet, "/admin/v1/diagnostics", nil)
		if err != nil {
			return err
		}
		_, err = stdout.Write(out)
		return err
	}

	st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: target.dbPath, Clock: clock.RealClock{}})
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()
	m := pushrelay.NewMetrics(pushrelay.MetricsConfig{Store: st, Clock: clock.RealClock{}})
	snap, err := m.Diagnostics(ctx)
	if err != nil {
		return err
	}
	return writeIndentedJSON(stdout, snap)
}

func runMetrics(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("outpost-push-relay metrics", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var target operatorTargetFlags
	registerOperatorTargetFlags(fs, &target)
	if err := fs.Parse(args); err != nil {
		return err
	}
	customAgeSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "device-max-age" || f.Name == "instance-max-age" {
			customAgeSet = true
		}
	})

	if strings.TrimSpace(target.adminURL) != "" {
		if customAgeSet {
			return errors.New("prune -device-max-age and -instance-max-age cannot be combined with -admin-url (use direct -db mode for custom retention ages)")
		}
		tok, err := resolveAdminToken(target.adminToken, target.adminTokenFile)
		if err != nil {
			return err
		}
		out, err := doAdminHTTP(ctx, target.adminURL, tok, http.MethodGet, "/metrics", nil)
		if err != nil {
			return err
		}
		_, err = stdout.Write(out)
		return err
	}

	st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: target.dbPath, Clock: clock.RealClock{}})
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()
	m := pushrelay.NewMetrics(pushrelay.MetricsConfig{Store: st, Clock: clock.RealClock{}})
	rec := &bufferResponseWriter{header: make(http.Header)}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "/metrics", nil)
	if err != nil {
		return err
	}
	m.Handler().ServeHTTP(rec, req)
	if rec.status >= 400 {
		return fmt.Errorf("render prometheus metrics failed (status %d)", rec.status)
	}
	_, err = stdout.Write(rec.buf.Bytes())
	return err
}

func runPrune(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("outpost-push-relay prune", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var target operatorTargetFlags
	registerOperatorTargetFlags(fs, &target)
	deviceMaxAge := fs.Duration("device-max-age", pushrelay.DefaultDeviceMaxAge, "expire inactive device bindings older than this duration")
	instanceMaxAge := fs.Duration("instance-max-age", pushrelay.DefaultInstanceMaxAge, "expire quiet Instances older than this duration")
	if err := fs.Parse(args); err != nil {
		return err
	}
	customAgeSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "device-max-age" || f.Name == "instance-max-age" {
			customAgeSet = true
		}
	})

	if strings.TrimSpace(target.adminURL) != "" {
		if customAgeSet {
			return errors.New("prune -device-max-age and -instance-max-age cannot be combined with -admin-url (use direct -db mode for custom retention ages)")
		}
		tok, err := resolveAdminToken(target.adminToken, target.adminTokenFile)
		if err != nil {
			return err
		}
		out, err := doAdminHTTP(ctx, target.adminURL, tok, http.MethodPost, "/admin/v1/prune", nil)
		if err != nil {
			return err
		}
		_, err = stdout.Write(out)
		return err
	}

	st, err := pushrelay.OpenStore(ctx, pushrelay.StoreOptions{DBPath: target.dbPath, Clock: clock.RealClock{}})
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()
	pruner, err := pushrelay.NewPruner(pushrelay.PrunerConfig{
		Store:          st,
		Clock:          clock.RealClock{},
		DeviceMaxAge:   *deviceMaxAge,
		InstanceMaxAge: *instanceMaxAge,
	})
	if err != nil {
		return err
	}
	res, err := pruner.RunOnce(ctx)
	if err != nil {
		return err
	}
	return writeIndentedJSON(stdout, map[string]int64{
		"devices_pruned":    res.DevicesPruned,
		"instances_pruned":  res.InstancesPruned,
		"challenges_pruned": res.ChallengesPruned,
	})
}

func printUsage(w io.Writer) {
	_, _ = io.WriteString(w, `Usage: outpost-push-relay [command] [flags]

Commands:
  serve [flags]          Run the Push Relay HTTP/HTTPS server (default when omitted)
  revoke [flags]         Revoke an enrolled Instance (subsequent calls return 403 instance_revoked)
  unrevoke [flags]       Clear revocation on an Instance
  notice <action>        Manage capped plain-text operator notices (publish, retire, list)
  diagnostics [flags]    Print content-free diagnostics JSON (instances, counters, versions, alerts)
  metrics [flags]        Print content-free Prometheus metrics exposition
  prune [flags]          Run one 90d-device / 30d-Instance pruning pass
  help                   Show this help message
`)
}

type bufferResponseWriter struct {
	header http.Header
	status int
	buf    bytes.Buffer
}

func (b *bufferResponseWriter) Header() http.Header         { return b.header }
func (b *bufferResponseWriter) WriteHeader(statusCode int)  { b.status = statusCode }
func (b *bufferResponseWriter) Write(p []byte) (int, error) { return b.buf.Write(p) }
