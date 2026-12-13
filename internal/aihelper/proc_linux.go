//go:build linux

package aihelper

import (
	"errors"
	"os/exec"
	"syscall"
)

// setProcessGroup puts the helper in its own process group for clean teardown
// and sets Pdeathsig so the Linux kernel terminates the helper if Outpost
// exits abnormally without calling Stop. Callers must invoke cmd.Start and
// cmd.Wait on the same runtime.LockOSThread-pinned goroutine so Go never
// retires the parent OS thread while the child is still running.
func setProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid:   true,
		Pdeathsig: syscall.SIGKILL,
	}
}

func signalProcessGroup(pid int, sig syscall.Signal) error {
	if pid <= 0 {
		return nil
	}
	err := syscall.Kill(-pid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

func terminateProcessGroup(pid int) error {
	return signalProcessGroup(pid, syscall.SIGTERM)
}

func killProcessGroup(pid int) error {
	return signalProcessGroup(pid, syscall.SIGKILL)
}
