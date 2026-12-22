import type { ConfigContext, ExpoConfig } from 'expo/config';

import {
  ANDROID_BLOCKED_PERMISSIONS,
  IOS_CAMERA_USAGE_DESCRIPTION,
  IOS_FACE_ID_USAGE_DESCRIPTION,
  IOS_MICROPHONE_USAGE_DESCRIPTION,
  IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION,
  loadIdentityManifest,
  resolveIdentity,
  resolveVariantName,
  withAndroidNetworkSecurity,
  withAndroidProguardRules,
  withAndroidPush,
  withBackupExclusion,
  withOutpostAppIcons,
  withOutpostIdentity,
  withOutpostPermissions,
} from './plugins';

export default ({ config }: ConfigContext): ExpoConfig => {
  const manifest = loadIdentityManifest();
  const variant = resolveVariantName(process.env.APP_VARIANT);
  const identity = resolveIdentity(manifest, variant, process.env);

  const baseConfig: ExpoConfig = {
    ...config,
    name: identity.displayName,
    slug: 'outpost',
    version: '0.1.0',
    // ADR-0035: Phones rotate on every screen; tablets support every orientation.
    orientation: 'default',
    icon: './assets/icon.png',
    scheme: identity.oauth.scheme,
    userInterfaceStyle: 'automatic',
    ios: {
      supportsTablet: true,
      bundleIdentifier: identity.ios.bundleIdentifier,
      icon: {
        light: './assets/icon.png',
        dark: './assets/icon-dark.png',
      },
      ...(identity.iosTeamId ? { appleTeamId: identity.iosTeamId } : {}),
    },
    android: {
      package: identity.android.applicationId,
      allowBackup: false,
      blockedPermissions: [...ANDROID_BLOCKED_PERMISSIONS],
    },
    extra: {
      ...config.extra,
      outpostIdentity: identity,
    },
    plugins: [
      'expo-router',
      'expo-font',
      'expo-splash-screen',
      'expo-status-bar',
      'expo-web-browser',
      [
        'expo-camera',
        {
          cameraPermission: IOS_CAMERA_USAGE_DESCRIPTION,
          microphonePermission: false,
          recordAudioAndroid: false,
          barcodeScannerEnabled: true,
        },
      ],
      [
        'expo-image-picker',
        {
          cameraPermission: IOS_CAMERA_USAGE_DESCRIPTION,
          photosPermission: IOS_PHOTO_LIBRARY_USAGE_DESCRIPTION,
          // iOS only: Drive "Take photo or video" records sound with the video.
          // Android RECORD_AUDIO stays blocked by withOutpostPermissions.
          microphonePermission: IOS_MICROPHONE_USAGE_DESCRIPTION,
        },
      ],
      [
        'expo-audio',
        {
          // Playback only: Drive audio previews with lock-screen controls.
          microphonePermission: false,
          recordAudioAndroid: false,
          enableBackgroundPlayback: true,
          enableBackgroundRecording: false,
        },
      ],
      // Defaults: no background video playback or Picture in Picture.
      'expo-video',
      [
        'expo-local-authentication',
        {
          faceIDPermission: IOS_FACE_ID_USAGE_DESCRIPTION,
        },
      ],
      [
        'expo-notifications',
        {
          enableRemoteNotifications: true,
          enableBackgroundRemoteNotifications: true,
        },
      ],
      'expo-background-task',
      'expo-sharing',
      [
        'expo-sqlite',
        {
          enableFTS: true,
          useSQLCipher: false,
        },
      ],
      [
        'expo-file-system',
        {
          enableFileSharing: false,
          supportsOpeningDocumentsInPlace: false,
        },
      ],
    ],
    experiments: {
      typedRoutes: true,
    },
  };

  return withAndroidProguardRules(
    withAndroidPush(
      withOutpostPermissions(
        withOutpostAppIcons(
          withBackupExclusion(
            withAndroidNetworkSecurity(withOutpostIdentity(baseConfig, { identity }), {
              variant: identity.variant,
            }),
            { appGroup: identity.ios.appGroup },
          ),
        ),
      ),
      {
        variant: identity.variant,
        applicationId: identity.android.applicationId,
      },
    ),
  );
};
