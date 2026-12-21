const fs = require('node:fs');
const path = require('node:path');

const {
  AndroidConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withProjectBuildGradle,
} = require('@expo/config-plugins');

const ANDROID_PUSH_SERVICE_NAME =
  'com.tumbleweedlabs.outpost.push.OutpostFirebaseMessagingService';
const ANDROID_FIREBASE_MESSAGING_ACTION = 'com.google.firebase.MESSAGING_EVENT';
const ANDROID_PUSH_SERVICE_PRIORITY = 0;

const ANDROID_GOOGLE_SERVICES_CLASSPATH = 'com.google.gms:google-services';
const ANDROID_GOOGLE_SERVICES_VERSION = '4.4.4';
const ANDROID_GOOGLE_SERVICES_PLUGIN = 'com.google.gms.google-services';
const ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH = 'app/google-services.json';

/**
 * Registers `OutpostFirebaseMessagingService` in AndroidManifest.xml at intent-filter
 * priority `0` so it strictly outranks `expo-notifications`'s `ExpoFirebaseMessagingService`
 * (`priority="-1"`), allowing Outpost's native Kotlin service to hydrate zero-content
 * notifications and process silent `dismiss` / `sweep` / `challenge` pushes directly.
 */
function applyAndroidPushMessagingServiceManifest(androidManifest) {
  const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  if (!Array.isArray(mainApplication.service)) {
    mainApplication.service = [];
  }

  const desiredService = {
    $: {
      'android:name': ANDROID_PUSH_SERVICE_NAME,
      'android:exported': 'false',
    },
    'intent-filter': [
      {
        $: {
          'android:priority': String(ANDROID_PUSH_SERVICE_PRIORITY),
        },
        action: [
          {
            $: {
              'android:name': ANDROID_FIREBASE_MESSAGING_ACTION,
            },
          },
        ],
      },
    ],
  };

  const existingIndex = mainApplication.service.findIndex(
    (entry) => entry?.$?.['android:name'] === ANDROID_PUSH_SERVICE_NAME,
  );
  if (existingIndex >= 0) {
    mainApplication.service[existingIndex] = desiredService;
  } else {
    mainApplication.service.push(desiredService);
  }

  return androidManifest;
}

/**
 * Resolves the optional `google-services.json` path for Android Firebase push builds.
 *
 * Resolution order:
 * 1. `env.OUTPOST_GOOGLE_SERVICES_FILE` (explicit override; throws if missing)
 * 2. `googleServicesFile` option (explicit override; throws if missing)
 * 3. `<projectRoot>/google-services.<variant>.json` if present
 * 4. `<projectRoot>/google-services.json` if present
 *
 * When absent:
 * - Returns `null` cleanly for local OSS dev builds without Firebase credentials.
 * - Throws when `OUTPOST_REQUIRE_GOOGLE_SERVICES=1` (or `requireGoogleServices: true`).
 */
function resolveGoogleServicesFilePath({
  projectRoot,
  variant,
  googleServicesFile,
  requireGoogleServices,
  env = process.env,
}) {
  const required =
    requireGoogleServices === true || env.OUTPOST_REQUIRE_GOOGLE_SERVICES === '1';

  const explicitEnv =
    typeof env.OUTPOST_GOOGLE_SERVICES_FILE === 'string' &&
    env.OUTPOST_GOOGLE_SERVICES_FILE.trim().length > 0
      ? env.OUTPOST_GOOGLE_SERVICES_FILE.trim()
      : null;

  const explicitPath = explicitEnv ?? (googleServicesFile ? String(googleServicesFile).trim() : null);
  if (explicitPath) {
    const resolved = path.resolve(projectRoot, explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(
        `Configured Android google-services.json not found at "${resolved}".`,
      );
    }
    return resolved;
  }

  const candidates = [];
  if (variant) {
    candidates.push(path.join(projectRoot, `google-services.${variant}.json`));
  }
  candidates.push(path.join(projectRoot, 'google-services.json'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  if (required) {
    throw new Error(
      `Android google-services.json is required when OUTPOST_REQUIRE_GOOGLE_SERVICES=1 (checked ${candidates.join(', ')}).`,
    );
  }

  return null;
}

/**
 * Validates that `google-services.json` parses cleanly and contains an Android
 * Firebase client entry matching `expectedApplicationId` (when provided).
 */
function validateGoogleServicesJson(rawJson, expectedApplicationId) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(
      `Invalid google-services.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.client)) {
    throw new Error('Invalid google-services.json: missing top-level "client" array.');
  }

  if (expectedApplicationId) {
    const matchesPackage = parsed.client.some(
      (entry) => entry?.client_info?.android_client_info?.package_name === expectedApplicationId,
    );
    if (!matchesPackage) {
      throw new Error(
        `google-services.json does not contain a Firebase Android client matching package "${expectedApplicationId}".`,
      );
    }
  }

  return parsed;
}

function applyGoogleServicesProjectGradle(contents) {
  if (contents.includes(ANDROID_GOOGLE_SERVICES_CLASSPATH)) {
    return contents;
  }
  return contents.replace(
    /dependencies\s*\{/,
    `dependencies {\n        classpath('${ANDROID_GOOGLE_SERVICES_CLASSPATH}:${ANDROID_GOOGLE_SERVICES_VERSION}')`,
  );
}

function applyGoogleServicesAppGradle(contents) {
  const pattern = new RegExp(`apply\\s+plugin:\\s*['"]${ANDROID_GOOGLE_SERVICES_PLUGIN}['"]`);
  if (pattern.test(contents)) {
    return contents;
  }
  const trimmed = contents.trimEnd();
  return `${trimmed}\napply plugin: '${ANDROID_GOOGLE_SERVICES_PLUGIN}'\n`;
}

function withAndroidPush(config, options = {}) {
  const {
    variant,
    applicationId,
    googleServicesFile,
    requireGoogleServices,
    env = process.env,
  } = options;

  let nextConfig = withAndroidManifest(config, (modConfig) => {
    modConfig.modResults = applyAndroidPushMessagingServiceManifest(modConfig.modResults);
    return modConfig;
  });

  nextConfig = withProjectBuildGradle(nextConfig, (modConfig) => {
    const resolved = resolveGoogleServicesFilePath({
      projectRoot: modConfig.modRequest.projectRoot,
      variant,
      googleServicesFile,
      requireGoogleServices,
      env,
    });
    if (resolved) {
      if (modConfig.modResults.language !== 'groovy') {
        throw new Error(
          `withAndroidPush requires Groovy project build.gradle to register ${ANDROID_GOOGLE_SERVICES_CLASSPATH} (got "${modConfig.modResults.language}").`,
        );
      }
      modConfig.modResults.contents = applyGoogleServicesProjectGradle(
        modConfig.modResults.contents,
      );
    }
    return modConfig;
  });

  nextConfig = withAppBuildGradle(nextConfig, (modConfig) => {
    const resolved = resolveGoogleServicesFilePath({
      projectRoot: modConfig.modRequest.projectRoot,
      variant,
      googleServicesFile,
      requireGoogleServices,
      env,
    });
    if (resolved) {
      if (modConfig.modResults.language !== 'groovy') {
        throw new Error(
          `withAndroidPush requires Groovy app build.gradle to apply ${ANDROID_GOOGLE_SERVICES_PLUGIN} (got "${modConfig.modResults.language}").`,
        );
      }
      modConfig.modResults.contents = applyGoogleServicesAppGradle(modConfig.modResults.contents);
    }
    return modConfig;
  });

  nextConfig = withDangerousMod(nextConfig, [
    'android',
    async (modConfig) => {
      const resolved = resolveGoogleServicesFilePath({
        projectRoot: modConfig.modRequest.projectRoot,
        variant,
        googleServicesFile,
        requireGoogleServices,
        env,
      });
      const destination = path.join(
        modConfig.modRequest.platformProjectRoot,
        ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH,
      );
      if (!resolved) {
        return modConfig;
      }

      const raw = fs.readFileSync(resolved, 'utf8');
      validateGoogleServicesJson(raw, applicationId);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(resolved, destination);
      return modConfig;
    },
  ]);

  return nextConfig;
}

module.exports = {
  ANDROID_FIREBASE_MESSAGING_ACTION,
  ANDROID_GOOGLE_SERVICES_CLASSPATH,
  ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH,
  ANDROID_GOOGLE_SERVICES_PLUGIN,
  ANDROID_GOOGLE_SERVICES_VERSION,
  ANDROID_PUSH_SERVICE_NAME,
  ANDROID_PUSH_SERVICE_PRIORITY,
  applyAndroidPushMessagingServiceManifest,
  applyGoogleServicesAppGradle,
  applyGoogleServicesProjectGradle,
  resolveGoogleServicesFilePath,
  validateGoogleServicesJson,
  withAndroidPush,
};
