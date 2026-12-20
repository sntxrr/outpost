# Real-Device Verification Checklist (Wave 2 — `#1130` & Gate 2a `#1115`)

Manual verification procedure for a physical **iPhone** (iOS), a physical **iPad** (iPadOS), and a physical **Android phone**, covering all Wave 2 Calendar, Tasks, shared CodeMirror 6 Markdown editor (`MarkdownEditorDom`), tablet `Workbench`, bouncy `SwipeableRow`, Contact/BIMI avatars + photo cropper, offline conflict/hold flows, live shell badges, and 3-`Surface style` parity checks for Spec `#1104`.

- For **Gate 2a (`#1115`)**, run Check 1A and Check 2 on physical iPhone and Android phone, post observed results (and any spring-tuning notes) on GitHub issue `#1115`, and apply `on-spec-branch`.
- For **Full Wave 2 Real-Device Verification (`#1130`)**, run Checks 1–6 across physical iPhone, iPad, and Android phone, post observed results in a comment on GitHub issue `#1130`, and apply `on-spec-branch` (keeping both issues open until the Wave 2 spec PR merges).

---

## Prerequisites

1. **Trusted HTTPS Outpost Branch Instance** running on `spec/1104-mobile-wave-2` (for example, exposed over Tailscale Serve `https://<mac>.<tailnet>.ts.net:<port>` so iOS, iPadOS, and Android verify TLS cleanly), seeded with the deterministic Showcase Workspace (`cmd/outpost-seed -showcase`) and confirming the following fixtures are present:
   - **Email & BIMI:** At least one connected/seeded `Mail Account` with unread Inbox mail (including a sender with a verified BIMI SVG logo and threads from Contacts who have photos) plus a second account excluded from All Inboxes (if testing multi-account badge parity).
   - **Contacts:** Writable local `Address Book` and a synced/read-only book, Contacts with photos and birthdays, and an editable Contact for photo cropping.
   - **Calendar:** Multiple `Calendar`s with distinct colors (writable local + read-only/subscribed), single, all-day, multi-day, and recurring events, an incoming invitation with external guests, and an event with external attendees for offline hold testing.
   - **Tasks:** Tasks across multiple `Stage`s (`Inbox`, `In Progress`/`Doing`, `Done`) with `Subtask`s, `Waiting On` (`@Contact` with photo and Task blockers), `#tag`s, overdue, due-today, upcoming, and recurring tasks, an event-following `Task`, a `Task` with a multi-paragraph Markdown description containing `[[` links and checklists, and cross-`App` links between Email, Contacts, Calendar, and Tasks.
2. **Physical devices & builds:**
   - **iPhone & iPad:** Install the matching `spec/1104-mobile-wave-2` build via Xcode (`npx --prefix mobile expo run:ios --device`). Enable a CJK IME keyboard (e.g., Chinese Pinyin or Japanese Kana) on at least one device and pair a Bluetooth/Smart Keyboard to the iPad for `Cmd+K` testing.
   - **Android phone:** Install the matching `spec/1104-mobile-wave-2` build (`npx --prefix mobile expo run:android --device`, or `--variant release --device` for release feel). Enable Android **system gesture navigation**, have **Gboard** (with swipe typing and a CJK language layout) active, and keep a fresh portrait photo taken with the phone's camera handy for the EXIF orientation check.
   - **Web browser:** Have the same branch Instance open in desktop Chromium for BIMI web parity and creating concurrent server edits during offline `412`/`404` tests.

---

## Check 1: Gate 2 bouncy `SwipeableRow` feel & drag-vs-scroll verification (`#1111`, `#1115`, `#1122`, `#1123`, `#1128`)

**Goal:** Confirm one native UI-thread bouncy `SwipeableRow` across Email, Tasks list, and tablet `Workbench` with zero accidental deletes on close, and verify touch drag-vs-scroll behavior across Calendar grids, Tasks list, and the tablet Kanban `Board`.

### 1A. Gate 2a — Bouncy `SwipeableRow` feel (Email, Tasks list, and tablet `Workbench`)

Run on physical **iPhone**, **Android phone**, and **iPad**:

1. **Halfway-open 3-action Mail row → slide/flick back closed (critical safety check):**
   - In **Email**, swipe a message row left just far enough to open the full 3-action tray.
   - Now drag (or briskly flick) that open row **back toward closed** (rightward toward `0`).
   - Confirm the row springs cleanly back to the resting inbox position and **NEVER** triggers Delete or Archive.
   - Repeat from a slightly over-dragged open position (past the 3-action tray, then pulling back toward closed) — confirm closing motion never arms or fires full-swipe commit.
2. **Forgiving full-swipe resistance & arming feedback:**
   - Perform a deliberate deep full-swipe well past the open tray width on a Mail row: confirm progressive elastic resistance before commit, tactile haptic tick + expanding primary-action highlight only once genuinely armed, and clean commit on release (with Undo toast where applicable).
   - Verify a gentle partial swipe stops smoothly at the open tray with soft underdamped bounce (never eager "snap to delete").
3. **Tap-to-close, scroll-to-close & bezel coexistence:**
   - With a row's swipe tray open, tap the foreground row content → confirm the tray springs closed **without** opening the email/task.
   - Open a row tray, then scroll the list vertically or swipe a second row → confirm the first open tray springs closed automatically.
   - On Android (gesture navigation on) and iPhone, swipe from the outer `~20 pt` left bezel → confirm `App Drawer` / Android Back coexist cleanly without fighting row swipes.
4. **Tasks list & tablet `Workbench` fixed swipes:**
   - In **Tasks** (List view on phone and tablet) and in tablet **`Workbench`**, swipe a task row **right** → confirm it completes the task with an **Undo** toast.
   - Swipe a task row **left** → confirm it reveals **`Snooze`** and **Delete** (fixed actions, independent of Email's synced swipe preferences), and sliding the open tray back closed never deletes.

### 1B. Calendar grids drag-vs-scroll feel

Run on physical **iPhone**, **Android phone**, and **iPad**:

1. **Scroll safety:** Scroll rapidly up/down in Agenda, Day, and Week hour grids, and swipe horizontally between days/weeks/months → confirm normal scrolling **never** accidentally triggers long-press creation or event drag.
2. **Long-press create:** In Day and Week hour grids, long-press an empty time slot → confirm an event creation flow starts at that exact slot without fighting vertical scroll.
3. **Long-press drag & bottom-edge resize:**
   - Long-press a non-recurring event and drag it to a different hour (and across days in Week) → confirm smooth tracking and an **Undo** toast on drop.
   - Drag the **bottom resize handle** of an event to shorten/lengthen duration → confirm crisp snapping and an **Undo** toast on release.
   - In **Week** (portrait 7-day stack and landscape hour grid) and **Month**, drag an event **day-to-day** → confirm its wall-clock start time is preserved and Undo restores the original day.
4. **Repeating events, guests & `Tasks calendar` chips:**
   - Attempt to drag a repeating event → confirm `"This event / All events"` prompt appears (and shows online-only guidance when offline).
   - Attempt to drag an event with external attendees → confirm confirmation prompt appears before emailing guests.
   - In Agenda and Day, tap a **`Tasks calendar`** chip checkbox to tick it in place (crossed out), tap a chip body to open the `Task` sheet, and drag a `Tasks calendar` chip to another day/time to `Snooze` (confirming only its current due date moves, leaving recurrence intact).

### 1C. Tasks list & tablet `Board` long-press multi-select vs. drag

Run on physical **iPhone**, **Android phone**, and **iPad**:

1. **Tasks list unified long-press rule & lifted-row clipping:**
   - In Tasks **List** view (grouped by `Stage`, sorted `Manual`), long-press a row until it lifts, then **release without moving** → confirm it enters **multi-select mode** showing the bulk action bar (3 primary icons + `⋯` for Move, Tag, Priority, Due date, Archive, Delete).
   - Exit multi-select, long-press a row again, and **drag vertically** to reorder within the same `Stage` or drop into another `Stage` (including dropping into **Done** to check it off).
   - Watch carefully while dragging across section boundaries and near the top/bottom of the list: confirm the **lifted row is never clipped** by its parent `FlatList`/`SectionList` container or section headers.
2. **Tablet Kanban `Board` (`≥768pt`) & `Workbench`:**
   - On iPad in Tasks **`Board`** view, long-press a `Card` and release without moving → confirm multi-select starts cleanly.
   - Long-press and drag a `Card` toward the left/right viewport edge → confirm smooth **horizontal edge auto-scroll** across `Stage` columns.
   - Drag a `Card` and **hold over another `Card`** → confirm **`"Make subtask"`** arms clearly and dropping nests it as a `Subtask`.
   - Online: drag a `Stage` column header horizontally to reorder `Stage`s; toggle Airplane Mode and confirm `Stage` management clearly shows it requires a connection.
   - Open **`Workbench`** on iPad: verify long-press drags tasks between `Stage`s cleanly and releasing without moving **does NOT** enter multi-select.

### Expected Results

- [ ] Sliding/flicking a halfway-open 3-action Mail row back closed **never** deletes or archives on iPhone, iPad, or Android; full-swipe requires deliberate deep drag past the tray width with forgiving resistance.
- [ ] `SwipeableRow` tap-to-close, scroll-to-close, and outer-left bezel coexistence with `App Drawer` / Android Back feel smooth across Email, Tasks list, and `Workbench`.
- [ ] Calendar long-press create, event drag, bottom-edge resize, Week/Month day-to-day drag, and `Tasks calendar` drag-to-snooze never misfire during normal scrolling and always show Undo.
- [ ] Tasks list long-press release starts multi-select while drag reorders/moves without lifted-row clipping; tablet `Board` horizontal auto-scroll and `"Make subtask"` hold work smoothly.

---

## Check 2: Contact photo avatars, verified BIMI SVG logos, and pinch-to-zoom photo cropper (`#1115`, `#1121`–`#1128`)

**Goal:** Verify Contact photo avatars across all five Wave 2 surfaces, verified BIMI SVG logos on web and mobile, and pinch-to-zoom/pan Contact photo cropping including Android portrait camera EXIF rotation handling.

### Procedure (run on physical iPhone, Android phone, iPad, and web browser)

1. **Contact photo avatars across every App:**
   - Pick a Contact with a recognizable photo who appears in emails, calendar invites, and tasks. Confirm their circular photo avatar renders crisply (no broken placeholders or stretched aspect ratios) in:
     - **Contacts:** directory list, Contact detail header, and Contact editor.
     - **Mail:** message list rows, thread reader **collapsed** and **expanded** message headers, and the Person action sheet.
     - **`Unified Search`:** both **Email** and **Contacts** result rows.
     - **Calendar:** event detail **attendees** list.
     - **Tasks:** **`Waiting On`** `@Contact` chips/rows in the `Task` sheet and cards.
2. **Verified BIMI SVG logos (web & mobile):**
   - Open an email from a sender with a verified BIMI SVG logo in **web** Outpost and in **mobile** Outpost (iPhone and Android).
   - Confirm the SVG logo renders cleanly in both Light and Dark modes across Mail list rows and thread headers without clipping, black-on-black invisibility, or raster blurriness.
3. **Pinch-to-zoom / pan Contact photo cropper & Android portrait EXIF check:**
   - Open an editable Contact on **iPhone** and **Android phone**, tap to add/replace the Contact photo.
   - **Android EXIF rotation test:** Capture a fresh **portrait** photo using the physical Android phone's camera (or select a portrait camera JPEG carrying EXIF orientation metadata) and load it into the cropper → confirm the photo appears **upright** inside the circular crop guide (never rotated 90°/270°).
   - **Pinch & pan framing:** Pinch to zoom between `1×` and `4×`, pan the image so a specific detail (e.g., face/eye) sits centered inside the circular guide, test **double-tap to reset** zoom/pan, then re-zoom to a deliberate off-center crop and tap **Save**.
   - Confirm the saved Contact avatar matches your exact chosen crop (and stays upright on Android), and verify it refreshes promptly in **Contacts** and **Mail** (list + thread headers) without restarting the app.

### Expected Results

- [ ] Contact photo avatars render accurately across Mail, Contacts, `Unified Search`, Calendar attendees, and Tasks `Waiting On` `@Contact` entries.
- [ ] Verified BIMI SVG logos render crisply on web, iOS, and Android in both Light and Dark modes.
- [ ] Pinch-to-zoom (`1×–4×`), pan, double-tap reset, and save produce an exact crop; rotated Android portrait camera photos remain upright in preview and after saving.

---

## Check 3: Shared CodeMirror 6 editor (`MarkdownEditorDom` `surface="task"`, `#1106`–`#1109`, `#1124`)

**Goal:** Verify real IME typing, native `<KeyboardStickyView>` formatting bar, `≥44 pt` keyboard-safe autocomplete flipping, Styled/Raw toggle, and renderer-kill draft recovery inside a `Task` description on physical iPhone and physical Android phone.

### Procedure (run on physical iPhone and physical Android phone)

1. **Native read view → full-screen `MarkdownEditorDom` transition:**
   - Open a `Task` with a structured Markdown description (headings, bullet list, `- [ ]` checkboxes, `[[Note]]` / `[[T-` link, and an `https://` link).
   - Confirm the `Task` sheet renders the description **natively** (smooth scrolling, toggling a checkbox updates immediately without opening a WebView, tapping a `[[T-` link opens the overlay stack).
   - Tap the description to enter full-screen `MarkdownEditorDom` (`surface="task"`): confirm **zero white flash in Dark mode**, clean `16 px` base font (with accessibility pinch-zoom still enabled), and no duplicate iOS native keyboard accessory bar (`hideKeyboardAccessoryView: true`).
2. **Real CJK / Gboard / swipe IME typing:**
   - On **iPhone**, type multi-line prose using QuickType autocorrect, swipe typing, and a **CJK IME** (e.g., Chinese Pinyin or Japanese Kana candidate composition).
   - On **Android**, type using **Gboard** glide/swipe typing, predictive suggestions, and a **CJK IME**.
   - Confirm active composition text is **never duplicated, dropped, or jumped** mid-composition by revision sync, and accented characters + emoji insert cleanly.
3. **`<KeyboardStickyView>` formatting bar:**
   - Verify the native formatting bar sits flush above the software keyboard with zero gap or overlap as the keyboard animates open/closed.
   - Exercise every `surface="task"` control: **Text Style (`Aa`)**, **Bold**, **Italic**, **Checklist**, **Indent**, **Outdent**, **Link**, **Emoji**, **Undo**, **Redo**, and **Dismiss keyboard**.
   - Confirm Wave 3 / non-task controls (**`@` Item Link**, **Attach**, **Table**, **Horizontal Rule**) are hidden for `surface="task"`.
4. **`≥44 pt` keyboard-safe autocomplete flip:**
   - Type `[[` (Notes/Tasks wikilink), `[[T-` (Task ref), `#` (tag), and `:smi` (emoji) near the **top** of the editor → confirm autocomplete opens cleanly below the cursor with comfortably tappable `≥44 pt` rows.
   - Add enough lines so the cursor sits directly above the keyboard/formatting bar, then trigger `[[`, `#`, and `:emoji:` again → confirm the autocomplete popover **flips cleanly above** the cursor and is never obscured behind the keyboard.
5. **Styled / Raw toggle:**
   - Toggle between **Styled** and **Raw** Markdown modes mid-edit; make edits in both modes and verify formatting, checkboxes, and links stay lossless when returning to the `Task` sheet.
6. **Renderer-kill draft recovery:**
   - Type distinctive unsaved text inside `MarkdownEditorDom` (do not dismiss the editor yet).
   - Background Outpost and trigger OS WebView renderer termination (or switch away across heavy apps / force renderer reload in dev diagnostics if testing on a dev build), then return to Outpost.
   - Confirm the editor recovers cleanly with the unsaved draft text intact and autosaves without loss.

### Expected Results

- [ ] Native `Task` description view scrolls smoothly with working checkboxes/links; tapping opens `MarkdownEditorDom` with zero dark-mode flash.
- [ ] iOS QuickType/swipe/CJK IME and Android Gboard/swipe/CJK IME compose cleanly with zero duplicated or disrupted characters.
- [ ] `<KeyboardStickyView>` bar tracks above the keyboard with all `surface="task"` controls working; `≥44 pt` autocomplete flips cleanly above the keyboard when near the bottom.
- [ ] Styled/Raw toggling preserves content losslessly, and unsaved drafts recover cleanly after renderer termination.

---

## Check 4: Sideways phone layout (`#1120`, `#1129`, ADR-0035)

**Goal:** Verify phone rotation rules, Calendar Week portrait-stack → landscape-hour-grid switching, safe-area-cleared `SidewaysIconStrip` with live badges, and strict `shortSide < 600pt` phone enforcement.

### Procedure (run on physical iPhone and physical Android phone — ideally including a large phone with landscape width ≥ 768 pt)

1. **Strict `shortSide < 600pt` phone guardrail:**
   - Rotate the phone to **landscape** (even if landscape width exceeds `768 pt`, e.g., iPhone Pro Max / large Android phone).
   - Confirm Outpost stays strictly in **Phone look**:
     - Six-App navigator is the slim **left-edge icon-only strip** (`SidewaysIconStrip`), NOT the tablet `NavigationRail`.
     - **No `Workbench` toggle** appears in `ShellHeader` or the strip.
     - In **Tasks**, **no Kanban `Board`** view switch appears.
     - Left-edge strip clears the camera cut-out / Dynamic Island cleanly (`useSafeAreaInsets().left`), and right/bottom safe areas clear the home indicator / gesture bar.
2. **Calendar Week portrait stack → landscape hour grid:**
   - Open **Calendar** and switch to **Week** view in **portrait**: confirm all 7 days render in a **vertical 7-day stacked list** with colored event blocks (tapping a day opens Day view).
   - Rotate the phone **sideways** (landscape): confirm Week switches cleanly to an **hourly time grid** so overlapping events can be inspected by hour, with the `SidewaysIconStrip` on the left edge.
   - Rotate back to **portrait**: confirm Week returns cleanly to the 7-day portrait stack and bottom tab bar returns.
   - (If `calendar_timezone` differs from the phone's local timezone) confirm dual time-zone hour labels and dual header zone names render legibly in landscape Week without overlapping columns.
3. **Live shell badges on `SidewaysIconStrip` & `BottomTabBar`:**
   - With unread Inbox mail and due/overdue tasks present, confirm Mail and Tasks badges render crisply in both portrait (`BottomTabBar`) and landscape (`SidewaysIconStrip`), honoring `badge_mode` (`Dot`, `Count` with `99+` cap, `Off`) with zero clipping at `44 pt` button bounds.

### Expected Results

- [ ] A rotated phone (`shortSide < 600pt`) never takes tablet layout, never shows `Workbench` or Kanban `Board`, and clears camera cut-outs cleanly.
- [ ] Calendar Week switches seamlessly between portrait 7-day stack and landscape hour grid on rotation.
- [ ] Live Mail & Tasks badges render cleanly without clipping on both `BottomTabBar` and `SidewaysIconStrip`.

---

## Check 5: Offline conflict & foreground hold flows (`#1117`–`#1119`, `#1124`, `#1129`, ADR-0036)

**Goal:** Verify durable offline edits, `Task` `description` `412` two-version compare, held attendee-notifying Calendar edit reconnect prompt, Sync issues `404` recovery, and live badge sync.

### Procedure (run on physical iPhone and physical Android phone, with web browser open to the same account)

1. **`Task` `description` `412` two-version conflict compare:**
   - Open a `Task` with an existing Markdown description on mobile so it is cached, then enable **Airplane Mode**.
   - Edit the `Task`'s Markdown description on mobile (adding a distinctive offline paragraph) and close the editor so it queues in `Pending Changes`.
   - On the **web app**, edit the **same `Task`'s description** with different text and save (advancing its ETag).
   - Disable **Airplane Mode** on mobile and wait for replay:
     - Confirm the `412` conflict does **NOT** silently overwrite either version and opens the **two-version conflict compare** UI showing both the server version and your unsaved local text.
     - Test **`Copy unsaved text`** (confirm local prose copies to the OS clipboard).
     - Test **`Reload latest`** (confirm the server version is adopted cleanly and the conflict clears).
     - Repeat once more and test **`Overwrite`** (confirm mobile's text wins cleanly on the server and web reflects it).
   - **Bonus op-based list merge spot-check:** While offline, add `#offline-tag` to a `Task` while adding `#web-tag` to the same `Task` on web; reconnect and confirm **both** `#offline-tag` and `#web-tag` survive on the `Task`.
2. **Held attendee-notifying Calendar edit reconnect prompt (`"Send updated invitations?"`):**
   - Enable **Airplane Mode** on mobile.
   - Open a single non-recurring Calendar event that has external attendees, change its start time (or summary/location), and tap **Save**.
   - Background Outpost, **disable Airplane Mode**, and wait ~30 seconds: confirm the edit is **held** and attendees receive **zero** unsolicited invitation emails in the background.
   - Return Outpost to the foreground: confirm the reconnect confirmation prompt appears asking **`"Send updated invitations?"`** with clear options to confirm sending updates or cancel/discard.
   - Confirm sending and verify the event updates on the server and clears from `Pending Changes`.
3. **Sync issues sheet (`Save as new` / `Discard` on `404`):**
   - Enable **Airplane Mode** on mobile and edit a writable `Task` (and/or a single Calendar event).
   - On the **web app**, delete that exact item and empty Trash (so the server returns `404` on replay).
   - Also queue a separate unrelated offline edit (e.g., create a brand-new `Task`) to prove non-blocking queue isolation.
   - Disable **Airplane Mode**:
     - Confirm the unrelated new `Task` replays and syncs cleanly without being blocked.
     - Open the **Sync issues** sheet and verify the `404` item appears with working **`Save as new`** (re-creating the edited content as a new item) and **`Discard`** actions.
4. **Live shell badges & `badge_mode` sync:**
   - Change **`badge_mode`** in Settings between **`Dot`**, **`Count`**, and **`Off`** (from web or mobile).
   - Confirm Mail unread Inbox badge, Tasks due/overdue badge, and tablet `Workbench` toggle badge update live via SSE/delta sync without restarting the app, and marking an email read or completing a due task decrements the count promptly.

### Expected Results

- [ ] `Task` `description` `412` conflict opens the two-version compare UI with working `Reload latest`, `Overwrite`, and `Copy unsaved text` (zero silent prose loss); list ops (`tags`/`links`/`waiting_on`) merge cleanly across `412`.
- [ ] Offline edits to attendee-notifying Calendar events never auto-send on reconnect and prompt **`"Send updated invitations?"`** strictly in the foreground.
- [ ] `404` edits route to the **Sync issues** sheet with working `Save as new` and `Discard` without blocking unrelated queued operations.
- [ ] Live Mail, Tasks, and `Workbench` badges honor `badge_mode` (`Dot` / `Count` / `Off`) across all shell chrome surfaces.

---

## Check 6: iPad 3-`Surface style` Light & Dark parity (`#1120`–`#1129`, ADR-0035)

**Goal:** Verify every Wave 2 screen and modal renders cleanly with distinct, legible styling across all three tablet `Surface style`s (`Inset & Cards`, `Inset & Flat`, `Flat Architectural`) in both **Light** and **Dark** modes on a physical **iPad**, and confirm responsive `Workbench` window-width transitions.

### Procedure (run on physical iPad, plus phone look sanity check on iPhone/Android)

1. **Responsive tablet `Workbench` & window-size behavior (iPad Split View / Stage Manager):**
   - At **≥ 1024 pt** (full-screen landscape iPad): open `Workbench` → confirm Mini Calendar + live grouped Tasks panel (synced `workbench_task_*` filters, inline `+ Add task` per `Stage`, live count/dot badge on both `ShellHeader` and `NavigationRail` toggles) stays **open** while tapping items in Email, Calendar, or Contacts underneath.
   - Switch to the **Tasks `App`** with `Workbench` open → confirm `Workbench` shows **Mini Calendar only** (no duplicate Tasks panel; no throwaway Scratchpad tab).
   - Narrow to **768–1023 pt** (portrait iPad / Split View): confirm tapping a day in Mini Calendar or a Task in `Workbench` **auto-closes** `Workbench` cleanly.
   - Open a `Task` sheet from `Workbench`, then narrow below **768 pt** (narrow Split View) and widen back to `≥ 768 pt`: confirm `Workbench` hides below 768 pt **without closing the open `Task` sheet**, and restores its remembered open state on widening back.
2. **3 `Surface style`s × Light & Dark spot-check on iPad:**
   - Open `User Settings → Profile & Appearance` and cycle through all **6 combinations**:
     1. `Inset & Cards` — Light
     2. `Inset & Cards` — Dark
     3. `Inset & Flat` — Light
     4. `Inset & Flat` — Dark
     5. `Flat Architectural` — Light
     6. `Flat Architectural` — Dark
   - In each combination, spot-check all 7 Wave 2 surfaces for contrast, borders, shadows/hairlines, readable badges, and zero clipped chrome:
     - **Calendar** (Day, Work week, Week default, Month, Agenda + right-hand detail panel + `App Drawer`)
     - **Tasks** (List & Kanban `Board` + `App Drawer` `#tag` cloud + multi-select bar)
     - **`Workbench`** (Mini Calendar + grouped Tasks panel + filter controls + `ShellHeader`/`NavigationRail` toggle badges)
     - **`Task` sheet** (right-hand tablet detail panel + native Markdown view + full-screen `MarkdownEditorDom`)
     - **Event editor** (quick-create sheet + full web-parity editor + RSVP / `"Propose new time"`)
     - **`Unified Search`** (opened via `ShellHeader` search button and **`Cmd+K`**; `All`, `Email`, `Contacts`, `Calendar`, `Tasks` scopes + filter chips + 2-pane preview + offline FTS5 banner)
     - **Settings** (`User Settings → Calendar` and `User Settings → Tasks`, confirming changes persist and sync to web)
3. **Phone look invariant check (iPhone & Android phone):**
   - Confirm that changing the saved `Surface style` on iPad never changes the single edge-to-edge **Phone look** on either physical phone.

### Expected Results

- [ ] All 7 Wave 2 surfaces render cleanly with zero contrast defects, clipped controls, or missing dividers across all 6 tablet combinations (`Inset & Cards`, `Inset & Flat`, `Flat Architectural` × Light & Dark).
- [ ] `Workbench` stays open at `≥ 1024 pt`, auto-closes on navigation at `768–1023 pt`, hides/remembers open state below `768 pt` without closing an active `Task` sheet, and shows Mini Calendar only inside Tasks.
- [ ] Physical phones always retain the single **Phone look** regardless of the tablet `Surface style` setting.

---

## Report Template for `#1130`

Copy and fill in this section when posting results on GitHub issue `#1130` (for Gate 2a on `#1115`, include Checks 1A and 2 plus any spring-tuning notes):

```markdown
### Wave 2 Real-Device Verification Results (`spec/1104-mobile-wave-2` @ `<commit-sha>`)

- **iPhone:** `<model>`, iOS `<version>`
- **iPad:** `<model>`, iPadOS `<version>`
- **Android phone:** `<model>`, Android `<version>`
- **Instance:** `<version / commit>` over HTTPS

#### Check 6: iPad 3-Surface-Style × Light/Dark Matrix

| Surface style | Mode | Calendar | Tasks (List & Board) | Workbench | Task sheet | Event editor | Unified Search | Settings |
| ------------- | ---- | -------- | -------------------- | --------- | ---------- | ------------ | -------------- | -------- |
| Inset & Cards | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Cards | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Flat | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Inset & Flat | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Flat Architectural | Light | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |
| Flat Architectural | Dark | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL | PASS / FAIL |

#### Overall Checklist

| # | Check | iPhone | iPad | Android | Notes |
| - | ----- | ------ | ---- | ------- | ----- |
| 1A | Gate 2a bouncy `SwipeableRow` feel (Email, Tasks, Workbench; no delete on close) | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 1B | Calendar grids drag-vs-scroll (create, drag, resize, Week/Month, Tasks calendar) | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 1C | Tasks list multi-select vs drag (clipping) & tablet `Board` auto-scroll / `"Make subtask"` | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 2 | Contact photo avatars (5 Apps), verified BIMI SVG logos (web + mobile), photo cropper & Android EXIF | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 3 | `MarkdownEditorDom` (`surface="task"`): CJK/Gboard IME, `<KeyboardStickyView>`, `>=44pt` autocomplete flip, Styled/Raw, renderer-kill recovery | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 4 | Sideways phone Week hour grid, `SidewaysIconStrip` + live badges, `shortSide < 600pt` phone guardrail | PASS / FAIL | N/A | PASS / FAIL | |
| 5 | Offline `Task` `description` `412` compare, held `"Send updated invitations?"`, Sync issues `404`, live badges | PASS / FAIL | PASS / FAIL | PASS / FAIL | |
| 6 | iPad 3-`Surface style` Light/Dark parity & responsive `Workbench` | N/A | PASS / FAIL | N/A | |
```
