#!/usr/bin/env node
/**
 * Generates packages/design-tokens/src/generated.ts from
 * web/src/appearance/palettes.css and web/src/appearance/theme.ts.
 *
 * Usage:
 *   node packages/design-tokens/scripts/generate.mjs          # write generated.ts
 *   node packages/design-tokens/scripts/generate.mjs --check  # fail if generated.ts drifted
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePalettesCss, renderGeneratedTokensTs } from './generator-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveDefaultPaths(repoRoot) {
  return {
    palettesCssPath: path.join(repoRoot, 'web', 'src', 'appearance', 'palettes.css'),
    themeTsPath: path.join(repoRoot, 'web', 'src', 'appearance', 'theme.ts'),
    outputPath: path.join(repoRoot, 'packages', 'design-tokens', 'src', 'generated.ts'),
  };
}

export function generateTokensSource({ palettesCssPath, themeTsPath }) {
  const palettesCss = fs.readFileSync(palettesCssPath, 'utf8');
  const themeTs = fs.readFileSync(themeTsPath, 'utf8');
  const parsed = parsePalettesCss(palettesCss, themeTs);
  return renderGeneratedTokensTs(parsed);
}

export function formatFirstDiff(expected, actual) {
  const expectedLines = expected.split('\n');
  const actualLines = actual.split('\n');
  const maxLines = Math.max(expectedLines.length, actualLines.length);
  for (let i = 0; i < maxLines; i += 1) {
    if (expectedLines[i] !== actualLines[i]) {
      return [
        `First difference at line ${i + 1}:`,
        `  expected: ${expectedLines[i] ?? '<EOF>'}`,
        `  actual:   ${actualLines[i] ?? '<EOF>'}`,
      ].join('\n');
    }
  }
  return 'Files differ.';
}

export function runGenerator({
  check = false,
  repoRoot = path.resolve(__dirname, '..', '..', '..'),
  paths = resolveDefaultPaths(repoRoot),
} = {}) {
  const generated = generateTokensSource(paths);

  if (check) {
    if (!fs.existsSync(paths.outputPath)) {
      return {
        ok: false,
        message: `Generated design tokens file is missing: ${paths.outputPath}\nRun: node packages/design-tokens/scripts/generate.mjs`,
      };
    }
    const existing = fs.readFileSync(paths.outputPath, 'utf8');
    if (existing !== generated) {
      return {
        ok: false,
        message: [
          `Design tokens are out of date: ${path.relative(repoRoot, paths.outputPath)}`,
          formatFirstDiff(generated, existing),
          'Run: node packages/design-tokens/scripts/generate.mjs',
        ].join('\n'),
      };
    }
    return {
      ok: true,
      message: 'Design tokens are up to date.',
    };
  }

  fs.mkdirSync(path.dirname(paths.outputPath), { recursive: true });
  fs.writeFileSync(paths.outputPath, generated, 'utf8');
  return {
    ok: true,
    message: `Wrote ${path.relative(repoRoot, paths.outputPath)}`,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = process.argv.slice(2);
  const unknownArgs = args.filter((arg) => arg !== '--check');
  if (unknownArgs.length > 0) {
    console.error(`Unknown argument(s): ${unknownArgs.join(', ')}`);
    console.error('Usage: node packages/design-tokens/scripts/generate.mjs [--check]');
    process.exit(2);
  }
  const check = args.includes('--check');
  const result = runGenerator({ check });
  if (!result.ok) {
    console.error(result.message);
    process.exit(1);
  }
  console.log(result.message);
}
