# Real-Device Verification Checklist (Wave 1 — `#1097`)

Manual verification procedure for a physical **iPhone** (iOS), a physical **Android phone**, and a tablet (**iPad** / Android tablet), covering the Wave 1 Email, Contacts, and Android App-switching performance checks for Spec `#1077`.

Record observed results and pass/fail status in a comment on GitHub issue `#1097`, then apply the `on-spec-branch` label once all checks pass (keeping `#1097` open until the Wave 1 spec PR merges).

---

## Prerequisites

1. **Trusted HTTPS Outpost Instance** running on the `spec/1077-mobile-wave-1` branch (for example, exposed over Tailscale Serve `https://<mac>.<tailnet>.ts.net:<port>` so both phones verify TLS cleanly).
2. **Android release build** for Check 1 performance benchmarking (never benchmark on a debug / Metro dev-client build — Hermes dev-mode checks and Metro bridge overhead skew frame timings):
   - Production-variant release build (`com.tumbleweedlabs.outpost`):
     ```sh
     APP_VARIANT=production npm --prefix mobile run prebuild
     APP_VARIANT=production npx --prefix mobile expo run:android --variant release --device
     ```
   - Or development-variant release build (`com.tumbleweedlabs.outpost.dev`) when testing alongside Dev Diagnostics:
     ```sh
     APP_VARIANT=development npm --prefix mobile run prebuild
     APP_VARIANT=development npx --prefix mobile expo run:android --variant release --device
     ```
3. **Physical device serials**: confirm the target Android device serial via `adb devices` and export `ANDROID_SERIAL` and `PKG` (`com.tumbleweedlabs.outpost` or `com.tumbleweedlabs.outpost.dev`) so `adb` commands target the physical phone unambiguously.

---

## Check 1: Android App-switching latency (`#1082` — 2026-12-19 addendum)

**Goal:** Confirm that keeping the six-App tabs attached on Android (`detachInactiveScreens={false}`), splitting `activeRoute` and tab-reselect signals out of `ShellContext` with frozen inactive tab scenes, stabilizing `TabsLayout` `screenOptions`, and switching tabs directly via `JUMP_TO` eliminate the **80–450 ms UI-thread / input-latency spikes (~77% janky frames)** previously observed on a physical Galaxy S10+ (`SM-G975U`, Android 11) while GPU time stays ≤ 11 ms.

### Procedure (run on physical Android phone on a release build)

1. Set your target device and package ID:
   ```sh
   export ANDROID_SERIAL=<physical-android-serial>   # from `adb devices`
   export PKG=com.tumbleweedlabs.outpost             # or com.tumbleweedlabs.outpost.dev
   ```
2. **Capture the "Before" baseline** (on the pre-`#1082` Wave 0 / `main` release build, if not already recorded for this device):
   - Launch Outpost, sign in, and **warm up all six Apps once** (`Email → Calendar → Contacts → Tasks → Drive → Notes → Email`) so lazy tab mounting is excluded from steady-state switching timings.
   - Reset `gfxinfo` counters immediately before the test loop:
     ```sh
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" reset
     ```
   - Execute a steady **3-cycle switching run** across all six Apps (`Email → Calendar → Contacts → Tasks → Drive → Notes → Email`, 18 tab switches total at ~1 tap/second, plus 2 re-taps on an already-active tab while viewing a thread/item detail to verify pop-to-root reselect).
   - Dump summary frame metrics and full frame timings immediately after the run:
     ```sh
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" | tee gfxinfo-before-summary.txt
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" framestats > gfxinfo-before-framestats.txt
     ```
3. **Capture the "After" measurement** (on the `spec/1077-mobile-wave-1` release build containing `#1082`):
   - Install and launch the matching release build on the same physical Android phone.
   - Sign in and warm up all six Apps once (`Email → Calendar → Contacts → Tasks → Drive → Notes → Email`).
   - Scroll down inside **Email** and **Contacts** (or **Tasks**) to verify scroll-position preservation across tab switches.
   - Reset `gfxinfo` counters:
     ```sh
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" reset
     ```
   - Repeat the identical **3-cycle switching run** (18 tab switches at ~1 tap/second + 2 active-tab re-taps).
   - Also spot-check sideways phone icon-strip switching (rotate to landscape and tap through all 6 Apps).
   - Dump summary frame metrics and full frame timings:
     ```sh
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" | tee gfxinfo-after-summary.txt
     adb -s "$ANDROID_SERIAL" shell dumpsys gfxinfo "$PKG" framestats > gfxinfo-after-framestats.txt
     ```
4. **Compare key `dumpsys gfxinfo` fields** between `gfxinfo-before-summary.txt` and `gfxinfo-after-summary.txt`:
   - `Total frames rendered`
   - `Janky frames: <N> (<pct>%)`
   - `50th percentile`, `90th percentile`, `95th percentile`, `99th percentile` (ms)
   - `Number High input latency`
   - `Number Slow UI thread`
   - `Number Slow bitmap uploads` / `Number Slow issue draw commands`

### Expected Results

- [ ] The 80–450 ms Fragment-teardown UI-thread / input-latency spikes are eliminated in `gfxinfo-after-summary.txt` (`Number Slow UI thread` and `95th`/`99th percentile` drop sharply compared to the ~77% janky-frame baseline).
- [ ] Switching across all six Apps feels immediate in both upright bottom-bar and sideways icon-strip modes with no visible flash or layout hitch.
- [ ] Returning to a previously scrolled App preserves its scroll offset (confirming tabs remain attached without Android `Fragment` teardown).
- [ ] Tapping the already-active tab still pops an open detail view (e.g., Email thread or Task/Note detail) back to the list cleanly without re-rendering inactive tabs.

---

## Checks 2–6 (filled in by Wave 1 Email, Contacts, and Shell tickets)

- **Check 2 — `MailHtmlWebView` real-newsletter rendering:** wide tables, lazy images, very tall newsletter, near-48 MiB inline-image message, zero nested scrollbars, in-pane pinch-to-zoom + `"Reset zoom"`, link handoffs, and `"This message may be cut off. View full message."` modal sheet on both phones.
- **Check 3 — Mail Composer on real keyboards & IMEs:** typing, `<KeyboardStickyView>` formatting bar, HEIC camera photo → JPEG inline `cid:` resize + web Tiptap round-trip, and Minimize bar on both phones.
- **Check 4 — Offline queued email & ~2-hour local reminder:** contextual notification permission prompt on first offline queue, Android WorkManager / iOS background send (<24h), ~2-hour local reminder cancellation/firing, and `calendar_invite` foreground confirmation hold.
- **Check 5 — Contacts & `App Drawer`:** left-edge `App Drawer` swipe coexisting cleanly with Android gesture-navigation Back and bottom-bar `useNavScrub`, `A–Z` scrub rail haptic ticks, Call/SMS/Email handoffs, and `.vcf` export.
- **Check 6 — Tablet Surface parity:** Email, Contacts, `Unified Search`, and Composer modal sheet across all three `Surface style`s (`Inset & Cards`, `Inset & Flat`, `Flat Architectural`) in Light and Dark modes.

---

## Report Template for `#1097`

Copy and fill in this section when posting results on GitHub issue `#1097`:

```markdown
### Wave 1 Real-Device Verification Results (`spec/1077-mobile-wave-1` @ `<commit-sha>`)

- **iPhone:** `<model>`, iOS `<version>`
- **Android phone:** `<model>`, Android `<version>`
- **Tablet:** `<model>`, OS `<version>`
- **Instance:** `<version / commit>` over HTTPS

#### Check 1: Android Release-Build `dumpsys gfxinfo` (Before vs. After `#1082`)

| Metric | Before (Wave 0 / pre-`#1082`) | After (`spec/1077-mobile-wave-1`) |
| ------ | ----------------------------- | --------------------------------- |
| Total frames rendered | | |
| Janky frames (%) | | |
| 50th / 90th / 95th / 99th percentile (ms) | | |
| Number High input latency | | |
| Number Slow UI thread | | |

#### Overall Checklist

| # | Check | iPhone | Android | Tablet | Notes |
| - | ----- | ------ | ------- | ------ | ----- |
| 1 | Android App-switching latency (`dumpsys gfxinfo`) | N/A | PASS / FAIL | N/A | |
| 2 | `MailHtmlWebView` real-newsletter rendering | PASS / FAIL | PASS / FAIL | N/A | |
| 3 | Mail Composer on real keyboards & IMEs | PASS / FAIL | PASS / FAIL | N/A | |
| 4 | Offline queued email & ~2-hour local reminder | PASS / FAIL | PASS / FAIL | N/A | |
| 5 | Contacts & `App Drawer` | PASS / FAIL | PASS / FAIL | N/A | |
| 6 | Tablet Surface parity | N/A | N/A | PASS / FAIL | |
```
