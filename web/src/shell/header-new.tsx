/*
 * The Workspace Header's Split + New Universal Create button, to the right of search.
 *
 * - Left side: 1-click active Pillar default creation keeping the existing
 *   accessible name (Compose, Upload, New note, New event, New contact).
 * - Right chevron: menu with all create actions for the active Pillar on top,
 *   a horizontal rule, and one primary create action per unfocused Pillar below
 *   in stable Navigation Rail order.
 * - Outside a Pillar (User Settings, Admin): single + New menu button listing
 *   all five Pillars' primary create actions.
 * - On phones: text label hides so the button collapses to +, and the menu
 *   opens as a full-width bottom sheet via the shared `Menu` primitive.
 */
import { ChevronDown, Plus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tip } from '../components/ui/icon-button';
import { KeyChips } from '../components/ui/key-chips';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { shortcutBinding } from '../shortcuts/registry';
import { shellNavigationProps } from './chrome';
import {
  getCreateMenuSections,
  primaryCreateAction,
  useCreateRegistry,
  type CreateActionDefinition,
} from './create-actions';
import type { HeaderSlotProps } from './header-slots';
import { createActionIcons, useCreateActions } from './use-create-actions';
import './header-new.css';

export function HeaderNew({ path, shortcuts }: HeaderSlotProps) {
  const { activePillar, availability, triggerAction } = useCreateActions(path);

  const [menuOpen, setMenuOpen] = useState(false);
  const pickedActionRef = useRef(false);

  // Subscribe synchronously to `Ctrl+Alt+N` / `⌘⌥N` menu open requests so
  // keyboard navigation immediately after the shortcut hits the open popup.
  useEffect(() => {
    let lastRequest = useCreateRegistry.getState().menuOpenRequest;
    return useCreateRegistry.subscribe((state) => {
      if (state.menuOpenRequest === lastRequest) return;
      lastRequest = state.menuOpenRequest;
      // Dismiss any open combobox/input focus (such as Workspace Search) before
      // opening + New so Escape closes + New on the first keypress.
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      setMenuOpen(true);
    });
  }, []);

  const primary = activePillar ? primaryCreateAction(activePillar) : null;
  const primaryState = primary ? availability[primary.id] : undefined;
  const sections = useMemo(
    () => getCreateMenuSections(activePillar, availability),
    [activePillar, availability],
  );

  const createShortcut = shortcutBinding('shell.create', shortcuts);
  const menuShortcut = shortcutBinding('shell.newMenu', shortcuts);

  const handleSelectItem = useCallback((action: CreateActionDefinition) => {
    pickedActionRef.current = true;
    setMenuOpen(false);
    triggerAction(action);
  }, [triggerAction]);

  const finalFocus = useCallback(() => {
    const picked = pickedActionRef.current;
    pickedActionRef.current = false;
    return !picked;
  }, []);

  const primaryTooltipLabel = useMemo(() => {
    if (!primary) return 'New';
    const base = primary.tooltipLabel ?? primary.buttonLabel ?? primary.label;
    return primaryState?.hint ? `${base} (${primaryState.hint})` : base;
  }, [primary, primaryState?.hint]);

  const menuPopupProps = useMemo(
    () => ({ ...shellNavigationProps, 'data-testid': 'header-new-menu', 'data-header-new-menu': '' }),
    [],
  );

  const renderMenuItem = (action: CreateActionDefinition, showCreateShortcut: boolean) => {
    const Icon = createActionIcons[action.id];
    const itemState = availability[action.id];
    const hintID = itemState?.hint ? `header-new-hint-${action.id}` : undefined;
    return (
      <MenuItem
        key={action.id}
        className="menu-item header-new-menu-item"
        data-testid={`header-new-item-${action.id}`}
        aria-label={action.label}
        aria-describedby={hintID}
        disabled={itemState?.disabled}
        onClick={() => handleSelectItem(action)}
      >
        <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
        <span className="header-new-menu-item-text">
          <span>{action.label}</span>
          {itemState?.hint && (
            <span id={hintID} className="header-new-menu-item-hint">{itemState.hint}</span>
          )}
        </span>
        {showCreateShortcut && createShortcut && (
          <span className="header-new-shortcut" aria-hidden="true">
            <KeyChips binding={createShortcut} />
          </span>
        )}
      </MenuItem>
    );
  };

  const menuContent = (
    <>
      {sections.active.map((action, index) => renderMenuItem(action, index === 0))}
      {sections.active.length > 0 && sections.other.length > 0 && (
        <MenuSeparator className="menu-separator" data-testid="header-new-separator" />
      )}
      {sections.other.map((action) => renderMenuItem(action, false))}
    </>
  );

  if (!primary) {
    return (
      <Menu
        open={menuOpen}
        onOpenChange={setMenuOpen}
        side="bottom"
        align="end"
        sideOffset={6}
        label="Create new"
        finalFocus={finalFocus}
        popupProps={menuPopupProps}
        trigger={
          <Tip side="bottom" label="Create menu" shortcut={menuShortcut} disabled={menuOpen}>
            <MenuTrigger
              className="header-new-single"
              aria-label="New"
              data-testid="header-new-chevron"
              data-shell-create-trigger="menu"
            >
              <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
              <span className="header-new-label">New</span>
              <ChevronDown size={14} strokeWidth={1.75} className="header-new-chevron-icon" aria-hidden="true" />
            </MenuTrigger>
          </Tip>
        }
      >
        {menuContent}
      </Menu>
    );
  }

  const primaryLabel = primary.buttonLabel ?? primary.label;

  return (
    <div className="header-new-split" data-testid="header-new">
      <Tip side="bottom" label={primaryTooltipLabel} shortcut={createShortcut}>
        <button
          type="button"
          className="header-new-primary"
          aria-label={primaryLabel}
          data-testid="header-new-primary"
          data-shell-create-trigger="primary"
          disabled={primaryState?.disabled}
          onClick={() => triggerAction(primary)}
        >
          <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
          <span className="header-new-label">{primaryLabel}</span>
        </button>
      </Tip>
      <Menu
        open={menuOpen}
        onOpenChange={setMenuOpen}
        side="bottom"
        align="end"
        sideOffset={6}
        label="Create new"
        finalFocus={finalFocus}
        popupProps={menuPopupProps}
        trigger={
          <Tip side="bottom" label="Create menu" shortcut={menuShortcut} disabled={menuOpen}>
            <MenuTrigger
              className="header-new-chevron"
              aria-label="New"
              data-testid="header-new-chevron"
              data-shell-create-trigger="menu"
            >
              <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
            </MenuTrigger>
          </Tip>
        }
      >
        {menuContent}
      </Menu>
    </div>
  );
}
