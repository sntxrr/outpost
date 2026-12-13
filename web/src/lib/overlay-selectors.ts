/**
 * Selector for overlays hosted inside (or portaled from) the Workbench drawer.
 *
 * Kept in a standalone module under `lib/` so CodeMirror editors in Notes and
 * Drive can guard `Escape` against open Workbench overlays without importing
 * the lazy-loaded `workbench-drawer.tsx` chunk.
 */
export const INNER_OVERLAY_SELECTOR = [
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
].join(', ');

/**
 * Selector for any open overlay (Workbench-scoped or page-level menus,
 * popovers, listboxes, and modal dialogs) that must receive `Escape` before
 * CodeMirror blurs itself.
 */
export const EDITOR_OVERLAY_SELECTOR = [
  INNER_OVERLAY_SELECTOR,
  '.popover',
  '.menu-popup',
  '[role="menu"]',
  '[role="listbox"]',
  '.dialog[data-open]',
  'dialog[open]:not([data-draft-editor])',
  '[popover]:popover-open',
].join(', ');
