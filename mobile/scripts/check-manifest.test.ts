/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ANDROID_REQUIRED_PERMISSIONS,
  applyIosBackgroundAndPermissionInfoPlist,
  loadIdentityManifest,
  type IdentityManifest,
} from '../plugins';
import {
  validateAndroidManifestPermissions,
  validateNativeModuleAndroidManifest,
  validateAndroidNetworkSecurityXml,
  validateBackupExclusionXml,
  validateGoogleServicesConfig,
  validateIosBackupExclusionSwift,
  validateIosWave1InfoPlist,
  validateManifestInvariants,
  validateStandaloneDependencies,
} from './check-manifest';

function cloneManifest(): IdentityManifest {
  return JSON.parse(JSON.stringify(loadIdentityManifest())) as IdentityManifest;
}

describe('check-manifest drift guard', () => {
  it('passes all manifest, config, backup, Android CA, and dependency checks via CLI', () => {
    const scriptPath = path.resolve(__dirname, 'check-manifest.js');
    const output = execFileSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
    });
    expect(output).toContain('mobile manifest check passed');
  });

  it('passes OUTPOST_REQUIRE_TEAM_ID=1 with iosTeamId configured and rejects null iosTeamId when required', () => {
    const scriptPath = path.resolve(__dirname, 'check-manifest.js');
    const result = spawnSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
      env: { ...process.env, OUTPOST_REQUIRE_TEAM_ID: '1' },
    });
    expect(result.status).toBe(0);

    const base = cloneManifest();
    const drifted: IdentityManifest = {
      ...base,
      publisher: { ...base.publisher, iosTeamId: null },
    };
    const errors = validateManifestInvariants(drifted, { requireTeamId: true });
    expect(errors.some((err: string) => err.includes('iosTeamId'))).toBe(true);
  });

  it('verifies standalone mobile dependency resolution without web/', () => {
    const mobileRoot = path.resolve(__dirname, '..');
    expect(validateStandaloneDependencies(mobileRoot)).toEqual([]);
  });

  it('rejects missing pushRelay.url, disabled notificationServiceExtension, disabled shareExtension, disabled fileProviderExtension, or non-hyphenated extension bundle IDs', () => {
    const drifted = cloneManifest() as unknown as Record<string, unknown>;
    (drifted.pushRelay as Record<string, unknown>).url = null;
    const prodTargets = (
      (drifted.variants as Record<string, Record<string, unknown>>).production?.ios as Record<
        string,
        unknown
      >
    ).targets as Record<string, Record<string, unknown>>;
    prodTargets.notificationServiceExtension!.enabled = false;
    prodTargets.shareExtension!.enabled = false;
    prodTargets.fileProviderExtension!.enabled = false;
    prodTargets.fileProviderExtension!.bundleIdentifier =
      'com.tumbleweedlabs.outpost.fileProvider';

    const errors = validateManifestInvariants(drifted as unknown as IdentityManifest);
    expect(errors.some((err: string) => err.includes('pushRelay.url'))).toBe(true);
    expect(errors.some((err: string) => err.includes('notificationServiceExtension'))).toBe(true);
    expect(errors.some((err: string) => err.includes('shareExtension'))).toBe(true);
    expect(errors.some((err: string) => err.includes('fileProviderExtension.enabled'))).toBe(true);
    expect(errors.some((err: string) => err.includes('fileProviderExtension.bundleIdentifier'))).toBe(
      true,
    );
  });

  it('validates committed boolean entitlement flags (iosNotificationFiltering and iosMailClient)', () => {
    const enabled = cloneManifest();
    const enabledCopy: IdentityManifest = {
      ...enabled,
      entitlements: {
        iosNotificationFiltering: true,
        iosMailClient: true,
      },
    };
    expect(validateManifestInvariants(enabledCopy)).toEqual([]);

    const missing = cloneManifest() as unknown as Record<string, unknown>;
    delete missing.entitlements;
    const missingErrors = validateManifestInvariants(missing as unknown as IdentityManifest);
    expect(missingErrors.some((err: string) => err.includes('iosNotificationFiltering'))).toBe(
      true,
    );
    expect(missingErrors.some((err: string) => err.includes('iosMailClient'))).toBe(true);

    const nonBoolean = cloneManifest() as unknown as Record<string, unknown>;
    nonBoolean.entitlements = {
      iosNotificationFiltering: '1',
      iosMailClient: 0,
    };
    const typeErrors = validateManifestInvariants(nonBoolean as unknown as IdentityManifest);
    expect(typeErrors.some((err: string) => err.includes('iosNotificationFiltering'))).toBe(true);
    expect(typeErrors.some((err: string) => err.includes('iosMailClient'))).toBe(true);
  });

  it('enforces google-services.json when OUTPOST_REQUIRE_GOOGLE_SERVICES=1 and accepts a production-only file for production builds', () => {
    const manifest = loadIdentityManifest();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-check-gs-'));
    try {
      const missingErrors = validateGoogleServicesConfig({
        mobileRoot: tmpDir,
        manifest,
        requireGoogleServices: true,
        env: { OUTPOST_REQUIRE_GOOGLE_SERVICES: '1' },
      });
      expect(missingErrors.some((err: string) => /google-services\.json/i.test(err))).toBe(true);

      const prodOnlyFile = path.join(tmpDir, 'google-services.json');
      fs.writeFileSync(
        prodOnlyFile,
        JSON.stringify({
          project_info: { project_id: 'outpost-prod' },
          client: [
            {
              client_info: {
                android_client_info: { package_name: 'com.tumbleweedlabs.outpost' },
              },
            },
          ],
        }),
        'utf8',
      );

      expect(
        validateGoogleServicesConfig({
          mobileRoot: tmpDir,
          manifest,
          requireGoogleServices: true,
          env: { APP_VARIANT: 'production', OUTPOST_REQUIRE_GOOGLE_SERVICES: '1' },
        }),
      ).toEqual([]);

      expect(
        validateGoogleServicesConfig({
          mobileRoot: tmpDir,
          manifest,
          requireGoogleServices: true,
          env: { OUTPOST_REQUIRE_GOOGLE_SERVICES: '1' },
        }),
      ).toEqual([]);

      const wrongVariantErrors = validateGoogleServicesConfig({
        mobileRoot: tmpDir,
        manifest,
        requireGoogleServices: true,
        env: { APP_VARIANT: 'development', OUTPOST_REQUIRE_GOOGLE_SERVICES: '1' },
      });
      expect(
        wrongVariantErrors.some((err: string) => err.includes('com.tumbleweedlabs.outpost.dev')),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects a manifest where a target App Group or Keychain group drifts from its variant', () => {
    const drifted = cloneManifest() as unknown as Record<string, unknown>;
    const dev = (drifted.variants as Record<string, Record<string, unknown>>).development;
    const ios = dev?.ios as Record<string, unknown>;
    const targets = ios.targets as Record<string, Record<string, unknown>>;
    targets.authRefreshHelper!.appGroup = 'group.com.wrong.app';
    targets.authRefreshHelper!.keychainAccessGroup = 'custom.wrong.keychain';

    const errors = validateManifestInvariants(drifted as unknown as IdentityManifest);
    expect(errors.some((err: string) => err.includes('appGroup'))).toBe(true);
    expect(errors.some((err: string) => err.includes('keychainAccessGroup'))).toBe(true);
  });

  it('rejects any testOnly helper target enabled in production', () => {
    const drifted = cloneManifest() as unknown as Record<string, unknown>;
    const prod = (drifted.variants as Record<string, Record<string, unknown>>).production;
    const ios = prod?.ios as Record<string, unknown>;
    const targets = ios.targets as Record<string, Record<string, unknown>>;
    targets.authRefreshHelper = {
      name: 'OutpostAuthRefreshHelper',
      bundleIdentifier: 'com.tumbleweedlabs.outpost.auth-refresh-helper',
      appGroup: 'group.com.tumbleweedlabs.outpost',
      keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
      testOnly: true,
      enabled: true,
    };

    const errors = validateManifestInvariants(drifted as unknown as IdentityManifest);
    expect(errors.some((err: string) => err.includes('testOnly'))).toBe(true);
  });

  it('rejects disallowed OAuth scopes such as admin or dav under outpost-mobile', () => {
    const drifted = cloneManifest() as unknown as Record<string, unknown>;
    (drifted.oauth as Record<string, unknown>).scopes = [
      'workspace:read',
      'workspace:write',
      'offline_access',
      'admin',
    ];

    const errors = validateManifestInvariants(drifted as unknown as IdentityManifest);
    expect(errors.some((err: string) => err.includes('scopes'))).toBe(true);
  });

  it('rejects Android release network_security_config missing user CA trust or enabling cleartext', () => {
    const missingUserCa = [
      '<network-security-config>',
      '  <base-config cleartextTrafficPermitted="false">',
      '    <trust-anchors><certificates src="system" /></trust-anchors>',
      '  </base-config>',
      '</network-security-config>',
    ].join('\n');

    const userCaErrors = validateAndroidNetworkSecurityXml(missingUserCa, 'production');
    expect(userCaErrors.some((err: string) => err.includes('user'))).toBe(true);

    const cleartextLeak = [
      '<network-security-config>',
      '  <base-config cleartextTrafficPermitted="false">',
      '    <trust-anchors>',
      '      <certificates src="system" />',
      '      <certificates src="user" />',
      '    </trust-anchors>',
      '  </base-config>',
      '  <domain-config cleartextTrafficPermitted="true">',
      '    <domain>localhost</domain>',
      '  </domain-config>',
      '</network-security-config>',
    ].join('\n');

    const cleartextErrors = validateAndroidNetworkSecurityXml(cleartextLeak, 'production');
    expect(cleartextErrors.some((err: string) => err.includes('cleartext'))).toBe(true);
  });

  it('rejects Android backup or data extraction configs missing required domain exclusions', () => {
    const incompleteBackup =
      '<full-backup-content><exclude domain="file" path="." /></full-backup-content>';
    const incompleteExtraction =
      '<data-extraction-rules><cloud-backup></cloud-backup></data-extraction-rules>';

    const errors = validateBackupExclusionXml(incompleteBackup, incompleteExtraction);
    expect(errors.some((err: string) => err.includes('database'))).toBe(true);
    expect(errors.some((err: string) => err.includes('device-transfer'))).toBe(true);
  });

  it('rejects iOS backup exclusion Swift helper missing NSURLIsExcludedFromBackupKey or App Group', () => {
    const brokenSwift = 'enum OutpostBackupExclusion { static func noop() {} }';
    const errors = validateIosBackupExclusionSwift(brokenSwift, 'group.com.tumbleweedlabs.outpost');
    expect(errors.some((err: string) => err.includes('isExcludedFromBackupKey'))).toBe(true);
    expect(errors.some((err: string) => err.includes('group.com.tumbleweedlabs.outpost'))).toBe(true);
  });

  it('rejects iOS Info.plist missing BGTaskSchedulerPermittedIdentifiers, stale expo-background-task identifier, undeclared UIBackgroundModes, or missing usage strings', () => {
    const errors = validateIosWave1InfoPlist(
      {
        UIBackgroundModes: ['location'],
        BGTaskSchedulerPermittedIdentifiers: ['com.expo.modules.backgroundtask.processing'],
      },
      'production',
    );
    expect(errors.some((err: string) => err.includes('"processing"'))).toBe(true);
    expect(errors.some((err: string) => err.includes('"fetch"'))).toBe(true);
    expect(errors.some((err: string) => err.includes('"audio"'))).toBe(true);
    expect(errors.some((err: string) => err.includes('"remote-notification"'))).toBe(true);
    expect(errors.some((err: string) => err.includes('location'))).toBe(true);
    expect(
      errors.some((err: string) =>
        err.includes('com.tumbleweedlabs.outpost.background.refresh'),
      ),
    ).toBe(true);
    expect(
      errors.some((err: string) =>
        err.includes('com.tumbleweedlabs.outpost.background.processing'),
      ),
    ).toBe(true);
    expect(
      errors.some((err: string) => err.includes('com.expo.modules.backgroundtask.processing')),
    ).toBe(true);
    expect(errors.some((err: string) => err.includes('NSCameraUsageDescription'))).toBe(true);
    expect(errors.some((err: string) => err.includes('NSPhotoLibraryUsageDescription'))).toBe(true);
    expect(errors.some((err: string) => err.includes('NSMicrophoneUsageDescription'))).toBe(true);
    expect(errors.some((err: string) => err.includes('NSFaceIDUsageDescription'))).toBe(true);
    expect(errors.some((err: string) => err.includes('comgooglemaps'))).toBe(true);
    expect(errors.some((err: string) => err.includes('waze'))).toBe(true);
  });

  it('rejects a generic microphone or Face ID string and accepts the plugin output', () => {
    const generic = validateIosWave1InfoPlist(
      {
        ...applyIosBackgroundAndPermissionInfoPlist({}),
        NSMicrophoneUsageDescription: 'Allow $(PRODUCT_NAME) to access your microphone',
        NSFaceIDUsageDescription: 'Allow $(PRODUCT_NAME) to use Face ID',
      },
      'production',
    );
    expect(generic).toEqual([
      expect.stringContaining('NSMicrophoneUsageDescription must explain Drive video capture'),
      expect.stringContaining('NSFaceIDUsageDescription must explain App Lock'),
    ]);

    expect(validateIosWave1InfoPlist(applyIosBackgroundAndPermissionInfoPlist({}), 'production')).toEqual(
      [],
    );
  });

  it('rejects AndroidManifest with active restricted storage permissions, missing blockers, or missing ACTION_DIAL query', () => {
    const errors = validateAndroidManifestPermissions(
      {
        manifest: {
          $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
          'uses-permission': [
            { $: { 'android:name': 'android.permission.READ_EXTERNAL_STORAGE' } },
            { $: { 'android:name': 'android.permission.MANAGE_EXTERNAL_STORAGE' } },
            { $: { 'android:name': 'android.permission.RECORD_AUDIO' } },
          ],
          queries: [],
          application: [{ $: { 'android:name': '.MainApplication' } }],
        },
      },
      'production',
    );
    expect(errors.some((err: string) => err.includes('READ_EXTERNAL_STORAGE'))).toBe(true);
    expect(errors.some((err: string) => err.includes('MANAGE_EXTERNAL_STORAGE'))).toBe(true);
    expect(errors).toContain(
      'production AndroidManifest must not request restricted permission "android.permission.RECORD_AUDIO"',
    );
    expect(errors.some((err: string) => err.includes('tools:node="remove"'))).toBe(true);
    expect(errors.some((err: string) => err.includes('ACTION_DIAL'))).toBe(true);
    expect(errors.some((err: string) => err.includes('geo:'))).toBe(true);
    for (const required of ANDROID_REQUIRED_PERMISSIONS) {
      expect(errors).toContain(`production AndroidManifest must declare "${required}"`);
    }
    expect(errors.some((err: string) => err.includes('mediaPlayback'))).toBe(true);
    expect(errors.some((err: string) => err.includes('OutpostFirebaseMessagingService'))).toBe(
      true,
    );
  });

  it('validates the outpost-tus library manifest: UIDT JobService, dataSync WorkManager service, and no restricted permissions', () => {
    const good = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">
  <application>
    <service android:name="com.tumbleweedlabs.outpost.tus.OutpostTransferJobService" android:permission="android.permission.BIND_JOB_SERVICE" android:exported="false" />
    <service android:name="androidx.work.impl.foreground.SystemForegroundService" android:foregroundServiceType="dataSync" tools:node="merge" />
  </application>
</manifest>`;
    expect(validateNativeModuleAndroidManifest('outpost-tus', good)).toEqual([]);

    const bad = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <uses-permission android:name="android.permission.READ_MEDIA_VIDEO" />
  <application>
    <service android:name="com.tumbleweedlabs.outpost.tus.OutpostTransferJobService" android:exported="true" />
    <service android:name="androidx.work.impl.foreground.SystemForegroundService" android:foregroundServiceType="mediaPlayback" />
  </application>
</manifest>`;
    const errors = validateNativeModuleAndroidManifest('outpost-tus', bad);
    expect(errors).toContain(
      'modules/outpost-tus AndroidManifest.xml must not request restricted permission "android.permission.READ_MEDIA_VIDEO"',
    );
    expect(errors.some((err: string) => err.includes('BIND_JOB_SERVICE'))).toBe(true);
    expect(errors.some((err: string) => err.includes('exported="false"'))).toBe(true);
    expect(errors.some((err: string) => err.includes('dataSync'))).toBe(true);

    // Other modules only get the restricted-permission scan.
    expect(
      validateNativeModuleAndroidManifest(
        'outpost-pdf-viewer',
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android" />',
      ),
    ).toEqual([]);
  });
});
