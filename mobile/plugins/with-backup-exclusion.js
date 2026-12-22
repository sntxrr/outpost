const fs = require('node:fs');
const path = require('node:path');

const {
  AndroidConfig,
  IOSConfig,
  withAndroidManifest,
  withAppDelegate,
  withDangerousMod,
  withXcodeProject,
} = require('@expo/config-plugins');

const ANDROID_BACKUP_RULES_RESOURCE = '@xml/backup_rules';
const ANDROID_DATA_EXTRACTION_RULES_RESOURCE = '@xml/data_extraction_rules';
const ANDROID_BACKUP_RULES_RELATIVE_PATH = 'app/src/main/res/xml/backup_rules.xml';
const ANDROID_DATA_EXTRACTION_RULES_RELATIVE_PATH =
  'app/src/main/res/xml/data_extraction_rules.xml';
const IOS_BACKUP_EXCLUSION_SWIFT_FILENAME = 'OutpostBackupExclusion.swift';
const IOS_BACKUP_EXCLUSION_MARKER = '// [outpost-backup-exclusion]';

const ANDROID_EXCLUDED_DOMAINS = ['root', 'file', 'database', 'sharedpref', 'external'];

function renderAndroidBackupRules() {
  const excludes = ANDROID_EXCLUDED_DOMAINS.map(
    (domain) => `  <exclude domain="${domain}" path="." />`,
  );
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<full-backup-content>',
    '  <!-- ADR-0036: Exclude all on-device databases, files, and preferences from Android Auto Backup. -->',
    ...excludes,
    '</full-backup-content>',
    '',
  ].join('\n');
}

function renderAndroidDataExtractionRules() {
  const excludes = ANDROID_EXCLUDED_DOMAINS.map(
    (domain) => `    <exclude domain="${domain}" path="." />`,
  );
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<data-extraction-rules>',
    '  <!-- ADR-0036: Exclude all on-device data from Android 12+ cloud backups and device transfers. -->',
    '  <cloud-backup>',
    ...excludes,
    '  </cloud-backup>',
    '  <device-transfer>',
    ...excludes,
    '  </device-transfer>',
    '</data-extraction-rules>',
    '',
  ].join('\n');
}

function applyAndroidBackupExclusionManifest(androidManifest) {
  const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  mainApplication.$['android:allowBackup'] = 'false';
  mainApplication.$['android:fullBackupContent'] = ANDROID_BACKUP_RULES_RESOURCE;
  mainApplication.$['android:dataExtractionRules'] = ANDROID_DATA_EXTRACTION_RULES_RESOURCE;
  return androidManifest;
}

function renderIosBackupExclusionSwift(appGroup) {
  const escapedGroup = appGroup.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return [
    'import Foundation',
    '',
    '/// ADR-0036: Excludes all Outpost local storage directories (Documents, Application Support,',
    '/// SQLite containers, file tiers, and the shared App Group hand-off folder) from iCloud and',
    '/// device backups using NSURLIsExcludedFromBackupKey (URLResourceKey.isExcludedFromBackupKey).',
    'enum OutpostBackupExclusion {',
    `  static let defaultAppGroup = "${escapedGroup}"`,
    '',
    '  static func excludeAppStorageFromBackup(appGroup: String = defaultAppGroup) {',
    '    let fileManager = FileManager.default',
    '    var urls: [URL] = []',
    '',
    '    if let documentsUrl = fileManager.urls(for: .documentDirectory, in: .userDomainMask).first {',
    '      urls.append(documentsUrl)',
    '    }',
    '    if let appSupportUrl = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {',
    '      try? fileManager.createDirectory(at: appSupportUrl, withIntermediateDirectories: true)',
    '      urls.append(appSupportUrl)',
    '    }',
    '    if let sharedContainerUrl = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) {',
    '      urls.append(sharedContainerUrl)',
    '      for subdir in ["outpost-transfers", "outpost-handoff", "outpost-shared-meta", "outpost-file-provider"] {',
    '        let subUrl = sharedContainerUrl.appendingPathComponent(subdir, isDirectory: true)',
    '        if fileManager.fileExists(atPath: subUrl.path) {',
    '          urls.append(subUrl)',
    '        }',
    '      }',
    '    }',
    '',
    '    for url in urls {',
    '      try? (url as NSURL).setResourceValue(true, forKey: URLResourceKey.isExcludedFromBackupKey)',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

function applyIosBackupExclusionToAppDelegate(contents, appGroup) {
  if (contents.includes(IOS_BACKUP_EXCLUSION_MARKER)) {
    return contents;
  }

  const escapedGroup = appGroup.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const injection = [
    `    ${IOS_BACKUP_EXCLUSION_MARKER}`,
    `    OutpostBackupExclusion.excludeAppStorageFromBackup(appGroup: "${escapedGroup}")`,
  ].join('\n');

  const returnAnchor =
    /([ \t]*return super\.application\(\s*application,\s*didFinishLaunchingWithOptions:\s*launchOptions\s*\))/;
  if (!returnAnchor.test(contents)) {
    throw new Error(
      'Unable to locate didFinishLaunchingWithOptions return statement in AppDelegate.swift for backup exclusion hook.',
    );
  }

  return contents.replace(returnAnchor, `${injection}\n$1`);
}

function withBackupExclusion(config, { appGroup }) {
  let nextConfig = withAndroidManifest(config, (modConfig) => {
    modConfig.modResults = applyAndroidBackupExclusionManifest(modConfig.modResults);
    return modConfig;
  });

  nextConfig = withDangerousMod(nextConfig, [
    'android',
    async (modConfig) => {
      const root = modConfig.modRequest.platformProjectRoot;
      const backupRulesPath = path.join(root, ANDROID_BACKUP_RULES_RELATIVE_PATH);
      const dataExtractionPath = path.join(root, ANDROID_DATA_EXTRACTION_RULES_RELATIVE_PATH);
      fs.mkdirSync(path.dirname(backupRulesPath), { recursive: true });
      fs.writeFileSync(backupRulesPath, renderAndroidBackupRules(), 'utf8');
      fs.writeFileSync(dataExtractionPath, renderAndroidDataExtractionRules(), 'utf8');
      return modConfig;
    },
  ]);

  nextConfig = withDangerousMod(nextConfig, [
    'ios',
    async (modConfig) => {
      const projectName = modConfig.modRequest.projectName ?? 'Outpost';
      const swiftPath = path.join(
        modConfig.modRequest.platformProjectRoot,
        projectName,
        IOS_BACKUP_EXCLUSION_SWIFT_FILENAME,
      );
      fs.mkdirSync(path.dirname(swiftPath), { recursive: true });
      fs.writeFileSync(swiftPath, renderIosBackupExclusionSwift(appGroup), 'utf8');
      return modConfig;
    },
  ]);

  nextConfig = withXcodeProject(nextConfig, (modConfig) => {
    const projectName = modConfig.modRequest.projectName ?? 'Outpost';
    const filepath = path.join(projectName, IOS_BACKUP_EXCLUSION_SWIFT_FILENAME);
    IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
      filepath,
      groupName: projectName,
      project: modConfig.modResults,
    });
    return modConfig;
  });

  nextConfig = withAppDelegate(nextConfig, (modConfig) => {
    modConfig.modResults.contents = applyIosBackupExclusionToAppDelegate(
      modConfig.modResults.contents,
      appGroup,
    );
    return modConfig;
  });

  return nextConfig;
}

module.exports = {
  ANDROID_BACKUP_RULES_RELATIVE_PATH,
  ANDROID_BACKUP_RULES_RESOURCE,
  ANDROID_DATA_EXTRACTION_RULES_RELATIVE_PATH,
  ANDROID_DATA_EXTRACTION_RULES_RESOURCE,
  IOS_BACKUP_EXCLUSION_MARKER,
  IOS_BACKUP_EXCLUSION_SWIFT_FILENAME,
  applyAndroidBackupExclusionManifest,
  applyIosBackupExclusionToAppDelegate,
  renderAndroidBackupRules,
  renderAndroidDataExtractionRules,
  renderIosBackupExclusionSwift,
  withBackupExclusion,
};
