'use dom';

import { startCompletion } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { Compartment, EditorSelection } from '@codemirror/state';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import {
  createEditorPositionController,
  createMarkdownEditorHandle,
  frontmatterEnd,
  openItemLinkPicker,
  resolveItemLinkInsertMarkdown,
  revealSource,
  sameMarkdownFormatState,
  type EditorMode,
  type EditorPositionController,
  type ItemLinkCandidate,
  type MarkdownEditorHandle,
  type MarkdownFormatCommand,
  type MarkdownFormatState,
  type TagSuggestion,
  type TaskWikilinkCandidate,
  type WikilinkSuggestion,
} from '@outpost/notes-editor-core';
import { loadEmojiDataset } from '@outpost/notes-editor-core/emoji';
import { useDOMImperativeHandle, type DOMProps } from 'expo/dom';
import React, { forwardRef, useCallback, useEffect, useRef } from 'react';

import { buildEditorDomCsp, ensureDomCspMeta } from '../editor-dom/csp';
import { createDebouncedChangeFlusher } from '../editor-dom/revision-sync';
import { applyDomThemeTokensToDocument } from '../editor-dom/theme-tokens';
import {
  MIN_AUTOCOMPLETE_ROW_HEIGHT,
  computeAutocompletePlacement,
} from './autocomplete-position';
import {
  buildMarkdownEditorDomState,
  createDomEditorScope,
  isDocumentSurface,
  itemLinkSourceAt,
  parseAttachmentLinkHref,
  planOpenPosition,
  type DomEditorScope,
} from './dom-adapters';
import { installLongPress } from './dom-long-press';
import {
  createDomHostRequester,
  parseMarkdownHostFeatures,
  type DomHostRequester,
  type MarkdownHostFeatures,
  type MarkdownHostRequestKind,
} from './host-bridge';
// Statically anchor the MIT-licensed emojibase-data JSON modules into the Expo
// `"use dom"` bundle so `loadEmojiDataset()` resolves strictly from the local
// bundle without Metro emitting `fetchThenEvalAsync` split chunks (which
// `connect-src 'none'` and prod `script-src 'self'` CSP intentionally block).
import './emoji-loader';
import {
  INITIAL_MARKDOWN_FORMAT_STATE,
  type DomBridgeArg,
  type MarkdownDomDiagnostics,
  type MarkdownDomLoadPayload,
  type MarkdownDomThemeTokens,
  type MarkdownEditorDomRef,
  type MarkdownEditorSurface,
} from './types';

export interface MarkdownEditorDomProps {
  readonly dom?: DOMProps;
  readonly themeTokensJson: string;
  readonly surface?: MarkdownEditorSurface;
  readonly initialMode?: EditorMode;
  readonly placeholder?: string;
  readonly isDev?: boolean;
  readonly noteSuggestionsJson?: string;
  readonly taskSuggestionsJson?: string;
  readonly tagSuggestionsJson?: string;
  readonly onDomReady: () => void;
  /**
   * Debounced local edits. `docKey` names the document the edit was made in,
   * so native can drop an edit that arrives after it switched documents.
   */
  readonly onDocChange: (
    doc: string,
    localRevision: number,
    docKey: string | null,
    sourceRevision?: number,
  ) => void;
  readonly onSnapshot: (requestId: string, doc: string) => void;
  readonly onDiagnostics?: (requestId: string, diagnosticsJson: string) => void;
  readonly onDocumentLoaded?: (docKey: string, revision: number, elapsedMs: number) => void;
  readonly onFormatStateChange: (stateJson: string) => void;
  readonly onModeChange?: (mode: EditorMode) => void;
  readonly onFocusChange?: (focused: boolean) => void;
  readonly onOpenNote?: (id: string, line?: number) => void;
  readonly onOpenTask?: (ref: string) => void;
  readonly onOpenExternalLink?: (href: string) => void;
  readonly onFilterTag?: (tag: string) => void;
  /** JSON from `markdownHostFeatures()`: which native services exist. */
  readonly hostFeaturesJson?: string;
  /** False for Drive `.md` files outside `Notes/` (Notes are linked as `outpost-item://note/<id>`). */
  readonly supportsNoteWikilinks?: boolean;
  /** Whether native can attach anything here (toolbar Attach, `![[` Embed, pasted files). */
  readonly canAttach?: boolean;
  /** A request for a native service; native answers through `deliverHostResponse`. */
  readonly onHostRequest?: (requestId: string, kind: MarkdownHostRequestKind, payloadJson: string) => void;
  /** An Item Link pill was tapped. */
  readonly onOpenItemLink?: (uri: string, label: string) => void;
  /** An Item Link pill was long-pressed (native shows Edit / Copy). */
  readonly onItemLinkLongPress?: (uri: string, label: string, source: string, pos: number) => void;
  /** The web view needs an attachment for `token` (toolbar Attach, `![[` Browse, or a paste). */
  readonly onRequestAttach?: (token: string, query: string) => void;
  /** Signals native after `completeAttachment` runs so evicted WebView insertions can recover cleanly. */
  readonly onAttachmentCompleted?: (token: string, applied: boolean) => void;
  /** A non-image attachment link was tapped. */
  readonly onOpenAttachment?: (id: string, name: string) => void;
  /** Optional reading-measure cap (px) for `.cm-content` while keeping the host full width. */
  readonly contentMaxWidth?: number;
  /** Remembered caret and scroll changed for `itemKey`. */
  readonly onSavePosition?: (itemKey: string, positionJson: string) => void;
}

const STYLE_ELEMENT_ID = 'outpost-markdown-editor-dom-style';
const VIEWPORT_META_ATTR = 'data-outpost-markdown-viewport';

const MARKDOWN_DOM_CSS = `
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
  line-height: 1.65;
  -webkit-text-size-adjust: 100%;
}

#root, .outpost-markdown-dom-root, .notes-editor-host {
  min-height: 100%;
  height: 100%;
  width: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg-canvas, #ffffff);
  color: var(--text-primary, #111318);
}

.notes-editor-host .cm-editor {
  flex: 1;
  min-height: 0;
  height: 100%;
  width: 100%;
  background: var(--bg-canvas, #ffffff);
  color: var(--text-primary, #111318);
}

.notes-editor-host .cm-editor.cm-focused,
.cm-editor[data-editor-profile="mobile"].cm-focused {
  outline: none;
}

.notes-editor-host .cm-scroller {
  overflow-x: hidden;
  overflow-y: auto;
  height: 100%;
  overscroll-behavior: contain;
  font-size: 16px;
  line-height: 1.65;
}

.cm-editor[data-editor-profile="mobile"] .cm-scroller {
  font-family: var(--font-sans);
  font-size: 16px !important;
  line-height: 1.65;
}

.cm-editor[data-editor-profile="mobile"].outpost-cm-raw .cm-scroller {
  font-family: var(--font-mono);
  font-size: 16px !important;
  line-height: 1.6;
}

.notes-editor-host .cm-content {
  box-sizing: border-box;
  width: 100%;
  max-width: var(--editor-content-max-width, none);
  margin-inline: auto;
  padding: 12px 16px 88px 16px;
  min-height: calc(100vh - 32px);
  caret-color: var(--accent, #2563eb);
  word-wrap: break-word;
  overflow-wrap: anywhere;
}

.notes-editor-host .cm-cursor,
.notes-editor-host .cm-dropCursor {
  border-left-color: var(--accent, #2563eb);
}

.notes-editor-host .cm-selectionBackground,
.notes-editor-host .cm-content ::selection {
  background: var(--selection-bg, rgba(37, 99, 235, 0.2));
}

.notes-editor-host .cm-placeholder {
  color: var(--text-muted, #9ca3af);
}

/* Styled (Live Preview) typography */
.notes-editor-host .cm-styled-h1 {
  font-size: 1.45em;
  font-weight: 700;
  line-height: 1.3;
  padding-top: 0.35em;
}

.notes-editor-host .cm-styled-h2 {
  font-size: 1.25em;
  font-weight: 650;
  line-height: 1.35;
  padding-top: 0.28em;
}

.notes-editor-host .cm-styled-h3 {
  font-size: 1.1em;
  font-weight: 650;
  line-height: 1.4;
}

.notes-editor-host .cm-styled-h4,
.notes-editor-host .cm-styled-h5,
.notes-editor-host .cm-styled-h6 {
  font-size: 1em;
  font-weight: 650;
}

.notes-editor-host .cm-styled-bold {
  font-weight: 650;
}

.notes-editor-host .cm-styled-italic {
  font-style: italic;
}

.notes-editor-host .cm-styled-strike,
.notes-editor-host .cm-styled-task-done {
  color: var(--text-muted, #9ca3af);
  text-decoration: line-through;
}

.notes-editor-host .cm-styled-highlight {
  background: var(--accent-soft, rgba(37, 99, 235, 0.14));
  border-radius: 3px;
  padding: 0 2px;
}

.notes-editor-host .cm-styled-inline-code {
  font-family: var(--font-mono);
  font-size: 0.875em;
  background: var(--bg-code, rgba(127, 127, 127, 0.14));
  border: 1px solid var(--border-hairline, #e5e7eb);
  border-radius: 4px;
  padding: 1px 4px;
}

.notes-editor-host .cm-styled-code-line {
  font-family: var(--font-mono);
  font-size: 0.875em;
  background: var(--bg-code, rgba(127, 127, 127, 0.14));
  padding-inline: 8px;
}

.cm-editor[data-editor-profile="mobile"] .cm-line:has(> .cm-styled-task-box) {
  padding-block: 4px;
}

.cm-editor[data-editor-profile="mobile"] .cm-styled-task-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  inline-size: var(--cm-list-marker, 2.5em);
  min-inline-size: 40px;
  block-size: 1.65em;
  padding: 0;
  margin: 0;
  vertical-align: middle;
}

.cm-editor[data-editor-profile="mobile"] .cm-styled-task {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  appearance: none;
  -webkit-appearance: none;
  inline-size: 40px;
  block-size: 40px;
  margin: -7px 0;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.cm-editor[data-editor-profile="mobile"] .cm-styled-task::before {
  content: "";
  box-sizing: border-box;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  border: 1.75px solid var(--border-strong, #9ca3af);
  background: transparent;
}

.cm-editor[data-editor-profile="mobile"] .cm-styled-task:checked::before {
  border-color: var(--accent, #2563eb);
  background: var(--accent, #2563eb);
}

.cm-editor[data-editor-profile="mobile"] .cm-styled-task:checked::after {
  content: "";
  position: absolute;
  width: 6px;
  height: 11px;
  border: solid var(--accent-fg, #ffffff);
  border-width: 0 2.25px 2.25px 0;
  transform: translateY(-1px) rotate(45deg);
}

.cm-editor[data-editor-profile="mobile"] .cm-styled-task:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.notes-editor-host .cm-styled-list-mark {
  display: inline-block;
  box-sizing: border-box;
  min-width: 1.5em;
  padding-inline-end: 0.35em;
  color: var(--text-secondary, #4b5563);
  text-align: end;
  white-space: nowrap;
}

.notes-editor-host .cm-styled-bullet {
  text-align: center;
  font-weight: 700;
}

.notes-editor-host .cm-styled-divider {
  position: relative;
}

.notes-editor-host .cm-styled-divider::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  border-top: 1px solid var(--border-strong, #9ca3af);
  pointer-events: none;
}

.notes-editor-host .cm-note-wikilink a,
.notes-editor-host .cm-note-wikilink-task,
.notes-editor-host .cm-styled-wikilink,
.notes-editor-host .cm-styled-external-link-anchor {
  color: var(--accent-text, #2563eb);
  text-decoration: underline;
  text-underline-offset: 2px;
  background: transparent;
  border: 0;
  padding: 0;
  font: inherit;
  cursor: pointer;
}

.notes-editor-host .cm-note-wikilink-missing {
  color: var(--text-secondary, #4b5563);
  text-decoration: underline dashed;
  text-underline-offset: 2px;
}

.notes-editor-host .cm-note-wikilink-edit,
.notes-editor-host .cm-styled-external-link-edit {
  display: inline;
  margin-left: 4px;
  border: 0;
  background: transparent;
  color: var(--text-muted, #9ca3af);
  font-size: 0.75em;
  cursor: pointer;
}

.notes-editor-host .cm-styled-tag {
  display: inline;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft, rgba(37, 99, 235, 0.14));
  color: var(--accent-text, #2563eb);
  font-size: 0.875em;
}

/* Raw mode gutters */
.notes-editor-host .outpost-cm-raw .cm-gutters {
  background: transparent;
  border: 0;
  color: var(--text-muted, #9ca3af);
  user-select: none;
}

.notes-editor-host .outpost-cm-raw .cm-activeLine {
  background: var(--bg-hover, rgba(127, 127, 127, 0.08));
}

/* Keyboard-safe mobile autocomplete (>=44px touch targets) */
.cm-editor[data-editor-profile="mobile"] .cm-tooltip {
  border: 1px solid var(--overlay-border, #d1d5db);
  border-radius: var(--overlay-radius, 8px);
  background: var(--bg-elevated, #ffffff);
  color: var(--text-primary, #111318);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.14);
  overflow-x: hidden;
  max-width: calc(100vw - 16px);
  z-index: 40;
}

.cm-editor[data-editor-profile="mobile"] .cm-tooltip-autocomplete ul {
  margin: 0;
  padding: 4px;
  list-style: none;
  font-family: var(--font-sans);
  font-size: 16px;
}

.cm-editor[data-editor-profile="mobile"] .cm-tooltip-autocomplete ul li[role="option"] {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 16px;
  line-height: 1.3;
  box-sizing: border-box;
}

.cm-editor[data-editor-profile="mobile"] .cm-tooltip-autocomplete ul li[aria-selected="true"] {
  background: var(--selection-bg, rgba(37, 99, 235, 0.18));
  color: var(--accent-text, #2563eb);
}

.cm-editor[data-editor-profile="mobile"] .cm-tooltip:has(> .emoji-shortcode-menu) {
  border: 0;
  background: transparent;
  box-shadow: none;
  padding: 0;
}

.emoji-shortcode-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 220px;
  max-width: calc(100vw - 16px);
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--overlay-border, #d1d5db);
  border-radius: var(--overlay-radius, 8px);
  background: var(--bg-elevated, #ffffff);
  color: var(--text-primary, #111318);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.14);
  font-family: var(--font-sans);
  font-size: 16px;
  box-sizing: border-box;
}

.emoji-shortcode-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 44px;
  padding: 8px 12px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-primary, #111318);
  text-align: left;
  font-size: 16px;
  box-sizing: border-box;
  cursor: pointer;
}

.emoji-shortcode-item[aria-selected="true"] {
  background: var(--selection-bg, rgba(37, 99, 235, 0.18));
  color: var(--accent-text, #2563eb);
}

.emoji-shortcode-glyph {
  font-size: 20px;
  line-height: 1;
}

.emoji-shortcode-code {
  font-family: var(--font-mono);
  font-size: 14px;
}

.emoji-shortcode-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted, #9ca3af);
  font-size: 13px;
}

/* Item Link pills: comfortable touch targets; long-press opens Edit / Copy natively. */
.notes-editor-host .cm-styled-item-link {
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

.notes-editor-host .cm-styled-item-link-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 2px 8px;
  margin: 0 1px;
  border: 1px solid var(--border-hairline, #e5e7eb);
  border-radius: 999px;
  background: var(--bg-subtle, rgba(127, 127, 127, 0.08));
  color: var(--accent-text, #2563eb);
  font: inherit;
  font-size: 0.94em;
  line-height: 1.3;
  vertical-align: baseline;
  -webkit-tap-highlight-color: transparent;
}

.notes-editor-host .cm-styled-item-link-trigger:active {
  background: var(--bg-active, rgba(127, 127, 127, 0.16));
}

/* The desktop hover "edit" button has no hover on touch; long-press → Edit replaces it. */
.cm-editor[data-editor-profile="mobile"] .cm-styled-item-link-edit {
  display: none;
}

.notes-editor-host .cm-styled-tag {
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

/* Interactive tables scroll sideways inside the note instead of widening the page.
   Borders, padding and Surface looks come from the shared table styles; these
   rules only add the scroll and finger-sized targets. */
.notes-editor-host .cm-table-editor {
  max-width: 100%;
}

.notes-editor-host .cm-table-editor-scroll {
  max-width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-x: contain;
}

.notes-editor-host .cm-table-cell-editor {
  min-block-size: 44px;
}

.notes-editor-host .cm-table-control-button {
  min-width: 44px;
  min-height: 44px;
}

/* Attachments: images fit the column; file links read as links. */
.notes-editor-host .cm-note-attachment {
  display: inline-block;
  max-width: 100%;
}

.notes-editor-host .cm-note-attachment-source {
  display: inline-block;
  max-width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text-secondary, #4b5563);
  font: inherit;
  text-align: start;
  -webkit-touch-callout: none;
}

.notes-editor-host .cm-note-attachment img {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 4px 0;
  border-radius: var(--radius-sm, 6px);
}

.notes-editor-host .cm-note-attachment a {
  color: var(--accent-text, #2563eb);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.notes-editor-host .cm-note-file-edit {
  margin-left: 6px;
  color: var(--text-muted, #9ca3af);
  font-size: 0.8em;
}
`;

function ensureMarkdownStylesheet(doc: Document): void {
  if (doc.getElementById(STYLE_ELEMENT_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = MARKDOWN_DOM_CSS;
  doc.head.appendChild(style);
}

/**
 * Ensures viewport meta keeps accessibility pinch-zoom enabled (no
 * `user-scalable=no` or `maximum-scale=1`), relying on the 16px base font
 * to prevent iOS WKWebView focus auto-zoom.
 */
function ensureAccessibleViewportMeta(doc: Document): HTMLMetaElement {
  const existing = doc.head.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (existing) {
    const cleaned = existing.content
      .split(',')
      .map((part) => part.trim())
      .filter(
        (part) =>
          part.length > 0 &&
          !/^user-scalable\s*=/i.test(part) &&
          !/^maximum-scale\s*=/i.test(part),
      );
    const nextContent =
      cleaned.length > 0 ? cleaned.join(', ') : 'width=device-width, initial-scale=1';
    if (existing.content !== nextContent) {
      existing.content = nextContent;
    }
    existing.setAttribute(VIEWPORT_META_ATTR, 'true');
    return existing;
  }
  const meta = doc.createElement('meta');
  meta.name = 'viewport';
  meta.content = 'width=device-width, initial-scale=1';
  meta.setAttribute(VIEWPORT_META_ATTR, 'true');
  doc.head.prepend(meta);
  return meta;
}

function applyExtendedMarkdownTokens(doc: Document, tokens: MarkdownDomThemeTokens): void {
  applyDomThemeTokensToDocument(doc, tokens);
  const root = doc.documentElement;
  root.style.setProperty('--bg-active', tokens.bgActive);
  root.style.setProperty('--accent-hover', tokens.accentHover);
  root.style.setProperty('--accent-soft', tokens.accentSoft);
  root.style.setProperty('--selection-border', tokens.selectionBorder);
  root.style.setProperty('--status-ok', tokens.statusOk);
  root.style.setProperty('--status-warn', tokens.statusWarn);
  root.style.setProperty('--status-err', tokens.statusErr);
  root.style.setProperty('--overlay-border', tokens.overlayBorder);
  root.style.setProperty('--overlay-radius', tokens.overlayRadius);
  root.style.setProperty('--radius-sm', tokens.radiusSm);
  root.dataset.surface = tokens.surfaceStyle;
}

function safeParseArray<T>(json: string | undefined): readonly T[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function safeParseObject<T>(json: string | undefined): T | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

const MarkdownEditorDom = forwardRef<MarkdownEditorDomRef, MarkdownEditorDomProps>(
  function MarkdownEditorDom(
    {
      themeTokensJson,
      surface = 'task',
      initialMode = 'styled',
      placeholder = 'Write Markdown…',
      isDev = false,
      noteSuggestionsJson,
      taskSuggestionsJson,
      tagSuggestionsJson,
      onDomReady,
      onDocChange,
      onSnapshot,
      onDiagnostics,
      onDocumentLoaded,
      onFormatStateChange,
      onModeChange,
      onFocusChange,
      onOpenNote,
      onOpenTask,
      onOpenExternalLink,
      onFilterTag,
      hostFeaturesJson,
      supportsNoteWikilinks,
      canAttach,
      onHostRequest,
      onOpenItemLink,
      onItemLinkLongPress,
      onRequestAttach,
      onAttachmentCompleted,
      onOpenAttachment,
      contentMaxWidth,
      onSavePosition,
    },
    ref,
  ) {
    const hostElRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const handleRef = useRef<MarkdownEditorHandle | null>(null);
    const modeCompartmentRef = useRef(new Compartment());
    const readOnlyCompartmentRef = useRef(new Compartment());
    const scopeCompartmentRef = useRef(new Compartment());
    const keyboardInsetRef = useRef(0);
    const lastFormatStateRef = useRef<MarkdownFormatState>(INITIAL_MARKDOWN_FORMAT_STATE);
    const lastFocusedRef = useRef(false);
    const scopeRef = useRef<DomEditorScope | null>(null);
    const requesterRef = useRef<DomHostRequester | null>(null);
    const positionControllerRef = useRef<EditorPositionController | null>(null);
    const loadedDocKeyRef = useRef<string | null>(null);
    const currentItemIdRef = useRef<string | undefined>(undefined);
    const hostFeaturesRef = useRef<MarkdownHostFeatures>(parseMarkdownHostFeatures(hostFeaturesJson));
    const supportsNoteWikilinksRef = useRef(supportsNoteWikilinks);
    const canAttachRef = useRef(canAttach ?? false);

    useEffect(() => {
      hostFeaturesRef.current = parseMarkdownHostFeatures(hostFeaturesJson);
    }, [hostFeaturesJson]);

    useEffect(() => {
      supportsNoteWikilinksRef.current = supportsNoteWikilinks;
    }, [supportsNoteWikilinks]);

    useEffect(() => {
      canAttachRef.current = canAttach ?? false;
    }, [canAttach]);

    const noteSuggestionsRef = useRef<readonly WikilinkSuggestion[]>(
      safeParseArray<WikilinkSuggestion>(noteSuggestionsJson),
    );
    const taskSuggestionsRef = useRef<readonly TaskWikilinkCandidate[]>(
      safeParseArray<TaskWikilinkCandidate>(taskSuggestionsJson),
    );
    const tagSuggestionsRef = useRef<readonly TagSuggestion[]>(
      safeParseArray<TagSuggestion>(tagSuggestionsJson),
    );

    useEffect(() => {
      noteSuggestionsRef.current = safeParseArray<WikilinkSuggestion>(noteSuggestionsJson);
    }, [noteSuggestionsJson]);

    useEffect(() => {
      taskSuggestionsRef.current = safeParseArray<TaskWikilinkCandidate>(taskSuggestionsJson);
    }, [taskSuggestionsJson]);

    useEffect(() => {
      tagSuggestionsRef.current = safeParseArray<TagSuggestion>(tagSuggestionsJson);
    }, [tagSuggestionsJson]);

    const onDomReadyRef = useRef(onDomReady);
    const onDocChangeRef = useRef(onDocChange);
    const onSnapshotRef = useRef(onSnapshot);
    const onDiagnosticsRef = useRef(onDiagnostics);
    const onDocumentLoadedRef = useRef(onDocumentLoaded);
    const onFormatStateChangeRef = useRef(onFormatStateChange);
    const onModeChangeRef = useRef(onModeChange);
    const onFocusChangeRef = useRef(onFocusChange);
    const onOpenNoteRef = useRef(onOpenNote);
    const onOpenTaskRef = useRef(onOpenTask);
    const onOpenExternalLinkRef = useRef(onOpenExternalLink);
    const onFilterTagRef = useRef(onFilterTag);
    const onHostRequestRef = useRef(onHostRequest);
    const onOpenItemLinkRef = useRef(onOpenItemLink);
    const onItemLinkLongPressRef = useRef(onItemLinkLongPress);
    const onRequestAttachRef = useRef(onRequestAttach);
    const onAttachmentCompletedRef = useRef(onAttachmentCompleted);
    const onOpenAttachmentRef = useRef(onOpenAttachment);
    const onSavePositionRef = useRef(onSavePosition);

    useEffect(() => {
      onHostRequestRef.current = onHostRequest;
      onOpenItemLinkRef.current = onOpenItemLink;
      onItemLinkLongPressRef.current = onItemLinkLongPress;
      onRequestAttachRef.current = onRequestAttach;
      onAttachmentCompletedRef.current = onAttachmentCompleted;
      onOpenAttachmentRef.current = onOpenAttachment;
      onSavePositionRef.current = onSavePosition;
    }, [
      onAttachmentCompleted,
      onHostRequest,
      onItemLinkLongPress,
      onOpenAttachment,
      onOpenItemLink,
      onRequestAttach,
      onSavePosition,
    ]);

    useEffect(() => {
      onDomReadyRef.current = onDomReady;
      onDocChangeRef.current = onDocChange;
      onSnapshotRef.current = onSnapshot;
      onDiagnosticsRef.current = onDiagnostics;
      onDocumentLoadedRef.current = onDocumentLoaded;
      onFormatStateChangeRef.current = onFormatStateChange;
      onModeChangeRef.current = onModeChange;
      onFocusChangeRef.current = onFocusChange;
      onOpenNoteRef.current = onOpenNote;
      onOpenTaskRef.current = onOpenTask;
      onOpenExternalLinkRef.current = onOpenExternalLink;
      onFilterTagRef.current = onFilterTag;
    }, [
      onDomReady,
      onDocChange,
      onSnapshot,
      onDiagnostics,
      onDocumentLoaded,
      onFormatStateChange,
      onModeChange,
      onFocusChange,
      onOpenNote,
      onOpenTask,
      onOpenExternalLink,
      onFilterTag,
    ]);

    const changeFlusherRef = useRef(
      createDebouncedChangeFlusher<{
        doc: string;
        localRevision: number;
        docKey: string | null;
        sourceRevision: number;
      }>(
        180,
        ({ doc, localRevision, docKey, sourceRevision }) => {
          onDocChangeRef.current(doc, localRevision, docKey, sourceRevision);
        },
      ),
    );

    useEffect(() => {
      const flusher = changeFlusherRef.current;
      return () => flusher.cancel();
    }, []);

    // Inject defense-in-depth CSP, pinch-zoom-preserving viewport meta, and mobile CSS.
    useEffect(() => {
      if (typeof document === 'undefined') return;
      ensureDomCspMeta(document, buildEditorDomCsp({ dev: isDev }));
      ensureAccessibleViewportMeta(document);
      ensureMarkdownStylesheet(document);
    }, [isDev]);

    // Apply flat resolved CSS tokens immediately so Light & Dark modes never flash.
    useEffect(() => {
      if (typeof document === 'undefined') return;
      try {
        const tokens = JSON.parse(themeTokensJson) as MarkdownDomThemeTokens;
        applyExtendedMarkdownTokens(document, tokens);
      } catch {
        // Ignore malformed token payloads during early hydration.
      }
    }, [themeTokensJson]);

    // Sync tablet reading-measure cap so the editor host & formatting bar stay full width
    // while prose centers cleanly inside `contentMaxWidth` (matching the web app).
    useEffect(() => {
      if (typeof document === 'undefined') return;
      document.documentElement.style.setProperty(
        '--editor-content-max-width',
        contentMaxWidth && contentMaxWidth > 0 ? `${Math.round(contentMaxWidth)}px` : 'none',
      );
    }, [contentMaxWidth]);

    const emitFormatState = useCallback((force = false) => {
      const handle = handleRef.current;
      if (!handle) return;
      const next = handle.getFormatState();
      if (force || !sameMarkdownFormatState(lastFormatStateRef.current, next)) {
        lastFormatStateRef.current = next;
        onFormatStateChangeRef.current(JSON.stringify(next));
      }
      if (next.isFocused !== lastFocusedRef.current) {
        lastFocusedRef.current = next.isFocused;
        onFocusChangeRef.current?.(next.isFocused);
      }
    }, []);

    const computeEffectiveViewportMetrics = useCallback(() => {
      if (typeof window === 'undefined') {
        return {
          viewportHeight: 0,
          viewportWidth: 0,
          effectiveKeyboardInset: 0,
        };
      }
      const layoutHeight = window.innerHeight;
      const visualHeight = window.visualViewport?.height ?? layoutHeight;
      const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
      // On iOS WKWebView, `visualViewport.height` may already shrink when the
      // keyboard opens; subtract only the remaining uncovered inset, and ensure
      // even compact split/harness viewports leave room for >=44pt rows above
      // the keyboard line.
      const visualShrink = Math.max(0, layoutHeight - visualHeight);
      const rawRemainingInset = Math.max(0, keyboardInsetRef.current - visualShrink);
      const minUsableHeight = MIN_AUTOCOMPLETE_ROW_HEIGHT * 2 + 24;
      const effectiveKeyboardInset =
        visualHeight > minUsableHeight
          ? Math.min(rawRemainingInset, Math.max(0, visualHeight - minUsableHeight))
          : 0;
      return {
        viewportHeight: visualHeight,
        viewportWidth,
        effectiveKeyboardInset,
      };
    }, []);

    /**
     * Repositions any active CodeMirror autocomplete or emoji shortcode menu
     * using `computeAutocompletePlacement` so rows stay >=44pt tall and flip
     * cleanly above or below the cursor without hiding behind the keyboard.
     */
    const positionActiveAutocomplete = useCallback(() => {
      const view = viewRef.current;
      if (!view || typeof window === 'undefined') return;

      const tooltip =
        view.dom.querySelector<HTMLElement>('.cm-tooltip-autocomplete') ??
        view.dom.querySelector<HTMLElement>('.cm-tooltip:has(> .emoji-shortcode-menu)') ??
        view.dom.querySelector<HTMLElement>('.emoji-shortcode-menu');
      if (!tooltip) return;

      const options = tooltip.querySelectorAll<HTMLElement>('[role="option"]');
      const itemCount = Math.max(1, options.length);
      const cursorCoords = view.coordsAtPos(view.state.selection.main.head);
      if (!cursorCoords) return;

      const { viewportHeight, viewportWidth, effectiveKeyboardInset } =
        computeEffectiveViewportMetrics();
      const placement = computeAutocompletePlacement({
        viewportHeight,
        keyboardInset: effectiveKeyboardInset,
        cursorTop: cursorCoords.top,
        cursorBottom: cursorCoords.bottom,
        itemCount,
        rowHeight: MIN_AUTOCOMPLETE_ROW_HEIGHT,
      });

      const scrollTarget =
        tooltip.querySelector<HTMLElement>('ul') ??
        tooltip.querySelector<HTMLElement>('.emoji-shortcode-menu') ??
        tooltip;

      const appliedMaxHeight = Math.max(
        MIN_AUTOCOMPLETE_ROW_HEIGHT,
        Math.round(placement.maxHeight),
      );
      const usableBottom = Math.max(8, viewportHeight - effectiveKeyboardInset);
      const clampedTop =
        placement.placement === 'above'
          ? Math.max(8, Math.min(Math.round(placement.top), usableBottom - appliedMaxHeight))
          : Math.max(8, Math.round(placement.top));

      tooltip.style.position = 'fixed';
      tooltip.style.top = `${clampedTop}px`;
      tooltip.style.bottom = 'auto';
      tooltip.style.left = `${Math.max(8, Math.min(Math.round(cursorCoords.left), Math.max(8, viewportWidth - 248)))}px`;
      tooltip.style.maxHeight = `${appliedMaxHeight}px`;
      tooltip.style.zIndex = '40';
      tooltip.dataset.placement = placement.placement;

      if (scrollTarget !== tooltip) {
        scrollTarget.style.maxHeight = `${Math.max(MIN_AUTOCOMPLETE_ROW_HEIGHT, appliedMaxHeight - 8)}px`;
        scrollTarget.style.overflowY = 'auto';
      } else {
        tooltip.style.overflowY = 'auto';
      }
    }, [computeEffectiveViewportMetrics]);

    // Mount CodeMirror 6 in 'mobile' profile once.
    useEffect(() => {
      const host = hostElRef.current;
      if (!host || typeof document === 'undefined') return;
      const flusher = changeFlusherRef.current;

      const requester = createDomHostRequester((requestId, kind, payloadJson) => {
        const send = onHostRequestRef.current;
        if (!send) throw new Error('No native host');
        send(requestId, kind, payloadJson);
      });
      requesterRef.current = requester;

      const scope = createDomEditorScope({
        surface,
        requester,
        features: () => hostFeaturesRef.current,
        noteSuggestions: () => noteSuggestionsRef.current,
        taskSuggestions: () => taskSuggestionsRef.current,
        tagSuggestions: () => tagSuggestionsRef.current,
        currentItemID: () => currentItemIdRef.current,
        supportsNoteWikilinks: () => supportsNoteWikilinksRef.current ?? surface !== 'drive',
        canAttach: () => canAttachRef.current,
        callbacks: () => ({
          openNote: (id, line) => onOpenNoteRef.current?.(id, line),
          openTask: (ref) => onOpenTaskRef.current?.(ref),
          openExternalLink: (href) => onOpenExternalLinkRef.current?.(href),
          openItemLink: (uri, label) => onOpenItemLinkRef.current?.(uri, label),
          filterTag: (tag) => onFilterTagRef.current?.(tag),
          requestAttach: (token, query) => onRequestAttachRef.current?.(token, query),
          openAttachment: (id, name) => onOpenAttachmentRef.current?.(id, name),
          savePosition: (itemKey, json) => onSavePositionRef.current?.(itemKey, json),
        }),
      });
      scopeRef.current = scope;

      const modeCompartment = modeCompartmentRef.current;
      const readOnlyCompartment = readOnlyCompartmentRef.current;
      const scopeCompartment = scopeCompartmentRef.current;

      const buildState = (docText: string, mode: EditorMode, readOnly = false) =>
        buildMarkdownEditorDomState({
          surface,
          scope,
          doc: docText,
          mode,
          readOnly,
          placeholder,
          modeCompartment,
          readOnlyCompartment,
          scopeCompartment,
          onDocChange: (nextDoc) => {
            const handle = handleRef.current;
            const localRev = handle ? handle.recordLocalEdit() : 0;
            const sourceRev = handle ? handle.getRevision() : 0;
            changeFlusherRef.current.schedule({
              doc: nextDoc,
              localRevision: localRev,
              docKey: loadedDocKeyRef.current,
              sourceRevision: sourceRev,
            });
          },
          onBlur: () => {
            changeFlusherRef.current.flush();
            positionControllerRef.current?.flush();
            emitFormatState(true);
          },
          onViewUpdate: (update: ViewUpdate) => {
            handleRef.current?.onViewUpdate(update);
            positionControllerRef.current?.onEditorUpdate(update);
            if (update.docChanged || update.selectionSet || update.focusChanged) {
              emitFormatState();
            }
            requestAnimationFrame(() => positionActiveAutocomplete());
          },
        });

      const initialState = buildState('', initialMode, false);
      const view = new EditorView({
        state: initialState,
        parent: host,
      });
      viewRef.current = view;

      const handle = createMarkdownEditorHandle(view, {
        docKey: 'initial',
        revision: 0,
        initialMode,
        modeCompartment,
        readOnlyCompartment,
        standalone: !isDocumentSurface(surface),
        rebuildState: (payload) =>
          buildState(
            payload.doc,
            payload.mode ?? handleRef.current?.getFormatState().mode ?? initialMode,
            payload.readOnly ?? false,
          ),
        onModeChange: (nextMode) => {
          onModeChangeRef.current?.(nextMode);
          emitFormatState(true);
        },
      });
      handleRef.current = handle;

      const disposeLongPress = installLongPress(view.dom, {
        resolveItemLinkUri: (element) => {
          try {
            return itemLinkSourceAt(view.state, view.posAtDOM(element))?.uri ?? null;
          } catch {
            return null;
          }
        },
        onLongPress: (target) => {
          if (target.kind === 'tag') {
            onFilterTagRef.current?.(target.tag);
            return;
          }
          let pos = -1;
          try {
            pos = view.posAtDOM(target.element);
          } catch {
            return;
          }
          const source = itemLinkSourceAt(view.state, pos);
          if (!source) return;
          onItemLinkLongPressRef.current?.(source.uri, source.label || target.label, source.source, source.from);
        },
      });

      // Plain anchors the editor renders itself never navigate the web view:
      // non-image attachment links (`#outpost-attachment:<id>`) and web links
      // inside interactive table cells both open natively.
      const onAttachmentClick = (event: MouseEvent) => {
        const anchor = event.target instanceof Element ? event.target.closest('a') : null;
        if (!anchor) return;
        const href = anchor.getAttribute('href');
        const id = parseAttachmentLinkHref(href);
        if (id) {
          event.preventDefault();
          event.stopPropagation();
          onOpenAttachmentRef.current?.(id, anchor.textContent?.trim() ?? '');
          return;
        }
        if (anchor.classList.contains('cm-table-cell-link')) {
          event.preventDefault();
          event.stopPropagation();
          if (href) onOpenExternalLinkRef.current?.(href);
        }
      };
      view.dom.addEventListener('click', onAttachmentClick, true);

      const observer = new MutationObserver(() => {
        positionActiveAutocomplete();
      });
      observer.observe(view.dom, { childList: true, subtree: true });

      const editContext = (
        view.contentDOM as unknown as { editContext?: EventTarget | null }
      ).editContext ?? null;
      const onEditContextCompositionStart = () => {
        handle.beginComposition();
      };
      const onEditContextCompositionEnd = () => {
        handle.endComposition();
      };
      editContext?.addEventListener('compositionstart', onEditContextCompositionStart);
      editContext?.addEventListener('compositionend', onEditContextCompositionEnd);

      const onViewportChange = () => positionActiveAutocomplete();
      const scrollDom = view.scrollDOM;
      scrollDom.addEventListener('scroll', onViewportChange, { passive: true });
      window.addEventListener('resize', onViewportChange, { passive: true });
      window.visualViewport?.addEventListener('resize', onViewportChange);
      window.visualViewport?.addEventListener('scroll', onViewportChange);

      emitFormatState(true);
      const readyTimer = setTimeout(() => {
        onDomReadyRef.current();
      }, 0);

      return () => {
        clearTimeout(readyTimer);
        disposeLongPress();
        view.dom.removeEventListener('click', onAttachmentClick, true);
        positionControllerRef.current?.dispose();
        positionControllerRef.current = null;
        requester.cancelAll();
        requesterRef.current = null;
        scopeRef.current = null;
        observer.disconnect();
        editContext?.removeEventListener('compositionstart', onEditContextCompositionStart);
        editContext?.removeEventListener('compositionend', onEditContextCompositionEnd);
        scrollDom.removeEventListener('scroll', onViewportChange);
        window.removeEventListener('resize', onViewportChange);
        window.visualViewport?.removeEventListener('resize', onViewportChange);
        window.visualViewport?.removeEventListener('scroll', onViewportChange);
        flusher.cancel();
        handle.dispose();
        handleRef.current = null;
        view.destroy();
        viewRef.current = null;
      };
      // Mount once per DOM host lifecycle; dynamic updates happen via imperative bridge.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /**
     * After a new document loads: with `autoFocus`, focus at the end of the
     * text so the keyboard comes up ready to keep writing; otherwise restore
     * the remembered caret and scroll for this document, if any.
     */
    const applyOpenPosition = useCallback((view: EditorView, payload: MarkdownDomLoadPayload) => {
      const positionKey = payload.positionKey;
      if (positionKey) {
        // An existing controller already moved to this document's key before it loaded.
        if (!positionControllerRef.current) {
          positionControllerRef.current = createEditorPositionController(view, {
            userID: 'mobile',
            itemKey: positionKey,
            positionStore: scopeRef.current?.positionStore,
            suppressSaveUntilInteraction: Boolean(payload.autoFocus),
          });
        }
      }
      const plan = planOpenPosition(payload, view.state.doc.length);
      if (plan.kind === 'focus-end') {
        handleRef.current?.focus('end');
      } else if (plan.kind === 'restore') {
        view.dispatch({ selection: EditorSelection.single(plan.anchor, plan.head) });
        positionControllerRef.current?.restore(plan.scrollTop, plan.scrollLeft, plan.scrollAnchor);
      }
    }, []);

    useDOMImperativeHandle(
      ref,
      () => ({
        loadDocument: (payloadJson: DomBridgeArg) => {
          const handle = handleRef.current;
          const view = viewRef.current;
          if (!handle || !view || typeof payloadJson !== 'string') return;
          const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
          try {
            const payload = JSON.parse(payloadJson) as MarkdownDomLoadPayload;
            const isDocSwitch = loadedDocKeyRef.current !== payload.docKey;
            if (payload.positionKey) {
              scopeRef.current?.seedPosition(payload.positionKey, payload.rememberedPosition);
            }
            // While the keyboard is mid-composition the load waits; leave the
            // old document's state alone until it really changes.
            const switching = isDocSwitch && !handle.isComposing();
            if (switching) {
              // Finish with the old document before the new one replaces it:
              // hand over its last edits, save its caret and scroll under its
              // own key, and drop searches and attach requests made for it.
              changeFlusherRef.current.flush();
              positionControllerRef.current?.switchTarget(
                'mobile',
                payload.positionKey ?? '',
                Boolean(payload.autoFocus),
              );
              requesterRef.current?.cancelAll();
              scopeRef.current?.attachmentRanges.cancelAll();
            } else if (!isDocSwitch && !handle.isComposing()) {
              // Flush pending same-document edits with their pre-load sourceRevision
              // before applying a merged revision so the session can re-merge them.
              changeFlusherRef.current.flush();
            }
            const applied = handle.loadDocument(payload);
            if (applied && (isDocSwitch || payload.currentItemId !== undefined)) {
              currentItemIdRef.current = payload.currentItemId;
            }
            if (applied && isDocSwitch) {
              loadedDocKeyRef.current = payload.docKey;
              applyOpenPosition(view, payload);
            }
            emitFormatState(true);
            if (applied) {
              const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
              onDocumentLoadedRef.current?.(
                payload.docKey,
                payload.revision,
                Math.max(0, Math.round(endedAt - startedAt)),
              );
            }
          } catch {
            // Ignore malformed JSON payloads.
          }
        },

        execCommand: (command: DomBridgeArg) => {
          const handle = handleRef.current;
          const view = viewRef.current;
          if (!handle || !view || typeof command !== 'string') return;
          view.focus();
          handle.execCommand(command as MarkdownFormatCommand);
          emitFormatState(true);
        },

        insertText: (text: DomBridgeArg) => {
          const handle = handleRef.current;
          const view = viewRef.current;
          if (!handle || !view || typeof text !== 'string') return;
          view.focus();
          handle.insertText(text);
          emitFormatState(true);
        },

        setMode: (mode: DomBridgeArg) => {
          const handle = handleRef.current;
          if (!handle || (mode !== 'styled' && mode !== 'raw')) return;
          handle.setMode(mode);
          emitFormatState(true);
        },

        setReadOnly: (readOnly: DomBridgeArg) => {
          const handle = handleRef.current;
          if (!handle || typeof readOnly !== 'boolean') return;
          handle.setReadOnly(readOnly);
          emitFormatState(true);
        },

        setKeyboardInset: (insetPx: DomBridgeArg) => {
          if (typeof insetPx !== 'number' || !Number.isFinite(insetPx)) return;
          keyboardInsetRef.current = Math.max(0, insetPx);
          positionActiveAutocomplete();
        },

        focusEditor: (position?: DomBridgeArg) => {
          const handle = handleRef.current;
          if (!handle) return;
          const pos =
            position === 'start' || position === 'end' || position === 'all'
              ? position
              : undefined;
          handle.focus(pos);
          emitFormatState(true);
        },

        blurEditor: () => {
          changeFlusherRef.current.flush();
          handleRef.current?.blur();
          emitFormatState(true);
        },

        requestSnapshot: (requestId: DomBridgeArg) => {
          if (typeof requestId !== 'string') return;
          changeFlusherRef.current.flush();
          const snapshot = handleRef.current?.getSnapshot();
          onSnapshotRef.current(requestId, snapshot?.doc ?? '');
        },

        simulateComposition: (phase: DomBridgeArg, text?: DomBridgeArg) => {
          const handle = handleRef.current;
          const view = viewRef.current;
          if (!handle || !view) return;
          const contentDOM = view.contentDOM;
          const editContext = (
            contentDOM as unknown as { editContext?: EventTarget | null }
          )?.editContext ?? null;
          const targets: EventTarget[] = [];
          if (editContext) targets.push(editContext);
          if (contentDOM) targets.push(contentDOM);

          if (phase === 'start') {
            view.focus();
            if (typeof CompositionEvent !== 'undefined' && targets.length > 0) {
              for (const target of targets) {
                target.dispatchEvent(
                  new CompositionEvent('compositionstart', {
                    bubbles: true,
                    cancelable: true,
                    data: '',
                  }),
                );
                target.dispatchEvent(
                  new CompositionEvent('compositionupdate', {
                    bubbles: true,
                    cancelable: true,
                    data: typeof text === 'string' && text.length > 0 ? text : 'に',
                  }),
                );
              }
            } else {
              handle.beginComposition();
            }
          } else if (phase === 'end') {
            const composedText = typeof text === 'string' ? text : '';
            if (typeof CompositionEvent !== 'undefined' && targets.length > 0) {
              if (composedText.length > 0 && contentDOM && typeof InputEvent !== 'undefined') {
                contentDOM.dispatchEvent(
                  new InputEvent('beforeinput', {
                    bubbles: true,
                    cancelable: true,
                    inputType: 'insertCompositionText',
                    data: composedText,
                  }),
                );
              }
              for (const target of targets) {
                if (composedText.length > 0) {
                  target.dispatchEvent(
                    new CompositionEvent('compositionupdate', {
                      bubbles: true,
                      cancelable: true,
                      data: composedText,
                    }),
                  );
                }
                target.dispatchEvent(
                  new CompositionEvent('compositionend', {
                    bubbles: true,
                    cancelable: true,
                    data: composedText,
                  }),
                );
              }
            } else {
              if (composedText.length > 0) {
                handle.insertText(composedText);
              }
              handle.endComposition();
            }
            emitFormatState(true);
          }
        },

        triggerAutocompleteProbe: (triggerText: DomBridgeArg, keyboardInsetPx?: DomBridgeArg) => {
          const view = viewRef.current;
          if (!view || typeof triggerText !== 'string') return;
          if (typeof keyboardInsetPx === 'number' && Number.isFinite(keyboardInsetPx)) {
            keyboardInsetRef.current = Math.max(0, keyboardInsetPx);
          }
          // Append lines so the cursor sits near the bottom of the usable viewport,
          // exercising the flip-above-keyboard branch deterministically.
          const padLines = '\n'.repeat(18);
          const docText = `${padLines}${triggerText}`;
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: docText },
            selection: { anchor: docText.length },
            userEvent: 'input.type',
            scrollIntoView: true,
          });
          view.focus();
          startCompletion(view);
          requestAnimationFrame(() => {
            positionActiveAutocomplete();
          });
        },

        deliverHostResponse: (requestId: DomBridgeArg, responseJson: DomBridgeArg) => {
          if (typeof requestId !== 'string' || typeof responseJson !== 'string') return;
          requesterRef.current?.deliver(requestId, responseJson);
        },

        completeAttachment: (token: DomBridgeArg, source: DomBridgeArg, fallbackOffset?: DomBridgeArg) => {
          const view = viewRef.current;
          const scope = scopeRef.current;
          if (!view || !scope || typeof token !== 'string') return;
          if (typeof source === 'string' && source.length > 0) {
            const hasTrackedRange = scope.attachmentRanges.has(token);
            let applied = scope.attachmentRanges.complete(view, token, source);
            // Fall back ONLY when the tracked range is missing because the WebView
            // reloaded while Camera/picker/upload ran (native passes `fallbackOffset`).
            // Never override an intentional `false` return from `insertAttachment`
            // when the user edited/deleted the trigger range in a live session.
            const allowReloadFallback =
              !hasTrackedRange &&
              typeof fallbackOffset === 'number' &&
              Number.isFinite(fallbackOffset);
            if (!applied && allowReloadFallback && !view.state.readOnly) {
              const docText = view.state.doc.toString();
              const docLen = docText.length;
              const fmEnd = Math.min(docLen, frontmatterEnd(view.state));
              const closesFrontmatterAtEof =
                fmEnd > 0 && fmEnd === docLen && !docText.endsWith('\n');
              const liveHead = Math.max(0, Math.min(docLen, view.state.selection.main.head));
              let pos: number;
              if (
                !closesFrontmatterAtEof &&
                Number.isInteger(fallbackOffset) &&
                fallbackOffset >= fmEnd &&
                fallbackOffset <= docLen
              ) {
                pos = fallbackOffset;
              } else if (!closesFrontmatterAtEof && liveHead >= fmEnd) {
                pos = liveHead;
              } else {
                pos = docLen;
              }
              const needsBreak = pos === docLen && docLen > 0 && !docText.endsWith('\n');
              const insert = needsBreak ? `\n${source}` : source;
              view.dispatch({
                changes: { from: pos, to: pos, insert },
                selection: EditorSelection.cursor(pos + insert.length),
                userEvent: 'input',
                annotations: isolateHistory.of('full'),
                scrollIntoView: true,
              });
              applied = true;
            }
            if (applied) {
              changeFlusherRef.current.flush();
              view.focus();
            }
            onAttachmentCompletedRef.current?.(token, applied);
          } else {
            scope.attachmentRanges.cancel(token);
          }
          emitFormatState(true);
        },

        beginAttachmentAtCursor: () => {
          const view = viewRef.current;
          const scope = scopeRef.current;
          if (!view || !scope) return;
          const { from, to } = view.state.selection.main;
          scope.attachmentRanges.begin(view, from, to, '');
        },

        insertItemLink: (candidateJson: DomBridgeArg, siblingNotesJson?: DomBridgeArg) => {
          const view = viewRef.current;
          const autocomplete = scopeRef.current?.itemLinkAutocomplete;
          if (!view || !autocomplete || typeof candidateJson !== 'string') return;
          const candidate = safeParseObject<ItemLinkCandidate>(candidateJson);
          if (!candidate?.kind || !candidate.targetID) return;
          const siblings = typeof siblingNotesJson === 'string'
            ? safeParseArray<ItemLinkCandidate>(siblingNotesJson)
            : [];
          const startDoc = view.state.doc;
          const startDocKey = loadedDocKeyRef.current;
          const { from, to } = view.state.selection.main;
          void resolveItemLinkInsertMarkdown(autocomplete, candidate, siblings).then((markdown) => {
            if (!view.dom.isConnected || view.state.readOnly) return;
            // The editor moved on to another document while the link resolved.
            if (loadedDocKeyRef.current !== startDocKey) return;
            // Keep the spot the user picked from unless the text changed meanwhile.
            const range = view.state.doc.eq(startDoc) ? { from, to } : view.state.selection.main;
            view.dispatch({
              changes: { from: range.from, to: range.to, insert: markdown },
              selection: EditorSelection.cursor(range.from + markdown.length),
              userEvent: 'input',
              annotations: isolateHistory.of('full'),
              scrollIntoView: true,
            });
            view.focus();
            emitFormatState(true);
          });
        },

        openItemLinkPicker: () => {
          const view = viewRef.current;
          if (!view) return;
          openItemLinkPicker(view);
          emitFormatState(true);
        },

        revealSourceAt: (pos: DomBridgeArg) => {
          const view = viewRef.current;
          if (!view || typeof pos !== 'number' || !Number.isFinite(pos)) return;
          const clamped = Math.max(0, Math.min(view.state.doc.length, Math.round(pos)));
          view.focus();
          revealSource(view, clamped);
          emitFormatState(true);
        },

        requestDiagnostics: (requestId: DomBridgeArg) => {
          if (typeof requestId !== 'string') return;
          void (async () => {
            let emojiCount = 0;
            let emojiLoadError: string | null = null;
            try {
              const dataset = await loadEmojiDataset();
              emojiCount = dataset.entries.length;
            } catch (error) {
              emojiLoadError = error instanceof Error ? error.message : String(error);
            }

            positionActiveAutocomplete();

            const view = viewRef.current;
            const handle = handleRef.current;
            const cspMeta =
              typeof document !== 'undefined'
                ? document.head.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')
                : null;
            const viewportMeta =
              typeof document !== 'undefined'
                ? document.head.querySelector<HTMLMetaElement>('meta[name="viewport"]')
                : null;
            const viewportContent = viewportMeta?.content ?? null;
            const pinchZoomPreserved =
              viewportContent !== null &&
              !/user-scalable\s*=\s*no/i.test(viewportContent) &&
              !/maximum-scale\s*=\s*1(\.0+)?\b/i.test(viewportContent);

            const scroller = view?.dom.querySelector<HTMLElement>('.cm-scroller');
            const computedFontSize =
              scroller && typeof window !== 'undefined'
                ? Number.parseFloat(window.getComputedStyle(scroller).fontSize)
                : null;

            const tooltip =
              view?.dom.querySelector<HTMLElement>('.cm-tooltip-autocomplete') ??
              view?.dom.querySelector<HTMLElement>('.cm-tooltip:has(> .emoji-shortcode-menu)') ??
              view?.dom.querySelector<HTMLElement>('.emoji-shortcode-menu') ??
              null;

            const { viewportHeight, effectiveKeyboardInset } =
              computeEffectiveViewportMetrics();
            const usableViewportBottomPx = Math.max(
              0,
              Math.round(viewportHeight - effectiveKeyboardInset),
            );

            let minOptionHeight: number | null = null;
            let tooltipBottom: number | null = null;
            let tooltipPlacement: 'above' | 'below' | null = null;
            if (tooltip) {
              const rect = tooltip.getBoundingClientRect();
              tooltipBottom = Math.round(rect.bottom);
              tooltipPlacement =
                tooltip.dataset.placement === 'above' || tooltip.dataset.placement === 'below'
                  ? tooltip.dataset.placement
                  : null;
              const opts = tooltip.querySelectorAll<HTMLElement>('[role="option"]');
              for (const opt of opts) {
                const h = Math.round(opt.getBoundingClientRect().height);
                if (h > 0) {
                  minOptionHeight = minOptionHeight === null ? h : Math.min(minOptionHeight, h);
                }
              }
            }

            const snapshot = handle?.getSnapshot();
            const viewComposing = Boolean(view?.composing || view?.compositionStarted);
            if (!viewComposing) {
              handle?.flushPendingSync();
            }
            const flushedSnapshot = handle?.getSnapshot() ?? snapshot;
            const diag: MarkdownDomDiagnostics = {
              cspPolicy: cspMeta?.content ?? null,
              viewportContent,
              pinchZoomPreserved,
              baseFontSizePx:
                computedFontSize !== null && Number.isFinite(computedFontSize)
                  ? computedFontSize
                  : null,
              emojiCount,
              emojiLoadError,
              mode: flushedSnapshot?.formatState.mode ?? initialMode,
              doc: flushedSnapshot?.doc ?? '',
              docLength: flushedSnapshot?.doc.length ?? 0,
              composing: handle?.isComposing() ?? false,
              viewComposing,
              localRevision: handle?.getLocalRevision() ?? 0,
              externalRevision: handle?.getRevision() ?? 0,
              autocompleteVisible: Boolean(tooltip),
              autocompletePlacement: tooltipPlacement,
              autocompleteOptionMinHeightPx: minOptionHeight,
              autocompleteBottomPx: tooltipBottom,
              usableViewportBottomPx,
            };
            onDiagnosticsRef.current?.(requestId, JSON.stringify(diag));
          })();
        },
      }),
      [applyOpenPosition, computeEffectiveViewportMetrics, emitFormatState, initialMode, positionActiveAutocomplete],
    );

    return (
      <div className="outpost-markdown-dom-root">
        <div
          ref={hostElRef}
          className="notes-editor-host"
          data-testid="markdown-dom-editor-host"
        />
      </div>
    );
  },
);

export default MarkdownEditorDom;
