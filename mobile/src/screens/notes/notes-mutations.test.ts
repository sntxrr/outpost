import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createNotesQueueHarness, type NotesQueueHarness } from '@/queue/notes-queue-test-harness';
import { NOTE_PENDING_ACTIONS, enqueueNoteCreate } from '@/queue/notes-replay-rules';

import { setNotesPinned, trashNotes, type NotesMutationContext } from './notes-mutations';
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
});
