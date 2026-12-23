import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from './node-sqlite-adapter';
import {
  createExpoBinaryFileStore,
  createExpoSqliteDriver,
  createExpoStorageFilesystem,
  createExpoTextFileStore,
  getDefaultExpoStorageRoots,
  type ExpoSqliteModuleLike,
} from './expo-sqlite-adapter';
import * as authStoreModule from '../../modules/outpost-auth-store/src';

describe('Node SQLite adapter (node:sqlite)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-sqlite-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('executes parameterized CRUD, serializes transactions, rolls back on throw, and deletes sidecars', async () => {
    const driver = createNodeSqliteDriver();
    const dbPath = path.join(tempDir, 'nested', 'dir', 'test.db');
    const db = await driver.open(dbPath);

    try {
      await db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          blob_data BLOB
        );
      `);

      const bytes = new Uint8Array([1, 2, 3, 4]);
      const inserted = await db.run('INSERT INTO items (name, blob_data) VALUES (?, ?)', [
        'alpha',
        bytes,
      ]);
      expect(inserted.changes).toBe(1);
      expect(Number(inserted.lastInsertRowid)).toBe(1);

      const first = await db.getFirst<{ id: number; name: string; blob_data: Uint8Array }>(
        'SELECT id, name, blob_data FROM items WHERE name = ?',
        ['alpha'],
      );
      expect(first?.name).toBe('alpha');
      expect(Array.from(first?.blob_data ?? [])).toEqual([1, 2, 3, 4]);
      expect(Object.getPrototypeOf(first)).toBe(Object.prototype);

      const missing = await db.getFirst('SELECT * FROM items WHERE name = ?', ['nope']);
      expect(missing).toBeNull();

      // Transaction commit
      const txResult = await db.transaction(async (tx) => {
        await tx.run('INSERT INTO items (name) VALUES (?)', ['beta']);
        return tx.getAll<{ name: string }>('SELECT name FROM items ORDER BY id ASC');
      });
      expect(txResult.map((r) => r.name)).toEqual(['alpha', 'beta']);

      // Transaction rollback on error
      await expect(
        db.transaction(async (tx) => {
          await tx.run('INSERT INTO items (name) VALUES (?)', ['gamma']);
          throw new Error('simulated failure');
        }),
      ).rejects.toThrow('simulated failure');

      const rowsAfterRollback = await db.getAll<{ name: string }>(
        'SELECT name FROM items ORDER BY id ASC',
      );
      expect(rowsAfterRollback.map((r) => r.name)).toEqual(['alpha', 'beta']);

      // Concurrent transactions serialize cleanly without nested-transaction errors.
      await Promise.all([
        db.transaction(async (tx) => {
          await Promise.resolve();
          await tx.run('INSERT INTO items (name) VALUES (?)', ['tx1']);
        }),
        db.transaction(async (tx) => {
          await Promise.resolve();
          await tx.run('INSERT INTO items (name) VALUES (?)', ['tx2']);
        }),
      ]);

      const allNames = (
        await db.getAll<{ name: string }>('SELECT name FROM items ORDER BY id ASC')
      ).map((r) => r.name);
      expect(allNames).toEqual(['alpha', 'beta', 'tx1', 'tx2']);

      const size = await driver.fileSizeBytes(dbPath);
      expect(size).toBeGreaterThan(0);
    } finally {
      await db.close();
      await db.close(); // idempotent
    }

    await driver.deleteFile(dbPath);
    await expect(stat(dbPath)).rejects.toThrow();
    await expect(stat(`${dbPath}-wal`)).rejects.toThrow();
    await expect(stat(`${dbPath}-shm`)).rejects.toThrow();
    expect(await driver.fileSizeBytes(dbPath)).toBe(0);
  });

  it('calculates recursive directory sizes and clears contents cleanly via Node filesystem adapter', async () => {
    const fsAdapter = createNodeStorageFilesystem();
    const dir = path.join(tempDir, 'tier');
    const nested = path.join(dir, 'sub');
    await fsAdapter.ensureDir(nested);
    await writeFile(path.join(dir, 'a.bin'), Buffer.alloc(128, 7));
    await writeFile(path.join(nested, 'b.bin'), Buffer.alloc(256, 9));

    expect(await fsAdapter.exists(dir)).toBe(true);
    expect(await fsAdapter.sizeBytes(dir)).toBe(384);

    await fsAdapter.clearDirContents(dir);
    expect(await fsAdapter.exists(dir)).toBe(true);
    expect(await fsAdapter.sizeBytes(dir)).toBe(0);

    await fsAdapter.remove(dir);
    expect(await fsAdapter.exists(dir)).toBe(false);
    expect(await fsAdapter.sizeBytes(dir)).toBe(0);
  });
});

describe('Expo SQLite adapter contract', () => {
  it('opens a dedicated connection, runs BEGIN IMMEDIATE transactions on that same PRAGMA-configured handle, and refuses to unlink sidecars if delete fails', async () => {
    const openCalls: { name: string; options?: Record<string, unknown>; dir?: string }[] = [];
    const deleteCalls: { name: string; dir?: string }[] = [];
    const ensuredDirs: string[] = [];
    const removedPaths: string[] = [];
    const execOrder: string[] = [];
    let closedCount = 0;

    const fakeExpoDb = {
      execAsync: jest.fn(async (sql: string) => {
        execOrder.push(sql);
      }),
      runAsync: jest.fn(async () => ({ changes: 1, lastInsertRowId: 42 })),
      getFirstAsync: jest.fn(async () => ({ id: 42 })),
      getAllAsync: jest.fn(async () => [{ id: 42 }]),
      // Real expo-sqlite's withExclusiveTransactionAsync opens a fresh connection
      // without PRAGMA synchronous=FULL / foreign_keys / busy_timeout, so our
      // adapter MUST NOT call it.
      withExclusiveTransactionAsync: jest.fn(async () => {
        throw new Error('withExclusiveTransactionAsync must not be used');
      }),
      closeAsync: jest.fn(async () => {
        closedCount += 1;
      }),
    };

    const fakeModule: ExpoSqliteModuleLike = {
      openDatabaseAsync: jest.fn(
        async (name: string, options?: Record<string, unknown>, dir?: string) => {
          openCalls.push({ name, options, dir });
          return fakeExpoDb as never;
        },
      ),
      deleteDatabaseAsync: jest.fn(async (name: string, dir?: string) => {
        deleteCalls.push({ name, dir });
      }),
    };

    const driver = createExpoSqliteDriver({
      sqliteModule: fakeModule,
      filesystem: {
        ensureDir: async (d) => {
          ensuredDirs.push(d);
        },
        exists: async () => false,
        remove: async (p) => {
          removedPaths.push(p);
        },
        removeIfEmptyDir: async () => undefined,
        clearDirContents: async () => undefined,
        sizeBytes: async (p) => (p.endsWith('cache.db') ? 4096 : p.endsWith('-wal') ? 1024 : 0),
      },
    });

    const dbPath = 'file:///var/mobile/Documents/outpost-storage/inst_1/user_1/db/cache.db';
    const db = await driver.open(dbPath);
    expect(ensuredDirs).toEqual([
      'file:///var/mobile/Documents/outpost-storage/inst_1/user_1/db',
    ]);
    expect(openCalls).toEqual([
      {
        name: 'cache.db',
        options: { useNewConnection: true },
        dir: '/var/mobile/Documents/outpost-storage/inst_1/user_1/db',
      },
    ]);

    const runRes = await db.run('INSERT INTO t VALUES (?)', ['x']);
    expect(runRes).toEqual({ changes: 1, lastInsertRowid: 42 });

    // Commit runs BEGIN IMMEDIATE ... COMMIT on the main PRAGMA-configured handle.
    const txValue = await db.transaction(async (tx) => {
      const row = await tx.getFirst<{ id: number }>('SELECT id FROM t');
      return row?.id ?? 0;
    });
    expect(txValue).toBe(42);
    expect(fakeExpoDb.withExclusiveTransactionAsync).not.toHaveBeenCalled();

    // Error inside transaction executes ROLLBACK on the same handle.
    await expect(
      db.transaction(async () => {
        throw new Error('tx abort');
      }),
    ).rejects.toThrow('tx abort');

    expect(execOrder).toEqual([
      'PRAGMA busy_timeout = 5000',
      'BEGIN IMMEDIATE',
      'COMMIT',
      'BEGIN IMMEDIATE',
      'ROLLBACK',
    ]);

    await db.close();
    await db.close();
    expect(closedCount).toBe(1);

    expect(await driver.fileSizeBytes(dbPath)).toBe(5120);
    await driver.deleteFile(dbPath);
    expect(deleteCalls).toEqual([
      {
        name: 'cache.db',
        dir: '/var/mobile/Documents/outpost-storage/inst_1/user_1/db',
      },
    ]);
    expect(removedPaths).toEqual([`${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]);

    // If deleteDatabaseAsync fails because the DB is still open, propagate the
    // error and do NOT delete -wal/-shm sidecars out from under a live handle.
    removedPaths.length = 0;
    (fakeModule.deleteDatabaseAsync as jest.Mock).mockRejectedValueOnce(
      new Error('Cannot delete database while it is open'),
    );
    await expect(driver.deleteFile(dbPath)).rejects.toThrow(/while it is open/);
    expect(removedPaths).toEqual([]);

    // Missing database error IS ignored cleanly so stale sidecars can still be cleaned up.
    (fakeModule.deleteDatabaseAsync as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('Database file not found'), { code: 'ENOENT' }),
    );
    await expect(driver.deleteFile(dbPath)).resolves.toBeUndefined();
    expect(removedPaths).toEqual([`${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]);
  });

  it('resolves backup-excluded App Group staging on iOS and no_backup hand-off/staging roots on Android', async () => {
    const iosRoots = await getDefaultExpoStorageRoots({
      appGroup: 'group.com.tumbleweedlabs.outpost',
      platform: 'ios',
      pathsProvider: {
        document: { uri: 'file:///var/mobile/Containers/Data/Application/UUID/Documents/' },
        cache: { uri: 'file:///var/mobile/Containers/Data/Application/UUID/Library/Caches/' },
        appleSharedContainers: {
          'group.com.tumbleweedlabs.outpost': {
            uri: 'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/',
          },
        },
      },
    });
    expect(iosRoots).toEqual({
      persistentBaseDir: 'file:///var/mobile/Containers/Data/Application/UUID/Documents/',
      cacheBaseDir: 'file:///var/mobile/Containers/Data/Application/UUID/Library/Caches/',
      handoffBaseDir: 'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/',
      sharedTransferStagingDir:
        'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/outpost-transfers',
      sharedMetadataDir:
        'file:///var/mobile/Containers/Shared/AppGroup/GROUP-UUID/outpost-shared-meta',
      intakeDir: 'file:///var/mobile/Containers/Data/Application/UUID/Documents/outpost-intake',
    });

    const androidRoots = await getDefaultExpoStorageRoots({
      platform: 'android',
      pathsProvider: {
        document: { uri: 'file:///data/user/0/com.tumbleweedlabs.outpost/files/' },
        cache: { uri: 'file:///data/user/0/com.tumbleweedlabs.outpost/cache/' },
      },
    });
    expect(androidRoots).toEqual({
      persistentBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/files/',
      cacheBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/cache/',
      handoffBaseDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup',
      sharedTransferStagingDir:
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-transfers',
      sharedMetadataDir:
        'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-shared-meta',
      intakeDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-intake',
    });
    expect(androidRoots.handoffBaseDir).not.toContain('cache');
  });

  it('delegates Android no_backup directory creation to the native auth-store helper', async () => {
    const spy = jest
      .spyOn(authStoreModule, 'ensureAndroidNoBackupDirectory')
      .mockResolvedValueOnce(true);

    try {
      const fsAdapter = createExpoStorageFilesystem();
      await fsAdapter.ensureDir(
        'file:///data/user/0/com.tumbleweedlabs.outpost.dev/no_backup/outpost-transfers',
      );
      expect(spy).toHaveBeenCalledWith(
        'file:///data/user/0/com.tumbleweedlabs.outpost.dev/no_backup/outpost-transfers',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('routes every Android no_backup filesystem, text, and binary operation through native helpers without touching expo-file-system', async () => {
    const base = 'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup';
    const intakeDir = `${base}/outpost-intake`;
    const metaFile = `${intakeDir}/intake_1.intake.json`;
    const blobSrc = `${base}/outpost-handoff/files/cap_1/photo.bin`;
    const blobDest = `${base}/outpost-handoff/files/cap_2/photo.bin`;

    const spies = [
      jest.spyOn(authStoreModule, 'ensureAndroidNoBackupDirectory').mockResolvedValue(true),
      jest
        .spyOn(authStoreModule, 'androidNoBackupExists')
        .mockResolvedValueOnce({ handled: true, value: true })
        .mockResolvedValueOnce({ handled: true, value: false }),
      jest.spyOn(authStoreModule, 'removeAndroidNoBackupPath').mockResolvedValue(true),
      jest.spyOn(authStoreModule, 'removeAndroidNoBackupIfEmptyDir').mockResolvedValue(true),
      jest.spyOn(authStoreModule, 'clearAndroidNoBackupDirContents').mockResolvedValue(true),
      jest
        .spyOn(authStoreModule, 'getAndroidNoBackupSizeBytes')
        .mockResolvedValue({ handled: true, value: 512 }),
      jest
        .spyOn(authStoreModule, 'listAndroidNoBackupFiles')
        .mockResolvedValue({ handled: true, value: ['intake_1.intake.json'] }),
      jest.spyOn(authStoreModule, 'copyAndroidNoBackupFile').mockResolvedValue(true),
      jest.spyOn(authStoreModule, 'moveAndroidNoBackupFile').mockResolvedValue(true),
      jest
        .spyOn(authStoreModule, 'readAndroidNoBackupText')
        .mockResolvedValue({ handled: true, value: '{"id":"intake_1"}' }),
      jest.spyOn(authStoreModule, 'writeAndroidNoBackupText').mockResolvedValue(true),
      jest
        .spyOn(authStoreModule, 'readAndroidNoBackupBytes')
        .mockResolvedValue({ handled: true, value: new Uint8Array([7, 8, 9]) }),
      jest.spyOn(authStoreModule, 'writeAndroidNoBackupBytes').mockResolvedValue(true),
    ];

    try {
      const fsAdapter = createExpoStorageFilesystem();
      const textStore = createExpoTextFileStore();
      const binaryStore = createExpoBinaryFileStore();

      await fsAdapter.ensureDir(intakeDir);
      expect(await fsAdapter.exists(metaFile)).toBe(true);
      expect(await fsAdapter.sizeBytes(intakeDir)).toBe(512);
      expect(await fsAdapter.listFiles?.(intakeDir)).toEqual(['intake_1.intake.json']);
      await fsAdapter.copyFile?.(blobSrc, blobDest);
      await fsAdapter.moveFile?.(blobSrc, blobDest);
      await fsAdapter.clearDirContents(intakeDir);
      await fsAdapter.removeIfEmptyDir(intakeDir);
      await fsAdapter.remove(intakeDir);

      await textStore.writeText(metaFile, '{"id":"intake_1"}');
      expect(await textStore.readText(metaFile)).toBe('{"id":"intake_1"}');
      await textStore.deleteFile(metaFile);

      await binaryStore.writeBytes(blobSrc, new Uint8Array([7, 8, 9]));
      expect(Array.from((await binaryStore.readBytes(blobSrc)) ?? [])).toEqual([7, 8, 9]);
      expect(await binaryStore.exists(blobSrc)).toBe(false);
      await binaryStore.deleteFile(blobSrc);

      expect(authStoreModule.ensureAndroidNoBackupDirectory).toHaveBeenCalledWith(intakeDir);
      expect(authStoreModule.androidNoBackupExists).toHaveBeenNthCalledWith(1, metaFile);
      expect(authStoreModule.androidNoBackupExists).toHaveBeenNthCalledWith(2, blobSrc);
      expect(authStoreModule.getAndroidNoBackupSizeBytes).toHaveBeenCalledWith(intakeDir);
      expect(authStoreModule.listAndroidNoBackupFiles).toHaveBeenCalledWith(intakeDir);
      expect(authStoreModule.copyAndroidNoBackupFile).toHaveBeenCalledWith(blobSrc, blobDest);
      expect(authStoreModule.moveAndroidNoBackupFile).toHaveBeenCalledWith(blobSrc, blobDest);
      expect(authStoreModule.clearAndroidNoBackupDirContents).toHaveBeenCalledWith(intakeDir);
      expect(authStoreModule.removeAndroidNoBackupIfEmptyDir).toHaveBeenCalledWith(intakeDir);
      expect(authStoreModule.removeAndroidNoBackupPath).toHaveBeenCalledWith(intakeDir);
      expect(authStoreModule.removeAndroidNoBackupPath).toHaveBeenCalledWith(metaFile);
      expect(authStoreModule.removeAndroidNoBackupPath).toHaveBeenCalledWith(blobSrc);
      expect(authStoreModule.writeAndroidNoBackupText).toHaveBeenCalledWith(
        metaFile,
        '{"id":"intake_1"}',
      );
      expect(authStoreModule.readAndroidNoBackupText).toHaveBeenCalledWith(metaFile);
      expect(authStoreModule.writeAndroidNoBackupBytes).toHaveBeenCalledWith(
        blobSrc,
        new Uint8Array([7, 8, 9]),
      );
      expect(authStoreModule.readAndroidNoBackupBytes).toHaveBeenCalledWith(blobSrc);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });

  it('prefers OS-guaranteed native getAndroidNoBackupBaseDir when resolving Android storage roots', async () => {
    const spy = jest
      .spyOn(authStoreModule, 'getAndroidNoBackupBaseDir')
      .mockResolvedValueOnce('file:///data/user/10/com.tumbleweedlabs.outpost/no_backup');

    try {
      const roots = await getDefaultExpoStorageRoots({
        platform: 'android',
        pathsProvider: {
          document: { uri: 'file:///data/user/0/com.tumbleweedlabs.outpost/files/' },
          cache: { uri: 'file:///data/user/0/com.tumbleweedlabs.outpost/cache/' },
        },
      });
      expect(roots.handoffBaseDir).toBe('file:///data/user/10/com.tumbleweedlabs.outpost/no_backup');
      expect(roots.sharedTransferStagingDir).toBe(
        'file:///data/user/10/com.tumbleweedlabs.outpost/no_backup/outpost-transfers',
      );
      expect(roots.sharedMetadataDir).toBe(
        'file:///data/user/10/com.tumbleweedlabs.outpost/no_backup/outpost-shared-meta',
      );
      expect(roots.intakeDir).toBe(
        'file:///data/user/10/com.tumbleweedlabs.outpost/no_backup/outpost-intake',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('streams cross-boundary copyFile and moveFile natively without reading bytes into JS and preserves literal percent filenames', async () => {
    const nbFile =
      '/data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-handoff/files/cap_1/Report%20Q3.pdf';
    const filesDest =
      '/data/user/0/com.tumbleweedlabs.outpost/files/outpost-storage/pending-uploads/Report%20Q3.pdf';
    const offlineSrc =
      'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-offline/movie.mp4';
    const availableDest =
      'file:///data/user/0/com.tumbleweedlabs.outpost/files/outpost-storage/available-offline/movie.mp4';

    const copySpy = jest.spyOn(authStoreModule, 'copyAndroidNoBackupFile').mockResolvedValue(true);
    const moveSpy = jest.spyOn(authStoreModule, 'moveAndroidNoBackupFile').mockResolvedValue(true);
    const readBytesSpy = jest.spyOn(authStoreModule, 'readAndroidNoBackupBytes');
    const writeBytesSpy = jest.spyOn(authStoreModule, 'writeAndroidNoBackupBytes');

    try {
      const fsAdapter = createExpoStorageFilesystem();
      await fsAdapter.copyFile?.(nbFile, filesDest);
      await fsAdapter.moveFile?.(offlineSrc, availableDest);

      expect(copySpy).toHaveBeenCalledWith(`file://${nbFile}`, `file://${filesDest}`);
      expect(moveSpy).toHaveBeenCalledWith(offlineSrc, availableDest);
      expect(readBytesSpy).not.toHaveBeenCalled();
      expect(writeBytesSpy).not.toHaveBeenCalled();
    } finally {
      copySpy.mockRestore();
      moveSpy.mockRestore();
      readBytesSpy.mockRestore();
      writeBytesSpy.mockRestore();
    }
  });
});
