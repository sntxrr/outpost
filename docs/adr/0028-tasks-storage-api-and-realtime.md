---
status: accepted
---

# Tasks are rows in `outpost.db` behind `/api/v1/tasks`

Tasks is the sixth App: one Board per User, with Stages, Cards, one level of Subtasks, Waiting On blockers, Tags and `[[` links. Unlike Notes, which live as Markdown files in Drive, Tasks have no file form to round-trip, and CalDAV `VTODO` sync is out of scope for v1. The web app and the future mobile app both use the HTTP API, so the API follows the conventions in [ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md).

## Decision

### Records and IDs

- **Tasks and Subtasks are one table.** A Subtask is a task row whose `parent_id` points at a top-level task. Nesting stops at one level, and the server refuses deeper nesting. Every row has an internal `tsk_` ID and a `T-` number.
- **`T-` numbers come from a per-Workspace counter.** The counter is a row that is incremented in the same transaction as the insert. Tasks and Subtasks share it, and a number is never reused, not even after a purge.
- **Stages are their own table** (`col_` IDs; `column` in the API and database), each with a name and an order. Two Stages have fixed roles: **Inbox** and **Done** can be renamed but not deleted. Deleting another Stage asks where its cards go and defaults to Inbox. **Archive** and **Trash** are not Stages. They are fixed sections of the Board.
- **Order is a sortable text key** on each card, each Subtask within its parent, and each Stage. A move writes a key between its two neighbours and changes only the moved row, so drags on two devices never rewrite a whole Stage.

### Fields

- Title (plain text), description (Markdown), priority (None, Low, Medium, High), Stage, Tags, links, Waiting On, due date with optional due time and reminder, Start date, and recurrence.
- **Typed `#`, `@` and `[[` in a title become chips.** The client takes them out of the title and saves them as Tags, Contacts and links, so a title is saved as "Call plumber", not "Call plumber #home". In the description they are plain Markdown: a `[[link]]` there is clickable but is not one of the task's links, and `#` and `@` mean nothing special. The chips are the only place a task's Tags, Contacts and links live.
- **Due times are clock times.** A due date is `YYYY-MM-DD`, and a due time is a floating `HH:MM` with no zone. Both are read in the User's timezone: the `calendar_timezone` preference, or the browser's zone when it is unset. Jobs that run on the server use the preference, or else the zone the browser last reported.
- **Snooze keeps the schedule.** A task stores its current due date and its scheduled one. Snooze changes only the current one, and the reminder moves with it. A task snoozed with no due date gets one. The next occurrence of a recurring task follows the scheduled date.
- **A task can follow an event or a birthday.** It stores the event, found by its UID, or the Contact, and takes its due dates and repeats from it, one way ([ADR-0030](0030-tasks-across-the-pillars.md)).

### Links and Waiting On

- **Links point at an ID, never a title.** Targets are Notes and Drive files (`itm_`), Tasks (`tsk_`), Calendar events (`evt_`), Emails (`msg_`) and Contacts (`cnt_`). A Note's ID is its Drive item ID, so renaming or moving the Note keeps the link. Each link stores its target's last known title. A target in Trash shows that title with an "In Trash" marker and works again if restored. A target that is gone for good stays as a greyed "Deleted" link until the User removes it. Email and event links also keep the Message-ID or UID, so they follow an email or event moved in another app ([ADR-0030](0030-tasks-across-the-pillars.md)).
- **Waiting On has four kinds:** a Task or Subtask, a Contact, a Tag, or plain text. Only a Task blocker clears itself, when that task is checked off. For a recurring blocker that means checking off any one occurrence. The other kinds are reminders the User clears by hand. A cleared blocker is deleted, with no history.
- **Task blockers cannot form a cycle.** The server refuses one with `409 Conflict`.
- **Trashed blockers come back.** A blocker in Trash shows a "Blocker deleted" chip, and restoring it brings the dependency back. Purging it, or dismissing the chip, removes the dependency. An archived blocker was already done, so its dependency is already cleared.

### Tags

- **There is no tag registry.** A Tag exists while any Note, Task, or Drive item uses it ([ADR-0033](0033-universal-workspace-tags-and-drive-tagging.md)). Task tags are stored per task with every parent of a nested tag, the same way `note_tag_paths` and `drive_item_tag_paths` work, and are case-folded and shown in lowercase as in Notes. Renaming a tag everywhere is not in v1, because it would mean rewriting note files.
- **`GET /api/v1/tags` merges Notes, Task, and Drive tags.** It matches without regard to case, sums the counts, keeps the newest last-used time, and takes a prefix and a limit so the `#` picker across Notes, Tasks, Drive, and Unified Search asks for its top rows as the User types. `GET /api/v1/notes/tags` stays.

### Completion, Done, Archive and Trash

- **Checking off a task moves it to Done** and remembers its previous Stage for uncheck and Undo. Dragging into Done checks it off, and dragging out unchecks it. A previous Stage that has since been deleted means Inbox.
- **Parents and Subtasks.** Checking off a parent also checks off its open Subtasks, with Undo. Checking off the last Subtask does not complete the parent. A Subtask's due date counts toward Today and the Rail badge on its own.
- **Done auto-archives after 2 weeks.** A daily maintenance job archives tasks finished longer ago than the User's setting: 1 week, 2 weeks (the default), 1 month or Never ([ADR-0029](0029-tasks-pillar-ui.md)). "Archive" and "Archive all done" still work by hand, and an archived task can be unarchived at any time. Archive is permanent and left out of search unless `in:archive` is used. Recurring tasks are never auto-archived.
- **Trash is a `deleted_at` time on the row.** A deleted task takes its Subtasks with it. A daily maintenance job purges rows older than 30 days. A Subtask deleted on its own and later restored goes back under its parent when the parent exists. When the parent is in Trash or gone, the Subtask comes back as a top-level task in Inbox.

### Nesting moves

- Dragging a task onto another makes it a Subtask. Any Subtasks it already had move up beside it under the new parent, with Undo.
- Dragging a Subtask out makes it a task in the Stage it is dropped in. "Make task" from a menu puts it in its parent's Stage, just below the parent.

### Start date, Upcoming and recurrence

- **Upcoming is worked out when the Board is read.** A task whose Start date is after today, in the User's timezone, keeps its Stage but is left off the Board and listed in Upcoming. On its Start date it shows at the top of that Stage. No job moves it.
- **Recurrence follows the schedule, not the finish date.** A task can repeat every N days, weeks, months or years, and a weekly repeat can name weekdays. Recurring tasks need a due date. A task finished late jumps to the next date that hasn't passed. "Repeat N days after I finish" is not in v1.
- **A finished occurrence waits in Done, then returns.** Checking off a recurring task records the occurrence and moves the card to Done, with a "Back <date>" label. Dragging it onto Done does the same. It comes back unchecked, at the top of its previous Stage, on the first day of the week its next due date falls in. The first day of the week comes from the `calendar_week_start` preference. It never comes back sooner than the day after it was finished. For monthly and yearly repeats, "Show X days before due" can set the return date instead. Like Upcoming, the return is worked out when the Board is read, from the stored return date. "Stop repeating" ends the series and leaves an ordinary task.
- **Each finished occurrence is a row** in a completion history table, holding the due date and the time it was finished. That lets a card say "Done 14 times · last on 2 Dec".

### Reminders

- **Task reminders follow [ADR-0026](0026-push-notifications.md)** and use the same poll-and-record pattern as Calendar reminders ([ADR-0030](0030-tasks-across-the-pillars.md)). A periodic `webpush.poll_task_reminders` job scans due reminders across a rolling lookback window, records each sent reminder once in `task_reminder_pushes` (24-hour retention) so it fires once and survives restarts, and sends a zero-content Web Push carrying only the `task_reminder` type and the task ID. The service worker suppresses the push when an Outpost tab is focused. Open tabs poll `/api/v1/tasks/reminders` to show reminders in the bell, as toasts, and as browser notifications, with server-synced cross-device dismissals via `/api/v1/me/notifications/dismissals` (`notification_dismissals`, closing matching `outpost-task-<tsk>` OS notifications across devices, matching Calendar). Snoozing, editing the due date, completing, archiving, or deleting a task updates its due/reminder fields so it naturally moves or stops firing.

### API

- **Resources:**
  - `GET/POST /api/v1/tasks`: a filtered list, paged by cursor. Filters are view (`board`, `today`, `upcoming`, `archive`, `trash`), Stage, parent, tag and the search operators in [ADR-0010](0010-per-pillar-and-unified-cross-pillar-search.md). Done is ordered by most recently finished first.
  - `GET/PATCH/DELETE /api/v1/tasks/{id}`, where `{id}` accepts either the `tsk_` ID or the `T-` number (`T-12`, `T-012`, `t-12`). The response always gives both.
  - `GET/POST/PATCH/DELETE /api/v1/tasks/columns`.
- **Actions are POSTs:** `move` (Stage plus the neighbour it goes before or after, or a new parent), `complete`, `uncomplete`, `snooze`, `archive`, `unarchive`, `restore`, `stop-repeating`, and a bulk endpoint. Each takes an `Idempotency-Key`, so a phone on a bad connection can retry it safely.
- **Edits use `If-Match`** with the task's version. A PATCH replaces Tags, links and Waiting On as whole lists, so two devices can't merge half of each other's edits.
- **`GET /api/v1/tasks/counts`** returns the due-today-or-overdue number for the Rail badge.
- **Errors** use the existing Problem codes. New ones: `task_nesting_too_deep`, `task_dependency_cycle` and `column_protected`.

### Search and realtime

- **`tasks_fts` is written in the same transaction** as the task, as [ADR-0010](0010-per-pillar-and-unified-cross-pillar-search.md) describes.
- **Every change is appended to `workspace_changes`** in its transaction, and after commit an `item.changed` event goes out with pillar `tasks` and resource type `task` or `column`. As elsewhere, the event says only what changed, and the client fetches the record. The web app fetches the badge count again on any task event and at local midnight.

## Tried and dropped

- **A Tag registry with rename and colours.** It can drift from what note files actually say, and it is more to build.
- **Fractional numbers or whole-Stage renumbering for order.** Numbers run out of precision, and renumbering makes concurrent drags conflict.
- **Moving tasks out of Upcoming with a job.** A read-time check is simpler, and it can't miss a day while the server is down.
- **Returning a finished recurring task to its Stage at once.** It put the card straight back in front of the User after they had dealt with it.
- **`#` and `@` in the description counting as Tags and Contacts.** A task could then have a tag with no chip to remove it by.

## Consequences

- Backups of `outpost.db` include Tasks, because there are no Task files.
- Task reminders use the shipped Web Push setup ([ADR-0026](0026-push-notifications.md)) and deliver both in open tabs and when no Outpost tab is focused.
- `is:done` and the Board's Stages depend on the User's today, because recurring returns and Upcoming are worked out when they are read.
