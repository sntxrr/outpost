'use dom';

import {
  ALLOWED_LINK_PATTERN,
  createMailComposerExtensions,
  getSelectedInlineImage,
  removeSelectedInlineImage,
  sanitizeInlineImageWidth,
  updateSelectedInlineImageAlt,
  updateSelectedInlineImageWidth,
} from '@outpost/mail-composer-core';
import { Placeholder } from '@tiptap/extensions';
import { closeHistory } from '@tiptap/pm/history';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { useDOMImperativeHandle, type DOMProps } from 'expo/dom';
import React, { forwardRef, useCallback, useEffect, useMemo, useRef } from 'react';

import { buildEditorDomCsp, ensureDomCspMeta } from '../../editor-dom/csp';
import {
  createDebouncedChangeFlusher,
  createDomRevisionSyncController,
} from '../../editor-dom/revision-sync';
import {
  applyDomThemeTokensToDocument,
  type DomEditorThemeTokens,
} from '../../editor-dom/theme-tokens';
import {
  INITIAL_COMPOSER_TOOLBAR_STATE,
  areToolbarStatesEqual,
  type ComposeEditorDomRef,
  type ComposerFormatCommand,
  type ComposerToolbarState,
  type DomBridgeArg,
  type InlineImageDimensions,
  type InsertInlineImagePayload,
  type LoadDraftPayload,
  type SelectedComposerImage,
} from './types';

export interface ComposeEditorDomProps {
  readonly dom?: DOMProps;
  readonly themeTokensJson: string;
  readonly placeholder?: string;
  readonly isDev?: boolean;
  readonly onDomReady: () => void;
  readonly onHtmlChange: (html: string, revision: number) => void;
  readonly onHtmlSnapshot: (requestId: string, html: string) => void;
  readonly onDraftLoaded: (draftKey: string, revision: number, elapsedMs: number) => void;
  readonly onToolbarStateChange: (stateJson: string) => void;
  readonly onSelectedImageChange: (selectedJson: string | null) => void;
  readonly onFocusChange?: (focused: boolean) => void;
}

const STYLE_ELEMENT_ID = 'outpost-mail-composer-dom-style';

const COMPOSER_CSS = `
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow-x: hidden;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  background: var(--bg-canvas, #ffffff);
  color: var(--text-primary, #111318);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  font-size: 16px;
  line-height: 1.55;
  -webkit-text-size-adjust: 100%;
}

#root, .outpost-compose-dom-root {
  min-height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg-canvas, #ffffff);
}

.compose-editor-content {
  flex: 1;
  min-height: calc(100vh - 24px);
  padding: 12px 16px 48px 16px;
  outline: none;
  word-wrap: break-word;
  overflow-wrap: anywhere;
  color: var(--text-primary, #111318);
  caret-color: var(--accent, #2563eb);
}

.compose-editor-content > * + * {
  margin-top: 0.6em;
}

.compose-editor-content p {
  margin: 0;
}

.compose-editor-content h1 {
  margin: 0;
  font-size: 1.375rem;
  line-height: 1.3;
  font-weight: 600;
}

.compose-editor-content h2 {
  margin: 0;
  font-size: 1.1875rem;
  line-height: 1.35;
  font-weight: 600;
}

.compose-editor-content h3 {
  margin: 0;
  font-size: 1.0625rem;
  line-height: 1.4;
  font-weight: 600;
}

.compose-editor-content h4 {
  margin: 0;
  font-size: 0.96875rem;
  line-height: 1.45;
  font-weight: 600;
}

.compose-editor-content ul,
.compose-editor-content ol {
  margin: 0;
  padding-left: 1.5rem;
}

.compose-editor-content ul {
  list-style-type: disc;
}

.compose-editor-content ul ul {
  list-style-type: circle;
}

.compose-editor-content ul ul ul {
  list-style-type: square;
}

.compose-editor-content ol {
  list-style-type: decimal;
}

.compose-editor-content ol ol {
  list-style-type: lower-alpha;
}

.compose-editor-content ol ol ol {
  list-style-type: lower-roman;
}

.compose-editor-content li > p {
  margin: 0;
}

.compose-editor-content blockquote {
  margin: 0;
  padding-left: 0.75rem;
  border-left: 3px solid var(--border-strong, #9ca3af);
  color: var(--text-secondary, #4b5563);
}

.compose-editor-content blockquote blockquote {
  margin-top: 0.45em;
}

.compose-editor-content code {
  padding: 0.1em 0.35em;
  border-radius: 4px;
  background: var(--bg-code, rgba(127, 127, 127, 0.14));
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.875em;
}

.compose-editor-content pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: 6px;
  overflow-x: auto;
  background: var(--bg-code, rgba(127, 127, 127, 0.14));
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.875em;
}

.compose-editor-content pre code {
  padding: 0;
  background: transparent;
}

.compose-editor-content a {
  color: var(--accent-text, #2563eb);
  text-decoration: underline;
}

.compose-editor-content hr {
  border: 0;
  border-top: 1px solid var(--border-hairline, #e5e7eb);
  margin: 0.9em 0;
}

.compose-editor-content div[data-signature] {
  margin-top: 1em;
  padding-top: 0.65em;
  border-top: 1px dashed var(--border-hairline, #d1d5db);
  color: var(--text-secondary, #4b5563);
}

.compose-editor-content img.compose-inline-image {
  display: block;
  max-width: 100%;
  height: auto;
  border-radius: 0;
  margin: 0.5em 0;
  cursor: pointer;
}

.compose-editor-content img.compose-inline-image.ProseMirror-selectednode {
  outline: 2.5px solid var(--accent, #2563eb);
  outline-offset: 2px;
}

.compose-editor-content p.is-editor-empty:first-child::before {
  content: attr(data-placeholder);
  float: left;
  height: 0;
  pointer-events: none;
  color: var(--text-muted, #9ca3af);
}
`;

function ensureComposerStylesheet(doc: Document): void {
  if (doc.getElementById(STYLE_ELEMENT_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = COMPOSER_CSS;
  doc.head.appendChild(style);
}

function readToolbarState(editor: Editor): ComposerToolbarState {
  let headingLevel: 0 | 1 | 2 | 3 | 4 = 0;
  if (editor.isActive('heading', { level: 1 })) headingLevel = 1;
  else if (editor.isActive('heading', { level: 2 })) headingLevel = 2;
  else if (editor.isActive('heading', { level: 3 })) headingLevel = 3;
  else if (editor.isActive('heading', { level: 4 })) headingLevel = 4;

  return {
    bold: editor.isActive('bold'),
    italic: editor.isActive('italic'),
    underline: editor.isActive('underline'),
    strike: editor.isActive('strike'),
    headingLevel,
    bulletList: editor.isActive('bulletList'),
    orderedList: editor.isActive('orderedList'),
    canIndent: editor.can().sinkListItem('listItem'),
    canOutdent: editor.can().liftListItem('listItem'),
    blockquote: editor.isActive('blockquote'),
    code: editor.isActive('code'),
    codeBlock: editor.isActive('codeBlock'),
    link: editor.isActive('link'),
    canUndo: editor.can().undo(),
    canRedo: editor.can().redo(),
    isFocused: editor.isFocused,
  };
}

function findDomImageAtPos(editor: Editor, pos: number): HTMLImageElement | null {
  const dom = editor.view.nodeDOM(pos);
  if (dom instanceof HTMLImageElement) return dom;
  if (dom instanceof HTMLElement) return dom.querySelector('img');
  return null;
}

function serializeSelectedImage(
  editor: Editor,
  dimsMap: Readonly<Record<string, InlineImageDimensions>>,
): SelectedComposerImage | null {
  const selected = getSelectedInlineImage(editor);
  if (!selected) return null;
  const known = dimsMap[selected.src];
  const imgEl = findDomImageAtPos(editor, selected.pos);
  const naturalWidth =
    known?.naturalWidth && known.naturalWidth > 0
      ? known.naturalWidth
      : imgEl && imgEl.naturalWidth > 0
        ? imgEl.naturalWidth
        : null;
  const naturalHeight =
    known?.naturalHeight && known.naturalHeight > 0
      ? known.naturalHeight
      : imgEl && imgEl.naturalHeight > 0
        ? imgEl.naturalHeight
        : null;
  return {
    pos: selected.pos,
    src: selected.src,
    alt: selected.alt,
    width: selected.width,
    naturalWidth,
    naturalHeight,
  };
}

function refreshRenderedImagePreviews(
  editor: Editor,
  previewMap: Readonly<Record<string, string>>,
): void {
  const imgs = editor.view.dom.querySelectorAll<HTMLImageElement>('img.compose-inline-image');
  for (const img of imgs) {
    const canonical = img.getAttribute('data-canonical-src');
    if (!canonical) continue;
    const preview = previewMap[canonical];
    if (preview && img.getAttribute('src') !== preview) {
      img.setAttribute('src', preview);
    }
  }
}

function normalizeLinkUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const candidate = !/^[a-z][a-z0-9+.-]*:/iu.test(value) ? `https://${value}` : value;
  return ALLOWED_LINK_PATTERN.test(candidate) ? candidate : null;
}

const ComposeEditorDom = forwardRef<ComposeEditorDomRef, ComposeEditorDomProps>(
  function ComposeEditorDom(
    {
      themeTokensJson,
      placeholder = 'Write your message',
      isDev = false,
      onDomReady,
      onHtmlChange,
      onHtmlSnapshot,
      onDraftLoaded,
      onToolbarStateChange,
      onSelectedImageChange,
      onFocusChange,
    },
    ref,
  ) {
    const previewMapRef = useRef<Record<string, string>>({});
    const imageDimsRef = useRef<Record<string, InlineImageDimensions>>({});
    const lastToolbarStateRef = useRef<ComposerToolbarState>(INITIAL_COMPOSER_TOOLBAR_STATE);
    const lastSelectedImageJsonRef = useRef<string | null>(null);
    const syncRef = useRef(createDomRevisionSyncController<LoadDraftPayload>());
    const editorRef = useRef<Editor | null>(null);

    const onHtmlChangeRef = useRef(onHtmlChange);
    const onHtmlSnapshotRef = useRef(onHtmlSnapshot);
    const onDraftLoadedRef = useRef(onDraftLoaded);
    const onToolbarStateChangeRef = useRef(onToolbarStateChange);
    const onSelectedImageChangeRef = useRef(onSelectedImageChange);
    const onFocusChangeRef = useRef(onFocusChange);
    const onDomReadyRef = useRef(onDomReady);

    useEffect(() => {
      onHtmlChangeRef.current = onHtmlChange;
      onHtmlSnapshotRef.current = onHtmlSnapshot;
      onDraftLoadedRef.current = onDraftLoaded;
      onToolbarStateChangeRef.current = onToolbarStateChange;
      onSelectedImageChangeRef.current = onSelectedImageChange;
      onFocusChangeRef.current = onFocusChange;
      onDomReadyRef.current = onDomReady;
    }, [
      onHtmlChange,
      onHtmlSnapshot,
      onDraftLoaded,
      onToolbarStateChange,
      onSelectedImageChange,
      onFocusChange,
      onDomReady,
    ]);

    const changeFlusherRef = useRef(
      createDebouncedChangeFlusher<{ html: string; revision: number }>(180, ({ html, revision }) => {
        onHtmlChangeRef.current(html, revision);
      }),
    );

    useEffect(() => {
      const flusher = changeFlusherRef.current;
      return () => flusher.cancel();
    }, []);

    // Inject defense-in-depth CSP & base stylesheet on mount.
    useEffect(() => {
      if (typeof document === 'undefined') return;
      ensureDomCspMeta(document, buildEditorDomCsp({ dev: isDev }));
      ensureComposerStylesheet(document);
    }, [isDev]);

    // Apply flat resolved CSS tokens whenever theme changes.
    useEffect(() => {
      if (typeof document === 'undefined') return;
      try {
        const tokens = JSON.parse(themeTokensJson) as DomEditorThemeTokens;
        applyDomThemeTokensToDocument(document, tokens);
      } catch {
        // Ignore malformed token payloads during early hydration.
      }
    }, [themeTokensJson]);

    const emitEditorUiState = useCallback((current: Editor, force = false) => {
      const nextToolbar = readToolbarState(current);
      if (force || !areToolbarStatesEqual(lastToolbarStateRef.current, nextToolbar)) {
        lastToolbarStateRef.current = nextToolbar;
        onToolbarStateChangeRef.current(JSON.stringify(nextToolbar));
      }

      const selected = serializeSelectedImage(current, imageDimsRef.current);
      const nextSelectedJson = selected ? JSON.stringify(selected) : null;
      if (force || lastSelectedImageJsonRef.current !== nextSelectedJson) {
        lastSelectedImageJsonRef.current = nextSelectedJson;
        onSelectedImageChangeRef.current(nextSelectedJson);
      }
    }, []);

    const extensions = useMemo(
      () => [
        ...createMailComposerExtensions({
          allowPending: true,
          resolvePreviewSrc: (canonicalSrc) => previewMapRef.current[canonicalSrc] ?? null,
        }),
        Placeholder.configure({ placeholder }),
      ],
      [placeholder],
    );

    const applyDraftPayload = useCallback(
      (current: Editor, payload: LoadDraftPayload) => {
        const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        changeFlusherRef.current.cancel();
        previewMapRef.current = { ...(payload.previewMap ?? {}) };
        imageDimsRef.current = { ...(payload.imageDimensions ?? {}) };
        current.commands.setContent(payload.html ?? '', { emitUpdate: false });
        refreshRenderedImagePreviews(current, previewMapRef.current);
        emitEditorUiState(current, true);
        const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        onDraftLoadedRef.current(
          payload.draftKey,
          payload.revision,
          Math.max(0, Math.round(endedAt - startedAt)),
        );
      },
      [emitEditorUiState],
    );

    const editor = useEditor({
      extensions,
      content: '',
      immediatelyRender: true,
      editorProps: {
        attributes: {
          class: 'compose-editor-content',
          role: 'textbox',
          'aria-multiline': 'true',
          'data-testid': 'compose-dom-body',
          spellcheck: 'true',
          autocapitalize: 'sentences',
          autocorrect: 'on',
        },
        handleDOMEvents: {
          compositionstart: () => {
            syncRef.current.beginComposition();
            return false;
          },
          compositionend: () => {
            const deferred = syncRef.current.endComposition();
            if (deferred?.payload && editorRef.current && !editorRef.current.isDestroyed) {
              applyDraftPayload(editorRef.current, deferred.payload);
            }
            return false;
          },
          click: (view, event) => {
            const target = event.target;
            if (
              !(target instanceof HTMLImageElement) ||
              !target.classList.contains('compose-inline-image')
            ) {
              return false;
            }
            let foundPos: number | null = null;
            view.state.doc.descendants((node, pos) => {
              if (foundPos !== null) return false;
              if (node.type.name === 'inlineImage' && view.nodeDOM(pos) === target) {
                foundPos = pos;
                return false;
              }
              return true;
            });
            if (foundPos === null) return false;
            view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, foundPos)));
            view.focus();
            return true;
          },
        },
      },
      onUpdate: ({ editor: current }) => {
        const rev = syncRef.current.recordLocalEdit();
        const html = current.isEmpty ? '' : current.getHTML();
        changeFlusherRef.current.schedule({ html, revision: rev });
        emitEditorUiState(current);
      },
      onSelectionUpdate: ({ editor: current }) => {
        emitEditorUiState(current);
      },
      onFocus: ({ editor: current }) => {
        onFocusChangeRef.current?.(true);
        emitEditorUiState(current);
      },
      onBlur: ({ editor: current }) => {
        changeFlusherRef.current.flush();
        onFocusChangeRef.current?.(false);
        emitEditorUiState(current);
      },
    });

    editorRef.current = editor;

    useDOMImperativeHandle(
      ref,
      () => ({
        loadDraft: (payloadJson: DomBridgeArg) => {
          const current = editorRef.current;
          if (!current || current.isDestroyed || typeof payloadJson !== 'string') return;
          const payload = JSON.parse(payloadJson) as LoadDraftPayload;
          const applied = syncRef.current.enqueueOrApplyExternal({
            draftKey: payload.draftKey,
            revision: payload.revision,
            payload,
          });
          if (applied?.payload) {
            applyDraftPayload(current, applied.payload);
          }
        },

        execCommand: (command: DomBridgeArg) => {
          const current = editorRef.current;
          if (!current || current.isDestroyed || typeof command !== 'string') return;
          const cmd = command as ComposerFormatCommand;
          const chain = current.chain().focus();

          switch (cmd) {
            case 'bold':
              chain.toggleBold().run();
              break;
            case 'italic':
              chain.toggleItalic().run();
              break;
            case 'underline':
              chain.toggleUnderline().run();
              break;
            case 'strike':
              chain.toggleStrike().run();
              break;
            case 'paragraph':
              chain.setParagraph().run();
              break;
            case 'heading1':
              chain.toggleHeading({ level: 1 }).run();
              break;
            case 'heading2':
              chain.toggleHeading({ level: 2 }).run();
              break;
            case 'heading3':
              chain.toggleHeading({ level: 3 }).run();
              break;
            case 'heading4':
              chain.toggleHeading({ level: 4 }).run();
              break;
            case 'headingToggle':
              chain.toggleHeading({ level: 2 }).run();
              break;
            case 'bulletList':
              chain.toggleBulletList().run();
              break;
            case 'orderedList':
              chain.toggleOrderedList().run();
              break;
            case 'indent':
              chain.sinkListItem('listItem').run();
              current.view.dispatch(closeHistory(current.state.tr));
              break;
            case 'outdent':
              chain.liftListItem('listItem').run();
              current.view.dispatch(closeHistory(current.state.tr));
              break;
            case 'blockquote':
              chain.toggleBlockquote().run();
              break;
            case 'code':
              chain.toggleCode().run();
              break;
            case 'codeBlock':
              chain.toggleCodeBlock().run();
              break;
            case 'horizontalRule':
              chain.setHorizontalRule().run();
              break;
            case 'undo':
              chain.undo().run();
              break;
            case 'redo':
              chain.redo().run();
              break;
            case 'unsetLink':
              chain.extendMarkRange('link').unsetLink().run();
              break;
          }
          emitEditorUiState(current, true);
        },

        setLink: (href: DomBridgeArg) => {
          const current = editorRef.current;
          if (!current || current.isDestroyed || typeof href !== 'string') return;
          const normalized = normalizeLinkUrl(href);
          if (!normalized) return;
          current.chain().focus().extendMarkRange('link').setLink({ href: normalized }).run();
          emitEditorUiState(current, true);
        },

        insertInlineImage: (payloadJson: DomBridgeArg) => {
          const current = editorRef.current;
          if (!current || current.isDestroyed || typeof payloadJson !== 'string') return;
          const payload = JSON.parse(payloadJson) as InsertInlineImagePayload;
          previewMapRef.current[payload.src] = payload.previewDataUrl;
          if (payload.naturalWidth && payload.naturalHeight) {
            imageDimsRef.current[payload.src] = {
              naturalWidth: payload.naturalWidth,
              naturalHeight: payload.naturalHeight,
            };
          }
          const sanitizedWidth = sanitizeInlineImageWidth(payload.width);
          // Insert without making native focus a precondition so returning from
          // iOS PHPickerViewController on the very first attempt never drops the image.
          const inserted = current.commands.insertInlineImage({
            src: payload.src,
            alt: payload.alt,
            width: sanitizedWidth,
          });
          if (!inserted) {
            current.commands.insertContentAt(current.state.doc.content.size, {
              type: 'inlineImage',
              attrs: {
                src: payload.src,
                alt: payload.alt ?? '',
                width: sanitizedWidth,
              },
            });
          }
          current.view.dispatch(closeHistory(current.state.tr));
          refreshRenderedImagePreviews(current, previewMapRef.current);
          current.commands.focus();
          const rev = syncRef.current.recordLocalEdit();
          changeFlusherRef.current.cancel();
          onHtmlChangeRef.current(current.isEmpty ? '' : current.getHTML(), rev);
          emitEditorUiState(current, true);
        },

        updatePreviewMap: (previewMapJson: DomBridgeArg) => {
          if (typeof previewMapJson !== 'string') return;
          const current = editorRef.current;
          const next = JSON.parse(previewMapJson) as Record<string, string>;
          previewMapRef.current = { ...previewMapRef.current, ...next };
          if (current && !current.isDestroyed) {
            refreshRenderedImagePreviews(current, previewMapRef.current);
          }
        },

        setSelectedImageWidth: (width: DomBridgeArg) => {
          const current = editorRef.current;
          if (!current || current.isDestroyed) return;
          const selected = serializeSelectedImage(current, imageDimsRef.current);
          if (!selected) return;
          const nextWidth = typeof width === 'number' ? width : null;
          updateSelectedInlineImageWidth(current, nextWidth, selected.naturalWidth);
          emitEditorUiState(current, true);
        },

        setSelectedImageAlt: (alt: DomBridgeArg) => {
          const current = editorRef.current;
          if (!current || current.isDestroyed || typeof alt !== 'string') return;
          updateSelectedInlineImageAlt(current, alt);
          emitEditorUiState(current, true);
        },

        removeSelectedImage: () => {
          const current = editorRef.current;
          if (!current || current.isDestroyed) return;
          removeSelectedInlineImage(current);
          emitEditorUiState(current, true);
        },

        clearImageSelection: () => {
          const current = editorRef.current;
          if (!current || current.isDestroyed) return;
          const selected = getSelectedInlineImage(current);
          if (!selected) return;
          const node = current.state.doc.nodeAt(selected.pos);
          if (!node) return;
          const after = Math.min(selected.pos + node.nodeSize, current.state.doc.content.size);
          const nextSel = TextSelection.near(current.state.doc.resolve(after));
          current.view.dispatch(current.state.tr.setSelection(nextSel));
          emitEditorUiState(current, true);
        },

        setSignatureHtml: (signatureHtml: DomBridgeArg) => {
          const current = editorRef.current;
          if (!current || current.isDestroyed) return;
          const htmlText = typeof signatureHtml === 'string' ? signatureHtml : null;
          const ranges: { from: number; to: number }[] = [];
          current.state.doc.descendants((node, pos) => {
            if (node.type.name === 'signature') {
              ranges.push({ from: pos, to: pos + node.nodeSize });
              return false;
            }
            return true;
          });
          // Delete all existing signature blocks from bottom to top so positions stay valid.
          for (let i = ranges.length - 1; i >= 0; i -= 1) {
            const r = ranges[i]!;
            current.commands.deleteRange(r);
          }
          if (htmlText && htmlText.trim()) {
            // Strip any outer data-signature wrapper or active tags before re-wrapping cleanly.
            const stripped = htmlText
              .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, '')
              .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, '')
              .replace(/<div\b[^>]*\bdata-signature\b[^>]*>([\s\S]*?)<\/div>/iu, '$1')
              .trim();
            if (stripped) {
              const wrapped = `<div data-signature="">${stripped}</div>`;
              current.commands.insertContentAt(current.state.doc.content.size, wrapped);
            }
          }
          current.view.dispatch(closeHistory(current.state.tr));
          emitEditorUiState(current, true);
        },

        focusEditor: (position: DomBridgeArg) => {
          const current = editorRef.current;
          if (!current || current.isDestroyed) return;
          const pos = position === 'end' || position === 'all' ? position : 'start';
          current.commands.focus(pos);
        },

        blurEditor: () => {
          const current = editorRef.current;
          if (!current || current.isDestroyed) return;
          changeFlusherRef.current.flush();
          current.commands.blur();
        },

        selectFirstInlineImage: () => {
          const current = editorRef.current;
          if (!current || current.isDestroyed) return;
          let foundPos: number | null = null;
          current.state.doc.descendants((node, pos) => {
            if (foundPos !== null) return false;
            if (node.type.name === 'inlineImage') {
              foundPos = pos;
              return false;
            }
            return true;
          });
          if (foundPos !== null) {
            current.view.dispatch(
              current.state.tr.setSelection(NodeSelection.create(current.state.doc, foundPos)),
            );
            emitEditorUiState(current, true);
          }
        },

        requestHtmlSnapshot: (requestId: DomBridgeArg) => {
          if (typeof requestId !== 'string') return;
          const current = editorRef.current;
          changeFlusherRef.current.flush();
          const html = !current || current.isDestroyed || current.isEmpty ? '' : current.getHTML();
          onHtmlSnapshotRef.current(requestId, html);
        },
      }),
      [applyDraftPayload, emitEditorUiState],
    );

    // Notify native host after Tiptap mounts and imperative handle is registered.
    useEffect(() => {
      if (!editor) return;
      const timer = setTimeout(() => {
        onDomReadyRef.current();
      }, 0);
      return () => clearTimeout(timer);
    }, [editor]);

    return (
      <div className="outpost-compose-dom-root">
        <EditorContent editor={editor} />
      </div>
    );
  },
);

export default ComposeEditorDom;
