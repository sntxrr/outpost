import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { after, before, describe, it } from 'node:test';

import { newIdempotencyKey, requireData } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type { AuthSessionState, RefreshTokenResult } from '../../src/core/contracts';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerNoteReplayRules,
  type PendingChangesEngine,
} from '../../src/queue';
import {
  createDurableNotesStagingStore,
  openMobileStorage,
  type DurableNotesStagingStore,
  type MobileStorage,
} from '../../src/storage';
import { createNodeSqliteDriver, createNodeStorageFilesystem } from '../../src/storage/node-sqlite-adapter';
import type { SyncAuthSession, SyncClock, SyncTimerHandle } from '../../src/sync';
import {
  createNoteEditorController,
  createNoteFromTemplate,
  findTemplateCommand,
  renderNoteTemplate,
  replaceTemplateCommand,
  type NoteEditorController,
  type NoteEditorSnapshot,
  type NoteEditorTarget,
} from '../../src/screens/notes/note-editor-controller';
import type { NotesMutationContext } from '../../src/screens/notes/notes-mutations';
import type { NoteListItem } from '../../src/screens/notes/notes-queries';
import {
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TempMobileStorageRoots,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

// The Scratchpad session and Share Link helpers live beside React hooks that read the
// app runtime (`@/core`, which loads React Native). Only their plain functions run here,
// so `@/core` resolves to a Node stand-in and those modules load after this hook.
nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/core') {
      return { url: new URL('./stubs/core-runtime.ts', import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
type ScratchpadModule = typeof import('../../src/notes/scratchpad-session');
type ShareLinksModule = typeof import('../../src/shares/share-links');
type NoteInfoModule = typeof import('../../src/screens/notes/note-info');
type NotesMutationsModule = typeof import('../../src/screens/notes/notes-mutations');
let scratchpadModule: ScratchpadModule;
let shareLinks: ShareLinksModule;
let noteInfo: NoteInfoModule;
let notesMutations: NotesMutationsModule;

// Queue retry timers never fire on their own here: every replay is driven by an explicit
// `flush`. The editor keeps its real timers (its first load is scheduled on one), and the
// tests still save with an explicit `flush()` rather than waiting for autosave.
function createManualClock(): SyncClock {
  let nextId = 1;
  return {
    now: () => Date.now(),
    nowIso: () => new Date().toISOString(),
    setTimeout: () => nextId++ as unknown as SyncTimerHandle,
    clearTimeout: () => undefined,
  };
}

/** Scratchpad autosave timers are held; the test saves with `flush()`. */
const heldTimers = {
  setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
  clearTimeout: () => undefined,
};

function createSignedInAuthSession(baseUrl: string, session: TestMobileSession): SyncAuthSession {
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
    capabilities: [],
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
        ? { status: 'ok', accessToken: result.accessToken, accessExpiresAt: result.accessExpiresAt }
        : { status: 'transient_error', error: new Error(result.status) };
    },
    async signOut() {
      await bridge.clearCredentials();
    },
  };
}

/** Resolves once the editor's snapshot matches, driven by its own change events. */
function until(
  controller: NoteEditorController,
  predicate: (snapshot: NoteEditorSnapshot) => boolean,
): Promise<NoteEditorSnapshot> {
  return new Promise((resolve) => {
    const check = () => {
      const snapshot = controller.getSnapshot();
      if (predicate(snapshot)) {
        unsubscribe();
        resolve(snapshot);
      }
    };
    const unsubscribe = controller.subscribe(check);
    check();
  });
}

async function getServerNote(session: TestMobileSession, id: string) {
  const result = await session.apiClient.GET('/api/v1/notes/{id}', { params: { path: { id } } });
  if (result.response.status === 404) return null;
  return requireData(result);
}

async function createServerNote(session: TestMobileSession, title: string, content: string, parentId?: string) {
  return requireData(
    await session.apiClient.POST('/api/v1/notes', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: { name: `${title}.md`, content, ...(parentId ? { parent_id: parentId } : {}) },
    }),
  );
}

function listItem(note: NonNullable<Awaited<ReturnType<typeof getServerNote>>>, pinned = false): NoteListItem {
  return {
    id: note.id,
    title: note.title,
    name: note.name,
    path: note.path,
    relPath: note.rel_path ?? '',
    parentId: note.parent_id ?? null,
    noteFolderId: note.note_folder_id ?? null,
    pinned,
    modifiedAt: note.modified_at,
    preview: '',
    tags: [],
    sizeBytes: note.size_bytes,
  };
}

describe('Wave 3 live Notes editor against a live outpost (#1151)', () => {
  let server: TestOutpostServer;
  let device: TempMobileStorageRoots;
  let session: TestMobileSession;
  let storage: MobileStorage;
  let engine: PendingChangesEngine;
  let stagingStore: DurableNotesStagingStore;
  let ctx: NotesMutationContext;
  const controllers: NoteEditorController[] = [];

  function openEditor(target: NoteEditorTarget): NoteEditorController {
    const controller = createNoteEditorController({
      target,
      apiClient: session.apiClient,
      cacheStore: storage.cache,
      engine,
      stagingStore,
      isOffline: false,
    });
    controllers.push(controller);
    controller.start();
    return controller;
  }

  before(async () => {
    scratchpadModule = await import('../../src/notes/scratchpad-session');
    shareLinks = await import('../../src/shares/share-links');
    noteInfo = await import('../../src/screens/notes/note-info');
    notesMutations = await import('../../src/screens/notes/notes-mutations');
    server = await startTestOutpostServer();
    device = await createTempMobileStorageRoots();
    session = await server.bootstrapMobileSession({ email: 'notes-editor@example.test', username: 'noteseditor' });
    storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    stagingStore = createDurableNotesStagingStore({ durableStore: storage.durable });
    const registry = createPendingChangesRegistry();
    registerNoteReplayRules(registry, { stagingStore, durableStore: storage.durable });
    engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      clock: createManualClock(),
    });
    await engine.start();
    ctx = {
      apiClient: session.apiClient,
      isOffline: false,
      queueEngine: engine,
      stagingStore,
      cacheStore: storage.cache,
      queryClient: new QueryClient(),
    };
  });

  after(async () => {
    for (const controller of controllers) await controller.dispose();
    engine?.stop();
    await storage?.close();
    await device?.cleanup();
    await server?.stop();
  });

  it('+ New creates the Note on its first title character, autosaves, and Return renames the .md', async () => {
    const editor = openEditor({ kind: 'new', parentId: null });
    assert.equal(editor.getSnapshot().phase, 'blank');

    editor.setTitleDraft('W');
    const created = await until(editor, (s) => s.serverNoteId !== null);
    const id = created.serverNoteId!;

    editor.setContent('# Weekly review\n\nWhat shipped.');
    await editor.flush();
    assert.equal((await getServerNote(session, id))?.content, '# Weekly review\n\nWhat shipped.');

    assert.equal(await editor.commitTitle('Weekly review'), true);
    const renamed = await getServerNote(session, id);
    assert.equal(renamed?.name, 'Weekly review.md');
    assert.equal(editor.getSnapshot().title, 'Weekly review');
  });

  it('renames Plan and rewrites both Markdown links and standalone wiki-links to it', async () => {
    const plan = await createServerNote(session, 'Plan', 'Original plan');
    // #1140: the server's wiki-link parser mis-reads `[[Plan]] followed by text`, so the
    // wiki-link stands on its own line here.
    const markdownLinker = await createServerNote(session, 'Markdown linker', 'See [the plan](Plan.md) for details.');
    const wikiLinker = await createServerNote(session, 'Wiki linker', 'Related:\n\n[[Plan]]\n');
    const related = await noteInfo.fetchRelatedNoteLinks(session.apiClient, plan.id);
    assert.deepEqual(
      (related.backlinks ?? []).map((link) => link.note.id).sort(),
      [markdownLinker.id, wikiLinker.id].sort(),
    );

    const editor = openEditor({ kind: 'note', noteId: plan.id, title: plan.title });
    await until(editor, (s) => s.phase === 'ready');
    editor.setContent('Original plan, edited on the phone');
    assert.equal(await editor.commitTitle('Launch plan'), true);

    assert.match(editor.getSnapshot().notice, /Updated 2 links/);
    const savedPlan = await getServerNote(session, plan.id);
    assert.equal(savedPlan?.name, 'Launch plan.md');
    assert.equal(savedPlan?.content, 'Original plan, edited on the phone');
    const markdownAfter = (await getServerNote(session, markdownLinker.id))!.content;
    assert.doesNotMatch(markdownAfter, /\(Plan\.md\)/);
    assert.match(markdownAfter, /\[the plan\]\(Launch(%20| )plan\.md\)/);
    assert.match((await getServerNote(session, wikiLinker.id))!.content, /\[\[Launch plan\]\]/);
  });

  it('expands Templates from the synced Templates folder for New from template and /Template', async () => {
    const notesFolder = requireData(await session.apiClient.GET('/api/v1/notes/folders')).items![0]!;
    const templatesFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        body: { name: 'Templates', parent_id: notesFolder.id },
      }),
    );
    const template = await createServerNote(
      session,
      'Meeting',
      '# {{title}}\n\nDate: {{date}}\n\n## Notes\n',
      templatesFolder.id,
    );
    requireData(
      await session.apiClient.PATCH('/api/v1/me/preferences', {
        body: { notes_templates_folder_id: templatesFolder.id },
      }),
    );

    const templates = await noteInfo.fetchNoteTemplates(session.apiClient, templatesFolder.id);
    assert.deepEqual(
      templates.map((item) => item.id),
      [template.id],
    );

    // New from template: the server fills in the title and date.
    const standup = await createNoteFromTemplate(session.apiClient, {
      templateId: template.id,
      title: 'Standup',
      parentId: null,
    });
    assert.equal(standup.name, 'Standup.md');
    assert.match(standup.content, /^# Standup\n\nDate: \d{4}-\d{2}-\d{2}\n\n## Notes\n$/);

    // `/Template` inside an existing Note: the command line becomes the expanded template.
    const retro = await createServerNote(session, 'Retro', 'Before\n/template\nAfter');
    const editor = openEditor({ kind: 'note', noteId: retro.id, title: retro.title });
    const ready = await until(editor, (s) => s.phase === 'ready');
    assert.ok(findTemplateCommand(ready.draft));
    const rendered = await renderNoteTemplate(session.apiClient, retro.id, template.id);
    assert.match(rendered, /^# Retro\n/);
    editor.replaceContent(replaceTemplateCommand(ready.draft, rendered));
    await editor.flush();
    const saved = (await getServerNote(session, retro.id))!.content;
    // The command line is replaced in place; the template's trailing newline is dropped.
    assert.match(saved, /^Before\n# Retro\n\nDate: \d{4}-\d{2}-\d{2}\n\n## Notes\nAfter$/);
    assert.doesNotMatch(saved, /\/template/i);
  });

  it('pins and unpins a Note, and creates, edits and revokes its Share Link', async () => {
    const note = (await getServerNote(session, (await createServerNote(session, 'Roadmap', 'Q1 goals')).id))!;
    await notesMutations.setNotesPinned(ctx, [listItem(note)], true);
    const pinned = requireData(await session.apiClient.GET('/api/v1/notes', { params: { query: { pinned: true } } }));
    assert.deepEqual(
      (pinned.items ?? []).map((item) => item.id),
      [note.id],
    );
    await notesMutations.setNotesPinned(ctx, [listItem(note, true)], false);
    const afterUnpin = requireData(
      await session.apiClient.GET('/api/v1/notes', { params: { query: { pinned: true } } }),
    );
    assert.deepEqual(afterUnpin.items ?? [], []);

    const link = await shareLinks.createShareLink(session.apiClient, { item_id: note.id, label: 'Review' });
    let listed = await shareLinks.fetchShareLinks(session.apiClient, { itemId: note.id });
    assert.deepEqual(
      (listed.items ?? []).map((item) => [item.id, item.label]),
      [[link.id, 'Review']],
    );
    await shareLinks.updateShareLink(session.apiClient, link.id, { label: 'Final review' });
    listed = await shareLinks.fetchShareLinks(session.apiClient, { itemId: note.id });
    assert.equal(listed.items?.[0]?.label, 'Final review');
    await shareLinks.revokeShareLink(session.apiClient, link.id);
    listed = await shareLinks.fetchShareLinks(session.apiClient, { itemId: note.id });
    assert.deepEqual(listed.items ?? [], []);

    // Delete from the ⋯ menu: the Note leaves, and an editor still holding it offers "Save as new".
    const editor = openEditor({ kind: 'note', noteId: note.id, title: note.title });
    await until(editor, (s) => s.phase === 'ready');
    await notesMutations.trashNotes(ctx, [listItem(note)], { confirmedShares: false, cachedActiveShareCounts: new Map() });
    assert.equal(await getServerNote(session, note.id), null);
    editor.setContent('Q1 goals, still typing');
    await editor.flush();
    await until(editor, (s) => s.phase === 'missing');
  });

  it('autosaves the Scratchpad through the queue and saves it as a Note', async () => {
    const scratchpad = scratchpadModule.createScratchpadSession({
      engine,
      stagingStore,
      transport: scratchpadModule.createApiScratchpadTransport(session.apiClient),
      timers: heldTimers,
    });
    try {
      await scratchpad.load();
      scratchpad.setContent('Trip ideas\n\nLisbon in spring');
      await scratchpad.flush();
      await engine.flush();
      const stored = requireData(await session.apiClient.GET('/api/v1/notes/scratchpad'));
      assert.equal(stored.content, 'Trip ideas\n\nLisbon in spring');

      const result = await scratchpad.saveAsNote();
      assert.equal(result.kind, 'saved');
      assert.equal((await engine.flush()).counts.total, 0);
      const created = requireData(await session.apiClient.GET('/api/v1/notes', { params: { query: { limit: 200 } } }))
        .items!.filter((item) => item.title === 'Trip ideas');
      assert.equal(created.length, 1);
      assert.equal((await getServerNote(session, created[0]!.id))?.content, 'Trip ideas\n\nLisbon in spring');
      await engine.flush();
      assert.equal(requireData(await session.apiClient.GET('/api/v1/notes/scratchpad')).content, '');
    } finally {
      scratchpad.dispose();
    }
  });
});
