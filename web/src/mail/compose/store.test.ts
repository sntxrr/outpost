import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDraftKeeperFlagsForTest, registerDraftKeeperForTest } from './autosave';
import { beginDiscardOpenDrafts, resolveComposeMinimized, useCompose } from './store';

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
