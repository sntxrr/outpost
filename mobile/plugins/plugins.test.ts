/** @jest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { withPlugins, type AndroidManifest, type ExportedConfig } from '@expo/config-plugins';
import { paletteIds as TOKEN_PALETTE_IDS } from '@outpost/design-tokens';

import appConfig from '../app.config';

import {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_FIREBASE_MESSAGING_ACTION,
  ANDROID_GOOGLE_SERVICES_CLASSPATH,
  ANDROID_GOOGLE_SERVICES_PLUGIN,
  ANDROID_IMPORT_MIME_TYPES,
  ANDROID_MAILTO_INTENT_ACTIONS,
  ANDROID_PROGUARD_RULES_MARKER,
  ANDROID_PUSH_SERVICE_NAME,
  ANDROID_PUSH_SERVICE_PRIORITY,
  ANDROID_REQUIRED_PERMISSIONS,
  ANDROID_WEBCAL_SCHEMES,
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_BACKGROUND_APP_REFRESH_TASK_IDENTIFIER,
  IOS_BACKGROUND_PROCESSING_TASK_IDENTIFIER,
  IOS_BACKGROUND_TASK_IDENTIFIERS,
  IOS_EXTENSION_KEYS,
  IOS_FILE_PROVIDER_PODFILE_MARKER,
  IOS_MAIL_CLIENT_ENTITLEMENT,
  IOS_MICROPHONE_USAGE_DESCRIPTION,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  IOS_NOTIFICATION_FILTERING_SWIFT_FLAG,
  IOS_NOTIFICATION_SERVICE_PODFILE_MARKER,
  IOS_SHARE_EXTENSION_PODFILE_MARKER,
  IOS_SPM_SUBSPEC_PODFILE_MARKER,
  PALETTE_IDS,
  addIosExtensionTargetToXcodeProject,
  addIosHelperTargetToXcodeProject,
  addIosNotificationServiceTargetToXcodeProject,
  applyAndroidBackupExclusionManifest,
  applyAndroidIdentityManifest,
  applyAndroidMainActivityMailtoSendTo,
  applyAndroidNetworkSecurityManifest,
  applyAndroidPermissionHygieneManifest,
  applyAndroidProguardRules,
  applyAndroidPushMessagingServiceManifest,
  applyGoogleServicesAppGradle,
  applyGoogleServicesProjectGradle,
  applyIosBackgroundAndPermissionInfoPlist,
  applyIosBackupExclusionToAppDelegate,
  applyIosExtensionPodfileTarget,
  applyIosHelperPodfileTarget,
  applyIosIdentityEntitlements,
  applyIosIdentityInfoPlist,
  applyIosNotificationServicePodfileTarget,
  applyIosSpmSubspecSupportToPodfile,
  buildEnabledIosExtensionTargetConfigs,
  buildIosExtensionTargetConfig,
  buildIosHelperTargetConfig,
  buildIosNotificationServiceTargetConfig,
  loadIdentityManifest,
  renderAndroidBackupRules,
  renderAndroidDataExtractionRules,
  renderAndroidDebugNetworkSecurityConfig,
  renderAndroidNetworkSecurityConfig,
  renderIosBackupExclusionSwift,
  renderIosExtensionEntitlementsPlist,
  renderIosExtensionInfoPlist,
  renderIosExtensionStubSwift,
  renderIosHelperStubSwift,
  renderIosHelperTargetEntitlementsPlist,
  renderIosHelperTargetInfoPlist,
  renderIosNotificationServiceEntitlementsPlist,
  renderIosNotificationServiceInfoPlist,
  renderIosNotificationServiceStubSwift,
  resolveGoogleServicesFilePath,
  resolveIdentity,
  resolveVariantName,
  validateGoogleServicesJson,
  writeOutpostAppIconSets,
} from './index';

function createEmptyAndroidManifest(): AndroidManifest {
  return {
    manifest: {
      $: {
        'xmlns:android': 'http://schemas.android.com/apk/res/android',
      },
      queries: [],
      application: [
        {
          $: {
            'android:name': '.MainApplication',
          },
          // expo-video's plugin edits the launcher activity, as in a real prebuild.
          activity: [
            {
              $: { 'android:name': '.MainActivity' },
              'intent-filter': [
                {
                  action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                  category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

describe('Identity manifest loader and resolver', () => {
  it('loads production and development variants with distinct app IDs and OAuth redirects', () => {
    const manifest = loadIdentityManifest();
    const prod = resolveIdentity(manifest, 'production', {});
    const dev = resolveIdentity(manifest, 'development', {});

    expect(manifest.publisher.accountType).toBe('individual');
    expect(prod.oauth.clientId).toBe('outpost-mobile');
    expect(prod.oauth.scopes).toEqual(['workspace:read', 'workspace:write', 'offline_access']);
    expect(prod.ios.bundleIdentifier).toBe('com.tumbleweedlabs.outpost');
    expect(prod.android.applicationId).toBe('com.tumbleweedlabs.outpost');
    expect(prod.oauth.redirectUri).toBe('com.tumbleweedlabs.outpost:/oauth/callback');
    expect(prod.ios.appGroup).toBe('group.com.tumbleweedlabs.outpost');
    expect(prod.ios.keychainAccessGroup).toBe('$(AppIdentifierPrefix)com.tumbleweedlabs.outpost');

    expect(dev.ios.bundleIdentifier).toBe('com.tumbleweedlabs.outpost.dev');
    expect(dev.android.applicationId).toBe('com.tumbleweedlabs.outpost.dev');
    expect(dev.oauth.redirectUri).toBe('com.tumbleweedlabs.outpost.dev:/oauth/callback');
    expect(dev.ios.appGroup).toBe('group.com.tumbleweedlabs.outpost.dev');
    expect(dev.ios.keychainAccessGroup).toBe('$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev');

    // Wave 4 identity manifest updates: official Push Relay URL, enabled NSE targets,
    // hyphenated extension bundle IDs, and Wave 5 extensions still disabled.
    expect(prod.pushRelayUrl).toBe('https://push.outpost.tumbleweedlabs.com');
    expect(dev.pushRelayUrl).toBe('https://push.outpost.tumbleweedlabs.com');

    expect(prod.ios.targets.notificationServiceExtension).toMatchObject({
      name: 'OutpostNotificationService',
      bundleIdentifier: 'com.tumbleweedlabs.outpost.notification-service',
      appGroup: 'group.com.tumbleweedlabs.outpost',
      keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
      testOnly: false,
      enabled: true,
    });
    expect(dev.ios.targets.notificationServiceExtension).toMatchObject({
      name: 'OutpostDevNotificationService',
      bundleIdentifier: 'com.tumbleweedlabs.outpost.dev.notification-service',
      appGroup: 'group.com.tumbleweedlabs.outpost.dev',
      keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev',
      testOnly: false,
      enabled: true,
    });

    expect(prod.ios.targets.shareExtension).toMatchObject({
      name: 'OutpostShareExtension',
      bundleIdentifier: 'com.tumbleweedlabs.outpost.share',
      appGroup: 'group.com.tumbleweedlabs.outpost',
      keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
      testOnly: false,
      enabled: true,
    });
    expect(prod.ios.targets.fileProviderExtension).toMatchObject({
      name: 'OutpostFileProvider',
      bundleIdentifier: 'com.tumbleweedlabs.outpost.file-provider',
      appGroup: 'group.com.tumbleweedlabs.outpost',
      keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
      testOnly: false,
      enabled: true,
    });
    expect(dev.ios.targets.shareExtension).toMatchObject({
      name: 'OutpostDevShareExtension',
      bundleIdentifier: 'com.tumbleweedlabs.outpost.dev.share',
      appGroup: 'group.com.tumbleweedlabs.outpost.dev',
      keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev',
      testOnly: false,
      enabled: true,
    });
    expect(dev.ios.targets.fileProviderExtension).toMatchObject({
      name: 'OutpostDevFileProvider',
      bundleIdentifier: 'com.tumbleweedlabs.outpost.dev.file-provider',
      appGroup: 'group.com.tumbleweedlabs.outpost.dev',
      keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev',
      testOnly: false,
      enabled: true,
    });
  });

  it('rejects unknown APP_VARIANT values and malformed APPLE_TEAM_ID overrides', () => {
    expect(() => resolveVariantName('staging')).toThrow(/APP_VARIANT/);

    const manifest = loadIdentityManifest();
    expect(() =>
      resolveIdentity(manifest, 'development', { APPLE_TEAM_ID: 'bad-id' }),
    ).toThrow(/Team ID/i);

    const manifestNoTeam = {
      ...manifest,
      publisher: { ...manifest.publisher, iosTeamId: null },
    };
    const withTeam = resolveIdentity(manifestNoTeam, 'production', { APPLE_TEAM_ID: 'AB12CD34EF' });
    expect(withTeam.iosTeamId).toBe('AB12CD34EF');
    expect(resolveIdentity(manifest, 'production', {}).iosTeamId).toBe('89YC3TME7T');
    expect(() =>
      resolveIdentity(manifest, 'production', { APPLE_TEAM_ID: 'AB12CD34EF' }),
    ).toThrow(/mismatch/i);
  });

  it('resolves committed entitlement flags from identity.manifest.json when env vars are unset or empty, and honors explicit env overrides', () => {
    const manifest = loadIdentityManifest();
    expect(manifest.entitlements).toEqual({
      iosNotificationFiltering: false,
      iosMailClient: false,
    });

    const prodDefault = resolveIdentity(manifest, 'production', {});
    expect(prodDefault.entitlements).toEqual({
      iosNotificationFiltering: false,
      iosMailClient: false,
    });

    const manifestEnabled = {
      ...manifest,
      entitlements: {
        iosNotificationFiltering: true,
        iosMailClient: true,
      },
    };
    expect(resolveIdentity(manifestEnabled, 'production', {}).entitlements).toEqual({
      iosNotificationFiltering: true,
      iosMailClient: true,
    });
    expect(
      resolveIdentity(manifestEnabled, 'production', {
        OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING: '',
        OUTPOST_ENABLE_IOS_MAIL_CLIENT: '   ',
      }).entitlements,
    ).toEqual({
      iosNotificationFiltering: true,
      iosMailClient: true,
    });

    // Explicit env overrides work in both directions for local dry runs.
    expect(
      resolveIdentity(manifest, 'production', {
        OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING: '1',
        OUTPOST_ENABLE_IOS_MAIL_CLIENT: 'true',
      }).entitlements,
    ).toEqual({
      iosNotificationFiltering: true,
      iosMailClient: true,
    });
    expect(
      resolveIdentity(manifestEnabled, 'production', {
        OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING: '0',
        OUTPOST_ENABLE_IOS_MAIL_CLIENT: 'false',
      }).entitlements,
    ).toEqual({
      iosNotificationFiltering: false,
      iosMailClient: false,
    });

    expect(() =>
      resolveIdentity(manifest, 'production', {
        OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING: 'maybe',
      }),
    ).toThrow(/OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING/);
    expect(() =>
      resolveIdentity(manifest, 'production', {
        OUTPOST_ENABLE_IOS_MAIL_CLIENT: '2',
      }),
    ).toThrow(/OUTPOST_ENABLE_IOS_MAIL_CLIENT/);
  });
});

describe('Android network_security_config plugin (ADR-0035)', () => {
  it('trusts user-installed CAs in release builds with cleartext disabled', () => {
    const xml = renderAndroidNetworkSecurityConfig();
    expect(xml).toContain('<base-config cleartextTrafficPermitted="false">');
    expect(xml).toContain('<certificates src="system" />');
    expect(xml).toContain('<certificates src="user" />');
    expect(xml).not.toContain('cleartextTrafficPermitted="true"');

    const manifest = applyAndroidNetworkSecurityManifest(
      createEmptyAndroidManifest(),
      'production',
    );
    const app = manifest.manifest.application?.[0];
    expect(app?.$['android:networkSecurityConfig']).toBe('@xml/network_security_config');
    expect(app?.$['android:usesCleartextTraffic']).toBe('false');
  });

  it('provides a debug-only overlay allowing LAN/Tailscale Metro while keeping user CA trust', () => {
    const debugXml = renderAndroidDebugNetworkSecurityConfig();
    expect(debugXml).toContain('<base-config cleartextTrafficPermitted="true">');
    expect(debugXml).toContain('<certificates src="system" />');
    expect(debugXml).toContain('<certificates src="user" />');
  });
});

describe('iOS and Android backup-exclusion plugin (ADR-0036)', () => {
  it('configures Android allowBackup=false, fullBackupContent, and dataExtractionRules', () => {
    const manifest = applyAndroidBackupExclusionManifest(createEmptyAndroidManifest());
    const app = manifest.manifest.application?.[0];
    expect(app?.$['android:allowBackup']).toBe('false');
    expect(app?.$['android:fullBackupContent']).toBe('@xml/backup_rules');
    expect(app?.$['android:dataExtractionRules']).toBe('@xml/data_extraction_rules');

    const backupRules = renderAndroidBackupRules();
    expect(backupRules).toContain('<full-backup-content>');
    expect(backupRules).toContain('<exclude domain="database" path="." />');
    expect(backupRules).toContain('<exclude domain="file" path="." />');
    expect(backupRules).toContain('<exclude domain="sharedpref" path="." />');

    const extractionRules = renderAndroidDataExtractionRules();
    expect(extractionRules).toContain('<cloud-backup>');
    expect(extractionRules).toContain('<device-transfer>');
    expect(extractionRules).toContain('<exclude domain="database" path="." />');
  });

  it('generates iOS NSURLIsExcludedFromBackupKey startup helper and hooks AppDelegate idempotently', () => {
    const swift = renderIosBackupExclusionSwift('group.com.tumbleweedlabs.outpost');
    expect(swift).toContain('URLResourceKey.isExcludedFromBackupKey');
    expect(swift).toContain('NSURLIsExcludedFromBackupKey');
    expect(swift).toContain('.documentDirectory');
    expect(swift).toContain('.applicationSupportDirectory');
    expect(swift).toContain('group.com.tumbleweedlabs.outpost');
    expect(swift).toContain('outpost-transfers');
    expect(swift).toContain('outpost-handoff');
    expect(swift).toContain('outpost-shared-meta');
    expect(swift).toContain('outpost-file-provider');

    const expoAppDelegate = [
      'internal import Expo',
      'import React',
      '',
      '@main',
      'class AppDelegate: ExpoAppDelegate {',
      '  public override func application(',
      '    _ application: UIApplication,',
      '    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil',
      '  ) -> Bool {',
      '    return super.application(application, didFinishLaunchingWithOptions: launchOptions)',
      '  }',
      '}',
      '',
    ].join('\n');

    const once = applyIosBackupExclusionToAppDelegate(
      expoAppDelegate,
      'group.com.tumbleweedlabs.outpost',
    );
    expect(once).toContain(
      'OutpostBackupExclusion.excludeAppStorageFromBackup(appGroup: "group.com.tumbleweedlabs.outpost")',
    );

    const twice = applyIosBackupExclusionToAppDelegate(once, 'group.com.tumbleweedlabs.outpost');
    expect(twice).toBe(once);
  });
});

describe('iOS identity entitlements and test-only helper target plugin', () => {
  it('merges standard Keychain group and App Group without clobbering existing entitlements', () => {
    const manifest = loadIdentityManifest();
    const dev = resolveIdentity(manifest, 'development', {});

    const entitlements = applyIosIdentityEntitlements(
      {
        'com.apple.security.application-groups': ['group.com.existing.plugin'],
        'keychain-access-groups': ['$(AppIdentifierPrefix)com.existing.plugin'],
      },
      dev,
    );
    expect(entitlements['com.apple.security.application-groups']).toEqual([
      'group.com.existing.plugin',
      'group.com.tumbleweedlabs.outpost.dev',
    ]);
    expect(entitlements['keychain-access-groups']).toEqual([
      '$(AppIdentifierPrefix)com.existing.plugin',
      '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev',
    ]);

    // Applying twice stays deduplicated.
    const mergedAgain = applyIosIdentityEntitlements(entitlements, dev);
    expect(mergedAgain['com.apple.security.application-groups']).toEqual(
      entitlements['com.apple.security.application-groups'],
    );

    const infoPlist = applyIosIdentityInfoPlist({}, dev);
    expect(infoPlist.OutpostOAuthClientId).toBe('outpost-mobile');
    expect(infoPlist.OutpostOAuthRedirectUri).toBe('com.tumbleweedlabs.outpost.dev:/oauth/callback');
    expect(infoPlist.OutpostAppGroup).toBe('group.com.tumbleweedlabs.outpost.dev');
    expect(infoPlist.OutpostKeychainAccessGroup).toBe(
      '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev',
    );
  });

  it('honors committed iosMailClient and iosNotificationFiltering manifest flags with no env override, and supports explicit env overrides', () => {
    const manifest = loadIdentityManifest();
    const prodDefault = resolveIdentity(manifest, 'production', {});

    // Default committed false: neither entitlement nor mailto scheme is emitted.
    const defaultEnt = applyIosIdentityEntitlements({}, prodDefault, {});
    expect(defaultEnt[IOS_MAIL_CLIENT_ENTITLEMENT]).toBeUndefined();
    const defaultPlist = applyIosIdentityInfoPlist({}, prodDefault, {});
    expect(defaultPlist.OutpostMailClientEnabled).toBe(false);
    expect(
      (defaultPlist.CFBundleURLTypes ?? []).some((e) => e.CFBundleURLSchemes?.includes('mailto')),
    ).toBe(false);

    // Committed true with NO env override: both entitlements and Info.plist flags activate.
    const enabledManifest = {
      ...manifest,
      entitlements: {
        iosNotificationFiltering: true,
        iosMailClient: true,
      },
    };
    const prodEnabled = resolveIdentity(enabledManifest, 'production', {});

    const mailEnt = applyIosIdentityEntitlements({}, prodEnabled, {});
    expect(mailEnt[IOS_MAIL_CLIENT_ENTITLEMENT]).toBe(true);
    const mailPlist = applyIosIdentityInfoPlist({}, prodEnabled, {});
    expect(mailPlist.OutpostMailClientEnabled).toBe(true);
    expect(
      (mailPlist.CFBundleURLTypes ?? []).some((e) => e.CFBundleURLSchemes?.includes('mailto')),
    ).toBe(true);
    // Applying twice does not duplicate mailto scheme.
    const mailPlistTwice = applyIosIdentityInfoPlist(mailPlist, prodEnabled, {});
    expect(
      (mailPlistTwice.CFBundleURLTypes ?? []).filter((e) =>
        e.CFBundleURLSchemes?.includes('mailto'),
      ),
    ).toHaveLength(1);

    const nseCommittedTrue = buildIosNotificationServiceTargetConfig(prodEnabled, {});
    expect(nseCommittedTrue?.enableNotificationFiltering).toBe(true);
    expect(nseCommittedTrue?.entitlements[IOS_NOTIFICATION_FILTERING_ENTITLEMENT]).toBe(true);
    expect(nseCommittedTrue?.infoPlist.OutpostNotificationFilteringEnabled).toBe(true);

    // Explicit env override=0 turns off committed true flags for local dry runs.
    const overriddenMailEnt = applyIosIdentityEntitlements({}, prodEnabled, {
      OUTPOST_ENABLE_IOS_MAIL_CLIENT: '0',
    });
    expect(overriddenMailEnt[IOS_MAIL_CLIENT_ENTITLEMENT]).toBeUndefined();
    const overriddenMailPlist = applyIosIdentityInfoPlist({}, prodEnabled, {
      OUTPOST_ENABLE_IOS_MAIL_CLIENT: '0',
    });
    expect(overriddenMailPlist.OutpostMailClientEnabled).toBe(false);
    expect(
      (overriddenMailPlist.CFBundleURLTypes ?? []).some((e) =>
        e.CFBundleURLSchemes?.includes('mailto'),
      ),
    ).toBe(false);

    const nseOverriddenOff = buildIosNotificationServiceTargetConfig(prodEnabled, {
      OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING: '0',
    });
    expect(nseOverriddenOff?.enableNotificationFiltering).toBe(false);
    expect(nseOverriddenOff?.entitlements[IOS_NOTIFICATION_FILTERING_ENTITLEMENT]).toBeUndefined();
  });

  it('builds the test-only helper target for dev only with scene lifecycle and Podfile wiring', () => {
    const manifest = loadIdentityManifest();
    const prod = resolveIdentity(manifest, 'production', {});
    const dev = resolveIdentity(manifest, 'development', {});

    expect(buildIosHelperTargetConfig(prod)).toBeNull();

    const helper = buildIosHelperTargetConfig(dev);
    expect(helper).not.toBeNull();
    expect(helper?.bundleIdentifier).toBe('com.tumbleweedlabs.outpost.dev.auth-refresh-helper');
    expect(helper?.entitlements['com.apple.security.application-groups']).toEqual([
      dev.ios.appGroup,
    ]);
    expect(helper?.entitlements['keychain-access-groups']).toEqual([dev.ios.keychainAccessGroup]);

    const entitlementsXml = renderIosHelperTargetEntitlementsPlist(helper!);
    expect(entitlementsXml).toContain('<string>group.com.tumbleweedlabs.outpost.dev</string>');
    expect(entitlementsXml).toContain(
      '<string>$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev</string>',
    );

    const infoPlistXml = renderIosHelperTargetInfoPlist(helper!);
    expect(infoPlistXml).toContain('<key>UIApplicationSceneManifest</key>');
    expect(infoPlistXml).toContain('<string>$(PRODUCT_MODULE_NAME).SceneDelegate</string>');

    const swift = renderIosHelperStubSwift(helper!);
    expect(swift).toContain('UIWindowSceneDelegate');
    expect(swift).toContain('configurationForConnecting');

    const podfileOnce = applyIosHelperPodfileTarget("target 'OutpostDev' do\nend\n", helper!);
    expect(podfileOnce).toContain("target 'OutpostAuthRefreshHelper' do");
    expect(podfileOnce).toContain("pod 'OutpostAuthStore/Core'");
    expect(applyIosHelperPodfileTarget(podfileOnce, helper!)).toBe(podfileOnce);
  });

  it('builds the pure-Swift OutpostNotificationService target with shared App Group, Keychain group, OutpostAuthStore/Core pod, and optional filtering entitlement', () => {
    const manifest = loadIdentityManifest();
    const prod = resolveIdentity(manifest, 'production', {});
    const dev = resolveIdentity(manifest, 'development', {});

    const prodNseDefault = buildIosNotificationServiceTargetConfig(prod, {});
    expect(prodNseDefault).not.toBeNull();
    expect(prodNseDefault?.targetName).toBe('OutpostNotificationService');
    expect(prodNseDefault?.bundleIdentifier).toBe(
      'com.tumbleweedlabs.outpost.notification-service',
    );
    expect(prodNseDefault?.enableNotificationFiltering).toBe(false);
    expect(prodNseDefault?.entitlements['com.apple.security.application-groups']).toEqual([
      prod.ios.appGroup,
    ]);
    expect(prodNseDefault?.entitlements['keychain-access-groups']).toEqual([
      prod.ios.keychainAccessGroup,
    ]);
    expect(
      prodNseDefault?.entitlements[IOS_NOTIFICATION_FILTERING_ENTITLEMENT],
    ).toBeUndefined();

    const defaultEntitlementsXml = renderIosNotificationServiceEntitlementsPlist(prodNseDefault!);
    expect(defaultEntitlementsXml).toContain('<string>group.com.tumbleweedlabs.outpost</string>');
    expect(defaultEntitlementsXml).toContain(
      '<string>$(AppIdentifierPrefix)com.tumbleweedlabs.outpost</string>',
    );
    expect(defaultEntitlementsXml).not.toContain(IOS_NOTIFICATION_FILTERING_ENTITLEMENT);

    const prodNseFiltered = buildIosNotificationServiceTargetConfig(prod, {
      OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING: '1',
    });
    expect(prodNseFiltered?.enableNotificationFiltering).toBe(true);
    expect(prodNseFiltered?.entitlements[IOS_NOTIFICATION_FILTERING_ENTITLEMENT]).toBe(true);
    const filteredEntitlementsXml = renderIosNotificationServiceEntitlementsPlist(prodNseFiltered!);
    expect(filteredEntitlementsXml).toContain(
      `<key>${IOS_NOTIFICATION_FILTERING_ENTITLEMENT}</key>\n  <true/>`,
    );

    const infoPlistXml = renderIosNotificationServiceInfoPlist(prodNseDefault!);
    expect(infoPlistXml).toContain('<key>CFBundlePackageType</key>\n  <string>XPC!</string>');
    expect(infoPlistXml).toContain(
      '<key>NSExtensionPointIdentifier</key>\n    <string>com.apple.usernotifications.service</string>',
    );
    expect(infoPlistXml).toContain(
      '<key>NSExtensionPrincipalClass</key>\n    <string>$(PRODUCT_MODULE_NAME).NotificationService</string>',
    );
    expect(infoPlistXml).toContain('<key>OutpostAppGroup</key>');
    expect(infoPlistXml).toContain('<key>OutpostKeychainAccessGroup</key>');
    expect(infoPlistXml).toContain('<key>NSAllowsArbitraryLoads</key>\n    <false/>');

    const swift = renderIosNotificationServiceStubSwift(prodNseDefault!);
    expect(swift).toContain('import UserNotifications');
    expect(swift).toContain('UNNotificationServiceExtension');

    const devNse = buildIosNotificationServiceTargetConfig(dev, {});
    expect(devNse?.targetName).toBe('OutpostDevNotificationService');
    expect(devNse?.bundleIdentifier).toBe('com.tumbleweedlabs.outpost.dev.notification-service');

    const podfileOnce = applyIosNotificationServicePodfileTarget(
      "target 'Outpost' do\nend\n",
      prodNseDefault!,
    );
    expect(podfileOnce).toContain(IOS_NOTIFICATION_SERVICE_PODFILE_MARKER);
    expect(podfileOnce).toContain("target 'OutpostNotificationService' do");
    expect(podfileOnce).toContain("pod 'OutpostAuthStore/Core'");
    expect(podfileOnce).not.toContain('use_expo_modules!');
    expect(applyIosNotificationServicePodfileTarget(podfileOnce, prodNseDefault!)).toBe(
      podfileOnce,
    );

    // Exercise Xcode project wiring directly with a minimal mock xcode project object.
    const addedTargets: { name: string; type: string; bundleId: string }[] = [];
    const addedSourceFiles: string[] = [];
    const buildConfigs: Record<string, { name: string; buildSettings: Record<string, string> }> = {
      cfgDebug: {
        name: 'Debug',
        buildSettings: {
          PRODUCT_BUNDLE_IDENTIFIER: `"${prodNseFiltered!.bundleIdentifier}"`,
        },
      },
      cfgRelease: {
        name: 'Release',
        buildSettings: {
          PRODUCT_BUNDLE_IDENTIFIER: `"${prodNseFiltered!.bundleIdentifier}"`,
        },
      },
    };
    const buildFiles: Record<string, { fileRef?: string; settings?: unknown }> = {
      bf1: { fileRef: 'prodRef1' },
    };
    const mockProject = {
      pbxTargetByName: (name: string) =>
        addedTargets.find((t) => t.name === name) ? { uuid: 'target-1' } : null,
      addTarget: (name: string, type: string, _subfolder: string, bundleId: string) => {
        addedTargets.push({ name, type, bundleId });
        return { uuid: 'target-1', pbxNativeTarget: { productReference: 'prodRef1' } };
      },
      pbxBuildFileSection: () => buildFiles,
      addPbxGroup: () => ({ uuid: 'group-1' }),
      getFirstProject: () => ({ firstProject: { mainGroup: 'main-group', attributes: {} } }),
      addToPbxGroup: () => undefined,
      addFile: () => undefined,
      addBuildPhase: () => undefined,
      addSourceFile: (file: string) => {
        addedSourceFiles.push(file);
      },
      pbxXCBuildConfigurationSection: () => buildConfigs,
    };

    addIosNotificationServiceTargetToXcodeProject(
      mockProject as never,
      prodNseFiltered!,
      'AB12CD34EF',
      { version: '0.1.0', buildNumber: '42' },
    );
    // Second call is idempotent.
    addIosNotificationServiceTargetToXcodeProject(
      mockProject as never,
      prodNseFiltered!,
      'AB12CD34EF',
      { version: '0.1.0', buildNumber: '42' },
    );

    expect(addedTargets).toEqual([
      {
        name: 'OutpostNotificationService',
        type: 'app_extension',
        bundleId: 'com.tumbleweedlabs.outpost.notification-service',
      },
    ]);
    expect(addedSourceFiles).toEqual(['NotificationService.swift']);
    expect(buildConfigs.cfgRelease?.buildSettings.CODE_SIGN_ENTITLEMENTS).toBe(
      '"OutpostNotificationService/OutpostNotificationService.entitlements"',
    );
    expect(buildConfigs.cfgRelease?.buildSettings.INFOPLIST_FILE).toBe(
      '"OutpostNotificationService/Info.plist"',
    );
    expect(buildConfigs.cfgRelease?.buildSettings.APPLICATION_EXTENSION_API_ONLY).toBe('YES');
    expect(buildConfigs.cfgRelease?.buildSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS).toContain(
      IOS_NOTIFICATION_FILTERING_SWIFT_FLAG,
    );
    expect(buildConfigs.cfgRelease?.buildSettings.DEVELOPMENT_TEAM).toBe('AB12CD34EF');
    expect(buildFiles.bf1?.settings).toEqual({ ATTRIBUTES: ['RemoveHeadersOnCopy'] });
  });

  it('adds PBXContainerItemProxy and PBXTargetDependency to the main app target even when fresh pbxproj omits those sections', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const xcode = require('xcode') as {
      project(filepath: string): {
        parseSync(): {
          hash: {
            project: {
              rootObject: string;
              objects: Record<string, Record<string, Record<string, unknown>>>;
            };
          };
          writeSync(): string;
        };
      };
    };

    const findNativeTargetByName = (
      proj: {
        hash: {
          project: {
            objects: Record<string, Record<string, Record<string, unknown>>>;
          };
        };
      },
      targetName: string,
    ): { uuid: string; target: Record<string, unknown> } | null => {
      const nativeTargets = proj.hash.project.objects.PBXNativeTarget ?? {};
      for (const [uuid, value] of Object.entries(nativeTargets)) {
        if (uuid.endsWith('_comment') || typeof value !== 'object' || value === null) continue;
        const rawName = typeof value.name === 'string' ? value.name.replace(/^"(.*)"$/, '$1') : '';
        if (rawName === targetName) {
          return { uuid, target: value };
        }
      }
      return null;
    };

    const minimalFreshPbxproj = `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 54;
	objects = {

/* Begin PBXBuildFile section */
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
		13B07F961A680F5B00A75B9A /* OutpostDev.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = OutpostDev.app; sourceTree = BUILT_PRODUCTS_DIR; };
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
		13B07F8C1A680F5B00A75B9A /* Frameworks */ = {
			isa = PBXFrameworksBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
		83CBB9F61A601CBA00E9B192 = {
			isa = PBXGroup;
			children = (
				83CBBA001A601CBA00E9B192 /* Products */,
			);
			sourceTree = "<group>";
		};
		83CBBA001A601CBA00E9B192 /* Products */ = {
			isa = PBXGroup;
			children = (
				13B07F961A680F5B00A75B9A /* OutpostDev.app */,
			);
			name = Products;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		13B07F861A680F5B00A75B9A /* OutpostDev */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = 13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "OutpostDev" */;
			buildPhases = (
				13B07F8C1A680F5B00A75B9A /* Frameworks */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = OutpostDev;
			productName = OutpostDev;
			productReference = 13B07F961A680F5B00A75B9A /* OutpostDev.app */;
			productType = "com.apple.product-type.application";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		83CBB9F71A601CBA00E9B192 /* Project object */ = {
			isa = PBXProject;
			attributes = {
				LastUpgradeCheck = 1600;
			};
			buildConfigurationList = 83CBB9FA1A601CBA00E9B192 /* Build configuration list for PBXProject "OutpostDev" */;
			compatibilityVersion = "Xcode 12.0";
			mainGroup = 83CBB9F61A601CBA00E9B192;
			productRefGroup = 83CBBA001A601CBA00E9B192 /* Products */;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				13B07F861A680F5B00A75B9A /* OutpostDev */,
			);
		};
/* End PBXProject section */

/* Begin XCBuildConfiguration section */
		13B07F941A680F5B00A75B9A /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.dev";
			};
			name = Debug;
		};
		83CBBA201A601CBA00E9B192 /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
			};
			name = Debug;
		};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "OutpostDev" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				13B07F941A680F5B00A75B9A /* Debug */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Debug;
		};
		83CBB9FA1A601CBA00E9B192 /* Build configuration list for PBXProject "OutpostDev" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				83CBBA201A601CBA00E9B192 /* Debug */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Debug;
		};
/* End XCConfigurationList section */
	};
	rootObject = 83CBB9F71A601CBA00E9B192 /* Project object */;
}
`;

    const manifest = loadIdentityManifest();
    const dev = resolveIdentity(manifest, 'development', {});
    const helper = buildIosHelperTargetConfig(dev)!;
    const devNse = buildIosNotificationServiceTargetConfig(dev, {})!;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-pbxproj-'));
    try {
      const pbxprojPath = path.join(tmpDir, 'project.pbxproj');
      fs.writeFileSync(pbxprojPath, minimalFreshPbxproj, 'utf8');

      const project = xcode.project(pbxprojPath).parseSync();
      expect(project.hash.project.objects.PBXTargetDependency).toBeUndefined();
      expect(project.hash.project.objects.PBXContainerItemProxy).toBeUndefined();

      // Add helper first (as withOutpostIdentity does in development builds) to ensure
      // we never pick the test-only application target as the NSE host target.
      addIosHelperTargetToXcodeProject(project, helper, 'AB12CD34EF');
      addIosNotificationServiceTargetToXcodeProject(project, devNse, 'AB12CD34EF', {
        version: '0.1.0',
        buildNumber: '1',
        helperTargetName: helper.targetName,
      });

      const objs = project.hash.project.objects;
      const hostTarget = objs.PBXNativeTarget?.['13B07F861A680F5B00A75B9A'];
      const helperTarget = findNativeTargetByName(project, helper.targetName);
      const nseTarget = findNativeTargetByName(project, devNse.targetName);
      expect(hostTarget).toBeDefined();
      expect(helperTarget).not.toBeNull();
      expect(nseTarget).not.toBeNull();

      const hostDeps = (hostTarget?.dependencies as { value: string; comment: string }[]) ?? [];
      expect(hostDeps).toHaveLength(1);
      expect(hostDeps[0]?.comment).toBe('PBXTargetDependency');

      const depUuid = hostDeps[0]!.value;
      const depObj = objs.PBXTargetDependency?.[depUuid];
      expect(depObj).toMatchObject({
        isa: 'PBXTargetDependency',
        target: nseTarget!.uuid,
        targetProxy_comment: 'PBXContainerItemProxy',
      });

      const proxyUuid = depObj?.targetProxy as string;
      const proxyObj = objs.PBXContainerItemProxy?.[proxyUuid];
      expect(proxyObj).toMatchObject({
        isa: 'PBXContainerItemProxy',
        containerPortal: '83CBB9F71A601CBA00E9B192',
        proxyType: 1,
        remoteGlobalIDString: nseTarget!.uuid,
        remoteInfo: `"${devNse.targetName}"`,
      });

      // The test helper target must not receive the NSE dependency.
      expect(helperTarget?.target.dependencies).toEqual([]);

      // Calling a second time on a real xcode project stays idempotent.
      addIosNotificationServiceTargetToXcodeProject(project, devNse, 'AB12CD34EF', {
        version: '0.1.0',
        buildNumber: '1',
        helperTargetName: helper.targetName,
      });
      expect(hostTarget?.dependencies).toHaveLength(1);

      // Round-trip serialize and re-parse to verify Xcode/CocoaPods pbxproj validity.
      const serialized = project.writeSync();
      fs.writeFileSync(pbxprojPath, serialized, 'utf8');
      const reparsed = xcode.project(pbxprojPath).parseSync();
      const reparsedHost = reparsed.hash.project.objects.PBXNativeTarget?.['13B07F861A680F5B00A75B9A'];
      expect(reparsedHost?.dependencies).toHaveLength(1);

      // Verify pre-initialized sections do not produce duplicate dependencies on the host target.
      const preInitPath = path.join(tmpDir, 'preinit.pbxproj');
      fs.writeFileSync(preInitPath, minimalFreshPbxproj, 'utf8');
      const preInitProject = xcode.project(preInitPath).parseSync();
      preInitProject.hash.project.objects.PBXTargetDependency = {};
      preInitProject.hash.project.objects.PBXContainerItemProxy = {};
      addIosNotificationServiceTargetToXcodeProject(preInitProject, devNse, null);
      const preInitHost =
        preInitProject.hash.project.objects.PBXNativeTarget?.['13B07F861A680F5B00A75B9A'];
      const preInitNse = findNativeTargetByName(preInitProject, devNse.targetName);
      const preInitHostDeps = (preInitHost?.dependencies as { value: string }[]) ?? [];
      expect(preInitHostDeps).toHaveLength(1);
      expect(
        preInitProject.hash.project.objects.PBXTargetDependency?.[preInitHostDeps[0]!.value]?.target,
      ).toBe(preInitNse!.uuid);

      // Even if the test helper target appears before the main app in project.targets,
      // ensureHostTargetDependency still wires the main application target.
      const reversedPath = path.join(tmpDir, 'reversed.pbxproj');
      fs.writeFileSync(reversedPath, minimalFreshPbxproj, 'utf8');
      const reversedProject = xcode.project(reversedPath).parseSync();
      addIosHelperTargetToXcodeProject(reversedProject, helper, null);
      const rootProject = reversedProject.hash.project.objects.PBXProject?.['83CBB9F71A601CBA00E9B192'];
      if (rootProject && Array.isArray(rootProject.targets)) {
        rootProject.targets.reverse();
      }
      addIosNotificationServiceTargetToXcodeProject(reversedProject, devNse, null, {
        helperTargetName: helper.targetName,
      });
      const reversedHost =
        reversedProject.hash.project.objects.PBXNativeTarget?.['13B07F861A680F5B00A75B9A'];
      const reversedHelper = findNativeTargetByName(reversedProject, helper.targetName);
      const reversedNse = findNativeTargetByName(reversedProject, devNse.targetName);
      const reversedHostDeps = (reversedHost?.dependencies as { value: string }[]) ?? [];
      expect(reversedHostDeps).toHaveLength(1);
      expect(
        reversedProject.hash.project.objects.PBXTargetDependency?.[reversedHostDeps[0]!.value]
          ?.target,
      ).toBe(reversedNse!.uuid);
      expect(reversedHelper?.target.dependencies).toEqual([]);

      // Expo executes withXcodeProject mods in LIFO order: NSE runs first (initializing
      // PBXTargetDependency/PBXContainerItemProxy), then OutpostAuthRefreshHelper runs
      // second. Verify the standalone simulator helper is never auto-linked as a host
      // target dependency (which would break physical-device signing of OutpostDev).
      const lifoPath = path.join(tmpDir, 'lifo.pbxproj');
      fs.writeFileSync(lifoPath, minimalFreshPbxproj, 'utf8');
      const lifoProject = xcode.project(lifoPath).parseSync();
      addIosNotificationServiceTargetToXcodeProject(lifoProject, devNse, null, {
        helperTargetName: helper.targetName,
      });
      addIosHelperTargetToXcodeProject(lifoProject, helper, null);
      const lifoHost =
        lifoProject.hash.project.objects.PBXNativeTarget?.['13B07F861A680F5B00A75B9A'];
      const lifoNse = findNativeTargetByName(lifoProject, devNse.targetName);
      const lifoHostDeps = (lifoHost?.dependencies as { value: string }[]) ?? [];
      expect(lifoHostDeps).toHaveLength(1);
      expect(
        lifoProject.hash.project.objects.PBXTargetDependency?.[lifoHostDeps[0]!.value]?.target,
      ).toBe(lifoNse!.uuid);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('generalizes iOS extension target generation for notificationServiceExtension, shareExtension, and fileProviderExtension with shared subspecs, frameworks, and clean multi-extension pbxproj wiring', () => {
    const manifest = loadIdentityManifest();
    const prodDefault = resolveIdentity(manifest, 'production', {});

    // On committed manifest all three iOS extensions (NSE, Share Extension, File Provider)
    // are enabled.
    expect(IOS_EXTENSION_KEYS).toEqual([
      'notificationServiceExtension',
      'shareExtension',
      'fileProviderExtension',
    ]);
    expect(buildEnabledIosExtensionTargetConfigs(prodDefault, {}).map((c) => c.extensionKey)).toEqual([
      'notificationServiceExtension',
      'shareExtension',
      'fileProviderExtension',
    ]);
    expect(buildIosExtensionTargetConfig(prodDefault, 'shareExtension', {})?.targetName).toBe(
      'OutpostShareExtension',
    );
    expect(buildIosExtensionTargetConfig(prodDefault, 'fileProviderExtension', {})?.targetName).toBe(
      'OutpostFileProvider',
    );

    // Enable shareExtension and fileProviderExtension on a cloned manifest.
    const allEnabledManifest = JSON.parse(JSON.stringify(manifest)) as ReturnType<
      typeof loadIdentityManifest
    >;
    const prodTargets = allEnabledManifest.variants.production.ios.targets as Record<
      string,
      { enabled: boolean }
    >;
    const devTargets = allEnabledManifest.variants.development.ios.targets as Record<
      string,
      { enabled: boolean }
    >;
    prodTargets.shareExtension!.enabled = true;
    prodTargets.fileProviderExtension!.enabled = true;
    devTargets.shareExtension!.enabled = true;
    devTargets.fileProviderExtension!.enabled = true;

    const prodAll = resolveIdentity(allEnabledManifest, 'production', {});
    const devAll = resolveIdentity(allEnabledManifest, 'development', {});
    const prodConfigs = buildEnabledIosExtensionTargetConfigs(prodAll, {});
    expect(prodConfigs.map((c) => c.extensionKey)).toEqual([
      'notificationServiceExtension',
      'shareExtension',
      'fileProviderExtension',
    ]);

    const shareExt = prodConfigs.find((c) => c.extensionKey === 'shareExtension')!;
    expect(shareExt.targetName).toBe('OutpostShareExtension');
    expect(shareExt.bundleIdentifier).toBe('com.tumbleweedlabs.outpost.share');
    expect(shareExt.extensionPointIdentifier).toBe('com.apple.share-services');
    expect(shareExt.principalClass).toBe('$(PRODUCT_MODULE_NAME).ShareViewController');
    expect(shareExt.systemFrameworks).toEqual(['UniformTypeIdentifiers', 'LocalAuthentication']);

    const sharePlist = renderIosExtensionInfoPlist(shareExt);
    expect(sharePlist).toContain('<key>CFBundleShortVersionString</key>\n  <string>$(MARKETING_VERSION)</string>');
    expect(sharePlist).toContain('<key>CFBundleVersion</key>\n  <string>$(CURRENT_PROJECT_VERSION)</string>');
    expect(sharePlist).toContain('<string>com.apple.share-services</string>');
    expect(sharePlist).toContain('<string>$(PRODUCT_MODULE_NAME).ShareViewController</string>');
    expect(sharePlist).toContain('<key>NSExtensionActivationRule</key>');
    expect(sharePlist).toContain('<key>NSExtensionActivationSupportsFileWithMaxCount</key>');
    expect(sharePlist).toContain('<key>NSExtensionActivationSupportsImageWithMaxCount</key>');
    expect(sharePlist).toContain('<key>NSExtensionActivationSupportsMovieWithMaxCount</key>');
    expect(sharePlist).toContain('<key>NSExtensionActivationSupportsText</key>');
    expect(sharePlist).toContain('<key>NSExtensionActivationSupportsWebURLWithMaxCount</key>');
    expect(sharePlist).not.toContain('TRUEPREDICATE');
    expect(sharePlist).toContain('<key>NSFaceIDUsageDescription</key>');
    expect(sharePlist).toContain('<key>NSAllowsArbitraryLoads</key>\n    <false/>');

    const shareEnt = renderIosExtensionEntitlementsPlist(shareExt);
    expect(shareEnt).toContain('<string>group.com.tumbleweedlabs.outpost</string>');
    expect(shareEnt).toContain('<string>$(AppIdentifierPrefix)com.tumbleweedlabs.outpost</string>');

    const shareSwift = renderIosExtensionStubSwift(shareExt);
    expect(shareSwift).toContain('ShareViewController');
    expect(shareSwift).toContain('UIViewController');

    const sharePodfile = applyIosExtensionPodfileTarget("target 'Outpost' do\nend\n", shareExt);
    expect(sharePodfile).toContain(IOS_SHARE_EXTENSION_PODFILE_MARKER);
    expect(sharePodfile).toContain("target 'OutpostShareExtension' do");
    expect(sharePodfile).toContain("pod 'OutpostAuthStore/Core'");
    expect(sharePodfile).toContain("pod 'OutpostTus/Core'");
    expect(sharePodfile).toContain("pod 'OutpostTus/Transfers'");
    expect(sharePodfile).toContain("pod 'OutpostShare/Core'");
    expect(sharePodfile).not.toContain('use_expo_modules!');
    expect(applyIosExtensionPodfileTarget(sharePodfile, shareExt)).toBe(sharePodfile);

    const fpExt = prodConfigs.find((c) => c.extensionKey === 'fileProviderExtension')!;
    expect(fpExt.targetName).toBe('OutpostFileProvider');
    expect(fpExt.bundleIdentifier).toBe('com.tumbleweedlabs.outpost.file-provider');
    expect(fpExt.extensionPointIdentifier).toBe('com.apple.fileprovider-nonui');
    expect(fpExt.principalClass).toBe('$(PRODUCT_MODULE_NAME).FileProviderExtension');
    expect(fpExt.systemFrameworks).toEqual(['FileProvider', 'UniformTypeIdentifiers']);

    const fpPlist = renderIosExtensionInfoPlist(fpExt);
    expect(fpPlist).toContain('<key>CFBundleShortVersionString</key>\n  <string>$(MARKETING_VERSION)</string>');
    expect(fpPlist).toContain('<key>CFBundleVersion</key>\n  <string>$(CURRENT_PROJECT_VERSION)</string>');
    expect(fpPlist).toContain('<string>com.apple.fileprovider-nonui</string>');
    expect(fpPlist).toContain('<string>$(PRODUCT_MODULE_NAME).FileProviderExtension</string>');
    expect(fpPlist).toContain('<key>NSExtensionFileProviderSupportsEnumeration</key>\n    <true/>');
    expect(fpPlist).not.toContain('NSExtensionFileProviderDocumentGroup');
    expect(fpPlist).toContain('<key>NSAllowsArbitraryLoads</key>\n    <false/>');

    const fpSwift = renderIosExtensionStubSwift(fpExt);
    expect(fpSwift).toContain('NSFileProviderReplicatedExtension');
    expect(fpSwift).toContain('class FileProviderExtension: NSObject');
    expect(fpSwift).not.toMatch(/:\s*NSFileProviderExtension\b/);

    const fpPodfile = applyIosExtensionPodfileTarget("target 'Outpost' do\nend\n", fpExt);
    expect(fpPodfile).toContain(IOS_FILE_PROVIDER_PODFILE_MARKER);
    expect(fpPodfile).toContain("target 'OutpostFileProvider' do");
    expect(fpPodfile).toContain("pod 'OutpostAuthStore/Core'");
    expect(fpPodfile).toContain("pod 'OutpostTus/Core'");
    expect(fpPodfile).toContain("pod 'OutpostTus/Transfers'");
    expect(fpPodfile).toContain("pod 'OutpostFileProvider/Core'");
    expect(fpPodfile).not.toContain('use_expo_modules!');
    expect(applyIosExtensionPodfileTarget(fpPodfile, fpExt)).toBe(fpPodfile);

    // Real xcode pbxproj round-trip with helper + all 3 extensions enabled simultaneously.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const xcode = require('xcode') as {
      project(filepath: string): {
        parseSync(): {
          hash: {
            project: {
              objects: Record<string, Record<string, Record<string, unknown>>>;
            };
          };
          writeSync(): string;
        };
      };
    };

    const minimalFreshPbxproj = `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 54;
	objects = {

/* Begin PBXBuildFile section */
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
		13B07F961A680F5B00A75B9A /* OutpostDev.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = OutpostDev.app; sourceTree = BUILT_PRODUCTS_DIR; };
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
		13B07F8C1A680F5B00A75B9A /* Frameworks */ = {
			isa = PBXFrameworksBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
		83CBB9F61A601CBA00E9B192 = {
			isa = PBXGroup;
			children = (
				83CBBA001A601CBA00E9B192 /* Products */,
			);
			sourceTree = "<group>";
		};
		83CBBA001A601CBA00E9B192 /* Products */ = {
			isa = PBXGroup;
			children = (
				13B07F961A680F5B00A75B9A /* OutpostDev.app */,
			);
			name = Products;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		13B07F861A680F5B00A75B9A /* OutpostDev */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = 13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "OutpostDev" */;
			buildPhases = (
				13B07F8C1A680F5B00A75B9A /* Frameworks */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = OutpostDev;
			productName = OutpostDev;
			productReference = 13B07F961A680F5B00A75B9A /* OutpostDev.app */;
			productType = "com.apple.product-type.application";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		83CBB9F71A601CBA00E9B192 /* Project object */ = {
			isa = PBXProject;
			attributes = {
				LastUpgradeCheck = 1600;
			};
			buildConfigurationList = 83CBB9FA1A601CBA00E9B192 /* Build configuration list for PBXProject "OutpostDev" */;
			compatibilityVersion = "Xcode 12.0";
			mainGroup = 83CBB9F61A601CBA00E9B192;
			productRefGroup = 83CBBA001A601CBA00E9B192 /* Products */;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				13B07F861A680F5B00A75B9A /* OutpostDev */,
			);
		};
/* End PBXProject section */

/* Begin XCBuildConfiguration section */
		13B07F941A680F5B00A75B9A /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.dev";
			};
			name = Debug;
		};
		83CBBA201A601CBA00E9B192 /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
			};
			name = Debug;
		};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "OutpostDev" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				13B07F941A680F5B00A75B9A /* Debug */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Debug;
		};
		83CBB9FA1A601CBA00E9B192 /* Build configuration list for PBXProject "OutpostDev" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				83CBBA201A601CBA00E9B192 /* Debug */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Debug;
		};
/* End XCConfigurationList section */
	};
	rootObject = 83CBB9F71A601CBA00E9B192 /* Project object */;
}
`;

    const devHelper = buildIosHelperTargetConfig(devAll)!;
    const devExts = buildEnabledIosExtensionTargetConfigs(devAll, {});
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-multi-ext-pbx-'));
    try {
      const pbxprojPath = path.join(tmpDir, 'project.pbxproj');
      fs.writeFileSync(pbxprojPath, minimalFreshPbxproj, 'utf8');

      const project = xcode.project(pbxprojPath).parseSync();
      addIosHelperTargetToXcodeProject(project, devHelper, 'AB12CD34EF');
      for (const ext of devExts) {
        addIosExtensionTargetToXcodeProject(project, ext, 'AB12CD34EF', {
          version: '1.0.0',
          buildNumber: '77',
          helperTargetName: devHelper.targetName,
        });
      }
      // Idempotency check
      for (const ext of devExts) {
        addIosExtensionTargetToXcodeProject(project, ext, 'AB12CD34EF', {
          version: '1.0.0',
          buildNumber: '77',
          helperTargetName: devHelper.targetName,
        });
      }

      const serialized = project.writeSync();
      fs.writeFileSync(pbxprojPath, serialized, 'utf8');
      const reparsed = xcode.project(pbxprojPath).parseSync();
      const objs = reparsed.hash.project.objects;

      const hostTarget = objs.PBXNativeTarget?.['13B07F861A680F5B00A75B9A'];
      const hostDeps = (hostTarget?.dependencies as { value: string }[]) ?? [];
      expect(hostDeps).toHaveLength(3);

      // Single consolidated Copy Files phase with all 3 .appex products (no empty duplicates).
      const copyPhases = Object.entries(objs.PBXCopyFilesBuildPhase ?? {}).filter(
        ([k]) => !k.endsWith('_comment'),
      );
      expect(copyPhases).toHaveLength(1);
      const embeddedFiles = (copyPhases[0]?.[1]?.files as { value: string }[]) ?? [];
      expect(embeddedFiles).toHaveLength(3);
      for (const f of embeddedFiles) {
        expect(objs.PBXBuildFile?.[f.value]?.settings).toEqual({
          ATTRIBUTES: ['RemoveHeadersOnCopy'],
        });
      }

      // Check linked system frameworks on Share Extension and File Provider.
      const getLinkedFrameworks = (targetName: string): string[] => {
        const entry = Object.entries(objs.PBXNativeTarget ?? {}).find(
          ([k, v]) =>
            !k.endsWith('_comment') &&
            typeof v.name === 'string' &&
            v.name.replace(/^"(.*)"$/, '$1') === targetName,
        );
        const phases = (entry?.[1]?.buildPhases as { value: string }[]) ?? [];
        const names: string[] = [];
        for (const p of phases) {
          const fwPhase = objs.PBXFrameworksBuildPhase?.[p.value];
          if (!fwPhase) continue;
          for (const bf of (fwPhase.files as { value: string }[]) ?? []) {
            const buildFile = objs.PBXBuildFile?.[bf.value];
            const fileRef = buildFile ? objs.PBXFileReference?.[buildFile.fileRef as string] : null;
            if (fileRef?.name || fileRef?.path) {
              names.push(String(fileRef.name ?? fileRef.path).replace(/^"(.*)"$/, '$1'));
            }
          }
        }
        return names.sort();
      };

      expect(getLinkedFrameworks('OutpostDevFileProvider')).toEqual([
        'FileProvider.framework',
        'UniformTypeIdentifiers.framework',
      ]);
      expect(getLinkedFrameworks('OutpostDevShareExtension')).toEqual([
        'LocalAuthentication.framework',
        'UniformTypeIdentifiers.framework',
      ]);

      // Version parity on all 3 extension build configurations.
      const buildConfigs = Object.entries(objs.XCBuildConfiguration ?? {}).filter(
        ([k]) => !k.endsWith('_comment'),
      );
      for (const ext of devExts) {
        const extConfigs = buildConfigs.filter(
          ([, cfg]) =>
            (cfg.buildSettings as Record<string, string> | undefined)?.PRODUCT_BUNDLE_IDENTIFIER ===
            `"${ext.bundleIdentifier}"`,
        );
        expect(extConfigs.length).toBeGreaterThanOrEqual(2);
        for (const [, cfg] of extConfigs) {
          const bs = cfg.buildSettings as Record<string, string>;
          expect(bs.MARKETING_VERSION).toBe('"1.0.0"');
          expect(bs.CURRENT_PROJECT_VERSION).toBe('"77"');
          expect(bs.DEVELOPMENT_TEAM).toBe('AB12CD34EF');
          expect(bs.APPLICATION_EXTENSION_API_ONLY).toBe('YES');
          expect(bs.GENERATE_INFOPLIST_FILE).toBe('NO');
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Theme-aware iOS AppIcon asset catalog plugin', () => {
  it('stays in sync with all 14 design-token palettes and writes all 42 iOS appiconsets', () => {
    expect([...PALETTE_IDS]).toEqual([...TOKEN_PALETTE_IDS]);

    const sourceDir = path.resolve(__dirname, '..', 'assets', 'app-icons');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-app-icons-'));
    try {
      const written = writeOutpostAppIconSets(sourceDir, tmpDir);
      expect(written).toBe(42);

      // Primary AppIcon has Light + Dark luminosity entries.
      const primaryContents = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'AppIcon.appiconset', 'Contents.json'), 'utf8'),
      );
      expect(primaryContents.images).toHaveLength(2);
      expect(primaryContents.images[1].appearances).toEqual([
        { appearance: 'luminosity', value: 'dark' },
      ]);

      // Non-graphite palette gets -system, -light, and -dark sets.
      expect(fs.existsSync(path.join(tmpDir, 'AppIcon-cobalt-system.appiconset', 'Contents.json'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'AppIcon-cobalt-light.appiconset', 'Contents.json'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'AppIcon-cobalt-dark.appiconset', 'Contents.json'))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('iOS background mode and Android permission hygiene plugin', () => {
  it('configures iOS UIBackgroundModes, BGTaskSchedulerPermittedIdentifiers, Maps query schemes, and camera/photo/microphone usage strings idempotently', () => {
    const infoPlist = applyIosBackgroundAndPermissionInfoPlist({
      UIBackgroundModes: ['location'],
      BGTaskSchedulerPermittedIdentifiers: ['com.expo.modules.backgroundtask.processing'],
      LSApplicationQueriesSchemes: ['comgooglemaps'],
      NSMicrophoneUsageDescription: 'stale microphone string',
    });

    expect(IOS_ALLOWED_BACKGROUND_MODES).toEqual([
      'processing',
      'fetch',
      'audio',
      'remote-notification',
    ]);
    expect(infoPlist.UIBackgroundModes).toEqual([
      'processing',
      'fetch',
      'audio',
      'remote-notification',
    ]);
    expect(infoPlist.LSApplicationQueriesSchemes).toEqual(['comgooglemaps', 'waze']);
    expect(IOS_BACKGROUND_APP_REFRESH_TASK_IDENTIFIER).toBe(
      'com.tumbleweedlabs.outpost.background.refresh',
    );
    expect(IOS_BACKGROUND_PROCESSING_TASK_IDENTIFIER).toBe(
      'com.tumbleweedlabs.outpost.background.processing',
    );
    expect(IOS_BACKGROUND_TASK_IDENTIFIERS).toEqual([
      'com.tumbleweedlabs.outpost.background.refresh',
      'com.tumbleweedlabs.outpost.background.processing',
    ]);
    expect(infoPlist.BGTaskSchedulerPermittedIdentifiers).toEqual([
      'com.tumbleweedlabs.outpost.background.refresh',
      'com.tumbleweedlabs.outpost.background.processing',
    ]);
    expect(typeof infoPlist.NSCameraUsageDescription).toBe('string');
    expect(infoPlist.NSCameraUsageDescription).toMatch(/QR/i);
    expect(infoPlist.NSCameraUsageDescription).toMatch(/photo/i);
    expect(typeof infoPlist.NSPhotoLibraryUsageDescription).toBe('string');
    expect(infoPlist.NSPhotoLibraryUsageDescription).toMatch(/photo/i);
    // Contextual: only Drive video capture records sound.
    expect(infoPlist.NSMicrophoneUsageDescription).toBe(IOS_MICROPHONE_USAGE_DESCRIPTION);
    expect(infoPlist.NSMicrophoneUsageDescription).toMatch(/video/i);
    expect(infoPlist.NSMicrophoneUsageDescription).toMatch(/Drive/);

    // Idempotent when applied twice (no duplicate entries).
    const appliedAgain = applyIosBackgroundAndPermissionInfoPlist(infoPlist);
    expect(appliedAgain.UIBackgroundModes).toEqual([
      'processing',
      'fetch',
      'audio',
      'remote-notification',
    ]);
    expect(appliedAgain.LSApplicationQueriesSchemes).toEqual(['comgooglemaps', 'waze']);
    expect(appliedAgain.BGTaskSchedulerPermittedIdentifiers).toEqual([
      'com.tumbleweedlabs.outpost.background.refresh',
      'com.tumbleweedlabs.outpost.background.processing',
    ]);
  });

  it('strips restricted Android storage/media/phone permissions, emits tools:node=remove blockers, and declares ACTION_DIAL queries', () => {
    const dirtyManifest = createEmptyAndroidManifest();
    dirtyManifest.manifest['uses-permission'] = [
      { $: { 'android:name': 'android.permission.CAMERA' } },
      { $: { 'android:name': 'android.permission.READ_EXTERNAL_STORAGE' } },
      { $: { 'android:name': 'android.permission.MANAGE_EXTERNAL_STORAGE' } },
      { $: { 'android:name': 'android.permission.READ_MEDIA_IMAGES' } },
      { $: { 'android:name': 'android.permission.CALL_PHONE' } },
    ];
    dirtyManifest.manifest['uses-permission-sdk-23'] = [
      { $: { 'android:name': 'android.permission.WRITE_EXTERNAL_STORAGE' } },
    ];

    const cleaned = applyAndroidPermissionHygieneManifest(dirtyManifest);
    expect(cleaned.manifest.$['xmlns:tools']).toBe('http://schemas.android.com/tools');

    const usesPermissions = cleaned.manifest['uses-permission'] ?? [];
    const activePermissions = usesPermissions
      .filter((entry) => entry.$['tools:node'] !== 'remove')
      .map((entry) => entry.$['android:name']);
    const removedPermissions = usesPermissions
      .filter((entry) => entry.$['tools:node'] === 'remove')
      .map((entry) => entry.$['android:name']);

    expect(activePermissions).toEqual([
      'android.permission.CAMERA',
      ...ANDROID_REQUIRED_PERMISSIONS,
    ]);
    expect(activePermissions).toContain('android.permission.RUN_USER_INITIATED_JOBS');
    expect(activePermissions).toContain('android.permission.FOREGROUND_SERVICE_DATA_SYNC');
    expect(activePermissions).toContain('android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK');
    for (const blocked of ANDROID_BLOCKED_PERMISSIONS) {
      expect(activePermissions).not.toContain(blocked);
      expect(removedPermissions).toContain(blocked);
    }
    const usesSdk23 = cleaned.manifest['uses-permission-sdk-23'] ?? [];
    for (const blocked of ANDROID_BLOCKED_PERMISSIONS) {
      expect(
        usesSdk23.some(
          (entry) =>
            entry.$['android:name'] === blocked && entry.$['tools:node'] === 'remove',
        ),
      ).toBe(true);
    }

    const queryIntents = cleaned.manifest.queries?.[0]?.intent ?? [];
    const hasDialTel = queryIntents.some(
      (intent) =>
        intent.action?.[0]?.$['android:name'] === 'android.intent.action.DIAL' &&
        intent.data?.[0]?.$['android:scheme'] === 'tel',
    );
    const hasSmsTo = queryIntents.some(
      (intent) =>
        intent.action?.[0]?.$['android:name'] === 'android.intent.action.SENDTO' &&
        intent.data?.[0]?.$['android:scheme'] === 'smsto',
    );
    const hasMailTo = queryIntents.some(
      (intent) =>
        intent.action?.[0]?.$['android:name'] === 'android.intent.action.SENDTO' &&
        intent.data?.[0]?.$['android:scheme'] === 'mailto',
    );
    const hasGeo = queryIntents.some(
      (intent) =>
        intent.action?.[0]?.$['android:name'] === 'android.intent.action.VIEW' &&
        intent.data?.[0]?.$['android:scheme'] === 'geo',
    );
    expect(hasDialTel).toBe(true);
    expect(hasSmsTo).toBe(true);
    expect(hasMailTo).toBe(true);
    expect(hasGeo).toBe(true);

    // Idempotent when applied twice (no duplicate blockers or queries).
    const cleanedAgain = applyAndroidPermissionHygieneManifest(cleaned);
    expect(cleanedAgain.manifest['uses-permission']).toHaveLength(usesPermissions.length);
    expect(cleanedAgain.manifest.queries?.[0]?.intent).toHaveLength(queryIntents.length);
  });

  it('evaluates app.config.ts end-to-end: background audio, contextual microphone string, and Android transfer/media permissions with restricted permissions still blocked', async () => {
    const mobileRoot = path.resolve(__dirname, '..');
    const prevVariant = process.env.APP_VARIANT;
    try {
      process.env.APP_VARIANT = 'production';
      // Evaluate app.config.ts directly inside Jest's VM so APP_VARIANT is respected
      // (@expo/require-utils runs getConfig in the host Node context outside Jest's process.env;
      // check-manifest.js still exercises getConfig end-to-end in Node).
      const rawConfig = appConfig({
        config: {},
        projectRoot: mobileRoot,
        staticConfigPath: null,
        packageJsonPath: path.join(mobileRoot, 'package.json'),
      }) as ExportedConfig;
      const exp = withPlugins(
        {
          ...rawConfig,
          _internal: { ...rawConfig._internal, projectRoot: mobileRoot },
        },
        (rawConfig.plugins ?? []) as Parameters<typeof withPlugins>[1],
      ) as ExportedConfig;

      expect(exp.ios?.bundleIdentifier).toBe('com.tumbleweedlabs.outpost');

      const infoPlistMod = exp.mods?.ios?.infoPlist;
      expect(typeof infoPlistMod).toBe('function');
      const infoPlistRes = await infoPlistMod!({
        ...exp,
        modRequest: {
          projectRoot: mobileRoot,
          platformProjectRoot: path.join(mobileRoot, 'ios'),
          projectName: 'Outpost',
          platform: 'ios',
          modName: 'infoPlist',
          introspect: false,
        },
        modResults: {},
        modRawConfig: exp,
      });
      // expo-audio/expo-video plugins run too; their microphonePermission:false
      // must not strip Outpost's contextual Drive video-capture string.
      expect(infoPlistRes.modResults.UIBackgroundModes).toHaveLength(
        IOS_ALLOWED_BACKGROUND_MODES.length,
      );
      expect(infoPlistRes.modResults.UIBackgroundModes).toEqual(
        expect.arrayContaining([...IOS_ALLOWED_BACKGROUND_MODES]),
      );
      expect(infoPlistRes.modResults.LSApplicationQueriesSchemes).toEqual(
        expect.arrayContaining(['comgooglemaps', 'waze']),
      );
      expect(infoPlistRes.modResults.BGTaskSchedulerPermittedIdentifiers).toEqual(
        expect.arrayContaining([...IOS_BACKGROUND_TASK_IDENTIFIERS]),
      );
      expect(infoPlistRes.modResults.BGTaskSchedulerPermittedIdentifiers).not.toContain(
        'com.expo.modules.backgroundtask.processing',
      );
      expect(infoPlistRes.modResults.NSCameraUsageDescription).toBeTruthy();
      expect(infoPlistRes.modResults.NSPhotoLibraryUsageDescription).toBeTruthy();
      expect(infoPlistRes.modResults.NSMicrophoneUsageDescription).toBe(
        IOS_MICROPHONE_USAGE_DESCRIPTION,
      );

      const entitlementsMod = exp.mods?.ios?.entitlements;
      expect(typeof entitlementsMod).toBe('function');
      const entitlementsRes = await entitlementsMod!({
        ...exp,
        modRequest: {
          projectRoot: mobileRoot,
          platformProjectRoot: path.join(mobileRoot, 'ios'),
          projectName: 'Outpost',
          platform: 'ios',
          modName: 'entitlements',
          introspect: false,
        },
        modResults: {},
        modRawConfig: exp,
      });
      // Default entitlement is 'development'; Xcode switches it to 'production' on
      // distribution archive export while keeping local Debug device signing valid.
      expect(entitlementsRes.modResults['aps-environment']).toBe('development');

      const manifestMod = exp.mods?.android?.manifest;
      expect(typeof manifestMod).toBe('function');
      const manifestRes = await manifestMod!({
        ...exp,
        modRequest: {
          projectRoot: mobileRoot,
          platformProjectRoot: path.join(mobileRoot, 'android'),
          projectName: 'Outpost',
          platform: 'android',
          modName: 'manifest',
          introspect: false,
        },
        modResults: createEmptyAndroidManifest(),
        modRawConfig: exp,
      });

      const usesPermissions = manifestRes.modResults.manifest['uses-permission'] ?? [];
      const activeNames = usesPermissions
        .filter((entry) => entry.$['tools:node'] !== 'remove')
        .map((entry) => entry.$['android:name']);
      const removedNames = usesPermissions
        .filter((entry) => entry.$['tools:node'] === 'remove')
        .map((entry) => entry.$['android:name']);

      expect(activeNames).not.toContain('android.permission.READ_EXTERNAL_STORAGE');
      expect(activeNames).not.toContain('android.permission.WRITE_EXTERNAL_STORAGE');
      expect(activeNames).not.toContain('android.permission.MANAGE_EXTERNAL_STORAGE');
      expect(activeNames).not.toContain('android.permission.READ_MEDIA_IMAGES');
      expect(activeNames).not.toContain('android.permission.CALL_PHONE');
      expect(activeNames).not.toContain('android.permission.RECORD_AUDIO');
      expect(removedNames).toContain('android.permission.READ_EXTERNAL_STORAGE');
      expect(removedNames).toContain('android.permission.MANAGE_EXTERNAL_STORAGE');
      expect(removedNames).toContain('android.permission.RECORD_AUDIO');
      for (const required of ANDROID_REQUIRED_PERMISSIONS) {
        expect(activeNames).toContain(required);
      }
      const services =
        manifestRes.modResults.manifest.application?.[0]?.service ?? [];
      expect(
        services.some(
          (service) =>
            service.$['android:name'] === 'expo.modules.audio.service.AudioControlsService' &&
            service.$['android:foregroundServiceType'] === 'mediaPlayback',
        ),
      ).toBe(true);
      expect(
        services.some(
          (service) =>
            service.$['android:name'] === ANDROID_PUSH_SERVICE_NAME &&
            service.$['android:exported'] === 'false' &&
            service['intent-filter']?.some(
              (filter) =>
                (filter.$ as Record<string, string | undefined> | undefined)?.[
                  'android:priority'
                ] === String(ANDROID_PUSH_SERVICE_PRIORITY) &&
                filter.action?.some(
                  (action) => action.$['android:name'] === ANDROID_FIREBASE_MESSAGING_ACTION,
                ),
            ),
        ),
      ).toBe(true);

      const queryIntents = manifestRes.modResults.manifest.queries?.[0]?.intent ?? [];
      expect(
        queryIntents.some(
          (intent) =>
            intent.action?.[0]?.$['android:name'] === 'android.intent.action.DIAL' &&
            intent.data?.[0]?.$['android:scheme'] === 'tel',
        ),
      ).toBe(true);
    } finally {
      if (prevVariant === undefined) {
        delete process.env.APP_VARIANT;
      } else {
        process.env.APP_VARIANT = prevVariant;
      }
    }
  });
});

describe('Android R8/ProGuard keep rules plugin', () => {
  it('appends RoomDatabase no-arg constructor and background refresh worker/consumer keep rules idempotently', () => {
    const base = '# Default rules\n-keep class com.swmansion.reanimated.** { *; }\n';
    const first = applyAndroidProguardRules(base);
    expect(first).toContain(ANDROID_PROGUARD_RULES_MARKER);
    expect(first).toContain('-keep class * extends androidx.room.RoomDatabase {');
    expect(first).toContain('<init>();');
    expect(first).toContain(
      '-keep class com.tumbleweedlabs.outpost.backgroundrefresh.OutpostBackgroundRefreshConsumer { *; }',
    );
    expect(first).toContain(
      '-keep class com.tumbleweedlabs.outpost.backgroundrefresh.OutpostBackgroundRefreshWorker { *; }',
    );

    const second = applyAndroidProguardRules(first);
    expect(second).toBe(first);
  });
});

describe('Android Firebase push config plugin', () => {
  it('registers OutpostFirebaseMessagingService at manifest priority 0 idempotently (outranking expo-notifications -1)', () => {
    const base = createEmptyAndroidManifest();
    const once = applyAndroidPushMessagingServiceManifest(base);
    const services = once.manifest.application?.[0]?.service ?? [];
    const pushServices = services.filter(
      (svc) => svc.$['android:name'] === ANDROID_PUSH_SERVICE_NAME,
    );
    expect(pushServices).toHaveLength(1);
    expect(pushServices[0]?.$['android:exported']).toBe('false');
    expect(
      (
        pushServices[0]?.['intent-filter']?.[0]?.$ as
          | Record<string, string | undefined>
          | undefined
      )?.['android:priority'],
    ).toBe('0');
    expect(
      pushServices[0]?.['intent-filter']?.[0]?.action?.[0]?.$?.['android:name'],
    ).toBe(ANDROID_FIREBASE_MESSAGING_ACTION);

    const twice = applyAndroidPushMessagingServiceManifest(once);
    const servicesAfterSecond = (twice.manifest.application?.[0]?.service ?? []).filter(
      (svc) => svc.$['android:name'] === ANDROID_PUSH_SERVICE_NAME,
    );
    expect(servicesAfterSecond).toHaveLength(1);
  });

  it('skips missing google-services.json in local dev builds, enforces when OUTPOST_REQUIRE_GOOGLE_SERVICES=1, and wires Gradle when present', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-android-push-'));
    try {
      // Optional by default when absent.
      expect(
        resolveGoogleServicesFilePath({
          projectRoot: tmpDir,
          variant: 'development',
          env: {},
        }),
      ).toBeNull();

      // Required when OUTPOST_REQUIRE_GOOGLE_SERVICES=1.
      expect(() =>
        resolveGoogleServicesFilePath({
          projectRoot: tmpDir,
          variant: 'production',
          env: { OUTPOST_REQUIRE_GOOGLE_SERVICES: '1' },
        }),
      ).toThrow(/google-services\.json/i);

      // Present file validates package match and resolves cleanly.
      const gsPath = path.join(tmpDir, 'google-services.json');
      const validJson = JSON.stringify({
        project_info: { project_id: 'outpost-test' },
        client: [
          {
            client_info: {
              android_client_info: { package_name: 'com.tumbleweedlabs.outpost' },
            },
          },
        ],
      });
      fs.writeFileSync(gsPath, validJson, 'utf8');

      expect(
        resolveGoogleServicesFilePath({
          projectRoot: tmpDir,
          variant: 'production',
          env: { OUTPOST_REQUIRE_GOOGLE_SERVICES: '1' },
        }),
      ).toBe(gsPath);

      expect(() =>
        validateGoogleServicesJson(validJson, 'com.tumbleweedlabs.outpost'),
      ).not.toThrow();
      expect(() =>
        validateGoogleServicesJson(validJson, 'com.tumbleweedlabs.outpost.dev'),
      ).toThrow(/com\.tumbleweedlabs\.outpost\.dev/);

      const projectGradle = 'buildscript {\n  dependencies {\n    classpath("com.android.tools.build:gradle")\n  }\n}\n';
      const patchedProject = applyGoogleServicesProjectGradle(projectGradle);
      expect(patchedProject).toContain(ANDROID_GOOGLE_SERVICES_CLASSPATH);
      expect(applyGoogleServicesProjectGradle(patchedProject)).toBe(patchedProject);

      const appGradle = 'apply plugin: "com.android.application"\n';
      const patchedApp = applyGoogleServicesAppGradle(appGradle);
      expect(patchedApp).toContain(ANDROID_GOOGLE_SERVICES_PLUGIN);
      expect(applyGoogleServicesAppGradle(patchedApp)).toBe(patchedApp);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Default Mail App mailto: intent-filter & Info.plist plugin (#1238)', () => {
  it('registers Android ACTION_SENDTO and ACTION_VIEW mailto: intent filters idempotently on MainActivity', () => {
    const manifest = applyAndroidIdentityManifest(createEmptyAndroidManifest());
    const mainActivity = manifest.manifest.application?.[0]?.activity?.find(
      (act) => act.$['android:name'] === '.MainActivity',
    );
    expect(mainActivity).toBeDefined();

    const filters = mainActivity?.['intent-filter'] ?? [];
    for (const actionName of ANDROID_MAILTO_INTENT_ACTIONS) {
      const matching = filters.filter(
        (filter) =>
          (filter.action ?? []).some((a) => a.$['android:name'] === actionName) &&
          (filter.data ?? []).some((d) => d.$['android:scheme'] === 'mailto') &&
          (filter.category ?? []).some(
            (c) => c.$['android:name'] === 'android.intent.category.DEFAULT',
          ) &&
          (filter.category ?? []).some(
            (c) => c.$['android:name'] === 'android.intent.category.BROWSABLE',
          ),
      );
      expect(matching).toHaveLength(1);
    }

    // Applying twice stays deduplicated and preserves MAIN/LAUNCHER filter
    const twice = applyAndroidIdentityManifest(manifest);
    const secondActivity = twice.manifest.application?.[0]?.activity?.find(
      (act) => act.$['android:name'] === '.MainActivity',
    );
    expect(secondActivity?.['intent-filter']).toHaveLength(filters.length);
    expect(
      (secondActivity?.['intent-filter'] ?? []).some((filter) =>
        (filter.action ?? []).some((a) => a.$['android:name'] === 'android.intent.action.MAIN'),
      ),
    ).toBe(true);
  });

  it('normalizes Android MainActivity ACTION_SENDTO mailto: intents to ACTION_VIEW idempotently (#1250)', () => {
    const sampleMainActivity = [
      'package com.tumbleweedlabs.outpost',
      '',
      'import android.os.Build',
      'import android.os.Bundle',
      'import com.facebook.react.ReactActivity',
      '',
      'class MainActivity : ReactActivity() {',
      '  override fun onCreate(savedInstanceState: Bundle?) {',
      '    setTheme(R.style.AppTheme);',
      '    super.onCreate(null)',
      '  }',
      '}',
      '',
    ].join('\n');

    const once = applyAndroidMainActivityMailtoSendTo(sampleMainActivity);
    expect(once).toContain('import android.content.Intent');
    expect(once).toContain('normalizeMailtoSendToIntent(intent)');
    expect(once).toContain('incoming?.action == Intent.ACTION_SENDTO');
    expect(once).toContain('incoming.data?.scheme.equals("mailto", ignoreCase = true)');
    expect(once).toContain('incoming.action = Intent.ACTION_VIEW');
    expect(once).toContain('override fun onNewIntent(intent: Intent)');
    // Cold-start normalization runs before super.onCreate(null)
    expect(once.indexOf('normalizeMailtoSendToIntent(intent)')).toBeLessThan(
      once.indexOf('super.onCreate(null)'),
    );

    // Idempotent on repeated prebuild runs
    expect(applyAndroidMainActivityMailtoSendTo(once)).toBe(once);
  });

  it('strips stale mailto CFBundleURLTypes entry when iosMailClient is disabled', () => {
    const manifest = loadIdentityManifest();
    const prod = resolveIdentity(manifest, 'production', {});
    const withStaleMailto = {
      CFBundleURLTypes: [
        {
          CFBundleURLName: 'com.tumbleweedlabs.outpost',
          CFBundleURLSchemes: ['com.tumbleweedlabs.outpost'],
        },
        {
          CFBundleURLName: 'com.tumbleweedlabs.outpost.mailto',
          CFBundleURLSchemes: ['mailto'],
        },
      ],
    };
    const cleaned = applyIosIdentityInfoPlist(withStaleMailto, prod, {});
    expect(cleaned.OutpostMailClientEnabled).toBe(false);
    expect(
      (cleaned.CFBundleURLTypes ?? []).some((e) => e.CFBundleURLSchemes?.includes('mailto')),
    ).toBe(false);
    expect(
      (cleaned.CFBundleURLTypes ?? []).some((e) =>
        e.CFBundleURLSchemes?.includes('com.tumbleweedlabs.outpost'),
      ),
    ).toBe(true);
  });
});

describe('OS .ics, .vcf, and webcal:// import/subscription plugin declarations (#1240)', () => {
  it('declares iOS CFBundleDocumentTypes with LSHandlerRank=Alternate and keeps LSSupportsOpeningDocumentsInPlace=false idempotently', () => {
    const manifest = loadIdentityManifest();
    const prod = resolveIdentity(manifest, 'production', {});

    const once = applyIosIdentityInfoPlist({}, prod, {});
    expect(once.LSSupportsOpeningDocumentsInPlace).toBe(false);
    const docTypes = (once.CFBundleDocumentTypes ?? []) as {
      CFBundleTypeName?: string;
      LSHandlerRank?: string;
      LSItemContentTypes?: string[];
    }[];
    expect(docTypes).toHaveLength(2);

    const icsEntry = docTypes.find((entry) =>
      entry.LSItemContentTypes?.includes('public.calendar-event'),
    );
    expect(icsEntry).toBeDefined();
    expect(icsEntry?.LSHandlerRank).toBe('Alternate');
    expect(icsEntry?.LSItemContentTypes).toEqual(
      expect.arrayContaining(['public.calendar-event', 'com.apple.ical.ics']),
    );

    const vcfEntry = docTypes.find((entry) =>
      entry.LSItemContentTypes?.includes('public.vcard'),
    );
    expect(vcfEntry).toBeDefined();
    expect(vcfEntry?.LSHandlerRank).toBe('Alternate');

    // Re-applying stays idempotent and repairs any incorrect rank back to Alternate.
    const twice = applyIosIdentityInfoPlist(
      {
        CFBundleDocumentTypes: [
          {
            CFBundleTypeName: 'iCalendar Event',
            LSHandlerRank: 'Owner',
            LSItemContentTypes: ['public.calendar-event'],
          },
        ],
      },
      prod,
      {},
    );
    const repairedDocs = (twice.CFBundleDocumentTypes ?? []) as {
      LSHandlerRank?: string;
      LSItemContentTypes?: string[];
    }[];
    expect(repairedDocs).toHaveLength(2);
    const repairedIcs = repairedDocs.find((entry) =>
      entry.LSItemContentTypes?.includes('public.calendar-event'),
    );
    expect(repairedIcs?.LSHandlerRank).toBe('Alternate');
    expect(repairedIcs?.LSItemContentTypes).toEqual(
      expect.arrayContaining(['public.calendar-event', 'com.apple.ical.ics']),
    );
  });

  it('registers Android ACTION_VIEW intent filters for text/calendar, text/vcard, text/x-vcard, webcal://, and webcals:// idempotently', () => {
    const manifest = applyAndroidIdentityManifest(createEmptyAndroidManifest());
    const mainActivity = manifest.manifest.application?.[0]?.activity?.find(
      (act) => act.$['android:name'] === '.MainActivity',
    );
    const filters = mainActivity?.['intent-filter'] ?? [];

    for (const mimeType of ANDROID_IMPORT_MIME_TYPES) {
      const matching = filters.filter(
        (filter) =>
          (filter.action ?? []).some((a) => a.$['android:name'] === 'android.intent.action.VIEW') &&
          (filter.data ?? []).some((d) => d.$['android:mimeType'] === mimeType) &&
          (filter.category ?? []).some(
            (c) => c.$['android:name'] === 'android.intent.category.DEFAULT',
          ),
      );
      expect(matching).toHaveLength(1);
    }

    for (const scheme of ANDROID_WEBCAL_SCHEMES) {
      const matching = filters.filter(
        (filter) =>
          (filter.action ?? []).some((a) => a.$['android:name'] === 'android.intent.action.VIEW') &&
          (filter.data ?? []).some((d) => d.$['android:scheme'] === scheme) &&
          (filter.category ?? []).some(
            (c) => c.$['android:name'] === 'android.intent.category.DEFAULT',
          ) &&
          (filter.category ?? []).some(
            (c) => c.$['android:name'] === 'android.intent.category.BROWSABLE',
          ),
      );
      expect(matching).toHaveLength(1);
    }

    const twice = applyAndroidIdentityManifest(manifest);
    const secondFilters =
      twice.manifest.application?.[0]?.activity?.find(
        (act) => act.$['android:name'] === '.MainActivity',
      )?.['intent-filter'] ?? [];
    expect(secondFilters).toHaveLength(filters.length);
  });

  it('appends SPM subspec support to Podfile idempotently without flattening split targets', () => {
    const basePodfile = "platform :ios, '16.4'\ntarget 'OutpostDev' do\nend\n";
    const once = applyIosSpmSubspecSupportToPodfile(basePodfile);
    expect(once).toContain(IOS_SPM_SUBSPEC_PODFILE_MARKER);
    expect(once).toContain('::SPMManager.class_eval');
    expect(once).toContain('split_targets');
    expect(once).toContain('depends_on_split');
    expect(once).toContain("settings.delete('CONFIGURATION_BUILD_DIR')");
    expect(once).toContain("settings['SWIFT_INCLUDE_PATHS']");

    const twice = applyIosSpmSubspecSupportToPodfile(once);
    expect(twice).toBe(once);
  });
});
