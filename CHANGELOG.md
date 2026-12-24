# Changelog

## [Unreleased]

## v1.0.5-beta.2

Second beta release for `v1.0.5`, shipping **Outpost Drive Wave 1** (#1277,
PR #1340): Go server protocol and device-security additions for native virtual
drives, Web and Mobile **Signed-in devices** Drive support, unified offline
Drive writes and first-class conflict resolution across Mobile and Files-app
providers, and the native Linux FUSE3 client (`outpost-drive`), desktop plugins
(Omarchy 4.6+, Folio, Strata, KDE Dolphin, GNOME Nautilus/Nemo/Caja), optional
Tauri v2 Offline Manager UI, split Linux packaging recipes, and install docs.
Applies 3 additive migrations (`135 → 138`) when upgrading from `v1.0.4` or
`v1.0.5-beta.1`. See the
[v1.0.5-beta.2 release notes](docs/releases/v1.0.5-beta.2.md) for full details
and upgrade steps.

- **Drive Server Protocol, Device Security & Sync Prep (#1278, #1280, #1282, #1284, #1285, PR #1340):**
  Seeds the deny-by-default `outpost-drive` OAuth client (`drive:read`,
  `drive:write`), advertises `drive_protocol_revision` and stable `user_id` on
  `/api/v1/me/capabilities`, adds `oauth_drive_revocations` lock-vs-wipe
  revocations, real SSE `auth.revoked` teardown reasons, atomic
  `POST /api/v1/me/devices/sign-out-others`, and locked-device
  `POST /api/v1/me/devices/{id}/wipe`; adds `drive_items.content_sha256` and
  last-modified device attribution (omitted from public Share Links), SQLite-only
  `GET /api/v1/drive/items?recursive=true` with `X-Outpost-Latest-Seq`,
  `.obsidian/` and hidden-dotfile write support, and per-item
  `If-Match` / `expected_write_etag` + `Idempotency-Key` on rename, transfer,
  and soft Trash.
- **Web & Mobile Drive Parity (#1283, #1287, #1289, #1290, PR #1340):**
  Adds `kind: "drive"` support, atomic bulk lock, and locked-device **Remote
  wipe** to Web and Mobile **Signed-in devices**, and migrates mobile in-app
  Drive, iOS `OutpostFileProvider`, and Android `OutpostDocumentsProvider` to
  unified offline writes (`Pending Changes`), active Share Link Trash holds,
  `content_sha256` conflict self-healing, first-class **Sync Issues**, and the
  shared Files-provider conflict hand-off contract.
- **Linux Outpost Drive Client, Desktop Plugins & Packaging (#1281, #1286, #1288, #1291–#1304, #1306 AC 1, #1339, PR #1340):**
  Ships the Rust `drive/` workspace (`outpost-drive-core`, `outpost-drive-fuse`,
  `outpost-drive-ipc`, `outpost-drive-tray`, `outpost-drive-cli`) with FUSE3
  mount, 256 KiB Range cache, durable **Available Offline**, causal offline
  replay + `tus` v1.0, full-cmdline thumbnailer guard + XDG thumbnail
  pre-population, `systemd --user` service, `tray_mode` auto-suppression,
  optional lazy Tauri v2 Offline Manager UI, native Omarchy 4.6+ QML plugin,
  Folio plugin, first-class Strata Luau plugin + Custom Actions, GNOME
  Nautilus/Nemo/Caja extension, KDE Dolphin Qt6/KF6 plugins, split AUR / `.deb`
  / `.rpm` / Type 2 AppImage packaging recipes, `docs/outpost-drive-install.md`,
  ADR-0039 two-edge compatibility CI, and desktop QA harness + runbook.

## v1.0.5-beta.1

First beta release for `v1.0.5`, shipping **Mobile Wave 5** (OS integration,
`App Lock`, real-server Showcase Maestro E2E, additive Drive/Scratchpad server
APIs, web-to-app handoff, and canonical store/privacy docs, PR #1253) plus the
Android sync catch-up memory fix and docked Workbench height fix (PR #1230). No
database migrations since `v1.0.4` (schema stays at `135`). See the
[v1.0.5-beta.1 release notes](docs/releases/v1.0.5-beta.1.md) for full details
and upgrade steps.

- **Additive Wave 5 Server APIs (#1234, PR #1253):** Exposes optional
  `write_etag` and `mime_type` on Drive items plus `X-Outpost-Write-ETag` on
  `GET`/`HEAD /api/v1/drive/items/{id}/download` (`drive_write_etag`), and adds
  OAuth-capable `POST /api/v1/notes/scratchpad/append` with required
  `Idempotency-Key` sharing `drive.Service.AppendScratchpad` with MCP
  (`scratchpad_append`).
- **Web-to-App Handoff & Store Links (#1235, PR #1253):** Injects iOS Safari
  Smart App Banner (`<meta name="apple-itunes-app">`) on authenticated
  Workspace HTML loads in `SPAHandler`, renders a dismissible Android Chrome
  `intent://` "Open in Outpost" top bar, and adds App Store / Google Play
  download links inside web **User Settings → Security → Connect mobile app**.
- **Mobile Wave 5 OS Integration, `App Lock` & Maestro E2E (#1232, #1236–#1250, PR #1253):**
  Ships extension-safe `outpost-tus` subspecs, pure-Swift `OutpostShareExtension`
  and Kotlin `OutpostShareActivity`, pure-Swift `OutpostFileProvider` and Kotlin
  `OutpostDocumentsProvider` wired to **User Settings → Storage → Drive in Files
  app**, unified deep links / `mailto:` Default Mail App / `.ics` / `.vcf` /
  `webcal://` shared `AsyncImportSheet` + `WritableAddressBookPicker` flows,
  opt-in biometric/passcode `App Lock` with `FLAG_SECURE` privacy shield,
  real-server Showcase Maestro E2E + PR native-test CI, and canonical
  `docs/privacy-policy.md` and store-release docs.
- **Android Sync & Workbench Fix (PR #1230):** Prevents Android thread OOM on
  sync catch-up and fixes docked tablet Workbench height.

## v1.0.4

Stable release graduating `v1.0.3-beta.1` through `v1.0.3-beta.4` alongside
**Mobile Wave 4** (zero-content mobile push, standalone Push Relay, native
iOS/Android push hydration, local reminder fallback, and release pipeline, PR
#1225 / #1226) and **Mobile & Cross-Platform Craft, Unified Primitives, and
Fluid Motion** (PR #1227, #1189). Establishes the `1.0.4` server baseline for
the native mobile clients under ADR-0037. Applies 8 additive migrations
(`128 → 135`) when upgrading from `v1.0.2` (2 additive migrations `134 → 135`
from `v1.0.3-beta.4`). See the
[v1.0.4 release notes](docs/releases/v1.0.4.md) for full details and upgrade
steps.

- **Mobile & Cross-Platform Craft, Unified Primitives & Fluid Motion (#1191, PR #1227, #1189):**
  Adds backend Calendar `is_self` / `has_guests` (`calendar_guest_status`) and
  fail-closed MCP attendee gating, backend Notes `GET /api/v1/notes?view=recent`
  (`notes_recent_view`), fixed icons-only Navigation Rail (`56px` / `56pt`),
  unified `5s` / `8s` Trash/Undo toast copy across all six apps on Web and
  Mobile, Web Tasks Styled Markdown formatting bar parity, Web and Mobile
  Calendar Event ↔ Sent Invitation UI, reminder unit pickers, and continuous
  multi-day Month bars, compile-time Tablet Flat Architectural lock with flush
  Flat pinned Workbench, shared mobile `ToastHost`, `BulkActionBar`, sheets,
  springs, unified Styled Markdown Editor + Notes attach pipeline, Android HTTP
  scheduler & SQLite write serialization, Email contact photo fixes, and the
  `outpost/no-raw-primitives` ESLint CI guardrail.
- **Mobile Wave 4: Zero-Content Mobile Push, Push Relay & Release Pipeline (#1161, PR #1225, #1226):**
  Ships standalone `cmd/outpost-push-relay` (APNs HTTP/2 + FCM HTTP v1
  zero-content wake delivery), unified Web/Mobile push coordination
  (`internal/pushcoord`, `internal/mobilepush`), native iOS NSE and Android
  FCM push hydration (`mobile/modules/outpost-push`), local reminder fallback,
  Admin and User notification controls, Apple Team ID manifest configuration
  (#1162), internal mobile release pipeline, ADR-0037 two-edge compatibility
  CI, and Wave 4 device QA fixes.
- **Mobile Waves 0–3 (#1017, #1077, #1104, #1132, graduated from `v1.0.3-beta.2`–`beta.4`):**
  Native iOS and Android client across all six Pillars and Workbench with OAuth
  + QR pairing, durable/cache SQLite storage, offline Pending Changes replay,
  offline FTS5 search, Drive LRU cache / Available Offline / tus uploads /
  native previews, Notes hydration / templates / Scratchpad, and unified
  `/api/v1/me/devices`.

## v1.0.3-beta.1

First beta release for v1.0.3. Ships a unified **Phone look** across every web
screen (upright and sideways) with flat edge-to-edge layouts, bottom-sheet
menus/popovers, full-screen editors with auto-save on Back, and hide-on-scroll
phone chrome; brings all signed-in tablet and desktop screens into parity
across all three **Surface styles** (**Inset & Cards**, **Inset & Flat**, and
**Flat Architectural**); prepares Outpost to become **HTTPS-only** with a
notice release, generalized `outpost doctor` / Admin proxy diagnostics,
quickstart local-HTTPS `compose.yaml`, and opt-in
`OUTPOST_HTTPS_ENFORCEMENT=enforce`; and fixes an **Admin → Jobs** live-update
race. No database migrations since `v1.0.2` (schema stays at 127). See the
[v1.0.3-beta.1 release notes](docs/releases/v1.0.3-beta.1.md) for full details
and upgrade steps.

- **Phone Look across all web screens (#1002, PR #1070):**
  Applies one unified **Phone look** (`data-surface="phone"`) below `768px`
  wide or on coarse-pointer screens under `500px` tall (sideways phones) while
  preserving saved tablet/desktop Surface preferences; flattens Mail, Calendar,
  Contacts, Tasks, Drive, Notes, User Settings, Admin, and standalone pages
  into edge-to-edge layouts (`16px` gutters, `44px` rows, hairline dividers);
  adds a hide-on-scroll Workspace Header, pinned bottom PillarBar, sideways
  icon rail, and Workbench landscape-phone guard; converts shared menus,
  popovers, context menus, and confirmations to bottom sheets; adds full-screen
  phone editors with auto-save on Back (Compose drafts, Tasks, Calendar events,
  Contacts), router-safe LIFO Back history (`CloseWatcher`), and an unsaved
  dirty guard; and enforces consistency with `phone-look-guard.test.ts` and
  phone parity E2E walks.
- **Surface style parity across all signed-in screens (#1001, PR #1049):**
  Brings all signed-in tablet and desktop screens into parity across **Inset &
  Cards**, **Inset & Flat**, and **Flat Architectural** in light and dark
  modes, framing the App Drawer, Settings/Admin nav, and top-of-workspace admin
  notices in Inset & Cards, sharing `SectionLayout` and `:root` overlay tokens
  across apps and dialogs, updating Tasks, Calendar, Drive, Mail objects,
  Workbench, Pop-out Compose (`800×720`), and single-line loading screens, and
  adding a checked-in Surface manifest with automated parity guards.
- **Outpost is becoming HTTPS-only (notice release; opt-in enforcement, #1016, PR #1051):**
  This release defaults to `OUTPOST_HTTPS_ENFORCEMENT=warn` (reworded Admin
  *"Insecure HTTP"* banner, Notification Bell alert, and startup warning
  announcing that plain-HTTP sign-in and authenticated requests will be refused
  in the next release) and adds `OUTPOST_HTTPS_ENFORCEMENT=enforce` so Admins
  can opt in early. The next release (#1018) will flip the default to `enforce`
  and remove the Warn-mode notice UI.
  - **How Admins migrate before the next release:** set `OUTPOST_PUBLIC_URL` to
    an `https://` address behind a TLS-terminating reverse proxy (such as Caddy,
    Traefik, or Nginx) and list the proxy's IP or CIDR in
    `OUTPOST_TRUSTED_PROXIES` (forwarding `X-Forwarded-Proto: https`) — or
    configure direct TLS via `OUTPOST_TLS_CERT_FILE` and `OUTPOST_TLS_KEY_FILE`.
    Run `outpost doctor` (and `outpost doctor --live` against a running
    Instance) to verify HTTPS and proxy trust, then test early with
    `OUTPOST_HTTPS_ENFORCEMENT=enforce`.
- **Permanent same-machine loopback exception (#1016):** Plain `http://` stays
  permanently allowed when `OUTPOST_PUBLIC_URL` uses a loopback host
  (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) and both the connecting
  peer and resolved client IP are loopback addresses, so single-machine setups
  and bare-metal harnesses keep working under `enforce`.
- **Quickstart `compose.yaml` with local HTTPS (#1026):** The repository-root
  `compose.yaml` now fronts Outpost with Caddy (`deploy/Caddyfile.local`,
  `tls internal`) serving `https://localhost`, keeping Outpost off host ports on
  a private Docker bridge network with `OUTPOST_TRUSTED_PROXIES` preconfigured.
- **Generalized `outpost doctor` and Admin HTTPS proxy diagnostics (#1022, #1024):**
  `outpost doctor` now checks `OUTPOST_PUBLIC_URL`, direct TLS certificates,
  `OUTPOST_TRUSTED_PROXIES`, and `OUTPOST_HTTPS_ENFORCEMENT` (`public_url_proxy`)
  on every Instance regardless of whether MCP is enabled, adds an opt-in
  `outpost doctor --live` reachability and proxy-trust probe
  (`https_reachability`), and surfaces an Admin HTTPS/proxy warning card in
  Admin General Settings and Admin System decoupled from MCP.
- **Pre-form HTTPS refusal screens, Share Link refusal shell & HSTS loopback fix (#1019, #1022, #1023, #1025):**
  Under `OUTPOST_HTTPS_ENFORCEMENT=enforce`, sign-in, authenticated API, OAuth,
  DAV, and all Share Links (both passwordless and password-protected) refuse
  plain HTTP off-loopback; web auth pages (`/login`, `/setup`, `/register`,
  `/invite`, `/forgot-password`, `/reset/password`, `/reset/totp`) and
  `/s/<token>` read `GET /api/v1/meta` (`sign_in_refused_reason`, `https_url`)
  and render a refusal screen before any password input; `/s/<token>` serves a `403` refusal shell before looking up
  the share so no unfurl metadata leaks; and `Strict-Transport-Security` (HSTS)
  is now omitted on `127.0.0.1` and `[::1]` alongside `localhost` and
  `*.localhost`.
- **Admin Jobs live-update race fix (#970, PR #1000):** `PublishAdminJobUpdated`
  reads the stored job row under a lock at publish time (with a 5-second read
  timeout and safe handling of missing/unreadable rows) so a stale late
  `"queued"` event cannot drop a fast-failing job from the Admin Jobs Failed
  list.

## v1.0.2

Stable release graduating `v1.0.2-rc.1` through `v1.0.2-rc.7`. Ships a major
**Mail** upgrade (Inbox-only **Mail Views**, **Follow-up Reminders**, RFC 8058
**One-Click Unsubscribe** with hybrid DKIM verification & learned inbound auth
filters, single-scroll auto-sized HTML reading with scale-to-fit, and
optimistic delete/triage backed by a serialized FIFO queue), hybrid **Semantic
Search** across Notes, Drive, and Mail with live **Admin → Settings → AI**
management, **Universal Workspace Tags** with Drive tagging, a built-in **MCP
server** at `/mcp` with 53 Workspace tools and four safety walls, and Contacts
A–Z browsing plus iOS CardDAV/CalDAV fixes. Applies 21 additive migrations
(`106 → 127`) when upgrading from `v1.0.1` (none from `v1.0.2-rc.5`–`rc.7`).
See the [v1.0.2 release notes](docs/releases/v1.0.2.md) for full details and
upgrade steps.

- **Mail Client Upgrades, HTML Reader & Optimistic Triage (#942, #963, #965, #966, #968, #973):**
  Inbox-only **Mail Views** (VIP, Invites, Notifications, Newsletters,
  Purchases, and Rule-backed Views), **Follow-up Reminders**, DKIM-correlated
  RFC 8058 **One-Click Unsubscribe** with hybrid DNS DKIM verification and
  per-account learned inbound auth filters, single-scroll auto-sized HTML
  reading with wide-table scale-to-fit and phone pinch-to-zoom (ADR-0034),
  optimistic delete/archive/move/spam with a background FIFO queue, in-place
  failure rollback + named **Retry** toasts, and queued **Undo**, plus Compose
  inline image sizing, Send checks, hybrid Move suggestions, background Mail
  Rule runs, and synced Notification Bell dismissals.
- **Built-in MCP Server (#872, #925):** stateless Streamable HTTP `/mcp` server
  with 53 Workspace tools, two-level Admin/User opt-in, OAuth 2.1 + PKCE +
  CIMD/DCR, live `notifications/tools/list_changed` pushes, **Settings →
  Connected apps**, and four server-enforced safety walls.
- **Semantic Search & Admin AI Settings (#804, #857, #893–#895):** hybrid FTS5
  + `sqlite-vec` vector search across Notes, Drive, and Mail with bundled
  `llama-server` or external OpenAI-compatible embeddings, optional
  `search_all_mail` IMAP history backfill, and live **Admin → Settings → AI**
  configuration with a curated 4-model SHA-256-verified GGUF downloader.
- **Universal Workspace Tags, Contacts, DAV & Polish (#679, #771, #805, #828, #848, #922, #927, #939):**
  Drive item/bulk tagging, nested TagBrowser and `#tag` search pills, Contacts
  A–Z scrubber and iOS CardDAV/CalDAV `sync-collection` + group fixes, shared
  DatePicker/TimeCombobox controls, security headers, and cross-tab preference
  sync.

## v1.0.2-rc.7

Seventh release candidate for v1.0.2. Fixes dropped rapid deletes in **Mail** by
running undoable mail moves (Trash, Archive, Move, Spam, Not spam, and Move to
Inbox) optimistically through a serialized background FIFO queue with in-place
failure rollback, named **Retry** toasts, and **Undo** that works whether a
move is still queued, in flight, or completed. No database migrations since
rc.6. See the [v1.0.2-rc.7 release notes](docs/releases/v1.0.2-rc.7.md) for
full details and upgrade steps.

- **Optimistic Mail delete & background FIFO queue (#973, PR #974):** deleting,
  archiving, moving, or marking spam removes rows from the list, Mail Views,
  search results, and reading pane synchronously and advances selection to the
  next message without waiting for message bodies to load or blocking toolbar
  buttons; server moves drain strictly in FIFO order while keeping committed
  rows hidden across premature SSE refreshes; failed moves restore the row in
  place and show a named error toast (`Couldn’t move '<subject>' to Trash`)
  with **Retry**; and **Undo** works whether the move is still queued
  (cancelled locally without hitting the server), in flight, or finished.

## v1.0.2-rc.6

Sixth release candidate for v1.0.2. Overhauls **Mail** reading-pane space
efficiency so HTML emails auto-size to their full natural height with zero
nested scrollbars (scrolling the subject, sender header, and notices out of
view underneath the **Workspace Header** and reading-pane toolbar like Gmail),
scales wide HTML newsletters to fit pane width with custom in-pane touch
pinch-to-zoom on phones, and tightens front-matter spacing and the
remote-images notice. No database migrations since rc.5. See the
[v1.0.2-rc.6 release notes](docs/releases/v1.0.2-rc.6.md) for full details and
upgrade steps.

- **Single-scroll auto-sized HTML reader & scale-to-fit (#968, PR #972,
  ADR-0034):** HTML email frames use `sandbox="allow-same-origin allow-popups
  allow-popups-to-escape-sandbox"` (keeping `allow-scripts` off and
  `script-src 'none'`) with continuous client-side `ResizeObserver` + image/font
  load measurement across single-message, flat-mode, multi-message
  conversations, Top/Bottom split, and phone; short emails hug content height;
  wide tables scale down to fit with zero horizontal overflow and custom
  in-pane phone pinch-to-zoom (keeping the back row and bottom bar at 1×);
  measurement failures show a bottom `"This message may be cut off. View full
  message."` link instead of an inner scrollbar; and front-matter padding plus
  the one-line remote-images notice (`Always load from this sender` with full
  address tooltip) are tightened.

## v1.0.2-rc.5

Fifth release candidate for v1.0.2. Fixes the reading-pane **Unsubscribe**
button flashing and disappearing on mark-as-read, and adds **hybrid DKIM
sender verification with per-`Mail Account` learned inbound auth filters** so
mail hosts behind third-party gateways (such as DreamHost/MailChannels) verify
senders, one-click unsubscribe headers, BIMI logos, and calendar invites
without manual setup. Adds 1 additive migration (126 → 127). See the
[v1.0.2-rc.5 release notes](docs/releases/v1.0.2-rc.5.md) for full details and
upgrade steps.

- **Unsubscribe button flash fix (#965, PR #967):** `PATCH
  /api/v1/mail/messages/{id}` now returns the same enriched `unsubscribe`
  (and derived detail) fields as `GET /api/v1/mail/messages/{id}`, and the
  header **Unsubscribe** control fails closed on empty/unknown modes.
- **Hybrid DKIM & per-account learned inbound filter (#966, PR #967):** adds
  direct cryptographic DKIM verification via DNS (`emersion/go-msgauth`,
  cached TXT lookups, runtime Admin toggle `mail.dkim_dns_verification`
  default on), per-`Mail Account` learned `Authentication-Results` filter
  promotion (`>= 10` deduplicated agreements across `>= 3` eTLD+1 domains and
  `>= 90%` topmost dominance over a 20-message window, with instant reset on
  cryptographic contradiction or provider switch), open-time re-check of
  stored unverified messages and zero-IMAP local bootstrap, read-only
  `auth_filter` status on `MailAccountResource`, and a **Reset** action
  (`POST /api/v1/mail/accounts/{id}/auth-filter/reset`) in Mail Account
  Server settings.

## v1.0.2-rc.4

Fourth release candidate for v1.0.2. Narrows **Mail Views** to Inbox mail
(plus a Rule-backed View's destination folder), so views and their unread
counts track the mail you have not dealt with yet, and fixes cross-tab
preference sync and a Workbench Tasks filter flicker. No database migrations
since rc.3. See the [v1.0.2-rc.4 release notes](docs/releases/v1.0.2-rc.4.md)
for full details and upgrade steps.

- **Inbox-only Mail Views (#963, PR #964):** built-in views (VIP, Invites,
  Notifications, Newsletters, Purchases) show Inbox mail only; Rule-backed
  Views show Inbox plus the folder their rule moves mail into (`Archive` for an
  Archive rule); unread counts and badges follow the same scope; archiving
  removes mail from views and moving it back to Inbox restores it with manual
  overrides kept; **Move to Inbox** removed from built-in view rows;
  out-of-scope manual overrides refused with a clear message; and rule action
  edits update views live on every device.
- **Preferences cross-tab sync (#927, PR #961):** sequence-gated catch-up and
  in-flight fetch cancellation so appearance and preference changes reach
  newly opened tabs, with an `X-Outpost-Latest-Seq` header on preference reads
  and saves.
- **Workbench Tasks filter (#939, PR #962):** fixes a checkbox flicker in the
  Tasks filter popover right after saving.

## v1.0.2-rc.3

Third release candidate for v1.0.2. Adds the **Mail Client Upgrades** release
(#942) — Mail Views (VIP, Invites, Notifications, Newsletters, Purchases, and
Rule-backed Views), Follow-up Reminders, RFC 8058 One-Click Unsubscribe,
Compose inline image sizing with 2× HiDPI downscaling, local Compose Send
checks, hybrid Move picker suggestions, background Mail Rule Run-Now, and
server-synced Notification Bell dismissals — plus live MCP
`notifications/tools/list_changed` pushes and iOS CardDAV `sync-collection`
fixes. See the [v1.0.2-rc.3 release notes](docs/releases/v1.0.2-rc.3.md) for
full details and upgrade steps.

- **Mail Views, VIPs, Rule-backed Views & Purchases (#942, PR #960):**
  collapsible **Views** App Drawer section with live SSE unread counts,
  move-resilient manual overrides (`L`, context menu, drag-and-drop),
  sender-managed **VIPs** with live Contacts resolution (`V`), non-destructive
  Rule-backed Mail Views with zero-IMAP local backfill, two-track **Purchases**
  classification with sender learning and reset, and a reorganized 6-section
  **User Settings → Mail**.
- **Follow-up Reminders (#942, PR #960):** Compose follow-up arming with a
  local smart nudge chip, retroactive sent-mail clock control (`H`), dedicated
  **Follow-ups** view (**Due** / **Waiting**), lifted **Outbox**, early-reply
  auto-cancellation across IMAP and POP3, Notification Bell alerts, and opt-in
  zero-content `mail_followup` Web Push.
- **One-Click Unsubscribe, inline image sizing, Send checks & Move suggestions (#942, PR #960):**
  DKIM-correlated RFC 8058 one-click HTTPS `POST` and `mailto:` unsubscribe
  with Undo, post-unsubscribe reader banner, and **Senders & lists** Settings;
  contextual Compose inline image sizing bar (`Small`/`Medium`/`Large`/`Original`,
  Alt text, Remove) with 2× HiDPI send-time downscaling and IMAP `\Drafts`
  import; local deterministic Send checks (forgotten attachment, missing
  mentioned recipient, empty subject); hybrid Move picker suggestions with
  cross-device Recent folders; background `mail.run_rule` execution above 2,000
  Inbox messages; server-synced Notification Bell dismissals with OS
  notification closing; and subtle sent-message styling inside conversations.
- **MCP live tool list notifications (#925, PR #926):** pushes
  `notifications/tools/list_changed` over active MCP connections when Admin or
  User permissions change.
- **DAV, app & CI fixes (PR #924, PR #928):** accepts iOS `sync-collection`
  requests across CardDAV and CalDAV (#922), syncs Task detail ETags on Undo
  restore/unarchive (#923), fixes Notes/Search focus and resume races (#909,
  #921), queues **New task** clicks while lazy `TasksPage` loads (#905),
  removes an appearance-save cache flash (#919), and refreshes `README.md`,
  screenshots, and CI `go-drive` sharding.

## v1.0.2-rc.2

Second release candidate for v1.0.2. Adds Outpost's native built-in **MCP
(Model Context Protocol) server** at `/mcp` with two-level Admin and User
opt-in, OAuth 2.1 + PKCE + CIMD/DCR, scoped access tokens, 53 Workspace tools,
and four server-enforced safety walls, plus built-in AI helper batching and
incremental embeddings backfill persistence. See the
[v1.0.2-rc.2 release notes](docs/releases/v1.0.2-rc.2.md) for full details and
upgrade steps.

- **Built-in MCP Server (#872, PR #915):** stateless Streamable HTTP `/mcp`
  server with 53 structured-JSON tools across Cross-App search/agenda, Notes &
  Scratchpad, Drive, Tasks, Calendar, Contacts, and Email; public-client OAuth
  2.1 + PKCE with allowlisted CIMD/DCR, 90-day rotating refresh tokens, and
  HKDF-signed `op_mcp_...` access tokens; Admin `/admin/ai` MCP ceiling & config
  locks (`outpost admin purge-mcp`, `outpost doctor` proxy check); permanent
  User **Settings → Connected apps** (with moved **App passwords**); React
  `/oauth/consent` cutover; and four safety walls (human-in-the-loop Mail Outbox
  `pending_approval` queue + Notification Bell, Calendar `OriginMCP` attendee
  block, Drive/Notes active Share Link write wall, and Trash-only Delete).
- **AI helper & backfill reliability (#893, #894, #895, PR #904):** mode-aware
  embedding batching and timeouts for the built-in `llama-server` helper,
  progress-aware job retry resets, and incremental sub-batch persistence.
- **CI & test reliability (#873, PR #903, PR #870):** added `make pre-pr`,
  expanded PR E2E sharding to 10 shards, added nightly flake reporting, and
  fixed the app bugs behind intermittent failures: shell shortcuts while
  Calendar loads, the Notes `n` shortcut (#869), the Tasks waiting picker
  (#871), and the Admin invite revoke dialog (#866).

## v1.0.2-rc.1

First release candidate for v1.0.2. Adds hybrid semantic search across Notes,
Drive, and Mail, a live **Admin → Settings → AI** management screen with a
curated 4-model downloader, Universal Workspace Tags with Drive tagging and
`#tag` search pills, Contacts A–Z browsing and iOS CardDAV group fixes, and an
app-wide UI/accessibility polish pass. See the
[v1.0.2-rc.1 release notes](docs/releases/v1.0.2-rc.1.md) for full details and
upgrade steps.

- **Semantic Search & full-history Mail archive (#804):** hybrid FTS5 +
  `sqlite-vec` vector search across Notes, Drive, and Mail with bundled
  `llama-server` in Docker, external OpenAI-compatible `/v1/embeddings` support,
  HTML-only mail text extraction, and optional `search_all_mail` IMAP history
  backfill.
- **Admin → Settings → AI (#857):** live runtime `ai.embeddings.*` settings
  (`env > outpost.toml > SQLite`) with CPU thread cap and DEK-encrypted API
  keys, curated 4-model SHA-256-verified GGUF downloader (EmbeddingGemma 300M,
  Nomic Embed Text v1.5, BGE-small-en-v1.5, all-MiniLM-L6-v2), local `.gguf`
  picker and safe deletion, live `ai.status` SSE progress, external endpoint
  connection tester, and confirmation dialogs for model switching and vector
  cleanup.
- **Universal Workspace Tags & Drive tagging (#848):** explicit Drive item and
  bulk tagging, shared nested TagBrowser (`/drive?tags=`), `#tag` search pills
  with live autocomplete, `in:<app>` scoping, and result-row tag pills across
  Notes, Drive, and Tasks.
- **Contacts UX & iOS CardDAV groups (#679):** A–Z jump scrubber, scroll
  auto-load, search reveal, opaque Contact UID normalization, and Apple Contacts
  CardDAV group membership fixes.
- **App-wide audit & polish (#828, #771, #805):** shared DatePicker and
  TimeCombobox controls, Calendar all-day timezone fixes, scroll auto-load and
  keyboard/focus fixes across Apps, security headers, a `__Host-` session
  cookie, HSTS behind HTTPS proxies, a plain-HTTP Admin warning, and CI
  hardening.
- **Mail and Contacts fixes (#632, #764, PR #778, PR #785):** recipient
  suggestions match Contact organizations and aliases, arrival Mail Rules run
  inside the sync transaction, Sent copies appended mid-sync trigger another
  sync, and Contact edits survive a quick App switch.

## v1.0.1

Patch release adding Workbench pin-to-dock & visual polish on wide monitors,
restorable 30-day Trash for Calendar and Contacts, and a Notes `@` Item Link
search fix. See the [v1.0.1 release notes](docs/releases/v1.0.1.md) for full
details and upgrade steps.

- **Workbench pin-to-dock & polish (#734):** optional Pin / Unpin docking on
  wide screens (`>=1440px`) with live `#workspace-main` resize, per-user browser
  persistence, narrow-window floating fallback, docked `Escape` isolation,
  Calendar draft backdrop alignment, Notes sidebar folding, `All tasks` / `All`
  header labels, and flush bottom-attached `Tasks` / `Scratchpad` tabs.
- **Restorable Trash for Calendar and Contacts (#669):** 30-day restorable
  Trash bins for local and synced Calendar events (standalone and full series)
  and Contacts (preserving surviving Contact Group memberships on restore),
  `in:trash` search, Calendar and two-pane Contacts Trash views, daily purge
  maintenance jobs, and held Undo for Calendar deletes that send attendee
  cancellation emails.
- **Notes `@` Item Links:** omits the currently edited Note from `@` search
  results in prose and Styled table cells so mentioning a name does not link
  the Note to itself.

## v1.0.0

The first stable release of Outpost: a single-binary, self-hosted personal
cloud uniting Mail, Calendar, Contacts, Tasks, Drive, Notes, and Workbench.
Starting with v1.0.0, `/api/v1` follows Outpost's additive-only API policy.
See the [v1.0.0 release notes](docs/releases/v1.0.0.md) for full details and
upgrade steps.

- **Mail Rules, signatures, thread drafts & Date & Time (#701):** Outpost-run
  Mail Rules across IMAP and POP3 (`List-Id`/`List-Unsubscribe`, dry-run/apply
  **Run now**, automatic incremental execution, notification suppression);
  Workspace-wide `mail_signatures` library with per-identity new/reply defaults
  and composer insert; thread-connected drafts with list bumping and Draft
  Cards; deterministic local **Add to calendar** suggestions; shared lazy
  Emoji Picker and `:shortcode:` autocomplete; Workspace-wide **Date & time**
  settings (`/settings/date-time`) with Date format (`auto`/`mdy`/`dmy`/`ymd`);
  and Inbox navigation, **Move to Inbox**, configurable mark-read-on-filing,
  and date-section expand/collapse fixes.
- **Notes Styled Table Editor, `@` Item Links & polish (#702):** in-place GFM
  pipe table editing with row/column/alignment controls, cell formatting,
  `@` Item Links, and emoji support; `@` Item Links (`outpost-item://`) across
  all six Pillars; clean readable links with floating `Edit` pill and selection
  Link button; responsive Formatting Bar with Horizontal Rule and narrow-screen
  `Insert` menu; `Standard`/`Wide`/`Full width` column widths with warm note
  resume; and a dedicated **Pinned** view replacing Daily Notes.
- **Calendar virtual CalDAV, single-occurrence RSVP & invites (#735):**
  read-only virtual CalDAV collections for Birthdays (`_birthdays`) and Tasks
  (`_tasks`); dedicated editable `conference_url` video meeting links;
  single-occurrence RSVPs (`This event only` / `All events`) and Google
  guest-only occurrence updates; mail-first **Add invite** strip in Mail
  Compose and `+ New → Meeting invite`; two-way `METHOD:COUNTER` /
  `METHOD:DECLINECOUNTER` counter-proposals with clash warnings; and opt-in
  auto-apply for verified mail invite updates.
- **Shell, Admin email delivery & pre-creation storage (#680, #671, #672):**
  theme-aware fire lookout logo and uniform 36px Workspace Header;
  Alt+Tab-style MRU Pillar switcher (`Ctrl+\``); unified **Badges** setting
  (`dot`/`count`/`off`), grouped Keyboard Shortcuts, distinct Settings Surface
  styles, and unified bottom-center toasts & reminder trays; Admin outbound
  SMTP delivery for invites (with **Renew**), password resets, and TOTP resets
  plus `/forgot-password` self-service reset; and pre-creation Local/S3 storage
  assignment on Users and Invites.
- **Security & packaging (#768):** upgraded to Go 1.27.5,
  `golang.org/x/net` v0.64.0, and `github.com/go-jose/go-jose/v4` v4.1.6
  (`GO-2026-6810`, `GO-2026-6812`, `GO-2026-6813`, `GO-2026-7037`–`7039`,
  `GO-2026-7049`, `GO-2026-7051`, `GO-2026-7052`); included `web/public/` in
  the Docker image build; built with Go 1.27.5.

## v1.0.0-rc.6

The sixth release candidate for v1.0.0. It introduces the right-edge
**Workbench** drawer (Mini Calendar, grouped Tasks list, and private on-disk
**Scratchpad**), upgrades Universal Search to an inline multi-pill lowercase
bar with Spotlight app launching, adds private Outpost-only **Linked Email**
links on Calendar events (#636), cuts frontend entry JS by ~75% through
code-splitting and module decomposition (#608), and fixes FTS5 join plans,
autocomplete latency, OAuth refresh locking, and realtime/SSE races (#630,
#634). See the [v1.0.0-rc.6 release verification](docs/releases/v1.0.0-rc.6.md)
for the upgrade steps.

- **Workbench & private Scratchpad:** non-modal, resizable right-edge drawer
  (`Ctrl+]`, desktop only) replacing the old bottom-right floating Task List;
  Mini Calendar with ISO week numbers, single filled today circle, and Today
  button; grouped Tasks list with account-synced Column/Today/Upcoming/`#tag`
  filters, drag-and-drop, and per-section quick-add; private on-disk Scratchpad
  (`<data.dir>/scratchpads/<workspace_id>.md`, mirrored in SQLite for
  backup/restore, hidden from Drive/Pinned notes) also available as a top-level
  **Scratchpad** entry in the Notes App Drawer with the full Notes rich-text
  toolbar and one-click **Save as Note**.
- **Universal Search, shortcuts & shell:** inline multi-pill lowercase search
  bar (`in:mail`, `in:calendar`, `in:contacts`, `in:tasks`, `in:drive`,
  `in:notes` + Space-to-pill for all active filters and right-to-left
  Backspace) with duplicate below-header active-filter strips removed; Mail
  `has:attachments` and `in:<accountname>` backend support; partial `T-` task
  number search and Spotlight-style `Cmd/Ctrl+K` app launcher; `Alt+Shift+M`
  (Mail), `Alt+Shift+A` (Admin), and `Ctrl+[` / `Ctrl+]` working everywhere
  including inside inputs and dropdowns; Light / Dark / System switcher in the
  User menu; and restored Surface style distinction (`Inset & Cards`, `Inset &
  Flat`, `Flat Architectural`) across multi-pane views.
- **Mail, Calendar & Notes polish:** private Outpost-only **Linked Email** on
  Calendar events from Mail's **Add to calendar** (`Message-ID` fallback, never
  serialized to `.ics`/CalDAV/Google/invites) and Start → End auto-shifting in
  the event editor; Mail Star iconography and **Starred**/**Trash** naming,
  collapsible Pinned/date inbox headers, bold unread text, Drafts bulk/folder
  discard, signature-only draft cleanup, and Trash/Spam clear-flags + mark-read
  with Undo; Notes multi-select OR tag pills (`sort=count`), expanded folder
  context menus, theme-aware cursor color, and hanging-indent list editing; and
  right-click context-menu parity across every app.
- **Frontend efficiency, search & sync reliability:** lazy-loaded all 44 page
  modules with intent preloading and stale-chunk reload recovery (cutting entry
  JS from ~622 KB to ~153 KiB gzipped), added automated `make check-bundle`
  budgets/import boundaries, and decomposed large frontend and Go modules
  (#608); locked FTS5-first `CROSS JOIN` query plans across all six apps, made
  Mail Compose and Calendar attendee autocomplete instant without flicker,
  serialized concurrent Sync Connection OAuth refreshes, coalesced Drive SSE
  refreshes while preserving pagination, and resolved Mail/Drive race
  conditions (#630, #634, #661); updated README and operational docs.
- Built with Go 1.27.4.

## v1.0.0-rc.5

The fifth release candidate for v1.0.0. It introduces **Tasks** as Outpost's
sixth Pillar (#575): a Kanban Board and List view with subtasks, scheduling,
recurrence, Waiting On blockers, Web Push reminders, a floating Task List
across every app, two-way cross-Pillar links, a read-only Tasks overlay on the
Calendar, and event/birthday-following tasks. See the
[v1.0.0-rc.5 release verification](docs/releases/v1.0.0-rc.5.md) for the
upgrade steps.

- **Board, List, subtasks & triage:** four default columns (Inbox, To Do, In
  Progress, Done) plus custom column management; one-level subtasks with parent
  completion cascade and Undo; drag-and-drop column/card reordering and
  half-second drag-to-nest; List view with grouping/sorting and phone List
  layout; focused Task dialog with Markdown notes and `↑`/`↓` stepping; shared
  multi-selection, bulk actions, right-click menus, shortcuts, and Archive and
  Trash views with daily cleanup.
- **Scheduling, recurrence, blockers & reminders:** floating clock times, Start
  dates (**Show on Board from**), Snooze (`b`), Today and Upcoming views,
  daily/weekly/monthly/yearly recurrence with completion history and Done
  return cycle, Waiting On blockers (task, Contact, tag, text) with cycle
  prevention and automatic unblock, in-tab reminder toasts, Notification Bell
  grouping, and background Web Push task reminders.
- **Floating Task List & cross-Pillar integration:** Workspace-wide floating
  Task List (`]`, Header toggle, minimized/docked/expanded and `/tasks/float`
  pop-out) lined up beside the Mail composer; shared `#` tags across Tasks and
  Notes with quick-add `#tag`, date and `@`/`[[` parsing; **Add to Tasks** and
  two-way linked-task lists across Mail, Calendar, Notes, Drive and Contacts
  (with `Message-ID`/`UID` email link survival).
- **Calendar, Contacts, search & ops:** read-only Tasks calendar overlay with
  drag-to-snooze and two-level Calendar toggles for Tasks and Birthdays;
  event-following tasks across all six Calendar origins and birthday-following
  tasks across local, CardDAV and provider Contacts; Tasks FTS5 index, Unified
  Search integration (`T-` pinning and operators), **Settings → Tasks**,
  search reindex support, and `outpost doctor` `tasks_fts_index` check.
- Built with Go 1.27.4.

## v1.0.0-rc.4

The fourth release candidate for v1.0.0. It introduces a shared selection model
and right-click menus across every app, background Web Push notifications for
new mail and Calendar reminders, major Mail upgrades (Pin, Empty Trash/Spam,
Comfortable rows with Contacts avatars and verified BIMI logos, account order,
startup inbox and default From), workflow improvements across Drive, Notes,
Calendar and Contacts, six new paired Light/Dark themes, Admin failed-job
cleanup and export, and an internal architecture refactoring (#490). See the
[v1.0.0-rc.4 release verification](docs/releases/v1.0.0-rc.4.md) for the
upgrade steps.

- **Shared selection, shortcuts & right-click menus:** unified click,
  `Ctrl/⌘`-click, `Shift`-click, keyboard and touch long-press selection across
  Drive, Mail, Notes and Contacts with row checkboxes removed; selection-aware
  right-click menus across all five apps while keeping `Shift`+right-click and
  text inputs on the browser's native menu; `?` shortcuts card pass-through for
  fixed keys; tighter workspace shell spacing.
- **Background desktop notifications (Web Push):** zero-content push delivery
  through an allowlisted push service for new mail (IMAP and POP3) and Calendar
  reminders (timezone-aware and deduplicated across restarts and focused tabs),
  with automatic sign-out cleanup and an Admin `web_push.enabled` switch.
- **Mail:** Workspace-local Pin sorting pinned mail first without masking
  new-mail alerts; snapshot-based Empty Trash and Empty Spam with IMAP retry
  and POP3 `delete_on_empty_trash` / seen-UID retention; Spam marks mail read
  (restored on Undo); Compact/Comfortable row density, mixed-view account colour
  tags, batched Contacts avatars, and VMC/CMC-verified BIMI logos gated on
  trusted provider DMARC pass and the remote-image allowlist; drag mail onto
  folders, Spam, Trash and Flagged; sidebar drag-to-reorder for Mail Accounts;
  startup inbox and default From preferences; compose focus and backdrop fixes;
  and a `mailto:` protocol handler.
- **Drive, Notes, Calendar & Contacts:** Drive `v` type-to-filter Move picker;
  Activity panel auto-closing on success; aligned left-side folder trees with
  double-click expand/collapse across Drive, Mail and Notes; Notes
  drag-and-drop parity with Drive, indexed Comfortable previews, styled
  checklist fix, and Show in Drive auto-paging selection; clickable Calendar
  links with a **Join meeting** button, `webcal:` handler, and Default Calendar
  for quick-create, event editor and email invites; dragging Contacts onto
  Contact Groups or writable Address Books (Copy/Move with ETag conflict
  checks).
- **Themes:** six new paired Light/Dark palettes (Starship, Retro 82, Lumon,
  Jade Horse, Hackerman and Ethereal), Nordic Frost renamed to Nord, and tuned
  Nord and Catppuccin palettes.
- **Admin:** updated Monitoring charts, Clear / Clear all failed jobs, JSON and
  CSV failed-job export with formula escaping and Admin content-privacy
  coverage, and automatic 30-day job pruning.
- **Architecture (#490):** extracted standalone Calendar, Contacts, DAV,
  Provider OAuth, Sync Connections, Settings, Unified Search adapters, shared
  SSE dispatcher, and headless Note Editing Session modules.
- Built with Go 1.27.4.

## v1.0.0-rc.3

The third release candidate for v1.0.0. It adds a shared Workspace Header with
always-visible cross-app search, a split `+ New` button, notifications and
user profile photos, along with layout and workflow polish across all five
apps. See the
[v1.0.0-rc.3 release verification](docs/releases/v1.0.0-rc.3.md) for the
upgrade steps.

- **Workspace Header:** persistent cross-app search bar (`Ctrl/⌘+K` and `/`)
  with typed filter operators, inline autocomplete, bidirectional filter chips,
  live full results and `create:` actions; compact split `+ New` button
  (`Ctrl+Alt+N` / `⌘⌥N` and `c`); Notification Bell; top-right User menu;
  profile photo upload and crop; inline Show/Hide toggle on all password and
  secret fields.
- **Cross-app drafts & navigation:** unsaved Email, Calendar, Contacts and
  Notes drafts stay preserved across app switches with Navigation Rail and
  phone tab-bar indicator dots; `Alt+Shift+<letter>` app shortcuts (safe on
  macOS); non-modal `?` shortcuts card; quiet hover/scroll-revealed thin
  scrollbars.
- **Five-app polish:** default local Personal Calendar and Address Book on new
  and upgraded Workspaces; shared 44px app header bars with Lucide icons,
  tooltips and bottom-of-sidebar Settings links; responsive Mail message
  toolbar overflow; Drive collapsible **My files** folder tree with
  drag-and-drop; Notes Raw gutter cleanup and first-block previews; Calendar
  Work Week view and **Settings → Calendar** tab; resizable split pane in
  Notes and Contacts.
- Built with Go 1.27.4.

## v1.0.0-rc.2.1

A patch to the second release candidate. See the
[v1.0.0-rc.2.1 release verification](docs/releases/v1.0.0-rc.2.1.md).

- Fixed: an iDrive e2 bucket can be connected as Workspace storage.
  Connecting one with default encryption failed with `Write check failed: the
  provider returned HTTP 412 PreconditionFailed`. Outpost now uses its locked
  check, as it does on Backblaze B2, for any provider that refuses a write it
  should accept or carries out one it should refuse. A file deleted from a
  versioned iDrive e2 bucket can be created again.

## v1.0.0-rc.2

The second release candidate for v1.0.0. It changes how every part of the
app looks and works: one-row headers, Undo after deleting or moving
something, search that filters in place, and phone layouts that go from list
to item. See the
[v1.0.0-rc.2 release verification](docs/releases/v1.0.0-rc.2.md) for the
upgrade steps.

- **Notes:** three panes, a Pinned section, search as you type, Recently
  deleted, a formatting toolbar and a phone layout.
- **Mail:** opening a mailbox no longer marks mail read. Undo for archive,
  trash, move, spam and snooze, replies below the message, a Move picker,
  a phone layout, and mail servers found by themselves when adding an
  account.
- **Calendar:** create events in place, one popover to view and edit, a
  24-hour grid, a colour per calendar, delete and drag with Undo, search,
  keyboard shortcuts and a phone layout.
- **Contacts:** richer rows and card, a short form, delete with Undo, search
  in place, bulk actions and a phone layout. Mail can add a sender, and a
  card shows recent mail with that contact.
- **Drive:** a one-row toolbar, column sorting, single-click open, inline
  rename and new folder, Undo for trash and move, and a phone layout.
- **Settings and Admin:** grouped section lists with a URL per section,
  account cards and dialogs, recordable keyboard shortcuts, an editable
  display name, a Storage page, one table for users and invites, settings
  that save in place, a plain-words audit log and a separate Logs page.
- **Single sign-on:** set up step by step. The sign-in button shows only
  after an Admin's test sign-in passes.
- Built with Go 1.27.4.

## v1.0.0-rc.1

The first release candidate for v1.0.0. It adds the tools for running an
Instance: Admin screens for the system, jobs, audit log, backups and outbound
mail, backups that run by themselves, a restore that can be undone, and
release files for Docker and bare metal. See the
[v1.0.0-rc.1 release verification](docs/releases/v1.0.0-rc.1.md) for the
upgrade steps and checks.

- **Admin → System** shows health, the version, storage, free disk space,
  media tools, Storage Backends, charts of recent load and a live log tail.
- **Admin → Jobs** shows the queues and the failed and queued jobs, with
  Retry and Cancel.
- **Admin → Audit Log** has filters and JSON and CSV export.
- **Admin → Outbound SMTP** holds the mail server the Instance sends its own
  email through, with a test email. With it set up, a Workspace's owner and
  the Admins get one email at 85% of the Workspace's storage limit and one at
  100%. Uploads are never blocked.
- `outpost backup` and `outpost backup verify` write and check a backup. An
  Instance backs itself up once a day and keeps the newest seven. **Admin →
  Backups** lists them and starts one.
- `outpost restore` puts a backup back and checks the index against the
  files on disk. An interrupted restore stops the Instance from starting
  until it is finished or undone with `outpost restore --undo`.
- `outpost doctor` checks an Instance, `outpost keys rotate` changes the
  Master Key, `outpost search reindex` rebuilds the search index, and
  `outpost config check` and `outpost config dump --redacted` validate and
  print the settings. `docs/configuration.md` lists every setting.
- Prometheus metrics on their own port, off by default.
- Releases now ship static binaries for Linux x86-64, Linux arm64 and macOS
  on Apple silicon, a Docker image for both Linux architectures, checksums
  and license notices. `deploy/` has a reference Compose file with Caddy and
  systemd units.
- Fixed: a flag change made just before or during a move now reaches the
  provider.
- Fixed: an Outbox entry no longer stays on "Sending" when Outpost stops
  during every attempt.
- Built with Go 1.27.4.

## v0.3.0-beta

This release adds Email. A User connects the mailboxes they already have
(Gmail, Microsoft 365, Fastmail, iCloud, any IMAP/SMTP server, or POP3) and
reads, triages, searches and sends mail in Outpost. Outpost is a mail client,
not a mail server: the mail stays with the provider, so phones and other mail
apps keep working beside it. See the
[v0.3.0-beta release verification](docs/releases/v0.3.0-beta.md) for the
upgrade steps and checks.

- Connect a Mail Account in **Settings → Mail → Add a Mail Account**. Pick a
  preset (Gmail, Microsoft 365, Fastmail, iCloud, Generic IMAP/SMTP or
  POP3/SMTP) and sign in. With a password or an app password, run **Test
  connection** before saving. Gmail and Microsoft 365 can instead use
  **Continue to Google sign-in** or **Continue to Microsoft sign-in**, which
  needs a provider sign-in app an Admin adds under **Settings → Sync & DAV →
  Provider sign-in (OAuth)**. **Advanced TLS & local bridge** trusts a pinned
  certificate, or allows a plain connection to a loopback address only, for
  bridges such as Proton Mail Bridge. Passwords and tokens are encrypted
  under the User's key and never appear in logs, API responses or change
  events.
- Outpost keeps a local copy of recent mail (30 days, 90 days, a year or all
  mail; 90 days by default) and downloads older messages when they are
  opened. It syncs every folder, hears new INBOX mail at once over IMAP
  `IDLE` while someone is using Outpost, and polls otherwise. Reading ahead
  never marks mail read. Cached IMAP mail is capped at 1 GiB per Workspace
  by default (`OUTPOST_MAIL_CACHE_LIMIT_BYTES` changes it), oldest-used
  first. POP3 mail is never evicted, because Outpost may hold
  the only copy.
- HTML mail is cleaned on the server and shown in a locked-down frame.
  Remote images stay blocked until the User loads them for one message or
  always for a sender. They load through a proxy that refuses private,
  loopback and cloud-metadata addresses. An Admin can switch the proxy off
  under **Admin → General → Remote images in mail**.
- Email has three desktop layouts (reading pane on the right, reading pane
  below, or list only), stacks the list and the message on narrow screens,
  and groups replies into conversations (this can be turned off). With two
  or more accounts it opens on All Inboxes, beside Flagged, Drafts, Sent and
  All Mail across accounts.
- Triage works on one conversation or a selection: mark read or unread,
  flag, archive, delete, move to a folder, and create, rename or delete
  folders. Changes show at once and reach the provider in the background.
  When the provider has changed the same message, the provider wins.
  Keyboard shortcuts (`J`, `K`, `E`, `#`, `R`, `A`, `F`, `C`, `S`, `U`, `V`,
  `X`, `B`, `/`) can be changed in **Settings → Keyboard Shortcuts**. Shortcuts in
  different pillars can now share a key, and each works only while its
  pillar is open.
- The composer writes rich text or plain text, with To, Cc and Bcc chips,
  signatures and several Sending Identities per account. Drafts save as you
  type and sync to the provider's Drafts folder. Send waits for Undo (5
  seconds by default; 0, 10 or 30 in Settings), then goes through an Outbox
  that retries temporary errors and keeps failed messages with Retry, Edit
  and Discard. Reply, Reply All and Forward keep the conversation together.
- Scheduled Send delivers later, and Snooze hides a conversation until a
  chosen time (Later today, Tomorrow, Next week or a custom time), then
  brings it back unread at the top. A new reply wakes it early.
- Email links to the other pillars. Attachments open in the Drive preview
  and **Save to Drive**. The composer attaches Drive files or inserts a
  Share Link, and offers the Share Link for files over the size limit.
  Recipient suggestions put saved Contacts first, then people you have
  written to. **Add to Contacts** saves a sender. Email links in Contacts and
  Calendar open the Outpost composer.
- Invitations show as a card with **Accept**, **Maybe** and **Decline**. On a
  synced Calendar the provider sends the reply; otherwise Outpost saves the
  event and sends the reply itself. Events on local Outpost Calendars can now
  invite people and send updates and cancellations through a Mail Account.
  Nothing is emailed unless the User asks for it.
- Email search covers subject, people, attachment names and body text, with
  operators such as `from:`, `to:`, `has:`, `is:`, `in:`, `before:` and
  `after:`. Email appears in
  unified search and the Command Palette (`mail:` limits results to Email).
  **Search older mail on server** asks an IMAP provider for mail outside the
  local copy. POP3 accounts have no server search.
- The Email rail badge shows a count, a dot or nothing. The tab title can
  show the unread count. Desktop notifications are opt-in under
  **Settings → Notifications**.
- POP3 accounts choose what happens to mail left on the server: leave it
  there (the default), delete it after a number of days, or delete it once
  downloaded. Deleting on the server when Trash is emptied is a separate,
  off-by-default choice. Outpost deletes a message on the server only after
  it is safely saved locally.
- A rejected password pauses that account and shows **Reconnect**. **Remove
  account** deletes the account's cached mail, search entries, drafts,
  Outbox and credentials from Outpost and leaves the provider mailbox as it
  is. For POP3 it warns when some mail exists only in Outpost.
- Known limit: a draft with attachments that was started in another mail
  app shows in Drafts but cannot be opened for editing in Outpost. Finish it
  in the app that started it.

### Upgrading from v0.2.0-alpha

- Stop v0.2.0-alpha and back up the data directory, Master Key and storage
  root. Start v0.3.0-beta on the same data. On first start it saves the old
  database as `backups/pre-migration/outpost-pre-migration-v47-*.db`, then
  migrates to schema 68. Accounts, credentials, App Passwords, Drive, Notes,
  Share Links, Calendars, Contacts and Sync Connections carry over. Email
  needs no setup to upgrade and opens empty until a User connects a Mail
  Account.
- To go back, restore all three v0.2.0-alpha backups. The automatic snapshot
  holds only the database: to use it, keep the Master Key and storage in
  place, delete `outpost.db`, `outpost.db-wal` and `outpost.db-shm`, and copy
  the snapshot to `<data.dir>/outpost.db`. Mail Accounts and everything made
  after the upgrade are lost. The provider mailboxes are not affected.
- See [Upgrading from v0.2.0-alpha](docs/releases/v0.3.0-beta.md#upgrading-from-v020-alpha)
  for the details and how the upgrade was checked.

### API changes since v0.2.0-alpha

Outpost is still before 1.0, so a release may change existing responses.
Compared with the v0.2 contract:

- `GET` and `POST /api/v1/admin/sync/oauth-applications` and
  `PUT /api/v1/admin/sync/oauth-applications/{id}` can return provider
  `microsoft365`. Clients with a closed list of providers must
  accept it.
- `GET /api/v1/events` sends a new event, `mail.counts_updated`, with unread
  counts. Clients that reject unknown event types must accept or ignore it.
- `sync.status` events also report Mail Accounts, with `pillar: "mail"` and a
  `mac_` connection ID. `GET /api/v1/sync/changes` and change events include
  `pillar: "mail"` with the resource types `mail_account`, `mail_folder`,
  `mail_message`, `mail_draft` and `mail_outbox`. The contract describes
  these fields as open strings, so a contract diff does not show this.
- Existing responses gain required fields: `features.mail` in
  `GET /api/v1/me/capabilities`; `mail` in `GET /api/v1/search`; and
  `mail_badge_mode`, `mail_conversation_grouping`,
  `mail_desktop_notifications`, `mail_layout`, `mail_mark_read_delay`,
  `mail_tab_title_count` and `mail_undo_send_seconds` in
  `/api/v1/me/preferences` and `PUT /api/v1/me/preferences/shortcuts`.
  Regenerate clients that decode strictly.
- Calendar event responses gain an optional `organizer`.
  `POST`, `PATCH` and `DELETE` on Calendar events accept optional
  `send_invitations_from` and `send_invitations_to` query parameters.
  Leaving them out sends no email. Creating, deleting, or changing the
  title, time, place, recurrence, status or attendees of an event that has
  attendees now updates its `DTSTAMP` and raises its `SEQUENCE`, even when
  no email is sent, so a later invitation is still seen as newer.
- `POST /api/v1/calendar/events/{id}/response` used to refuse an event on a
  local Calendar. For an invitation received by email and saved to a local
  Calendar, it now emails the answer to the organizer through the Mail
  Account the invitation arrived in.
- Everything else is new: 69 operations under `/api/v1/mail/...`, the
  optional `mail_invite_calendar_id` preference and the Admin setting
  `mail_remote_image_proxy`. The [OpenAPI contract](api/openapi.json) and
  [generated TypeScript types](web/src/api/schema.d.ts) describe this
  release. The additive-only API policy starts at Outpost 1.0.

### Development

- `cmd/outpost-fakemail` is a small IMAP, POP3 and SMTP server for tests.
  `make build-binary` builds it next to `outpost`, and the Chromium suite
  connects to it through the real Local bridge option.
- `make test-interop` also runs the Mail tests against real Dovecot and
  Mailpit servers in containers. Specs that touch `internal/mail` run it before their PR opens.
- `scripts/test-release-upgrade.py` works for any release: it populates data
  with the old binary, including a Calendar and a Contact when the old
  release has them, upgrades with the candidate, checks Email with no Mail
  Accounts, then rolls back with the automatic snapshot and upgrades again.
  `OUTPOST_UPGRADE_PORT` picks its port.
- `scripts/test-docker.sh` also checks that Email answers with no Mail
  Accounts in the packaged image.
- A Chromium test checks that every Email control has a name screen readers
  can announce, and that a message can be opened and a new message started
  from the keyboard alone.

## v0.2.0-alpha

This release adds Calendar and Contacts. Native apps sync them over CalDAV
and CardDAV, and Sync Connections keep Google, iCloud, Fastmail and other
CalDAV/CardDAV accounts in sync both ways. See the
[v0.2.0-alpha release verification](docs/releases/v0.2.0-alpha.md) for the
upgrade steps and checks.

- Each Workspace has one Notes tree at `Notes/` on its Storage Backend
  (ADR-0018). Notes shows its subfolders, Drive manages its contents, and
  Outpost refuses to rename, move or delete the folder itself. A bulk request
  that would change it is refused before any item changes. New Workspaces
  start with only `Notes/`. Registering more Note Folders is gone, and
  folders registered in v0.1.0-alpha stay where they are in Drive.
- Notes suggests property names and values from the Workspace and searches
  by property.
- Share Link owners can generate, copy and reveal a link password. Revealing
  a saved password needs Step-up Re-authentication (ADR-0019). Passwords set
  in v0.1.0-alpha can't be revealed until they are set again.
- While the Master Key backup prompt is pending, Admins can download the
  generated `master.key` over HTTPS after verifying their identity.
- Admins choose Read, Write and Delete for a Workspace's S3 bucket. Delete
  needs Write, and Trash, rename and move need both. Outpost checks the
  bucket allows what was chosen before it switches storage, and keeps the
  current storage when a check fails (ADR-0021). Existing assignments keep
  all three.
- Backblaze B2 and other S3 providers without conditional writes can be used
  for Write and Delete. Outpost locks the object and compares its ETag before
  writing, so two Outpost saves to one file never both win (ADR-0006). A
  failed write check names the step that failed, and tells a missing
  permission (HTTP 403) apart from an unsupported request (HTTP 501).
- Drive opens the Workspace root, adds range and toggle selection, and
  downloads a named folder as a ZIP. The Workspace root, or a selection of
  every top-level item, can't be downloaded as one ZIP. Rename dialogs keep
  the file extension.

- Unnamed Share Links follow the current item name. Expired and revoked links
  appear in a read-only Archive with dates.
- Share Link expiry is final. The v0.1.0-alpha API allowed an expired link to
  be revived by changing its expiry. Now `PATCH /api/v1/shares/{id}` returns
  `409 share_expired` for expired links. Create a new Share Link to share
  the item again.

- Calendar offers Day, Week, Month, and Agenda with shareable date and view
  links. Week opens on desktop and Agenda opens on narrow screens. Day and Week
  show all-day and multi-day events, overlapping appointments, and the current
  time. Calendar visibility, colors, week start, time format, and time zone are
  saved in the Workspace. Quick-created timed events use floating wall-clock
  time. Open event details to edit times and other fields, follow a meeting
  link, delete a single event, or duplicate an event or series into a local
  Calendar. Use More options to set a recurrence preset or customize the
  interval, weekdays, and end. Calendar displays occurrences with their
  exceptions. Open an occurrence to edit or delete it,
  this and following occurrences, or the entire series. A split keeps past
  occurrences and carries applicable exceptions into the new series.
  Occurrences in the spring-forward gap use the pre-transition UTC offset and
  count toward the series limit, as clarified by RFC 5545 erratum 4271.
- Calendar previews iCalendar files before importing, with destination UID
  matches and warnings for malformed entries. Import into an existing Calendar
  or create one inline, and choose whether to skip, update, or copy matches.
  Imports run as background jobs. Download individual events, series, or
  whole Calendars with recurrence exceptions, alarms, and custom data intact.
- `/api/v1/calendars` includes `color` and `hidden`. The ETag-protected Calendar
  PATCH accepts either setting alongside an optional rename. Calendar events
  include an exclusive `end` and optional unresolved `end_zone`. The existing
  preferences endpoint accepts `calendar_week_start`, `calendar_time_format`,
  and `calendar_timezone`.
- Calendar event details expose wall times, time zone, location, meeting URL,
  description, availability, and attendee addresses. Event PATCH accepts these
  fields and can move a single event by `calendar_id`. Use
  `POST /api/v1/calendar/events/{id}/duplicate` with the source ETag to copy an
  event or a whole series with a fresh UID. Recurring event PATCH and DELETE
  accept `scope=occurrence`, `scope=following`, or `scope=series` with
  `If-Match`. The first two scopes require the original `recurrence_id` from
  `GET /api/v1/calendar/occurrences`. A split PATCH returns the updated future
  series, with a new ID when a separate past series remains.

- Add Calendar reminders in the full event editor. Imported alarm content
  survives unrelated edits and keeps working with native clients. Outpost
  shows due relative display alarms up to 30 days from an event’s start or end
  while a tab is open. Desktop delivery is off by default and can be enabled
  in Settings → Notifications. The REST API exposes
  editable `alarm_offsets` and `GET /api/v1/calendar/reminders`.

- In **Settings → Sync & DAV**, test and subscribe to a published iCalendar
  URL, including `webcal://` links. Subscriptions refresh hourly by default,
  support Sync now with live job status, and keep existing events when a
  populated feed unexpectedly comes back empty. A refresh that only changes
  `DTSTAMP` leaves events untouched. Copy an event to a writable Calendar or
  disconnect and choose whether to keep local copies. Subscribed Calendars are
  read-only with DAV exposure off by default, and alarms in a feed don't
  trigger Outpost reminders until you keep the Calendar as a local copy.
  Admins can set the polling interval and allow exact named private-network
  origins, including Tailscale (`100.64.0.0/10`) hosts, in Instance sync
  settings.
- `/api/v1/sync/connections` lists subscriptions and provides testing, setup,
  refresh, and disconnect endpoints. A User can run one feed test at a time;
  another returns `429 feed_test_busy`. Calendar resources expose
  `read_only`, `dav_exposed`, and the associated `sync_connection_id` when
  present.
- Connect an iCloud, Fastmail, or other CalDAV account in **Settings → Sync &
  DAV**. Pick a provider, follow its setup steps, and enter an app-specific
  password, or sign in with OAuth when an Admin has configured it. Find
  calendars before connecting and choose which to follow. Outpost uses
  incremental sync (RFC 6578) when the provider supports it and falls back to
  collection tags and listings. Tasks on the provider are skipped and never
  changed. An expired sync token triggers a full refresh that matches events
  by UID, so event IDs stay the same. A calendar that suddenly reports no
  events keeps its local copy until you confirm. New calendars on the
  provider show up to follow. A calendar the provider no longer lists keeps
  its cached events until you remove it. Renaming or recoloring a synced
  calendar in Outpost stays an Outpost preference. When the provider rejects
  the saved credentials, sync stops and asks you to reauthorize. Safe
  Disconnect counts the affected events and can keep them as local Calendars.
- Accounts poll about every 3 minutes while you have Outpost open and every 20
  minutes otherwise. Admins can change both in Instance sync settings. Admins
  can also add provider OAuth applications (Fastmail or another CalDAV
  server). Their client secrets are sealed under the Instance key, and each
  User's provider passwords and tokens under that User's key. Credentials are
  only sent to the provider's own origin. For iCloud this includes its
  numbered `pNN-caldav.icloud.com` servers.
- New endpoints: `POST /api/v1/sync/connections/caldav/discover` and
  `/caldav`, `POST /api/v1/sync/connections/{id}/reauthorize`,
  `/api/v1/sync/collections/{id}/follow`, `/unfollow` and `/allow-empty`,
  `/api/v1/sync/oauth-applications`, `/api/v1/sync/oauth/authorizations`, and
  Admin `/api/v1/admin/sync/oauth-applications`. Sync Connection resources
  add `provider`, `auth_kind`, `account_label`, and `collections`. Instance
  sync settings add optional `active_poll_minutes` and `idle_poll_minutes`.
- Connect a Google account in **Settings → Sync & DAV** once an Admin has
  added a Google OAuth application (the form fills in Google's sign-in
  addresses and scopes). Sign in with Google, pick the calendars to follow,
  and they arrive with their Google names and colors. Outpost syncs them
  through the Google Calendar API. Recurring events keep their series rules, moved and
  cancelled occurrences, reminders, organizer, guests and their replies, and
  the Meet link. Google accounts share CalDAV's polling, Sync now, empty
  calendar guard, follow and unfollow, reauthorization, and Safe Disconnect.
  When Google expires its sync token, Outpost lists the calendar again and
  keeps event IDs. New endpoints: `POST /api/v1/sync/connections/google/discover`
  and `/google`. OAuth applications accept `provider: google`, where
  `server_url` optionally replaces the Calendar API address.
- Admins can turn on instant updates from Google Calendar under **Settings →
  Sync & DAV**. It is off by default and needs an HTTPS `OUTPOST_PUBLIC_URL`
  on a public host name; the setting says why when it can't be turned on.
  Google then tells Outpost when a followed Calendar changes, and Outpost runs
  its usual incremental sync within seconds. Polling continues, so a refused,
  expired, or lost notification only delays an update until the next check.
  Outpost renews each notification channel a day before it expires and stops
  it on disconnect or when the setting is turned off. Notifications must match
  a channel Outpost opened (its ID, token, and resource); anything else gets
  `404`, and repeated misses from one address get `429`. Contacts and CalDAV
  accounts keep polling. Instance sync settings add `google_webhooks`, plus read-only
  `google_webhooks_available`, `google_webhooks_unavailable_reason`, and
  `google_webhook_url`. Google Sync Connections add `webhooks` (`off`,
  `pending`, `active`, or `failed`) and `webhooks_detail`. Google posts to
  `POST /api/v1/sync/google/notifications`.
- CalDAV accounts can follow their Address Books too. The setup lists
  Calendars and Address Books, and Contacts arrive through the same
  incremental sync, empty guard, Stop following and Safe Disconnect.
- Calendars and Address Books on a CalDAV/CardDAV account sync both ways.
  Edits, new items, deletions, imports and series splits made in Outpost go
  back to the provider. Each change is queued with the edit and sent as a
  conditional write before the next pull, so a restart or an outage doesn't
  lose it. Busy or unreachable providers are retried with backoff, from 30
  seconds up to an hour. Cards and groups are written in the Address Book's
  own vCard version and group style. Existing writable mirrors turn two-way
  on upgrade.
- Google Calendars sync both ways for accounts that granted Calendar write
  access: new events, edits, deletions and replies to invitations. Writable
  Google accounts can create a Google Calendar. Accounts that signed in with
  read-only access stay read-only until reauthorized, and Settings says how.
  The API answers an invitation with
  `POST /api/v1/calendar/events/{id}/response`.
- Each provider account, and each Calendar or Address Book on it, has a
  read-only switch that stops Outpost from changing it:
  `POST /api/v1/sync/connections/{id}/read-only` and
  `POST /api/v1/sync/collections/{id}/read-only`.
- When an item changed both in Outpost and on the provider, Outpost keeps the
  provider's copy live and saves the local edit as a Sync Conflict. The live
  conflict count opens a drawer with the changed fields side by side and the
  raw versions. Pick Keep remote, Overwrite remote with my edit, Duplicate as
  a separate item, or Keep remote for all. Each account can instead let the
  remote or local copy win. The API is `/api/v1/sync/conflicts/{id}` with
  `keep-remote`, `overwrite`, `duplicate` and `duplicate-contact`,
  `GET /api/v1/sync/connections/{id}/conflicts`,
  `POST /api/v1/sync/connections/{id}/conflicts/keep-remote`, and
  `POST /api/v1/sync/connections/{id}/conflict-policy` with `review`,
  `remote_wins` or `local_wins`.
- Followed provider Calendars and Address Books stay hidden from native
  CalDAV and CardDAV apps until the User shows them in Settings or the
  sidebar. Hidden ones leave discovery and refuse direct requests. Shown ones
  keep their read-only rules, and native writes go to the provider through
  the same queue. The API is
  `POST /api/v1/sync/collections/{id}/dav-exposure` and
  `POST /api/v1/address-books/{id}/dav-exposure`, and Address Books add
  `dav_exposed`. Local Calendars and Address Books stay visible.
- Google accounts can also follow their contacts as a "Google Contacts"
  Address Book. Outpost reads them through the People API, keeps names,
  emails, phones, addresses, organizations, birthdays, notes and Google group
  membership, and turns Google's own groups into Contact Groups. Edits, new
  Contacts, deletions, moves, merges and imports go back to Google. An update
  replaces only the fields that changed, and only if Google still has the
  copy Outpost last read: fields Outpost does not show stay on Google, and a
  contact changed on Google in the meantime becomes a Sync Conflict. Google
  keeps only the fields it has, so after a change the Contact shows Google's
  copy. Contact Groups go back to Google too: new groups, renames, members
  added or removed, and deleted groups, from the app, imports or CardDAV.
  Deleting a group keeps its contacts, and a rename crossing one made on
  Google becomes a Sync Conflict. Photos in Google Contacts can't be changed
  from Outpost yet: a change, import, move or CardDAV write that adds one is
  refused with `403 contact_photo_read_only`. The Google sign-in option asks
  for `contacts` by default, alongside full Calendar access, and the upgrade
  switches options that asked for `contacts.readonly`. Admins add the scope to an existing Google OAuth
  application, then Users who connected before, or with read-only access,
  choose **Reauthorize** on the account. Sync Connection resources and Google
  discovery add `contacts_access`, `POST /api/v1/sync/connections/google`
  accepts `address_books`, and Address Books add `photos_writable`.

- Create local Address Books in Contacts, sort and browse their Contacts, and
  edit contact details in the Workspace. The REST API supports retry-safe
  creation and conditional edits and deletion.
- Inspect the stored vCard from a Contact or open its email addresses in the
  system mail app. Contacts support nickname-only cards and labeled important
  dates. The authenticated API serves the canonical card at
  `GET /api/v1/contacts/{id}/vcard`.
- Upload and crop a JPEG or PNG Contact photo, then see it in the list and
  details. Contact edits can replace or remove the photo while preserving
  other vCard fields. The authenticated API serves embedded photos at
  `GET /api/v1/contacts/{id}/photo`.

- Calendar's read-only Birthdays toggle shows annual all-day birthdays from
  Contacts across the Workspace. It starts visible for new and existing users.
  February 29 entries appear in leap years.
  Open an entry to jump to its Contact. The local-only
  `GET /api/v1/calendar/birthdays` endpoint serves occurrences by civil date
  range. The `calendar_birthdays_hidden` preference saves visibility.

- Settings → Security → App Passwords provides a copyable CalDAV server URL
  and username. `GET /api/v1/me/dav` returns those details to authenticated
  clients. CalDAV discovery starts at `/.well-known/caldav`. Native clients use
  App Passwords or OAuth tokens with the `dav` scope. Event resources share
  Agenda data and preserve the original iCalendar bytes. Supply `If-Match`
  when replacing or deleting an event and `If-None-Match: *` for create-only
  retries. CalDAV clients can query a range of event occurrences, fetch
  multiple events, and sync changes and deletions incrementally. Collection
  renames, Apple calendar colors, and order changes keep the same CalDAV URL
  and appear in Calendar. Recreating a collection invalidates old sync tokens.
- Apple Contacts, DAVx⁵, Thunderbird and other CardDAV clients can sync local
  Address Books. Discovery starts at `/.well-known/carddav` and uses the same
  server URL, username and App Password as CalDAV. Each Address Book has a
  stable URL at `/dav/<handle>/contacts/<slug>/`, listed in
  **Settings → Sync & DAV**. Clients read and write Contact cards and Contact
  Group cards, both Apple `X-ADDRESSBOOKSERVER-MEMBER` and vCard 4.0
  `KIND:group` style, as the exact vCard bytes they sent. Browser edits keep
  custom labels and unknown fields, and DAV changes appear in Contacts right
  away. Clients can search with `addressbook-query`, fetch several cards at
  once, and sync changes and deletions incrementally. `GET /api/v1/me/dav`
  adds `calendar_home_url` and `contacts_home_url`. A bulk move now returns
  `409 duplicate_contact_name` when the destination already holds a card at
  the same DAV URL. The OPTIONS `DAV` header now lists `addressbook`.
- Events and Contacts synced from a CalDAV or CardDAV account keep their
  CRLF line endings when the server, such as Radicale, sends them unescaped
  in its XML reply. Before, Outpost stored them with bare line feeds.
- `make test-interop` and the `DAV interop` workflow test Outpost's
  sync client against a pinned Radicale server, and Outpost's DAV server
  against vdirsyncer. Add the `interop` label to a pull request to run them
  on it. `docs/release-checklist.md` lists the checks to run by hand in Apple
  Calendar and Contacts, DAVx⁵ and Thunderbird before a release.

- Create, rename, and delete Contact Groups within an Address Book. Filter by
  Group, assign selected Contacts in bulk, or change membership from a Contact
  card. Group membership lives in a separate vCard and imported categories
  appear as labels. The authenticated API exposes Groups at
  `/api/v1/address-books/{id}/groups` and `/api/v1/contact-groups/{id}`.
  Use `group_id` to filter an Address Book’s Contacts.

- Select duplicate Contacts in one Address Book, choose which card to keep,
  and confirm the merge. The survivor keeps its name and UID and inherits
  distinct details and Group memberships. When other single-value fields
  conflict, the survivor keeps its value. Alternate birthdays and anniversaries
  are retained as labeled dates. The API accepts the survivor ID,
  confirmation, and each Contact's ETag at
  `POST /api/v1/address-books/{id}/contacts/merge`.

- Move selected Contacts to another writable Address Book or delete them after
  confirmation. The bulk endpoint at
  `POST /api/v1/address-books/{id}/contacts/bulk` takes each Contact's
  listed ETag as `if_match` and applies the batch atomically. Moves keep
  Contact IDs and canonical vCards, remove source Group memberships, and
  report the destination as the new parent in the Workspace change log. A
  destination Group that already references a moved Contact's UID gains that
  Contact as a member. A rejection for an individual Contact includes its ID.

- Import vCard 3.0 and 4.0 files into Contacts. Preview UID collisions and
  malformed entries, choose or create an Address Book, then skip, update, or
  duplicate existing cards. Import reports reading, saving, and completion.
  A new Address Book and its imported cards are saved together. Cards retain
  custom fields, embedded photos, and separate group cards. Download an
  Address Book, Contact Group with its members, selected Contacts, or a single
  Contact.
- Use `POST /api/v1/contacts/import/preview` and
  `POST /api/v1/contacts/import` to preview and queue an import. The latter
  returns a job URL. Use `GET .../{id}/export` on Address Books, Contact
  Groups, and Contacts, or `POST /api/v1/contacts/export` with
  `contact_ids` for selections. All exports return a `text/vcard` attachment.

- Search Contacts by name, details, notes, or Group, with optional Address
  Book and Group filters. The Command Palette includes Contacts results and
  supports the `contacts:` selector. The authenticated Contacts search API is
  available at `GET /api/v1/contacts/search`.
- Search Calendar events by summary, location, attendee, or description from
  the Agenda (`/` or Search events), with optional Calendar and date filters.
  A date filter matches the occurrences that actually fall in the range, and a
  repeating series appears once alongside occurrences with changed details.
  Results open the matching occurrence, or a series' next occurrence, and
  Escape returns to the view you were in. The
  Command Palette includes Calendar results and supports the `calendar:`
  selector. The API is `GET /api/v1/calendar/search`, and
  `GET /api/v1/calendar/events/{id}/occurrence` reads one occurrence by its
  `recurrence_id` and day. Existing events are indexed during the upgrade.

- The full event editor suggests Contacts as you add attendees. Search by name
  or address, pick a suggestion with the keyboard, or type any email address.
  Contacts search hits include `emails`, and `has_email=true` limits results
  to Contacts with an email address.

### Upgrading from v0.1.0-alpha

- Stop v0.1.0-alpha and back up the data directory, Master Key and storage
  root. Start v0.2.0-alpha on the same data. On first start it saves the old
  database as `backups/pre-migration/outpost-pre-migration-v19-*.db`, then
  migrates. Accounts, credentials, App Passwords, Drive, Notes and Share
  Links carry over. Calendar and Contacts start empty.
- To go back, restore all three v0.1.0-alpha backups. The automatic
  snapshot holds only the database: to use it, keep the Master Key and
  storage in place, delete `outpost.db`, `outpost.db-wal` and
  `outpost.db-shm`, and copy the snapshot to `<data.dir>/outpost.db`.
  Calendars, Contacts and Sync Connections made after the upgrade are lost.
- See [Upgrading from v0.1.0-alpha](docs/releases/v0.2.0-alpha.md#upgrading-from-v010-alpha)
  for what changes for Notes, Share Link passwords, S3 assignments and
  provider accounts.

### API changes since v0.1.0-alpha

- `PUT`, `PATCH` and `DELETE /api/v1/notes/folders/{id}` are removed.
  `GET /api/v1/notes/folders` returns the Workspace Notes folder, whether it
  is available, and any `former_folders` outside it.
- `PATCH /api/v1/shares/{id}` returns `409 share_expired` for an expired
  Share Link (see above).
- Renaming, moving, trashing or deleting the Workspace `Notes/` folder
  through the Drive API returns `409 protected_notes`. A bulk request that
  includes it changes nothing.
- `GET /api/v1/drive/downloads` returns `422 workspace_root_export` for the
  Workspace root or a selection of every top-level item. Download a folder
  or a smaller selection instead.
- Existing responses gain required fields: `calendar` and `contacts` in
  `GET /api/v1/search`; `drive.can_delete`, `features.calendar`,
  `features.calendar_subscriptions` and `features.contacts` in
  `GET /api/v1/me/capabilities`; the Calendar preferences in
  `/api/v1/me/preferences`; S3 `write`, `delete`, `verified_write` and
  `verified_delete` in Admin Workspace storage; and `download_available` in
  the Master Key backup notice. Regenerate clients that decode strictly.
- Everything else is new endpoints, optional fields and new error codes on
  new behavior. The
  [OpenAPI contract](api/openapi.json) and
  [generated TypeScript types](web/src/api/schema.d.ts) describe this
  release. The additive-only API policy starts at Outpost 1.0.

### Development

- A spec's tickets are built on a shared spec branch and land as one PR.
  Opening the PR runs the required checks on GitHub-hosted runners, and
  auto-merge lands it when they pass. A critic model from another provider
  reviews each ticket once (ADR-0024). The landing queue, the self-hosted
  runners and the nightly stress run are gone.
- A migration takes the next free number when its branch is updated.
  `scripts/renumber-migrations origin/master` renames a colliding migration,
  and CI fails a branch with a duplicate or skipped number (ADR-0025).
- `scripts/test-docker.sh` also checks Calendar, Contacts, search and native
  DAV in the packaged image, and that an event survives container
  replacement. `OUTPOST_IMAGE=<tag>` runs it on an image that is already
  built, such as a loaded release candidate. Its PDF search step makes its
  own folder instead of expecting the `Files` folder that new Workspaces no
  longer get.
- `scripts/test-release-upgrade.py` upgrades data written by the shipped
  v0.1.0-alpha binary with a candidate binary, then rolls back with the
  automatic snapshot and upgrades again.
- The `scripts/check-new-tests.sh` self-tests pass on macOS. They used GNU
  `sed -i` and `\t`, which BSD sed rejects.

## v0.1.0-alpha

The first Outpost dogfood release includes the Phase 0 account and Instance
foundation and adds Drive, Notes, previews, read-only Share Links, and search.

### Instance and storage

- Set up the first Admin in the embedded web app. Manage Users, invites,
  password resets, sessions, TOTP, App Passwords, and OIDC sign-in.
- Use local disk or an S3-compatible bucket as the default Storage Backend.
  Admins can attach an existing directory or dedicated bucket prefix to a
  Workspace. Outpost rejects overlapping roots and encrypts S3 credentials
  saved through Admin.
- Drive and Notes use the same plain files. New Workspaces include Files,
  Photos, Music, Videos, and Notes. Outpost watches local changes, polls S3,
  checks live versions when opening files, and preserves IDs across recognized
  moves. Rescan and storage status are available in Drive.
- Storage scan warnings identify the Workspace and report fixed error
  categories or S3 HTTP status codes.
- Run the embedded UI and API from a standalone Linux x86-64 binary or load
  the Linux x86-64 Docker image. Docker bundles FFmpeg, libvips with HEIC
  decoding, and Poppler. A standalone installation can add those tools
  to enable the same enhanced previews and PDF text extraction.

### Drive and previews

- Browse All Files, Recent, Starred, Shared, Trash, and the folder tree. Use
  saved List or Grid layouts, per-item details, a hidden-files toggle, and
  storage usage with optional warning thresholds.
- Upload files and folder trees, resume interrupted large uploads with tus,
  and resolve collisions with Keep both, Replace, or Skip. An intentional
  replacement retains the item ID and Share Links. Activity & Uploads shows
  transfers and durable S3 operations.
- Organize files with drag-and-drop or the keyboard. Stream folders and
  selections as ZIPs. Restore trashed items without overwriting newer files.
  Trashing an item revokes its Share Links.
- Preview images, PDF, text, source code, CSV/TSV, browser-playable audio and
  video, and Markdown. The preview pipeline supports oriented, metadata-stripped
  thumbnails, larger display previews for eligible images, PDF covers,
  video posters, and HTTP byte ranges. Originals remain downloadable when a
  renderer is unavailable or a file exceeds its limits.

### Notes

- Register, reorder, or remove non-overlapping Note Folders. Edit Obsidian
  Markdown in Styled or Raw mode, with properties, tags, outline, attachments,
  wikilinks, backlinks, templates, and Daily Notes. Removing a Note Folder
  registration keeps its files in Drive.
- Track external changes and preserve untouched Markdown bytes. Outpost can
  rewrite incoming links on moves and renames using the current link index.
  It skips indexed references if their source changes before a rewrite.
  Stale saves pause autosave and offer recovery options. Temporary drafts
  cover brief disconnections.
- On S3, opening an externally edited Note can show its new content before
  its links have been reindexed. A rename in this window can omit those links
  from both the rewrite and its summary. Use **Rescan** and wait for the links
  to appear under **Outgoing links** before renaming their target.

### Share Links and search

- Share individual files, Notes, and folders through read-only links with
  optional passwords and expiry. A folder recipient can browse, preview,
  or download within the shared subtree. Owners can revoke links, and
  Admins can enforce an Instance-wide policy.
- Search Drive and Notes from their own views or the Command Palette. Drive
  finds filenames, paths, and indexed text, including embedded PDF text when
  Poppler is available. Notes search registered notes and tags. Results are
  scoped to the current Workspace.

### Upgrading from Phase 0

- Stop Phase 0 and back up the data directory, Master Key, and original
  storage root before changing the binary or image. On first start, Phase 1
  saves the pre-migration SQLite snapshot in `backups/pre-migration/` and
  applies the migrations. Drive then indexes existing files in their original
  Workspace directories. See
  [Local Drive storage](README.md#local-drive-storage).
- To return to Phase 0, stop Phase 1 and move the upgraded data directory
  aside. Restore the stopped Phase 0 data-directory backup, its Master Key,
  and the pre-upgrade storage root before starting the Phase 0 binary.
  Preserve any Phase 1 file changes separately before restoring storage.
- If restoring the automatic `outpost-pre-migration-v5-*.db` snapshot, put
  it at `<data.dir>/outpost.db` with no Phase 1 `outpost.db-wal` or
  `outpost.db-shm` beside it. Restore the corresponding Master Key and
  pre-upgrade storage separately. Keeping the Phase 1 `.outpost-storage-id`
  marker with a Phase 0 database can block the next upgrade.

### API changes since Phase 0

- Added Workspace-scoped resource APIs for Drive, tus uploads, Notes, Share
  Links, search, and Drive storage administration. Discover backend, write
  support, preview tool availability, and upload and Share Link limits
  through `GET /api/v1/me/capabilities`. `/api/v1/me/preferences` adds
  Drive layout and hidden-file settings and Notes preferences.
- `GET /api/v1/events` can emit a Workspace-scoped `preview.ready` event.
  Regenerate clients that exhaustively decode the SSE event union. The
  existing `pillars` query filter continues to apply to `item.changed`.
- Note writes and conditional replacements use strong ETags. Clients should
  send `If-Match` on overwrites, handle `428` for a missing required
  precondition and `412` for a stale version, and distinguish `409` for a
  filename or other semantic conflict.
- The [OpenAPI contract](api/openapi.json) and
  [generated TypeScript types](web/src/api/schema.d.ts) describe this release.
  The additive-only API policy starts at Outpost 1.0.

See the [Phase 1 release verification](docs/releases/v0.1.0-alpha.md) for
the upgrade and packaging checks.
