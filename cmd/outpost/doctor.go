package main

import (
	"errors"
	"flag"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/doctor"
)

const doctorUsage = "outpost doctor [--config outpost.toml] [--json] [--live]"

func init() {
	registerCommand(command{
		name:  "doctor",
		usage: []string{doctorUsage},
		run:   runDoctor,
	})
}

func runDoctor(cli cliContext, args []string) error {
	flags := flag.NewFlagSet("doctor", flag.ContinueOnError)
	flags.SetOutput(cli.stderr)
	configPath := flags.String("config", "", "Path to optional outpost.toml configuration file")
	jsonOutput := flags.Bool("json", false, "Print the report as JSON")
	liveCheck := flags.Bool("live", false, "Probe OUTPOST_PUBLIC_URL over the network to verify live HTTPS reachability and proxy trust")
	flags.Usage = func() {
		fmt.Fprintln(cli.stderr, "Usage:", doctorUsage)
		fmt.Fprintln(cli.stderr, "Checks this install's data directory, keys, database, Storage Backends, media")
		fmt.Fprintln(cli.stderr, "tools, embeddings, public URL and backups, and prints one line per check with a fix.")
		fmt.Fprintln(cli.stderr, "It changes nothing and is safe to run while Outpost is serving.")
		fmt.Fprintln(cli.stderr, "Exits 1 when any check fails.")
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

	report := doctor.Run(cli.ctx, doctor.Options{
		ConfigInput: config.Input{Env: cli.env, TOMLPath: *configPath},
		LiveCheck:   *liveCheck,
	})
	write := report.WriteText
	if *jsonOutput {
		write = report.WriteJSON
	}
	if err := write(cli.stdout); err != nil {
		return err
	}
	if report.HasFailures() {
		// The report already names each failure and its fix.
		return &exitCodeError{code: 1}
	}
	return nil
}
