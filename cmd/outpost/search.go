package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/search"
)

const (
	searchReindexUsage      = "outpost search reindex [--config outpost.toml] [--pillar all|drive|notes|calendar|contacts|mail|tasks] [--json]"
	auditCLISearchReindexed = "cli.search_reindex"
)

var searchCommands = commandRegistry{}

func registerSearchCommand(cmd command) {
	searchCommands.register(cmd)
}

func init() {
	registerSearchCommand(command{
		name:  "reindex",
		usage: []string{searchReindexUsage},
		run:   runSearchReindex,
	})
	registerCommand(command{
		name:      "search",
		usageFunc: searchCommands.usageLines,
		run:       searchCommands.dispatch,
	})
}

func runSearchReindex(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("search reindex", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	pillarFlag := flags.String("pillar", string(search.PillarAll), "Pillar to rebuild (all, drive, notes, calendar, contacts, mail, or tasks)")
	jsonOutput := flags.Bool("json", false, "Print rebuild summary as JSON")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", searchReindexUsage)
		fmt.Fprintln(cli.stderr, "Stop Outpost before running this command. Rebuilds the chosen search index(es)")
		fmt.Fprintln(cli.stderr, "from canonical source rows under the data-directory lock. On a running Instance,")
		fmt.Fprintln(cli.stderr, "use Rebuild search index on the Admin Jobs screen instead.")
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

	pillar, err := search.ParsePillar(*pillarFlag)
	if err != nil {
		return err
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
		if errors.Is(err, db.ErrDataDirLocked) {
			return fmt.Errorf(
				"%w. If Outpost is running, open Admin -> Jobs and click \"Rebuild search index\" instead (or stop Outpost and wait for any other command to finish, then re-run this command)",
				err,
			)
		}
		return err
	}
	defer lock.Close()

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

	dbSettings, err := store.LoadOperationalSettings(ctx)
	if err != nil {
		return fmt.Errorf("load operational settings: %w", err)
	}
	cfg, err = config.Resolve(config.Input{Env: cli.env, TOMLPath: *configPath, DBSettings: dbSettings})
	if err != nil {
		return err
	}

	var driveSvc *drive.Service
	if search.NeedsDrive(pillar) {
		var cryptoSvc *crypto.Service
		keyCount, err := store.Queries().CountEncryptionKeys(ctx)
		if err != nil {
			return fmt.Errorf("count stored encryption keys: %w", err)
		}
		if keyCount > 0 {
			ring, err := crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, false)
			if err != nil {
				return fmt.Errorf("load Master Key: %w", err)
			}
			defer ring.Zeroize()
			cryptoSvc, err = crypto.NewService(store, ring, clk)
			if err != nil {
				return fmt.Errorf("init crypto service: %w", err)
			}
			if err := cryptoSvc.VerifyStoredDEKs(ctx); err != nil {
				return fmt.Errorf("verify Master Key: %w", err)
			}
		}
		driveSvc, err = drive.OpenWithOptions(ctx, drive.Options{
			Config: cfg,
			Store:  store,
			Crypto: cryptoSvc,
			Clock:  clk,
			Logger: slog.New(slog.NewTextHandler(cli.stderr, &slog.HandlerOptions{Level: slog.LevelWarn})),
		})
		if err != nil {
			return fmt.Errorf("open Drive storage: %w", err)
		}
		defer driveSvc.Close()
	}

	var jobsMgr *jobs.Manager
	embeddingsEnabled := cfg.AI.Embeddings.Enabled()
	if embeddingsEnabled {
		jobsMgr, err = jobs.NewManager(jobs.Options{
			Store:  store,
			Clock:  clk,
			Logger: slog.New(slog.NewTextHandler(cli.stderr, &slog.HandlerOptions{Level: slog.LevelWarn})),
		})
		if err != nil {
			return fmt.Errorf("init jobs queue for semantic backfill: %w", err)
		}
	} else if pillar == search.PillarAll || pillar == search.PillarDrive || pillar == search.PillarNotes || pillar == search.PillarMail {
		warnIfUnconfiguredSemanticIndexPresent(ctx, store, cli.stderr)
	}

	res, err := search.Reindex(ctx, search.ReindexOptions{
		Store:             store,
		Drive:             driveSvc,
		EmbeddingsEnabled: embeddingsEnabled,
		Jobs:              jobsMgr,
		Clock:             clk,
		Pillar:            pillar,
	})
	if err != nil {
		return err
	}

	if err := recordCLISearchReindexAudit(ctx, store, clk, res); err != nil {
		return fmt.Errorf("search indexes rebuilt, but failed to write audit entry: %w", err)
	}

	return writeSearchReindexOutput(cli.stdout, *jsonOutput, res)
}

func recordCLISearchReindexAudit(ctx context.Context, store *db.Store, clk clock.Clock, res search.ReindexResult) error {
	audID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	metaBytes, err := json.Marshal(res)
	if err != nil {
		return err
	}
	return store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
			ID:           audID,
			WorkspaceID:  sql.NullString{},
			ActorType:    "cli",
			ActorID:      "cli",
			Action:       auditCLISearchReindexed,
			TargetType:   sql.NullString{String: "search_index", Valid: true},
			TargetID:     sql.NullString{String: string(res.Pillar), Valid: true},
			ClientIp:     sql.NullString{},
			MetadataJson: string(metaBytes),
			CreatedAt:    db.FormatTime(clk.Now().UTC()),
		})
	})
}

func writeSearchReindexOutput(w io.Writer, asJSON bool, res search.ReindexResult) error {
	if asJSON {
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		return enc.Encode(res)
	}
	if _, err := fmt.Fprintf(w, "Rebuilt search indexes (%s):\n", res.Pillar); err != nil {
		return err
	}
	for _, p := range res.Pillars {
		var suffix string
		if p.SkippedWorkspaces > 0 {
			suffix = fmt.Sprintf(" (%d workspace(s) skipped: storage unavailable)", p.SkippedWorkspaces)
		}
		if p.SemanticVectorsCleared > 0 {
			suffix += fmt.Sprintf(" (cleared %d semantic vector ref(s))", p.SemanticVectorsCleared)
		}
		if _, err := fmt.Fprintf(w, "  %s: %s%s\n", p.Pillar, pluralizeSearchItemCount(p.Items), suffix); err != nil {
			return err
		}
	}
	if _, err := fmt.Fprintf(w, "Total: %s\n", pluralizeSearchItemCount(res.Total)); err != nil {
		return err
	}
	if res.SemanticBackfillEnqueued {
		if _, err := fmt.Fprintln(w, "Semantic search backfill queued (runs automatically when Outpost starts)."); err != nil {
			return err
		}
	}
	if res.SemanticResetSkippedReason != "" {
		if _, err := fmt.Fprintf(w, "Semantic vector reset skipped (%s).\n", res.SemanticResetSkippedReason); err != nil {
			return err
		}
	}
	return nil
}

func warnIfUnconfiguredSemanticIndexPresent(ctx context.Context, store *db.Store, stderr io.Writer) {
	var hasSemantic int
	err := store.Reader().QueryRowContext(ctx, `
		SELECT CASE
			WHEN EXISTS (SELECT 1 FROM embedding_indexes WHERE status IN ('active', 'building'))
			  OR EXISTS (SELECT 1 FROM embedding_runtime_state WHERE id = 1 AND enabled = 1)
			THEN 1 ELSE 0
		END
	`).Scan(&hasSemantic)
	if err == nil && hasSemantic == 1 {
		fmt.Fprintln(stderr, "Warning: database contains semantic search indexes, but embeddings are not enabled in this command's config or environment; semantic vectors were left unchanged. Pass --config or OUTPOST_AI_EMBEDDINGS_* to reset semantic vectors too.")
	}
}

func pluralizeSearchItemCount(n int64) string {
	if n == 1 {
		return "1 item"
	}
	return fmt.Sprintf("%d items", n)
}
