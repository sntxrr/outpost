# Real-Device Verification Checklist (Wave 4 — `#1187`)

Manual verification checklist for a physical **iPhone**, a physical **iPad**, and a physical **Android phone** (specifically including a **Galaxy S10+ running Android 11**), covering Spec `#1161`: signed TestFlight Internal and Google Play Internal builds, live zero-content APNs and FCM delivery through `https://push.outpost.tumbleweedlabs.com`, locked-screen iOS Notification Service Extension hydration, Android Doze delivery, cross-device dismissal (including an external IMAP client), local reminder alerts when mobile push is off, `badge_mode` (`Dot` / `Count` / `Off`), and sign-out notification, badge, and key cleanup.

The automated suites cover the relay wire contract, Outpost push coordinator, native Swift/Kotlin unit logic, RNTL screens, and live loopback TLS flows (`npm --prefix mobile test`, `swift test --package-path mobile/modules/outpost-push/ios`, Gradle JVM unit tests, and `wave4-push.test.ts`). This checklist covers what only physical hardware against real Apple APNs, Google FCM, and the live `Push Relay` can prove.

Run Checks 1–7 across all three devices unless a step says otherwise, then paste the completed report template at the bottom into `#1187` and apply `on-spec-branch`. Keep `#1187` open until the Wave 4 spec PR merges.

---

## Prerequisites

1. **External ops gate (`#1162`) completed:**
   - Live `Push Relay` running at `https://push.outpost.tumbleweedlabs.com` with valid TLS, real APNs `.p8` and Firebase credentials, and zero-IP-log proxy configuration.
   - Signed internal builds published to **TestFlight Internal** (iPhone & iPad) and **Google Play Internal Testing** (Android) from the Wave 4 commit (`mobile-v*` release pipeline).
2. **Test Outpost Instance over trusted HTTPS** running `spec/1161-mobile-wave-4` (for example, via Tailscale Serve `https://<mac>.<tailnet>.ts.net:<port>` or a public HTTPS domain) seeded with the Showcase Workspace (`cmd/outpost-seed -showcase`), plus:
   - An **Admin** account signed in on desktop Chromium.
   - A connected `Mail Account` that can receive new messages on demand (from a second email address or test sender), AND an **external IMAP client** (such as Apple Mail, Thunderbird, or another IMAP client) connected to that same mailbox for Check 4.
   - Unread Inbox mail and open due/overdue Tasks so `badge_mode` counts are easy to verify.
3. **Physical devices:**
   - **iPhone** (iOS 16+): TestFlight installed and invited to Outpost's Internal Testing group.
   - **iPad** (iPadOS 16+): TestFlight installed and invited to Outpost's Internal Testing group.
   - **Android phone (Galaxy S10+ on Android 11** + any newer Android phone if handy): opted into Outpost's Google Play Internal Testing track. Keep `adb` available on your Mac if you want to trigger Android Doze immediately instead of waiting for idle timeout.
4. **Relay inspection access:** SSH or metrics/log access to the `Push Relay` host to verify zero Workspace content, raw device tokens, or client IPs are logged or stored during Check 2.

---

## Check 1: Signed store installs, Admin enrollment & device registration

**Goal:** Confirm signed internal store builds install cleanly, mobile push stays off until an Admin opts in, and all three devices complete ECDSA P-256 registration and the silent Instance-bound challenge without blocking sign-in.

### Procedure

1. **Install signed builds:** install Outpost from **TestFlight Internal** on iPhone and iPad, and from **Google Play Internal Testing** on the Galaxy S10+ (Android 11).
2. **Verify default-off state:** sign in on all three devices. Open **User Settings → Notifications** on mobile and confirm:
   - The diagnostic status checklist reports that mobile push is off on the Instance and explains plainly that new-mail alerts require mobile push (with Admin guidance).
   - Sign-in was never blocked by push setup.
3. **Admin one-click enrollment:** in desktop Chromium, open **Admin → General → Mobile push notifications**:
   - Confirm status is **Disabled** by default.
   - Read the plain-English privacy notice listing every stored field (including `platform` and `app_id`) and what the `Push Relay` never stores or logs, and open the published `Push Relay` terms link.
   - Confirm the contact email field is pre-filled and optional.
   - Complete **Step-up Re-authentication** and click **Enable mobile push**. Confirm enrollment succeeds against `https://push.outpost.tumbleweedlabs.com` and status switches to **Enabled**.
4. **Device registration & challenge:** return to Outpost on iPhone, iPad, and Galaxy S10+ (Android 11). Grant OS notification permission when prompted in **User Settings → Notifications** (or on post-sign-in prompt).
   - Confirm turning notifications on for the first time when all four category switches are off flips all four on (`New mail`, `Follow-up reminders`, `Calendar reminders`, `Task reminders`).
   - Confirm each device transitions from `pending` to active (silent Instance-bound challenge answered via APNs/FCM) and all five diagnostic checklist rows show healthy state.
5. **Unified device list:** check **"Devices signed up for notifications"** on desktop Chromium and on mobile. Confirm desktop Chromium, iPhone, iPad, and Galaxy S10+ appear together with platform icons, `This device` pinned first, relative timestamps, per-device mobile toggles, and **Remove**.

### Expected results

- [ ] TestFlight Internal builds install and launch cleanly on iPhone and iPad; Google Play Internal build installs and launches cleanly on Galaxy S10+ (Android 11).
- [ ] Mobile push stays off until Admin enrolls via **Admin → General**.
- [ ] All three physical devices register ECDSA P-256 keys (including Android 11 Keystore on Galaxy S10+) and pass the silent Instance-bound challenge cleanly.
- [ ] Unified **"Devices signed up for notifications"** list matches across web and mobile.

---

## Check 2: Live zero-content APNs & FCM delivery, iOS NSE hydration & Android Doze

**Goal:** Confirm real APNs and FCM pushes arrive through `https://push.outpost.tumbleweedlabs.com` for all four triggers, hydrate natively on locked screens without leaking content to Apple, Google, or the `Push Relay`, survive Android Doze, and degrade safely when offline.

### Procedure

1. **Lock all three devices** with Outpost in the background (not foregrounded).
2. **Trigger all four notification types:**
   - **New Inbox mail:** send a fresh email with a distinctive sender name and subject to the connected `Mail Account`.
   - **`Follow-up Reminder`:** send an email with a `Follow-up Reminder` set 1–2 minutes out and let it come due.
   - **Calendar reminder:** create an event with a reminder 1–2 minutes out.
   - **Task reminder:** create a Task with a reminder 1–2 minutes out.
3. **Locked-screen iOS NSE hydration (iPhone & iPad):** without unlocking the device, confirm each lock-screen banner shows the real sender/subject or event/task title (hydrated by `OutpostNotificationService` without booting React Native).
4. **Android Doze & Notification Channels (Galaxy S10+ Android 11):**
   - Check Android OS **App info → Notifications** for Outpost and confirm all four channels exist: **Mail**, **Follow-up Reminders**, **Calendar**, and **Tasks** (alongside **Waiting to send**).
   - Put the Galaxy S10+ into deep Doze: unplug USB (or run `adb shell dumpsys battery unplug`), lock the screen, and force idle (`adb shell dumpsys deviceidle force-idle`; confirm `mState=IDLE` via `adb shell dumpsys deviceidle get deep`).
   - Send a new Inbox email while the phone is in deep Doze. Confirm the notification arrives promptly via `HIGH`-priority FCM and shows the hydrated sender/subject (or an immediate coarse category banner updated in place within seconds).
   - Restore normal power state when done (`adb shell dumpsys deviceidle unforce && adb shell dumpsys battery reset`).
5. **Foreground suppression:** keep Outpost open on screen on iPhone and Galaxy S10+, then send a new email. Confirm no OS notification banner pops over the open app; an in-app alert appears instead.
6. **Offline / unreachable Instance fallback (`404`/`5xx`/network vs `401`):**
   - Temporarily block the phone from reaching the Instance (for example, pause Tailscale on the phone while leaving Wi-Fi/cellular connected so APNs/FCM still deliver the push, or pause the Instance briefly right after dispatch if testing with a local relay delay).
   - Trigger a new email. Confirm the lock screen shows the coarse category fallback (`"New mail"` + `"Open Outpost to view."`, **never** `"Sign in to view."`).
   - Re-enable connectivity to the Instance and tap that fallback notification: confirm Outpost hydrates the reference in the foreground and opens the exact email thread.
7. **Zero-content check on `Push Relay`:** inspect `Push Relay` logs and SQLite tables on `https://push.outpost.tumbleweedlabs.com`. Confirm zero senders, subjects, bodies, event/task titles, raw device tokens, or client IP addresses appear anywhere.

### Expected results

- [ ] All four triggers (`mail`, `mail_followup`, `calendar_reminder`, `task_reminder`) deliver via live APNs (iPhone & iPad) and FCM (Galaxy S10+ Android 11).
- [ ] Locked-screen iPhone and iPad notifications hydrate natively with real sender/subject/title via `OutpostNotificationService`.
- [ ] Galaxy S10+ (Android 11) delivers `HIGH`-priority FCM notifications during deep Doze and exposes all four Android Notification Channels.
- [ ] Foregrounded Outpost suppresses OS banners and shows an in-app alert instead.
- [ ] Unreachable Instance shows `"Open Outpost to view."` (not `"Sign in to view."`), and tapping it once online hydrates and opens the item.
- [ ] `Push Relay` logs and database hold zero Workspace content, raw device tokens, or client IPs.

---

## Check 3: Notification tap routing (cold launch, background & deleted item)

**Goal:** Every notification opens straight to the exact target item from both background and cold launch, and handles deleted items cleanly.

### Procedure

1. **Warm background tap:** with Outpost backgrounded, tap one notification of each type (`mail`, `mail_followup`, `calendar_reminder`, `task_reminder`) on iPhone, iPad, and Galaxy S10+. Confirm each opens directly to the exact email thread, follow-up view, Calendar event/occurrence, or Task.
2. **Cold-launch tap:** force-quit Outpost from the OS app switcher, trigger a new email and a Task reminder, then tap each notification from the lock screen / notification shade. Confirm Outpost launches cold and lands directly on the target item.
3. **Deleted target:** trigger an email or Task notification, delete that item from desktop Chromium while the banner stays on the phone, then tap the banner on the phone. Confirm Outpost lands in the parent App (`Email` or `Tasks`) with a non-blocking toast and no crash or blank screen.

### Expected results

- [ ] All four notification types route to the exact target item from background and cold launch on iPhone, iPad, and Android.
- [ ] Tapping a notification for a deleted item lands calmly in the parent App with a toast.

---

## Check 4: Cross-device dismissal (web, iPhone, iPad, Android & external IMAP client)

**Goal:** Dealing with an item on any device or external IMAP client clears the matching OS notification on the other devices without waking the screen with a visible alert.

### Procedure

1. Trigger fresh notifications (new email, `Follow-up Reminder`, Calendar reminder, Task reminder) so banners sit simultaneously in the notification shades of iPhone, iPad, Galaxy S10+, and desktop Chromium.
2. **Dismiss from web:** in desktop Chromium, read/archive the email, dismiss the `Follow-up Reminder`, dismiss the Calendar reminder, and complete the Task.
   - **Android (Galaxy S10+):** confirm each matching notification disappears promptly from the shade via `NORMAL`-priority silent `dismiss` without alerting or ringing.
   - **iOS (iPhone & iPad):** confirm the silent ID-free `sweep` clears them in the background when allowed by iOS (respecting the 20-minute per-device cooldown + trailing-edge flush), and opening Outpost sweeps any remaining resolved banners immediately.
3. **Dismiss from iPhone → iPad, Android & web:** send a new email; open and read it on iPhone. Confirm the banner clears on Galaxy S10+, iPad, and web.
4. **Dismiss from Android → iPhone, iPad & web:** trigger a Task reminder; complete the Task on Galaxy S10+. Confirm it clears on iPhone, iPad, and web.
5. **Dismiss from an external IMAP client:** send a new email so banners appear on all devices. Open the **external IMAP client** (Apple Mail / Thunderbird / etc.) and mark that message read (`\Seen`) or move it out of Inbox. Wait for Instance IMAP sync (a few seconds): confirm Android clears the notification via silent `dismiss` and iOS clears it via silent `sweep` / app-open sweep.
6. **Bulk mark-all-read burst (Android sweep coalescing):** leave more than 10 notified emails in the Android notification shade, then mark them all read at once on desktop Chromium. Confirm Android receives a coalesced `NORMAL` `sweep` and clears all resolved banners cleanly.

### Expected results

- [ ] Reading, archiving, dismissing, or completing an item on web, iPhone, iPad, or Android clears matching notifications on the other devices without visible dismissal alerts.
- [ ] Marking a notified email read or moving it in an external IMAP client clears the notification on Android and iOS.
- [ ] Bulk mark-all-read (>10 items) clears all resolved banners on Android cleanly.

---

## Check 5: Local reminder alerts when mobile push is off (and clean handoff)

**Goal:** Turning mobile push off on the Instance switches devices cleanly to local OS reminder alerts without duplicates when mobile push returns, and never polls mail in the background.

### Procedure

1. **Disable mobile push on the Instance:** in desktop Chromium **Admin → General**, turn mobile push **Off** (or use **Disable optional external calls** and verify mobile push turns off with it).
2. **Check mobile status UI:** open **User Settings → Notifications** on iPhone, iPad, and Galaxy S10+. Confirm the diagnostic checklist shows mobile push is off on the Instance and states plainly that new-mail alerts need mobile push, while local reminder alerts remain active for Calendar, Tasks, and `Follow-up Reminder`s.
3. **Schedule and fire local alerts:** create a Calendar event reminder (~2 minutes out), a Task reminder (~2 minutes out), and a Mail `Follow-up Reminder` (~2 minutes out). Confirm they sync to each device, then lock all three devices.
   - Confirm local OS notifications fire on time on iPhone, iPad, and Galaxy S10+, and tapping each opens the right item.
   - Turn off one category switch (for example, **Task reminders**), create another Task reminder ~2 minutes out, lock, and confirm it does **not** fire. Turn the switch back on.
   - Create a Calendar reminder ~3 minutes out, sync, then dismiss/delete the event before it fires (and sync): confirm the scheduled local alert is cancelled and does not fire.
4. **Confirm no mail alerts without push:** while mobile push is off and phones are locked, send a new email. Wait 5 minutes without opening Outpost and confirm no background mail alert fires.
5. **Zero-duplicate handoff back to remote push:** re-enable mobile push in **Admin → General**, open Outpost on iPhone, iPad, and Galaxy S10+ so remote mobile push becomes active again, then create a Calendar reminder and a Task reminder ~2 minutes out and lock the devices. Confirm **exactly one** notification arrives per reminder (local scheduled alerts were cancelled immediately upon remote push activation).

### Expected results

- [ ] With mobile push off, local OS alerts fire on time for synced Calendar, Task, and `Follow-up Reminder`s and respect the four category switches.
- [ ] Dismissed or deleted reminders cancel their scheduled local alerts before firing.
- [ ] New mail never triggers background polling alerts when mobile push is off, and the status checklist explains why.
- [ ] Re-enabling mobile push cancels scheduled local reminder alerts immediately so zero duplicate reminders fire.

---

## Check 6: `badge_mode` (`Dot`, `Count`, `Off`) across iOS and Android

**Goal:** Home screen badges accurately follow Workspace `badge_mode`, stay in sync across devices, and match platform behavior.

### Procedure

1. Note the current count of **unread Inbox mail + open due/overdue Tasks** in the Showcase Workspace (for example, `5`).
2. **`Count` mode:** set `Badge style` to **Count** in **User Settings → Notifications**.
   - On **iPhone and iPad**, return to the home screen and confirm the Outpost icon badge shows the exact count (`5`).
   - Send a new email with the phone locked: confirm the badge increments to `6` when the notification arrives.
   - Read that email on desktop Chromium, then open Outpost (or let a sweep run): confirm the badge drops back to `5`.
   - Complete an overdue Task: confirm the badge drops to `4`.
   - On **Galaxy S10+ (Android 11)**, confirm the launcher badge/dot reflects active notifications when supported by the launcher (One UI).
3. **`Dot` mode:** switch `Badge style` to **Dot** in **User Settings → Notifications**.
   - Confirm the iPhone/iPad help text explains that `Dot` hides the numeric home screen badge on iPhone and `Count` shows numbers.
   - Return to the iPhone/iPad home screen: confirm the numeric home screen badge clears to `0` while in-app badge dots still appear inside Outpost.
   - On **Galaxy S10+**, confirm a launcher dot appears while active notifications are in the shade and disappears once notifications are cleared.
4. **`Off` mode:** switch `Badge style` to **Off**.
   - Confirm the home screen badge clears to `0` on iPhone, iPad, and Android, and stays clear when a new notification arrives.
5. Switch `Badge style` back to your preferred setting (`Count` for Check 7).

### Expected results

- [ ] `Count` displays exact `unread Inbox mail + open due/overdue Tasks` on iOS/iPadOS and updates on arrival, read/completion, and sweep.
- [ ] `Dot` clears the numeric iOS/iPadOS home screen badge (with clear iPhone help text) while keeping in-app dots and Android active-notification launcher dots.
- [ ] `Off` clears badges to `0` on every device and keeps them off on new pushes.

---

## Check 7: OS permission off, per-device switch, sign-out wipe & iPad Flat Architectural appearance

**Goal:** Disabling OS permission or the per-device switch stops delivery cleanly, every sign-out/revocation path wipes all notifications, badges, and device push keys, and iPad renders **User Settings → Notifications** cleanly in Light and Dark mode in Flat Architectural (`ADR-0035`).

### Procedure

1. **OS notification permission toggled off:** disable notifications for Outpost in iOS Settings (iPhone) and Android App Info (Galaxy S10+). Reopen Outpost → **User Settings → Notifications**:
   - Confirm Row 1 of the diagnostic checklist flags OS permission off with a direct **Open Settings** button.
   - Confirm the Instance marks `os_notifications_enabled = false` for that device (stopping `HIGH`-priority FCM sends on Android while off).
   - Re-enable OS notifications, return to Outpost, and confirm Row 1 clears and pushes resume.
2. **Per-device push switch:** in **User Settings → Notifications** on iPad, turn off notifications for **This device** only. Send a new email: confirm iPhone and Galaxy S10+ notify while iPad stays silent. Turn iPad's switch back on.
3. **Local sign-out wipe:** on iPhone and Galaxy S10+, leave at least one delivered Outpost notification in the shade, a non-zero `Count` badge on the home screen, and (if testing with push off briefly) a scheduled local reminder. Sign out locally from **User Settings**:
   - Confirm all delivered Outpost notifications disappear from the notification shade immediately.
   - Confirm the home screen app icon badge resets to `0`.
   - Confirm no scheduled local alert fires after sign-out.
   - Confirm the device disappears from **"Devices signed up for notifications"** on desktop Chromium (and the Instance unregisters its token hash at the `Push Relay`).
   - Sign back in and confirm a fresh ECDSA P-256 device keypair registers cleanly (confirming the old key was wiped).
4. **Remote revocation wipe (`401` path):** leave a delivered Outpost notification and non-zero badge on one phone, then revoke that device from desktop Chromium (**User Settings → Security → Signed-in devices**).
   - Send a new email before opening the phone if a short race occurs, or tap the existing notification / open Outpost: confirm any `401` hydration shows `"Sign in to view."` (never `"Open Outpost to view."`), and opening/tapping runs full local wipe — clearing all delivered/scheduled notifications, resetting the badge to `0`, wiping the local push key, and returning to sign-in.
5. **iPad Flat Architectural Light/Dark appearance (iPad only):** native tablets lock exclusively to **Flat Architectural** (`ADR-0035`) rather than the three desktop web `Surface style`s. Switch **Settings → Appearance** between **Light** and **Dark** mode and inspect **User Settings → Notifications** (diagnostic checklist, `badge_mode`, category switches, and unified device list). Confirm Flat Architectural renders cleanly in both modes with no clipped text, low contrast, or missing dividers.

### Expected results

- [ ] Turning OS notifications off surfaces Row 1 with a direct fix action and stops `HIGH`-priority FCM delivery until re-enabled.
- [ ] Per-device switch silences only that device without affecting other signed-in devices.
- [ ] Local sign-out and remote device revocation cancel all scheduled local alerts, clear delivered OS notifications, reset the home screen badge to `0`, wipe the local device push key, and remove the device from the Instance and `Push Relay`.
- [ ] iPad **User Settings → Notifications** looks clean in Light and Dark mode in Flat Architectural (`ADR-0035`).

---

## Report Template for `#1187`

Copy this into a comment on `#1187`:

```markdown
### Wave 4 Real-Device Verification Results (`spec/1161-mobile-wave-4` @ `<commit-sha>`)

- **iPhone:** `<model>`, iOS `<version>` — TestFlight Internal build `<version (build)>`
- **iPad:** `<model>`, iPadOS `<version>` — TestFlight Internal build `<version (build)>`
- **Android phone:** Galaxy S10+, Android 11 (plus `<optional second device>`) — Google Play Internal build `<version (build)>`
- **Instance:** `<version / commit>` over HTTPS
- **Push Relay:** `https://push.outpost.tumbleweedlabs.com` @ `<relay-version / commit>`

| # | Check | iPhone | iPad | Android (Galaxy S10+ / Android 11) | Notes |
| - | ----- | ------ | ---- | ---------------------------------- | ----- |
| 1 | Signed store installs, Admin enrollment, ECDSA P-256 registration & challenge, unified device list | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 2 | Live zero-content APNs/FCM (4 triggers), locked iOS NSE hydration, Android Doze & 4 channels, foreground suppression, offline fallback, relay zero-content audit | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 3 | Notification tap routing (background, cold launch, fallback tap, deleted item) | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 4 | Cross-device dismissal (web, iPhone, iPad, Android, external IMAP client, >10 bulk burst) | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 5 | Local reminder alerts with mobile push off (category switches, cancel on dismiss, no mail polling, zero duplicates on re-enable) | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 6 | `badge_mode` (`Count`, `Dot` + iPhone help text, `Off`) | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 7 | OS permission off, per-device switch, local sign-out & remote revocation wipe, iPad Flat Architectural Light/Dark appearance | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
```
