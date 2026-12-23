const { AndroidConfig, withAndroidManifest, withInfoPlist } = require('@expo/config-plugins');

/**
 * Native iOS BGTaskScheduler identifiers owned by `outpost-background-refresh`:
 * - `IOS_BACKGROUND_APP_REFRESH_TASK_IDENTIFIER`: short (~30s) daytime battery
 *   `BGAppRefreshTask` bursts keeping folder lists, counts, and newest mail fresh.
 * - `IOS_BACKGROUND_PROCESSING_TASK_IDENTIFIER`: heavier overnight/charging
 *   `BGProcessingTask` backfill and queued-mail / Pending Changes flush.
 */
const IOS_BACKGROUND_APP_REFRESH_TASK_IDENTIFIER =
  'com.tumbleweedlabs.outpost.background.refresh';
const IOS_BACKGROUND_PROCESSING_TASK_IDENTIFIER =
  'com.tumbleweedlabs.outpost.background.processing';
const IOS_BACKGROUND_TASK_IDENTIFIERS = [
  IOS_BACKGROUND_APP_REFRESH_TASK_IDENTIFIER,
  IOS_BACKGROUND_PROCESSING_TASK_IDENTIFIER,
];
const LEGACY_EXPO_BACKGROUND_TASK_IDENTIFIER = 'com.expo.modules.backgroundtask.processing';

/**
 * `processing` runs heavier overnight/charging `BGProcessingTask` backfill and
 * queued-mail flush.
 * `fetch` runs short (~30s) daytime battery `BGAppRefreshTask` refreshes so
 * Outpost stays fresh during the day on iPhone and iPad (Spec #1276 / #1318).
 * `audio` keeps Drive audio playing on the lock screen (expo-audio, Wave 3).
 * `remote-notification` handles silent APNs push challenges, cross-device
 * notification sweeps, and new-mail background cache wakes (Wave 4 / Spec #1276).
 * Background `tus` uploads and `Available Offline` downloads use background
 * URLSessions, which need no UIBackgroundModes entry.
 */
const IOS_ALLOWED_BACKGROUND_MODES = ['processing', 'fetch', 'audio', 'remote-notification'];

const IOS_CAMERA_USAGE_DESCRIPTION =
  'Outpost uses the camera to scan Mobile Pairing QR codes and capture photos for emails and contacts.';

const IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION =
  'Outpost accesses your photo library to attach inline photos to emails and set contact photos.';

/**
 * Asked only when the user records a video to upload to Drive. Android keeps
 * RECORD_AUDIO blocked: its system camera app records sound on its own.
 */
const IOS_MICROPHONE_USAGE_DESCRIPTION =
  'Outpost uses the microphone only to record sound when you capture a video to upload to Drive.';

/**
 * Shown on iOS when the user enables optional App Lock or unlocks Outpost with Face ID.
 */
const IOS_FACE_ID_USAGE_DESCRIPTION =
  'Outpost uses Face ID to unlock the app when you enable App Lock.';

/**
 * Event location → Maps chooser probes these with `canOpenURL` (Apple Maps
 * `maps://` is always available and needs no declaration).
 */
const IOS_MAPS_QUERY_SCHEMES = ['comgooglemaps', 'waze'];

/**
 * Permissions Wave 3 needs on Android:
 * - RUN_USER_INITIATED_JOBS: Android 14+ User-Initiated Data Transfer jobs for
 *   `tus` uploads and `Available Offline` downloads (outpost-tus).
 * - FOREGROUND_SERVICE + FOREGROUND_SERVICE_DATA_SYNC: the WorkManager
 *   foreground-service fallback for those transfers below Android 14.
 * - FOREGROUND_SERVICE_MEDIA_PLAYBACK: expo-audio lock-screen playback.
 * - ACCESS_NETWORK_STATE: JobScheduler network constraints (required on API 34+).
 */
const ANDROID_REQUIRED_PERMISSIONS = [
  'android.permission.RUN_USER_INITIATED_JOBS',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.ACCESS_NETWORK_STATE',
];

/**
 * Restricted Android permissions that must never be requested by Outpost or
 * inherited from third-party library manifests during Gradle manifest merge.
 * Outpost uses Android Photo Picker, Storage Access Framework, Outpost Contacts,
 * and ACTION_DIAL (`tel:`) / `mailto:` / `sms:` intents instead.
 */
const ANDROID_BLOCKED_PERMISSIONS = [
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.WRITE_EXTERNAL_STORAGE',
  'android.permission.MANAGE_EXTERNAL_STORAGE',
  'android.permission.READ_MEDIA_IMAGES',
  'android.permission.READ_MEDIA_VIDEO',
  'android.permission.READ_MEDIA_AUDIO',
  'android.permission.RECORD_AUDIO',
  'android.permission.CALL_PHONE',
  'android.permission.READ_CONTACTS',
  'android.permission.WRITE_CONTACTS',
  'android.permission.READ_SMS',
  'android.permission.SEND_SMS',
  'android.permission.READ_CALL_LOG',
  'android.permission.REQUEST_INSTALL_PACKAGES',
];

/**
 * Android 11+ (API 30+) <queries> intents for Contacts quick actions and mail
 * links without declaring CALL_PHONE, SEND_SMS, or QUERY_ALL_PACKAGES.
 */
const ANDROID_LINK_INTENT_QUERIES = [
  { action: 'android.intent.action.DIAL', scheme: 'tel' },
  { action: 'android.intent.action.SENDTO', scheme: 'smsto' },
  { action: 'android.intent.action.SENDTO', scheme: 'sms' },
  { action: 'android.intent.action.SENDTO', scheme: 'mailto' },
  // Event location → installed Maps apps (`geo:0,0?q=...`).
  { action: 'android.intent.action.VIEW', scheme: 'geo' },
];

function mergeUniqueStrings(existing, required) {
  const list = Array.isArray(existing) ? existing.filter((v) => typeof v === 'string') : [];
  if (!list.includes(required)) {
    return [...list, required];
  }
  return list;
}

function applyIosBackgroundAndPermissionInfoPlist(infoPlist) {
  // Strip any undeclared UIBackgroundModes added by third-party Expo plugins
  // and keep strictly the modes Outpost declares and justifies for App Review.
  const allowedModes = new Set(IOS_ALLOWED_BACKGROUND_MODES);
  let backgroundModes = Array.isArray(infoPlist.UIBackgroundModes)
    ? infoPlist.UIBackgroundModes.filter((mode) => typeof mode === 'string' && allowedModes.has(mode))
    : [];
  for (const mode of IOS_ALLOWED_BACKGROUND_MODES) {
    backgroundModes = mergeUniqueStrings(backgroundModes, mode);
  }
  let bgTaskIdentifiers = Array.isArray(infoPlist.BGTaskSchedulerPermittedIdentifiers)
    ? infoPlist.BGTaskSchedulerPermittedIdentifiers.filter(
        (id) => typeof id === 'string' && id !== LEGACY_EXPO_BACKGROUND_TASK_IDENTIFIER,
      )
    : [];
  for (const identifier of IOS_BACKGROUND_TASK_IDENTIFIERS) {
    bgTaskIdentifiers = mergeUniqueStrings(bgTaskIdentifiers, identifier);
  }
  let querySchemes = infoPlist.LSApplicationQueriesSchemes;
  for (const scheme of IOS_MAPS_QUERY_SCHEMES) {
    querySchemes = mergeUniqueStrings(querySchemes, scheme);
  }
  return {
    ...infoPlist,
    UIBackgroundModes: backgroundModes,
    BGTaskSchedulerPermittedIdentifiers: bgTaskIdentifiers,
    LSApplicationQueriesSchemes: querySchemes,
    NSCameraUsageDescription: IOS_CAMERA_USAGE_DESCRIPTION,
    NSPhotoLibraryUsageDescription: IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION,
    NSMicrophoneUsageDescription: IOS_MICROPHONE_USAGE_DESCRIPTION,
    NSFaceIDUsageDescription: IOS_FACE_ID_USAGE_DESCRIPTION,
  };
}

function ensureIntentQuery(intents, { action, scheme }) {
  const exists = intents.some(
    (intent) =>
      Array.isArray(intent.action) &&
      intent.action.some((a) => a?.$?.['android:name'] === action) &&
      Array.isArray(intent.data) &&
      intent.data.some((d) => d?.$?.['android:scheme'] === scheme),
  );
  if (!exists) {
    intents.push({
      action: [{ $: { 'android:name': action } }],
      data: [{ $: { 'android:scheme': scheme } }],
    });
  }
}

function applyAndroidPermissionHygieneManifest(androidManifest) {
  const manifestWithTools = AndroidConfig.Manifest.ensureToolsAvailable(androidManifest);
  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);

  // Strip any active or duplicate blocked entries from uses-permission and uses-permission-sdk-23.
  const existingUses = Array.isArray(manifestWithTools.manifest['uses-permission'])
    ? manifestWithTools.manifest['uses-permission']
    : [];
  const keptUses = existingUses.filter((entry) => {
    const name = entry?.$?.['android:name'];
    return !name || !blockedSet.has(name);
  });

  const keptUsesSdk23 = (
    Array.isArray(manifestWithTools.manifest['uses-permission-sdk-23'])
      ? manifestWithTools.manifest['uses-permission-sdk-23']
      : []
  ).filter((entry) => {
    const name = entry?.$?.['android:name'];
    return !name || !blockedSet.has(name);
  });

  for (const permission of ANDROID_BLOCKED_PERMISSIONS) {
    keptUses.push({
      $: {
        'android:name': permission,
        'tools:node': 'remove',
      },
    });
    keptUsesSdk23.push({
      $: {
        'android:name': permission,
        'tools:node': 'remove',
      },
    });
  }
  for (const permission of ANDROID_REQUIRED_PERMISSIONS) {
    const alreadyActive = keptUses.some(
      (entry) =>
        entry?.$?.['android:name'] === permission && entry?.$?.['tools:node'] !== 'remove',
    );
    if (!alreadyActive) {
      keptUses.push({ $: { 'android:name': permission } });
    }
  }
  manifestWithTools.manifest['uses-permission'] = keptUses;
  manifestWithTools.manifest['uses-permission-sdk-23'] = keptUsesSdk23;

  // Ensure Android 11+ <queries> declares ACTION_DIAL (tel:), SENDTO (sms:/smsto:/mailto:),
  // and VIEW (geo:) for the Maps chooser.
  if (!Array.isArray(manifestWithTools.manifest.queries) || manifestWithTools.manifest.queries.length === 0) {
    manifestWithTools.manifest.queries = [{ intent: [] }];
  }
  if (!Array.isArray(manifestWithTools.manifest.queries[0].intent)) {
    manifestWithTools.manifest.queries[0].intent = [];
  }
  const intents = manifestWithTools.manifest.queries[0].intent;
  for (const query of ANDROID_LINK_INTENT_QUERIES) {
    ensureIntentQuery(intents, query);
  }

  return manifestWithTools;
}

function withOutpostPermissions(config) {
  let nextConfig = withInfoPlist(config, (modConfig) => {
    modConfig.modResults = applyIosBackgroundAndPermissionInfoPlist(modConfig.modResults);
    return modConfig;
  });

  nextConfig = withAndroidManifest(nextConfig, (modConfig) => {
    modConfig.modResults = applyAndroidPermissionHygieneManifest(modConfig.modResults);
    return modConfig;
  });

  return nextConfig;
}

module.exports = {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_LINK_INTENT_QUERIES,
  ANDROID_REQUIRED_PERMISSIONS,
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_BACKGROUND_APP_REFRESH_TASK_IDENTIFIER,
  IOS_BACKGROUND_PROCESSING_TASK_IDENTIFIER,
  IOS_BACKGROUND_TASK_IDENTIFIERS,
  IOS_CAMERA_USAGE_DESCRIPTION,
  IOS_FACE_ID_USAGE_DESCRIPTION,
  IOS_MAPS_QUERY_SCHEMES,
  IOS_MICROPHONE_USAGE_DESCRIPTION,
  IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION,
  applyAndroidPermissionHygieneManifest,
  applyIosBackgroundAndPermissionInfoPlist,
  withOutpostPermissions,
};
