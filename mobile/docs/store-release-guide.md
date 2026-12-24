# Mobile Store Release Guide

Maintainer guide for public App Store and Google Play listings, Apple App Review & Google Play review notes, App Privacy / Data Safety declarations, Apple managed entitlement rollouts, Google Play closed testing, and operating the `outpost-ops` HTTPS+IPv6 Showcase Review `Instance`.

For signing credentials, key rotation, and CI/local build commands, see [`release-signing-runbook.md`](release-signing-runbook.md). For physical-device QA before final submission, see [`wave5-real-device-checklist.md`](wave5-real-device-checklist.md). Domain terms follow [`GLOSSARY.md`](../../GLOSSARY.md).

---

## 1. Canonical Identifiers & Store URLs

Fixed app identities live in [`mobile/identity.manifest.json`](../identity.manifest.json) ([ADR-0035](../../docs/adr/0035-mobile-apps-use-react-native-with-expo.md)).

| Field | Value |
| --- | --- |
| **App Name** | Outpost |
| **Publisher Account Type** | Individual (`APPLE_TEAM_ID`: `89YC3TME7T`) |
| **Apple App Store ID** | `6850414235` |
| **Apple App Store URL** | `https://apps.apple.com/app/id6850414235` |
| **Google Play URL** | `https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost` |
| **iOS Main Bundle ID** | `com.tumbleweedlabs.outpost` |
| **iOS Extension Bundle IDs** | `com.tumbleweedlabs.outpost.notification-service` (`OutpostNotificationService`), `com.tumbleweedlabs.outpost.share` (`OutpostShareExtension`), `com.tumbleweedlabs.outpost.file-provider` (`OutpostFileProvider`) |
| **Android Application ID** | `com.tumbleweedlabs.outpost` |
| **Android Documents Authority** | `com.tumbleweedlabs.outpost.documents` (`OutpostDocumentsProvider`) |
| **Custom URI Scheme** | `com.tumbleweedlabs.outpost` (`open?path=...&instance=...`, `:/oauth/callback`) |
| **Privacy Policy URL** | `https://github.com/tumbleweedlabs/outpost/blob/main/docs/privacy-policy.md` |
| **Push Relay Terms URL** | `https://github.com/tumbleweedlabs/outpost/blob/main/docs/push-relay-terms.md` |
| **Support URL** | `https://github.com/tumbleweedlabs/outpost/discussions` |
| **Marketing / Source URL** | `https://github.com/tumbleweedlabs/outpost` |

---

## 2. Store Listing Metadata

### App Store Connect (iOS & iPadOS)

- **Name:** `Outpost`
- **Subtitle (≤30 chars):** `Self-hosted personal workspace`
- **Primary Category:** `Productivity`
- **Secondary Category:** `Utilities` (or `Business`)
- **Age Rating:** `4+` (no objectionable content; note unrestricted web access is `No` because Outpost is a client for the user's self-hosted Workspace, not a general web browser)
- **Export Compliance:** `ITSAppUsesNonExemptEncryption = false` — uses only standard Apple OS HTTPS/TLS and Keychain encryption (exempt under EAR Category 5 Part 2)
- **Promotional Text (≤170 chars):**
  > Connect to your self-hosted Outpost server for Email, Drive, Notes, Calendar, Contacts, and Tasks — with offline editing, Share Sheet capture, and native Files app access.
- **Keywords (≤100 chars):**
  > self-hosted,email,drive,notes,markdown,calendar,contacts,tasks,caldav,privacy,workspace
- **Description:**
  > Outpost is the native mobile client for your self-hosted Outpost Workspace, bringing Email, Drive, Notes, Calendar, Contacts, and Tasks together in one fast, private app for iPhone and iPad.
  >
  > - **Email:** Multi-account inbox with rich HTML reader, full formatting composer, signatures, snooze, Follow-up Reminders, Mail Views, VIPs, offline drafting, and Default Mail App (`mailto:`) support.
  > - **Drive & Native Files App:** Browse, preview, mark files Available Offline, upload in the background with resumable `tus` transfers, and open or edit Drive files right inside the Apple Files app.
  > - **Notes & Scratchpad:** Plain `.md` Markdown notes with Obsidian-compatible wikilinks, tags, frontmatter properties, backlinks, and a live-synced Scratchpad.
  > - **Calendar & Contacts:** Unified day/week/month/agenda calendars, RSVP invitations, `.ics` and `webcal://` imports, and full Address Books with `.vcf` import/export.
  > - **Tasks & Workbench:** Kanban Boards on iPad, grouped lists on iPhone, subtasks, recurrence, Waiting On blockers, and cross-App links.
  > - **System Integration & Privacy:** Share files, links, and text from any app into Drive, Mail, Scratchpad, Notes, or Tasks; opt in to Face ID / Touch ID App Lock; and stay in full control of your own self-hosted server with zero third-party analytics or ad SDKs.
  >
  > **Requires a self-hosted Outpost server (v1.0.4 or later; v1.0.5 or later for Files app editing and Share Sheet Scratchpad append).** Learn more at https://github.com/tumbleweedlabs/outpost.
- **Screenshots:** Capture from the Showcase Workspace (Maya Lin) in Light and Dark modes at App Store Connect's required dimensions:
  - iPhone `6.9"` (and `6.5"` fallback if needed): Email inbox, Calendar/Tasks, Notes editor, Drive + Files app, Share Sheet / Unified Search.
  - iPad `13"`: Dual-pane Email + docked `Workbench`, Kanban Tasks `Board`, Notes split view, Drive browser (all in Flat Architectural).

### Google Play Console (Android Phone & Tablet)

- **App Name:** `Outpost`
- **Short Description (≤80 chars):**
  > Self-hosted personal workspace: Email, Drive, Notes, Calendar, Contacts & Tasks.
- **Full Description:** Match the App Store description above, substituting Android platform terms (Android Files app / Storage Access Framework, Biometrics App Lock, Android phone & tablet layouts).
- **Category:** `Productivity`
- **Ads:** `No, my app does not contain ads`
- **Content Rating (IARC):** Complete questionnaire (`Everyone` / `PEGI 3`; note user-generated email/files come solely from the user's self-hosted server, not a public social network).
- **Target Audience:** `18 and over` (or `13+` general productivity audience; not designed for children).
- **Government / Financial / Health Apps:** `No` to all specialized declarations.
- **Feature Graphic:** `1024×500` PNG (Outpost watchtower brand mark + clean light/dark workspace showcase, no store badges).
- **Screenshots:** Phone (`16:9` / `9:16`), 7-inch Tablet, and 10-inch Tablet captures from the Showcase Workspace.
- **Restricted Permissions Policy:** Outpost declares **zero** blocked storage, media, contact, call, SMS, or location permissions (`READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`, `READ_MEDIA_AUDIO`, `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `MANAGE_EXTERNAL_STORAGE`, `RECORD_AUDIO`, `READ_CONTACTS`, `WRITE_CONTACTS`, `CALL_PHONE`, `READ_SMS`, `SEND_SMS`, `READ_CALL_LOG`, `REQUEST_INSTALL_PACKAGES`). Media/file picking uses Android Photo Picker and SAF, and `MANAGE_DOCUMENTS` is strictly the system permission protecting `OutpostDocumentsProvider` (`android:permission="android.permission.MANAGE_DOCUMENTS"`). For Google Play's Foreground Service declaration, Outpost declares only two justified foreground-service types: `FOREGROUND_SERVICE_DATA_SYNC` (fallback for user-initiated Drive `tus` uploads and `Available Offline` downloads below Android 14, alongside `RUN_USER_INITIATED_JOBS` on Android 14+) and `FOREGROUND_SERVICE_MEDIA_PLAYBACK` (lock-screen playback of Drive audio files). Verify no stale Internal/Closed test tracks retain any removed permissions before promoting to Production.

---

## 3. Managed Entitlements, Version Bump & Release Sequencing

### Apple Managed Entitlements

Apple managed entitlements are controlled by committed boolean flags in [`mobile/identity.manifest.json`](../identity.manifest.json) (where unset env honors the committed manifest value so `mobile-v*` tag pushes need zero manual workflow flags). Only `V4FM4KPRF5` (`com.apple.developer.mail-client`) gates the iOS `1.0.0` App Store release; Apple declined `28HV8QA45M` (`com.apple.developer.usernotifications.filtering`) as outside its E2EE-messaging scope, and standard zero-content Notification Service Extension (`OutpostNotificationService`) hydration works in full without any special entitlement ([ADR-0026](../../docs/adr/0026-push-notifications.md)):

| Apple Request ID | Entitlement | Target | Manifest Flag | Status Gate |
| --- | --- | --- | --- | --- |
| `V4FM4KPRF5` | `com.apple.developer.mail-client` | `com.tumbleweedlabs.outpost` | `iosMailClient` | Hold final App Store `1.0.0` submission until approved & flipped to `true` |
| `28HV8QA45M` | `com.apple.developer.usernotifications.filtering` | `com.tumbleweedlabs.outpost.notification-service` | `iosNotificationFiltering` | Declined by Apple / unused — stays `false` (not a `1.0.0` gate; standard zero-content NSE hydration requires no special entitlement) |

### Public Release Sequence

1. **Ops Prep (early, parallel with engineering):**
   - Configure Play Console Privacy Policy URL (`https://github.com/tumbleweedlabs/outpost/blob/main/docs/privacy-policy.md`), Data Safety form, and store listing assets.
   - Deploy and verify the `outpost-ops` HTTPS+IPv6 Showcase Review `Instance` (Section 6).
2. **Server Release (`v1.0.5`):**
   - Tag and ship Outpost server `v1.0.5` (exposing `drive_write_etag` and `scratchpad_append`).
   - Upgrade the Showcase Review `Instance` to `v1.0.5+` and verify both capabilities in `GET /api/v1/meta`.
3. **Post-Merge Public Release Prep PR (`1.0.0`):**
   - Once Apple approves `V4FM4KPRF5`, open a reviewed PR that:
     - Bumps `mobile/package.json` and `mobile/app.config.ts` to `1.0.0`.
     - Flips `iosMailClient` to `true` in `mobile/identity.manifest.json` (leaving `iosNotificationFiltering` at `false`).
     - Updates [`mobile/CHANGELOG.md`](../CHANGELOG.md) with protocol revision, oldest supported server (`v1.0.4`), and Wave 5 capability-gated features (`v1.0.5`).
4. **Cut `mobile-v1.0.0` & Physical-Device QA:**
   - Tag `mobile-v1.0.0`, approve the `mobile-release` GitHub Environment after all pre-signing gates (including Maestro E2E and `ADR-0037` compat) pass, and complete [`wave5-real-device-checklist.md`](wave5-real-device-checklist.md) on iPhone, iPad, Android phone, and Android tablet (including Android Release verification of `#1103`).
5. **Google Play Closed Testing (Personal Account Gate):**
   - Personal Google Play accounts created after November 13, 2023 require **at least 12 testers opted in continuously for at least 14 days** on a Closed Testing track before applying for Production access. Start this 14-day clock once the Wave 5 app is substantively complete and uploaded to Closed Testing; publish updates to the track as needed during the 14 days without resetting tester opt-ins.
6. **Final Public Submissions:**
   - Submit iOS `1.0.0` in App Store Connect with the Review Notes below once `V4FM4KPRF5` (`com.apple.developer.mail-client`) is active and verified on physical iPhone/iPad.
   - Apply for Google Play Production access and submit Android `1.0.0` once the 12-tester / 14-day closed test completes.

---

## 4. App Review Notes (Apple & Google Play)

### Apple App Store Connect — App Review Notes (Copy-Paste Template)

Paste into **App Store Connect → App Review Information → Notes** (and enter the Showcase Review `Instance` username/password in **Sign-In Information**, leaving Demo Account checked):

```text
ABOUT OUTPOST (GUIDELINE 2.1 — SELF-HOSTED CLIENT & LIVE REVIEW INSTANCE)
Outpost is a native client for self-hosted Outpost personal workspace servers
(Email, Drive, Notes, Calendar, Contacts, and Tasks). Because the app starts
by asking for the user's server URL, we maintain a dedicated, globally
reachable HTTPS + IPv6 Review Instance seeded with a complete sample Workspace
("Maya Lin") for App Review:

  Server URL: https://<review-instance-host>
  Email / Username: maya@linhome.example  (or username: maya)
  Password: <current review password from vault>

Notes for testing:
- No VPN, Tailscale, 2FA/TOTP, or SMS verification is required on this server.
- Outbound SMTP and external sync are disabled so test actions stay safely
  contained; the server resets nightly to a clean Showcase Workspace.
- After entering the Server URL and signing in, you can explore all six Apps
  (Email, Calendar, Contacts, Tasks, Drive, Notes), Unified Search, and
  User Settings.

OS INTEGRATIONS TO VERIFY:
1. Share Extension (OutpostShareExtension): From Photos or Safari, tap Share ->
   Outpost to upload a file to Drive, draft an email, or append text/links to
   Scratchpad, Notes, or Tasks.
2. Apple Files App (OutpostFileProvider): In Outpost -> User Settings ->
   Storage, enable "Drive in Files app", then open Apple's Files app -> Browse
   -> Outpost to browse, open, edit, create folders, rename, move, or delete
   Drive items.
3. App Lock: Opt in under User Settings -> Security -> App Lock to test Face ID
   / Touch ID / device passcode locking and the app-switcher privacy shield.
4. Default Mail App (com.apple.developer.mail-client): In iOS Settings -> Apps
   -> Default Apps -> Email (or Mail), select Outpost and tap any mailto: link
   to open Outpost's native Mail composer pre-filled.

Note on push notifications: OutpostNotificationService performs standard
zero-content Notification Service Extension hydration directly against the
user's self-hosted server and requires no special Apple entitlement.

GUIDELINE 4.8 (SIGN IN WITH APPLE EXEMPTION)
Outpost uses its own built-in account system hosted directly on each user's
self-hosted server and functions as a dedicated email and personal workspace
client (exempt under Guideline 4.8 items 1, 3, and 5). The app does NOT bundle
any consumer third-party social login SDKs (no Google Sign-In, Facebook, etc.).
Server administrators may optionally configure their own organizational OpenID
Connect (OIDC) provider (e.g., Authentik, Keycloak, Okta) on their server;
this Review Instance uses built-in email/password sign-in only.

GUIDELINES 2.5.4 / 2.5.5 / 2.5.6
- Background Modes: Only remote-notification (silent zero-content push wakeups,
  cross-device notification sweeps, and new-mail cache wakes), fetch
  (BGAppRefreshTask short daytime battery refreshes), processing
  (BGProcessingTask heavier overnight/charging backfill and queued-mail flush),
  and audio (lock-screen playback of Drive audio files) are declared. Resumable
  tus uploads and Available Offline downloads use background URLSession, which
  needs no UIBackgroundModes entry.
- IPv6: All requests use hostname HTTPS URLs via Apple URLSession; the Review
  Instance serves dual-stack IPv4 + IPv6 (AAAA).
- WebKit: HTML email viewing and first-party editors use WKWebView; OAuth uses
  ASWebAuthenticationSession.
```

### Google Play Console — App Access Instructions

Under **App content → App access → All or some functionality in my app is restricted**, add one reviewer credential entry:

- **Name:** `Showcase Review Instance (Maya Lin)`
- **Username / Email:** `maya@linhome.example`
- **Password:** `<current review password from vault>`
- **Other instructions:**
  > Launch Outpost, enter Server URL `https://<review-instance-host>`, tap Continue, and sign in with the email and password above (password-only, no 2FA, no VPN). All six Apps (Email, Calendar, Contacts, Tasks, Drive, Notes), Share Intent (`ACTION_SEND`), Android Files app (`DocumentsProvider` via User Settings → Storage → Drive in Files app), `mailto:` Default Mail App, `.ics`/`.vcf`/`webcal://` imports, and biometric App Lock are enabled for review.

---

## 5. Privacy Nutrition Labels & Google Play Data Safety Matrix

Outpost bundles **zero** third-party analytics, ads, or crash-reporting SDKs. All `Workspace` content goes exclusively to the User's own self-hosted `Instance` (not collected by the developer). The only infrastructure operated by the Outpost project is the optional, Admin-opt-in `Push Relay` (`https://push.outpost.tumbleweedlabs.com`).

### Apple App Store Connect — App Privacy Nutrition Label

| Data Type | Collected by Developer? | Purpose | Linked to User Identity? | Used for Tracking? | Rationale |
| --- | --- | --- | --- | --- | --- |
| **Device ID** (hashed APNs push token) | Yes *(only if `Admin` enrolls `Instance` in official `Push Relay`)* | App Functionality (zero-content push wake-up delivery) | **No** (stored as `SHA-256` hash + opaque `relay_instance_id`; zero `User` IDs, emails, or `Instance` URLs) | **No** | Disclosed conservatively for full transparency whenever an `Instance` opts into `https://push.outpost.tumbleweedlabs.com` ([`docs/privacy-policy.md`](../../docs/privacy-policy.md)). |
| **Contact Info** (Name, Email, Phone) | **No** | — | — | — | Sent only to the User's own self-hosted `Instance`. (Optional `Admin` contact email is entered in the server web Admin UI, not collected in the mobile app.) |
| **User Content** (Emails, Files, Notes, Photos, Calendar, Contacts, Tasks) | **No** | — | — | — | Transmitted solely between the app and the User's self-hosted `Instance`; never reaches Tumbleweed Labs. |
| **Identifiers** (User ID) | **No** | — | — | — | Never sent to Tumbleweed Labs or the `Push Relay`. |
| **Usage Data / Diagnostics / Crash Data / Location / Financial / Health / Browsing / Search History** | **No** | — | — | — | Zero analytics, telemetry, or third-party crash SDKs bundled. |

> **Note:** If you mark **Device ID → App Functionality → Not Linked to You → Not Used for Tracking**, Apple displays *"Data Not Linked to You: Identifiers (Device ID)"* cleanly on the product page, which accurately reflects optional `Push Relay` operation without misrepresenting self-hosted `Workspace` data as developer-collected.

### Google Play Console — Data Safety Matrix

| Play Data Safety Question | Answer | Notes |
| --- | --- | --- |
| **Does your app collect or share any of the required user data types?** | **Yes** *(optional `Push Relay` Device ID only)* | Conservative disclosure matching Apple's label; zero data is **shared** with third-party advertisers/brokers (`Shared = No` for every type; APNs/FCM act strictly as OS push transport). |
| **Is all of the user data collected by your app encrypted in transit?** | **Yes** | Strictly HTTPS/TLS (`http://` is refused by the app). |
| **Do you provide a way for users to request that their data is deleted?** | **Yes** | Signing out or removing the device in-app immediately wipes all on-device data and unregisters the hashed push token from the `Push Relay`; `Workspace` data is controlled on the user's self-hosted `Instance`. Link Deletion URL to `https://github.com/tumbleweedlabs/outpost/blob/main/docs/privacy-policy.md#5-data-deletion-and-your-controls`. |
| **Device or other IDs** | **Collected** (`App functionality`, **Optional** — off unless `Admin` enables mobile push, **Not shared**, **Ephemeral/auto-pruned** on sign-out or after 90 days idle) | `SHA-256` hash of FCM registration token stored on the optional `Push Relay`. |
| **Personal info / Financial / Location / Messages / Photos & videos / Audio / Files & docs / Calendar / Contacts / App activity / Web browsing / App info & performance** | **Not collected, Not shared** | Stays strictly on the User's self-hosted `Instance`; zero analytics or crash SDKs. |
| **Independent security review** | **No** | Standard unless a third-party MASA audit is later commissioned. |

---

## 6. `outpost-ops` HTTPS + IPv6 Showcase Review `Instance` Runbook

Apple Guideline §2.1 and §2.5.5 require a live, globally reachable HTTPS + IPv6 server during App Review (and TestFlight External / Google Play review). Deploy and manage this Instance in the separate `outpost-ops` infrastructure repository.

### Architecture & Isolation Requirements

1. **Public DNS & Dual-Stack HTTPS:**
   - Provision a dedicated review hostname (e.g., `review.outpost.tumbleweedlabs.com`) with **both** `A` (IPv4) and `AAAA` (IPv6) DNS records pointing to a host/reverse proxy serving valid public TLS (Let's Encrypt).
   - Never gate the Review Instance behind Tailscale, Cloudflare Access, HTTP Basic Auth, or geo-blocking.
2. **Server Version:**
   - Run the latest stable Outpost release (`v1.0.5+` for Wave 5 public store submission so `drive_write_etag` and `scratchpad_append` are advertised in `GET /api/v1/meta`).
3. **Showcase Workspace Configuration (`Maya Lin`):**
   - Seed with `outpost-seed -showcase`:
     - Email: `maya@linhome.example`
     - Username: `maya`
     - Display name: `Maya Lin`
     - Password: set explicitly via `-password "$OUTPOST_REVIEW_PASSWORD"` from `outpost-ops` secrets (do **not** reuse the public source default `outpost-showcase-password-123` on a public internet host).
   - **Password-only, zero 2FA, zero OIDC:**
     - `OUTPOST_AUTH_LOGIN_MODE=built_in`
     - `OUTPOST_AUTH_REGISTRATION_MODE=invite_only`
     - Leave all `OUTPOST_OIDC_*` variables unset so no OIDC button appears on the review sign-in page (avoids Guideline §4.8 confusion).
     - Never enroll TOTP MFA or passkeys on Maya Lin's review account.
4. **Outbound Traffic & Sync Disabled:**
   - `OUTPOST_SMTP_HOST=""` (empty disables outbound Instance SMTP).
   - `OUTPOST_HTTPS_ENFORCEMENT=enforce`
   - `OUTPOST_WEB_PUSH_ENABLED=false`
   - `OUTPOST_MOBILE_PUSH_ENABLED=false` (keep off on the public review server so automated scanners cannot spam APNs/FCM; enable only if a specific reviewer asks to test remote push).
   - `OUTPOST_MAIL_DKIM_DNS_VERIFICATION=false`
   - `OUTPOST_EXTERNAL_LOOKUPS_ENABLED=false`
   - `OUTPOST_MCP_ENABLED=false`
   - Do not attach any live external IMAP/SMTP `Mail Account` or external CalDAV/CardDAV/Google `Sync Connection` — the Showcase Workspace already seeds realistic offline-safe Mail, Calendar, Contacts, Tasks, Notes, and Drive fixtures locally.

### Nightly Deterministic Re-Seed (`systemd` Timer)

Reset the Showcase Review `Instance` every night (for example `04:00 UTC`) so edits made by reviewers or automated probes never leave stale or broken state:

```sh
#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="/var/lib/outpost-review/data"
STAGE_DIR="/var/lib/outpost-review/data.next"
ENV_FILE="/etc/outpost-review/review.env"

# Loads OUTPOST_PUBLIC_URL, OUTPOST_REVIEW_PASSWORD, OUTPOST_MASTER_KEY_FILE, etc.
# shellcheck source=/dev/null
source "$ENV_FILE"

rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"

# Seed fresh Showcase Workspace anchored to today's date (09:00 UTC) so
# Calendar events, Tasks due dates, and Mail timestamps always look current.
ANCHOR="$(date -u +%Y-%m-%dT09:00:00Z)"
/usr/local/bin/outpost-seed \
  -showcase \
  -data-dir "$STAGE_DIR" \
  -password "$OUTPOST_REVIEW_PASSWORD" \
  -anchor "$ANCHOR" \
  -quiet

systemctl stop outpost-review.service
rm -rf "${DATA_DIR}.prev"
if [ -d "$DATA_DIR" ]; then
  mv "$DATA_DIR" "${DATA_DIR}.prev"
fi
mv "$STAGE_DIR" "$DATA_DIR"
chown -R outpost-review:outpost-review "$DATA_DIR"
systemctl start outpost-review.service
rm -rf "${DATA_DIR}.prev"
```

### Pre-Submission Verification Checklist

Run from an external IPv6-capable host before submitting to App Store Connect or Google Play:

```sh
HOST="review.outpost.tumbleweedlabs.com"

# 1. Confirm both IPv4 (A) and IPv6 (AAAA) DNS records exist
dig +short A "$HOST"
dig +short AAAA "$HOST"

# 2. Confirm dual-stack HTTPS + /readyz + /api/v1/meta capabilities
curl -4 -fsS "https://${HOST}/readyz"
curl -6 -fsS "https://${HOST}/readyz"
curl -6 -fsS "https://${HOST}/api/v1/meta" | jq '{server_version, login_modes, capabilities}'

# 3. Verify expected Wave 5 output:
#    - server_version >= "1.0.5"
#    - login_modes == ["built_in"] (no OIDC)
#    - capabilities contains "drive_write_etag" and "scratchpad_append"
```

Confirm you can sign in to `https://${HOST}` as `maya@linhome.example` from a freshly installed iOS/Android release build over cellular (IPv6) with zero VPNs active before clicking **Submit for Review**.
