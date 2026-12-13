package aihelper

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

// Availability reports whether the host environment provides the external
// binaries required to run the built-in llama-server helper.
type Availability struct {
	LlamaServerFound bool
	LlamaServerPath  string
	PrlimitRequired  bool
	PrlimitFound     bool
	PrlimitPath      string
}

// Ready reports whether all helper binaries required on this platform are
// available.
func (a Availability) Ready() bool {
	if !a.LlamaServerFound {
		return false
	}
	if a.PrlimitRequired && !a.PrlimitFound {
		return false
	}
	return true
}

// ProbeOptions configures CheckAvailability for custom binary paths or tests.
type ProbeOptions struct {
	GOOS       string
	BinaryPath string
	LookPath   func(string) (string, error)
}

// ProbeAvailability checks whether llama-server and prlimit are available on
// the current host using runtime.GOOS and exec.LookPath.
func ProbeAvailability() Availability {
	return CheckAvailability(ProbeOptions{})
}

// CheckAvailability probes whether llama-server and prlimit are available under
// opts. On Linux, prlimit is required to enforce memory and core-dump limits.
func CheckAvailability(opts ProbeOptions) Availability {
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	lookPath := opts.LookPath
	if lookPath == nil {
		lookPath = exec.LookPath
	}

	avail := Availability{
		PrlimitRequired: goos == "linux",
	}
	if p, err := resolveBinaryPath(opts.BinaryPath, lookPath); err == nil {
		avail.LlamaServerFound = true
		avail.LlamaServerPath = p
	}
	if p, err := lookPath("prlimit"); err == nil && strings.TrimSpace(p) != "" {
		avail.PrlimitFound = true
		avail.PrlimitPath = p
	}
	return avail
}

func resolveBinaryPath(explicitPath string, lookPath func(string) (string, error)) (string, error) {
	if strings.TrimSpace(explicitPath) != "" {
		info, statErr := os.Stat(explicitPath)
		if statErr != nil || info.IsDir() {
			return "", fmt.Errorf("%w: %s", ErrBinaryNotFound, explicitPath)
		}
		return explicitPath, nil
	}
	p, lookErr := lookPath(DefaultBinaryName)
	if lookErr != nil {
		return "", fmt.Errorf("%w: %w", ErrBinaryNotFound, lookErr)
	}
	if strings.TrimSpace(p) == "" {
		return "", ErrBinaryNotFound
	}
	return p, nil
}
