---
status: accepted
---

# The mobile apps keep one local database per Instance and User, and can always rebuild it

The mobile apps ([ADR-0035](0035-mobile-apps-use-react-native-with-expo.md)) have to open instantly, read without a connection, and not lose something typed on a train. That means keeping data on the device. Several separate parts of the app need it: the screens, offline search, the queue of changes made offline, the upload manager, and the small native pieces that run without the app (the Share Extension and the Files app providers). Decided one at a time, each would have grown its own store, with its own idea of what is current and its own way to be wiped.

## Decision

- **One SQLite database per `Instance` and `User`.** It lives in the app's shared container (the iOS App Group folder, app-private storage on Android) from the first build that signs in, so the native pieces can read it later without it being moved. It runs in WAL mode (a SQLite setting that lets one process write while others read). Everything in it is keyed by Instance and User, so supporting more than one Instance later is additive. The first release signs in to one Instance at a time.
- **The server is the source of truth, and the device holds a copy.** Nothing on the device is the only copy of anything except changes that have not been sent yet. So the copy can be thrown away and rebuilt at any time, and the app never has to migrate cached data: a change in its shape is handled by a rebuild.
- **Four kinds of thing are stored, and they are treated differently.**
  - *Screen snapshots.* The TanStack Query cache, saved so lists and items appear at once on launch and stay readable offline. It is disposable: it can be cleared whole and refetched.
  - *Real tables,* for anything that is searched offline or read by native code: the text of every note, Drive item metadata, the sync position, and the list of files marked `Available Offline`.
  - *The outbox.* The queue of changes made offline, with uploads waiting to be sent. This is the only data that exists nowhere else, so nothing clears it except the `User` discarding an entry or signing out.
  - *One full-text index* (SQLite FTS5) over what is on the device, used by `Unified Search` when offline. Notes are indexed in full. Email, Tasks, events, Contacts and Drive items are indexed on names, subjects and senders. Each App starts filling the index when that App ships.
- **The outbox takes single-item changes on Notes, Tasks, Email and single events.** Offline, a `User` can create and edit Notes and the `Scratchpad`; create, edit, complete, `Snooze`, move, tag and delete Tasks; write drafts and send, and mark, pin, archive, move, tag, `Snooze`, trash or mark as spam in Email; and create, edit and answer invitations to single events. Each change carries an `Idempotency-Key` or `If-Match` ([ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md)) so replaying it is safe. Entries for one item go in order, and a stuck entry never blocks other items.
- **Some changes need a connection.** All Drive changes other than uploads, all Contacts changes, recurring events, and `Stage` management are online-only, with a clear offline state. They either touch many items at once or have rules too easy to get wrong when replayed late.
- **Queued changes that send something to other people wait for the `User`.** A queued email sends by itself on reconnect only if it was queued less than 24 hours ago. An event edit that would email attendees waits for a confirmation. Both are sent only while the app is in front.
- **Conflicts never lose typed text and never bring back deleted items.** A Note or `Scratchpad` that changed on the server keeps the local text and offers Reload latest, Overwrite, Save as Conflict Copy, or Copy unsaved text. Tasks, single events and drafts take the last write, replaying only the fields changed offline. A change to something that was deleted goes to a list of sync issues, where it can be saved as a new item or discarded.
- **Catch-up is a delta, and a full resync is not destructive.** On launch, on return to the front and on reconnect, the app reads `/api/v1/sync/changes` from its saved position before opening the live stream. If the position has expired or the backlog is too long, it clears the screen snapshots, rebuilds the tables and the index from the server, and keeps the outbox, queued uploads and `Available Offline` files.
- **Files sit outside the database, in two tiers.** An automatic cache (thumbnails, previews, opened attachments) is capped at 2 GiB, evicted oldest first, and may be cleared by the OS. Files and folders the `User` marks `Available Offline` are stored where the OS will not clear them, are excluded from device backups, do not count toward the cap, and are kept current as they change on the server.
- **Note text is kept in full, up to 500 MB.** Every note's text is stored for offline reading and search. Past 500 MB the most recently edited notes are kept and older ones load when opened. There is no setting. Images and attachments in notes use the automatic cache.
- **Sign-out wipes everything.** Signing out, or being signed out remotely, deletes the database, the snapshots, the outbox, both file tiers and the stored credentials, and removes Outpost from the Files app.
- **The database is not separately encrypted.** It relies on the device's own storage encryption. The credentials are not in it: they are in the Keychain or Keystore. `App Lock` hides the app's screens and does not encrypt data.

## Considered Options

- **Only the saved query cache, no tables.** The least code, and enough for showing screens offline. But a cache of server responses cannot be searched, cannot be read by Swift or Kotlin code that runs without the app, and is not a safe place for a queue of unsent changes.
- **A full local-first store, with the screens reading only from SQLite.** The strongest offline behaviour, but every App's data would need a local schema, a sync mapping and migrations, duplicating the server's model on the device. The web data layer the app shares would no longer fit.
- **A separate database per feature** (search, outbox, Files providers). Each is simple alone, but they drift apart, and sign-out has to find and wipe every one.
- **Putting the database in the shared container only when the Files providers arrive.** That means moving a live database between folders on devices already in use, to save nothing now.
- **Encrypting the database (SQLCipher).** It adds a native dependency and a key to manage, for data the device already encrypts at rest and that is wiped on sign-out.

## Consequences

- Offline search is only as good as what has been synced. It is labelled as results from this device, and for everything except Notes it matches names, subjects and senders, not full content.
- The 500 MB ceiling was checked against one real Workspace: its notes average about 6 KB each, so 500 MB holds roughly 85,000 of them. That is one collection. If real use shows many Users reaching the ceiling, the eviction rule is the thing to revisit.
- The Share Extension and the Files providers write to the outbox and read the tables from their own processes, so every write to the database has to be safe with more than one process open.
- Files downloaded through the Files app and files marked `Available Offline` in the app are separate copies in the first release.
- Because a rebuild is always possible, a bug in local data is fixed by resyncing, and support can say so.
