import { createOutpostClient } from '@outpost/api-client';

import { NOTE_PENDING_ACTIONS } from '@/queue/notes-replay-rules';
import { createNotesQueueHarness, json, type NotesQueueHarness } from '@/queue/notes-queue-test-harness';

import {
  createNoteEditorController,
  findTemplateCommand,
  replaceTemplateCommand,
  shownNoteTitle,
  type NoteEditorController,
} from './note-editor-controller';

// -----------------------------------------------------------------------------
// One fake Outpost shared by the editor's API client and the durable queue.
// -----------------------------------------------------------------------------

interface FakeNote {
  id: string;
  title: string;
  content: string;
  version: number;
  parentId: string;
}

function createFakeServer() {
  const notes = new Map<string, FakeNote>();
  const calls: { method: string; path: string; body: unknown; ifMatch: string | null }[] = [];
  let offline = false;
  let created = 0;

  const etag = (note: FakeNote) => `"${note.id}-v${note.version}"`;
  const doc = (note: FakeNote) => ({
    id: note.id,
    title: note.title,
    name: `${note.title}.md`,
    path: `Notes/${note.title}.md`,
    rel_path: `${note.title}.md`,
    parent_id: note.parentId,
    note_folder_id: 'itm_root',
    in_note_folder: true,
    content: note.content,
    etag: etag(note),
    modified_at: '2026-12-20T09:00:00Z',
    size_bytes: note.content.length,
  });

  function handle(method: string, path: string, body: unknown, ifMatch: string | null, idempotencyKey: string | null): Response {
    calls.push({ method, path, body, ifMatch });
    if (path === '/api/v1/notes' && method === 'POST') {
      const input = body as { name?: string; content?: string; parent_id?: string; template_id?: string };
      // Idempotent like the real server: a replayed key returns the same Note.
      const existing = idempotencyKey ? [...notes.values()].find((n) => n.id === `nte_idem_${idempotencyKey}`) : null;
      if (existing) return json(doc(existing), 201);
      created += 1;
      const title = input.name ? input.name.replace(/\.md$/, '') : created === 1 ? 'Untitled' : `Untitled ${created}`;
      const note: FakeNote = {
        id: idempotencyKey ? `nte_idem_${idempotencyKey}` : `nte_new${created}`,
        title,
        content: input.template_id ? `# From ${input.template_id}` : (input.content ?? ''),
        version: 1,
        parentId: input.parent_id ?? 'itm_root',
      };
      notes.set(note.id, note);
      return json(doc(note), 201);
    }
    const templateMatch = /^\/api\/v1\/notes\/([^/]+)\/template$/.exec(path);
    if (templateMatch && method === 'POST') {
      return json({ content: `## Agenda (${(body as { template_id: string }).template_id})\n- [ ] ` });
    }
    const match = /^\/api\/v1\/notes\/([^/]+)$/.exec(path);
    const note = match ? notes.get(match[1]!) : undefined;
    if (match && !note) return json({ title: 'Not found', status: 404, code: 'not_found' }, 404);
    if (note && method === 'GET') return json(doc(note), 200, { ETag: etag(note) });
    if (note && method === 'PUT') {
      if (ifMatch !== etag(note)) {
        return json({ title: 'Changed', status: 412, code: 'version_conflict' }, 412);
      }
      note.content = (body as { content: string }).content;
      note.version += 1;
      const { content: _content, ...meta } = doc(note);
      return json(meta, 200, { ETag: etag(note) });
    }
    if (note && method === 'PATCH') {
      if (ifMatch && ifMatch !== etag(note)) {
        return json({ title: 'Changed', status: 412, code: 'version_conflict' }, 412);
      }
      note.title = (body as { name: string }).name.replace(/\.md$/, '');
      note.version += 1;
      return json({ ...doc(note), link_updates: { updated: 2 } });
    }
    return json({ title: `Unhandled ${method} ${path}`, status: 404 }, 404);
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (offline) throw new TypeError('Network request failed');
    const text = await request.clone().text();
    const url = new URL(request.url);
    return handle(
      request.method.toUpperCase(),
      url.pathname,
      text ? JSON.parse(text) : undefined,
      request.headers.get('If-Match'),
      request.headers.get('Idempotency-Key'),
    );
  };

  return {
    notes,
    calls,
    handle,
    etag,
    setOffline: (next: boolean) => {
      offline = next;
    },
    isOffline: () => offline,
    apiClient: createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fetchImpl,
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    }),
    seed(note: Omit<FakeNote, 'version'>) {
      notes.set(note.id, { ...note, version: 1 });
      return notes.get(note.id)!;
    },
  };
}

type FakeServer = ReturnType<typeof createFakeServer>;

/** Timers fired by the test, never by the wall clock. */
function createManualTimers() {
  let next = 1;
  const pending = new Map<number, () => void>();
  return {
    setTimeout: (callback: () => void) => {
      const id = next++;
      pending.set(id, callback);
      return id;
    },
    clearTimeout: (handle: unknown) => {
      pending.delete(handle as number);
    },
    /** Fires everything due now (callbacks scheduled while firing wait for the next call). */
    fire() {
      const due = [...pending.entries()];
      pending.clear();
      for (const [, callback] of due) callback();
    },
  };
}

let activeTimers: ReturnType<typeof createManualTimers> | null = null;

/**
 * Lets promises and the durable queue settle until `predicate` holds, firing the
 * manual timers each step as "time passing" (no wall-clock deadline).
 */
async function until(predicate: () => boolean, description: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    activeTimers?.fire();
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Never reached: ${description}`);
}

function wireQueue(harness: NotesQueueHarness, server: FakeServer) {
  harness.setFetchHandler((pathname, method) => {
    if (server.isOffline()) throw new TypeError('Network request failed');
    const last = harness.requests.at(-1)!;
    return server.handle(method, pathname, last.body, last.ifMatch, null);
  });
}

describe('note editor controller', () => {
  let harness: NotesQueueHarness;
  let server: FakeServer;
  let timers: ReturnType<typeof createManualTimers>;
  const controllers: NoteEditorController[] = [];

  beforeEach(async () => {
    harness = await createNotesQueueHarness();
    server = createFakeServer();
    timers = createManualTimers();
    activeTimers = timers;
    wireQueue(harness, server);
  });

  afterEach(async () => {
    for (const controller of controllers.splice(0)) await controller.dispose().catch(() => undefined);
    await harness.cleanup();
  });

  function make(options: Partial<Parameters<typeof createNoteEditorController>[0]> = {}) {
    const controller = createNoteEditorController({
      target: { kind: 'note', noteId: 'nte_plan', title: 'Plan' },
      apiClient: server.apiClient,
      cacheStore: null,
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      isOffline: false,
      timers,
      queueDelayMs: 10,
      ...options,
    });
    controllers.push(controller);
    controller.start();
    return controller;
  }

  it('shows the "Untitled" names as the placeholder and finds /Template lines', () => {
    expect(shownNoteTitle('Untitled')).toBe('');
    expect(shownNoteTitle('Untitled 3')).toBe('');
    expect(shownNoteTitle('Untitled plans')).toBe('Untitled plans');
    expect(findTemplateCommand('one\n/template\nthree')).toEqual({ from: 4, to: 13 });
    expect(findTemplateCommand('see /template inline')).toBeNull();
    expect(replaceTemplateCommand('Intro\n/Template\nEnd', '## Agenda\n- [ ] \n')).toBe('Intro\n## Agenda\n- [ ] \nEnd');
  });

  it('creates nothing for + New until the first character, then creates in the active folder and autosaves', async () => {
    const created: string[] = [];
    const controller = make({
      target: { kind: 'new', parentId: 'itm_work' },
      onCreated: (id) => created.push(id),
    });
    expect(controller.getSnapshot().phase).toBe('blank');
    controller.setTitleDraft('');
    controller.setContent('');
    expect(server.calls).toHaveLength(0);

    controller.setContent('M');
    await until(() => controller.getSnapshot().phase === 'ready', 'new note created and loaded');
    const post = server.calls.find((call) => call.method === 'POST' && call.path === '/api/v1/notes')!;
    expect(post.body).toEqual({ parent_id: 'itm_work', content: 'M', auto_number: true });
    expect(created).toEqual([controller.getSnapshot().serverNoteId]);
    expect(controller.getSnapshot().title).toBe('');

    controller.setContent('Milk');
    timers.fire();
    await until(() => [...server.notes.values()][0]!.content === 'Milk', 'autosave lands');
    const put = server.calls.filter((call) => call.method === 'PUT').at(-1)!;
    expect(put.ifMatch).toBe(`"${created[0]}-v1"`);
  });

  it('keeps the body typed while a new Note is created and loading, and the editor never reloads over it', async () => {
    const controller = make({ target: { kind: 'new', parentId: null } });
    controller.setTitleDraft('W');
    await until(() => controller.getSnapshot().mode === 'live', 'new note created');
    const sourceBefore = controller.getSnapshot().source.revision;
    // Typed before the live session has loaded the new Note.
    expect(controller.getSnapshot().phase).not.toBe('ready');
    controller.setContent('Weekly notes');
    expect(controller.getSnapshot().draft).toBe('Weekly notes');

    const flushed = controller.flush();
    await until(() => [...server.notes.values()][0]!.content === 'Weekly notes', 'typed body saved');
    await flushed;
    expect(controller.getSnapshot()).toMatchObject({ phase: 'ready', draft: 'Weekly notes' });
    // The server's empty copy was never pushed into the editor over the typed text.
    expect(controller.getSnapshot().source.revision).toBe(sourceBefore);
  });

  it('queues text typed during the create when the editor closes before the create returns', async () => {
    const controller = make({ target: { kind: 'new', parentId: null } });
    controller.setContent('F');
    expect(controller.getSnapshot().phase).toBe('creating');
    controller.setContent('First line');
    await controller.dispose();
    const posted = server.calls.find((call) => call.method === 'POST' && call.path === '/api/v1/notes')!;
    expect(posted.body).toMatchObject({ content: 'F' });
    const saves = (await harness.engine.refreshSnapshot()).items.filter((item) => item.action === 'notes.note.save');
    expect(saves.map((item) => (item.payload as { content: string }).content)).toEqual(['First line']);
  });

  it('queues the typed body durably when the editor closes before a new Note has loaded', async () => {
    const controller = make({ target: { kind: 'new', parentId: null } });
    controller.setTitleDraft('W');
    await until(() => controller.getSnapshot().mode === 'live', 'new note created');
    controller.setContent('Typed, then closed');
    await controller.dispose();
    const saves = (await harness.engine.refreshSnapshot()).items.filter((item) => item.action === 'notes.note.save');
    expect(saves.map((item) => (item.payload as { content: string }).content)).toEqual(['Typed, then closed']);
  });

  it('names a + New Note from the title only when the title is committed, and Return then blur renames once', async () => {
    const controller = make({ target: { kind: 'new', parentId: null } });
    controller.setTitleDraft('W');
    await until(() => controller.getSnapshot().mode === 'live', 'new note created');
    controller.setTitleDraft('Weekly');
    await until(() => controller.getSnapshot().phase === 'ready', 'new note loaded');
    // Still typing: the first letter is never committed as the file name.
    expect(server.calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);

    // Return commits and the title field's blur commits the same text right after.
    const [first, second] = await Promise.all([controller.commitTitle('Weekly'), controller.commitTitle('Weekly')]);
    expect(first).toBe(true);
    expect(second).toBe(true);
    const patches = server.calls.filter((call) => call.method === 'PATCH');
    expect(patches.map((call) => call.body)).toEqual([{ name: 'Weekly.md' }]);
    expect(controller.getSnapshot().title).toBe('Weekly');
  });

  it('renames the .md from the title and reports the rewritten links', async () => {
    server.seed({ id: 'nte_plan', title: 'Plan', content: 'Body', parentId: 'itm_root' });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');
    expect(controller.getSnapshot().title).toBe('Plan');

    await expect(controller.commitTitle('Launch plan')).resolves.toBe(true);
    const patch = server.calls.find((call) => call.method === 'PATCH')!;
    expect(patch.body).toEqual({ name: 'Launch plan.md' });
    expect(patch.ifMatch).toBe('"nte_plan-v1"');
    expect(controller.getSnapshot().title).toBe('Launch plan');
    expect(controller.getSnapshot().notice).toBe('Updated 2 links.');
    // Same title again sends nothing.
    await controller.commitTitle('Launch plan ');
    expect(server.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('opens a two-version compare on 412 and Overwrite saves against the latest version', async () => {
    const note = server.seed({ id: 'nte_plan', title: 'Plan', content: 'Original', parentId: 'itm_root' });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');

    // Another device saves first.
    note.content = 'Edited on the web';
    note.version += 1;
    controller.setContent('Edited on the phone');
    timers.fire();
    await until(() => controller.getSnapshot().conflict !== null, 'conflict raised');
    timers.fire();
    await until(() => controller.getSnapshot().conflict?.latest !== null, 'latest version read');
    expect(controller.getSnapshot().conflict).toEqual({
      latest: 'Edited on the web',
      draft: 'Edited on the phone',
      source: 'live',
      pendingChangeId: null,
    });

    await controller.overwrite();
    await until(() => note.content === 'Edited on the phone', 'overwrite lands');
    expect(server.calls.filter((call) => call.method === 'PUT').at(-1)!.ifMatch).toBe('"nte_plan-v2"');
    expect(controller.getSnapshot().conflict).toBeNull();
  });

  it('Save as Conflict Copy keeps the draft as a new Note and reloads the latest', async () => {
    const note = server.seed({ id: 'nte_plan', title: 'Plan', content: 'Original', parentId: 'itm_root' });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');
    note.content = 'Theirs';
    note.version += 1;
    controller.setContent('Mine');
    timers.fire();
    await until(() => controller.getSnapshot().conflict !== null, 'conflict raised');

    await controller.saveConflictCopy();
    const copy = [...server.notes.values()].find((n) => n.id !== 'nte_plan')!;
    expect(copy.content).toBe('Mine');
    expect(copy.title).toMatch(/^Plan \(conflict \d{4}-\d{2}-\d{2} \d{2}-\d{2}\)$/);
    expect(controller.getSnapshot().conflict).toBeNull();
    expect(controller.getSnapshot().draft).toBe('Theirs');
  });

  it('queues offline edits durably (one save per pause), then goes live after they land', async () => {
    const note = server.seed({ id: 'nte_plan', title: 'Plan', content: 'Original', parentId: 'itm_root' });
    const controller = make();
    await until(() => controller.getSnapshot().phase === 'ready', 'note loaded');

    server.setOffline(true);
    controller.setOffline(true);
    await until(() => controller.getSnapshot().mode === 'queued', 'switched to the queue');
    controller.setContent('Offline 1');
    timers.fire();
    await until(() => controller.getSnapshot().status === 'queued', 'first edit queued');
    controller.setContent('Offline 1 and 2');
    timers.fire();
    await until(
      () =>
        harness.engine
          .getSnapshot()
          .items.some((item) => (item.payload as { content?: string }).content === 'Offline 1 and 2'),
      'second edit queued',
    );
    const saves = harness.engine
      .getSnapshot()
      .items.filter((item) => item.action === NOTE_PENDING_ACTIONS.NOTE_SAVE);
    expect(saves).toHaveLength(1);
    expect(saves[0]!.ifMatch).toBe('"nte_plan-v1"');
    expect(saves[0]!.payload).toEqual(
      expect.objectContaining({ serverNoteId: 'nte_plan', content: 'Offline 1 and 2', baseContent: 'Original' }),
    );

    // Online again: the queue lands first, then the live session takes over.
    server.setOffline(false);
    controller.setOffline(false);
    await harness.engine.flush({ ignoreBackoff: true });
    await until(() => controller.getSnapshot().mode === 'live', 'went live after the queue drained');
    await until(() => controller.getSnapshot().phase === 'ready', 'live session ready');
    expect(note.content).toBe('Offline 1 and 2');
    expect(controller.getSnapshot().conflict).toBeNull();
    expect(controller.getSnapshot().draft).toBe('Offline 1 and 2');
    expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
  });

  it('creates an offline + New through the queue with a local ID and queues the rename', async () => {
    server.setOffline(true);
    const created: string[] = [];
    const controller = make({
      target: { kind: 'new', parentId: 'itm_root' },
      isOffline: true,
      onCreated: (id) => created.push(id),
    });
    controller.setTitleDraft('T');
    await until(() => controller.getSnapshot().localNoteId !== null, 'queued create');
    expect(created[0]).toMatch(/^local_note_/);
    await controller.commitTitle('Trip');
    const actions = harness.engine.getSnapshot().items.map((item) => item.action);
    expect(actions).toEqual([NOTE_PENDING_ACTIONS.NOTE_CREATE, NOTE_PENDING_ACTIONS.NOTE_RETITLE]);
    expect(controller.getSnapshot().title).toBe('Trip');
  });
});
