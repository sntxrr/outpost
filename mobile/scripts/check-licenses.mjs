import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

// Native libraries that local Expo modules (`mobile/modules/*`) pull straight
// from CocoaPods, Swift Package Manager, or Maven. npm lockfiles never list
// them, so each one needs a reviewed SPDX license here with a primary source.
// Keys are `<ecosystem>:<name>`; a native dependency missing from this map
// fails the check until someone reviews it.
export const NATIVE_DEPENDENCY_LICENSES = {
  // `versions` lists the releases whose license was read at `source`. A version bump
  // fails the check until someone re-reads the license and adds the new version here.
  'spm:https://github.com/tus/TUSKit': {
    license: 'MIT',
    versions: ['3.7.1'],
    source: 'https://github.com/tus/TUSKit/blob/3.7.1/LICENSE',
  },
  'maven:io.tus.android.client:tus-android-client': {
    license: 'MIT',
    versions: ['0.1.12'],
    source:
      'https://repo1.maven.org/maven2/io/tus/android/client/tus-android-client/0.1.12/tus-android-client-0.1.12.pom',
  },
  'maven:io.tus.java.client:tus-java-client': {
    license: 'MIT',
    versions: ['0.5.1'],
    source: 'https://repo1.maven.org/maven2/io/tus/java/client/tus-java-client/0.5.1/tus-java-client-0.5.1.pom',
  },
  'maven:androidx.work:work-runtime': {
    license: 'Apache-2.0',
    versions: ['2.11.2'],
    source: 'https://dl.google.com/android/maven2/androidx/work/work-runtime/2.11.2/work-runtime-2.11.2.pom',
  },
  'maven:androidx.biometric:biometric': {
    license: 'Apache-2.0',
    versions: ['1.2.0-alpha04'],
    source:
      'https://dl.google.com/android/maven2/androidx/biometric/biometric/1.2.0-alpha04/biometric-1.2.0-alpha04.pom',
  },
};

// Pods that come from npm packages (already checked through the lockfile).
const NPM_BACKED_PODS = new Set(['ExpoModulesCore', 'React-Core']);

function compareNativeDeps(a, b) {
  return `${a.ecosystem}:${a.name}@${a.version}`.localeCompare(`${b.ecosystem}:${b.name}@${b.version}`);
}

function listModuleFiles(moduleDir, subdir, predicate) {
  const dir = join(moduleDir, subdir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(predicate)
    .map((file) => join(dir, file));
}

/**
 * Lists native dependencies declared by local Expo modules:
 * - podspec `dependency 'Name', 'version'` (skipping npm-backed and in-repo pods),
 * - podspec `spm_dependency(s, url: ..., requirement: {...})` Swift packages,
 * - Android `build.gradle` `implementation`/`api` Maven coordinates (test-only
 *   configurations and `project(...)` links are skipped).
 */
export function collectNativeDependencies(mobileRoot) {
  const modulesRoot = join(mobileRoot, 'modules');
  if (!existsSync(modulesRoot)) return [];
  const localPods = new Set();
  const moduleDirs = readdirSync(modulesRoot)
    .map((name) => join(modulesRoot, name))
    .filter((dir) => existsSync(join(dir, 'expo-module.config.json')) || existsSync(join(dir, 'ios')) || existsSync(join(dir, 'android')));

  const podspecs = moduleDirs.flatMap((dir) => listModuleFiles(dir, 'ios', (f) => f.endsWith('.podspec')));
  for (const podspec of podspecs) {
    const match = readFileSync(podspec, 'utf8').match(/\.name\s*=\s*['"]([^'"]+)['"]/);
    if (match) localPods.add(match[1]);
  }

  const deps = [];
  for (const podspec of podspecs) {
    const source = podspec.slice(mobileRoot.length + 1);
    const text = readFileSync(podspec, 'utf8');
    for (const match of text.matchAll(/\.dependency\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/g)) {
      const name = match[1];
      const rootPod = name.split('/')[0];
      if (NPM_BACKED_PODS.has(rootPod) || localPods.has(rootPod)) continue;
      deps.push({ ecosystem: 'cocoapods', name, version: match[2] ?? '', source });
    }
    for (const match of text.matchAll(/spm_dependency\(([\s\S]*?)\)\s*$/gm)) {
      const args = match[1];
      const url = args.match(/url:\s*['"]([^'"]+)['"]/)?.[1];
      if (!url) continue;
      const version = args.match(/(?:minimumVersion|version):\s*['"]([^'"]+)['"]/)?.[1] ?? '';
      deps.push({ ecosystem: 'spm', name: url.replace(/\.git$/, ''), version, source });
    }
  }

  const gradleFiles = moduleDirs.flatMap((dir) =>
    listModuleFiles(dir, 'android', (f) => f === 'build.gradle' || f === 'build.gradle.kts'),
  );
  for (const gradle of gradleFiles) {
    const source = gradle.slice(mobileRoot.length + 1);
    const text = readFileSync(gradle, 'utf8');
    for (const match of text.matchAll(/^\s*(implementation|api)\s*\(?\s*['"]([^'":]+):([^'":]+):([^'"]+)['"]/gm)) {
      deps.push({ ecosystem: 'maven', name: `${match[2]}:${match[3]}`, version: match[4], source });
    }
  }

  return deps.sort(compareNativeDeps);
}

export function checkNativeDependencyLicenses(mobileRoot) {
  const deps = collectNativeDependencies(mobileRoot);
  const violations = [];
  for (const dep of deps) {
    const entry = NATIVE_DEPENDENCY_LICENSES[`${dep.ecosystem}:${dep.name}`];
    if (!entry) {
      violations.push({ name: dep.name, version: dep.version, license: 'unreviewed native dependency', lockKey: dep.source });
    } else if (!isLicenseExpressionAllowed(entry.license)) {
      violations.push({ name: dep.name, version: dep.version, license: entry.license, lockKey: dep.source });
    } else if (!entry.versions.includes(dep.version)) {
      violations.push({
        name: dep.name,
        version: dep.version,
        license: `license reviewed only for ${entry.versions.join(', ')}`,
        lockKey: dep.source,
      });
    }
  }
  return { checkedCount: deps.length, violations };
}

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
  const npm = checkMobileLicenses(mobileRoot);
  const native = checkNativeDependencyLicenses(mobileRoot);
  for (const { name, version, license } of [...npm.violations, ...native.violations]) {
    console.error(`${name}@${version}: ${license} requires review under ADR-0001`);
    process.exitCode = 1;
  }
  if (!process.exitCode) {
    console.log(
      `Checked ${npm.checkedCount + native.checkedCount} mobile dependency licenses (${npm.checkedCount} npm, ${native.checkedCount} native)`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
