const fs = require('node:fs');
const path = require('node:path');

const { withDangerousMod } = require('@expo/config-plugins');

const ANDROID_PROGUARD_RULES_RELATIVE_PATH = 'app/proguard-rules.pro';
const ANDROID_PROGUARD_RULES_MARKER = '# Outpost Android R8 keep rules';

/**
 * Keeps no-arg constructors for RoomDatabase subclasses under R8 full mode.
 *
 * `androidx.room:room-runtime:2.6.1` (pulled in by WorkManager via
 * `expo-background-task`) ships `-keep class * extends androidx.room.RoomDatabase`
 * without a member block, so R8 full mode strips `WorkDatabase_Impl.<init>()`
 * and crashes Release builds on cold launch inside `WorkManagerInitializer`.
 */
function renderOutpostAndroidProguardBlock() {
  return [
    ANDROID_PROGUARD_RULES_MARKER,
    '-keep class * extends androidx.room.RoomDatabase {',
    '    <init>();',
    '}',
  ].join('\n');
}

function applyAndroidProguardRules(contents) {
  if (contents.includes(ANDROID_PROGUARD_RULES_MARKER)) {
    return contents;
  }
  const trimmed = contents.trimEnd();
  const block = renderOutpostAndroidProguardBlock();
  return trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

function withAndroidProguardRules(config) {
  return withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const proguardPath = path.join(
        modConfig.modRequest.platformProjectRoot,
        ANDROID_PROGUARD_RULES_RELATIVE_PATH,
      );
      const existing = fs.existsSync(proguardPath) ? fs.readFileSync(proguardPath, 'utf8') : '';
      const updated = applyAndroidProguardRules(existing);
      if (updated !== existing) {
        fs.mkdirSync(path.dirname(proguardPath), { recursive: true });
        fs.writeFileSync(proguardPath, updated, 'utf8');
      }
      return modConfig;
    },
  ]);
}

module.exports = {
  ANDROID_PROGUARD_RULES_MARKER,
  ANDROID_PROGUARD_RULES_RELATIVE_PATH,
  applyAndroidProguardRules,
  renderOutpostAndroidProguardBlock,
  withAndroidProguardRules,
};
