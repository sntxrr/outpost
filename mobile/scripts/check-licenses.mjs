import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ADR-0001. Anything outside this set needs an explicit license review.
// OFL-1.1 covers bundled fonts (@expo-google-fonts/*) distributed with attribution.
// 0BSD, CC0-1.0, MIT-0, Unlicense, BlueOak-1.0.0, and Python-2.0 are permissive /
// public-domain licenses used by React Native / Expo transitive JS packages.
const ALLOWED_LICENSES = new Set([
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MIT-0',
  'OFL-1.1',
  'Python-2.0',
  'Unlicense',
]);

// Transitive build-time-only packages pulled in by Expo/Metro/Babel tooling that
// are never shipped in the iOS/Android runtime app bundle. Each entry is pinned
// to its expected SPDX license and rejected if added as a direct dependency of
// `mobile/package.json`.
const BUILD_TOOL_ONLY_EXCEPTIONS = [
  {
    match: (name) => name === 'lightningcss' || name.startsWith('lightningcss-'),
    license: 'MPL-2.0',
  },
  {
    match: (name) => name === 'caniuse-lite',
    license: 'CC-BY-4.0',
  },
];

/**
 * Returns `name@version` keys for private local `file:` dependencies declared
 * in `mobile/package.json` so first-party shared packages under `packages/*` are
 * not treated as third-party dependencies.
 */
export function collectFirstPartyPackages(mobileRoot) {
  const pkgPath = join(mobileRoot, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const firstParty = new Set();
  for (const section of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies]) {
    if (!section || typeof section !== 'object') continue;
    for (const [depName, spec] of Object.entries(section)) {
      if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
      const relDir = spec.slice('file:'.length);
      const manifestPath = resolve(mobileRoot, relDir, 'package.json');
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

function tokenizeSpdx(expression) {
  const tokens = [];
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push(ch);
      i += 1;
      continue;
    }
    let end = i;
    while (end < expression.length && !/[\s()]/.test(expression[end])) {
      end += 1;
    }
    tokens.push(expression.slice(i, end));
    i = end;
  }
  return tokens;
}

/**
 * Evaluates a single SPDX identifier or compound expression (`OR`, `AND`,
 * parentheses) against `allowedSet`.
 * - `A OR B` passes if either side is allowed (licensee may elect the allowed option).
 * - `A AND B` passes only if both sides are allowed.
 * - Empty, unknown, or malformed expressions fail closed (`false`).
 */
export function isLicenseExpressionAllowed(expression, allowedSet = ALLOWED_LICENSES) {
  if (typeof expression !== 'string') return false;
  const trimmed = expression.trim();
  if (!trimmed) return false;

  const tokens = tokenizeSpdx(trimmed);
  if (tokens.length === 0) return false;

  let pos = 0;

  function parseOr() {
    let result = parseAnd();
    if (result === null) return null;
    while (pos < tokens.length && tokens[pos] === 'OR') {
      pos += 1;
      const rhs = parseAnd();
      if (rhs === null) return null;
      result = result || rhs;
    }
    return result;
  }

  function parseAnd() {
    let result = parsePrimary();
    if (result === null) return null;
    while (pos < tokens.length && tokens[pos] === 'AND') {
      pos += 1;
      const rhs = parsePrimary();
      if (rhs === null) return null;
      result = result && rhs;
    }
    return result;
  }

  function parsePrimary() {
    if (pos >= tokens.length) return null;
    const token = tokens[pos];
    if (token === '(') {
      pos += 1;
      const inner = parseOr();
      if (inner === null || tokens[pos] !== ')') return null;
      pos += 1;
      return inner;
    }
    if (token === ')' || token === 'AND' || token === 'OR' || token === 'WITH') {
      return null;
    }
    pos += 1;
    return allowedSet.has(token);
  }

  const outcome = parseOr();
  if (outcome === null || pos !== tokens.length) {
    return false;
  }
  return outcome;
}

function packageNameFromLockKey(lockKey, entry) {
  if (typeof entry.name === 'string' && entry.name.trim()) {
    return entry.name.trim();
  }
  const marker = 'node_modules/';
  const idx = lockKey.lastIndexOf(marker);
  if (idx >= 0) {
    return lockKey.slice(idx + marker.length);
  }
  return lockKey;
}

function isAllowedBuildToolException(name, license, directDeps) {
  if (directDeps.has(name)) {
    return false;
  }
  return BUILD_TOOL_ONLY_EXCEPTIONS.some(
    (rule) => rule.match(name) && license === rule.license,
  );
}

/**
 * Inspects all non-dev production dependencies in `mobile/package-lock.json`
 * without requiring `mobile/node_modules` to be installed.
 */
export function checkMobileLicenses(mobileRoot) {
  const pkgPath = join(mobileRoot, 'package.json');
  const lockPath = join(mobileRoot, 'package-lock.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));

  if (!lock || typeof lock.packages !== 'object' || lock.packages === null) {
    throw new Error(`Lockfile ${lockPath} does not contain a v2/v3 packages map`);
  }

  const firstParty = collectFirstPartyPackages(mobileRoot);
  const directDeps = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);

  const violations = [];
  let checkedCount = 0;

  for (const [lockKey, entry] of Object.entries(lock.packages)) {
    if (!lockKey || !entry || typeof entry !== 'object') continue;
    // Skip dev-only entries and local workspace symlinks, but keep `devOptional`
    // entries because npm marks packages `devOptional` when they are both a dev
    // dependency and an optional dependency of a production package.
    if (entry.dev === true || entry.link === true) continue;

    const name = packageNameFromLockKey(lockKey, entry);
    const version = typeof entry.version === 'string' ? entry.version : '';
    if (isFirstPartyPackage({ name, version }, firstParty)) {
      continue;
    }

    checkedCount += 1;
    const license = typeof entry.license === 'string' ? entry.license.trim() : '';
    if (
      !isLicenseExpressionAllowed(license) &&
      !isAllowedBuildToolException(name, license, directDeps)
    ) {
      violations.push({ name, version, license: license || 'unknown license', lockKey });
    }
  }

  if (checkedCount === 0) {
    throw new Error(`No production mobile dependencies found in ${lockPath}`);
  }

  violations.sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );

  return { checkedCount, violations };
}

function main() {
  const mobileRoot = process.argv[2]
    ? resolve(process.argv[2])
    : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { checkedCount, violations } = checkMobileLicenses(mobileRoot);
  for (const { name, version, license } of violations) {
    console.error(`${name}@${version}: ${license} requires review under ADR-0001`);
    process.exitCode = 1;
  }
  if (!process.exitCode) {
    console.log(`Checked ${checkedCount} mobile dependency licenses`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
