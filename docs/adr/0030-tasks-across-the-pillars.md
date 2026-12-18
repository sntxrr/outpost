---
status: accepted
---

# Tasks reach the other Apps through the Tasks calendar, Add to Tasks and two-way links

Tasks live in their own App ([ADR-0028](0028-tasks-storage-api-and-realtime.md), [ADR-0029](0029-tasks-pillar-ui.md)), but most tasks are about something elsewhere in Outpost: an email to answer, a meeting to prepare for, a Note to finish, a person to chase. This record covers how Tasks show up in Calendar, Mail, Notes, Drive and Contacts, how reminders reach the User, and how links to items in other Apps survive those items moving.

## Decision

### The Tasks calendar

- **Tasks appear on the Calendar through one built-in, read-only calendar called "Tasks".** It has no events of its own and can't be edited, shared or deleted. When enabled, it is also exposed as a read-only `VEVENT` collection over Outpost's embedded CalDAV server (`/dav/<handle>/calendars/_tasks/`, [ADR-0004](0004-caldav-carddav-and-external-sync.md)) by default, with a nested "Show on other devices" opt-out toggle in Settings → Calendar; two-way `VTODO` sync remains out of scope.
- **Two levels, the same as Birthdays.** Settings → Calendar has a switch for the Birthdays calendar and one for the Tasks calendar, both on by default. Turning one off removes it from the Calendar, sidebar entry included. While it is on, its checkbox in the sidebar shows or hides it on the grid like any other calendar, and that choice is saved for the account. Birthdays changes to match: it is already on by default today, and gains this separate enabled switch vs. sidebar visibility checkbox.
- **It shows every open Task and Subtask with a due date,** plus the ones finished that day, crossed out. Tasks with no due date never appear.
- **Every task is the same height as an all-day chip.** A date-only task sits in the all-day strip. A task with a due time sits at that time in the day and week views, still at chip height, so a task never looks like a booked block of time.
- **Clicking a task opens the task dialog over the Calendar.** Its checkbox checks it off.
- **Dragging a task to another day or time is a Snooze.** It changes the current due date, and the reminder moves with it. A repeating task's schedule stays as it was.
- **An overdue task stays on the day it was due, in red.** It doesn't pile up on today, which is the Today view's job.
- **A repeating task shows only its current due date.** The next occurrence appears on the Calendar when it comes back on the Board and in Workbench, as [ADR-0028](0028-tasks-storage-api-and-realtime.md) describes, and not before.

### The Calendar sidebar

- **The sidebar lists calendars and nothing else.** The sync status lines ("Two-way sync · Following", "Up to date") and the "Sync now" buttons under accounts and Subscriptions leave it. They live in Settings → Calendar & Contacts accounts.
- **A warning icon appears on an account or Subscription heading only when its sync needs the User,** such as signing in again or a failing sync. It opens that account's Settings page. The bell keeps its sync alerts.
- **A lock icon marks a read-only calendar,** with "Read only" as its tooltip, in place of the "Read only" text.
- **"Manage calendars" goes.** Its "Subscriptions and sync" link was already covered by the "Calendar settings" link at the bottom of the sidebar, and "Import events" moves to an Import section in Settings → Calendar. The "+" for a new local calendar stays.
- **Birthdays and Tasks sit under a "From apps" heading** at the bottom of the list. Without a heading, Birthdays read as part of whichever account was listed last, and mixing them into Local calendars would suggest they can be edited or deleted.

### Reminders

- **A task with a due time reminds at that time by default.** The choices are at the time, or 5, 15, 30 or 60 minutes before, or 1 day before.
- **A date-only task reminds only when the User adds a reminder.** The choices are on the day or the day before, at a set time of day. That time, and both defaults, are User settings ([ADR-0029](0029-tasks-pillar-ui.md)).
- **Task reminders behave exactly like Calendar reminders.** Clicking one opens the task, and × dismisses it. The bell gets a **Tasks** group whose entries have one "Open task" button. Check off and Snooze stay in the task dialog. Nothing in the app has action buttons on reminders today, and if quick actions are ever added, Calendar and Tasks get them together.
- **There is no daily summary.** The Rail badge already shows how many tasks are due today or overdue.

### Add to Tasks

- **Emails, Calendar events, Notes, Drive files and Contacts get an "Add to Tasks" button with two choices:**
  - **New task** opens Workbench on the Tasks panel with Inbox quick-add focused, filled in with the item's title and a chip linking to the item. The User can change the title or type a date or `#tag` before pressing Enter, and the task lands in Inbox like every quick-add. On a Contact, the quick-add is filled in with "Waiting on @Name" instead.
  - **Add to a task…** opens a small search of open and finished tasks, by title or `T-` number, leaving out archived ones. With nothing typed it lists Today's tasks and the tasks opened most recently. Picking a task adds the item as one of its links and shows a "Linked to T-12 · Undo" toast. On a Contact it adds the Contact as a link, and the User can make them a Waiting On from inside the task.
- **In Mail the button sits in the conversation toolbar** and links to the one message it was used on. Opening that link shows the conversation, scrolled to that message.

### Tasks that follow an event or a birthday

- **"New task" on an event makes a task that follows the event's dates, one way.** The event leads and the task follows. The quick-add shows the event's title, which the User usually changes ("Buy present"), its date as the due date, and a "Shows" chip for 1 day, 3 days, 1 week or 2 weeks before.
  - **When the event moves, the task moves,** whether it was moved in Outpost or in another app (sync finds it by its UID).
  - **A repeating event's task repeats on the event's own schedule,** so repeats Tasks can't express itself, like "2nd Tuesday" or skipped dates, just work. Checking the task off brings it back for the event's next date. Snooze moves this time only.
  - **One-off events work the same way:** "Prepare slides" made from a meeting moves when the meeting is rescheduled.
  - **A birthday entry's task follows the Contact's birthday** every year and links to the Contact, since birthdays are not events.
- **Editing the task never moves the event.** Changing a following task's due date asks "Stop following the event and set your own date?" with Cancel and Proceed. The dialog shows the due date as "With Daughter's birthday · 1 week before".
- **Deleting the event asks about its following tasks.**
  - **Deleted in Outpost:** the delete dialog asks with buttons: Cancel, "Delete event only", and "Delete event and task" (or "…and 3 tasks"). Deleted tasks go to Trash. Tasks that only link to the event are not offered; their link turns into a greyed "Deleted" link.
  - **One date of a repeating event, or "this and following",** never asks. The task skips that date, or stops repeating after the series' last date.
  - **Deleted in another app:** nobody is there to ask, so the task keeps its last date, stops following, and is marked "Its event was deleted" with Keep and Delete buttons on the card and in the task dialog. A bell entry in the Tasks group says the same, with "Open task". Nothing is deleted without the User choosing it.
- **"Add to a task…" on an event only adds a link.** The existing task keeps its own dates.

### Links in both directions

- **Every item a task links to lists its linked tasks,** each with a checkbox, beside its "Add to Tasks" button:
  - a Note's side panel, next to its related notes
  - an event's popover
  - an email's conversation header
  - a Drive file's details
  - a Contact's page, which also lists the tasks waiting on that Contact
- **"+ Add link" uses the app-wide search** ([ADR-0010](0010-per-pillar-and-unified-cross-pillar-search.md)), extended to take a kind filter and to find Tasks. Results are grouped by kind (Notes, Files, Events, Emails, Contacts, Tasks) with a filter row to narrow them to one. With nothing typed it shows items opened recently. "Browse Drive…" opens the existing Drive picker for files the User would rather find by folder.

### Links that follow emails and events

- **An email link remembers the message's Message-ID** (and the Mail Account as a tie-breaker), the permanent identifier the sender's mail program puts on every email, as well as the current copy's `msg_` ID and the subject, sender and date for display.
  - Outpost gives each stored copy of an email its own `msg_` ID. Filing an email inside Outpost keeps that ID. Filing it in another mail app makes sync store a new copy with a new ID, and removing and re-adding a Mail Account gives it a new `mac_` ID. The Message-ID is the same across folders and re-added accounts.
  - **Opening a link tries the stored `msg_` ID first.** If that copy is gone, the server looks for the same Message-ID anywhere in the Workspace (preferring the same Mail Account and non-Trash folders first), updates the link to the copy it finds and opens it.
  - **Found only in Trash-role folders**, the link shows "In Trash". **Found nowhere**, it shows "Deleted · Re: Invoice from Dana, 3 Dec". It comes back to life if the email reappears, for example when a removed Mail Account is added again.
  - **The tasks linked to an email are looked up by Workspace and Message-ID,** so they show on every copy of it, in every folder.
  - **Calendar events created via Mail's "Add to calendar" reuse this same private link pattern** (`calendar_event_email_links`), storing the link strictly in Outpost's local SQLite database and never serializing it into iCalendar `VEVENT` payloads, `.ics` exports, CalDAV/Google sync, or outgoing invite emails.
  - **An email with no Message-ID** is linked by its `msg_` ID alone.
- **An event link does the same with the event's UID,** the permanent identifier every calendar event carries, so an event moved to another calendar in another app keeps its links.
- **Notes, Drive files, Contacts and Tasks need no fallback.** Their IDs stay the same when they are renamed or moved.

### `[[`, `#` and `@`

- **`[[` in a task's description works as it does in Notes.** `[[Trip plan]]` finds a Note by title, path or alias, with the same autocomplete Notes uses, and `[[T-12]]` opens a task. As [ADR-0028](0028-tasks-storage-api-and-realtime.md) says, these are clickable text, not links of the task.
- **`[[` in Note files stays strictly Notes-only.** In Obsidian or any other Markdown app a `[[T-12]]` would show as a link to a missing note ([ADR-0012](0012-notes-editor-ux-and-obsidian-markdown-round-tripping.md)). A Note shows its database-backed linked tasks through its side panel instead.
- **Notes, standalone Drive Markdown, and Scratchpad support `@` Item Links (`outpost-item://`).** Typing `@` at a word boundary (or clicking the Formatting Bar `@` button) lets the User search Contacts, Emails, Tasks, Calendar events, Drive files, and Notes from the same Workspace search and recent-items list. Picking a Note inside Notes or Scratchpad inserts a standard `[[Note]]` wikilink so backlinks and auto-rename updates stay native; picking any other item inserts a standard Markdown link `[Label](outpost-item://<kind>/<id>)` (distinct from [ADR-0031](0031-mcp-server-transport-and-permission-model.md)'s MCP `outpost://` URIs) that resolves live through `POST /api/v1/notes/resolve-item-link`, reusing Tasks' Email Message-ID and Calendar-UID healing logic without adding two-way backlinks on the target item.
- **The Notes editor gets a `#` autocomplete** from the same merged tag list Tasks uses (`GET /api/v1/tags`), so Notes and Tasks suggest the same Tags.
- **`@` in Tasks (Task descriptions and Waiting On) stays Contacts-only.** It finds only Contacts that already exist, by name or email, and never creates one. People who aren't saved go in Waiting On as plain text. When a Contact is deleted, its chip stays as a greyed last-known name, as deleted links do.

## Tried and dropped

- **Action buttons on task reminders (Check off, Snooze 1 hour, Tomorrow 9:00).** No other reminder or bell entry in Outpost has them, so they would have made Tasks behave differently from Calendar.
- **Timed tasks drawn as slim blocks at their time.** Different heights for timed and date-only tasks gave tasks two looks on the Calendar.
- **Drawing future repeats of a repeating task.** A daily task would fill every day with copies that can't be checked off, and Snooze moves only the current date.
- **"Add to Tasks" as a one-click create with an Undo toast.** It was faster, but the User couldn't fix the title or add a date, and couldn't add the item to a task that already exists.
- **A separate search built only for links.** It would have drifted away from the app-wide search.
- **Linking emails by `msg_` ID alone.** Filing the email in another mail app would have broken the link.
- **Copying an event's date into the task.** The task and the event drifted apart as soon as either moved.
- **Following both ways.** Snoozing "Buy present" on the Tasks calendar would have moved the birthday itself, and on a shared iCloud calendar, moved it for everyone.
- **A checkbox in the event's delete dialog.** Buttons make the choice plainly.
- **Sync status and "Sync now" in the Calendar sidebar.** They are settings, and they crowded the calendar list. The warning icon keeps a broken sync visible.

## Consequences

- Unified Search needs a kind filter and a Tasks source, and the header search can start using it.
- Mail, Calendar, Notes, Drive and Contacts each gain an "Add to Tasks" button and a linked-tasks list, so the Tasks build touches every App's UI.
- The server needs a lookup from an item to the tasks that link to it, keyed by Message-ID for emails and UID for events.
- A following task's due dates come from the Calendar's own occurrence expansion, so Calendar and Tasks share that code, and event sync has to tell Tasks when an event moves or disappears.
- The Calendar sidebar cleanup and the Birthdays change are built as part of the Tasks work, not as a separate fix.
- Task reminders use the shipped Web Push setup ([ADR-0026](0026-push-notifications.md)) and deliver both in open tabs and when no tab is focused.
