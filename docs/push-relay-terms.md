# Outpost Push Relay Terms

These terms govern use of the official Outpost `Push Relay` operated by the Outpost project (Tumbleweed Labs) at:

`https://push.outpost.tumbleweedlabs.com`

For how Outpost's zero-content push design works, see [ADR-0026](adr/0026-push-notifications.md). Domain terms (`Instance`, `Workspace`, `User`, `Admin`, `Push Relay`, `App`) follow [GLOSSARY.md](../GLOSSARY.md).

## What the Push Relay does

Apple Push Notification service (APNs) and Firebase Cloud Messaging (FCM) accept push notifications only from whoever holds the credentials of the mobile app published in the App Store and Google Play. Because a self-hosted Outpost `Instance` cannot hold those credentials, the official `Push Relay` forwards zero-content wake-up signals from enrolled `Instance`s to APNs and FCM on behalf of the official Outpost mobile apps.

- **Opt-in only.** Mobile push is off by default on every `Instance`. Your `Instance` never contacts `https://push.outpost.tumbleweedlabs.com` unless an `Admin` explicitly enrolls it in Admin → General or enables it in configuration.
- **`Instance`-to-relay only.** Only an enrolled `Instance` talks to the `Push Relay`. Mobile devices never connect to the relay directly; they fetch all notification text directly from their own `Instance`.
- **Official apps only; open source for forks.** The official relay serves only the official Outpost iOS and Android app IDs. The `Push Relay` is open source in this repository so anyone building a fork or custom mobile app with their own APNs and FCM credentials can run their own relay and point their `Instance` at it in configuration.

## What the Push Relay stores

The `Push Relay` keeps only the minimum operational metadata needed to verify requests, prevent device-token hijacking, enforce rate limits, and deliver operator notices:

- **Per enrolled `Instance`**:
  - Opaque `Instance` ID assigned at enrollment (`relay_instance_id`)
  - Ed25519 public signing key (`public_key_ed25519`)
  - Optional `Admin` contact email (`admin_contact_email`, never required and never verified by email)
  - Reported Outpost version (`outpost_version`)
  - Enrollment time and last-seen time (`last_seen_at`, updated by push traffic and the weekly heartbeat)
  - Revocation status and reason, if revoked
  - Aggregate operational counters (push counts and device-token takeover counts for rate limiting and abuse detection)
- **Per registered mobile device**:
  - `SHA-256` hash of the push device token (never the raw device token)
  - Linked `relay_instance_id`
  - Device `platform` (`ios` or `android`)
  - App identifier (`app_id`: Apple Bundle ID or Android package ID)
  - Device public key algorithm (`ES256`) and public key, plus its monotonic key counter
  - Registration and challenge state (including a short-lived random challenge nonce while ownership verification is pending)
  - Last-activity timestamp
- **Operator notices**:
  - Plain-text maintenance, outage, or policy notices returned to enrolled `Instance`s during their weekly heartbeat.

## What the Push Relay never stores or logs

- **No `Workspace` or notification content.** No email senders, subjects, message bodies, Calendar event titles, `Task` titles, `Follow-up Reminder` text, or attachments ever reach the `Push Relay`. Its `/v1/` API rejects unknown JSON fields and rejects Outpost's time-sorted item IDs.
- **No `User` identities or `Instance` addresses.** The relay never stores or logs usernames, `User` emails, `Workspace` IDs, `Instance` URLs, or hostnames.
- **No raw device tokens at rest or in logs.** A raw APNs or FCM token is held transiently in memory only for the duration of forwarding a single push or ownership challenge, and is never written to disk or logs.
- **No client IP logging or persistence.** IP and subnet rate limiting runs strictly in memory only. Neither the `Push Relay` service nor its hosting reverse proxy writes IP access logs for relay routes.
- **No stored push references.** Random notification references and random collapse IDs pass through to APNs or FCM and are never persisted by the relay.

## Third-party push services (APNs and FCM)

To wake an iOS or Android device, the `Push Relay` forwards an opaque signal to Apple (APNs) or Google (FCM) containing only the operation (`notify`, `sweep`, `dismiss`, or `challenge`), event category (for visible alerts), random reference, random collapse ID, and — on iOS visible alerts when `badge_mode` is `Count` — a numeric badge count.

Apple and Google see that a push was delivered to a device token and when, governed by Apple's and Google's own terms and privacy policies. They never receive `Workspace` content, `User` identities, or your `Instance` URL.

## Retention and automatic cleanup

- **Mobile device bindings:** Deleted immediately when an `Instance` sends an unregister request (such as on sign-out or device removal) or when APNs or FCM reports the token gone. Any binding with no activity for **90 days** is pruned automatically.
- **Quiet `Instance`s:** Enrolled `Instance`s send a signed weekly heartbeat while mobile push is enabled. Any `Instance` with no heartbeat or push activity for **30 days** is pruned automatically along with its device bindings. If that `Instance` comes back online later with mobile push enabled, it re-enrolls automatically and active phones re-register silently on their next check-in.
- **Transient security state:** Replay-protection nonces (cached for at least 10 minutes) and IP rate-limit buckets exist strictly in memory and are discarded on expiry or process restart. Pending token-ownership challenges expire automatically if not completed.
- **Operational backups:** Any disaster-recovery backups of the `Push Relay` database contain only the stored metadata listed above and rotate off on a short operational schedule.

## Acceptable use, rate limits, and revocation

You may use the official `Push Relay` only from a self-hosted Outpost `Instance` serving the official Outpost mobile apps.

To keep the service reliable for everyone and stay within Apple and Google limits, the relay enforces automated rate limits:

- Per-device send limits (`30` per minute burst, `500` per day) and per-`Instance` send limits.
- Cross-`Instance` device-token takeover limits (`3` per hour, `10` per day per `Instance`), with automated spike alerts to the operator.
- In-memory IP and subnet rate limits on enrollment.

Excessive traffic returns `429` with a `Retry-After` header. Abusive behavior — including attempting to send content or bypass schema checks, flooding devices or upstream push services, attempting unauthorized device-token takeovers, or using the relay for non-Outpost traffic — may result in immediate revocation of an `Instance` (`403 instance_revoked`).

A revoked `Instance` stops retrying mobile push immediately, does not auto-re-enroll, and displays an alert (including the reason, if given) to its `Admin`s in Admin → General and the Admin Notification Bell. If the `Admin` provided an optional contact email, the operator may also send notice there. If you believe your `Instance` was revoked by mistake, open an issue or contact the Outpost project maintainers to review it.

## Availability and outages

The official `Push Relay` is provided as a free, best-effort community service "as is", with no uptime guarantee or SLA.

Outpost is built so a `Push Relay` outage never breaks your `Workspace`:

- Your `Instance`, all six `App`s, web notifications in open tabs, Web Push, and foreground mobile live updates continue working normally.
- On mobile, if an `Admin` turns mobile push off, local reminder alerts can still fire for Calendar reminders, `Task` reminders, and `Follow-up Reminder`s already synced to the device.
- Planned maintenance and outage updates are delivered through the relay's weekly heartbeat notice channel so every enrolled `Admin` sees them in Admin → General and the Admin Notification Bell, even without a contact email.

## Changes and shutdown notice

Material changes to these terms or to the fields stored by the `Push Relay` will be announced in advance through the relay's heartbeat notice channel and in the Outpost repository.

If the Outpost project ever decides to shut down the official `Push Relay` at `https://push.outpost.tumbleweedlabs.com`, the project commits to providing **at least 90 days' advance notice** through the heartbeat notice channel, the Outpost repository, and (where provided) the optional `Admin` contact email. Because the `Push Relay` is open source, `Admin`s and forks always have the option to operate an independent relay or rely on local reminder alerts.
