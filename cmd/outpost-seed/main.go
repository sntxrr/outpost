// Command outpost-seed populates an Outpost data directory with the ADR-0017
// Reference Workspace (about 10,000 emails, 5,000 Drive files, 1,000 Notes,
// and 2,000 Calendar events and Contacts) using Outpost's own storage,
// indexing, and mail sync services.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/seed"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], config.EnvMapFromOS(), os.Stdout, os.Stderr, nil))
}

func run(ctx context.Context, args []string, env map[string]string, stdout, stderr io.Writer, argon2 *app.Argon2Params) int {
	if err := execute(ctx, args, env, stdout, stderr, argon2); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		fmt.Fprintf(stderr, "outpost-seed: %v\n", err)
		return 1
	}
	return 0
}

func execute(ctx context.Context, args []string, env map[string]string, stdout, stderr io.Writer, argon2 *app.Argon2Params) error {
	defaults := seed.DefaultOptions()
	fs := flag.NewFlagSet("outpost-seed", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		opts       = defaults
		showcase   bool
		anchorRaw  string
		jsonOutput bool
		quiet      bool
	)
	fs.BoolVar(&showcase, "showcase", false, "Build the deterministic Showcase Workspace (Maya Lin) instead of the Reference Workspace")
	fs.StringVar(&anchorRaw, "anchor", "", "Anchor date/time for -showcase (RFC3339, YYYY-MM-DDTHH:MM:SS, or YYYY-MM-DD; defaults to 2026-12-08T09:00:00 local)")
	fs.StringVar(&opts.TOMLPath, "config", "", "Path to optional outpost.toml configuration file")
	fs.StringVar(&opts.DataDir, "data-dir", "", "Outpost data directory (overrides OUTPOST_DATA_DIR)")
	fs.StringVar(&opts.Email, "email", defaults.Email, "Target User email address (bootstrapped if uninitialized)")
	fs.StringVar(&opts.Username, "username", defaults.Username, "Target User username")
	fs.StringVar(&opts.DisplayName, "display-name", defaults.DisplayName, "Target User display name")
	fs.StringVar(&opts.Password, "password", defaults.Password, "Target User password when bootstrapping")
	fs.StringVar(&opts.InstanceName, "instance-name", defaults.InstanceName, "Instance display name when bootstrapping")

	fs.IntVar(&opts.Emails, "emails", defaults.Emails, "Number of emails to seed (0 to skip)")
	fs.IntVar(&opts.Files, "files", defaults.Files, "Number of Drive files to seed (0 to skip)")
	fs.IntVar(&opts.Notes, "notes", defaults.Notes, "Number of Notes to seed (0 to skip)")
	fs.IntVar(&opts.Events, "events", defaults.Events, "Number of Calendar events to seed (0 to skip)")
	fs.IntVar(&opts.Contacts, "contacts", defaults.Contacts, "Number of Contacts to seed (0 to skip)")

	fs.Int64Var(&opts.Seed, "seed", defaults.Seed, "Deterministic PRNG seed")
	fs.IntVar(&opts.MailSpanDays, "mail-span-days", defaults.MailSpanDays, "Number of days across which seeded emails are spread")
	fs.StringVar(&opts.MailLocalCopyWindow, "mail-local-copy-window", defaults.MailLocalCopyWindow, "Mail local-copy window (30d, 90d, 1y, or all)")

	fs.StringVar(&opts.IMAPAddr, "imap-addr", "", "External outpost-fakemail plain IMAP host:port (empty starts an ephemeral server)")
	fs.StringVar(&opts.SMTPAddr, "smtp-addr", "", "External outpost-fakemail plain SMTP host:port (optional)")
	fs.StringVar(&opts.MailUser, "mail-user", "", "IMAP/SMTP username (defaults to --email)")
	fs.StringVar(&opts.MailPassword, "mail-password", defaults.MailPassword, "IMAP/SMTP password")
	fs.StringVar(&opts.MailControlURL, "mail-control-url", "", "Optional outpost-fakemail control URL to bulk-seed via POST /messages/bulk (omit if outpost-fakemail was started with -bulk-seed)")

	fs.BoolVar(&jsonOutput, "json", false, "Print structured JSON summary to stdout")
	fs.BoolVar(&quiet, "quiet", false, "Suppress progress lines on stderr")

	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: outpost-seed [flags]")
		fmt.Fprintln(stderr, "\nBuilds a realistic Reference Workspace (ADR-0017) or a deterministic Showcase Workspace (-showcase) in an Outpost data directory.")
		fmt.Fprintln(stderr, "")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return fmt.Errorf("unexpected positional argument %q", fs.Arg(0))
	}

	setFlags := make(map[string]bool)
	fs.Visit(func(f *flag.Flag) {
		setFlags[f.Name] = true
	})

	var (
		res seed.Result
		err error
	)
	if showcase {
		for _, refOnly := range []string{
			"emails", "files", "notes", "events", "contacts",
			"seed", "mail-span-days", "mail-local-copy-window",
			"imap-addr", "smtp-addr", "mail-user", "mail-password", "mail-control-url",
		} {
			if setFlags[refOnly] {
				return fmt.Errorf("flag -%s cannot be combined with -showcase", refOnly)
			}
		}
		anchor, parseErr := seed.ParseAnchorTime(anchorRaw, time.Local)
		if parseErr != nil {
			return parseErr
		}
		showcaseOpts := seed.DefaultShowcaseOptions()
		showcaseOpts.TOMLPath = opts.TOMLPath
		showcaseOpts.DataDir = opts.DataDir
		showcaseOpts.Env = env
		showcaseOpts.Anchor = anchor
		showcaseOpts.Argon2Params = argon2
		if !quiet {
			showcaseOpts.Progress = stderr
		}
		if setFlags["email"] {
			showcaseOpts.Email = opts.Email
		}
		if setFlags["username"] {
			showcaseOpts.Username = opts.Username
		}
		if setFlags["display-name"] {
			showcaseOpts.DisplayName = opts.DisplayName
		}
		if setFlags["password"] {
			showcaseOpts.Password = opts.Password
		}
		if setFlags["instance-name"] {
			showcaseOpts.InstanceName = opts.InstanceName
		}
		res, err = seed.RunShowcase(ctx, showcaseOpts)
	} else {
		if setFlags["anchor"] {
			return errors.New("-anchor requires -showcase")
		}
		opts.Env = env
		opts.Argon2Params = argon2
		if !quiet {
			opts.Progress = stderr
		}
		res, err = seed.Run(ctx, opts)
	}
	if err != nil {
		return err
	}

	if jsonOutput {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(res)
	}

	if res.Mode == "showcase" {
		loginLine := fmt.Sprintf("Login: %s (username: %s, workspace %s)", res.Email, res.Username, res.WorkspaceID)
		if res.Password != "" {
			loginLine = fmt.Sprintf("Login: %s (username: %s, password: %s, workspace %s)", res.Email, res.Username, res.Password, res.WorkspaceID)
		}
		shareLine := fmt.Sprintf("Share Links: %d active", res.Counts.ShareLinks)
		if res.ShareLinkPassword != "" {
			shareLine = fmt.Sprintf("Share Links: %d active (password-protected Share Link password: %s)", res.Counts.ShareLinks, res.ShareLinkPassword)
		}
		_, err = fmt.Fprintf(stdout,
			"Seeded Showcase Workspace in %s\n"+
				"Anchor: %s\n"+
				"%s\n"+
				"Drive: %d files in %d folders (%d drive_fts rows)\n"+
				"Notes: %d notes (%d notes_fts rows)\n"+
				"Calendar: %d events across %d calendars (%d calendar_fts rows)\n"+
				"Contacts: %d contacts across %d address books and %d groups (%d contacts_fts rows)\n"+
				"Tasks: %d tasks (%d tasks_fts rows)\n"+
				"Email: %d messages in %d threads across %d folders (%d mail_fts rows, %d cached blobs)\n"+
				"%s\n"+
				"SQLite busy logs: %d | Peak heap: %.1f MiB | Peak sys: %.1f MiB | Total: %dms\n",
			res.DataDir,
			res.Anchor,
			loginLine,
			res.Counts.DriveFiles, res.Counts.DriveFolders, res.Counts.DriveFTSRows,
			res.Counts.Notes, res.Counts.NotesFTSRows,
			res.Counts.CalendarEvents, res.Counts.Calendars, res.Counts.CalendarFTS,
			res.Counts.Contacts, res.Counts.AddressBooks, res.Counts.ContactGroups, res.Counts.ContactsFTS,
			res.Counts.Tasks, res.Counts.TasksFTSRows,
			res.Counts.MailMessages, res.Counts.MailThreads, res.Counts.MailFolders, res.Counts.MailFTSRows, res.Counts.MailBlobs,
			shareLine,
			res.SQLiteBusyLogs,
			float64(res.PeakHeapBytes)/(1024*1024),
			float64(res.PeakSysBytes)/(1024*1024),
			res.DurationsMS["total"],
		)
		return err
	}

	_, err = fmt.Fprintf(stdout,
		"Seeded Reference Workspace in %s\n"+
			"User: %s (%s, workspace %s)\n"+
			"Drive: %d files in %d folders (%d drive_fts rows)\n"+
			"Notes: %d notes (%d notes_fts rows)\n"+
			"Calendar: %d events across %d calendars (%d calendar_fts rows)\n"+
			"Contacts: %d contacts across %d address books and %d groups (%d contacts_fts rows)\n"+
			"Email: %d messages in %d threads across %d folders (%d mail_fts rows, %d cached blobs)\n"+
			"SQLite busy logs: %d | Peak heap: %.1f MiB | Peak sys: %.1f MiB | Total: %dms\n",
		res.DataDir,
		res.Email, res.Username, res.WorkspaceID,
		res.Counts.DriveFiles, res.Counts.DriveFolders, res.Counts.DriveFTSRows,
		res.Counts.Notes, res.Counts.NotesFTSRows,
		res.Counts.CalendarEvents, res.Counts.Calendars, res.Counts.CalendarFTS,
		res.Counts.Contacts, res.Counts.AddressBooks, res.Counts.ContactGroups, res.Counts.ContactsFTS,
		res.Counts.MailMessages, res.Counts.MailThreads, res.Counts.MailFolders, res.Counts.MailFTSRows, res.Counts.MailBlobs,
		res.SQLiteBusyLogs,
		float64(res.PeakHeapBytes)/(1024*1024),
		float64(res.PeakSysBytes)/(1024*1024),
		res.DurationsMS["total"],
	)
	return err
}
