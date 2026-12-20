const { AndroidConfig, withAndroidManifest, withInfoPlist } = require('@expo/config-plugins');

/**
 * Matches expo-background-task's native BGTaskScheduler worker identifier
 * (`BackgroundTaskConstants.BackgroundWorkerIdentifier` in ExpoBackgroundTask).
 */
const IOS_BACKGROUND_MAIL_TASK_IDENTIFIER = 'com.expo.modules.backgroundtask.processing';

/**
 * Wave 1 declares only `processing` for the 24-hour background queued-mail flush.
 * Remote push (`remote-notification`) arrives in Wave 2.
 */
const IOS_ALLOWED_BACKGROUND_MODES = ['processing'];

const IOS_CAMERA_USAGE_DESCRIPTION =
  'Outpost uses the camera to scan Mobile Pairing QR codes and capture photos for emails and contacts.';

const IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION =
  'Outpost accesses your photo library to attach inline photos to emails and set contact photos.';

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
];

function mergeUniqueStrings(existing, required) {
  const list = Array.isArray(existing) ? existing.filter((v) => typeof v === 'string') : [];
  if (!list.includes(required)) {
    return [...list, required];
  }
  return list;
}

function applyIosBackgroundAndPermissionInfoPlist(infoPlist) {
  const nextInfoPlist = {
    ...infoPlist,
    UIBackgroundModes: mergeUniqueStrings(infoPlist.UIBackgroundModes, 'processing'),
    BGTaskSchedulerPermittedIdentifiers: mergeUniqueStrings(
      infoPlist.BGTaskSchedulerPermittedIdentifiers,
      IOS_BACKGROUND_MAIL_TASK_IDENTIFIER,
    ),
    NSCameraUsageDescription: IOS_CAMERA_USAGE_DESCRIPTION,
    NSPhotoLibraryUsageDescription: IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION,
  };

  delete nextInfoPlist.NSMicrophoneUsageDescription;

  return nextInfoPlist;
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
  manifestWithTools.manifest['uses-permission'] = keptUses;
  manifestWithTools.manifest['uses-permission-sdk-23'] = keptUsesSdk23;

  // Ensure Android 11+ <queries> declares ACTION_DIAL (tel:) and SENDTO (sms:/smsto:/mailto:).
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
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_BACKGROUND_MAIL_TASK_IDENTIFIER,
  IOS_CAMERA_USAGE_DESCRIPTION,
  IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION,
  applyAndroidPermissionHygieneManifest,
  applyIosBackgroundAndPermissionInfoPlist,
  withOutpostPermissions,
};
