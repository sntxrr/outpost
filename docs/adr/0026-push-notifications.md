---
status: accepted
---

# Push carries notifications when Outpost is not open, and never carries content

Outpost's desktop notifications for new mail and Calendar reminders used to work only while an Outpost tab was open: the tab received the event over SSE and showed a Web Notification. A User who closed the tab heard nothing. The browser's only way to wake a site that isn't open is Web Push, which goes through a push service run by the browser maker (Google's for Chrome, Brave and Edge). That means an outbound connection to a third party, which Outpost otherwise avoids.

The mobile apps ([ADR-0035](0035-mobile-apps-use-react-native-with-expo.md)) have the same problem with a harder edge. A phone is woken only by Apple's push service (APNs) or Google's (FCM), and both accept pushes only from whoever holds the credentials of the app itself. A self-hosted Instance cannot hold the credentials of the app in the stores.

## Decision

### Every kind of push

- **No content goes through a push service or the `Push Relay`.** A push carries only an event type and an opaque ID. The device fetches the sender, subject or event title from the Instance with its own sign-in (`GET /api/v1/push/notifications/{id}`). If that fails, it shows a generic notification: "Open Outpost to view" when the Instance can't be reached, and one that leads to sign-in when the sign-in is no longer valid. A third party sees only that, and when, the Instance sent something.
- **The server decides when to notify.** New mail triggers a push under the same rules the tab used. Due `Follow-up Reminder`s (`mail_followup`, gated independently by `mail_followup_desktop_notifications`), Calendar reminders (`calendar_reminder`), and Task reminders (`task_reminder`) are pushed by scheduled server jobs, once each, surviving restarts. Browsers and mobile devices get the same events from the same jobs.
- **One set of switches and one device list.** Four Workspace-wide category switches (new mail, `Follow-up Reminder`s, Calendar reminders, Task reminders) apply to every device. User Settings → Notifications lists browsers, phones and tablets together, each with its own on/off switch and a Remove button. A sign-up is deleted when its device signs out, when the push service reports it gone, or after 90 days without a check-in. A mobile device that was dropped signs up again the next time the app opens.
- **Dismissing on one device clears the others.** Each event has one tag (`outpost-mail-<msg>`, `outpost-mail-followup-<mfu>`, `outpost-calendar-<evt>[-<occ>]`, `outpost-task-<tsk>`). When a notification is dismissed or its item is dealt with anywhere, other devices remove the matching OS notification, and every device sweeps stale ones when Outpost is next opened. A device with Outpost open and in front shows the in-app alert instead of an OS notification.

### Web Push (browsers)

- **Web Push is on by default and an Admin can turn it off.** With it off, no pushes are sent and notifications work only while a tab is open, as before. Instances with no outbound internet, or a policy against browser push services, turn it off.
- **Pushes go only to known push services.** Sign-ups whose endpoint is not on an allowlist of browser push service hosts are refused, so a stored sign-up can't make the server call an arbitrary address.
- **One Instance key.** A VAPID key pair (the key that identifies this Instance to push services) is created on first start and stored encrypted with the Instance Master Key.
- **Sign-ups belong to a User and a browser.** Each is stored per User and Workspace and deleted when that browser signs out.
- **A minimal service worker.** It handles only `push` and `notificationclick`: no caching and no offline mode. Each event shows one tagged notification, skipped when a focused Outpost window already shows it.

### Mobile push (iOS and Android)

- **Mobile push goes through a `Push Relay`.** The relay is a small open-source service, run by the Outpost project, that holds the store apps' APNs and FCM credentials and forwards pushes for enrolled Instances. Only an Instance talks to it. A device never does.
- **Mobile push is off until an Admin enrols the Instance.** It has its own switch, separate from Web Push. Enrolling sends the relay an Admin contact email and the Outpost version, after the Admin has read a notice listing what the relay stores. Nothing is sent before that. The relay returns an ID and a signing credential, stored encrypted with the Instance Master Key. While mobile push is off, the apps work fully and get live updates while open.
- **The relay refuses anything that could be content.** A send request is signed by the Instance and may hold only the operation, platform, device token, event type, opaque ID, occurrence, collapse ID and badge count. A request with any other field is rejected.
- **The relay stores as little as it can.** It keeps the Instance's ID, contact email, credential hash, Outpost version, last-seen time and counters, and a hash of each device token mapped to its Instance. It never stores or logs notification content, User identities, Instance URLs or raw device tokens.
- **The relay limits and cleans up.** It rate-limits per device and per Instance, drops a device the moment APNs or FCM reports it gone, expires devices after 90 days without activity and Instances after 30 days without a check-in. An enrolled Instance checks in weekly so a quiet one is not expired, and one that was expired enrols again by itself. The relay operator can revoke a misbehaving Instance, which then stops sending, does not enrol again, and tells its Admins.
- **A device token belongs to one Instance.** The relay binds each token to the Instance that registered it. A second Instance registering the same token takes the binding over, so a phone is not stranded when an old Instance is gone for good. Takeovers are rate-limited and logged, and the old Instance is told to delete its copy.
- **A fork runs its own relay.** APNs and FCM tie credentials to the app's ID, so the official relay cannot serve an app someone else built. An Instance can be pointed at another relay in configuration.
- **A mobile sign-up belongs to the device's sign-in.** The device token is stored encrypted and tied to that device's token family ([ADR-0002](0002-multi-user-auth-and-credential-encryption.md)), so signing the device out, locally or from Signed-in devices, deletes it and tells the relay.
- **Native code fetches the content, without starting the app.** On iOS a Notification Service Extension receives a visible push with a generic fallback text and replaces it with the fetched content. On Android a native messaging service receives a high-priority data message and always posts a visible notification, fetched or generic, so Android does not start deprioritising Outpost's pushes. Both read the shared credentials under the refresh lock described in [ADR-0035](0035-mobile-apps-use-react-native-with-expo.md).
- **The app icon badge follows `badge_mode`.** It counts unread Inbox mail plus due and overdue Tasks. `Count` shows the number on both platforms. `Dot` shows a dot on Android and nothing on the iOS home screen, because iOS badges can only be numbers.
- **Local alerts cover reminders when there is no mobile push.** On an Instance without mobile push, a device with notifications turned on schedules its own OS alerts for event reminders, Task reminders and `Follow-up Reminder`s it already knows about, following the category switches. New mail cannot be covered this way, because the device does not know about it until it syncs.

## Tried and dropped

- **Tab-only notifications.** Simple and fully private, but nothing arrives once the tab closes, which is when a notification matters most.
- **Content in the encrypted push payload.** RFC 8291 encryption keeps it from the push service, but fetching from the Instance keeps the content off third-party infrastructure entirely and lets an expired session fall back cleanly.
- **Each Instance holding its own APNs and FCM keys.** The keys belong to the app in the stores, not to an Instance, so every self-hoster would have to publish their own app.
- **UnifiedPush on Android.** It avoids Google, but few people have a distributor app installed. The server's push transports are kept separate so it can be added later.
- **Buttons on the notification (Archive, Mark read, Snooze).** Left for later. A tap opens the item.

## Consequences

- Browser notifications depend on the browser running. There are no notifications for Drive, Notes or Contacts.
- A push-service or relay outage, or an Admin turning push off, falls back to notifications while Outpost is open, without errors.
- The Outpost project runs a service that self-hosted Instances depend on for mobile push. It sees traffic patterns per Instance and nothing else, and what it stores is spelled out to the Admin before enrolling.
- On iOS, dropping a notification that was already read on another device before it shows needs an entitlement Apple grants on request (`com.apple.developer.usernotifications.filtering`). Until it is granted, the server checks again just before sending and the app sweeps on open.
- Tests use a fake push service and a fake relay, and Chromium's DevTools protocol to deliver browser pushes. Nothing in the test suite contacts a real push service.
