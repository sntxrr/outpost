---
status: accepted
---

# Mobile apps use React Native with Expo

Outpost needs apps for phones and tablets on iOS (iPhone and iPad) and Android. The web app is a React and TypeScript SPA, and the `/api/v1` contract was built so native apps could sit on it unchanged ([ADR-0003](0003-core-tech-stack-and-packaging.md), [ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md)). The web UI already has phone layouts in every app, but it runs in a browser, where scrolling, gestures, the keyboard, background sync and notifications all behave like a website.

## Decision

- **One React Native codebase for iOS and Android, built with Expo.** The app is written in TypeScript and lives in this repository under `mobile/`, next to the committed OpenAPI spec.
- **iOS and Android ship together, with iOS as the primary daily-driver target.** iOS leads visual review and daily use. Every screen is built for both platforms and for both phones and tablets. Layout follows width: under 768pt the app uses the phone layout, and from 768pt it uses the tablet layout with a `Navigation Rail`, split panes and `Workbench`. A device whose short side is under 600pt always uses the phone layout, so a phone turned sideways never becomes a tablet.
- **The mobile app carries every Outpost app.** Email, Drive, Notes, Calendar, Contacts and Tasks all come to mobile, with the same links between them as on the web. Outpost is one connected workspace, so the app does not hand Calendar or Contacts off to the device's built-in apps, even though those can sync with Outpost over CalDAV/CardDAV ([ADR-0004](0004-caldav-carddav-and-external-sync.md)).
- **The data layer is shared with the web app.** The mobile app uses the same generated TypeScript API client (`openapi-typescript` / `openapi-fetch`) from a shared `packages/api-client`, and the same TanStack Query patterns, with SSE invalidation and `/api/v1/sync/changes` catch-up as [ADR-0013](0013-api-contract-delta-sync-streaming-and-versioning.md) describes. Screens are native React Native views with responsive phone and tablet layouts, not ported web markup. What the app keeps on the device is in [ADR-0036](0036-mobile-on-device-storage.md).
- **Only two surfaces use a web view, and they are built differently.**
  - *HTML mail* renders in `MailHtmlWebView`, a small native module with JavaScript switched off in the engine. It is not an Expo DOM component, because those need JavaScript on. [ADR-0034](0034-mail-html-auto-sizing-and-scale-to-fit.md) has its rules.
  - *The Markdown editor* is the web app's CodeMirror 6 editor, moved into a shared `packages/notes-editor-core` and hosted as one Expo DOM component (a web component rendered in a web view). Notes, Drive `.md` files, `Scratchpad` and Task descriptions all use it. Native code owns the title, save state, conflict handling and the formatting bar above the keyboard.
- **The app talks only to `https://` Instances.** It connects to any Instance by URL, including a branch Instance's Tailscale Serve address, refuses `http://`, and checks `GET /api/v1/meta` before sign-in. Sign-in is in [ADR-0002](0002-multi-user-auth-and-credential-encryption.md).
- **Small native pieces sit beside the React Native app and never load it.** The iOS Notification Service Extension, the iOS Share Extension, the Files app providers (iOS File Provider, Android `DocumentsProvider`) and background uploads are plain Swift and Kotlin, because the OS gives them little memory and time. They share the signed-in credentials through one native module, `outpost-auth-store` (iOS Keychain access group plus an App Group file lock; Android Keystore plus an in-process lock), so two processes never refresh the same token at once.
- **Testing on a device uses a development build plus a live dev server.** The native shell is installed once and reinstalled only when a native dependency changes. The TypeScript code loads from the Expo dev server on the developer's machine and reloads on save, over the local network or Tailscale. The development build has its own app ID and OAuth redirect (`com.tumbleweedlabs.outpost.dev`), so it installs beside the store app.
- **The official apps ship through the App Store and Google Play only.** TestFlight and Google Play testing tracks carry betas. Anyone can build the app from source. There is no direct APK download, F-Droid build or in-app updater.
- **Builds and releases do not use Expo's cloud service.** Releases are cut from `mobile-vX.Y.Z` tags, separate from server `v*` tags, by a GitHub Actions workflow that runs `xcodebuild` and Gradle and uploads only to the stores' internal testing tracks. Promotion past that is manual. The same scripts run locally. CI holds only keys that can be revoked: the Android master signing key is enrolled in Google Play App Signing and kept offline.
- **The app and the server check each other's version.** The server's `min_client_api_version` in `/api/v1/meta` blocks an app that is too old. A `MIN_SUPPORTED_SERVER_VERSION` compiled into the app blocks an Instance that is too old, with a screen that says which version to update to. Newer optional features are detected through `/api/v1/me/capabilities`.

## Considered Options

- **Wrapping the web app in a native shell (Capacitor).** It reuses every existing screen, phone layouts included, and is the quickest way to get something onto a phone. But scrolling, gestures, transitions and keyboard handling stay web-like, and background work is limited to what a web view allows. Outpost is meant to be used all day on a phone, so it needs native behaviour.
- **Flutter.** Mature and fast, but it uses Dart, so none of the TypeScript client, types or data layer carries over.
- **Separate native apps (Swift for iOS, Kotlin for Android).** The best platform feel, but two codebases to build and keep matching, which is too much for a small team.
- **Kotlin Multiplatform or Compose Multiplatform.** Shares code between the two platforms, but again shares nothing with the existing TypeScript.
- **Expo Go instead of a development build.** It needs no build step, but it includes only Expo's standard native modules. Outpost needs its own native modules (push notifications, background sync, secure credential storage), so the app outgrows it early.

## Tried and dropped

- **Android first.** The first version of this decision put Android ahead because its test builds need no developer account. An Apple Developer account is now in place, and iOS is where the app is used most, so both platforms are built together.
- **HTML mail as an Expo DOM component.** An Expo DOM component needs JavaScript enabled, loads its bundle from `file://` and exposes a message bridge to every frame. None of that is acceptable around untrusted email, and WebKit has no `<iframe csp>` to fall back on.
- **Direct APK downloads and F-Droid for the first release.** They add sideloaded artifacts to maintain and a Firebase-free build to keep working. They stay possible later: the offline Android master key means a direct APK could carry the same signature as the Play build.

## Consequences

- Every screen is rebuilt in React Native, using the web app's phone layouts as the design starting point. Web UI components are not shared, except for the Markdown editor core.
- The mobile app is one more client of `/api/v1`. The additive-only contract rule protects older installed apps from server upgrades.
- Mobile push goes through Apple's and Google's push services by way of a `Push Relay`, under the same no-content rule as Web Push ([ADR-0026](0026-push-notifications.md)).
- Each native piece beside the app (Notification Service Extension, Share Extension, File Provider) is its own iOS target with its own app ID and provisioning profile, which the release workflow has to sign.
- The work is built in waves, each one its own spec. Wave 0 is a design prototype on synthetic data, reviewed and signed off before sign-in and live data are wired, then the foundation. Wave 1 is Email and Contacts. Wave 2 is Calendar and Tasks, then push. Wave 3 is Notes and Drive. Wave 4 is OS integration (share sheet, Files app, deep links) and store release. A feature that joins two Apps lands in the wave of the later App.
