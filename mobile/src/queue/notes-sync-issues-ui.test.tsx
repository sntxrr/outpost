import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import {
  createNotesQueueHarness,
  json,
  problem,
  type NotesQueueHarness,
} from './notes-queue-test-harness';
import {
  NOTE_PENDING_ACTIONS,
  enqueueNoteDelete,
  enqueueNoteRetitle,
  enqueueNoteSave,
  enqueueScratchpadSave,
} from './notes-replay-rules';
import { PendingCalendarConfirmPrompt } from './PendingCalendarConfirmPrompt';
import { SyncIssuesSheet } from './SyncIssuesSheet';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

function phoneViewport() {
  const dim = { width: 390, height: 844, scale: 2, fontScale: 1 };
  jest.spyOn(Dimensions, 'get').mockImplementation(() => dim);
  return {
    frame: { x: 0, y: 0, width: 390, height: 844 },
    insets: { top: 47, left: 0, right: 0, bottom: 34 },
  };
}

async function renderSheet(harness: NotesQueueHarness) {
  const metrics = phoneViewport();
  return render(
    <SafeAreaProvider initialMetrics={metrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <SyncIssuesSheet
          visible
          onClose={jest.fn()}
          engine={harness.engine}
          stagingStore={null}
          notesStagingStore={harness.notesStagingStore}
        />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('SyncIssuesSheet — Notes and Scratchpad', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows both versions of a 412 Note edit and saves the draft as a Conflict Copy before dropping the stale save', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_plan' && method === 'PUT') {
          return problem(412, 'precondition_failed');
        }
        if (pathname === '/api/v1/notes/nte_plan' && method === 'GET') {
          return json(
            {
              id: 'nte_plan',
              etag: '"e2"',
              title: 'Plan',
              content: 'Server text',
            },
            200,
            {
              ETag: '"e2"',
            },
          );
        }
        return problem(500, 'unexpected_request');
      });
      const save = await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_plan',
        ifMatch: '"e1"',
        content: 'My offline draft',
        baseContent: 'Original',
        title: 'Plan',
      });
      await harness.engine.flush();
      expect(harness.engine.getSnapshot().items.find((row) => row.id === save.id)?.status).toBe(
        'conflict',
      );

      await renderSheet(harness);
      expect(await screen.findByText('Server text')).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-local-content-${save.id}`).props.children).toBe(
        'My offline draft',
      );
      expect(screen.getByText('Latest in storage')).toBeTruthy();
      expect(screen.getByText('Your draft')).toBeTruthy();

      await fireEvent.press(screen.getByTestId(`sync-issue-save-conflict-copy-${save.id}`));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items.some((row) => row.id === save.id)).toBe(false);
      });
      const created = harness.engine
        .getSnapshot()
        .items.find((row) => row.action === NOTE_PENDING_ACTIONS.NOTE_CREATE);
      expect(created?.payload).toMatchObject({
        title: 'Plan (Conflict copy)',
        content: 'My offline draft',
      });
      expect(await harness.notesStagingStore.getConflictByPendingChangeId(save.id)).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });

  it('Overwrite resends the draft with If-Match set to the server version the User reviewed', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let putCount = 0;
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_plan' && method === 'PUT') {
          putCount += 1;
          return putCount === 1
            ? problem(412, 'precondition_failed')
            : json({ id: 'nte_plan', etag: '"e3"', content: 'My offline draft' }, 200, {
                ETag: '"e3"',
              });
        }
        if (pathname === '/api/v1/notes/nte_plan' && method === 'GET') {
          return json(
            {
              id: 'nte_plan',
              etag: '"e2"',
              title: 'Plan',
              content: 'Server text',
            },
            200,
            {
              ETag: '"e2"',
            },
          );
        }
        return problem(500, 'unexpected_request');
      });
      const save = await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_plan',
        ifMatch: '"e1"',
        content: 'My offline draft',
        baseContent: 'Original',
        title: 'Plan',
      });
      await harness.engine.flush();

      await renderSheet(harness);
      await screen.findByText('Server text');
      await fireEvent.press(screen.getByTestId(`sync-issue-overwrite-${save.id}`));
      // Retrying wakes the engine, which replays the item straight away.
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items.some((row) => row.id === save.id)).toBe(false);
      });

      const puts = harness.requests.filter((req) => req.method === 'PUT');
      expect(puts.map((req) => req.ifMatch)).toEqual(['"e1"', '"e2"']);
      expect(puts[1]?.body).toEqual({ content: 'My offline draft' });
      expect(harness.engine.getSnapshot().items.some((row) => row.id === save.id)).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it('turns a 412 Scratchpad save into a new Note titled from its first line', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/scratchpad' && method === 'PUT') {
          return problem(412, 'precondition_failed');
        }
        if (pathname === '/api/v1/notes/scratchpad' && method === 'GET') {
          return json({ content: 'Pad from laptop', etag: '"s2"' }, 200, {
            ETag: '"s2"',
          });
        }
        return problem(500, 'unexpected_request');
      });
      const save = await enqueueScratchpadSave(harness.engine, {
        ifMatch: '"s1"',
        content: '# Groceries\nmilk',
        baseContent: 'old pad',
      });
      await harness.engine.flush();

      await renderSheet(harness);
      expect(await screen.findByText('Pad from laptop')).toBeTruthy();
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-note-${save.id}`));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items.some((row) => row.id === save.id)).toBe(false);
      });
      const created = harness.engine
        .getSnapshot()
        .items.find((row) => row.action === NOTE_PENDING_ACTIONS.NOTE_CREATE);
      expect(created?.payload).toMatchObject({
        title: 'Groceries',
        content: '# Groceries\nmilk',
      });
    } finally {
      await harness.cleanup();
    }
  });

  it('offers Save as new for an edit to a Note deleted on the server', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname) =>
        pathname === '/api/v1/notes/nte_gone'
          ? problem(404, 'not_found')
          : problem(500, 'unexpected_request'),
      );
      const save = await enqueueNoteSave(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_gone',
        ifMatch: '"e1"',
        content: 'Still want this',
        title: 'Gone note',
      });
      await harness.engine.flush();

      await renderSheet(harness);
      expect(screen.getByText('Deleted on server')).toBeTruthy();
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${save.id}`));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items.some((row) => row.id === save.id)).toBe(false);
      });
      const created = harness.engine
        .getSnapshot()
        .items.find((row) => row.action === NOTE_PENDING_ACTIONS.NOTE_CREATE);
      expect(created?.payload).toMatchObject({
        title: 'Gone note',
        content: 'Still want this',
      });
    } finally {
      await harness.cleanup();
    }
  });

  it('shows a rename of a Note deleted on the server as Deleted on server with only Discard', async () => {
    const harness = await createNotesQueueHarness();
    try {
      harness.setFetchHandler((pathname) =>
        pathname === '/api/v1/notes/nte_gone' ? problem(404, 'not_found') : problem(500, 'unexpected_request'),
      );
      const rename = await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_gone',
        ifMatch: '"e1"',
        title: 'New name',
        baseTitle: 'Old name',
      });
      await harness.engine.flush();

      await renderSheet(harness);
      expect(screen.getByText('Deleted on server')).toBeTruthy();
      expect(screen.queryByTestId(`sync-issue-retry-${rename.id}`)).toBeNull();
      expect(screen.queryByTestId(`sync-issue-save-as-new-${rename.id}`)).toBeNull();
      await fireEvent.press(screen.getByTestId(`sync-issue-discard-${rename.id}`));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items).toHaveLength(0);
      });
    } finally {
      await harness.cleanup();
    }
  });

  it('retries a 409 rename with the suggested free title', async () => {
    const harness = await createNotesQueueHarness();
    try {
      let patchCount = 0;
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/notes/nte_trip' && method === 'PATCH') {
          patchCount += 1;
          return patchCount === 1
            ? problem(409, 'name_conflict')
            : json(
                {
                  id: 'nte_trip',
                  etag: '"e5"',
                  name: 'Trip 2.md',
                  title: 'Trip 2',
                },
                200,
                { ETag: '"e5"' },
              );
        }
        return problem(500, 'unexpected_request');
      });
      const rename = await enqueueNoteRetitle(harness.engine, harness.notesStagingStore, {
        serverNoteId: 'nte_trip',
        ifMatch: '"e4"',
        title: 'Trip',
        baseTitle: 'Old trip',
      });
      await harness.engine.flush();

      await renderSheet(harness);
      expect(screen.getByText('Title taken')).toBeTruthy();
      await fireEvent.press(screen.getByTestId(`sync-issue-use-suggested-title-${rename.id}`));
      // Retrying wakes the engine, which replays the item straight away.
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items.some((row) => row.id === rename.id)).toBe(false);
      });

      const patches = harness.requests.filter((req) => req.method === 'PATCH');
      expect(patches.map((req) => req.body)).toEqual([{ name: 'Trip.md' }, { name: 'Trip 2.md' }]);
      expect(harness.engine.getSnapshot().items.some((row) => row.id === rename.id)).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });
});

describe('PendingCalendarConfirmPrompt — held Note delete with an active Share Link', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function holdSharedDelete(harness: NotesQueueHarness) {
    harness.setFetchHandler((pathname, method) => {
      if (pathname === '/api/v1/drive/trash/impact' && method === 'POST') {
        return json({ active_share_count: 2, affected_item_count: 1 });
      }
      if (pathname === '/api/v1/drive/trash' && method === 'POST') {
        return new Response(null, { status: 204 });
      }
      return problem(500, 'unexpected_request');
    });
    const record = await enqueueNoteDelete(harness.engine, harness.notesStagingStore, {
      serverNoteId: 'nte_shared',
      title: 'Shared plan',
    });
    await harness.engine.flush();
    if (!record) {
      throw new Error('expected a queued delete');
    }
    return record;
  }

  async function renderPrompt(harness: NotesQueueHarness) {
    const metrics = phoneViewport();
    return render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="dark">
          <PendingCalendarConfirmPrompt engine={harness.engine} isOnline appState="foreground" />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
  }

  it('asks before trashing and Move to Trash anyway sends the held delete', async () => {
    const harness = await createNotesQueueHarness();
    try {
      const record = await holdSharedDelete(harness);
      expect(harness.requests.some((req) => req.url.endsWith('/api/v1/drive/trash'))).toBe(false);

      await renderPrompt(harness);
      expect(screen.getByText('Move shared note to Trash?')).toBeTruthy();
      expect(screen.getByText('Move to Trash anyway')).toBeTruthy();
      expect(screen.getByText(/2 active Share Links/)).toBeTruthy();
      expect(screen.getByText('Delete “Shared plan”')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('note-delete-confirm-delete-anyway'));
      // Retrying wakes the engine, which replays the item straight away.
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items.some((row) => row.id === record.id)).toBe(false);
      });

      const trash = harness.requests.filter((req) => req.url.endsWith('/api/v1/drive/trash'));
      expect(trash).toHaveLength(1);
      expect(trash[0]?.body).toEqual({ item_ids: ['nte_shared'] });
      expect(harness.engine.getSnapshot().items).toHaveLength(0);
      expect(screen.queryByText('Move shared note to Trash?')).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });

  it('Keep note cancels the delete without trashing anything', async () => {
    const harness = await createNotesQueueHarness();
    try {
      await holdSharedDelete(harness);
      await renderPrompt(harness);

      await fireEvent.press(screen.getByTestId('note-delete-confirm-keep-note'));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items).toHaveLength(0);
      });
      expect(harness.requests.some((req) => req.url.endsWith('/api/v1/drive/trash'))).toBe(false);
      expect(screen.queryByText('Move shared note to Trash?')).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });
});
