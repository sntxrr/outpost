import { createContext, useContext, type ComponentPropsWithRef, type ReactNode } from 'react';
import { PanelLeft, X, type LucideIcon } from 'lucide-react';
import { IconButton, Tip } from '../components/ui/icon-button';
import { shortcutBinding } from '../shortcuts/registry';
import type { Pillar } from './pillars';
import { ShellShortcuts } from './shortcut-actions';
import { useShellState } from './state';
import './pillar-bar.css';

export type PillarBarLayoutMode = 'legacy' | 'single' | 'panes';

interface PillarFrameContextValue {
  mode: PillarBarLayoutMode;
  pillar: Pillar;
  hasSidebar: boolean;
  sidebarOpen: boolean;
  toggleSidebar: () => void;
  toggleLabel: string;
  toggleShortcut?: string;
}

const PillarFrameContext = createContext<PillarFrameContextValue | null>(null);

function SidebarToggleButton({
  label,
  shortcut,
  open,
  onToggle,
}: {
  label: string;
  shortcut?: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <Tip side="bottom" label={label} shortcut={shortcut}>
      <button
        type="button"
        className="icon-button pillar-sidebar-toggle"
        onClick={onToggle}
        aria-label={label}
        aria-expanded={open}
        aria-controls="pillar-sidebar"
        data-testid="sidebar-toggle"
      >
        <PanelLeft size={16} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </Tip>
  );
}

export interface PillarLayoutProps {
  pillar: Pillar;
  /** Omit (`undefined`) when a page shows no sidebar at its current size; the toggle hides too. */
  sidebar: ReactNode;
  /** Quiet footer pinned at the bottom of the Pillar sidebar (e.g. `<SidebarSettingsLink />`). */
  sidebarFooter?: ReactNode;
  /**
   * Controls placed inside the single full-width ~44px Pillar bar (Drive, Calendar).
   * Providing `bar` opts into `barLayout="single"` automatically.
   */
  bar?: ReactNode;
  /**
   * When non-null in `single` mode, replaces `bar` at the exact same ~44px height
   * so selection mode never stacks a third row.
   */
  selectionBar?: ReactNode;
  /**
   * `'single'`: one full-width ~44px `<PillarBar>` above `.pillar-panes`.
   * `'panes'`: no full-width row above `.pillar-panes`; the sidebar gets a 44px
   * `.pillar-sidebar-bar` at its top and each content pane owns an aligned `<PillarBar>`.
   * Omit (with no `bar`) for legacy `.workspace-heading` while other Pillars migrate.
   */
  barLayout?: 'single' | 'panes';
  /**
   * When true in `'single'` mode, omits the full-width top `<PillarBar>` strip
   * (keeping a visually hidden `<h1>` for document outline) so a child view that
   * renders its own header bar does not stack an empty strip above it.
   */
  hideTopBar?: boolean;
  children: ReactNode;
}

export function PillarLayout({
  pillar,
  sidebar,
  sidebarFooter,
  bar,
  selectionBar,
  barLayout,
  hideTopBar = false,
  children,
}: PillarLayoutProps) {
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  const shortcuts = useContext(ShellShortcuts);
  const hasSidebar = sidebar !== undefined;
  const sidebarVisible = hasSidebar && sidebarOpen;
  const toggleLabel = sidebarOpen ? 'Hide sidebar' : 'Show sidebar';
  const toggleShortcut = shortcutBinding('shell.toggleSidebar', shortcuts);
  const toggleSidebar = () => setSidebarOpen(!sidebarOpen);
  const mode: PillarBarLayoutMode = barLayout ?? (bar !== undefined || selectionBar !== undefined ? 'single' : 'legacy');
  const structuredSidebar = mode === 'panes' || sidebarFooter !== undefined;

  const ctx: PillarFrameContextValue = {
    mode,
    pillar,
    hasSidebar,
    sidebarOpen,
    toggleSidebar,
    toggleLabel,
    toggleShortcut,
  };

  return (
    <PillarFrameContext.Provider value={ctx}>
      <div
        className="pillar-frame"
        data-testid="pillar-frame"
        data-pillar={pillar.path.slice(1)}
        data-bar-layout={mode === 'legacy' ? undefined : mode}
      >
        {mode === 'legacy' && (
          <header className="workspace-heading">
            {hasSidebar && (
              <>
                <SidebarToggleButton
                  label={toggleLabel}
                  shortcut={toggleShortcut}
                  open={sidebarOpen}
                  onToggle={toggleSidebar}
                />
                <span className="heading-divider" aria-hidden="true" />
              </>
            )}
            <h1>{pillar.title}</h1>
          </header>
        )}

        {mode === 'single' && (
          hideTopBar ? (
            <h1 className="sr-only">{pillar.title}</h1>
          ) : (
            <PillarBar selecting={Boolean(selectionBar)} className="pillar-bar-top">
              {selectionBar ? (
                <>
                  <h1 className="sr-only">{pillar.title}</h1>
                  {selectionBar}
                </>
              ) : (
                <>
                  <div className="pillar-bar-lead">
                    {hasSidebar && (
                      <>
                        <SidebarToggleButton
                          label={toggleLabel}
                          shortcut={toggleShortcut}
                          open={sidebarOpen}
                          onToggle={toggleSidebar}
                        />
                        <span className="heading-divider" aria-hidden="true" />
                      </>
                    )}
                    <h1 className="pillar-bar-title">{pillar.title}</h1>
                  </div>
                  {bar}
                </>
              )}
            </PillarBar>
          )
        )}

        <div className="pillar-panes" data-sidebar={sidebarVisible ? 'open' : 'closed'}>
          {hasSidebar && (
            <aside
              id="pillar-sidebar"
              className="pillar-sidebar"
              data-testid="pillar-sidebar"
              data-structured={structuredSidebar ? 'true' : undefined}
              hidden={!sidebarOpen}
              aria-label={pillar.title + ' sidebar'}
            >
              {mode === 'panes' && (
                <header className="pillar-bar pillar-sidebar-bar">
                  {sidebarVisible && (
                    <div className="pillar-bar-lead">
                      <SidebarToggleButton
                        label={toggleLabel}
                        shortcut={toggleShortcut}
                        open={sidebarOpen}
                        onToggle={toggleSidebar}
                      />
                      <span className="heading-divider" aria-hidden="true" />
                      <h1 className="pillar-bar-title">{pillar.title}</h1>
                    </div>
                  )}
                </header>
              )}
              {structuredSidebar ? (
                <>
                  <div className="pillar-sidebar-body">{sidebar}</div>
                  {sidebarFooter && <div className="pillar-sidebar-footer">{sidebarFooter}</div>}
                </>
              ) : (
                sidebar
              )}
            </aside>
          )}
          {children}
        </div>
      </div>
    </PillarFrameContext.Provider>
  );
}

export interface PillarBarProps extends ComponentPropsWithRef<'header'> {
  /** Uses the subtle selection-mode surface at the exact same ~44px height. */
  selecting?: boolean;
  /** Overlays the top 44px of a positioned multi-pane surface to replace pane headers in place. */
  overlay?: boolean;
  /** Marks an underlying pane header temporarily covered by an overlay selection bar. */
  replaced?: boolean;
}

/** One ~44px aligned header bar segment inside a Pillar. */
export function PillarBar({
  selecting = false,
  overlay = false,
  replaced = false,
  className,
  children,
  ...props
}: PillarBarProps) {
  return (
    <header
      {...props}
      className={'pillar-bar' + (className ? ' ' + className : '')}
      data-selecting={selecting ? 'true' : undefined}
      data-overlay={overlay ? 'true' : undefined}
      data-replaced={replaced ? 'true' : undefined}
      aria-hidden={replaced || props['aria-hidden']}
      inert={replaced || undefined}
    >
      {children}
    </header>
  );
}

/**
 * Renders the sidebar toggle + Pillar `<h1>` inside the first visible pane's
 * `<PillarBar>` whenever `barLayout="panes"` has its sidebar closed (or omitted).
 * When the sidebar is open, `.pillar-sidebar-bar` owns them and this renders `null`,
 * so there is always exactly one `sidebar-toggle` and one `<h1>` in the DOM.
 */
export function PillarBarLead({
  always = false,
  hideOnPhone = false,
  divider = true,
  className,
}: {
  always?: boolean;
  /** Hide on phone viewports when the Pillar renders its own phone drawer/back control. */
  hideOnPhone?: boolean;
  /** Show a trailing vertical hairline divider after the Pillar title. */
  divider?: boolean;
  className?: string;
}) {
  const ctx = useContext(PillarFrameContext);
  if (!ctx || ctx.mode !== 'panes') return null;
  if (!always && ctx.hasSidebar && ctx.sidebarOpen) return null;
  return (
    <div
      className={'pillar-bar-lead' + (className ? ' ' + className : '')}
      data-hide-phone={hideOnPhone ? '' : undefined}
    >
      {ctx.hasSidebar && (
        <>
          <SidebarToggleButton
            label={ctx.toggleLabel}
            shortcut={ctx.toggleShortcut}
            open={ctx.sidebarOpen}
            onToggle={ctx.toggleSidebar}
          />
          <span className="heading-divider" aria-hidden="true" />
        </>
      )}
      <h1 className="pillar-bar-title">{ctx.pillar.title}</h1>
      {divider && <span className="heading-divider" aria-hidden="true" />}
    </div>
  );
}

export interface PillarSelectionBarProps {
  count: number;
  /** Custom count text; defaults to `${count} selected`. */
  countLabel?: string;
  /** Optional leading control such as a Select-all checkbox or `<PillarBarLead />`. */
  leading?: ReactNode;
  onClear: () => void;
  children: ReactNode;
  /** Position over the top ~44px of a positioned multi-pane surface. */
  overlay?: boolean;
  testID?: string;
  className?: string;
}

/**
 * Shared ~44px selection-mode bar that replaces the normal Pillar bar in place
 * (either via `PillarLayout`'s `selectionBar` prop or as an `overlay` on a multi-pane surface).
 */
export function PillarSelectionBar({
  count,
  countLabel,
  leading,
  onClear,
  children,
  overlay = false,
  testID,
  className,
}: PillarSelectionBarProps) {
  const content = (
    <>
      {leading}
      <span className="pillar-bar-selection-count" aria-live="polite">
        {countLabel ?? `${count} selected`}
      </span>
      {children}
      <IconButton
        icon={X}
        label="Clear selection"
        className="pillar-bar-selection-clear"
        onClick={onClear}
      />
    </>
  );
  if (overlay) {
    return (
      <PillarBar selecting overlay className={className} data-testid={testID}>
        {content}
      </PillarBar>
    );
  }
  return (
    <div className={'flex min-w-0 flex-1 items-center gap-2' + (className ? ' ' + className : '')} data-testid={testID}>
      {content}
    </div>
  );
}

export interface PillarViewOption<T extends string = string> {
  id: T;
  label: string;
  icon?: LucideIcon;
  shortcut?: string;
}

export function resolvePillarViewSelection<T extends string>(
  next: T,
  current: T | undefined,
  allowReselect = true,
): T | null {
  if (!allowReselect && current !== undefined && next === current) return null;
  return next;
}

/**
 * Compact segmented view switcher for Pillar bars (e.g. Email reading layouts,
 * Calendar Day / Work Week / Week / Month, Drive List / Grid).
 */
export function PillarViewSwitcher<T extends string>({
  label,
  options,
  value,
  onChange,
  allowReselect = true,
  mode = 'text',
  disabled = false,
  className,
}: {
  label: string;
  options: readonly PillarViewOption<T>[];
  value?: T;
  onChange: (next: T) => void;
  /** When true, clicking an already-active option still invokes `onChange` (e.g. exiting an overlay view). */
  allowReselect?: boolean;
  mode?: 'icons' | 'text';
  disabled?: boolean;
  className?: string;
}) {
  const handleSelect = (optionID: T) => {
    const resolved = resolvePillarViewSelection(optionID, value, allowReselect);
    if (resolved !== null) onChange(resolved);
  };

  return (
    <div className={'pillar-view-switcher' + (className ? ' ' + className : '')} role="group" aria-label={label}>
      {options.map((option) => {
        const active = value !== undefined && value === option.id;
        if (mode === 'icons' && option.icon) {
          return (
            <IconButton
              key={option.id}
              icon={option.icon}
              label={option.label}
              shortcut={option.shortcut}
              size={16}
              className="pillar-view-option"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => handleSelect(option.id)}
            />
          );
        }
        const Icon = option.icon;
        return (
          <Tip key={option.id} side="bottom" label={option.label} shortcut={option.shortcut}>
            <button
              type="button"
              className="pillar-view-option"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => handleSelect(option.id)}
            >
              {Icon && <Icon size={16} strokeWidth={1.5} aria-hidden="true" />}
              <span>{option.label}</span>
            </button>
          </Tip>
        );
      })}
    </div>
  );
}
