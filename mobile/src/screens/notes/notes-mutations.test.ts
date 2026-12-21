import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createNotesQueueHarness, type NotesQueueHarness } from '@/queue/notes-queue-test-harness';
import { NOTE_PENDING_ACTIONS, enqueueNoteCreate } from '@/queue/notes-replay-rules';

import {
  duplicateNote,
  renameNote,
  setNotesPinned,
  trashNotes,
  type NotesMutationContext,
} from './notes-mutations';
import type { NoteListItem } from './notes-queries';

function listItem(id: string, title: string): NoteListItem {
  return {
    id,
    title,
    name: `${title}.md`,
    path: `Notes/${title}.md`,
    relPath: `${title}.md`,
    parentId: null,
    noteFolderId: null,
    pinned: false,
    modifiedAt: '2026-12-20T09:00:00Z',
    preview: '',
    tags: [],
    sizeBytes: 0,
  };
}

describe('Notes list actions on a Note still only on this device', () => {
  let harness: NotesQueueHarness;
  let onlineRequests: string[];
  let ctx: NotesMutationContext;

  beforeEach(async () => {
    harness = await createNotesQueueHarness();
    onlineRequests = [];
    ctx = {
      // Online: anything sent straight to the server is recorded and fails the test below.
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async (input: Request | string | URL) => {
          onlineRequests.push(String(input instanceof Request ? input.url : input));
          return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
      isOffline: false,
      queueEngine: harness.engine,
      stagingStore: harness.notesStagingStore,
      cacheStore: null,
      queryClient: new QueryClient(),
    };
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('pins and deletes a local_note_ through its queued create instead of sending the local ID', async () => {
    const { localNoteId } = await enqueueNoteCreate(harness.engine, harness.notesStagingStore, {
      title: 'Groceries',
      content: 'Milk',
    });
    const note = listItem(localNoteId, 'Groceries');

    await expect(setNotesPinned(ctx, [note], true)).resolves.toEqual({ queued: true });
    const pins = (await harness.engine.refreshSnapshot()).items.filter(
      (item) => item.action === NOTE_PENDING_ACTIONS.NOTE_PIN,
    );
    expect(pins).toHaveLength(1);
    expect(pins[0]!.payload).toMatchObject({ localNoteId, pinned: true });
    expect(pins[0]!.payload).not.toHaveProperty('serverNoteId');

    const outcome = await trashNotes(ctx, [note], { confirmedShares: true, cachedActiveShareCounts: new Map() });
    expect(outcome.kind).toBe('queued');
    expect(onlineRequests).toEqual([]);
  });

  it('duplicates a note online by copying its content with auto_number and Idempotency-Key', async () => {
    const requests: { method: string; path: string; body: unknown; idempotencyKey: string | null }[] = [];
    const onlineCtx: NotesMutationContext = {
      ...ctx,
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async (input: Request | string | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(String(input), init);
          const url = new URL(req.url);
          const text = await req.clone().text();
          requests.push({
            method: req.method,
            path: url.pathname,
            body: text ? JSON.parse(text) : undefined,
            idempotencyKey: req.headers.get('Idempotency-Key'),
          });
          if (req.method === 'GET' && url.pathname === '/api/v1/notes/nte_plan') {
            return new Response(
              JSON.stringify({
                id: 'nte_plan',
                title: 'Launch plan',
                name: 'Launch plan.md',
                path: 'Notes/Work/Launch plan.md',
                rel_path: 'Work/Launch plan.md',
                parent_id: 'itm_work',
                note_folder_id: 'itm_root',
                in_note_folder: true,
                content: '# Launch plan\n\nBody #work\n',
                etag: '"v1"',
                modified_at: '2026-12-20T09:00:00Z',
                size_bytes: 26,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"v1"' } },
            );
          }
          if (req.method === 'POST' && url.pathname === '/api/v1/notes') {
            return new Response(
              JSON.stringify({
                id: 'nte_plan_copy',
                title: 'Launch plan copy',
                name: 'Launch plan copy.md',
                path: 'Notes/Work/Launch plan copy.md',
                rel_path: 'Work/Launch plan copy.md',
                parent_id: 'itm_work',
                note_folder_id: 'itm_root',
                in_note_folder: true,
                content: '# Launch plan\n\nBody #work\n',
                etag: '"v1"',
                modified_at: '2026-12-20T09:01:00Z',
                size_bytes: 26,
              }),
              { status: 201, headers: { 'Content-Type': 'application/json', ETag: '"v1"' } },
            );
          }
          return new Response(JSON.stringify({ title: 'not found' }), { status: 404 });
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
    };

    const created = await duplicateNote(onlineCtx, listItem('nte_plan', 'Launch plan'));
    expect(created.id).toBe('nte_plan_copy');
    const post = requests.find((r) => r.method === 'POST' && r.path === '/api/v1/notes')!;
    expect(post.idempotencyKey).toBeTruthy();
    expect(post.body).toEqual({
      parent_id: 'itm_work',
      name: 'Launch plan copy.md',
      content: '# Launch plan\n\nBody #work\n',
      auto_number: true,
    });
  });

  it('renames a note online via PATCH and queues notes.note.retitle offline', async () => {
    const patched: { path: string; body: unknown }[] = [];
    const onlineCtx: NotesMutationContext = {
      ...ctx,
      apiClient: createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        fetch: async (input: Request | string | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(String(input), init);
          const url = new URL(req.url);
          const text = await req.clone().text();
          patched.push({ path: url.pathname, body: text ? JSON.parse(text) : undefined });
          return new Response(
            JSON.stringify({ id: 'nte_plan', title: 'Q1 Roadmap', name: 'Q1 Roadmap.md' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
        auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
      }),
    };

    const onlineRes = await renameNote(onlineCtx, listItem('nte_plan', 'Launch plan'), 'Q1 Roadmap');
    expect(onlineRes).toEqual({ changed: true, queued: false, title: 'Q1 Roadmap' });
    expect(patched).toEqual([{ path: '/api/v1/notes/nte_plan', body: { name: 'Q1 Roadmap.md' } }]);

    const unchangedRes = await renameNote(onlineCtx, listItem('nte_plan', 'Launch plan'), 'Launch plan');
    expect(unchangedRes).toEqual({ changed: false, queued: false, title: 'Launch plan' });
    expect(patched).toHaveLength(1);

    const offlineRes = await renameNote(
      { ...ctx, isOffline: true },
      listItem('nte_plan', 'Launch plan'),
      'Offline Name',
    );
    expect(offlineRes).toEqual({ changed: true, queued: true, title: 'Offline Name' });
    const retitles = (await harness.engine.refreshSnapshot()).items.filter(
      (item) => item.action === NOTE_PENDING_ACTIONS.NOTE_RETITLE,
    );
    expect(retitles).toHaveLength(1);
    expect(retitles[0]!.payload).toMatchObject({ serverNoteId: 'nte_plan', title: 'Offline Name' });
  });
});
