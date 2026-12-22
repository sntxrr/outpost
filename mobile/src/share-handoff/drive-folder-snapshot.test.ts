import type { OutpostApiClient } from '@outpost/api-client';

import {
  createMemoryAuthStoreBridge,
  type SharedDriveFolderSnapshot,
} from '../../modules/outpost-auth-store/src';
import {
  MAX_SHARED_DRIVE_FOLDERS,
  createDriveFolderSnapshotPublisher,
} from './drive-folder-snapshot';

function makeFolderItem(overrides: {
  id: string;
  name: string;
  parent_id?: string | null;
  path?: string | null;
  kind?: 'folder' | 'file';
  trashed_at?: string | null;
}) {
  return {
    id: overrides.id,
    name: overrides.name,
    kind: overrides.kind ?? 'folder',
    parent_id: overrides.parent_id ?? null,
    path: overrides.path ?? `/${overrides.name}`,
    trashed_at: overrides.trashed_at ?? null,
  };
}

describe('Drive folder-tree snapshot publisher (#1241)', () => {
  it('exports a lightweight folder-only snapshot into SharedMetadataStorage and merges refreshed branches', async () => {
    const bridge = createMemoryAuthStoreBridge();
    let tick = 0;
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: () => bridge.getSharedDriveFolders!(),
      writeSnapshot: (snapshot) => bridge.setSharedDriveFolders!(snapshot),
      now: () => `2026-12-22T09:00:0${tick++}.000Z`,
    });

    const scope = {
      instanceUrl: 'https://outpost.example.com/',
      userId: 'usr_alice',
    };

    // Initial root refresh includes both folders and files; only non-trashed folders export.
    const first = await publisher.publishFoldersFromItems(
      scope,
      [
        makeFolderItem({ id: 'fld_work', name: 'Work', parent_id: null, path: '/Work' }),
        makeFolderItem({ id: 'fld_alpha', name: 'Alpha', parent_id: null, path: '/Alpha' }),
        makeFolderItem({ id: 'fil_1', name: 'budget.pdf', kind: 'file', parent_id: null }),
        makeFolderItem({
          id: 'fld_deleted',
          name: 'Old',
          parent_id: null,
          trashed_at: '2026-12-21T00:00:00.000Z',
        }),
      ],
      { mode: 'merge', refreshedParentId: null },
    );

    expect(first.instanceUrl).toBe('https://outpost.example.com');
    expect(first.userId).toBe('usr_alice');
    expect(first.folders).toEqual([
      { id: 'fld_alpha', name: 'Alpha', parentId: null, path: '/Alpha' },
      { id: 'fld_work', name: 'Work', parentId: null, path: '/Work' },
    ]);

    // User chooses a subfolder under Work and refreshes Work's children.
    await publisher.publishFoldersFromItems(
      scope,
      [
        makeFolderItem({
          id: 'fld_receipts',
          name: 'Receipts',
          parent_id: 'fld_work',
          path: '/Work/Receipts',
        }),
        makeFolderItem({
          id: 'fld_specs',
          name: 'Specs',
          parent_id: 'fld_work',
          path: '/Work/Specs',
        }),
      ],
      { mode: 'merge', refreshedParentId: 'fld_work' },
    );
    await publisher.recordLastUsedFolderId(scope, 'fld_receipts');

    let persisted = await bridge.getSharedDriveFolders!();
    expect(persisted?.lastUsedFolderId).toBe('fld_receipts');
    expect(persisted?.folders.map((f) => f.id)).toEqual([
      'fld_alpha',
      'fld_work',
      'fld_receipts',
      'fld_specs',
    ]);

    // Work refreshes again and Receipts was deleted; Specs renamed -> Alpha stays untouched,
    // Receipts is pruned, and lastUsedFolderId is cleared because it no longer exists.
    await publisher.publishFoldersFromItems(
      scope,
      [
        makeFolderItem({
          id: 'fld_specs',
          name: 'Architecture Specs',
          parent_id: 'fld_work',
          path: '/Work/Architecture Specs',
        }),
      ],
      { mode: 'merge', refreshedParentId: 'fld_work' },
    );

    persisted = await bridge.getSharedDriveFolders!();
    expect(persisted?.folders).toEqual([
      { id: 'fld_alpha', name: 'Alpha', parentId: null, path: '/Alpha' },
      { id: 'fld_work', name: 'Work', parentId: null, path: '/Work' },
      {
        id: 'fld_specs',
        name: 'Architecture Specs',
        parentId: 'fld_work',
        path: '/Work/Architecture Specs',
      },
    ]);
    expect(persisted?.lastUsedFolderId).toBeUndefined();
  });

  it('never merges folders across different accounts or instances', async () => {
    const snapshots: SharedDriveFolderSnapshot[] = [];
    let current: SharedDriveFolderSnapshot | null = null;
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: async () => current,
      writeSnapshot: async (snap) => {
        current = snap;
        snapshots.push(snap);
      },
      now: () => '2026-12-22T09:15:00.000Z',
    });

    await publisher.publishFoldersFromItems(
      { instanceUrl: 'https://a.example.com', userId: 'usr_a' },
      [makeFolderItem({ id: 'fld_secret_a', name: 'Private A' })],
      { mode: 'merge', refreshedParentId: null },
    );
    await publisher.recordLastUsedFolderId(
      { instanceUrl: 'https://a.example.com', userId: 'usr_a' },
      'fld_secret_a',
    );

    // Account B refreshes root -> must NOT inherit Account A's folders or lastUsedFolderId!
    const snapB = await publisher.publishFoldersFromItems(
      { instanceUrl: 'https://a.example.com', userId: 'usr_b' },
      [makeFolderItem({ id: 'fld_b', name: 'Docs B' })],
      { mode: 'merge', refreshedParentId: null },
    );

    expect(snapB.userId).toBe('usr_b');
    expect(snapB.folders).toEqual([
      { id: 'fld_b', name: 'Docs B', parentId: null, path: '/Docs B' },
    ]);
    expect(snapB.lastUsedFolderId).toBeUndefined();
    expect(snapshots.at(-1)?.folders.some((f) => f.id === 'fld_secret_a')).toBe(false);
  });

  it('refreshes the lightweight folder tree breadth-first from the Drive API and preserves lastUsedFolderId', async () => {
    const bridge = createMemoryAuthStoreBridge();
    const publisher = createDriveFolderSnapshotPublisher({
      readSnapshot: () => bridge.getSharedDriveFolders!(),
      writeSnapshot: (snap) => bridge.setSharedDriveFolders!(snap),
      now: () => '2026-12-22T09:30:00.000Z',
    });

    const scope = { instanceUrl: 'https://outpost.example.com', userId: 'usr_alice' };
    await publisher.recordLastUsedFolderId(scope, 'fld_sub');

    const apiClient = {
      GET: jest.fn(async (_path: string, opts?: { params?: { query?: { parent_id?: string } } }) => {
        const parentId = opts?.params?.query?.parent_id ?? null;
        if (parentId === null) {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [makeFolderItem({ id: 'fld_root1', name: 'Projects', parent_id: null, path: '/Projects' })],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (parentId === 'fld_root1') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                makeFolderItem({
                  id: 'fld_sub',
                  name: 'Wave 5',
                  parent_id: 'fld_root1',
                  path: '/Projects/Wave 5',
                }),
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        return {
          response: new Response(null, { status: 200 }),
          data: { items: [], has_more: false, next_cursor: null },
        };
      }),
    } as unknown as OutpostApiClient;

    const refreshed = await publisher.refreshFromApi(scope, apiClient);
    expect(refreshed.folders).toEqual([
      { id: 'fld_root1', name: 'Projects', parentId: null, path: '/Projects' },
      { id: 'fld_sub', name: 'Wave 5', parentId: 'fld_root1', path: '/Projects/Wave 5' },
    ]);
    expect(refreshed.lastUsedFolderId).toBe('fld_sub');
    expect(refreshed.folders.length).toBeLessThanOrEqual(MAX_SHARED_DRIVE_FOLDERS);
  });
});
