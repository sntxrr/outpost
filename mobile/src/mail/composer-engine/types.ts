import type { DOMImperativeFactory } from 'expo/dom';
import type { InlineImageSizePreset } from '@outpost/mail-composer-core';

export type DomBridgeArg = Parameters<DOMImperativeFactory[string]>[number];

export type ComposerFormatCommand =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strike'
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'heading4'
  | 'headingToggle'
  | 'bulletList'
  | 'orderedList'
  | 'indent'
  | 'outdent'
  | 'blockquote'
  | 'code'
  | 'codeBlock'
  | 'horizontalRule'
  | 'undo'
  | 'redo'
  | 'unsetLink';

export interface ComposerToolbarState {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strike: boolean;
  readonly headingLevel: 0 | 1 | 2 | 3 | 4;
  readonly bulletList: boolean;
  readonly orderedList: boolean;
  readonly canIndent: boolean;
  readonly canOutdent: boolean;
  readonly blockquote: boolean;
  readonly code: boolean;
  readonly codeBlock: boolean;
  readonly link: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly isFocused: boolean;
}

export const INITIAL_COMPOSER_TOOLBAR_STATE: ComposerToolbarState = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  headingLevel: 0,
  bulletList: false,
  orderedList: false,
  canIndent: false,
  canOutdent: false,
  blockquote: false,
  code: false,
  codeBlock: false,
  link: false,
  canUndo: false,
  canRedo: false,
  isFocused: false,
};

export function areToolbarStatesEqual(
  a: ComposerToolbarState,
  b: ComposerToolbarState,
): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strike === b.strike &&
    a.headingLevel === b.headingLevel &&
    a.bulletList === b.bulletList &&
    a.orderedList === b.orderedList &&
    a.canIndent === b.canIndent &&
    a.canOutdent === b.canOutdent &&
    a.blockquote === b.blockquote &&
    a.code === b.code &&
    a.codeBlock === b.codeBlock &&
    a.link === b.link &&
    a.canUndo === b.canUndo &&
    a.canRedo === b.canRedo &&
    a.isFocused === b.isFocused
  );
}

export interface SelectedComposerImage {
  readonly pos: number;
  readonly src: string;
  readonly alt: string;
  readonly width: number | null;
  readonly naturalWidth: number | null;
  readonly naturalHeight: number | null;
}

export interface InlineImageDimensions {
  readonly naturalWidth: number;
  readonly naturalHeight: number;
}

export interface LoadDraftPayload {
  readonly draftKey: string;
  readonly revision: number;
  readonly html: string;
  readonly previewMap: Record<string, string>;
  readonly imageDimensions?: Record<string, InlineImageDimensions>;
  readonly placeholder?: string;
}

export interface InsertInlineImagePayload {
  readonly src: string;
  readonly previewDataUrl: string;
  readonly alt: string;
  readonly width: number | null;
  readonly naturalWidth?: number | null;
  readonly naturalHeight?: number | null;
}

export interface ComposeEditorDomRef extends DOMImperativeFactory {
  loadDraft: (payloadJson: DomBridgeArg) => void;
  execCommand: (command: DomBridgeArg, argJson?: DomBridgeArg) => void;
  setLink: (href: DomBridgeArg) => void;
  insertInlineImage: (payloadJson: DomBridgeArg) => void;
  updatePreviewMap: (previewMapJson: DomBridgeArg) => void;
  setSelectedImageWidth: (width: DomBridgeArg) => void;
  setSelectedImageAlt: (alt: DomBridgeArg) => void;
  removeSelectedImage: () => void;
  clearImageSelection: () => void;
  setSignatureHtml: (signatureHtml: DomBridgeArg) => void;
  focusEditor: (position: DomBridgeArg) => void;
  blurEditor: () => void;
  selectFirstInlineImage: () => void;
  requestHtmlSnapshot: (requestId: DomBridgeArg) => void;
}

export interface ComposerEngineMetrics {
  readonly domReady: boolean;
  readonly warmDurationMs: number | null;
  readonly lastSwapLatencyMs: number | null;
  readonly recoveryCount: number;
}

export interface ComposerEngineHandle {
  readonly loadDraft: (payload: Omit<LoadDraftPayload, 'revision'> & { revision?: number }) => void;
  readonly execCommand: (command: ComposerFormatCommand) => void;
  readonly setLink: (href: string) => void;
  readonly insertInlineImage: (payload: InsertInlineImagePayload) => void;
  readonly updatePreviewMap: (previewMap: Record<string, string>) => void;
  readonly setSelectedImagePreset: (preset: InlineImageSizePreset) => void;
  readonly setSelectedImageWidth: (width: number | null) => void;
  readonly setSelectedImageAlt: (alt: string) => void;
  readonly removeSelectedImage: () => void;
  readonly clearImageSelection: () => void;
  readonly setSignatureHtml: (signatureHtml: string | null) => void;
  readonly focus: (position?: 'start' | 'end' | 'all') => void;
  readonly blur: () => void;
  readonly selectFirstInlineImage: () => void;
  readonly flushHtml: () => Promise<string>;
}
