package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/seed"
)

func TestOutpostSeedCLISmallRunJSON(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	var stdout, stderr bytes.Buffer

	code := run(t.Context(), []string{
		"--data-dir", dataDir,
		"--emails", "15",
		"--files", "12",
		"--notes", "6",
		"--events", "8",
		"--contacts", "8",
		"--mail-local-copy-window", "all",
		"--json",
		"--quiet",
	}, map[string]string{}, &stdout, &stderr, &fastArgon)
	if code != 0 {
		t.Fatalf("outpost-seed exit=%d stderr=%q stdout=%q", code, stderr.String(), stdout.String())
	}
	if stderr.Len() != 0 {
		t.Fatalf("unexpected stderr with --quiet: %q", stderr.String())
	}

	var res seed.Result
	if err := json.Unmarshal(stdout.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal JSON output: %v\n%s", err, stdout.String())
	}
	if res.Counts.MailMessages != 15 || res.Counts.DriveFiles != 12 || res.Counts.Notes != 6 ||
		res.Counts.CalendarEvents != 8 || res.Counts.Contacts != 8 {
		t.Fatalf("unexpected seeded counts: %+v", res.Counts)
	}
	if res.SQLiteBusyLogs != 0 {
		t.Fatalf("SQLiteBusyLogs = %d, want 0", res.SQLiteBusyLogs)
	}
}

func TestOutpostSeedCLITextOutput(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	var stdout, stderr bytes.Buffer

	code := run(t.Context(), []string{
		"--data-dir", dataDir,
		"--emails", "5",
		"--files", "4",
		"--notes", "3",
		"--events", "4",
		"--contacts", "4",
	}, map[string]string{}, &stdout, &stderr, &fastArgon)
	if code != 0 {
		t.Fatalf("outpost-seed exit=%d stderr=%q stdout=%q", code, stderr.String(), stdout.String())
	}
	for _, want := range []string{
		"Seeded Reference Workspace",
		"Drive: 4 files",
		"Notes: 3 notes",
		"Calendar: 4 events",
		"Contacts: 4 contacts",
		"Email: 5 messages",
		"SQLite busy logs: 0",
	} {
		if !strings.Contains(stdout.String(), want) {
			t.Errorf("stdout missing %q:\n%s", want, stdout.String())
		}
	}
}

func TestOutpostSeedCLIFlagsAndErrors(t *testing.T) {
	t.Parallel()

	var stdout, stderr bytes.Buffer
	if code := run(t.Context(), []string{"--help"}, map[string]string{}, &stdout, &stderr, nil); code != 0 {
		t.Fatalf("--help exit=%d stderr=%q", code, stderr.String())
	}
	if !strings.Contains(stderr.String(), "Usage: outpost-seed") {
		t.Fatalf("--help stderr missing usage: %q", stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := run(t.Context(), []string{"extra-arg"}, map[string]string{}, &stdout, &stderr, nil); code != 1 {
		t.Fatalf("positional arg exit=%d, want 1", code)
	}
	if !strings.Contains(stderr.String(), "unexpected positional argument") {
		t.Fatalf("positional arg stderr = %q", stderr.String())
	}
}

func TestOutpostSeedCLIShowcaseJSON(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	var stdout, stderr bytes.Buffer

	code := run(t.Context(), []string{
		"-showcase",
		"-data-dir", dataDir,
		"-anchor", "2026-12-08T09:00:00-08:00",
		"-json",
		"-quiet",
	}, map[string]string{}, &stdout, &stderr, &fastArgon)
	if code != 0 {
		t.Fatalf("outpost-seed -showcase exit=%d stderr=%q stdout=%q", code, stderr.String(), stdout.String())
	}
	if stderr.Len() != 0 {
		t.Fatalf("unexpected stderr with -quiet: %q", stderr.String())
	}

	var res seed.Result
	if err := json.Unmarshal(stdout.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal JSON output: %v\n%s", err, stdout.String())
	}
	if res.Mode != "showcase" {
		t.Errorf("Mode = %q, want showcase", res.Mode)
	}
	if res.Email != seed.ShowcaseUserEmail || res.Username != seed.ShowcaseUsername || res.Password != seed.ShowcasePassword || res.ShareLinkPassword != seed.ShowcaseSharePassword {
		t.Errorf("credentials = (%q, %q, %q, share=%q)", res.Email, res.Username, res.Password, res.ShareLinkPassword)
	}
	if res.Anchor != "2026-12-08T09:00:00-08:00" {
		t.Errorf("Anchor = %q, want 2026-12-08T09:00:00-08:00", res.Anchor)
	}
	if res.Counts.MailMessages != 8 || res.Counts.CalendarEvents != 17 || res.Counts.AddressBooks != 3 || res.Counts.Contacts != 34 || res.Counts.ContactGroups != 5 ||
		res.Counts.Tasks != 17 || res.Counts.Notes != 12 || res.Counts.DriveFiles != 13 || res.Counts.ShareLinks != 2 {
		t.Fatalf("unexpected showcase counts: %+v", res.Counts)
	}
	if res.SQLiteBusyLogs != 0 {
		t.Fatalf("SQLiteBusyLogs = %d, want 0", res.SQLiteBusyLogs)
	}
}

func TestOutpostSeedCLIShowcaseTextAndPasswordOverride(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	var stdout, stderr bytes.Buffer

	code := run(t.Context(), []string{
		"-showcase",
		"-data-dir", dataDir,
		"-password", "custom-showcase-pass",
		"-anchor", "2026-12-08T09:00:00-08:00",
	}, map[string]string{}, &stdout, &stderr, &fastArgon)
	if code != 0 {
		t.Fatalf("outpost-seed -showcase exit=%d stderr=%q stdout=%q", code, stderr.String(), stdout.String())
	}
	out := stdout.String()
	for _, want := range []string{
		"Seeded Showcase Workspace",
		"Anchor: 2026-12-08T09:00:00-08:00",
		"maya@linhome.example",
		"maya",
		"custom-showcase-pass",
		"Tasks: 17 tasks",
		"Share Links: 2 active (password-protected Share Link password: " + seed.ShowcaseSharePassword + ")",
		"SQLite busy logs: 0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("stdout missing %q:\n%s", want, out)
		}
	}
}

func TestOutpostSeedCLIShowcaseFlagErrors(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name    string
		args    []string
		wantErr string
	}{
		{"invalid anchor", []string{"-showcase", "-anchor", "not-a-date"}, "invalid anchor"},
		{"anchor without showcase", []string{"-anchor", "2026-12-08"}, "-anchor requires -showcase"},
		{"reference flag with showcase", []string{"-showcase", "-emails", "10"}, "cannot be combined with -showcase"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var stdout, stderr bytes.Buffer
			if code := run(t.Context(), tc.args, map[string]string{}, &stdout, &stderr, nil); code != 1 {
				t.Fatalf("exit = %d, want 1 (stderr=%q stdout=%q)", code, stderr.String(), stdout.String())
			}
			if !strings.Contains(stderr.String(), tc.wantErr) {
				t.Fatalf("stderr = %q, want substring %q", stderr.String(), tc.wantErr)
			}
		})
	}
}
