# Account API and Admin recovery

Generate the full OpenAPI contract with `outpost openapi dump`. Web session mutations require the same-origin CSRF headers used by the existing session API. Sensitive mutations also require a session verified within the last 15 minutes by a fresh sign-in, password step-up at `POST /api/v1/auth/step-up` or the OIDC step-up flow below.

| Route | Behavior |
| --- | --- |
| `GET /api/v1/meta` | Unauthenticated Instance metadata: version, initialization status, enabled `login_modes`, `registration_mode`, `oidc` and `oauth` discovery URLs, `insecure_http_warning`, and `forgot_password_enabled` (`true` automatically when initialized, built-in login is active, and outbound SMTP is configured). |
| `GET /api/v1/me/capabilities` | Discover Workspace limits and available features. Use `features.previews` to discover Drive preview support on local or S3-backed storage. |
| `GET/PATCH /api/v1/me/preferences` | Read preferences and their ETag or patch appearance and notification fields (including Workspace-wide `badge_mode`: `dot` default, `count`, or `off`). PATCH accepts an optional `If-Match`. |
| `PUT /api/v1/me/preferences/shortcuts` | Replace the complete `shortcuts` action-to-binding map. An empty object restores defaults. Use the preferences ETag as `If-Match`. Missing and stale preconditions return 428 and 412, respectively. Successful writes emit a `settings` Workspace change. |
| `GET/POST /api/v1/me/app-passwords` | Page through credentials or generate a DAV App Password. Creation requires step-up and returns the secret with the label and `read_write` (default) or `read_only` access. |
| `PATCH/DELETE /api/v1/me/app-passwords/{id}` | Rename or revoke a User's own App Password. The DAV verifier accepts username or email and records successful use. |
| `GET/PUT/DELETE /api/v1/me/photo` | Read, set or remove the signed-in User's own profile photo. `PUT` takes the photo bytes as the request body with `Content-Type: image/jpeg` or `image/png`: a square of at most 512 pixels per side and 1 MiB, stored as sent. It returns the profile, whose `photo_etag` is present only while a photo is set and changes with every new photo. `GET` answers with `ETag` and `Cache-Control: private, no-cache`, 304 for a matching `If-None-Match` and 404 when no photo is set. A bad photo returns 422 `invalid_profile_photo`, a larger body 413. Admin user responses never carry the photo, its tag or a URL to it. |
| `GET/POST /api/v1/admin/users` | Page through Users (optionally with `search`) or create a User and Workspace directly (requires step-up). `POST` accepts an optional `storage` override (`default`, `local` with `local_root`, or `s3` with bucket/prefix/credentials and `write`/`delete` permissions); local directories and live S3 permissions are verified outside the write transaction (`409 workspace_storage_overlap`, `422 validation_failed`, `502 storage_connection_failed`, `503`). |
| `PATCH/DELETE /api/v1/admin/users/{id}` | Change the Admin role or suspension status, or delete the User, Workspace metadata, wrapped DEK, and any invite storage assignments for that email. Audit history follows the Instance retention policy. At least one active Admin is required. Suspension revokes web sessions, OAuth token families and App Passwords and disconnects open event streams. |
| `GET/POST /api/v1/admin/invites` | Page through invites (including non-secret `storage` metadata) or issue a 72-hour link for an email address. `POST` accepts optional `send_email` (defaults to `true` when outbound SMTP is configured) and optional `storage` (`default`, `local`, or `s3`), returning `url`, `storage`, and `email_delivery` (`{"status": "queued" \| "skipped" \| "not_configured"}`). Plain default-storage invites need no step-up; assigning `local` or `s3` storage requires recent web-session step-up (including on `Idempotency-Key` replays), verifies storage outside the transaction, and encrypts S3 credentials under the Instance DEK until redemption. `DELETE /api/v1/admin/invites/{id}` revokes a pending invite and deletes its `invite_storage_assignments` row. |
| `POST /api/v1/admin/invites/{id}/renew` | Renew a `pending` or `expired` invite (revoking a pending invite, issuing a fresh 72-hour link, and carrying over any custom storage assignment). Accepts optional `send_email` and `Idempotency-Key`, returning `201 Created` with `url`, `storage`, and `email_delivery`. Requires recent step-up only when the invite carries custom `local` or `s3` storage (failing closed on missing-row replays). Re-verifies storage on expired invites (and pending invites within 1 minute of expiry). Returns `409 invite_not_renewable` if used, revoked, or superseded by another pending invite, and `409 invite_storage_purged` if stored credentials were pruned or cleared by key recovery. |
| `POST /api/v1/admin/users/{id}/reset-links` | Issue a one-hour, single-use `password` or `totp` reset link (requires step-up). Accepts optional `send_email` (defaults to `true` when SMTP is configured) and returns `email_delivery`. Replaces only a prior Admin-issued (`source = 'admin'`) link of that kind, leaving any active self-service link intact. |
| `POST /api/v1/auth/register` | Redeem an `invite_token` with a new password and optional username/display name. The invite supplies the email. Registration by email without an invite requires open registration. If the invite carries pre-assigned `local` or `s3` storage, Outpost re-verifies it before consuming the invite; if storage is unreachable, invalid, or purged, returns `503 storage_unavailable` without consuming the invite. |
| `POST /api/v1/auth/password-reset/request` | Unauthenticated self-service password reset request (`{"email": "..."}`). Always returns `202 Accepted` with a uniform message regardless of whether the address matches an active password account. Returns `403 password_reset_disabled` when the Instance is uninitialized, in `oidc_only` mode, or outbound SMTP is not configured. Rate-limited per (IP, email) at 3/15m, per email at 5/15m, and per IP at 10/15m (`429` with `Retry-After`). Issues a 1-hour `source = 'self'` reset link (without overwriting an active `admin` link) and queues `auth.send_password_reset_email`. |
| `POST /api/v1/auth/reset/{kind}` | Redeem a `token` and, for a password reset, supply the new `password`. Rate-limited per IP at 10 attempts per 15-minute sliding window (`429` with `Retry-After`). Successful recovery revokes prior credentials and sessions. |
| `GET/PATCH /api/v1/admin/settings` | Read setting values and their source, lock and restart metadata. Editable settings include the Instance name, registration policy and web session and OAuth refresh durations. Environment and TOML overrides retain precedence. |
| `GET/POST /api/v1/admin/master-key/backup-notice` | Read the warning for the current auto-generated Master Key. `POST` to `/api/v1/admin/master-key/backup-notice/confirm` records backup confirmation and dismisses the warning. |

Creation of an App Password, invite creation (`POST /api/v1/admin/invites`), and invite renewal (`POST /api/v1/admin/invites/{id}/renew`) accept an optional `Idempotency-Key`. Supply a UUID. An authorized retry with the same key and exact request body replays the original success response for 24 hours; plain default-storage invites and App Passwords replay even after the step-up window expires, whereas custom-storage invite creation and renewal still require active step-up on replay (and invite creation seals the request hash at rest because the body can contain S3 credentials). Reusing the key with different body bytes returns 422. Retry replies that contain credentials are encrypted at rest. Paginated lists use `limit` and the previous page's `next_cursor`.

Links use the configured public URL and carry tokens in URL fragments (`#token=...`). An API client reads the fragment and sends the token in the JSON request body. Invites and Admin resets work without SMTP; when outbound SMTP is configured, Outpost queues encrypted background email jobs (`auth.send_invite_email`, `auth.send_password_reset_email`, `auth.send_totp_reset_email`). See [Outbound SMTP and email delivery](outbound-smtp.md) for delivery behavior, job retries, and payload wiping.

## Drive storage usage and thresholds

Drive shows a storage meter and a link to the breakdown in User Settings. Outpost totals indexed file bytes by top-level folder, with separate categories for files at the Workspace root and files in Trash. Files continue to count while in Trash. Missing files stop counting once reconciliation observes the deletion. Upload staging and preview caches are outside the Workspace index.

Admins can set the Instance default under **Admin → Storage** and edit per-User thresholds under **Admin → Users & invites** (open a User → **Storage usage**). Admin reports combine custom folders into **Other folders** and show standard categories and byte totals. Workspace owners see their own custom folder names. Drive and User Settings group hidden folder usage into **Other folders** until the owner enables **Show hidden files**. In-app notices appear at 85% and at 100%. Uploads continue when either notice is present.

| Route | Behavior |
| --- | --- |
| `GET /api/v1/me/storage/usage` | Read the authenticated Workspace's categories, effective threshold and current warning status. |
| `GET /api/v1/admin/storage/usage` | Read Instance-wide categories and counts of Workspaces in each warning state. |
| `GET/PATCH /api/v1/admin/users/{id}/storage/usage` | Read a User's aggregate usage or set `threshold_bytes`. Use `-1` to inherit the Instance default and `0` for unlimited. |
| `GET/PATCH /api/v1/admin/settings/storage/threshold` | Read or set the Instance default `threshold_bytes`. Zero means unlimited. |

Threshold changes require Admin step-up re-authentication and take effect live. For the Instance default, `OUTPOST_STORAGE_DEFAULT_THRESHOLD_BYTES` overrides `storage.default_threshold_bytes` in TOML, which overrides the saved default. For individual Workspaces, `OUTPOST_STORAGE_WORKSPACE_THRESHOLD_BYTES` takes a JSON object keyed by the immutable storage slug, and `[storage.workspace_threshold_bytes]` takes a TOML table with integer values. The environment overrides TOML per slug. Managed thresholds lock the corresponding Admin field. A per-User threshold overrides the Instance default.

## Drive PDF and media previews

The Drive lightbox opens PDFs with a locally bundled PDF.js worker. Audio and video use Chromium's native controls and codec support. Files that cannot play keep their metadata and original download action.

`GET /api/v1/drive/items/{id}/metadata` can report `pdf`, `audio`, and `video` preview handlers and an optional `audio` object with track tags and base64-encoded raster cover art. Tag reads are bounded and require no media tools. Cover art is limited to 512 KiB.

Use the metadata ETag as `If-Match` when reading PDF ranges through `GET /api/v1/drive/items/{id}/content`. Native media elements can use the equivalent `version` query parameter because they cannot set request headers. Outpost returns `412` for a stale version. Unpinned requests with a stale `If-Range` still receive the live file in full.

## Notes and Drive Markdown recovery

Use `GET /api/v1/notes/{id}` to load the latest source bytes and ETag. Send that ETag in `If-Match` on `PUT /api/v1/notes/{id}`. A stale save returns `412 version_conflict`. An explicit overwrite uses the ETag of the version the User approved, so a second edit can still return `412`.

`POST /api/v1/notes` creates a new file. Set `drive_destination: true` to recover Markdown in a visible Drive folder already scoped to the current Workspace. Omitting `parent_id` with that flag selects the Drive root. Use `auto_number: true` for a collision-safe copy, or omit it to recreate a specific name and receive `409 already_exists` if it is occupied. An `Idempotency-Key` allows a retry of the same creation.

Use `GET /api/v1/notes/scratchpad` and `PUT /api/v1/notes/scratchpad` (with `If-Match`) to read and save the Workspace's private on-disk Markdown Scratchpad (`<data.dir>/scratchpads/<workspace_id>.md`, mirrored in SQLite).

## Unified Workspace search

`GET /api/v1/search` uses a web session or OAuth Bearer token with
`workspace:read` to search Email, Calendar, Contacts, Tasks, Drive and Notes in
the caller's Workspace. Pass the search in `q`. A leading `mail:`, `calendar:`,
`contacts:`, `tasks:`, `drive:` or `notes:` selects one app, regardless of
case. Each app uses its own query grammar for phrases, exclusions, and
filters (such as `ext:` in Drive, `tag:` in Notes and Tasks, or `due:` /
`priority:` in Tasks). An unprefixed query goes to all six apps, so an
operator one app does not recognize may match as text. If a parser rejects a
query, the request returns `422`.

The response has `mail`, `calendar`, `contacts`, `tasks`, `drive` and `notes`
arrays in each app's relevance order. `limit` caps each array at one to five
results and defaults to five. When both `drive` and `notes` would include the
same item ID, the Notes hit takes precedence. Blank queries and unselected
apps return empty arrays. For full paginated results, use each app's own
search route.

Excerpts contain plain text and half-open Unicode code point spans. Render
the text as text, including any literal HTML characters.

## Share Link protection and activity

Drive's **Shared** view, Share dialog, and Details inspector show current links and a read-only **Archive** of expired and revoked links. Blank labels follow the current item's name when available. Owners can set, replace, or remove password protection on current links without changing the URL.

| Route | Behavior |
| --- | --- |
| `GET /api/v1/shares` | Use `lifecycle=current` for unexpired, unrevoked links and `lifecycle=archived` for expired or revoked links. Omit `lifecycle` to retain the original `include_revoked` behavior. |
| `POST /api/v1/shares` | Accepts an optional `password` of at least eight characters and at most 1,024 bytes. Accepts an optional `Idempotency-Key`. |
| `PATCH /api/v1/shares/{id}` | Set `password` to replace protection, or set `clear_password` to remove it. Omit both to keep the current password. Expiry can be changed or cleared before the deadline, subject to the Instance maximum lifetime. |
| `POST /api/v1/public/shares/{token}/unlock` | Send the password and a same-origin `Origin` or `Sec-Fetch-Site` header. On success the server returns `204` and sets a path-scoped, HttpOnly cookie valid for 30 minutes. |

The v0.1.0-alpha API could revive an expired link by extending or clearing its deadline. An expired link now returns `409 share_expired` on edit. Create a new Share Link to share the item again.

Live protected links return `401 share_locked` for metadata and downloads until unlocked. Unavailable links return `404 share_unavailable`. Changing the password, suspending the owner, pausing sharing across the Instance, or restarting Outpost invalidates previous unlock cookies. Protected HTML unfurls always use generic metadata.

Activity counts successful public metadata requests as views and successful full or partial GET file downloads and completed ZIP downloads as downloads. Page unfurls, HEAD requests, and rejected requests do not count. Outpost batches counts and the most recent counted request timestamp every five seconds, and flushes pending activity on graceful shutdown. The counters contain no visitor identities or IP addresses.

In v0.1.0-alpha, `GET /api/v1/public/shares/{token}` can return `kind: "folder"` as well as `kind: "file"`. A folder has an archive download URL and a zero `size_bytes` field.

Folder Share Links expose `GET /api/v1/public/shares/{token}/entries` with an optional share-relative `path`, Unicode case-insensitive filename `filter`, and pagination. The existing `metadata`, `content`, `thumbnail`, and `download` routes accept a share-relative file `path` for folder links. `GET .../archive` streams the shared root or the subfolder selected by `path` using the Drive ZIP entry and byte limits. Add `check=true` to validate the archive without streaming it. Hidden files and tool directories are excluded. Shared Markdown can resolve relative links and image embeds inside the shared folder. `GET .../reference` resolves bare wikilinks, preferring the Note’s directory and then a unique matching filename in the shared subtree. Individual Markdown Share Links expose only the shared file.

## External OpenID Connect

Register `<PUBLIC_URL>/api/v1/auth/oidc/callback` with the provider. Admins read and update provider configuration at `GET/PATCH /api/v1/admin/settings/oidc`. Updates require step-up. Set the exact HTTPS `issuer`, the `client_id` and, for a confidential client, its `client_secret`. Outpost encrypts the secret under the Instance DEK before writing it to SQLite. An empty secret clears it and an omitted secret preserves it. When changing the issuer or client ID, explicitly replace or clear any existing secret.

`login_mode` accepts `built_in` (default), `hybrid` or `oidc_only`. Nobody sees the provider on the sign-in page until an Admin's test sign-in passes. `POST /api/v1/admin/settings/oidc/test` returns an `authorization_url` for that test as soon as an `issuer` and `client_id` are saved, whatever the mode. A passing test links the Admin's provider identity, clears `awaiting_test` in the settings view and, when the mode is `built_in`, switches it to `hybrid`. Starting the test needs recent verification unless the Admin is already linked to the configured issuer, and the provider is asked for a fresh sign-in so the Admin sees which account they use. A failed test returns to its `next` path with an `sso_error` reason: `denied` (outside the allowed groups, or outside the Admin groups while they are synced), `conflict`, `provider` or `failed`. A later Admin change to the issuer, client ID or client secret, or switching the mode on through `PATCH`, sets `awaiting_test` again and hides the provider until the next passing test. In `oidc_only` the provider stays available while untested, because passwords are off. Switching to OIDC-only using the Admin API requires a passing test since the provider last changed and an active Admin with a binding for the configured issuer. A provider whose issuer, client ID and client secret all come from TOML or the environment is not held back by `awaiting_test`, which only Admin changes set. Configuration can also come from TOML under `[auth.oidc]` or `OUTPOST_OIDC_*` environment variables. Set the mode with `auth.login_mode` or `OUTPOST_AUTH_LOGIN_MODE`. The Admin API reports config-managed fields by name.

- The public `GET /api/v1/meta` reports available login modes and the provider's display label and sign-in endpoint. Browser navigation to `/api/v1/auth/oidc/start?next=/notes` starts sign-in and resumes the local path on success.
- `GET /api/v1/me/oidc` lists the signed-in User's bindings. `POST /api/v1/me/oidc/link` returns `authorization_url` and sets a short-lived browser cookie. Navigate to the returned URL to confirm the provider identity. `DELETE /api/v1/me/oidc` unlinks the current provider. Pass `issuer` to remove an old binding explicitly. These mutations require step-up. The active binding must remain if it is the User's only enabled sign-in method.
- `POST /api/v1/auth/oidc/step-up` returns an `authorization_url` that asks the provider for fresh authentication. The callback must prove the same bound identity and recent authentication. The link, step-up and Admin test endpoints accept a same-origin `next` query parameter.
- Outpost looks up identities by the exact issuer and subject. `auto_link_email` and `jit_provisioning` are off by default. Either path requires `email_verified: true`, and JIT creates a new User only when the email is unused. Enable `auto_link_email` only with an identity provider whose email verification you trust: anyone the provider asserts as having a verified email matching an existing Outpost User can sign in to that account. `allowed_groups` requires at least one exact group match. Enable `sync_admin_groups` to grant or remove Admin based on `admin_groups`. Sync preserves the last active Admin.
- Logout revokes the local session by default. If `rp_initiated_logout` is enabled and the provider advertises an end-session endpoint, `POST /api/v1/auth/logout` redirects the browser to the provider with HTTP 303 after local revocation. Use a same-origin form POST to follow this redirect. Register `<PUBLIC_URL>/login` as the provider's post-logout redirect.

## Native clients and OAuth 2.0 PKCE

`GET /api/v1/meta` advertises the authorization, token and revocation URLs. Open the authorization URL in the system browser with `response_type=code`, the registered `client_id` and `redirect_uri`, a random client `state`, and an S256 `code_challenge`. The browser uses Outpost's normal sign-in methods and asks the User to approve the requested permissions. Approving `admin` requires a fresh step-up. The callback echoes `state` and returns a single-use code that expires after five minutes. The signed-out flow resumes through `/login?next=…`. The first-party registrations are:

| Client ID | Callback |
| --- | --- |
| `outpost-desktop` | `http://127.0.0.1:<port>/oauth/callback` where the app chooses its loopback listener port |
| `outpost-mobile` | `com.tumbleweedlabs.outpost:/oauth/callback` |

POST URL-encoded forms to the token endpoint. OAuth protocol failures use the standard OAuth JSON `error` field or a redirect with OAuth query parameters. The authenticated API uses Problem Details. An `authorization_code` grant requires `client_id`, `redirect_uri`, `code` and the original `code_verifier`. A `refresh_token` grant requires `client_id` and the current `refresh_token`. Neither grant uses a client secret. Requested refresh scopes may only narrow the grant.

Send the 15-minute opaque access token in `Authorization: Bearer <token>`. `workspace:read` is the default and covers read routes and `GET /api/v1/events`. `workspace:write` covers Workspace writes. `admin` requires the User to be an Admin, and sensitive actions still require browser step-up. `dav` is reserved for DAV routes. Request `offline_access` for a refresh token.

Refresh tokens rotate and expire after 30 days idle or 90 days total by default. Configure the defaults with `auth.refresh_idle_days` / `auth.refresh_max_days` or `OUTPOST_AUTH_REFRESH_IDLE_DAYS` / `OUTPOST_AUTH_REFRESH_MAX_DAYS`. A retry within 20 seconds returns the same replacement pair. Reuse after that window revokes the full family. POST `client_id` and `token` to the revocation endpoint or call `POST /api/v1/auth/logout` with the Bearer token to revoke its family. Explicit browser logout also revokes grants authorized by that session. The event stream sends `auth.expired` at access-token expiry and closes immediately on revocation.

## Offline Admin recovery

Use the same data directory and configuration as `outpost serve`. Stop the server before running recovery. The commands take an exclusive lock and fail immediately if the data directory is in use.

```sh
outpost admin enable-hybrid
outpost admin reset-password --user admin@example.com < /path/to/protected-password-file
outpost admin disable-totp --user admin@example.com
```

Pass `--config outpost.toml` to the relevant command when using a config file. `enable-hybrid` changes a SQLite-managed OIDC-only setting to hybrid. If the setting is managed by the environment or TOML, update that source to `hybrid`. Password reset and TOTP disablement target an active Admin and revoke existing credentials. Successful recovery writes an audit event with actor `cli`.

## Instance Master Key recovery

While the generated Master Key backup prompt is pending, an Admin can download `master.key` over HTTPS after verifying their identity for the download. Move the downloaded file to secure storage separate from database backups, then confirm the backup in Outpost. For HTTP and other unavailable downloads, use the file path shown in the prompt.

Outpost refuses to start if it cannot unwrap its stored data encryption keys (DEKs). Restore the original `master.key` or add the missing key to the configured key ring if you have a backup. That recovers the encrypted credentials.

If the key is permanently lost, stop Outpost and back up `outpost.db`. Make every surviving key available in the key ring. Replace a missing or damaged explicitly configured key source with a valid one, or remove its configuration to use the `master.key` fallback. Assign a fresh key ID to any manually configured replacement key. Move a damaged fallback file aside before using that fallback. Run the recovery command with the same data directory and configuration you will use for `outpost serve`.

```sh
outpost keys reset-unreadable --config outpost.toml --confirm
```

Omit `--config` if you do not use a config file. The command permanently discards the unreadable wrapped DEKs and the ciphertext they protect. It preserves readable DEKs, Users, password hashes, OIDC identity bindings, Workspaces, Drive, and Notes. On restart, Outpost creates replacement DEKs and generates a new `master.key` if the fallback file is absent.

- Users with a lost TOTP secret sign in with their existing password and re-enroll TOTP. The reset also clears pending enrollments and invalidates affected recovery codes and MFA challenges.
- Recovery revokes App Passwords and MCP Access Tokens whose signing key IDs are absent from the loaded ring. Reissue these credentials. App Passwords and MCP Access Tokens signed with surviving keys still work. A readable saved creation response can still replay the original success after its App Password has been revoked.
- If the reset removes the SQLite-stored OIDC client secret, supply it again through `OUTPOST_OIDC_CLIENT_SECRET` or `[auth.oidc].client_secret` before restarting an Instance that depends on it for sign-in. Admins with working sign-in can also re-enter it in the Admin UI. Use the offline Admin commands above if you need to regain built-in Admin access in OIDC-only mode.
- CalDAV and Google Sync Connections whose saved credentials became unreadable keep their mirrored Calendars and ask the User to reauthorize. The reset also removes provider OAuth client secrets sealed under a lost Instance key; Admins enter them again under **Admin → Connected accounts**.
- Web Push VAPID keys and browser push subscriptions sealed under a lost key are cleared; Outpost generates a new VAPID key pair on restart and Users can re-enable background desktop notifications in Settings.
- Stored outbound SMTP passwords sealed under a lost Instance key are cleared; unreadable queued, running, failed, or cancelled account email jobs (`auth.send_invite_email`, `auth.send_password_reset_email`, `auth.send_totp_reset_email`) are deleted; and pending S3 invites are revoked while all S3 `invite_storage_assignments` rows are deleted. Re-enter the SMTP password under **Admin → Email delivery** and issue fresh invites for any revoked S3 invites.
- An affected idempotent creation may have completed before recovery. An exact retry returns 409 `idempotency_response_unavailable` until the original key expires. Check the existing resource before submitting a new request.

The command reports counts and records a redacted audit event when it changes credentials.

## Instance Master Key rotation

Stop Outpost before rotating the Master Key. `outpost keys rotate` takes the exclusive data-directory lock and refuses to run while `outpost serve` or another offline command holds it. It re-wraps the Instance and per-User DEKs under the new Master Key in one SQLite transaction and writes a `cli.keys_rotate` audit entry with `cli` as the actor. Encrypted credentials under those DEKs are not re-encrypted.

```sh
outpost keys rotate [--config outpost.toml] [--new-key-file path | --new-key-stdin]
```

How to supply the new Master Key depends on the active Master Key mode (the new key must always use a fresh key ID):

- **Generated file (`<data_dir>/master.key`)**: run `outpost keys rotate` with no key flags to generate a fresh 256-bit key under the next `k<n>` key ID, or pass `--new-key-file` / `--new-key-stdin` with a fresh key ID (for example `k2:<base64>`). Outpost replaces `master.key` in three steps — staging the new and old keys together (`0600`), committing the database transaction, then trimming the old key — so an interrupted run leaves the old key (or the new key after commit) valid. Because the old key is removed from `master.key` immediately, App Passwords and MCP Access Tokens signed under retired key IDs are revoked and audited in the same transaction. Back up the updated `master.key` separately from database backups before starting Outpost.
- **Explicit key file (`OUTPOST_MASTER_KEY_FILE` or `security.master_key_file`)**: either place the new key first ahead of the old key in that file and run `outpost keys rotate`, or keep the current file and pass `--new-key-file`. (`--new-key-stdin` is not accepted outside generated-file mode so the new key is saved durably before the database commits.) Outpost does not modify external key files; update or swap the key file as printed by the command before starting Outpost.
- **Environment or config value (`OUTPOST_MASTER_KEY` or `security.master_key`)**: either set it to `<new_id>:<new>,<old_id>:<old>` (new key first) and run `outpost keys rotate`, or keep the current value and pass `--new-key-file`. Update the setting to keep only the new key before starting Outpost.

Existing DAV App Passwords and MCP Access Tokens are verified with dedicated HKDF subkeys derived from the Master Key ID that created them. Once the old Master Key is removed from the ring, those credentials stop working and affected Users must reissue them.


## Drive media preview API

`GET /api/v1/drive/items/{id}/thumbnail` returns a raster up to 400 pixels,
including optional PDF covers and video posters.
`GET /api/v1/drive/items/{id}/preview` returns a WebP up to 1920 pixels for
eligible oversized native images and supported non-browser photos. Both can
return `202 Accepted` with `Retry-After`, or `503` with `Retry-After` when the
queue is full. The Workspace event stream emits `preview.ready` with the item
ID and the existing `thumb` discriminator. The new `display_preview` field is
true for 1920 px display previews. Either route can return `415` for an
unavailable representation or `413` when input exceeds its generation limits.

Both routes validate live access before returning a cached result. The
representation ETag supports ordinary HTTP conditional and range requests.
Pass the inspected source ETag as the optional `version` query parameter to
pin a request to that file version. A mismatched source version returns
`412 Precondition Failed`.

`GET /api/v1/drive/items/{id}/metadata` advertises eligibility through
`thumbnail_supported` and `display_preview_supported`. A video may include
`video` with width, height, duration, and codecs when the optional tool is
present. If `video_metadata_pending` is true, retry metadata after the
thumbnail's `preview.ready` event or poll. The original handler remains
available while a derivative is pending. `GET /api/v1/me/capabilities` lists
installed enhanced media tools under `drive.preview_tools`.

The scoped Share Link routes also serve these derivatives at
`GET /api/v1/public/shares/{token}/thumbnail` and
`GET /api/v1/public/shares/{token}/preview`. Supply the shared file's ETag
with `version` to pin a request. Recipients retry pending responses through
their Share Link. The routes check live access and any required unlock grant
before serving generated bytes or allowing a retry.

## S3 Drive jobs

S3 move, copy, rename, Trash, restore, and permanent deletion requests use
the existing Drive routes and return `202 Accepted`, a `job_id`, and a
`Location` pointing to `GET /api/v1/jobs/{id}`. Local storage retains the
synchronous responses. Query `GET /api/v1/drive/jobs` for the 25 latest
storage jobs, with active jobs first. Subscribe to `job.updated` through
the Workspace event stream and reload Drive listings when their change
signals arrive. `POST /api/v1/drive/jobs/{id}/retry` resumes a failed job
from its durable checkpoint on the same storage binding. A second storage
mutation returns `409 storage_job_conflict` while the Workspace has an
active storage job.

## Note attachments

`GET /api/v1/notes/{id}/attachment` resolves a link in the context of a Markdown
file. Send `target` with `syntax=relative` (the default) or `syntax=wiki`. Relative
paths start at the Markdown file's parent. Wiki paths prefer a unique match in
the Workspace Notes tree, then a unique match across the Workspace.

Send `item_id` instead of `target` to look up a file for insertion. The response
includes the Drive item and, when available, its shortest unambiguous
`wiki_target`. Both IDs are scoped to the authenticated Workspace. Use the
existing Drive endpoints for file bytes, downloads, and uploads.

`PATCH /api/v1/me/preferences` accepts `notes_attachment_syntax` (`wiki` or
`markdown`) and `notes_attachment_destination`. The destination's `location`
is `note_folder` by default, `same_folder`, or `custom`. Custom destinations
accept a visible `folder_id` in the Workspace. Omit it to use the root.
