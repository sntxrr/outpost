package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

const keysResetUnreadableUsage = "outpost keys reset-unreadable [--config outpost.toml] --confirm"

// keysCommands holds subcommands under "outpost keys". Add new keys
// subcommands (such as "rotate") in their own file by calling
// registerKeysCommand from init().
var keysCommands = commandRegistry{}

func registerKeysCommand(cmd command) {
	keysCommands.register(cmd)
}

func init() {
	registerKeysCommand(command{
		name:  "reset-unreadable",
		usage: []string{keysResetUnreadableUsage},
		run:   runKeysResetUnreadable,
	})
	registerCommand(command{
		name:      "keys",
		usageFunc: keysCommands.usageLines,
		run:       runKeys,
	})
}

func runKeys(cli cliContext, args []string) error {
	if len(args) > 0 {
		if sub, ok := keysCommands[args[0]]; ok {
			return sub.run(cli, args[1:])
		}
	}
	names := make([]string, 0, len(keysCommands))
	for name := range keysCommands {
		names = append(names, "'outpost keys "+name+"'")
	}
	slices.Sort(names)
	return fmt.Errorf("expected %s", strings.Join(names, " or "))
}

func runKeysResetUnreadable(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("keys reset-unreadable", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	confirm := flags.Bool("confirm", false, "Permanently discard unreadable credentials and reset affected TOTP enrollments")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", keysResetUnreadableUsage)
		fmt.Fprintln(cli.stderr, "Stop Outpost and restore any Master Keys you still have before running recovery.")
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	if !*confirm {
		return errors.New("recovery permanently discards unreadable credentials and resets affected TOTP enrollments; re-run with --confirm to proceed")
	}

	cfg, err := config.Resolve(config.Input{Env: cli.env, TOMLPath: *configPath})
	if err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(cfg.DataDir, "outpost.db")); err != nil {
		return fmt.Errorf("open existing Outpost database: %w", err)
	}
	lock, err := db.LockDataDir(cfg.DataDir)
	if err != nil {
		return err
	}
	defer lock.Close()

	ring, err := crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, false)
	switch {
	case err == nil:
		defer ring.Zeroize()
	case errors.Is(err, crypto.ErrMissingMasterKey) && strings.TrimSpace(cfg.MasterKeyFile) == "":
		// With no fallback file, all existing DEKs are unreadable. Startup
		// can create master.key after the database reset commits.
	default:
		return fmt.Errorf("load Master Key for recovery (fix configured key material first): %w", err)
	}

	ctx := cli.ctx
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cfg.DataDir})
	if err != nil {
		return err
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		return err
	}
	result, err := crypto.ResetUnreadableOffline(ctx, store, ring)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(cli.stdout, "Reset %d unreadable DEKs, cleared TOTP for %d Users, revoked %d App Passwords, and revoked %d MCP Access Tokens.\n",
		result.DEKs, result.TOTP, result.AppPasswords, result.MCPTokens)
	if err != nil {
		return err
	}
	if result.OIDCClientSecret {
		_, err = fmt.Fprintln(cli.stdout, "Removed the stored OIDC client secret. If your provider requires it, configure the secret before relying on OIDC sign-in.")
	}
	return err
}
