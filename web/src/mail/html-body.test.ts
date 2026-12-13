import { describe, expect, it, vi } from 'vitest';
import {
  attachHTMLFrameFocusReclaim,
  reclaimHTMLFrameFocus,
  type FocusableElementLike,
  type FocusReclaimDocumentLike,
  type FocusReclaimWindowLike,
  type HTMLFrameLike,
} from './html-body';

function createFocusHarness({
  hasReadingPane = true,
  hasSelectedRow = true,
  initialVisibility = 'visible' as DocumentVisibilityState,
} = {}) {
  const readingPane: FocusableElementLike = { focus: vi.fn() };
  const selectedRow: FocusableElementLike = { focus: vi.fn() };
  const visibilityListeners = new Set<() => void>();
  const windowFocusListeners = new Set<() => void>();

  const frame: HTMLFrameLike = {
    blur: vi.fn(),
    closest: vi.fn((selector: string) =>
      hasReadingPane && selector.includes('.mail-reading-pane[tabindex]') ? readingPane : null,
    ),
  };

  let activeElement: unknown = null;
  let visibilityState: DocumentVisibilityState = initialVisibility;

  const doc: FocusReclaimDocumentLike = {
    get activeElement() {
      return activeElement;
    },
    get visibilityState() {
      return visibilityState;
    },
    querySelector: vi.fn((selector: string) =>
      hasSelectedRow && selector.includes('.mail-message-row') ? selectedRow : null,
    ),
    addEventListener: (_type, listener) => {
      visibilityListeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      visibilityListeners.delete(listener);
    },
  };

  const win: FocusReclaimWindowLike = {
    addEventListener: (_type, listener) => {
      windowFocusListeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      windowFocusListeners.delete(listener);
    },
  };

  return {
    frame,
    readingPane,
    selectedRow,
    doc,
    win,
    setActiveElement(el: unknown) {
      activeElement = el;
    },
    setVisibilityState(state: DocumentVisibilityState) {
      visibilityState = state;
    },
    dispatchVisibilityChange() {
      for (const listener of visibilityListeners) listener();
    },
    dispatchWindowFocus() {
      for (const listener of windowFocusListeners) listener();
    },
    listenerCounts() {
      return {
        visibility: visibilityListeners.size,
        windowFocus: windowFocusListeners.size,
      };
    },
  };
}

describe('HTML email iframe focus recovery', () => {
  it('blurs the iframe and focuses the reading pane with preventScroll on visibilitychange to visible', () => {
    const h = createFocusHarness({ initialVisibility: 'hidden' });
    h.setActiveElement(h.frame);

    const detach = attachHTMLFrameFocusReclaim(() => h.frame, h.doc, h.win);
    try {
      // Leaving the tab (`hidden`) must not blur or steal focus.
      h.dispatchVisibilityChange();
      expect(h.frame.blur).not.toHaveBeenCalled();
      expect(h.readingPane.focus).not.toHaveBeenCalled();

      // Returning to Outpost (`visible`) blurs the iframe and focuses the reading pane.
      h.setVisibilityState('visible');
      h.dispatchVisibilityChange();

      expect(h.frame.blur).toHaveBeenCalledTimes(1);
      expect(h.readingPane.focus).toHaveBeenCalledTimes(1);
      expect(h.readingPane.focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(h.selectedRow.focus).not.toHaveBeenCalled();
    } finally {
      detach();
    }
  });

  it('reclaims focus on window focus when document.activeElement is the iframe', () => {
    const h = createFocusHarness();
    h.setActiveElement(h.frame);

    const detach = attachHTMLFrameFocusReclaim(() => h.frame, h.doc, h.win);
    try {
      h.dispatchWindowFocus();

      expect(h.frame.blur).toHaveBeenCalledTimes(1);
      expect(h.readingPane.focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      detach();
    }
  });

  it('falls back to the selected message row when no focusable reading pane ancestor exists', () => {
    const h = createFocusHarness({ hasReadingPane: false, hasSelectedRow: true });
    h.setActiveElement(h.frame);

    expect(reclaimHTMLFrameFocus(h.frame, h.doc)).toBe(true);
    expect(h.frame.blur).toHaveBeenCalledTimes(1);
    expect(h.selectedRow.focus).toHaveBeenCalledTimes(1);
    expect(h.selectedRow.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('does nothing when focus is elsewhere or no iframe is mounted', () => {
    const h = createFocusHarness();
    const otherElement = { tagName: 'INPUT' };
    h.setActiveElement(otherElement);

    expect(reclaimHTMLFrameFocus(h.frame, h.doc)).toBe(false);
    expect(h.frame.blur).not.toHaveBeenCalled();
    expect(h.readingPane.focus).not.toHaveBeenCalled();

    expect(reclaimHTMLFrameFocus(null, h.doc)).toBe(false);
  });

  it('removes both event listeners on cleanup', () => {
    const h = createFocusHarness();
    h.setActiveElement(h.frame);

    const detach = attachHTMLFrameFocusReclaim(() => h.frame, h.doc, h.win);
    expect(h.listenerCounts()).toEqual({ visibility: 1, windowFocus: 1 });

    detach();
    expect(h.listenerCounts()).toEqual({ visibility: 0, windowFocus: 0 });

    h.dispatchVisibilityChange();
    h.dispatchWindowFocus();
    expect(h.frame.blur).not.toHaveBeenCalled();
  });
});
