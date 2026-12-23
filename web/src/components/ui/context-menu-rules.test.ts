import { describe, expect, it, vi } from 'vitest';
import {
  defineContextMenuActions,
  isNativeContextMenuTarget,
  isTouchContextEvent,
  NATIVE_CONTEXT_MENU_SELECTOR,
  resolveContextMenuEntries,
  resolveContextSelection,
  shouldAllowNativeContextMenu,
  type ContextMenuElementLike,
} from './context-menu-rules';
import { noteMenuActionTable, type NoteMenuActions } from '../../notes/note-actions';

function mockElement(
  matchedSelectors: readonly string[],
  options?: { isContentEditable?: boolean },
): ContextMenuElementLike {
  return {
    isContentEditable: options?.isContentEditable,
    closest(selector: string) {
      return matchedSelectors.some((matched) => selector.includes(matched)) ? {} : null;
    },
  };
}

describe('context-menu escape hatch', () => {
  it('always allows the native menu on Shift+right-click', () => {
    const plainRow = mockElement([]);
    expect(shouldAllowNativeContextMenu({ shiftKey: true, target: plainRow })).toBe(true);
    expect(shouldAllowNativeContextMenu({ shiftKey: false, target: plainRow })).toBe(false);
  });

  it('allows the native menu inside text inputs, editors, contenteditable, and message/note bodies', () => {
    expect(NATIVE_CONTEXT_MENU_SELECTOR).toContain('textarea');
    expect(NATIVE_CONTEXT_MENU_SELECTOR).toContain('.cm-editor');
    expect(NATIVE_CONTEXT_MENU_SELECTOR).toContain('[data-testid="mail-message-body"]');
    expect(NATIVE_CONTEXT_MENU_SELECTOR).toContain('.notes-editor-host');
    expect(NATIVE_CONTEXT_MENU_SELECTOR).toContain('[data-context-menu-native]');

    expect(isNativeContextMenuTarget(mockElement(['textarea']))).toBe(true);
    expect(isNativeContextMenuTarget(mockElement(['.cm-editor']))).toBe(true);
    expect(isNativeContextMenuTarget(mockElement(['.mail-message-prose']))).toBe(true);
    expect(isNativeContextMenuTarget(mockElement(['[data-context-menu-native]']))).toBe(true);
    expect(isNativeContextMenuTarget(mockElement([], { isContentEditable: true }))).toBe(true);
    expect(isNativeContextMenuTarget({ parentElement: mockElement(['.cm-editor']) })).toBe(true);
    expect(isNativeContextMenuTarget(mockElement([]), '.custom-native')).toBe(false);
    expect(isNativeContextMenuTarget(mockElement(['.custom-native']), '.custom-native')).toBe(true);
    expect(isNativeContextMenuTarget(null)).toBe(false);
  });

  it('detects touch-triggered context menu events', () => {
    expect(isTouchContextEvent({ type: 'touchstart' } as Event)).toBe(true);
    expect(isTouchContextEvent({ type: 'contextmenu', pointerType: 'touch' } as unknown as Event)).toBe(true);
    expect(isTouchContextEvent({ type: 'contextmenu', pointerType: 'mouse' } as unknown as Event)).toBe(false);
    expect(isTouchContextEvent(null)).toBe(false);
  });
});

describe('selection-aware right-click resolution', () => {
  it('selects an unselected item alone before opening', () => {
    const selected = new Set(['a', 'b']);
    expect(resolveContextSelection('c', selected)).toEqual({
      action: 'select-single',
      effectiveCount: 1,
    });
  });

  it('keeps an existing multi-selection intact when right-clicking a selected item', () => {
    const selected = new Set(['a', 'b', 'c']);
    expect(resolveContextSelection('b', selected)).toEqual({
      action: 'keep',
      effectiveCount: 3,
    });
  });
});

describe('declarative action table resolution', () => {
  interface DemoTarget {
    readOnly: boolean;
    protectedFolder: boolean;
  }

  const actions = defineContextMenuActions<DemoTarget>([
    { id: 'reply', label: 'Reply', scope: 'single', onSelect: vi.fn() },
    { id: 'rename', label: 'Rename', scope: 'single', whenNotSingle: 'disable', disabled: ({ target }) => target.protectedFolder, onSelect: vi.fn() },
    { kind: 'separator', id: 'sep-1' },
    { id: 'move', label: ({ count }) => (count > 1 ? `Move ${count} items…` : 'Move…'), scope: 'batch', disabled: ({ target }) => target.protectedFolder, onSelect: vi.fn() },
    { id: 'delete', label: 'Delete', scope: 'batch', tone: 'danger', separatorBefore: true, visible: ({ target }) => !target.readOnly, disabled: ({ target }) => target.protectedFolder, onSelect: vi.fn() },
  ]);

  it('evaluates single-item menus with visibility, labels, and separators', () => {
    const resolved = resolveContextMenuEntries(actions, {
      target: { readOnly: false, protectedFolder: false },
      count: 1,
    });
    expect(resolved.map((e) => (e.kind === 'separator' ? '---' : `${e.id}:${e.label}:${e.disabled ? 'off' : 'on'}:${e.tone}`))).toEqual([
      'reply:Reply:on:default',
      'rename:Rename:on:default',
      '---',
      'move:Move…:on:default',
      '---',
      'delete:Delete:on:danger',
    ]);
  });

  it('applies single-only hide/disable rules and batch labels on multi-selection', () => {
    const resolved = resolveContextMenuEntries(actions, {
      target: { readOnly: false, protectedFolder: false },
      count: 3,
    });
    expect(resolved.map((e) => (e.kind === 'separator' ? '---' : `${e.id}:${e.label}:${e.disabled ? 'off' : 'on'}`))).toEqual([
      'rename:Rename:off',
      '---',
      'move:Move 3 items…:on',
      '---',
      'delete:Delete:on',
    ]);
  });

  it('omits hidden items and collapses leading, trailing, and consecutive separators', () => {
    const resolved = resolveContextMenuEntries(actions, {
      target: { readOnly: true, protectedFolder: true },
      count: 2,
    });
    expect(resolved.map((e) => (e.kind === 'separator' ? '---' : `${e.id}:${e.disabled ? 'off' : 'on'}`))).toEqual([
      'rename:off',
      '---',
      'move:off',
    ]);
  });

  it('drives Notes action table for single and multi-item selections', () => {
    const noteActions: NoteMenuActions = {
      pinned: false,
      pin: vi.fn(),
      rename: vi.fn(),
      duplicate: vi.fn(),
      move: vi.fn(),
      showInDrive: vi.fn(),
      remove: vi.fn(),
    };

    const single = resolveContextMenuEntries(noteMenuActionTable, { target: noteActions, count: 1 });
    expect(single.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Pin',
      'Rename',
      'Duplicate',
      'Move…',
      'Show in Drive',
      '---',
      'Move to Trash',
    ]);

    const batch = resolveContextMenuEntries(noteMenuActionTable, { target: { ...noteActions, pinned: true }, count: 2 });
    expect(batch.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Unpin',
      'Move…',
      '---',
      'Move to Trash',
    ]);
  });
});
