const fs = require('node:fs');
const path = require('node:path');

const {
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withPodfile,
  withXcodeProject,
} = require('@expo/config-plugins');

const IOS_HELPER_PODFILE_MARKER = '# [outpost-auth-refresh-helper]';
const IOS_NOTIFICATION_SERVICE_PODFILE_MARKER = '# [outpost-notification-service]';
const IOS_NOTIFICATION_FILTERING_ENTITLEMENT = 'com.apple.developer.usernotifications.filtering';
const IOS_NOTIFICATION_FILTERING_SWIFT_FLAG = 'OUTPOST_NOTIFICATION_FILTERING';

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

function applyIosIdentityEntitlements(entitlements, identity) {
  return {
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
}

function applyIosIdentityInfoPlist(infoPlist, identity) {
  const existingUrlTypes = Array.isArray(infoPlist.CFBundleURLTypes)
    ? [...infoPlist.CFBundleURLTypes]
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

  const nextInfoPlist = {
    ...infoPlist,
    CFBundleURLTypes: existingUrlTypes,
    OutpostIdentityVariant: identity.variant,
    OutpostOAuthClientId: identity.oauth.clientId,
    OutpostOAuthRedirectUri: identity.oauth.redirectUri,
    OutpostAppGroup: identity.ios.appGroup,
    OutpostKeychainAccessGroup: identity.ios.keychainAccessGroup,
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

/**
 * Builds the configuration for the pure-Swift iOS Notification Service Extension
 * target (`OutpostNotificationService` / `OutpostDevNotificationService`) that
 * hydrates zero-content push alerts natively using `OutpostAuthStore/Core`
 * without booting React Native (ADR-0026 / #1165).
 *
 * Set `OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING=1` once Apple approves
 * `com.apple.developer.usernotifications.filtering` to compile in silent drops
 * of already-resolved notifications.
 */
function buildIosNotificationServiceTargetConfig(identity, env = process.env) {
  const nse = identity.ios.targets.notificationServiceExtension;
  if (!nse || !nse.enabled) {
    return null;
  }

  const enableNotificationFiltering = env.OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING === '1';

  return {
    targetName: nse.name,
    bundleIdentifier: nse.bundleIdentifier,
    variant: identity.variant,
    appGroup: nse.appGroup,
    keychainAccessGroup: nse.keychainAccessGroup,
    enableNotificationFiltering,
    entitlements: {
      'com.apple.security.application-groups': [nse.appGroup],
      'keychain-access-groups': [nse.keychainAccessGroup],
      ...(enableNotificationFiltering ? { [IOS_NOTIFICATION_FILTERING_ENTITLEMENT]: true } : {}),
    },
    infoPlist: {
      CFBundleDisplayName: nse.name,
      CFBundleIdentifier: nse.bundleIdentifier,
      CFBundleName: nse.name,
      OutpostAppGroup: nse.appGroup,
      OutpostKeychainAccessGroup: nse.keychainAccessGroup,
      OutpostOAuthClientId: identity.oauth.clientId,
      OutpostIdentityVariant: identity.variant,
      OutpostNotificationFilteringEnabled: enableNotificationFiltering,
    },
  };
}

function renderIosNotificationServiceEntitlementsPlist(nse) {
  const appGroups = nse.entitlements['com.apple.security.application-groups']
    .map((group) => `    <string>${escapeXml(group)}</string>`)
    .join('\n');
  const keychainGroups = nse.entitlements['keychain-access-groups']
    .map((group) => `    <string>${escapeXml(group)}</string>`)
    .join('\n');

  const lines = [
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
  ];

  if (nse.enableNotificationFiltering) {
    lines.push(
      `  <key>${IOS_NOTIFICATION_FILTERING_ENTITLEMENT}</key>`,
      '  <true/>',
    );
  }

  lines.push('</dict>', '</plist>', '');
  return lines.join('\n');
}

function renderIosNotificationServiceInfoPlist(nse) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>$(DEVELOPMENT_LANGUAGE)</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${escapeXml(nse.infoPlist.CFBundleDisplayName)}</string>`,
    '  <key>CFBundleExecutable</key>',
    '  <string>$(EXECUTABLE_NAME)</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${escapeXml(nse.infoPlist.CFBundleIdentifier)}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${escapeXml(nse.infoPlist.CFBundleName)}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>XPC!</string>',
    '  <key>CFBundleShortVersionString</key>',
    '  <string>$(MARKETING_VERSION)</string>',
    '  <key>CFBundleVersion</key>',
    '  <string>$(CURRENT_PROJECT_VERSION)</string>',
    '  <key>NSExtension</key>',
    '  <dict>',
    '    <key>NSExtensionPointIdentifier</key>',
    '    <string>com.apple.usernotifications.service</string>',
    '    <key>NSExtensionPrincipalClass</key>',
    '    <string>$(PRODUCT_MODULE_NAME).NotificationService</string>',
    '  </dict>',
    '  <key>OutpostAppGroup</key>',
    `  <string>${escapeXml(nse.infoPlist.OutpostAppGroup)}</string>`,
    '  <key>OutpostKeychainAccessGroup</key>',
    `  <string>${escapeXml(nse.infoPlist.OutpostKeychainAccessGroup)}</string>`,
    '  <key>OutpostOAuthClientId</key>',
    `  <string>${escapeXml(nse.infoPlist.OutpostOAuthClientId)}</string>`,
    '  <key>OutpostIdentityVariant</key>',
    `  <string>${escapeXml(nse.infoPlist.OutpostIdentityVariant)}</string>`,
    '  <key>OutpostNotificationFilteringEnabled</key>',
    nse.infoPlist.OutpostNotificationFilteringEnabled ? '  <true/>' : '  <false/>',
  ];

  if (nse.variant === 'production') {
    lines.push(
      '  <key>NSAppTransportSecurity</key>',
      '  <dict>',
      '    <key>NSAllowsArbitraryLoads</key>',
      '    <false/>',
      '  </dict>',
    );
  }

  lines.push('</dict>', '</plist>', '');
  return lines.join('\n');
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

/**
 * Adds a CocoaPods target block for the pure-Swift Notification Service Extension
 * linked against `OutpostAuthStore/Core` (and `OutpostPush/Core` once present),
 * without pulling in React Native or ExpoModulesCore.
 */
function applyIosNotificationServicePodfileTarget(podfileContents, nse) {
  if (podfileContents.includes(IOS_NOTIFICATION_SERVICE_PODFILE_MARKER)) {
    return podfileContents;
  }

  const block = [
    '',
    IOS_NOTIFICATION_SERVICE_PODFILE_MARKER,
    `target '${nse.targetName}' do`,
    "  use_frameworks! :linkage => podfile_properties['ios.useFrameworks'].to_sym if podfile_properties['ios.useFrameworks']",
    "  use_frameworks! :linkage => ENV['USE_FRAMEWORKS'].to_sym if ENV['USE_FRAMEWORKS']",
    "  auth_store_podspec = File.expand_path('../modules/outpost-auth-store/ios/OutpostAuthStore.podspec', __dir__)",
    '  if File.exist?(auth_store_podspec)',
    "    pod 'OutpostAuthStore/Core', :path => '../modules/outpost-auth-store/ios'",
    '  end',
    "  push_podspec = File.expand_path('../modules/outpost-push/ios/OutpostPush.podspec', __dir__)",
    '  if File.exist?(push_podspec)',
    "    pod 'OutpostPush/Core', :path => '../modules/outpost-push/ios'",
    '  end',
    'end',
    '',
  ].join('\n');

  return `${podfileContents.trimEnd()}\n${block}`;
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

function addIosNotificationServiceTargetToXcodeProject(
  project,
  nse,
  iosTeamId,
  options = {},
) {
  if (hasTargetByName(project, nse.targetName)) {
    return;
  }

  const target = project.addTarget(
    nse.targetName,
    'app_extension',
    nse.targetName,
    nse.bundleIdentifier,
  );

  // node-xcode's addTargetDependency silently no-ops on clean Expo prebuilds
  // where PBXTargetDependency / PBXContainerItemProxy sections are not yet
  // initialized, causing CocoaPods to abort with "Unable to find host target(s)".
  // Explicitly wire the host app target dependency here.
  const excludedTargetNames = new Set(['OutpostAuthRefreshHelper', nse.targetName]);
  if (typeof options.helperTargetName === 'string' && options.helperTargetName.length > 0) {
    excludedTargetNames.add(options.helperTargetName);
  }
  ensureHostTargetDependency(project, nse, target.uuid, excludedTargetNames);

  // Mark the embedded .appex Copy Files build entry with RemoveHeadersOnCopy so
  // Xcode archiving cleanly embeds the extension in PlugIns/.
  const productRef = target.pbxNativeTarget.productReference;
  const buildFileSection = project.pbxBuildFileSection();
  for (const key of Object.keys(buildFileSection)) {
    if (key.endsWith('_comment')) continue;
    const entry = buildFileSection[key];
    if (entry && entry.fileRef === productRef) {
      entry.settings = { ATTRIBUTES: ['RemoveHeadersOnCopy'] };
    }
  }

  const sourceFiles =
    Array.isArray(options.sourceFiles) && options.sourceFiles.length > 0
      ? options.sourceFiles
      : ['NotificationService.swift'];

  const group = project.addPbxGroup([], nse.targetName, nse.targetName);
  const mainGroupId = project.getFirstProject().firstProject.mainGroup;
  project.addToPbxGroup(group.uuid, mainGroupId);

  project.addFile('Info.plist', group.uuid);
  project.addFile(`${nse.targetName}.entitlements`, group.uuid);

  project.addBuildPhase([], 'PBXSourcesBuildPhase', 'Sources', target.uuid);
  project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', target.uuid);
  project.addBuildPhase([], 'PBXResourcesBuildPhase', 'Resources', target.uuid);
  for (const swiftFile of sourceFiles) {
    project.addSourceFile(swiftFile, { target: target.uuid }, group.uuid);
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

  const configurations = project.pbxXCBuildConfigurationSection();
  for (const key of Object.keys(configurations)) {
    const entry = configurations[key];
    if (
      typeof entry === 'object' &&
      entry !== null &&
      entry.buildSettings?.PRODUCT_BUNDLE_IDENTIFIER === `"${nse.bundleIdentifier}"`
    ) {
      entry.buildSettings.CODE_SIGN_ENTITLEMENTS = `"${nse.targetName}/${nse.targetName}.entitlements"`;
      entry.buildSettings.INFOPLIST_FILE = `"${nse.targetName}/Info.plist"`;
      entry.buildSettings.SWIFT_VERSION = '5.0';
      entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET = '16.4';
      entry.buildSettings.TARGETED_DEVICE_FAMILY = '"1,2"';
      entry.buildSettings.APPLICATION_EXTENSION_API_ONLY = 'YES';
      entry.buildSettings.GENERATE_INFOPLIST_FILE = 'NO';
      entry.buildSettings.MARKETING_VERSION = `"${marketingVersion}"`;
      entry.buildSettings.CURRENT_PROJECT_VERSION = `"${buildNumber}"`;
      if (nse.enableNotificationFiltering) {
        const isDebug = entry.name === 'Debug';
        entry.buildSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS = isDebug
          ? `"$(inherited) DEBUG ${IOS_NOTIFICATION_FILTERING_SWIFT_FLAG}"`
          : `"$(inherited) ${IOS_NOTIFICATION_FILTERING_SWIFT_FLAG}"`;
      }
      if (iosTeamId) {
        entry.buildSettings.DEVELOPMENT_TEAM = iosTeamId;
      }
    }
  }
}

function listCustomNotificationServiceSwiftFiles(projectRoot) {
  const sourceDir = path.join(projectRoot, 'modules', 'outpost-push', 'ios', 'NotificationService');
  if (!fs.existsSync(sourceDir)) {
    return [];
  }
  return fs
    .readdirSync(sourceDir)
    .filter((name) => name.endsWith('.swift'))
    .sort();
}

function withOutpostIdentity(config, { identity, env = process.env }) {
  let nextConfig = withEntitlementsPlist(config, (modConfig) => {
    modConfig.modResults = applyIosIdentityEntitlements(modConfig.modResults, identity);
    return modConfig;
  });

  nextConfig = withInfoPlist(nextConfig, (modConfig) => {
    modConfig.modResults = applyIosIdentityInfoPlist(modConfig.modResults, identity);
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

  const nse = buildIosNotificationServiceTargetConfig(identity, env);
  if (nse) {
    nextConfig = withDangerousMod(nextConfig, [
      'ios',
      async (modConfig) => {
        const nseDir = path.join(modConfig.modRequest.platformProjectRoot, nse.targetName);
        fs.mkdirSync(nseDir, { recursive: true });

        fs.writeFileSync(
          path.join(nseDir, `${nse.targetName}.entitlements`),
          renderIosNotificationServiceEntitlementsPlist(nse),
          'utf8',
        );
        fs.writeFileSync(
          path.join(nseDir, 'Info.plist'),
          renderIosNotificationServiceInfoPlist(nse),
          'utf8',
        );

        const customDir = path.join(
          modConfig.modRequest.projectRoot,
          'modules',
          'outpost-push',
          'ios',
          'NotificationService',
        );
        const customSwiftFiles = listCustomNotificationServiceSwiftFiles(
          modConfig.modRequest.projectRoot,
        );
        if (customSwiftFiles.length > 0) {
          for (const filename of customSwiftFiles) {
            fs.copyFileSync(path.join(customDir, filename), path.join(nseDir, filename));
          }
        } else {
          fs.writeFileSync(
            path.join(nseDir, 'NotificationService.swift'),
            renderIosNotificationServiceStubSwift(nse),
            'utf8',
          );
        }

        return modConfig;
      },
    ]);

    nextConfig = withXcodeProject(nextConfig, (modConfig) => {
      const customSwiftFiles = listCustomNotificationServiceSwiftFiles(
        modConfig.modRequest.projectRoot,
      );
      addIosNotificationServiceTargetToXcodeProject(modConfig.modResults, nse, identity.iosTeamId, {
        version: modConfig.version || '0.1.0',
        buildNumber: modConfig.ios?.buildNumber || '1',
        sourceFiles: customSwiftFiles.length > 0 ? customSwiftFiles : ['NotificationService.swift'],
        ...(helper ? { helperTargetName: helper.targetName } : {}),
      });
      return modConfig;
    });

    nextConfig = withPodfile(nextConfig, (modConfig) => {
      modConfig.modResults.contents = applyIosNotificationServicePodfileTarget(
        modConfig.modResults.contents,
        nse,
      );
      return modConfig;
    });
  }

  return nextConfig;
}

module.exports = {
  IOS_HELPER_PODFILE_MARKER,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  IOS_NOTIFICATION_FILTERING_SWIFT_FLAG,
  IOS_NOTIFICATION_SERVICE_PODFILE_MARKER,
  addIosHelperTargetToXcodeProject,
  addIosNotificationServiceTargetToXcodeProject,
  applyIosHelperPodfileTarget,
  applyIosIdentityEntitlements,
  applyIosIdentityInfoPlist,
  applyIosNotificationServicePodfileTarget,
  buildIosHelperTargetConfig,
  buildIosNotificationServiceTargetConfig,
  renderIosHelperStubSwift,
  renderIosHelperTargetEntitlementsPlist,
  renderIosHelperTargetInfoPlist,
  renderIosNotificationServiceEntitlementsPlist,
  renderIosNotificationServiceInfoPlist,
  renderIosNotificationServiceStubSwift,
  withOutpostIdentity,
};
