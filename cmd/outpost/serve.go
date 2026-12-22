package main

import (
	"context"
	"errors"
	"flag"
	"io"
	"os"
	"os/signal"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

func init() {
	registerCommand(command{
		name:  "serve",
		usage: []string{"outpost serve [--config outpost.toml]"},
		run:   runServe,
	})
}

func runServe(cli cliContext, args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var configPath string
	fs.StringVar(&configPath, "config", "", "Path to optional outpost.toml configuration file")
	if err := fs.Parse(args); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(cli.ctx, syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	result := make(chan error, 1)
	go func() {
		result <- serveInstance(ctx, cli.env, configPath, cli.stdout)
	}()

	select {
	case err := <-result:
		return err
	case <-ctx.Done():
		// Allow the Instance to drain, then give canceled handlers time to
		// unwind. A stuck handler cannot keep the CLI process alive indefinitely.
		timer := time.NewTimer(app.ShutdownGracePeriod + 2*time.Second)
		defer timer.Stop()
		select {
		case err := <-result:
			return err
		case <-timer.C:
			return errors.New("outpost shutdown deadline exceeded")
		}
	}
}

func serveInstance(ctx context.Context, env map[string]string, configPath string, stdout io.Writer) error {
	// Keep idle and post-load RSS compact on small self-hosted servers unless
	// the operator explicitly configured GOGC.
	if strings.TrimSpace(env["GOGC"]) == "" {
		prev := debug.SetGCPercent(50)
		defer debug.SetGCPercent(prev)
	}
	inst, err := app.New(app.Options{
		Env:      env,
		TOMLPath: configPath,
		LogSink:  stdout,
	})
	if err != nil {
		return err
	}
	lock, err := db.LockDataDir(inst.Config().DataDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	defer inst.Close()

	var tlsReload chan os.Signal
	if inst.Config().TLSCertFile != "" {
		tlsReload = make(chan os.Signal, 1)
		signal.Notify(tlsReload, syscall.SIGHUP)
		defer signal.Stop(tlsReload)
	}
	if err := inst.Start(ctx); err != nil {
		return err
	}
	// Release temporary startup allocations (migrations, OpenAPI route docs
	// pruning, and SQLite startup cache) so idle RSS stays compact.
	if store := inst.DB(); store != nil {
		store.ShrinkMemory(ctx)
	}
	debug.FreeOSMemory()
	return inst.Serve(ctx, tlsReload)
}
