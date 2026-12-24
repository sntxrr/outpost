---
status: accepted
---

# Cross-Platform UI Primitives, Action Parity, and Toast/Undo Contract

Real-device daily-driver use across desktop web, iPhone, iPad, Android phone, and Android tablet exposed structural drift whenever individual screens built their own toast banners, bulk action bars, native modals, destructive alerts, delete wording, or Markdown editor wrappers. This record locks four cross-platform standards across web and mobile so every App shares one coherent interaction model and CI catches regressions automatically.

## Decision

### 1. The Two-Editor Rule

Outpost maintains exactly **two rich editors** across web and mobile:

1. **Mail Composer** (TipTap v3 via `packages/mail-composer-core`, hosted natively on web and as one pre-warmed first-party Expo `"use dom"` component on mobile per [ADR-0005](0005-multi-account-email-sync-caching-and-composer.md) and [ADR-0035](0035-mobile-apps-use-react-native-with-expo.md)): used exclusively for rich-text/HTML email authoring.
2. **Styled Markdown Editor** (CodeMirror 6 via `packages/notes-editor-core`, hosted natively on web and through one shared `MarkdownEditorSheet` + `createMobileMarkdownEditorHost` on mobile per [ADR-0012](0012-notes-editor-ux-and-obsidian-markdown-round-tripping.md) and [ADR-0035](0035-mobile-apps-use-react-native-with-expo.md)): used across **every** Markdown document surface — **Notes**, **Scratchpad**, **Workbench**, **standalone Drive `.md`**, and **Task descriptions**.
   - Every Markdown surface shares the exact same editor shell and Formatting Bar on both web and mobile (including web Task description dialogs via lazy-loaded `DialogMarkdownEditor`), omitting only paperclip Attach on non-file-backed surfaces (**Tasks** and **Scratchpad**).
   - Task descriptions keep [ADR-0030](0030-tasks-across-the-pillars.md)'s Contacts-only `@` autocomplete and [ADR-0012](0012-notes-editor-ux-and-obsidian-markdown-round-tripping.md)'s simpler read-only `TableWidget`, while sharing every other formatting tool, keyboard behavior, and touch checkbox ergonomics.
   - No screen wraps the Markdown editor in an ad-hoc native `<Modal>` without keyboard tracking or re-implements its own suggestion queries.

- **Plain-text boundary:** Calendar event descriptions (`DESCRIPTION`) and Contacts notes (`NOTE`) remain **plain UTF-8 text** (auto-linkified on read-only view, never backed by a Markdown editor) so external CalDAV, CardDAV, Zoom, Teams, Google, and Apple clients never receive raw Markdown syntax or broken links ([ADR-0014](0014-calendar-and-contacts-web-ui-mvp-boundaries.md)).

### 2. The Single Shared Primitive Rule (ESLint-Enforced on Mobile)

Every recurring UI chrome pattern has **one** owned shared primitive; screens compose that primitive instead of hand-rolling local variants:

- **Mobile shared primitives (`mobile/src/surfaces/` and `mobile/src/calendar-primitives/`):**
  - `ToastHost` / `showToast()` / `closeToast()` — the single global toast system (no per-screen or overlay toast banners).
  - `BulkActionBar` — the single selection bar across all Apps, bottom-docked on phones respecting `BottomChromeInsetProvider` (preventing bottom safe-area double-padding) and flat-consistent on tablets, with clear, count, `Select all`, primary actions, and `⋯` overflow.
  - `SwipeDismissSheet` — multi-detent and full-height sheets with critically damped springs, keyboard avoidance, and `confirmDismiss` unsaved-change guards ([ADR-0035](0035-mobile-apps-use-react-native-with-expo.md)).
  - `ActionSheet` — standardized item and overflow action menus.
  - `ConfirmSheet` — standardized destructive and irreversible confirmations.
  - `ConflictCompareSheet` — standardized `412` Markdown version-conflict resolution UI.
  - `EmptyState`, `InlineNoticeBanner`, `AnimatedProgressBar` (monotonic progress), `SingleLineSearchInput` (vertically centered placeholder and input on iOS and Android), `WritableCalendarPicker`, `WritableAddressBookPicker`, and `AsyncImportSheet`:
    - `WritableAddressBookPicker` mirrors `WritableCalendarPicker` on `SwipeDismissSheet` + `SwipeDismissSheetFlatList`, shared by `.vcf` Contact import and `ContactEditorSheet` (zero bespoke Address Book pickers).
    - `AsyncImportSheet` is the single shared preview-and-import scaffold built on `SwipeDismissSheet` + `AnimatedProgressBar` + `InlineNoticeBanner` + `showToast()`, handling preview, destination/duplicate-policy form, `202 Accepted` async job progress polling, failure/retry, and app-closed resilience across `.ics` Calendar import, `.vcf` Contacts import, and `webcal://`/`webcals://` Calendar feed subscription.
- **Automated ESLint CI guardrail (`mobile/eslint-rules/`, enforced by `make ci-mobile-checks`):**
  - A custom ESLint rule across all of `mobile/src/` bans:
    - direct `Modal` and `ActionSheetIOS` imports from `react-native`,
    - raw `Alert.alert` calls, outside a narrow, explicitly documented allowlist of low-level hosts and platform wrappers (`SwipeDismissSheet`, `ContactPhotoCropModal`, `PreviewFrame`, `preview-host`, `MailHtmlReader`, tablet anchored `TagPicker` popover, and dedicated discard-changes / trash-impact confirmation wrappers), and
    - direct reads of raw saved desktop `surface` outside the Settings sync boundary (enforcing [ADR-0035](0035-mobile-apps-use-react-native-with-expo.md)'s native tablet Flat Architectural lock alongside TypeScript types).
- **Web shared primitives:** Web enforces the parallel single-primitive contract through owned `@base-ui/react` wrappers, the three `--overlay-*` root custom properties, `SectionLayout`, and the shared `.toast-viewport` stack in [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md).

### 3. The `single`-vs-`batch` Selection and Action Parity Rule

Multi-select action trays across **Notes**, **Mail**, **Tasks**, **Drive**, and **Contacts** are driven by one declarative `scope: 'single' | 'batch'` action model rather than hand-picked per-screen button subsets:

- **Single selection (`scope: 'single'`, 1 item selected):** Exposes the **exact same action set** available in that item's detail or row `⋯` menu (surfaced as primary bar actions plus `⋯` overflow). Long-pressing a single item in a list never hides actions the User expects from its `⋯` menu.
- **Batch selection (`scope: 'batch'`, 2+ items selected):** Narrows cleanly to valid multi-item bulk operations (such as Move, Tag, Delete/Trash, Complete/Reopen, Snooze, Export `.vcf`, Email selected, or bidirectional Available Offline toggle) without dead or disabled single-only controls.
- **`Select all` everywhere:** Every App's selection bar exposes `Select all` consistently alongside clear and selection count.

### 4. Unified Global Toast and Trash/Undo Contract (Web & Mobile)

- **One root host and clearance contract:**
  - **Web:** All transient toasts share the single bottom-center `.toast-viewport` stack clearing `--workbench-offset`, docked Mail Compose, reminder trays, and phone bottom chrome ([ADR-0008](0008-web-ui-shell-navigation-and-design-system.md)).
  - **Mobile:** One root-level `ToastHost` mounted in the app shell serves every App, sheet, overlay, and notification-tap notice via imperative `showToast()` / `closeToast()`, with in-place `id` replacement, spring enter/exit, and automatic clearance above `BottomTabBar` and `BulkActionBar` via `BottomChromeInsetProvider`.
- **Shared auto-dismiss durations across web and mobile:**
  - **5 seconds (`5000ms`)** for informational notices.
  - **8 seconds (`8000ms`)** whenever an inline action (`Undo`, `Open`) is present.
  - **Persistent (`0`)** only for explicit ongoing or error states that require direct dismissal or replacement.
- **Canonical Trash & Permanent Delete action-verb copy across all six Apps (Web & Mobile):**
  - **Trash view name:** **`Trash`** everywhere across Web and Mobile (never `"Recently deleted"`, including Notes).
  - **Recoverable delete actions:** **`Move to Trash`** (shortened to **`Trash`** only in compact swipe or toolbar slots) across all six Apps — including local `Address Book`s, local `Calendar`s, and partial recurring `Event` (`occurrence` / `following`) deletes (capability-gated on Mobile per [ADR-0037](0037-mobile-app-and-server-compatibility.md)). Use trash icons only where that menu or list already uses icons (never add icons to icon-less web context/`⋯` menus).
  - **Irreversible delete actions:** **`Delete permanently`** (or **`Delete <item> permanently`** in confirmation dialogs and `ConfirmSheet`), used inside Trash/Spam and for structural items that do not pass through Trash (custom Mail folders, `Contact Group`s, Task `Stage`s, Mail `Signature`s, `Mail Rule`s, Admin Delete User) — replacing every `"Delete forever"` and ambiguous `"Delete"`. Permanent deletes always confirm through the shared confirmation primitive (`ConfirmSheet` on Mobile, including Mobile Email and Mobile Calendar Trash).
  - **Preserved domain-specific verbs:** Keep **`Discard`** (drafts, including unowned remote draft swipes), **`Empty Trash`** / **`Empty Spam`** (never `"Empty permanently"`), **`Remove`** (unlinking items or disconnecting synced accounts), **`Revoke`** (`Share Link`s, tokens, sessions), and **`Sign out`** where they fit.
- **Unified Trash/Undo toast copy across all six Apps on both web and mobile:**
  - Single item moved to Trash: `Moved "<title>" to Trash` + inline `Undo`.
  - Multiple items moved to Trash: `Moved X <items> to Trash` + inline `Undo`.
  - Queued async Trash operations (e.g., S3 Drive/Notes `202 Accepted` jobs where inline `Undo` is not yet available): `Moving "<title>" to Trash…` or `Moving to Trash…`.
  - Offline mobile deletes: `Moved "<title>" to Trash · Offline` (or `Moved X <items> to Trash · Offline`) with a working inline `Undo` that cancels the queued offline delete mutation by ID in the local queue.
  - Deleting an open item from a detail sheet or overlay closes that detail surface immediately so the Trash/Undo toast is clearly visible and no stale `404` flashes behind it.

## Considered Options

- **Conventions in docs/code review without an ESLint guardrail:** Earlier mobile waves relied on convention alone and still accumulated 24 raw native `<Modal>` usages, five bespoke selection bars, four destructive confirmation patterns, and per-screen toasts. A lightweight repo ESLint rule stops drift at PR time with zero runtime cost.
- **Putting Markdown editors on Calendar descriptions and Contacts notes:** Would unify every text box on CodeMirror 6, but breaks interoperability with Apple Calendar, Google Calendar, Fastmail, Outlook, Zoom/Teams invites, and CardDAV contacts that expect plain UTF-8 text.
- **Allowing per-App delete wording and platform-specific toast durations:** Minor copy variations (`"Deleted"`, `"Moved to Recently deleted"`, `"Delete queued"`) and non-dismissing mobile banners make a single Workspace feel like six stitched-together apps.
- **Using TipTap everywhere (retiring CodeMirror 6) or CodeMirror everywhere (retiring TipTap):** TipTap AST serialization breaks [ADR-0012](0012-notes-editor-ux-and-obsidian-markdown-round-tripping.md)'s lossless Obsidian Markdown round-tripping; CodeMirror cannot author rich HTML emails with inline images and table paste parity for [ADR-0005](0005-multi-account-email-sync-caching-and-composer.md).

## Tried and dropped

- **Per-screen mobile toast banners and inconsistent delete copy (`"Delete queued"`, `"Delete queued in Activity & Uploads."`, `"Recently deleted"`, `"Delete forever"`, `"Empty permanently"`, ambiguous `"Delete"`):** Local banners stacked over bottom tab bars, leaked into overlays (including notification-tap toasts), sometimes never auto-dismissed, hid `Undo` behind offline jargon, and mixed recoverable vs. irreversible wording across Apps. Replaced by root `ToastHost` / `showToast()` with web-matched 5s/8s timing, canonical `Trash` / `Move to Trash` / `Delete permanently` action-verb copy, and unified `Moved "<title>" to Trash` / `· Offline` toast copy.
- **Five bespoke mobile bulk bars (including a top-docked Mail bulk bar):** Divergent docking and ad-hoc `insets.bottom` math caused double-padded bottom bars on phones and inconsistent controls across Apps. Replaced by one bottom-docked `BulkActionBar` reading `BottomChromeInsetProvider`.
- **Single-select trays exposing only bulk-subset actions:** Long-pressing one item in Notes, Mail, Tasks, Drive, or Contacts hid everyday actions (`Reply`, `Tag…`, `Duplicate`, `Rename`, `Share file…`, `Export .vcf`) that existed in the item's `⋯` menu. Replaced by the declarative `scope: 'single' | 'batch'` parity rule.
- **Wrapping mobile Task descriptions in a raw `<Modal>` without keyboard tracking:** Bypassing the shared editor host hid the formatting bar behind the software keyboard and required two taps to focus. Replaced by the shared `MarkdownEditorSheet` + `createMobileMarkdownEditorHost` path under the Two-Editor Rule.

## Consequences

- **One place to tune polish:** Refining sheet spring physics, safe-area inset handling, toast timing, or Markdown formatting controls once in the shared primitive improves all six Apps together.
- **Explicit allowlist friction by design:** Any future mobile code that truly needs a raw native `<Modal>`, `ActionSheetIOS`, `Alert.alert`, or raw desktop `surface` read must justify and add itself to the ESLint allowlist in code review rather than slipping in silently.
- **Cross-platform consistency across specs:** Every new App feature on web or mobile inherits the Two-Editor Rule, `single`-vs-`batch` action parity, and the 5s/8s Global Toast & Trash/Undo contract by default.
