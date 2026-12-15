import type { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { UndoPoint } from './mail-list-rows';
import { claimMoves, restoreUndoPoint, stillUndoable, undoMoves, type UndoRestoreTargets } from './undo';
import { mailSelectionScopeKey } from './unified-nav';

function makeTargets(): UndoRestoreTargets {
  return {
    clearSelection: vi.fn(),
    enterTouchMode: vi.fn(),
    toggleSelection: vi.fn(),
    setSingleSelection: vi.fn(),
    openPassively: vi.fn(),
  };
}

describe('mailSelectionScopeKey', () => {
  it('stays stable when the default view switches from All Inboxes to the sole account Inbox after initial sync', () => {
    const beforeFoldersSync = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'unified', id: 'all_inboxes' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const afterFoldersSync = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });

    expect(beforeFoldersSync).toBe('default:false');
    expect(afterFoldersSync).toBe(beforeFoldersSync);
  });

  it('stays stable with list filters across automatic default-view transitions', () => {
    const before = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'unified', id: 'all_inboxes' },
      searchActive: true,
      filtersOnList: true,
      filter: ' is:unread ',
      grouping: true,
    });
    const after = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: true,
      filtersOnList: true,
      filter: 'is:unread',
      grouping: true,
    });

    expect(before).toBe('search:default:is:unread');
    expect(after).toBe(before);
  });

  it('changes when the user explicitly switches folders, views, search, or grouping', () => {
    const defaultScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const archiveScope = mailSelectionScopeKey({
      validPickedSelection: { kind: 'folder', id: 'mfl_archive' },
      selection: { kind: 'folder', id: 'mfl_archive' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const groupedScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: true,
    });
    const searchScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: true,
      filtersOnList: false,
      filter: 'alder',
      grouping: false,
    });

    expect(archiveScope).not.toBe(defaultScope);
    expect(groupedScope).not.toBe(defaultScope);
    expect(searchScope).not.toBe(defaultScope);
  });

  it('returns scheduled whenever the active selection is scheduled', () => {
    expect(
      mailSelectionScopeKey({
        validPickedSelection: null,
        selection: { kind: 'scheduled' },
        searchActive: false,
        filtersOnList: false,
        filter: '',
        grouping: false,
      }),
    ).toBe('scheduled');
    expect(
      mailSelectionScopeKey({
        validPickedSelection: { kind: 'scheduled' },
        selection: { kind: 'scheduled' },
        searchActive: false,
        filtersOnList: false,
        filter: '',
        grouping: true,
      }),
    ).toBe('scheduled');
  });
});

describe('restoreUndoPoint', () => {
  it('reopens the restored message passively after an automatic default-view switch', () => {
    const beforeScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'unified', id: 'all_inboxes' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const afterScope = mailSelectionScopeKey({
      validPickedSelection: null,
      selection: { kind: 'folder', id: 'mfl_inbox' },
      searchActive: false,
      filtersOnList: false,
      filter: '',
      grouping: false,
    });
    const before: UndoPoint = {
      scopeKey: beforeScope,
      open: 'msg_alder',
      selected: ['msg_alder'],
      touchMode: false,
    };
    const targets = makeTargets();

    expect(restoreUndoPoint(before, afterScope, false, targets)).toBe(true);
    expect(targets.setSingleSelection).toHaveBeenCalledWith('msg_alder');
    expect(targets.openPassively).toHaveBeenCalledWith('msg_alder');
    expect(targets.clearSelection).not.toHaveBeenCalled();
  });

  it('does not restore open state or selection when the user navigated to another scope', () => {
    const before: UndoPoint = {
      scopeKey: 'default:false',
      open: 'msg_alder',
      selected: ['msg_alder'],
      touchMode: false,
    };
    const targets = makeTargets();

    expect(restoreUndoPoint(before, 'folder:mfl_archive:false', false, targets)).toBe(false);
    expect(targets.setSingleSelection).not.toHaveBeenCalled();
    expect(targets.openPassively).not.toHaveBeenCalled();
    expect(targets.clearSelection).not.toHaveBeenCalled();
  });

  it('restores bulk selection on desktop and touch selection in touch mode', () => {
    const desktopTargets = makeTargets();
    restoreUndoPoint(
      { scopeKey: 'unified:all_inboxes:false', open: null, selected: ['msg_1', 'msg_2'], touchMode: false },
      'unified:all_inboxes:false',
      false,
      desktopTargets,
    );
    expect(desktopTargets.clearSelection).toHaveBeenCalledOnce();
    expect(desktopTargets.toggleSelection).toHaveBeenNthCalledWith(1, 'msg_1');
    expect(desktopTargets.toggleSelection).toHaveBeenNthCalledWith(2, 'msg_2');
    expect(desktopTargets.openPassively).not.toHaveBeenCalled();

    const touchTargets = makeTargets();
    restoreUndoPoint(
      { scopeKey: 'default:false', open: 'msg_1', selected: ['msg_1'], touchMode: true },
      'default:false',
      true,
      touchTargets,
    );
    expect(touchTargets.clearSelection).toHaveBeenCalledOnce();
    expect(touchTargets.enterTouchMode).toHaveBeenCalledWith('msg_1');
    expect(touchTargets.openPassively).not.toHaveBeenCalled();
  });

  it('does not reopen a single message on a stacked phone viewport', () => {
    const targets = makeTargets();
    expect(
      restoreUndoPoint(
        { scopeKey: 'default:false', open: 'msg_alder', selected: ['msg_alder'], touchMode: false },
        'default:false',
        true,
        targets,
      ),
    ).toBe(true);
    expect(targets.setSingleSelection).not.toHaveBeenCalled();
    expect(targets.openPassively).not.toHaveBeenCalled();
  });
});

describe('claimMoves / stillUndoable', () => {
  it('excludes messages moved again by a newer action', () => {
    const first = [
      { message_id: 'msg_undo_1', from_folder_id: 'mfl_inbox', was_unread: true },
      { message_id: 'msg_undo_2', from_folder_id: 'mfl_inbox', was_unread: false },
    ];
    const token = claimMoves(first);
    claimMoves([{ message_id: 'msg_undo_2', from_folder_id: 'mfl_archive', was_unread: false }]);

    expect(stillUndoable(token, first)).toEqual([first[0]]);
  });
});

describe('undoMoves', () => {
  it('moves messages back, marks previously-unread messages unread, and re-flags previously-flagged messages', async () => {
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: { message_ids: [], moved: [] },
      error: undefined,
      response: new Response(null, { status: 200 }),
    } as never);
    const invalidateQueries = vi.fn().mockResolvedValue(undefined);
    const removeQueries = vi.fn();
    const queryClient = { invalidateQueries, removeQueries } as unknown as QueryClient;

    try {
      await undoMoves(
        queryClient,
        'usr_1',
        [
          { message_id: 'msg_both', from_folder_id: 'mfl_inbox', was_unread: true, was_flagged: true, move_history_id: 101 },
          { message_id: 'msg_flagged_only', from_folder_id: 'mfl_inbox', was_unread: false, was_flagged: true, move_history_id: 102 },
          { message_id: 'msg_unread_only', from_folder_id: 'mfl_inbox', was_unread: true, was_flagged: false },
          { message_id: 'msg_neither', from_folder_id: 'mfl_inbox', was_unread: false },
        ],
        false,
      );

      expect(postSpy).toHaveBeenCalledTimes(3);
      expect(postSpy).toHaveBeenNthCalledWith(1, '/api/v1/mail/messages/actions', {
        body: {
          action: 'move',
          message_ids: ['msg_both', 'msg_flagged_only', 'msg_unread_only', 'msg_neither'],
          destination_folder_id: 'mfl_inbox',
          is_undo: true,
          revert_move_history_ids: [101, 102],
        },
      });
      expect(postSpy).toHaveBeenNthCalledWith(2, '/api/v1/mail/messages/actions', {
        body: {
          action: 'mark_unread',
          message_ids: ['msg_both', 'msg_unread_only'],
        },
      });
      expect(postSpy).toHaveBeenNthCalledWith(3, '/api/v1/mail/messages/actions', {
        body: {
          action: 'flag',
          message_ids: ['msg_both', 'msg_flagged_only'],
        },
      });
      expect(invalidateQueries).toHaveBeenCalled();
      expect(removeQueries).toHaveBeenCalledWith({ queryKey: ['mail', 'usr_1', 'move-recents'] });
    } finally {
      postSpy.mockRestore();
    }
  });

  it('skips mark_unread and flag requests when no moved message was unread or flagged', async () => {
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: { message_ids: [], moved: [] },
      error: undefined,
      response: new Response(null, { status: 200 }),
    } as never);
    const queryClient = {
      invalidateQueries: vi.fn().mockResolvedValue(undefined),
      removeQueries: vi.fn(),
    } as unknown as QueryClient;

    try {
      await undoMoves(
        queryClient,
        'usr_1',
        [{ message_id: 'msg_plain', from_folder_id: 'mfl_inbox', was_unread: false, was_flagged: false }],
        false,
      );

      expect(postSpy).toHaveBeenCalledTimes(1);
      expect(postSpy).toHaveBeenCalledWith('/api/v1/mail/messages/actions', {
        body: {
          action: 'move',
          message_ids: ['msg_plain'],
          destination_folder_id: 'mfl_inbox',
          is_undo: true,
        },
      });
    } finally {
      postSpy.mockRestore();
    }
  });
});
