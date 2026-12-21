package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

const (
	goLicensesTool = "github.com/google/go-licenses/v2@v2.0.1"
	outpostModule  = "github.com/tumbleweedlabs/outpost"
	reportTemplate = `{{ range . }}{{ printf "%q\t%q\t%q\t%q\n" .Name .Version .LicensePath .LicenseName }}{{ end }}`
)

type goTarget struct {
	GOOS   string
	GOARCH string
}

type goReleasePackage struct {
	Pkg     string
	GoFlags string
}

// Fixed release targets so generated notices are identical on macOS and Linux
// and include every dependency shipped in any published Outpost binary.
var releaseTargets = []goTarget{
	{GOOS: "linux", GOARCH: "amd64"},
	{GOOS: "linux", GOARCH: "arm64"},
	{GOOS: "darwin", GOARCH: "arm64"},
}

// Shipped Go binaries whose third-party dependencies are collected into NOTICE
// and notices/.
var releaseGoPackages = []goReleasePackage{
	{Pkg: "./cmd/outpost", GoFlags: "-tags=webui"},
	{Pkg: "./cmd/outpost-push-relay", GoFlags: ""},
}

func collectAll(root string) (Input, error) {
	webBuildDir := filepath.Join(root, "web", "build")
	if info, err := os.Stat(webBuildDir); err != nil || !info.IsDir() {
		return Input{}, fmt.Errorf("%s is missing; run `npm --prefix web run build` (or `make generate-notices`) first", webBuildDir)
	}

	var (
		goToolchain  *ToolchainNotice
		goDeps       []GoDep
		webDeps      []WebDep
		webResources []WebResourceLicense
		adapted      []AdaptedNotice
		toolchainErr error
		goErr        error
		webErr       error
		adaptedErr   error
		wg           sync.WaitGroup
	)

	wg.Add(4)
	go func() {
		defer wg.Done()
		goToolchain, toolchainErr = collectGoToolchain(root)
	}()
	go func() {
		defer wg.Done()
		goDeps, goErr = collectGoDeps(root)
	}()
	go func() {
		defer wg.Done()
		webDeps, webResources, webErr = collectWebDeps(root)
	}()
	go func() {
		defer wg.Done()
		adapted, adaptedErr = collectAdapted(root)
	}()
	wg.Wait()

	if toolchainErr != nil {
		return Input{}, fmt.Errorf("collecting Go toolchain notices: %w", toolchainErr)
	}
	if goErr != nil {
		return Input{}, fmt.Errorf("collecting Go dependencies: %w", goErr)
	}
	if webErr != nil {
		return Input{}, fmt.Errorf("collecting web dependencies: %w", webErr)
	}
	if adaptedErr != nil {
		return Input{}, fmt.Errorf("collecting adapted notices: %w", adaptedErr)
	}

	return Input{
		GoToolchain:  goToolchain,
		GoDeps:       goDeps,
		WebDeps:      webDeps,
		WebResources: webResources,
		Adapted:      adapted,
	}, nil
}

func collectGoToolchain(root string) (*ToolchainNotice, error) {
	cmd := exec.Command("go", "env", "GOROOT")
	cmd.Dir = root
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("running go env GOROOT: %w", err)
	}
	goroot := strings.TrimSpace(string(out))
	if goroot == "" {
		return nil, fmt.Errorf("go env GOROOT returned empty path")
	}
	licenseData, err := os.ReadFile(filepath.Join(goroot, "LICENSE"))
	if err != nil {
		return nil, fmt.Errorf("reading Go toolchain LICENSE: %w", err)
	}
	patentsData, err := os.ReadFile(filepath.Join(goroot, "PATENTS"))
	if err != nil {
		return nil, fmt.Errorf("reading Go toolchain PATENTS: %w", err)
	}
	licenseText := NormalizeText(string(licenseData))
	patentsText := NormalizeText(string(patentsData))
	if strings.TrimSpace(licenseText) == "" || strings.TrimSpace(patentsText) == "" {
		return nil, fmt.Errorf("Go toolchain LICENSE or PATENTS is empty")
	}
	return &ToolchainNotice{
		LicenseText: licenseText,
		PatentsText: patentsText,
	}, nil
}

func collectGoDeps(root string) ([]GoDep, error) {
	tmpDir, err := os.MkdirTemp("", "outpost-notices-go-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	binDir := filepath.Join(tmpDir, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		return nil, err
	}

	// Build go-licenses for the host platform regardless of caller GOOS/GOARCH.
	installCmd := exec.Command("go", "install", goLicensesTool)
	installCmd.Dir = root
	installCmd.Env = append(filterEnv(os.Environ(), "GOOS", "GOARCH", "GOBIN", "GOFLAGS"), "GOBIN="+binDir)
	if out, err := installCmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("installing %s: %w\n%s", goLicensesTool, err, strings.TrimSpace(string(out)))
	}

	goLicensesBin := filepath.Join(binDir, "go-licenses")
	tmplPath := filepath.Join(tmpDir, "report.tmpl")
	if err := os.WriteFile(tmplPath, []byte(reportTemplate), 0o644); err != nil {
		return nil, err
	}

	totalJobs := len(releaseTargets) * len(releaseGoPackages)
	reports := make([][]RawGoEntry, totalJobs)
	errs := make([]error, totalJobs)
	var wg sync.WaitGroup
	jobIdx := 0
	for _, target := range releaseTargets {
		for _, pkg := range releaseGoPackages {
			idx := jobIdx
			jobIdx++
			wg.Add(1)
			go func(idx int, t goTarget, p goReleasePackage) {
				defer wg.Done()
				cmd := exec.Command(goLicensesBin, "report",
					"--ignore", outpostModule,
					"--template", tmplPath,
					p.Pkg,
				)
				cmd.Dir = root
				env := append(
					filterEnv(os.Environ(), "CGO_ENABLED", "GOOS", "GOARCH", "GOFLAGS"),
					"CGO_ENABLED=0",
					"GOOS="+t.GOOS,
					"GOARCH="+t.GOARCH,
				)
				if p.GoFlags != "" {
					env = append(env, "GOFLAGS="+p.GoFlags)
				}
				cmd.Env = env
				var stdout, stderr bytes.Buffer
				cmd.Stdout = &stdout
				cmd.Stderr = &stderr
				if err := cmd.Run(); err != nil {
					errs[idx] = fmt.Errorf("go-licenses report (%s %s/%s): %w\n%s", p.Pkg, t.GOOS, t.GOARCH, err, strings.TrimSpace(stderr.String()))
					return
				}
				parsed, err := ParseGoReport(stdout.String())
				if err != nil {
					errs[idx] = fmt.Errorf("parsing go-licenses report (%s %s/%s): %w", p.Pkg, t.GOOS, t.GOARCH, err)
					return
				}
				reports[idx] = parsed
			}(idx, target, pkg)
		}
	}
	wg.Wait()

	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	if err := resolveKnownUnclassifiedGoLicenses(root, reports); err != nil {
		return nil, err
	}
	return MergeGoReports(reports)
}

// knownUnclassifiedGoLicense maps Go module paths whose LICENSE file uses an
// OSI-approved permissive license that google/go-licenses/v2 fails to classify
// (such as MIT-0 "MIT No Attribution") to the expected SPDX identifier and
// required verbatim header prefix verified from the module's LICENSE file.
type knownUnclassifiedGoLicense struct {
	modulePath     string
	spdx           string
	requiredPrefix string
}

var knownUnclassifiedGoLicenses = []knownUnclassifiedGoLicense{
	{
		modulePath:     "github.com/segmentio/asm",
		spdx:           "MIT-0",
		requiredPrefix: "MIT No Attribution",
	},
}

func resolveKnownUnclassifiedGoLicenses(root string, reports [][]RawGoEntry) error {
	cache := make(map[string]string)
	for _, report := range reports {
		for i := range report {
			entry := &report[i]
			if entry.LicensePath != "" && entry.LicensePath != "Unknown" &&
				entry.LicenseName != "" && entry.LicenseName != "Unknown" {
				continue
			}
			for _, spec := range knownUnclassifiedGoLicenses {
				if entry.Name != spec.modulePath && !strings.HasPrefix(entry.Name, spec.modulePath+"/") {
					continue
				}
				licPath, ok := cache[spec.modulePath]
				if !ok {
					cmd := exec.Command("go", "list", "-m", "-f", "{{.Dir}}", spec.modulePath)
					cmd.Dir = root
					out, err := cmd.Output()
					if err != nil {
						return fmt.Errorf("resolving module dir for %s: %w", spec.modulePath, err)
					}
					modDir := strings.TrimSpace(string(out))
					if modDir == "" {
						return fmt.Errorf("empty module dir for %s", spec.modulePath)
					}
					licPath = filepath.Join(modDir, "LICENSE")
					data, err := os.ReadFile(licPath)
					if err != nil {
						return fmt.Errorf("reading %s LICENSE: %w", spec.modulePath, err)
					}
					if !strings.HasPrefix(strings.TrimSpace(NormalizeText(string(data))), spec.requiredPrefix) {
						return fmt.Errorf("%s LICENSE does not start with expected %q header", spec.modulePath, spec.requiredPrefix)
					}
					cache[spec.modulePath] = licPath
				}
				entry.Name = spec.modulePath
				entry.LicensePath = licPath
				entry.LicenseName = spec.spdx
				break
			}
		}
	}
	return nil
}

func collectWebDeps(root string) ([]WebDep, []WebResourceLicense, error) {
	tmpFile, err := os.CreateTemp("", "outpost-notices-web-*.json")
	if err != nil {
		return nil, nil, err
	}
	outPath := tmpFile.Name()
	_ = tmpFile.Close()
	defer os.Remove(outPath)

	cmd := exec.Command("node", "scripts/export-licenses.mjs", outPath)
	cmd.Dir = filepath.Join(root, "web")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, nil, fmt.Errorf("running web/scripts/export-licenses.mjs: %w\n%s", err, strings.TrimSpace(stderr.String()))
	}

	data, err := os.ReadFile(outPath)
	if err != nil {
		return nil, nil, fmt.Errorf("reading web license export: %w", err)
	}
	var payload WebExportPayload
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, nil, fmt.Errorf("decoding web license export: %w", err)
	}
	return NormalizeWebPayload(payload)
}

func collectAdapted(root string) ([]AdaptedNotice, error) {
	rel := "internal/dav/LICENSE.go-webdav"
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		return nil, fmt.Errorf("reading %s: %w", rel, err)
	}
	text := NormalizeText(string(data))
	if strings.TrimSpace(text) == "" {
		return nil, fmt.Errorf("%s is empty", rel)
	}
	return []AdaptedNotice{
		{
			Name:       "emersion/go-webdav",
			License:    "MIT",
			SourcePath: rel,
			Text:       text,
		},
	}, nil
}

func filterEnv(env []string, drop ...string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		key, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		skip := false
		for _, d := range drop {
			if key == d {
				skip = true
				break
			}
		}
		if !skip {
			out = append(out, kv)
		}
	}
	return out
}
