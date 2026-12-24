# Outpost Drive Wave 1 — Real-Desktop QA Runbook & Sign-Off Gate

This runbook gates the first **`drive-v1.0.0`** Linux release (Ticket `#1306`, Spec `#1277`, [ADR-0039](../../../docs/adr/0039-outpost-drive-native-virtual-drive-architecture.md)).

## What CI proves automatically vs. what requires real desktop hardware

Running `drive/ci/13-desktop-qa.sh` inside the Linux container (`drive/ci/linux-test-env.sh -- drive/ci/13-desktop-qa.sh`) exercises a real compiled `outpost` HTTPS server, a real `/dev/fuse` `outpost-drive` daemon, real `/proc/<pid>/cmdline` inspection, real XDG thumbnail writes, real Folio scripts, and real NDJSON IPC. It proves:

- All synthetic >10 MiB fixtures (PNG, JPEG, PDF, MP4), `Notes/.obsidian/`, local ignored `.git/` + editor locks, and a live 2-device conflict with authentic `"QA Remote Laptop"` attribution work end-to-end.
- Proactive `$XDG_CACHE_HOME/thumbnails/{normal,large}/` PNG pre-population writes valid FreeDesktop PNGs (`0700` dirs / `0600` files, `<=128px` / `<=256px`, plain uncompressed `tEXt` `Thumb::URI`, `Thumb::MTime`, `Thumb::Size`) with **zero full-file hydration** (`st_blocks == 0`).
- Simulated `kioworker .../kio/thumbnail.so thumbnail`, `bwrap ... glycin-loaders`, and `bwrap ... gdk-pixbuf-thumbnailer` are blocked with `EIO` past 256 KiB while ordinary `kioworker .../kio/file.so file` copy succeeds and reads exact real bytes.
- `baloofilerc` exclusion, read-only virtual `.trackerignore`, multi-select IPC actions (`Available Offline`, `Free Up Space`, `Copy Share Link`), Folio `poll`/`details` conflict transitions, and Omarchy plugin lease tray auto-suppression all pass against the live daemon.

**CI inside Docker does NOT prove live desktop compositor rendering or real file-manager binaries.** Before tagging `drive-v1.0.0`, a human tester must execute Sections 2, 3, and 4 below on real Linux desktop environments (physical hardware or full GUI VMs) and record sign-off in Section 6.

---

## 1. Seed the QA test Workspace

All commands run from the Outpost repository root using Python 3 standard library only (no `pip install` needed).

### Option A: Against an existing Outpost test Instance (recommended for multi-machine QA)

1. Export your test account password once without putting it in shell history or process arguments, then seed the server-side fixtures (>10 MiB PNG, JPEG, PDF, MP4, multi-select files, Markdown notes, and the conflict base file):

   ```bash
   read -rs -p "QA account password: " OUTPOST_QA_PASSWORD && echo
   export OUTPOST_QA_PASSWORD

   python3 drive/tests/desktop-qa/seed_qa_workspace.py \
     --server https://qa.example.com \
     --email qa@example.com
   ```

   Pass `--ca-cert /path/to/ca.pem` if your test Instance uses a private CA.

   > **Note on `Notes/.obsidian/`:** Outpost's REST folder creation endpoint (`POST /api/v1/drive/items/folders`) currently classifies `.obsidian` as `external_tool` in `internal/drive/local.go` and rejects direct API creation with HTTP `422 invalid_name`. If you have access to the test server's Local Disk data directory, pass `--server-data-dir /path/to/outpost-data` so the seeder writes `Notes/.obsidian/{app.json,workspace.json,.hidden-plugin-state}` directly into the Workspace's `Notes/` directory and triggers `POST /api/v1/drive/rescan` (mirroring a real existing Obsidian vault). When testing against a remote server without disk access, the seeder reports this transparently and still seeds the regular Markdown notes under `Notes/`.

2. Sign in and mount Outpost Drive on your test desktop:

   ```bash
   outpost-drive login --server https://qa.example.com
   systemctl --user enable --now outpost-drive.service
   outpost-drive status
   ```

3. Populate the local-only ignored `.git/` + lock/swap files inside `~/Outpost Drive`, verify they create `0` Pending Changes, and then trigger the live 2-device conflict (with `"QA Remote Laptop"` attribution):

   ```bash
   # Step 3a: seed local ignored files only and confirm 0 Pending Changes
   python3 drive/tests/desktop-qa/seed_qa_workspace.py \
     --server https://qa.example.com \
     --email qa@example.com \
     --mountpoint "$HOME/Outpost Drive"
   outpost-drive status

   # Step 3b: create the live 2-device conflict
   python3 drive/tests/desktop-qa/seed_qa_workspace.py \
     --server https://qa.example.com \
     --email qa@example.com \
     --mountpoint "$HOME/Outpost Drive" \
     --create-conflict
   ```

### Option B: Self-contained local test Instance (`--local-dev`)

If you want a throwaway local HTTPS Instance on the same Linux test machine (with full `Notes/.obsidian/` Local Disk seeding included automatically), build `outpost` **with `-tags webui`** so browser OAuth consent (`/oauth/consent`) and the web UI work:

```bash
# Terminal 1: build the web UI + outpost binary once and boot the seeded local HTTPS server
npm --prefix web ci && npm --prefix web run build
CGO_ENABLED=0 go build -tags webui -o ./outpost ./cmd/outpost
python3 drive/tests/desktop-qa/seed_qa_workspace.py --local-dev --outpost-bin ./outpost
```

Terminal 1 prints the ephemeral HTTPS URL, `--ca-cert` path, and login command. In Terminal 2:

```bash
# Sign in and start the daemon using the URL and CA cert printed by Terminal 1
outpost-drive login --server https://127.0.0.1:<PORT> --ca-cert <CA_CERT_PATH>
outpost-drive daemon --mountpoint "$HOME/Outpost Drive"
```

In Terminal 3, seed the local ignored files, confirm `0` Pending Changes, and then trigger the live 2-device conflict (uses the default local-dev credentials printed by Terminal 1):

```bash
python3 drive/tests/desktop-qa/seed_qa_workspace.py \
  --server https://127.0.0.1:<PORT> \
  --ca-cert <CA_CERT_PATH> \
  --mountpoint "$HOME/Outpost Drive"
outpost-drive status

python3 drive/tests/desktop-qa/seed_qa_workspace.py \
  --server https://127.0.0.1:<PORT> \
  --ca-cert <CA_CERT_PATH> \
  --mountpoint "$HOME/Outpost Drive" \
  --create-conflict
```

### Sanity-check the seeded state before opening file managers

```bash
outpost-drive status
outpost-drive conflicts list
stat -c '%b blocks  %s bytes  %n' "$HOME/Outpost Drive/DesktopQA/LargeMedia/"*
```

Expected:
- Right after Step 3a (before `--create-conflict`), `outpost-drive status` reports `0` Pending Changes, proving `.git/` and lock/swap files under `DesktopQA/LocalIgnoredRepo/` did **not** queue for upload.
- After Step 3b (`--create-conflict`), `outpost-drive status` reports `mounted`, `online`, `1` Pending Change (the unresolved conflicted write stays queued until resolved), and `1` Sync Conflict (`DesktopQA/Conflicts/quarterly-plan.md`).
- Every file under `DesktopQA/LargeMedia/` is `> 10,485,760` bytes and starts at `0 blocks` (`online_only`).

---

## 2. KDE Plasma 6 / Dolphin Checklist (AC 2 — Mandatory)

**Install packages:** `outpost-drive`, `outpost-drive-tray`, `outpost-drive-dolphin` (see `docs/outpost-drive-install.md`). Reopen Dolphin after installation.

- [ ] **Cold >10 MiB thumbnailer guard (`kioworker .../kio/thumbnail.so thumbnail`):**
  1. Clear `~/.cache/thumbnails/` (`rm -rf ~/.cache/thumbnails/*`) and ensure `outpost-drive free-up-space` leaves `auto_cache_bytes == 0`.
  2. Enable Previews in Dolphin (`View → Show Previews`) and open `~/Outpost Drive/DesktopQA/LargeMedia/`.
  3. Confirm thumbnails appear for `large-photo.png` and `large-camera.jpg` from `~/.cache/thumbnails/` while **none** of the four >10 MiB files hydrate:
     ```bash
     stat -c '%b blocks  %s bytes  %n' "$HOME/Outpost Drive/DesktopQA/LargeMedia/"*
     outpost-drive cache status
     ```
     All four files must stay at `0 blocks` (or at most block 0 header sniff `<= 512` 512-byte blocks on a cold PDF/MP4 fallback — never 10+ MiB).
- [ ] **Normal Dolphin copy (`kioworker .../kio/file.so file`) succeeds cleanly:**
  1. Drag `large-manual.pdf` (or copy/paste via Dolphin) from `~/Outpost Drive/DesktopQA/LargeMedia/` to `/tmp/dolphin-copy-large-manual.pdf`.
  2. Confirm the copy completes with no I/O error and exact size (`cmp` or `stat -c '%s'` matches `11010048` bytes).
- [ ] **Theme-aware `KOverlayIconPlugin` circle emblems (Light & Dark):**
  1. Inspect `DesktopQA/LargeMedia/` (`online_only` cloud outline), `DesktopQA/Conflicts/quarterly-plan.md` (warning triangle), and an `Available Offline` file (check circle) in **Breeze Light**.
  2. Switch Plasma to **Breeze Dark** and confirm emblems automatically recolor to match the dark theme (legible, zero stuck black-on-dark icons).
  3. Open an auto-cached file (not marked Available Offline) and confirm it displays **no clutter badge**.
- [ ] **Multi-select context menus & live `overlaysChanged()` push:**
  1. In `DesktopQA/MultiSelect/`, select `alpha.txt`, `beta.txt`, and `gamma.txt` together and right-click.
  2. Confirm **Make Available Offline** appears under Outpost Drive actions, while **Free Up Space** is omitted while all selected items are `online_only` and **Copy Share Link** appears only when a single item is selected.
  3. Click **Make Available Offline** on the 3-file selection and confirm all three emblems update live to the circle-check emblem **without pressing F5**.
  4. Right-click the same 3-file selection again, confirm **Free Up Space** now appears, click it, and confirm all three return live to the cloud-outline emblem (`st_blocks == 0`).
  5. Right-click `alpha.txt` alone → **Copy Share Link** → paste clipboard and verify the URL opens the file.
  6. Right-click `DesktopQA/Conflicts/quarterly-plan.md` → **Resolve Conflict…** → confirm the Offline Manager opens on the **Conflicts** tab showing `"QA Remote Laptop"` attribution.
- [ ] **Baloo exclusion (`baloofilerc` / `balooctl6`):**
  1. Run:
     ```bash
     balooctl6 config list excludeFolders
     grep -A 5 '^\[General\]' ~/.config/baloofilerc
     ```
  2. Confirm `~/Outpost Drive` is listed in `excludeFolders` alongside any pre-existing user exclusions, and `balooctl6 status` shows Baloo is not indexing `~/Outpost Drive`.
- [ ] **Ignored local files never sync:**
  1. Confirm `DesktopQA/LocalIgnoredRepo/.git/` and `.~lock.report.docx#`, `.DS_Store`, `draft.swp` remain visible locally without appearing in the Outpost web UI (`Drive → DesktopQA → LocalIgnoredRepo`).

---

## 3. GNOME 43+ / 49+ / Nautilus Checklist (AC 3 — Mandatory)

**Install packages:** `outpost-drive`, `outpost-drive-tray`, `outpost-drive-nautilus`, then restart Nautilus (`nautilus -q`). Test on vanilla GNOME **without** the AppIndicator / TopIcons extension enabled.

- [ ] **Sandboxed `bwrap` / `glycin-loaders` / `gdk-pixbuf-thumbnailer` zero hydration:**
  1. Clear `~/.cache/thumbnails/` and run `outpost-drive free-up-space`.
  2. Open `~/Outpost Drive/DesktopQA/LargeMedia/` in Nautilus icon/grid view with thumbnails enabled.
  3. Confirm `stat -c '%b blocks  %s bytes  %n' "$HOME/Outpost Drive/DesktopQA/LargeMedia/"*` shows zero full-file hydration (`0 blocks` for `large-photo.png` and `large-camera.jpg`; zero 10+ MiB cache spikes in `outpost-drive cache status`).
- [ ] **`$XDG_CACHE_HOME/thumbnails/` pre-population renders thumbnails:**
  1. Verify `large-photo.png` and `large-camera.jpg` display crisp rendered previews directly from `~/.cache/thumbnails/{normal,large}/` while remaining `online_only`.
  2. Confirm `DesktopQA/MultiSelect/alpha.txt` copies cleanly via Nautilus drag-and-drop.
- [ ] **`nautilus-python` overlays & multi-select context menus (API 4.0 and GNOME 49 API 4.1):**
  1. Confirm theme-aware `-symbolic` circle emblems render cleanly in both **GNOME Light** and **GNOME Dark** styles (no badge on `cached`, cloud outline on `online_only`, check circle on `available_offline`, warning triangle on `quarterly-plan.md`).
  2. Select `alpha.txt`, `beta.txt`, `gamma.txt` in `DesktopQA/MultiSelect/` → right-click → **Make Available Offline** → confirm emblems update live via `invalidate_extension_info()` without closing the window.
  3. Right-click the same 3 files → **Free Up Space** → confirm live transition back to `online_only`.
  4. Right-click `alpha.txt` alone → **Copy Share Link** → verify clipboard contains the working Share Link URL.
- [ ] **LocalSearch / Tracker exclusion (`.trackerignore`):**
  1. Verify the hidden virtual marker exists at mount root and is read-only:
     ```bash
     stat -c '%a %s %n' "$HOME/Outpost Drive/.trackerignore"
     ```
     Expected: `444 0 .../Outpost Drive/.trackerignore`.
  2. Run `localsearch status` (or `tracker3 status` on GNOME <47) and `localsearch info "$HOME/Outpost Drive/DesktopQA/LargeMedia/large-photo.png"` (or `tracker3 info`) and confirm LocalSearch does **not** index `~/Outpost Drive`.
- [ ] **`.desktop` launcher works without AppIndicator:**
  1. With no AppIndicator extension enabled, press Super, search **Outpost Drive**, and launch it.
  2. Confirm there is exactly **one** `Outpost Drive` launcher entry, it spawns the Offline Manager window cleanly on Wayland, shows Status / Offline / Conflicts / Shares tabs, and closing the window exits `outpost-drive-ui` completely (`pgrep -a outpost-drive-ui` returns empty — 0 MB idle UI RAM).

---

## 4. Omarchy 4.6+ & Folio Checklist (AC 4 — Mandatory)

**Install packages:** Core `outpost-drive` only (skip `outpost-drive-tray`) + enable the native `omarchy-shell` plugin (`omarchy plugin add https://github.com/tumbleweedlabs/omarchy-outpost-drive-plugin.git --enable`). Restart Folio so it picks up `/usr/share/folio/plugins/outpost-drive/`.

- [ ] **Folio in-process `QImageReader` thumbnailer (tested separately from KIO/bwrap):**
  1. Clear `~/.cache/thumbnails/` and run `outpost-drive free-up-space`.
  2. Open `~/Outpost Drive/DesktopQA/LargeMedia/` in Folio.
  3. Because Folio decodes images in-process via `QImageReader` (not an external thumbnailer binary), confirm Folio picks up the daemon's pre-populated `~/.cache/thumbnails/{normal,large}/` PNGs (matched by plain uncompressed `tEXt` `Thumb::URI` / `Thumb::MTime` / `Thumb::Size`) and displays previews for `large-photo.png` and `large-camera.jpg` **without hydrating either >10 MiB file**:
     ```bash
     stat -c '%b blocks  %s bytes  %n' "$HOME/Outpost Drive/DesktopQA/LargeMedia/"*
     outpost-drive cache status
     ```
- [ ] **Folio sidebar warning-triangle icon in theme warning color on conflicts:**
  1. With the live conflict on `DesktopQA/Conflicts/quarterly-plan.md` active, inspect the Outpost Drive entry in Folio's left sidebar.
  2. Confirm the sidebar icon switched to the warning-triangle badge (`outpost-drive-conflict.svg`) rendered in the active Omarchy theme's **warning** color.
- [ ] **Folio *Resolve conflicts* opens Omarchy bar panel directly to Conflicts tab:**
  1. Right-click `DesktopQA/Conflicts/quarterly-plan.md` in Folio and select **Resolve conflicts** (or trigger the sidebar conflict action).
  2. Confirm Omarchy's `KeyboardPanel` opens directly to the **Conflicts** tab, showing `"QA Remote Laptop"`, both timestamps, and *Keep mine* / *Keep the server's* / *Keep both*.
- [ ] **Folio Columns `details` accuracy:**
  1. In Folio's Columns view, select:
     - `DesktopQA/LargeMedia/large-photo.png` → shows `Outpost Drive: Online only`
     - `DesktopQA/Conflicts/quarterly-plan.md` → shows `Outpost Drive: Sync Conflict`
     - An item marked **Available Offline** → shows `Outpost Drive: Available Offline`
     - `DesktopQA/LocalIgnoredRepo/.DS_Store` and a file outside `~/Outpost Drive` → shows no Outpost Drive row
- [ ] **Omarchy bar plugin visual audit (`omarchy agent look plugin`):**
  1. Validate and visually inspect the plugin across all four states (`idle`, `syncing`, `offline`, `conflict`):
     ```bash
     omarchy plugin validate ~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive
     omarchy agent look plugin ~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive
     ```
  2. Trigger each state (`conflict`: active seeded conflict; `offline`: disconnect the machine's network or stop the `--local-dev` server briefly so `sync.online` flips to `false`; `syncing`: mark a folder Available Offline; `idle`: resolve conflict & let sync finish — plus optionally check `paused` via `outpost-drive sync pause` / `resume`) and verify every state renders cleanly in `omarchy-shell` with zero clipping, broken icons, or legacy vocabulary.
- [ ] **Generic SNI tray auto-suppression (zero duplicate icons):**
  1. With `tray.mode = "auto"` (default) and `com.tumbleweedlabs.outpost-drive` enabled, run `outpost-drive status --json | jq '.tray_mode'` and confirm `omarchy_active: true`, `effective_show_generic_tray: false`, and zero duplicate Outpost icons in the Omarchy bar/tray.
  2. Run `omarchy plugin disable com.tumbleweedlabs.outpost-drive` and confirm `effective_show_generic_tray` flips back to `true` automatically; re-enable with `omarchy plugin enable com.tumbleweedlabs.outpost-drive` and confirm it suppresses again cleanly.
  3. Launch **Outpost Drive** from the app launcher (`outpost-drive open-ui`) and confirm it focuses the running Omarchy bar panel instead of spawning a second window.

---

## 5. Bonus: Strata File Manager Checklist (Optional — Ticket `#1339`)

If testing on a Hyprland / Arch / Omarchy / Debian / Fedora machine with [Strata](https://github.com/lgse/strata), the Strata Luau annotation plugin and Custom Actions are bundled directly inside core `outpost-drive` under `/usr/share/outpost-drive/strata/` (see the **Strata file manager** section of `docs/outpost-drive-install.md` for copy-only install commands into `~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/` and `0700` `~/.config/strata/actions/`). You can verify Strata against the exact same seeded QA Workspace:

- [ ] **Strata sandboxed `bwrap`/`prlimit` thumbnailer guard & XDG cache:** Open `DesktopQA/LargeMedia/` in Strata and confirm `stat -c '%b'` stays `0` blocks for >10 MiB `online_only` files (`large-photo.png`, `large-camera.jpg` served from `~/.cache/thumbnails/large/`; one-shot thumbnail helpers guarded) while explicit Preview / Copy still succeeds. *(Note: Strata's persistent `--browser-worker` pool shares one command line between folder thumbnails and explicit previews, so uncached formats without a pre-populated XDG thumbnail may still read through it.)*
- [ ] **Strata Luau annotation plugin:** Confirm per-file Outpost sync badges (`online_only` dimmed, `available_offline`, `conflict`, zero clutter on `cached`), sortable **Sync Status** List-view column, folder header conflict/sync badge, virtual `.outpost-drive-status.json` invisibility in directory listings, and zero annotations outside `~/Outpost Drive`.
- [ ] **Strata Custom Actions:** Verify multi-select **Make Available Offline** and **Free Up Space**, single-select **Copy Share Link**, and **Resolve Conflict…** under the **Actions** submenu (including paths containing spaces such as `Notes/Welcome to Desktop QA.md`).

---

## 6. Pre-Ship Real-Hardware Sign-Off Record (`drive-v1.0.0`)

Because merging the Wave 1 spec PR closes Ticket `#1306`, track completed real-hardware sign-off in a dedicated open release-gate issue (blocking the `drive-v1.0.0` tag, referencing `#1306`) before cutting `drive-v1.0.0`:

| Target Environment | Distro & DE / FM Version | Date | Tester | Commit / Tag | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Automated Container Gate (`drive/ci/13-desktop-qa.sh`) | Debian Trixie Linux container (`/dev/fuse`) | _YYYY-MM-DD_ | _name_ | _sha_ | _PASS/FAIL_ | _Core FUSE, cmdline guard, XDG thumbnails, IPC, Folio scripts, Omarchy lease_ |
| KDE Plasma 6 / Dolphin (AC 2) | _e.g. Fedora 42 / Arch Plasma 6.x_ | _YYYY-MM-DD_ | _name_ | _sha_ | _PASS/FAIL_ | _Light + Dark emblems, KIO copy vs thumbnailer, Baloo_ |
| GNOME 43+/49+ / Nautilus (AC 3) | _e.g. Fedora 42 / Ubuntu 25.04 GNOME 48/49_ | _YYYY-MM-DD_ | _name_ | _sha_ | _PASS/FAIL_ | _No AppIndicator, bwrap/glycin, LocalSearch, API 4.0/4.1_ |
| Omarchy 4.6+ & Folio (AC 4) | _e.g. Omarchy 4.6.x + Folio_ | _YYYY-MM-DD_ | _name_ | _sha_ | _PASS/FAIL_ | _QImageReader thumbnails, warning triangle, `omarchy agent look plugin`, zero dup tray_ |
| Strata (Bonus — `#1339`) | _optional_ | _YYYY-MM-DD_ | _name_ | _sha_ | _PASS/SKIP_ | _Luau annotations + Custom Actions + bwrap/prlimit guard_ |
