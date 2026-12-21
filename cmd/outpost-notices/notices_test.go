package main

import (
	"bytes"
	"encoding/csv"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseGoReport(t *testing.T) {
	t.Parallel()

	raw := strings.Join([]string{
		`"github.com/BurntSushi/toml"	"v1.6.0"	"/mod/toml@v1.6.0/COPYING"	"MIT"`,
		`"github.com/klauspost/compress"	"v1.20.5"	"/mod/compress@v1.20.5/LICENSE"	"Apache-2.0"`,
		`"github.com/klauspost/compress"	"v1.20.5"	"/mod/compress@v1.20.5/LICENSE"	"MIT"`,
		``,
	}, "\n")

	entries, err := ParseGoReport(raw)
	if err != nil {
		t.Fatalf("ParseGoReport returned error: %v", err)
	}
	if len(entries) != 3 {
		t.Fatalf("expected 3 entries, got %d", len(entries))
	}
	if entries[0].Name != "github.com/BurntSushi/toml" || entries[0].Version != "v1.6.0" || entries[0].LicensePath != "/mod/toml@v1.6.0/COPYING" || entries[0].LicenseName != "MIT" {
		t.Fatalf("unexpected first entry: %+v", entries[0])
	}

	if _, err := ParseGoReport(`"only-two"	"columns"` + "\n"); err == nil {
		t.Fatal("expected error for malformed row with too few columns")
	}
	if _, err := ParseGoReport(`unquoted	"v1.0.0"	"/a"	"MIT"` + "\n"); err == nil {
		t.Fatal("expected error for unquoted field")
	}
}

func TestMergeGoReportsCrossPlatform(t *testing.T) {
	t.Parallel()

	modRoot := t.TempDir()
	writeFixture := func(rel, content string) string {
		t.Helper()
		full := filepath.Join(modRoot, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		return full
	}

	sysLicense := writeFixture("sys/LICENSE", "BSD 3-Clause\r\nCopyright Go Authors\r\n")
	compressLicense := writeFixture("compress/LICENSE", "Multi-license text\n")
	oidcLicense := writeFixture("oidc/LICENSE", "Apache 2.0 text\n")
	writeFixture("oidc/NOTICE", "CoreOS Project\r\nCopyright 2014 CoreOS, Inc\r\n")
	isattyLicense := writeFixture("isatty/LICENSE", "MIT License\n")
	sqliteLicense := writeFixture("sqlite/LICENSE", "BSD 3-Clause Sqlite\n")
	writeFixture("sqlite/LICENSE-SQLITE_VEC", "MIT License\r\nCopyright (c) 2024 Alex Garcia\r\n")

	linuxAMD64 := []RawGoEntry{
		{Name: "golang.org/x/sys", Version: "v0.50.0", LicensePath: sysLicense, LicenseName: "BSD-3-Clause"},
		{Name: "github.com/klauspost/compress", Version: "v1.20.5", LicensePath: compressLicense, LicenseName: "MIT"},
		{Name: "github.com/klauspost/compress", Version: "v1.20.5", LicensePath: compressLicense, LicenseName: "Apache-2.0"},
		{Name: "github.com/klauspost/compress", Version: "v1.20.5", LicensePath: compressLicense, LicenseName: "BSD-3-Clause"},
		{Name: "github.com/coreos/go-oidc/v3/oidc", Version: "v3.21.0", LicensePath: oidcLicense, LicenseName: "Apache-2.0"},
		{Name: "modernc.org/sqlite", Version: "v1.63.0", LicensePath: sqliteLicense, LicenseName: "BSD-3-Clause"},
	}
	linuxARM64 := []RawGoEntry{
		// On linux/arm64, only golang.org/x/sys/unix is imported, sharing the exact same LICENSE file.
		{Name: "golang.org/x/sys/unix", Version: "v0.50.0", LicensePath: sysLicense, LicenseName: "BSD-3-Clause"},
		{Name: "github.com/klauspost/compress", Version: "v1.20.5", LicensePath: compressLicense, LicenseName: "BSD-3-Clause"},
		{Name: "github.com/klauspost/compress", Version: "v1.20.5", LicensePath: compressLicense, LicenseName: "MIT"},
		{Name: "github.com/klauspost/compress", Version: "v1.20.5", LicensePath: compressLicense, LicenseName: "Apache-2.0"},
		{Name: "github.com/coreos/go-oidc/v3/oidc", Version: "v3.21.0", LicensePath: oidcLicense, LicenseName: "Apache-2.0"},
		{Name: "modernc.org/sqlite", Version: "v1.63.0", LicensePath: sqliteLicense, LicenseName: "BSD-3-Clause"},
	}
	darwinARM64 := []RawGoEntry{
		{Name: "golang.org/x/sys", Version: "v0.50.0", LicensePath: sysLicense, LicenseName: "BSD-3-Clause"},
		{Name: "github.com/mattn/go-isatty", Version: "v0.0.24", LicensePath: isattyLicense, LicenseName: "MIT"},
		{Name: "github.com/coreos/go-oidc/v3/oidc", Version: "v3.21.0", LicensePath: oidcLicense, LicenseName: "Apache-2.0"},
		{Name: "modernc.org/sqlite", Version: "v1.63.0", LicensePath: sqliteLicense, LicenseName: "BSD-3-Clause"},
	}

	depsA, err := MergeGoReports([][]RawGoEntry{linuxAMD64, linuxARM64, darwinARM64})
	if err != nil {
		t.Fatalf("MergeGoReports(A) failed: %v", err)
	}
	// Reversed target order must produce identical output.
	depsB, err := MergeGoReports([][]RawGoEntry{darwinARM64, linuxARM64, linuxAMD64})
	if err != nil {
		t.Fatalf("MergeGoReports(B) failed: %v", err)
	}

	if len(depsA) != 5 {
		t.Fatalf("expected 5 merged Go deps, got %d: %+v", len(depsA), depsA)
	}
	if len(depsA) != len(depsB) {
		t.Fatalf("target order changed length: %d vs %d", len(depsA), len(depsB))
	}

	// Verify sorted order and canonical naming.
	wantOrder := []struct {
		name    string
		version string
		license string
	}{
		{"github.com/coreos/go-oidc/v3/oidc", "v3.21.0", "Apache-2.0"},
		{"github.com/klauspost/compress", "v1.20.5", "Apache-2.0, BSD-3-Clause, MIT"},
		{"github.com/mattn/go-isatty", "v0.0.24", "MIT"},
		{"golang.org/x/sys", "v0.50.0", "BSD-3-Clause"},
		{"modernc.org/sqlite", "v1.63.0", "BSD-3-Clause, MIT"},
	}
	for i, want := range wantOrder {
		got := depsA[i]
		if got.Name != want.name || got.Version != want.version || got.License != want.license {
			t.Errorf("deps[%d] = %q %q (%q), want %q %q (%q)", i, got.Name, got.Version, got.License, want.name, want.version, want.license)
		}
		if depsB[i].Name != got.Name || depsB[i].Version != got.Version || depsB[i].License != got.License || depsB[i].LicenseText != got.LicenseText {
			t.Errorf("depsB[%d] differed from depsA[%d]", i, i)
		}
	}

	// Verify CRLF normalized to LF and upstream NOTICE captured.
	if strings.Contains(depsA[3].LicenseText, "\r") {
		t.Errorf("expected CRLF normalized in LicenseText: %q", depsA[3].LicenseText)
	}
	if len(depsA[0].Notices) != 1 || depsA[0].Notices[0].FileName != "NOTICE" {
		t.Fatalf("expected 1 upstream NOTICE for go-oidc, got %+v", depsA[0].Notices)
	}
	if strings.Contains(depsA[0].Notices[0].Text, "\r") {
		t.Errorf("expected CRLF normalized in NOTICE text: %q", depsA[0].Notices[0].Text)
	}
	if len(depsA[4].ExtraLicenses) != 1 || depsA[4].ExtraLicenses[0].FileName != "LICENSE-SQLITE_VEC" {
		t.Fatalf("expected LICENSE-SQLITE_VEC companion license for modernc.org/sqlite, got %+v", depsA[4].ExtraLicenses)
	}
	if strings.Contains(depsA[4].ExtraLicenses[0].Text, "\r") || !strings.Contains(depsA[4].ExtraLicenses[0].Text, "Alex Garcia") {
		t.Errorf("unexpected LICENSE-SQLITE_VEC text: %q", depsA[4].ExtraLicenses[0].Text)
	}

	// Verify Unknown metadata is rejected.
	if _, err := MergeGoReports([][]RawGoEntry{{{Name: "example.com/bad", Version: "Unknown", LicensePath: isattyLicense, LicenseName: "MIT"}}}); err == nil {
		t.Fatal("expected error for Unknown version")
	}
	if _, err := MergeGoReports([][]RawGoEntry{{{Name: "example.com/bad", Version: "v1.0.0", LicensePath: "Unknown", LicenseName: "MIT"}}}); err == nil {
		t.Fatal("expected error for Unknown license path")
	}
	if _, err := MergeGoReports([][]RawGoEntry{{{Name: "example.com/bad", Version: "v1.0.0", LicensePath: isattyLicense, LicenseName: "Unknown"}}}); err == nil {
		t.Fatal("expected error for Unknown license name")
	}
	if _, err := MergeGoReports([][]RawGoEntry{{{Name: "example.com/mpl", Version: "v1.0.0", LicensePath: isattyLicense, LicenseName: "MPL-2.0"}}}); err == nil {
		t.Fatal("expected error for MPL-2.0 license requiring source disclosure")
	}
}

func TestNormalizeWebPayload(t *testing.T) {
	t.Parallel()

	payload := WebExportPayload{
		Dependencies: []RawWebDep{
			{Name: "zustand", Version: "5.1.0", License: "MIT", LicenseText: "MIT Zustand\r\n"},
			{Name: "@base-ui/react", Version: "1.9.0", License: "MIT", LicenseText: "MIT Base UI\n", Notices: []RawNoticeFile{{FileName: "NOTICE.txt", Text: "Base Notice\r\n"}}},
			{Name: "zustand", Version: "5.1.0", License: "MIT", LicenseText: "MIT Zustand\n"},
		},
		Resources: []RawWebResource{
			{Package: "pdfjs-dist", Version: "6.5.438", Path: "wasm/LICENSE_QCMS", Text: "QCMS MIT\r\n"},
			{Package: "pdfjs-dist", Version: "6.5.438", Path: "cmaps/LICENSE", Text: "Adobe CMap\n"},
		},
	}

	deps, resources, err := NormalizeWebPayload(payload)
	if err != nil {
		t.Fatalf("NormalizeWebPayload failed: %v", err)
	}
	if len(deps) != 2 {
		t.Fatalf("expected 2 deduplicated web deps, got %d", len(deps))
	}
	if deps[0].Name != "@base-ui/react" || deps[1].Name != "zustand" {
		t.Fatalf("unexpected web dep order: %+v", deps)
	}
	if strings.Contains(deps[1].LicenseText, "\r") {
		t.Errorf("expected CRLF normalized in web license text")
	}
	if len(resources) != 2 || resources[0].Path != "cmaps/LICENSE" || resources[1].Path != "wasm/LICENSE_QCMS" {
		t.Fatalf("unexpected web resource order: %+v", resources)
	}

	// Missing license text must fail.
	_, _, err = NormalizeWebPayload(WebExportPayload{
		Dependencies: []RawWebDep{{Name: "broken", Version: "1.0.0", License: "MIT", LicenseText: "   "}},
	})
	if err == nil {
		t.Fatal("expected error for empty web license text")
	}
}

func TestRenderDeterministicAndComplete(t *testing.T) {
	t.Parallel()

	in1 := Input{
		GoToolchain: &ToolchainNotice{
			LicenseText: "Copyright 2009 The Go Authors.\r\n",
			PatentsText: "Additional IP Rights Grant (Patents)\r\n",
		},
		GoDeps: []GoDep{
			{Name: "github.com/go-chi/chi/v5", Version: "v5.5.0", License: "MIT", LicenseText: "MIT License chi"},
			{
				Name:          "github.com/coreos/go-oidc/v3/oidc",
				Version:       "v3.21.0",
				License:       "Apache-2.0",
				LicenseText:   "Apache 2.0 License",
				Notices:       []NoticeFile{{FileName: "NOTICE", Text: "CoreOS Notice"}},
				ExtraLicenses: []NoticeFile{{FileName: "LICENSE-SQLITE_VEC", Text: "MIT License\r\nAlex Garcia"}},
			},
		},
		WebDeps: []WebDep{
			{Name: "react", Version: "19.3.1", License: "MIT", LicenseText: "MIT License react"},
			{Name: "@base-ui/react", Version: "1.9.0", License: "MIT", LicenseText: "MIT License base-ui"},
		},
		WebResources: []WebResourceLicense{
			{Package: "pdfjs-dist", Version: "6.5.438", Path: "cmaps/LICENSE", Text: "Adobe CMap BSD"},
		},
		Adapted: []AdaptedNotice{
			{Name: "emersion/go-webdav", License: "MIT", SourcePath: "internal/dav/LICENSE.go-webdav", Text: "MIT License Simon Ser"},
		},
	}

	// Reversed slice order must produce byte-for-byte identical files.
	in2 := Input{
		GoToolchain:  in1.GoToolchain,
		GoDeps:       []GoDep{in1.GoDeps[1], in1.GoDeps[0]},
		WebDeps:      []WebDep{in1.WebDeps[1], in1.WebDeps[0]},
		WebResources: in1.WebResources,
		Adapted:      in1.Adapted,
	}

	out1, err := Render(in1)
	if err != nil {
		t.Fatalf("Render(in1) failed: %v", err)
	}
	out2, err := Render(in2)
	if err != nil {
		t.Fatalf("Render(in2) failed: %v", err)
	}

	expectedKeys := []string{
		"NOTICE",
		"notices/dependencies.csv",
		"notices/go-licenses.txt",
		"notices/web-licenses.txt",
	}
	if len(out1) != len(expectedKeys) {
		t.Fatalf("expected %d output files, got %d", len(expectedKeys), len(out1))
	}
	for _, k := range expectedKeys {
		if out1[k] != out2[k] {
			t.Errorf("output %s differed based on input order", k)
		}
		if strings.Contains(out1[k], "\r") {
			t.Errorf("output %s contains CR character", k)
		}
		if !strings.HasSuffix(out1[k], "\n") {
			t.Errorf("output %s does not end with newline", k)
		}
	}

	notice := out1["NOTICE"]
	for _, want := range []string{
		"Outpost",
		"Apache License, Version 2.0",
		"/third-party-licenses.md",
		"/usr/share/doc/outpost/debian-sources.txt",
		"emersion/go-webdav",
		"CoreOS Notice",
		"github.com/coreos/go-oidc/v3/oidc v3.21.0 (Apache-2.0)",
		"github.com/go-chi/chi/v5 v5.5.0 (MIT)",
		"@base-ui/react 1.9.0 (MIT)",
		"react 19.3.1 (MIT)",
	} {
		if !strings.Contains(notice, want) {
			t.Errorf("NOTICE missing expected text %q", want)
		}
	}

	// Verify CSV parses cleanly and has header + sorted rows.
	rows, err := csv.NewReader(strings.NewReader(out1["notices/dependencies.csv"])).ReadAll()
	if err != nil {
		t.Fatalf("invalid CSV: %v", err)
	}
	if len(rows) != 5 {
		t.Fatalf("expected 5 CSV rows (header + 4 deps), got %d", len(rows))
	}
	if strings.Join(rows[0], ",") != "ecosystem,name,version,license" {
		t.Errorf("unexpected CSV header: %v", rows[0])
	}
	if rows[1][0] != "go" || rows[1][1] != "github.com/coreos/go-oidc/v3/oidc" {
		t.Errorf("unexpected first data row: %v", rows[1])
	}
	if rows[3][0] != "web" || rows[3][1] != "@base-ui/react" {
		t.Errorf("unexpected first web row: %v", rows[3])
	}

	if !strings.Contains(out1["notices/go-licenses.txt"], "Go Standard Library (The Go Authors)") {
		t.Errorf("go-licenses.txt missing Go standard library license")
	}
	if !strings.Contains(out1["notices/go-licenses.txt"], "Additional IP Rights Grant (Patents)") {
		t.Errorf("go-licenses.txt missing Go standard library PATENTS")
	}
	if !strings.Contains(out1["notices/go-licenses.txt"], "MIT License Simon Ser") {
		t.Errorf("go-licenses.txt missing adapted emersion/go-webdav license")
	}
	if !strings.Contains(out1["NOTICE"], "LICENSE-SQLITE_VEC") || !strings.Contains(out1["NOTICE"], "Alex Garcia") {
		t.Errorf("NOTICE missing companion LICENSE-SQLITE_VEC notice")
	}
	if !strings.Contains(out1["notices/go-licenses.txt"], "--- LICENSE-SQLITE_VEC ---") || !strings.Contains(out1["notices/go-licenses.txt"], "Alex Garcia") {
		t.Errorf("go-licenses.txt missing companion LICENSE-SQLITE_VEC license")
	}
	if !strings.Contains(out1["notices/go-licenses.txt"], "MIT License chi") {
		t.Errorf("go-licenses.txt missing chi license")
	}
	if !strings.Contains(out1["notices/web-licenses.txt"], "MIT License react") {
		t.Errorf("web-licenses.txt missing react license")
	}
	if !strings.Contains(out1["notices/web-licenses.txt"], "Adobe CMap BSD") {
		t.Errorf("web-licenses.txt missing bundled PDF.js resource license")
	}
}

func TestWriteAndCheckOutputs(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	files := OutputFiles{
		"NOTICE":                   "hello notice\n",
		"notices/dependencies.csv": "ecosystem,name,version,license\ngo,a,v1,MIT\n",
		"notices/go-licenses.txt":  "go licenses\n",
		"notices/web-licenses.txt": "web licenses\n",
	}

	// Check before write must fail (files missing).
	diffs, err := CheckOutputs(root, files)
	if err != nil {
		t.Fatalf("CheckOutputs returned unexpected error: %v", err)
	}
	if len(diffs) == 0 {
		t.Fatal("expected diffs when files are missing")
	}

	// Write and verify check passes.
	if err := WriteOutputs(root, files); err != nil {
		t.Fatalf("WriteOutputs failed: %v", err)
	}
	diffs, err = CheckOutputs(root, files)
	if err != nil {
		t.Fatalf("CheckOutputs after write failed: %v", err)
	}
	if len(diffs) != 0 {
		t.Fatalf("expected no diffs after write, got: %v", diffs)
	}

	// Drift in NOTICE must be detected.
	if err := os.WriteFile(filepath.Join(root, "NOTICE"), []byte("stale notice\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	diffs, err = CheckOutputs(root, files)
	if err != nil {
		t.Fatalf("CheckOutputs failed: %v", err)
	}
	if len(diffs) != 1 || !strings.Contains(diffs[0], "NOTICE") {
		t.Fatalf("expected NOTICE diff, got: %v", diffs)
	}

	// Restore NOTICE and confirm macOS Finder .DS_Store files under notices/ are ignored.
	if err := os.WriteFile(filepath.Join(root, "NOTICE"), []byte(files["NOTICE"]), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "notices", ".DS_Store"), []byte("finder"), 0o644); err != nil {
		t.Fatal(err)
	}
	diffs, err = CheckOutputs(root, files)
	if err != nil {
		t.Fatalf("CheckOutputs with .DS_Store failed: %v", err)
	}
	if len(diffs) != 0 {
		t.Fatalf("expected .DS_Store to be ignored, got: %v", diffs)
	}

	// Add an unexpected stale file in notices/.
	stalePath := filepath.Join(root, "notices", "stale.txt")
	if err := os.WriteFile(stalePath, []byte("leftover\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	diffs, err = CheckOutputs(root, files)
	if err != nil {
		t.Fatalf("CheckOutputs with stale file failed: %v", err)
	}
	if len(diffs) != 1 || !strings.Contains(diffs[0], "notices/stale.txt") {
		t.Fatalf("expected stale file diff, got: %v", diffs)
	}

	// Re-running WriteOutputs must remove stale files under notices/.
	if err := WriteOutputs(root, files); err != nil {
		t.Fatalf("WriteOutputs cleanup failed: %v", err)
	}
	if _, err := os.Stat(stalePath); !os.IsNotExist(err) {
		t.Fatalf("expected stale file to be removed, stat err: %v", err)
	}
	diffs, err = CheckOutputs(root, files)
	if err != nil {
		t.Fatalf("CheckOutputs after cleanup failed: %v", err)
	}
	if len(diffs) != 0 {
		t.Fatalf("expected no diffs after cleanup, got: %v", diffs)
	}
}

func TestRunCLISubcommands(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	fakeInput := Input{
		GoDeps: []GoDep{{Name: "example.com/a", Version: "v1.0.0", License: "MIT", LicenseText: "MIT A"}},
		WebDeps: []WebDep{{Name: "pkg-b", Version: "2.0.0", License: "ISC", LicenseText: "ISC B"}},
		Adapted: []AdaptedNotice{{Name: "emersion/go-webdav", License: "MIT", SourcePath: "internal/dav/LICENSE.go-webdav", Text: "MIT WebDAV"}},
	}
	collect := func(string) (Input, error) { return fakeInput, nil }

	var stdout, stderr bytes.Buffer
	if err := runWithCollector([]string{"generate", "--root", root}, &stdout, &stderr, collect); err != nil {
		t.Fatalf("generate failed: %v (stderr: %s)", err, stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	if err := runWithCollector([]string{"check", "--root", root}, &stdout, &stderr, collect); err != nil {
		t.Fatalf("check failed after generate: %v (stderr: %s)", err, stderr.String())
	}

	// Mutate a generated file and confirm check returns a non-nil error with guidance.
	if err := os.WriteFile(filepath.Join(root, "notices", "web-licenses.txt"), []byte("tampered\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	stdout.Reset()
	stderr.Reset()
	if err := runWithCollector([]string{"check", "--root", root}, &stdout, &stderr, collect); err == nil {
		t.Fatal("expected check to fail on tampered file")
	}
	if !strings.Contains(stderr.String(), "notices/web-licenses.txt") || !strings.Contains(stderr.String(), "make generate-notices") {
		t.Fatalf("expected helpful diff guidance on stderr, got: %s", stderr.String())
	}
}

func TestCommittedNoticesConsistent(t *testing.T) {
	t.Parallel()

	root := filepath.Clean(filepath.Join("..", ".."))
	required := []string{
		"NOTICE",
		filepath.Join("notices", "dependencies.csv"),
		filepath.Join("notices", "go-licenses.txt"),
		filepath.Join("notices", "web-licenses.txt"),
	}
	contents := make(map[string]string, len(required))
	for _, rel := range required {
		data, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			t.Fatalf("reading %s: %v", rel, err)
		}
		if len(data) == 0 {
			t.Fatalf("%s is empty", rel)
		}
		if bytes.ContainsRune(data, '\r') {
			t.Fatalf("%s contains CR line endings", rel)
		}
		contents[filepath.ToSlash(rel)] = string(data)
	}

	// Ensure no unexpected files exist in notices/.
	entries, err := os.ReadDir(filepath.Join(root, "notices"))
	if err != nil {
		t.Fatalf("reading notices/: %v", err)
	}
	for _, entry := range entries {
		if entry.Name() == ".DS_Store" {
			continue
		}
		if entry.Type()&fs.ModeDir != 0 {
			t.Fatalf("unexpected directory in notices/: %s", entry.Name())
		}
		rel := "notices/" + entry.Name()
		if _, ok := contents[rel]; !ok {
			t.Fatalf("unexpected file in notices/: %s", rel)
		}
	}

	if !strings.Contains(contents["notices/go-licenses.txt"], "Go Standard Library (The Go Authors)") {
		t.Errorf("notices/go-licenses.txt missing Go standard library license")
	}
	if !strings.Contains(contents["notices/go-licenses.txt"], "--- LICENSE-SQLITE_VEC ---") || !strings.Contains(contents["notices/go-licenses.txt"], "Copyright (c) 2024 Alex Garcia") {
		t.Errorf("notices/go-licenses.txt missing sqlite-vec MIT license (LICENSE-SQLITE_VEC)")
	}

	notice := contents["NOTICE"]
	for _, must := range []string{
		"/third-party-licenses.md",
		"/usr/share/doc/outpost/debian-sources.txt",
		"emersion/go-webdav",
		"LICENSE-SQLITE_VEC",
		"Copyright (c) 2024 Alex Garcia",
	} {
		if !strings.Contains(notice, must) {
			t.Errorf("NOTICE missing %q", must)
		}
	}

	rows, err := csv.NewReader(strings.NewReader(contents["notices/dependencies.csv"])).ReadAll()
	if err != nil {
		t.Fatalf("parsing notices/dependencies.csv: %v", err)
	}
	if len(rows) < 2 {
		t.Fatalf("expected dependencies in notices/dependencies.csv, got %d rows", len(rows))
	}
	goCount, webCount := 0, 0
	for _, row := range rows[1:] {
		if len(row) != 4 {
			t.Fatalf("malformed CSV row: %v", row)
		}
		eco, name, version, license := row[0], row[1], row[2], row[3]
		summaryLine := "- " + name + " " + version + " (" + license + ")"
		if !strings.Contains(notice, summaryLine) {
			t.Errorf("NOTICE missing summary line %q", summaryLine)
		}
		switch eco {
		case "go":
			goCount++
			if !strings.Contains(contents["notices/go-licenses.txt"], name+" ("+version+")") {
				t.Errorf("notices/go-licenses.txt missing %s (%s)", name, version)
			}
		case "web":
			webCount++
			if !strings.Contains(contents["notices/web-licenses.txt"], name+" ("+version+")") {
				t.Errorf("notices/web-licenses.txt missing %s (%s)", name, version)
			}
		default:
			t.Fatalf("unknown ecosystem %q in CSV", eco)
		}
	}
	if goCount == 0 || webCount == 0 {
		t.Fatalf("expected both go and web dependencies in CSV, got go=%d web=%d", goCount, webCount)
	}
}

func TestReleaseGoPackagesIncludesPushRelay(t *testing.T) {
	t.Parallel()

	seen := make(map[string]bool, len(releaseGoPackages))
	for _, p := range releaseGoPackages {
		seen[p.Pkg] = true
	}
	for _, want := range []string{"./cmd/outpost", "./cmd/outpost-push-relay"} {
		if !seen[want] {
			t.Errorf("releaseGoPackages missing %s: %+v", want, releaseGoPackages)
		}
	}
}
