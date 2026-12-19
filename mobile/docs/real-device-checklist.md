# Real-Device Verification Checklist (Wave 0 — `#1048`)

Manual verification procedure for a physical **iPhone** (iOS) and a physical **Android phone**, covering the four native crash-resilience, multi-process locking, and live React Native streaming behaviors that cannot be fully proved in Node or simulators alone.

Record observed results and pass/fail status in a comment on GitHub issue `#1048`, then apply the `on-spec-branch` label once all four checks pass on both phones (keeping `#1048` open until the spec PR merges).

---

## Prerequisites

1. **Trusted HTTPS Outpost Instance** running on the `spec/1017-mobile-wave-0` branch (for example, a branch Instance exposed over Tailscale Serve `https://<mac>.<tailnet>.ts.net:<port>` so both phones verify TLS cleanly with no self-signed cert bypasses).
2. **Development builds installed on physical devices** (`OUTPOST_APP_VARIANT=development`, which enables Settings → **Dev Diagnostics** and includes the test-only iOS helper target):
   - **iOS (`OutpostDev` + `OutpostAuthRefreshHelper`)**:
     - App bundle ID: `com.tumbleweedlabs.outpost.dev`
     - Test helper bundle ID: `com.tumbleweedlabs.outpost.dev.auth-refresh-helper`
     - Shared App Group: `group.com.tumbleweedlabs.outpost.dev`
     - Shared Keychain Access Group: `$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev`
     - Sign both targets in Xcode with the same `APPLE_TEAM_ID` (individual developer account):
       ```sh
       APPLE_TEAM_ID=<YOUR_TEAM_ID> OUTPOST_APP_VARIANT=development npm --prefix mobile run prebuild
       # Open mobile/ios/*.xcworkspace in Xcode and run both `OutpostDev` and `OutpostAuthRefreshHelper` on the physical iPhone.
       ```
   - **Android (`Outpost Dev`)**:
     - Application ID: `com.tumbleweedlabs.outpost.dev`
     - Build and install on the physical Android phone via USB debugging:
       ```sh
       OUTPOST_APP_VARIANT=development npm --prefix mobile run android
       ```
3. **Desktop browser session** signed into the same User account on the same Outpost Instance (for triggering live `item.changed` updates and remote sign-out from User Settings → Security → Signed-in devices).
4. Sign in on both phones using either the system browser OAuth PKCE flow or Settings → Security → **Connect mobile app** QR pairing, and confirm **Settings → Security** lists this device marked **This device** with its `oaf_*` family ID.

---

## Check 1: Kill app mid-write to `cache.db` and `durable.db`

**Goal:** Verify WAL + `PRAGMA synchronous = FULL` and durable-before-cache write ordering prevent SQLite corruption and preserve queued changes across sudden process termination.

### Procedure (run on iPhone and Android phone)

1. Open **Settings → Dev Diagnostics** and confirm the sync engine shows `SSE state: connected` and a non-empty `Cursor`.
2. **Mid-write kill on `durable.db`:**
   - Enable **Airplane Mode** on the phone so queued changes remain in `durable.db` without immediately draining.
   - Tap **Enqueue test change** in **Settings → Dev Diagnostics** 3–5 times rapidly.
   - Immediately force-kill the app during the rapid enqueue burst:
     - **iPhone:** swipe the app up out of the iOS App Switcher (or click **Stop** in Xcode).
     - **Android:** run `adb shell am force-stop com.tumbleweedlabs.outpost.dev` (or swipe away from Recents).
   - Relaunch Outpost Dev while still in Airplane Mode and open **Settings → Dev Diagnostics**.
3. **Mid-write kill on `cache.db`:**
   - Turn **Airplane Mode** off and open **Settings → Storage**, tap **Clear cache**, then immediately return to **Settings → Dev Diagnostics** and tap **Sync now**.
   - While catch-up / cache writes are actively running (`SSE state: catching_up` or immediately after tapping **Sync now**), force-kill the app again.
   - Relaunch Outpost Dev.

### Expected Results

- [ ] App relaunches cleanly with zero SQLite corruption errors and stays signed in.
- [ ] Every committed Pending Change from step 2 is still present in **Settings → Dev Diagnostics** (any row interrupted while `in_flight` recovers cleanly back to `pending` with its original `Idempotency-Key` prefix).
- [ ] Once online, tapping **Flush queue** (or waiting for automatic drain) drains every queued change cleanly to zero.
- [ ] After the `cache.db` kill, the app either opens `cache.db` cleanly or rebuilds `cache.db` automatically without losing sign-in credentials or any `durable.db` row.

---

## Check 2: Kill app between sending a refresh request and saving its response (`pending_attempt_id` 72h recovery)

**Goal:** Verify that persisting `pending_attempt_id` before sending `POST /api/v1/oauth/token` lets the device recover cleanly within the server's 72-hour retry window without triggering refresh-token reuse revocation.

### Procedure (run on iPhone and Android phone)

1. Attach the native debugger to the running dev build on the physical phone:
   - **iOS (Xcode):** set a breakpoint in `mobile/modules/outpost-auth-store/ios/Core/OutpostAuthStoreCore.swift` right after `httpClient.refreshToken(...)` returns a `200 OK` response and **before** `storage.save(...)` writes the rotated tokens to Keychain.
   - **Android (Android Studio):** set a breakpoint in `mobile/modules/outpost-auth-store/android/src/main/java/com/tumbleweedlabs/outpost/authstore/OutpostAuthStoreCore.kt` right after `httpClient.refreshToken(...)` returns `200 OK` and **before** `storage.save(...)` writes the rotated tokens to Keystore.
2. Trigger a forced refresh:
   - **iPhone:** open `OutpostAuthRefreshHelper` and tap **Force Refresh (1x)** (or wait for access token expiry / trigger refresh in `OutpostDev`).
   - **Android:** wait past access token leeway or trigger refresh in the debugger.
3. Confirm in server logs (or network inspector) that `POST /api/v1/oauth/token` returned `200 OK` with a new token pair and recorded the `attempt_id`.
4. While stopped at the breakpoint (before saving the response), **kill the app process immediately** (Xcode **Stop** / Android Studio **Stop** / `adb shell am force-stop com.tumbleweedlabs.outpost.dev`).
5. Detach the debugger (disable the breakpoint), wait at least 30 seconds (confirming this is beyond the 20-second browser/MCP retry grace window and exercises the 72-hour mobile window), and relaunch Outpost Dev.
6. Open **Settings → Security** and tap **Refresh** on **Signed-in devices**.

### Expected Results

- [ ] On relaunch, the app re-sends `POST /api/v1/oauth/token` with the persisted `pending_attempt_id` and receives the identical rotated token pair from the server's 72-hour retry envelope.
- [ ] The phone stays signed in with the **same `oaf_*` family ID** — no false reuse revocation and no local wipe.
- [ ] Subsequent API calls (such as **Settings → Security → Refresh**) succeed using the new access token, and `Pending attempt` returns to `none` (visible in `OutpostAuthRefreshHelper` on iOS).
- [ ] Local cache and durable Pending Changes remain completely intact.

---

## Check 3: Two-process concurrent refresh on iOS using `OutpostAuthRefreshHelper`

**Goal:** Verify that iOS App Group `flock` (`AuthFileLock.swift`) + shared standard Keychain access group serialize concurrent token refreshes across two separate iOS processes with zero false refresh-token reuse revocation.

### Procedure (physical iPhone)

1. Confirm `OutpostDev` is signed in to your HTTPS Instance.
2. Open `OutpostAuthRefreshHelper` on the same iPhone and tap **Reload Shared State**.
   - Verify the status readout shows `Status: Signed in`, the exact `Instance` URL, the same `oaf_*` `Family` ID as `OutpostDev` (**Settings → Security**), and `Marker signedIn: true`.
3. Tap **Concurrent Burst (5x)** in `OutpostAuthRefreshHelper` (which launches 5 concurrent refresh tasks on a concurrent dispatch queue with the same `staleAccessToken`).
4. Immediately switch back to `OutpostDev` (or run side-by-side / split calls while `OutpostAuthRefreshHelper` runs **Force Refresh (1x)** and **Concurrent Burst (5x)**) and trigger **Settings → Security → Refresh** and **Settings → Dev Diagnostics → Sync now**.
5. Repeat the **Concurrent Burst (5x)** two more times across process switches.
6. Confirm the server's **Signed-in devices** list and security audit log show normal refresh activity and zero reuse-detection revocations.
7. Finally, test cross-process sign-out reflection: sign out from `OutpostDev` (**Settings → Security → Sign out of this device**), switch to `OutpostAuthRefreshHelper`, tap **Reload Shared State**, and tap **Force Refresh (1x)**.

### Expected Results

- [ ] Every line in `OutpostAuthRefreshHelper`'s log reports `OK family=oaf_...` (zero `TERMINAL_REJECTED` / `invalid_grant` errors).
- [ ] Only one process performs each server refresh rotation while concurrent callers wait on the App Group `flock` and adopt the fresh access token without replaying the consumed refresh token.
- [ ] `OutpostDev` remains signed in with the same `family_id` and healthy sync.
- [ ] After signing out in `OutpostDev`, `OutpostAuthRefreshHelper` immediately shows `Status: Signed out (open Outpost and sign in)` (`Marker signedIn: false`) and refuses refresh with `Refused: signed out (open Outpost and sign in).`.

---

## Check 4: Live SSE stream smoke check (React Native streaming parity)

**Goal:** Verify React Native's live `GET /api/v1/events` SSE transport matches the Node integration suite for `item.changed` delivery, foreground/background lifecycle, and remote sign-out `auth.revoked` wipe.

### Procedure (run on iPhone and Android phone)

1. Sign into Outpost Dev and open **Settings → Dev Diagnostics**.
   - Confirm `SSE state` is `connected`, `Reachability` is `online`, and note the current `Cursor` integer.
2. **Live `item.changed` delivery:**
   - Keep Dev Diagnostics visible on the phone.
   - In the desktop browser (same account), change **User Settings → Appearance** palette or mode (for example, switch palette to `Tokyo Night`, leaving desktop Surface style as `Inset & Cards`).
   - Observe the phone without tapping Refresh or reopening the app.
3. **Foreground / background lifecycle:**
   - Send Outpost Dev to the background for ~5 seconds, make another change in the desktop browser, then bring Outpost Dev back to the foreground.
   - Confirm `SSE state` transitions through `catching_up` back to `connected` and the `Cursor` advances to include the change made while backgrounded.
4. **Remote sign-out (`auth.revoked`) full wipe:**
   - Still in the desktop browser, open **User Settings → Security → Signed-in devices** and click **Sign out** on the physical phone's entry (`oaf_*`).
   - Observe the phone immediately (without tapping anything on the phone).
   - Force-kill and relaunch Outpost Dev.

### Expected Results

- [ ] Desktop changes arrive live over the RN SSE stream: `Cursor` and `Last sync` advance in real time without manual refresh, and changing Appearance on mobile preserves desktop's saved Surface style (`Inset & Cards` stays `Inset & Cards` when refreshing desktop).
- [ ] Backgrounding pauses the SSE stream cleanly (`background_paused`) without showing the offline indicator; foregrounding runs delta catch-up strictly before re-opening SSE (`connected`).
- [ ] Clicking **Sign out** for the phone on desktop delivers `auth.revoked` over SSE, immediately wipes local databases, caches, credentials, shared sign-in marker, and pre-first-paint Appearance copy, and transitions the phone straight to the sign-in screen.
- [ ] Force-killing and relaunching the app stays signed out (with default theme, proving pre-first-paint appearance cache was wiped).

---

## Report Template for `#1048`

Copy and fill in this table when posting results on GitHub issue `#1048`:

```markdown
### Real-Device Verification Results (`spec/1017-mobile-wave-0` @ `<commit-sha>`)

- **iPhone:** `<model>`, iOS `<version>`
- **Android phone:** `<model>`, Android `<version>`
- **Instance:** `<version / commit>` over HTTPS

| # | Check | iPhone | Android | Notes |
| - | ----- | ------ | ------- | ----- |
| 1 | Mid-write kill (`cache.db` & `durable.db`) | PASS / FAIL | PASS / FAIL | |
| 2 | Mid-refresh kill (`pending_attempt_id` 72h recovery) | PASS / FAIL | PASS / FAIL | |
| 3 | iOS two-process concurrent refresh (`OutpostAuthRefreshHelper`) | PASS / FAIL | N/A | |
| 4 | Live SSE smoke check (`item.changed`, lifecycle, `auth.revoked` wipe) | PASS / FAIL | PASS / FAIL | |
```
