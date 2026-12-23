# Real-Device Verification Checklist (Wave 3 — `#1159`)

Manual checks for a physical **iPhone**, a physical **iPad** and a physical **Android phone**, covering Spec `#1132`: Notes, `Scratchpad`, Drive, offline files, background transfers, background refresh, Storage and Security settings, 6-App `Unified Search`, and the Wave 1/2 device fixes that only a real phone can confirm.

The automated suites already cover the logic (`npm --prefix mobile test`, and `tests/integration/wave3-cross-app-smoke.test.ts` against a live `outpost`). This checklist covers what they cannot: how things feel, how the OS treats the app when it is locked or switching networks, and what the system viewers (Quick Look, `PdfRenderer`, the Maps chooser, lock-screen audio) do with real files.

Run Checks 1–8 on all three devices unless a check says otherwise, then post the filled-in report template at the bottom as a comment on `#1159` and apply `on-spec-branch`. The ticket stays open until the Wave 3 spec PR merges.

---

## Prerequisites

1. **Branch Instance over trusted HTTPS** on `spec/1132-mobile-wave-3` (Tailscale Serve, `https://<mac>.<tailnet>.ts.net:<port>`), seeded with the Showcase Workspace (`cmd/outpost-seed -showcase`). Sign in as the Showcase user printed by `branch-instance start`. Make sure the Workspace has:
   - **Notes:** at least 20 Notes across folders, some with `#tags`, inline images, tables and `@` Item Links to Email, Calendar, Tasks and Drive items.
   - **Drive:** a folder tree three levels deep, starred files, and the **Quick Look test set** below.
   - **Email, Calendar, Tasks, Contacts:** the Wave 2 fixtures (unread Inbox mail, a repeating event, an event with a Location, Tasks with `Waiting On` email).
2. **Quick Look test set** (upload into one Drive folder named `Device checks` from the web app):
   - Modern Office: `.docx`, `.xlsx`, `.pptx`
   - Legacy Office: `.doc`, `.xls`, `.ppt`
   - OpenDocument: `.odt`, `.ods`, `.odp`
   - A password-protected `.docx` and a password-protected `.xlsx`
   - One large file of each kind you can find (a `.pptx` over 50 MiB, a PDF over 100 pages)
   - Media: a long `.mp3` or `.m4a` (10+ minutes), a `.mp4` over 200 MiB, 10+ photos in one folder, one standalone `.md` file
   - Uploads: a `.mov` or `.mp4` over 5 MiB on each phone's camera roll, and a file over 100 MiB on each phone for the cellular check
3. **Builds:** install the `spec/1132-mobile-wave-3` build on each device (`npx --prefix mobile expo run:ios --device`, `npx --prefix mobile expo run:android --device --variant release`). A release build gives the honest feel for scrolling, springs and background work.
4. **Network:** each phone needs working cellular data and Wi-Fi it can leave and rejoin. Keep the web app open on a desktop browser to make edits "from another device".
5. **Battery:** run Check 3 with the battery above 20% and Low Power Mode / Battery Saver **off**, unless the step says otherwise.

---

## Check 1: Quick Look and file previews (`#997`)

**Goal:** every common office format opens in the system viewer, and anything the viewer cannot show falls back calmly to "Open in…" or Download instead of a blank screen.

### Procedure

1. In Drive, open each file in the `Device checks` folder.
2. On **iPhone and iPad**, Quick Look should open the modern Office, legacy Office and OpenDocument files. Note any format that shows a blank page, a spinner that never ends, or an error. When iOS cannot preview a file (`File.canPreview` says no), the app should offer the fallback, not open an empty viewer.
3. Open the password-protected files. iOS should ask for the password or show the fallback. The app must not hang or crash.
4. Open the large `.pptx` and the long PDF. Scroll to the end. Note the time to first page.
5. On **Android**, open the same files. PDFs open in the built-in `PdfRenderer` viewer; scroll the long PDF quickly from top to bottom and back. Office and OpenDocument files hand off to "Open with" (or show the fallback when no app can open them).

### Expected results

- [ ] Every modern Office, legacy Office and OpenDocument file either previews or shows the fallback. No blank viewers.
- [ ] Password-protected files never hang the app.
- [ ] Large files show a progress state while downloading, then open.
- [ ] Android long PDF scrolls smoothly with no blank pages left behind.

---

## Check 2: Background uploads and `Available Offline` downloads

**Goal:** big transfers finish even when the phone is locked or switches between Wi-Fi and cellular, and large cellular transfers wait unless the person allows them.

### Procedure

1. **Upload across lock:** on Wi-Fi, upload the >5 MiB video into Drive. Lock the phone right away. Wait 2 minutes, unlock, and open Transfers. The upload should be finished (or still moving, never restarted from zero). Check the file on the web app.
2. **Upload across network handoff:** start the same upload again, then turn Wi-Fi off mid-upload so the phone moves to cellular. Turn Wi-Fi back on. The upload should resume from where it was, not start over.
3. **Folder download across lock:** mark the three-level folder **Available Offline**. Lock the phone during the download. Unlock after 2 minutes and confirm every nested file is downloaded. Turn on airplane mode and open files from each level.
4. **Cellular hold for big files:** on cellular only, upload the >100 MiB file. Transfers should hold it with a "waiting for Wi-Fi" state and a one-time override.
5. **Saved cellular switch:** open `Settings → Storage → Transfers` and turn on **Allow large transfers over cellular**. The held upload should start without tapping anything else. Force-quit the app, reopen, and confirm the switch is still on. Turn it back off.

### Expected results

- [ ] Uploads and downloads survive lock and Wi-Fi↔cellular handoff on iOS and Android.
- [ ] Offline folder downloads include every nested file and open in airplane mode.
- [ ] A >100 MiB cellular transfer waits until the override or the saved switch allows it.
- [ ] The cellular switch survives an app restart and is off by default on a fresh install.

---

## Check 3: Background refresh (catch-up, read prefetch, safe changes, queued mail)

**Goal:** after the phone has been locked for a while, opening the app shows fresh Inbox, Calendar, Tasks, `Scratchpad` and changed Note text right away, even before the network answers, and edits made offline have been sent.

Leave the app in the background rather than force-quitting it. If the OS has closed the app on its own, a background run still refreshes the saved lists, `Scratchpad` and changed Note text and sends changes; only the sync catch-up waits for the app to open. Run this check both ways if you can: once soon after locking, and once the next morning. The OS decides when background work runs. On iOS, you can force a daytime refresh or overnight processing run from Xcode: pause the app in the debugger and run `e -l objc -- (void)[[BGTaskScheduler sharedScheduler] _simulateLaunchForTaskWithIdentifier:@"com.tumbleweedlabs.outpost.background.refresh"]` (or `com.tumbleweedlabs.outpost.background.processing`), then resume ([Apple: Starting and Terminating Tasks During Development](https://developer.apple.com/documentation/backgroundtasks/starting-and-terminating-tasks-during-development)). Otherwise leave the phone locked and charging for at least an hour. On Android, leave it locked for at least an hour.

### Procedure

1. **Offline edits:** turn on airplane mode. Complete a Task, edit a Note, archive an email, move a personal Calendar event (no guests, not repeating), and queue an email to send.
2. Still in airplane mode, send the app to the background (do not force-quit it) and lock the phone. Then turn airplane mode off from the lock screen (Control Center on iOS, Quick Settings on Android), so the edits are not sent by the open app.
3. **Edits from another device:** from the web app, send a new email into the Inbox, add an event for tomorrow, add a Task, edit the `Scratchpad`, and change the text of an existing Note.
4. Trigger or wait for background refresh as described above.
5. Turn airplane mode **on**, then open the app. The new email, event, Task, `Scratchpad` text and changed Note text should all be there.
6. Turn airplane mode off. On the web app, confirm the offline Task, Note, triage and Calendar change were saved and the queued email was sent.
7. **Guards:** repeat with Low Power Mode (iOS) or Battery Saver (Android) on, or below 20% battery and not charging. Reads should be skipped (the new web edits are not there in airplane mode), but the offline edits and the queued email should still go out.
8. **Edits that need a person:** in airplane mode, move an event that has guests or repeats, then lock and wait for a refresh. That change must still be waiting when you open the app. It should not be sent in the background.

### Expected results

- [ ] After a background refresh, Inbox, Today ±7 days of Calendar, open Tasks, `Scratchpad` and changed Note text are readable in airplane mode.
- [ ] Offline Notes, `Scratchpad`, Tasks, Mail triage and personal single Calendar edits are sent in the background.
- [ ] Guest or repeating event changes still wait for the person to confirm.
- [ ] Low Power Mode or a low battery skips reads but still sends changes and queued mail.
- [ ] Opening the app during a background refresh never shows a sign-in screen or a stuck spinner.

---

## Check 4: Drive media, previews and standalone Markdown

### Procedure

1. **Lock-screen audio:** play the long audio file. Lock the phone. The lock screen should show title, play/pause and scrubbing. Pause and resume from the lock screen, and plug or unplug headphones.
2. **Video scrubbing:** open the >200 MiB video and drag the scrubber to the middle and near the end. Playback should jump there quickly without downloading the whole file first.
3. **Image pager:** open the photo folder, tap a photo, swipe through all of them, pinch to zoom, and double-tap to zoom in and out. Swiping while zoomed should pan the photo, not change it.
4. **Standalone Markdown:** open the `.md` file, edit it, go back, and reopen. The edit should be saved, and the web app should show it.

### Expected results

- [ ] Audio keeps playing when locked, with working lock-screen controls on iOS and Android.
- [ ] Video seeking is near-instant.
- [ ] The image pager swipes, zooms and pans smoothly.
- [ ] Standalone `.md` edits save and sync.

---

## Check 5: Notes, `Scratchpad` and tablet `Workbench`

### Procedure

1. Create a Note and leave the title empty. The list should show **Untitled Note**. The keyboard should be up and the cursor in the editor as soon as the Note opens, on iOS and Android.
2. Type `@` and link an Email, an event, a Task and a Drive file. Tap each link: it should open the right item in its App.
3. Add an inline image from the camera roll and a table. Edit table cells, add a row and a column.
4. **Conflict:** in airplane mode, edit a Note. On the web app, edit the same Note. Turn airplane mode off. A compare view should appear with both versions, and you should be able to pick one.
5. **iPad `Workbench`:** open a Note, then pin the `Scratchpad` to the Dock with **Pin to Dock**. Type in the `Scratchpad` while the Note stays open. Edit the `Scratchpad` on the web app: the iPad should show it within a few seconds. Both editors should stay responsive.

### Expected results

- [ ] Empty titles show **Untitled Note**, and the keyboard opens with the Note on both platforms.
- [ ] `@` Item Links open the right item in each App.
- [ ] Inline images and tables work with touch.
- [ ] Conflicts show a compare view, never a silent overwrite.
- [ ] Pinned `Scratchpad` and an open Note work side by side on iPad, with live sync.

---

## Check 6: Unified Search, Storage and Security

### Procedure

1. Open `Unified Search` and search for a word that appears in a Note, a Drive file name, an email, an event and a Task. Switch between all six scopes (`All`, `Email`, `Contacts`, `Calendar`, `Tasks`, `Notes`, `Drive`). Use the Notes tag and sort chips and the Drive file type and Starred chips. Tap results from each App.
2. Turn on airplane mode and search again. A **"Offline: results from this device"** section should show matches from Notes text, Drive and Mail snippets, with no error banner.
3. **Reconnect after airplane cycles:** turn airplane mode on and off five times in a row, waiting a few seconds each time. After the last cycle the offline banner should clear and new mail from the web app should arrive without restarting the app.
4. **Storage:** open `Settings → Storage`. Check that the lines for Automatic cache, Notes offline text, Available Offline and Total storage show sizes that make sense. Tap **Clear cache**: the cache size drops, Available Offline files stay, and Notes offline text drops then refills as the app downloads it again (stay online for this). Tap **Remove offline copies**, cancel once, then confirm: Available Offline goes to zero and those files no longer open in airplane mode.
5. **Security:** open `Settings → Security` and turn **Allow optional external lookups** off. Reload the web app's privacy settings: it should be off there too. Turn it back on. Ask the Admin to turn external lookups off for the Instance: the switch should be locked off with "Turned off by your Admin for this Instance."
6. **Move to folder sheet:** in an email, open **Move to folder**. The sheet should close by swiping down or tapping outside, with no extra X button.

### Expected results

- [ ] All seven scopes return results, and every result opens in the right App.
- [ ] Offline search returns local Notes, Drive and Mail results without an error.
- [ ] The app reconnects on its own after repeated airplane mode cycles.
- [ ] Storage lines add up, Clear cache keeps Available Offline files and Note text comes back, and Remove offline copies asks first.
- [ ] External lookups sync to the web, and the Admin's setting locks it off.

---

## Check 7: Wave 1/2 device fixes

### Procedure

1. **`#1103` (Android):** in Email, open a filtered view (a single account or folder). Tap the Mail tab again: it should go back to All Inboxes and scroll to the top.
2. **Calendar Day:** drag and resize an event, drag on an empty slot to create one (with the dashed outline), and swipe through the sheets for event details.
3. **Location → Maps:** open an event with a Location and tap it. iOS should offer Apple Maps, Google Maps (if installed) and copy. Android should show the system app chooser.
4. **Tasks:** full-swipe left to Delete (with Undo), drop a Task onto another in the same `Stage` and see the drop bar, reorder Subtasks, and check that the keyboard never covers the Subtask being typed. Open a Task that is `Waiting On` an email and tap through to that email.
5. **Formatting bars:** the Mail composer and the Markdown editors share one formatting bar that sits above the keyboard.
6. **Contacts:** Contact photos fill in for older Contacts, and verified senders show their BIMI logo in Email.
7. **Offline search:** in airplane mode, search Calendar and Mail from their own Apps.

### Expected results

- [ ] `#1103` is fixed on Android.
- [ ] Calendar drag, resize, empty-slot create and Maps hand-off work on all devices.
- [ ] Tasks swipes, drops, Subtask reorder and keyboard avoidance feel right.
- [ ] Formatting bars match across Mail and Markdown editors.
- [ ] Photos, BIMI logos and offline Calendar and Mail search work.

---

## Check 8: iPad 3-`Surface style` parity (iPad only)

### Procedure

1. On iPad, switch `Settings → Appearance` through **Inset & Cards**, **Inset & Flat** and **Flat Architectural**, each in Light and Dark mode (six combinations).
2. In each, look at: Notes (list and editor), Drive (list, grid and preview), `Workbench` with the pinned `Scratchpad`, Transfers, the Share Link sheet, and `Settings → Storage` and `Settings → Security`.
3. On iPhone and Android, confirm the phone look never changes with the iPad's saved style.

### Expected results

- [ ] Every screen looks distinct and finished in all six combinations, with no low-contrast text, clipped controls or missing dividers.
- [ ] Phones always keep the single edge-to-edge phone look.

---

## Report Template for `#1159`

Copy this into a comment on `#1159`:

```markdown
### Wave 3 Real-Device Verification Results (`spec/1132-mobile-wave-3` @ `<commit-sha>`)

- **iPhone:** `<model>`, iOS `<version>`
- **iPad:** `<model>`, iPadOS `<version>`
- **Android phone:** `<model>`, Android `<version>`
- **Instance:** `<version / commit>` over HTTPS

#### Check 1: Quick Look formats

| Format | iPhone | iPad | Android | Notes |
| ------ | ------ | ---- | ------- | ----- |
| .docx / .xlsx / .pptx | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| .doc / .xls / .ppt | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| .odt / .ods / .odp | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| Password-protected | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| Large files | PASS / FAIL | PASS / FAIL | PASS / FAIL | |

#### Check 8: iPad 3-Surface-Style × Light/Dark

| Surface style | Mode | Notes | Drive | Workbench + Scratchpad | Transfers | Share Links | Storage / Security |
| ------------- | ---- | ----- | ----- | ---------------------- | --------- | ----------- | ------------------ |
| Inset & Cards | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Cards | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Flat | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Flat | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Flat Architectural | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Flat Architectural | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |

#### Overall

| # | Check | iPhone | iPad | Android | Notes |
| - | ----- | ------ | ---- | ------- | ----- |
| 1 | Quick Look and file previews (`#997`) | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 2 | Background uploads and offline downloads across lock and Wi-Fi↔cellular; cellular hold and saved switch | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 3 | Background refresh: fresh reads offline, safe changes sent, guards, guest/repeating edits held | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 4 | Lock-screen audio, video seeking, image pager, standalone `.md` | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 5 | Notes, keyboard on open, Item Links, conflicts, `Workbench` Pin to Dock + `Scratchpad` | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 6 | Unified Search (7 scopes, offline), airplane reconnect, Storage, Security, Move sheet | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 7 | Wave 1/2 fixes (`#1103`, Calendar, Maps chooser, Tasks, formatting bars, Contacts, offline search) | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 8 | iPad 3-`Surface style` parity | N/A | PASS / FAIL | N/A | |
```
