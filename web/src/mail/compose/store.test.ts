import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDraftKeeperFlagsForTest, registerDraftKeeperForTest } from './autosave';
import { beginDiscardOpenDrafts, registerInlineHost, resolveComposeMinimized, useCompose } from './store';

describe('useCompose discardOpenDrafts coordination', () => {
  beforeEach(() => {
    useCompose.getState().reset();
  });

  it('closes immediately without calling flush when the open draft ID is discarded', async () => {
    const flush = vi.fn().mockResolvedValue(undefined);
    await useCompose.getState().open({
      subject: 'Open draft',
      draft: { id: 'drf_open1', etag: '"drf_open1-1"' },
    });
    useCompose.getState().setFlush(flush);

    useCompose.getState().discardOpenDrafts({ draftIDs: ['drf_open1'] });

    expect(useCompose.getState().session).toBeNull();
    expect(useCompose.getState().activeDraftID).toBeNull();
    expect(useCompose.getState().flush).toBeNull();
    expect(flush).not.toHaveBeenCalled();
  });

  it('closes when an autosaved new draft (tracked via activeDraftID) is discarded', async () => {
    await useCompose.getState().open({ subject: 'Autosaved' });
    const session = useCompose.getState().session!;
    useCompose.getState().setActiveDraftID(session.key, 'drf_auto1');

    useCompose.getState().discardOpenDrafts({ draftIDs: ['drf_auto1'] });

    expect(useCompose.getState().session).toBeNull();
  });

  it('closes when a promoted remote draft message ID is discarded', async () => {
    await useCompose.getState().open({
      subject: 'Remote draft',
      draft: { id: 'drf_prom1', etag: '"drf_prom1-1"' },
      sourceDraftMessageID: 'msg_remote1',
    });

    useCompose.getState().discardOpenDrafts({ messageIDs: ['msg_remote1'] });

    expect(useCompose.getState().session).toBeNull();
  });

  it('leaves the open composer untouched when other drafts are discarded', async () => {
    await useCompose.getState().open({
      subject: 'Keep open',
      draft: { id: 'drf_keep', etag: '"drf_keep-1"' },
    });

    useCompose.getState().discardOpenDrafts({ draftIDs: ['drf_other'], messageIDs: ['msg_other'] });

    expect(useCompose.getState().session).not.toBeNull();
    expect(useCompose.getState().activeDraftID).toBe('drf_keep');
  });

  it('holds keeper autosave while discard is in flight and releases cleanly on failure', async () => {
    await useCompose.getState().open({
      accountID: 'acct_1',
      subject: 'In-flight discard',
      draft: { id: 'drf_hold1', etag: '"drf_hold1-1"' },
    });
    const session = useCompose.getState().session!;
    registerDraftKeeperForTest(session.key, { id: 'drf_hold1', etag: '"drf_hold1-1"' });

    const release = beginDiscardOpenDrafts({ draftIDs: ['drf_hold1'] });
    expect(getDraftKeeperFlagsForTest(session.key)).toEqual({ discarded: false, discardPending: 1 });

    // Releasing without calling discardOpenDrafts (e.g. failed POST) restores normal saving.
    release();
    expect(getDraftKeeperFlagsForTest(session.key)).toEqual({ discarded: false, discardPending: 0 });
    expect(useCompose.getState().session).not.toBeNull();

    // Holding for account-scoped Empty Drafts (`all: true`) matches the open draft's account.
    const releaseOtherAcct = beginDiscardOpenDrafts({ all: true, accountID: 'acct_other' });
    expect(getDraftKeeperFlagsForTest(session.key)).toEqual({ discarded: false, discardPending: 0 });
    releaseOtherAcct();

    const releaseSameAcct = beginDiscardOpenDrafts({ all: true, accountID: 'acct_1' });
    expect(getDraftKeeperFlagsForTest(session.key)).toEqual({ discarded: false, discardPending: 1 });
    useCompose.getState().discardOpenDrafts({ draftIDs: ['drf_hold1'] });
    releaseSameAcct();
    expect(getDraftKeeperFlagsForTest(session.key)).toEqual({ discarded: true, discardPending: 0 });
    expect(useCompose.getState().session).toBeNull();
  });

  it('never keeps Compose minimized on phone viewports', () => {
    expect(resolveComposeMinimized('minimized', false)).toBe(true);
    expect(resolveComposeMinimized('docked', false)).toBe(false);
    expect(resolveComposeMinimized('expanded', false)).toBe(false);
    expect(resolveComposeMinimized('minimized', true)).toBe(false);
    expect(resolveComposeMinimized('docked', true)).toBe(false);
    expect(resolveComposeMinimized('expanded', true)).toBe(false);
  });
});

describe('useCompose inline dock and undock view guards', () => {
  beforeEach(() => {
    useCompose.getState().reset();
  });

  it('never snaps an expanded or minimized docked reply back inline while its conversation is open', async () => {
    const releaseHost = registerInlineHost('thr_1');
    try {
      await useCompose.getState().open(
        {
          subject: 'Re: Ridge trip',
          bodyHTML: '<p>Initial reply</p>',
          reply: { messageID: 'msg_1', kind: 'reply', threadID: 'thr_1' },
        },
        'inline',
      );
      const session = useCompose.getState().session!;
      expect(session.placement).toBe('inline');

      // Expand from inline: docks into view 'expanded' and preserves reply.threadID.
      useCompose.getState().dock(
        session.key,
        {
          ...session.seed,
          bodyHTML: '<p>Edited before expand</p>',
        },
        'expanded',
      );
      expect(useCompose.getState().view).toBe('expanded');
      expect(useCompose.getState().session?.placement).toBe('docked');
      expect(useCompose.getState().session?.seed.reply?.threadID).toBe('thr_1');

      // Auto-undock attempt while expanded must be a no-op.
      useCompose.getState().undock('thr_1');
      expect(useCompose.getState().view).toBe('expanded');
      expect(useCompose.getState().session?.placement).toBe('docked');

      // Minimize while docked: auto-undock attempt must also be a no-op.
      useCompose.getState().setView('minimized');
      useCompose.getState().undock('thr_1');
      expect(useCompose.getState().view).toBe('minimized');
      expect(useCompose.getState().session?.placement).toBe('docked');
    } finally {
      releaseHost();
    }
  });

  it('re-attaches inline on Shrink/Restore when still on the conversation, and stays docked when navigated away', async () => {
    let releaseHost = registerInlineHost('thr_2');
    try {
      await useCompose.getState().open(
        {
          subject: 'Re: Trail gear',
          bodyHTML: '<p>Start</p>',
          reply: { messageID: 'msg_2', kind: 'reply', threadID: 'thr_2' },
        },
        'inline',
      );
      const session = useCompose.getState().session!;

      // Expand from inline, register live capture from docked sheet.
      useCompose.getState().dock(session.key, session.seed, 'expanded');
      useCompose.getState().setCapture(() => ({
        ...session.seed,
        bodyHTML: '<p>Edited while expanded</p>',
      }));

      // Clicking Shrink sets view to 'docked'; undock then re-attaches inline with captured fields.
      useCompose.getState().setView('docked');
      useCompose.getState().undock('thr_2');
      expect(useCompose.getState().session?.placement).toBe('inline');
      expect(useCompose.getState().session?.seed.bodyHTML).toBe('<p>Edited while expanded</p>');
      expect(useCompose.getState().session?.seed.reply?.threadID).toBe('thr_2');
      expect(useCompose.getState().capture).toBeNull();

      // Minimize from inline, then navigate away (conversation host unmounts).
      const inlineSession = useCompose.getState().session!;
      useCompose.getState().dock(inlineSession.key, inlineSession.seed, 'minimized');
      releaseHost();
      releaseHost = () => undefined;

      // Clicking Restore returns view to 'docked' and falls back to the bottom-right docked card.
      useCompose.getState().setView('docked');
      useCompose.getState().undock('thr_2');
      expect(useCompose.getState().view).toBe('docked');
      expect(useCompose.getState().session?.placement).toBe('docked');
      expect(useCompose.getState().session?.seed.reply?.threadID).toBe('thr_2');

      // Returning to the conversation later re-attaches inline.
      releaseHost = registerInlineHost('thr_2');
      useCompose.getState().undock('thr_2');
      expect(useCompose.getState().session?.placement).toBe('inline');
    } finally {
      releaseHost();
    }
  });

  it('preserves custom expandedHeight across inline/docked transitions and resets it on new sessions', async () => {
    const releaseHost = registerInlineHost('thr_3');
    try {
      await useCompose.getState().open(
        {
          subject: 'Re: Height test',
          reply: { messageID: 'msg_3', kind: 'reply', threadID: 'thr_3' },
        },
        'inline',
      );
      const session = useCompose.getState().session!;
      useCompose.getState().dock(session.key, session.seed, 'expanded');
      useCompose.getState().setExpandedHeight(540);
      expect(useCompose.getState().expandedHeight).toBe(540);

      // Shrinking back inline keeps the session's expandedHeight for the next Expand.
      useCompose.getState().setView('docked');
      useCompose.getState().undock('thr_3');
      expect(useCompose.getState().session?.placement).toBe('inline');
      expect(useCompose.getState().expandedHeight).toBe(540);

      // Opening a brand-new compose session resets expandedHeight to null.
      await useCompose.getState().open({ subject: 'Fresh message' });
      expect(useCompose.getState().expandedHeight).toBeNull();
    } finally {
      releaseHost();
    }
  });
});
