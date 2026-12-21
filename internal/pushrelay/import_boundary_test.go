package pushrelay_test

import (
	"os/exec"
	"strings"
	"testing"
)

const outpostModulePrefix = "github.com/tumbleweedlabs/outpost/"

func goListDeps(t *testing.T, pkg string) []string {
	t.Helper()
	cmd := exec.Command("go", "list", "-deps", pkg)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list -deps %s failed: %v\n%s", pkg, err, string(out))
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	deps := make([]string, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line != "" {
			deps = append(deps, line)
		}
	}
	return deps
}

func TestPushRelayImportBoundaries(t *testing.T) {
	t.Parallel()

	t.Run("internal/pushrelay only imports allowed outpost packages", func(t *testing.T) {
		t.Parallel()
		allowed := map[string]bool{
			outpostModulePrefix + "internal/pushrelay":      true,
			outpostModulePrefix + "internal/pushrelay/wire": true,
			outpostModulePrefix + "internal/clock":          true,
		}
		deps := goListDeps(t, outpostModulePrefix+"internal/pushrelay")
		for _, dep := range deps {
			if strings.HasPrefix(dep, outpostModulePrefix) && !allowed[dep] {
				t.Errorf("forbidden internal/pushrelay dependency: %s (allowed: internal/pushrelay, internal/pushrelay/wire, internal/clock)", dep)
			}
		}
	})

	t.Run("internal/pushrelay/wire is a pure stdlib leaf package", func(t *testing.T) {
		t.Parallel()
		deps := goListDeps(t, outpostModulePrefix+"internal/pushrelay/wire")
		for _, dep := range deps {
			if dep == outpostModulePrefix+"internal/pushrelay/wire" {
				continue
			}
			// Stdlib packages never contain a dot in their first path element.
			first, _, _ := strings.Cut(dep, "/")
			if strings.Contains(first, ".") {
				t.Errorf("internal/pushrelay/wire must only import Go stdlib, found %s", dep)
			}
		}
	})

	t.Run("cmd/outpost-push-relay only imports allowed outpost packages", func(t *testing.T) {
		t.Parallel()
		allowed := map[string]bool{
			outpostModulePrefix + "cmd/outpost-push-relay":  true,
			outpostModulePrefix + "internal/pushrelay":      true,
			outpostModulePrefix + "internal/pushrelay/wire": true,
			outpostModulePrefix + "internal/clock":          true,
		}
		deps := goListDeps(t, outpostModulePrefix+"cmd/outpost-push-relay")
		for _, dep := range deps {
			if strings.HasPrefix(dep, outpostModulePrefix) && !allowed[dep] {
				t.Errorf("forbidden cmd/outpost-push-relay dependency: %s (allowed: cmd/outpost-push-relay, internal/pushrelay, internal/pushrelay/wire, internal/clock)", dep)
			}
		}
	})

	t.Run("relay packages never import Firebase Admin SDK", func(t *testing.T) {
		t.Parallel()
		for _, pkg := range []string{
			outpostModulePrefix + "internal/pushrelay",
			outpostModulePrefix + "cmd/outpost-push-relay",
		} {
			for _, dep := range goListDeps(t, pkg) {
				if strings.HasPrefix(dep, "firebase.google.com/") {
					t.Errorf("%s must never import Firebase Admin SDK (%s)", pkg, dep)
				}
			}
		}
	})

	t.Run("cmd/outpost never imports internal/pushrelay server package", func(t *testing.T) {
		t.Parallel()
		deps := goListDeps(t, outpostModulePrefix+"cmd/outpost")
		for _, dep := range deps {
			if dep == outpostModulePrefix+"internal/pushrelay" {
				t.Errorf("cmd/outpost must never import %s", dep)
			}
		}
	})
}
