import { waitFor } from '@testing-library/react-native';
import { JSDOM } from 'jsdom';
import { Compartment } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  createMarkdownEditorHandle,
  createStandaloneMarkdownState,
  serializeEditorDoc,
  type MarkdownEditorHandle,
} from '@outpost/notes-editor-core';

let dom: JSDOM;
const savedGlobals: Record<string, unknown> = {};
const domGlobalKeys = [
  'window',
  'Window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'SVGElement',
  'Text',
  'Document',
  'DocumentFragment',
  'Range',
  'Selection',
  'DOMParser',
  'MutationObserver',
  'Event',
  'CustomEvent',
  'CompositionEvent',
  'InputEvent',
  'KeyboardEvent',
  'MouseEvent',
  'FocusEvent',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

beforeAll(() => {
  dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'http://localhost',
    pretendToBeVisual: true,
  });
  for (const key of domGlobalKeys) {
    savedGlobals[key] = (globalThis as Record<string, unknown>)[key];
    const value = (dom.window as unknown as Record<string, unknown>)[key];
    if (value !== undefined) {
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
  }
  if (!dom.window.Range.prototype.getClientRects) {
    dom.window.Range.prototype.getClientRects = () => ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
  }
  if (!dom.window.Range.prototype.getBoundingClientRect) {
    dom.window.Range.prototype.getBoundingClientRect = () =>
      ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) }) as DOMRect;
  }
});

afterAll(() => {
  for (const key of domGlobalKeys) {
    if (savedGlobals[key] === undefined) {
      delete (globalThis as Record<string, unknown>)[key];
    } else {
      Object.defineProperty(globalThis, key, {
        value: savedGlobals[key],
        configurable: true,
        writable: true,
      });
    }
  }
  dom.window.close();
});

describe('@outpost/notes-editor-core real EditorView IME composition safety', () => {
  it('never drops composed DOM characters on compositionend and flushes held external updates only after CM6 finishes composition', async () => {
    const parent = document.createElement('div');
    document.body.appendChild(parent);

    const modeCompartment = new Compartment();
    const observedDocs: string[] = [];
    let handle: MarkdownEditorHandle | null = null;

    const state = createStandaloneMarkdownState({
      doc: 'Hello ',
      surface: 'task',
      profile: 'mobile',
      modeCompartment,
      onDocChange: (next) => observedDocs.push(next),
      onViewUpdate: (update) => handle?.onViewUpdate(update),
    });

    const view = new EditorView({ state, parent });
    handle = createMarkdownEditorHandle(view, {
      docKey: 'task:ime-1',
      revision: 1,
      modeCompartment,
      standalone: true,
    });

    try {
      // 1. Start IME composition on real EditorView contentDOM.
      view.contentDOM.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true }));
      expect(view.composing || view.compositionStarted).toBe(true);
      expect(handle.isComposing()).toBe(true);

      // 2. Simulate IME mutating the DOM line text before compositionend commits it.
      const lineEl = view.contentDOM.querySelector('.cm-line');
      expect(lineEl).not.toBeNull();
      lineEl!.textContent = 'Hello 漢';

      // 3. An external revision arrives mid-composition: MUST be held, not dispatched.
      expect(
        handle.loadDocument({ docKey: 'task:ime-1', revision: 2, doc: 'Remote after IME' }),
      ).toBe(false);

      // 4. Fire compositionend. Our handle MUST NOT synchronously dispatch inside
      //    compositionend (which would clear CM6's DOMObserver and drop '漢').
      view.contentDOM.dispatchEvent(
        new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '漢' }),
      );
      expect(serializeEditorDoc(view.state)).not.toBe('Remote after IME');

      // 5. Once CM6 flushes the composed DOM text and finishes composition:
      //    - The composed text 'Hello 漢' was observed by CM6 (never wiped).
      //    - Then the held external revision 2 applies cleanly afterward.
      await waitFor(() => {
        expect(observedDocs).toContain('Hello 漢');
        expect(handle!.isComposing()).toBe(false);
        expect(serializeEditorDoc(view.state)).toBe('Remote after IME');
        expect(handle!.getRevision()).toBe(2);
      });
    } finally {
      handle.dispose();
      view.destroy();
      parent.remove();
    }
  });
});
