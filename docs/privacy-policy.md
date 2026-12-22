# Outpost Privacy Policy

**Effective date:** December 2026  
**Publisher:** Outpost project (Tumbleweed Labs)  
**Canonical URL:** `https://github.com/tumbleweedlabs/outpost/blob/main/docs/privacy-policy.md`  
**Support:** [GitHub Discussions](https://github.com/tumbleweedlabs/outpost/discussions)

This Privacy Policy applies to the official Outpost iOS, iPadOS, and Android apps published by the Outpost project (Tumbleweed Labs) on the Apple App Store (`com.tumbleweedlabs.outpost`) and Google Play (`com.tumbleweedlabs.outpost`), as well as the optional official Outpost `Push Relay` (`https://push.outpost.tumbleweedlabs.com`). Domain terms (`Instance`, `Workspace`, `User`, `Admin`, `App`, `Push Relay`, `App Lock`, `Available Offline`, `Pending Changes`) follow [GLOSSARY.md](../GLOSSARY.md).

## Summary

- **Your `Workspace` data stays on your self-hosted `Instance`.** Outpost is self-hosted software. The Outpost project does not host your `Workspace`, does not run a cloud sync backend for your data, and cannot see or access your emails, files, notes, calendars, contacts, or `Task`s.
- **Zero third-party analytics, ads, or crash-reporting SDKs.** The official Outpost mobile apps bundle no advertising SDKs, behavioral analytics, telemetry, user profiling, or third-party crash-reporting SDKs.
- **Optional zero-content `Push Relay` is off by default.** An `Instance` contacts the official `Push Relay` only if its `Admin` explicitly opts in. Even then, the relay never receives `Workspace` content, `User` identities, `Instance` URLs, raw device tokens at rest, or logged client IP addresses.

## 1. Self-Hosted `Instance`-Only Data Flow

When you sign in to the Outpost mobile app, you enter the `https://` address of your own self-hosted Outpost `Instance` (or pair with it via `Mobile Pairing`). All `Workspace` traffic — including Email, Drive files, Notes, `Scratchpad`, Calendars, Contacts, `Task`s, search queries, and credentials — is transmitted directly between your device and your `Instance` over HTTPS (TLS).

- Any external `Mail Account`s (IMAP/POP/SMTP), `Sync Connection`s (CalDAV/CardDAV/Google), OIDC identity providers, or optional external embeddings endpoints are configured and governed solely by your `Instance` and its `Admin`.
- If you or your `Instance`'s `Admin` enable optional user-initiated external lookups (such as opening a Calendar location in a Maps app), only the action you trigger is handed off to the external app or service.
- System OS integrations in the mobile app — including the Share Sheet, native Files app Drive provider (Apple Files and Android Files/Storage Access Framework), Default Mail App (`mailto:`), and `.ics` / `.vcf` / `webcal://` imports — process only the files, links, or text you explicitly choose to share or open, and send them solely to your signed-in `Instance`.

## 2. What the Mobile Apps Store on Your Device

To provide fast startup, offline reading, background uploads, and OS integration, the mobile apps keep private data on your device (see [ADR-0036](adr/0036-mobile-on-device-storage.md)):

- **Credentials and device push key:** OAuth tokens and the device's ECDSA P-256 push verification key are stored in the iOS Keychain or Android Keystore in a device-only class that never syncs to cloud backups.
- **Local cache and offline files:** Recent `Workspace` snapshots, offline search index data, `Pending Changes`, `Available Offline` files, and temporary Share Sheet, Files app, and `.ics`/`.vcf` intake staging live in private app/App Group storage excluded from iCloud and Android backups.
- **Biometrics (`App Lock`):** Optional `App Lock` uses Apple LocalAuthentication (Face ID / Touch ID / device passcode) or Android BiometricPrompt strictly on-device. Biometric data is handled exclusively by the operating system and is never read, stored, or transmitted by Outpost.
- **No unnecessary OS permissions:** Outpost requests camera access only when scanning a `Mobile Pairing` QR code or attaching a photo, notification permission only when you enable alerts, and Face ID permission only if you enable `App Lock`. Outpost never requests broad photo-library, OS contacts, call-log, SMS, or external-storage permissions.

## 3. Optional `Push Relay` (Zero-Content Mobile Push)

Apple Push Notification service (APNs) and Firebase Cloud Messaging (FCM) accept mobile push notifications only from the publisher holding the official app's push credentials. To let self-hosted `Instance`s wake the official App Store and Google Play apps, the Outpost project operates an open-source `Push Relay` at `https://push.outpost.tumbleweedlabs.com` under the [Outpost Push Relay Terms](push-relay-terms.md) (technical architecture in [ADR-0026](adr/0026-push-notifications.md)).

- **Opt-in by your `Admin`:** Mobile push is disabled by default on every `Instance`. Your device never contacts the `Push Relay` directly; only an enrolled `Instance` sends signed wake-up signals to it.
- **Minimum operational metadata stored by the `Push Relay`:**
  - *Per registered mobile device:* a **`SHA-256` hash** of the APNs or FCM device token (never the raw device token at rest or in logs), the linked opaque `relay_instance_id`, device `platform` (`ios` or `android`), app identifier (`app_id`), device `ES256` public key and monotonic counter, short-lived ownership-challenge state, and last-activity timestamp.
  - *Per enrolled `Instance`:* opaque `relay_instance_id`, Ed25519 public signing key, reported Outpost version, enrollment/last-seen timestamps, revocation status, aggregate rate-limit/abuse counters, and an **optional `Admin` contact email** (`admin_contact_email`, entered in `Admin → General`, never required and never verified by email, used solely for outage, revocation, or policy notices).
- **What the `Push Relay` never receives, stores, or logs:**
  - Zero `Workspace` or notification content (no email senders, subjects, bodies, Calendar titles, `Task` titles, `Follow-up Reminder` text, or attachments). The mobile app fetches actual notification text directly from your own `Instance`.
  - Zero `User` identities, usernames, `User` emails, `Workspace` IDs, or `Instance` URLs/hostnames.
  - Zero raw APNs/FCM device tokens on disk or in logs (held transiently in memory only while forwarding a signal).
  - Zero logged client IP addresses (IP rate limiting is strictly in-memory; reverse-proxy HTTP access logging is disabled on relay routes).
- **Third-party push transport (APNs and FCM):** When your `Instance` sends a wake-up signal through the `Push Relay`, Apple (APNs) or Google (FCM) delivers an opaque signal (operation type, event category, random reference, random collapse ID, and — on iOS when `badge_mode` is `Count` — a numeric badge count) to your device token under Apple's and Google's own privacy policies. Neither Apple nor Google receives `Workspace` content, `User` identities, or your `Instance` URL.
- **Automatic retention limits:** Device bindings are deleted immediately on sign-out, device removal, or upstream token invalidation, and any inactive device binding is pruned automatically after **90 days**. Quiet `Instance`s with no heartbeat or push activity for **30 days** are pruned automatically along with their device bindings.

## 4. Third-Party Services & SDKs

The official Outpost mobile apps do **not** include:

- Advertising networks or ad-attribution SDKs.
- Third-party analytics, session-replay, or behavioral-tracking SDKs.
- Third-party crash-reporting SDKs.
- Data brokers or cross-app tracking (`NSPrivacyTracking` is `false`; Outpost does not access IDFA or Android Advertising ID).

Standard operating-system and app-store services (Apple App Store, TestFlight, APNs, Google Play Store, FCM) operate under Apple's and Google's respective privacy policies when you install updates or receive optional push wake-up signals.

## 5. Data Deletion and Your Controls

- **On your device:** Signing out in the mobile app (or revoking the device from **User Settings → Security → Signed-in devices** on the web) runs a complete terminal wipe: deleting both local SQLite databases, cached and `Available Offline` files, Share Sheet / Files app / intake staging, OAuth tokens, and the local device push key; removing Outpost from the native Files app; clearing delivered and scheduled notifications; resetting the app icon badge and `App Lock`; and sending an unregistration request so the `Push Relay` deletes the device's hashed token binding immediately.
- **On your `Instance`:** Because your `Instance` is self-hosted, your `User` account, `Workspace` data, and retention/deletion requests are controlled directly by you and your `Instance`'s `Admin`.
- **Optional `Admin` contact email:** An `Admin` can clear or update `mobile_push.contact_email` at any time in **Admin → General** (or disable mobile push entirely).

## 6. Children's Privacy

Outpost is a general-purpose self-hosted workspace client and is not directed to children under 13 (or the equivalent minimum age in your jurisdiction). Because the Outpost project does not collect `Workspace` accounts or personal profiles from app users, we do not knowingly collect personal information from children.

## 7. Changes to This Privacy Policy

This file (`docs/privacy-policy.md` in the Outpost repository) is the single canonical source of truth for Outpost's Privacy Policy. Material changes will be committed publicly with full Git history and, when they affect `Push Relay` operational metadata, announced in advance through the `Push Relay` heartbeat notice channel per the [Outpost Push Relay Terms](push-relay-terms.md).

## 8. Contact & Support

For privacy questions, support requests, or security reports:

- **Support & community questions:** [GitHub Discussions](https://github.com/tumbleweedlabs/outpost/discussions)
- **Bug reports & repository:** [github.com/tumbleweedlabs/outpost](https://github.com/tumbleweedlabs/outpost)
