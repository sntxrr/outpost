const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod, withXcodeProject } = require('@expo/config-plugins');

const PALETTE_IDS = [
  'graphite',
  'cobalt',
  'crimson',
  'stone',
  'evergreen',
  'tokyo-night',
  'catppuccin',
  'nordic',
  'starship',
  'retro-82',
  'lumon',
  'jade-horse',
  'hackerman',
  'ethereal',
];

function writeAppIconSet(xcassetsDir, setName, images) {
  const setDir = path.join(xcassetsDir, `${setName}.appiconset`);
  fs.mkdirSync(setDir, { recursive: true });
  const manifestImages = [];
  for (const img of images) {
    const destFile = path.join(setDir, img.filename);
    fs.copyFileSync(img.sourcePath, destFile);
    const entry = {
      filename: img.filename,
      idiom: 'universal',
      platform: 'ios',
      size: '1024x1024',
    };
    if (img.dark) {
      entry.appearances = [{ appearance: 'luminosity', value: 'dark' }];
    }
    manifestImages.push(entry);
  }
  fs.writeFileSync(
    path.join(setDir, 'Contents.json'),
    JSON.stringify(
      {
        images: manifestImages,
        info: { version: 1, author: 'outpost' },
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
}

/**
 * Populates `xcassetsDir` with:
 * - Primary `AppIcon` (Graphite adaptive Light+Dark)
 * - 13 `AppIcon-<palette>-system` adaptive Light+Dark sets
 * - 14 `AppIcon-<palette>-light` locked Light sets (both Any and Dark appearances use light)
 * - 14 `AppIcon-<palette>-dark` locked Dark sets (both Any and Dark appearances use dark)
 */
function writeOutpostAppIconSets(sourceDir, xcassetsDir) {
  if (!fs.existsSync(xcassetsDir)) {
    return 0;
  }
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Missing Outpost app icon source directory: ${sourceDir}`);
  }

  let written = 0;
  for (const paletteId of PALETTE_IDS) {
    const lightSrc = path.join(sourceDir, `${paletteId}-light.png`);
    const darkSrc = path.join(sourceDir, `${paletteId}-dark.png`);
    if (!fs.existsSync(lightSrc) || !fs.existsSync(darkSrc)) {
      throw new Error(
        `Missing Outpost app icon PNG(s) for palette "${paletteId}" in ${sourceDir}. Run "node mobile/scripts/generate-app-icons.mjs".`,
      );
    }

    if (paletteId === 'graphite') {
      writeAppIconSet(xcassetsDir, 'AppIcon', [
        { filename: 'App-Icon-1024x1024@1x.png', sourcePath: lightSrc, dark: false },
        { filename: 'App-Icon-Dark-1024x1024@1x.png', sourcePath: darkSrc, dark: true },
      ]);
      written += 1;
    } else {
      writeAppIconSet(xcassetsDir, `AppIcon-${paletteId}-system`, [
        { filename: 'icon-light.png', sourcePath: lightSrc, dark: false },
        { filename: 'icon-dark.png', sourcePath: darkSrc, dark: true },
      ]);
      written += 1;
    }

    // Locked Light & Dark sets declare both Any and luminosity=dark entries so iOS 18+
    // preserves the exact Outpost Light or Dark palette appearance regardless of Home Screen mode.
    writeAppIconSet(xcassetsDir, `AppIcon-${paletteId}-light`, [
      { filename: 'icon-any.png', sourcePath: lightSrc, dark: false },
      { filename: 'icon-dark.png', sourcePath: lightSrc, dark: true },
    ]);
    written += 1;

    writeAppIconSet(xcassetsDir, `AppIcon-${paletteId}-dark`, [
      { filename: 'icon-any.png', sourcePath: darkSrc, dark: false },
      { filename: 'icon-dark.png', sourcePath: darkSrc, dark: true },
    ]);
    written += 1;
  }

  return written;
}

/**
 * Generates all 14 Outpost palette × (System adaptive Light+Dark, Light, Dark)
 * iOS AppIcon sets in `Images.xcassets` and enables
 * `ASSETCATALOG_COMPILER_INCLUDE_ALL_APPICON_ASSETS = YES` so iOS can switch
 * the Home Screen icon dynamically to match the active theme.
 */
function withOutpostAppIcons(config) {
  let next = withDangerousMod(config, [
    'ios',
    async (modConfig) => {
      const projectRoot = modConfig.modRequest.projectRoot;
      const appName = modConfig.modRequest.projectName || 'Outpost';
      const sourceDir = path.join(projectRoot, 'assets', 'app-icons');
      const xcassetsDir = path.join(
        modConfig.modRequest.platformProjectRoot,
        appName,
        'Images.xcassets',
      );
      writeOutpostAppIconSets(sourceDir, xcassetsDir);
      return modConfig;
    },
  ]);

  next = withXcodeProject(next, (modConfig) => {
    const project = modConfig.modResults;
    const configs = project.pbxXCBuildConfigurationSection();
    for (const key of Object.keys(configs)) {
      const entry = configs[key];
      if (!entry || typeof entry !== 'object' || !entry.buildSettings) {
        continue;
      }
      if (entry.buildSettings.ASSETCATALOG_COMPILER_APPICON_NAME) {
        entry.buildSettings.ASSETCATALOG_COMPILER_INCLUDE_ALL_APPICON_ASSETS = 'YES';
      }
    }
    return modConfig;
  });

  return next;
}

module.exports = {
  PALETTE_IDS,
  withOutpostAppIcons,
  writeOutpostAppIconSets,
};
