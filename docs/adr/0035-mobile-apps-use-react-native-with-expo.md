---
status: accepted
---

# Mobile apps use React Native with Expo

Outpost needs apps for Android and iPhone. The web app is a React and TypeScript SPA, and the `/api/v1` contract was built so native apps could sit on it unchanged ([ADR-0003](0003-core-tech-stack-and-packaging.md), [ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md)). The web UI already has phone layouts in every app (Mail has the most, with a phone reading view and a bottom action bar), but it runs in a browser, where scrolling, gestures, the keyboard, background sync and notifications all behave like a website.

## Decision

- **One React Native codebase for Android and iPhone, built with Expo.** The app is written in TypeScript and lives in this repository under `mobile/`, next to the committed OpenAPI spec.
- **The mobile app carries every Outpost app.** Mail, Drive, Notes, Calendar, Contacts and Tasks all come to mobile, with the same links between them as on the web. Outpost is one connected workspace, so the phone app does not hand Calendar or Contacts off to the phone's built-in apps, even though those can sync with Outpost over CalDAV/CardDAV ([ADR-0004](0004-caldav-carddav-and-external-sync.md)).
- **The data layer is shared with the web app.** The mobile app uses the same generated TypeScript API client (`openapi-typescript` / `openapi-fetch`) and the same TanStack Query patterns, with SSE invalidation and `/api/v1/sync/changes` catch-up as [ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md) describes. Screens are native React Native views designed for phones, not ported web markup.
- **The Notes editor and the HTML mail reader reuse the web components.** Both need a browser engine on any platform: CodeMirror 6 for Notes, sandboxed HTML for mail. They are embedded in native screens as Expo DOM components (web components rendered in a web view). The mail reader keeps [ADR-0034](0034-mail-html-auto-sizing-and-scale-to-fit.md)'s sandbox and CSP rules unchanged.
- **Android comes first.** Android test builds install directly on a phone with no developer account. iPhone builds follow once an Apple Developer account is set up.
- **Testing on a phone uses a development build plus a live dev server.** The native shell is installed on the phone once and reinstalled only when a native dependency changes. The TypeScript code loads from the Expo dev server on the developer's machine and reloads on save, over the local network or Tailscale. The app connects to any Instance by URL, including a branch Instance's Tailscale Serve address, and checks it with `GET /api/v1/meta` before sign-in. On Android, builds install as an APK. On iPhone, builds install on registered devices, and TestFlight carries stable betas.
- **Builds do not require Expo's cloud service.** Release and test builds can be made locally with Android Studio and Xcode. Expo's hosted build and update service is an optional convenience.

## Considered Options

- **Wrapping the web app in a native shell (Capacitor).** It reuses every existing screen, phone layouts included, and is the quickest way to get something onto a phone. But scrolling, gestures, transitions and keyboard handling stay web-like, and background work is limited to what a web view allows. Outpost is meant to be used all day on a phone, so it needs native behaviour.
- **Flutter.** Mature and fast, but it uses Dart, so none of the TypeScript client, types or data layer carries over.
- **Separate native apps (Swift for iPhone, Kotlin for Android).** The best platform feel, but two codebases to build and keep matching, which is too much for a small team.
- **Kotlin Multiplatform or Compose Multiplatform.** Shares code between the two platforms, but again shares nothing with the existing TypeScript.
- **Expo Go instead of a development build.** It needs no build step, but it includes only Expo's standard native modules. Outpost needs its own native modules (push notifications, background sync, secure credential storage), so the app outgrows it early.

## Consequences

- Every screen is rebuilt in React Native, using the web app's phone layouts as the design starting point. Web UI components are not shared, except for the two embedded through DOM components.
- The mobile app is one more client of `/api/v1`. The additive-only contract rule and `min_client_api_version` in `/api/v1/meta` protect older installed apps from server upgrades.
- Mobile push notifications go through Google's and Apple's push services (FCM and APNs), which [ADR-0026](0026-web-push-notifications.md) does not cover. They need their own decision, which should keep ADR-0026's rule that no content goes through a push service.
- The order in which the apps arrive on mobile, how the app signs in, and how mobile tests run in CI are decided in the first mobile spec.
