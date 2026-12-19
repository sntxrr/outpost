import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { collectFirstPartyPackages, isFirstPartyPackage } from './check-licenses.mjs';

const outPath = process.argv[2];
if (!outPath) {
  console.error('Usage: node scripts/export-licenses.mjs <output-json-path>');
  process.exit(1);
}

const compareASCII = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const firstParty = collectFirstPartyPackages(webRoot);

const fileName = 'third-party-licenses.json';
const output = await build({
  logLevel: 'silent',
  build: { write: false, license: { fileName } },
});
const manifest = [output].flat().flatMap((item) => item.output)
  .find((file) => file.type === 'asset' && file.fileName === fileName);
const bundled = JSON.parse(String(manifest?.source ?? '[]'))
  .filter((dep) => !isFirstPartyPackage(dep, firstParty));
if (bundled.length === 0) throw new Error('Vite did not report any bundled licenses');

const require = createRequire(import.meta.url);
const lockfile = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const lockPackages = lockfile.packages ?? {};
const sortedLockKeys = Object.keys(lockPackages).sort(compareASCII);

function findPackageDir(name, version) {
  const direct = join('node_modules', name);
  if (existsSync(join(direct, 'package.json'))) {
    const pkg = JSON.parse(readFileSync(join(direct, 'package.json'), 'utf8'));
    if (pkg.version === version) return direct;
  }
  const suffix = `node_modules/${name}`;
  for (const key of sortedLockKeys) {
    if ((key === suffix || key.endsWith(`/${suffix}`)) && lockPackages[key]?.version === version) {
      if (existsSync(join(key, 'package.json'))) return key;
    }
  }
  return null;
}

const noticePattern = /^notice(\.(txt|md))?$/i;

function readNoticeFiles(pkgDir) {
  if (!pkgDir || !existsSync(pkgDir)) return [];
  const names = readdirSync(pkgDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && noticePattern.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareASCII);
  return names.map((name) => ({
    file_name: name,
    text: readFileSync(join(pkgDir, name), 'utf8'),
  }));
}

const dependencies = bundled.map((dep) => {
  const pkgDir = findPackageDir(dep.name, dep.version);
  if (!pkgDir) {
    throw new Error(`Could not locate installed package directory for ${dep.name}@${dep.version} to check for NOTICE files`);
  }
  return {
    name: dep.name,
    version: dep.version,
    license: dep.identifier ?? '',
    license_text: dep.text ?? '',
    notices: readNoticeFiles(pkgDir),
  };
});

// Tailwind's compiler emits framework CSS through a Vite plugin. That CSS is
// distributed, but the compiler is absent from Vite's JS module inventory.
const tailwindManifest = require.resolve('tailwindcss/package.json');
const tailwindDir = dirname(tailwindManifest);
const tailwind = JSON.parse(readFileSync(tailwindManifest, 'utf8'));
const tailwindLicense = readFileSync(join(tailwindDir, 'LICENSE'), 'utf8');
dependencies.push({
  name: tailwind.name,
  version: tailwind.version,
  license: tailwind.license ?? '',
  license_text: tailwindLicense,
  notices: readNoticeFiles(tailwindDir),
});

// Match vite.config.ts pdfResources() so bundled PDF.js resource licenses
// (cmaps, ICC profiles, standard fonts, Wasm codecs) are included as well.
const pdfManifest = require.resolve('pdfjs-dist/package.json');
const pdfDir = dirname(pdfManifest);
const pdfPkg = JSON.parse(readFileSync(pdfManifest, 'utf8'));
const pdfResourceDirs = ['cmaps', 'iccs', 'standard_fonts', 'wasm'];
const resources = [];
for (const directory of pdfResourceDirs) {
  const dir = join(pdfDir, directory);
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(compareASCII);
  for (const name of names) {
    if (name.startsWith('Liberation') || name === 'LICENSE_LIBERATION' || /quickjs/i.test(name)) continue;
    if (!/^license/i.test(name)) continue;
    resources.push({
      package: pdfPkg.name,
      version: pdfPkg.version,
      path: `${directory}/${name}`,
      text: readFileSync(join(dir, name), 'utf8'),
    });
  }
}

writeFileSync(outPath, JSON.stringify({ dependencies, resources }, null, 2) + '\n', 'utf8');
