# Outpost

Self-hostable personal workspace and productivity suite unifying Email, Drive, Notes, Calendar, Contacts, and Tasks.

## Language

**Instance**:
A single self-hosted Outpost deployment serving one or more Users.
_Avoid_: Server, tenant, installation

**Instance Master Key**:
The operator-managed 256-bit root key (or multi-key ring) that wraps per-User and Instance Data Encryption Keys (DEKs) and derives HMAC subkeys for App Passwords and MCP Access Tokens. Kept separate from SQLite database backups.
_Avoid_: Master secret, root password, DB key

**User**:
A person with an account on an Instance who owns a private Workspace.
_Avoid_: Member, account

**Admin**:
A User with administrative privileges over an Instance.
_Avoid_: Superuser, operator, owner

**Workspace**:
A User's private area on an Instance containing their Email, Drive, Notes, Calendars, Contacts, and Tasks.
_Avoid_: Space, home, profile

**Showcase Workspace**:
The fixed demo Workspace, belonging to the fictional User Maya Lin, that appears in the README and wiki screenshots. It is rebuilt the same way for every docs refresh. Different from the Reference Workspace, which is bulk data for load testing.
_Avoid_: Demo account, sample data, test Workspace

**Reference Workspace**:
A deterministic bulk Workspace seeded with realistic high-volume data across all six **App**s (Email including **Mail View**s and **Mail VIP**s, Drive, Notes, Calendar with recurring events and reminders, Contacts, and Tasks) used to benchmark performance budgets, test stress behavior, and detect regressions. Distinct from the **Showcase Workspace**.
_Avoid_: Load fixture, perf dataset, stress account

**App**:
One of the six core areas of a Workspace: Email, Drive, Notes, Calendar, Contacts, and Tasks.
_Avoid_: Pillar, tool, module

**Navigation Rail**:
The fixed slim icons-only vertical bar on the left edge of the **Workspace** used to switch between **App**s, showing hover tooltips with shortcut hints on desktop web and long-press scrub labels on native tablets. Shown on desktop and on tablets; on upright phones the same Apps are switched from a bar along the bottom edge, and on sideways phones they move to a slim icon-only strip along the left edge clear of the camera cut-out.
_Avoid_: Left bar, app bar, nav bar

**Phone look**:
The single edge-to-edge layout (`data-surface="phone"`) used across every web screen on a phone — any window under `768px` wide or coarse touch screen under `500px` tall (a phone held sideways) — regardless of the **User**'s saved **Surface style**. Replaces inset margins, shadows, and nested cards with `1px` hairlines, a `16px` side gutter, `44px` minimum row heights, full-screen editor pages, and bottom-sheet menus and prompts, keeping hairline borders only on Drive grid tiles and embedded message/note objects (see `docs/adr/0008-web-ui-shell-navigation-and-design-system.md`).
_Avoid_: Mobile theme, compact surface, responsive fallback

**Surface style**:
The per-**User** visual framing choice for **web** desktop and tablet browsers — **Inset & Cards** (`inset`), **Inset & Flat** (`hybrid`), or **Flat Architectural** (`flat`) — set in **User Settings → Profile & Appearance**. Governs how App work areas, containers, section layouts, and overlays are framed across every signed-in web screen in both light and dark modes; native mobile apps on tablets lock exclusively to **Flat Architectural** without altering the User's saved web preference, and phones on both web and mobile always use the single **Phone look** (see `docs/adr/0008-web-ui-shell-navigation-and-design-system.md` and `docs/adr/0035-mobile-apps-use-react-native-with-expo.md`).
_Avoid_: Chrome mode, theme layout, card style, layout theme, card mode, density

**Workspace Header**:
The persistent top bar across all Apps holding the **Unified Search** bar, Universal Create (`+ New`) menu, Workbench toggle (desktop and tablets), notification bell, and User menu (including the Light / Dark / System switcher).
_Avoid_: Top bar, header bar

**App Drawer**:
The collapsible sidebar on the left side of the active App (toggled with `Ctrl+[`), holding that app's folders, calendars, tags, and views.
_Avoid_: Left sidebar, folder pane, pillar sidebar

**Workbench**:
The non-modal, resizable right-edge drawer toggled with `Ctrl+]` holding cross-App day-to-day tools: a mini calendar month view, a grouped Tasks list with account-synced filters, and the Scratchpad. Floats over the active App by default without shifting layout, with an optional Pin-to-Dock mode on wide monitors (`≥1440px`) and wide tablets (`≥1024pt`) that docks Workbench beside the active App and pushes it aside (distinct from docked Mail Compose). Available on desktop and on tablets; never on phones.
_Avoid_: Companion panel, productivity pane, right rail, sidecar, task drawer

**Scratchpad**:
The quick-capture Markdown pad available both inside Workbench and as a top-level entry in the Notes App Drawer. Stored privately on disk (`<data_dir>/scratchpads/<workspace_id>.md`) and mirrored in SQLite for backup/restore so it stays hidden from Drive and can never be accidentally deleted; edits stay live-synced across both views and across tabs, share the Notes Markdown formatting bar (collapsing secondary insert controls like `@` Item Links, tables, and horizontal rules into a compact Insert menu inside Workbench), and offer a one-click "Save as Note" action that promotes the Scratchpad into a new Note before clearing it.
_Avoid_: Scratch notes, sticky note, quick note

**Unified Search**:
The one search that looks across every **App** in a **Workspace** at once and groups what it finds by App, opened from the **Workspace Header** (`Cmd/Ctrl+K` on desktop). Distinct from searching inside a single App, which shows only that App's results with its own filters. On web it shows instant local-cache matches alongside server full-text and **Semantic Search** results; in the mobile apps it also works without a connection, over what is on the device.
_Avoid_: Global search, command palette, universal search, spotlight

**User Settings**:
The single Workspace-wide screen for managing a User's preferences across all Apps, separate from Admin settings.
_Avoid_: Preferences menu, account settings

**Share Link**:
A URL granting access to a specific Drive item or Note to someone outside the owner's Workspace.
_Avoid_: Public link, guest share

**Mail Account**:
An external IMAP, POP, and/or SMTP mailbox configuration connected to a User's Workspace.
_Avoid_: Inbox, email profile, account

**Local-Copy Window**:
The per-`Mail Account` timeframe (default 90 days) for which Outpost eagerly prefetches full IMAP message bodies into `cache/mail/` and SQLite. Messages outside this window keep headers locally and hydrate on demand unless the User enables full-history mail text search (`search_all_mail`), which indexes older plain text in SQLite without writing raw `.eml` blobs to `cache/mail/`.
_Avoid_: Sync window, retention window, prefetch window

**Sending Identity**:
A From address, display name, optional Reply-To, and optional default Signatures (separate defaults for new messages and for replies & forwards) attached to a Mail Account for outgoing email.
_Avoid_: Alias, sender profile, from-address

**Signature**:
A named rich-text (with derived plain-text) email sign-off stored in a Workspace-wide library (`sig_`), selectable as a default for new messages or replies & forwards on any Sending Identity and insertable or swappable on demand from the Mail composer.
_Avoid_: Footer, sign-off template, identity signature

**Mail Rule**:
An ordered, Outpost-run filter (`mrl_`) scoped to all Mail Accounts or a single Mail Account in a Workspace that matches incoming Inbox mail (by sender, recipients, subject, body, attachments, or mailing-list headers) and runs actions automatically on arrival or on demand via Run now (at creation, edit, or from Settings, with Inboxes over 2,000 messages finishing in the background). A Mail Rule can also back a **Mail View**, with or without Inbox-mutating actions (move to folder, archive, trash, mark read, star, or pin).
_Avoid_: Filter, Sieve rule, inbox script, auto-sorter

**Mail View**:
A Mail-only filtered lens over active mail in Email's `Views` section — either a built-in view (**VIP**, **Invites**, **Notifications**, **Newsletters**, **Purchases**) or a view backed by a **Mail Rule**. Outpost-only (never synced as IMAP folders and separate from Workspace **Tag**s), leaving `Inbox` untouched unless a **Mail Rule** moves or archives matching mail.
_Avoid_: Tag, label, smart folder, category, split inbox

**Mail VIP**:
A mark a **User** puts on a person so that mail from them shows in the built-in **VIP** **Mail View**. It belongs to the person, not to a message, and is set from their Contact or from a message they sent.
_Avoid_: Favorite sender, starred contact, priority sender, important contact

**Follow-up Reminder**:
An opt-in reminder on a sent email that alerts the **User** if no reply arrives by a chosen time, while leaving the message in `Sent`. Separate from **Snooze**, which hides received conversations out of `Inbox`.
_Avoid_: Sent snooze, boomerang, waiting-on snooze

**App Password**:
A revocable, device-specific credential generated by a User to authenticate CalDAV and CardDAV clients against their Workspace.
_Avoid_: DAV password, sync password, API key

**MCP Access Token**:
A revocable, `/mcp`-only Bearer credential generated by a User to authenticate headless or CLI MCP clients against their Workspace.
_Avoid_: PAT, API key, MCP password

**MCP Connection**:
An authorized OAuth 2.0 connection between an external MCP client and a User's Workspace.
_Avoid_: Integration, connector, OAuth link

**Step-up Re-authentication**:
A fresh credential verification required within the last 15 minutes on an active session before performing high-impact security or Admin mutations (such as changing a password, modifying TOTP MFA, creating an App Password or MCP Access Token, enabling MCP for a Workspace, approving an MCP Connection, or modifying Admin/OIDC settings).
_Avoid_: Sudo mode, elevated session, fresh login

**Shared Device Session**:
A web sign-in created with the **"Shared device"** option checked on the sign-in screen (for a public, family, or borrowed computer). It never stores Workspace data in local browser storage and signs the **User** out automatically after inactivity, an absolute cap, or closing the browser. Personal browser sessions without the option checked never sign out automatically on inactivity or browser close.
_Avoid_: Public mode, kiosk session, temporary login, incognito session

**Mobile Pairing**:
Signing the Outpost mobile app in by scanning a short-lived, single-use QR code that a **User** who is already signed in on the web shows from **User Settings**, after **Step-up Re-authentication**. The other way to sign the mobile app in is the ordinary sign-in page, with the same result.
_Avoid_: Device linking, QR login, magic link, device code

**App Lock**:
An optional setting in the mobile app that asks for Face ID, a fingerprint or the device passcode before showing anything in Outpost after it has been out of view. Off by default. It hides the screens only: the device stays signed in and notifications still arrive.
_Avoid_: Biometric login, PIN lock, screen lock, privacy lock

**Outpost Drive**:
The standalone native desktop virtual-drive utility (background sync daemon, OS-native mount at `~/Outpost Drive` on Linux/Windows or `~/Library/CloudStorage` on macOS, CLI, file-manager extensions, and tray or Omarchy bar UI) that gives desktop apps and editors on-demand access to a **User**'s Drive files and `Note Folder`s. Distinct from the **Drive** Workspace **App** inside the web and mobile UIs.
_Avoid_: Desktop app, sync client, Drive app, mount agent

**Free Up Space**:
The action in **Outpost Drive** (and mobile Drive) that evicts locally cached bytes to reclaim disk space. On a specific file or folder, **Free Up Space** removes any **Available Offline** mark and evicts local copies back to online-only (blocked if unsent **Pending Changes** exist). Globally (the Offline Manager button or `outpost-drive free-up-space` with no path), it clears only the automatic cache and leaves **Available Offline** items untouched.
_Avoid_: Unpin, dehydrate, evict, clear offline

**Available Offline**:
A mark a **User** puts on a Drive file or folder in the mobile app or **Outpost Drive** so a copy is kept on that device and kept current, for opening without a connection. A marked folder covers everything inside it, including newly added items. Distinct from the automatic cache of things recently opened, which the device may clear at any time and which never evicts **Available Offline** items.
_Avoid_: Pinned file, downloaded, synced folder, saved for offline, offline pin

**Pending Changes**:
Changes a **User** made on a mobile app or in **Outpost Drive** that the **Instance** has not accepted yet — such as an email written without a connection, a note edited on a plane, or offline Drive edits, renames, moves, folder creates, and Trash deletes. They stay durably on that device until the **Instance** accepts them or the **User** cancels them, and the mobile app shows them as "Waiting to send". Distinct from the **Provider Outbox** (which lives on the **Instance**) and from Mail's scheduled sends.
_Avoid_: Outbox, offline queue, outbound queue, offline edits, unsent items

**Push Relay**:
The service run by the Outpost project that passes notifications from an **Instance** to Apple's and Google's push services, so the mobile apps from the app stores can be woken. It is told only that something happened and an opaque ID, never what the notification says. An **Admin** chooses whether their Instance uses it.
_Avoid_: Push server, push gateway, notification server, push proxy

**Storage Backend**:
The underlying plain-file storage location (local filesystem or S3-compatible bucket) backing Drive and Notes for an Instance or Workspace.
_Avoid_: Vault, blob store, filesystem driver

**Note Folder**:
The protected `Notes/` folder at the root of a Workspace’s active Storage Backend. Notes shows Markdown in this folder and its descendants.

**Note Property**:
A named field in a Note’s top-level YAML frontmatter. Notes search indexes property names, scalar values, and scalar list entries.
_Avoid_: Vault, notebook

**Recent Notes**:
The top-level **Recent** view in the Notes **App Drawer** (directly under **All notes**) showing a paged, chronological list of live, non-trashed notes sorted strictly by newest modified first without pinned notes overriding order, mirroring Drive's **Recent** view.
_Avoid_: Latest notes, modified notes, recent files

**Pinned Notes**:
The dedicated **Pinned** view in the Notes **App Drawer** (below **All notes** and **Recent**, and above **Scratchpad**) showing every live, non-trashed, non-hidden pinned Note across the Workspace's `Note Folder`s, paired with a live count badge. Pinning is stored in SQLite without modifying `.md` files, and pinned Notes also stay floated to the top of **All notes** and individual folder lists. Separate from **Pinned Message** in Mail.
_Avoid_: Starred notes, favorite notes, sticky notes

**Item Link**:
An inline Markdown link (`[Label](outpost-item://<kind>/<id>)`) inserted via `@` autocomplete or the Formatting Bar `@` button in Notes, standalone Drive Markdown, and Scratchpad to reference a Contact, Email, Task, Calendar event, or Drive file. Distinct from MCP `outpost://` Resource URIs; picking a Note from `@` inside Notes or Scratchpad inserts a standard `[[Note]]` wikilink instead. Clicking an Item Link in Styled mode resolves live through the Workspace (healing moved Emails by Message-ID and Calendar events by UID), while public Share Links render it as inert plain text.
_Avoid_: Smart link, mention link, cross-app wikilink

**Calendar**:
A collection of events inside a User's Workspace, either hosted locally by Outpost, synced from a Sync Connection, or subscribed via a read-only `.ics` feed URL.
_Avoid_: Event store, schedule, feed

**Event**:
A solo entry on a **Calendar** with zero external guests (excluding the **User** themselves when stored by a synced provider). Editing, moving, or deleting an Event never prompts to notify attendees; adding one or more external guests promotes it into a **Sent Invitation**.
_Avoid_: Solo meeting, personal invite, appointment

**Invitation**:
A **Calendar** entry involving external participants, taking one of two forms: a **Sent Invitation** organized by the **User** with one or more external guests (which reverts to a solo **Event** if all external guests are removed), or a **Received Invitation** organized by someone else with RSVP responses (**Accept**, **Tentative**, **Decline**).
_Avoid_: Invite event, meeting request, shared event

**Address Book**:
A collection of contacts inside a User's Workspace, either hosted locally by Outpost or synced from a Sync Connection.
_Avoid_: Contact list, directory, card store

**Sync Connection**:
An external calendar and/or contact provider configuration (Google, iCloud, Fastmail, or a generic CalDAV/CardDAV server) linked to a User's Workspace, storing encrypted credentials and sync preferences.
_Avoid_: External account, provider account, integration, DAV source

**Pinned Message**:
A Mail conversation, or a single message when conversations aren't grouped, that a User has pinned so it stays at the top of the Inbox and All Inboxes. Kept only in Outpost, never synced over IMAP, and separate from Starred and **Pinned Notes**.
_Avoid_: Starred, flagged, sticky

**Sync Conflict**:
A preserved local edit that collided with a newer remote change. For Calendar events and Contacts on a **Sync Connection**, the remote copy stays live while the local edit is held for review. In **Outpost Drive** (and unified mobile Drive), the **User**'s local file stays live while the server's version is held read-only in the durable conflict store with both versions' timestamps and device attribution until the **User** chooses **Keep mine**, **Keep the server's**, or **Keep both**.
_Avoid_: Merge conflict, sync error, duplicate copy, conflicted copy

**Contact Group**:
A named set of contacts scoped to a single Address Book, stored natively as a separate group vCard locally or mapped to the upstream provider's native group model on a Sync Connection.
_Avoid_: Label, tag, distribution list

**Board**:
A User's single Workspace-wide Kanban workspace in the Tasks App, organized into Stages and viewable as either Kanban columns or a flat list.
_Avoid_: Project board, kanban list, task bucket

**Stage** (`column` in the API and database):
A named step in a User's Tasks workflow: the built-in Inbox for uncategorized captures, the customizable active Stages, and Done, which is synced with Task completion. A Stage shows as a column on the Board and as a group in the list.
_Avoid_: Column, lane, swimlane, status bucket

**Task**:
A unit of personal work in a User's Workspace carrying a permanent sequential `T-` ID (such as `T-01`), workflow Stage, optional due and start dates, recurrence, priority, Tags, Waiting On blockers, and non-destructive links to Workspace items.
_Avoid_: Ticket, issue, to-do item

**Card**:
The visual representation of a top-level Task on a Board — compact on the board surface; single-click selects it, and double-click or `Enter` opens the Task in a dialog.
_Avoid_: Tile, note card, task wrapper

**Subtask**:
A Task nested one level beneath a parent Task, shown as a single checkbox line inside its parent Card and opening in the Task dialog with a breadcrumb back to its parent, with its own `T-` ID, Workspace links, and Waiting On dependencies.
_Avoid_: Checklist item, child card, sub-item

**Tag**:
A `#tag` label shared across a Workspace's Notes, Tasks, and Drive and auto-completed everywhere to prevent near-duplicates. A Tag exists while any Note, Task, or Drive item uses it; there is no separate list to manage.
_Avoid_: Category, badge, keyword

**Upcoming**:
Where a Task waits, off the Board, until its Start date. It keeps its Stage and appears at the top of it on that date. A finished recurring Task is also listed here until it comes back.
_Avoid_: Scheduled, later, someday

**Archive**:
The permanent section of the Board for finished Tasks, filled by hand or automatically once a Task has been done for a while (two weeks unless the User changes it). Archived Tasks can be unarchived and are left out of search unless `in:archive` is used. It is not a Stage and can't be deleted.
_Avoid_: History, completed list, closed

**Trash**:
The recoverable holding area in each **App** where deleted items wait before automatic removal (30 days in Drive, Notes, Calendar, Contacts, and Tasks; provider-managed on IMAP **Mail Account**s and never auto-deleted on POP3 **Mail Account**s). Items in **Trash** can be restored or removed permanently with **Delete permanently** or **Empty Trash**.
_Avoid_: Recently deleted, Bin, Recycle bin, Deleted items

**Move to Trash**:
The canonical reversible delete action across every **App** (shortened to **Trash** only in compact swipe or toolbar slots) that sends an item, local **Address Book**, local **Calendar**, or recurring **Event** occurrence(s) to **Trash** with Undo. Distinct from **Delete permanently** and from domain-specific verbs such as **Discard** (drafts), **Remove** (unlinking or disconnecting), and **Revoke** (**Share Link**s and tokens).
_Avoid_: Delete (when recoverable), Send to bin, Move to recently deleted

**Delete permanently**:
The canonical irreversible delete action (or **Delete `<item>` permanently** in confirmations) used inside **Trash** and Spam, and for structural items that do not pass through **Trash** (such as custom mail folders, **Contact Group**s, Task **Stage**s, **Signature**s, **Mail Rule**s, and Admin User deletion). Always requires explicit confirmation.
_Avoid_: Delete forever, Erase, Purge, Hard delete, ambiguous Delete

**Waiting On**:
A blocker recorded on a Task or Subtask — either a live dependency on another Task or Subtask that clears automatically on completion, or a Contact (`@`), a Tag (`#`), or plain text that the User clears by hand.
_Avoid_: Blocker note, dependency tag, hold reason

**Snooze**:
Putting a Mail conversation or a Task out of the way until a chosen time. A snoozed conversation is hidden and returns to its inbox at that time; a snoozed Task keeps its place on the Board and its due date moves to that time.
_Avoid_: Postpone, defer, reschedule

**Tasks calendar**:
The read-only calendar in the Calendar sidebar that shows every open Task and Subtask with a due date, plus the ones finished that day, crossed out. Like Birthdays, it is built in and on by default: turning it off in Calendar settings removes it, and while it is on its sidebar checkbox shows or hides it, and it is exposed as a read-only `VEVENT` calendar over CalDAV (`/dav/<handle>/calendars/_tasks/`) unless the User turns off "Show on other devices" in Calendar settings. It has no events of its own and can't be edited, shared or deleted. Every task on it is the same height as an all-day chip, timed or not.
_Avoid_: Task overlay, due-date calendar, task layer

**Write Origin** (`Origin`):
An explicit value passed to every Calendar or Contacts mutation that says who initiated the change (a User edit, an MCP client, an import, a DAV client, an email invitation, a provider mirror, or an internal startup repair via `OriginRepair()`). It decides whether the write triggers outbound provider sync, organizer invitation emails (blocked on attendee-bearing events for MCP in v1), or neither, so mirrored provider updates and idempotent startup repairs never echo back to the upstream server and MCP safety rules stay enforced inside the domain service.
_Avoid_: Write source, sync flag, echo flag

**Provider Outbox** (`ProviderOutbox`):
The transactional seam (`calendar.ProviderOutbox` / `contacts.ProviderOutbox`, implemented by `syncconn.Service`) that records outbound CalDAV, CardDAV, or Google push rows inside the same SQLite write transaction as the local Calendar or Contacts change. Keeping both in one transaction guarantees a local edit and its queued upstream push commit or roll back together.
_Avoid_: Push hook, sync callback, event listener

**Semantic Search**:
Meaning-based search across Notes, Drive text/PDF files, and Email that blends `sqlite-vec` vector similarity with SQLite FTS5 keyword matches via weighted Reciprocal Rank Fusion (RRF), keeping exact-word and title/subject hits first and falling back silently to FTS5 whenever embeddings are disabled or unavailable.
_Avoid_: AI search, neural search, vector-only search

**Embedding Model**:
The text-to-vector model that converts searchable chunks and queries into 32-bit float vectors (`float[768]` for the default EmbeddingGemma GGUF model), configured as live runtime operational settings in SQLite via the Admin UI (with `OUTPOST_AI_EMBEDDINGS_*` environment variables and `outpost.toml` taking precedence and locking managed fields) using `ai.embeddings.model_file` (built-in **AI Helper**, with optional CPU thread cap `ai.embeddings.threads`) or `ai.embeddings.url` + `ai.embeddings.model` (external OpenAI-compatible `/v1/embeddings` API, with optional Instance-DEK-encrypted `ai.embeddings.api_key`). Stored vector indexes are tagged by model name, dimensions, and quantization so changing models rebuilds cleanly without mixing incompatible vectors.
_Avoid_: LLM, chat model, language model

**AI Helper**:
The optional long-running local `llama-server` subprocess supervised by Outpost in built-in embeddings mode (`ai.embeddings.model_file`). Bound strictly to `127.0.0.1` on an ephemeral port with a per-start random key passed via `--api-key-file`, lowered CPU priority (`nice -n 10`), and Linux memory/core-dump limits (`prlimit --as=4294967296 --core=0`); bundled in the official Docker image and optional on bare metal.
_Avoid_: Sidecar, model server, inference daemon
