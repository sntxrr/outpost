import { Facet } from '@codemirror/state';

export type EditorProfile = 'web' | 'mobile';

/**
 * Controls platform-specific editor presentation and interaction defaults:
 * - `'web'` (default): desktop/web sizing, floating selection toolbar, desktop escape/search bindings.
 * - `'mobile'`: 16px base font (preserving pinch-zoom without iOS auto-zoom), >=44px touch
 *   autocomplete targets, and no desktop floating selection toolbar that collides with native
 *   OS selection callouts or the native keyboard-sticky formatting bar.
 */
export const editorProfile = Facet.define<EditorProfile, EditorProfile>({
  combine: (values) => values[0] ?? 'web',
});

/**
 * Selector for open overlays (menus, popovers, listboxes, dialogs) that should
 * receive Escape before CodeMirror blurs itself on web surfaces.
 */
export const EDITOR_OVERLAY_SELECTOR = [
  '[data-workbench].popover',
  '[data-workbench] .popover',
  '[data-workbench].menu-popup',
  '[data-workbench] .menu-popup',
  '[data-workbench][role="menu"]',
  '[data-workbench] [role="menu"]',
  '[data-workbench][role="listbox"]',
  '[data-workbench] [role="listbox"]',
  '[data-workbench] dialog[open]',
  '[data-workbench] [popover]:popover-open',
  '.popover',
  '.menu-popup',
  '[role="menu"]',
  '[role="listbox"]',
  '.dialog[data-open]',
  'dialog[open]:not([data-draft-editor])',
  '[popover]:popover-open',
].join(', ');
