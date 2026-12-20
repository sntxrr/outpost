/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  NATIVE_DEPENDENCY_LICENSES,
  checkMobileLicenses,
  checkNativeDependencyLicenses,
  collectFirstPartyPackages,
  collectNativeDependencies,
  isFirstPartyPackage,
  isLicenseExpressionAllowed,
} from './check-licenses.mjs';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'outpost-mobile-licenses-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'mobile'), { recursive: true });
  mkdirSync(path.join(dir, 'packages', 'api-client'), { recursive: true });
  mkdirSync(path.join(dir, 'packages', 'public-vendor'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('mobile/scripts/check-licenses.mjs', () => {
  it('treats private local file: packages as first-party and keeps non-private or registry packages as third-party', () => {
    const repo = makeTempRepo();
    writeFileSync(
      path.join(repo, 'packages', 'api-client', 'package.json'),
      JSON.stringify({ name: '@outpost/api-client', version: '0.0.0', private: true }),
    );
    writeFileSync(
      path.join(repo, 'packages', 'public-vendor', 'package.json'),
      JSON.stringify({ name: 'vendored-lib', version: '1.2.3', license: 'MIT' }),
    );
    writeFileSync(
      path.join(repo, 'mobile', 'package.json'),
      JSON.stringify({
        name: 'outpost-mobile',
        private: true,
        dependencies: {
          '@outpost/api-client': 'file:../packages/api-client',
          'vendored-lib': 'file:../packages/public-vendor',
          react: '19.3.0',
        },
      }),
    );

    const firstParty = collectFirstPartyPackages(path.join(repo, 'mobile'));
    expect(isFirstPartyPackage({ name: '@outpost/api-client', version: '0.0.0' }, firstParty)).toBe(
      true,
    );
    expect(isFirstPartyPackage({ name: '@outpost/api-client', version: '1.0.0' }, firstParty)).toBe(
      false,
    );
    expect(isFirstPartyPackage({ name: 'vendored-lib', version: '1.2.3' }, firstParty)).toBe(false);
    expect(isFirstPartyPackage({ name: 'react', version: '19.3.0' }, firstParty)).toBe(false);
  });

  it('evaluates single and compound SPDX license expressions strictly under ADR-0001', () => {
    expect(isLicenseExpressionAllowed('MIT')).toBe(true);
    expect(isLicenseExpressionAllowed('Apache-2.0')).toBe(true);
    expect(isLicenseExpressionAllowed('MIT AND OFL-1.1')).toBe(true);
    expect(isLicenseExpressionAllowed('(BSD-3-Clause OR GPL-2.0)')).toBe(true);
    expect(isLicenseExpressionAllowed('(MIT OR Apache-2.0)')).toBe(true);
    expect(isLicenseExpressionAllowed('(MIT OR CC0-1.0)')).toBe(true);

    expect(isLicenseExpressionAllowed('GPL-3.0')).toBe(false);
    expect(isLicenseExpressionAllowed('AGPL-3.0-only')).toBe(false);
    expect(isLicenseExpressionAllowed('LGPL-2.1')).toBe(false);
    expect(isLicenseExpressionAllowed('MIT AND GPL-3.0')).toBe(false);
    expect(isLicenseExpressionAllowed('MPL-2.0')).toBe(false);
    expect(isLicenseExpressionAllowed('UNLICENSED')).toBe(false);
    expect(isLicenseExpressionAllowed('')).toBe(false);
    expect(isLicenseExpressionAllowed('(MIT OR')).toBe(false);
  });

  it('rejects disallowed licenses, missing licenses, and direct dependencies using build-tool-only exceptions', () => {
    const repo = makeTempRepo();
    writeFileSync(
      path.join(repo, 'packages', 'api-client', 'package.json'),
      JSON.stringify({ name: '@outpost/api-client', version: '0.0.0', private: true }),
    );
    writeFileSync(
      path.join(repo, 'mobile', 'package.json'),
      JSON.stringify({
        name: 'outpost-mobile',
        private: true,
        dependencies: {
          '@outpost/api-client': 'file:../packages/api-client',
          'good-lib': '1.0.0',
          lightningcss: '1.33.0',
          'bad-gpl-lib': '2.0.0',
          'mystery-lib': '0.1.0',
        },
        devDependencies: {
          'dev-only-gpl': '1.0.0',
        },
      }),
    );
    writeFileSync(
      path.join(repo, 'mobile', 'package-lock.json'),
      JSON.stringify({
        name: 'outpost-mobile',
        lockfileVersion: 3,
        packages: {
          '': {
            name: 'outpost-mobile',
            dependencies: {
              '@outpost/api-client': 'file:../packages/api-client',
              'good-lib': '1.0.0',
              lightningcss: '1.33.0',
              'bad-gpl-lib': '2.0.0',
              'mystery-lib': '0.1.0',
            },
          },
          '../packages/api-client': {
            name: '@outpost/api-client',
            version: '0.0.0',
          },
          'node_modules/@outpost/api-client': {
            resolved: '../packages/api-client',
            link: true,
          },
          'node_modules/good-lib': {
            version: '1.0.0',
            license: 'MIT',
          },
          'node_modules/caniuse-lite': {
            version: '1.0.30001835',
            license: 'CC-BY-4.0',
          },
          'node_modules/lightningcss': {
            version: '1.33.0',
            license: 'MPL-2.0',
          },
          'node_modules/bad-gpl-lib': {
            version: '2.0.0',
            license: 'GPL-3.0-only',
          },
          'node_modules/mystery-lib': {
            version: '0.1.0',
          },
          'node_modules/dev-optional-gpl': {
            version: '1.0.0',
            devOptional: true,
            license: 'GPL-3.0-only',
          },
          'node_modules/dev-only-gpl': {
            version: '1.0.0',
            dev: true,
            license: 'GPL-3.0-only',
          },
        },
      }),
    );

    const result = checkMobileLicenses(path.join(repo, 'mobile'));
    expect(result.checkedCount).toBe(6);
    expect(result.violations.map((v) => `${v.name}@${v.version}`)).toEqual([
      'bad-gpl-lib@2.0.0',
      'dev-optional-gpl@1.0.0',
      'lightningcss@1.33.0',
      'mystery-lib@0.1.0',
    ]);
  });

  it('passes against the real mobile/ lockfile via CLI without requiring node_modules', () => {
    const scriptPath = path.resolve(__dirname, 'check-licenses.mjs');
    const output = execFileSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
    });
    expect(output).toMatch(/Checked \d+ mobile dependency licenses/);

    const repo = makeTempRepo();
    writeFileSync(
      path.join(repo, 'mobile', 'package.json'),
      JSON.stringify({
        name: 'outpost-mobile',
        private: true,
        dependencies: { 'bad-copyleft': '1.0.0' },
      }),
    );
    writeFileSync(
      path.join(repo, 'mobile', 'package-lock.json'),
      JSON.stringify({
        name: 'outpost-mobile',
        lockfileVersion: 3,
        packages: {
          '': { name: 'outpost-mobile', dependencies: { 'bad-copyleft': '1.0.0' } },
          'node_modules/bad-copyleft': { version: '1.0.0', license: 'AGPL-3.0' },
        },
      }),
    );

    const failed = spawnSync(process.execPath, [scriptPath, path.join(repo, 'mobile')], {
      encoding: 'utf8',
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('bad-copyleft@1.0.0: AGPL-3.0 requires review under ADR-0001');
  });

  it('collects native pods, Swift packages, and Gradle artifacts declared by local Expo modules, ignoring repo-internal and test-only entries', () => {
    const repo = makeTempRepo();
    const iosDir = path.join(repo, 'mobile', 'modules', 'outpost-tus', 'ios');
    const androidDir = path.join(repo, 'mobile', 'modules', 'outpost-tus', 'android');
    mkdirSync(iosDir, { recursive: true });
    mkdirSync(androidDir, { recursive: true });
    const authStoreIos = path.join(repo, 'mobile', 'modules', 'outpost-auth-store', 'ios');
    mkdirSync(authStoreIos, { recursive: true });
    writeFileSync(
      path.join(authStoreIos, 'OutpostAuthStore.podspec'),
      "Pod::Spec.new do |s|\n  s.name = 'OutpostAuthStore'\nend\n",
    );
    writeFileSync(
      path.join(iosDir, 'OutpostTus.podspec'),
      [
        "Pod::Spec.new do |s|",
        "  s.dependency 'ExpoModulesCore'",
        "  s.dependency 'OutpostAuthStore/Core'",
        "  s.dependency 'SomePod', '1.2.3'",
        "  spm_dependency(s, url: 'https://github.com/tus/TUSKit.git', requirement: { kind: 'exactVersion', version: '3.7.1' }, products: ['TUSKit'])",
        'end',
      ].join('\n'),
    );
    writeFileSync(
      path.join(androidDir, 'build.gradle'),
      [
        'dependencies {',
        "  implementation project(':outpost-auth-store')",
        "  implementation 'io.tus.android.client:tus-android-client:0.1.12'",
        '  api "androidx.work:work-runtime:2.10.0"',
        "  testImplementation 'junit:junit:4.13.2'",
        "  androidTestImplementation 'androidx.test:runner:1.6.2'",
        '}',
      ].join('\n'),
    );

    const deps = collectNativeDependencies(path.join(repo, 'mobile'));
    expect(deps.map((d) => `${d.ecosystem}:${d.name}@${d.version}`)).toEqual([
      'cocoapods:SomePod@1.2.3',
      'maven:androidx.work:work-runtime@2.10.0',
      'maven:io.tus.android.client:tus-android-client@0.1.12',
      'spm:https://github.com/tus/TUSKit@3.7.1',
    ]);

    const result = checkNativeDependencyLicenses(path.join(repo, 'mobile'));
    expect(result.checkedCount).toBe(4);
    // SomePod has no reviewed license entry, so it fails closed; work-runtime 2.10.0 is
    // a version nobody read the license for.
    expect(result.violations).toEqual([
      expect.objectContaining({ name: 'SomePod', version: '1.2.3', license: 'unreviewed native dependency' }),
      expect.objectContaining({
        name: 'androidx.work:work-runtime',
        version: '2.10.0',
        license: 'license reviewed only for 2.11.2',
      }),
    ]);
  });

  it('requires every reviewed native license entry to be allowed and to cite a primary source', () => {
    for (const [key, entry] of Object.entries(NATIVE_DEPENDENCY_LICENSES)) {
      expect(isLicenseExpressionAllowed(entry.license)).toBe(true);
      expect(entry.source).toMatch(/^https:\/\//);
      expect(entry.versions.length).toBeGreaterThan(0);
      expect(key).toMatch(/^(cocoapods|spm|maven):/);
    }
    expect(NATIVE_DEPENDENCY_LICENSES['spm:https://github.com/tus/TUSKit']?.license).toBe('MIT');
    expect(
      NATIVE_DEPENDENCY_LICENSES['maven:io.tus.android.client:tus-android-client']?.license,
    ).toBe('MIT');
  });

  it('audits the real outpost-tus native dependencies (TUSKit, tus-android-client) through the CLI', () => {
    const scriptPath = path.resolve(__dirname, 'check-licenses.mjs');
    const output = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' });
    expect(output).toMatch(/Checked \d+ mobile dependency licenses \(\d+ npm, \d+ native\)/);

    const native = collectNativeDependencies(path.resolve(__dirname, '..')).map((d) => d.name);
    expect(native).toEqual(
      expect.arrayContaining([
        'https://github.com/tus/TUSKit',
        'io.tus.android.client:tus-android-client',
        'io.tus.java.client:tus-java-client',
      ]),
    );
  });
});
