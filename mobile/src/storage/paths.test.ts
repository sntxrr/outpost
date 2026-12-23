import { createHash } from 'node:crypto';

import {
  SHARED_METADATA_NAMESPACE,
  SHARED_TRANSFER_STAGING_NAMESPACE,
  buildStorageLayout,
  isAndroidNoBackupPath,
  normalizeInstanceOrigin,
  resolveAndroidNoBackupBaseDir,
  resolveStorageNamespaceRoots,
  scopeDirectoryKey,
  type StorageRootPaths,
} from './paths';

const TEST_ROOTS: StorageRootPaths = {
  persistentBaseDir: '/var/mobile/Containers/Data/Application/DOCUMENTS',
  cacheBaseDir: '/var/mobile/Containers/Data/Application/CACHES',
  handoffBaseDir: '/var/mobile/Containers/Shared/AppGroup/group.com.tumbleweedlabs.outpost',
};

describe('mobile storage scoped path layout (ADR-0036)', () => {
  it('normalizes equivalent HTTPS Instance URLs to the same canonical origin', () => {
    expect(normalizeInstanceOrigin('https://Outpost.Example.COM/')).toBe(
      'https://outpost.example.com',
    );
    expect(normalizeInstanceOrigin('  https://outpost.example.com:443/app/mail  ')).toBe(
      'https://outpost.example.com',
    );
    expect(normalizeInstanceOrigin('https://outpost.example.com:8443/')).toBe(
      'https://outpost.example.com:8443',
    );
  });

  it('rejects empty or invalid Instance URLs', () => {
    expect(() => normalizeInstanceOrigin('')).toThrow(/instanceUrl/i);
    expect(() => normalizeInstanceOrigin('not-a-url')).toThrow(/instanceUrl/i);
    expect(() => normalizeInstanceOrigin('file:///tmp/outpost')).toThrow(/https/i);
  });

  it('produces deterministic, isolated backup-excluded paths per Instance and User', () => {
    const layoutA1 = buildStorageLayout(TEST_ROOTS, {
      instanceUrl: 'https://Home.Example.Test/',
      userId: 'usr_alice',
    });
    const layoutA1Normalized = buildStorageLayout(TEST_ROOTS, {
      instanceUrl: 'https://home.example.test',
      userId: 'usr_alice',
    });
    const layoutA2 = buildStorageLayout(TEST_ROOTS, {
      instanceUrl: 'https://home.example.test',
      userId: 'usr_bob',
    });
    const layoutB1 = buildStorageLayout(TEST_ROOTS, {
      instanceUrl: 'https://work.example.test',
      userId: 'usr_alice',
    });

    expect(layoutA1).toEqual(layoutA1Normalized);
    expect(layoutA1.backupExcluded).toBe(true);

    // Distinct Users on the same Instance get distinct directories.
    expect(layoutA1.persistentScopeDir).not.toBe(layoutA2.persistentScopeDir);
    expect(layoutA1.cacheDbPath).not.toBe(layoutA2.cacheDbPath);
    expect(layoutA1.durableDbPath).not.toBe(layoutA2.durableDbPath);
    expect(layoutA1.automaticCacheDir).not.toBe(layoutA2.automaticCacheDir);
    expect(layoutA1.handoffDir).not.toBe(layoutA2.handoffDir);

    // Same User ID on different Instances gets distinct directories.
    expect(layoutA1.persistentScopeDir).not.toBe(layoutB1.persistentScopeDir);
    expect(layoutA1.durableDbPath).not.toBe(layoutB1.durableDbPath);

    // Durable DB and durable file tier live under persistentBaseDir (never OS-purgeable cacheBaseDir).
    expect(layoutA1.durableDbPath.startsWith(TEST_ROOTS.persistentBaseDir)).toBe(true);
    expect(layoutA1.cacheDbPath.startsWith(TEST_ROOTS.persistentBaseDir)).toBe(true);
    expect(layoutA1.durableFilesDir.startsWith(TEST_ROOTS.persistentBaseDir)).toBe(true);
    expect(layoutA1.availableOfflineDir.startsWith(layoutA1.durableFilesDir)).toBe(true);
    expect(layoutA1.pendingUploadsDir.startsWith(layoutA1.durableFilesDir)).toBe(true);

    // Automatic file cache tier lives under cacheBaseDir (OS-clearable, separate from durable tier).
    expect(layoutA1.automaticCacheDir.startsWith(TEST_ROOTS.cacheBaseDir)).toBe(true);
    expect(layoutA1.automaticCacheDir.startsWith(TEST_ROOTS.persistentBaseDir)).toBe(false);

    // Handoff folder lives under handoffBaseDir when provided.
    expect(layoutA1.handoffDir.startsWith(TEST_ROOTS.handoffBaseDir!)).toBe(true);
  });

  it('prevents path traversal or unsafe filesystem characters in scoped keys and matches SHA-256', () => {
    const raw = '../etc/passwd:evil/\\name🚀';
    const key = scopeDirectoryKey('user', raw);
    const expectedHex = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32);
    expect(key).toBe(`user_${expectedHex}`);
    expect(key).not.toContain('..');
    expect(key).not.toContain('/');
    expect(key).not.toContain('\\');
  });

  it('normalizes trailing slashes and file:// prefixes cleanly', () => {
    const layout = buildStorageLayout(
      {
        persistentBaseDir: 'file:///var/mobile/Documents/',
        cacheBaseDir: 'file:///var/mobile/Caches///',
      },
      {
        instanceUrl: 'https://outpost.example.test',
        userId: 'usr_1',
      },
    );
    expect(layout.durableDbPath.startsWith('file:///var/mobile/Documents/')).toBe(true);
    expect(layout.durableDbPath.slice('file://'.length)).not.toContain('//');
    expect(layout.automaticCacheDir.startsWith('file:///var/mobile/Caches/')).toBe(true);
    expect(layout.automaticCacheDir.slice('file://'.length)).not.toContain('//');
    expect(layout.handoffDir.startsWith(layout.persistentScopeDir)).toBe(true);
  });

  it('resolves shared transfer staging, shared metadata, and Android no_backup hand-off roots (ADR-0036)', () => {
    const namespaces = resolveStorageNamespaceRoots(TEST_ROOTS);
    expect(namespaces.handoffNamespaceDir).toBe(
      `${TEST_ROOTS.handoffBaseDir}/outpost-handoff`,
    );
    expect(namespaces.sharedTransferStagingDir).toBe(
      `${TEST_ROOTS.handoffBaseDir}/${SHARED_TRANSFER_STAGING_NAMESPACE}`,
    );
    expect(namespaces.sharedMetadataDir).toBe(
      `${TEST_ROOTS.handoffBaseDir}/${SHARED_METADATA_NAMESPACE}`,
    );

    expect(
      resolveAndroidNoBackupBaseDir('file:///data/user/0/com.tumbleweedlabs.outpost/files/'),
    ).toBe('file:///data/user/0/com.tumbleweedlabs.outpost/no_backup');
    expect(
      resolveAndroidNoBackupBaseDir('/data/user/0/com.tumbleweedlabs.outpost/files'),
    ).toBe('/data/user/0/com.tumbleweedlabs.outpost/no_backup');
  });

  it('detects Android no_backup paths accurately without false positives on files/cache subfolders or traversals', () => {
    expect(
      isAndroidNoBackupPath('file:///data/user/0/com.tumbleweedlabs.outpost/no_backup'),
    ).toBe(true);
    expect(
      isAndroidNoBackupPath('file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-intake/a.ics'),
    ).toBe(true);
    expect(
      isAndroidNoBackupPath('/data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-handoff/captures/c1.json'),
    ).toBe(true);
    expect(
      isAndroidNoBackupPath('file:///data/app/no_backup/outpost-intake/my%20file.vcf'),
    ).toBe(true);

    // Must NOT match filesDir / cacheDir paths, substring collisions, non-file schemes, or escapes.
    expect(
      isAndroidNoBackupPath('file:///data/user/0/com.tumbleweedlabs.outpost/files/outpost-storage/x'),
    ).toBe(false);
    expect(
      isAndroidNoBackupPath(
        'file:///data/user/0/com.tumbleweedlabs.outpost/files/outpost-storage/inst_1/user_1/durable-files/available-offline/no_backup/report.pdf',
      ),
    ).toBe(false);
    expect(
      isAndroidNoBackupPath('file:///data/user/0/com.tumbleweedlabs.outpost/no_backup_other/a.txt'),
    ).toBe(false);
    expect(
      isAndroidNoBackupPath('file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/../files/cache.db'),
    ).toBe(false);
    expect(isAndroidNoBackupPath('content://com.android.providers.downloads/no_backup/1')).toBe(false);
    expect(isAndroidNoBackupPath('')).toBe(false);

    // Explicit noBackupBaseDir confines matching strictly to that base directory.
    const explicitBase = 'file:///data/user/10/com.tumbleweedlabs.outpost/no_backup';
    expect(
      isAndroidNoBackupPath(`${explicitBase}/outpost-transfers/a.part`, explicitBase),
    ).toBe(true);
    expect(
      isAndroidNoBackupPath(
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-transfers/a.part',
        explicitBase,
      ),
    ).toBe(false);

    // Android /data/data/<pkg> and /data/user/0/<pkg> aliases match each other identically.
    expect(
      isAndroidNoBackupPath(
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-intake/a.ics',
        'file:///data/data/com.tumbleweedlabs.outpost/no_backup',
      ),
    ).toBe(true);
    expect(
      isAndroidNoBackupPath(
        '/data/data/com.tumbleweedlabs.outpost/no_backup/outpost-handoff/c.json',
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup',
      ),
    ).toBe(true);
  });
});
