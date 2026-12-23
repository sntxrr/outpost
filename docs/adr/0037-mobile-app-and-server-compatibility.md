---
status: accepted
---

# The mobile app and the server may be up to a year apart, and each says plainly what the other is missing

An Outpost `Instance` is updated by its `Admin`, and the mobile app is updated by the App Store or Google Play on each `User`'s phone. Neither side controls the other, so on any given day an app may be newer or older than the `Instance` it talks to. A self-hoster who updates twice a year and a `User` whose phone updates every week must both keep working. When something really cannot work until one side is updated, the `User` should be told that, not shown a button that fails.

## Decision

- **The app works with `Instance`s up to 12 months old.** Each app release names the oldest server release it supports, and that floor is never less than 12 months older than the app once 12 months of mobile-capable releases exist. Against an older `Instance`, the app stops before sign-in with a screen that says which Outpost version the `Instance` needs.
- **The server accepts apps up to 6 months old.** Each server release names the oldest app it supports, and that floor is never less than 6 months older than the server once 6 months of mobile releases exist. An older app is told to update from the store, with a screen that says so.
- **Either side warns for one release before it refuses.** Before a server release stops accepting an app version, the release before it makes that app show "update soon". Before an app stops supporting a server version, the release before it shows `Admin`s "this Instance needs updating soon". Nobody goes from working to blocked in one step.
- **Compatibility is a number and a list, not a version comparison.**
  - `GET /api/v1/meta` carries a whole-number mobile protocol revision, the lowest revision the `Instance` still accepts, and the warn-below revision (so the app can show "update soon" one release ahead). The protocol revision goes up only when something changes that an old app cannot survive. The app is built with its own revision, the lowest server revision it supports, and the server revision below which it warns `Admin`s (shown after sign-in once the app knows the `User` is an `Admin`). The minimum numbers are what block.
  - `GET /api/v1/meta` and `GET /api/v1/me/capabilities` list named capabilities: one name per feature that needs server support (such as `mobile_push`). The app turns a feature on when its capability is listed. Nothing in the app compares version strings to decide whether a feature exists.
- **A feature the `Instance` lacks is shown as needing an update.** Where the app has a feature the `Instance` does not list, the control is replaced by a line reading "Needs Outpost server X or later". It is not hidden, and it is not left to fail when tapped.
- **Every release says what it needs.** The release notes for each server and each app release state the protocol revision, the oldest app or server it works with, and any feature that needs both sides updated before it appears.
- **CI tests the two edges, starting from the first mobile-capable floors.**
  - *Starting-floor rule:* `v1.0.4` is the oldest stable server release carrying the mobile-capable API floor (Waves 0–3). On the **app edge** (mobile release CI), each mobile build compiles the oldest supported server release starting at `v1.0.4` (staying a clean no-op until `v1.0.4` is tagged final) and runs the current mobile test suite against it; checks for capabilities newer than the floor (such as `mobile_push`) skip cleanly when the floor server does not advertise them, while every baseline flow runs in full. On the **server edge** (server release CI), the check stays a clean no-op until the first `mobile-v*` tag exists; once a `mobile-v*` tag is published, candidate server builds run the oldest supported `mobile-v*` tag's test suite against the candidate server binary.
  - *Test harness strategy:* Both compatibility edges retain the fast live-TLS Node integration suite (`mobile/tests/integration`) permanently — exercising real TLS API, auth, sync, and capability contracts in seconds on every server and mobile release — complemented on the **app edge** by a focused Maestro end-to-end smoke set (`mobile/maestro/`) driving the compiled iOS and Android apps against the oldest supported server release. A release that breaks either active edge fails.

## Considered Options

- **Requiring the app and the `Instance` to match.** The simplest rule and the easiest to test. But a phone that updated overnight would lock a `User` out until their `Admin` updated the `Instance`, and the `Admin` might be on holiday.
- **Shorter windows on both sides.** Less old behavior to keep working, but self-hosters update on their own schedule, and Outpost has no way to make them.
- **No time limit, relying on the additive-only API rule alone.** [ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md) keeps old apps from breaking when the server adds things. It says nothing about a new app meeting an old `Instance`, and it would mean testing against every release ever shipped.

## Tried and dropped

- **Comparing version strings (`min_client_api_version`, `MIN_SUPPORTED_SERVER_VERSION`).** This was the first design. A version string says when something was built, not what it can do. Forks, backports, and pre-releases all break the comparison, and it gives no way to say "this one feature needs a newer server".
- **Waiting for Maestro E2E before enabling two-edge compatibility CI, or replacing the Node integration suite with Maestro alone.** Deferring compatibility checks until Wave 5 would have left internal TestFlight and Google Play builds unguarded against regressions on older `Instance`s; replacing the live-TLS Node integration suite entirely with Maestro would make the server edge slow and emulator-bound while covering fewer API/capability edge cases. Keeping `mobile/tests/integration` on both edges and pairing it with a focused Maestro app-edge smoke set gives fast contract coverage everywhere plus compiled-UI proof where the app meets older servers.

## Consequences

- The server keeps accepting requests the way a 6-month-old app sends them, and the app keeps a working path for every server back to 12 months (bounded below by `v1.0.4` during the first year). Code for an old path can be deleted only once it is outside its window.
- CI fetches and builds the oldest supported server release (starting at `v1.0.4`) on the app edge (running `mobile/tests/integration` plus the focused Maestro app-edge smoke set), and fetches the oldest supported `mobile-v*` tag on the server edge (running `mobile/tests/integration`) once the first mobile release tag exists.
- A `User` on an old `Instance` sees unsupported controls replaced by "Needs Outpost server X or later". That is the price of the app updating ahead of the `Instance`, and it gives the `User` something specific to ask their `Admin` for.
- The windows are measured from release dates, so a release that is skipped does not shorten them.
- **Parallel Outpost Drive track:** Standalone **Outpost Drive** desktop clients follow this exact same compatibility policy — Outpost Drive works with `Instance`s up to 12 months old, the server accepts Outpost Drive clients up to 6 months old, one-release advance warnings, named capability gating, and two-edge CI — on their own independent `drive_protocol_revision` / `X-Outpost-Drive-Protocol` track ([ADR-0039](0039-outpost-drive-native-virtual-drive-architecture.md)) so mobile and Drive breaking revisions never couple to each other.
