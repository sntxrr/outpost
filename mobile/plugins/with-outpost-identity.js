const fs = require('node:fs');
const path = require('node:path');

const {
  AndroidConfig,
  withAndroidManifest,
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withMainActivity,
  withPodfile,
  withXcodeProject,
} = require('@expo/config-plugins');

const {
  IOS_MAIL_CLIENT_ENV,
  IOS_NOTIFICATION_FILTERING_ENV,
  resolveBooleanEntitlementFlag,
} = require('./identity-manifest');

const IOS_HELPER_PODFILE_MARKER = '# [outpost-auth-refresh-helper]';
const IOS_NOTIFICATION_SERVICE_PODFILE_MARKER = '# [outpost-notification-service]';
const IOS_SHARE_EXTENSION_PODFILE_MARKER = '# [outpost-share-extension]';
const IOS_FILE_PROVIDER_PODFILE_MARKER = '# [outpost-file-provider]';
const IOS_NOTIFICATION_FILTERING_ENTITLEMENT = 'com.apple.developer.usernotifications.filtering';
const IOS_NOTIFICATION_FILTERING_SWIFT_FLAG = 'OUTPOST_NOTIFICATION_FILTERING';
const IOS_MAIL_CLIENT_ENTITLEMENT = 'com.apple.developer.mail-client';
const ANDROID_MAILTO_INTENT_ACTIONS = Object.freeze([
  'android.intent.action.SENDTO',
  'android.intent.action.VIEW',
]);
const ANDROID_IMPORT_MIME_TYPES = Object.freeze([
  'text/calendar',
  'text/vcard',
  'text/x-vcard',
]);
const ANDROID_WEBCAL_SCHEMES = Object.freeze(['webcal', 'webcals']);
const IOS_IMPORT_DOCUMENT_TYPES = Object.freeze([
  Object.freeze({
    CFBundleTypeName: 'iCalendar Event',
    LSHandlerRank: 'Alternate',
    LSItemContentTypes: Object.freeze(['public.calendar-event', 'com.apple.ical.ics']),
  }),
  Object.freeze({
    CFBundleTypeName: 'vCard Contact',
    LSHandlerRank: 'Alternate',
    LSItemContentTypes: Object.freeze(['public.vcard']),
  }),
]);
const IOS_EXTENSION_KEYS = Object.freeze([
  'notificationServiceExtension',
  'shareExtension',
  'fileProviderExtension',
]);

function resolveIosNotificationFilteringEnabled(identity, env = process.env) {
  const baseFlag = Boolean(identity?.entitlements?.iosNotificationFiltering);
  return resolveBooleanEntitlementFlag(baseFlag, env, IOS_NOTIFICATION_FILTERING_ENV);
}

function resolveIosMailClientEnabled(identity, env = process.env) {
  const baseFlag = Boolean(identity?.entitlements?.iosMailClient);
  return resolveBooleanEntitlementFlag(baseFlag, env, IOS_MAIL_CLIENT_ENV);
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function mergeUniqueStrings(existing, required) {
  const list = Array.isArray(existing) ? existing.filter((v) => typeof v === 'string') : [];
  if (!list.includes(required)) {
    return [...list, required];
  }
  return list;
}

function applyIosIdentityEntitlements(entitlements, identity, env = process.env) {
  const enableMailClient = resolveIosMailClientEnabled(identity, env);
  const nextEntitlements = {
    ...entitlements,
    'com.apple.security.application-groups': mergeUniqueStrings(
      entitlements['com.apple.security.application-groups'],
      identity.ios.appGroup,
    ),
    'keychain-access-groups': mergeUniqueStrings(
      entitlements['keychain-access-groups'],
      identity.ios.keychainAccessGroup,
    ),
  };

  if (enableMailClient) {
    nextEntitlements[IOS_MAIL_CLIENT_ENTITLEMENT] = true;
  } else {
    delete nextEntitlements[IOS_MAIL_CLIENT_ENTITLEMENT];
  }

  return nextEntitlements;
}

function applyIosIdentityInfoPlist(infoPlist, identity, env = process.env) {
  const enableMailClient = resolveIosMailClientEnabled(identity, env);
  const existingUrlTypes = Array.isArray(infoPlist.CFBundleURLTypes)
    ? infoPlist.CFBundleURLTypes.map((entry) =>
        entry && typeof entry === 'object'
          ? {
              ...entry,
              ...(Array.isArray(entry.CFBundleURLSchemes)
                ? { CFBundleURLSchemes: [...entry.CFBundleURLSchemes] }
                : {}),
            }
          : entry,
      )
    : [];
  const hasScheme = existingUrlTypes.some(
    (entry) =>
      Array.isArray(entry.CFBundleURLSchemes) &&
      entry.CFBundleURLSchemes.includes(identity.oauth.scheme),
  );

  if (!hasScheme) {
    existingUrlTypes.push({
      CFBundleURLName: identity.ios.bundleIdentifier,
      CFBundleURLSchemes: [identity.oauth.scheme],
    });
  }

  let finalUrlTypes = existingUrlTypes;
  if (enableMailClient) {
    const hasMailtoScheme = finalUrlTypes.some(
      (entry) =>
        Array.isArray(entry.CFBundleURLSchemes) && entry.CFBundleURLSchemes.includes('mailto'),
    );
    if (!hasMailtoScheme) {
      finalUrlTypes.push({
        CFBundleURLName: `${identity.ios.bundleIdentifier}.mailto`,
        CFBundleURLSchemes: ['mailto'],
      });
    }
  } else {
    finalUrlTypes = finalUrlTypes
      .map((entry) => {
        if (!entry || !Array.isArray(entry.CFBundleURLSchemes)) {
          return entry;
        }
        const filteredSchemes = entry.CFBundleURLSchemes.filter(
          (scheme) => typeof scheme === 'string' && scheme.toLowerCase() !== 'mailto',
        );
        if (filteredSchemes.length === 0) {
          return null;
        }
        return { ...entry, CFBundleURLSchemes: filteredSchemes };
      })
      .filter(Boolean);
  }

  const existingDocTypes = Array.isArray(infoPlist.CFBundleDocumentTypes)
    ? infoPlist.CFBundleDocumentTypes.map((entry) =>
        entry && typeof entry === 'object'
          ? {
              ...entry,
              ...(Array.isArray(entry.LSItemContentTypes)
                ? { LSItemContentTypes: [...entry.LSItemContentTypes] }
                : {}),
            }
          : entry,
      )
    : [];

  for (const requiredDocType of IOS_IMPORT_DOCUMENT_TYPES) {
    const existingIdx = existingDocTypes.findIndex(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        Array.isArray(entry.LSItemContentTypes) &&
        requiredDocType.LSItemContentTypes.some((uti) => entry.LSItemContentTypes.includes(uti)),
    );
    if (existingIdx >= 0) {
      const current = existingDocTypes[existingIdx];
      const mergedUtis = [...current.LSItemContentTypes];
      for (const uti of requiredDocType.LSItemContentTypes) {
        if (!mergedUtis.includes(uti)) {
          mergedUtis.push(uti);
        }
      }
      existingDocTypes[existingIdx] = {
        ...current,
        CFBundleTypeName: current.CFBundleTypeName || requiredDocType.CFBundleTypeName,
        LSHandlerRank: requiredDocType.LSHandlerRank,
        LSItemContentTypes: mergedUtis,
      };
    } else {
      existingDocTypes.push({
        CFBundleTypeName: requiredDocType.CFBundleTypeName,
        LSHandlerRank: requiredDocType.LSHandlerRank,
        LSItemContentTypes: [...requiredDocType.LSItemContentTypes],
      });
    }
  }

  const nextInfoPlist = {
    ...infoPlist,
    CFBundleURLTypes: finalUrlTypes,
    CFBundleDocumentTypes: existingDocTypes,
    LSSupportsOpeningDocumentsInPlace: false,
    OutpostIdentityVariant: identity.variant,
    OutpostOAuthClientId: identity.oauth.clientId,
    OutpostOAuthRedirectUri: identity.oauth.redirectUri,
    OutpostAppGroup: identity.ios.appGroup,
    OutpostKeychainAccessGroup: identity.ios.keychainAccessGroup,
    OutpostMailClientEnabled: enableMailClient,
  };

  if (identity.variant === 'production') {
    // ADR-0035: Production builds talk only over HTTPS with no cleartext ATS or local-networking
    // HTTP exceptions. LAN self-hosters connect over HTTPS (trusted via Tailscale or user-installed
    // CAs), which uses standard TLS validation rather than NSAllowsLocalNetworking cleartext HTTP.
    nextInfoPlist.NSAppTransportSecurity = {
      NSAllowsArbitraryLoads: false,
    };
  }

  return nextInfoPlist;
}

/**
 * Builds the configuration for the small test-only iOS helper target used to
 * verify concurrent two-process token refresh against the shared standard
 * Keychain group and App Group file lock (#1042 / W0-B6b).
 *
 * Returns null for production builds or whenever authRefreshHelper is disabled.
 */
function buildIosHelperTargetConfig(identity) {
  const helper = identity.ios.targets.authRefreshHelper;
  if (!helper || !helper.enabled) {
    return null;
  }
  if (identity.variant === 'production') {
    throw new Error('Test-only iOS authRefreshHelper target must never be enabled in production.');
  }

  return {
    targetName: helper.name,
    bundleIdentifier: helper.bundleIdentifier,
    appGroup: helper.appGroup,
    keychainAccessGroup: helper.keychainAccessGroup,
    entitlements: {
      'com.apple.security.application-groups': [helper.appGroup],
      'keychain-access-groups': [helper.keychainAccessGroup],
    },
    infoPlist: {
      CFBundleDisplayName: helper.name,
      CFBundleIdentifier: helper.bundleIdentifier,
      CFBundleName: helper.name,
      OutpostAppGroup: helper.appGroup,
      OutpostKeychainAccessGroup: helper.keychainAccessGroup,
      OutpostOAuthClientId: identity.oauth.clientId,
      OutpostTestOnlyHelper: true,
    },
  };
}

function renderIosHelperTargetEntitlementsPlist(helper) {
  const appGroups = helper.entitlements['com.apple.security.application-groups']
    .map((group) => `    <string>${escapeXml(group)}</string>`)
    .join('\n');
  const keychainGroups = helper.entitlements['keychain-access-groups']
    .map((group) => `    <string>${escapeXml(group)}</string>`)
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>com.apple.security.application-groups</key>',
    '  <array>',
    appGroups,
    '  </array>',
    '  <key>keychain-access-groups</key>',
    '  <array>',
    keychainGroups,
    '  </array>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function renderIosHelperTargetInfoPlist(helper) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>$(DEVELOPMENT_LANGUAGE)</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${escapeXml(helper.infoPlist.CFBundleDisplayName)}</string>`,
    '  <key>CFBundleExecutable</key>',
    '  <string>$(EXECUTABLE_NAME)</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${escapeXml(helper.infoPlist.CFBundleIdentifier)}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${escapeXml(helper.infoPlist.CFBundleName)}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    '  <string>0.1.0</string>',
    '  <key>CFBundleVersion</key>',
    '  <string>1</string>',
    '  <key>UIApplicationSceneManifest</key>',
    '  <dict>',
    '    <key>UIApplicationSupportsMultipleScenes</key>',
    '    <false/>',
    '    <key>UISceneConfigurations</key>',
    '    <dict>',
    '      <key>UIWindowSceneSessionRoleApplication</key>',
    '      <array>',
    '        <dict>',
    '          <key>UISceneConfigurationName</key>',
    '          <string>Default Configuration</string>',
    '          <key>UISceneDelegateClassName</key>',
    '          <string>$(PRODUCT_MODULE_NAME).SceneDelegate</string>',
    '        </dict>',
    '      </array>',
    '    </dict>',
    '  </dict>',
    '  <key>OutpostAppGroup</key>',
    `  <string>${escapeXml(helper.infoPlist.OutpostAppGroup)}</string>`,
    '  <key>OutpostKeychainAccessGroup</key>',
    `  <string>${escapeXml(helper.infoPlist.OutpostKeychainAccessGroup)}</string>`,
    '  <key>OutpostOAuthClientId</key>',
    `  <string>${escapeXml(helper.infoPlist.OutpostOAuthClientId)}</string>`,
    '  <key>OutpostTestOnlyHelper</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function renderIosHelperStubSwift(helper) {
  return [
    'import Foundation',
    'import UIKit',
    '',
    '/// Test-only iOS helper target scaffolded from mobile/identity.manifest.json.',
    '/// Ticket #1042 wires this target directly to outpost-auth-store for concurrent',
    '/// two-process refresh verification (W0-B6b).',
    '@main',
    'final class OutpostAuthRefreshHelperAppDelegate: UIResponder, UIApplicationDelegate {',
    `  static let bundleIdentifier = "${helper.bundleIdentifier}"`,
    `  static let appGroup = "${helper.appGroup}"`,
    `  static let keychainAccessGroup = "${helper.keychainAccessGroup}"`,
    '',
    '  func application(',
    '    _ application: UIApplication,',
    '    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil',
    '  ) -> Bool {',
    '    return true',
    '  }',
    '',
    '  func application(',
    '    _ application: UIApplication,',
    '    configurationForConnecting connectingSceneSession: UISceneSession,',
    '    options: UIScene.ConnectionOptions',
    '  ) -> UISceneConfiguration {',
    '    return UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)',
    '  }',
    '}',
    '',
    'final class SceneDelegate: UIResponder, UIWindowSceneDelegate {',
    '  var window: UIWindow?',
    '',
    '  func scene(',
    '    _ scene: UIScene,',
    '    willConnectTo session: UISceneSession,',
    '    options connectionOptions: UIScene.ConnectionOptions',
    '  ) {',
    '    guard let windowScene = scene as? UIWindowScene else { return }',
    '    let window = UIWindow(windowScene: windowScene)',
    '    window.rootViewController = UIViewController()',
    '    window.makeKeyAndVisible()',
    '    self.window = window',
    '  }',
    '}',
    '',
  ].join('\n');
}

/**
 * Adds a CocoaPods target block for the test-only iOS helper target so #1042 can
 * link `outpost-auth-store` into it cleanly via Podfile.
 */
function applyIosHelperPodfileTarget(podfileContents, helper) {
  if (podfileContents.includes(IOS_HELPER_PODFILE_MARKER)) {
    return podfileContents;
  }

  const block = [
    '',
    IOS_HELPER_PODFILE_MARKER,
    `target '${helper.targetName}' do`,
    "  use_frameworks! :linkage => podfile_properties['ios.useFrameworks'].to_sym if podfile_properties['ios.useFrameworks']",
    "  use_frameworks! :linkage => ENV['USE_FRAMEWORKS'].to_sym if ENV['USE_FRAMEWORKS']",
    "  auth_store_podspec = File.expand_path('../modules/outpost-auth-store/ios/OutpostAuthStore.podspec', __dir__)",
    '  if File.exist?(auth_store_podspec)',
    "    pod 'OutpostAuthStore/Core', :path => '../modules/outpost-auth-store/ios'",
    '  end',
    'end',
    '',
  ].join('\n');

  return `${podfileContents.trimEnd()}\n${block}`;
}

function hasTargetByName(project, targetName) {
  return Boolean(
    project.pbxTargetByName(targetName) || project.pbxTargetByName(`"${targetName}"`),
  );
}

function addIosHelperTargetToXcodeProject(project, helper, iosTeamId) {
  if (hasTargetByName(project, helper.targetName)) {
    return;
  }

  const target = project.addTarget(
    helper.targetName,
    'application',
    helper.targetName,
    helper.bundleIdentifier,
  );

  // xcode's addTarget creates a PBXBuildFile for productFile in "Copy Files" even for
  // standalone 'application' targets where no Copy Files build phase exists, and when
  // PBXTargetDependency already exists (for example after NSE runs first in Expo's
  // LIFO mod order) it also attaches the standalone helper as a build dependency of
  // the main app target. Strip both so device builds of the main app never try to
  // compile or code-sign the simulator-only helper target.
  const productRef = target.pbxNativeTarget.productReference;
  const buildFileSection = project.pbxBuildFileSection();
  for (const key of Object.keys(buildFileSection)) {
    if (key.endsWith('_comment')) continue;
    const entry = buildFileSection[key];
    if (entry && entry.fileRef === productRef) {
      delete buildFileSection[key];
      delete buildFileSection[`${key}_comment`];
    }
  }

  const objects = project.hash?.project?.objects || {};
  const depSection = objects.PBXTargetDependency || {};
  const proxySection = objects.PBXContainerItemProxy || {};
  const removedDepUuids = new Set();
  for (const depUuid of Object.keys(depSection)) {
    if (depUuid.endsWith('_comment')) continue;
    const dep = depSection[depUuid];
    if (dep && dep.target === target.uuid) {
      removedDepUuids.add(depUuid);
      if (dep.targetProxy) {
        delete proxySection[dep.targetProxy];
        delete proxySection[`${dep.targetProxy}_comment`];
      }
      delete depSection[depUuid];
      delete depSection[`${depUuid}_comment`];
    }
  }
  if (removedDepUuids.size > 0) {
    const nativeTargets = objects.PBXNativeTarget || {};
    for (const nativeUuid of Object.keys(nativeTargets)) {
      if (nativeUuid.endsWith('_comment')) continue;
      const nativeTarget = nativeTargets[nativeUuid];
      if (nativeTarget && Array.isArray(nativeTarget.dependencies)) {
        nativeTarget.dependencies = nativeTarget.dependencies.filter(
          (entry) => !removedDepUuids.has(entry?.value),
        );
      }
    }
  }

  // Create an empty group first and register each file cleanly:
  // - Info.plist and entitlements as pure file references (no orphan Resources build files)
  // - AuthRefreshHelperApp.swift once via addSourceFile attached to the target's Sources phase
  const group = project.addPbxGroup([], helper.targetName, helper.targetName);
  const mainGroupId = project.getFirstProject().firstProject.mainGroup;
  project.addToPbxGroup(group.uuid, mainGroupId);

  project.addFile('Info.plist', group.uuid);
  project.addFile(`${helper.targetName}.entitlements`, group.uuid);

  project.addBuildPhase([], 'PBXSourcesBuildPhase', 'Sources', target.uuid);
  project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', target.uuid);
  project.addBuildPhase([], 'PBXResourcesBuildPhase', 'Resources', target.uuid);
  project.addSourceFile('AuthRefreshHelperApp.swift', { target: target.uuid }, group.uuid);

  const firstProject = project.getFirstProject().firstProject;
  firstProject.attributes = firstProject.attributes || {};
  firstProject.attributes.TargetAttributes = firstProject.attributes.TargetAttributes || {};
  firstProject.attributes.TargetAttributes[target.uuid] = {
    CreatedOnToolsVersion: '16.0',
    ProvisioningStyle: 'Automatic',
    ...(iosTeamId ? { DevelopmentTeam: iosTeamId } : {}),
  };

  const configurations = project.pbxXCBuildConfigurationSection();
  for (const key of Object.keys(configurations)) {
    const entry = configurations[key];
    if (
      typeof entry === 'object' &&
      entry !== null &&
      entry.buildSettings?.PRODUCT_BUNDLE_IDENTIFIER === `"${helper.bundleIdentifier}"`
    ) {
      entry.buildSettings.CODE_SIGN_ENTITLEMENTS = `"${helper.targetName}/${helper.targetName}.entitlements"`;
      entry.buildSettings.INFOPLIST_FILE = `"${helper.targetName}/Info.plist"`;
      entry.buildSettings.SWIFT_VERSION = '5.0';
      entry.buildSettings.TARGETED_DEVICE_FAMILY = '"1,2"';
      if (iosTeamId) {
        entry.buildSettings.DEVELOPMENT_TEAM = iosTeamId;
      }
    }
  }
}

const IOS_EXTENSION_DEFINITIONS = Object.freeze({
  notificationServiceExtension: {
    extensionPointIdentifier: 'com.apple.usernotifications.service',
    principalClass: '$(PRODUCT_MODULE_NAME).NotificationService',
    podfileMarker: IOS_NOTIFICATION_SERVICE_PODFILE_MARKER,
    sourceDirParts: ['modules', 'outpost-push', 'ios', 'NotificationService'],
    defaultStubFilename: 'NotificationService.swift',
    systemFrameworks: [],
    pods: [
      {
        varName: 'auth_store_podspec',
        podspecRelativePath: '../modules/outpost-auth-store/ios/OutpostAuthStore.podspec',
        podPath: '../modules/outpost-auth-store/ios',
        podNames: ['OutpostAuthStore/Core'],
      },
      {
        varName: 'push_podspec',
        podspecRelativePath: '../modules/outpost-push/ios/OutpostPush.podspec',
        podPath: '../modules/outpost-push/ios',
        podNames: ['OutpostPush/Core'],
      },
    ],
  },
  shareExtension: {
    extensionPointIdentifier: 'com.apple.share-services',
    principalClass: '$(PRODUCT_MODULE_NAME).ShareViewController',
    podfileMarker: IOS_SHARE_EXTENSION_PODFILE_MARKER,
    sourceDirParts: ['modules', 'outpost-share', 'ios', 'ShareExtension'],
    defaultStubFilename: 'ShareViewController.swift',
    systemFrameworks: ['UniformTypeIdentifiers', 'LocalAuthentication'],
    pods: [
      {
        varName: 'auth_store_podspec',
        podspecRelativePath: '../modules/outpost-auth-store/ios/OutpostAuthStore.podspec',
        podPath: '../modules/outpost-auth-store/ios',
        podNames: ['OutpostAuthStore/Core'],
      },
      {
        varName: 'tus_podspec',
        podspecRelativePath: '../modules/outpost-tus/ios/OutpostTus.podspec',
        podPath: '../modules/outpost-tus/ios',
        podNames: ['OutpostTus/Core', 'OutpostTus/Transfers'],
      },
      {
        varName: 'share_podspec',
        podspecRelativePath: '../modules/outpost-share/ios/OutpostShare.podspec',
        podPath: '../modules/outpost-share/ios',
        podNames: ['OutpostShare/Core'],
      },
    ],
  },
  fileProviderExtension: {
    extensionPointIdentifier: 'com.apple.fileprovider-nonui',
    principalClass: '$(PRODUCT_MODULE_NAME).FileProviderExtension',
    podfileMarker: IOS_FILE_PROVIDER_PODFILE_MARKER,
    sourceDirParts: ['modules', 'outpost-file-provider', 'ios', 'FileProviderExtension'],
    defaultStubFilename: 'FileProviderExtension.swift',
    systemFrameworks: ['FileProvider', 'UniformTypeIdentifiers'],
    pods: [
      {
        varName: 'auth_store_podspec',
        podspecRelativePath: '../modules/outpost-auth-store/ios/OutpostAuthStore.podspec',
        podPath: '../modules/outpost-auth-store/ios',
        podNames: ['OutpostAuthStore/Core'],
      },
      {
        varName: 'tus_podspec',
        podspecRelativePath: '../modules/outpost-tus/ios/OutpostTus.podspec',
        podPath: '../modules/outpost-tus/ios',
        podNames: ['OutpostTus/Core', 'OutpostTus/Transfers'],
      },
      {
        varName: 'file_provider_podspec',
        podspecRelativePath: '../modules/outpost-file-provider/ios/OutpostFileProvider.podspec',
        podPath: '../modules/outpost-file-provider/ios',
        podNames: ['OutpostFileProvider/Core'],
      },
    ],
  },
});

function renderPlistValueLines(value, indent) {
  if (typeof value === 'boolean') {
    return [`${indent}<${value ? 'true' : 'false'}/>`];
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return [`${indent}<integer>${String(value)}</integer>`];
  }
  if (typeof value === 'string') {
    return [`${indent}<string>${escapeXml(value)}</string>`];
  }
  if (Array.isArray(value)) {
    const lines = [`${indent}<array>`];
    for (const item of value) {
      lines.push(...renderPlistValueLines(item, `${indent}  `));
    }
    lines.push(`${indent}</array>`);
    return lines;
  }
  if (value && typeof value === 'object') {
    const lines = [`${indent}<dict>`];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      lines.push(`${indent}  <key>${escapeXml(k)}</key>`);
      lines.push(...renderPlistValueLines(v, `${indent}  `));
    }
    lines.push(`${indent}</dict>`);
    return lines;
  }
  throw new Error(`Unsupported plist value: ${String(value)}`);
}

/**
 * Builds the configuration for a pure-Swift iOS app extension target
 * (`notificationServiceExtension`, `shareExtension`, or `fileProviderExtension`)
 * from `mobile/identity.manifest.json`.
 *
 * Returns null if the target is missing or disabled (`enabled: false`).
 */
function buildIosExtensionTargetConfig(identity, extensionKey, env = process.env) {
  const definition = IOS_EXTENSION_DEFINITIONS[extensionKey];
  if (!definition) {
    throw new Error(
      `Unsupported iOS extension key "${String(extensionKey)}". Expected one of: ${IOS_EXTENSION_KEYS.join(', ')}.`,
    );
  }

  const target = identity.ios.targets?.[extensionKey];
  if (!target || !target.enabled) {
    return null;
  }

  const enableNotificationFiltering =
    extensionKey === 'notificationServiceExtension'
      ? resolveIosNotificationFilteringEnabled(identity, env)
      : false;

  const entitlements = {
    'com.apple.security.application-groups': [target.appGroup],
    'keychain-access-groups': [target.keychainAccessGroup],
    ...(enableNotificationFiltering ? { [IOS_NOTIFICATION_FILTERING_ENTITLEMENT]: true } : {}),
  };

  let nsExtension;
  const extraInfoPlist = {};
  if (extensionKey === 'notificationServiceExtension') {
    nsExtension = {
      NSExtensionPointIdentifier: definition.extensionPointIdentifier,
      NSExtensionPrincipalClass: definition.principalClass,
    };
    extraInfoPlist.OutpostNotificationFilteringEnabled = enableNotificationFiltering;
  } else if (extensionKey === 'shareExtension') {
    nsExtension = {
      NSExtensionAttributes: {
        NSExtensionActivationRule: {
          NSExtensionActivationSupportsAttachmentsWithMaxCount: 20,
          NSExtensionActivationSupportsFileWithMaxCount: 20,
          NSExtensionActivationSupportsImageWithMaxCount: 20,
          NSExtensionActivationSupportsMovieWithMaxCount: 10,
          NSExtensionActivationSupportsText: true,
          NSExtensionActivationSupportsWebURLWithMaxCount: 1,
        },
      },
      NSExtensionPointIdentifier: definition.extensionPointIdentifier,
      NSExtensionPrincipalClass: definition.principalClass,
    };
    extraInfoPlist.OutpostOAuthScheme = identity.oauth.scheme;
    extraInfoPlist.NSFaceIDUsageDescription =
      'Unlock Outpost to choose a Drive folder when sharing.';
  } else if (extensionKey === 'fileProviderExtension') {
    // Replicated File Provider extension (iOS 16+): NSExtensionFileProviderDocumentGroup
    // must be omitted.
    nsExtension = {
      NSExtensionFileProviderSupportsEnumeration: true,
      NSExtensionPointIdentifier: definition.extensionPointIdentifier,
      NSExtensionPrincipalClass: definition.principalClass,
    };
  }

  const swiftCompilationFlags = enableNotificationFiltering
    ? [IOS_NOTIFICATION_FILTERING_SWIFT_FLAG]
    : [];

  return {
    extensionKey,
    targetName: target.name,
    bundleIdentifier: target.bundleIdentifier,
    variant: identity.variant,
    appGroup: target.appGroup,
    keychainAccessGroup: target.keychainAccessGroup,
    extensionPointIdentifier: definition.extensionPointIdentifier,
    principalClass: definition.principalClass,
    podfileMarker: definition.podfileMarker,
    sourceDirParts: definition.sourceDirParts,
    defaultStubFilename: definition.defaultStubFilename,
    systemFrameworks: definition.systemFrameworks,
    pods: definition.pods,
    swiftCompilationFlags,
    enableNotificationFiltering,
    entitlements,
    infoPlist: {
      CFBundleDisplayName: target.name,
      CFBundleIdentifier: target.bundleIdentifier,
      CFBundleName: target.name,
      NSExtension: nsExtension,
      OutpostAppGroup: target.appGroup,
      OutpostKeychainAccessGroup: target.keychainAccessGroup,
      OutpostOAuthClientId: identity.oauth.clientId,
      OutpostIdentityVariant: identity.variant,
      ...extraInfoPlist,
    },
  };
}

function buildEnabledIosExtensionTargetConfigs(identity, env = process.env) {
  const configs = [];
  for (const key of IOS_EXTENSION_KEYS) {
    const config = buildIosExtensionTargetConfig(identity, key, env);
    if (config) {
      configs.push(config);
    }
  }
  return configs;
}

/**
 * Builds the configuration for the pure-Swift iOS Notification Service Extension
 * target (`OutpostNotificationService` / `OutpostDevNotificationService`) that
 * hydrates zero-content push alerts natively using `OutpostAuthStore/Core`
 * without booting React Native (ADR-0026 / #1165).
 *
 * Reads `entitlements.iosNotificationFiltering` from `mobile/identity.manifest.json`
 * when `OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING` is unset, and honors explicit
 * env overrides (`1`/`0`/`true`/`false`) for local dry runs.
 */
function buildIosNotificationServiceTargetConfig(identity, env = process.env) {
  return buildIosExtensionTargetConfig(identity, 'notificationServiceExtension', env);
}

function renderIosExtensionEntitlementsPlist(ext) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    ...renderPlistValueLines(ext.entitlements, ''),
    '</plist>',
    '',
  ];
  return lines.join('\n');
}

function renderIosNotificationServiceEntitlementsPlist(nse) {
  return renderIosExtensionEntitlementsPlist(nse);
}

function renderIosExtensionInfoPlist(ext) {
  const orderedEntries = {
    CFBundleDevelopmentRegion: '$(DEVELOPMENT_LANGUAGE)',
    CFBundleDisplayName: ext.infoPlist.CFBundleDisplayName,
    CFBundleExecutable: '$(EXECUTABLE_NAME)',
    CFBundleIdentifier: ext.infoPlist.CFBundleIdentifier,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: ext.infoPlist.CFBundleName,
    CFBundlePackageType: 'XPC!',
    CFBundleShortVersionString: '$(MARKETING_VERSION)',
    CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
    NSExtension: ext.infoPlist.NSExtension,
    OutpostAppGroup: ext.infoPlist.OutpostAppGroup,
    OutpostKeychainAccessGroup: ext.infoPlist.OutpostKeychainAccessGroup,
    OutpostOAuthClientId: ext.infoPlist.OutpostOAuthClientId,
    OutpostIdentityVariant: ext.infoPlist.OutpostIdentityVariant,
  };

  for (const [key, value] of Object.entries(ext.infoPlist)) {
    if (Object.prototype.hasOwnProperty.call(orderedEntries, key)) {
      continue;
    }
    orderedEntries[key] = value;
  }

  if (ext.variant === 'production') {
    orderedEntries.NSAppTransportSecurity = {
      NSAllowsArbitraryLoads: false,
    };
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    ...renderPlistValueLines(orderedEntries, ''),
    '</plist>',
    '',
  ];
  return lines.join('\n');
}

function renderIosNotificationServiceInfoPlist(nse) {
  return renderIosExtensionInfoPlist(nse);
}

function renderIosNotificationServiceStubSwift(nse) {
  return [
    'import Foundation',
    'import UserNotifications',
    '',
    '/// Pure-Swift Notification Service Extension scaffolded from mobile/identity.manifest.json.',
    '/// Replaced automatically when modules/outpost-push/ios/NotificationService/NotificationService.swift exists.',
    'final class NotificationService: UNNotificationServiceExtension {',
    `  static let bundleIdentifier = "${nse.bundleIdentifier}"`,
    `  static let appGroup = "${nse.appGroup}"`,
    `  static let keychainAccessGroup = "${nse.keychainAccessGroup}"`,
    '',
    '  private var contentHandler: ((UNNotificationContent) -> Void)?',
    '  private var bestAttemptContent: UNMutableNotificationContent?',
    '',
    '  override func didReceive(',
    '    _ request: UNNotificationRequest,',
    '    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void',
    '  ) {',
    '    self.contentHandler = contentHandler',
    '    let content = (request.content.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()',
    '    self.bestAttemptContent = content',
    '    contentHandler(content)',
    '  }',
    '',
    '  override func serviceExtensionTimeWillExpire() {',
    '    if let contentHandler, let bestAttemptContent {',
    '      contentHandler(bestAttemptContent)',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

function renderIosShareExtensionStubSwift(ext) {
  return [
    'import Foundation',
    'import UIKit',
    'import UniformTypeIdentifiers',
    '',
    '/// Pure-Swift Share Extension scaffolded from mobile/identity.manifest.json.',
    '/// Replaced automatically when modules/outpost-share/ios/ShareExtension/ShareViewController.swift exists.',
    'final class ShareViewController: UIViewController {',
    `  static let bundleIdentifier = "${ext.bundleIdentifier}"`,
    `  static let appGroup = "${ext.appGroup}"`,
    `  static let keychainAccessGroup = "${ext.keychainAccessGroup}"`,
    '',
    '  override func viewDidLoad() {',
    '    super.viewDidLoad()',
    '    extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)',
    '  }',
    '}',
    '',
  ].join('\n');
}

function renderIosFileProviderStubSwift(ext) {
  return [
    'import FileProvider',
    'import Foundation',
    'import UniformTypeIdentifiers',
    '',
    '/// Pure-Swift Replicated File Provider Extension scaffolded from mobile/identity.manifest.json.',
    '/// Replaced automatically when modules/outpost-file-provider/ios/FileProviderExtension/FileProviderExtension.swift exists.',
    'final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension {',
    `  static let bundleIdentifier = "${ext.bundleIdentifier}"`,
    `  static let appGroup = "${ext.appGroup}"`,
    `  static let keychainAccessGroup = "${ext.keychainAccessGroup}"`,
    '',
    '  let domain: NSFileProviderDomain',
    '',
    '  required init(domain: NSFileProviderDomain) {',
    '    self.domain = domain',
    '    super.init()',
    '  }',
    '',
    '  func invalidate() {}',
    '',
    '  func item(for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {',
    '    completionHandler(nil, NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.noSuchItem.rawValue))',
    '    return Progress()',
    '  }',
    '',
    '  func fetchContents(for itemIdentifier: NSFileProviderItemIdentifier, version requestedVersion: NSFileProviderItemVersion?, request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {',
    '    completionHandler(nil, nil, NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.noSuchItem.rawValue))',
    '    return Progress()',
    '  }',
    '',
    '  func createItem(basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?, options: NSFileProviderCreateItemOptions, request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {',
    '    completionHandler(nil, [], false, NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue))',
    '    return Progress()',
    '  }',
    '',
    '  func modifyItem(_ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields, contents newContents: URL?, options: NSFileProviderModifyItemOptions, request: NSFileProviderRequest, completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {',
    '    completionHandler(nil, [], false, NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue))',
    '    return Progress()',
    '  }',
    '',
    '  func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion, options: NSFileProviderDeleteItemOptions, request: NSFileProviderRequest, completionHandler: @escaping (Error?) -> Void) -> Progress {',
    '    completionHandler(NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue))',
    '    return Progress()',
    '  }',
    '',
    '  func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {',
    '    throw NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.notAuthenticated.rawValue)',
    '  }',
    '}',
    '',
  ].join('\n');
}

function renderIosExtensionStubSwift(ext) {
  switch (ext.extensionKey) {
    case 'notificationServiceExtension':
      return renderIosNotificationServiceStubSwift(ext);
    case 'shareExtension':
      return renderIosShareExtensionStubSwift(ext);
    case 'fileProviderExtension':
      return renderIosFileProviderStubSwift(ext);
    default:
      throw new Error(`Unsupported iOS extension key "${String(ext.extensionKey)}".`);
  }
}

/**
 * Adds a CocoaPods target block for a pure-Swift iOS extension linked strictly
 * against shared Swift subspecs (never `use_expo_modules!` or `ExpoModulesCore`).
 */
function applyIosExtensionPodfileTarget(podfileContents, ext) {
  if (podfileContents.includes(ext.podfileMarker)) {
    return podfileContents;
  }

  const lines = [
    '',
    ext.podfileMarker,
    `target '${ext.targetName}' do`,
    "  use_frameworks! :linkage => podfile_properties['ios.useFrameworks'].to_sym if podfile_properties['ios.useFrameworks']",
    "  use_frameworks! :linkage => ENV['USE_FRAMEWORKS'].to_sym if ENV['USE_FRAMEWORKS']",
  ];

  for (const podGroup of ext.pods) {
    lines.push(
      `  ${podGroup.varName} = File.expand_path('${podGroup.podspecRelativePath}', __dir__)`,
      `  if File.exist?(${podGroup.varName})`,
    );
    for (const podName of podGroup.podNames) {
      lines.push(`    pod '${podName}', :path => '${podGroup.podPath}'`);
    }
    lines.push('  end');
  }

  lines.push('end', '');
  return `${podfileContents.trimEnd()}\n${lines.join('\n')}`;
}

const IOS_SPM_SUBSPEC_PODFILE_MARKER = '# [outpost-spm-subspec-support]';

function applyIosSpmSubspecSupportToPodfile(podfileContents) {
  if (podfileContents.includes(IOS_SPM_SUBSPEC_PODFILE_MARKER)) {
    return podfileContents;
  }
  const snippet = [
    '',
    IOS_SPM_SUBSPEC_PODFILE_MARKER,
    '# When a pod declaring spm_dependency (e.g. OutpostTus) is consumed with different',
    '# subspecs across the main app and iOS extensions, CocoaPods splits it into suffixed',
    '# targets such as OutpostTus.default-Core-Transfers and OutpostTus-Core-Transfers.',
    '# Expand exact pod names to every matching split target before RN post_install runs,',
    '# and keep split targets in their per-target CONFIGURATION_BUILD_DIR so they do not',
    '# collide on the shared OutpostTus.swiftmodule / OutpostTus.modulemap outputs.',
    'if defined?(::SPMManager) && !::SPMManager.method_defined?(:outpost_orig_apply_on_post_install)',
    '  ::SPMManager.class_eval do',
    '    alias_method :outpost_orig_apply_on_post_install, :apply_on_post_install',
    '    def apply_on_post_install(installer)',
    '      project = installer.pods_project',
    '      expanded = {}',
    '      split_targets = []',
    '      @dependencies_by_pod.each do |pod_name, deps|',
    '        matching = project.targets.select { |t| t.name == pod_name || t.name.start_with?("#{pod_name}-", "#{pod_name}.") }',
    '        if matching.empty?',
    '          expanded[pod_name] = deps',
    '        else',
    '          split_targets.concat(matching) if matching.length > 1',
    '          matching.each { |t| expanded[t.name] = deps }',
    '        end',
    '      end',
    '      @dependencies_by_pod = expanded',
    '      outpost_orig_apply_on_post_install(installer)',
    '      split_names = split_targets.map(&:name)',
    '      unless split_names.empty?',
    '        search_path = \'${SYMROOT}/${CONFIGURATION}${EFFECTIVE_PLATFORM_NAME}/\'',
    '        project.targets.each do |target|',
    '          is_split = split_names.include?(target.name)',
    '          depends_on_split = target.dependencies.any? { |dep| split_names.include?(dep.target&.name || dep.name) }',
    '          next unless is_split || depends_on_split',
    '          target.build_configurations.each do |config|',
    '            settings = target.build_settings(config.name)',
    '            settings.delete(\'CONFIGURATION_BUILD_DIR\') if is_split',
    '            settings[\'SWIFT_INCLUDE_PATHS\'] ||= [\'$(inherited)\']',
    '            unless settings[\'SWIFT_INCLUDE_PATHS\'].include?(search_path)',
    '              settings[\'SWIFT_INCLUDE_PATHS\'].push(search_path)',
    '            end',
    '          end',
    '        end',
    '      end',
    '    end',
    '  end',
    'end',
    '',
  ].join('\n');
  return `${podfileContents.trimEnd()}\n${snippet}`;
}

function applyIosNotificationServicePodfileTarget(podfileContents, nse) {
  return applyIosExtensionPodfileTarget(podfileContents, nse);
}

function unquotePbxValue(value) {
  return typeof value === 'string' ? value.replace(/^"(.*)"$/, '$1') : '';
}

function findMainApplicationTarget(project, excludedTargetNames) {
  const objs = project.hash?.project?.objects;
  const nativeTargets = objs?.PBXNativeTarget;
  if (!nativeTargets || typeof nativeTargets !== 'object') {
    return null;
  }

  const firstProject = project.getFirstProject()?.firstProject;
  const orderedUuids = Array.isArray(firstProject?.targets)
    ? firstProject.targets
        .map((entry) => (typeof entry === 'string' ? entry : entry?.value))
        .filter(Boolean)
    : Object.keys(nativeTargets).filter((key) => !key.endsWith('_comment'));

  for (const uuid of orderedUuids) {
    const candidate = nativeTargets[uuid];
    if (!candidate || typeof candidate !== 'object') continue;
    const productType = unquotePbxValue(candidate.productType);
    if (productType !== 'com.apple.product-type.application') continue;
    const name = unquotePbxValue(candidate.name);
    if (excludedTargetNames.has(name)) continue;
    return { uuid, target: candidate };
  }

  return null;
}

function ensureHostTargetDependency(project, nse, extensionTargetUuid, excludedTargetNames) {
  const objs = project.hash?.project?.objects;
  if (!objs || typeof objs !== 'object') {
    return;
  }

  const host = findMainApplicationTarget(project, excludedTargetNames);
  if (!host) {
    return;
  }

  if (!objs.PBXContainerItemProxy || typeof objs.PBXContainerItemProxy !== 'object') {
    objs.PBXContainerItemProxy = {};
  }
  if (!objs.PBXTargetDependency || typeof objs.PBXTargetDependency !== 'object') {
    objs.PBXTargetDependency = {};
  }
  if (!Array.isArray(host.target.dependencies)) {
    host.target.dependencies = [];
  }

  const alreadyLinked = host.target.dependencies.some((entry) => {
    const depUuid = typeof entry === 'string' ? entry : entry?.value;
    if (!depUuid) return false;
    const dep = objs.PBXTargetDependency[depUuid];
    return Boolean(dep && dep.target === extensionTargetUuid);
  });
  if (alreadyLinked) {
    return;
  }

  const firstProjectEntry = project.getFirstProject();
  const firstProjectUuid = firstProjectEntry?.uuid || project.hash.project.rootObject;
  const proxyUuid = project.generateUuid();

  objs.PBXContainerItemProxy[proxyUuid] = {
    isa: 'PBXContainerItemProxy',
    containerPortal: firstProjectUuid,
    containerPortal_comment: project.hash.project.rootObject_comment || 'Project object',
    proxyType: 1,
    remoteGlobalIDString: extensionTargetUuid,
    remoteInfo: `"${nse.targetName}"`,
  };
  objs.PBXContainerItemProxy[`${proxyUuid}_comment`] = 'PBXContainerItemProxy';

  const depUuid = project.generateUuid();
  objs.PBXTargetDependency[depUuid] = {
    isa: 'PBXTargetDependency',
    target: extensionTargetUuid,
    target_comment: nse.targetName,
    targetProxy: proxyUuid,
    targetProxy_comment: 'PBXContainerItemProxy',
  };
  objs.PBXTargetDependency[`${depUuid}_comment`] = 'PBXTargetDependency';

  host.target.dependencies.push({
    value: depUuid,
    comment: 'PBXTargetDependency',
  });
}

function consolidateHostExtensionCopyFilesPhase(project, excludedTargetNames, productBuildFileUuids) {
  const objs = project.hash?.project?.objects;
  if (!objs || typeof objs !== 'object') {
    return;
  }

  const host = findMainApplicationTarget(project, excludedTargetNames);
  if (!host || !Array.isArray(host.target.buildPhases)) {
    return;
  }

  const copyPhasesSection = objs.PBXCopyFilesBuildPhase;
  if (!copyPhasesSection || typeof copyPhasesSection !== 'object') {
    return;
  }

  // Collect all PlugIns (dstSubfolderSpec === 13) / "Copy Files" phases across the host target
  // so multiple addTarget(..., 'app_extension', ...) calls consolidate into a single clean phase
  // instead of leaving behind empty duplicate PBXCopyFilesBuildPhase entries.
  const hostCopyPhaseUuids = [];
  for (const phaseEntry of host.target.buildPhases) {
    const phaseUuid = typeof phaseEntry === 'string' ? phaseEntry : phaseEntry?.value;
    if (!phaseUuid) continue;
    const phase = copyPhasesSection[phaseUuid];
    if (!phase || typeof phase !== 'object') continue;
    const dstSpec = Number(phase.dstSubfolderSpec);
    const phaseName = unquotePbxValue(phase.name);
    if (dstSpec === 13 || phaseName === 'Copy Files') {
      hostCopyPhaseUuids.push(phaseUuid);
    }
  }

  if (hostCopyPhaseUuids.length === 0) {
    return;
  }

  const primaryUuid = hostCopyPhaseUuids[0];
  const primaryPhase = copyPhasesSection[primaryUuid];
  if (!Array.isArray(primaryPhase.files)) {
    primaryPhase.files = [];
  }

  const seenBuildFileUuids = new Set(
    primaryPhase.files.map((entry) => (typeof entry === 'string' ? entry : entry?.value)).filter(Boolean),
  );

  for (const duplicateUuid of hostCopyPhaseUuids.slice(1)) {
    const dupPhase = copyPhasesSection[duplicateUuid];
    if (dupPhase && Array.isArray(dupPhase.files)) {
      for (const entry of dupPhase.files) {
        const bfUuid = typeof entry === 'string' ? entry : entry?.value;
        if (bfUuid && !seenBuildFileUuids.has(bfUuid)) {
          primaryPhase.files.push(entry);
          seenBuildFileUuids.add(bfUuid);
        }
      }
    }
    delete copyPhasesSection[duplicateUuid];
    delete copyPhasesSection[`${duplicateUuid}_comment`];
  }

  const removedSet = new Set(hostCopyPhaseUuids.slice(1));
  if (removedSet.size > 0) {
    host.target.buildPhases = host.target.buildPhases.filter((entry) => {
      const phaseUuid = typeof entry === 'string' ? entry : entry?.value;
      return !removedSet.has(phaseUuid);
    });
  }

  for (const bfUuid of productBuildFileUuids) {
    if (!seenBuildFileUuids.has(bfUuid)) {
      primaryPhase.files.push({
        value: bfUuid,
        comment: 'in Copy Files',
      });
      seenBuildFileUuids.add(bfUuid);
    }
  }
}

function addSystemFrameworkToTarget(project, frameworkName, targetUuid, frameworksPhaseUuid) {
  const objs = project.hash?.project?.objects;
  if (!objs || typeof objs !== 'object') {
    return;
  }

  const fullName = frameworkName.endsWith('.framework')
    ? frameworkName
    : `${frameworkName}.framework`;
  const sdkPath = `System/Library/Frameworks/${fullName}`;

  if (!objs.PBXFileReference || typeof objs.PBXFileReference !== 'object') {
    objs.PBXFileReference = {};
  }
  if (!objs.PBXBuildFile || typeof objs.PBXBuildFile !== 'object') {
    objs.PBXBuildFile = {};
  }

  let fileRefUuid = null;
  for (const [uuid, entry] of Object.entries(objs.PBXFileReference)) {
    if (uuid.endsWith('_comment') || !entry || typeof entry !== 'object') continue;
    const entryPath = unquotePbxValue(entry.path);
    const entryName = unquotePbxValue(entry.name);
    if (entryPath === sdkPath || entryName === fullName) {
      fileRefUuid = uuid;
      break;
    }
  }

  if (!fileRefUuid) {
    fileRefUuid = project.generateUuid();
    objs.PBXFileReference[fileRefUuid] = {
      isa: 'PBXFileReference',
      lastKnownFileType: 'wrapper.framework',
      name: `"${fullName}"`,
      path: `"${sdkPath}"`,
      sourceTree: 'SDKROOT',
    };
    objs.PBXFileReference[`${fileRefUuid}_comment`] = fullName;
  }

  let fwPhase = frameworksPhaseUuid ? objs.PBXFrameworksBuildPhase?.[frameworksPhaseUuid] : null;
  if (!fwPhase) {
    const targetObj = objs.PBXNativeTarget?.[targetUuid];
    const phaseRefs = Array.isArray(targetObj?.buildPhases) ? targetObj.buildPhases : [];
    for (const ref of phaseRefs) {
      const uuid = typeof ref === 'string' ? ref : ref?.value;
      if (uuid && objs.PBXFrameworksBuildPhase?.[uuid]) {
        fwPhase = objs.PBXFrameworksBuildPhase[uuid];
        break;
      }
    }
  }
  if (!fwPhase) {
    return;
  }
  if (!Array.isArray(fwPhase.files)) {
    fwPhase.files = [];
  }

  const alreadyLinked = fwPhase.files.some((entry) => {
    const bfUuid = typeof entry === 'string' ? entry : entry?.value;
    const bf = bfUuid ? objs.PBXBuildFile[bfUuid] : null;
    return Boolean(bf && bf.fileRef === fileRefUuid);
  });
  if (alreadyLinked) {
    return;
  }

  const buildFileUuid = project.generateUuid();
  objs.PBXBuildFile[buildFileUuid] = {
    isa: 'PBXBuildFile',
    fileRef: fileRefUuid,
    fileRef_comment: fullName,
  };
  objs.PBXBuildFile[`${buildFileUuid}_comment`] = `${fullName} in Frameworks`;

  fwPhase.files.push({
    value: buildFileUuid,
    comment: `${fullName} in Frameworks`,
  });
}

function addIosExtensionTargetToXcodeProject(
  project,
  ext,
  iosTeamId,
  options = {},
) {
  if (hasTargetByName(project, ext.targetName)) {
    return;
  }

  const target = project.addTarget(
    ext.targetName,
    'app_extension',
    ext.targetName,
    ext.bundleIdentifier,
  );

  // node-xcode's addTargetDependency silently no-ops on clean Expo prebuilds
  // where PBXTargetDependency / PBXContainerItemProxy sections are not yet
  // initialized, causing CocoaPods to abort with "Unable to find host target(s)".
  // Explicitly wire the host app target dependency here.
  const excludedTargetNames = new Set(['OutpostAuthRefreshHelper', ext.targetName]);
  if (typeof options.helperTargetName === 'string' && options.helperTargetName.length > 0) {
    excludedTargetNames.add(options.helperTargetName);
  }
  ensureHostTargetDependency(project, ext, target.uuid, excludedTargetNames);

  // Mark the embedded .appex Copy Files build entry with RemoveHeadersOnCopy so
  // Xcode archiving cleanly embeds the extension in PlugIns/, and deduplicate
  // any empty Copy Files phases created by node-xcode across multiple extensions.
  const productRef = target.pbxNativeTarget.productReference;
  const buildFileSection = project.pbxBuildFileSection();
  const productBuildFileUuids = [];
  for (const key of Object.keys(buildFileSection)) {
    if (key.endsWith('_comment')) continue;
    const entry = buildFileSection[key];
    if (entry && entry.fileRef === productRef) {
      entry.settings = { ATTRIBUTES: ['RemoveHeadersOnCopy'] };
      productBuildFileUuids.push(key);
    }
  }
  consolidateHostExtensionCopyFilesPhase(project, excludedTargetNames, productBuildFileUuids);

  const defaultSourceFile = ext.defaultStubFilename || 'NotificationService.swift';
  const sourceFiles =
    Array.isArray(options.sourceFiles) && options.sourceFiles.length > 0
      ? options.sourceFiles
      : [defaultSourceFile];

  const group = project.addPbxGroup([], ext.targetName, ext.targetName);
  const mainGroupId = project.getFirstProject().firstProject.mainGroup;
  project.addToPbxGroup(group.uuid, mainGroupId);

  project.addFile('Info.plist', group.uuid);
  project.addFile(`${ext.targetName}.entitlements`, group.uuid);

  project.addBuildPhase([], 'PBXSourcesBuildPhase', 'Sources', target.uuid);
  const frameworksPhase = project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', target.uuid);
  project.addBuildPhase([], 'PBXResourcesBuildPhase', 'Resources', target.uuid);
  for (const swiftFile of sourceFiles) {
    project.addSourceFile(swiftFile, { target: target.uuid }, group.uuid);
  }

  for (const frameworkName of ext.systemFrameworks ?? []) {
    addSystemFrameworkToTarget(project, frameworkName, target.uuid, frameworksPhase?.uuid);
  }

  const firstProject = project.getFirstProject().firstProject;
  firstProject.attributes = firstProject.attributes || {};
  firstProject.attributes.TargetAttributes = firstProject.attributes.TargetAttributes || {};
  firstProject.attributes.TargetAttributes[target.uuid] = {
    CreatedOnToolsVersion: '16.0',
    ProvisioningStyle: 'Automatic',
    ...(iosTeamId ? { DevelopmentTeam: iosTeamId } : {}),
  };

  const marketingVersion = String(options.version || '0.1.0');
  const buildNumber = String(options.buildNumber || '1');
  const swiftFlags = Array.isArray(ext.swiftCompilationFlags)
    ? ext.swiftCompilationFlags
    : ext.enableNotificationFiltering
      ? [IOS_NOTIFICATION_FILTERING_SWIFT_FLAG]
      : [];

  const configurations = project.pbxXCBuildConfigurationSection();
  for (const key of Object.keys(configurations)) {
    const entry = configurations[key];
    if (
      typeof entry === 'object' &&
      entry !== null &&
      entry.buildSettings?.PRODUCT_BUNDLE_IDENTIFIER === `"${ext.bundleIdentifier}"`
    ) {
      entry.buildSettings.CODE_SIGN_ENTITLEMENTS = `"${ext.targetName}/${ext.targetName}.entitlements"`;
      entry.buildSettings.INFOPLIST_FILE = `"${ext.targetName}/Info.plist"`;
      entry.buildSettings.SWIFT_VERSION = '5.0';
      entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET = '16.4';
      entry.buildSettings.TARGETED_DEVICE_FAMILY = '"1,2"';
      entry.buildSettings.APPLICATION_EXTENSION_API_ONLY = 'YES';
      entry.buildSettings.GENERATE_INFOPLIST_FILE = 'NO';
      entry.buildSettings.MARKETING_VERSION = `"${marketingVersion}"`;
      entry.buildSettings.CURRENT_PROJECT_VERSION = `"${buildNumber}"`;
      if (swiftFlags.length > 0) {
        const isDebug = entry.name === 'Debug';
        const joinedFlags = swiftFlags.join(' ');
        entry.buildSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS = isDebug
          ? `"$(inherited) DEBUG ${joinedFlags}"`
          : `"$(inherited) ${joinedFlags}"`;
      }
      if (iosTeamId) {
        entry.buildSettings.DEVELOPMENT_TEAM = iosTeamId;
      }
    }
  }
}

function addIosNotificationServiceTargetToXcodeProject(
  project,
  nse,
  iosTeamId,
  options = {},
) {
  return addIosExtensionTargetToXcodeProject(project, nse, iosTeamId, options);
}

function listCustomExtensionSwiftFiles(projectRoot, sourceDirParts) {
  const sourceDir = path.join(projectRoot, ...sourceDirParts);
  if (!fs.existsSync(sourceDir)) {
    return [];
  }
  return fs
    .readdirSync(sourceDir)
    .filter((name) => name.endsWith('.swift'))
    .sort();
}

function hasMailtoIntentFilter(intentFilters, actionName) {
  return intentFilters.some(
    (filter) =>
      Array.isArray(filter?.action) &&
      filter.action.some((a) => a?.$?.['android:name'] === actionName) &&
      Array.isArray(filter?.data) &&
      filter.data.some((d) => d?.$?.['android:scheme'] === 'mailto') &&
      Array.isArray(filter?.category) &&
      filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.DEFAULT') &&
      filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.BROWSABLE'),
  );
}

function hasViewMimeIntentFilter(intentFilters, mimeType) {
  return intentFilters.some(
    (filter) =>
      Array.isArray(filter?.action) &&
      filter.action.some((a) => a?.$?.['android:name'] === 'android.intent.action.VIEW') &&
      Array.isArray(filter?.data) &&
      filter.data.some((d) => d?.$?.['android:mimeType'] === mimeType) &&
      Array.isArray(filter?.category) &&
      filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.DEFAULT'),
  );
}

function hasViewSchemeIntentFilter(intentFilters, scheme) {
  return intentFilters.some(
    (filter) =>
      Array.isArray(filter?.action) &&
      filter.action.some((a) => a?.$?.['android:name'] === 'android.intent.action.VIEW') &&
      Array.isArray(filter?.data) &&
      filter.data.some((d) => d?.$?.['android:scheme'] === scheme) &&
      Array.isArray(filter?.category) &&
      filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.DEFAULT') &&
      filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.BROWSABLE'),
  );
}

/**
 * Registers Android Default Mail App `mailto:` intent filters (`ACTION_SENDTO`
 * and `ACTION_VIEW`) and OS import/subscription `ACTION_VIEW` intent filters
 * (`text/calendar`, `text/vcard`, `text/x-vcard`, `webcal://`, `webcals://`)
 * idempotently on `.MainActivity`.
 */
function applyAndroidIdentityManifest(androidManifest) {
  const mainActivity =
    AndroidConfig.Manifest.getMainActivity(androidManifest) ??
    androidManifest?.manifest?.application?.[0]?.activity?.find(
      (act) => act?.$?.['android:name'] === '.MainActivity',
    );
  if (!mainActivity) {
    return androidManifest;
  }

  if (!Array.isArray(mainActivity['intent-filter'])) {
    mainActivity['intent-filter'] = [];
  }
  const intentFilters = mainActivity['intent-filter'];

  for (const actionName of ANDROID_MAILTO_INTENT_ACTIONS) {
    if (!hasMailtoIntentFilter(intentFilters, actionName)) {
      intentFilters.push({
        action: [{ $: { 'android:name': actionName } }],
        category: [
          { $: { 'android:name': 'android.intent.category.DEFAULT' } },
          { $: { 'android:name': 'android.intent.category.BROWSABLE' } },
        ],
        data: [{ $: { 'android:scheme': 'mailto' } }],
      });
    }
  }

  for (const mimeType of ANDROID_IMPORT_MIME_TYPES) {
    if (!hasViewMimeIntentFilter(intentFilters, mimeType)) {
      intentFilters.push({
        action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
        category: [
          { $: { 'android:name': 'android.intent.category.DEFAULT' } },
          { $: { 'android:name': 'android.intent.category.BROWSABLE' } },
        ],
        data: [
          { $: { 'android:scheme': 'content' } },
          { $: { 'android:scheme': 'file' } },
          { $: { 'android:mimeType': mimeType } },
        ],
      });
    }
  }

  for (const scheme of ANDROID_WEBCAL_SCHEMES) {
    if (!hasViewSchemeIntentFilter(intentFilters, scheme)) {
      intentFilters.push({
        action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
        category: [
          { $: { 'android:name': 'android.intent.category.DEFAULT' } },
          { $: { 'android:name': 'android.intent.category.BROWSABLE' } },
        ],
        data: [{ $: { 'android:scheme': scheme } }],
      });
    }
  }

  return androidManifest;
}

const ANDROID_MAILTO_MAIN_ACTIVITY_MARKER = '// [outpost-mailto-sendto]';

/**
 * Normalizes Android `Intent.ACTION_SENDTO` `mailto:` intents to `Intent.ACTION_VIEW`
 * before React Native's `IntentModule` / `ReactHost.onNewIntent` inspects them, because
 * React Native's `Linking` module only emits initial/warm URL events for `ACTION_VIEW`
 * (and `ACTION_NDEF_DISCOVERED`) while Android Default Mail App callers (Contacts,
 * Chrome, Dialer) dispatch `ACTION_SENDTO` (#1238 / #1250).
 */
function applyAndroidMainActivityMailtoSendTo(contents) {
  if (typeof contents !== 'string' || contents.includes(ANDROID_MAILTO_MAIN_ACTIVITY_MARKER)) {
    return contents;
  }

  let next = contents;
  if (!/\bimport\s+android\.content\.Intent\b/.test(next)) {
    next = next.replace(
      /(import\s+android\.os\.Bundle\s*\n)/,
      'import android.content.Intent\n$1',
    );
  }

  const onCreateAnchor = /(\s*super\.onCreate\([^\n]*\))/;
  if (onCreateAnchor.test(next)) {
    next = next.replace(
      onCreateAnchor,
      `\n    ${ANDROID_MAILTO_MAIN_ACTIVITY_MARKER}\n    normalizeMailtoSendToIntent(intent)$1`,
    );
  }

  const helperMethods = [
    '',
    `  ${ANDROID_MAILTO_MAIN_ACTIVITY_MARKER}`,
    '  private fun normalizeMailtoSendToIntent(incoming: Intent?) {',
    '    if (incoming?.action == Intent.ACTION_SENDTO &&',
    '        incoming.data?.scheme.equals("mailto", ignoreCase = true)) {',
    '      incoming.action = Intent.ACTION_VIEW',
    '    }',
    '  }',
    '',
    '  override fun onNewIntent(intent: Intent) {',
    '    normalizeMailtoSendToIntent(intent)',
    '    super.onNewIntent(intent)',
    '  }',
  ].join('\n');

  const lastBrace = next.lastIndexOf('}');
  if (lastBrace !== -1) {
    next = `${next.slice(0, lastBrace)}${helperMethods}\n${next.slice(lastBrace)}`;
  }

  return next;
}

function withOutpostIdentity(config, { identity, env = process.env }) {
  let nextConfig = withEntitlementsPlist(config, (modConfig) => {
    modConfig.modResults = applyIosIdentityEntitlements(modConfig.modResults, identity, env);
    return modConfig;
  });

  nextConfig = withInfoPlist(nextConfig, (modConfig) => {
    modConfig.modResults = applyIosIdentityInfoPlist(modConfig.modResults, identity, env);
    return modConfig;
  });

  nextConfig = withAndroidManifest(nextConfig, (modConfig) => {
    modConfig.modResults = applyAndroidIdentityManifest(modConfig.modResults);
    return modConfig;
  });

  nextConfig = withMainActivity(nextConfig, (modConfig) => {
    if (modConfig.modResults.language === 'kt') {
      modConfig.modResults.contents = applyAndroidMainActivityMailtoSendTo(
        modConfig.modResults.contents,
      );
    }
    return modConfig;
  });

  const helper = buildIosHelperTargetConfig(identity);
  if (helper) {
    nextConfig = withDangerousMod(nextConfig, [
      'ios',
      async (modConfig) => {
        const helperDir = path.join(modConfig.modRequest.platformProjectRoot, helper.targetName);
        fs.mkdirSync(helperDir, { recursive: true });

        fs.writeFileSync(
          path.join(helperDir, `${helper.targetName}.entitlements`),
          renderIosHelperTargetEntitlementsPlist(helper),
          'utf8',
        );
        fs.writeFileSync(
          path.join(helperDir, 'Info.plist'),
          renderIosHelperTargetInfoPlist(helper),
          'utf8',
        );

        // Keep any implementation placed by #1042 intact; otherwise write minimal scaffold.
        const customHelperSource = path.join(
          modConfig.modRequest.projectRoot,
          'modules',
          'outpost-auth-store',
          'ios',
          'AuthRefreshHelper',
          'AuthRefreshHelperApp.swift',
        );
        const targetSwiftPath = path.join(helperDir, 'AuthRefreshHelperApp.swift');
        if (fs.existsSync(customHelperSource)) {
          fs.copyFileSync(customHelperSource, targetSwiftPath);
        } else {
          fs.writeFileSync(targetSwiftPath, renderIosHelperStubSwift(helper), 'utf8');
        }

        return modConfig;
      },
    ]);

    nextConfig = withXcodeProject(nextConfig, (modConfig) => {
      addIosHelperTargetToXcodeProject(modConfig.modResults, helper, identity.iosTeamId);
      return modConfig;
    });

    nextConfig = withPodfile(nextConfig, (modConfig) => {
      modConfig.modResults.contents = applyIosHelperPodfileTarget(
        modConfig.modResults.contents,
        helper,
      );
      return modConfig;
    });
  }

  const enabledExtensions = buildEnabledIosExtensionTargetConfigs(identity, env);
  for (const ext of enabledExtensions) {
    nextConfig = withDangerousMod(nextConfig, [
      'ios',
      async (modConfig) => {
        const extDir = path.join(modConfig.modRequest.platformProjectRoot, ext.targetName);
        fs.mkdirSync(extDir, { recursive: true });

        fs.writeFileSync(
          path.join(extDir, `${ext.targetName}.entitlements`),
          renderIosExtensionEntitlementsPlist(ext),
          'utf8',
        );
        fs.writeFileSync(
          path.join(extDir, 'Info.plist'),
          renderIosExtensionInfoPlist(ext),
          'utf8',
        );

        const customDir = path.join(modConfig.modRequest.projectRoot, ...ext.sourceDirParts);
        const customSwiftFiles = listCustomExtensionSwiftFiles(
          modConfig.modRequest.projectRoot,
          ext.sourceDirParts,
        );
        if (customSwiftFiles.length > 0) {
          for (const filename of customSwiftFiles) {
            fs.copyFileSync(path.join(customDir, filename), path.join(extDir, filename));
          }
        } else {
          fs.writeFileSync(
            path.join(extDir, ext.defaultStubFilename),
            renderIosExtensionStubSwift(ext),
            'utf8',
          );
        }

        return modConfig;
      },
    ]);

    nextConfig = withXcodeProject(nextConfig, (modConfig) => {
      const customSwiftFiles = listCustomExtensionSwiftFiles(
        modConfig.modRequest.projectRoot,
        ext.sourceDirParts,
      );
      addIosExtensionTargetToXcodeProject(modConfig.modResults, ext, identity.iosTeamId, {
        version: modConfig.version || '0.1.0',
        buildNumber: modConfig.ios?.buildNumber || '1',
        sourceFiles: customSwiftFiles.length > 0 ? customSwiftFiles : [ext.defaultStubFilename],
        ...(helper ? { helperTargetName: helper.targetName } : {}),
      });
      return modConfig;
    });

    nextConfig = withPodfile(nextConfig, (modConfig) => {
      modConfig.modResults.contents = applyIosExtensionPodfileTarget(
        modConfig.modResults.contents,
        ext,
      );
      modConfig.modResults.contents = applyIosSpmSubspecSupportToPodfile(
        modConfig.modResults.contents,
      );
      return modConfig;
    });
  }

  return nextConfig;
}

module.exports = {
  ANDROID_IMPORT_MIME_TYPES,
  ANDROID_MAILTO_INTENT_ACTIONS,
  ANDROID_WEBCAL_SCHEMES,
  IOS_EXTENSION_KEYS,
  IOS_FILE_PROVIDER_PODFILE_MARKER,
  IOS_HELPER_PODFILE_MARKER,
  IOS_IMPORT_DOCUMENT_TYPES,
  IOS_MAIL_CLIENT_ENTITLEMENT,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  IOS_NOTIFICATION_FILTERING_SWIFT_FLAG,
  IOS_NOTIFICATION_SERVICE_PODFILE_MARKER,
  IOS_SHARE_EXTENSION_PODFILE_MARKER,
  IOS_SPM_SUBSPEC_PODFILE_MARKER,
  addIosExtensionTargetToXcodeProject,
  addIosHelperTargetToXcodeProject,
  addIosNotificationServiceTargetToXcodeProject,
  applyAndroidIdentityManifest,
  applyAndroidMainActivityMailtoSendTo,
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
  renderIosExtensionEntitlementsPlist,
  renderIosExtensionInfoPlist,
  renderIosExtensionStubSwift,
  renderIosHelperStubSwift,
  renderIosHelperTargetEntitlementsPlist,
  renderIosHelperTargetInfoPlist,
  renderIosNotificationServiceEntitlementsPlist,
  renderIosNotificationServiceInfoPlist,
  renderIosNotificationServiceStubSwift,
  resolveIosMailClientEnabled,
  resolveIosNotificationFilteringEnabled,
  withOutpostIdentity,
};
