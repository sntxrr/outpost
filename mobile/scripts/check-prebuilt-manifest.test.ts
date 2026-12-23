/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_REQUIRED_PERMISSIONS,
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_BACKGROUND_TASK_IDENTIFIERS,
  IOS_MAIL_CLIENT_ENTITLEMENT,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  loadIdentityManifest,
  resolveIdentity,
} from '../plugins';
import {
  checkPrebuiltManifests,
  parsePlistXml,
  validateAndroidDocumentsProviderModuleManifestXml,
  validateAndroidShareModuleManifestXml,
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
  omitMailtoSendto?: boolean;
  omitMailtoView?: boolean;
  omitImportMime?: string;
  omitWebcalScheme?: string;
  includeShareActivity?: boolean;
  shareActivityExported?: string;
  omitShareMultiple?: boolean;
  includeDocumentsProvider?: boolean;
  documentsProviderAuthority?: string;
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
  const sendtoFilter = options?.omitMailtoSendto
    ? ''
    : `      <intent-filter>
        <action android:name="android.intent.action.SENDTO" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="mailto" />
      </intent-filter>`;
  const viewFilter = options?.omitMailtoView
    ? ''
    : `      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="mailto" />
      </intent-filter>`;
  const importMimeFilters = ['text/calendar', 'text/vcard', 'text/x-vcard']
    .filter((mime) => mime !== options?.omitImportMime)
    .map(
      (mime) => `      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="content" />
        <data android:scheme="file" />
        <data android:mimeType="${mime}" />
      </intent-filter>`,
    )
    .join('\n');
  const webcalFilters = ['webcal', 'webcals']
    .filter((scheme) => scheme !== options?.omitWebcalScheme)
    .map(
      (scheme) => `      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="${scheme}" />
      </intent-filter>`,
    )
    .join('\n');
  const shareActivity = options?.includeShareActivity
    ? `    <activity
      android:name="com.tumbleweedlabs.outpost.share.OutpostShareActivity"
      android:exported="${options?.shareActivityExported ?? 'true'}">
      <intent-filter>
        <action android:name="android.intent.action.SEND" />
        <category android:name="android.intent.category.DEFAULT" />
        <data android:mimeType="text/plain" />
        <data android:mimeType="image/*" />
        <data android:mimeType="video/*" />
        <data android:mimeType="text/calendar" />
        <data android:mimeType="text/vcard" />
        <data android:mimeType="text/x-vcard" />
        <data android:mimeType="*/*" />
      </intent-filter>
${
  options?.omitShareMultiple
    ? ''
    : `      <intent-filter>
        <action android:name="android.intent.action.SEND_MULTIPLE" />
        <category android:name="android.intent.category.DEFAULT" />
        <data android:mimeType="text/plain" />
        <data android:mimeType="image/*" />
        <data android:mimeType="video/*" />
        <data android:mimeType="text/calendar" />
        <data android:mimeType="text/vcard" />
        <data android:mimeType="text/x-vcard" />
        <data android:mimeType="*/*" />
      </intent-filter>`
}
    </activity>`
    : '';
  const documentsProvider = options?.includeDocumentsProvider
    ? `    <provider
      android:name="com.tumbleweedlabs.outpost.documents.OutpostDocumentsProvider"
      android:authorities="${
        options?.documentsProviderAuthority ??
        (variant === 'development'
          ? 'com.tumbleweedlabs.outpost.dev.documents'
          : 'com.tumbleweedlabs.outpost.documents')
      }"
      android:exported="true"
      android:grantUriPermissions="true"
      android:permission="android.permission.MANAGE_DOCUMENTS">
      <intent-filter>
        <action android:name="android.content.action.DOCUMENTS_PROVIDER" />
      </intent-filter>
    </provider>`
    : '';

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
    <activity android:name=".MainActivity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
${sendtoFilter}
${viewFilter}
${importMimeFilters}
${webcalFilters}
    </activity>
${shareActivity}
${documentsProvider}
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
  bgTaskIdentifiers?: string[];
  appGroup?: string;
  keychainGroup?: string;
  scheme?: string;
  allowsArbitraryLoads?: boolean;
  includeMailto?: boolean;
  faceIdUsageDescription?: string | null;
  omitDocumentTypes?: boolean;
  icsHandlerRank?: string;
  supportsOpeningDocumentsInPlace?: boolean;
}): string {
  const variant = options?.variant ?? 'production';
  const bundleId =
    variant === 'production' ? 'com.tumbleweedlabs.outpost' : 'com.tumbleweedlabs.outpost.dev';
  const modes = options?.backgroundModes ?? [...IOS_ALLOWED_BACKGROUND_MODES];
  const bgTaskIdentifiers = options?.bgTaskIdentifiers ?? [...IOS_BACKGROUND_TASK_IDENTIFIERS];
  const appGroup = options?.appGroup ?? `group.${bundleId}`;
  const keychainGroup = options?.keychainGroup ?? `$(AppIdentifierPrefix)${bundleId}`;
  const scheme = options?.scheme ?? bundleId;
  const faceIdBlock =
    options?.faceIdUsageDescription === null
      ? ''
      : `  <key>NSFaceIDUsageDescription</key>\n  <string>${
          options?.faceIdUsageDescription ??
          'Outpost uses Face ID to unlock the app when you enable App Lock.'
        }</string>`;
  const mailtoUrlType = options?.includeMailto
    ? `    <dict>
      <key>CFBundleURLName</key>
      <string>${bundleId}.mailto</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>mailto</string>
      </array>
    </dict>`
    : '';
  const atsBlock =
    variant === 'production'
      ? `  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <${options?.allowsArbitraryLoads ? 'true' : 'false'}/>
  </dict>`
      : '';
  const docTypesBlock = options?.omitDocumentTypes
    ? ''
    : `  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key>
      <string>iCalendar Event</string>
      <key>LSHandlerRank</key>
      <string>${options?.icsHandlerRank ?? 'Alternate'}</string>
      <key>LSItemContentTypes</key>
      <array>
        <string>public.calendar-event</string>
        <string>com.apple.ical.ics</string>
      </array>
    </dict>
    <dict>
      <key>CFBundleTypeName</key>
      <string>vCard Contact</string>
      <key>LSHandlerRank</key>
      <string>Alternate</string>
      <key>LSItemContentTypes</key>
      <array>
        <string>public.vcard</string>
      </array>
    </dict>
  </array>`;
  const inPlaceBlock = `  <key>LSSupportsOpeningDocumentsInPlace</key>
  <${options?.supportsOpeningDocumentsInPlace ? 'true' : 'false'}/>`;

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
${mailtoUrlType}
  </array>
${docTypesBlock}
${inPlaceBlock}
  <key>UIBackgroundModes</key>
  <array>
${modes.map((m) => `    <string>${m}</string>`).join('\n')}
  </array>
  <key>BGTaskSchedulerPermittedIdentifiers</key>
  <array>
${bgTaskIdentifiers.map((id) => `    <string>${id}</string>`).join('\n')}
  </array>
${faceIdBlock}
  <key>OutpostOAuthClientId</key>
  <string>outpost-mobile</string>
  <key>OutpostOAuthRedirectUri</key>
  <string>${bundleId}:/oauth/callback</string>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
  <key>OutpostMailClientEnabled</key>
  <${options?.includeMailto ? 'true' : 'false'}/>
${atsBlock}
</dict>
</plist>
`;
}

function buildValidMainEntitlementsXml(options?: {
  appGroups?: string[];
  keychainGroups?: string[];
  apsEnvironment?: string;
  includeMailClient?: boolean;
}): string {
  const appGroups = options?.appGroups ?? ['group.com.tumbleweedlabs.outpost'];
  const keychainGroups = options?.keychainGroups ?? [
    '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
  ];
  const aps = options?.apsEnvironment ?? 'development';
  const mailClientBlock = options?.includeMailClient
    ? `  <key>${IOS_MAIL_CLIENT_ENTITLEMENT}</key>\n  <true/>`
    : '';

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
${mailClientBlock}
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
  shortVersion?: string;
  bundleVersion?: string;
}): string {
  const bundleId = options?.bundleIdentifier ?? 'com.tumbleweedlabs.outpost.notification-service';
  const appGroup = options?.appGroup ?? 'group.com.tumbleweedlabs.outpost';
  const keychainGroup = options?.keychainGroup ?? '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost';
  const shortVersion = options?.shortVersion ?? '$(MARKETING_VERSION)';
  const bundleVersion = options?.bundleVersion ?? '$(CURRENT_PROJECT_VERSION)';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>${shortVersion}</string>
  <key>CFBundleVersion</key>
  <string>${bundleVersion}</string>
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

function buildValidShareInfoPlistXml(options?: {
  bundleIdentifier?: string;
  appGroup?: string;
  keychainGroup?: string;
  oauthScheme?: string | null;
  faceIdUsageDescription?: string | null;
  activationRuleXml?: string;
}): string {
  const bundleId = options?.bundleIdentifier ?? 'com.tumbleweedlabs.outpost.share';
  const appGroup = options?.appGroup ?? 'group.com.tumbleweedlabs.outpost';
  const keychainGroup = options?.keychainGroup ?? '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost';
  const oauthSchemeBlock =
    options?.oauthScheme === null
      ? ''
      : `  <key>OutpostOAuthScheme</key>\n  <string>${
          options?.oauthScheme ?? 'com.tumbleweedlabs.outpost'
        }</string>`;
  const faceIdBlock =
    options?.faceIdUsageDescription === null
      ? ''
      : `  <key>NSFaceIDUsageDescription</key>\n  <string>${
          options?.faceIdUsageDescription ??
          'Unlock Outpost to choose a Drive folder when sharing.'
        }</string>`;
  const activationRule =
    options?.activationRuleXml ??
    `<dict>
        <key>NSExtensionActivationSupportsFileWithMaxCount</key>
        <integer>20</integer>
        <key>NSExtensionActivationSupportsText</key>
        <true/>
      </dict>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key>
  <string>$(CURRENT_PROJECT_VERSION)</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionAttributes</key>
    <dict>
      <key>NSExtensionActivationRule</key>
      ${activationRule}
    </dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.share-services</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).ShareViewController</string>
  </dict>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
${oauthSchemeBlock}
${faceIdBlock}
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
  </dict>
</dict>
</plist>
`;
}

function buildValidFileProviderInfoPlistXml(options?: {
  bundleIdentifier?: string;
  appGroup?: string;
  keychainGroup?: string;
  supportsEnumeration?: boolean;
  includeForbiddenDocGroup?: boolean;
}): string {
  const bundleId = options?.bundleIdentifier ?? 'com.tumbleweedlabs.outpost.file-provider';
  const appGroup = options?.appGroup ?? 'group.com.tumbleweedlabs.outpost';
  const keychainGroup = options?.keychainGroup ?? '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost';
  const supportsEnum = options?.supportsEnumeration ?? true;
  const docGroupLine = options?.includeForbiddenDocGroup
    ? '    <key>NSExtensionFileProviderDocumentGroup</key>\n    <string>group.com.tumbleweedlabs.outpost</string>\n'
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key>
  <string>$(CURRENT_PROJECT_VERSION)</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionFileProviderSupportsEnumeration</key>
    <${supportsEnum ? 'true' : 'false'}/>
${docGroupLine}    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.fileprovider-nonui</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).FileProviderExtension</string>
  </dict>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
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

function buildValidShareExtensionsMap() {
  return {
    shareExtension: {
      infoPlistXml: buildValidShareInfoPlistXml(),
      entitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: false }),
    },
    fileProviderExtension: {
      infoPlistXml: buildValidFileProviderInfoPlistXml(),
      entitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: false }),
    },
  };
}

function writeValidPrebuiltDirs(
  root: string,
  options?: {
    teamId?: string;
    includeGoogleServices?: boolean;
    googleServicesPackage?: string;
    includeFiltering?: boolean;
    omitShareExtension?: boolean;
    omitFileProviderExtension?: boolean;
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
  if (!options?.omitShareExtension) {
    fs.mkdirSync(path.join(iosDir, 'OutpostShareExtension'), { recursive: true });
    fs.writeFileSync(
      path.join(iosDir, 'OutpostShareExtension', 'Info.plist'),
      buildValidShareInfoPlistXml(),
    );
    fs.writeFileSync(
      path.join(iosDir, 'OutpostShareExtension', 'OutpostShareExtension.entitlements'),
      buildValidNseEntitlementsXml({ includeFiltering: false }),
    );
  }
  if (!options?.omitFileProviderExtension) {
    fs.mkdirSync(path.join(iosDir, 'OutpostFileProvider'), { recursive: true });
    fs.writeFileSync(
      path.join(iosDir, 'OutpostFileProvider', 'Info.plist'),
      buildValidFileProviderInfoPlistXml(),
    );
    fs.writeFileSync(
      path.join(iosDir, 'OutpostFileProvider', 'OutpostFileProvider.entitlements'),
      buildValidNseEntitlementsXml({ includeFiltering: false }),
    );
  }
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
      const mergedXml = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        includeShareActivity: true,
        includeDocumentsProvider: true,
      });
      expect(
        validatePrebuiltAndroidManifestXml(mergedXml, {
          variant: 'production',
          isMergedManifest: true,
        }),
      ).toEqual([]);

      const mergedWithoutShare = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        includeShareActivity: false,
        includeDocumentsProvider: true,
      });
      expect(
        validatePrebuiltAndroidManifestXml(mergedWithoutShare, {
          variant: 'production',
          isMergedManifest: true,
        }).some((e) => e.includes('OutpostShareActivity')),
      ).toBe(true);

      const mergedWithoutDocsProvider = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        includeShareActivity: true,
        includeDocumentsProvider: false,
      });
      expect(
        validatePrebuiltAndroidManifestXml(mergedWithoutDocsProvider, {
          variant: 'production',
          isMergedManifest: true,
        }).some((e) => e.includes('OutpostDocumentsProvider')),
      ).toBe(true);

      const mergedWithBanned = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        includeShareActivity: true,
        includeDocumentsProvider: true,
        extraPermissions: ['<uses-permission android:name="android.permission.CALL_PHONE" />'],
      });
      const errors = validatePrebuiltAndroidManifestXml(mergedWithBanned, {
        variant: 'production',
        isMergedManifest: true,
      });
      expect(errors.some((e) => e.includes('CALL_PHONE'))).toBe(true);
    });

    it('validates outpost-documents-provider AndroidManifest.xml (authority, MANAGE_DOCUMENTS, DOCUMENTS_PROVIDER, exported, grantUriPermissions, zero permissions) (#1245)', () => {
      const realDocsManifest = fs.readFileSync(
        path.join(
          MOBILE_ROOT,
          'modules',
          'outpost-documents-provider',
          'android',
          'src',
          'main',
          'AndroidManifest.xml',
        ),
        'utf8',
      );
      expect(validateAndroidDocumentsProviderModuleManifestXml(realDocsManifest)).toEqual([]);

      const wrongAuthority = realDocsManifest.replace(
        '${applicationId}.documents',
        'com.example.wrong',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(wrongAuthority).some((e) =>
          e.includes('authorities'),
        ),
      ).toBe(true);

      const notExported = realDocsManifest.replace(
        'android:exported="true"',
        'android:exported="false"',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(notExported).some((e) =>
          e.includes('exported'),
        ),
      ).toBe(true);

      const noGrantUri = realDocsManifest.replace(
        'android:grantUriPermissions="true"',
        'android:grantUriPermissions="false"',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(noGrantUri).some((e) =>
          e.includes('grantUriPermissions'),
        ),
      ).toBe(true);

      const wrongPermission = realDocsManifest.replace(
        'android.permission.MANAGE_DOCUMENTS',
        'android.permission.INTERNET',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(wrongPermission).some((e) =>
          e.includes('MANAGE_DOCUMENTS'),
        ),
      ).toBe(true);

      const missingAction = realDocsManifest.replace(
        'android.content.action.DOCUMENTS_PROVIDER',
        'android.intent.action.VIEW',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(missingAction).some((e) =>
          e.includes('DOCUMENTS_PROVIDER'),
        ),
      ).toBe(true);

      const withBannedPerm = realDocsManifest.replace(
        '<application>',
        '<uses-permission android:name="android.permission.MANAGE_EXTERNAL_STORAGE" />\n  <application>',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(withBannedPerm).some((e) =>
          e.includes('MANAGE_EXTERNAL_STORAGE'),
        ),
      ).toBe(true);
    });

    it('validates outpost-share AndroidManifest.xml (OutpostShareActivity exported, ACTION_SEND/ACTION_SEND_MULTIPLE, zero banned permissions) (#1243)', () => {
      const realShareManifest = fs.readFileSync(
        path.join(
          MOBILE_ROOT,
          'modules',
          'outpost-share',
          'android',
          'src',
          'main',
          'AndroidManifest.xml',
        ),
        'utf8',
      );
      expect(validateAndroidShareModuleManifestXml(realShareManifest)).toEqual([]);

      const notExported = realShareManifest.replace(
        'android:exported="true"',
        'android:exported="false"',
      );
      expect(
        validateAndroidShareModuleManifestXml(notExported).some((e) => e.includes('exported')),
      ).toBe(true);

      const missingMultiple = realShareManifest.replace(
        'android.intent.action.SEND_MULTIPLE',
        'android.intent.action.VIEW',
      );
      expect(
        validateAndroidShareModuleManifestXml(missingMultiple).some((e) =>
          e.includes('SEND_MULTIPLE'),
        ),
      ).toBe(true);

      const withBannedPerm = realShareManifest.replace(
        '<application>',
        '<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" />\n  <application>',
      );
      expect(
        validateAndroidShareModuleManifestXml(withBannedPerm).some((e) =>
          e.includes('READ_EXTERNAL_STORAGE'),
        ),
      ).toBe(true);
    });
  });

  describe('iOS Info.plist and entitlements validation', () => {
    it('passes valid prebuilt production iOS main app + NSE + Share Extension plists and entitlements', () => {
      const errors = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        extensions: buildValidShareExtensionsMap(),
        identity: prodIdentityWithTeam,
        requireTeamId: true,
        expectNotificationFiltering: false,
        pbxprojContents: 'DEVELOPMENT_TEAM = AB12CD34EF;',
      });
      expect(errors).toEqual([]);
    });

    it('rejects missing OutpostOAuthScheme or NSFaceIDUsageDescription on OutpostShareExtension', () => {
      const missingShareFields = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        extensions: {
          shareExtension: {
            infoPlistXml: buildValidShareInfoPlistXml({
              oauthScheme: null,
              faceIdUsageDescription: null,
            }),
            entitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: false }),
          },
        },
        identity: prodIdentityWithTeam,
      });
      expect(missingShareFields.some((e) => e.includes('OutpostOAuthScheme'))).toBe(true);
      expect(missingShareFields.some((e) => e.includes('NSFaceIDUsageDescription'))).toBe(true);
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
          backgroundModes: ['processing', 'audio', 'remote-notification'],
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(missingMode.some((e) => e.includes('"fetch"'))).toBe(true);

      const missingBgTaskIds = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({
          bgTaskIdentifiers: ['com.expo.modules.backgroundtask.processing'],
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(
        missingBgTaskIds.some((e) => e.includes('com.tumbleweedlabs.outpost.background.refresh')),
      ).toBe(true);
      expect(
        missingBgTaskIds.some((e) =>
          e.includes('com.tumbleweedlabs.outpost.background.processing'),
        ),
      ).toBe(true);
      expect(
        missingBgTaskIds.some((e) => e.includes('com.expo.modules.backgroundtask.processing')),
      ).toBe(true);
    });

    it('enforces a contextual NSFaceIDUsageDescription on prebuilt iOS main Info.plist (#1239)', () => {
      const missingFaceId = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({ faceIdUsageDescription: null }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(missingFaceId.some((e) => e.includes('NSFaceIDUsageDescription'))).toBe(true);

      const genericFaceId = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({
          faceIdUsageDescription: 'Allow $(PRODUCT_NAME) to use Face ID',
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(
        genericFaceId.some((e) => e.includes('NSFaceIDUsageDescription') && e.includes('App Lock')),
      ).toBe(true);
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
        extensions: buildValidShareExtensionsMap(),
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

    it('validates all enabled iOS extensions (NSE, Share Extension, File Provider) and rejects drift or invalid extension plists', () => {
      const allEnabledManifest = JSON.parse(JSON.stringify(manifestWithoutTeam)) as typeof manifest;
      const prodTargets = allEnabledManifest.variants.production.ios.targets as Record<
        string,
        { enabled: boolean }
      >;
      prodTargets.shareExtension!.enabled = true;
      prodTargets.fileProviderExtension!.enabled = true;
      const allEnabledIdentity = resolveIdentity(allEnabledManifest, 'production', {
        APPLE_TEAM_ID: 'AB12CD34EF',
      });

      const root = makeTempDir('outpost-prebuilt-ios-multi-');
      const { iosDir } = writeValidPrebuiltDirs(root, {
        teamId: 'AB12CD34EF',
        omitShareExtension: true,
        omitFileProviderExtension: true,
      });

      // Missing Share and File Provider directories should fail.
      const missingDirs = validatePrebuiltIosDir({
        iosDir,
        identity: allEnabledIdentity,
        requireTeamId: true,
      });
      expect(missingDirs.some((e) => e.includes('OutpostShareExtension'))).toBe(true);
      expect(missingDirs.some((e) => e.includes('OutpostFileProvider'))).toBe(true);

      // Write valid Share Extension + File Provider plists and entitlements + pbxproj team IDs.
      fs.mkdirSync(path.join(iosDir, 'OutpostShareExtension'), { recursive: true });
      fs.writeFileSync(
        path.join(iosDir, 'OutpostShareExtension', 'Info.plist'),
        buildValidShareInfoPlistXml(),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostShareExtension', 'OutpostShareExtension.entitlements'),
        buildValidNseEntitlementsXml({ includeFiltering: false }),
      );
      fs.mkdirSync(path.join(iosDir, 'OutpostFileProvider'), { recursive: true });
      fs.writeFileSync(
        path.join(iosDir, 'OutpostFileProvider', 'Info.plist'),
        buildValidFileProviderInfoPlistXml(),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostFileProvider', 'OutpostFileProvider.entitlements'),
        buildValidNseEntitlementsXml({ includeFiltering: false }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'Outpost.xcodeproj', 'project.pbxproj'),
        `
          buildSettings = { DEVELOPMENT_TEAM = AB12CD34EF; PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost"; };
          buildSettings = { DEVELOPMENT_TEAM = AB12CD34EF; PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.notification-service"; };
          buildSettings = { DEVELOPMENT_TEAM = AB12CD34EF; PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.share"; };
          buildSettings = { DEVELOPMENT_TEAM = AB12CD34EF; PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.file-provider"; };
        `,
      );

      expect(
        validatePrebuiltIosDir({
          iosDir,
          identity: allEnabledIdentity,
          requireTeamId: true,
        }),
      ).toEqual([]);

      // Reject TRUEPREDICATE on Share Extension and NSExtensionFileProviderDocumentGroup on File Provider.
      fs.writeFileSync(
        path.join(iosDir, 'OutpostShareExtension', 'Info.plist'),
        buildValidShareInfoPlistXml({ activationRuleXml: '<string>TRUEPREDICATE</string>' }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostFileProvider', 'Info.plist'),
        buildValidFileProviderInfoPlistXml({ includeForbiddenDocGroup: true }),
      );
      const badExtErrors = validatePrebuiltIosDir({
        iosDir,
        identity: allEnabledIdentity,
        requireTeamId: true,
      });
      expect(badExtErrors.some((e) => e.includes('TRUEPREDICATE'))).toBe(true);
      expect(badExtErrors.some((e) => e.includes('NSExtensionFileProviderDocumentGroup'))).toBe(
        true,
      );
    });

    it('reads committed iosNotificationFiltering and iosMailClient manifest flags when env vars are unset', () => {
      const root = makeTempDir('outpost-prebuilt-committed-flags-');
      const mobileRootTmp = path.join(root, 'mobile');
      fs.mkdirSync(mobileRootTmp, { recursive: true });
      const committedTrueManifest = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
      (
        committedTrueManifest.entitlements as {
          iosNotificationFiltering: boolean;
          iosMailClient: boolean;
        }
      ).iosNotificationFiltering = true;
      (
        committedTrueManifest.entitlements as {
          iosNotificationFiltering: boolean;
          iosMailClient: boolean;
        }
      ).iosMailClient = true;
      fs.writeFileSync(
        path.join(mobileRootTmp, 'identity.manifest.json'),
        JSON.stringify(committedTrueManifest, null, 2),
      );

      const { iosDir } = writeValidPrebuiltDirs(root, {
        teamId: manifest.publisher.iosTeamId ?? '89YC3TME7T',
        includeFiltering: false,
      });

      // With NO env vars set, committed true flags must reject missing entitlements.
      const failedResult = checkPrebuiltManifests({
        mobileRoot: mobileRootTmp,
        iosDir,
        platform: 'ios',
        variant: 'production',
        requireTeamId: true,
        env: {},
      });
      expect(failedResult.ok).toBe(false);
      expect(
        failedResult.errors.some((e) => e.includes(IOS_NOTIFICATION_FILTERING_ENTITLEMENT)),
      ).toBe(true);
      expect(failedResult.errors.some((e) => e.includes(IOS_MAIL_CLIENT_ENTITLEMENT))).toBe(true);

      // Explicit env=0 overrides committed true flags for local dry runs.
      const overriddenResult = checkPrebuiltManifests({
        mobileRoot: mobileRootTmp,
        iosDir,
        platform: 'ios',
        variant: 'production',
        requireTeamId: true,
        env: {
          OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING: '0',
          OUTPOST_ENABLE_IOS_MAIL_CLIENT: '0',
        },
      });
      expect(overriddenResult).toEqual({ ok: true, errors: [] });

      // Writing both entitlements and mailto scheme passes with empty env (committed true honored).
      fs.writeFileSync(
        path.join(iosDir, 'Outpost', 'Info.plist'),
        buildValidMainInfoPlistXml({ includeMailto: true }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'Outpost', 'Outpost.entitlements'),
        buildValidMainEntitlementsXml({ includeMailClient: true }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostNotificationService', 'Info.plist'),
        buildValidNseInfoPlistXml({ filteringEnabled: true }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostNotificationService', 'OutpostNotificationService.entitlements'),
        buildValidNseEntitlementsXml({ includeFiltering: true }),
      );

      const passedResult = checkPrebuiltManifests({
        mobileRoot: mobileRootTmp,
        iosDir,
        platform: 'ios',
        variant: 'production',
        requireTeamId: true,
        env: {},
      });
      expect(passedResult).toEqual({ ok: true, errors: [] });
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

    it('rejects Android prebuilt manifests missing ACTION_SENDTO or ACTION_VIEW mailto: intent filters (#1238)', () => {
      const missingSendto = validatePrebuiltAndroidManifestXml(
        buildValidAndroidManifestXml({ omitMailtoSendto: true }),
        { variant: 'production' },
      );
      expect(missingSendto.some((e) => e.includes('android.intent.action.SENDTO') && e.includes('mailto'))).toBe(
        true,
      );

      const missingView = validatePrebuiltAndroidManifestXml(
        buildValidAndroidManifestXml({ omitMailtoView: true }),
        { variant: 'production' },
      );
      expect(missingView.some((e) => e.includes('android.intent.action.VIEW') && e.includes('mailto'))).toBe(
        true,
      );
    });

    it('rejects Android prebuilt manifests missing .ics/.vcf MIME or webcal:// intent filters (#1240)', () => {
      for (const mime of ['text/calendar', 'text/vcard', 'text/x-vcard']) {
        const errs = validatePrebuiltAndroidManifestXml(
          buildValidAndroidManifestXml({ omitImportMime: mime }),
          { variant: 'production' },
        );
        expect(errs.some((e) => e.includes(mime))).toBe(true);
      }

      for (const scheme of ['webcal', 'webcals']) {
        const errs = validatePrebuiltAndroidManifestXml(
          buildValidAndroidManifestXml({ omitWebcalScheme: scheme }),
          { variant: 'production' },
        );
        expect(errs.some((e) => e.includes(`${scheme}://`))).toBe(true);
      }
    });

    it('rejects iOS prebuilt Info.plist missing CFBundleDocumentTypes, wrong LSHandlerRank, or LSSupportsOpeningDocumentsInPlace=true (#1240)', () => {
      const identity = resolveIdentity(loadIdentityManifest(), 'production', {});

      const missingDocs = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({ omitDocumentTypes: true }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity,
      });
      expect(missingDocs.some((e) => e.includes('public.calendar-event'))).toBe(true);
      expect(missingDocs.some((e) => e.includes('com.apple.ical.ics'))).toBe(true);
      expect(missingDocs.some((e) => e.includes('public.vcard'))).toBe(true);

      const wrongRank = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({ icsHandlerRank: 'Owner' }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity,
      });
      expect(wrongRank.some((e) => e.includes('LSHandlerRank') && e.includes('Alternate'))).toBe(true);

      const inPlaceTrue = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({ supportsOpeningDocumentsInPlace: true }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity,
      });
      expect(inPlaceTrue.some((e) => e.includes('LSSupportsOpeningDocumentsInPlace'))).toBe(true);
    });
  });
});
