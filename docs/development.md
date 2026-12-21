# Development

How to build Outpost from source, run a live development Instance, test Docker images, run verification checks, and update the API contract.

## Building and live development

Run `make build` (or `make build-binary`) to compile the production SPA and embed it in the pure-Go `outpost` binary (along with `outpost-fakemail`, `outpost-push-relay`, and `outpost-fakepush`). Run `./outpost serve` to serve both the web UI and the API. Fonts, icons, and scripts are served by the Instance. A plain Go build, including `go test -race ./...`, uses the committed placeholder and can run without Node or generated assets.

### Live development

`make dev` runs a live Instance with no Docker: the Go backend and the Vite dev server behind one HTTPS address. It prints the address (`make dev-address` prints it again later), which by default uses this machine's network IP on port 5173 so a phone or another computer can open it too. UI edits reload on save, and Go edits rebuild and restart the backend in a few seconds; if a Go build fails, the previous backend keeps running and the error is printed. A backend that stops on its own is restarted automatically. It requires Go and Node; media previews use `ffmpeg`, `vips`, and `pdftoppm` when installed.

Dev data lives in `~/outpost-dev-data` and survives restarts, so you only run first-time setup once. Before the backend applies a migration this data has not seen, `make dev` saves a snapshot of the whole folder. `make dev-snapshot` saves one by hand, `make dev-snapshots` lists them, and `make dev-restore` puts the newest back (`SNAPSHOT=<name>` for another). The five newest are kept. Stop a `make dev` running in a terminal before taking or restoring a snapshot.

The address is always HTTPS, signed by a local certificate authority, so sessions, cookies, and origin checks behave as they do on a real Instance. The first run creates a certificate authority in `~/outpost-dev-data/.dev/tls` (`ca.crt` and `ca.key`) and keeps it across restarts, restores, and network IP changes — only the server certificate is reissued. Trust `ca.crt` once per device to remove browser warnings (on macOS, add it to Keychain Access and set it to "Always Trust"; on iOS, install it as a profile and enable it under Settings → General → About → Certificate Trust Settings). To reuse an authority your devices already trust, place its `ca.crt` and `ca.key` in that folder before the first run.

On macOS, `make dev-install` registers a login service that runs the live Instance from the checkout where it was installed. `make dev-logs` follows its log, `make dev-address` prints its URL, and `make dev-uninstall` removes it. The service captures the `PATH` and `OUTPOST_*` variables from the shell that installed it and runs the runner binary built at install time, so re-run `make dev-install` after changing those settings or updating `cmd/outpost-dev`. One data folder serves one live Instance at a time; with the service installed, a separate `make dev` run needs its own `OUTPOST_DEV_DATA_DIR` and ports.

| Setting                    | Default              | Meaning                                                               |
| -------------------------- | -------------------- | --------------------------------------------------------------------- |
| `OUTPOST_DEV_DATA_DIR`     | `~/outpost-dev-data` | Where the dev data, snapshots, and logs live                          |
| `OUTPOST_DEV_HOST`         | `auto`               | Host in the address: `auto` (network IP), `localhost`, or a host name |
| `OUTPOST_DEV_PORT`         | `5173`               | Port of the HTTPS address                                             |
| `OUTPOST_DEV_BACKEND_PORT` | `18080`              | Loopback port the Go backend listens on behind Vite                   |

Signing in with Google requires `OUTPOST_DEV_HOST=localhost` or a host name, because Google does not redirect to a bare IP address; register the redirect URI with the `https://` address. Other `OUTPOST_*` environment variables reach the backend unchanged.

To run the two halves separately, start `npm --prefix web run dev` alongside an Outpost API. Started this way, Vite serves plain HTTP on loopback and proxies API and DAV requests to `http://127.0.0.1:8080`, or to `OUTPOST_DEV_BACKEND`. Set the API's `OUTPOST_PUBLIC_URL` to the loopback Vite origin (for example `http://localhost:5173`) so cookie-authenticated writes pass the origin check and qualify for the permanent same-machine loopback exception. Run `npm --prefix web test` for the frontend unit tests.

## Docker

For a production Instance, use the release image and the reference stack in `deploy/`, as described in [Install](https://github.com/tumbleweedlabs/outpost/wiki/Install#docker-compose).

The `compose.yaml` at the root of the repository is for quickstart and local development. It builds Outpost from your checkout and puts Caddy (`deploy/Caddyfile.local`, using Caddy's internal CA) in front of it over local HTTPS:

```sh
docker compose up --build -d
```

Open `https://localhost` to create the first Admin account (accept Caddy's internal CA warning once, or trust the root certificate from the `caddy-data` volume). Outpost stays off host ports on the private `outpost` bridge network with `OUTPOST_TRUSTED_PROXIES` set for Docker bridge subnets; Caddy binds `127.0.0.1:80` and `127.0.0.1:443` by default. Set `OUTPOST_HTTP_PORT`, `OUTPOST_HTTPS_PORT`, `OUTPOST_DOMAIN`, and `OUTPOST_PUBLIC_URL` to use different ports or a custom local hostname (for example `OUTPOST_HTTP_PORT=127.0.0.1:8080 OUTPOST_HTTPS_PORT=127.0.0.1:8443 OUTPOST_PUBLIC_URL=https://localhost:8443`). Data lives in the `outpost-data` volume mounted at `/var/lib/outpost` (with Caddy certificates in `caddy-data` and `caddy-config`), which `docker compose down` keeps and `--volumes` deletes. If you bind-mount a host directory instead, give UID/GID `10001:10001` ownership of it before starting Outpost.

The container image bundles FFmpeg, libvips with the libheif/libde265 HEIC decoder, and Poppler (`pdftoppm` and `pdftotext`). Outpost runs media helpers as isolated subprocesses. Inside the image, `/usr/share/doc/outpost/` contains Outpost's license, notices, Go dependency attributions, and exact Debian source links for bundled packages; Debian package licenses live under `/usr/share/doc/<package>/copyright`.

`bash scripts/test-docker.sh` (requires Docker Compose, `curl`, and `jq`) builds the image and runs it in a disposable Compose project behind Caddy over local HTTPS using the root `compose.yaml`, or the production reference stack when passed `--compose reference`. It runs `outpost doctor`, verifies HEIC, TIFF, PDF, and video previews, checks setup and sign-in across container restarts and replacements, tests Calendar/Contacts search and CalDAV/CardDAV reads with an App Password, and checks Mail startup with no accounts connected. Set `OUTPOST_IMAGE` to test a prebuilt image tag instead of building locally. The release workflow runs this check on each architecture before publishing ([release checklist](release-checklist.md#cut-a-release)).

## Verification and testing

Use the Go version in `go.mod` (`1.27.5`) and Node 26. From a checkout or worktree, run:

```sh
make preflight-setup   # first use and after web/package-lock.json changes
make preflight         # both required checks on this machine
```

On Linux hosts that need Chromium system libraries, run `make preflight-setup PLAYWRIGHT_INSTALL_FLAGS=--with-deps`. Run one browser/build invocation per worktree at a time so binaries and diagnostic outputs stay isolated.

Common targets:

- `go test -race ./path/to/package` — targeted Go tests during iteration
- `make ci-go` / `make ci-contract` — full race-enabled Go suite or contract + web + Playwright suite
- `make check-config-docs` / `make generate-config-docs` — verify or regenerate [`docs/configuration.md`](configuration.md) from `internal/config`
- `make check-bundle` — verify frontend bundle size budgets and import boundaries against `web/build` (run after `make build` / `make build-binary`)
- `make check-vulns` — scan Go and production web dependencies for vulnerabilities
- `make check-deploy` / `make check-packaging` — validate `deploy/` manifests, systemd units, release binary, and Docker smoke tests
- `make pre-pr BASE=origin/main` — blast-radius local gate run once before opening a PR: prints its plan up front, runs `ci-go-vet`, `ci-contract-checks`, `oasdiff` (requiring a local `v1.0.0` tag), changed Go packages plus direct reverse-dependents, affected + cross-pillar Playwright specs, and `scripts/check-new-tests --fast --no-build`, then reports all failures together (`scripts/pre-pr --list` previews the plan without running it)
- `make check-new-tests-fast BASE=origin/main` — lighter repeat check (`scripts/check-new-tests --fast`) running changed Go tests (`-race -count=3 -shuffle=on`) and Playwright specs (`--repeat-each=2`) without CPU saturation; add `--no-build` to reuse an existing binary
- `make check-new-tests BASE=origin/main` — full stress check for newly added or changed Go tests (`-race -count=5 -shuffle=on`) and Playwright specs (`--repeat-each=3`), then rerun under CPU load (`scripts/under-load`), useful when reproducing a suspected flake
- `make test-loaded` — run the full Go suite and all Playwright scenarios once under CPU load
- `make test-smoke` — build the embedded binary and run Chromium end-to-end tests against fresh temporary Instances (fails if Chromium requests any external HTTP origin; traces and logs saved to `web/test-results/` on failure)
- `make lint-workflows` — lint `.github/workflows/` with `actionlint`
- Script self-tests: `make check-interop-scripts`, `make test-go-test-shard`, `make test-build-release`, `make test-ghcr-manifest`, `make test-check-vulns`, `make test-check-api-break`, `make test-release-upgrade`, `make test-check-deploy`, `make test-check-binary`, `make test-check-new-tests`, `make test-pre-pr`, `make test-report-flakes`, `make test-mobile-compat`

### Local HTTPS in Go and Playwright tests

- **Go `TestInstance` (`internal/testutil`):** `testutil.NewTestInstance` starts its `httptest.Server` over local TLS (`https://127.0.0.1:<port>`) by default and sets `OUTPOST_PUBLIC_URL` to that `https://` address, so `__Host-outpost_session` cookies, `Secure` attributes, and HTTPS behavior are exercised by default. Pass `testutil.WithPlainHTTP()` only when a test specifically needs a plain-HTTP listener (for example, to test plain-HTTP refusal, Warn-mode notices, or `X-Forwarded-Proto` reverse-proxy handling against an `https://` `OUTPOST_PUBLIC_URL`).
- **Playwright E2E (`web/e2e/`):** `web/e2e/global-setup.ts` generates one shared self-signed loopback TLS certificate (`localhost`, `127.0.0.1`, `::1`) for the test run, exports it to Node workers via `NODE_EXTRA_CA_CERTS` (plus `OUTPOST_E2E_TLS_CERT`, `OUTPOST_E2E_TLS_KEY`, and `OUTPOST_E2E_TLS_SPKI_HASH`), and passes `--ignore-certificate-errors-spki-list` to Chromium. The `origin` fixture in `web/e2e/instance.ts` fronts each test Instance with a local HTTPS reverse proxy by default (`httpsProxy: true`, setting `OUTPOST_PUBLIC_URL` to the proxy's `https://127.0.0.1:<port>` origin and `OUTPOST_TRUSTED_PROXIES=127.0.0.1/32`). Set `test.use({ httpsProxy: false })` only for plain-HTTP-specific scenarios, and use `newTestContext(browser, options)` (which sets `ignoreHTTPSErrors: true`) when opening extra browser contexts.

### Mobile emulator & simulator QA (required way of working)

Unit tests (`make ci-mobile-checks`) and Node live-server integration tests (`npm --prefix mobile run test:integration`) do not execute Hermes, native Fabric layout, `WKWebView` / Android `WebView`, `@expo/dom-webview`, or iOS `NSURLSession` SSE streaming. Every mobile feature or Wave PR follows this required workflow before being marked ready for review:

1. **Define an itemized emulator/simulator testing list** in `mobile/docs/` (for example, [`mobile/docs/wave1-emulator-checklist.md`](../mobile/docs/wave1-emulator-checklist.md)) covering every user-facing screen, gesture/drawer, offline/online seam, dark-mode check, and native module surface introduced or modified by the change.
2. **Run a live local HTTPS Showcase Instance** (`outpost -tags webui` + `outpost-seed -showcase` + `outpost-fakemail`) with its ephemeral root CA trusted in the simulator keychain (`simctl keychain <udid> add-root-cert <ca.crt>`) or emulator user-CA store.
3. **Interactively verify every item on the testing list** on a booted iOS Simulator and/or Android Emulator (using `device_open` / `agent-device` / `device_screenshot` in T3 Code so visual and accessibility regressions are inspected directly), fixing any real-runtime or layout bugs discovered on-device and adding regression tests before finishing.
4. **Keep physical-device-only checks separate** (for example, release-build Android `dumpsys gfxinfo` benchmarks, real camera HEIC capture, and overnight background-task wakeups) in the matching `mobile/docs/wave*-real-device-checklist.md` human sign-off ticket.

### Required checks

Pull requests merge into `main` only when GitHub Actions checks (`all-go` and `all-contract` in `.github/workflows/ci.yml`) pass. `all-go` aggregates `go-vet`, 4 `go-app` slices, 2 `go-drive` slices, and 4 `go-rest` slices; `all-contract` aggregates `contract-checks` and 10 `e2e` slices (`PLAYWRIGHT_WORKERS: 2`, `retries: 1`).

### Nightly flake hunting

`.github/workflows/nightly-flake.yml` runs once nightly on `main` (`09:00 UTC`) and on manual `workflow_dispatch` (with optional `go_count` and `e2e_repeat` inputs). It runs 4 `go-app`, 2 `go-drive`, and 4 `go-rest` shards with `-race -shuffle=on -count=2` alongside 10 `e2e` shards (`PLAYWRIGHT_WORKERS: 2`, `--repeat-each=3`, `--retries=0`, `PW_TRACE=1`), then feeds all JSON reports and per-shard status files into `scripts/report-flakes`. On `refs/heads/main`, `report-flakes` opens or comments on deduplicated `Flaky test: <key>` issues (flagging `N/N` failures as likely regressions and collapsing >10 failures into a single summary issue); on any other ref it runs with `--dry-run`.

### Notices, seeding, and the load gate

- **Dependency notices:** `NOTICE` and `notices/` record licenses for every Go and web dependency shipped in the binary. Run `make generate-notices` after adding or upgrading dependencies and commit the result. `make check-notices` and `make check-licenses` run in `all-contract`; release builds refuse to start without valid notices.
- **Reference & Showcase Workspace seeder:** `cmd/outpost-seed` populates a data directory with either a realistic Reference Workspace ([ADR-0017](adr/0017-phased-mvp-build-sequence-and-testing-strategy.md) — ~10,000 emails, 5,000 Drive files, 1,000 Notes, 2,000 events, and 2,000 Contacts, using an ephemeral fake mail server unless `-imap-addr` is given) or the deterministic Showcase Workspace (`-showcase`, Maya Lin's demo Workspace used for README and wiki screenshots, anchored to a fixed date with `-anchor`, defaulting to `2026-12-08T09:00:00` local):

  ```sh
  go run ./cmd/outpost-seed -data-dir /tmp/outpost-seed
  go run ./cmd/outpost-seed -showcase -data-dir /tmp/outpost-showcase
  ```

  Flags like `-emails`, `-files`, `-notes`, `-events`, `-contacts`, and `-seed` adjust Reference Workspace counts and determinism; `-showcase` prints the Maya Lin login credentials and anchor timestamp on stdout (and in `-json` output). Run with `-h` to list all flags.
- **Docs screenshots:** `make docs-screenshots WIKI_DIR=<wiki checkout>` builds throwaway `outpost` and `outpost-seed` binaries, seeds a fresh Showcase Workspace in a temporary directory, captures the README (`docs/images/`) and wiki (`<WIKI_DIR>/images/`) shots at `2880×1800` via `web/playwright.docs.config.ts`, and replaces files in place only when visibly changed. Omit `WIKI_DIR` to update README screenshots only; pass `README_DIR=<dir>` to redirect README output.
- **Load gate:** `make load-gate` builds a release binary, seeds a Reference Workspace, and checks idle memory, startup time, and list/search latency against `internal/loadgate/baseline.json` (`make load-gate LOADGATE_ARGS=-record` records a new baseline; see [the load-gate baseline](release-checklist.md#the-load-gate-baseline)).

### Protocol interop (DAV and mail)

`make test-interop` runs `interop`-tagged tests against real servers and clients on loopback ports:

- Outpost's sync client against [Radicale](https://radicale.org) (CalDAV/CardDAV discovery, conditional writes, incremental sync, and conflict handling)
- Outpost's DAV server against [vdirsyncer](https://vdirsyncer.pimutils.org) (discovery, two-way sync, and idempotent repeats)
- Outpost's mail client against digest-pinned [Dovecot](https://www.dovecot.org) (IMAP/POP3) and [Mailpit](https://mailpit.axllent.org) (SMTP) Docker containers (TLS/STARTTLS/STLS, certificate pinning, `QRESYNC`/`CONDSTORE`, `IDLE`, flags/moves, folder operations, drafts, SMTP send + Sent append, POP3 retention, and remote `SEARCH`)

Requires `python3` with `venv` and a running Docker daemon. Pinned Python packages (`scripts/interop/requirements.txt`) install into `~/.cache/outpost/interop` (or `$OUTPOST_INTEROP_CACHE`). To update pinned DAV dependencies, edit `scripts/interop/requirements.in` and run `scripts/interop/lock`.

`.github/workflows/interop.yml` runs automatically on release builds, on PRs carrying the `interop` label, or manually via `gh workflow run interop.yml -R tumbleweedlabs/outpost --ref <branch>`.

## API contract

After changing HTTP API endpoints or schemas, run `make generate-openapi` and commit both [`api/openapi.json`](../api/openapi.json) and [`packages/api-client/src/schema.d.ts`](../packages/api-client/src/schema.d.ts).

- `make check-openapi` diffs the live CLI OpenAPI dump against `api/openapi.json`, verifies generated TypeScript types, and runs `tsc --noEmit`.
- `make oasdiff BASE=origin/main` runs `scripts/check-api-break` (also part of `all-contract`). Before the `v1.0.0` tag exists it reports changes against `BASE`; once `v1.0.0` is tagged it fails on any breaking change to `/api/v1` ([ADR-0013](adr/0013-api-contract-delta-sync-streaming-and-versioning.md)).
- `go test ./internal/app -run TestOpenAPIWorkspaceIDIsolation` verifies that every authenticated `{id}` operation has a workspace-isolation test covering authorized access and cross-Workspace denial.
- Share Link policy is exposed as `limits.share_max_lifetime_hours` on `GET /api/v1/me/capabilities`, updated via `shares_max_lifetime_hours` on `PATCH /api/v1/admin/settings`, and bulk-revoked per User via `POST /api/v1/admin/users/{id}/share-links/revoke`.
