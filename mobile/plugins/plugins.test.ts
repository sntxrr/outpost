import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AndroidManifest } from '@expo/config-plugins';
import { paletteIds as TOKEN_PALETTE_IDS } from '@outpost/design-tokens';

import {
  PALETTE_IDS,
  applyAndroidBackupExclusionManifest,
  applyAndroidNetworkSecurityManifest,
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
