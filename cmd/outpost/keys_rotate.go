package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

const (
	keysRotateUsage  = "outpost keys rotate [--config outpost.toml] [--new-key-file path | --new-key-stdin]"
	maxKeyInputBytes = 4096
)

type masterKeyMode int

const (
	modeGeneratedFile masterKeyMode = iota
	modeExplicitFile
	modeEnvOrConfig
)

func init() {
	registerKeysCommand(command{
		name:  "rotate",
		usage: []string{keysRotateUsage},
		run:   runKeysRotate,
	})
}

func runKeysRotate(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("keys rotate", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	newKeyFile := flags.String("new-key-file", "", "Path to a file containing the single new Master Key (must use a fresh key ID)")
	newKeyStdin := flags.Bool("new-key-stdin", false, "Read the single new Master Key from standard input (generated-file mode only)")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", keysRotateUsage)
		fmt.Fprintln(cli.stderr, "Stop Outpost before rotating the Master Key. Re-wraps the Instance and per-User")
		fmt.Fprintln(cli.stderr, "data encryption keys in one transaction without re-encrypting stored data.")
		fmt.Fprintln(cli.stderr)
		fmt.Fprintln(cli.stderr, "How to supply the new Master Key by mode (always use a fresh key ID):")
		fmt.Fprintln(cli.stderr, "  Generated file (<data_dir>/master.key):")
		fmt.Fprintln(cli.stderr, "    Run 'outpost keys rotate' with no key flags to generate a fresh key and")
		fmt.Fprintln(cli.stderr, "    atomically replace master.key, or pass --new-key-file / --new-key-stdin")
		fmt.Fprintln(cli.stderr, "    with a fresh key ID (e.g. \"k2:<base64>\").")
		fmt.Fprintln(cli.stderr, "  Explicit key file (OUTPOST_MASTER_KEY_FILE or security.master_key_file):")
		fmt.Fprintln(cli.stderr, "    Put the new key first ahead of the old key in that file and run")
		fmt.Fprintln(cli.stderr, "    'outpost keys rotate', or keep the current file and pass --new-key-file.")
		fmt.Fprintln(cli.stderr, "    Update or swap the key file before starting Outpost.")
		fmt.Fprintln(cli.stderr, "  Environment or config value (OUTPOST_MASTER_KEY or security.master_key):")
		fmt.Fprintln(cli.stderr, "    Set it to \"<new_id>:<new>,<old_id>:<old>\" (new key first) and run")
		fmt.Fprintln(cli.stderr, "    'outpost keys rotate', or keep the current value and pass --new-key-file.")
		fmt.Fprintln(cli.stderr, "    Update the setting to only the new key before starting Outpost.")
		fmt.Fprintln(cli.stderr)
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
	newKeyPath := strings.TrimSpace(*newKeyFile)
	if newKeyPath != "" && *newKeyStdin {
		return errors.New("specify at most one of --new-key-file or --new-key-stdin")
	}

	cfg, err := config.Resolve(config.Input{Env: cli.env, TOMLPath: *configPath})
	if err != nil {
		return err
	}

	dbPath := filepath.Join(cfg.DataDir, "outpost.db")
	if _, err := os.Stat(dbPath); err != nil {
		return fmt.Errorf("open existing Outpost database: %w", err)
	}

	lock, err := db.LockDataDir(cfg.DataDir)
	if err != nil {
		return err
	}
	defer lock.Close()

	currentRing, err := crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, false)
	if err != nil {
		return fmt.Errorf("load current Master Key: %w", err)
	}
	defer currentRing.Zeroize()

	mode := detectMasterKeyMode(cfg)

	if *newKeyStdin && mode != modeGeneratedFile {
		return errors.New("--new-key-stdin is only supported in generated-file mode so the new Master Key is saved on disk before commit; save the new key first and pass --new-key-file or add it to your Master Key ring")
	}

	var targetRing *crypto.KeyRing
	switch {
	case newKeyPath != "":
		targetRing, err = readSingleMasterKeyFile(newKeyPath)
		if err != nil {
			return err
		}
		defer targetRing.Zeroize()
	case *newKeyStdin:
		targetRing, err = readSingleMasterKeyStdin(cli.stdin)
		if err != nil {
			return err
		}
		defer targetRing.Zeroize()
	}

	if targetRing == nil && len(currentRing.KeyIDs()) < 2 && mode != modeGeneratedFile {
		suggested := crypto.NextGeneratedKeyID(currentRing.KeyIDs())
		switch mode {
		case modeEnvOrConfig:
			label := masterKeySettingLabel(cfg, *configPath)
			return fmt.Errorf(
				"no new Master Key provided: either set %s to %q (new key first), or pass --new-key-file",
				label, suggested+":<new>,"+currentRing.PrimaryKeyID()+":<old>",
			)
		case modeExplicitFile:
			return fmt.Errorf(
				"no new Master Key provided: either put the new key first in %s ahead of the old key (for example %q), or pass --new-key-file",
				cfg.MasterKeyFile, suggested+":<base64>",
			)
		}
	}

	ctx := cli.ctx
	clk := clock.RealClock{}
	store, err := db.Open(ctx, db.OpenOptions{DataDir: cfg.DataDir, DBPath: dbPath, Clock: clk})
	if err != nil {
		return err
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		return err
	}

	var result crypto.RotateResult
	if mode == modeGeneratedFile {
		result, err = crypto.RotateGeneratedKeyFileOffline(ctx, store, currentRing, targetRing, currentRing.FilePath(), clk)
	} else {
		result, err = crypto.RotateMasterKeyOffline(ctx, store, currentRing, targetRing, clk)
	}
	if err != nil {
		return err
	}

	return writeRotateOutput(cli.stdout, cfg, *configPath, mode, currentRing, newKeyPath, result)
}

func detectMasterKeyMode(cfg *config.Config) masterKeyMode {
	if strings.TrimSpace(cfg.MasterKey) != "" {
		return modeEnvOrConfig
	}
	if strings.TrimSpace(cfg.MasterKeyFile) != "" {
		return modeExplicitFile
	}
	return modeGeneratedFile
}

func masterKeySettingLabel(cfg *config.Config, configPath string) string {
	if s, ok := cfg.Setting("security.master_key"); ok && s.Source == config.SourceTOML {
		if strings.TrimSpace(configPath) != "" {
			return fmt.Sprintf("security.master_key in %s", configPath)
		}
		return "security.master_key in outpost.toml"
	}
	return "OUTPOST_MASTER_KEY"
}

func readSingleMasterKeyFile(path string) (*crypto.KeyRing, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("read new Master Key file %q: %w", path, err)
	}
	defer f.Close()
	ring, err := readSingleMasterKeyReader(f, fmt.Sprintf("new Master Key file %q", path))
	if err != nil {
		return nil, err
	}
	return ring, nil
}

func readSingleMasterKeyStdin(stdin io.Reader) (*crypto.KeyRing, error) {
	if file, ok := stdin.(*os.File); ok {
		stat, err := file.Stat()
		if err != nil {
			return nil, err
		}
		if stat.Mode()&os.ModeCharDevice != 0 {
			return nil, errors.New("provide the new Master Key on standard input from a pipe or protected file")
		}
	}
	return readSingleMasterKeyReader(stdin, "standard input")
}

func readSingleMasterKeyReader(r io.Reader, source string) (*crypto.KeyRing, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxKeyInputBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read new Master Key from %s: %w", source, err)
	}
	defer clear(raw)
	if len(raw) > maxKeyInputBytes {
		return nil, fmt.Errorf("new Master Key from %s exceeds %d bytes", source, maxKeyInputBytes)
	}
	ring, err := crypto.ParseKeyRing(string(raw))
	if err != nil {
		return nil, fmt.Errorf("parse new Master Key from %s: %w", source, err)
	}
	if len(ring.KeyIDs()) != 1 {
		ring.Zeroize()
		return nil, fmt.Errorf("new Master Key from %s must contain exactly one key", source)
	}
	return ring, nil
}

func writeRotateOutput(
	w io.Writer,
	cfg *config.Config,
	configPath string,
	mode masterKeyMode,
	currentRing *crypto.KeyRing,
	newKeyPath string,
	result crypto.RotateResult,
) error {
	switch {
	case result.DEKsRewrapped > 0:
		if _, err := fmt.Fprintf(w, "Re-wrapped %s from %s to Master Key %q.\n",
			pluralizeKeyCount(result.DEKsRewrapped), formatQuotedIDs(result.OldKeyIDs), result.NewKeyID); err != nil {
			return err
		}
		if result.DEKsAlreadyCurrent > 0 {
			if _, err := fmt.Fprintf(w, "%s already wrapped under Master Key %q.\n",
				pluralizeKeyCountVerb(result.DEKsAlreadyCurrent), result.NewKeyID); err != nil {
				return err
			}
		}
	case result.DEKsAlreadyCurrent == 1:
		if _, err := fmt.Fprintf(w, "The 1 stored encryption key is already wrapped under Master Key %q; no database changes were needed.\n",
			result.NewKeyID); err != nil {
			return err
		}
	case result.DEKsAlreadyCurrent > 1:
		if _, err := fmt.Fprintf(w, "All %d stored encryption keys are already wrapped under Master Key %q; no database changes were needed.\n",
			result.DEKsAlreadyCurrent, result.NewKeyID); err != nil {
			return err
		}
	default:
		if _, err := fmt.Fprintf(w, "No stored encryption keys needed re-wrapping; Master Key %q is ready.\n", result.NewKeyID); err != nil {
			return err
		}
	}

	if result.AppPasswordsRevoked > 0 {
		if _, err := fmt.Fprintf(w, "Revoked %s signed under retired Master Key ID(s) %s; affected Users must reissue them.\n",
			pluralizeAppPasswordCount(result.AppPasswordsRevoked), formatQuotedIDs(result.AppPasswordOldKeyIDs)); err != nil {
			return err
		}
	} else if len(result.AppPasswordOldKeyIDs) > 0 {
		if _, err := fmt.Fprintf(w, "Note: existing DAV App Passwords signed under old Master Key ID(s) %s will stop working once the old key is removed; affected Users must reissue them.\n",
			formatQuotedIDs(result.AppPasswordOldKeyIDs)); err != nil {
			return err
		}
	}

	if result.MCPTokensRevoked > 0 {
		if _, err := fmt.Fprintf(w, "Revoked %s signed under retired Master Key ID(s) %s; affected Users must reissue them.\n",
			pluralizeMCPTokenCount(result.MCPTokensRevoked), formatQuotedIDs(result.MCPTokenOldKeyIDs)); err != nil {
			return err
		}
	} else if len(result.MCPTokenOldKeyIDs) > 0 {
		if _, err := fmt.Fprintf(w, "Note: existing MCP Access Tokens signed under old Master Key ID(s) %s will stop working once the old key is removed; affected Users must reissue them.\n",
			formatQuotedIDs(result.MCPTokenOldKeyIDs)); err != nil {
			return err
		}
	}

	switch mode {
	case modeGeneratedFile:
		if _, err := fmt.Fprintf(w, "Updated %s to Master Key %q (mode 0600).\n", currentRing.FilePath(), result.NewKeyID); err != nil {
			return err
		}
		_, err := fmt.Fprintf(w, "Before starting Outpost: back up %s separately from database backups. No configuration changes are needed.\n", currentRing.FilePath())
		return err

	case modeExplicitFile:
		if newKeyPath != "" {
			if s, ok := cfg.Setting("security.master_key_file"); ok && s.Source == config.SourceTOML {
				cfgName := configPath
				if strings.TrimSpace(cfgName) == "" {
					cfgName = "outpost.toml"
				}
				_, err := fmt.Fprintf(w, "Before starting Outpost: replace %s with %s, or update security.master_key_file in %s to %q.\n",
					cfg.MasterKeyFile, newKeyPath, cfgName, newKeyPath)
				return err
			}
			_, err := fmt.Fprintf(w, "Before starting Outpost: replace %s with %s, or set OUTPOST_MASTER_KEY_FILE=%s.\n",
				cfg.MasterKeyFile, newKeyPath, newKeyPath)
			return err
		}
		removed := currentRing.KeyIDs()[1:]
		_, err := fmt.Fprintf(w, "Before starting Outpost: update %s to contain only Master Key %q and remove the old key(s) (%s).\n",
			cfg.MasterKeyFile, result.NewKeyID, formatQuotedIDs(removed))
		return err

	default: // modeEnvOrConfig
		label := masterKeySettingLabel(cfg, configPath)
		if newKeyPath != "" {
			_, err := fmt.Fprintf(w, "Before starting Outpost: set %s to Master Key %q from %s and remove the old key(s).\n",
				label, result.NewKeyID, newKeyPath)
			return err
		}
		removed := currentRing.KeyIDs()[1:]
		_, err := fmt.Fprintf(w, "Before starting Outpost: update %s to contain only Master Key %q and remove the old key(s) (%s).\n",
			label, result.NewKeyID, formatQuotedIDs(removed))
		return err
	}
}

func pluralizeKeyCount(n int) string {
	if n == 1 {
		return "1 encryption key"
	}
	return fmt.Sprintf("%d encryption keys", n)
}

func pluralizeKeyCountVerb(n int) string {
	if n == 1 {
		return "1 encryption key is"
	}
	return fmt.Sprintf("%d encryption keys are", n)
}

func pluralizeAppPasswordCount(n int64) string {
	if n == 1 {
		return "1 DAV App Password"
	}
	return fmt.Sprintf("%d DAV App Passwords", n)
}

func pluralizeMCPTokenCount(n int64) string {
	if n == 1 {
		return "1 MCP Access Token"
	}
	return fmt.Sprintf("%d MCP Access Tokens", n)
}

func formatQuotedIDs(ids []string) string {
	if len(ids) == 0 {
		return "previous key(s)"
	}
	quoted := make([]string, len(ids))
	for i, id := range ids {
		quoted[i] = fmt.Sprintf("%q", id)
	}
	return strings.Join(quoted, ", ")
}
