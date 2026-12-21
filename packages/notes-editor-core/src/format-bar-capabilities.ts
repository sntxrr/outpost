/**
 * Canonical Markdown formatting bar surface capabilities shared across web and
 * mobile under the Two-Editor Rule (ADR-0012 / ADR-0038).
 *
 * - Every Markdown surface (`note`/`notes`, `drive`, `scratchpad`, `workbench`,
 *   `task`) exposes Text Style (`Aa`), Bold, Italic, Checklist, Indent/Outdent,
 *   Link, Table, Horizontal Rule, and Dismiss.
 * - `@` Item Link (`outpost-item://`) is enabled on Notes, Drive `.md`,
 *   Scratchpad, and Workbench, and omitted on Task descriptions (which keep
 *   ADR-0030's Contacts-only `@`).
 * - Paperclip Attach is restricted strictly to file-backed document surfaces
 *   (`note`/`notes` and `drive`) — omitted on non-file-backed `scratchpad`,
 *   `workbench`, and `task`.
 */
export type MarkdownFormatBarSurface =
  | 'note'
  | 'notes'
  | 'drive'
  | 'scratchpad'
  | 'workbench'
  | 'task';

export interface MarkdownFormatBarCapabilities {
  /** Exposes the `@` ("Link Outpost item") insert control. */
  readonly insertItemLink: boolean;
  /** Exposes paperclip Attach (restricted to file-backed Notes and Drive `.md`). */
  readonly attach: boolean;
  /** Exposes the Table insert control. */
  readonly insertTable: boolean;
  /** Exposes the Horizontal rule insert control. */
  readonly insertHorizontalRule: boolean;
  /** Prefer collapsing secondary insert controls into the Insert menu on narrow surfaces. */
  readonly compactInsert: boolean;
}

export function markdownFormatBarCapabilities(
  surface: MarkdownFormatBarSurface,
): MarkdownFormatBarCapabilities {
  switch (surface) {
    case 'task':
      return {
        insertItemLink: false,
        attach: false,
        insertTable: true,
        insertHorizontalRule: true,
        compactInsert: false,
      };
    case 'scratchpad':
      return {
        insertItemLink: true,
        attach: false,
        insertTable: true,
        insertHorizontalRule: true,
        compactInsert: false,
      };
    case 'workbench':
      return {
        insertItemLink: true,
        attach: false,
        insertTable: true,
        insertHorizontalRule: true,
        compactInsert: true,
      };
    case 'note':
    case 'notes':
    case 'drive':
      return {
        insertItemLink: true,
        attach: true,
        insertTable: true,
        insertHorizontalRule: true,
        compactInsert: false,
      };
  }
}
