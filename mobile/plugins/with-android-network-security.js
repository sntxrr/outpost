const fs = require('node:fs');
const path = require('node:path');

const { AndroidConfig, withAndroidManifest, withDangerousMod } = require('@expo/config-plugins');

const ANDROID_NETWORK_SECURITY_CONFIG_RESOURCE = '@xml/network_security_config';
const ANDROID_NETWORK_SECURITY_XML_RELATIVE_PATH =
  'app/src/main/res/xml/network_security_config.xml';
const ANDROID_NETWORK_SECURITY_DEBUG_XML_RELATIVE_PATH =
  'app/src/debug/res/xml/network_security_config.xml';

/**
 * Generates Android app/src/main/res/xml/network_security_config.xml per ADR-0035:
 * - Disables cleartext traffic globally in base-config (governs all release builds).
 * - Trusts both system and user-installed CAs in release builds so self-hosters
 *   with private CAs can connect over HTTPS.
 */
function renderAndroidNetworkSecurityConfig() {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<network-security-config>',
    '  <!-- ADR-0035: Outpost connects only over HTTPS and trusts user-installed CAs in release builds. -->',
    '  <base-config cleartextTrafficPermitted="false">',
    '    <trust-anchors>',
    '      <certificates src="system" />',
    '      <certificates src="user" />',
    '    </trust-anchors>',
    '  </base-config>',
    '</network-security-config>',
    '',
  ].join('\n');
}

/**
 * Generates Android app/src/debug/res/xml/network_security_config.xml for development
 * debug builds ONLY so expo-dev-client can reach the Metro dev server over localhost,
 * 10.0.2.2, local LAN IPs, or Tailscale (ADR-0035), while still trusting user CAs.
 * Outpost Instance discovery still enforces https:// in app code.
 */
function renderAndroidDebugNetworkSecurityConfig() {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<network-security-config>',
    '  <!-- Debug development builds only: allow Metro dev server over LAN/Tailscale (ADR-0035). -->',
    '  <base-config cleartextTrafficPermitted="true">',
    '    <trust-anchors>',
    '      <certificates src="system" />',
    '      <certificates src="user" />',
    '    </trust-anchors>',
    '  </base-config>',
    '</network-security-config>',
    '',
  ].join('\n');
}

function applyAndroidNetworkSecurityManifest(androidManifest, variant) {
  const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  mainApplication.$['android:networkSecurityConfig'] = ANDROID_NETWORK_SECURITY_CONFIG_RESOURCE;

  if (variant === 'production') {
    mainApplication.$['android:usesCleartextTraffic'] = 'false';
  } else {
    delete mainApplication.$['android:usesCleartextTraffic'];
  }

  return androidManifest;
}

function withAndroidNetworkSecurity(config, { variant }) {
  let nextConfig = withAndroidManifest(config, (modConfig) => {
    modConfig.modResults = applyAndroidNetworkSecurityManifest(modConfig.modResults, variant);
    return modConfig;
  });

  nextConfig = withDangerousMod(nextConfig, [
    'android',
    async (modConfig) => {
      const root = modConfig.modRequest.platformProjectRoot;
      const mainXmlPath = path.join(root, ANDROID_NETWORK_SECURITY_XML_RELATIVE_PATH);
      fs.mkdirSync(path.dirname(mainXmlPath), { recursive: true });
      fs.writeFileSync(mainXmlPath, renderAndroidNetworkSecurityConfig(), 'utf8');

      const debugXmlPath = path.join(root, ANDROID_NETWORK_SECURITY_DEBUG_XML_RELATIVE_PATH);
      if (variant === 'development') {
        fs.mkdirSync(path.dirname(debugXmlPath), { recursive: true });
        fs.writeFileSync(debugXmlPath, renderAndroidDebugNetworkSecurityConfig(), 'utf8');
      } else if (fs.existsSync(debugXmlPath)) {
        fs.rmSync(debugXmlPath, { force: true });
      }
      return modConfig;
    },
  ]);

  return nextConfig;
}

module.exports = {
  ANDROID_NETWORK_SECURITY_CONFIG_RESOURCE,
  ANDROID_NETWORK_SECURITY_DEBUG_XML_RELATIVE_PATH,
  ANDROID_NETWORK_SECURITY_XML_RELATIVE_PATH,
  applyAndroidNetworkSecurityManifest,
  renderAndroidDebugNetworkSecurityConfig,
  renderAndroidNetworkSecurityConfig,
  withAndroidNetworkSecurity,
};
