import { MOBILE_CAPABILITIES } from '../auth/capabilities';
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
});
