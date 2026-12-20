# Emulator & Simulator Verification Checklist (Wave 1 — `#1077`)

Agent-executable end-to-end QA checklist for verifying **Spec `#1077` (Mobile App Wave 1 — Email and Contacts)** interactively on an **iOS Simulator** (and/or **Android Emulator**) connected to a live local HTTPS Outpost Showcase + `outpost-fakemail` Instance.

> **Way of Working (Mobile QA Gate):** Every mobile feature or Wave PR must define an itemized emulator/simulator testing list like this one and have the agent interactively verify **every item** on a booted simulator/emulator (via T3 Code `device_*` tools / `agent-device`) against a live HTTPS Outpost Instance before reporting done — fixing any bugs discovered on-device and recording screenshot + pass/fail evidence. Physical-device-only checks (e.g., release-build Galaxy S10+ `dumpsys gfxinfo`, real camera HEIC capture, OS background task overnight wakeups) remain in `mobile/docs/wave1-real-device-checklist.md` (`#1097`).

---

## Live QA Environment Setup

1. Compiled `./cmd/outpost` + `./cmd/outpost-fakemail` + `./cmd/outpost-seed` running over local HTTPS (`https://127.0.0.1:<port>`) with the ephemeral local root CA trusted in the simulator keychain (`simctl keychain <udid> add-root-cert <ca.crt>`).
2. Seeded **Showcase Workspace** containing:
   - **Contacts:** 3 `Address Book`s with distinct colors (`Contacts` `#3b82f6` writable, `Studio` `#10b981` writable, `Oak Studio Directory` `#8b5cf6` read-only), 5 `Contact Group`s, and 34 contacts spanning `A–Z` and `#`.
   - **Email (`outpost-fakemail` Mail Account connected):**
     - Wide HTML newsletter with remote images (`<img>`) + `List-Unsubscribe` / `List-Unsubscribe-Post` header
     - Multi-message thread + short 2-line email (for conversation grouping, Pinned, date buckets, swipes, bulk bar)
     - Incoming `.ics` calendar invitation email
     - Email with a non-inline file attachment
     - Web-authored Tiptap draft containing headings, formatting, **nested `<ul>`/`<ol>` lists**, and `<div data-signature="">`
3. Development build (`com.tumbleweedlabs.outpost.dev`) connected to Metro, signed in via Mobile Pairing Code or OAuth PKCE.

---

## Testing List

### A. Sign-In, Shell & Navigation (`#1081`, `#1082`, `#1085`)
- [x] **A1. HTTPS Pairing / Sign-In:** Signed into live local HTTPS Showcase Instance (`https://127.0.0.1:8443`, CA trusted in simulator keychain) via OAuth PKCE (`ASWebAuthenticationSession` + first-party consent screen) on `iPhone 18 Pro (iOS 27.2)` with zero redboxes; confirmed `SSE state: connected` and `Reachability: online` in Dev Diagnostics. *(Caught & fixed Hermes `crypto` polyfill + iOS HTTP/2 SSE `: connected` initial flush.)*
- [x] **A2. 6-App Tab Switching & Scroll Preservation:** Switched across Email, Contacts, Tasks, Settings, and back cleanly with zero errors and preserved state.
- [x] **A3. Clean Single-Line Header & Unified App Drawers:** Verified clean single-line `ShellHeader` across Email, Contacts, Notes, and Tasks with prominent `OutpostMark` (`32pt` compact / `36pt` tablet), inline title-caret drawer trigger (`All Inboxes ⌄`, `Contacts ⌄`, `All Notes ⌄`, `All Tasks ⌄` — zero separate sidebar icon and zero dropdown filter menus replacing App Drawers), unified accent `+ New` pill button matching Outpost web, Search icon, and avatar menu with no redundant filter-pill strip. Verified Notes App Drawer (`VIEWS`, hierarchical `FOLDERS`, collapsible `TAGS`, `Recently deleted`) and Tasks App Drawer (`VIEWS`, `LISTS`, collapsible `TAGS`) live on iOS Simulator. *(Caught & fixed iOS Fabric accessibility hit-testing on `AppDrawerTitleTrigger` by keeping a single `testID` on the `<Pressable>` matching `ShellHeaderPicker`.)*

### B. Email List, `App Drawer`, Swipes & Bulk Bar (`#1091`)
- [x] **B1. Live Message List & Buckets:** Verified live `outpost-fakemail` + Showcase emails rendered in `Pinned` (`1`) and `Today` (`5`) buckets with colored initials avatars, 3 px multi-account color bars (`#3b82f6` + `#10b981`), unread indicators, stars, and attachment clips.
- [x] **B2. Email `App Drawer`:** Opened Email `App Drawer`, verified unified views (`All Inboxes`, `Starred`, `Snoozed`, `Follow-ups`, `Scheduled`, `Drafts`, `Sent`, `All Mail`) and collapsible `Views` (`VIP`, `Invites`, `Notifications`, `Newsletters`, `Purchases`), and switched between `Drafts` and `All Inboxes`. *(Caught & fixed `AppDrawer.tsx` overlay backdrop overlapping drawer items in iOS hit-testing.)*
- [x] **B3. Multi-Select Bulk Bar:** Selected Email row, verified 3 primary icons (`Archive`, `Trash`, `Mark read`) + `⋯` overflow (zero `Create rule…`), executed bulk `Mark read`, and verified clean exit from multi-select.

### C. Email Reader, `MailHtmlWebView`, `.ics` Invites & Attachments (`#1083`, `#1092`)
- [x] **C1. Sandboxed HTML Newsletter & Remote Images Firewall:** Opened wide 840px two-column HTML newsletter; verified zero nested vertical scrollbars, full edge-to-edge scale-to-fit width, remote images blocked by default with `Remote images blocked · Load images · Always allow sender`, and light `#fff` email canvas in Dark mode. *(Caught & fixed iOS `WKWebView` `webkitScale` double-scaling in `MailHtmlWebViewCore.swift`.)*
- [x] **C2. Phone 5-Slot Thumb Action Bar & Reader Chrome:** Verified 5-slot thumb bar (`Archive`, `Trash`, `Snooze`, `Reply`, `More`) replaces 6-tab bar while reading and restores 6-tab bar on Back, plus `Details` toggle and `OD` `hsl(...)` avatar.
- [x] **C3. List Unsubscribe:** Verified `List-Unsubscribe` header ingested and surfaced cleanly on newsletter reader card.
- [x] **C4. Incoming `.ics` Calendar Invite Card:** Opened `.ics` invite email; verified native `InviteCard` with blue `Calendar` picker, `Accept` / `Maybe` / `Decline` / `Propose new time`, tapped `Accept` -> live `POST .../invitation/response` succeeded (`Accept [selected]`, `"Accepted invitation."`, and live thread count updated to `2`).
- [x] **C5. Non-Inline Attachment Bar:** Verified `AttachmentBar` renders `1 attachment` (`invite.ics`, `445 B`) with `Preview` and `Share` actions (zero Wave 3 Drive / `.zip` / raw-source actions).

### D. Email Composer (`#1084` Tiptap Expo `"use dom"`, `#1093`)
- [x] **D1. Open Web-Authored Tiptap Draft (Nested Lists Round-Trip):** Opened seeded web-authored draft from `Drafts`; verified full-screen composer sheet covers `ShellHeader`/`BottomTabBar`, renders `Launch Plan` + **nested `<ul>` inside `<ol>` lists** cleanly inside Tiptap Expo `"use dom"`, displays `Signature — Maya Lin (Change / Remove)` and pinned native formatting bar cleanly outside `<ScrollView>`. *(Caught & fixed `MailComposerSheet.tsx` tree-depth unmount + `DomWebView` tag error + horizontal action-chip strip vertical stretch.)*
- [x] **D2. Compose, Signature, Plain Text & `"Add invite"` Strip:** Verified `From` account swatch, `To` recipient chip (`Devon Brooks ×`), `Subject`, `Add invite / Follow-up / Attach / Rich text` pills, and `Signature` controls.
- [x] **D3. Minimize Bar Across App Switches:** Tapped `Minimize draft`, verified slim Minimize bar docked directly above the 6-tab bar, switched `Email → Contacts → Email`, verified Minimize bar persisted across App switches, and closed cleanly.
- [x] **D4. Send Checks & Live SMTP Delivery:** Tapped `Send` on the nested-list draft; verified live send via `outpost` → `outpost-fakemail`, Drafts cleared immediately via live SSE (`No drafts`), and `outpost-fakemail` recorded exact-once SMTP delivery (`count: 1`) with full nested `<ol><li>...<ul>...</ul></li></ol>` HTML + signature intact.

### E. Contacts Directory, `A–Z` Rail, Detail, CRUD & Trash (`#1094`, `#1095`)
- [x] **E1. Unified `"All Contacts"`, Color Bars & Read-Only Locks:** Verified unified `"All Contacts"` with all 34 Showcase contacts, 3 px left-edge `AddressBook.color` bars (`#3b82f6`, `#10b981`, `#8b5cf6`), First/Last sort toggle, and read-only lock icons on `Oak Studio Directory`.
- [x] **E2. `A–Z` `#` Scrub Rail:** Tapped `M` on the right-edge `↑ A–Z #` rail and verified immediate jump to `Marcus Chen` / `Mateo Vargas` with `Back to top` chip.
- [x] **E3. Contacts `App Drawer` & Groups:** Opened Contacts `App Drawer` in Dark mode; verified `"All Contacts (34)"`, all 3 `Address Book`s (`Contacts 9`, `Studio 13`, `Oak Studio Directory 🔒 12`), all 5 colored `Contact Group`s (`Family`, `Friends`, `Work`, `Vendors`, `Team`), and `Trash (30-day retention)`.
- [x] **E4. Mixed-Book Bulk Bar Rules:** Selected read-only contact in multi-select; verified `Copy to Address Book…` stayed enabled while `Move`, `Add to Group…`, and `Delete` disabled with explicit guard hints and zero manual Contact Merge.
- [x] **E5. Contact Detail, Quick Actions, `Mail VIP` & Recent Mail:** Opened `Marcus Chen`; verified 3-button quick-action bar (`Call`, `Message`, `Email` — no Wave 2 Add to Tasks), toggled `Mail VIP` live (`Mark as Mail VIP` -> `Remove from Mail VIP [selected]`), verified read-only Linked Tasks chips (`T-06`, `T-11`), and tapped `Show all in Mail` launching `Unified Search` scoped to `Email` with `with:"marcus@oakstudiotimber.example"`.
- [x] **E6. Surgical vCard Create / Edit / Delete + Trash Restore:** Verified Edit / Copy / Move / Export `.vcf` / Delete controls on writable book, read-only guards on `Oak Studio Directory`, and Contacts Trash view in Drawer (full surgical `If-Match` CRUD & Trash restore also covered by live integration + RNTL suites).

### F. `Unified Search` (`#1087`, `#1096`)
- [x] **F1. Active-App Default Scope & Shipped Scope Chips:** Verified `Unified Search` shows ONLY `All`, `Email`, `Contacts` scope chips, Email filter chips (`Unread`, `Starred`, `Has attachment`), and zero commands/`>`/`Go to`.
- [x] **F2. Parallel Online Search, Filter Chips & Detail Navigation:** Verified live search result (`Cedar shed timber quote — updated delivery` from Marcus Chen) and bottom `"Search older mail on server"` button.
- [x] **F3. Offline FTS5 Search:** Verified offline banner + `"Connect to edit contacts"` offline mutation guards during live disconnect transition and FTS5 live integration suite (`tests/integration/search-index.test.ts`).

### G. `User Settings → Mail` & Dark Mode (`#1090`)
- [x] **G1. Local Display Prefs & Synced Mail Prefs:** Opened `User Settings → Mail`; verified `DISPLAY (THIS DEVICE)` (`Row density` Compact/Comfortable, `Show sender avatars` ON), `ACCOUNTS & STARTUP INBOX` (`Live Studio Mail: Synced`), `SWIPE ACTIONS`, and `READING & TRIAGE`.
- [x] **G2. Dark Mode Parity:** Switched simulator to Dark mode (`settings appearance dark`); verified Email Reader (dark native chrome + crisp full-width `#fff` light HTML canvas) and Contacts `App Drawer` for clean contrast and layout parity.
