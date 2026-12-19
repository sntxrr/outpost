import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectFirstPartyPackages, isFirstPartyPackage } from './check-licenses.mjs';

const tempDirs = [];

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-licenses-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'web'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'api-client'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'public-vendor'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('first-party local file: package detection for license checks', () => {
  it('treats private local file: packages as first-party and keeps non-private or registry packages as third-party', () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, 'packages', 'api-client', 'package.json'),
      JSON.stringify({ name: '@outpost/api-client', version: '0.0.0', private: true }),
    );
    writeFileSync(
      join(repo, 'packages', 'public-vendor', 'package.json'),
      JSON.stringify({ name: 'vendored-lib', version: '1.2.3', license: 'MIT' }),
    );
    writeFileSync(
      join(repo, 'web', 'package.json'),
      JSON.stringify({
        name: 'outpost-web',
        private: true,
        dependencies: {
          '@outpost/api-client': 'file:../packages/api-client',
          'vendored-lib': 'file:../packages/public-vendor',
          react: '19.3.1',
        },
      }),
    );

    const firstParty = collectFirstPartyPackages(join(repo, 'web'));
    expect(isFirstPartyPackage({ name: '@outpost/api-client', version: '0.0.0' }, firstParty)).toBe(true);
    expect(isFirstPartyPackage({ name: '@outpost/api-client', version: '1.0.0' }, firstParty)).toBe(false);
    expect(isFirstPartyPackage({ name: 'vendored-lib', version: '1.2.3' }, firstParty)).toBe(false);
    expect(isFirstPartyPackage({ name: 'react', version: '19.3.1' }, firstParty)).toBe(false);
  });
});
