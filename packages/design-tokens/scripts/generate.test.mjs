import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  decomposeShadow,
  normalizeCssColor,
  parsePalettesCss,
  parseThemeTs,
  splitLightDark,
} from './generator-core.mjs';
import { resolveDefaultPaths, runGenerator } from './generate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..', '..');

test('splitLightDark splits hex, nested rgba, and CSS Color 4 colors', () => {
  assert.deepEqual(splitLightDark('light-dark(#f1f2f4, #0b0c0f)'), {
    light: '#f1f2f4',
    dark: '#0b0c0f',
  });

  assert.deepEqual(
    splitLightDark('light-dark(rgba(15, 23, 42, 0.045), rgba(255, 255, 255, 0.05))'),
    {
      light: 'rgba(15, 23, 42, 0.045)',
      dark: 'rgba(255, 255, 255, 0.05)',
    },
  );

  assert.deepEqual(splitLightDark('light-dark(rgb(0 0 0 / 35%), rgb(0 0 0 / 50%))'), {
    light: 'rgba(0, 0, 0, 0.35)',
    dark: 'rgba(0, 0, 0, 0.5)',
  });
});

test('normalizeCssColor converts CSS Color 4 rgb(r g b / a%) to rgba(r, g, b, a)', () => {
  assert.equal(normalizeCssColor('rgb(0 0 0 / 35%)'), 'rgba(0, 0, 0, 0.35)');
  assert.equal(normalizeCssColor('rgb(0 0 0 / 50%)'), 'rgba(0, 0, 0, 0.5)');
  assert.equal(normalizeCssColor('rgb(15 23 42 / 0.14)'), 'rgba(15, 23, 42, 0.14)');
  assert.equal(normalizeCssColor('rgb(15 23 42)'), 'rgb(15, 23, 42)');
  assert.equal(normalizeCssColor('#ABCDEF'), '#abcdef');
  assert.throws(() => normalizeCssColor('oklch(0.5 0.2 240)'), /Unsupported or unrecognized CSS color/);
});

test('decomposeShadow splits drop shadow and hairline ring into structured RN tokens', () => {
  const sheet = decomposeShadow(
    '0 2px 6px light-dark(rgba(15, 23, 42, 0.045), rgba(0, 0, 0, 0.35)), 0 0 0 1px light-dark(rgba(15, 23, 42, 0.075), rgba(255, 255, 255, 0.07))',
  );

  assert.deepEqual(sheet.light, {
    offsetX: 0,
    offsetY: 2,
    blurRadius: 6,
    color: 'rgba(15, 23, 42, 0.045)',
    shadowColor: '#0f172a',
    shadowOpacity: 0.045,
    shadowRadius: 3,
    elevation: 2,
    borderColor: 'rgba(15, 23, 42, 0.075)',
    borderWidth: 1,
  });

  assert.deepEqual(sheet.dark, {
    offsetX: 0,
    offsetY: 2,
    blurRadius: 6,
    color: 'rgba(0, 0, 0, 0.35)',
    shadowColor: '#000000',
    shadowOpacity: 0.35,
    shadowRadius: 3,
    elevation: 2,
    borderColor: 'rgba(255, 255, 255, 0.07)',
    borderWidth: 1,
  });

  const overlay = decomposeShadow(
    '0 24px 60px light-dark(rgba(15, 23, 42, 0.14), rgba(0, 0, 0, 0.6)), 0 0 0 1px light-dark(rgba(15, 23, 42, 0.09), rgba(255, 255, 255, 0.11))',
  );

  assert.equal(overlay.light.offsetY, 24);
  assert.equal(overlay.light.blurRadius, 60);
  assert.equal(overlay.light.shadowRadius, 30);
  assert.equal(overlay.light.elevation, 16);
  assert.equal(overlay.light.borderWidth, 1);
  assert.equal(overlay.dark.borderColor, 'rgba(255, 255, 255, 0.11)');
});

test('parsePalettesCss parses all 14 real palettes and cross-checks theme.ts', () => {
  const { palettesCssPath, themeTsPath } = resolveDefaultPaths(repoRoot);
  const palettesCss = fs.readFileSync(palettesCssPath, 'utf8');
  const themeTs = fs.readFileSync(themeTsPath, 'utf8');

  const themeNames = parseThemeTs(themeTs);
  assert.equal(Object.keys(themeNames).length, 14);

  const parsed = parsePalettesCss(palettesCss, themeTs);
  assert.equal(parsed.paletteIds.length, 14);
  assert.deepEqual(parsed.paletteIds, Object.keys(themeNames));
  assert.deepEqual(parsed.overlayScrim, {
    light: 'rgba(0, 0, 0, 0.35)',
    dark: 'rgba(0, 0, 0, 0.5)',
  });

  for (const id of parsed.paletteIds) {
    const palette = parsed.palettes[id];
    assert.equal(palette.id, id);
    assert.equal(palette.name, themeNames[id]);
    assert.equal(palette.light.colors.overlayScrim, 'rgba(0, 0, 0, 0.35)');
    assert.equal(palette.dark.colors.overlayScrim, 'rgba(0, 0, 0, 0.5)');
    // 27 palette colors + overlayScrim = 28 color tokens, plus 2 shadow tokens.
    assert.equal(Object.keys(palette.light.colors).length, 28);
    assert.equal(Object.keys(palette.dark.colors).length, 28);
    assert.equal(Object.keys(palette.light.shadows).length, 2);
    assert.equal(Object.keys(palette.dark.shadows).length, 2);
  }
});

test('parsePalettesCss fails when theme.ts and palettes.css disagree on palette IDs', () => {
  const { palettesCssPath, themeTsPath } = resolveDefaultPaths(repoRoot);
  const palettesCss = fs.readFileSync(palettesCssPath, 'utf8');
  const themeTs = fs.readFileSync(themeTsPath, 'utf8');

  // Extra palette in theme.ts not present in palettes.css
  const themeWithExtra = themeTs.replace(
    "ethereal: 'Ethereal',",
    "ethereal: 'Ethereal',\n  phantom: 'Phantom',",
  );
  assert.throws(
    () => parsePalettesCss(palettesCss, themeWithExtra),
    /missing in palettes\.css: phantom/,
  );

  // Palette removed from theme.ts but still in palettes.css
  const themeMissingEthereal = themeTs.replace("  ethereal: 'Ethereal',\n", '');
  assert.throws(
    () => parsePalettesCss(palettesCss, themeMissingEthereal),
    /missing in theme\.ts: ethereal/,
  );
});

test('runGenerator --check succeeds when committed tokens match and fails on drift', () => {
  const { palettesCssPath, themeTsPath } = resolveDefaultPaths(repoRoot);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-tokens-test-'));
  try {
    const outputPath = path.join(tmpDir, 'generated.ts');
    const paths = { palettesCssPath, themeTsPath, outputPath };

    // Missing file fails --check
    const missing = runGenerator({ check: true, repoRoot: tmpDir, paths });
    assert.equal(missing.ok, false);
    assert.match(missing.message, /missing/);

    // Write file, then --check passes
    const writeRes = runGenerator({ check: false, repoRoot: tmpDir, paths });
    assert.equal(writeRes.ok, true);

    const cleanRes = runGenerator({ check: true, repoRoot: tmpDir, paths });
    assert.equal(cleanRes.ok, true);

    // Mutate file and verify --check catches drift with line number
    const original = fs.readFileSync(outputPath, 'utf8');
    fs.writeFileSync(outputPath, original.replace('#2563eb', '#000000'), 'utf8');
    const drifted = runGenerator({ check: true, repoRoot: tmpDir, paths });
    assert.equal(drifted.ok, false);
    assert.match(drifted.message, /out of date/);
    assert.match(drifted.message, /First difference at line/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
