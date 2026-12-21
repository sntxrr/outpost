// Command outpost-fakes3 runs the loopback-only SigV4-verifying fake S3 server
// from internal/testutil/fakes3 as a standalone process. Mobile integration
// tests start it next to the compiled outpost binary and attach it to a
// Workspace as S3 storage, so Drive operations that queue S3 jobs (`202`)
// run end to end without real cloud storage.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

type listeningEvent struct {
	Msg       string   `json:"msg"`
	URL       string   `json:"url"`
	Region    string   `json:"region"`
	AccessKey string   `json:"access_key_id"`
	SecretKey string   `json:"secret_access_key"`
	Buckets   []string `json:"buckets"`
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "outpost-fakes3: %v\n", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("outpost-fakes3", flag.ContinueOnError)
	buckets := fs.String("buckets", "outpost-test", "comma-separated bucket names to create")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var names []string
	for _, name := range strings.Split(*buckets, ",") {
		if name = strings.TrimSpace(name); name != "" {
			names = append(names, name)
		}
	}
	server := fakes3.NewServer(fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, names...)
	defer server.Close()

	if err := json.NewEncoder(stdout).Encode(listeningEvent{
		Msg:       "listening",
		URL:       server.URL(),
		Region:    fakes3.TestRegion,
		AccessKey: fakes3.TestAccessKey,
		SecretKey: fakes3.TestSecretKey,
		Buckets:   names,
	}); err != nil {
		return err
	}
	<-ctx.Done()
	return nil
}
