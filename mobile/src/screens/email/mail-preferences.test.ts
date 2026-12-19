import { createMemoryTextFileStore } from '@/auth';
import {
  buildStorageLayout,
  openMobileStorage,
  type StorageRootPaths,
} from '@/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '@/storage/node-sqlite-adapter';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  DEFAULT_MAIL_PREFERENCES,
  MAIL_DISPLAY_PREFERENCES_FILENAME,
  createMailDisplayPreferencesStore,
  flushMailPreferencesWrites,
  getMailPreferences,
  hydrateMailPreferences,
  resetMailPreferences,
  setMailRowDensity,
  setShowMailAvatars,
} from './mail-preferences';

describe('mail-preferences (per-Instance & per-User local display prefs)', () => {
  afterEach(() => {
    resetMailPreferences();
  });

  it('defaults to avatars ON and comfortable row density', () => {
    expect(DEFAULT_MAIL_PREFERENCES).toEqual({
      rowDensity: 'comfortable',
      showAvatars: true,
    });
    expect(getMailPreferences()).toEqual({
      rowDensity: 'comfortable',
      showAvatars: true,
    });
  });

  it('persists rowDensity and showAvatars per Instance and User across cold restarts', async () => {
    const textFiles = createMemoryTextFileStore();
    const roots: StorageRootPaths = {
      persistentBaseDir: '/mem/persistent',
      cacheBaseDir: '/mem/cache',
    };
    const store = createMailDisplayPreferencesStore(
      {
        roots,
        scope: { instanceUrl: 'https://mail.example.com', userId: 'usr_alice' },
      },
      textFiles,
    );

    expect(store.filePath).toContain(MAIL_DISPLAY_PREFERENCES_FILENAME);
    expect(store.filePath).toContain('/outpost-storage/inst_');
    expect(store.filePath).toContain('/user_');

    await hydrateMailPreferences(store);
    setMailRowDensity('compact');
    setShowMailAvatars(false);
    await flushMailPreferencesWrites();

    expect(getMailPreferences()).toEqual({
      rowDensity: 'compact',
      showAvatars: false,
    });

    // Simulate cold restart: wipe in-memory state while local file persists.
    resetMailPreferences();
    expect(getMailPreferences()).toEqual({
      rowDensity: 'comfortable',
      showAvatars: true,
    });

    const reopenedStore = createMailDisplayPreferencesStore(
      {
        roots,
        scope: { instanceUrl: 'https://MAIL.EXAMPLE.COM/', userId: 'usr_alice' },
      },
      textFiles,
    );
    await hydrateMailPreferences(reopenedStore);

    expect(getMailPreferences()).toEqual({
      rowDensity: 'compact',
      showAvatars: false,
    });
  });

  it('isolates local Mail display preferences across Users and Instances', async () => {
    const textFiles = createMemoryTextFileStore();
    const roots: StorageRootPaths = {
      persistentBaseDir: '/mem/persistent',
      cacheBaseDir: '/mem/cache',
    };

    const aliceInstA = createMailDisplayPreferencesStore(
      { roots, scope: { instanceUrl: 'https://a.example.com', userId: 'usr_alice' } },
      textFiles,
    );
    const bobInstA = createMailDisplayPreferencesStore(
      { roots, scope: { instanceUrl: 'https://a.example.com', userId: 'usr_bob' } },
      textFiles,
    );
    const aliceInstB = createMailDisplayPreferencesStore(
      { roots, scope: { instanceUrl: 'https://b.example.com', userId: 'usr_alice' } },
      textFiles,
    );

    await hydrateMailPreferences(aliceInstA);
    setMailRowDensity('compact');
    setShowMailAvatars(false);
    await flushMailPreferencesWrites();

    // Switching to Bob on the same Instance resets to defaults and keeps separate storage.
    await hydrateMailPreferences(bobInstA);
    expect(getMailPreferences()).toEqual({
      rowDensity: 'comfortable',
      showAvatars: true,
    });
    setMailRowDensity('compact');
    await flushMailPreferencesWrites();

    // Switching to Alice on a different Instance also has independent defaults.
    await hydrateMailPreferences(aliceInstB);
    expect(getMailPreferences()).toEqual({
      rowDensity: 'comfortable',
      showAvatars: true,
    });

    // Returning to Alice on Instance A restores her exact saved settings.
    await hydrateMailPreferences(aliceInstA);
    expect(getMailPreferences()).toEqual({
      rowDensity: 'compact',
      showAvatars: false,
    });

    // Returning to Bob on Instance A restores Bob's exact saved settings.
    await hydrateMailPreferences(bobInstA);
    expect(getMailPreferences()).toEqual({
      rowDensity: 'compact',
      showAvatars: true,
    });
  });

  it('preserves local preferences across Clear cache and wipes them completely on sign-out wipeScope', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'outpost-mail-prefs-'));
    try {
      const roots: StorageRootPaths = {
        persistentBaseDir: path.join(tmpDir, 'persistent'),
        cacheBaseDir: path.join(tmpDir, 'cache'),
      };
      const scope = { instanceUrl: 'https://outpost.example.com', userId: 'usr_1' };
      const driver = createNodeSqliteDriver();
      const filesystem = createNodeStorageFilesystem();
      const textFiles = createNodeTextFileStore();

      const storage = await openMobileStorage({ roots, scope, driver, filesystem });
      const store = createMailDisplayPreferencesStore(storage.layout, textFiles);

      await hydrateMailPreferences(store);
      setMailRowDensity('compact');
      setShowMailAvatars(false);
      await flushMailPreferencesWrites();

      // Clear cache must NOT erase local Mail display preferences.
      await storage.clearCache();
      resetMailPreferences();
      await hydrateMailPreferences(store);
      expect(getMailPreferences()).toEqual({
        rowDensity: 'compact',
        showAvatars: false,
      });

      // Sign-out wipeScope + resetMailPreferences MUST delete the file and restore defaults.
      await storage.wipeScope();
      resetMailPreferences();

      const layout = buildStorageLayout(roots, scope);
      const afterWipeStore = createMailDisplayPreferencesStore(layout, textFiles);
      expect(await afterWipeStore.read()).toBeNull();

      await hydrateMailPreferences(afterWipeStore);
      expect(getMailPreferences()).toEqual({
        rowDensity: 'comfortable',
        showAvatars: true,
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('ignores corrupt JSON on disk and never lets a stale async read clobber a newer local toggle', async () => {
    const textFiles = createMemoryTextFileStore();
    const roots: StorageRootPaths = {
      persistentBaseDir: '/mem/persistent',
      cacheBaseDir: '/mem/cache',
    };
    const scope = { instanceUrl: 'https://outpost.example.com', userId: 'usr_corrupt' };
    const store = createMailDisplayPreferencesStore({ roots, scope }, textFiles);

    await textFiles.writeText(store.filePath, '{not valid json');
    await hydrateMailPreferences(store);
    expect(getMailPreferences()).toEqual({
      rowDensity: 'comfortable',
      showAvatars: true,
    });

    // Simulate a slow read resolving after the user already toggled avatars OFF.
    const deferred: { resolve?: (value: string | null) => void } = {};
    const slowTextFiles = {
      readText: jest.fn(
        () =>
          new Promise<string | null>((resolve) => {
            deferred.resolve = resolve;
          }),
      ),
      writeText: jest.fn(async () => undefined),
      deleteFile: jest.fn(async () => undefined),
    };
    const slowStore = createMailDisplayPreferencesStore(
      { roots, scope: { instanceUrl: 'https://outpost.example.com', userId: 'usr_race' } },
      slowTextFiles,
    );

    const hydratePromise = hydrateMailPreferences(slowStore);
    setShowMailAvatars(false);
    setMailRowDensity('compact');
    deferred.resolve?.(JSON.stringify({ rowDensity: 'comfortable', showAvatars: true }));
    await hydratePromise;
    await flushMailPreferencesWrites();

    expect(getMailPreferences()).toEqual({
      rowDensity: 'compact',
      showAvatars: false,
    });
  });
});
