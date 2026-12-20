import type {
  EditorMode,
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
} from '@/editor-dom';
import type { ResolvedTheme } from '@/theme';

export type {
  EditorMode,
  MarkdownEditorLoadPayload,
  MarkdownFormatCommand,
  MarkdownFormatState,
  TagSuggestion,
  TaskWikilinkCandidate,
  WikilinkSuggestion,
};

/**
 * Editor surface controlling toolbar controls and link capabilities:
 * - `'task'`: Wave 2 Task descriptions (hides @ Item Link, Attach, Table, HR).
 * - `'note'` | `'scratchpad'`: Wave 3 Notes & Scratchpad surfaces.
 */
export type MarkdownEditorSurface = 'task' | 'note' | 'scratchpad';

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
  readonly accentFg: string;
  readonly selectionBorder: string;
  readonly statusOk: string;
  readonly statusWarn: string;
  readonly statusErr: string;
  readonly overlayBorder: string;
  readonly overlayRadius: string;
  readonly radiusSm: string;
  readonly surfaceStyle: 'inset' | 'hybrid' | 'flat' | 'phone';
}

export function resolveMarkdownDomThemeTokens(
  theme: ResolvedTheme,
  isPhone: boolean,
): MarkdownDomThemeTokens {
  const base = resolveDomEditorThemeTokens(theme);
  const surfaceStyle: MarkdownDomThemeTokens['surfaceStyle'] = isPhone
    ? 'phone'
    : theme.savedSurface;

  return {
    ...base,
    bgActive: theme.colors.bgActive,
    accentHover: theme.colors.accentHover,
    accentSoft: theme.colors.accentSoft,
    accentFg: theme.colors.accentFg,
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
}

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
