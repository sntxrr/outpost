# Real-Device Verification Checklist (Wave 1 — `#1097`)

Manual verification procedure for a physical **iPhone** (iOS), a physical **Android phone**, and a tablet (**iPad** / Android tablet), covering all Wave 1 Email, Contacts, `Unified Search`, Tiptap Expo DOM composer, offline queued send, and Android App-switching performance checks for Spec `#1077`.

Record observed results and pass/fail status in a comment on GitHub issue `#1097`, then apply the `on-spec-branch` label once all checks pass (keeping `#1097` open until the Wave 1 spec PR merges).

---

## Prerequisites

1. **Trusted HTTPS Outpost Instance** running on the `spec/1077-mobile-wave-1` branch (for example, exposed over Tailscale Serve `https://<mac>.<tailnet>.ts.net:<port>` so both phones verify TLS cleanly), seeded or connected with:
   - At least one IMAP/SMTP `Mail Account` containing a real-newsletter corpus (wide HTML table newsletter, lazy-image newsletter, very tall 5,000+ px newsletter, short 2-line email, a near-48 MiB inline-image message, an email with a list-unsubscribe header, an incoming `.ics` meeting invitation, and older uncached mail on the IMAP server for remote search).
   - At least two `Address Book`s (one writable local book and one read-only/synced book with distinct colors), `Contact Group`s, and enough Contacts spanning `A–Z` and `#` (including one Contact with multiple phone numbers and multiple email addresses).
2. **Android release build** for Check 1 performance benchmarking (never benchmark on a debug / Metro dev-client build — Hermes dev-mode checks and Metro bridge overhead skew frame timings):
   - Production-variant release build (`com.tumbleweedlabs.outpost`):
     ```sh
     APP_VARIANT=production npm --prefix mobile run prebuild
     APP_VARIANT=production npx --prefix mobile expo run:android --variant release --device
     ```
   - Or development-variant release build (`com.tumbleweedlabs.outpost.dev`) when testing alongside Dev Diagnostics:
     ```sh
     APP_VARIANT=development npm --prefix mobile run prebuild
     APP_VARIANT=development npx --prefix mobile expo run:android --variant release --device
     ```
3. **Physical device serials**: confirm the target Android device serial via `adb devices` and export `ANDROID_SERIAL` and `PKG` (`com.tumbleweedlabs.outpost` or `com.tumbleweedlabs.outpost.dev`) so `adb` commands target the physical phone unambiguously.
4. **iPhone & iPad builds**: install the matching Wave 1 development or release build via Xcode (`npx --prefix mobile expo run:ios --device`) on the physical iPhone and iPad, and pair a Bluetooth/Smart Keyboard to the tablet for `Cmd+K` / `Ctrl+K` testing.

---

## Check 1: Android App-switching latency (`#1082` — 2026-12-19 addendum)

**Goal:** Confirm that keeping the six-App tabs attached on Android (`detachInactiveScreens={false}`), splitting `activeRoute` and tab-reselect signals out of `ShellContext` with frozen inactive tab scenes, stabilizing `TabsLayout` `screenOptions`, and switching tabs directly via `JUMP_TO` eliminate the **80–450 ms UI-thread / input-latency spikes (~77% janky frames)** previously observed on a physical Galaxy S10+ (`SM-G975U`, Android 11) while GPU time stays ≤ 11 ms.

### Procedure (run on physical Android phone on a release build)

1. Set your target device and package ID:
   ```sh
   export ANDROID_SERIAL=<physical-android-serial>   # from `adb devices`
   export PKG=com.tumbleweedlabs.outpost             # or com.tumbleweedlabs.outpost.dev
   ```
2. **Capture the "Before" baseline** (on the pre-`#1082` Wave 0 / `main` release build, if not already recorded for this device):
   - Launch Outpost, sign in, and **warm up all six Apps once** (`Email → Calendar → Contacts → Tasks → Drive → Notes → Email`) so lazy tab mounting is excluded from steady-state switching timings.
   - Reset `gfxinfo` counters immediately before the test loop:
     ```sh
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" reset
     ```
   - Execute a steady **3-cycle switching run** across all six Apps (`Email → Calendar → Contacts → Tasks → Drive → Notes → Email`, 18 tab switches total at ~1 tap/second, plus 2 re-taps on an already-active tab while viewing a thread/item detail to verify pop-to-root reselect).
   - Dump summary frame metrics and full frame timings immediately after the run:
     ```sh
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" | tee gfxinfo-before-summary.txt
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" framestats > gfxinfo-before-framestats.txt
     ```
3. **Capture the "After" measurement** (on the `spec/1077-mobile-wave-1` release build containing `#1082`):
   - Install and launch the matching release build on the same physical Android phone.
   - Sign in and warm up all six Apps once (`Email → Calendar → Contacts → Tasks → Drive → Notes → Email`).
   - Scroll down inside **Email** and **Contacts** (or **Tasks**) to verify scroll-position preservation across tab switches.
   - Reset `gfxinfo` counters:
     ```sh
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" reset
     ```
   - Repeat the identical **3-cycle switching run** (18 tab switches at ~1 tap/second + 2 active-tab re-taps).
   - Also spot-check sideways phone icon-strip switching (rotate to landscape and tap through all 6 Apps).
   - Dump summary frame metrics and full frame timings:
     ```sh
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" | tee gfxinfo-after-summary.txt
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" framestats > gfxinfo-after-framestats.txt
     ```
4. **Compare key `dumpsys gfxinfo` fields** between `gfxinfo-before-summary.txt` and `gfxinfo-after-summary.txt`:
   - `Total frames rendered`
   - `Janky frames: <N> (<pct>%)`
   - `50th percentile`, `90th percentile`, `95th percentile`, `99th percentile` (ms)
   - `Number High input latency`
   - `Number Slow UI thread`
   - `Number Slow bitmap uploads` / `Number Slow issue draw commands`

### Expected Results

- [ ] The 80–450 ms Fragment-teardown UI-thread / input-latency spikes are eliminated in `gfxinfo-after-summary.txt` (`Number Slow UI thread` and `95th`/`99th percentile` drop sharply compared to the ~77% janky-frame baseline).
- [ ] Switching across all six Apps feels immediate in both upright bottom-bar and sideways icon-strip modes with no visible flash or layout hitch.
- [ ] Returning to a previously scrolled App preserves its scroll offset (confirming tabs remain attached without Android `Fragment` teardown).
- [ ] Tapping the already-active tab still pops an open detail view (e.g., Email thread or Contact detail) back to the list cleanly without re-rendering inactive tabs.

---

## Check 2: `MailHtmlWebView` real-newsletter rendering (`#1083`, `#1092`, ADR-0034)

**Goal:** Verify sandboxed, JavaScript-disabled HTML mail rendering, single-scroll auto-sizing, scale-to-fit, in-pane pinch-to-zoom, privacy firewall, and reader chrome on both a physical **iPhone** and a physical **Android phone**.

### Procedure (run on both physical iPhone and physical Android phone)

1. **Newsletter corpus & single-scroll sizing:**
   - Open a **wide-table newsletter** (≥ 600–800 px fixed-width table), a **lazy-image newsletter**, a **very tall newsletter** (≥ 5,000 px), and a **short 2-line email**.
   - Scroll from top header through the HTML body down to attachments / bottom actions.
   - Confirm there are **zero nested vertical scrollbars** inside the HTML pane and no awkward blank void beneath short messages.
2. **In-pane pinch-to-zoom & `"Reset zoom"`:**
   - On the wide-table newsletter, pinch-zoom into the HTML body.
   - Confirm the email headers, subject bar, and 5-slot phone thumb bar stay locked at `1×` while only the HTML pane zooms, and a **`"Reset zoom"`** chip appears and resets the scale cleanly when tapped.
3. **Near-48 MiB inline-image message (`cid:` → `data:` boundary):**
   - Open the near-48 MiB inline-image email and confirm inline raster images render smoothly without crashing the JS-to-native bridge or leaking any Bearer token.
4. **Dark mode canvas & remote image privacy firewall:**
   - Switch to **Dark** mode in `User Settings → Profile & Appearance`.
   - Open an HTML newsletter from a non-allowlisted sender: confirm native reader chrome is dark while the HTML email canvas stays fixed light (`#fff`), and remote images are **blocked by default** with the remote-image banner shown.
   - Tap **"Load images"** (confirm images load cleanly through the Instance's signed image proxy / admin proxy-OFF policy); test **"Always allow sender"** on a second newsletter.
   - Enable **Airplane Mode** and open a cached HTML email: confirm the subtle **`"Offline — remote images unavailable"`** notice appears (only the `load_remote=false` version is cached).
5. **Link interception & scheme allowlist:**
   - Tap an `https://` link (opens system browser), a `mailto:` link (opens Outpost's composer pre-addressed), and a `tel:` link (opens OS dialer).
   - Verify any blocked/unsafe link scheme (`javascript:`, `file:`, `data:`) does nothing.
6. **Tall-message clipping fallback modal:**
   - On the very tall newsletter (or a message whose native height clips), confirm **`"This message may be cut off. View full message."`** appears when clipped and tapping it opens the full-screen sandboxed modal sheet where the entire newsletter scrolls cleanly.
7. **Reader actions & cards:**
   - Verify the phone **5-slot thumb action bar** replaces the 6-tab bar while reading and restores the tab bar on Back.
   - Verify an **incoming `.ics` Invite Card** (conflict hints, writable Calendar picker, Accept / Maybe / Decline, Propose new time), **Unsubscribe** (HTTP `POST` with 5-second Undo + persistent unsubscribed banner), **Follow-up Reminder** pill, **native attachment preview / Share sheet**, and **Print** from overflow.

### Expected Results

- [ ] Wide tables scale to fit, tall newsletters scroll as one continuous page with zero nested scrollbars, and near-48 MiB inline-image messages render without crash on both iPhone and Android.
- [ ] In-pane pinch-to-zoom + `"Reset zoom"` works while keeping reader headers and toolbars at `1×`.
- [ ] Dark mode keeps a light `#fff` email canvas; remote images stay blocked until allowed; offline cached mail shows `"Offline — remote images unavailable"`.
- [ ] `https://`, `mailto:`, and `tel:` links hand off cleanly and unsafe schemes are ignored.
- [ ] `"This message may be cut off. View full message."` opens the full-screen sandboxed modal sheet cleanly.

---

## Check 3: Mail Composer on real keyboards & IMEs (`#1084` amended Tiptap Expo `"use dom"`, `#1093`, ADR-0035)

**Goal:** Verify the amended first-party **Tiptap v3 Expo `"use dom"`** rich-text composer (`packages/mail-composer-core`), `<KeyboardStickyView>` native formatting toolbar, HEIC camera photo → JPEG inline `cid:` resizing, web Tiptap round-trip, and persistent Minimize bar on both a physical **iPhone** and a physical **Android phone**.

### Procedure (run on both physical iPhone and physical Android phone)

1. **Real keyboard & IME typing:**
   - Open Compose (new message) and type multi-paragraph text using iOS QuickType / swipe-typing / autocorrect on iPhone and Gboard / Samsung Keyboard predictive IME on Android (including accented characters and emoji).
   - Confirm no duplicate native iOS keyboard accessory bar appears (`hideKeyboardAccessoryView: true`), cursor positioning stays accurate, and typing feels responsive with zero stuck composition text.
2. **`<KeyboardStickyView>` formatting toolbar & nested lists:**
   - Confirm the native `<KeyboardStickyView>` formatting bar tracks directly above the software keyboard with zero gap or overlap.
   - Exercise formatting controls: **Bold**, **Italic**, **Underline**, **Strike**, **Heading**, **Bullets**, **Numbered**, **Indent / Outdent** (creating a 2–3 level nested bullet/numbered list), **Quote**, **Code**, **Link**, **Undo / Redo**, and **Signature** swap (verifying `<div data-signature="">` swaps cleanly without corrupting HTML or jumping the cursor).
   - Toggle **Plain text** mode and confirm it honors `plain_text_default` cleanly.
3. **HEIC camera photo → JPEG inline `cid:` resize & web Tiptap round-trip:**
   - On iPhone (and Android camera/gallery), insert an **inline photo** from the Camera or Photo Library (confirming iPhone `.heic` converts automatically to JPEG).
   - Tap the inserted inline image inside the Tiptap editor to reveal the contextual **`NodeSelection` resize bar**, switch across **Small (240 px)**, **Medium (480 px)**, **Large (640 px)**, and **Original**, and confirm smaller images are **never upscaled**.
   - Save the draft, open the exact same draft in the **Outpost web app's Tiptap editor**, verify that bold/headings, **nested lists**, and **inline `cid:` images** (at the chosen size) all appear intact, make an edit on web and save, then reopen the draft on mobile confirming lossless round-trip.
4. **Attachments, `"Add invite"`, Scheduled Send, and Send checks:**
   - Attach a document via the document picker; attempt to attach a file larger than `smtp_max_message_bytes` and confirm a clear inline error appears.
   - Expand **`"Add invite"`** meeting strip (pick a writable Calendar, start/end, timezone, recurrence) and verify it saves cleanly on the draft.
   - Verify local **Send checks** (e.g., typing "attached" without an attachment, or blank subject) prompt before send, and verify **Undo Send** toast appears bottom-center on online send.
5. **Minimize bar persistence across Apps:**
   - Mid-draft, tap **Minimize**.
   - Confirm the slim persistent **Minimize bar** docks directly above the bottom tab bar (phones) / bottom of the workspace column (tablets).
   - Switch from **Email → Contacts → Email**, confirm the Minimize bar stays visible and accessible, then tap it to restore the composer with full body, recipients, and attachments intact.

### Expected Results

- [ ] Real iOS and Android keyboards/IMEs type cleanly inside the pre-warmed Tiptap v3 Expo `"use dom"` composer with `<KeyboardStickyView>` toolbar locked above the keyboard.
- [ ] Nested lists (Indent/Outdent), Undo/Redo, Signature swap, and inline `cid:` images (HEIC → JPEG + Small/Medium/Large/Original without upscaling) all round-trip cleanly with the Outpost web Tiptap editor.
- [ ] Minimize bar persists cleanly above the bottom tab bar across App switches and restores the draft without data loss.

---

## Check 4: Offline queued email, ~2-hour local reminder & `calendar_invite` foreground hold (`#1088`, `#1093`, ADR-0036)

**Goal:** Verify contextual OS notification permission, durable `"Waiting to send"` local queue (distinct from server `"Outbox"`), `<24h` background send with exact-once `Idempotency-Key` safety, ~2-hour local reminder lifecycle, and `calendar_invite` foreground-only hold on both a physical **iPhone** and a physical **Android phone**.

### Procedure (run on both physical iPhone and physical Android phone)

1. **Contextual notification permission (never on launch):**
   - Start from a fresh install (or reset OS notification permission for Outpost in iOS/Android system settings).
   - Launch Outpost and sign in: confirm **no OS notification permission prompt** appears during launch or sign-in.
   - Enable **Airplane Mode**, open Mail Compose, write a short plain email to a test address, and tap **Send**.
   - Confirm Outpost asks for OS notification permission **in context** right when queuing the first offline email; allow notifications.
2. **`"Waiting to send"` queue vs. server `"Outbox"`:**
   - Open the Email `App Drawer` and confirm the queued message appears in **`"Waiting to send"`** (visibly separate from Mail's server-side `"Outbox"`), with working 1-tap **Cancel** and **Edit** buttons.
3. **Background send (`<24h`) & ~2-hour reminder cancellation:**
   - With the plain email still queued in `"Waiting to send"`, **background** Outpost (return to Home screen / lock phone), then **disable Airplane Mode**.
   - Allow Android WorkManager (network-constrained job) / iOS `BGProcessingTaskRequest` to run (or trigger background refresh on iOS if testing interactively).
   - Confirm the email is delivered **exactly once** to the recipient (verifying `Idempotency-Key` retry safety), disappears from `"Waiting to send"`, and the **~2-hour local reminder notification does NOT fire** because it was cancelled immediately on send.
4. **~2-hour local reminder firing while still waiting:**
   - Re-enable **Airplane Mode**, queue another plain email, and leave the device offline past the ~2-hour local reminder window.
   - Confirm the local notification fires reminding the User that queued email is still waiting to send.
   - Tap **Cancel** on a queued offline message and verify its scheduled local reminder is cancelled cleanly as well.
5. **`calendar_invite` foreground-only hold (ADR-0036):**
   - Enable **Airplane Mode**, compose a new email, attach a meeting via **`"Add invite"`** (`calendar_invite`), and tap **Send** to queue it.
   - Background Outpost, **disable Airplane Mode**, and wait for connectivity/background tasks to run.
   - Confirm the `calendar_invite` draft **does NOT auto-send in the background** (attendees receive zero unexpected invite emails).
   - Return Outpost to the foreground and confirm the queued invite draft prompts for explicit foreground confirmation before sending.

### Expected Results

- [ ] OS notification permission is requested strictly on the first offline queued email — never on app launch.
- [ ] `"Waiting to send"` stays distinct from server `"Outbox"`, with working 1-tap Cancel/Edit.
- [ ] Plain queued emails (`<24h`) send automatically in the background once online with zero duplicates, cancelling the ~2-hour local reminder immediately; emails still offline after ~2 hours trigger the local reminder.
- [ ] Queued drafts carrying `calendar_invite` never auto-send in the background and hold for explicit foreground confirmation.

---

## Check 5: Contacts & `App Drawer` (`#1085`, `#1094`, `#1095`)

**Goal:** Verify gesture coexistence (`App Drawer` left-edge swipe vs. Android gesture-navigation Back and bottom-bar `useNavScrub`), unified Contacts `"All Contacts"` with `A–Z` `#` haptic scrub rail, native Call/SMS/Email handoffs, `.vcf` export, and online/offline CRUD boundaries on both a physical **iPhone** and a physical **Android phone**.

### Procedure (run on both physical iPhone and physical Android phone)

1. **`App Drawer` swipe vs. Android Back & `useNavScrub`:**
   - On Android with **system gesture navigation** enabled, open Email and Contacts:
     - Swipe from the **outer screen bezel** → confirm Android's system Back gesture responds predictably without fighting `App Drawer`.
     - Swipe from the **left-edge drawer zone** (and tap the header `App Drawer` toggle button) → confirm `App Drawer` slides open smoothly without colliding with Email row left/right swipe triage.
   - Long-press and drag horizontally across the **6-App bottom tab bar** (`useNavScrub`) → confirm smooth App scrubbing with haptic ticks and accessible HUD/tooltip labels, with zero unintended drawer opens.
2. **Unified `"All Contacts"`, color bars & `A–Z` `#` scrub rail:**
   - Open **Contacts** with ≥ 2 `Address Book`s: confirm it opens to unified **`"All Contacts"`** showing 3 px left-edge `Address Book` color bars and a subtle lock icon on read-only/synced books.
   - Toggle **First / Last** sort and scrub vertically down the right-edge **`A–Z` `#` rail** → confirm smooth section jumps and tactile **haptic ticks** on each letter change on both iPhone and Android.
   - Test **multi-select bulk rules** across mixed writable + read-only contacts: Copy to Address Book enabled; Move and Delete disabled until all selected are writable; Add to Group enabled only when all selected share one writable book (with clear hint when mixed).
3. **Contact detail, native intents, `Mail VIP`, Recent Mail & `.vcf` export:**
   - Open a Contact with multiple phone numbers and email addresses:
     - Tap **Call** → confirm multi-number picker opens and selected number launches the OS dialer (`tel:`).
     - Tap **SMS** → confirm picker launches OS Messages (`sms:`).
     - Tap **Email** → confirm picker opens Outpost's Mail composer pre-addressed.
   - Tap an address (opens Maps), a URL/social link (opens browser), and tap **Copy** on a field (copies to clipboard).
   - Toggle **`Mail VIP`** (Crown icon) — confirm it works on both writable and read-only/synced books when a `Mail Account` is connected.
   - Inspect **Recent Mail** (top 5 hits) and tap **`"Show all in Mail"`**.
   - Tap **Export `.vcf`** → confirm the vCard file hands off cleanly to the iOS/Android OS Share sheet.
4. **Surgical vCard CRUD, Trash & offline boundary:**
   - Online: edit a writable Contact (change a field, confirm lossless vCard save and `photos_writable=false` inline note on books disallowing photo edits), delete a Contact (verify Undo toast), and restore / permanently delete from **Contacts `App Drawer` → Trash**.
   - Enable **Airplane Mode**: confirm Contacts remains browsable/searchable from cache and edit controls display **`"Connect to edit contacts"`**.

### Expected Results

- [ ] Left-edge `App Drawer` swipe coexists cleanly with Android gesture-navigation Back, Email row swipes, and bottom-bar `useNavScrub`.
- [ ] `A–Z` `#` scrub rail jumps smoothly with crisp haptic ticks on both iPhone and Android.
- [ ] Call, SMS, Email (into Outpost composer), Maps, browser, Copy, `Mail VIP`, and `.vcf` OS Share sheet handoffs all work reliably.
- [ ] Online surgical vCard edits + Trash work cleanly; offline mode shows `"Connect to edit contacts"`.

---

## Check 6: Tablet Surface parity & `Unified Search` (`#1085`, `#1091`–`#1096`)

**Goal:** Verify **Email**, **Contacts**, **`Unified Search`**, and the **Mail Composer modal sheet** across all **three `Surface style`s** (`Inset & Cards`, `Inset & Flat`, `Flat Architectural`) in **both Light and Dark modes** on a physical **iPad** (and/or Android tablet), and confirm phones always render the single **Phone look**.

### Procedure (run on physical iPad / Android tablet + spot-check on phones)

1. **`Unified Search` full workflow (tablet + phone):**
   - From **Email**, tap the `ShellHeader` search icon → confirm full-screen `Unified Search` opens scoped to **`Email`**; verify top scope chip row shows **only `All`, `Email`, `Contacts`** (no Calendar/Tasks/Drive/Notes).
   - Before typing, verify **recent searches** (up to 6) and **recently opened items** (up to 15) appear with a working **Clear** button, and confirm **zero** commands, `"Go to"`, `>`, or `create:` entries appear.
   - Switch to **Contacts** and press **`Cmd+K`** (iPadOS hardware keyboard) or **`Ctrl+K`** (Android tablet keyboard) → confirm `Unified Search` opens scoped to **`Contacts`**; repeat from a placeholder tab (e.g., **Tasks**) → confirm it opens scoped to **`All`**.
   - In **`All`** scope online, type a query matching both Email and Contacts → confirm parallel fan-out returns top 5 hits per App with **`"See all in Email"`** / **`"See all in Contacts"`** and silent Semantic Search blending (no "Semantic" label or toggle).
   - In **`Email`** scope, test typed operators (`from:...`), filter chips (**`Unread`**, **`Starred`**, **`Has attachment`**), and tap **`"Search older mail on server"`** at the bottom of results confirming `POST /api/v1/mail/search/remote` copies older matching IMAP mail and refreshes results.
   - In **`Contacts`** scope, filter by **`Address Book`** and **`Contact Group`**.
   - Tap an Email result and a Contact result:
     - On **tablet (≥ 800 pt)**: verify **2-pane layout** shows results on the left and live `EmailThreadView` / `ContactDetailPane` on the right with query intact.
     - On **phone (1-pane)**: verify tapping opens detail and pressing **Back** returns to search results with the exact query and active filters preserved intact.
     - Reopen `Unified Search` with an empty box and confirm both tapped items appear in **Recently opened**.
   - Enable **Airplane Mode** and search again → confirm the **`"Offline: results from this device"`** banner appears and on-device FTS5 returns cached Email & Contacts hits cleanly.
2. **3 `Surface style`s × Light & Dark spot-check on tablet:**
   - Open `User Settings → Profile & Appearance` on the tablet and cycle through all **6 combinations**:
     1. `Inset & Cards` — Light
     2. `Inset & Cards` — Dark
     3. `Inset & Flat` — Light
     4. `Inset & Flat` — Dark
     5. `Flat Architectural` — Light
     6. `Flat Architectural` — Dark
   - In each combination, inspect:
     - **Email** (2-pane list + `EmailThreadView`, top reading toolbar, `App Drawer` persistent sidebar at ≥ 1024 pt vs. overlay at 768–1023 pt)
     - **Contacts** (2-pane list + `A–Z` rail + `ContactDetailPane`)
     - **`Unified Search`** (2-pane results left + `EmailThreadView` / `ContactDetailPane` right)
     - **Mail Composer modal sheet** (centered tablet sheet + Tiptap `"use dom"` editor + formatting bar + Minimize bar)
3. **Phone look & sideways rotation check (physical iPhone & Android phone):**
   - Confirm that regardless of which tablet `Surface style` is saved on the User's profile, both physical phones always render the single edge-to-edge **Phone look**.
   - Rotate each phone to landscape across Email, Contacts, and `Unified Search` confirming the slim left **sideways icon-only strip** stays clear of the camera cut-out.

### Expected Results

- [ ] `Unified Search` opens from `ShellHeader` search icon and tablet `Cmd+K` / `Ctrl+K`, defaults to active App scope, shows only `All` / `Email` / `Contacts`, supports online parallel + remote IMAP search and offline FTS5 under `"Offline: results from this device"`, records recently opened items, and preserves query on Back.
- [ ] Email, Contacts, `Unified Search`, and the Composer modal sheet render cleanly with zero clipped chrome, contrast defects, or layout glitches across all 6 tablet combinations (`Inset & Cards`, `Inset & Flat`, `Flat Architectural` × Light & Dark).
- [ ] Physical phones always render the single **Phone look** and rotate cleanly to the safe-area-cleared sideways icon strip.

---

## Report Template for `#1097`

Copy and fill in this section when posting results on GitHub issue `#1097`:

```markdown
### Wave 1 Real-Device Verification Results (`spec/1077-mobile-wave-1` @ `<commit-sha>`)

- **iPhone:** `<model>`, iOS `<version>`
- **Android phone:** `<model>`, Android `<version>`
- **Tablet:** `<model>`, OS `<version>`
- **Instance:** `<version / commit>` over HTTPS

#### Check 1: Android Release-Build `dumpsys gfxinfo` (Before vs. After `#1082`)

| Metric | Before (Wave 0 / pre-`#1082`) | After (`spec/1077-mobile-wave-1`) |
| ------ | ----------------------------- | --------------------------------- |
| Total frames rendered | | |
| Janky frames (%) | | |
| 50th / 90th / 95th / 99th percentile (ms) | | |
| Number High input latency | | |
| Number Slow UI thread | | |

#### Check 6: Tablet 3-Surface-Style × Light/Dark Matrix

| Surface style | Mode | Email | Contacts | Unified Search | Composer sheet |
| ------------- | ---- | ----- | -------- | -------------- | -------------- |
| Inset & Cards | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Cards | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Flat | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Flat | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Flat Architectural | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Flat Architectural | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |

#### Overall Checklist

| # | Check | iPhone | Android | Tablet | Notes |
| - | ----- | ------ | ------- | ------ | ----- |
| 1 | Android App-switching latency (`dumpsys gfxinfo`) | N/A | PASS / FAIL | N/A | |
| 2 | `MailHtmlWebView` real-newsletter rendering | PASS / FAIL | PASS / FAIL | N/A | |
| 3 | Mail Composer on real keyboards & IMEs (Tiptap Expo DOM) | PASS / FAIL | PASS / FAIL | N/A | |
| 4 | Offline queued email, ~2-hour reminder & `calendar_invite` hold | PASS / FAIL | PASS / FAIL | N/A | |
| 5 | Contacts, `A–Z` rail/intents/`.vcf` & `App Drawer` coexistence | PASS / FAIL | PASS / FAIL | N/A | |
| 6 | Tablet Surface parity & `Unified Search` | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
```
