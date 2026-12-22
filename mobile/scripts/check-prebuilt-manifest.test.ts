/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_REQUIRED_PERMISSIONS,
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  loadIdentityManifest,
  resolveIdentity,
} from '../plugins';
import {
  checkPrebuiltManifests,
  parsePlistXml,
  validatePrebuiltAndroidDir,
  validatePrebuiltAndroidManifestXml,
  validatePrebuiltIosDir,
  validatePrebuiltIosPlistAndEntitlements,
} from './check-prebuilt-manifest.mjs';

const SCRIPT_PATH = path.resolve(__dirname, 'check-prebuilt-manifest.mjs');
const MOBILE_ROOT = path.resolve(__dirname, '..');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function buildValidAndroidManifestXml(options?: {
  variant?: 'production' | 'development';
  extraPermissions?: string[];
  omitBlockedRemovals?: boolean;
  extraServices?: string[];
  pushServicePriority?: string;
  pushServiceExported?: string;
  allowBackup?: string;
  usesCleartextTraffic?: string;
}): string {
  const variant = options?.variant ?? 'production';
  const blockedRemovals = options?.omitBlockedRemovals
    ? ''
    : ANDROID_BLOCKED_PERMISSIONS.map(
        (perm) => `  <uses-permission android:name="${perm}" tools:node="remove" />`,
      ).join('\n');
  const requiredPerms = ANDROID_REQUIRED_PERMISSIONS.map(
    (perm) => `  <uses-permission android:name="${perm}" />`,
  ).join('\n');
  const extraPerms = (options?.extraPermissions ?? []).join('\n');
  const priority = options?.pushServicePriority ?? '0';
  const exported = options?.pushServiceExported ?? 'false';
  const allowBackup = options?.allowBackup ?? 'false';
  const cleartext =
    options?.usesCleartextTraffic ?? (variant === 'production' ? 'false' : 'true');
  const extraServices = (options?.extraServices ?? []).join('\n');

  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
  xmlns:tools="http://schemas.android.com/tools">
  <uses-permission android:name="android.permission.INTERNET" />
${requiredPerms}
${blockedRemovals}
${extraPerms}
  <application
    android:name=".MainApplication"
    android:allowBackup="${allowBackup}"
    android:usesCleartextTraffic="${cleartext}"
    android:networkSecurityConfig="@xml/network_security_config">
    <service
      android:name="expo.modules.audio.service.AudioControlsService"
      android:foregroundServiceType="mediaPlayback"
      android:exported="false" />
    <service
      android:name="com.tumbleweedlabs.outpost.push.OutpostFirebaseMessagingService"
      android:exported="${exported}">
      <intent-filter android:priority="${priority}">
        <action android:name="com.google.firebase.MESSAGING_EVENT" />
      </intent-filter>
    </service>
${extraServices}
  </application>
</manifest>
`;
}

function buildValidMainInfoPlistXml(options?: {
  variant?: 'production' | 'development';
  backgroundModes?: string[];
  appGroup?: string;
  keychainGroup?: string;
  scheme?: string;
  allowsArbitraryLoads?: boolean;
}): string {
  const variant = options?.variant ?? 'production';
  const bundleId =
    variant === 'production' ? 'com.tumbleweedlabs.outpost' : 'com.tumbleweedlabs.outpost.dev';
  const modes = options?.backgroundModes ?? [...IOS_ALLOWED_BACKGROUND_MODES];
  const appGroup = options?.appGroup ?? `group.${bundleId}`;
  const keychainGroup = options?.keychainGroup ?? `$(AppIdentifierPrefix)${bundleId}`;
  const scheme = options?.scheme ?? bundleId;
  const atsBlock =
    variant === 'production'
      ? `  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <${options?.allowsArbitraryLoads ? 'true' : 'false'}/>
  </dict>`
      : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>${scheme}</string>
      </array>
    </dict>
  </array>
  <key>UIBackgroundModes</key>
  <array>
${modes.map((m) => `    <string>${m}</string>`).join('\n')}
  </array>
  <key>OutpostOAuthClientId</key>
  <string>outpost-mobile</string>
  <key>OutpostOAuthRedirectUri</key>
  <string>${bundleId}:/oauth/callback</string>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
${atsBlock}
</dict>
</plist>
`;
}

function buildValidMainEntitlementsXml(options?: {
  appGroups?: string[];
  keychainGroups?: string[];
  apsEnvironment?: string;
}): string {
  const appGroups = options?.appGroups ?? ['group.com.tumbleweedlabs.outpost'];
  const keychainGroups = options?.keychainGroups ?? [
    '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
  ];
  const aps = options?.apsEnvironment ?? 'development';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>aps-environment</key>
  <string>${aps}</string>
  <key>com.apple.security.application-groups</key>
  <array>
${appGroups.map((g) => `    <string>${g}</string>`).join('\n')}
  </array>
  <key>keychain-access-groups</key>
  <array>
${keychainGroups.map((g) => `    <string>${g}</string>`).join('\n')}
  </array>
</dict>
</plist>
`;
}

function buildValidNseInfoPlistXml(options?: {
  bundleIdentifier?: string;
  appGroup?: string;
  keychainGroup?: string;
  filteringEnabled?: boolean;
  allowsArbitraryLoads?: boolean;
}): string {
  const bundleId = options?.bundleIdentifier ?? 'com.tumbleweedlabs.outpost.notification-service';
  const appGroup = options?.appGroup ?? 'group.com.tumbleweedlabs.outpost';
  const keychainGroup = options?.keychainGroup ?? '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.usernotifications.service</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).NotificationService</string>
  </dict>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
  <key>OutpostNotificationFilteringEnabled</key>
  <${options?.filteringEnabled ? 'true' : 'false'}/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <${options?.allowsArbitraryLoads ? 'true' : 'false'}/>
  </dict>
</dict>
</plist>
`;
}

function buildValidNseEntitlementsXml(options?: {
  appGroups?: string[];
  keychainGroups?: string[];
  includeFiltering?: boolean;
}): string {
  const appGroups = options?.appGroups ?? ['group.com.tumbleweedlabs.outpost'];
  const keychainGroups = options?.keychainGroups ?? [
    '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
  ];
  const filteringBlock = options?.includeFiltering
    ? `  <key>${IOS_NOTIFICATION_FILTERING_ENTITLEMENT}</key>\n  <true/>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.application-groups</key>
  <array>
${appGroups.map((g) => `    <string>${g}</string>`).join('\n')}
  </array>
  <key>keychain-access-groups</key>
  <array>
${keychainGroups.map((g) => `    <string>${g}</string>`).join('\n')}
  </array>
${filteringBlock}
</dict>
</plist>
`;
}

function writeValidPrebuiltDirs(
  root: string,
  options?: {
    teamId?: string;
    includeGoogleServices?: boolean;
    googleServicesPackage?: string;
    includeFiltering?: boolean;
  },
): { iosDir: string; androidDir: string } {
  const iosDir = path.join(root, 'ios');
  const androidDir = path.join(root, 'android');

  fs.mkdirSync(path.join(iosDir, 'Outpost'), { recursive: true });
  fs.mkdirSync(path.join(iosDir, 'OutpostNotificationService'), { recursive: true });
  fs.mkdirSync(path.join(iosDir, 'Outpost.xcodeproj'), { recursive: true });
  fs.writeFileSync(path.join(iosDir, 'Outpost', 'Info.plist'), buildValidMainInfoPlistXml());
  fs.writeFileSync(
    path.join(iosDir, 'Outpost', 'Outpost.entitlements'),
    buildValidMainEntitlementsXml(),
  );
  fs.writeFileSync(
    path.join(iosDir, 'OutpostNotificationService', 'Info.plist'),
    buildValidNseInfoPlistXml({ filteringEnabled: options?.includeFiltering }),
  );
  fs.writeFileSync(
    path.join(iosDir, 'OutpostNotificationService', 'OutpostNotificationService.entitlements'),
    buildValidNseEntitlementsXml({ includeFiltering: options?.includeFiltering }),
  );
  if (options?.teamId) {
    fs.writeFileSync(
      path.join(iosDir, 'Outpost.xcodeproj', 'project.pbxproj'),
      `/* pbxproj */\nDEVELOPMENT_TEAM = ${options.teamId};\n`,
    );
  }

  fs.mkdirSync(path.join(androidDir, 'app', 'src', 'main'), { recursive: true });
  fs.writeFileSync(
    path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml'),
    buildValidAndroidManifestXml(),
  );
  if (options?.includeGoogleServices) {
    fs.writeFileSync(
      path.join(androidDir, 'build.gradle'),
      `buildscript {\n  dependencies {\n    classpath('com.google.gms:google-services:4.4.4')\n  }\n}\n`,
    );
    fs.writeFileSync(
      path.join(androidDir, 'app', 'build.gradle'),
      `apply plugin: "com.android.application"\napply plugin: 'com.google.gms.google-services'\n`,
    );
    fs.writeFileSync(
      path.join(androidDir, 'app', 'google-services.json'),
      JSON.stringify({
        project_info: { project_id: 'outpost-test' },
        client: [
          {
            client_info: {
              android_client_info: {
                package_name: options.googleServicesPackage ?? 'com.tumbleweedlabs.outpost',
              },
            },
          },
        ],
      }),
    );
  }

  return { iosDir, androidDir };
}

describe('mobile/scripts/check-prebuilt-manifest.mjs', () => {
  const manifest = loadIdentityManifest();
  const manifestWithoutTeam = {
    ...manifest,
    publisher: { ...manifest.publisher, iosTeamId: null },
  };
  const prodIdentityWithTeam = resolveIdentity(manifestWithoutTeam, 'production', {
    APPLE_TEAM_ID: 'AB12CD34EF',
  });
  const prodIdentityNoTeam = resolveIdentity(manifestWithoutTeam, 'production', {});

  it('parses nested XML plists including comments, booleans, arrays, dicts, and XML entities', () => {
    const parsed = parsePlistXml(`<?xml version="1.0" encoding="UTF-8"?>
      <!-- comment with <key>Fake</key> -->
      <plist version="1.0">
        <dict>
          <key>Title</key>
          <string>Outpost &amp; Mail</string>
          <key>Enabled</key>
          <true/>
          <key>Disabled</key>
          <false/>
          <key>List</key>
          <array>
            <string>one</string>
            <integer>42</integer>
          </array>
        </dict>
      </plist>`) as Record<string, unknown>;

    expect(parsed).toEqual({
      Title: 'Outpost & Mail',
      Enabled: true,
      Disabled: false,
      List: ['one', 42],
    });
  });

  describe('AndroidManifest.xml validation', () => {
    it('passes a valid prebuilt production AndroidManifest.xml', () => {
      const errors = validatePrebuiltAndroidManifestXml(buildValidAndroidManifestXml(), {
        variant: 'production',
      });
      expect(errors).toEqual([]);
    });

    it('rejects any active banned permission and ignores commented-out tags', () => {
      const commentedOnly = buildValidAndroidManifestXml({
        extraPermissions: [
          '<!-- <uses-permission android:name="android.permission.READ_CONTACTS" /> -->',
        ],
      });
      expect(
        validatePrebuiltAndroidManifestXml(commentedOnly, { variant: 'production' }),
      ).toEqual([]);

      const withActiveBanned = buildValidAndroidManifestXml({
        extraPermissions: [
          '<uses-permission android:name="android.permission.READ_CONTACTS" />',
          '<uses-permission-sdk-23 android:name="android.permission.RECORD_AUDIO" />',
        ],
      });
      const errors = validatePrebuiltAndroidManifestXml(withActiveBanned, {
        variant: 'production',
      });
      expect(errors.some((e) => e.includes('READ_CONTACTS'))).toBe(true);
      expect(errors.some((e) => e.includes('RECORD_AUDIO'))).toBe(true);
    });

    it('rejects unexpected foreground services, mismatched foregroundServiceType, and unexpected FGS permissions', () => {
      const withUnexpectedFgs = buildValidAndroidManifestXml({
        extraPermissions: [
          '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />',
        ],
        extraServices: [
          '<service android:name="com.example.SneakyService" android:foregroundServiceType="location" />',
        ],
      });
      const errors = validatePrebuiltAndroidManifestXml(withUnexpectedFgs, {
        variant: 'production',
      });
      expect(errors.some((e) => e.includes('SneakyService'))).toBe(true);
      expect(errors.some((e) => e.includes('FOREGROUND_SERVICE_LOCATION'))).toBe(true);

      const withWorkManagerDataSync = buildValidAndroidManifestXml({
        extraServices: [
          '<service android:name="androidx.work.impl.foreground.SystemForegroundService" android:foregroundServiceType="dataSync" />',
        ],
      });
      expect(
        validatePrebuiltAndroidManifestXml(withWorkManagerDataSync, { variant: 'production' }),
      ).toEqual([]);
    });

    it('enforces OutpostFirebaseMessagingService at priority 0 with android:exported="false"', () => {
      const wrongPriority = buildValidAndroidManifestXml({ pushServicePriority: '-1' });
      const wrongExported = buildValidAndroidManifestXml({ pushServiceExported: 'true' });

      expect(
        validatePrebuiltAndroidManifestXml(wrongPriority, { variant: 'production' }).some((e) =>
          e.includes('priority'),
        ),
      ).toBe(true);
      expect(
        validatePrebuiltAndroidManifestXml(wrongExported, { variant: 'production' }).some((e) =>
          e.includes('exported'),
        ),
      ).toBe(true);
    });

    it('validates Firebase config presence and package match when OUTPOST_REQUIRE_GOOGLE_SERVICES=1', () => {
      const root = makeTempDir('outpost-prebuilt-android-');
      const { androidDir } = writeValidPrebuiltDirs(root, { includeGoogleServices: false });

      expect(
        validatePrebuiltAndroidDir({
          androidDir,
          identity: prodIdentityNoTeam,
          requireGoogleServices: false,
        }),
      ).toEqual([]);

      const missingFirebase = validatePrebuiltAndroidDir({
        androidDir,
        identity: prodIdentityNoTeam,
        requireGoogleServices: true,
      });
      expect(missingFirebase.some((e) => e.includes('google-services.json'))).toBe(true);

      const rootValid = makeTempDir('outpost-prebuilt-android-ok-');
      const { androidDir: validAndroidDir } = writeValidPrebuiltDirs(rootValid, {
        includeGoogleServices: true,
      });
      expect(
        validatePrebuiltAndroidDir({
          androidDir: validAndroidDir,
          identity: prodIdentityNoTeam,
          requireGoogleServices: true,
        }),
      ).toEqual([]);

      const rootWrongPkg = makeTempDir('outpost-prebuilt-android-badpkg-');
      const { androidDir: wrongPkgDir } = writeValidPrebuiltDirs(rootWrongPkg, {
        includeGoogleServices: true,
        googleServicesPackage: 'com.tumbleweedlabs.outpost.dev',
      });
      const wrongPkgErrors = validatePrebuiltAndroidDir({
        androidDir: wrongPkgDir,
        identity: prodIdentityNoTeam,
        requireGoogleServices: true,
      });
      expect(wrongPkgErrors.some((e) => e.includes('com.tumbleweedlabs.outpost'))).toBe(true);
    });

    it('validates a Gradle merged manifest without requiring tools:node="remove" directives', () => {
      const mergedXml = buildValidAndroidManifestXml({ omitBlockedRemovals: true });
      expect(
        validatePrebuiltAndroidManifestXml(mergedXml, {
          variant: 'production',
          isMergedManifest: true,
        }),
      ).toEqual([]);

      const mergedWithBanned = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        extraPermissions: ['<uses-permission android:name="android.permission.CALL_PHONE" />'],
      });
      const errors = validatePrebuiltAndroidManifestXml(mergedWithBanned, {
        variant: 'production',
        isMergedManifest: true,
      });
      expect(errors.some((e) => e.includes('CALL_PHONE'))).toBe(true);
    });
  });

  describe('iOS Info.plist and entitlements validation', () => {
    it('passes valid prebuilt production iOS main app + NSE plists and entitlements', () => {
      const errors = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
        requireTeamId: true,
        expectNotificationFiltering: false,
        pbxprojContents: 'DEVELOPMENT_TEAM = AB12CD34EF;',
      });
      expect(errors).toEqual([]);
    });

    it('enforces OUTPOST_REQUIRE_TEAM_ID=1 against identity and project.pbxproj', () => {
      const missingTeam = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityNoTeam,
        requireTeamId: true,
      });
      expect(missingTeam.some((e) => e.includes('Team ID'))).toBe(true);

      const missingInPbxproj = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
        requireTeamId: true,
        pbxprojContents: 'DEVELOPMENT_TEAM = "";',
      });
      expect(missingInPbxproj.some((e) => e.includes('DEVELOPMENT_TEAM'))).toBe(true);

      const nseMissingTeamInPbxproj = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
        requireTeamId: true,
        pbxprojContents: `
          buildSettings = {
            DEVELOPMENT_TEAM = AB12CD34EF;
            PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost";
          };
          buildSettings = {
            PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.notification-service";
          };
        `,
      });
      expect(nseMissingTeamInPbxproj.some((e) => e.includes('NSE target'))).toBe(true);

      const rootMissingPbxproj = makeTempDir('outpost-prebuilt-ios-nopbx-');
      const { iosDir: iosDirNoPbx } = writeValidPrebuiltDirs(rootMissingPbxproj);
      const missingPbxErrors = validatePrebuiltIosDir({
        iosDir: iosDirNoPbx,
        identity: prodIdentityWithTeam,
        requireTeamId: true,
      });
      expect(missingPbxErrors.some((e) => e.includes('project.pbxproj'))).toBe(true);
    });

    it('enforces allowed UIBackgroundModes strictly', () => {
      const unexpectedMode = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({
          backgroundModes: [...IOS_ALLOWED_BACKGROUND_MODES, 'location'],
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(unexpectedMode.some((e) => e.includes('location'))).toBe(true);

      const missingMode = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({
          backgroundModes: ['processing', 'audio'],
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(missingMode.some((e) => e.includes('remote-notification'))).toBe(true);
    });

    it('enforces App Group and Keychain Access Group parity between main app and NSE', () => {
      const appGroupDrift = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml({
          appGroups: ['group.com.tumbleweedlabs.outpost.dev'],
        }),
        identity: prodIdentityWithTeam,
      });
      expect(appGroupDrift.some((e) => e.includes('App Group'))).toBe(true);

      const keychainDrift = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml({
          keychainGroups: [
            '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
            '$(AppIdentifierPrefix)com.tumbleweedlabs.extra',
          ],
        }),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(keychainDrift.some((e) => e.includes('Keychain Access Group'))).toBe(true);
    });

    it('enforces optional iOS notification filtering entitlement flag in both directions', () => {
      const unexpectedFiltering = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml({ filteringEnabled: true }),
        nseEntitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: true }),
        identity: prodIdentityWithTeam,
        expectNotificationFiltering: false,
      });
      expect(
        unexpectedFiltering.some((e) => e.includes(IOS_NOTIFICATION_FILTERING_ENTITLEMENT)),
      ).toBe(true);

      const missingFiltering = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml({ filteringEnabled: false }),
        nseEntitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: false }),
        identity: prodIdentityWithTeam,
        expectNotificationFiltering: true,
      });
      expect(
        missingFiltering.some((e) => e.includes(IOS_NOTIFICATION_FILTERING_ENTITLEMENT)),
      ).toBe(true);

      const validFiltering = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml({ filteringEnabled: true }),
        nseEntitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: true }),
        identity: prodIdentityWithTeam,
        expectNotificationFiltering: true,
      });
      expect(validFiltering).toEqual([]);
    });

    it('rejects test-only OutpostAuthRefreshHelper directory in production ios/', () => {
      const root = makeTempDir('outpost-prebuilt-ios-helper-');
      const { iosDir } = writeValidPrebuiltDirs(root, { teamId: 'AB12CD34EF' });
      fs.mkdirSync(path.join(iosDir, 'OutpostAuthRefreshHelper'), { recursive: true });

      const errors = validatePrebuiltIosDir({
        iosDir,
        identity: prodIdentityWithTeam,
        requireTeamId: true,
      });
      expect(errors.some((e) => e.includes('OutpostAuthRefreshHelper'))).toBe(true);
    });
  });

  describe('CLI & end-to-end checkPrebuiltManifests', () => {
    it('passes and fails cleanly via CLI for iOS and Android prebuilt directories', () => {
      const configuredTeamId = manifest.publisher.iosTeamId ?? 'AB12CD34EF';
      const root = makeTempDir('outpost-prebuilt-cli-');
      const { iosDir, androidDir } = writeValidPrebuiltDirs(root, {
        teamId: configuredTeamId,
        includeGoogleServices: true,
      });

      const direct = checkPrebuiltManifests({
        mobileRoot: MOBILE_ROOT,
        iosDir,
        androidDir,
        platform: 'all',
        variant: 'production',
        requireTeamId: true,
        requireGoogleServices: true,
        env: { APPLE_TEAM_ID: configuredTeamId },
      });
      expect(direct).toEqual({ ok: true, errors: [] });

      const cliOk = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'all',
          '--variant',
          'production',
          '--ios-dir',
          iosDir,
          '--android-dir',
          androidDir,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            APPLE_TEAM_ID: configuredTeamId,
            OUTPOST_REQUIRE_TEAM_ID: '1',
            OUTPOST_REQUIRE_GOOGLE_SERVICES: '1',
          },
        },
      );
      expect(cliOk.status).toBe(0);
      expect(cliOk.stdout).toContain('prebuilt native manifest check passed');

      const cliMismatchTeam = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'ios',
          '--variant',
          'production',
          '--ios-dir',
          iosDir,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            APPLE_TEAM_ID: 'ZZZZZZZZZZ',
            OUTPOST_REQUIRE_TEAM_ID: '1',
          },
        },
      );
      expect(cliMismatchTeam.status).toBe(1);
      expect(cliMismatchTeam.stderr).toContain('Team ID');

      const cliMissingFlagValue = spawnSync(process.execPath, [SCRIPT_PATH, '--platform'], {
        encoding: 'utf8',
      });
      expect(cliMissingFlagValue.status).toBe(2);
      expect(cliMissingFlagValue.stderr).toContain('Missing value for --platform');
    });
  });
});
