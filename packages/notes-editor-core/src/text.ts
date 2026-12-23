/*
 * CodeMirror-free Markdown text, frontmatter, inline-tag, preview, item-link
 * URI, and editor-position math helpers.
 *
 * Kept strictly free of @codemirror/* imports so non-editor bundles (Notes
 * list previews, NoteEditorPane title sync, Workbench drawer, and resume
 * helpers) never pull CodeMirror into their chunks.
 */
export {
  frontmatterRange,
  leadingHeading,
  leadingHeadingRange,
} from './frontmatter';
export {
  matchInlineTagAt,
  MAX_TAG_BYTES,
  normalizeCanonicalTag,
  PRECEDING_FORBIDDEN_RE,
  TAG_CHAR_RE,
  tokenizeInlineTags,
  type InlineTagMatch,
  type InlineTagToken,
} from './inline-tags';
export {
  escapeItemLinkLabel,
  formatItemLinkMarkdown,
  formatItemLinkURI,
  isItemLinkKind,
  parseItemLinkURI,
  type ItemLinkKind,
  type ItemLinkURIParams,
  type ParsedItemLinkURI,
} from './item-link-uri';
export {
  decodeHtmlEntities,
  parseLinkTitle,
  unescapeMarkdown,
} from './markdown-text';
export {
  frontmatterEnd,
  isWikiImageTarget,
  obsidianSyntax,
} from './obsidian-syntax';
export {
  clampEditorSelection,
  clampSelectionOffset,
  editorPositionKey,
  MAX_EDITOR_POSITIONS,
  normalizePositionScroll,
  resolveInitialEditorPosition,
  type EditorPosition,
  type EditorPositionSurface,
  type PositionStoreAdapter,
  type ResolvedInitialPosition,
  type ResolveInitialPositionOptions,
} from './position-math';
export {
  notePreviewText,
  notePreviewTokens,
  previewTokensToText,
} from './preview-text';
export {
  threeWayMergeLines,
  type ThreeWayMergeConflict,
  type ThreeWayMergeResult,
  type ThreeWayMergeSuccess,
} from './three-way-merge';
