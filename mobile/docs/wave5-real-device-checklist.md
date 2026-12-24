# Real-Device Verification Checklist (Wave 5 — Public Store Release)

Manual verification checklist across **four physical devices** — **iPhone**, **iPad**, **Android phone**, and **Android tablet** — covering Spec `#1231` (Wave 5): web-to-app handoffs (iOS Safari Smart App Banner, Android `intent://` bar, and Connect mobile app store links), System Share Sheet (iOS `OutpostShareExtension` & Android `OutpostShareActivity`), native Files app Drive integration (iOS `OutpostFileProvider` & Android `OutpostDocumentsProvider`), external deep links, Default Mail App (`mailto:`), `.ics` / `.vcf` / `webcal://` import and subscription sheets, `App Lock` + privacy shield, **explicit Android Release build verification of `#1103`**, tablet Flat Architectural parity, and complete sign-out / revocation teardown.

Automated suites cover Go server contracts, Playwright web handoffs, Swift & Gradle native unit tests, Jest/RNTL UI and primitive guardrails, live TLS integration (`wave5-os-integration.test.ts`), and real-server Showcase Maestro E2E on simulators/emulators. This checklist covers what only signed **Release** builds on physical hardware can prove before cutting `mobile-v1.0.0` and submitting publicly to the Apple App Store and Google Play.

---

## Prerequisites

1. **Signed Release builds installed on all four physical devices** (NOT debug/Metro builds):
   - **iPhone** (iOS 16+): TestFlight build from the Wave 5 / `1.0.0` release candidate (with `OutpostNotificationService`, `OutpostShareExtension`, and `OutpostFileProvider` signed; verify `iosMailClient` / `V4FM4KPRF5` is active once approved and confirm `iosNotificationFiltering` stays `false` — Apple declined `28HV8QA45M` and standard zero-content NSE hydration works without it).
   - **iPad** (iPadOS 16+): same TestFlight build.
   - **Android phone** (e.g., Galaxy S10+ / Android 11+ or newer): Google Play Internal/Closed Testing **Release** `.aab` install.
   - **Android tablet**: Google Play Internal/Closed Testing **Release** `.aab` install.
2. **Live HTTPS Outpost `Instance` running server `v1.0.5+`** (for example, the upgraded Showcase Review `Instance` over public HTTPS+IPv6 or a compiled `outpost` binary behind Tailscale Serve — **not** `make dev` Vite, because the iOS Smart App Banner `<meta>` is injected by Go's `SPAHandler`), seeded with the Showcase Workspace (`cmd/outpost-seed -showcase`), with:
   - Both a **Local Disk** Workspace and (if testing S3) an **S3 `Storage Backend`** Workspace (or S3 test `Instance`) available.
   - At least one **public `Share Link`** (`/s/<token>`) active.
   - Sample `.ics` calendar file and `.vcf` contact file saved on each device (or sent via email/AirDrop/Drive) for Check 4.
3. **Optional older-server verification (`v1.0.4`):** A `v1.0.4` `Instance` (lacking `drive_write_etag` and `scratchpad_append`) available to verify the read-only Files app capability gate (`"Needs Outpost server 1.0.5 or later"`).

---

## Check 1: Web-to-App Handoff (iOS Smart App Banner, Android `intent://` Bar & Store Links)

**Goal:** Verify authenticated mobile browsers hand off cleanly to the exact item in the native app, while unauthenticated routes, `/s/<token>` `Share Link`s, and desktop browsers stay clean.

### Procedure

1. **Web Connect mobile app store links (desktop + phone browser):** Sign in to the `v1.0.5+` `Instance` in a browser and open **User Settings → Security → Connect mobile app**:
   - Confirm compact **App Store** (`https://apps.apple.com/app/id6850414235`) and **Google Play** (`https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost`) links render cleanly beside the QR code across desktop Surface styles (`Inset & Cards`, `Inset & Flat`, `Flat Architectural`) and Phone look in Light and Dark modes.
2. **iOS Safari Smart App Banner (iPhone & iPad):**
   - Open your signed-in `Instance` in **Safari** on iPhone and iPad, navigate to a specific Email thread, Note, or `Task`.
   - Confirm Apple's native Smart App Banner appears at the top (`OPEN` when Outpost is installed). Tap **OPEN** and confirm Outpost opens straight to that exact item.
   - Open `/login`, `/setup`, and a public `/s/<token>` `Share Link` in a private Safari tab: confirm the Smart App Banner does **not** appear.
3. **Android mobile-web `intent://` bar (Android phone & Android tablet):**
   - Open your signed-in `Instance` in **Chrome** on Android phone and Android tablet.
   - Confirm the compact **"Open in Outpost"** top bar appears on Workspace routes, updates its target URL as you navigate across Apps/items, and opens the exact item in the Outpost app on tap without any unknown-scheme error.
   - Tap the dismiss button on the bar, reload the page, and confirm dismissal persists (`localStorage`).
   - Open a public `/s/<token>` `Share Link` and a signed-out `/login` page (and inspect desktop Chrome): confirm the bar never renders on any of them.

### Expected results

- [ ] App Store and Google Play links appear and work inside web **User Settings → Security → Connect mobile app**.
- [ ] iOS Safari Smart App Banner opens the exact Workspace item on iPhone and iPad and is absent on `/s/<token>`, `/login`, and `/setup`.
- [ ] Android Chrome `"Open in Outpost"` `intent://` bar stays in sync on navigation, opens the exact item, persists dismissal, and is absent on `/s/<token>`, unauthenticated routes, and desktop.

---

## Check 2: System Share Sheet (iOS `OutpostShareExtension` & Android `OutpostShareActivity`)

**Goal:** Verify sharing files, photos, videos, URLs, and plain text from third-party apps works online and offline, enforces `App Lock` Drive-folder privacy, and never opens app SQLite databases.

### Procedure

1. **Signed-out guard:** Before signing in (or after signing out on one test run), share a photo or link to Outpost from Photos/Safari/Chrome. Confirm the Share Sheet displays `"Sign in to Outpost first"` with an **"Open Outpost"** button rather than failing silently. Sign in to the `v1.0.5+` `Instance` on all four devices before continuing.
2. **Photos / videos / files → Upload to Drive:**
   - From Apple Photos / Android Photos or Files, share a photo, a larger video (>10 MB), and a PDF to Outpost → **Upload to Drive**.
   - Pick a non-root folder from the cached folder tree, confirm immediate dismissal, and open Outpost → Transfers sheet: confirm the background `tus` upload progresses and completes in that folder.
   - Share a second file with the same name into the same folder: confirm `collision=keep_both` creates a numbered copy rather than overwriting.
   - Share another file and confirm the folder picker defaults to your last-used folder.
3. **Files / URLs / text → Attach / Draft in Mail:**
   - Share a photo/file and separately share a URL/text snippet into **Attach / Draft in Mail**: confirm Outpost opens its native Mail composer pre-populated with the attachment or body text.
4. **URLs / plain text → Append to `Scratchpad`, New Note, Quick-add `Task`:**
   - Share a URL or plain text to **Append to `Scratchpad`** (confirm newline-clean append without leaving the source app), **New Note**, and **Quick-add `Task`** (confirm creation in the Inbox `Stage`).
5. **Promoted URL routes:**
   - Copy/share a signed-in `Instance` Workspace URL (e.g., from Chrome on iOS or an in-app browser): confirm **"Open in Outpost"** is promoted at the top of the Share Sheet and jumps directly to that item.
   - Share a `webcal://` or `webcals://` URL: confirm **"Subscribe to Calendar"** is offered and opens Outpost's subscription sheet.
   - Share an `.ics` or `.vcf` file: confirm it hands off to **Import to Calendar** or **Import to Contacts**.
6. **Offline capture & replay:**
   - Enable Airplane Mode on iPhone and Android phone. Share a text note to **Append to `Scratchpad`** and a `Task` to **Quick-add `Task`**: confirm `"Saved offline — will sync when online"` appears and the Share Sheet dismisses cleanly.
   - Re-enable connectivity and open Outpost: confirm captures ingest idempotently into `Pending Changes` and sync without duplicates (and verify on a simulated/aged >24h `Scratchpad` capture if tested, or via automated suite, that >24h captures wait for confirmation).
7. **`App Lock` Share Sheet privacy:**
   - Enable `App Lock` (Check 5), lock/background Outpost, and invoke the Share Sheet from Photos: confirm cached Drive folder names are hidden behind biometric/passcode unlock (with `"Save to Drive (root)"` available safely before unlocking), and unlocking reveals the folder tree.

### Expected results

- [ ] Signed-out Share Sheet shows `"Sign in to Outpost first"` + **"Open Outpost"**.
- [ ] Files, photos, and videos upload in the background via `tus` (`collision=keep_both`), appear in Transfers, and remember last-used folder.
- [ ] Mail attach/draft, `Scratchpad` append, New Note, and Inbox `Task` quick-add work cleanly online and queue durably offline (`"Saved offline — will sync when online"`).
- [ ] Signed-in `Instance` URLs promote **"Open in Outpost"**; `webcal://` offers **"Subscribe to Calendar"**; `.ics`/`.vcf` route to import sheets.
- [ ] With `App Lock` enabled, Share Sheet hides Drive folder names until biometric/passcode unlock.

---

## Check 3: Native Files App Drive Integration (`OutpostFileProvider` & `OutpostDocumentsProvider`)

**Goal:** Prove full read-write Drive access inside Apple Files and Android Files/SAF on Local Disk (and S3 where available), offline file-save replay vs. online-only structural mutations, read-only fallback on `v1.0.4`, and clean teardown.

### Procedure

1. **Enable toggle (`User Settings → Storage`):**
   - On all four devices, open **User Settings → Storage** and turn **"Drive in Files app"** **On**.
   - On iPhone & iPad: open Apple **Files → Browse → Locations** and confirm **Outpost** appears.
   - On Android phone & Android tablet: open the Android **Files** app (or a third-party app's SAF document picker) and confirm **Outpost** appears as a storage root.
2. **Browse, open & edit in place:**
   - Browse folders and confirm thumbnails load where available and fall back smoothly to OS icons when unavailable.
   - Open a Markdown or plain-text file from Outpost Drive in Apple Files / Pages / Text editor (iOS) or an Android editor (Android), edit it, and save in place: confirm the server receives the updated content with `If-Match` (`write_etag` / `X-Outpost-Write-ETag`) and zero spurious `412` duplicates.
   - On **Android**, force-close the Outpost app first, then edit and save a Drive file from an external editor via `OutpostDocumentsProvider`: confirm the write stages durably and uploads cleanly with Outpost closed.
3. **Save/Copy in, create folder, rename, move, delete-to-Trash:**
   - Save or copy a new file into Outpost Drive from another app.
   - Create a new folder, rename a file, move a file between folders, and delete a file: confirm deletion moves the item to **Outpost Trash** (visible inside Outpost's Drive Trash view, while Trash browsing stays in-app).
   - *(If testing against an S3 `Storage Backend`)*: verify rename/move/trash `202 Accepted` async jobs complete smoothly.
4. **Main-app freshness (iOS `signalEnumerator`):**
   - Upload or rename a file inside the Outpost iOS app (or from desktop web while Outpost is open): switch to Apple Files and confirm the Outpost folder updates cleanly.
5. **Offline policy (file saves vs. structural mutations):**
   - Enable Airplane Mode on iPhone and Android phone.
   - Try to **rename**, **move**, or **delete** an item in the Files app: confirm an immediate, clear offline error (no silent queuing).
   - **Edit and save** an already-opened file while offline: confirm the save succeeds locally and queues.
   - *Conflict test:* while the phone is still offline, edit the same file on desktop web so the remote version diverges; reconnect the phone and confirm the queued save detects the `412` divergence and uploads a numbered `collision=keep_both` conflict copy without losing either edit.
   - *Identical-bytes test (optional):* confirm a `412` where local and remote bytes match does not create a duplicate.
6. **Older-server read-only gate (`v1.0.4`, if available):**
   - Point one device at a `v1.0.4` `Instance` lacking `drive_write_etag`: confirm **User Settings → Storage** shows `"Needs Outpost server 1.0.5 or later"` and the Files app stays cleanly read-only (no `412` failures or duplicate copies).
7. **Disable toggle:**
   - Turn **"Drive in Files app"** **Off** in **User Settings → Storage** and confirm Outpost disappears from Apple Files / Android Files roots. Turn it back **On** for Check 7 teardown testing.

### Expected results

- [ ] `"Drive in Files app"` toggle registers and removes Outpost in Apple Files (iPhone & iPad) and Android Files/SAF (Android phone & tablet).
- [ ] Browse, open, edit-in-place (`write_etag` / `X-Outpost-Write-ETag`), Save/Copy in, create folder, rename, move, and delete-to-Trash all work cleanly (including Android writes with Outpost closed).
- [ ] Offline rename/move/delete fail immediately with a clear offline error; offline file saves queue and replay on reconnect with content-checked `412` → `collision=keep_both` conflict copies on true divergence.
- [ ] Older `v1.0.4` `Instance` stays read-only and displays `"Needs Outpost server 1.0.5 or later"`.

---

## Check 4: Deep Links, Default Mail App (`mailto:`), `.ics` / `.vcf` Import & `webcal://`

**Goal:** Confirm OS URL routing, in-app `Instance` link interception, Default Mail App `mailto:` handoff, and all three shared `AsyncImportSheet` flows work end-to-end on all four devices.

### Procedure

1. **Canonical deep links (`com.tumbleweedlabs.outpost://open?path=...&instance=...`):**
   - Trigger deep links to a Mail thread, Calendar event, `Task`, Note, Drive item, and Contact from both **warm background** and **cold launch** (after force-quitting Outpost): confirm each lands on the exact target.
   - Trigger a link whose `instance=` origin does not match your signed-in `Instance`: confirm a clear mismatch toast notice and no unintended navigation.
2. **In-app `Instance` HTTPS interception vs. `/s/<token>`:**
   - Inside Outpost (Mail body, Note Markdown, Task description, Calendar event), tap an `https://` Workspace link to your signed-in `Instance`: confirm it opens directly inside Outpost.
   - Tap a public `/s/<token>` `Share Link`: confirm it opens in the system browser (Safari / Chrome), not inside an unauthenticated native viewer.
3. **Default Mail App (`mailto:`):**
   - **Android phone & tablet:** Open Android Settings → Default apps → Mail (or tap any `mailto:` link in Chrome/Notes) and choose Outpost as Default Mail App. Tap a `mailto:alex@example.com?subject=Hello&body=Test` link and confirm Outpost opens its native Mail composer pre-filled with To, Subject, and Body.
   - **iPhone & iPad (once `V4FM4KPRF5` / `iosMailClient: true` is active):** Open iOS Settings → Apps → Default Apps → Email, select **Outpost**, then tap a `mailto:` link in Safari or Contacts and confirm Outpost's native Mail composer opens pre-filled.
4. **`.ics` Import to Calendar:**
   - Open a local `.ics` file in Outpost (from Files / Mail / Share Sheet): confirm the shared **Import to Calendar** sheet previews events, lets you pick a destination calendar via `WritableCalendarPicker` and duplicate policy, tracks `202 Accepted` job progress with `AnimatedProgressBar`, refreshes Calendar, and announces completion via `ToastHost`.
5. **`.vcf` Import to Contacts:**
   - Open a local `.vcf` file in Outpost: confirm the shared **Import to Contacts** sheet previews contacts, lets you pick a destination Address Book via `WritableAddressBookPicker` and duplicate policy, tracks `202` progress, refreshes Contacts, and announces completion via `ToastHost`.
6. **`webcal://` / `webcals://` Subscribe to Calendar:**
   - On Android, tap a `webcal://` link in Chrome; on iOS, tap a `webcal://` link inside Outpost or share it via the Share Sheet: confirm **Subscribe to Calendar** tests the feed, displays event count and editable name, subscribes via the async job endpoint, and refreshes Calendars.

### Expected results

- [ ] `com.tumbleweedlabs.outpost://open?path=...&instance=...` routes accurately from cold start and warm resume, and rejects mismatched `instance` origins cleanly.
- [ ] In-app signed-in `Instance` HTTPS links open in-app; `/s/<token>` `Share Link`s open in the system browser.
- [ ] `mailto:` Default Mail App works on Android (and on iOS once `V4FM4KPRF5` / `iosMailClient` is enabled).
- [ ] `.ics` Calendar import, `.vcf` Contacts import, and `webcal://` subscription all run cleanly through `AsyncImportSheet` with `WritableCalendarPicker` / `WritableAddressBookPicker`, `AnimatedProgressBar`, and `ToastHost`.

---

## Check 5: `App Lock` & Privacy Shield

**Goal:** Verify opt-in biometric/passcode `App Lock` protects the app screen, shields the OS app switcher, defers incoming routes and file hand-offs durably until unlock, and never breaks background push or uploads.

### Procedure

1. **Default-off & enablement (`User Settings → Security`):**
   - Confirm **App Lock** is **Off** by default.
   - Confirm the one-line disclosure reads: *"App Lock guards the Outpost app screen. Access to Drive through the Files app follows your device unlock."*
   - Toggle **App Lock** **On**: confirm Outpost requires a live Face ID / Touch ID / Android Biometrics (or device passcode) verification before turning on, and cancelling verification leaves it **Off**.
   - Test the **Lock timeout** picker (`Immediately`, `1 minute`, `5 minutes`, `15 minutes`) via `SwipeDismissSheet`; set to **`Immediately`** for the checks below.
2. **Privacy shield & Android `FLAG_SECURE`:**
   - Switch to the OS app switcher on all four devices: confirm Outpost immediately renders its opaque branded privacy shield with zero `Workspace` content visible.
   - On **Android phone & Android tablet**, try taking a system screenshot while `App Lock` is enabled: confirm `FLAG_SECURE` blocks screenshots and recents thumbnails. Turn `App Lock` off briefly and confirm screenshots work again, then re-enable `App Lock`.
3. **Unlock & deferred routing:**
   - Return to Outpost from background (and from cold launch): confirm biometric/passcode prompt appears and unlocks smoothly (including device passcode fallback).
   - While Outpost is locked/backgrounded, trigger:
     - a notification tap or deep link (`com.tumbleweedlabs.outpost://open?...`),
     - a `mailto:` link, and
     - a Share Sheet Mail attachment or opened `.ics` / `.vcf` file.
   - Confirm Outpost shows the lock screen first (zero content leak) and navigates straight to the pending route/sheet immediately after unlock.
   - *Kill-while-locked durability:* open an `.ics` or `.vcf` file or Share Sheet hand-off while locked, force-quit Outpost before unlocking, relaunch and unlock: confirm the durably copied file hand-off is not lost.
4. **Background work unaffected:**
   - With `App Lock` enabled and Outpost backgrounded/locked, confirm a background Drive `tus` upload finishes and (if mobile push is enabled) push hydration continues normally.

### Expected results

- [ ] `App Lock` is off by default, requires biometric/passcode verification to enable, displays the Files-app disclosure, and honors all four timeout choices.
- [ ] App switcher shows an immediate opaque privacy shield on all four devices; Android `FLAG_SECURE` blocks screenshots and recents thumbnails only while `App Lock` is enabled.
- [ ] Notification taps, deep links, `mailto:`, Share hand-offs, and copied-in `.ics`/`.vcf` files defer cleanly behind `App Lock` and survive OS kill while locked.
- [ ] Background uploads and push hydration continue working while `App Lock` is enabled.

---

## Check 6: Android Release Build Verification of `#1103` & Tablet Flat Architectural Parity

**Goal:** Explicitly verify `#1103` is closed on **signed Android Release builds** (both Android phone and Android tablet) and confirm Wave 5 tablet layouts honor Flat Architectural and landscape phone ergonomics.

### Procedure

1. **`#1103` Mail tab re-tap stress test (Android phone & Android tablet — Release build ONLY):**
   - Confirm you are running the signed Google Play **Release** `.aab` build (not a debug/Metro build).
   - Open **Email**, scroll down inside `All Inboxes`, then switch into each filtered view in turn:
     1. A single `Mail Account`,
     2. A specific mail folder,
     3. `Snoozed`,
     4. `Starred`,
     5. `Drafts`,
     6. `Follow-ups`.
   - From each filtered view (after scrolling down the list), tap the **Email** tab again (bottom tab bar on Android phone; left `Navigation Rail` on Android tablet).
   - Repeat switching between filtered views and re-tapping Email at least 10 times rapidly.
   - Confirm every re-tap smoothly returns to `All Inboxes` scrolled to the top with **zero** Fabric `ReactClippingViewManager` `IndexOutOfBoundsException` crash, blank list, or frozen scroll. Once confirmed on both physical Android Release devices, `#1103` is verified ready to close.
2. **Tablet Flat Architectural & Workbench check (iPad & Android tablet):**
   - Inspect all new Wave 5 screens and sheets (`User Settings → Security` App Lock & timeout sheet, `User Settings → Storage` Drive in Files app, `AsyncImportSheet` for `.ics`/`.vcf`/`webcal://`, `WritableAddressBookPicker`) in **Light** and **Dark** modes on both iPad and Android tablet.
   - Confirm strictly **Flat Architectural** framing (no leaked desktop `Inset & Cards` outer card framing), clean `Navigation Rail` (`56pt` icons-only with hold-to-scrub labels), and intact wide-tablet (`≥1024pt`) pinned vs. floating `Workbench` transitions.
3. **Landscape phone check (iPhone & Android phone):**
   - Rotate phones sideways on Wave 5 Settings and import sheets: confirm the slim left icon-only tab strip stays clear of the camera cut-out and sheets remain usable.

### Expected results

- [ ] **`#1103` verified on physical Android Release build (phone & tablet):** Mail tab re-tap from every filtered view returns smoothly to `All Inboxes` scrolled to top with zero crash or blank list (`#1103` ready to close).
- [ ] iPad and Android tablet render all Wave 5 screens/sheets strictly in **Flat Architectural** (Light & Dark) with intact `Navigation Rail` and `Workbench`.
- [ ] Sideways phone layout remains clean across Wave 5 screens and sheets.

---

## Check 7: Sign-Out, Remote Revocation & Post-Wipe Hygiene

**Goal:** Confirm both local sign-out and remote device revocation cleanly remove Outpost from the native Files app, wipe all Share/intake/upload staging, and reset `App Lock` across all four devices.

### Procedure

1. Leave **"Drive in Files app"** enabled, **`App Lock`** enabled, and (on one device) an active or recently completed Share Sheet capture/upload.
2. **Local sign-out** (on iPhone & Android phone) and **remote device revocation** from desktop web **User Settings → Security → Signed-in devices** (on iPad & Android tablet):
   - Open Apple **Files** (iPhone & iPad) and Android **Files** (Android phone & tablet): confirm **Outpost** is removed immediately from storage roots and any stale document handle returns an authentication error (`NSFileProviderError.notAuthenticated` / `AuthenticationRequiredException`).
   - Invoke the **Share Sheet** from another app: confirm `"Sign in to Outpost first"` appears and no cached Drive folder names remain.
   - Re-open Outpost: confirm `App Lock` is reset (sign-in screen shows immediately without asking for the old lock), and signing back in (including as a different account if tested) never replays stale captures or leaks files from the prior session.

### Expected results

- [ ] Local sign-out and remote revocation remove Outpost Drive from Apple Files and Android Files roots immediately.
- [ ] Share Sheet hand-offs, Drive folder snapshots, `.ics`/`.vcf` intake files, and `outpost-tus` extension staging are wiped completely and in-flight extension uploads abort cleanly.
- [ ] `App Lock` resets cleanly on terminal wipe, and stale handles fail closed with authentication errors.

---

## Report Template for Wave 5 Store Submission & Physical-Device QA Gate

Copy this into the Wave 5 physical-device QA / store-release tracking issue:

```markdown
### Wave 5 Physical-Device Verification Results (`mobile-v1.0.0` @ `<commit-sha>`)

- **iPhone:** `<model>`, iOS `<version>` — TestFlight build `<version (build)>`
- **iPad:** `<model>`, iPadOS `<version>` — TestFlight build `<version (build)>`
- **Android phone:** `<model>`, Android `<version>` — Google Play Release `.aab` build `<version (build)>`
- **Android tablet:** `<model>`, Android `<version>` — Google Play Release `.aab` build `<version (build)>`
- **Instance:** `v1.0.5+` (`<commit / URL>`) over HTTPS + IPv6 (plus optional `v1.0.4` read-only check)
- **Apple Entitlements:** `V4FM4KPRF5` (`iosMailClient`): `<true/false>` | `iosNotificationFiltering`: `false` (declined/unused — `28HV8QA45M`)
- **`#1103` Android Release Build Sign-Off:** PASS / FAIL (verified on physical Android phone + tablet Release `.aab` — ready to close `#1103`)

| # | Check | iPhone | iPad | Android Phone | Android Tablet | Notes |
| - | ----- | ------ | ---- | ------------- | -------------- | ----- |
| 1 | Web-to-app handoffs (iOS Smart App Banner, Android `intent://` bar, Connect mobile app links) | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 2 | System Share Sheet (Drive `tus`, Mail, `Scratchpad`, Notes, Tasks, promoted URLs, offline hand-off, `App Lock` folder hiding) | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 3 | Native Files app Drive integration (edit-in-place `write_etag`, structural ops, offline save replay vs. online-only structural error, Android closed-app write, `v1.0.4` read-only) | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 4 | Deep links (`open?path=&instance=`), in-app HTTPS vs `/s/<token>`, Default Mail App (`mailto:`), `.ics` / `.vcf` / `webcal://` `AsyncImportSheet` | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 5 | `App Lock` (opt-in verify, timeouts, disclosure, privacy shield, Android `FLAG_SECURE`, deferred routes & kill-while-locked file survival) | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 6 | `#1103` Android Release build Mail tab re-tap + tablet Flat Architectural & landscape phone parity | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 7 | Local sign-out & remote revocation teardown (Files removal, Share/tus/intake wipe, `App Lock` reset) | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
```
