#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePalettesCss } from '../../packages/design-tokens/scripts/generator-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mobileRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(mobileRoot, '..');
const outputDir = path.join(mobileRoot, 'assets', 'app-icons');

const palettesCss = fs.readFileSync(
  path.join(repoRoot, 'web', 'src', 'appearance', 'palettes.css'),
  'utf8',
);
const themeTs = fs.readFileSync(
  path.join(repoRoot, 'web', 'src', 'appearance', 'theme.ts'),
  'utf8',
);

const parsed = parsePalettesCss(palettesCss, themeTs);

function buildIconSvg({ bg, ink, beacon }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 32 32" fill="none">
  <rect width="32" height="32" fill="${bg}"/>
  <g transform="translate(4.48 4.48) scale(0.72)">
    <rect fill="${ink}" x="15.15" y="1.5" width="1.7" height="1.9"/>
    <path fill="${ink}" d="M16 2.9L7.2 6.8V8.2H24.8V6.8L16 2.9Z"/>
    <rect fill="${ink}" x="9" y="8" width="2" height="5.4"/>
    <rect fill="${ink}" x="21" y="8" width="2" height="5.4"/>
    <rect fill="${beacon}" x="13.9" y="9.6" width="4.2" height="3.9" rx="0.3"/>
    <rect fill="${ink}" x="7" y="13.3" width="18" height="2.6"/>
    <path fill="${ink}" d="M10.2 15.9H12.4L8.7 30.5H6.4L10.2 15.9Z"/>
    <path fill="${ink}" d="M19.6 15.9H21.8L25.6 30.5H23.3L19.6 15.9Z"/>
    <path stroke="${ink}" d="M11.2 16.5L22.4 22.8M20.8 16.5L9.6 22.8M9.6 22.8L24 29.2M22.4 22.8L8 29.2" stroke-width="1" stroke-linecap="butt"/>
  </g>
</svg>`;
}

function rasterizeOpaquePng(svg, bg, outPath) {
  const pngWithAlpha = execFileSync('rsvg-convert', ['-w', '1024', '-h', '1024'], {
    input: svg,
    maxBuffer: 16 * 1024 * 1024,
  });
  execFileSync(
    'magick',
    ['png:-', '-background', bg, '-alpha', 'remove', '-alpha', 'off', `PNG24:${outPath}`],
    {
      input: pngWithAlpha,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

fs.mkdirSync(outputDir, { recursive: true });

let count = 0;
for (const palette of Object.values(parsed.palettes)) {
  for (const mode of ['light', 'dark']) {
    const colors = palette[mode].colors;
    const bg = colors.bgChrome;
    const ink = colors.textPrimary;
    // Graphite uses the signature warm amber lookout beacon; every other palette uses its own accent.
    const beacon =
      palette.id === 'graphite'
        ? mode === 'dark'
          ? '#f59e0b'
          : '#d97706'
        : colors.accent;

    const svg = buildIconSvg({ bg, ink, beacon });
    const outPath = path.join(outputDir, `${palette.id}-${mode}.png`);
    rasterizeOpaquePng(svg, bg, outPath);
    count += 1;
  }
}

// Keep top-level default light & dark icons in sync with Graphite.
fs.copyFileSync(path.join(outputDir, 'graphite-light.png'), path.join(mobileRoot, 'assets', 'icon.png'));
fs.copyFileSync(path.join(outputDir, 'graphite-dark.png'), path.join(mobileRoot, 'assets', 'icon-dark.png'));

console.log(`Generated ${count} theme-aware Outpost app icons in ${outputDir}`);
