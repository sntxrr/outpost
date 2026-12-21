import { JSDOM } from 'jsdom';

const DOM_GLOBAL_KEYS = [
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

/**
 * Test-only: installs a jsdom window as the global DOM so a real CodeMirror
 * `EditorView` can mount inside the React Native Jest environment. Returns a
 * function that restores the previous globals.
 */
export function installJsdomGlobals(): { dom: JSDOM; restore: () => void } {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost',
    pretendToBeVisual: true,
  });
  const saved: Record<string, unknown> = {};
  for (const key of DOM_GLOBAL_KEYS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
    const value = (dom.window as unknown as Record<string, unknown>)[key];
    if (value !== undefined) {
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
  }
  const rangeProto = dom.window.Range.prototype;
  if (!rangeProto.getClientRects) {
    rangeProto.getClientRects = () =>
      ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
  }
  if (!rangeProto.getBoundingClientRect) {
    rangeProto.getBoundingClientRect = () =>
      ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) }) as DOMRect;
  }
  return {
    dom,
    restore: () => {
      for (const key of DOM_GLOBAL_KEYS) {
        if (saved[key] === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, { value: saved[key], configurable: true, writable: true });
        }
      }
      dom.window.close();
    },
  };
}
