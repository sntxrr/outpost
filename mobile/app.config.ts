import type { ExpoConfig, ConfigContext } from 'expo/config';

const APP_VARIANT = process.env.APP_VARIANT ?? 'development';
const IS_PRODUCTION = APP_VARIANT === 'production';

const BUNDLE_ID = IS_PRODUCTION
  ? 'com.tumbleweedlabs.outpost'
  : 'com.tumbleweedlabs.outpost.dev';

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: IS_PRODUCTION ? 'Outpost' : 'Outpost Dev',
  slug: 'outpost',
  version: '0.1.0',
  // ADR-0035: Phones rotate on every screen; tablets support every orientation.
  orientation: 'default',
  scheme: BUNDLE_ID,
  userInterfaceStyle: 'automatic',
  ios: {
    supportsTablet: true,
    bundleIdentifier: BUNDLE_ID,
  },
  android: {
    package: BUNDLE_ID,
  },
  plugins: [
    'expo-router',
    'expo-font',
    'expo-splash-screen',
    'expo-status-bar',
  ],
  experiments: {
    typedRoutes: true,
  },
});
