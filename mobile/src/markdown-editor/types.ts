import type {
  EditorMode,
  EditorPosition,
  MarkdownEditorLoadPayload,
  MarkdownFormatCommand,
  MarkdownFormatState,
  TagSuggestion,
  TaskWikilinkCandidate,
  WikilinkSuggestion,
} from '@outpost/notes-editor-core';
import type { DOMImperativeFactory } from 'expo/dom';

import {
  resolveDomEditorThemeTokens,
  type DomEditorThemeTokens,
  type WarmDomHostSlot,
} from '@/editor-dom';
import type { MobileEffectiveSurface, ResolvedTheme } from '@/theme';

export type {
  EditorMode,
  EditorPosition,
  MarkdownEditorLoadPayload,
  MarkdownFormatCommand,
  MarkdownFormatState,
  TagSuggestion,
  TaskWikilinkCandidate,
  WikilinkSuggestion,
};

/**
 * Editor surface controlling the editor engine, toolbar controls and link capabilities:
 * - `'task'`: Task descriptions (full formatting bar including Table and Horizontal Rule,
 *   omitting `@` Item Links per ADR-0030 and paperclip Attach).
 * - `'note'` | `'drive'`: a Note or a Drive `.md` file, opened in the full Notes editor
 *   (YAML frontmatter hidden in Styled and shown as plain text in Raw, attachments, tables).
 * - `'scratchpad'`: the full-pane `Scratchpad` (no paperclip Attach).
 * - `'workbench'`: the tablet `Workbench` `Scratchpad` shown over Notes in its own warm web view (no paperclip Attach).
 */
export type MarkdownEditorSurface = 'task' | 'note' | 'drive' | 'scratchpad' | 'workbench';

/** Which warm web view a sheet uses (`primary` active tab, `workbench`, or `overlay`). */
export type MarkdownWarmHostSlot = WarmDomHostSlot;

export type DomBridgeArg = Parameters<DOMImperativeFactory[string]>[number];

/**
 * Extended flat resolved CSS tokens passed into `MarkdownEditorDom` so every
 * CodeMirror highlight, wikilink, tag, callout, and tooltip rule renders with
 * exact Light/Dark palette tokens and zero dark-mode flash or CSS `light-dark()`.
 */
export interface MarkdownDomThemeTokens extends DomEditorThemeTokens {
  readonly bgActive: string;
  readonly accentHover: string;
  readonly accentSoft: string;
  readonly selectionBorder: string;
  readonly statusOk: string;
  readonly statusWarn: string;
  readonly statusErr: string;
  readonly overlayBorder: string;
  readonly overlayRadius: string;
  readonly radiusSm: string;
  readonly surfaceStyle: MobileEffectiveSurface;
}

export function resolveMarkdownDomThemeTokens(
  theme: ResolvedTheme,
  isPhone: boolean,
): MarkdownDomThemeTokens {
  const base = resolveDomEditorThemeTokens(theme);
  const surfaceStyle: MobileEffectiveSurface = isPhone ? 'phone' : 'flat';

  return {
    ...base,
    bgActive: theme.colors.bgActive,
    accentHover: theme.colors.accentHover,
    accentSoft: theme.colors.accentSoft,
    selectionBorder: theme.colors.selectionBorder,
    statusOk: theme.colors.statusOk,
    statusWarn: theme.colors.statusWarn,
    statusErr: theme.colors.statusErr,
    overlayBorder: theme.colors.borderHairline,
    overlayRadius: `${theme.radii.md}px`,
    radiusSm: `${theme.radii.sm}px`,
    surfaceStyle,
  };
}

export interface MarkdownAutocompleteSuggestions {
  readonly notes?: readonly WikilinkSuggestion[];
  readonly tasks?: readonly TaskWikilinkCandidate[];
  readonly tags?: readonly TagSuggestion[];
}

export interface MarkdownDomDiagnostics {
  readonly cspPolicy: string | null;
  readonly viewportContent: string | null;
  readonly pinchZoomPreserved: boolean;
  readonly baseFontSizePx: number | null;
  readonly emojiCount: number;
  readonly emojiLoadError: string | null;
  readonly mode: EditorMode;
  readonly doc: string;
  readonly docLength: number;
  readonly composing: boolean;
  readonly viewComposing: boolean;
  readonly localRevision: number;
  readonly externalRevision: number;
  readonly autocompleteVisible: boolean;
  readonly autocompletePlacement: 'above' | 'below' | null;
  readonly autocompleteOptionMinHeightPx: number | null;
  readonly autocompleteBottomPx: number | null;
  readonly usableViewportBottomPx: number | null;
}

export interface MarkdownEditorMetrics {
  readonly domReady: boolean;
  readonly warmDurationMs: number | null;
  readonly lastLoadLatencyMs: number | null;
  readonly recoveryCount: number;
}

/**
 * Imperative methods exposed by `MarkdownEditorDom` via `useDOMImperativeHandle`.
 * Every argument is a JSON-safe primitive so it crosses Expo's DOM bridge cleanly.
 */
export interface MarkdownEditorDomRef extends DOMImperativeFactory {
  loadDocument: (payloadJson: DomBridgeArg) => void;
  execCommand: (command: DomBridgeArg) => void;
  insertText: (text: DomBridgeArg) => void;
  setMode: (mode: DomBridgeArg) => void;
  setReadOnly: (readOnly: DomBridgeArg) => void;
  setKeyboardInset: (insetPx: DomBridgeArg) => void;
  focusEditor: (position?: DomBridgeArg) => void;
  blurEditor: () => void;
  requestSnapshot: (requestId: DomBridgeArg) => void;
  requestDiagnostics: (requestId: DomBridgeArg) => void;
  simulateComposition: (phase: DomBridgeArg, text?: DomBridgeArg) => void;
  triggerAutocompleteProbe: (triggerText: DomBridgeArg, keyboardInsetPx?: DomBridgeArg) => void;
  /** Answers a host request the web view made (`{ ok, value }` JSON). */
  deliverHostResponse: (requestId: DomBridgeArg, responseJson: DomBridgeArg) => void;
  /**
   * Inserts Markdown for a pending attach request, or drops it when `source` is empty.
   * Pass `fallbackOffset` (`>= 0` remembered offset, or `-1` for live caret / append)
   * ONLY when the WebView reloaded since the request began and wiped its tracked range.
   */
  completeAttachment: (token: DomBridgeArg, source: DomBridgeArg, fallbackOffset?: DomBridgeArg) => void;
  /** Starts an attach request at the cursor (toolbar Attach button). */
  beginAttachmentAtCursor: () => void;
  /** Inserts a picked `@` Item Link candidate (JSON) at the cursor. */
  insertItemLink: (candidateJson: DomBridgeArg, siblingNotesJson?: DomBridgeArg) => void;
  /** Opens the inline `@` picker at the cursor. */
  openItemLinkPicker: () => void;
  /** Shows the Markdown source of the Item Link starting at `pos` for editing. */
  revealSourceAt: (pos: DomBridgeArg) => void;
}

/** Extra fields the native sheet sends with `loadDocument`. */
export interface MarkdownDomLoadExtras {
  /** Focus with the keyboard up and the cursor at the end of the text once loaded. */
  readonly autoFocus?: boolean;
  /** Key under which caret and scroll are remembered (`note:<id>`, `scratchpad:pane`, …). */
  readonly positionKey?: string;
  /** Remembered caret and scroll for `positionKey`, restored when `autoFocus` is off. */
  readonly rememberedPosition?: EditorPosition;
  /** The Note or File being edited, left out of `@` results. */
  readonly currentItemId?: string;
}

export type MarkdownDomLoadPayload = MarkdownEditorLoadPayload & MarkdownDomLoadExtras;

export interface MarkdownEditorSheetHandle {
  readonly loadDocument: (payload: {
    readonly docKey: string;
    readonly doc: string;
    readonly revision?: number;
    readonly mode?: EditorMode;
    readonly readOnly?: boolean;
  }) => void;
  readonly execCommand: (command: MarkdownFormatCommand) => void;
  readonly insertText: (text: string) => void;
  readonly setMode: (mode: EditorMode) => void;
  readonly focus: (position?: 'start' | 'end' | 'all') => void;
  readonly blur: () => void;
  /** Moves the cursor to a character offset in the Markdown and scrolls it into view. */
  readonly revealSourceAt?: (pos: number) => void;
  readonly flushMarkdown: () => Promise<string>;
  readonly requestDiagnostics: () => Promise<MarkdownDomDiagnostics | null>;
  readonly simulateComposition: (phase: 'start' | 'end', text?: string) => void;
  readonly triggerAutocompleteProbe: (triggerText: string, keyboardInsetPx?: number) => void;
}

export const INITIAL_MARKDOWN_FORMAT_STATE: MarkdownFormatState = {
  mode: 'styled',
  bold: false,
  italic: false,
  strike: false,
  highlight: false,
  code: false,
  block: 'body',
  canUndo: false,
  canRedo: false,
  canIndent: false,
  canOutdent: false,
  isFocused: false,
  readOnly: false,
  selection: { anchor: 0, head: 0 },
};
