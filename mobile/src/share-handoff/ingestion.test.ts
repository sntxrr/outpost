import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { AuthSessionState } from '../core/contracts';
import { createDurableIntakeStore } from '../imports/intake-storage';
import type { ImportSheetRequest } from '../imports/import-bus';
import type { ComposerSeed } from '../navigation/composer-bus';
import { createExternalIntentCoordinator } from '../navigation/external-intent-coordinator';
import { buildOutpostOpenUrl, type WorkspaceLinkTarget } from '../navigation/link-router';
import { createDriveFolderSnapshotPublisher } from './drive-folder-snapshot';
import {
  NOTE_PENDING_ACTIONS,
  NOTE_QUEUE_ERROR_CODES,
  SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS,
  TASK_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerNoteReplayRules,
  registerTaskReplayRules,
} from '../queue';
import type { DriveTransferManager, EnqueueDriveUploadInput } from '../screens/drive/drive-transfer-manager';
import {
  createDurableNotesStagingStore,
  createDurableUploadJobsStore,
  createDurableWave2StagingStore,
  openDurableDatabase,
  type UploadJob,
} from '../storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../storage/node-sqlite-adapter';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import {
  SHARE_HANDOFF_FILES_SUBDIR,
  SHARE_HANDOFF_SCHEMA_VERSION,
  type ShareHandoffCapture,
} from './schema';
import { createShareHandoffStore } from './storage';
import { createShareHandoffIngestor } from './ingestion';

const ACTIVE_SCOPE = {
  instanceUrl: 'https://outpost.example.com',
  userId: 'usr_alice',
};

function makeCapture<T extends ShareHandoffCapture>(capture: T): T {
  return capture;
}

async function createIngestionHarness(options?: {
  readonly nowIso?: string;
  readonly locked?: boolean;
}) {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-share-ingest-'));
  let nowMs = Date.parse(options?.nowIso ?? '2026-12-22T10:00:00.000Z');
  let nextTimer = 1;
  const clock: SyncClock = {
    now: () => nowMs,
    nowIso: () => new Date(nowMs).toISOString(),
    setTimeout: () => nextTimer++ as unknown as SyncTimerHandle,
    clearTimeout: () => undefined,
  };

  const filesystem = createNodeStorageFilesystem();
  const textFiles = createNodeTextFileStore();
  const handoffRootDir = path.join(tempDir, 'app-group', 'outpost-handoff');
  const pendingUploadsDir = path.join(tempDir, 'docs', 'pending-uploads');
  const intakeDir = path.join(tempDir, 'docs', 'outpost-intake');
  await filesystem.ensureDir(pendingUploadsDir);

  const durableStore = await openDurableDatabase({
    dbPath: path.join(tempDir, 'durable.db'),
    driver: createNodeSqliteDriver(),
    now: () => clock.nowIso(),
  });
  const notesStagingStore = createDurableNotesStagingStore({
    durableStore,
    now: () => clock.nowIso(),
  });
  const wave2StagingStore = createDurableWave2StagingStore({
    durableStore,
    now: () => clock.nowIso(),
  });
  const uploadJobsStore = createDurableUploadJobsStore({
    durableStore,
    now: () => clock.nowIso(),
  });
  const intakeStore = createDurableIntakeStore({
    intakeDir,
    filesystem,
    textFiles,
    readSourceText: async (uri) => {
      const normalized = uri.startsWith('file://') ? uri.slice('file://'.length) : uri;
      return textFiles.readText(normalized);
    },
    now: () => clock.nowIso(),
  });

  const registry = createPendingChangesRegistry();
  registerNoteReplayRules(registry, {
    stagingStore: notesStagingStore,
    durableStore,
    getCapabilities: () => ['scratchpad_append'],
  });
  registerTaskReplayRules(registry, {
    stagingStore: wave2StagingStore,
    durableStore,
  });

  const authState: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: ACTIVE_SCOPE.instanceUrl,
    familyId: 'oaf_share',
    userId: ACTIVE_SCOPE.userId,
    protocolStatus: 'compatible',
    capabilities: ['scratchpad_append'],
  };

  const fetchCalls: { url: string; method: string; body: unknown }[] = [];
  const queueEngine = createPendingChangesEngine({
    instanceUrl: ACTIVE_SCOPE.instanceUrl,
    durableStore,
    registry,
    authSession: {
      get state() {
        return authState;
      },
      getAccessToken: async () => 'at_test',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'at_test',
        accessExpiresAt: '2026-12-22T12:00:00.000Z',
      }),
      signOut: async () => undefined,
    },
    clock,
    // Keep offline by default during ingestion tests so rows stay inspectable until flush().
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
      fetchCalls.push({ url, method, body });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });

  const enqueuedUploads: EnqueueDriveUploadInput[] = [];
  let reconcileCount = 0;
  const fakeDriveTransferManager = {
    enqueueUpload: jest.fn(async (input: EnqueueDriveUploadInput): Promise<UploadJob> => {
      enqueuedUploads.push(input);
      const id = input.id ?? `upl_${enqueuedUploads.length}`;
      return uploadJobsStore.enqueueUploadJob({
        id,
        localRelPath: `${id}.upload`,
        targetParentId: input.parentId ?? null,
        filename: input.fileName,
        mimeType: input.mimeType ?? null,
        byteSize: input.byteSize ?? 0,
        idempotencyKey: input.idempotencyKey ?? id,
        tier: 'tus',
        status: 'queued',
        collisionPolicy: input.interactive === false ? 'keep_both' : 'create_only',
        interactive: input.interactive !== false,
      });
    }),
    reconcileNativeTransfers: jest.fn(async () => {
      reconcileCount += 1;
    }),
  } as unknown as DriveTransferManager;

  const composerSeeds: ComposerSeed[] = [];
  const openedUrls: string[] = [];
  const importRequests: ImportSheetRequest[] = [];
  let locked = options?.locked ?? false;
  let activeScope: { readonly instanceUrl: string; readonly userId: string } | null = ACTIVE_SCOPE;

  const store = createShareHandoffStore({
    handoffRootDir,
    filesystem,
    textFiles,
  });

  const ingestor = createShareHandoffIngestor({
    store,
    filesystem,
    pendingUploadsDir,
    getActiveScope: () => activeScope,
    isLocked: () => locked,
    getDurableStore: () => durableStore,
    getQueueEngine: () => queueEngine,
    getNotesStagingStore: () => notesStagingStore,
    getWave2StagingStore: () => wave2StagingStore,
    getUploadJobsStore: () => uploadJobsStore,
    getDriveTransferManager: () => fakeDriveTransferManager,
    getIntakeStore: () => intakeStore,
    openComposer: (seed) => {
      composerSeeds.push(seed);
    },
    openWorkspaceUrl: (url) => {
      openedUrls.push(url);
    },
    openImportSheet: (req) => {
      importRequests.push(req);
    },
  });

  return {
    tempDir,
    handoffRootDir,
    pendingUploadsDir,
    filesystem,
    textFiles,
    durableStore,
    uploadJobsStore,
    intakeStore,
    queueEngine,
    store,
    ingestor,
    enqueuedUploads,
    getReconcileCount: () => reconcileCount,
    composerSeeds,
    openedUrls,
    importRequests,
    fetchCalls,
    setLocked: (next: boolean) => {
      locked = next;
    },
    setActiveScope: (next: { readonly instanceUrl: string; readonly userId: string } | null) => {
      activeScope = next;
    },
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    stageFile: async (captureId: string, fileName: string, content: string): Promise<string> => {
      const dir = path.join(handoffRootDir, SHARE_HANDOFF_FILES_SUBDIR, captureId);
      await filesystem.ensureDir(dir);
      await writeFile(path.join(dir, fileName), content, 'utf8');
      return `${SHARE_HANDOFF_FILES_SUBDIR}/${captureId}/${fileName}`;
    },
    cleanup: async () => {
      await queueEngine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

describe('Share hand-off foreground ingestion (#1241)', () => {
  it('stays safely on disk while App Lock is locked or signed out, then ingests immediately after unlock', async () => {
    const h = await createIngestionHarness({ locked: true });
    try {
      const capturePath = await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_locked_1',
          instanceUrl: ACTIVE_SCOPE.instanceUrl,
          userId: ACTIVE_SCOPE.userId,
          createdAt: '2026-12-22T09:50:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440010',
          kind: 'quick_task',
          payload: { title: 'Follow up after unlock' },
        }),
      );

      // While locked: nothing ingested, file stays durably on disk.
      const lockedResult = await h.ingestor.ingestPendingCaptures();
      expect(lockedResult.skippedReason).toBe('locked');
      expect(await h.filesystem.exists(capturePath)).toBe(true);
      expect(await h.durableStore.listPendingChanges()).toHaveLength(0);

      // While signed out: nothing ingested or deleted.
      h.setLocked(false);
      h.setActiveScope(null);
      const signedOutResult = await h.ingestor.ingestPendingCaptures();
      expect(signedOutResult.skippedReason).toBe('signed_out');
      expect(await h.filesystem.exists(capturePath)).toBe(true);

      // Unlock + signed in: ingests into Pending Changes and deletes capture file.
      h.setActiveScope(ACTIVE_SCOPE);
      const unlockedResult = await h.ingestor.ingestPendingCaptures();
      expect(unlockedResult.ingested).toBe(1);
      expect(await h.filesystem.exists(capturePath)).toBe(false);

      const pending = await h.durableStore.listPendingChanges();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.action).toBe(TASK_PENDING_ACTIONS.TASK_CREATE);
      expect(pending[0]?.idempotencyKey).toBe('550e8400-e29b-41d4-a716-446655440010');
    } finally {
      await h.cleanup();
    }
  });

  it('immediately discards captures stamped for a different instanceUrl or userId along with staged files (cross-account isolation)', async () => {
    const h = await createIngestionHarness();
    try {
      const otherUserFile = await h.stageFile('cap_other_user', 'secret.pdf', 'private-bytes');
      const otherUserPath = await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_other_user',
          instanceUrl: ACTIVE_SCOPE.instanceUrl,
          userId: 'usr_bob',
          createdAt: '2026-12-22T09:51:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440011',
          kind: 'drive_upload',
          payload: {
            files: [{ relativePath: otherUserFile, fileName: 'secret.pdf', byteSize: 13 }],
          },
        }),
      );

      const otherInstancePath = await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_other_inst',
          instanceUrl: 'https://other-instance.example.com',
          userId: ACTIVE_SCOPE.userId,
          createdAt: '2026-12-22T09:52:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440012',
          kind: 'scratchpad_append',
          payload: { text: 'Wrong instance note' },
        }),
      );

      const result = await h.ingestor.ingestPendingCaptures();
      expect(result.ingested).toBe(0);
      expect(result.crossAccountDiscarded).toBe(2);

      // Both capture files and staged bytes are deleted immediately.
      expect(await h.filesystem.exists(otherUserPath)).toBe(false);
      expect(
        await h.filesystem.exists(path.join(h.handoffRootDir, otherUserFile)),
      ).toBe(false);
      expect(await h.filesystem.exists(otherInstancePath)).toBe(false);

      // Zero side effects in durable storage, uploads, composer, or imports.
      expect(await h.durableStore.listPendingChanges()).toHaveLength(0);
      expect(await h.uploadJobsStore.listUploadJobs()).toHaveLength(0);
      expect(h.composerSeeds).toHaveLength(0);
      expect(h.openedUrls).toHaveLength(0);
      expect(h.importRequests).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it('ingests all 9 capture kinds cleanly and enforces the 24h Scratchpad confirmation rule on stale captures', async () => {
    const h = await createIngestionHarness({ nowIso: '2026-12-22T10:00:00.000Z' });
    try {
      const driveRel = await h.stageFile('cap_1_drive', 'receipt.pdf', 'pdf-bytes');
      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_1_drive',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:01:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440101',
          kind: 'drive_upload',
          payload: {
            parentId: 'fld_receipts',
            files: [
              {
                relativePath: driveRel,
                fileName: 'receipt.pdf',
                mimeType: 'application/pdf',
                byteSize: 9,
              },
            ],
            nativeTransferIds: ['tx_ext_1'],
          },
        }),
      );

      // Stale Scratchpad capture (>24h old at ingestion time) -> must wait for User confirmation!
      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_2_scratchpad',
          ...ACTIVE_SCOPE,
          createdAt: new Date(
            Date.parse('2026-12-22T10:00:00.000Z') - SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS - 1_000,
          ).toISOString(),
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440102',
          kind: 'scratchpad_append',
          payload: { text: '- Stale shared snippet' },
        }),
      );

      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_3_note',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:03:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440103',
          kind: 'new_note',
          payload: { title: 'Saved Article', content: 'Summary text', parentId: 'fld_notes' },
        }),
      );

      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_4_task',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:04:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440104',
          kind: 'quick_task',
          payload: { title: 'Book flights', description: 'From Share Sheet' },
        }),
      );

      const mailRel = await h.stageFile('cap_5_mail', 'photo.jpg', 'jpeg-bytes');
      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_5_mail',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:05:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440105',
          kind: 'mail_compose',
          payload: {
            subject: 'Shared photo',
            body: 'Check this out',
            to: ['team@example.com'],
            files: [
              {
                relativePath: mailRel,
                fileName: 'photo.jpg',
                mimeType: 'image/jpeg',
                byteSize: 10,
              },
            ],
          },
        }),
      );

      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_6_url',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:06:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440106',
          kind: 'open_workspace_url',
          payload: { url: 'https://outpost.example.com/tasks/tsk_42' },
        }),
      );

      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_7_webcal',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:07:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440107',
          kind: 'webcal_subscribe',
          payload: { url: 'webcal://cal.example.org/holidays.ics', initialName: 'Holidays' },
        }),
      );

      const icsRel = await h.stageFile(
        'cap_8_ics',
        'event.ics',
        'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nSUMMARY:Lunch\nEND:VEVENT\nEND:VCALENDAR\n',
      );
      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_8_ics',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:08:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440108',
          kind: 'import_ics',
          payload: {
            file: { relativePath: icsRel, fileName: 'event.ics', mimeType: 'text/calendar' },
          },
        }),
      );

      const vcfRel = await h.stageFile(
        'cap_9_vcf',
        'alice.vcf',
        'BEGIN:VCARD\nVERSION:3.0\nFN:Alice\nEND:VCARD\n',
      );
      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_9_vcf',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:09:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440109',
          kind: 'import_vcf',
          payload: {
            file: { relativePath: vcfRel, fileName: 'alice.vcf', mimeType: 'text/vcard' },
          },
        }),
      );

      const result = await h.ingestor.ingestPendingCaptures();
      expect(result.ingested).toBe(9);
      expect(result.failed).toBe(0);
      expect(await h.store.listCaptureFiles()).toHaveLength(0);

      // Drive upload
      expect(h.getReconcileCount()).toBe(1);
      expect(h.enqueuedUploads).toHaveLength(1);
      expect(h.enqueuedUploads[0]).toEqual(
        expect.objectContaining({
          fileName: 'receipt.pdf',
          parentId: 'fld_receipts',
          interactive: false,
        }),
      );

      // Pending Changes: Scratchpad append, New Note, Quick Task
      const pending = await h.durableStore.listPendingChanges();
      expect(pending.map((row) => row.action).sort()).toEqual([
        NOTE_PENDING_ACTIONS.NOTE_CREATE,
        NOTE_PENDING_ACTIONS.SCRATCHPAD_APPEND,
        TASK_PENDING_ACTIONS.TASK_CREATE,
      ]);

      // Flush queue -> stale Scratchpad append MUST wait for user confirmation (>24h old)
      // without hitting POST /api/v1/notes/scratchpad/append!
      await h.queueEngine.start();
      const flushed = await h.queueEngine.flush();
      const scratchpadRow = flushed.items.find(
        (row) => row.action === NOTE_PENDING_ACTIONS.SCRATCHPAD_APPEND,
      );
      expect(scratchpadRow?.status).toBe('waiting_user');
      expect(scratchpadRow?.lastErrorCode).toBe(
        NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_APPEND_EXPIRED_24H,
      );
      expect(
        h.fetchCalls.some((req) => req.url.includes('/api/v1/notes/scratchpad/append')),
      ).toBe(false);

      // Mail composer received durable copy of attachment in pendingUploadsDir!
      expect(h.composerSeeds).toHaveLength(1);
      expect(h.composerSeeds[0]).toEqual(
        expect.objectContaining({
          mode: 'new',
          source: 'share',
          subject: 'Shared photo',
          body: 'Check this out',
          to: [{ email: 'team@example.com' }],
        }),
      );
      const copiedMailPath = h.composerSeeds[0]?.attachments?.[0]?.uri.replace(/^file:\/\//, '');
      expect(copiedMailPath).toBeTruthy();
      expect(await h.filesystem.exists(copiedMailPath!)).toBe(true);
      // Original handoff file was cleaned up!
      expect(await h.filesystem.exists(path.join(h.handoffRootDir, mailRel))).toBe(false);

      // Promoted Workspace URL -> canonical Outpost deep link
      expect(h.openedUrls).toEqual([
        buildOutpostOpenUrl('/tasks/tsk_42', { instanceUrl: ACTIVE_SCOPE.instanceUrl }),
      ]);

      // Webcal + .ics + .vcf import sheets
      expect(h.importRequests).toHaveLength(3);
      expect(h.importRequests[0]).toEqual({
        kind: 'webcal',
        url: 'webcal://cal.example.org/holidays.ics',
        initialName: 'Holidays',
      });
      expect(h.importRequests[1]?.kind).toBe('ics');
      expect(h.importRequests[2]?.kind).toBe('vcf');
    } finally {
      await h.cleanup();
    }
  });

  it('deletes capture files ONLY after durable SQLite commit and deduplicates idempotently on restart after crash', async () => {
    const h = await createIngestionHarness();
    try {
      const capturePath = await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_crash_safe',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:55:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440200',
          kind: 'scratchpad_append',
          payload: { text: 'Important note' },
        }),
      );

      // 1. Simulate SQLite failure BEFORE commit: capture file MUST stay on disk!
      const enqueueSpy = jest
        .spyOn(h.queueEngine, 'enqueue')
        .mockRejectedValueOnce(new Error('SQLITE_BUSY'));

      const failedPass = await h.ingestor.ingestPendingCaptures();
      expect(failedPass.failed).toBe(1);
      expect(await h.filesystem.exists(capturePath)).toBe(true);
      expect(await h.durableStore.listPendingChanges()).toHaveLength(0);
      enqueueSpy.mockRestore();

      // 2. Simulate crash AFTER durable SQLite commit and BEFORE capture file deletion:
      const deleteSpy = jest
        .spyOn(h.store, 'deleteCaptureEntry')
        .mockRejectedValueOnce(new Error('Simulated crash before delete'));

      const crashPass = await h.ingestor.ingestPendingCaptures();
      expect(crashPass.failed).toBe(1);
      expect(await h.filesystem.exists(capturePath)).toBe(true);
      expect(await h.durableStore.listPendingChanges()).toHaveLength(1);
      deleteSpy.mockRestore();

      // 3. Restart / retry ingestion: deduplicates cleanly without creating a 2nd row, then deletes file!
      const recoveryPass = await h.ingestor.ingestPendingCaptures();
      expect(recoveryPass.ingested).toBe(1);
      expect(recoveryPass.failed).toBe(0);
      expect(await h.filesystem.exists(capturePath)).toBe(false);
      expect(await h.durableStore.listPendingChanges()).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it('routes promoted https:// open_workspace_url captures through a real ExternalIntentCoordinator into openTarget', async () => {
    const h = await createIngestionHarness();
    try {
      const openedTargets: WorkspaceLinkTarget[] = [];
      const navigatedApps: string[] = [];
      const results: string[] = [];

      const coordinator = createExternalIntentCoordinator({
        linking: null,
        getAuthState: () => ({
          status: 'signed_in',
          instanceUrl: ACTIVE_SCOPE.instanceUrl,
        }),
        navigateToApp: (appId) => {
          navigatedApps.push(appId);
        },
        openTarget: (target) => {
          openedTargets.push(target);
        },
        onResult: (result) => {
          results.push(result.status);
        },
      });

      const realWiredIngestor = createShareHandoffIngestor({
        store: h.store,
        filesystem: h.filesystem,
        pendingUploadsDir: h.pendingUploadsDir,
        getActiveScope: () => ACTIVE_SCOPE,
        isLocked: () => false,
        getDurableStore: () => h.durableStore,
        getQueueEngine: () => h.queueEngine,
        getNotesStagingStore: () => null,
        getWave2StagingStore: () => null,
        getUploadJobsStore: () => h.uploadJobsStore,
        getDriveTransferManager: () => null,
        getIntakeStore: () => h.intakeStore,
        openComposer: () => undefined,
        openWorkspaceUrl: async (url) => {
          await coordinator.handleUrl(url, { source: 'manual' });
        },
        openImportSheet: () => undefined,
      });

      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_promoted_task',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:56:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440301',
          kind: 'open_workspace_url',
          payload: {
            url: 'https://outpost.example.com/tasks/T-01',
            path: '/tasks/T-01',
          },
        }),
      );

      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_promoted_mail_no_path',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:57:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440302',
          kind: 'open_workspace_url',
          payload: {
            url: 'https://outpost.example.com/mail/threads/thr_99?account_id=acc_1#bottom',
          },
        }),
      );

      const summary = await realWiredIngestor.ingestPendingCaptures();
      expect(summary.ingested).toBe(2);
      expect(results).toEqual(['opened_item', 'opened_item']);
      expect(openedTargets).toEqual([
        expect.objectContaining({ kind: 'task', appId: 'tasks', id: 'T-01' }),
        expect.objectContaining({
          kind: 'email-thread',
          appId: 'email',
          id: 'thr_99',
          accountId: 'acc_1',
        }),
      ]);
      expect(navigatedApps).toEqual([]);
      coordinator.dispose();
    } finally {
      await h.cleanup();
    }
  });

  it('persists lastUsedFolderId via onDriveUploadFolderUsed for both folder and root Share Sheet Drive uploads', async () => {
    const h = await createIngestionHarness();
    try {
      let persistedSnapshot: {
        instanceUrl: string;
        userId?: string;
        updatedAt: string;
        lastUsedFolderId: string | null;
        folders: { id: string; parentId: string | null; name: string }[];
      } | null = {
        instanceUrl: ACTIVE_SCOPE.instanceUrl,
        userId: ACTIVE_SCOPE.userId,
        updatedAt: '2026-12-22T09:00:00.000Z',
        lastUsedFolderId: null,
        folders: [{ id: 'fld_receipts', parentId: null, name: 'Receipts' }],
      };

      const publisher = createDriveFolderSnapshotPublisher({
        readSnapshot: async () => persistedSnapshot,
        writeSnapshot: async (next) => {
          persistedSnapshot = next
            ? {
                instanceUrl: next.instanceUrl,
                ...(next.userId !== undefined ? { userId: next.userId } : {}),
                updatedAt: next.updatedAt,
                lastUsedFolderId: next.lastUsedFolderId ?? null,
                folders: next.folders.map((f) => ({
                  id: f.id,
                  parentId: f.parentId ?? null,
                  name: f.name,
                })),
              }
            : null;
        },
      });

      const ingestorWithFolderTracking = createShareHandoffIngestor({
        store: h.store,
        filesystem: h.filesystem,
        pendingUploadsDir: h.pendingUploadsDir,
        getActiveScope: () => ACTIVE_SCOPE,
        isLocked: () => false,
        getDurableStore: () => h.durableStore,
        getQueueEngine: () => h.queueEngine,
        getNotesStagingStore: () => null,
        getWave2StagingStore: () => null,
        getUploadJobsStore: () => h.uploadJobsStore,
        getDriveTransferManager: () => ({
          enqueueUpload: jest.fn(async (input: EnqueueDriveUploadInput) =>
            h.uploadJobsStore.enqueueUploadJob({
              id: input.id ?? 'upl_folder_test',
              localRelPath: 'upl.bin',
              targetParentId: input.parentId ?? null,
              filename: input.fileName,
              mimeType: input.mimeType ?? null,
              byteSize: input.byteSize ?? 0,
              idempotencyKey: input.idempotencyKey ?? 'idem_1',
              tier: 'tus',
              status: 'queued',
              collisionPolicy: 'keep_both',
              interactive: false,
            }),
          ),
          reconcileNativeTransfers: jest.fn(async () => undefined),
        } as unknown as DriveTransferManager),
        getIntakeStore: () => h.intakeStore,
        openComposer: () => undefined,
        openWorkspaceUrl: () => undefined,
        openImportSheet: () => undefined,
        onDriveUploadFolderUsed: async (parentId, scope) => {
          await publisher.recordLastUsedFolderId(scope, parentId);
        },
      });

      const fileA = await h.stageFile('cap_folder_set', 'invoice.pdf', 'pdf');
      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_folder_set',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:58:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440303',
          kind: 'drive_upload',
          payload: {
            parentId: 'fld_receipts',
            files: [{ relativePath: fileA, fileName: 'invoice.pdf', byteSize: 3 }],
          },
        }),
      );

      await ingestorWithFolderTracking.ingestPendingCaptures();
      expect(persistedSnapshot?.lastUsedFolderId).toBe('fld_receipts');

      const fileB = await h.stageFile('cap_folder_root', 'root.txt', 'txt');
      await h.store.writeCapture(
        makeCapture({
          schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
          captureId: 'cap_folder_root',
          ...ACTIVE_SCOPE,
          createdAt: '2026-12-22T09:59:00.000Z',
          idempotencyKey: '550e8400-e29b-41d4-a716-446655440304',
          kind: 'drive_upload',
          payload: {
            parentId: null,
            files: [{ relativePath: fileB, fileName: 'root.txt', byteSize: 3 }],
          },
        }),
      );

      await ingestorWithFolderTracking.ingestPendingCaptures();
      expect(persistedSnapshot?.lastUsedFolderId).toBeNull();
    } finally {
      await h.cleanup();
    }
  });
});
