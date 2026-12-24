/*
 * Parser-free frontmatter and inline-tag helpers.
 *
 * Kept strictly free of @codemirror/* and @lezer/* imports so cold-startup
 * mobile bundles (like Notes list tag extraction) never pull in Markdown
 * parsers or CodeMirror.
 */
export { frontmatterRange, type FrontmatterRange } from './frontmatter';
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
