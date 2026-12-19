/*
 * The formatting bar above the note: an `Aa` menu of block styles, inline
 * formatting (Bold, Italic, Checklist, Link), and surface-scoped insert actions
 * (starting with Horizontal rule, with room for @ Item Links and Tables).
 *
 * Every control writes plain Markdown through the same commands as the
 * keyboard, so it works in Styled and Raw mode alike. On phone widths, inside
 * the narrow Workbench drawer, or whenever the host slot is too narrow to fit
 * every inline control without clipping, secondary insert actions collapse
 * cleanly into an accessible `Insert` menu.
 */
import type { EditorState, StateCommand } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { AtSign, Bold, CaseSensitive, Check, Italic, Link2, ListChecks, Minus, Plus, Smile, Table2, type LucideIcon } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { insertEmojiInCodeMirror } from '../components/emoji/codemirror-emoji';
import { EmojiPickerPopover } from '../components/emoji/emoji-picker';
import { IconButton } from '../components/ui/icon-button';
import {
  Menu,
  MenuCheckboxIndicator,
  MenuCheckboxItem,
  MenuItem,
  MenuRadioGroup,
  MenuRadioIndicator,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '../components/ui/menu';
import {
  activeBlockStyle,
  blockStyles,
  formatSelection,
  inlineActive,
  insertHorizontalRule,
  insertLink,
  insertTable,
  setBlockStyle,
  type BlockStyle,
} from './format-commands';
import { openItemLinkPicker } from './item-link-autocomplete';
import { installToolbarNavigation, syncToolbarTabStops } from './styled-actions';
import {
  applyInlineFormatToActiveTableCell,
  captureActiveTableCellTarget,
  flushActiveTableEditor,
  hasActiveTableCell,
  insertTextInActiveTableCell,
  interactiveTableEditorEnabled,
  isSelectionInInteractiveTable,
  openItemLinkInActiveTableCell,
  subscribeActiveTableCell,
  type ActiveTableCellTarget,
} from './table-editor';
import { useIsPhone } from '../lib/phone';

export interface FormatState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  block: BlockStyle;
}

export const emptyFormatState: FormatState = { bold: false, italic: false, strike: false, block: 'body' };

export function readFormatState(state: EditorState): FormatState {
  return { bold: inlineActive(state, 'bold'), italic: inlineActive(state, 'italic'), strike: inlineActive(state, 'strike'), block: activeBlockStyle(state) };
}

export function sameFormatState(a: FormatState, b: FormatState) {
  return a.bold === b.bold && a.italic === b.italic && a.strike === b.strike && a.block === b.block;
}

export type FormatBarSurface = 'notes' | 'drive' | 'scratchpad' | 'workbench' | 'task';

export interface FormatBarCapabilities {
  /** Exposes the @ ("Link Outpost item") insert control. */
  insertItemLink: boolean;
  /** Exposes the Table insert control. */
  insertTable: boolean;
  /** Exposes the Horizontal rule insert control. */
  insertHorizontalRule: boolean;
  /** Prefer collapsing secondary insert controls into the Insert menu on narrow surfaces. */
  compactInsert: boolean;
}

export function formatBarCapabilities(surface: FormatBarSurface): FormatBarCapabilities {
  switch (surface) {
    case 'task':
      return { insertItemLink: false, insertTable: false, insertHorizontalRule: false, compactInsert: false };
    case 'workbench':
      return { insertItemLink: true, insertTable: true, insertHorizontalRule: true, compactInsert: true };
    case 'notes':
    case 'drive':
    case 'scratchpad':
      return { insertItemLink: true, insertTable: true, insertHorizontalRule: true, compactInsert: false };
  }
}

export interface FormatBarInsertAction {
  id: string;
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  run: () => void;
}

const menuStyles: BlockStyle[] = ['title', 'heading', 'subheading', 'body', 'bullets', 'numbers', 'quote', 'code'];
const PRIMARY_CONTROL_COUNT = 6;
const OVERFLOW_HYSTERESIS_PX = 12;

export function computeExpandedFormatBarWidth(primaryCount: number, insertCount: number, controlWidth = 32): number {
  return (primaryCount + insertCount) * controlWidth + 44;
}

export function shouldCollapseFormatBarInsert({
  insertCount,
  compactInsert,
  isPhone,
  containerWidth,
  requiredWidth,
  currentlyCollapsed,
}: {
  insertCount: number;
  compactInsert: boolean;
  isPhone: boolean;
  containerWidth: number;
  requiredWidth: number;
  currentlyCollapsed: boolean;
}): boolean {
  if (insertCount <= 0) return false;
  if (compactInsert || isPhone) return true;
  if (containerWidth <= 0) return currentlyCollapsed;
  return currentlyCollapsed
    ? containerWidth < requiredWidth + OVERFLOW_HYSTERESIS_PX
    : containerWidth < requiredWidth;
}

/** Measures the natural inline span of the toolbar's controls even if the bar itself stretches in a column flex parent. */
function measureToolbarContentWidth(bar: HTMLElement): number {
  const children = Array.from(bar.children) as HTMLElement[];
  if (children.length === 0) return 0;
  let minLeft = Infinity;
  let maxRight = -Infinity;
  for (const child of children) {
    const rect = child.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) continue;
    minLeft = Math.min(minLeft, rect.left);
    maxRight = Math.max(maxRight, rect.right);
  }
  if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight)) return 0;
  const style = getComputedStyle(bar);
  const paddingInline = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  return Math.ceil(maxRight - minLeft + paddingInline);
}

export function FormatBar({ viewRef, active, disabled, surface = 'notes', extraInsertActions }: {
  viewRef: RefObject<EditorView | null>;
  active: FormatState;
  disabled?: boolean;
  surface?: FormatBarSurface;
  /** Additional secondary insert actions (e.g. @ Item Link, Table) that share the responsive Insert/overflow rules. */
  extraInsertActions?: readonly FormatBarInsertAction[];
}) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const editorFocus = useRef<HTMLElement | null>(null);
  const skipInsertFinalFocusRef = useRef(false);
  const capturedTableCellRef = useRef<ActiveTableCellTarget | null>(null);
  const skipEmojiFinalFocusRef = useRef(false);
  const emojiTableCellRef = useRef<ActiveTableCellTarget | null>(null);
  const expandedWidthRef = useRef(0);

  const capabilities = formatBarCapabilities(surface);
  const isPhone = useIsPhone();
  const [containerOverflow, setContainerOverflow] = useState(false);
  const [inTableCell, setInTableCell] = useState(() => hasActiveTableCell(viewRef.current));

  useEffect(() => {
    setInTableCell(hasActiveTableCell(viewRef.current));
    return subscribeActiveTableCell((changedView, activeCell) => {
      if (changedView === viewRef.current) {
        setInTableCell(activeCell);
      }
    });
  }, [viewRef]);

  const blockControlsDisabled = Boolean(disabled || inTableCell);

  const insertActions = useMemo<FormatBarInsertAction[]>(() => {
    const actions: FormatBarInsertAction[] = [];
    if (capabilities.insertItemLink) {
      actions.push({
        id: 'item-link',
        label: 'Link Outpost item',
        icon: AtSign,
        run: () => {
          const view = viewRef.current;
          if (!view || disabled) return;
          const captured = capturedTableCellRef.current;
          capturedTableCellRef.current = null;
          if (hasActiveTableCell(view) || captured) {
            if (useInsertMenuRef.current) {
              skipInsertFinalFocusRef.current = true;
            }
            if (openItemLinkInActiveTableCell(view, captured)) {
              return;
            }
          }
          if (isSelectionInInteractiveTable(view.state)) return;
          openItemLinkPicker(view);
        },
      });
    }
    if (capabilities.insertTable) {
      actions.push({
        id: 'table',
        label: 'Table',
        icon: Table2,
        run: () => {
          const view = viewRef.current;
          if (!view || disabled) return;
          flushActiveTableEditor(view);
          const interactive = view.state.facet(interactiveTableEditorEnabled);
          const inserted = insertTable(view);
          if (!inserted) return;
          if (interactive) {
            if (useInsertMenuRef.current) {
              skipInsertFinalFocusRef.current = true;
            }
          } else {
            view.focus();
          }
        },
      });
    }
    if (capabilities.insertHorizontalRule) {
      actions.push({
        id: 'horizontal-rule',
        label: 'Horizontal rule',
        icon: Minus,
        run: () => {
          const view = viewRef.current;
          if (!view || disabled) return;
          flushActiveTableEditor(view);
          insertHorizontalRule(view);
          view.focus();
        },
      });
    }
    if (extraInsertActions?.length) {
      actions.push(...extraInsertActions);
    }
    return actions;
  }, [capabilities.insertHorizontalRule, capabilities.insertItemLink, capabilities.insertTable, disabled, extraInsertActions, viewRef]);

  const useInsertMenu = insertActions.length > 0 && (capabilities.compactInsert || isPhone || containerOverflow);
  const useInsertMenuRef = useRef(useInsertMenu);
  useInsertMenuRef.current = useInsertMenu;

  useLayoutEffect(() => {
    expandedWidthRef.current = 0;
  }, [insertActions.length, surface]);

  useLayoutEffect(() => {
    if (insertActions.length === 0 || capabilities.compactInsert || isPhone) {
      setContainerOverflow(false);
      return;
    }
    const bar = barRef.current;
    const container = bar?.parentElement;
    if (!bar || !container) return;

    const measure = () => {
      const containerWidth = container.clientWidth;
      if (containerWidth <= 0) return;
      const firstButton = bar.querySelector<HTMLButtonElement>('button');
      const controlWidth = firstButton && firstButton.offsetWidth > 0 ? firstButton.offsetWidth : 32;
      const estimatedExpanded = computeExpandedFormatBarWidth(PRIMARY_CONTROL_COUNT, insertActions.length, controlWidth);
      if (!useInsertMenuRef.current) {
        const naturalWidth = measureToolbarContentWidth(bar);
        if (naturalWidth > 0) {
          expandedWidthRef.current = Math.max(naturalWidth, estimatedExpanded);
        }
      }
      const requiredWidth = Math.max(estimatedExpanded, expandedWidthRef.current);
      setContainerOverflow((current) => shouldCollapseFormatBarInsert({
        insertCount: insertActions.length,
        compactInsert: false,
        isPhone: false,
        containerWidth,
        requiredWidth,
        currentlyCollapsed: current,
      }));
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [capabilities.compactInsert, insertActions.length, isPhone]);

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (bar && !('focusGroup' in bar)) return installToolbarNavigation(bar);
  }, []);

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (bar && !('focusGroup' in bar)) syncToolbarTabStops(bar);
  }, [disabled, inTableCell, insertActions.length, useInsertMenu]);

  function run(command: StateCommand) {
    const view = viewRef.current;
    if (!view || disabled || hasActiveTableCell(view)) return;
    if (command(view)) {
      view.focus();
    }
  }

  function runInline(format: 'bold' | 'italic') {
    const view = viewRef.current;
    if (!view || disabled) return;
    if (hasActiveTableCell(view)) {
      applyInlineFormatToActiveTableCell(view, format);
      return;
    }
    if (isSelectionInInteractiveTable(view.state)) return;
    if (formatSelection(format)(view)) {
      view.focus();
    }
  }

  function runLink() {
    const view = viewRef.current;
    if (!view || disabled) return;
    if (hasActiveTableCell(view)) {
      applyInlineFormatToActiveTableCell(view, 'link');
      return;
    }
    if (isSelectionInInteractiveTable(view.state)) return;
    if (insertLink(view)) {
      view.focus();
    }
  }

  // Keep the caret in the note: a click on a button must not take focus from the editor.
  const keepFocus = (event: React.MouseEvent) => { if (event.button === 0) event.preventDefault(); };
  const syncEditorFocus = () => { editorFocus.current = viewRef.current?.contentDOM ?? null; };
  syncEditorFocus();

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label="Formatting"
      className="notes-format-bar"
      {...{ focusgroup: 'toolbar wrap' }}
      data-testid="notes-format-bar"
      data-format-surface={surface}
      data-overflow={useInsertMenu ? 'compact' : 'expanded'}
    >
      <Menu
        side="bottom"
        align="start"
        label="Text style"
        finalFocus={editorFocus}
        onOpenChange={syncEditorFocus}
        trigger={<MenuTrigger render={<IconButton icon={CaseSensitive} label="Text style"
          disabled={blockControlsDisabled} onMouseDown={keepFocus} />} />}
      >
        <MenuRadioGroup value={menuStyles.includes(active.block) ? active.block : 'body'}>
          {menuStyles.map((style) => (
            <MenuRadioItem key={style} value={style} className="menu-item notes-style-item" data-style={style}
              closeOnClick onClick={() => run(setBlockStyle(style))}>
              <span className="menu-check"><MenuRadioIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuRadioIndicator></span>
              {blockStyles[style].label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator className="menu-separator" />
        <MenuCheckboxItem checked={active.strike} className="menu-item notes-style-item" data-style="strike"
          closeOnClick onClick={() => run(formatSelection('strike'))}>
          <span className="menu-check"><MenuCheckboxIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuCheckboxIndicator></span>
          <s>Strikethrough</s>
        </MenuCheckboxItem>
      </Menu>
      <span role="separator" aria-orientation="vertical" className="notes-format-separator" />
      <div role="group" aria-label="Inline formatting" className="notes-format-group">
        <IconButton icon={Bold} label="Bold" shortcut="mod+b" aria-pressed={inTableCell ? false : active.bold} disabled={disabled}
          onMouseDown={keepFocus} onClick={() => runInline('bold')} />
        <IconButton icon={Italic} label="Italic" shortcut="mod+i" aria-pressed={inTableCell ? false : active.italic} disabled={disabled}
          onMouseDown={keepFocus} onClick={() => runInline('italic')} />
        <IconButton icon={ListChecks} label="Checklist" shortcut="mod+shift+l" aria-pressed={inTableCell ? false : active.block === 'checklist'}
          disabled={blockControlsDisabled} onMouseDown={keepFocus} onClick={() => run(setBlockStyle('checklist'))} />
        <IconButton icon={Link2} label="Link" disabled={disabled}
          onMouseDown={keepFocus} onClick={runLink} />
        <EmojiPickerPopover
          label="Insert emoji"
          side="bottom"
          align="start"
          finalFocus={() => {
            if (skipEmojiFinalFocusRef.current) {
              skipEmojiFinalFocusRef.current = false;
              return false;
            }
            return viewRef.current?.contentDOM ?? true;
          }}
          onOpenChange={(open) => {
            if (open) {
              skipEmojiFinalFocusRef.current = false;
              emojiTableCellRef.current = captureActiveTableCellTarget(viewRef.current) ?? emojiTableCellRef.current;
            } else {
              emojiTableCellRef.current = null;
            }
          }}
          onSelect={(emoji) => {
            const view = viewRef.current;
            if (!view || disabled) return;
            const captured = emojiTableCellRef.current;
            emojiTableCellRef.current = null;
            if (hasActiveTableCell(view) || captured) {
              skipEmojiFinalFocusRef.current = true;
              if (insertTextInActiveTableCell(view, emoji, captured)) return;
            }
            if (isSelectionInInteractiveTable(view.state)) return;
            insertEmojiInCodeMirror(view, emoji);
          }}
          trigger={
            <IconButton
              icon={Smile}
              label="Insert emoji"
              disabled={disabled}
              onMouseDown={(event) => {
                keepFocus(event);
                emojiTableCellRef.current = captureActiveTableCellTarget(viewRef.current);
              }}
              onKeyDown={() => {
                emojiTableCellRef.current = captureActiveTableCellTarget(viewRef.current);
              }}
            />
          }
        />
      </div>
      {insertActions.length > 0 && (
        <>
          <span role="separator" aria-orientation="vertical" className="notes-format-separator" />
          {useInsertMenu ? (
            <Menu
              side="bottom"
              align="end"
              label="Insert"
              finalFocus={() => {
                if (skipInsertFinalFocusRef.current) {
                  skipInsertFinalFocusRef.current = false;
                  return false;
                }
                return editorFocus.current;
              }}
              onOpenChange={(open) => {
                if (open) {
                  skipInsertFinalFocusRef.current = false;
                  capturedTableCellRef.current = captureActiveTableCellTarget(viewRef.current) ?? capturedTableCellRef.current;
                } else {
                  capturedTableCellRef.current = null;
                }
                syncEditorFocus();
              }}
              popupProps={{ 'data-testid': 'notes-format-insert-menu' }}
              trigger={
                <MenuTrigger
                  render={
                    <IconButton
                      icon={Plus}
                      label="Insert"
                      disabled={disabled}
                      onMouseDown={(event) => {
                        keepFocus(event);
                        capturedTableCellRef.current = captureActiveTableCellTarget(viewRef.current);
                      }}
                      onKeyDown={() => {
                        capturedTableCellRef.current = captureActiveTableCellTarget(viewRef.current);
                      }}
                      data-testid="notes-format-insert-trigger"
                    />
                  }
                />
              }
            >
              {insertActions.map((action) => {
                const ActionIcon = action.icon;
                return (
                  <MenuItem
                    key={action.id}
                    className="menu-item notes-format-menu-item"
                    data-insert-action={action.id}
                    disabled={disabled || action.disabled}
                    closeOnClick
                    onClick={action.run}
                  >
                    <ActionIcon size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>{action.label}</span>
                  </MenuItem>
                );
              })}
            </Menu>
          ) : (
            <div role="group" aria-label="Insert" className="notes-format-group">
              {insertActions.map((action) => (
                <IconButton
                  key={action.id}
                  icon={action.icon}
                  label={action.label}
                  disabled={disabled || action.disabled}
                  onMouseDown={keepFocus}
                  onClick={action.run}
                  data-insert-action={action.id}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
