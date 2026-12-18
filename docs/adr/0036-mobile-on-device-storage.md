---
status: accepted
---

# The mobile apps keep a private local store per Instance and User: a cache they can rebuild and a small file they must not lose

The mobile apps ([ADR-0035](0035-mobile-apps-use-react-native-with-expo.md)) have to open instantly, read without a connection, and not lose something typed on a train. That means keeping data on the device. Several separate parts of the app need it: the screens, offline search, the changes made offline, the upload manager, and the small native pieces that run without the app (the Share Extension and the Files app providers). Decided one at a time, each would have grown its own store, with its own idea of what is current and its own way to be wiped.

## Decision

- **Two SQLite files per `Instance` and `User`, both private to the app.** They live in the app's own container on iOS and in app-private storage on Android. Everything in them is keyed by Instance and User, so supporting more than one Instance later is additive. The first release signs in to one Instance at a time.
  - *The cache file* holds everything that is a copy of the server: screen snapshots, the tables and the search index. It can be deleted and rebuilt at any time, so a change in its shape is handled by a rebuild and it has no migrations.
  - *The durable file* holds what exists nowhere else: `Pending Changes`, upload jobs, and the list of files marked `Available Offline`. It has versioned, forward-only migrations, and nothing clears it except the rules below. When one action touches both files, the durable file is written first, so a crash in between leaves a pending change with a stale screen and never a screen with no pending change behind it.
- **Only the app opens the databases.** The Share Extension, the Notification Service Extension and the Files app providers never open either file. They pass work to the app as small files in the shared folder (the iOS App Group folder) and talk to the Instance themselves.
  - The Share Extension writes each capture as its own file with a unique ID and starts the upload itself. The app takes those files into `Pending Changes` the next time it opens. Taking the same file in twice is harmless, because the ID is the same.
  - The Files app providers are self-contained: they list and fetch from the Instance directly and keep their own small state.
  - Every native piece checks a sign-in marker before it does anything. After sign-out it refuses, with a message that says to open Outpost and sign in.
- **The server is the source of truth, and the device holds a copy.** Nothing on the device is the only copy of anything except what is in the durable file.
- **What the cache file holds.**
  - *Screen snapshots.* The TanStack Query cache, saved so lists and items appear at once on launch and stay readable offline.
  - *Real tables,* for anything that is searched offline: the text of every note, Drive item metadata and the sync position.
  - *One full-text index* (SQLite FTS5) over what is on the device, used by `Unified Search` when offline. Notes are indexed in full. Email, Tasks, events, Contacts and Drive items are indexed on names, subjects and senders. Each App starts filling the index when that App ships.
- **`Pending Changes` take single-item changes on Notes, Tasks, Email and single events.** Offline, a `User` can create and edit Notes and the `Scratchpad`; create, edit, complete, `Snooze`, move, tag and delete Tasks; write drafts and send, and mark, pin, archive, move, tag, `Snooze`, trash or mark as spam in Email; and create, edit and answer invitations to single events. Each change carries an `Idempotency-Key` or `If-Match` ([ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md)) so replaying it is safe. Changes to one item go in order, and a stuck one never blocks other items. Every action that can queue has a written replay rule: what it sends, what a late replay does, and what the `User` sees when the server refuses it. A new action is not allowed to queue until its rule is written.
- **Some changes need a connection.** All Drive changes other than uploads, all Contacts changes, recurring events, and `Stage` management are online-only, with a clear offline state. They either touch many items at once or have rules too easy to get wrong when replayed late.
- **A queued email sends by itself, in the background, for 24 hours.** An email written offline shows in a "Waiting to send" row. Once there is a connection it sends without the app being opened: reliably on Android, and on iOS whenever the system gives the app background time, which Apple does not promise. If it is still waiting after about two hours, the device shows a reminder to open Outpost. Past 24 hours it waits for the `User` to send it again by hand. An event edit that would email attendees waits for a confirmation and is sent only while the app is in front.
- **Conflicts never lose typed text and never bring back deleted items.** A Note or `Scratchpad` that changed on the server keeps the local text and offers Reload latest, Overwrite, Save as Conflict Copy, or Copy unsaved text. Tasks, single events and drafts take the last write, replaying only the fields changed offline. A change to something that was deleted goes to a list of sync issues, where it can be saved as a new item or discarded.
- **Catch-up is a delta, and a full resync is not destructive.** On launch, on return to the front and on reconnect, the app reads `/api/v1/sync/changes` from its saved position before opening the live stream. If the position has expired or the backlog is too long, it deletes the cache file and rebuilds it from the server. The durable file and the `Available Offline` files are untouched.
- **Files sit outside the databases, in two tiers.** An automatic cache (thumbnails, previews, opened attachments) is capped at 2 GiB, evicted oldest first, and may be cleared by the OS. Files and folders the `User` marks `Available Offline` are stored where the OS will not clear them, do not count toward the cap, and are kept current as they change on the server. Bytes that have not been sent yet (a queued attachment, a shared photo, an upload in progress) are stored with the durable tier, never in a folder the OS may clear, such as Android's `cacheDir`.
- **Note text is kept in full, up to 500 MB.** Every note's text is stored for offline reading and search. Past 500 MB the most recently edited notes are kept and older ones load when opened. There is no setting. Images and attachments in notes use the automatic cache.
- **Nothing on the device goes into a backup or onto another device.** Both database files, both file tiers and the hand-off folder are excluded from iCloud and Android backups. The credentials are stored in the Keychain or Keystore in a class that never leaves the device, so restoring a backup onto a new phone gives a clean app that asks to sign in.
- **Losing the sign-in either wipes the device or keeps the unsent work, depending on why.** The server says why a sign-in ended.
  - *Wipe.* Signing out on the device, being signed out from Signed-in devices, an `Admin` action, suspension or deletion deletes both database files, both file tiers, the hand-off folder and the stored credentials, and removes Outpost from the Files app.
  - *Recover.* A password change, or a refresh that failed for a reason other than those above, deletes the cache file and the credentials and keeps the durable file, locked. Nothing in it can be read or sent until the same `User` signs in to the same Instance again. Signing in as anyone else, or to another Instance, wipes it first.
  - The web password-change screen offers "also sign out and erase my other devices", ticked by default. Ticked, the other devices wipe. Unticked, they recover.
- **The databases are not separately encrypted.** They rely on the device's own storage encryption. The credentials are not in them. `App Lock` hides the app's screens and does not encrypt data.

## Considered Options

- **Only the saved query cache, no tables.** The least code, and enough for showing screens offline. But a cache of server responses cannot be searched and is not a safe place for unsent changes.
- **A full local-first store, with the screens reading only from SQLite.** The strongest offline behaviour, but every App's data would need a local schema, a sync mapping and migrations, duplicating the server's model on the device. The web data layer the app shares would no longer fit.
- **A separate database per feature** (search, pending changes, Files providers). Each is simple alone, but they drift apart, and sign-out has to find and wipe every one.
- **Dropping the iOS Files app provider and using in-app menus only.** It would not have removed the problem: the Share Extension and the Notification Service Extension are separate processes too. And Outpost would no longer appear in the Files app or in other apps' pickers. The hand-off design above removes the problem and keeps the provider.
- **Encrypting the database (SQLCipher).** It adds a native dependency and a key to manage, for data the device already encrypts at rest and that is wiped on sign-out.

## Tried and dropped

- **One database in the iOS App Group shared container, opened by the app and every extension.** This was the first version of this decision. iOS kills an app that is suspended while it holds a lock on a file in a shared container (the `0xdead10cc` crash), and a SQLite database in WAL mode holds such locks. Every writer in every process would have had to follow strict rules for the life of the app, and a miss shows up as a crash in the field, not in a test. Whether an idle open connection alone is enough to trigger the kill was not tested. The decision was made on not needing to find out.
- **One file for everything, rebuilt when its shape changes.** Fine for a cache, but a rebuild would throw away `Pending Changes`. Splitting the files lets the cache stay disposable while the durable file gets real migrations.
- **Wiping everything on any sign-out.** A password change on the web would have silently deleted an email written on a plane. The wipe and recover split keeps the wipe for the cases where someone meant to remove the device.
- **Sending queued changes only while the app is in front.** An email written offline would sit unsent until the app was opened again, with no sign that it had not gone.

## Consequences

- Offline search is only as good as what has been synced. It is labelled as results from this device, and for everything except Notes it matches names, subjects and senders, not full content.
- The 500 MB ceiling was checked against one real Workspace: its notes average about 6 KB each, so 500 MB holds roughly 85,000 of them. That is one collection. If real use shows many Users reaching the ceiling, the eviction rule is the thing to revisit.
- Something shared into Outpost while the app is closed appears under "Waiting to send" the next time the app opens, not before. The upload itself does not wait for that.
- The Files app provider cannot use the app's cache, so a file opened in both places is downloaded twice. Files downloaded through the Files app and files marked `Available Offline` in the app are separate copies in the first release.
- On iOS a queued email can sit for hours if the system gives the app no background time. The "Waiting to send" row and the two-hour reminder exist so that is never silent.
- The durable file's migrations are the one place where a bad app release can lose a User's unsent work, so each migration is tested against a file written by the previous release.
- Because the cache can always be rebuilt, a bug in cached data is fixed by resyncing, and support can say so.
