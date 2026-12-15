---
status: accepted
---

# Web Push carries desktop notifications when no tab is open

Outpost's desktop notifications for new mail and Calendar reminders used to work only while an Outpost tab was open: the tab received the event over SSE and showed a Web Notification. A User who closed the tab heard nothing. The browser's only way to wake a site that isn't open is Web Push, which goes through a push service run by the browser maker (Google's for Chrome, Brave and Edge). That means an outbound connection to a third party, which Outpost otherwise avoids.

## Decision

- **Web Push is on by default and an Admin can turn it off.** With it off, no pushes are sent and notifications work only while a tab is open, as before. Instances with no outbound internet, or a policy against browser push services, turn it off.
- **No content goes through the push service.** A push carries only an event type and an opaque ID. The service worker fetches the sender, subject or event title from the Instance with the browser's own session. If that fails, for example because the session has expired, it shows a generic notification that opens the sign-in page. The push service sees only that, and when, the Instance sent something.
- **Pushes go only to known push services.** Sign-ups whose endpoint is not on an allowlist of browser push service hosts are refused, so a stored sign-up can't make the server call an arbitrary address.
- **One Instance key.** A VAPID key pair (the key that identifies this Instance to push services) is created on first start and stored encrypted with the Instance Master Key.
- **Sign-ups belong to a User and a browser.** Each is stored per User and Workspace, listed in User Settings → Notifications where it can be removed, deleted when that browser signs out, and deleted when the push service reports it gone.
- **The server decides when to notify.** New mail triggers a push under the same rules the tab used. Due `Follow-up Reminder`s (`mail_followup`, gated independently by `mail_followup_desktop_notifications`), Calendar reminders (`calendar_reminder`), and Task reminders (`task_reminder`) are pushed by scheduled server jobs, once each, surviving restarts.
- **A minimal service worker & cross-device OS notification closing.** It handles only `push` and `notificationclick`: no caching and no offline mode. Each event shows one tagged notification, skipped when a focused Outpost window already shows it. When a notification is dismissed or resolved on any device, open tabs close matching OS notifications immediately by tag (`outpost-mail-<msg>`, `outpost-mail-followup-<mfu>`, `outpost-calendar-<evt>[-<occ>]`, `outpost-task-<tsk>`), and devices with no open tab sweep stale OS notifications on next app open.

## Tried and dropped

- **Tab-only notifications.** Simple and fully private, but nothing arrives once the tab closes, which is when a notification matters most.
- **Content in the encrypted push payload.** RFC 8291 encryption keeps it from the push service, but fetching from the Instance keeps the content off third-party infrastructure entirely and lets an expired session fall back cleanly.
- **An installable app.** Not needed for Web Push in Chromium, and out of scope for now.

## Consequences

- Notifications depend on the browser running. Mobile push and notifications for Drive, Notes or Contacts are not covered.
- A push-service outage or an Admin turning Web Push off falls back to tab-only notifications without errors.
- Tests use a fake push service and Chromium's DevTools protocol to deliver pushes. Nothing in the test suite contacts a real push service.
