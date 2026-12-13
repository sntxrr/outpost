import { describe, expect, it } from 'vitest';
import type { Task } from './api/types';
import {
  captureQuickAddReturnTarget,
  resolveQuickAddReturnTarget,
  resolveTaskKeyCommand,
  stepHorizontal,
  stepVertical,
  type QuickAddFocusElementLike,
  type QuickAddSurfaceLike,
  type TaskKeyEventLike,
} from './keys';

function task(id: string, ref: string, columnID: string): Task {
  return {
    id,
    task_number: Number(ref.slice(2)),
    ref,
    column_id: columnID,
    position: 'a0',
    title: `Task ${ref}`,
    description: '',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    etag: `"${id}:1"`,
    created_at: '2026-12-06T12:00:00Z',
    updated_at: '2026-12-06T12:00:00Z',
  };
}

function keyEvent(overrides: Partial<TaskKeyEventLike> = {}): TaskKeyEventLike {
  return {
    key: 'ArrowDown',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    isBlockedTarget: false,
    isInteractiveTarget: false,
    ...overrides,
  };
}

describe('Tasks keyboard navigation (Story 42)', () => {
  const t1 = task('tsk_1', 'T-01', 'col_inbox');
  const t2 = task('tsk_2', 'T-02', 'col_inbox');
  const t3 = task('tsk_3', 'T-03', 'col_todo');
  const t4 = task('tsk_4', 'T-04', 'col_done');
  // Middle column ("In Progress") is empty to verify horizontal stepping skips empty columns.
  const groups: readonly (readonly Task[])[] = [[t1, t2], [t3], [], [t4]];

  it('selects the first Card on first vertical or horizontal press from page load', () => {
    expect(stepVertical(groups, null, 'next')?.id).toBe('tsk_1');
    expect(stepVertical(groups, null, 'previous')?.id).toBe('tsk_1');
    expect(stepHorizontal(groups, null, 'right')?.id).toBe('tsk_1');
    expect(stepHorizontal(groups, null, 'left')?.id).toBe('tsk_1');
    expect(stepVertical([[], []], null, 'next')).toBeUndefined();
    expect(stepHorizontal([[], []], null, 'right')).toBeUndefined();
  });

  it('walks vertically across Column boundaries and clamps at ends', () => {
    expect(stepVertical(groups, 'tsk_1', 'next')?.id).toBe('tsk_2');
    // End of Inbox carries into To Do.
    expect(stepVertical(groups, 'tsk_2', 'next')?.id).toBe('tsk_3');
    // Skips empty In Progress column into Done.
    expect(stepVertical(groups, 'tsk_3', 'next')?.id).toBe('tsk_4');
    // Clamps at last card.
    expect(stepVertical(groups, 'tsk_4', 'next')?.id).toBe('tsk_4');

    // Reverse carries back across columns and clamps at first card.
    expect(stepVertical(groups, 'tsk_4', 'previous')?.id).toBe('tsk_3');
    expect(stepVertical(groups, 'tsk_3', 'previous')?.id).toBe('tsk_2');
    expect(stepVertical(groups, 'tsk_1', 'previous')?.id).toBe('tsk_1');
  });

  it('steps horizontally across Columns, skipping empty ones and clamping row index', () => {
    // From Inbox row 1 (t2) right -> To Do only has row 0 (t3), clamps to t3.
    expect(stepHorizontal(groups, 'tsk_2', 'right')?.id).toBe('tsk_3');
    // From To Do right -> skips empty In Progress -> lands on Done (t4).
    expect(stepHorizontal(groups, 'tsk_3', 'right')?.id).toBe('tsk_4');
    // At rightmost column -> stays on t4 (no movement).
    expect(stepHorizontal(groups, 'tsk_4', 'right')).toBeUndefined();
    // From Done left -> skips empty In Progress -> lands on To Do (t3).
    expect(stepHorizontal(groups, 'tsk_4', 'left')?.id).toBe('tsk_3');
    // From To Do row 0 left -> lands on Inbox row 0 (t1).
    expect(stepHorizontal(groups, 'tsk_3', 'left')?.id).toBe('tsk_1');
    // At leftmost column -> no movement.
    expect(stepHorizontal(groups, 'tsk_1', 'left')).toBeUndefined();
  });

  it('does not step horizontally when fewer than 2 groups exist (List / Today views)', () => {
    expect(stepHorizontal([[t1, t2]], 'tsk_1', 'right')).toBeUndefined();
    expect(stepHorizontal([[t1, t2]], 'tsk_1', 'left')).toBeUndefined();
  });

  it('resolves arrow, Enter, and Escape commands while ignoring Shift+Arrow and typing targets', () => {
    expect(resolveTaskKeyCommand(keyEvent({ key: 'ArrowDown' }), {
      enableHorizontal: true,
      hasActiveTask: false,
      canClearSelection: false,
    })).toEqual({ type: 'step-vertical', direction: 'next' });

    expect(resolveTaskKeyCommand(keyEvent({ key: 'ArrowUp' }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toEqual({ type: 'step-vertical', direction: 'previous' });

    expect(resolveTaskKeyCommand(keyEvent({ key: 'ArrowRight' }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toEqual({ type: 'step-horizontal', direction: 'right' });

    // Horizontal arrows are ignored in single-column List/Today views.
    expect(resolveTaskKeyCommand(keyEvent({ key: 'ArrowRight' }), {
      enableHorizontal: false,
      hasActiveTask: true,
      canClearSelection: false,
    })).toBeNull();

    // Shift+Arrow is reserved for keyboard Card reordering/moving (Story 27).
    expect(resolveTaskKeyCommand(keyEvent({ key: 'ArrowDown', shiftKey: true }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toBeNull();
    expect(resolveTaskKeyCommand(keyEvent({ key: 'ArrowRight', shiftKey: true }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toBeNull();

    // Enter opens active task unless focused on a nested button or link.
    expect(resolveTaskKeyCommand(keyEvent({ key: 'Enter' }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toEqual({ type: 'open' });
    expect(resolveTaskKeyCommand(keyEvent({ key: 'Enter', isInteractiveTarget: true }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toBeNull();
    expect(resolveTaskKeyCommand(keyEvent({ key: 'Enter' }), {
      enableHorizontal: true,
      hasActiveTask: false,
      canClearSelection: false,
    })).toBeNull();

    // Escape clears bulk multi-selection when active.
    expect(resolveTaskKeyCommand(keyEvent({ key: 'Escape' }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: true,
    })).toEqual({ type: 'clear-selection' });
    expect(resolveTaskKeyCommand(keyEvent({ key: 'Escape' }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toBeNull();

    // Blocked targets (inputs, dialogs, menus, floating list) and modifier combos are ignored.
    expect(resolveTaskKeyCommand(keyEvent({ key: 'ArrowDown', isBlockedTarget: true }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toBeNull();
    expect(resolveTaskKeyCommand(keyEvent({ key: 'ArrowDown', metaKey: true }), {
      enableHorizontal: true,
      hasActiveTask: true,
      canClearSelection: false,
    })).toBeNull();
  });
});

interface MockFocusEl extends QuickAddFocusElementLike {
  readonly id: string;
  isConnected: boolean;
  tagName: string;
  disabled?: boolean;
  hidden?: boolean;
  inQuickAdd?: boolean;
  inHiddenOrInert?: boolean;
}

function mockFocusEl(
  id: string,
  overrides: Partial<Omit<MockFocusEl, 'id' | 'hasAttribute' | 'closest' | 'focus'>> = {},
): MockFocusEl {
  const el: MockFocusEl = {
    id,
    isConnected: true,
    tagName: 'ARTICLE',
    ...overrides,
    hasAttribute(name: string) {
      if (name === 'disabled') return Boolean(el.disabled);
      if (name === 'hidden') return Boolean(el.hidden);
      return false;
    },
    closest(selector: string) {
      if (selector.includes('.tasks-quick-add') && el.inQuickAdd) return el;
      if ((selector.includes('[hidden]') || selector.includes('[inert]')) && el.inHiddenOrInert) return el;
      return null;
    },
    focus() {},
  };
  return el;
}

describe('Tasks quick-add focus capture and restoration (#842)', () => {
  it('captures a usable active element and ignores body, html, disabled, or quick-add inputs', () => {
    const card = mockFocusEl('card-1');
    const colAdd = mockFocusEl('col-add', { tagName: 'BUTTON' });
    const body = mockFocusEl('body', { tagName: 'BODY' });
    const html = mockFocusEl('html', { tagName: 'HTML' });
    const qaInput = mockFocusEl('qa-input', { tagName: 'INPUT', inQuickAdd: true });
    const disabledBtn = mockFocusEl('disabled-btn', { tagName: 'BUTTON', disabled: true });

    expect(captureQuickAddReturnTarget(card, colAdd)).toBe(card);
    expect(captureQuickAddReturnTarget(body, colAdd)).toBe(colAdd);
    expect(captureQuickAddReturnTarget(html, colAdd)).toBe(colAdd);
    expect(captureQuickAddReturnTarget(qaInput, colAdd)).toBe(colAdd);
    expect(captureQuickAddReturnTarget(disabledBtn, colAdd)).toBe(colAdd);
    expect(captureQuickAddReturnTarget(body, null)).toBeNull();
  });

  it('restores the captured element if connected, or falls back to the Column + button', () => {
    const card = mockFocusEl('card-1');
    const inboxAdd = mockFocusEl('inbox-add', { tagName: 'BUTTON' });
    const todoAdd = mockFocusEl('todo-add', { tagName: 'BUTTON' });

    const surface: QuickAddSurfaceLike<MockFocusEl> = {
      querySelector<T extends MockFocusEl>(selector: string): T | null {
        if (selector === '[data-column-role="inbox"] .tasks-column-add') return inboxAdd as T;
        if (selector === '[data-column-id="col_todo"] .tasks-column-add') return todoAdd as T;
        if (selector === '.tasks-column-add') return inboxAdd as T;
        return null;
      },
    };

    // Connected card is restored directly.
    expect(resolveQuickAddReturnTarget({ element: card, columnID: 'col_todo' }, surface)).toBe(card);

    // Disconnected card falls back to the target column's `+` button.
    card.isConnected = false;
    expect(resolveQuickAddReturnTarget({ element: card, columnID: 'col_todo' }, surface)).toBe(todoAdd);

    // Missing prior element resolves symbolic `inbox` role fallback.
    expect(resolveQuickAddReturnTarget({ element: null, columnID: 'inbox' }, surface)).toBe(inboxAdd);

    // If the target column itself was removed, falls back to the first remaining `+` button.
    expect(resolveQuickAddReturnTarget({ element: null, columnID: 'col_deleted' }, surface)).toBe(inboxAdd);
  });
});
