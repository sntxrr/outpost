import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import { openCacheDatabase } from '../storage/cache-db';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { getOfflineNoteText, upsertNotesOfflineText } from '../storage/search-index';
import { createNotesQueueHarness, json, problem } from './notes-queue-test-harness';
import {
  NOTE_QUEUE_ERROR_CODES,
  SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS,
  confirmExpiredScratchpadAppend,
  enqueueNoteDelete,
  enqueueNotePin,
  enqueueNoteRetitle,
  enqueueNoteSave,
  enqueueScratchpadAppend,
  enqueueScratchpadSave,
  isHeldScratchpadAppend24hItem,
  resolveNoteConflictOverwrite,
} from './notes-replay-rules';

describe('Notes replay rules', () => {
  it('replays two chained offline Scratchpad edits without a false conflict against its own first edit', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let serverContent = 'Loaded text';
      let serverEtag = '"s1"';
      harness.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/scratchpad') {
          return problem(500, 'unexpected_request');
        }
        if (method === 'GET') {
          return json({ content: serverContent, etag: serverEtag }, 200, {
            ETag: serverEtag,
          });
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'precondition_failed');
        }
        serverContent = (sent.body as { content: string }).content;
        serverEtag = `"s${Number(serverEtag.slice(2, -1)) + 1}"`;
        return json({ content: serverContent, etag: serverEtag }, 200, {
          ETag: serverEtag,
        });
      });
      // The editor only knows the ETag it loaded; both edits queue while offline.
      await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s1"',
        content: 'First edit',
      });
      await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s1"',
        content: 'Second edit',
      });

      const snapshot = await harness.engine.flush();
      expect(snapshot.counts.total).toBe(0);
      expect(serverContent).toBe('Second edit');
    } finally {
      await harness.cleanup();
    }
  });

  it('keeps a loaded ETag for a Note edit queued behind a Pin, which never changes the ETag', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_1/pin' && method === 'PUT') {
          return new Response(null, { status: 204 });
        }
        if (pathname === '/api/v1/notes/nte_1' && method === 'PUT') {
          return json({ id: 'nte_1', etag: '"e2"', content: 'Edited' }, 200, {
            ETag: '"e2"',
          });
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNotePin(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
        pinned: true,
      });
      const save = await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
        ifMatch: '"e1"',
        content: 'Edited',
      });
      expect(save.ifMatch).toBe('"e1"');

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(
        harness.requests.find((req) => req.method === 'PUT' && req.url.endsWith('/nte_1'))?.ifMatch,
      ).toBe('"e1"');
    } finally {
      await harness.cleanup();
    }
  });

  it('parks a rename whose 412 it cannot explain instead of overwriting a rename made elsewhere', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_1' && method === 'PATCH') {
          return problem(412, 'precondition_failed');
        }
        if (pathname === '/api/v1/notes/nte_1' && method === 'GET') {
          return json(
            {
              id: 'nte_1',
              etag: '"e9"',
              title: 'Renamed on laptop',
              content: 'x',
            },
            200,
            {
              ETag: '"e9"',
            },
          );
        }
        return problem(500, 'unexpected_request');
      });
      // No baseTitle: the device can't prove the title is still the one it started from.
      const rename = await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
        ifMatch: '"e1"',
        title: 'Renamed on phone',
      });

      await harness.engine.flush();
      const item = harness.engine.getSnapshot().items.find((row) => row.id === rename.id);
      expect(item?.status).toBe('conflict');
      expect(item?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.RETITLE_CONFLICT);
      expect(harness.requests.filter((req) => req.method === 'PATCH')).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it('treats a rename the server already shows (ignoring the .md suffix) as done', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_1' && method === 'PATCH') {
          return problem(412, 'precondition_failed');
        }
        if (pathname === '/api/v1/notes/nte_1' && method === 'GET') {
          return json({ id: 'nte_1', etag: '"e9"', title: 'Trip', content: 'x' }, 200, {
            ETag: '"e9"',
          });
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
        ifMatch: '"e1"',
        title: 'Trip.md',
        baseTitle: 'Old',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('starts the delete over when the S3 Trash job record is gone (404)', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let trashPosts = 0;
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
          trashPosts += 1;
          // First attempt queues a job; once restarted, the Note is already in Trash.
          return trashPosts === 1
            ? json({ job_id: 'job_pruned' }, 202, {
                Location: '/api/v1/jobs/job_pruned',
              })
            : problem(404, 'not_found');
        }
        if (pathname === '/api/v1/jobs/job_pruned') {
          return problem(404, 'not_found');
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNoteDelete(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(trashPosts).toBe(2);
      expect(
        harness.requests.filter((req) => req.url.endsWith('/api/v1/jobs/job_pruned')),
      ).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it('keeps polling the stored S3 job after a token refresh instead of sending a second Trash request', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let trashPosts = 0;
      let jobPolls = 0;
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
          trashPosts += 1;
          return json({ job_id: 'job_1' }, 202, {
            Location: '/api/v1/jobs/job_1',
          });
        }
        if (pathname === '/api/v1/jobs/job_1') {
          jobPolls += 1;
          return jobPolls === 1
            ? problem(401, 'unauthorized')
            : json({ id: 'job_1', status: 'succeeded' });
        }
        return problem(500, 'unexpected_request');
      });
      await enqueueNoteDelete(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_1',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(trashPosts).toBe(1);
      expect(jobPolls).toBe(2);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays a queued Scratchpad append within 24 hours with its persisted Idempotency-Key (#1241)', async () => {
    const harness = await createNotesQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.SCRATCHPAD_APPEND],
    });
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad/append' && method === 'POST') {
          return json({ content: 'Existing\nShared link', etag: '"sp2"' }, 200, { ETag: '"sp2"' });
        }
        return problem(500, 'unexpected_request');
      });

      const key = '550e8400-e29b-41d4-a716-446655440000';
      await enqueueScratchpadAppend(harness.engine, {
        text: 'Shared link',
        idempotencyKey: key,
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(harness.requests).toHaveLength(1);
      expect(harness.requests[0]).toEqual(
        expect.objectContaining({
          method: 'POST',
          idempotencyKey: key,
          body: { text: 'Shared link' },
        }),
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('enforces the 24-hour confirmation rule on queued Scratchpad appends and replays only after explicit user confirmation (#1241)', async () => {
    const harness = await createNotesQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.SCRATCHPAD_APPEND],
    });
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad/append' && method === 'POST') {
          return json({ content: 'Existing\nOld shared note', etag: '"sp3"' }, 200, { ETag: '"sp3"' });
        }
        return problem(500, 'unexpected_request');
      });

      // Case 1: Queued and then sits offline for >= 24 hours before flushing.
      const agedInQueue = await enqueueScratchpadAppend(harness.engine, {
        text: 'Old shared note',
        idempotencyKey: '550e8400-e29b-41d4-a716-446655440001',
      });
      harness.advanceMs(SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS);

      const heldSnap = await harness.engine.flush();
      expect(harness.requests).toHaveLength(0);
      const heldRecord = heldSnap.items.find((row) => row.id === agedInQueue.id);
      expect(heldRecord?.status).toBe('waiting_user');
      expect(heldRecord?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_APPEND_EXPIRED_24H);
      expect(heldRecord ? isHeldScratchpadAppend24hItem(heldRecord) : false).toBe(true);

      // Explicit user confirmation allows replay immediately.
      await confirmExpiredScratchpadAppend(harness.engine, agedInQueue.id, harness.nowIso());
      const flushedSnap = await harness.engine.flush();
      expect(flushedSnap.counts.total).toBe(0);
      expect(harness.requests).toHaveLength(1);
      expect(harness.requests[0]?.body).toEqual({ text: 'Old shared note' });

      // Case 2: Captured in Share Extension >= 24h earlier before foreground ingestion.
      const staleCapturedAt = new Date(
        Date.parse(harness.nowIso()) - SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS - 60_000,
      ).toISOString();
      const staleCapture = await enqueueScratchpadAppend(harness.engine, {
        text: 'Stale share capture',
        capturedAt: staleCapturedAt,
        idempotencyKey: '550e8400-e29b-41d4-a716-446655440002',
      });
      const heldStaleSnap = await harness.engine.flush();
      expect(harness.requests).toHaveLength(1);
      const staleRow = heldStaleSnap.items.find((row) => row.id === staleCapture.id);
      expect(staleRow?.status).toBe('waiting_user');
      expect(staleRow?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_APPEND_EXPIRED_24H);
    } finally {
      await harness.cleanup();
    }
  });

  it('holds Scratchpad append as capability_required when the server lacks scratchpad_append (#1241)', async () => {
    const harness = await createNotesQueueHarness({
      capabilities: [],
    });
    try {
      const queued = await enqueueScratchpadAppend(harness.engine, {
        text: 'Needs 1.0.5',
      });
      const snap = await harness.engine.flush();
      expect(harness.requests).toHaveLength(0);
      const item = snap.items.find((row) => row.id === queued.id);
      expect(item?.status).toBe('waiting_user');
      expect(item?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_SCRATCHPAD_APPEND);
      expect(item?.lastError).toMatch(/1\.0\.5/);
    } finally {
      await harness.cleanup();
    }
  });

  it('silently 3-way merges non-overlapping offline Note edits on 412, writes through to cache.db, and chains trailing saves without clobbering remote lines (#1331)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-replay-merge-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const harness = await createNotesQueueHarness({ cacheStore });
    try {
      await upsertNotesOfflineText(cacheStore, [
        {
          noteId: 'nte_merge',
          title: 'Plan',
          name: 'Plan.md',
          path: 'Notes/Plan.md',
          relPath: 'Plan.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          pinned: true,
          tags: ['project'],
          content: 'Line 1\nLine 2\nLine 3\nLine 4',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      // Another device edited Line 2 while phone was offline.
      let serverContent = 'Line 1\nLine 2 (web)\nLine 3\nLine 4';
      let serverEtag = '"e2"';
      harness.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/nte_merge') {
          return problem(500, 'unexpected_request');
        }
        if (method === 'GET') {
          return json(
            {
              id: 'nte_merge',
              title: 'Plan',
              name: 'Plan.md',
              path: 'Notes/Plan.md',
              rel_path: 'Plan.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: serverContent,
              etag: serverEtag,
              modified_at: '2026-12-20T09:05:00Z',
              size_bytes: serverContent.length,
            },
            200,
            { ETag: serverEtag },
          );
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'version_conflict');
        }
        serverContent = (sent.body as { content: string }).content;
        serverEtag = `"e${Number(serverEtag.slice(2, -1)) + 1}"`;
        return json(
          {
            id: 'nte_merge',
            title: 'Plan',
            name: 'Plan.md',
            path: 'Notes/Plan.md',
            rel_path: 'Plan.md',
            parent_id: 'itm_root',
            note_folder_id: 'itm_root',
            in_note_folder: true,
            etag: serverEtag,
            modified_at: '2026-12-20T09:06:00Z',
            size_bytes: serverContent.length,
          },
          200,
          { ETag: serverEtag },
        );
      });

      // Two chained offline saves on the phone editing Line 1, then Line 4.
      await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_merge',
        ifMatch: '"e1"',
        baseContent: 'Line 1\nLine 2\nLine 3\nLine 4',
        content: 'Line 1 (phone)\nLine 2\nLine 3\nLine 4',
        title: 'Plan',
      });
      await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_merge',
        ifMatch: '"e1"',
        baseContent: 'Line 1 (phone)\nLine 2\nLine 3\nLine 4',
        content: 'Line 1 (phone)\nLine 2\nLine 3\nLine 4 (phone)',
        title: 'Plan',
      });

      const snap = await harness.engine.flush();
      expect(snap.counts.total).toBe(0);
      expect(serverContent).toBe('Line 1 (phone)\nLine 2 (web)\nLine 3\nLine 4 (phone)');
      expect(await harness.notesStagingStore.listConflicts()).toEqual([]);

      // Write-through updated cache.db with the merged content & fresh ETag while preserving pinned.
      const cached = await getOfflineNoteText(cacheStore, 'nte_merge');
      expect(cached?.content).toBe('Line 1 (phone)\nLine 2 (web)\nLine 3\nLine 4 (phone)');
      expect(cached?.etag).toBe(serverEtag);
      expect(cached?.pinned).toBe(true);
    } finally {
      await harness.cleanup();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('parks a Note conflict only when both sides modified the same line, and does not silently merge an explicit Overwrite against a third edit (#1331)', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let serverContent = 'Line 1 (web)\nLine 2';
      let serverEtag = '"e2"';
      harness.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/nte_conflict') {
          return problem(500, 'unexpected_request');
        }
        if (method === 'GET') {
          return json(
            { id: 'nte_conflict', title: 'Plan', content: serverContent, etag: serverEtag },
            200,
            { ETag: serverEtag },
          );
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'version_conflict');
        }
        serverContent = (sent.body as { content: string }).content;
        serverEtag = `"e${Number(serverEtag.slice(2, -1)) + 1}"`;
        return json({ id: 'nte_conflict', title: 'Plan', etag: serverEtag }, 200, { ETag: serverEtag });
      });

      const saved = await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_conflict',
        ifMatch: '"e1"',
        baseContent: 'Line 1\nLine 2',
        content: 'Line 1 (phone)\nLine 2',
        title: 'Plan',
      });

      await harness.engine.flush();
      const conflicted = harness.engine.getSnapshot().items.find((row) => row.id === saved.id);
      expect(conflicted?.status).toBe('conflict');
      expect(conflicted?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.CONTENT_CONFLICT);

      // User clicks Overwrite, but a third device edits Line 2 before the overwrite reaches the server:
      // explicit Overwrite must NOT silently merge — it must park a fresh conflict.
      await resolveNoteConflictOverwrite(harness.engine, harness.notesStagingStore, saved.id);
      serverContent = 'Line 1 (web)\nLine 2 (ipad)';
      serverEtag = '"e3"';

      await harness.engine.flush();
      const reconflicted = harness.engine.getSnapshot().items.find((row) => row.id === saved.id);
      expect(reconflicted?.status).toBe('conflict');
      const stored = await harness.notesStagingStore.getConflictByPendingChangeId(saved.id);
      expect(stored?.serverContent).toBe('Line 1 (web)\nLine 2 (ipad)');
    } finally {
      await harness.cleanup();
    }
  });

  it('silently 3-way merges non-overlapping offline Scratchpad edits on 412 and writes through to cache.db, while parking overlapping edits (#1331)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-scratchpad-replay-merge-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const harness = await createNotesQueueHarness({ cacheStore });
    try {
      let serverContent = 'Top\nMiddle\nBottom (laptop)';
      let serverEtag = '"s2"';
      harness.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/scratchpad') {
          return problem(500, 'unexpected_request');
        }
        if (method === 'GET') {
          return json({ content: serverContent, etag: serverEtag }, 200, { ETag: serverEtag });
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'precondition_failed');
        }
        serverContent = (sent.body as { content: string }).content;
        serverEtag = `"s${Number(serverEtag.slice(2, -1)) + 1}"`;
        return json({ content: serverContent, etag: serverEtag, updated_at: '2026-12-20T09:10:00Z' }, 200, {
          ETag: serverEtag,
        });
      });

      await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s1"',
        baseContent: 'Top\nMiddle\nBottom',
        content: 'Top (phone)\nMiddle\nBottom',
      });

      const mergedSnap = await harness.engine.flush();
      expect(mergedSnap.counts.total).toBe(0);
      expect(serverContent).toBe('Top (phone)\nMiddle\nBottom (laptop)');
      const cachedDoc = await cacheStore.getValue<{ content: string; etag: string }>('notes.scratchpad.document');
      expect(cachedDoc).toMatchObject({
        content: 'Top (phone)\nMiddle\nBottom (laptop)',
        etag: '"s3"',
      });

      // Now both sides edit the same line -> parks scratchpad_content_conflict.
      serverContent = 'Top (laptop-2)\nMiddle\nBottom (laptop)';
      serverEtag = '"s4"';
      const conflicting = await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s3"',
        baseContent: 'Top (phone)\nMiddle\nBottom (laptop)',
        content: 'Top (phone-2)\nMiddle\nBottom (laptop)',
      });
      await harness.engine.flush();
      const item = harness.engine.getSnapshot().items.find((row) => row.id === conflicting.id);
      expect(item?.status).toBe('conflict');
      expect(item?.lastErrorCode).toBe(NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_CONFLICT);
    } finally {
      await harness.cleanup();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('offline rename after 412 with a remote body edit updates cache.db with the fetched server body instead of pairing old text with the new ETag (M1)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-replay-rename-m1-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const harness = await createNotesQueueHarness({ cacheStore });
    try {
      await upsertNotesOfflineText(cacheStore, [
        {
          noteId: 'nte_rename',
          title: 'Old Name',
          name: 'Old Name.md',
          path: 'Notes/Old Name.md',
          relPath: 'Old Name.md',
          parentId: 'itm_root',
          noteFolderId: 'itm_root',
          inNoteFolder: true,
          content: 'Stale cached body',
          etag: '"e1"',
          modifiedAt: '2026-12-20T08:00:00Z',
        },
      ]);

      let serverEtag = '"e2"';
      const serverBody = 'Updated body on laptop #fresh';
      harness.setFetchHandler((pathname, method) => {
        if (pathname !== '/api/v1/notes/nte_rename') return problem(500, 'unexpected_request');
        if (method === 'GET') {
          return json(
            {
              id: 'nte_rename',
              title: 'Old Name',
              name: 'Old Name.md',
              path: 'Notes/Old Name.md',
              rel_path: 'Old Name.md',
              parent_id: 'itm_root',
              note_folder_id: 'itm_root',
              in_note_folder: true,
              content: serverBody,
              etag: serverEtag,
              modified_at: '2026-12-20T09:00:00Z',
            },
            200,
            { ETag: serverEtag },
          );
        }
        const sent = harness.requests.at(-1)!;
        if (sent.ifMatch !== serverEtag) {
          return problem(412, 'version_conflict');
        }
        serverEtag = '"e3"';
        // PATCH without link rewrites omits `content` (matching internal/drive/notes.go).
        return json(
          {
            id: 'nte_rename',
            title: 'New Name',
            name: 'New Name.md',
            path: 'Notes/New Name.md',
            rel_path: 'New Name.md',
            parent_id: 'itm_root',
            note_folder_id: 'itm_root',
            in_note_folder: true,
            etag: serverEtag,
            modified_at: '2026-12-20T09:05:00Z',
          },
          200,
          { ETag: serverEtag },
        );
      });

      await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_rename',
        ifMatch: '"e1"',
        baseTitle: 'Old Name',
        title: 'New Name',
      });

      expect((await harness.engine.flush()).counts.total).toBe(0);
      const cached = await getOfflineNoteText(cacheStore, 'nte_rename');
      expect(cached?.title).toBe('New Name');
      expect(cached?.content).toBe(serverBody);
      expect(cached?.etag).toBe('"e3"');
      expect(cached?.tags).toContain('fresh');
    } finally {
      await harness.cleanup();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
