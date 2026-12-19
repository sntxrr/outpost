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

function addIosHelperTargetToXcodeProject(project, helper, iosTeamId) {
  if (project.pbxTargetByName(helper.targetName)) {
    return;
  }

  const target = project.addTarget(
    helper.targetName,
    'application',
    helper.targetName,
    helper.bundleIdentifier,
  );

  // xcode's addTarget creates a PBXBuildFile for productFile in "Copy Files" even for
  // standalone 'application' targets where no Copy Files build phase exists. Remove
  // that orphan build file so the generated project stays clean.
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

function withOutpostIdentity(config, { identity }) {
  let nextConfig = withEntitlementsPlist(config, (modConfig) => {
    modConfig.modResults = applyIosIdentityEntitlements(modConfig.modResults, identity);
    return modConfig;
  });

  nextConfig = withInfoPlist(nextConfig, (modConfig) => {
    modConfig.modResults = applyIosIdentityInfoPlist(modConfig.modResults, identity);
    return modConfig;
  });

  const helper = buildIosHelperTargetConfig(identity);
  if (!helper) {
    return nextConfig;
  }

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

  return nextConfig;
}

module.exports = {
  IOS_HELPER_PODFILE_MARKER,
  addIosHelperTargetToXcodeProject,
  applyIosHelperPodfileTarget,
  applyIosIdentityEntitlements,
  applyIosIdentityInfoPlist,
  buildIosHelperTargetConfig,
  renderIosHelperStubSwift,
  renderIosHelperTargetEntitlementsPlist,
  renderIosHelperTargetInfoPlist,
  withOutpostIdentity,
};
