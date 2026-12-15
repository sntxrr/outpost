---
status: accepted
---

# Universal Workspace Tags and Drive Tagging

A **Tag** is one Workspace-wide `#tag` vocabulary shared across **Notes**, **Tasks**, and **Drive**, drawn from a single autocomplete bank (`GET /api/v1/tags`), styled identically as `.tag-pill` pills everywhere, and filterable with bare `#tag` / `-#tag` shorthand across Unified Search (`Cmd/Ctrl+K`) and per-app search. Drive stores explicit tags for files and folders in `outpost.db` (zero sidecar files, never mutating file bytes) while surfacing inline `#tags` and YAML `tags:` parsed from standalone Drive `.md` files automatically.

## Decision

### Scope & Global Tag Bank
- **Apps in scope:** **Notes**, **Tasks**, and **Drive** share one canonical Workspace **Tag** bank (`GET /api/v1/tags`), merging counts case-insensitively and tracking the newest `last_used_at`. Mail folders, **Mail View**s ([ADR-0015](0015-email-web-ui-mvp-feature-boundaries.md), strictly Mail-only and never mixed with Workspace `#tag`s), Contact Groups (CardDAV/Google), and Calendar events (CalDAV) remain separate.
- **Zero-management lifecycle:** There is no separate tag registry to manage; a Tag exists while any active Note, Task, or Drive item uses it, and disappears automatically when nothing uses it.
- **Canonical normalization & nesting:** All three Apps share the same canonical `#tag` grammar (case-folded lowercase, leading `#` stripped, nested `parent/child` paths, up to 50 explicit tags per item) and expand ancestor paths so filtering by `#project` matches `#project` and `#project/alpha`.

### Drive Tag Storage & `.md` Boundary
- **SQLite-only storage (`outpost.db`):** Explicit Drive tags live in `outpost.db` keyed by durable `item_id` ([ADR-0006](0006-drive-notes-storage-backend-and-indexing.md)), preserving zero proprietary sidecar files on local disk or S3. Moves and renames made inside Outpost (and external moves on local disk matched by reconciliation) retain tags automatically; out-of-band object renames made directly in an S3 bucket have no rename identity and therefore receive a new `item_id` without preserving prior explicit tags. Permanent deletion cascades cleanly.
- **Files and folders, no inheritance:** Both Drive files and Drive folders can be tagged. Tagging a folder tags the folder itself and does **not** inherit onto child items inside it, keeping search results predictable when files move between folders.
- **Standalone `.md` files outside `Note Folder`s:** Inline `#tags` and YAML `tags:` parsed from standalone Drive Markdown files merge into that item's Drive tags automatically (so typing `#project-id` in a Drive `.md` file makes `in:drive #project-id` find it immediately). Drive's tag picker and bulk actions write explicit tags strictly to `outpost.db` and **never rewrite `.md` file bytes** behind the User's back; tags coming from the document text are shown as content-sourced and removed by editing the Markdown.
- **`Note Folder` `.md` boundary ([ADR-0010](0010-per-pillar-and-unified-cross-pillar-search.md)):** `.md` files inside registered `Note Folder`s remain owned by **Notes** (`notes_fts`, Notes' sidebar tag cloud, and `in:notes #tag`), and do not duplicate into Drive's tag sidebar, `in:drive #tag`, or `GET /api/v1/tags` counts. This boundary is enforced at **query time** against `active_note_folders` (for counts, search, Drive item tag payloads, and `drive_fts.tags`) so moving files or whole subtrees into or out of `Notes`—or renaming, trashing, or restoring `Notes`—never requires fragile move-time tag deletion or loses explicit Drive tags if a file later leaves `Notes`. Direct Drive tag writes on a `.md` file currently inside an active `Note Folder` are rejected (`422`). Non-Markdown files (such as PDFs or images) and folders anywhere in Drive—including inside a `Note Folder`—are Drive-tagged normally.
- **Trash, Copy, Share Links, and MCP:**
  - Trashing a Drive item keeps its tags in `outpost.db` (excluded from active sidebar counts and default searches while in Trash, findable via `in:trash #tag`, restored automatically on Restore, and deleted on permanent purge).
  - Copying a Drive file or folder (on local disk or S3, including resumed S3 copy jobs) clones explicit DB tags onto the copied item and onto each copied descendant that carried explicit tags of its own (without adding folder-to-child inheritance).
  - Drive tags are strictly private to the authenticated Workspace and are **never** exposed on public **Share Links** (`/s/<token>`, [ADR-0009](0009-share-links-security-permissions-and-lifecycle.md)) or public preview metadata (`PreviewDetails`).
  - Drive's existing MCP tools ([ADR-0031](0031-mcp-server-transport-and-permission-model.md)) accept and return `tags` and support `#tag` / `tag:` filtering in parity with Notes and Tasks.

### Unified Pill UI Across Every Tagging App
- **Shared App Drawer `Tags` pill cloud:** Every App that supports tagging (**Notes**, **Tasks**, and **Drive**) renders the same collapsible `Tags` section in its App Drawer using wrapping `.tag-pill` pills (`#tag <count>`), sorted by most used (top 10 + *Show more*), where plain click toggles pills on/off with OR filtering (touch-friendly without requiring modifier keys) and `#parent` matches `#parent/*`.
- **Drive Tag UI:** Drive mirrors Notes and Tasks with the App Drawer `Tags` pill cloud, compact `.tag-pill` tags on tagged list/grid rows, and a global-autocomplete Tags picker in the Details inspector, right-click menu, and bulk selection bar. Clicking a tag pill in Drive's sidebar or on a row opens a whole-Drive filtered view (`/drive?tags=...`) showing matching files and folders with their parent paths and an active tag-pill bar. `Cmd/Ctrl+Click` on an inline `#tag` pill in Drive's embedded Markdown editor jumps to `/drive?tags=<tag>` (while Notes and Scratchpad continue jumping to `/notes?tags=<tag>`).
- **Task descriptions unchanged:** `#` inside a Task's Markdown description remains plain literal text ([ADR-0028](0028-tasks-storage-api-and-realtime.md)) so every Task Tag lives in one explicit, removable `.tag-pill` list.

### Universal `#tag` Search Shorthand & Result Pills
- **First-class `#tag` and `-#tag` shorthand:** Unified Search (`Cmd/Ctrl+K`) and Notes/Tasks/Drive per-app search bars accept bare `#tag` and `-#tag` as first-class aliases for `tag:<name>` and `-tag:<name>` across all three Apps (e.g. `in:drive #project-id`, `in:tasks #project-id`, or unscoped `#project-id` returning Notes, Tasks, and Drive hits together). Purely numeric tokens (`#828`) and quoted strings (`"#project-id"`) stay plain text searches.
- **AND / OR semantics:** Identical across Notes, Tasks, and Drive—typed `#a #b` filters use AND, `-#c` excludes, sidebar multi-select uses OR, and combining sidebar pills with typed `#urgent` yields `(pillA OR pillB) AND urgent`.
- **Committed pills & search-hit pills:** Unified Search autocompletes `#` from `GET /api/v1/tags`, renders committed tag filters as `#tag` / `-#tag` pills in the search box (still accepting `tag:` input), and Notes/Tasks/Drive search endpoints return structured `tags[]` so `Cmd/Ctrl+K` result rows render compact `.tag-pill` badges cleanly.

## Considered Options

- **Writing Drive UI tag edits into YAML frontmatter on `.md` files:** Rejected because mutating file bytes from a Drive metadata picker risks `ETag` conflicts with external Obsidian/Syncthing editors, cannot remove inline `#tag` text in the body, and breaks Drive's non-destructive file-bytes rule ([ADR-0006](0006-drive-notes-storage-backend-and-indexing.md)).
- **Including `Note Folder` `.md` files inside Drive's tag sidebar and `in:drive #tag`:** Rejected because it would flood Drive's Tags sidebar with every Note tag even when no Drive files are tagged, duplicate hits across Notes and Drive, and diverge from [ADR-0010](0010-per-pillar-and-unified-cross-pillar-search.md)'s indexing boundary.
- **Inheriting folder tags onto every descendant file:** Rejected because moving files in or out of folders would silently mutate search matches and inflate tag counts unpredictably.
- **Keeping Tasks' alphabetical indented tag tree alongside Notes' pill cloud:** Rejected because visual and interaction drift between App Drawers (alphabetical tree + `Cmd/Ctrl+Click` multi-select in Tasks vs. count-sorted pill cloud + plain-click toggle in Notes) broke consistency and touch ergonomics.

## Consequences

- `drive_fts` gains a `tags` column (schema version bump triggers automatic non-blocking background reindex per [ADR-0010](0010-per-pillar-and-unified-cross-pillar-search.md)), paired with `drive_item_tags` and `drive_item_tag_paths` tables in `outpost.db`.
- `outpost.db` backups automatically include all Drive explicit tags with zero extra files in user storage.
- Notes, Tasks, and Drive share one frontend `TagBrowser` sidebar component and one `.tag-pill` design language across desktop, phone, Light/Dark modes, and all three Surface styles.
