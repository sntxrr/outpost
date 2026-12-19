import { JSDOM } from 'jsdom';
import { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { NodeSelection } from '@tiptap/pm/state';
import {
  createMailComposerExtensions,
  getSelectedInlineImage,
  removeSelectedInlineImage,
  updateSelectedInlineImageAlt,
  updateSelectedInlineImageWidth,
} from '@outpost/mail-composer-core';

import {
  GATE2_DEFAULT_PREVIEW_MAP,
  GATE2_INSERTED_PNG_DATA_URL,
  GATE2_SAMPLE_PNG_DATA_URL,
  GATE2_WEB_DRAFT_IMAGE_ALT,
  GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC,
  TIPTAP_GATE2_SAMPLE_DRAFT,
  evaluateGate2RoundTrip,
} from './gate2-fixtures';
import {
  assertNoLocalFileOrDataImageLeaks,
  createPendingInlineImageSrc,
  extractCanonicalInlineImageAttrs,
} from './inline-image-mapper';

let dom: JSDOM;
const savedGlobals: Record<string, unknown> = {};
const domGlobalKeys = [
  'document',
  'DOMParser',
  'HTMLElement',
  'HTMLImageElement',
  'Node',
  'NodeFilter',
  'Element',
  'Range',
  'MutationObserver',
] as const;

beforeAll(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://outpost.local/',
  });
  const g = globalThis as Record<string, unknown>;
  const w = dom.window as unknown as Record<string, unknown>;
  for (const key of domGlobalKeys) {
    savedGlobals[key] = g[key];
    g[key] = w[key];
  }
  savedGlobals.getSelection = g.getSelection;
  savedGlobals.addEventListener = g.addEventListener;
  savedGlobals.removeEventListener = g.removeEventListener;
  savedGlobals.getComputedStyle = g.getComputedStyle;
  g.getSelection = dom.window.getSelection.bind(dom.window);
  g.addEventListener = dom.window.addEventListener.bind(dom.window);
  g.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
});

afterAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const key of domGlobalKeys) {
    g[key] = savedGlobals[key];
  }
  g.getSelection = savedGlobals.getSelection;
  g.addEventListener = savedGlobals.addEventListener;
  g.removeEventListener = savedGlobals.removeEventListener;
  g.getComputedStyle = savedGlobals.getComputedStyle;
  dom.window.close();
});

function createTestEditor(initialHtml: string, previewMap: Record<string, string>) {
  const element = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: createMailComposerExtensions({
      allowPending: true,
      resolvePreviewSrc: (src) => previewMap[src] ?? null,
    }),
    content: initialHtml,
  });
  return {
    editor,
    element,
    cleanup: () => {
      editor.destroy();
      element.remove();
    },
  };
}

describe('Tiptap v3 shared composer core round-trip (Gate 2 Checks 2 & 3)', () => {
  it('round-trips realistic web Tiptap draft with 100% fidelity across open -> edit -> save -> reopen', () => {
    const previewMap = { ...GATE2_DEFAULT_PREVIEW_MAP };
    const first = createTestEditor(TIPTAP_GATE2_SAMPLE_DRAFT, previewMap);
    try {
      const initialSavedHtml = first.editor.getHTML();
      const report1 = evaluateGate2RoundTrip(initialSavedHtml);
      expect(report1.failures).toEqual([]);
      expect(report1.passed).toBe(true);

      // Verify live DOM NodeView displays preview data: URL while canonical src stays in ProseMirror.
      const domImg = first.element.querySelector<HTMLImageElement>('img.compose-inline-image');
      expect(domImg).not.toBeNull();
      expect(domImg?.getAttribute('src')).toBe(GATE2_SAMPLE_PNG_DATA_URL);
      expect(domImg?.getAttribute('data-canonical-src')).toBe(GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC);
      expect(domImg?.getAttribute('alt')).toBe(GATE2_WEB_DRAFT_IMAGE_ALT);
      expect(domImg?.getAttribute('width')).toBe('480');

      // Reopen saved HTML in a fresh web/mobile editor instance and confirm identical output.
      const reopened = createTestEditor(initialSavedHtml, previewMap);
      try {
        expect(reopened.editor.getHTML()).toBe(initialSavedHtml);
      } finally {
        reopened.cleanup();
      }
    } finally {
      first.cleanup();
    }
  });

  it('supports nested list indent (sinkListItem), outdent (liftListItem), and Undo/Redo cleanly', () => {
    const { editor, cleanup } = createTestEditor(
      '<ul><li><p>Parent item</p></li><li><p>Child candidate</p></li></ul>',
      {},
    );
    try {
      // Move selection inside second list item ("Child candidate")
      let targetPos = 0;
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.text === 'Child candidate') {
          targetPos = pos + 1;
          return false;
        }
        return true;
      });
      expect(targetPos).toBeGreaterThan(0);
      editor.commands.setTextSelection(targetPos);

      expect(editor.can().sinkListItem('listItem')).toBe(true);
      expect(editor.chain().sinkListItem('listItem').run()).toBe(true);
      // Close ProseMirror's 500ms history batch window so outdent is its own Undo step.
      editor.view.dispatch(closeHistory(editor.state.tr));
      expect(editor.getHTML()).toContain(
        '<ul><li><p>Parent item</p><ul><li><p>Child candidate</p></li></ul></li></ul>',
      );

      // Outdent restores sibling structure
      expect(editor.can().liftListItem('listItem')).toBe(true);
      expect(editor.chain().liftListItem('listItem').run()).toBe(true);
      editor.view.dispatch(closeHistory(editor.state.tr));
      expect(editor.getHTML()).toContain(
        '<ul><li><p>Parent item</p></li><li><p>Child candidate</p></li></ul>',
      );

      // Undo restores the nested list; Redo lifts it again
      expect(editor.can().undo()).toBe(true);
      expect(editor.commands.undo()).toBe(true);
      expect(editor.getHTML()).toContain(
        '<ul><li><p>Parent item</p><ul><li><p>Child candidate</p></li></ul></li></ul>',
      );

      expect(editor.can().redo()).toBe(true);
      expect(editor.commands.redo()).toBe(true);
      expect(editor.getHTML()).toContain(
        '<ul><li><p>Parent item</p></li><li><p>Child candidate</p></li></ul>',
      );
    } finally {
      cleanup();
    }
  });

  it('supports NodeSelection inline-image resize without upscaling, alt edits, Undo/Redo, and zero file:// leaks', () => {
    const pendingSrc = createPendingInlineImageSrc('heic_photo_01');
    const previewMap: Record<string, string> = {
      ...GATE2_DEFAULT_PREVIEW_MAP,
      [pendingSrc]: GATE2_INSERTED_PNG_DATA_URL,
    };

    const { editor, element, cleanup } = createTestEditor(TIPTAP_GATE2_SAMPLE_DRAFT, previewMap);
    try {
      // Insert a converted inline photo with initial Large (640px) width
      expect(
        editor.commands.insertInlineImage({
          src: pendingSrc,
          alt: 'Converted HEIC photo',
          width: 640,
        }),
      ).toBe(true);
      editor.view.dispatch(closeHistory(editor.state.tr));

      // Select the existing web draft image via NodeSelection
      let webImgPos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (
          node.type.name === 'inlineImage' &&
          node.attrs.src === GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC
        ) {
          webImgPos = pos;
          return false;
        }
        return true;
      });
      expect(webImgPos).toBeGreaterThanOrEqual(0);
      editor.view.dispatch(
        editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, webImgPos)),
      );

      const selected = getSelectedInlineImage(editor);
      expect(selected).toEqual({
        pos: webImgPos,
        src: GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC,
        alt: GATE2_WEB_DRAFT_IMAGE_ALT,
        width: 480,
      });

      // Attempt to upscale past a 320px natural width must be rejected
      expect(updateSelectedInlineImageWidth(editor, 640, 320)).toBe(false);
      expect(getSelectedInlineImage(editor)?.width).toBe(480);

      // Downscaling to Small (240px) succeeds in a single transaction keeping NodeSelection
      expect(updateSelectedInlineImageWidth(editor, 240, 1200)).toBe(true);
      expect(getSelectedInlineImage(editor)?.width).toBe(240);

      // Updating alt text preserves src and width
      expect(updateSelectedInlineImageAlt(editor, 'Updated architecture diagram')).toBe(true);
      expect(getSelectedInlineImage(editor)?.alt).toBe('Updated architecture diagram');

      // Serialized HTML contains ONLY canonical/pending URLs and zero data:/file: leaks
      const savedHtml = editor.getHTML();
      expect(assertNoLocalFileOrDataImageLeaks(savedHtml)).toEqual({ ok: true, leakedSrcs: [] });
      expect(extractCanonicalInlineImageAttrs(savedHtml)).toEqual([
        {
          src: pendingSrc,
          alt: 'Converted HEIC photo',
          width: 640,
        },
        {
          src: GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC,
          alt: 'Updated architecture diagram',
          width: 240,
        },
      ]);

      // Meanwhile live DOM images render the hydrated data: previews
      const domImgs = Array.from(element.querySelectorAll<HTMLImageElement>('img.compose-inline-image'));
      expect(domImgs).toHaveLength(2);
      expect(domImgs[0]?.getAttribute('src')).toBe(GATE2_INSERTED_PNG_DATA_URL);
      expect(domImgs[1]?.getAttribute('src')).toBe(GATE2_SAMPLE_PNG_DATA_URL);

      // Undo reverts alt text & width cleanly; remove deletes selected image
      expect(editor.commands.undo()).toBe(true);
      expect(editor.getHTML()).toContain(`alt="${GATE2_WEB_DRAFT_IMAGE_ALT}"`);
      expect(editor.commands.undo()).toBe(true);
      expect(editor.getHTML()).toContain('width="480"');

      editor.view.dispatch(
        editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, webImgPos)),
      );
      expect(removeSelectedInlineImage(editor)).toBe(true);
      expect(editor.getHTML()).not.toContain(GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC);
    } finally {
      cleanup();
    }
  });

  it('strips untrusted remote <img>, <script>, and javascript: links on load', () => {
    const hostileHtml =
      '<p>Hi <a href="javascript:alert(1)">click</a></p>' +
      '<script>window.__pwned = true;</script>' +
      '<img src="https://tracker.evil/pixel.png" alt="tracker">' +
      `<img src="${GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC}" alt="safe" width="240">`;

    const { editor, cleanup } = createTestEditor(hostileHtml, { ...GATE2_DEFAULT_PREVIEW_MAP });
    try {
      const html = editor.getHTML();
      expect(html).not.toContain('<script');
      expect(html).not.toContain('javascript:');
      expect(html).not.toContain('tracker.evil');
      expect(html).toContain(`src="${GATE2_WEB_DRAFT_IMAGE_CANONICAL_SRC}"`);
    } finally {
      cleanup();
    }
  });
});
