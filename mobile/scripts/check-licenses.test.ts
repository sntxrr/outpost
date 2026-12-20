/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  checkMobileLicenses,
  collectFirstPartyPackages,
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
});
