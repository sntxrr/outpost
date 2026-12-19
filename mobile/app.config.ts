import type { ConfigContext, ExpoConfig } from 'expo/config';

import {
  loadIdentityManifest,
  resolveIdentity,
  resolveVariantName,
  withAndroidNetworkSecurity,
  withBackupExclusion,
  withOutpostAppIcons,
  withOutpostIdentity,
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
      blockedPermissions: [
        'android.permission.READ_EXTERNAL_STORAGE',
        'android.permission.WRITE_EXTERNAL_STORAGE',
      ],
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
          cameraPermission: 'Outpost uses the camera to scan Mobile Pairing QR codes.',
          microphonePermission: false,
          recordAudioAndroid: false,
          barcodeScannerEnabled: true,
        },
      ],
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

  return withOutpostAppIcons(
    withBackupExclusion(
      withAndroidNetworkSecurity(withOutpostIdentity(baseConfig, { identity }), {
        variant: identity.variant,
      }),
      { appGroup: identity.ios.appGroup },
    ),
  );
};
