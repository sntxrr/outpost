---
status: accepted
---

# The mobile app and the server may be up to a year apart, and each says plainly what the other is missing

Outpost's server is updated by whoever runs the Instance, and the mobile app is updated by the App Store or Google Play on each User's phone. Neither side controls the other, so on any given day an app may be newer or older than the server it talks to. A self-hoster who updates twice a year and a User whose phone updates every week must both keep working. When something really cannot work until one side is updated, the User should be told that, not shown a button that fails.

## Decision

- **The app works with servers up to 12 months old.** Each app release names the oldest server it supports, and that server is never less than 12 months older than the app. Against an older Instance the app stops before sign-in with a screen that says which Outpost version the Instance needs.
- **The server accepts apps up to 6 months old.** Each server release names the oldest app it supports, and that app is never less than 6 months older than the server. An older app is told to update from the store, with a screen that says so.
- **Either side warns for one release before it refuses.** Before a server stops accepting an app version, the release before it makes that app show "update soon". Before an app stops supporting a server version, the release before it shows Admins "this Instance needs updating soon". Nobody goes from working to blocked in one step.
- **Compatibility is a number and a list, not a version comparison.**
  - `GET /api/v1/meta` carries a whole-number mobile protocol revision, the lowest revision the server still accepts, and the warn-below revision (so the app can show "update soon" one release ahead). The protocol revision goes up only when something changes that an old app cannot survive. The app is built with its own revision, the lowest server revision it supports, and the server revision below which it warns Admins (shown after sign-in once the app knows the `User` is an `Admin`). The minimum numbers are what block.
  - `GET /api/v1/meta` and `GET /api/v1/me/capabilities` list named capabilities: one name per feature that needs server support. The app turns a feature on when its capability is listed. Nothing in the app compares version strings to decide whether a feature exists.
- **A feature the server lacks is shown as needing an update.** Where the app has a feature the Instance does not list, the control is replaced by a line reading "Needs Outpost server X or later". It is not hidden, and it is not left to fail when tapped.
- **Every release says what it needs.** The release notes for each server and each app release state the protocol revision, the oldest app or server it works with, and any feature that needs both sides updated before it appears.
- **CI tests the two edges.** Each new app build runs the end-to-end tests against the oldest server it claims to support, and each new server build runs them against the oldest app it claims to accept. A release that breaks either edge fails.

## Considered Options

- **Requiring the app and the server to match.** The simplest rule and the easiest to test. But a phone that updated overnight would lock a User out until their Admin updated the Instance, and the Admin might be on holiday.
- **Comparing version strings (`min_client_api_version`, `MIN_SUPPORTED_SERVER_VERSION`).** This was the first design. A version string says when something was built, not what it can do. Forks, backports and pre-releases all break the comparison, and it gives no way to say "this one feature needs a newer server".
- **Shorter windows on both sides.** Less old behaviour to keep working, but self-hosters update on their own schedule, and Outpost has no way to make them.
- **No time limit, relying on the additive-only API rule alone.** [ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md) keeps old apps from breaking when the server adds things. It says nothing about a new app meeting an old server, and it would mean testing against every release ever shipped.

## Consequences

- The server keeps accepting requests the way a 6-month-old app sends them, and the app keeps a working path for every server back to 12 months. Code for an old path can be deleted only once it is outside its window.
- The CI job needs the old server binary and the old app build kept somewhere it can fetch them, for every release still inside a window.
- A User on an old Instance sees some controls replaced by "Needs Outpost server X or later". That is the price of the app updating ahead of the server, and it gives the User something specific to ask their Admin for.
- The windows are measured from release dates, so a release that is skipped does not shorten them.
