#!/usr/bin/env bash
# Self-contained Android internal release script for Outpost (zero Expo EAS).
#
# Runs identically on a local macOS workstation and on GitHub Actions Linux:
#   1. Rejects any PEPK master keystore env vars (master keystore stays offline).
#   2. Resolves identity from mobile/identity.manifest.json and monotonic build
#      number via mobile/scripts/compute-build-number.mjs.
#   3. Runs `expo prebuild --platform android --clean` with google-services.json,
#      sets versionCode / versionName in android/app/build.gradle, and validates
#      AndroidManifest.xml + Firebase config via check-prebuilt-manifest.mjs.
#   4. Runs Gradle JVM unit tests (:outpost-push, :outpost-auth-store,
#      :outpost-tus, :outpost-share, and :outpost-documents-provider).
#   5. Builds a release .aab signed strictly with the revocable Google Play
#      upload keystore via an ephemeral Gradle init script, re-checks the merged
#      AndroidManifest.xml, and verifies the bundle is not debug-signed.
#   6. Uploads strictly to Google Play Internal Testing (`tracks/internal`) via
#      Google Play Android Publisher v3 API (skipped in `--dry-run` mode).
#      Never creates GitHub Releases.
#
# Usage:
#   mobile/scripts/release-android.sh [--dry-run | --skip-upload] [--preflight-only] [--skip-prebuild] [--skip-unit-tests]
#
# Environment variables:
#   APP_VARIANT                               production (default) | development
#   OUTPOST_MOBILE_VERSION                    versionName (default: mobile/package.json version)
#   OUTPOST_MOBILE_BUILD_NUMBER               Monotonic versionCode override (default: computed)
#   OUTPOST_REQUIRE_GOOGLE_SERVICES           1 (default) | 0
#   OUTPOST_GOOGLE_SERVICES_FILE              Path to Firebase google-services.json (or set *_BASE64)
#   ANDROID_GOOGLE_SERVICES_JSON_BASE64       Base64-encoded Firebase google-services.json
#   ANDROID_UPLOAD_KEYSTORE_PATH              Path to Google Play upload keystore (or set *_BASE64)
#   ANDROID_UPLOAD_KEYSTORE_BASE64            Base64-encoded Google Play upload keystore (.p12 / .jks)
#   ANDROID_UPLOAD_KEY_ALIAS                  Upload key alias
#   ANDROID_UPLOAD_STORE_PASSWORD             Upload keystore password
#   ANDROID_UPLOAD_KEY_PASSWORD               Upload key password
#   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH     Path to Play Developer API service account JSON (or *_BASE64)
#   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64   Base64-encoded Play Developer API service account JSON
#   GOOGLE_PLAY_RELEASE_STATUS                completed (default) | draft
#   OUTPOST_ANDROID_ARTIFACT_DIR              Optional directory to copy the signed .aab into
set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
PREFLIGHT_ONLY=0
SKIP_PREBUILD=0
SKIP_UNIT_TESTS=0

usage() {
  awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"
}

while (($# > 0)); do
  case "$1" in
    --dry-run | --skip-upload)
      DRY_RUN=1
      shift
      ;;
    --preflight-only)
      PREFLIGHT_ONLY=1
      DRY_RUN=1
      shift
      ;;
    --skip-prebuild)
      SKIP_PREBUILD=1
      shift
      ;;
    --skip-unit-tests)
      SKIP_UNIT_TESTS=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'release-android.sh: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$DRY_RUN" != "0" && "$DRY_RUN" != "1" ]]; then
  printf 'release-android.sh: DRY_RUN must be 0 or 1, got "%s"\n' "$DRY_RUN" >&2
  exit 2
fi

# Guardrail: the offline Android PEPK master keystore must never be supplied to CI or release scripts.
for forbidden_var in \
  ANDROID_PEPK_KEYSTORE \
  ANDROID_PEPK_KEYSTORE_PATH \
  ANDROID_PEPK_KEYSTORE_BASE64 \
  ANDROID_MASTER_KEYSTORE \
  ANDROID_MASTER_KEYSTORE_PATH \
  ANDROID_MASTER_KEYSTORE_BASE64; do
  if [[ -n "${!forbidden_var:-}" ]]; then
    printf 'release-android.sh: refusing to run while %s is set; PEPK master keystore must remain strictly offline.\n' "$forbidden_var" >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    printf 'release-android.sh: required command not found: %s\n' "$1" >&2
    exit 1
  }
}

require_cmd node
require_cmd npx

APP_VARIANT="${APP_VARIANT:-production}"
OUTPOST_REQUIRE_GOOGLE_SERVICES="${OUTPOST_REQUIRE_GOOGLE_SERVICES:-1}"
GOOGLE_PLAY_RELEASE_STATUS="${GOOGLE_PLAY_RELEASE_STATUS:-completed}"
GOOGLE_PLAY_TRACK="internal"

if [[ "$GOOGLE_PLAY_RELEASE_STATUS" != "completed" && "$GOOGLE_PLAY_RELEASE_STATUS" != "draft" ]]; then
  printf 'release-android.sh: GOOGLE_PLAY_RELEASE_STATUS must be "completed" or "draft", got "%s"\n' "$GOOGLE_PLAY_RELEASE_STATUS" >&2
  exit 1
fi

if [[ -n "${OUTPOST_MOBILE_VERSION:-}" ]]; then
  APP_VERSION="$OUTPOST_MOBILE_VERSION"
else
  APP_VERSION="$(node -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version);' "$MOBILE_DIR/package.json")"
fi

if [[ ! "$APP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.]+)?$ ]]; then
  printf 'release-android.sh: invalid OUTPOST_MOBILE_VERSION "%s"\n' "$APP_VERSION" >&2
  exit 1
fi

BUILD_NUMBER="$(node "$MOBILE_DIR/scripts/compute-build-number.mjs")"

APP_PACKAGE_ID="$(
  APP_VARIANT="$APP_VARIANT" \
  node -e '
    const { loadIdentityManifest, resolveIdentity, resolveVariantName } = require(process.argv[1]);
    const manifest = loadIdentityManifest();
    const variant = resolveVariantName(process.env.APP_VARIANT);
    const identity = resolveIdentity(manifest, variant, process.env);
    process.stdout.write(identity.android.applicationId);
  ' "$MOBILE_DIR/plugins/identity-manifest.js"
)"

WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"
trap 'rm -rf -- "$WORK_DIR"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

decode_base64_to_file() {
  local env_name="$1"
  local dest="$2"
  (
    umask 077
    B64_VALUE="${!env_name}" node -e '
      const fs = require("node:fs");
      const raw = (process.env.B64_VALUE || "").replace(/\s+/g, "");
      if (!raw) {
        console.error("Expected non-empty base64 value");
        process.exit(1);
      }
      const buf = Buffer.from(raw, "base64");
      if (buf.length === 0) {
        console.error("Decoded base64 buffer is empty");
        process.exit(1);
      }
      fs.writeFileSync(process.argv[1], buf, { mode: 0o600 });
    ' "$dest"
  )
}

GOOGLE_SERVICES_PATH=""
if [[ -n "${OUTPOST_GOOGLE_SERVICES_FILE:-}" ]]; then
  [[ -f "$OUTPOST_GOOGLE_SERVICES_FILE" ]] || {
    printf 'release-android.sh: OUTPOST_GOOGLE_SERVICES_FILE not found: %s\n' "$OUTPOST_GOOGLE_SERVICES_FILE" >&2
    exit 1
  }
  GOOGLE_SERVICES_PATH="$OUTPOST_GOOGLE_SERVICES_FILE"
elif [[ -n "${ANDROID_GOOGLE_SERVICES_JSON_BASE64:-}" ]]; then
  GOOGLE_SERVICES_PATH="$WORK_DIR/google-services.json"
  decode_base64_to_file ANDROID_GOOGLE_SERVICES_JSON_BASE64 "$GOOGLE_SERVICES_PATH"
elif [[ "$OUTPOST_REQUIRE_GOOGLE_SERVICES" == "1" ]]; then
  echo "release-android.sh: set OUTPOST_GOOGLE_SERVICES_FILE or ANDROID_GOOGLE_SERVICES_JSON_BASE64 when OUTPOST_REQUIRE_GOOGLE_SERVICES=1." >&2
  exit 1
fi

printf 'Outpost Android release: variant=%s package=%s version=%s versionCode=%s dry_run=%s preflight_only=%s\n' \
  "$APP_VARIANT" "$APP_PACKAGE_ID" "$APP_VERSION" "$BUILD_NUMBER" "$DRY_RUN" "$PREFLIGHT_ONLY"

if ((SKIP_PREBUILD == 0)); then
  (
    cd "$MOBILE_DIR"
    APP_VARIANT="$APP_VARIANT" \
    OUTPOST_GOOGLE_SERVICES_FILE="$GOOGLE_SERVICES_PATH" \
    OUTPOST_REQUIRE_GOOGLE_SERVICES="$OUTPOST_REQUIRE_GOOGLE_SERVICES" \
    npx expo prebuild --platform android --clean
  )
fi

APP_GRADLE="$MOBILE_DIR/android/app/build.gradle"
if [[ ! -f "$APP_GRADLE" ]]; then
  printf 'release-android.sh: expected Android app build.gradle not found at %s\n' "$APP_GRADLE" >&2
  exit 1
fi

# Inject monotonic versionCode and versionName into prebuilt android/app/build.gradle.
node - "$APP_GRADLE" "$BUILD_NUMBER" "$APP_VERSION" <<'EOF'
const fs = require('node:fs');
const [gradlePath, versionCode, versionName] = process.argv.slice(2);
let text = fs.readFileSync(gradlePath, 'utf8');
const codeRe = /(^\s*versionCode\s+)\d+/m;
const nameRe = /(^\s*versionName\s+)(["'])[^"']*\2/m;
if (!codeRe.test(text)) {
  throw new Error(`Could not find versionCode in ${gradlePath}`);
}
if (!nameRe.test(text)) {
  throw new Error(`Could not find versionName in ${gradlePath}`);
}
text = text.replace(codeRe, `$1${versionCode}`);
text = text.replace(nameRe, `$1"${versionName}"`);
fs.writeFileSync(gradlePath, text, 'utf8');
EOF

OUTPOST_REQUIRE_GOOGLE_SERVICES="$OUTPOST_REQUIRE_GOOGLE_SERVICES" \
node "$MOBILE_DIR/scripts/check-prebuilt-manifest.mjs" --platform android --variant "$APP_VARIANT"

if ((PREFLIGHT_ONLY == 1)); then
  echo "release-android.sh: preflight checks passed (--preflight-only)."
  exit 0
fi

# Validate upload keystore credentials.
if [[ -n "${ANDROID_UPLOAD_KEYSTORE_PATH:-}" ]]; then
  [[ -f "$ANDROID_UPLOAD_KEYSTORE_PATH" ]] || {
    printf 'release-android.sh: ANDROID_UPLOAD_KEYSTORE_PATH not found: %s\n' "$ANDROID_UPLOAD_KEYSTORE_PATH" >&2
    exit 1
  }
  UPLOAD_KEYSTORE_PATH="$ANDROID_UPLOAD_KEYSTORE_PATH"
elif [[ -n "${ANDROID_UPLOAD_KEYSTORE_BASE64:-}" ]]; then
  UPLOAD_KEYSTORE_PATH="$WORK_DIR/upload-keystore.p12"
  decode_base64_to_file ANDROID_UPLOAD_KEYSTORE_BASE64 "$UPLOAD_KEYSTORE_PATH"
else
  echo "release-android.sh: set ANDROID_UPLOAD_KEYSTORE_PATH or ANDROID_UPLOAD_KEYSTORE_BASE64." >&2
  exit 1
fi

if [[ -z "${ANDROID_UPLOAD_KEY_ALIAS:-}" || -z "${ANDROID_UPLOAD_STORE_PASSWORD:-}" || -z "${ANDROID_UPLOAD_KEY_PASSWORD:-}" ]]; then
  echo "release-android.sh: ANDROID_UPLOAD_KEY_ALIAS, ANDROID_UPLOAD_STORE_PASSWORD, and ANDROID_UPLOAD_KEY_PASSWORD are required." >&2
  exit 1
fi

SERVICE_ACCOUNT_PATH=""
if ((DRY_RUN == 0)); then
  if [[ -n "${GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH:-}" ]]; then
    [[ -f "$GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH" ]] || {
      printf 'release-android.sh: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH not found: %s\n' "$GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH" >&2
      exit 1
    }
    SERVICE_ACCOUNT_PATH="$GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH"
  elif [[ -n "${GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64:-}" ]]; then
    SERVICE_ACCOUNT_PATH="$WORK_DIR/play-service-account.json"
    decode_base64_to_file GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64 "$SERVICE_ACCOUNT_PATH"
  else
    echo "release-android.sh: set GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH or GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64 for Play Internal upload (or pass --dry-run)." >&2
    exit 1
  fi
fi

if ((SKIP_UNIT_TESTS == 0)); then
  (
    cd "$MOBILE_DIR/android"
    ./gradlew --no-daemon :outpost-push:testDebugUnitTest :outpost-auth-store:testDebugUnitTest :outpost-tus:testDebugUnitTest :outpost-share:testDebugUnitTest :outpost-documents-provider:testDebugUnitTest
  )
fi

SIGNING_INIT_GRADLE="$WORK_DIR/upload-signing.init.gradle"
(
  umask 077
  cat >"$SIGNING_INIT_GRADLE" <<'EOF'
allprojects { proj ->
  proj.plugins.withId('com.android.application') {
    proj.androidComponents.finalizeDsl { androidExt ->
      def uploadSigning = androidExt.signingConfigs.maybeCreate('outpostUpload')
      uploadSigning.storeFile = proj.file(System.getenv('OUTPOST_UPLOAD_KEYSTORE_FILE'))
      uploadSigning.storePassword = System.getenv('OUTPOST_UPLOAD_STORE_PASSWORD')
      uploadSigning.keyAlias = System.getenv('OUTPOST_UPLOAD_KEY_ALIAS')
      uploadSigning.keyPassword = System.getenv('OUTPOST_UPLOAD_KEY_PASSWORD')
      androidExt.buildTypes.getByName('release').signingConfig = uploadSigning
    }
  }
}
EOF
)

(
  cd "$MOBILE_DIR/android"
  OUTPOST_UPLOAD_KEYSTORE_FILE="$UPLOAD_KEYSTORE_PATH" \
  OUTPOST_UPLOAD_STORE_PASSWORD="$ANDROID_UPLOAD_STORE_PASSWORD" \
  OUTPOST_UPLOAD_KEY_ALIAS="$ANDROID_UPLOAD_KEY_ALIAS" \
  OUTPOST_UPLOAD_KEY_PASSWORD="$ANDROID_UPLOAD_KEY_PASSWORD" \
  ./gradlew --no-daemon --init-script "$SIGNING_INIT_GRADLE" :app:bundleRelease
)

AAB_PATH="$MOBILE_DIR/android/app/build/outputs/bundle/release/app-release.aab"
if [[ ! -s "$AAB_PATH" ]]; then
  printf 'release-android.sh: expected signed .aab not found at %s\n' "$AAB_PATH" >&2
  exit 1
fi

if command -v keytool >/dev/null 2>&1; then
  CERT_OUT="$(keytool -printcert -jarfile "$AAB_PATH" 2>&1)" || {
    printf 'release-android.sh: failed to inspect signing certificate on %s\n%s\n' "$AAB_PATH" "$CERT_OUT" >&2
    exit 1
  }
  if grep -q "CN=Android Debug" <<<"$CERT_OUT"; then
    echo "release-android.sh: refusing release .aab signed with the Android Debug certificate." >&2
    exit 1
  fi
fi

MERGED_MANIFESTS=()
if [[ -d "$MOBILE_DIR/android/app/build/intermediates/merged_manifests" ]]; then
  while IFS= read -r manifest_path; do
    [[ -n "$manifest_path" ]] && MERGED_MANIFESTS+=("$manifest_path")
  done < <(
    find "$MOBILE_DIR/android/app/build/intermediates/merged_manifests" \
      -type f -name 'AndroidManifest.xml' -path '*/release/*' | sort
  )
fi
if ((${#MERGED_MANIFESTS[@]} != 1)); then
  printf 'release-android.sh: expected exactly 1 merged release AndroidManifest.xml under %s/android/app/build/intermediates/merged_manifests, found %d\n' \
    "$MOBILE_DIR" "${#MERGED_MANIFESTS[@]}" >&2
  exit 1
fi
OUTPOST_REQUIRE_GOOGLE_SERVICES="$OUTPOST_REQUIRE_GOOGLE_SERVICES" \
node "$MOBILE_DIR/scripts/check-prebuilt-manifest.mjs" \
  --platform android \
  --variant "$APP_VARIANT" \
  --merged-manifest "${MERGED_MANIFESTS[0]}"

if [[ -n "${OUTPOST_ANDROID_ARTIFACT_DIR:-}" ]]; then
  mkdir -p "$OUTPOST_ANDROID_ARTIFACT_DIR"
  cp "$AAB_PATH" "$OUTPOST_ANDROID_ARTIFACT_DIR/outpost-${APP_VERSION}-${BUILD_NUMBER}.aab"
fi

if ((DRY_RUN == 1)); then
  printf 'release-android.sh: dry-run succeeded (signed release .aab built at %s; Google Play upload skipped).\n' "$AAB_PATH"
  exit 0
fi

# Upload strictly to Google Play Internal Testing (`tracks/internal`) via Android Publisher v3 API.
node --input-type=module - "$SERVICE_ACCOUNT_PATH" "$APP_PACKAGE_ID" "$AAB_PATH" "$GOOGLE_PLAY_TRACK" "$GOOGLE_PLAY_RELEASE_STATUS" "$APP_VERSION" "$BUILD_NUMBER" <<'EOF'
import crypto from 'node:crypto';
import fs from 'node:fs';

const [
  serviceAccountPath,
  packageName,
  aabPath,
  track,
  releaseStatus,
  appVersion,
  expectedVersionCode,
] = process.argv.slice(2);

if (track !== 'internal') {
  throw new Error(`Refusing non-internal Google Play track "${track}"`);
}

const sa = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
if (!sa.client_email || !sa.private_key) {
  throw new Error('Google Play service account JSON is missing client_email or private_key');
}

const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
const nowSec = Math.floor(Date.now() / 1000);
const b64url = (input) => Buffer.from(input).toString('base64url');
const jwtHeader = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
const jwtClaim = b64url(
  JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  }),
);
const signingInput = `${jwtHeader}.${jwtClaim}`;
const signer = crypto.createSign('RSA-SHA256');
signer.update(signingInput);
const signature = signer.sign(sa.private_key, 'base64url');
const assertion = `${signingInput}.${signature}`;

const tokenRes = await fetch(tokenUri, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  }),
});
if (!tokenRes.ok) {
  throw new Error(`Google OAuth token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`);
}
const { access_token: accessToken } = await tokenRes.json();
if (!accessToken) {
  throw new Error('Google OAuth token response did not include access_token');
}

const apiBase = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
const uploadBase = `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
const authHeaders = { Authorization: `Bearer ${accessToken}` };

const editRes = await fetch(`${apiBase}/edits`, {
  method: 'POST',
  headers: { ...authHeaders, 'Content-Type': 'application/json' },
  body: '{}',
});
if (!editRes.ok) {
  throw new Error(`Failed to create Play edit (${editRes.status}): ${await editRes.text()}`);
}
const { id: editId } = await editRes.json();

const aabBytes = fs.readFileSync(aabPath);
const bundleRes = await fetch(`${uploadBase}/edits/${encodeURIComponent(editId)}/bundles?uploadType=media`, {
  method: 'POST',
  headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
  body: aabBytes,
});
if (!bundleRes.ok) {
  throw new Error(`Failed to upload .aab bundle (${bundleRes.status}): ${await bundleRes.text()}`);
}
const bundleData = await bundleRes.json();
const uploadedVersionCode = String(bundleData.versionCode);
if (uploadedVersionCode !== expectedVersionCode) {
  throw new Error(
    `Uploaded bundle versionCode (${uploadedVersionCode}) !== expected (${expectedVersionCode})`,
  );
}

const trackRes = await fetch(
  `${apiBase}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(track)}`,
  {
    method: 'PUT',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      track,
      releases: [
        {
          name: `${appVersion} (${uploadedVersionCode})`,
          versionCodes: [uploadedVersionCode],
          status: releaseStatus,
        },
      ],
    }),
  },
);
if (!trackRes.ok) {
  throw new Error(`Failed to update Play "${track}" track (${trackRes.status}): ${await trackRes.text()}`);
}

const commitRes = await fetch(`${apiBase}/edits/${encodeURIComponent(editId)}:commit`, {
  method: 'POST',
  headers: authHeaders,
});
if (!commitRes.ok) {
  throw new Error(`Failed to commit Play edit (${commitRes.status}): ${await commitRes.text()}`);
}

console.log(
  `release-android.sh: uploaded ${packageName} ${appVersion} (${uploadedVersionCode}) to Google Play ${track} track (status=${releaseStatus}).`,
);
EOF
