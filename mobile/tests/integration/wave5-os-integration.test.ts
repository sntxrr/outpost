import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData } from '@outpost/api-client';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import { hasCapability, MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import type { AuthSessionState, RefreshTokenResult } from '../../src/core/contracts';
import {
  commitCalendarIcsImport,
  commitContactsVcfImport,
  fetchAsyncImportJob,
  previewCalendarIcsImport,
  previewContactsVcfImport,
  subscribeCalendarFeed,
} from '../../src/imports/import-api';
import {
  NOTE_QUEUE_ERROR_CODES,
  SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS,
  confirmExpiredScratchpadAppend,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueScratchpadAppend,
  isHeldScratchpadAppend24hItem,
  registerNoteReplayRules,
} from '../../src/queue';
import {
  createDurableNotesStagingStore,
  openMobileStorage,
  type MobileStorage,
} from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import type { AsyncImportJobSnapshot } from '../../src/surfaces/AsyncImportSheet';
import type { SyncAuthSession, SyncClock, SyncTimerHandle } from '../../src/sync';
import { connectMobileSseStream } from '../../src/sync/sse';
import {
  attachWorkspaceS3,
  createTempMobileStorageRoots,
  startTestFakeS3Server,
  startTestOutpostServer,
  type TestFakeS3Server,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

const TERMINAL_JOB_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);

interface ProblemBody {
  readonly code?: string;
  readonly detail?: string;
  readonly status?: number;
}

interface DriveUploadResponse {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly etag: string;
  readonly write_etag?: string;
  readonly mime_type?: string;
  readonly size_bytes: number;
}

interface ScratchpadResponse {
  readonly content: string;
  readonly etag: string;
  readonly updated_at: string;
}

function createManualClock(initialNowMs = Date.now()): {
  readonly clock: SyncClock;
  getNowMs(): number;
  setNowMs(nextMs: number): void;
  advanceBy(deltaMs: number): void;
} {
  let nowMs = initialNowMs;
  let nextId = 1;
  return {
    clock: {
      now: () => nowMs,
      nowIso: () => new Date(nowMs).toISOString(),
      setTimeout: () => nextId++ as unknown as SyncTimerHandle,
      clearTimeout: () => undefined,
    },
    getNowMs: () => nowMs,
    setNowMs(nextMs: number) {
      nowMs = nextMs;
    },
    advanceBy(deltaMs: number) {
      nowMs += deltaMs;
    },
  };
}

function createSignedInAuthSession(
  baseUrl: string,
  session: TestMobileSession,
  capabilities: readonly string[],
): SyncAuthSession {
  const bridge = createMemoryAuthStoreBridge({
    initialInstallMarker: true,
    initialRecord: {
      instanceUrl: baseUrl,
      clientId: 'outpost-mobile',
      familyId: session.familyId,
      refreshToken: session.refreshToken,
      accessToken: session.accessToken,
      accessExpiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
      pendingAttemptId: null,
    },
  });
  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: baseUrl,
    familyId: session.familyId,
    userId: session.userId,
    protocolStatus: 'compatible',
    capabilities,
  };
  return {
    get state() {
      return state;
    },
    async getAccessToken() {
      const read = await bridge.readCredentials();
      return read.status === 'ok' ? read.record.accessToken : null;
    },
    async refreshSession(options): Promise<RefreshTokenResult> {
      const result = await bridge.refresh({
        force: options?.force ?? true,
        staleAccessToken: options?.staleAccessToken ?? null,
        protocolRevision: 1,
      });
      return result.status === 'ok'
        ? {
            status: 'ok',
            accessToken: result.accessToken,
            accessExpiresAt: result.accessExpiresAt,
          }
        : { status: 'transient_error', error: new Error(result.status) };
    },
    async signOut() {
      await bridge.clearCredentials();
    },
  };
}

/**
 * Waits event-driven over the live `GET /api/v1/events` SSE stream until
 * `check` returns true, re-evaluating on stream open and on every server event
 * (`job.updated`, `sync.changed`, etc.) with zero sleeps or fixed timers.
 */
async function waitForServerState(
  server: TestOutpostServer,
  session: TestMobileSession,
  signal: AbortSignal,
  check: () => Promise<boolean>,
): Promise<void> {
  if (await check()) {
    return;
  }
  const streamAbort = new AbortController();
  const onAbort = () => streamAbort.abort();
  signal.addEventListener('abort', onAbort, { once: true });

  let settled = false;
  let resolveDone!: () => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const finishSuccess = () => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    resolveDone();
  };
  const finishError = (error: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    rejectDone(error);
  };

  let checking = Promise.resolve();
  const recheck = () => {
    if (settled) {
      return;
    }
    checking = checking.then(async () => {
      if (settled) {
        return;
      }
      try {
        if (await check()) {
          finishSuccess();
        }
      } catch (error) {
        finishError(error);
      }
    });
  };

  const stream = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: streamAbort.signal,
    onOpen: recheck,
    onEvent: recheck,
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `SSE stream ended before awaited server state (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    await done;
  } finally {
    signal.removeEventListener('abort', onAbort);
    streamAbort.abort();
    await stream;
  }
}

async function waitForAsyncJobTerminal(
  server: TestOutpostServer,
  session: TestMobileSession,
  jobId: string,
  signal: AbortSignal,
): Promise<AsyncImportJobSnapshot> {
  let latest: AsyncImportJobSnapshot | null = null;
  await waitForServerState(server, session, signal, async () => {
    latest = await fetchAsyncImportJob(session.apiClient, jobId, signal);
    return TERMINAL_JOB_STATUSES.has(latest.status);
  });
  assert.ok(latest, `Expected terminal job snapshot for ${jobId}`);
  return latest;
}

async function fetchMetaCapabilities(server: TestOutpostServer): Promise<readonly string[]> {
  const res = await fetch(`${server.baseUrl}/api/v1/meta`);
  assert.equal(res.status, 200, `GET /api/v1/meta failed (${res.status})`);
  const meta = (await res.json()) as { capabilities?: string[] };
  return meta.capabilities ?? [];
}

async function uploadDriveFile(
  server: TestOutpostServer,
  session: TestMobileSession,
  options: {
    readonly parentId: string;
    readonly name: string;
    readonly collision?: 'replace' | 'keep_both' | 'fail';
    readonly content: string;
    readonly ifMatch?: string;
    readonly idempotencyKey?: string;
  },
): Promise<{ readonly status: number; readonly headers: Headers; readonly body: unknown }> {
  const params = new URLSearchParams({
    name: options.name,
    parent_id: options.parentId,
  });
  if (options.collision) {
    params.set('collision', options.collision);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.accessToken}`,
    'Content-Type': 'application/octet-stream',
    'X-Outpost-Mobile-Protocol': '1',
  };
  if (options.ifMatch) {
    headers['If-Match'] = options.ifMatch;
  }
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  const res = await fetch(`${server.baseUrl}/api/v1/drive/items/upload?${params.toString()}`, {
    method: 'POST',
    headers,
    body: new TextEncoder().encode(options.content),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Keep raw text for diagnostics.
  }
  return { status: res.status, headers: res.headers, body };
}

/**
 * Verifies the complete Drive `write_etag` + `X-Outpost-Write-ETag` download ->
 * `If-Match` edit-in-place -> stale-`write_etag` `412` conflict -> `keep_both`
 * fallback lifecycle on the currently attached Storage Backend (Local Disk or S3).
 */
async function assertDriveWriteEtagEditInPlaceLifecycle(
  server: TestOutpostServer,
  session: TestMobileSession,
  options: {
    readonly backendLabel: 'local' | 's3';
    readonly folderName: string;
    readonly fileName: string;
    readonly expectDistinctContentAndWriteEtag: boolean;
  },
): Promise<void> {
  const { backendLabel, folderName, fileName } = options;

  const folder = requireData(
    await session.apiClient.POST('/api/v1/drive/items/folders', {
      body: { name: folderName },
    }),
  );

  // 1. Initial upload returns write_etag and mime_type.
  const v1Content = `# ${backendLabel} edit-in-place v1\n`;
  const initialUpload = await uploadDriveFile(server, session, {
    parentId: folder.id,
    name: fileName,
    content: v1Content,
  });
  assert.equal(
    initialUpload.status,
    201,
    `[${backendLabel}] initial upload failed: ${JSON.stringify(initialUpload.body)}`,
  );
  const uploaded = initialUpload.body as DriveUploadResponse;
  assert.ok(uploaded.id, `[${backendLabel}] expected uploaded item id`);
  assert.ok(uploaded.write_etag, `[${backendLabel}] expected upload write_etag`);
  assert.equal(
    uploaded.write_etag,
    uploaded.etag,
    `[${backendLabel}] upload write_etag must match upload ETag`,
  );
  assert.equal(uploaded.mime_type, 'text/markdown');

  // 2. Folder List and single-item GET both return matching write_etag + mime_type;
  //    folders omit both fields.
  const rootItems =
    requireData(await session.apiClient.GET('/api/v1/drive/items')).items ?? [];
  const listedFolder = rootItems.find((item) => item.id === folder.id);
  assert.ok(listedFolder, `[${backendLabel}] expected folder ${folderName} in root list`);
  assert.equal(listedFolder.write_etag, undefined);
  assert.equal(listedFolder.mime_type, undefined);

  const children =
    requireData(
      await session.apiClient.GET('/api/v1/drive/items', {
        params: { query: { parent_id: folder.id } },
      }),
    ).items ?? [];
  const listedFile = children.find((item) => item.id === uploaded.id);
  assert.ok(listedFile, `[${backendLabel}] expected ${fileName} in folder list`);
  assert.equal(listedFile.write_etag, uploaded.write_etag);
  assert.equal(listedFile.mime_type, 'text/markdown');

  const fetchedItem = requireData(
    await session.apiClient.GET('/api/v1/drive/items/{id}', {
      params: { path: { id: uploaded.id } },
    }),
  );
  assert.equal(fetchedItem.write_etag, uploaded.write_etag);
  assert.equal(fetchedItem.mime_type, 'text/markdown');

  // 3. GET /download (200), HEAD /download (200), 206 Partial Content, and 304 Not Modified
  //    all emit X-Outpost-Write-ETag, while folder ZIP omits X-Outpost-Write-ETag.
  const downloadUrl = `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(uploaded.id)}/download`;
  const authHeaders = {
    Authorization: `Bearer ${session.accessToken}`,
    'X-Outpost-Mobile-Protocol': '1',
  };

  const dlRes = await fetch(downloadUrl, { headers: authHeaders });
  assert.equal(dlRes.status, 200);
  assert.equal(await dlRes.text(), v1Content);
  const contentEtag = dlRes.headers.get('etag');
  const writeEtagV1 = dlRes.headers.get('x-outpost-write-etag');
  assert.ok(contentEtag, `[${backendLabel}] GET /download missing ETag`);
  assert.equal(
    writeEtagV1,
    uploaded.write_etag,
    `[${backendLabel}] GET /download X-Outpost-Write-ETag mismatch`,
  );
  if (options.expectDistinctContentAndWriteEtag) {
    assert.notEqual(
      contentEtag,
      writeEtagV1,
      `[${backendLabel}] expected ContentETag and X-Outpost-Write-ETag to remain distinct`,
    );
  }

  const headRes = await fetch(downloadUrl, { method: 'HEAD', headers: authHeaders });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('etag'), contentEtag);
  assert.equal(headRes.headers.get('x-outpost-write-etag'), writeEtagV1);

  const rangeRes = await fetch(downloadUrl, {
    headers: { ...authHeaders, Range: 'bytes=0-3' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(await rangeRes.text(), v1Content.slice(0, 4));
  assert.equal(rangeRes.headers.get('x-outpost-write-etag'), writeEtagV1);

  const notModifiedRes = await fetch(downloadUrl, {
    headers: { ...authHeaders, 'If-None-Match': contentEtag },
  });
  assert.equal(notModifiedRes.status, 304);
  assert.equal(notModifiedRes.headers.get('x-outpost-write-etag'), writeEtagV1);

  const zipRes = await fetch(
    `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(folder.id)}/download`,
    { headers: authHeaders },
  );
  assert.equal(zipRes.status, 200);
  await zipRes.arrayBuffer();
  assert.equal(
    zipRes.headers.get('x-outpost-write-etag'),
    null,
    `[${backendLabel}] folder ZIP download must omit X-Outpost-Write-ETag`,
  );

  // 4. collision=replace without If-Match is rejected with 428 if_match_required;
  //    sending X-Outpost-Write-ETag in If-Match succeeds in place.
  const missingIfMatchRes = await uploadDriveFile(server, session, {
    parentId: folder.id,
    name: fileName,
    collision: 'replace',
    content: `# ${backendLabel} missing if-match\n`,
  });
  assert.equal(missingIfMatchRes.status, 428);
  assert.equal((missingIfMatchRes.body as ProblemBody).code, 'if_match_required');

  const v2Content = `# ${backendLabel} edit-in-place v2\nUpdated from native Files provider.\n`;
  const replaceRes = await uploadDriveFile(server, session, {
    parentId: folder.id,
    name: fileName,
    collision: 'replace',
    content: v2Content,
    ifMatch: writeEtagV1,
  });
  assert.equal(
    replaceRes.status,
    200,
    `[${backendLabel}] If-Match edit-in-place failed: ${JSON.stringify(replaceRes.body)}`,
  );
  const replaced = replaceRes.body as DriveUploadResponse;
  assert.equal(replaced.id, uploaded.id);
  assert.ok(replaced.write_etag, `[${backendLabel}] replace response missing write_etag`);
  assert.equal(replaced.write_etag, replaced.etag);
  assert.notEqual(
    replaced.write_etag,
    writeEtagV1,
    `[${backendLabel}] write_etag must advance after edit-in-place replacement`,
  );
  assert.equal(replaced.mime_type, 'text/markdown');

  // Verify downloaded bytes and updated X-Outpost-Write-ETag reflect v2.
  const dlV2Res = await fetch(downloadUrl, { headers: authHeaders });
  assert.equal(dlV2Res.status, 200);
  assert.equal(await dlV2Res.text(), v2Content);
  assert.equal(dlV2Res.headers.get('x-outpost-write-etag'), replaced.write_etag);

  // 5. Stale write_etag returns 412 version_conflict and leaves v2 untouched.
  const staleRes = await uploadDriveFile(server, session, {
    parentId: folder.id,
    name: fileName,
    collision: 'replace',
    content: `# ${backendLabel} stale overwrite attempt\n`,
    ifMatch: writeEtagV1,
  });
  assert.equal(
    staleRes.status,
    412,
    `[${backendLabel}] stale If-Match must return 412, got ${staleRes.status}: ${JSON.stringify(staleRes.body)}`,
  );
  const staleProblem = staleRes.body as ProblemBody;
  assert.equal(staleProblem.code, 'version_conflict');

  const afterStaleRes = await fetch(downloadUrl, { headers: authHeaders });
  assert.equal(afterStaleRes.status, 200);
  assert.equal(
    await afterStaleRes.text(),
    v2Content,
    `[${backendLabel}] stale 412 must not overwrite live content`,
  );

  // 6. Conflict-copy fallback (`collision=keep_both`) creates a sibling file without clobbering v2.
  const conflictCopyContent = `# ${backendLabel} offline conflict copy\n`;
  const conflictCopyRes = await uploadDriveFile(server, session, {
    parentId: folder.id,
    name: fileName,
    collision: 'keep_both',
    content: conflictCopyContent,
  });
  assert.equal(
    conflictCopyRes.status,
    201,
    `[${backendLabel}] conflict copy keep_both failed: ${JSON.stringify(conflictCopyRes.body)}`,
  );
  const conflictCopy = conflictCopyRes.body as DriveUploadResponse;
  assert.notEqual(conflictCopy.id, uploaded.id);
  assert.notEqual(conflictCopy.name, fileName);
  assert.ok(conflictCopy.write_etag, `[${backendLabel}] conflict copy missing write_etag`);

  const originalCheck = await fetch(downloadUrl, { headers: authHeaders });
  assert.equal(originalCheck.status, 200);
  assert.equal(await originalCheck.text(), v2Content);
}

describe('Wave 5 live TLS OS integration suite (#1247)', () => {
  it('verifies Drive write_etag and X-Outpost-Write-ETag edit-in-place and stale 412 conflict handling on both Local Disk and S3 Storage Backends', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    let fakeS3: TestFakeS3Server | null = null;
    t.after(async () => {
      await server.stop();
      await fakeS3?.stop();
    });

    const metaCaps = await fetchMetaCapabilities(server);
    if (!hasCapability(metaCaps, MOBILE_CAPABILITIES.DRIVE_WRITE_ETAG)) {
      t.skip(
        'Server does not advertise drive_write_etag capability (ADR-0037 v1.0.4 floor compatibility)',
      );
      return;
    }

    const session = await server.bootstrapMobileSession({
      email: 'wave5-drive@example.test',
      username: 'wave5drive',
    });

    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(
      hasCapability(meCaps.capabilities, MOBILE_CAPABILITIES.DRIVE_WRITE_ETAG),
      'GET /api/v1/me/capabilities must advertise drive_write_etag alongside /api/v1/meta',
    );
    assert.deepEqual([...metaCaps].sort(), [...meCaps.capabilities].sort());

    // Local Disk Storage Backend
    await assertDriveWriteEtagEditInPlaceLifecycle(server, session, {
      backendLabel: 'local',
      folderName: 'FilesAppLocal',
      fileName: 'local-spec.md',
      expectDistinctContentAndWriteEtag: true,
    });

    // S3 Storage Backend backed by live compiled outpost-fakes3
    fakeS3 = await startTestFakeS3Server({ buckets: ['outpost-wave5-test'] });
    await attachWorkspaceS3(server, session, fakeS3, {
      bucket: 'outpost-wave5-test',
    });
    // Attaching S3 starts a background indexing sweep; Drive answers 503 drive_indexing until done.
    await waitForServerState(server, session, t.signal, async () => {
      const res = await session.apiClient.GET('/api/v1/drive/items');
      return res.response.status === 200;
    });

    await assertDriveWriteEtagEditInPlaceLifecycle(server, session, {
      backendLabel: 's3',
      folderName: 'FilesAppS3',
      fileName: 's3-spec.md',
      expectDistinctContentAndWriteEtag: false,
    });
  });

  it('verifies POST /api/v1/notes/scratchpad/append idempotency, 422 payload mismatch, and the 24-hour late-retry confirmation rule', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const metaCaps = await fetchMetaCapabilities(server);
    if (!hasCapability(metaCaps, MOBILE_CAPABILITIES.SCRATCHPAD_APPEND)) {
      t.skip(
        'Server does not advertise scratchpad_append capability (ADR-0037 v1.0.4 floor compatibility)',
      );
      return;
    }

    const session = await server.bootstrapMobileSession({
      email: 'wave5-scratchpad@example.test',
      username: 'wave5scratchpad',
    });

    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(
      hasCapability(meCaps.capabilities, MOBILE_CAPABILITIES.SCRATCHPAD_APPEND),
      'GET /api/v1/me/capabilities must advertise scratchpad_append alongside /api/v1/meta',
    );

    const appendUrl = `${server.baseUrl}/api/v1/notes/scratchpad/append`;
    const postAppend = async (text: string, idempotencyKey?: string) => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${session.accessToken}`,
        'Content-Type': 'application/json',
        'X-Outpost-Mobile-Protocol': '1',
      };
      if (idempotencyKey !== undefined) {
        headers['Idempotency-Key'] = idempotencyKey;
      }
      const res = await fetch(appendUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text }),
      });
      const body = (await res.json()) as unknown;
      return { status: res.status, headers: res.headers, body };
    };

    // 1. Missing or malformed Idempotency-Key is rejected with 422 invalid_idempotency_key.
    const missingKey = await postAppend('Missing key text');
    assert.equal(missingKey.status, 422);
    assert.equal((missingKey.body as ProblemBody).code, 'invalid_idempotency_key');

    const badKey = await postAppend('Bad key text', 'not-a-uuid');
    assert.equal(badKey.status, 422);
    assert.equal((badKey.body as ProblemBody).code, 'invalid_idempotency_key');

    // 2. First append succeeds; exact Idempotency-Key replay returns cached document without double-appending.
    const key1 = newIdempotencyKey();
    const first = await postAppend('First shared capture', key1);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstDoc = first.body as ScratchpadResponse;
    assert.equal(firstDoc.content, 'First shared capture');
    assert.ok(firstDoc.etag);
    assert.equal(first.headers.get('etag'), firstDoc.etag);

    const replay = await postAppend('First shared capture', key1);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    const replayDoc = replay.body as ScratchpadResponse;
    assert.equal(replayDoc.content, firstDoc.content);
    assert.equal(replayDoc.etag, firstDoc.etag);

    // 3. Reusing the same Idempotency-Key with a different payload returns 422 idempotency_key_reused.
    const mismatch = await postAppend('Different payload with reused key', key1);
    assert.equal(mismatch.status, 422, JSON.stringify(mismatch.body));
    assert.equal((mismatch.body as ProblemBody).code, 'idempotency_key_reused');

    // 4. Fresh key appends with automatic newline separator.
    const key2 = newIdempotencyKey();
    const second = await postAppend('Second shared capture', key2);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const secondDoc = second.body as ScratchpadResponse;
    assert.equal(secondDoc.content, 'First shared capture\nSecond shared capture');
    assert.notEqual(secondDoc.etag, firstDoc.etag);

    // 5. 24-hour late-retry confirmation rule via mobile/src/queue/notes-replay-rules.ts against live server.
    const storage: MobileStorage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableNotesStagingStore({ durableStore: storage.durable });
    const registry = createPendingChangesRegistry();
    registerNoteReplayRules(registry, {
      stagingStore,
      durableStore: storage.durable,
      getCapabilities: () => meCaps.capabilities,
    });

    let appendHttpCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/notes/scratchpad/append') {
        appendHttpCalls += 1;
      }
      return fetch(input, init);
    };

    const manualClock = createManualClock(Date.parse('2026-06-15T12:00:00.000Z'));
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session, meCaps.capabilities),
      fetchImpl: countingFetch,
      clock: manualClock.clock,
    });
    t.after(() => engine.stop());
    await engine.start();

    // 5a. Queued append captured within 24 hours auto-replays cleanly to the live server.
    await enqueueScratchpadAppend(engine, {
      text: 'Fresh offline share (<24h)',
      capturedAt: new Date(manualClock.getNowMs() - 10 * 60 * 1000).toISOString(),
    });
    const afterFreshFlush = await engine.flush();
    assert.equal(afterFreshFlush.counts.total, 0);
    assert.equal(appendHttpCalls, 1);

    const scratchpadAfterFresh = requireData(
      await session.apiClient.GET('/api/v1/notes/scratchpad'),
    );
    assert.equal(
      scratchpadAfterFresh.content,
      'First shared capture\nSecond shared capture\nFresh offline share (<24h)',
    );

    // 5b. Queued append captured >= 24 hours ago holds as waiting_user without sending HTTP traffic.
    const lateCapturedAt = new Date(
      manualClock.getNowMs() - SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS - 60 * 1000,
    ).toISOString();
    const lateRecord = await enqueueScratchpadAppend(engine, {
      text: 'Late offline share (>=24h)',
      capturedAt: lateCapturedAt,
    });

    const afterLateFlush = await engine.flush();
    assert.equal(
      appendHttpCalls,
      1,
      'Expired >=24h Scratchpad append must NOT fire HTTP request before User confirmation',
    );
    const heldItem = afterLateFlush.items.find((item) => item.id === lateRecord.id);
    assert.ok(heldItem, 'Expected expired Scratchpad append to remain in Pending Changes');
    assert.equal(heldItem.status, 'waiting_user');
    assert.equal(heldItem.lastErrorCode, NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_APPEND_EXPIRED_24H);
    assert.equal(isHeldScratchpadAppend24hItem(heldItem), true);

    const scratchpadWhileHeld = requireData(
      await session.apiClient.GET('/api/v1/notes/scratchpad'),
    );
    assert.ok(
      !scratchpadWhileHeld.content.includes('Late offline share (>=24h)'),
      'Held >=24h append must not appear in live Scratchpad before confirmation',
    );

    // 5c. Explicit User confirmation re-arms the 24-hour window and replays cleanly to the live server.
    await confirmExpiredScratchpadAppend(
      engine,
      lateRecord.id,
      new Date(manualClock.getNowMs()).toISOString(),
    );
    const afterConfirmFlush = await engine.flush({ ignoreBackoff: true });
    assert.equal(afterConfirmFlush.counts.total, 0);
    assert.equal(appendHttpCalls, 2);

    const scratchpadAfterConfirm = requireData(
      await session.apiClient.GET('/api/v1/notes/scratchpad'),
    );
    assert.equal(
      scratchpadAfterConfirm.content,
      'First shared capture\nSecond shared capture\nFresh offline share (<24h)\nLate offline share (>=24h)',
    );
  });

  it('verifies .ics preview + import job, .vcf preview + import job, and webcal:// feed test + subscription job over OAuth Bearer auth', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });

    // Local loopback ICS feed server to prove Outpost's SSRF guard blocks loopback
    // feed fetches without ever dialing 127.0.0.1.
    let localFeedRequests = 0;
    const localFeedServer = createHttpServer((_req, res) => {
      localFeedRequests += 1;
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.end(
        [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//Outpost Test//Wave5//EN',
          'BEGIN:VEVENT',
          'UID:loopback-feed-evt-1@example.test',
          'DTSTAMP:20260615T090000Z',
          'DTSTART:20260701T140000Z',
          'DTEND:20260701T150000Z',
          'SUMMARY:Loopback Feed Event',
          'END:VEVENT',
          'END:VCALENDAR',
          '',
        ].join('\r\n'),
      );
    });
    await new Promise<void>((resolve, reject) => {
      localFeedServer.once('error', reject);
      localFeedServer.listen(0, '127.0.0.1', () => resolve());
    });
    const localFeedPort = (localFeedServer.address() as AddressInfo).port;

    t.after(async () => {
      await new Promise<void>((resolve) => localFeedServer.close(() => resolve()));
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'wave5-imports@example.test',
      username: 'wave5imports',
    });

    // -------------------------------------------------------------------------
    // 1. .ics preview + async 202 import job completion over OAuth Bearer auth
    // -------------------------------------------------------------------------
    const icsContent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Outpost Mobile Wave 5//Integration//EN',
      'BEGIN:VEVENT',
      'UID:wave5-ics-kickoff@example.test',
      'DTSTAMP:20260615T080000Z',
      'DTSTART:20260710T160000Z',
      'DTEND:20260710T170000Z',
      'SUMMARY:Wave 5 Architecture Kickoff',
      'LOCATION:Room 4B',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:wave5-ics-launch@example.test',
      'DTSTAMP:20260615T080000Z',
      'DTSTART:20260712T180000Z',
      'DTEND:20260712T190000Z',
      'SUMMARY:Wave 5 Release Review',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');

    const icsPreview = await previewCalendarIcsImport(
      session.apiClient,
      {
        new_calendar_name: 'Wave 5 Imported Calendar',
        icalendar: icsContent,
      },
      t.signal,
    );
    assert.equal(icsPreview.events, 2);
    assert.equal(icsPreview.components, 2);
    assert.equal(icsPreview.collisions?.length ?? 0, 0);
    assert.equal(icsPreview.warnings?.length ?? 0, 0);

    const icsImportKey = newIdempotencyKey();
    const icsAccepted = await commitCalendarIcsImport(
      session.apiClient,
      {
        new_calendar_name: 'Wave 5 Imported Calendar',
        icalendar: icsContent,
        duplicate_policy: 'skip',
      },
      icsImportKey,
    );
    assert.ok(icsAccepted.job_id, 'Expected calendar import job_id');

    // Replaying the same Idempotency-Key returns the exact same job_id.
    const icsReplay = await commitCalendarIcsImport(
      session.apiClient,
      {
        new_calendar_name: 'Wave 5 Imported Calendar',
        icalendar: icsContent,
        duplicate_policy: 'skip',
      },
      icsImportKey,
    );
    assert.equal(icsReplay.job_id, icsAccepted.job_id);

    const icsJob = await waitForAsyncJobTerminal(server, session, icsAccepted.job_id, t.signal);
    assert.equal(icsJob.status, 'succeeded', `ICS import failed: ${icsJob.last_error ?? ''}`);
    assert.equal(icsJob.last_error, null);

    const calendars =
      requireData(await session.apiClient.GET('/api/v1/calendars')).items ?? [];
    const importedCalendar = calendars.find((cal) => cal.name === 'Wave 5 Imported Calendar');
    assert.ok(importedCalendar, 'Expected newly created Calendar from .ics import');

    const importedEvents = (
      requireData(
        await session.apiClient.GET('/api/v1/calendar/events', {
          params: {
            query: {
              limit: 100,
            },
          },
        }),
      ).items ?? []
    ).filter((ev) => ev.calendar_id === importedCalendar.id);
    assert.deepEqual(
      importedEvents.map((ev) => ev.summary).sort(),
      ['Wave 5 Architecture Kickoff', 'Wave 5 Release Review'],
    );

    // Re-previewing against the target Calendar detects both existing UIDs as collisions.
    const icsCollisionPreview = await previewCalendarIcsImport(
      session.apiClient,
      {
        calendar_id: importedCalendar.id,
        icalendar: icsContent,
      },
      t.signal,
    );
    assert.equal(icsCollisionPreview.collisions?.length ?? 0, 2);

    // -------------------------------------------------------------------------
    // 2. .vcf preview + async 202 import job completion over OAuth Bearer auth
    // -------------------------------------------------------------------------
    const vcfContent = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:wave5-vcf-ada@example.test',
      'FN:Ada Lovelace',
      'N:Lovelace;Ada;;;',
      'EMAIL;TYPE=WORK:ada@example.test',
      'END:VCARD',
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:wave5-vcf-grace@example.test',
      'FN:Grace Hopper',
      'N:Hopper;Grace;;;',
      'EMAIL;TYPE=WORK:grace@example.test',
      'END:VCARD',
      '',
    ].join('\r\n');

    const vcfPreview = await previewContactsVcfImport(
      session.apiClient,
      {
        new_address_book_name: 'Wave 5 Imported Contacts',
        vcard: vcfContent,
      },
      t.signal,
    );
    assert.equal(vcfPreview.contacts, 2);
    assert.equal(vcfPreview.malformed, 0);
    assert.equal(vcfPreview.collisions, 0);
    assert.equal(vcfPreview.entries?.length ?? 0, 2);

    const vcfImportKey = newIdempotencyKey();
    const vcfAccepted = await commitContactsVcfImport(
      session.apiClient,
      {
        new_address_book_name: 'Wave 5 Imported Contacts',
        vcard: vcfContent,
        duplicate_policy: 'skip',
      },
      vcfImportKey,
    );
    assert.ok(vcfAccepted.job_id, 'Expected contacts import job_id');
    assert.ok(vcfAccepted.address_book_id, 'Expected contacts import address_book_id');

    // Replaying the same Idempotency-Key returns the same job_id and address_book_id.
    const vcfReplay = await commitContactsVcfImport(
      session.apiClient,
      {
        new_address_book_name: 'Wave 5 Imported Contacts',
        vcard: vcfContent,
        duplicate_policy: 'skip',
      },
      vcfImportKey,
    );
    assert.equal(vcfReplay.job_id, vcfAccepted.job_id);
    assert.equal(vcfReplay.address_book_id, vcfAccepted.address_book_id);

    const vcfJob = await waitForAsyncJobTerminal(server, session, vcfAccepted.job_id, t.signal);
    assert.equal(vcfJob.status, 'succeeded', `VCF import failed: ${vcfJob.last_error ?? ''}`);
    assert.equal(vcfJob.last_error, null);

    const addressBooks =
      requireData(await session.apiClient.GET('/api/v1/address-books')).items ?? [];
    const importedBook = addressBooks.find((book) => book.id === vcfAccepted.address_book_id);
    assert.ok(importedBook, 'Expected newly created Address Book from .vcf import');
    assert.equal(importedBook.name, 'Wave 5 Imported Contacts');

    const importedContacts =
      requireData(
        await session.apiClient.GET('/api/v1/address-books/{id}/contacts', {
          params: { path: { id: vcfAccepted.address_book_id } },
        }),
      ).items ?? [];
    assert.deepEqual(
      importedContacts.map((contact) => contact.display_name).sort(),
      ['Ada Lovelace', 'Grace Hopper'],
    );

    // Re-previewing against the target Address Book detects both existing UIDs as collisions.
    const vcfCollisionPreview = await previewContactsVcfImport(
      session.apiClient,
      {
        address_book_id: vcfAccepted.address_book_id,
        vcard: vcfContent,
      },
      t.signal,
    );
    assert.equal(vcfCollisionPreview.collisions, 2);

    // -------------------------------------------------------------------------
    // 3. webcal:// feed test + async 202 subscription job over OAuth Bearer auth
    // -------------------------------------------------------------------------
    // 3a. Outpost's production outbound SSRF policy unconditionally blocks loopback
    //     targets on compiled binaries (zero loopback bypass env vars): verify OAuth
    //     Bearer auth reaches /calendar-feed/test and blocks webcal://127.0.0.1 cleanly.
    const loopbackTestRes = await session.apiClient.POST(
      '/api/v1/sync/connections/calendar-feed/test',
      {
        body: { url: `webcal://127.0.0.1:${localFeedPort}/team.ics` },
      },
    );
    assert.equal(loopbackTestRes.response.status, 422);
    assert.equal((loopbackTestRes.error as ProblemBody | undefined)?.code, 'invalid_feed_url');
    assert.equal(
      localFeedRequests,
      0,
      'Outpost outbound SSRF policy must never dial loopback feed servers',
    );

    // 3b. A syntactically valid webcal:// URL on RFC 2606 .invalid passes FeedURL
    //     normalization (webcal:// -> https://), authenticates over OAuth Bearer, and
    //     executes FetchFeed hermetically without touching the public internet.
    const webcalUrl = 'webcal://feed.example.invalid/team-schedule.ics';
    const feedTestRes = await session.apiClient.POST(
      '/api/v1/sync/connections/calendar-feed/test',
      {
        body: { url: webcalUrl },
      },
    );
    assert.equal(feedTestRes.response.status, 422);
    assert.equal((feedTestRes.error as ProblemBody | undefined)?.code, 'feed_test_failed');

    // 3c. Subscribe via POST /api/v1/sync/connections/calendar-feed over OAuth Bearer auth:
    //     verify 202 Accepted, Idempotency-Key replay, 422 payload mismatch, Sync Connection +
    //     Calendar creation with webcal:// -> https:// canonical origin, and background job completion.
    const subKey = newIdempotencyKey();
    const subAccepted = await subscribeCalendarFeed(
      session.apiClient,
      {
        url: webcalUrl,
        name: 'Wave 5 Webcal Schedule',
      },
      subKey,
    );
    assert.ok(subAccepted.job_id, 'Expected calendar-feed subscription job_id');

    const subReplay = await subscribeCalendarFeed(
      session.apiClient,
      {
        url: webcalUrl,
        name: 'Wave 5 Webcal Schedule',
      },
      subKey,
    );
    assert.equal(subReplay.job_id, subAccepted.job_id);

    const subMismatchRes = await session.apiClient.POST('/api/v1/sync/connections/calendar-feed', {
      params: { header: { 'Idempotency-Key': subKey } },
      body: {
        url: webcalUrl,
        name: 'Different Name Reusing Key',
      },
    });
    assert.equal(subMismatchRes.response.status, 422);
    assert.equal((subMismatchRes.error as ProblemBody | undefined)?.code, 'idempotency_key_reused');

    const subJob = await waitForAsyncJobTerminal(server, session, subAccepted.job_id, t.signal);
    assert.equal(
      subJob.status,
      'failed',
      'Hermetic .invalid webcal:// subscription job must reach terminal failed state cleanly',
    );
    assert.ok(subJob.last_error, 'Expected explicit last_error on unreachable .invalid feed job');

    const connections =
      requireData(await session.apiClient.GET('/api/v1/sync/connections')).items ?? [];
    const feedConn = connections.find((conn) => conn.name === 'Wave 5 Webcal Schedule');
    assert.ok(feedConn, 'Expected ical_feed Sync Connection after webcal:// subscription');
    assert.equal(feedConn.kind, 'ical_feed');
    assert.equal(
      feedConn.origin,
      'https://feed.example.invalid',
      'Expected server to normalize webcal:// scheme to https:// origin',
    );
    assert.equal(feedConn.job_id, subAccepted.job_id);
    assert.equal(feedConn.job_status, 'failed');
    assert.equal(feedConn.state, 'error');
    assert.ok(feedConn.calendar_id, 'Expected linked read-only subscribed Calendar');

    const calendarsAfterSub =
      requireData(await session.apiClient.GET('/api/v1/calendars')).items ?? [];
    const subCalendar = calendarsAfterSub.find((cal) => cal.id === feedConn.calendar_id);
    assert.ok(subCalendar, 'Expected subscribed Calendar in GET /api/v1/calendars');
    assert.equal(subCalendar.name, 'Wave 5 Webcal Schedule');

    // Cleanly disconnect the subscription over OAuth Bearer auth.
    const disconnectPreview = requireData(
      await session.apiClient.GET('/api/v1/sync/connections/{id}/disconnect', {
        params: { path: { id: feedConn.id } },
      }),
    );
    const disconnectRes = await session.apiClient.POST('/api/v1/sync/connections/{id}/disconnect', {
      params: { path: { id: feedConn.id } },
      body: {
        expected_events: disconnectPreview.events,
        expected_contacts: disconnectPreview.contacts,
        keep_copies: false,
      },
    });
    assert.equal(disconnectRes.response.status, 204);
  });
});
