# Mobile Release & Signing Runbook

Maintainer guide for signing, rotating credentials, safeguarding the offline Android master key, approving CI releases, and running identical release builds locally on macOS for Outpost's iOS, iPadOS, and Android apps.

Outpost mobile builds do not use Expo EAS. Releases are triggered by `mobile-vX.Y.Z` tags, signed using revocable CI credentials behind a manually approved GitHub Environment, and uploaded strictly to **TestFlight Internal** and **Google Play Internal Testing**. Promotion to external testers or production is always manual in App Store Connect and Google Play Console.

---

## Credential Inventory & Trust Boundaries

Fixed app identities live in [`mobile/identity.manifest.json`](../identity.manifest.json) (`com.tumbleweedlabs.outpost`, `.notification-service`, `.share`, `.file-provider`, their `.dev` counterparts, App Groups, and Keychain Access Groups tied to `publisher.iosTeamId`). Do not change `publisher.iosTeamId` or Keychain Access Groups casually: moving iOS apps across Apple accounts can sign every User out ([ADR-0035](../../docs/adr/0035-mobile-apps-use-react-native-with-expo.md)).

| Credential | Where it lives | Revocable? | Rotation impact on Users |
| --- | --- | --- | --- |
| **Android PEPK master signing keystore** | Offline encrypted vault only (**never** in GitHub Secrets, CI, or repo) | No (Google Play App Signing master key) | Permanent; loss breaks ability to sign matching non-Play builds |
| **Apple Distribution certificate (`.p12` + password)** | `mobile-release` GitHub Environment | Yes (1-year validity) | None — existing installs keep running |
| **App Store Connect API key (`.p8` + Key ID + Issuer ID)** | `mobile-release` GitHub Environment | Yes | None — CI authentication only |
| **Google Play upload keystore** (`.jks`/`.p12` + alias + passwords) | `mobile-release` GitHub Environment | Yes (reset via Play Console) | None — Google re-signs with the PEPK master key |
| **Google Play Developer API service account JSON** | `mobile-release` GitHub Environment | Yes | None — CI upload authentication only |
| **Firebase `google-services.json`** | `mobile-release` GitHub Environment | Re-downloadable from Firebase | None — FCM app config for release builds |

**Boundary with the `Push Relay`:** Apple APNs `.p8` push keys and Firebase server-side FCM credentials belong exclusively to the `Push Relay` (`https://push.outpost.tumbleweedlabs.com`) and its separate `push-relay-deploy` GitHub Environment. Never put APNs or FCM server keys into `mobile-release`.

---

## `mobile-release` GitHub Environment & Automated Pipeline

Pushing a `mobile-vX.Y.Z` tag (or running `.github/workflows/mobile-release.yml` via `workflow_dispatch`, which defaults to dry-run) runs two phases:

1. **Pre-signing gates (no signing secrets exposed):**
   - Computes a shared monotonic build number via `mobile/scripts/compute-build-number.mjs`: `floor(UTC Unix seconds / 60)`, overridable with `OUTPOST_MOBILE_BUILD_NUMBER`. Both iOS `CFBundleVersion` and Android `versionCode` use this number.
   - Runs `make ci-mobile-checks` (`tsc`, ESLint, `jest-expo`, identity manifest check, license check) and `make check-vulns`.
   - Runs native unit tests: `swift test --package-path mobile/modules/outpost-push/ios` on `macos-26` and Android Gradle JVM unit tests.
   - Runs the post-prebuild native manifest guard (`mobile/scripts/check-prebuilt-manifest.mjs` with `OUTPOST_REQUIRE_TEAM_ID=1`) against generated `AndroidManifest.xml`, `Info.plist`, and iOS entitlements — checking zero banned Android permissions, `OutpostFirebaseMessagingService` priority `0`, Firebase config presence in release mode, allowed `UIBackgroundModes`, and App Group / Keychain Access Group parity between the main app and `OutpostNotificationService`.
   - Runs the live TLS Node integration suite (`npm --prefix mobile run test:integration`) and the `ADR-0037` app-edge compatibility check (`scripts/test-mobile-compat.sh --edge app` against `v1.0.4` once tagged).
2. **Manual approval gate (`mobile-release` Environment) & signing/upload:**
   - GitHub pauses the signing jobs until a required reviewer approves the `mobile-release` Environment deployment.
   - **Before approving**, confirm:
     - All pre-signing gate jobs passed on the tagged commit.
     - The tag (`mobile-vX.Y.Z`) matches `mobile/package.json` (`version`) and the heading in [`mobile/CHANGELOG.md`](../CHANGELOG.md).
     - The commit SHA is the intended commit on `main` (or the intended release branch).
   - After approval:
     - The iOS job calls `mobile/scripts/release-ios.sh`, importing the Apple Distribution `.p12` into a fresh ephemeral macOS Keychain (deleted unconditionally via a `trap` on exit), archiving and signing both the main app and `OutpostNotificationService` via `xcodebuild archive` + `-exportArchive -allowProvisioningUpdates` with the App Store Connect `.p8`, and uploading to **TestFlight Internal**.
     - The Android job calls `mobile/scripts/release-android.sh`, signing the release `.aab` strictly with the Google Play **upload** keystore and uploading to **Google Play Internal Testing**.
   - Neither job creates a GitHub Release. Server release publishing (`.github/workflows/publish-release.yml`) rejects non-`v*` tags (`mobile-v*`, `push-relay-v*`).

---

## Annual Apple Distribution Certificate Renewal

Apple Distribution certificates expire one year from creation. Set a calendar reminder 30 days before expiry so renewal happens calmly before a release is blocked.

1. **Generate a Certificate Signing Request (CSR)** on macOS using Keychain Access (**Keychain Access → Certificate Assistant → Request a Certificate From a Certificate Authority → Save to disk**), or with OpenSSL (`openssl req -new -newkey rsa:2048 -nodes -keyout apple-dist.key -out apple-dist.csr`).
2. **Issue the new certificate** in the Apple Developer portal (**Certificates, Identifiers & Profiles → Certificates → `+` → Apple Distribution**), upload the CSR, and download the resulting `.cer` file.
3. **Export a password-protected `.p12`:**
   - Double-click the `.cer` to pair it with its private key in Keychain Access, select the certificate + private key, and export as `.p12` with a strong random password (or run `openssl pkcs12 -export -inkey apple-dist.key -in apple-dist.pem -out apple-dist.p12`).
   - Base64-encode without line wraps: `base64 -i apple-dist.p12 | tr -d '\n'`.
4. **Update `mobile-release` Environment secrets** in GitHub (**Settings → Environments → `mobile-release`**) with the new base64 `.p12` and its password.
5. **Verify before revoking the old certificate:** run a manual `workflow_dispatch` (or local `mobile/scripts/release-ios.sh` dry-run) to confirm `xcodebuild archive` and `-exportArchive -allowProvisioningUpdates` sign both the main app and `OutpostNotificationService` cleanly.
6. **Clean up:** revoke the expired or superseded certificate in the Apple Developer portal and delete temporary `.csr`, `.cer`, `.key`, and `.p12` files from your workstation.

**User impact:** None. Already-installed TestFlight and App Store builds continue working; new builds sign with the renewed certificate and refreshed provisioning profiles.

---

## Rotating the App Store Connect API `.p8` Key

App Store Connect API keys do not expire automatically, but rotate them immediately on suspected exposure or periodically as routine hygiene.

1. In App Store Connect, open **Users and Access → Integrations → App Store Connect API → Keys** and generate a new key with upload permissions (App Manager / Developer).
2. Download the `.p8` file immediately (Apple allows only one download) and record the **Key ID** and **Issuer ID**.
3. Update the `.p8` key, Key ID, and Issuer ID secrets in the `mobile-release` GitHub Environment.
4. Verify with an iOS release run (or dry-run provisioning/upload check).
5. Revoke the old key in App Store Connect and securely delete the local `.p8` file once stored in your password vault.

**User impact:** Zero.

---

## Rotating the Google Play Upload Key & Service Account

Because Google Play App Signing owns the production app signing key (enrolled from our offline PEPK master keystore), rotating the upload key has **zero user impact** and never breaks app updates.

### Google Play upload keystore rotation

1. **Generate a new upload keystore** locally:
   ```sh
   keytool -genkeypair -v \
     -storetype PKCS12 \
     -keystore outpost-play-upload-new.p12 \
     -alias upload \
     -keyalg RSA -keysize 2048 \
     -validity 10000
   ```
2. **Export the PEM public certificate** for Google Play Console:
   ```sh
   keytool -export -rfc \
     -keystore outpost-play-upload-new.p12 \
     -alias upload \
     -file outpost-play-upload-new.pem
   ```
3. **Request an upload key reset** in Google Play Console (**Test and release → Setup → App signing → Request upload key reset**), select the reason, and upload `outpost-play-upload-new.pem`.
4. **Wait for Google's activation window:** after Google approves the reset, Google Play enforces a waiting period (typically 48 hours) before accepting `.aab` uploads signed with the new upload key. Do not cut an Android release while the reset is pending.
5. **Update `mobile-release` Environment secrets:** base64-encode `outpost-play-upload-new.p12` (`base64 -i outpost-play-upload-new.p12 | tr -d '\n'`) and update the upload keystore, alias, store password, and key password secrets in GitHub.
6. **Verify and retire:** run an Android internal release upload to confirm Google Play accepts the new key, then archive or destroy the old upload keystore and remove temporary local copies.

### Google Play Developer API service account rotation

1. In Google Cloud Console (**IAM & Admin → Service Accounts**), create a new JSON key for the Play upload service account.
2. Replace the service account JSON secret in the `mobile-release` GitHub Environment.
3. Verify an upload, then delete the old JSON key in Google Cloud Console and remove the local copy.

**User impact:** Zero.

---

## Offline Custody of the Android PEPK Master Keystore

The Android master signing key is generated once offline and enrolled in Google Play App Signing using Google's `pepk.jar` tool. Keeping custody of this key ensures Outpost retains the true signing key if direct non-Play builds are ever needed later ([ADR-0035](../../docs/adr/0035-mobile-apps-use-react-native-with-expo.md)), while day-to-day CI uses only the revocable upload key.

### Enrollment summary (one-time)

1. Generate the master keystore on a trusted local machine with a strong random store and key password (RSA 2048-bit or 4096-bit, validity 25+ years).
2. Record the keystore password, key alias, key password, and SHA-256 certificate fingerprint (`keytool -list -v -keystore <master-keystore>`) in your encrypted vault.
3. Run Google's official `pepk.jar` (downloaded from Google Play Console's **App signing** page) to produce the Google-encrypted output zip (`--encryption-key` / `--rsa-aes-encryption` flags supplied by Play Console) and upload that encrypted zip in Play Console.
4. Never upload the raw master keystore to Play Console, GitHub, cloud storage, or any CI system.

### Custody rules

- **Strictly offline:** The master keystore must **never** be added to GitHub Secrets, checked into git, placed in `mobile/`, or mounted on a CI runner.
- **Two independent encrypted copies:** Keep one copy in a primary encrypted password manager / vault and a second copy on an encrypted offline backup medium (for example, an encrypted USB drive or hardware-encrypted volume) stored in a separate physical location.
- **Keep passwords and fingerprint alongside the vault entry:** Losing either the keystore file or its passwords permanently prevents signing with the master key.
- **Annual integrity check:** Once a year (at the same time as Apple Distribution cert renewal), verify from an encrypted backup copy on a clean local machine that `keytool -list -v` opens the keystore cleanly and prints the exact recorded SHA-256 fingerprint, then wipe the temporary decrypted file.

---

## Local macOS Release Command Parity

Every step in `.github/workflows/mobile-release.yml` can be run locally from a macOS workstation without GitHub Actions or Expo EAS.

### Prerequisites

- macOS with Xcode matching the CI runner (`macos-26` Xcode 26 / Swift 6.2+ version), CocoaPods, JDK 17+, Android SDK/NDK, and Node matching [`.node-version`](../../.node-version).
- `publisher.iosTeamId` set in [`mobile/identity.manifest.json`](../identity.manifest.json) (or `APPLE_TEAM_ID` exported in your shell).
- Local paths or environment variables for your Apple Distribution `.p12`, App Store Connect `.p8`, Google Play upload keystore, Play Developer API service account JSON, and Firebase `google-services.json` (kept outside the git checkout).

### Step-by-step local run

1. **Compute the shared monotonic build number** (keep the same number for both iOS and Android in a paired release):
   ```sh
   export OUTPOST_MOBILE_BUILD_NUMBER="$(node mobile/scripts/compute-build-number.mjs)"
   echo "Build number: $OUTPOST_MOBILE_BUILD_NUMBER"
   ```
2. **Run the pre-signing checks:**
   ```sh
   make ci-mobile-checks
   make check-vulns
   swift test --package-path mobile/modules/outpost-push/ios
   npm --prefix mobile run test:integration
   ```
   To run the `ADR-0037` app-edge compatibility test against the oldest supported server release (`v1.0.4`):
   ```sh
   scripts/test-mobile-compat.sh --edge app
   ```
3. **Build, check native manifests, sign, and upload iOS:**
   - `mobile/scripts/release-ios.sh` runs prebuild, invokes `mobile/scripts/check-prebuilt-manifest.mjs` with `OUTPOST_REQUIRE_TEAM_ID=1`, imports the `.p12` into an ephemeral temporary Keychain (leaving your login Keychain untouched and deleting the temporary Keychain on exit), runs `xcodebuild archive` + `-exportArchive -allowProvisioningUpdates`, and uploads to TestFlight Internal.
   - Keep `iosNotificationFiltering: false` (default — do not pass `OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING=1`): Apple declined request `28HV8QA45M` (`com.apple.developer.usernotifications.filtering`), and standard zero-content `OutpostNotificationService` hydration works in full without it. Only `V4FM4KPRF5` (`iosMailClient`) gates `1.0.0`.
   ```sh
   OUTPOST_REQUIRE_TEAM_ID=1 mobile/scripts/release-ios.sh
   ```
4. **Build, check native manifests, sign, and upload Android:**
   - `mobile/scripts/release-android.sh` runs prebuild with release `google-services.json`, runs Gradle JVM unit tests and `mobile/scripts/check-prebuilt-manifest.mjs`, builds a release `.aab` signed with the **upload** keystore (never the PEPK master keystore), and uploads to Google Play Internal Testing.
   ```sh
   mobile/scripts/release-android.sh
   ```

Check the top of `mobile/scripts/release-ios.sh` and `mobile/scripts/release-android.sh` for the exact environment variable names and dry-run (`--dry-run` / skip-upload) flags supported by each script.

---

## Suspected Key Compromise — Quick Response

| Compromised credential | Immediate action |
| --- | --- |
| Apple Distribution `.p12` | Revoke the certificate in Apple Developer portal, follow [Annual Apple Distribution Certificate Renewal](#annual-apple-distribution-certificate-renewal), and audit recent TestFlight uploads. |
| App Store Connect API `.p8` | Revoke the key in App Store Connect immediately, issue a new `.p8`, update `mobile-release`, and audit App Store Connect activity logs. |
| Google Play upload keystore | Request an upload key reset in Google Play Console immediately (blocks the leaked key once reset completes) and audit Play Console release history. |
| Google Play service account JSON | Delete the key in Google Cloud IAM immediately, generate a replacement key, update `mobile-release`, and audit Play Console activity. |
| Android PEPK master keystore | Because the key is enrolled in Google Play App Signing, Google Play Console supports a one-time app signing key upgrade for new installs, but treat any compromise of the offline vault as a critical incident and audit all vault contents immediately. |
