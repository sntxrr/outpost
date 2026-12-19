import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

// ADR-0001. Anything outside this set needs an explicit license review.
// OFL-1.1 covers the fonts distributed with their bundled attribution.
// MPL-2.0 requires corresponding source links for minified browser assets.
const allowed = new Set(['Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MIT', 'OFL-1.1']);

/**
 * Returns `name@version` keys for private local `file:` dependencies declared
 * in `web/package.json` so first-party shared packages under `packages/*` are
 * not treated as third-party dependencies.
 */
export function collectFirstPartyPackages(webRoot) {
  const pkgPath = join(webRoot, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const firstParty = new Set();
  for (const section of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies]) {
    if (!section || typeof section !== 'object') continue;
    for (const [depName, spec] of Object.entries(section)) {
      if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
      const relDir = spec.slice('file:'.length);
      const manifestPath = resolve(webRoot, relDir, 'package.json');
      if (!existsSync(manifestPath)) continue;
      const localPkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (localPkg.private === true) {
        const name = typeof localPkg.name === 'string' && localPkg.name ? localPkg.name : depName;
        const version = typeof localPkg.version === 'string' ? localPkg.version : '';
        firstParty.add(`${name}@${version}`);
      }
    }
  }
  return firstParty;
}

export function isFirstPartyPackage(dep, firstParty) {
  if (!dep || typeof dep.name !== 'string') return false;
  const version = typeof dep.version === 'string' ? dep.version : '';
  return firstParty.has(`${dep.name}@${version}`);
}

async function main() {
  const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const firstParty = collectFirstPartyPackages(webRoot);
  const fileName = 'third-party-licenses.json';
  const output = await build({
    logLevel: 'warn',
    build: { write: false, license: { fileName } },
  });
  const manifest = [output].flat().flatMap((item) => item.output)
    .find((file) => file.type === 'asset' && file.fileName === fileName);
  const bundled = JSON.parse(String(manifest?.source ?? '[]'))
    .filter((dep) => !isFirstPartyPackage(dep, firstParty));
  if (bundled.length === 0) throw new Error('Vite did not report any bundled licenses');

  const require = createRequire(import.meta.url);
  // Tailwind's compiler emits framework CSS through a Vite plugin. That CSS is
  // distributed, but the compiler is absent from Vite's JS module inventory.
  const tailwind = require('tailwindcss/package.json');
  const dependencies = [...bundled, { ...tailwind, identifier: tailwind.license }];
  for (const { name, version, identifier } of dependencies) {
    if (!allowed.has(identifier)) {
      console.error(`${name}@${version}: ${identifier || 'unknown license'} requires review under ADR-0001`);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) console.log(`Checked ${dependencies.length} bundled web dependency licenses`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
