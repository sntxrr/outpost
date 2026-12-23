OPENAPI := api/openapi.json
BASE ?= origin/main
GO_LICENSES := Apache-2.0,BSD-2-Clause,BSD-3-Clause,ISC,MIT,MIT-0,MPL-2.0
# go-licenses v2's classifier does not recognize MIT-0 ("MIT No Attribution") in
# github.com/segmentio/asm; cmd/outpost-notices verifies its verbatim MIT-0
# LICENSE text directly during check-notices.
GO_LICENSES_IGNORE := --ignore github.com/segmentio/asm

.PHONY: generate-openapi check-openapi generate-config-docs check-config-docs oasdiff docs-screenshots

generate-openapi:
	@tmp=$$(mktemp "$(OPENAPI).XXXXXX"); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost openapi dump > "$$tmp" && mv "$$tmp" "$(OPENAPI)"
	npm --prefix web run generate:api

check-openapi:
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost openapi dump > "$$tmp" && diff -u "$(OPENAPI)" "$$tmp"
	npm --prefix web run check:api
	npm --prefix web run typecheck

# docs/configuration.md is generated from the settings schema in internal/config.
generate-config-docs:
	@tmp=$$(mktemp docs/configuration.md.XXXXXX); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost config docs > "$$tmp" && mv "$$tmp" docs/configuration.md

check-config-docs:
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost config docs > "$$tmp" && diff -u docs/configuration.md "$$tmp" || \
		{ echo "docs/configuration.md is out of date: run make generate-config-docs" >&2; exit 1; }

# Captures README (and, when WIKI_DIR is set, GitHub Wiki) screenshots from a
# freshly seeded throwaway Showcase Workspace, writing only changed images.
docs-screenshots:
	scripts/docs-screenshots $(if $(WIKI_DIR),--wiki-dir "$(WIKI_DIR)") $(if $(README_DIR),--readme-dir "$(README_DIR)") $(DOCS_SCREENSHOTS_ARGS)

oasdiff:
	scripts/check-api-break --base "$(BASE)" --spec "$(OPENAPI)"

.PHONY: build build-binary build-release test-smoke check-bundle check-licenses check-licenses-push-relay

build:
	npm --prefix web ci
	$(MAKE) build-binary

build-binary:
	npm --prefix web run build
	CGO_ENABLED=0 go build -tags webui -o outpost ./cmd/outpost
	CGO_ENABLED=0 go build -o outpost-fakemail ./cmd/outpost-fakemail
	CGO_ENABLED=0 go build -o outpost-push-relay ./cmd/outpost-push-relay
	CGO_ENABLED=0 go build -o outpost-fakepush ./cmd/outpost-fakepush
	CGO_ENABLED=0 go build -o outpost-fakes3 ./cmd/outpost-fakes3

# Builds the three standalone static binaries, the notices bundle and SHA256SUMS.
# Example: make build-release TAG=v1.0.0-rc.1 [OUT=bin/release/v1.0.0-rc.1] [TARGETS=linux/amd64]
build-release:
	@test -n "$(TAG)" || { echo "Usage: make build-release TAG=v1.0.0-rc.1 [OUT=<dir>] [TARGETS=<os/arch,...>]" >&2; exit 2; }
	scripts/build-release --tag "$(TAG)" $(if $(OUT),--out "$(OUT)") $(if $(TARGETS),--targets "$(TARGETS)")

# Seeded-Workspace load gate (ADR-0017) against this machine's release binary.
# Release candidates run it in release.yml; this runs it by hand. Pass flags
# with LOADGATE_ARGS (for example LOADGATE_ARGS=-record).
.PHONY: load-gate
LOADGATE_TAG := v0.0.0-dev.loadgate
LOADGATE_TARGET = $(shell go env GOOS)-$(shell go env GOARCH)
load-gate:
	scripts/build-release --tag $(LOADGATE_TAG) --targets $(subst -,/,$(LOADGATE_TARGET)) --skip-notices --skip-checksums --out bin/loadgate
	tar -xzf bin/loadgate/outpost-$(LOADGATE_TAG)-$(LOADGATE_TARGET).tar.gz -C bin/loadgate
	CGO_ENABLED=0 go build -trimpath -o bin/loadgate/ ./cmd/outpost-fakemail ./cmd/outpost-seed ./cmd/outpost-loadgate
	bin/loadgate/outpost-loadgate -outpost bin/loadgate/outpost-$(LOADGATE_TAG)-$(LOADGATE_TARGET)/outpost \
		-fakemail bin/loadgate/outpost-fakemail -seed bin/loadgate/outpost-seed $(LOADGATE_ARGS)

test-smoke: build-binary
	npm --prefix web run test:e2e

# Run after build-binary so web/build and its .vite manifest already exist (zero extra Vite build).
check-bundle:
	npm --prefix web run check:bundle

# Checks Go third-party licenses for the standalone Push Relay binary (reused by push-relay-release.yml).
check-licenses-push-relay:
	CGO_ENABLED=0 go run github.com/google/go-licenses/v2@v2.0.1 check --allowed_licenses=$(GO_LICENSES) $(GO_LICENSES_IGNORE) ./cmd/outpost-push-relay

# Run after build-binary so Go can load the production embed.FS package.
check-licenses: check-licenses-push-relay
	CGO_ENABLED=0 GOFLAGS=-tags=webui go run github.com/google/go-licenses/v2@v2.0.1 check --allowed_licenses=$(GO_LICENSES) $(GO_LICENSES_IGNORE) ./cmd/outpost
	npm --prefix web run check:licenses
	npm --prefix mobile run check:licenses

.PHONY: generate-notices check-notices check-vulns

generate-notices:
	npm --prefix web run build
	go run ./cmd/outpost-notices generate

check-notices:
	@test -d web/build || npm --prefix web run build
	go run ./cmd/outpost-notices check

# Scans Go dependencies for reachable vulnerabilities and audits web and mobile production dependencies.
check-vulns:
	scripts/check-vulns

.PHONY: dev dev-snapshot dev-restore dev-snapshots dev-install dev-uninstall dev-logs dev-address

# The live development Instance: the Go backend and Vite behind one address,
# with no Docker. UI edits hot-reload and Go edits restart the backend. Its
# settings are the OUTPOST_DEV_* variables (`go run ./cmd/outpost-dev help`).
dev:
	@go build -o bin/outpost-dev ./cmd/outpost-dev && exec bin/outpost-dev run

# Copies of the dev data. `make dev-restore SNAPSHOT=<name>` picks one;
# without a name it restores the newest.
dev-snapshot:
	go run ./cmd/outpost-dev snapshot

dev-restore:
	go run ./cmd/outpost-dev restore $(SNAPSHOT)

dev-snapshots:
	go run ./cmd/outpost-dev snapshots

# macOS: start the live Instance at login from this checkout and keep it running.
dev-install:
	go run ./cmd/outpost-dev install

dev-uninstall:
	go run ./cmd/outpost-dev uninstall

dev-logs:
	tail -n 200 -f "$${OUTPOST_DEV_DATA_DIR:-$$HOME/outpost-dev-data}/.dev/dev.log"

dev-address:
	@go run ./cmd/outpost-dev address

.PHONY: preflight-setup ci-go ci-go-vet ci-go-rest ci-go-app ci-go-drive ci-contract ci-contract-checks ci-mobile-checks ci-drive-checks check-node-version test-check-node-version ci-e2e test-go-test-shard test-interop interop-setup check-interop-scripts check-new-tests check-new-tests-fast test-check-new-tests pre-pr test-pre-pr test-report-flakes test-loaded test-build-release test-ghcr-manifest test-check-vulns test-check-api-break test-release-upgrade test-mobile-compat test-run-mobile-e2e lint-workflows preflight

# Set PLAYWRIGHT_INSTALL_FLAGS=--with-deps on Linux hosts that need Chromium system libraries.
preflight-setup:
	npm --prefix web ci
	npm --prefix web exec -- playwright install $(PLAYWRIGHT_INSTALL_FLAGS) --only-shell chromium

# Vet first so malformed struct tags and similar mistakes fail CI.
# Stream test events and give Go time to print timeout stacks before CI cancels the job.
# internal/app takes about 11 minutes here and over 30 on GitHub's runner; 60m leaves room.
# The interop vet only type-checks the real-server tests, so a renamed helper
# breaks this pass instead of the interop run.
# Skip Go's checkptr runtime verifier only on third-party transpiled C SQLite
# (modernc.org/...) where ccgo pointer math burns >50% of -race CPU. Outpost's
# own packages still run full -race and checkptr=1.
GO_RACE_FLAGS = -race -gcflags='modernc.org/...=-d=checkptr=0'

ci-go: ci-go-vet
	go test $(GO_RACE_FLAGS) -json -timeout=60m ./...

# GitHub runs the Go suite as several jobs side by side
# (.github/workflows/ci.yml): the vets, internal/app in slices, internal/drive
# in slices, and every other package. Together they cover what ci-go covers.
ci-go-vet:
	go vet ./...
	go vet -tags=interop $(INTEROP_PACKAGES)

# Packages slow enough to need slicing.
GO_SLICED_PACKAGE = ./internal/app/
GO_DRIVE_PACKAGE = ./internal/drive/

# Extra flags appended to ci-go-app, ci-go-drive, and ci-go-rest (for example
# GO_TEST_EXTRA='-shuffle=on -count=2' in nightly-flake.yml).
GO_TEST_EXTRA ?=

# Every package except the sliced ones. With SHARD=2/4, runs one slice of the
# remaining packages; without SHARD, runs all of them.
ci-go-rest:
	scripts/go-test-shard --packages --exclude /internal/app --exclude /internal/drive $(or $(SHARD),1/1) $(GO_RACE_FLAGS) -json -timeout=30m $(GO_TEST_EXTRA)

# One slice of internal/app: make ci-go-app SHARD=2/4.
ci-go-app:
	scripts/go-test-shard $(GO_SLICED_PACKAGE) $(SHARD) $(GO_RACE_FLAGS) -json -timeout=30m $(GO_TEST_EXTRA)

# One slice of internal/drive: make ci-go-drive SHARD=1/2.
ci-go-drive:
	scripts/go-test-shard $(GO_DRIVE_PACKAGE) $(SHARD) $(GO_RACE_FLAGS) -json -timeout=30m $(GO_TEST_EXTRA)

# Lints scripts/go-test-shard and checks that its slices cover a package
# exactly once.
test-go-test-shard:
	scripts/go-test-shard.test.sh

INTEROP_PACKAGES = ./internal/providersync/ ./internal/mail/ ./internal/app/

# Builds the pinned Radicale and vdirsyncer environment from
# scripts/interop/requirements.txt (cached per lock file) and prints its bin
# directory. Needs python3 with venv, and network access the first time.
interop-setup:
	@scripts/interop/setup

# Runs the protocol interop checks against real servers and clients: Radicale
# and vdirsyncer for DAV, and Dovecot and Mailpit in Docker for mail. Kept out
# of ci-go: the PR suite downloads nothing and runs no outside programs.
test-interop:
	bin=$$(scripts/interop/setup) && \
		OUTPOST_INTEROP_BIN=$$bin go test -race -tags=interop -run '^TestInterop' -count=1 -timeout=20m $(INTEROP_PACKAGES)

# Stresses the Go tests and Chromium scenarios added or changed since BASE:
# repeated and shuffled, then once more on a busy processor. Does nothing when
# no test changed.
check-new-tests:
	scripts/check-new-tests $(BASE)

# Lighter repeat check for Go tests and Chromium scenarios added or changed
# since BASE: -count=3 and --repeat-each=2 without scripts/under-load.
check-new-tests-fast:
	scripts/check-new-tests --fast $(BASE)

# Lints scripts/check-new-tests and scripts/under-load and runs them against
# throwaway repositories.
test-check-new-tests:
	scripts/check-new-tests.test.sh

# Runs the local blast-radius pre-PR gate against BASE: vet, contract checks,
# oasdiff, affected Go packages + direct reverse-dependents, affected Chromium
# scenarios, and fast repeat tests on newly added or edited tests.
pre-pr:
	scripts/pre-pr "$(BASE)"

# Lints scripts/pre-pr and runs it against throwaway repositories.
test-pre-pr:
	scripts/pre-pr.test.sh

# Lints scripts/report-flakes and runs it against fixture logs and a mocked gh CLI.
test-report-flakes:
	scripts/report-flakes.test.sh

# Runs the whole Go suite and every Chromium scenario once while every
# processor core is kept busy (scripts/under-load), with few cores for each
# Go package and CI's browser timeouts: a test that only passes on an idle
# machine fails here instead of on GitHub's small runners.
# The Chromium half runs even when the Go half fails, so one run finds both.
test-loaded: build-binary
	@status=0; \
	echo "GOMAXPROCS=4 scripts/under-load go test $(GO_RACE_FLAGS) -shuffle=on -timeout=90m ./..."; \
	GOMAXPROCS=4 scripts/under-load go test $(GO_RACE_FLAGS) -shuffle=on -timeout=90m ./... || status=1; \
	echo "CI=1 PLAYWRIGHT_WORKERS=8 scripts/under-load npm --prefix web run test:e2e"; \
	CI=1 PLAYWRIGHT_WORKERS=8 scripts/under-load npm --prefix web run test:e2e || status=1; \
	exit $$status

# Lints scripts/build-release and runs it against stand-in go and npm binaries.
test-build-release:
	scripts/build-release.test.sh

# Lints scripts/ghcr-manifest and runs it against a local mock OCI registry.
test-ghcr-manifest:
	scripts/ghcr-manifest.test.sh

# Lints scripts/check-vulns and runs it against stand-in go and npm binaries.
test-check-vulns:
	scripts/check-vulns.test.sh

# Lints scripts/check-api-break and runs it against throwaway git repositories.
test-check-api-break:
	scripts/check-api-break.test.sh

# Runs scripts/test-release-upgrade.py's unit and stand-in drill tests.
test-release-upgrade:
	python3 -I scripts/test-release-upgrade.test.py

# Lints scripts/test-mobile-compat.sh and exercises ADR-0037 two-edge compat & workflow guards.
test-mobile-compat:
	scripts/test-mobile-compat.test.sh

# Lints scripts/run-mobile-e2e.sh and verifies local HTTPS cert generation, Showcase seeding, and Maestro runner wiring.
test-run-mobile-e2e:
	scripts/run-mobile-e2e.test.sh

.PHONY: check-deploy test-check-deploy test-check-binary check-packaging

# Validates deploy/docker-compose.yml and the systemd units, skipping a
# validator this machine lacks (the release workflow passes --strict).
check-deploy:
	scripts/check-deploy

# Lints scripts/check-deploy and runs it against stand-in validators, then
# against deploy/ with whichever real validators are installed.
test-check-deploy:
	scripts/check-deploy.test.sh

# Lints scripts/check-binary and scripts/test-docker.sh, and runs check-binary
# against a stand-in outpost.
test-check-binary:
	scripts/check-binary.test.sh

# The release packaging checks (release.yml, job `packaging`) for this
# machine's own target: the static binary starts and passes `outpost doctor`,
# the deploy files validate, and the image passes the Docker smoke with both
# Compose files. Needs Docker Compose, curl and jq.
check-packaging:
	@out=$$(mktemp -d); trap 'rm -rf -- "$$out"' EXIT; \
		target=$$(go env GOOS)/$$(go env GOARCH); \
		scripts/build-release --tag v0.0.0-dev.local --out "$$out" --targets "$$target" --skip-notices --skip-checksums && \
		scripts/check-binary --target "$$target" --version 0.0.0-dev.local "$$out/outpost-v0.0.0-dev.local-$${target%/*}-$${target#*/}.tar.gz" && \
		scripts/check-deploy && \
		bash scripts/test-docker.sh --compose dev && \
		bash scripts/test-docker.sh --compose reference

# Lints every GitHub Actions workflow under .github/workflows/.
lint-workflows:
	@command -v actionlint >/dev/null 2>&1 || { echo "actionlint is required (install with 'brew install actionlint')" >&2; exit 1; }
	actionlint

# Lints the interop scripts. CI requires shellcheck.
check-interop-scripts:
	@if command -v shellcheck >/dev/null 2>&1; then \
		shellcheck -x scripts/interop/setup scripts/interop/lock; \
	elif [ -n "$$CI" ]; then \
		echo "shellcheck is required in CI" >&2; exit 1; \
	else \
		echo "shellcheck not found; skipping lint (CI runs it)" >&2; \
	fi

ci-contract: ci-contract-checks
	npm --prefix web run test:e2e

# The contract check's two halves, run side by side: these checks, and the
# Chromium scenarios (ci-e2e). Cap script-test parallelism to the host's CPU
# count (at most 8) so 4-vCPU CI runners are not oversubscribed.
CONTRACT_JOBS = $(shell (nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null) | awk '{n=int($$1); if (n<1) n=4; if (n>8) n=8; print n} END {if (NR==0) print 4}')
ci-contract-checks:
	$(MAKE) -j$(CONTRACT_JOBS) check-interop-scripts \
		test-go-test-shard test-build-release test-ghcr-manifest \
		test-check-vulns test-check-api-break test-release-upgrade test-check-deploy \
		test-check-binary test-check-new-tests test-pre-pr test-report-flakes \
		test-mobile-compat test-run-mobile-e2e
	$(MAKE) check-openapi
	$(MAKE) check-config-docs
	npm --prefix web test
	$(MAKE) build-binary
	$(MAKE) check-bundle
	$(MAKE) check-licenses
	$(MAKE) check-notices

# Verifies .node-version stays in sync with Dockerfile, package.json engines, and CI workflows.
check-node-version:
	scripts/check-node-version

# Lints scripts/check-node-version and runs it against throwaway fixture repositories.
test-check-node-version:
	scripts/check-node-version.test.sh

# Mobile Linux CI checks: Node pin sync, design-token drift & unit tests, licenses, TypeScript, ESLint, and Jest.
ci-mobile-checks: check-node-version test-check-node-version
	npm --prefix mobile run tokens:check
	npm --prefix mobile run tokens:test
	npm --prefix mobile run check:licenses
	npm --prefix mobile run typecheck
	npm --prefix mobile run lint
	npm --prefix mobile test

# Outpost Drive CI checks: runs every executable drive/ci/*.sh script (excluding
# linux-test-env.sh). On Linux (and CI) runs directly on the host; on non-Linux
# hosts (macOS) delegates to the reproducible Linux container harness.
ci-drive-checks:
	@if [ "$$(uname -s)" = "Linux" ]; then \
		found=0; \
		for script in drive/ci/*.sh; do \
			[ -f "$$script" ] || continue; \
			base=$$(basename "$$script"); \
			[ "$$base" = "linux-test-env.sh" ] && continue; \
			[ -x "$$script" ] || continue; \
			found=1; \
			echo "==> Running $$script"; \
			"$$script" || exit $$?; \
		done; \
		if [ "$$found" -eq 0 ]; then \
			echo "ci-drive-checks: no executable check scripts found under drive/ci/" >&2; \
			exit 1; \
		fi; \
	else \
		drive/ci/linux-test-env.sh --ci; \
	fi

# One slice of the Chromium scenarios: make ci-e2e SHARD=2/3. With no SHARD it
# runs them all.
ci-e2e: build-binary
	npm --prefix web run test:e2e -- $(if $(SHARD),--shard=$(SHARD))

preflight: ci-go ci-contract
