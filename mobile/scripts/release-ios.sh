#!/usr/bin/env bash
# Self-contained iOS & iPadOS internal release script for Outpost (zero Expo EAS).
#
# Runs identically on a local macOS workstation and on GitHub Actions macos-15:
#   1. Resolves identity from mobile/identity.manifest.json and monotonic build
#      number via mobile/scripts/compute-build-number.mjs.
#   2. Runs `expo prebuild --platform ios --clean --no-install` (unless skipped),
#      applies MARKETING_VERSION / CFBundleVersion, and validates the generated
#      Info.plist + entitlements with mobile/scripts/check-prebuilt-manifest.mjs.
#   3. Imports the Apple Distribution .p12 into an ephemeral per-run macOS
#      Keychain (deleted unconditionally via `trap` on exit).
#   4. Runs `pod install`, `xcodebuild archive`, and `xcodebuild -exportArchive`
#      with `-allowProvisioningUpdates` and App Store Connect API `.p8` auth,
#      signing the main app and every enabled extension target in
#      mobile/identity.manifest.json.
#   5. Uploads strictly to TestFlight Internal (or exports a local signed .ipa
#      in `--dry-run` / `--skip-upload` mode). Never creates GitHub Releases.
#
# Usage:
#   mobile/scripts/release-ios.sh [--dry-run | --skip-upload] [--preflight-only] [--skip-prebuild]
#
# Environment variables:
#   APP_VARIANT                               production (default) | development
#   OUTPOST_MOBILE_VERSION                    Marketing version (default: mobile/package.json version)
#   OUTPOST_MOBILE_BUILD_NUMBER               Monotonic build number override (default: computed)
#   OUTPOST_REQUIRE_TEAM_ID                   1 (default) | 0
#   OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING Optional override (1 | 0); unset reads mobile/identity.manifest.json
#   OUTPOST_ENABLE_IOS_MAIL_CLIENT            Optional override (1 | 0); unset reads mobile/identity.manifest.json
#   APPLE_TEAM_ID                             10-char Apple Team ID (optional if set in identity.manifest.json)
#   APPLE_DIST_CERT_P12_PATH                  Path to Apple Distribution .p12 (or set *_BASE64)
#   APPLE_DIST_CERT_P12_BASE64                Base64-encoded Apple Distribution .p12
#   APPLE_DIST_CERT_P12_PASSWORD              Password for the .p12 archive
#   APP_STORE_CONNECT_API_KEY_PATH            Path to App Store Connect API .p8 key (or set *_BASE64)
#   APP_STORE_CONNECT_API_KEY_BASE64          Base64-encoded App Store Connect API .p8 key
#   APP_STORE_CONNECT_API_KEY_ID              App Store Connect API Key ID
#   APP_STORE_CONNECT_API_ISSUER_ID           App Store Connect API Issuer ID
#   OUTPOST_IOS_ARTIFACT_DIR                  Optional directory to save exported .ipa in --dry-run mode
set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
PREFLIGHT_ONLY=0
SKIP_PREBUILD=0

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
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'release-ios.sh: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$DRY_RUN" != "0" && "$DRY_RUN" != "1" ]]; then
  printf 'release-ios.sh: DRY_RUN must be 0 or 1, got "%s"\n' "$DRY_RUN" >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "release-ios.sh requires macOS (Darwin)." >&2
  exit 1
fi

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    printf 'release-ios.sh: required command not found: %s\n' "$1" >&2
    exit 1
  }
}

require_cmd node
require_cmd npx
require_cmd /usr/libexec/PlistBuddy

if ((PREFLIGHT_ONLY == 0)); then
  require_cmd security
  require_cmd xcodebuild
  require_cmd pod
  require_cmd openssl
fi

APP_VARIANT="${APP_VARIANT:-production}"
OUTPOST_REQUIRE_TEAM_ID="${OUTPOST_REQUIRE_TEAM_ID:-1}"

if [[ -n "${OUTPOST_MOBILE_VERSION:-}" ]]; then
  APP_VERSION="$OUTPOST_MOBILE_VERSION"
else
  APP_VERSION="$(node -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version);' "$MOBILE_DIR/package.json")"
fi

if [[ ! "$APP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  printf 'release-ios.sh: invalid OUTPOST_MOBILE_VERSION "%s"\n' "$APP_VERSION" >&2
  exit 1
fi

# Apple CFBundleShortVersionString / MARKETING_VERSION must be 1..3 dot-separated
# integers (prerelease suffixes such as -rc.1 are rejected with ITMS-90060).
IOS_MARKETING_VERSION="${APP_VERSION%%-*}"
if [[ ! "$IOS_MARKETING_VERSION" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
  printf 'release-ios.sh: invalid iOS marketing version "%s" derived from "%s"\n' "$IOS_MARKETING_VERSION" "$APP_VERSION" >&2
  exit 1
fi

BUILD_NUMBER="$(node "$MOBILE_DIR/scripts/compute-build-number.mjs")"

IDENTITY_JSON="$(
  APP_VARIANT="$APP_VARIANT" \
  APPLE_TEAM_ID="${APPLE_TEAM_ID:-}" \
  node -e '
    const { IOS_EXTENSION_KEYS, loadIdentityManifest, resolveIdentity, resolveVariantName } = require(process.argv[1]);
    const manifest = loadIdentityManifest();
    const variant = resolveVariantName(process.env.APP_VARIANT);
    const identity = resolveIdentity(manifest, variant, process.env);
    const enabledExtensions = IOS_EXTENSION_KEYS
      .map((key) => identity.ios.targets[key])
      .filter((target) => target && target.enabled && !target.testOnly)
      .map((target) => target.name);
    process.stdout.write(JSON.stringify({
      projectName: identity.displayName.replace(/\s+/g, ""),
      bundleIdentifier: identity.ios.bundleIdentifier,
      enabledExtensions,
      teamId: identity.iosTeamId || "",
      iosNotificationFiltering: identity.entitlements.iosNotificationFiltering,
      iosMailClient: identity.entitlements.iosMailClient,
    }));
  ' "$MOBILE_DIR/plugins/index.js"
)"

PROJECT_NAME="$(node -e 'console.log(JSON.parse(process.argv[1]).projectName)' "$IDENTITY_JSON")"
APP_BUNDLE_ID="$(node -e 'console.log(JSON.parse(process.argv[1]).bundleIdentifier)' "$IDENTITY_JSON")"
TEAM_ID="$(node -e 'console.log(JSON.parse(process.argv[1]).teamId)' "$IDENTITY_JSON")"
EFFECTIVE_NOTIFICATION_FILTERING="$(node -e 'console.log(JSON.parse(process.argv[1]).iosNotificationFiltering)' "$IDENTITY_JSON")"
EFFECTIVE_MAIL_CLIENT="$(node -e 'console.log(JSON.parse(process.argv[1]).iosMailClient)' "$IDENTITY_JSON")"
ENABLED_EXTENSIONS=()
while IFS= read -r ext_name; do
  [[ -n "$ext_name" ]] && ENABLED_EXTENSIONS+=("$ext_name")
done < <(node -e 'for (const name of JSON.parse(process.argv[1]).enabledExtensions) console.log(name);' "$IDENTITY_JSON")

if [[ "$OUTPOST_REQUIRE_TEAM_ID" == "1" && -z "$TEAM_ID" ]]; then
  echo "release-ios.sh: Apple Team ID is required (set publisher.iosTeamId in mobile/identity.manifest.json or APPLE_TEAM_ID)." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"
KEYCHAIN_PATH="$WORK_DIR/outpost-release.keychain-db"
KEYCHAIN_CREATED=0
PREV_KEYCHAINS=()

cleanup() {
  local exit_code=$?
  if ((KEYCHAIN_CREATED == 1)); then
    if ((${#PREV_KEYCHAINS[@]} > 0)); then
      security list-keychains -d user -s "${PREV_KEYCHAINS[@]}" 2>/dev/null || true
    fi
    security delete-keychain "$KEYCHAIN_PATH" 2>/dev/null || true
  fi
  rm -rf -- "$WORK_DIR"
  exit "$exit_code"
}
trap cleanup EXIT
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

printf 'Outpost iOS release: variant=%s bundle=%s version=%s marketing_version=%s build=%s team=%s notification_filtering=%s mail_client=%s extensions=%s dry_run=%s preflight_only=%s\n' \
  "$APP_VARIANT" "$APP_BUNDLE_ID" "$APP_VERSION" "$IOS_MARKETING_VERSION" "$BUILD_NUMBER" "${TEAM_ID:-<unset>}" "$EFFECTIVE_NOTIFICATION_FILTERING" "$EFFECTIVE_MAIL_CLIENT" "${ENABLED_EXTENSIONS[*]:-<none>}" "$DRY_RUN" "$PREFLIGHT_ONLY"

if ((SKIP_PREBUILD == 0)); then
  (
    cd "$MOBILE_DIR"
    APP_VARIANT="$APP_VARIANT" \
    APPLE_TEAM_ID="$TEAM_ID" \
    npx expo prebuild --platform ios --clean --no-install
  )
fi

MAIN_INFO_PLIST="$MOBILE_DIR/ios/$PROJECT_NAME/Info.plist"
if [[ ! -f "$MAIN_INFO_PLIST" ]]; then
  printf 'release-ios.sh: expected prebuilt Info.plist not found at %s\n' "$MAIN_INFO_PLIST" >&2
  exit 1
fi

/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $IOS_MARKETING_VERSION" "$MAIN_INFO_PLIST" 2>/dev/null \
  || /usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string $IOS_MARKETING_VERSION" "$MAIN_INFO_PLIST"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$MAIN_INFO_PLIST" 2>/dev/null \
  || /usr/libexec/PlistBuddy -c "Add :CFBundleVersion string $BUILD_NUMBER" "$MAIN_INFO_PLIST"

APPLE_TEAM_ID="$TEAM_ID" \
OUTPOST_REQUIRE_TEAM_ID="$OUTPOST_REQUIRE_TEAM_ID" \
node "$MOBILE_DIR/scripts/check-prebuilt-manifest.mjs" --platform ios --variant "$APP_VARIANT"

if ((PREFLIGHT_ONLY == 1)); then
  echo "release-ios.sh: preflight checks passed (--preflight-only)."
  exit 0
fi

# Validate signing credentials before creating the ephemeral Keychain.
if [[ -n "${APPLE_DIST_CERT_P12_PATH:-}" ]]; then
  [[ -f "$APPLE_DIST_CERT_P12_PATH" ]] || {
    printf 'release-ios.sh: APPLE_DIST_CERT_P12_PATH not found: %s\n' "$APPLE_DIST_CERT_P12_PATH" >&2
    exit 1
  }
  P12_PATH="$APPLE_DIST_CERT_P12_PATH"
elif [[ -n "${APPLE_DIST_CERT_P12_BASE64:-}" ]]; then
  P12_PATH="$WORK_DIR/apple-distribution.p12"
  decode_base64_to_file APPLE_DIST_CERT_P12_BASE64 "$P12_PATH"
else
  echo "release-ios.sh: set APPLE_DIST_CERT_P12_PATH or APPLE_DIST_CERT_P12_BASE64." >&2
  exit 1
fi

if [[ -z "${APPLE_DIST_CERT_P12_PASSWORD:-}" ]]; then
  echo "release-ios.sh: APPLE_DIST_CERT_P12_PASSWORD is required." >&2
  exit 1
fi

if [[ -n "${APP_STORE_CONNECT_API_KEY_PATH:-}" ]]; then
  [[ -f "$APP_STORE_CONNECT_API_KEY_PATH" ]] || {
    printf 'release-ios.sh: APP_STORE_CONNECT_API_KEY_PATH not found: %s\n' "$APP_STORE_CONNECT_API_KEY_PATH" >&2
    exit 1
  }
  ASC_KEY_PATH="$APP_STORE_CONNECT_API_KEY_PATH"
elif [[ -n "${APP_STORE_CONNECT_API_KEY_BASE64:-}" ]]; then
  ASC_KEY_PATH="$WORK_DIR/AuthKey.p8"
  decode_base64_to_file APP_STORE_CONNECT_API_KEY_BASE64 "$ASC_KEY_PATH"
else
  echo "release-ios.sh: set APP_STORE_CONNECT_API_KEY_PATH or APP_STORE_CONNECT_API_KEY_BASE64." >&2
  exit 1
fi

if [[ -z "${APP_STORE_CONNECT_API_KEY_ID:-}" || -z "${APP_STORE_CONNECT_API_ISSUER_ID:-}" ]]; then
  echo "release-ios.sh: APP_STORE_CONNECT_API_KEY_ID and APP_STORE_CONNECT_API_ISSUER_ID are required." >&2
  exit 1
fi

# Capture existing user Keychain search list so cleanup restores it verbatim.
while IFS= read -r kc; do
  kc="${kc#"${kc%%[![:space:]]*}"}"
  kc="${kc%\"}"
  kc="${kc#\"}"
  if [[ -n "$kc" ]]; then
    PREV_KEYCHAINS+=("$kc")
  fi
done < <(security list-keychains -d user)

KEYCHAIN_PASSWORD="$(openssl rand -base64 32)"
security create-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN_PATH"
KEYCHAIN_CREATED=1
security set-keychain-settings -lut 21600 "$KEYCHAIN_PATH"
security unlock-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN_PATH"
security import "$P12_PATH" \
  -k "$KEYCHAIN_PATH" \
  -P "$APPLE_DIST_CERT_P12_PASSWORD" \
  -T /usr/bin/codesign \
  -T /usr/bin/security \
  -T /usr/bin/productbuild
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN_PATH" >/dev/null
security list-keychains -d user -s "$KEYCHAIN_PATH" "${PREV_KEYCHAINS[@]}"

VALID_IDENTITIES="$(security find-identity -v -p codesigning "$KEYCHAIN_PATH" 2>&1 || true)"
if ! grep -Eq '[1-9][0-9]* valid identities found' <<<"$VALID_IDENTITIES"; then
  printf 'release-ios.sh: imported .p12 produced no valid codesigning identity in ephemeral Keychain:\n%s\n' "$VALID_IDENTITIES" >&2
  exit 1
fi

(
  cd "$MOBILE_DIR/ios"
  pod install
)

ARCHIVE_PATH="$WORK_DIR/${PROJECT_NAME}.xcarchive"
EXPORT_PATH="$WORK_DIR/export"
EXPORT_OPTIONS_PLIST="$WORK_DIR/ExportOptions.plist"
mkdir -p "$EXPORT_PATH"

EXPORT_DESTINATION="upload"
if ((DRY_RUN == 1)); then
  EXPORT_DESTINATION="export"
fi

cat >"$EXPORT_OPTIONS_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>${EXPORT_DESTINATION}</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>uploadSymbols</key>
  <true/>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
</dict>
</plist>
EOF

ARCHIVE_EXTRA_ARGS=()
if [[ "$KEYCHAIN_PATH" != *[[:space:]]* ]]; then
  ARCHIVE_EXTRA_ARGS+=("OTHER_CODE_SIGN_FLAGS=--keychain $KEYCHAIN_PATH")
fi

xcodebuild archive \
  -workspace "$MOBILE_DIR/ios/${PROJECT_NAME}.xcworkspace" \
  -scheme "$PROJECT_NAME" \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$ARCHIVE_PATH" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$APP_STORE_CONNECT_API_KEY_ID" \
  -authenticationKeyIssuerID "$APP_STORE_CONNECT_API_ISSUER_ID" \
  CODE_SIGN_STYLE=Automatic \
  DEVELOPMENT_TEAM="$TEAM_ID" \
  MARKETING_VERSION="$IOS_MARKETING_VERSION" \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER" \
  "${ARCHIVE_EXTRA_ARGS[@]}"

if ((${#ENABLED_EXTENSIONS[@]} > 0)); then
  for ext_name in "${ENABLED_EXTENSIONS[@]}"; do
    EMBEDDED_EXT="$ARCHIVE_PATH/Products/Applications/${PROJECT_NAME}.app/PlugIns/${ext_name}.appex"
    if [[ ! -d "$EMBEDDED_EXT" ]]; then
      printf 'release-ios.sh: archive is missing embedded extension %s at %s\n' "$ext_name" "$EMBEDDED_EXT" >&2
      exit 1
    fi
    EXT_INFO_PLIST="$EMBEDDED_EXT/Info.plist"
    if [[ ! -f "$EXT_INFO_PLIST" ]]; then
      printf 'release-ios.sh: embedded extension %s is missing Info.plist at %s\n' "$ext_name" "$EXT_INFO_PLIST" >&2
      exit 1
    fi
    EXT_SHORT_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$EXT_INFO_PLIST" 2>/dev/null || true)"
    EXT_BUNDLE_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$EXT_INFO_PLIST" 2>/dev/null || true)"
    if [[ "$EXT_SHORT_VERSION" != "$IOS_MARKETING_VERSION" || "$EXT_BUNDLE_VERSION" != "$BUILD_NUMBER" ]]; then
      printf 'release-ios.sh: embedded extension %s version mismatch (got %s (%s), expected %s (%s))\n' \
        "$ext_name" "$EXT_SHORT_VERSION" "$EXT_BUNDLE_VERSION" "$IOS_MARKETING_VERSION" "$BUILD_NUMBER" >&2
      exit 1
    fi
  done
fi

xcodebuild -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportOptionsPlist "$EXPORT_OPTIONS_PLIST" \
  -exportPath "$EXPORT_PATH" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$APP_STORE_CONNECT_API_KEY_ID" \
  -authenticationKeyIssuerID "$APP_STORE_CONNECT_API_ISSUER_ID"

if [[ -n "${OUTPOST_IOS_ARTIFACT_DIR:-}" ]]; then
  mkdir -p "$OUTPOST_IOS_ARTIFACT_DIR"
  if ((DRY_RUN == 1)); then
    cp -R "$EXPORT_PATH"/. "$OUTPOST_IOS_ARTIFACT_DIR/"
  fi
fi

if ((DRY_RUN == 1)); then
  printf 'release-ios.sh: dry-run succeeded (signed archive + local .ipa export complete; TestFlight upload skipped).\n'
else
  printf 'release-ios.sh: uploaded %s %s (%s) to TestFlight Internal.\n' "$APP_BUNDLE_ID" "$IOS_MARKETING_VERSION" "$BUILD_NUMBER"
fi
