import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AndroidManifest, ExportedConfig } from '@expo/config-plugins';
import { getConfig } from 'expo/config';
import { paletteIds as TOKEN_PALETTE_IDS } from '@outpost/design-tokens';

import {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_PROGUARD_RULES_MARKER,
  ANDROID_REQUIRED_PERMISSIONS,
  IOS_BACKGROUND_MAIL_TASK_IDENTIFIER,
  IOS_MICROPHONE_USAGE_DESCRIPTION,
  PALETTE_IDS,
  applyAndroidBackupExclusionManifest,
  applyAndroidNetworkSecurityManifest,
  applyAndroidPermissionHygieneManifest,
  applyAndroidProguardRules,
  applyIosBackgroundAndPermissionInfoPlist,
  applyIosBackupExclusionToAppDelegate,
  applyIosHelperPodfileTarget,
  applyIosIdentityEntitlements,
  applyIosIdentityInfoPlist,
  buildIosHelperTargetConfig,
  loadIdentityManifest,
  renderAndroidBackupRules,
  renderAndroidDataExtractionRules,
  renderAndroidDebugNetworkSecurityConfig,
  renderAndroidNetworkSecurityConfig,
  renderIosBackupExclusionSwift,
  renderIosHelperStubSwift,
  renderIosHelperTargetEntitlementsPlist,
  renderIosHelperTargetInfoPlist,
  resolveIdentity,
  resolveVariantName,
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
  });

  it('rejects unknown APP_VARIANT values and malformed APPLE_TEAM_ID overrides', () => {
    expect(() => resolveVariantName('staging')).toThrow(/APP_VARIANT/);

    const manifest = loadIdentityManifest();
    expect(() =>
      resolveIdentity(manifest, 'development', { APPLE_TEAM_ID: 'bad-id' }),
    ).toThrow(/Team ID/i);

    const withTeam = resolveIdentity(manifest, 'production', { APPLE_TEAM_ID: 'AB12CD34EF' });
    expect(withTeam.iosTeamId).toBe('AB12CD34EF');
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
      UIBackgroundModes: [],
      BGTaskSchedulerPermittedIdentifiers: [],
      LSApplicationQueriesSchemes: ['comgooglemaps'],
      NSMicrophoneUsageDescription: 'stale microphone string',
    });

    expect(infoPlist.UIBackgroundModes).toEqual(['processing', 'audio']);
    expect(infoPlist.LSApplicationQueriesSchemes).toEqual(['comgooglemaps', 'waze']);
    expect(infoPlist.BGTaskSchedulerPermittedIdentifiers).toEqual([
      IOS_BACKGROUND_MAIL_TASK_IDENTIFIER,
    ]);
    expect(IOS_BACKGROUND_MAIL_TASK_IDENTIFIER).toBe(
      'com.expo.modules.backgroundtask.processing',
    );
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
    expect(appliedAgain.UIBackgroundModes).toEqual(['processing', 'audio']);
    expect(appliedAgain.LSApplicationQueriesSchemes).toEqual(['comgooglemaps', 'waze']);
    expect(appliedAgain.BGTaskSchedulerPermittedIdentifiers).toEqual([
      'com.expo.modules.backgroundtask.processing',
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
      const { exp: rawExp } = getConfig(mobileRoot, {
        skipSDKVersionRequirement: true,
        isPublicConfig: false,
        isModdedConfig: true,
      });
      const exp = rawExp as ExportedConfig;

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
      expect(infoPlistRes.modResults.UIBackgroundModes).toEqual(['processing', 'audio']);
      expect(infoPlistRes.modResults.LSApplicationQueriesSchemes).toEqual(
        expect.arrayContaining(['comgooglemaps', 'waze']),
      );
      expect(infoPlistRes.modResults.BGTaskSchedulerPermittedIdentifiers).toContain(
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
      expect(entitlementsRes.modResults['aps-environment']).toBeUndefined();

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
  it('appends RoomDatabase no-arg constructor keep rule idempotently', () => {
    const base = '# Default rules\n-keep class com.swmansion.reanimated.** { *; }\n';
    const first = applyAndroidProguardRules(base);
    expect(first).toContain(ANDROID_PROGUARD_RULES_MARKER);
    expect(first).toContain('-keep class * extends androidx.room.RoomDatabase {');
    expect(first).toContain('<init>();');

    const second = applyAndroidProguardRules(first);
    expect(second).toBe(first);
  });
});
