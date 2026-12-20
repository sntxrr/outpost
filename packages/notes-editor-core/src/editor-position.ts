/*
 * Live viewport & caret persistence for mounted CodeMirror 6 views.
 *
 * Saves both raw scroll offsets and a document-anchored top-line snapshot
 * (`topPos` + `topOffset`) so restoring into notes with Styled headings,
 * code blocks, tables, or images lands on the exact visible line regardless
 * of CodeMirror's initial estimated line heights or pane width differences.
 *
 * Keeps restoration smooth across CodeMirror's measurement pass without
 * fighting user input or overwriting stored positions during an incomplete
 * mount (e.g. React StrictMode double-invoke).
 */
import { EditorView, type ViewUpdate } from '@codemirror/view';
import {
  clampSelectionOffset,
  positionStoreAdapter,
  type EditorPosition,
  type PositionStoreAdapter,
} from './position-store';

export const SAVE_POSITION_DEBOUNCE_MS = 200;
const MAX_RESTORE_FRAMES = 8;
const SETTLED_FRAMES_NEEDED = 2;

export interface ScrollOffsets {
  scrollTop: number;
  scrollLeft: number;
}

export interface ScrollAnchor {
  topPos: number;
  topOffset: number;
}

export function isPageScrollEditor(view: EditorView): boolean {
  return view.dom.closest('.notes-workspace[data-phone-screen="note"]') !== null;
}

export function readEditorScroll(view: EditorView): ScrollOffsets {
  const win = view.dom.ownerDocument.defaultView;
  if (isPageScrollEditor(view) && win) {
    return {
      scrollTop: Math.max(0, win.scrollY),
      scrollLeft: Math.max(0, win.scrollX),
    };
  }
  return {
    scrollTop: Math.max(0, view.scrollDOM.scrollTop),
    scrollLeft: Math.max(0, view.scrollDOM.scrollLeft),
  };
}

export function writeEditorScroll(view: EditorView, scrollTop: number, scrollLeft: number): void {
  const top = Math.max(0, scrollTop);
  const left = Math.max(0, scrollLeft);
  const win = view.dom.ownerDocument.defaultView;
  if (isPageScrollEditor(view) && win) {
    win.scrollTo(left, top);
    return;
  }
  view.scrollDOM.scrollTop = top;
  view.scrollDOM.scrollLeft = left;
}

function writeEditorScrollLeft(view: EditorView, scrollLeft: number): void {
  const left = Math.max(0, scrollLeft);
  const win = view.dom.ownerDocument.defaultView;
  if (isPageScrollEditor(view) && win) {
    if (Math.abs(win.scrollX - left) > 1) {
      win.scrollTo(left, win.scrollY);
    }
    return;
  }
  if (Math.abs(view.scrollDOM.scrollLeft - left) > 1) {
    view.scrollDOM.scrollLeft = left;
  }
}

function readTopAnchor(view: EditorView, scrollTop: number): ScrollAnchor | undefined {
  if (scrollTop <= 0 || typeof view.lineBlockAtHeight !== 'function') return undefined;
  try {
    let docOffset: number;
    if (isPageScrollEditor(view)) {
      const docTop = view.documentTop;
      if (typeof docTop !== 'number' || !Number.isFinite(docTop) || docTop >= 0) {
        return undefined;
      }
      docOffset = -docTop;
    } else {
      const paddingTop = view.documentPadding?.top ?? 0;
      if (scrollTop <= paddingTop) return undefined;
      docOffset = scrollTop - paddingTop;
    }
    const block = view.lineBlockAtHeight(docOffset);
    return {
      topPos: block.from,
      topOffset: Math.max(0, docOffset - block.top),
    };
  } catch {
    return undefined;
  }
}

function readScrollMetrics(view: EditorView): { scrollHeight: number; maxTop: number; maxLeft: number } {
  const doc = view.dom.ownerDocument;
  const win = doc.defaultView;
  if (isPageScrollEditor(view) && win) {
    const scroller = doc.scrollingElement ?? doc.documentElement;
    const scrollHeight = scroller.scrollHeight;
    return {
      scrollHeight,
      maxTop: Math.max(0, scrollHeight - win.innerHeight),
      maxLeft: Math.max(0, scroller.scrollWidth - win.innerWidth),
    };
  }
  const el = view.scrollDOM;
  const scrollHeight = el.scrollHeight;
  return {
    scrollHeight,
    maxTop: Math.max(0, scrollHeight - el.clientHeight),
    maxLeft: Math.max(0, el.scrollWidth - el.clientWidth),
  };
}

export interface EditorPositionController {
  restore: (scrollTop: number, scrollLeft: number, anchor?: ScrollAnchor) => void;
  cancelRestore: () => void;
  onExplicitJump: () => void;
  onEditorUpdate: (update: ViewUpdate) => void;
  switchTarget: (nextUserID: string, nextItemKey: string, suppressSaveUntilInteraction?: boolean) => void;
  flush: () => void;
  dispose: () => void;
}

export interface EditorPositionControllerOptions {
  userID: string;
  itemKey: string;
  debounceMs?: number;
  /** Skip saving until the user interacts with the editor body (used when `autoFocusTitle` owns initial focus). */
  suppressSaveUntilInteraction?: boolean;
  /** Optional persistence adapter (falls back to `positionStoreAdapter` Facet on view state). */
  positionStore?: PositionStoreAdapter;
}

export function createEditorPositionController(
  view: EditorView,
  options: EditorPositionControllerOptions,
): EditorPositionController {
  let userID = options.userID;
  let itemKey = options.itemKey;
  const debounceMs = options.debounceMs ?? SAVE_POSITION_DEBOUNCE_MS;
  let suppressSaveUntilInteraction = Boolean(options.suppressSaveUntilInteraction);
  const explicitStore = options.positionStore;

  const doc = view.dom.ownerDocument;
  const win = doc.defaultView;
  let disposed = false;
  let restoring = false;
  let rafID: number | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let lastScroll: ScrollOffsets = readEditorScroll(view);
  let lastAnchor: ScrollAnchor | undefined = readTopAnchor(view, lastScroll.scrollTop);

  function cancelFrame() {
    if (rafID !== null) {
      win?.cancelAnimationFrame(rafID);
      rafID = null;
    }
  }

  function clearSaveTimer() {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function syncSnapshotFromDOM() {
    if (disposed || !view.dom.isConnected) return;
    lastScroll = readEditorScroll(view);
    lastAnchor = readTopAnchor(view, lastScroll.scrollTop);
  }

  function cancelRestore() {
    if (!restoring && rafID === null) return;
    cancelFrame();
    restoring = false;
    syncSnapshotFromDOM();
  }

  function onExplicitJump() {
    suppressSaveUntilInteraction = false;
    cancelRestore();
  }

  function flush() {
    clearSaveTimer();
    if (disposed || restoring || suppressSaveUntilInteraction || !userID || !itemKey) return;
    if (view.dom.isConnected) {
      syncSnapshotFromDOM();
    }
    const { anchor, head } = view.state.selection.main;
    const position: EditorPosition = {
      anchor,
      head,
      scrollTop: lastScroll.scrollTop,
      scrollLeft: lastScroll.scrollLeft,
    };
    if (lastAnchor) {
      position.topPos = lastAnchor.topPos;
      position.topOffset = lastAnchor.topOffset;
    }
    const store = explicitStore ?? view.state.facet(positionStoreAdapter);
    store?.save(userID, itemKey, position);
  }

  function scheduleSave() {
    if (disposed || restoring || suppressSaveUntilInteraction) return;
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flush();
    }, debounceMs);
  }

  function restore(scrollTop: number, scrollLeft: number, anchor?: ScrollAnchor) {
    if (disposed) return;
    cancelRestore();
    clearSaveTimer();
    suppressSaveUntilInteraction = false;

    const targetTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
    const targetLeft = Math.max(0, Number.isFinite(scrollLeft) ? scrollLeft : 0);
    const useAnchor =
      anchor !== undefined &&
      targetTop > 0 &&
      typeof view.dispatch === 'function' &&
      typeof view.lineBlockAt === 'function';

    if (!useAnchor && targetTop === 0 && targetLeft === 0) {
      writeEditorScroll(view, 0, 0);
      lastScroll = { scrollTop: 0, scrollLeft: 0 };
      lastAnchor = undefined;
      return;
    }

    restoring = true;

    if (useAnchor) {
      const clampedPos = clampSelectionOffset(anchor.topPos, view.state.doc.length, 0);
      const yMargin = -Math.max(0, Number.isFinite(anchor.topOffset) ? anchor.topOffset : 0);
      const applyAnchor = () => {
        view.dispatch({
          effects: EditorView.scrollIntoView(clampedPos, { y: 'start', yMargin }),
        });
        if (targetLeft > 0) writeEditorScrollLeft(view, targetLeft);
        view.requestMeasure();
      };

      applyAnchor();

      if (!win || typeof win.requestAnimationFrame !== 'function') {
        syncSnapshotFromDOM();
        restoring = false;
        return;
      }

      let frame = 0;
      let settled = 0;
      let prevTop = readEditorScroll(view).scrollTop;
      let prevHeight = readScrollMetrics(view).scrollHeight;

      const step = () => {
        rafID = null;
        if (disposed || !restoring || !view.dom.isConnected) {
          restoring = false;
          return;
        }
        frame += 1;
        const current = readEditorScroll(view);
        const metrics = readScrollMetrics(view);
        const topStable = Math.abs(current.scrollTop - prevTop) <= 1;
        const heightStable = metrics.scrollHeight === prevHeight;

        // Re-anchor once if measurements shifted line heights or viewport hasn't moved yet.
        if (frame === 1 || !heightStable || (current.scrollTop === 0 && targetTop > 0 && metrics.maxTop > 0)) {
          applyAnchor();
        } else if (targetLeft > 0) {
          writeEditorScrollLeft(view, targetLeft);
        }

        const after = readEditorScroll(view);
        const afterMetrics = readScrollMetrics(view);
        const leftReached = Math.abs(after.scrollLeft - Math.min(targetLeft, afterMetrics.maxLeft)) <= 1;
        if (frame > 1 && topStable && heightStable && leftReached) {
          settled += 1;
        } else {
          settled = 0;
        }
        prevTop = after.scrollTop;
        prevHeight = afterMetrics.scrollHeight;

        if (settled >= SETTLED_FRAMES_NEEDED || frame >= MAX_RESTORE_FRAMES) {
          restoring = false;
          syncSnapshotFromDOM();
          return;
        }
        rafID = win.requestAnimationFrame(step);
      };

      rafID = win.requestAnimationFrame(step);
      return;
    }

    writeEditorScroll(view, targetTop, targetLeft);
    view.requestMeasure();

    if (!win || typeof win.requestAnimationFrame !== 'function') {
      syncSnapshotFromDOM();
      restoring = false;
      return;
    }

    let frame = 0;
    let settled = 0;
    let prevHeight = readScrollMetrics(view).scrollHeight;

    const step = () => {
      rafID = null;
      if (disposed || !restoring || !view.dom.isConnected) {
        restoring = false;
        return;
      }
      frame += 1;
      writeEditorScroll(view, targetTop, targetLeft);
      view.requestMeasure();

      const current = readEditorScroll(view);
      const metrics = readScrollMetrics(view);
      const expectedTop = Math.min(targetTop, metrics.maxTop);
      const expectedLeft = Math.min(targetLeft, metrics.maxLeft);
      const reached =
        Math.abs(current.scrollTop - expectedTop) <= 1 &&
        Math.abs(current.scrollLeft - expectedLeft) <= 1;
      const heightStable = metrics.scrollHeight === prevHeight;
      prevHeight = metrics.scrollHeight;

      if (reached && heightStable) {
        settled += 1;
      } else {
        settled = 0;
      }

      if (settled >= SETTLED_FRAMES_NEEDED || frame >= MAX_RESTORE_FRAMES) {
        restoring = false;
        syncSnapshotFromDOM();
        return;
      }
      rafID = win.requestAnimationFrame(step);
    };

    rafID = win.requestAnimationFrame(step);
  }

  function handleUserInput() {
    if (disposed) return;
    suppressSaveUntilInteraction = false;
    if (restoring) {
      cancelRestore();
    }
  }

  function handleWindowUserInput() {
    if (disposed || !isPageScrollEditor(view)) return;
    handleUserInput();
  }

  function handleScrollDOMScroll() {
    if (disposed || restoring || suppressSaveUntilInteraction || isPageScrollEditor(view)) return;
    syncSnapshotFromDOM();
    scheduleSave();
  }

  function handleWindowScroll() {
    if (disposed || restoring || suppressSaveUntilInteraction || !isPageScrollEditor(view)) return;
    syncSnapshotFromDOM();
    scheduleSave();
  }

  function handleVisibilityChange() {
    if (doc.visibilityState === 'hidden') {
      flush();
    }
  }

  function onEditorUpdate(update: ViewUpdate) {
    if (disposed || (!update.docChanged && !update.selectionSet)) return;
    const userTriggered = update.transactions.some(
      (tr) =>
        tr.isUserEvent('input') ||
        tr.isUserEvent('delete') ||
        tr.isUserEvent('select') ||
        tr.isUserEvent('move') ||
        tr.isUserEvent('undo') ||
        tr.isUserEvent('redo'),
    );
    if (userTriggered) {
      suppressSaveUntilInteraction = false;
      if (restoring) {
        cancelRestore();
      }
    }
    if (!restoring && !suppressSaveUntilInteraction) {
      scheduleSave();
    }
  }

  function switchTarget(nextUserID: string, nextItemKey: string, nextSuppress = false) {
    if (disposed) return;
    flush();
    cancelRestore();
    clearSaveTimer();
    userID = nextUserID;
    itemKey = nextItemKey;
    suppressSaveUntilInteraction = nextSuppress;
    syncSnapshotFromDOM();
  }

  function dispose() {
    if (disposed) return;
    flush();
    cancelFrame();
    clearSaveTimer();
    restoring = false;
    disposed = true;
    view.scrollDOM.removeEventListener('scroll', handleScrollDOMScroll);
    view.dom.removeEventListener('wheel', handleUserInput);
    view.dom.removeEventListener('pointerdown', handleUserInput);
    view.dom.removeEventListener('touchstart', handleUserInput);
    win?.removeEventListener('scroll', handleWindowScroll);
    win?.removeEventListener('wheel', handleWindowUserInput);
    win?.removeEventListener('touchstart', handleWindowUserInput);
    win?.removeEventListener('pagehide', flush);
    doc.removeEventListener('visibilitychange', handleVisibilityChange);
  }

  view.scrollDOM.addEventListener('scroll', handleScrollDOMScroll, { passive: true });
  view.dom.addEventListener('wheel', handleUserInput, { passive: true });
  view.dom.addEventListener('pointerdown', handleUserInput, { passive: true });
  view.dom.addEventListener('touchstart', handleUserInput, { passive: true });
  win?.addEventListener('scroll', handleWindowScroll, { passive: true });
  win?.addEventListener('wheel', handleWindowUserInput, { passive: true });
  win?.addEventListener('touchstart', handleWindowUserInput, { passive: true });
  win?.addEventListener('pagehide', flush);
  doc.addEventListener('visibilitychange', handleVisibilityChange);

  return {
    restore,
    cancelRestore,
    onExplicitJump,
    onEditorUpdate,
    switchTarget,
    flush,
    dispose,
  };
}
