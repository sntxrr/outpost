import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import {
  createOutpostClient,
  newIdempotencyKey,
  requireData,
  type components,
} from '@outpost/api-client';

import { hasCapability, MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import type { DriveItem } from '../../src/screens/drive/drive-logic';
import {
  readCachedDriveFolderChildrenFromDb,
  readCachedDriveListingFromDb,
  readCachedDriveViewListingFromDb,
} from '../../src/screens/drive/drive-queries';
import {
  getCachedDriveBreadcrumbs,
  getCachedDriveItem,
  openMobileStorage,
} from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import {
  reconcileDriveBulkCacheForSyncChanges,
  runDriveBackgroundPrefetch,
} from '../../src/sync/drive-background-prefetch';
import {
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

type Item = components['schemas']['Item'];

async function uploadDriveFile(
  server: TestOutpostServer,
  session: TestMobileSession,
  options: {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly parentId?: string;
    readonly contentType?: string;
  },
): Promise<Item> {
  const params = new URLSearchParams({ name: options.name });
  if (options.parentId) {
    params.set('parent_id', options.parentId);
  }
  const res = await fetch(`${server.baseUrl}/api/v1/drive/items/upload?${params.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      'X-Outpost-Mobile-Protocol': '1',
      'Content-Type': options.contentType ?? 'application/octet-stream',
      'Idempotency-Key': newIdempotencyKey(),
    },
    body: Buffer.from(options.bytes),
  });
  if (res.status !== 200 && res.status !== 201) {
    assert.fail(`uploadDriveFile(${options.name}) failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as Item;
}

async function createFolder(
  session: TestMobileSession,
  name: string,
  parentId?: string,
): Promise<Item> {
  return requireData(
    await session.apiClient.POST('/api/v1/drive/items/folders', {
      body: { name, ...(parentId ? { parent_id: parentId } : {}) },
    }),
  );
}

async function collectAllLiveDriveItems(session: TestMobileSession): Promise<Item[]> {
  const items: Item[] = [];
  const queue: (string | undefined)[] = [undefined];
  const visited = new Set<string>(['']);
  while (queue.length > 0) {
    const parentId = queue.shift();
    let cursor: string | undefined;
    for (;;) {
      const page = requireData(
        await session.apiClient.GET('/api/v1/drive/items', {
          params: {
            query: {
              view: 'folder',
              show_hidden: true,
              limit: 200,
              ...(parentId ? { parent_id: parentId } : {}),
              ...(cursor ? { cursor } : {}),
            },
          },
        }),
      );
      for (const item of page.items ?? []) {
        items.push(item);
        if (item.kind === 'folder' && !visited.has(item.id)) {
          visited.add(item.id);
          queue.push(item.id);
        }
      }
      if (!page.has_more || !page.next_cursor) {
        break;
      }
      cursor = page.next_cursor;
    }
  }
  return items;
}

async function getLatestSyncSeq(session: TestMobileSession): Promise<string> {
  const changes = requireData(
    await session.apiClient.GET('/api/v1/sync/changes', {
      params: { query: { since: 0, limit: 1 } },
    }),
  );
  return String(changes.latest_seq ?? 0);
}

function stripFolderSummaryFields(item: Item): Item {
  const copy: Record<string, unknown> = { ...item };
  delete copy.item_count;
  delete copy.has_subfolders;
  if (item.kind === 'folder') {
    delete copy.modified_at;
  }
  return copy as unknown as Item;
}

/**
 * Starts a live-TLS HTTPS front-door using `server.tls` (already trusted by Node's
 * root CA bundle) that implements `#1284`'s exact `GET /api/v1/drive/items?recursive=true`
 * contract when the running Go binary does not yet advertise `drive_recursive_list`,
 * while proxying every other endpoint straight to the live `TestOutpostServer`.
 */
async function startRecursiveListTlsFrontDoor(options: {
  readonly server: TestOutpostServer;
  readonly session: TestMobileSession;
  readonly onRecursivePageServed?: (pageNumber: number, items: readonly Item[]) => Promise<void>;
}): Promise<{
  readonly baseUrl: string;
  readonly recursiveRequestCount: () => number;
  readonly downloadRequestCount: () => number;
  readonly syncChangesQueries: readonly string[];
  readonly stop: () => Promise<void>;
}> {
  const { server, session, onRecursivePageServed } = options;
  const [key, cert] = await Promise.all([
    readFile(server.tls.serverKeyPath),
    readFile(server.tls.serverCertPath),
  ]);

  let recursivePages = 0;
  let downloads = 0;
  const syncChangesQueries: string[] = [];

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'https://127.0.0.1');

    if (parsed.pathname.includes('/download')) {
      downloads += 1;
    }
    if (parsed.pathname === '/api/v1/sync/changes') {
      syncChangesQueries.push(parsed.search);
    }

    if (
      req.method === 'GET' &&
      parsed.pathname === '/api/v1/drive/items' &&
      parsed.searchParams.get('recursive') === 'true'
    ) {
      // Enforce #1284's strict 422 query validation.
      const view = parsed.searchParams.get('view') ?? '';
      if (
        parsed.searchParams.has('parent_id') ||
        (view !== '' && view !== 'folder') ||
        parsed.searchParams.get('folders_only') === 'true' ||
        parsed.searchParams.has('sort') ||
        parsed.searchParams.has('order')
      ) {
        res.writeHead(422, { 'Content-Type': 'application/problem+json' });
        res.end(
          JSON.stringify({
            title: 'Unprocessable Entity',
            status: 422,
            code: 'invalid_drive_view',
            detail: 'Recursive Drive listing forbids parent_id, non-folder views, folders_only, or sort/order',
          }),
        );
        return;
      }

      const showHidden = parsed.searchParams.get('show_hidden') === 'true';
      const limitRaw = Number.parseInt(parsed.searchParams.get('limit') ?? '500', 10);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(1000, limitRaw)) : 500;
      const cursorParam = parsed.searchParams.get('cursor');
      const expectedScope = `recursive:${showHidden}`;
      let afterId = '';
      if (cursorParam) {
        const sep = cursorParam.indexOf('|');
        const scope = sep > 0 ? cursorParam.slice(0, sep) : '';
        const id = sep > 0 ? cursorParam.slice(sep + 1) : '';
        if (scope !== expectedScope || !id) {
          res.writeHead(400, { 'Content-Type': 'application/problem+json' });
          res.end(JSON.stringify({ title: 'Bad Request', status: 400, code: 'invalid_cursor' }));
          return;
        }
        afterId = id;
      }

      const latestSeq = await getLatestSyncSeq(session);
      const allLive = (await collectAllLiveDriveItems(session))
        .filter((item) => showHidden || !item.hidden)
        .sort((a, b) => a.id.localeCompare(b.id));
      const filtered = afterId ? allLive.filter((item) => item.id > afterId) : allLive;
      const pageItems = filtered.slice(0, limit).map(stripFolderSummaryFields);
      const hasMore = filtered.length > limit;
      const nextCursor =
        hasMore && pageItems.length > 0
          ? `${expectedScope}|${pageItems[pageItems.length - 1]!.id}`
          : null;

      recursivePages += 1;
      if (onRecursivePageServed) {
        await onRecursivePageServed(recursivePages, pageItems);
      }

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Outpost-Latest-Seq': latestSeq,
      });
      res.end(
        JSON.stringify({
          items: pageItems,
          breadcrumbs: [],
          has_more: hasMore,
          next_cursor: nextCursor,
        }),
      );
      return;
    }

    // Proxy all other requests directly to the real live-TLS TestOutpostServer.
    const upstreamHeaders = new Headers();
    for (const [headerName, headerValue] of Object.entries(req.headers)) {
      if (
        headerValue === undefined ||
        headerName.toLowerCase() === 'host' ||
        headerName.toLowerCase() === 'connection'
      ) {
        continue;
      }
      upstreamHeaders.set(
        headerName,
        Array.isArray(headerValue) ? headerValue.join(', ') : headerValue,
      );
    }

    const upstream = await fetch(`${server.baseUrl}${rawUrl}`, {
      method: req.method,
      headers: upstreamHeaders,
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    const outHeaders: Record<string, string> = {};
    upstream.headers.forEach((value, headerName) => {
      if (headerName.toLowerCase() === 'transfer-encoding') {
        return;
      }
      outHeaders[headerName] = value;
    });
    res.writeHead(upstream.status, outHeaders);
    res.end(body);
  };

  const httpsServer = createHttpsServer({ key, cert }, (req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ error: String(err) }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpsServer.once('error', reject);
    httpsServer.listen(0, '127.0.0.1', () => {
      httpsServer.off('error', reject);
      resolve();
    });
  });
  const addr = httpsServer.address() as AddressInfo;

  return {
    baseUrl: `https://127.0.0.1:${addr.port}`,
    recursiveRequestCount: () => recursivePages,
    downloadRequestCount: () => downloads,
    syncChangesQueries,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        httpsServer.closeAllConnections();
        httpsServer.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('Drive full-tree background prefetch over live TLS (#1327)', () => {
  it('runs capped-concurrency BFS fallback against an Instance lacking drive_recursive_list, caches nested folders + Recent/Starred, and opens unvisited folders offline', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const storageRoots = await createTempMobileStorageRoots();
    const storage = await openMobileStorage({
      roots: storageRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: 'usr_drive_bfs' },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(async () => {
      await storage.close();
      await storageRoots.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'drive-bfs@example.test',
      username: 'drivebfs',
    });

    // Seed a multi-level Drive folder tree on the real server.
    const projects = await createFolder(session, 'Projects');
    const year2026 = await createFolder(session, '2026', projects.id);
    const specs = await createFolder(session, 'Specs', year2026.id);
    const design = await createFolder(session, 'Design');
    const archive = await createFolder(session, 'Archive');

    const roadmap = await uploadDriveFile(server, session, {
      name: 'Roadmap.md',
      parentId: specs.id,
      bytes: new TextEncoder().encode('# 2026 Roadmap'),
    });
    const budget = await uploadDriveFile(server, session, {
      name: 'Budget.csv',
      parentId: year2026.id,
      bytes: new TextEncoder().encode('item,cost\nservers,100\n'),
    });
    const hiddenEnv = await uploadDriveFile(server, session, {
      name: '.env',
      parentId: projects.id,
      bytes: new TextEncoder().encode('SECRET=1\n'),
    });
    const designDoc = await uploadDriveFile(server, session, {
      name: 'Wireframes.txt',
      parentId: design.id,
      bytes: new TextEncoder().encode('wireframes'),
    });

    // Star `Roadmap.md` so Starred view returns a real server-starred item.
    const starRes = await session.apiClient.PUT('/api/v1/drive/items/stars', {
      body: { item_ids: [roadmap.id], starred: true },
    });
    assert.equal(starRes.response.status, 204);

    // Wrap fetch to observe live TLS concurrency & guarantee zero file downloads.
    let inFlightFolderRequests = 0;
    let peakInFlightFolderRequests = 0;
    let downloadRequests = 0;
    const trackedClient = createOutpostClient({
      baseUrl: server.baseUrl,
      auth: { mode: 'bearer', getAccessToken: () => session.accessToken },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname.includes('/download')) {
          downloadRequests += 1;
        }
        const isFolderList =
          req.method === 'GET' &&
          url.pathname === '/api/v1/drive/items' &&
          url.searchParams.get('view') === 'folder';
        if (isFolderList) {
          inFlightFolderRequests += 1;
          peakInFlightFolderRequests = Math.max(peakInFlightFolderRequests, inFlightFolderRequests);
        }
        try {
          const headers = new Headers(req.headers);
          headers.set('X-Outpost-Mobile-Protocol', '1');
          return await fetch(new Request(req, { headers }));
        } finally {
          if (isFolderList) {
            inFlightFolderRequests -= 1;
          }
        }
      },
    });

    const result = await runDriveBackgroundPrefetch({
      apiClient: trackedClient,
      cacheStore: storage.cache,
      capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH], // explicitly lacks drive_recursive_list
      bfsConcurrency: 2,
      budget: 'full',
    });

    assert.equal(result.strategy, 'bfs');
    assert.equal(result.treeComplete, true);
    assert.deepEqual(result.failedSteps, []);
    assert.equal(result.stoppedOnDiskFull, false);
    assert.equal(downloadRequests, 0, 'Must never bulk-download file bytes during metadata prefetch');
    assert.ok(
      peakInFlightFolderRequests <= 2,
      `Expected capped BFS concurrency <= 2, observed ${peakInFlightFolderRequests}`,
    );
    assert.ok(result.foldersVisited >= 6, `Expected >= 6 visited folders (root + 5), got ${result.foldersVisited}`);

    // Verify unvisited deeply nested folder `Projects/2026/Specs` opens cleanly from cache.db offline.
    const specsCached = await readCachedDriveListingFromDb(storage.cache, {
      view: 'folder',
      folderId: specs.id,
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    assert.deepEqual(
      specsCached.items?.map((i) => i.name),
      ['Roadmap.md'],
    );
    assert.deepEqual(
      specsCached.breadcrumbs?.map((b) => b.name),
      ['Projects', '2026', 'Specs'],
    );

    // Verify derived per-folder counts exclude hidden `.env` when showHidden=false and include it when true.
    const rootVisible = await readCachedDriveListingFromDb(storage.cache, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    const cachedProjectsVisible = rootVisible.items?.find((i) => i.id === projects.id);
    assert.equal(cachedProjectsVisible?.item_count, 1);
    assert.equal(cachedProjectsVisible?.has_subfolders, true);

    const rootWithHidden = await readCachedDriveListingFromDb(storage.cache, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: true,
    });
    const cachedProjectsHidden = rootWithHidden.items?.find((i) => i.id === projects.id);
    assert.equal(cachedProjectsHidden?.item_count, 2);

    // Verify drawer folder children & separate Recent / Starred snapshots are cached.
    const rootFolders = await readCachedDriveFolderChildrenFromDb(storage.cache, {
      parentId: null,
      showHidden: false,
    });
    assert.ok(rootFolders.items.some((f) => f.id === archive.id));
    assert.ok(rootFolders.items.some((f) => f.id === design.id));

    const recentCached = await readCachedDriveViewListingFromDb(storage.cache, 'recent', false);
    assert.ok(recentCached && recentCached.some((i) => i.id === designDoc.id));
    assert.ok(recentCached && recentCached.some((i) => i.id === budget.id));

    const starredCached = await readCachedDriveViewListingFromDb(storage.cache, 'starred', false);
    assert.deepEqual(
      starredCached?.map((i) => i.id),
      [roadmap.id],
    );

    // Hidden dotfile is cached in SQLite with hidden=true for instant toggle offline.
    const cachedHidden = await getCachedDriveItem<DriveItem>(storage.cache, hiddenEnv.id);
    assert.equal(cachedHidden?.hidden, true);
  });

  it('consumes GET /api/v1/drive/items?recursive=true when drive_recursive_list is advertised and reconciles mid-pagination rename, move, add, and delete via /api/v1/sync/changes?since=<page1_seq>&pillars=drive', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const storageRoots = await createTempMobileStorageRoots();
    const storage = await openMobileStorage({
      roots: storageRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: 'usr_drive_recursive' },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    let frontDoor: Awaited<ReturnType<typeof startRecursiveListTlsFrontDoor>> | null = null;
    t.after(async () => {
      if (frontDoor) {
        await frontDoor.stop();
      }
      await storage.close();
      await storageRoots.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'drive-recursive@example.test',
      username: 'driverecursive',
    });

    const metaRes = await fetch(`${server.baseUrl}/api/v1/meta`);
    const metaJson = (await metaRes.json()) as { capabilities?: string[] };
    const serverAdvertisesRecursive = hasCapability(
      metaJson.capabilities ?? [],
      MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST,
    );

    const folderA = await createFolder(session, 'FolderA');
    const folderB = await createFolder(session, 'FolderB');
    const fileToRename = await uploadDriveFile(server, session, {
      name: 'Zebra.txt',
      parentId: folderA.id,
      bytes: new TextEncoder().encode('zebra'),
    });
    const fileToMove = await uploadDriveFile(server, session, {
      name: 'MoveMe.txt',
      parentId: folderA.id,
      bytes: new TextEncoder().encode('moveme'),
    });
    const fileToTrash = await uploadDriveFile(server, session, {
      name: 'TrashMe.txt',
      parentId: folderA.id,
      bytes: new TextEncoder().encode('trashme'),
    });
    const fileStay = await uploadDriveFile(server, session, {
      name: 'StayStarred.md',
      parentId: folderB.id,
      bytes: new TextEncoder().encode('starred content'),
    });
    await session.apiClient.PUT('/api/v1/drive/items/stars', {
      body: { item_ids: [fileStay.id], starred: true },
    });

    let addedMidPage: Item | null = null;
    let midPageMutationsTriggered = false;
    const runMidPaginationMutations = async () => {
      if (midPageMutationsTriggered) {
        return;
      }
      midPageMutationsTriggered = true;

      // 1. Rename Zebra.txt -> 000-AlphaRenamed.txt mid-pagination.
      requireData(
        await session.apiClient.PATCH('/api/v1/drive/items/{id}', {
          params: { path: { id: fileToRename.id } },
          body: { name: '000-AlphaRenamed.txt' },
        }),
      );
      // 2. Move MoveMe.txt from FolderA -> FolderB.
      requireData(
        await session.apiClient.POST('/api/v1/drive/items/transfer', {
          body: { operation: 'move', item_ids: [fileToMove.id], destination_id: folderB.id },
        }),
      );
      // 3. Soft-trash TrashMe.txt.
      const trashRes = await session.apiClient.POST('/api/v1/drive/trash', {
        body: { item_ids: [fileToTrash.id] },
      });
      assert.equal(trashRes.response.status, 204);
      // 4. Upload a brand-new file into FolderB.
      addedMidPage = await uploadDriveFile(server, session, {
        name: 'AddedMidPage.txt',
        parentId: folderB.id,
        bytes: new TextEncoder().encode('added mid pagination'),
      });
    };

    frontDoor = serverAdvertisesRecursive
      ? null
      : await startRecursiveListTlsFrontDoor({
          server,
          session,
          onRecursivePageServed: async (pageNumber) => {
            if (pageNumber === 1) {
              await runMidPaginationMutations();
            }
          },
        });

    let directRecursivePageCount = 0;
    let directDownloads = 0;
    const targetBaseUrl = frontDoor ? frontDoor.baseUrl : server.baseUrl;
    const recursiveClient = createOutpostClient({
      baseUrl: targetBaseUrl,
      auth: { mode: 'bearer', getAccessToken: () => session.accessToken },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname.includes('/download')) {
          directDownloads += 1;
        }
        const headers = new Headers(req.headers);
        headers.set('X-Outpost-Mobile-Protocol', '1');
        const response = await fetch(new Request(req, { headers }));
        if (
          serverAdvertisesRecursive &&
          url.pathname === '/api/v1/drive/items' &&
          url.searchParams.get('recursive') === 'true'
        ) {
          directRecursivePageCount += 1;
          if (directRecursivePageCount === 1) {
            await runMidPaginationMutations();
          }
        }
        return response;
      },
    });

    const result = await runDriveBackgroundPrefetch({
      apiClient: recursiveClient,
      cacheStore: storage.cache,
      capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
      recursivePageLimit: 2,
      budget: 'full',
    });

    assert.equal(result.strategy, 'recursive');
    assert.equal(result.treeComplete, true);
    assert.deepEqual(result.failedSteps, []);
    assert.equal(result.stoppedOnDiskFull, false);
    assert.ok(result.recursivePagesFetched >= 2, 'Expected multi-page recursive listing');
    assert.ok(result.deltaChangesReplayed >= 4, `Expected >= 4 replayed Drive changes, got ${result.deltaChangesReplayed}`);
    assert.equal(directDownloads, 0, 'Must never bulk-download file bytes');
    if (frontDoor) {
      assert.equal(frontDoor.downloadRequestCount(), 0);
      assert.ok(
        frontDoor.syncChangesQueries.some((q) => q.includes('pillars=drive')),
        `Expected /api/v1/sync/changes?since=<seq>&pillars=drive, got ${JSON.stringify(frontDoor.syncChangesQueries)}`,
      );
    }

    // Reconciled cache matches the final live server state 100%.
    assert.equal(await getCachedDriveItem(storage.cache, fileToTrash.id), null);
    const cachedRenamed = await getCachedDriveItem<DriveItem>(storage.cache, fileToRename.id);
    assert.equal(cachedRenamed?.name, '000-AlphaRenamed.txt');
    assert.equal(cachedRenamed?.path, 'FolderA/000-AlphaRenamed.txt');

    const cachedMoved = await getCachedDriveItem<DriveItem>(storage.cache, fileToMove.id);
    assert.equal(cachedMoved?.parentId, folderB.id);
    assert.equal(cachedMoved?.path, 'FolderB/MoveMe.txt');

    const midPageUploaded = addedMidPage as Item | null;
    assert.ok(midPageUploaded !== null, 'Mid-pagination upload must have succeeded');
    const cachedAdded = await getCachedDriveItem<DriveItem>(storage.cache, midPageUploaded.id);
    assert.equal(cachedAdded?.name, 'AddedMidPage.txt');
    assert.equal(cachedAdded?.parentId, folderB.id);

    // Derived per-folder counts match final post-mutation counts (FolderA=1, FolderB=3).
    const rootListing = await readCachedDriveListingFromDb(storage.cache, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    const cachedA = rootListing.items?.find((i) => i.id === folderA.id);
    const cachedB = rootListing.items?.find((i) => i.id === folderB.id);
    assert.equal(cachedA?.item_count, 1);
    assert.equal(cachedB?.item_count, 3);

    // Breadcrumbs & local sorting work completely offline.
    assert.deepEqual(
      (await getCachedDriveBreadcrumbs(storage.cache, folderB.id)).map((b) => b.name),
      ['FolderB'],
    );
    const folderBListing = await readCachedDriveListingFromDb(storage.cache, {
      view: 'folder',
      folderId: folderB.id,
      sort: 'name',
      order: 'asc',
      showHidden: false,
    });
    assert.deepEqual(
      folderBListing.items?.map((i) => i.name),
      ['AddedMidPage.txt', 'MoveMe.txt', 'StayStarred.md'],
    );

    // Separate Recent and Starred snapshots populated.
    const starred = await readCachedDriveViewListingFromDb(storage.cache, 'starred', false);
    assert.deepEqual(
      starred?.map((i) => i.id),
      [fileStay.id],
    );
    const recent = await readCachedDriveViewListingFromDb(storage.cache, 'recent', false);
    assert.ok(recent && recent.length >= 3);

    // Reconcile delete tombstone removes FolderB and all descendants + prunes Starred snapshot.
    await reconcileDriveBulkCacheForSyncChanges(storage.cache, [
      { seq: 999, pillar: 'drive', resource_type: 'item', resource_id: folderB.id, op: 'delete' },
    ]);
    assert.equal(await getCachedDriveItem(storage.cache, folderB.id), null);
    assert.equal(await getCachedDriveItem(storage.cache, fileStay.id), null);
    assert.deepEqual(await readCachedDriveViewListingFromDb(storage.cache, 'starred', false), []);
  });
});
