# Running the Outpost Push Relay

The Outpost `Push Relay` (`cmd/outpost-push-relay`) is a standalone, zero-content Go service that forwards wake-up signals from enrolled Outpost `Instance`s directly to Apple Push Notification service (APNs HTTP/2) and Firebase Cloud Messaging (FCM HTTP v1).

- **Official `Push Relay`:** Operated by the Outpost project at `https://push.outpost.tumbleweedlabs.com` for the official App Store and Google Play apps. See [Outpost Push Relay Terms](push-relay-terms.md) for stored fields, retention windows, and acceptable use.
- **Self-hosted relay for forks:** Anyone building a fork or custom mobile app with their own APNs and FCM credentials can build and operate a self-hosted relay using this exact `outpost-push-relay` binary and point their `Instance` at it via configuration.
- **Architecture:** See [ADR-0026](adr/0026-push-notifications.md). Domain terms (`Instance`, `Workspace`, `User`, `Admin`, `Push Relay`, `App`, `Follow-up Reminder`, `Task`) follow [GLOSSARY.md](../GLOSSARY.md).

## Privacy boundaries

The `Push Relay` enforces a strict zero-content `/v1/` contract:

- Never receives, stores, or logs notification text, email senders/subjects/bodies, Calendar titles, `Task` titles, `Follow-up Reminder` text, `User` identities, `Workspace` IDs, or `Instance` URLs.
- Never persists or logs raw device tokens (stores only `SHA-256(device_token)` in SQLite).
- Never logs or persists client IP addresses (IP/subnet enrollment rate limiting runs strictly in memory, and Go's `http.Server.ErrorLog` is discarded).
- Requires Ed25519 request signatures with timestamp/nonce replay protection on every `/v1/` endpoint, plus `Instance`-bound `ES256` device-token ownership challenges.

## Building

Build a standalone static binary from the repository root:

```sh
CGO_ENABLED=0 go build -trimpath -o outpost-push-relay ./cmd/outpost-push-relay
```

Or build the minimal static container image (`scratch` runtime, non-root UID `10001`, CA certificates and third-party notices bundled):

```sh
docker build -f Dockerfile.push-relay -t outpost-push-relay:local .
```

## Commands

`outpost-push-relay` defaults to `serve` when invoked with no subcommand or directly with flags:

| Command | Purpose |
| --- | --- |
| `outpost-push-relay serve [flags]` | Run the Push Relay HTTP/HTTPS server (and optional admin/metrics listener). |
| `outpost-push-relay revoke -id <relay_instance_id> [-reason <text>]` | Revoke an enrolled `Instance` (all subsequent `/v1/` calls return `403 instance_revoked`). |
| `outpost-push-relay unrevoke -id <relay_instance_id>` | Clear revocation on an `Instance`. |
| `outpost-push-relay notice publish -id <id> -text <plain_text>` | Publish or update a plain-text operator notice (1..500 runes; at most 5 active notices are kept, auto-retiring older ones). |
| `outpost-push-relay notice retire -id <id>` | Retire an active operator notice so heartbeats no longer return it. |
| `outpost-push-relay notice list [-all]` | List active operator notices (pass `-all` to include retired notices). |
| `outpost-push-relay diagnostics` | Print content-free JSON diagnostics (`last_seen_at`, `outpost_version`, active device counts, counters, upstream errors, recent spike alerts). |
| `outpost-push-relay metrics` | Print content-free Prometheus metrics exposition. |
| `outpost-push-relay prune [-device-max-age 2160h] [-instance-max-age 720h]` | Run one pruning pass manually. |

All operator subcommands (`revoke`, `unrevoke`, `notice`, `diagnostics`, `metrics`, `prune`) work in two modes:

1. **Direct SQLite mode (default):** pass `-db` (or `OUTPOST_PUSH_RELAY_DB`). Works offline or concurrently against a running WAL-mode relay.
2. **Admin HTTP mode:** pass `-admin-url` (e.g. `http://127.0.0.1:9090`) and, if configured, `-admin-token` or `-admin-token-file` (or their `OUTPOST_PUSH_RELAY_ADMIN_*` environment variables). Use this mode when you want live in-memory Prometheus counters, upstream error breakdowns, and recent spike alerts from a running server.

## `serve` flags and environment variables

Every `serve` flag has a matching `OUTPOST_PUSH_RELAY_*` environment variable. Explicit CLI flags override environment variables.

### Server, TLS, proxy, and pruning

| Flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `-listen` | `OUTPOST_PUSH_RELAY_LISTEN` | `127.0.0.1:8080` | Public `/v1/` listen address (`host:port`). Non-loopback binds refuse to start without TLS unless `-allow-insecure-non-loopback` is set. |
| `-db` | `OUTPOST_PUSH_RELAY_DB` | `./push-relay.db` | Path to the SQLite database file (WAL mode). Container default: `/var/lib/outpost-push-relay/push-relay.db`. |
| `-tls-cert` | `OUTPOST_PUSH_RELAY_TLS_CERT` | `""` | Path to TLS certificate PEM (must be paired with `-tls-key`). |
| `-tls-key` | `OUTPOST_PUSH_RELAY_TLS_KEY` | `""` | Path to TLS private key PEM (must be paired with `-tls-cert`). |
| `-tls-self-signed` | `OUTPOST_PUSH_RELAY_TLS_SELF_SIGNED` | `false` | Generate an ephemeral loopback TLS certificate for local testing (loopback `-listen` only; cannot combine with `-tls-cert`/`-tls-key`). |
| `-tls-ca-out` | `OUTPOST_PUSH_RELAY_TLS_CA_OUT` | `""` | Optional file path to write the self-signed test CA PEM when `-tls-self-signed` is enabled. |
| `-allow-insecure-non-loopback` | `OUTPOST_PUSH_RELAY_ALLOW_INSECURE_NON_LOOPBACK` | `false` | Allow binding a non-loopback address without TLS (use strictly behind a TLS-terminating reverse proxy on a private network). |
| `-trust-proxy-headers` | `OUTPOST_PUSH_RELAY_TRUST_PROXY_HEADERS` | `false` | Read `X-Forwarded-For` / `X-Real-IP` for in-memory-only enrollment IP/subnet rate limiting (IPs are never logged or persisted). |
| `-trusted-proxy-hops` | `OUTPOST_PUSH_RELAY_TRUSTED_PROXY_HOPS` | `0` | Number of reverse proxies in front of the relay that append to `X-Forwarded-For` (defaults to `1` when `-trust-proxy-headers` is true so clients cannot spoof their own rate-limit IP). |
| `-prune-interval` | `OUTPOST_PUSH_RELAY_PRUNE_INTERVAL` | `1h` | Background pruning cadence for 90-day inactive device bindings and 30-day quiet `Instance`s (`0` disables background pruning). |

### Optional operator admin & Prometheus metrics listener

| Flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `-admin-listen` | `OUTPOST_PUSH_RELAY_ADMIN_LISTEN` | `""` | Optional plaintext HTTP operator listener (for example `127.0.0.1:9090`). Disabled when empty. Admin traffic is unencrypted HTTP; keep it bound to loopback or an isolated private container network, never on the public internet. |
| `-admin-token` | `OUTPOST_PUSH_RELAY_ADMIN_TOKEN` | `""` | Optional bearer token (`Authorization: Bearer <token>`) protecting `-admin-listen`. **Required** if `-admin-listen` binds a non-loopback address; enforced even on loopback when set. Cannot be combined with `-admin-token-file`. |
| `-admin-token-file` | `OUTPOST_PUSH_RELAY_ADMIN_TOKEN_FILE` | `""` | Path to a file containing the admin bearer token (preferred over `-admin-token` so the secret never appears in process listings). |

### Apple APNs HTTP/2 credentials

The relay connects directly to APNs over HTTP/2 and signs provider JWTs locally with ES256. Omit all APNs flags to run Android-only.

| Flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `-apns-key-file` | `OUTPOST_PUSH_RELAY_APNS_KEY_FILE` | `""` | Path to the Apple APNs `.p8` ECDSA P-256 private key PEM. |
| `-apns-team-id` | `OUTPOST_PUSH_RELAY_APNS_TEAM_ID` | `""` | 10-character Apple Developer Team ID. |
| `-apns-key-id` | `OUTPOST_PUSH_RELAY_APNS_KEY_ID` | `""` | 10-character Apple APNs Key ID. |
| `-apns-bundle-ids` | `OUTPOST_PUSH_RELAY_APNS_BUNDLE_IDS` | `""` | Comma-separated allowlist of iOS Bundle IDs (e.g. `com.example.outpost,com.example.outpost.dev`). Requests for any other `app_id` are rejected with `400`. |
| `-apns-production-url` | `OUTPOST_PUSH_RELAY_APNS_PRODUCTION_URL` | `https://api.push.apple.com` | Optional APNs production base URL override (for testing). |
| `-apns-development-url` | `OUTPOST_PUSH_RELAY_APNS_DEVELOPMENT_URL` | `https://api.sandbox.push.apple.com` | Optional APNs sandbox/development base URL override (for testing). |
| `-apns-ca-file` | `OUTPOST_PUSH_RELAY_APNS_CA_FILE` | `""` | Optional PEM CA bundle for APNs TLS verification (overrides `-upstream-ca-file`). |

### Google FCM HTTP v1 credentials

The relay calls FCM HTTP v1 directly with OAuth 2.0 service-account tokens (`golang.org/x/oauth2/google`) and never uses the Firebase Admin SDK. Omit all FCM flags to run iOS-only.

| Flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `-fcm-credentials-file` | `OUTPOST_PUSH_RELAY_FCM_CREDENTIALS_FILE` | `""` | Path to the Google Cloud service account JSON key with the **Firebase Cloud Messaging API** (`firebase.messaging`) permission. |
| `-fcm-project-id` | `OUTPOST_PUSH_RELAY_FCM_PROJECT_ID` | `""` | Optional Firebase/GCP project ID override (defaults to `project_id` from the service account JSON). |
| `-fcm-package-ids` | `OUTPOST_PUSH_RELAY_FCM_PACKAGE_IDS` | `""` | Comma-separated allowlist of Android package IDs (e.g. `com.example.outpost,com.example.outpost.dev`). Enforced on every request and passed as `android.restricted_package_name`. |
| `-fcm-endpoint` | `OUTPOST_PUSH_RELAY_FCM_ENDPOINT` | `https://fcm.googleapis.com` | Optional FCM HTTP v1 base URL override (for testing). |
| `-fcm-ca-file` | `OUTPOST_PUSH_RELAY_FCM_CA_FILE` | `""` | Optional PEM CA bundle for FCM and OAuth token exchange TLS verification (overrides `-upstream-ca-file`). |
| `-upstream-ca-file` | `OUTPOST_PUSH_RELAY_UPSTREAM_CA_FILE` | `""` | Optional shared PEM CA bundle for both APNs and FCM TLS verification. |

## Obtaining APNs and FCM credentials

### Apple APNs (`.p8` token-based authentication)

1. Sign in to the Apple Developer Portal → **Certificates, Identifiers & Profiles** → **Keys**.
2. Create a new key with **Apple Push Notifications service (APNs)** enabled.
3. Download the `.p8` file once (Apple does not let you re-download it) and note the **Key ID** and your **Team ID** (under Membership).
4. Store the `.p8` file with `0600` permissions (owned by UID `10001` in Docker) and pass `-apns-key-file`, `-apns-team-id`, `-apns-key-id`, and `-apns-bundle-ids`.
5. Both `production` (App Store / TestFlight) and `development` (Xcode debug builds) APNs environments are routed automatically from each registered device's `apns_environment`.

### Google FCM HTTP v1 (service account JSON)

1. Open the Firebase Console for your mobile app's project → **Project settings** → **Cloud Messaging** and confirm **Firebase Cloud Messaging API (V1)** is enabled.
2. Open **Project settings** → **Service accounts** → **Generate new private key** (or create a dedicated GCP service account with the **Firebase Cloud Messaging API Admin** role and download its JSON key).
3. Store the JSON key with `0600` permissions (owned by UID `10001` in Docker) and pass `-fcm-credentials-file` and `-fcm-package-ids`.

## Zero-IP-log reverse proxy setup

To honor the no-IP-log privacy commitment in [docs/push-relay-terms.md](push-relay-terms.md), disable HTTP access logging on every reverse proxy serving Push Relay routes, terminate TLS with modern ciphers, forward only the real client IP in `X-Forwarded-For` (so the relay's in-memory-only enrollment rate limiter sees the real client), and never expose `-admin-listen` on the public internet.

Run the relay on loopback (`-listen 127.0.0.1:8080 -trust-proxy-headers -trusted-proxy-hops 1 -admin-listen 127.0.0.1:9090 -admin-token-file /etc/outpost-push-relay/admin.token`).

### Caddy example (zero access logs)

Caddy does not write access logs unless a `log` directive is configured. Keep `log` omitted (or explicitly `log { output discard }`) on the relay site block:

```caddyfile
push.example.com {
    log {
        output discard
    }

    reverse_proxy 127.0.0.1:8080 {
        header_up X-Forwarded-For {remote_host}
    }
}
```

### Nginx example (zero access logs)

Disable `access_log` explicitly and raise `error_log` to `crit` (or `/dev/null`) so client IPs are never written to disk:

```nginx
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name push.example.com;

    ssl_certificate     /etc/letsencrypt/live/push.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/push.example.com/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    access_log off;
    error_log  /dev/null crit;

    # Strict wire limit matches wire.MaxRequestBodyBytes (16 KiB).
    client_max_body_size 32k;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

> [!IMPORTANT]
> Set `-trusted-proxy-hops` to the exact number of proxies in front of `outpost-push-relay` that append to `X-Forwarded-For` (`1` for a single Caddy or Nginx proxy). When Nginx uses `proxy_set_header X-Forwarded-For $remote_addr;` (replacing any client-supplied header), `-trusted-proxy-hops 1` selects the exact client address in memory without letting callers spoof their rate-limit bucket.

## Operator HTTP API, Prometheus metrics, and spike alerts

When `-admin-listen` is configured, the operator listener serves:

- `GET /metrics` — Prometheus exposition format (`outpost_push_relay_*`):
  - `outpost_push_relay_pushes_sent_total{platform, op}`
  - `outpost_push_relay_pushes_rejected_total{platform, reason}`
  - `outpost_push_relay_rate_limited_total{scope}` (enrollment, takeover, and push rate limits)
  - `outpost_push_relay_takeovers_total{outcome}`
  - `outpost_push_relay_upstream_errors_total{service, status_code, reason}`
  - `outpost_push_relay_dead_tokens_removed_total{platform}`
  - `outpost_push_relay_spike_alerts_total{kind}`
  - `outpost_push_relay_prune_runs_total{outcome}` and `outpost_push_relay_pruned_items_total{kind}`
  - `outpost_push_relay_instances{state}`, `outpost_push_relay_instances_by_version{outpost_version}`, `outpost_push_relay_active_devices{platform}`, `outpost_push_relay_active_notices`
  - `outpost_push_relay_instance_last_seen_timestamp_seconds{relay_instance_id, outpost_version}`
  - `outpost_push_relay_enrolled_{pushes_sent,pushes_rejected,pushes_rate_limited,takeovers_attempted,takeovers_completed,dead_tokens_removed}` (SQLite-backed gauges summed across currently enrolled `Instance`s; these decrease when quiet `Instance`s are pruned)
- `GET /admin/v1/diagnostics` — content-free JSON snapshot (counts, `last_seen_at`, `outpost_version`, per-`Instance` counters, upstream error counts, recent spike alerts; never includes content, `User` IDs, `Workspace` IDs, URLs, raw tokens, IPs, or contact emails).
- `GET /admin/v1/instances` — list enrolled `Instance` diagnostics.
- `POST /admin/v1/instances/{id}/revoke` — body `{"reason":"..."}` (optional); revokes the `Instance`.
- `POST /admin/v1/instances/{id}/unrevoke` — clears revocation.
- `GET /admin/v1/notices` (`?all=true` includes retired notices).
- `POST /admin/v1/notices` — body `{"id":"...","text":"..."}` (plain text, 1..500 runes, capped at 5 active notices).
- `DELETE /admin/v1/notices/{id}` (or `POST /admin/v1/notices/{id}/retire`) — retires a notice.
- `POST /admin/v1/prune` — runs one immediate pruning pass.
- `GET /healthz` and `GET /readyz` — health probes (`200 {"status":"ok"}`).

### Structured spike alerts

The relay writes structured JSON warnings (`"msg":"push relay spike alert"`) to stderr, increments `outpost_push_relay_spike_alerts_total{kind}`, and records the alert in `/admin/v1/diagnostics` (`recent_alerts`) whenever any of these thresholds trigger:

- `high_error_rate`: ≥25% dispatch failures over a 5-minute sliding window (minimum 20 samples), evaluated both per `Instance` and relay-wide.
- `volume_spike`: >200 pushes/minute from a single `Instance` or >1,000 pushes/minute relay-wide.
- `takeover_spike`: >5 cross-`Instance` device-token takeovers within 24 hours from one `Instance`.

Alert emissions are rate-limited per `(alert_kind, relay_instance_id)` by a 5-minute cooldown so sustained incidents do not flood logs.

## Automatic pruning

While `serve` is running with `-prune-interval > 0` (default `1h`), the background pruner enforces the retention limits published in [docs/push-relay-terms.md](push-relay-terms.md):

- **90 days:** inactive device bindings (`last_active_at` older than 90 days) are deleted.
- **30 days:** quiet `Instance`s (`last_seen_at` older than 30 days without heartbeat or push activity) are deleted along with their device bindings.
- **Revoked tombstones preserved:** revoked `Instance` rows survive 30-day inactivity pruning so a revoked Ed25519 key cannot bypass revocation by re-enrolling later.
- Expired pending ownership challenges, stale takeover windows, and orphan key counters are cleaned up on every pass.

## SQLite backups

The Push Relay database uses SQLite WAL mode (`journal_mode=WAL`) and stores only operational metadata (no notification content, no `User` identities, no raw tokens, no client IPs, and no private APNs/FCM keys).

Never copy a live WAL-mode SQLite file with plain `cp` while the relay is running. Take online, consistent snapshots using SQLite's backup API:

```sh
umask 077
sqlite3 /var/lib/outpost-push-relay/push-relay.db \
  ".timeout 5000" \
  ".backup '/var/backups/outpost-push-relay/push-relay-$(date -u +%Y%m%dT%H%M%SZ).db'"
```

Keep backup retention short (for example 7–14 days) so pruned `Instance`s and expired device hashes age out promptly as promised in [docs/push-relay-terms.md](push-relay-terms.md). Back up your APNs `.p8` key, FCM service account JSON, and `-admin-token-file` separately in your secrets manager.

To restore from a backup, stop `outpost-push-relay`, remove any stale `-wal` and `-shm` sidecar files alongside the old database, copy the backup into place with `0600` permissions (UID `10001:10001` for Docker), and restart `outpost-push-relay`.

## Running with Docker

```sh
docker run -d \
  --name outpost-push-relay \
  --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -p 127.0.0.1:9090:9090 \
  -v /var/lib/outpost-push-relay:/var/lib/outpost-push-relay \
  -v /etc/outpost-push-relay:/etc/outpost-push-relay:ro \
  -e OUTPOST_PUSH_RELAY_LISTEN=0.0.0.0:8080 \
  -e OUTPOST_PUSH_RELAY_ALLOW_INSECURE_NON_LOOPBACK=true \
  -e OUTPOST_PUSH_RELAY_TRUST_PROXY_HEADERS=true \
  -e OUTPOST_PUSH_RELAY_TRUSTED_PROXY_HOPS=1 \
  -e OUTPOST_PUSH_RELAY_ADMIN_LISTEN=0.0.0.0:9090 \
  -e OUTPOST_PUSH_RELAY_ADMIN_TOKEN_FILE=/etc/outpost-push-relay/admin.token \
  -e OUTPOST_PUSH_RELAY_APNS_KEY_FILE=/etc/outpost-push-relay/apns.p8 \
  -e OUTPOST_PUSH_RELAY_APNS_TEAM_ID=TEAM123456 \
  -e OUTPOST_PUSH_RELAY_APNS_KEY_ID=KEY1234567 \
  -e OUTPOST_PUSH_RELAY_APNS_BUNDLE_IDS=com.example.outpost \
  -e OUTPOST_PUSH_RELAY_FCM_CREDENTIALS_FILE=/etc/outpost-push-relay/fcm-sa.json \
  -e OUTPOST_PUSH_RELAY_FCM_PACKAGE_IDS=com.example.outpost \
  ghcr.io/tumbleweedlabs/outpost-push-relay:latest
```

Make sure `/var/lib/outpost-push-relay` is writable by UID `10001:10001` and credential files under `/etc/outpost-push-relay` are readable by UID `10001` (`0400` owned by `10001:10001`).

Because the image sets `OUTPOST_PUSH_RELAY_DB=/var/lib/outpost-push-relay/push-relay.db`, you can run operator commands directly inside the running container:

```sh
docker exec outpost-push-relay outpost-push-relay diagnostics
docker exec outpost-push-relay outpost-push-relay revoke -id rli_example -reason "rate abuse"
docker exec outpost-push-relay outpost-push-relay notice publish -id maint-1 -text "Maintenance Sunday 02:00 UTC."
```

## Fork setup: pointing an Outpost Instance at a self-hosted relay

Because Apple APNs and Google FCM tie credentials to each app's Bundle ID / Package ID, forks that publish their own mobile apps run a self-hosted relay using the `outpost-push-relay` binary and point each Outpost `Instance` at it via `outpost.toml` or environment variables.

The custom relay settings are intentionally config/environment-only and are not exposed in the standard Admin UI.

### `outpost.toml`

```toml
[mobile_push]
enabled = true
relay_url = "https://push.example.com"
# Optional: custom PEM CA bundle for private/LAN/Tailscale relays.
relay_ca_file = "/etc/outpost/push-relay-ca.pem"
# Optional: contact email shared with the relay operator on enrollment.
contact_email = "admin@example.com"
```

### Environment variables

```sh
OUTPOST_MOBILE_PUSH_ENABLED=true
OUTPOST_MOBILE_PUSH_RELAY_URL=https://push.example.com
OUTPOST_MOBILE_PUSH_RELAY_CA_FILE=/etc/outpost/push-relay-ca.pem
OUTPOST_MOBILE_PUSH_CONTACT_EMAIL=admin@example.com
```

Notes for fork maintainers:

- `mobile_push.relay_url` accepts HTTPS addresses on LAN, Tailscale, or loopback networks for self-hosted deployments and local integration testing.
- Setting `mobile_push.enabled = true` in `outpost.toml` or via `OUTPOST_MOBILE_PUSH_ENABLED=true` counts as explicit `Admin` consent and enrolls the `Instance` automatically on startup (shown as `Managed by config` in Admin → General).
- Ensure your mobile app's iOS Bundle ID and Android Package ID are listed in your `Push Relay`'s `-apns-bundle-ids` and `-fcm-package-ids` allowlists.
