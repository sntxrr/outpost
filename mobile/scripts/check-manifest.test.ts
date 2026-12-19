/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  loadIdentityManifest,
  type IdentityManifest,
} from '../plugins';
import {
  validateAndroidNetworkSecurityXml,
  validateBackupExclusionXml,
  validateIosBackupExclusionSwift,
  validateManifestInvariants,
  validateStandaloneDependencies,
} from './check-manifest';

function cloneManifest(): IdentityManifest {
  return JSON.parse(JSON.stringify(loadIdentityManifest())) as IdentityManifest;
}

describe('check-manifest drift guard', () => {
  it('passes all manifest, config, backup, Android CA, and dependency checks via CLI', () => {
    const scriptPath = path.resolve(__dirname, 'check-manifest.js');
    const output = execFileSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
    });
    expect(output).toContain('mobile manifest check passed');
  });

  it('exits non-zero when OUTPOST_REQUIRE_TEAM_ID=1 is set while iosTeamId is null', () => {
    const scriptPath = path.resolve(__dirname, 'check-manifest.js');
    const result = spawnSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
      env: { ...process.env, OUTPOST_REQUIRE_TEAM_ID: '1' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('iosTeamId');
  });

  it('verifies standalone mobile dependency resolution without web/', () => {
    const mobileRoot = path.resolve(__dirname, '..');
    expect(validateStandaloneDependencies(mobileRoot)).toEqual([]);
  });

  it('rejects a manifest where a target App Group or Keychain group drifts from its variant', () => {
    const drifted = cloneManifest() as unknown as Record<string, unknown>;
    const dev = (drifted.variants as Record<string, Record<string, unknown>>).development;
    const ios = dev?.ios as Record<string, unknown>;
    const targets = ios.targets as Record<string, Record<string, unknown>>;
    targets.authRefreshHelper!.appGroup = 'group.com.wrong.app';
    targets.authRefreshHelper!.keychainAccessGroup = 'custom.wrong.keychain';

    const errors = validateManifestInvariants(drifted as unknown as IdentityManifest);
    expect(errors.some((err: string) => err.includes('appGroup'))).toBe(true);
    expect(errors.some((err: string) => err.includes('keychainAccessGroup'))).toBe(true);
  });

  it('rejects any testOnly helper target enabled in production', () => {
    const drifted = cloneManifest() as unknown as Record<string, unknown>;
    const prod = (drifted.variants as Record<string, Record<string, unknown>>).production;
    const ios = prod?.ios as Record<string, unknown>;
    const targets = ios.targets as Record<string, Record<string, unknown>>;
    targets.authRefreshHelper = {
      name: 'OutpostAuthRefreshHelper',
      bundleIdentifier: 'com.tumbleweedlabs.outpost.auth-refresh-helper',
      appGroup: 'group.com.tumbleweedlabs.outpost',
      keychainAccessGroup: '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
      testOnly: true,
      enabled: true,
    };

    const errors = validateManifestInvariants(drifted as unknown as IdentityManifest);
    expect(errors.some((err: string) => err.includes('testOnly'))).toBe(true);
  });

  it('rejects disallowed OAuth scopes such as admin or dav under outpost-mobile', () => {
    const drifted = cloneManifest() as unknown as Record<string, unknown>;
    (drifted.oauth as Record<string, unknown>).scopes = [
      'workspace:read',
      'workspace:write',
      'offline_access',
      'admin',
    ];

    const errors = validateManifestInvariants(drifted as unknown as IdentityManifest);
    expect(errors.some((err: string) => err.includes('scopes'))).toBe(true);
  });

  it('rejects Android release network_security_config missing user CA trust or enabling cleartext', () => {
    const missingUserCa = [
      '<network-security-config>',
      '  <base-config cleartextTrafficPermitted="false">',
      '    <trust-anchors><certificates src="system" /></trust-anchors>',
      '  </base-config>',
      '</network-security-config>',
    ].join('\n');

    const userCaErrors = validateAndroidNetworkSecurityXml(missingUserCa, 'production');
    expect(userCaErrors.some((err: string) => err.includes('user'))).toBe(true);

    const cleartextLeak = [
      '<network-security-config>',
      '  <base-config cleartextTrafficPermitted="false">',
      '    <trust-anchors>',
      '      <certificates src="system" />',
      '      <certificates src="user" />',
      '    </trust-anchors>',
      '  </base-config>',
      '  <domain-config cleartextTrafficPermitted="true">',
      '    <domain>localhost</domain>',
      '  </domain-config>',
      '</network-security-config>',
    ].join('\n');

    const cleartextErrors = validateAndroidNetworkSecurityXml(cleartextLeak, 'production');
    expect(cleartextErrors.some((err: string) => err.includes('cleartext'))).toBe(true);
  });

  it('rejects Android backup or data extraction configs missing required domain exclusions', () => {
    const incompleteBackup =
      '<full-backup-content><exclude domain="file" path="." /></full-backup-content>';
    const incompleteExtraction =
      '<data-extraction-rules><cloud-backup></cloud-backup></data-extraction-rules>';

    const errors = validateBackupExclusionXml(incompleteBackup, incompleteExtraction);
    expect(errors.some((err: string) => err.includes('database'))).toBe(true);
    expect(errors.some((err: string) => err.includes('device-transfer'))).toBe(true);
  });

  it('rejects iOS backup exclusion Swift helper missing NSURLIsExcludedFromBackupKey or App Group', () => {
    const brokenSwift = 'enum OutpostBackupExclusion { static func noop() {} }';
    const errors = validateIosBackupExclusionSwift(brokenSwift, 'group.com.tumbleweedlabs.outpost');
    expect(errors.some((err: string) => err.includes('isExcludedFromBackupKey'))).toBe(true);
    expect(errors.some((err: string) => err.includes('group.com.tumbleweedlabs.outpost'))).toBe(true);
  });
});
