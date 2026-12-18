---
status: accepted
---

# Tasks open in a dialog over a minimal Board, paired with Workbench

The Tasks App is a Kanban Board of compact Cards, also viewable as a List. Two layouts were possible. The Board could keep a detail pane beside it, which makes it quick to go from card to card. Or each task could open in a focused dialog over the Board. Tasks picks the dialog and makes up for it with next and previous controls. Everything else follows the shell in [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md) and the storage rules in [ADR-0028](0028-tasks-storage-api-and-realtime.md).

## Decision

### Layout and sidebar

- **The usual App shape:** a toolbar row, a collapsible sidebar and the main area. A Columns / List switch sits in the toolbar.
- **The sidebar** lists Board, then Today, Upcoming, Archive and Trash, then the shared collapsible **Tags** pill cloud (`#tag <count>`, sorted by most used, top 10 + *Show more*) matching Notes and Drive ([ADR-0033](0033-universal-workspace-tags-and-drive-tagging.md)).
- **Tag filter.** Clicking any tag pill toggles it on or off to filter the Board or List to tasks carrying that tag or a tag nested under it (OR across selected sidebar pills, touch-friendly without modifier keys), and a chip with × appears in the toolbar. Anything more complex goes through search (`#tag`, `-#tag`).
- **Phones** get List view only, and a task opens full screen.

### Board and Columns

- "+ Column" sits at the end of the Board. Double-click a Column's name to rename it, and drag its header to reorder it. Each header shows a count and a menu with Delete. Done's menu also holds "Archive all done".
- **Quick-add in a Column.** A "+" in each header opens a quick-add box at the top of that Column. Enter adds the card and keeps the box open for the next one. The box understands `#tag`, `@contact`, `[[link]]` and dates like "fri" or "tomorrow 5pm", and those tokens become chips. Text with nothing left once the tokens are taken out, like just `#home`, adds nothing.
- **The Card face** shows:
  - the title
  - one meta row: due date (red when overdue), a priority mark for High and Medium only, a repeat icon, small icons for a description or links, and the `T-` number in faint text at the end
  - up to two tags, then "+N"
  - a finished recurring card waiting in Done shows "Back <date>"
- **Subtasks on the card** are checkbox lines that can be checked off in place. Up to five open ones show, and "+N more" opens the card up to show the rest until you leave the Board. Finished Subtasks are hidden behind a "2/7 done" toggle. The card never scrolls on its own. Subtasks are added in the dialog or by dragging.
- **Blocked cards** stay in their Column, show "Waiting on T-14 · Dana" (with "+N" for more) on a bottom line, and use a new theme colour, the *waiting surface*: a slightly sunken background that works in light and dark mode and with any accent colour. The text stays at full contrast.
- **Surface styles (tablet & desktop):** Columns and Cards follow [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md). Columns render as subtle rounded cards in **Inset & Cards**, and as flat hairline-split columns in **Inset & Flat** (inside the inset sheet) and **Flat Architectural** (edge to edge). Task Cards are objects, so they keep a 1px border in every style, drop their outer sheet shadow in **Inset & Flat** and **Flat Architectural** (keeping the sunken `--waiting-surface` fill when blocked and drag opacity dimming), and take the tight `0.25rem` corner radius in **Flat Architectural**. List view stays hairline rows in every style.
- **Dragging:**
  - Dropping between cards moves the card there, with a line marking where it lands.
  - The landing spot comes from the pointer's height across the whole Column, not from the card under it, so crossing the gap between cards or passing over the dragged card never flickers the line. The line is drawn over the layout, so showing it never moves a card. No line shows for a drop that would leave the card where it is, and the dragged card fades while it moves.
  - Holding a dragged card over the middle of another card for about half a second arms "Make subtask". The target card then grows smoothly to show an empty Subtask slot, and shrinks back if you move away. When the system asks for less motion, it grows without animating.
  - **List view drags too.** A row drops between rows, or into another group to change Column, with the same line. Dropping into Done checks the task off. "Make subtask" is Board-only.
  - Every drag has a keyboard or menu way to do the same: `Shift+arrows` to move, and "Make subtask of…" to nest.

### Views

- **Today** lists everything due today or overdue, the same set that drives the Tasks Rail and Workbench badges (shown as a calm `Dot` by default, or a numeric `Count` / `Off` per Settings → Notifications → Badges), grouped into Overdue and Today. Subtasks appear on their own lines with their parent's name. Tasks checked off today stay visible, crossed out, until tomorrow.
- **Upcoming** lists tasks waiting to show on the Board, grouped by the day they will show and with the due date beside each. That covers tasks with a future Start date and finished recurring tasks waiting to come back. "Show now" brings one onto the Board early.
- **List** shows the same tasks as rows, grouped by Column in Board order by default, with Done collapsed. It can instead be grouped by due date, priority, tag or nothing, and sorted by manual order, due date, priority or newest. It remembers the choice.
- **Archive** is a list grouped by month finished, with Unarchive. **Trash** is a list with Restore, Delete forever and Empty Trash.

### The task dialog

- **A wide, centred dialog of one fixed size,** about 56rem by 40rem and never more than 85% of the window's height. It stays the same size for every task, so stepping from task to task doesn't make it jump, and its columns scroll on their own. `Esc` or a click outside closes it. It follows the shared overlay treatment ([ADR-0008](0008-web-ui-shell-navigation-and-design-system.md)) on tablet and desktop, and opens full screen on phones (`<768px`). Each task has its own address (`/tasks/T-12`), so links and search results open the dialog directly.
- **Left column:**
  - the `T-` number and title
  - the description, in the Notes Markdown editor in a lighter mode
  - the Subtask list with "+ Add subtask"
  - the links, each showing "In Trash" or "Deleted" when that applies, with an × to remove one. "+ Add link" opens a search across Notes, Drive files, events, Emails, Contacts and other Tasks. Typing `[[` in a title and "Add to Tasks" from another App are the other ways in. [ADR-0030](0030-tasks-across-the-pillars.md) covers that search, "Add to Tasks" and the Tasks calendar.
- **Right column:**
  - Column, Due date, Show on Board from, Repeat, Priority, Tags and Waiting On
  - Date fields reuse Calendar's mini-month and quick time entry, and Repeat is a simpler version of Calendar's recurrence editor.
  - Contact, Tag and text blockers each have an × to clear them.
- **Footer:** created and updated dates, and "Done 14 times · last on 2 Dec" for recurring tasks. The menu holds Archive, Delete and Copy link.
- **"Show on Board from"** is the dialog's label for the Start date, because "Start date" reads like when the work must begin. A one-off task takes a date or none. A recurring task offers "Start of the week it's due" (the default) or "N days before due".
- **No Save button.** Every change saves as it is made. Closing after clearing the title puts the old title back, and a new task closed without any text is dropped.
- **Next and previous.** ↑/↓ buttons in the header open the previous or next card in Board order: down a Column, then on into the next one. In a list they follow the list. Inside a Subtask they step through its parent's Subtasks. `j`/`k` and the arrow keys do the same while nobody is typing, and `x` checks off the open task without closing it.
- **Subtasks open in the same dialog** with a breadcrumb back to the parent ("T-12 Plan trip › T-15 Book flights"). `Esc` returns to the parent first, then closes. Dialogs never stack.

### Workbench (Tasks & Scratchpad)

- **A non-modal, resizable right-edge drawer** fixed below the full-width Workspace Header (`Ctrl+]` and the header toggle, desktop only). By default it floats over the active App without shifting page layout, following the shared overlay treatment ([ADR-0008](0008-web-ui-shell-navigation-and-design-system.md): `0.75rem` inline-start corners, hairline border, and overlay shadow in Inset & Cards and Inset & Flat; `0.25rem` corners, `--border-strong`, and `--shadow-sheet` in Flat Architectural). Its left edge drags or resizes via keyboard (`360px` default, `300px` min, `min(560px, 50vw)` max), saved per user per browser in `localStorage`.
- **Optional Pin-to-Dock on wide monitors (`≥1440px`):** A Pin / Unpin button beside `×` in the Workbench header (hidden below `1440px`, moving focus to the close button if focused when hidden) pins Workbench into a docked right-edge column while keeping the Workspace Header full width. Pinning lowers the drawer's `z-index` from its floating `20` to `5` (sitting below the Workspace Header's `6` and `.dialog-backdrop`'s `20`), frames it on the chrome as a rounded inset sheet (`0.625rem` radius, `--shadow-sheet`) beside `.work-surface` in Inset & Cards and Inset & Flat or edge to edge with a left hairline and no shadow in Flat Architectural, and publishes `--workbench-docked-offset` on `:root` so `.workspace` reserves a right grid track and pushes `#workspace-main` left in lockstep with live resizing. Pin state (`outpost:workbench-pinned:<userID>`) and open/closed state while pinned (`outpost:workbench-pinned-open:<userID>`) persist per user in `localStorage` (not backend preferences) through named open/close actions (leaving crash-boundary resets strictly in-memory): wide reloads restore a pinned-open docked Workbench and preload its lazy chunk immediately, while closing via `×`, `Ctrl+]`, or narrow-window `Esc` remembers the closed state without clearing the pin preference. Narrowing an open pinned window below `1440px` falls back automatically to floating and re-docks on widen; loading below `1440px` stays closed and never auto-opens when widened later.
- **Overlay coordination, cross-App layout, and keyboard isolation:** While Workbench is open on desktop (floating or docked), `:root` publishes `--workbench-offset` so docked/minimized Mail Compose, the Activity & Uploads tray, bottom-center toasts, Mail Undo Send, and bottom-center Calendar/Tasks reminder trays shift cleanly to its left, while an expanded Mail Compose modal sits above it. The Tasks reminder tray (`.task-reminder-tray`) anchors **bottom-center** across every App, clearing `--workbench-offset` and a docked desktop Mail Compose sheet, stacking above any open Calendar reminder tray (`--calendar-tray-offset`), and lifting above the bottom tab bar and upload tray on phones (`<768px`). When Workbench is docked, Calendar's non-modal event-draft backdrop stops at `--workbench-docked-offset`, and Notes measures `#workspace-main`'s width (`< 1044px`) via `ResizeObserver` so docking at `1440px` (or keeping the Navigation Rail expanded at `1100–1220px`) folds Notes' folder sidebar cleanly into its picker instead of cramping three panes. Pressing `Esc` inside a floating Workbench closes it unless an inner Workbench popover, menu, dialog, or input consumes it; inside a docked Workbench, inner Workbench overlays still close normally while unhandled `Esc` is swallowed without closing Workbench or leaking to background `window` listeners (such as Calendar search). Focus inside Workbench isolates background App single-key shortcuts (`j`/`k`/`e`/`#`/`Delete`) while leaving App shortcuts active whenever focus is in the App.
- **Pinned Mini Calendar at top:** Displays a compact month grid with ISO week numbers (`W`), a single filled circular indicator on today's date, and a `Today` button between `<` and `>` to jump back to the current month; clicking any day navigates to `/calendar` on that date.
- **Flush full-bleed Tasks / Scratchpad tabs below Mini Calendar:** Full-width 50/50 bottom-attached tabs sit directly above the panel body — inactive tabs sit recessed on `--bg-sidebar` with a bottom hairline and center divider, while the active tab lifts to the drawer's background (`--bg-elevated` when floating, `--bg-canvas` when docked) with a transparent bottom border so it connects directly into the panel below.
  - **Tasks panel:** A Microsoft To Do–style single grouped list. Its toolbar reads **All tasks** in the default `'columns'` scope (showing `N of M columns` when filtered to a subset), or **Today** / **Upcoming** for scheduled scopes. In the default scope, collapsible section headers group active non-Done Columns (Inbox, To Do, In Progress, plus custom Columns; **Done** excluded). A **Filter** popover switches Scope between **All** (stored as `'columns'`), **Today**, and **Upcoming**, with multi-select **Columns** checkboxes, multi-select `#tag` OR pills, and Reset, persisted per account via `GET`/`PATCH /api/v1/me/preferences` (`workbench_task_scope`, `workbench_task_columns`, `workbench_task_tags`). Tasks can be dragged across section headers to change Columns and reordered within a section, checked off with Undo, and clicked once to open the Task dialog over the current App. Each section has an inline `+ Add task` input creating directly into that Column; external triggers (`+ New → New task`, Mail "Add to Tasks") open Workbench on Tasks with Inbox quick-add focused and prefilled.
  - **Scratchpad panel:** Stored privately on disk (`<data_dir>/scratchpads/<workspace_id>.md`) and mirrored in SQLite (`note_scratchpads`) for strong-ETag concurrency and `VACUUM INTO` backup/restore (`GET`/`PUT /api/v1/notes/scratchpad`), keeping it hidden from Drive and Notes folders so it can never be accidentally deleted and works even on S3 or read-only Drive Workspaces. Also surfaced as a top-level **Scratchpad** entry in the Notes App Drawer (`/notes?view=scratchpad`) below **All notes** and **Pinned**. Both views share a single live session (no `412` conflicts) and the Notes rich-text formatting bar (`Aa`, `B`, `I`, checklist, link, plus `@` Link Outpost item, Table, and Horizontal rule, which fold into an Insert menu on narrow widths and inside Workbench), plus a one-click **Save as Note** button that flushes, creates a new Note with `Idempotency-Key`, and clears Scratchpad only after `201 Created` succeeds.
  - **Inside the Tasks App (`/tasks`):** Workbench stays available on desktop, hiding the Tasks tab and opening straight to **Scratchpad** (with a `--bg-sidebar` section header) so two task lists never sit side by side (remembering the preferred tab on other Apps).
- **Phones (`<768px`)** have no Workbench drawer or header toggle. Quick-add lives in `+`, and `/tasks` renders List view.

### Settings

- **Settings → Tasks** is a page in the Apps group, between Calendar and Notes. Every App has one.
  - **Auto-archive finished tasks:** on, after 2 weeks. The choices are After 1 week, After 2 weeks, After 1 month and Never.
  - **Reminders**, which set what a new task starts with. Each task can still change its own:
    - Tasks with a time: At the due time (the default), 5, 15, 30 or 60 minutes before, 1 day before, or No reminder.
    - Tasks with only a date: No reminder (the default), On the day, or The day before.
    - Time of day for date-only reminders: 9:00 by default.
  - Workbench's Tasks filter preferences (`workbench_task_scope`, `workbench_task_columns`, `workbench_task_tags`) are edited directly inside Workbench's Filter popover and sync per account rather than adding a separate Settings form.
- **Settings → Notifications** holds a top-level **Badges** section (`badge_mode`: **Dot** *(default)*, **Count**, or **Off**) that controls badges uniformly across the **Mail** rail icon, **Tasks** rail icon, and desktop **Workbench** toggle ([ADR-0008](0008-web-ui-shell-navigation-and-design-system.md)), plus a **Tasks** section beside Calendar and Mail for Tasks desktop notifications.
- **Settings → Calendar** holds the switches for the Birthdays and Tasks calendars and the Import section ([ADR-0030](0030-tasks-across-the-pillars.md)).
- **Not settings:** the Columns a Board starts with (always Inbox, To Do, In Progress and Done, then edited on the Board), and "N days before due", which is set on each task.

### Selection, menus and shortcuts

- **Click selects, double-click or `Enter` opens,** on Board cards and List rows. Workbench's Tasks panel is the exception: it has no multi-select, so one click opens a task there.
- **The keyboard works from the start.** The arrow keys and `j`/`k` work as soon as the page loads, and the first press selects the first card. `x` keeps the task selected as it moves to Done, so the keyboard isn't lost. Closing the dialog leaves its card selected, or the parent card when a Subtask was open.
- **Selection** is click, Cmd-click and Shift-click, as in Mail, Drive and Notes. The round checkbox only completes a task. With several selected, the toolbar offers Move, Tag, Priority, Due date, Archive and Delete.
- **The right-click menu** on a card or row holds Open, Check off, Move to ▸, Waiting on…, Snooze ▸, Priority ▸, Add tag…, Make subtask of…, Copy link, Copy `T-12`, Archive and Delete. The dialog's menu holds the same items, minus Open.
- **Shortcuts,** customizable like the others:
  - `j`/`k` or ↑/↓ walk every card in Board order, carrying on into the next Column at the end of one. ←/→ jump to the same spot in the next Column. `Enter` opens a card, and `Esc` closes it.
  - `x` checks off, `e` archives, `#`, `Delete`, or `Backspace` trashes (`#` and `Delete` inside the Task dialog), `b` snoozes (matching Mail), `w` opens "Waiting on…".
  - `Shift+←/→` moves a card between Columns, and `Shift+↑/↓` moves it within a Column.
  - `c` or `n` adds to Inbox.
- **Undo** follows every check-off, move, archive and delete.

## Tried and dropped

- **A detail pane beside the Board.** It makes moving between cards quicker, but it squeezes the Columns. The dialog with next and previous controls gives focus without that cost.
- **A full page per task.** Losing sight of the Board for every edit was too heavy.
- **Nesting on any drop over a card.** Quick drags across the Board would nest cards by accident, so nesting waits for a short pause.
- **A plain grey for blocked cards.** It doesn't adapt to the theme, and it reads as "disabled" when the card is still the User's work.
- **Hatched and warm-tint waiting surfaces.** Both were tried beside the sunken one in the prototype, and the sunken one was picked.
- **A dialog that sizes to each task.** Stepping between tasks made it grow and shrink under the pointer.
- **A fixed bottom-right 5-state floating Task List (`minimized`, `docked`, `folded`, `expanded`, `window`) and `/tasks/float` pop-out window.** Capping the floating card at ~420px felt cramped, juggling five layout states (whose bottom-corner `docked` state was unrelated to today's Workbench Pin-to-Dock) and `<85rem` auto-fold mutual-exclusion with docked Mail Compose proved brittle, and a tiny corner box left no room for a mini calendar or scratchpad. Replaced by the full-height, resizable right-edge **Workbench** drawer, which coordinates overlays with `--workbench-offset` (and reserves a side-by-side grid track with `--workbench-docked-offset` when pinned on wide monitors).
- **Backing Scratchpad with a pinned `Notes/Scratchpad.md` file inside Drive.** Users could accidentally delete, rename, or unpin it, it cluttered Drive/Pinned notes, and read-only Drive Workspaces couldn't save it. Moved to a private local file (`<data_dir>/scratchpads/<workspace_id>.md`) mirrored in SQLite, paired with a dedicated top-level Scratchpad slot in the Notes App Drawer.
- **Double-click to open in Workbench's Tasks panel.** With no multi-select there, a single click opens the task directly.
- **A full Kanban mini-Board inside Workbench.** Nesting subtasks and side-by-side columns belong on the full `/tasks` Board; Workbench stays a single vertical grouped list with drag-and-drop across collapsible Column headers.
- **A scroll area inside cards.** It makes a scroll inside a scroll, which is fiddly with a trackpad.
- **Settings for starting Columns and a default "days before due".** Each would be used once at most, and both are easier to set where they show.
- **Task export.** The Instance backup and the API cover getting tasks out for now. Export and import are left for later.
- **Per-app `Count`-default badge preferences and bottom-right reminder trays.** Separate Mail/Tasks `Count` defaults kept noisy numbers on the Rail and left Workbench out of sync, while bottom-right reminder trays collided with corner chrome. Replaced by one Workspace-wide `Dot`-default badge setting (`badge_mode`) covering Mail, Tasks, and Workbench, and bottom-center reminder trays clearing `--workbench-offset`.
- **Alphabetical indented tag tree with `Cmd/Ctrl+Click` multi-select in the Tasks sidebar.** Diverged visually from Notes' collapsible `.tag-pill` cloud and required modifier keys for multi-tag filtering on touchscreens; replaced by the shared collapsible `#tag <count>` pill cloud across Notes, Tasks, and Drive ([ADR-0033](0033-universal-workspace-tags-and-drive-tagging.md)).
