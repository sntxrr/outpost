'use dom';

import { startCompletion } from '@codemirror/autocomplete';
import { Compartment } from '@codemirror/state';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import {
  createMarkdownEditorHandle,
  createStandaloneMarkdownState,
  filterTaskWikilinkSuggestions,
  parseTaskWikilinkRef,
  sameMarkdownFormatState,
  type EditorMode,
  type ExternalLinkHostAdapter,
  type MarkdownEditorHandle,
  type MarkdownEditorLoadPayload,
  type MarkdownFormatCommand,
  type MarkdownFormatState,
  type StandaloneEditorSurface,
  type TagAutocompleteAdapter,
  type TagSuggestion,
  type TaskWikilinkCandidate,
  type WikilinkHostAdapter,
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
// Statically anchor the MIT-licensed emojibase-data JSON modules into the Expo
// `"use dom"` bundle so `loadEmojiDataset()` resolves strictly from the local
// bundle without Metro emitting `fetchThenEvalAsync` split chunks (which
// `connect-src 'none'` and prod `script-src 'self'` CSP intentionally block).
import './emoji-loader';
import {
  INITIAL_MARKDOWN_FORMAT_STATE,
  type DomBridgeArg,
  type MarkdownDomDiagnostics,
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
  readonly onDocChange: (doc: string, localRevision: number) => void;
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

.notes-editor-host .cm-styled-task-box {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  min-width: 1.65em;
  padding-inline: 0.1em 0.45em;
  vertical-align: -0.15em;
}

.notes-editor-host .cm-styled-task {
  width: 1.15em;
  height: 1.15em;
  margin: 0;
  accent-color: var(--accent, #2563eb);
  cursor: pointer;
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
  root.style.setProperty('--accent-fg', tokens.accentFg);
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

function mapStandaloneSurface(surface: MarkdownEditorSurface): StandaloneEditorSurface {
  if (surface === 'scratchpad') return 'scratchpad';
  return 'task';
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
      createDebouncedChangeFlusher<{ doc: string; localRevision: number }>(
        180,
        ({ doc, localRevision }) => {
          onDocChangeRef.current(doc, localRevision);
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

      const wikilinksAdapter: WikilinkHostAdapter = {
        allowRelativeTargets: false,
        enableTaskLinks: true,
        canCreate: false,
        suggestNotes: async (query) => {
          const normalized = query.trim().toLowerCase();
          return noteSuggestionsRef.current.filter(
            (item) =>
              !normalized ||
              item.label.toLowerCase().includes(normalized) ||
              item.target.toLowerCase().includes(normalized),
          );
        },
        resolveNote: async (target) => {
          const clean = target.split('|', 1)[0]?.split('#', 1)[0]?.trim().toLowerCase() ?? '';
          const match = noteSuggestionsRef.current.find(
            (item) =>
              item.target.toLowerCase() === clean ||
              item.label.toLowerCase() === clean,
          );
          if (match) {
            return {
              status: 'resolved',
              target: { id: match.target, name: match.label, in_note_folder: true },
            };
          }
          return { status: 'missing', creatable: false, target: null };
        },
        openNote: (id, line) => {
          onOpenNoteRef.current?.(id, line);
        },
        suggestTasks: async (query) =>
          filterTaskWikilinkSuggestions(taskSuggestionsRef.current, query),
        resolveTask: async (ref) => {
          const canonical = parseTaskWikilinkRef(ref);
          if (!canonical) return null;
          const match = taskSuggestionsRef.current.find(
            (task) => task.ref.toUpperCase() === canonical,
          );
          return match ? { ref: match.ref, title: match.title } : { ref: canonical, title: canonical };
        },
        openTask: (taskRef) => {
          onOpenTaskRef.current?.(taskRef);
        },
      };

      const tagAdapter: TagAutocompleteAdapter = {
        suggestTags: async (prefix) => {
          const normalized = prefix.trim().toLowerCase();
          return tagSuggestionsRef.current.filter(
            (tag) => !normalized || tag.path.toLowerCase().includes(normalized),
          );
        },
      };

      const externalLinksAdapter: ExternalLinkHostAdapter = {
        open: (href) => {
          onOpenExternalLinkRef.current?.(href);
        },
      };

      const modeCompartment = modeCompartmentRef.current;
      const readOnlyCompartment = readOnlyCompartmentRef.current;
      const scopeCompartment = scopeCompartmentRef.current;
      const standaloneSurface = mapStandaloneSurface(surface);

      const buildState = (docText: string, mode: EditorMode, readOnly = false) =>
        createStandaloneMarkdownState({
          doc: docText,
          surface: standaloneSurface,
          profile: 'mobile',
          mode,
          modeCompartment,
          readOnly,
          readOnlyCompartment,
          scopeCompartment,
          wikilinks: wikilinksAdapter,
          tagAutocomplete: tagAdapter,
          externalLinks: externalLinksAdapter,
          onFilterTag: (tag) => onFilterTagRef.current?.(tag),
          placeholder,
          ariaLabel: 'Markdown editor',
          onDocChange: (nextDoc) => {
            const handle = handleRef.current;
            const localRev = handle ? handle.recordLocalEdit() : 0;
            changeFlusherRef.current.schedule({ doc: nextDoc, localRevision: localRev });
          },
          onBlur: () => {
            changeFlusherRef.current.flush();
            emitFormatState(true);
          },
          onViewUpdate: (update: ViewUpdate) => {
            handleRef.current?.onViewUpdate(update);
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
        standalone: true,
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

    useDOMImperativeHandle(
      ref,
      () => ({
        loadDocument: (payloadJson: DomBridgeArg) => {
          const handle = handleRef.current;
          if (!handle || typeof payloadJson !== 'string') return;
          const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
          try {
            const payload = JSON.parse(payloadJson) as MarkdownEditorLoadPayload;
            const applied = handle.loadDocument(payload);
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
      [computeEffectiveViewportMetrics, emitFormatState, initialMode, positionActiveAutocomplete],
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
