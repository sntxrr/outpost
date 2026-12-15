import { describe, expect, it } from 'vitest';
import { shouldAutoFocusNoteTitle, type FocusContainerLike, type FocusTargetLike } from './note-editor-pane';

function makeTarget(matchedSelectors: readonly string[]): FocusTargetLike {
  return {
    closest(selector: string) {
      const parts = selector.split(',').map((s) => s.trim());
      return matchedSelectors.some((m) => parts.includes(m)) ? {} : null;
    },
  };
}

describe('shouldAutoFocusNoteTitle', () => {
  it('allows autofocus when focus is on body, a toolbar button outside the pane, or inside the pane', () => {
    const body = makeTarget([]);
    const documentElement = makeTarget([]);
    const titleInput = makeTarget(['input']);
    const newNoteButton = makeTarget([]);
    const pane: FocusContainerLike = { contains: (target) => target === titleInput };

    expect(shouldAutoFocusNoteTitle(null, pane, { body, documentElement })).toBe(true);
    expect(shouldAutoFocusNoteTitle(body, pane, { body, documentElement })).toBe(true);
    expect(shouldAutoFocusNoteTitle(documentElement, pane, { body, documentElement })).toBe(true);
    expect(shouldAutoFocusNoteTitle(newNoteButton, pane, { body, documentElement })).toBe(true);
    expect(shouldAutoFocusNoteTitle(titleInput, pane, { body, documentElement })).toBe(true);
  });

  it('skips autofocus when focus is already in an external input, combobox, menu, or open dialog', () => {
    const pane: FocusContainerLike = { contains: () => false };
    const searchInput = makeTarget(['input', '[role="combobox"]']);
    const dialogButton = makeTarget(['dialog[open]']);
    const menuItem = makeTarget(['[role="menu"]']);

    expect(shouldAutoFocusNoteTitle(searchInput, pane)).toBe(false);
    expect(shouldAutoFocusNoteTitle(dialogButton, pane)).toBe(false);
    expect(shouldAutoFocusNoteTitle(menuItem, pane)).toBe(false);
  });
});
