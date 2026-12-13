/*
 * Contextual `?` shortcut card: a compact, non-modal floating panel showing
 * Global/Navigation shortcuts alongside only the currently active Pillar's
 * shortcuts, plus a link to User Settings → Keyboard shortcuts.
 *
 * Intentionally avoids `.dialog[data-open]` and `<dialog open>` so live
 * shortcuts keep working while the card is open. Safe shortcuts fire directly
 * and close the card; destructive single-key actions (`#`, `e`, `Delete`) are
 * blocked by `useShortcutCardGuard`.
 */
import { Link } from '@tanstack/react-router';
import { ArrowUpRight, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef } from 'react';
import { KeyChips } from '../components/ui/key-chips';
import {
  contextualShortcutGroups,
  pillarScopeForPath,
  type PillarShortcutScope,
  type ShortcutDefinition,
} from '../shortcuts/registry';
import { dispatchFixedKeys } from '../shortcuts/fixed-keys';
import { isEditingTarget, useShortcutCardGuard } from '../shortcuts/use-shortcuts';
import { shellNavigationProps } from './chrome';
import { useShellState } from './state';
import './shortcut-card.css';

interface FixedShortcut {
  label: string;
  binding?: string;
  keys?: readonly string[];
}

// Keys handled directly by focused list rows rather than the global registry.
const fixedShortcuts: Partial<Record<PillarShortcutScope, readonly FixedShortcut[]>> = {
  Drive: [
    { label: 'Move between files', keys: ['↑', '↓', '←', '→'] },
    { label: 'Extend the selection', keys: ['Shift', '↑', '↓'] },
    { label: 'Open the focused item', binding: 'enter' },
    { label: 'Preview the focused file', binding: 'space' },
    { label: 'Select all', binding: 'mod+a' },
    { label: 'Rename', binding: 'f2' },
  ],
  Notes: [
    { label: 'Move between notes', keys: ['↑', '↓'] },
  ],
  Contacts: [
    { label: 'Open the focused contact', binding: 'enter' },
  ],
};

function FixedKeyChips({ entry }: { entry: FixedShortcut }) {
  if (entry.binding) return <KeyChips binding={entry.binding} />;
  if (!entry.keys?.length) return null;
  return (
    <span className="key-chips" data-testid="key-chips">
      <span className="key-chips-stroke">
        {entry.keys.map((key, index) => <kbd key={index}>{key}</kbd>)}
      </span>
    </span>
  );
}

export function ShortcutCard({
  shortcuts,
  path,
  close,
}: {
  shortcuts: readonly ShortcutDefinition[];
  path: string;
  close: () => void;
}) {
  const titleID = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const restoreFocusRef = useRef(true);
  const initialPath = useRef(path);
  const activePillar = pillarScopeForPath(path);
  const groups = useMemo(() => contextualShortcutGroups(shortcuts, activePillar), [shortcuts, activePillar]);
  const pillarGroup = groups.find((group) => group.key === 'pillar');
  const sharedGroups = groups.filter((group) => group.key !== 'pillar');

  const closeWithoutRestore = useCallback(() => {
    restoreFocusRef.current = false;
    close();
  }, [close]);

  // Focus the card container on open and return focus when explicitly dismissed.
  useEffect(() => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    openerRef.current = active?.closest('[role="menu"]')
      ? document.querySelector<HTMLElement>('[data-testid="profile-menu"]')
      : active;
    cardRef.current?.focus({ preventScroll: true });
    return () => {
      if (!restoreFocusRef.current) return;
      const opener = openerRef.current;
      if (opener && opener !== document.body && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  // Close if the route changes (for example via browser Back/Forward).
  useEffect(() => {
    if (path !== initialPath.current) closeWithoutRestore();
  }, [path, closeWithoutRestore]);

  // Keep shortcuts live: block destructive single-key actions and close immediately after any safe shortcut runs.
  useShortcutCardGuard(true, useCallback((action) => {
    if (action === 'shell.cheatSheet') return;
    closeWithoutRestore();
  }, [closeWithoutRestore]));

  // Dismiss on Escape without triggering Pillar Escape handlers underneath.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('.dialog[data-open], dialog[open], [role="menu"], [data-pillar-switcher]')) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [close]);

  // Forward a Pillar list's own fixed keys (Ctrl/⌘+A, arrows, Space, Enter, F2, x)
  // while the card holds focus, after Escape, destructive guards, and global shortcuts.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return;
      if (isEditingTarget(event.composedPath()[0])) return;
      if (document.querySelector('.dialog[data-open], dialog[open]:not([data-draft-editor]), [role="menu"], [data-pillar-switcher]')) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const onCardControl = Boolean(
        target && target !== cardRef.current && cardRef.current?.contains(target) && target.closest('a[href], button'),
      );
      if (onCardControl && (event.key === 'Enter' || event.key === ' ')) return;
      const opener = openerRef.current && openerRef.current.isConnected ? openerRef.current : null;
      const result = dispatchFixedKeys(activePillar, event, { opener });
      if (result === 'restore-focus') {
        close();
      } else if (result === 'keep-focus') {
        closeWithoutRestore();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePillar, close, closeWithoutRestore]);

  // Light-dismiss on pointerdown outside the card while keeping the page interactive.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (cardRef.current?.contains(target)) return;
      closeWithoutRestore();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [closeWithoutRestore]);

  return (
    <div
      ref={cardRef}
      id="shortcut-guide"
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleID}
      tabIndex={-1}
      className="shortcut-card"
      data-testid="shortcut-guide"
      data-has-pillar={Boolean(pillarGroup)}
      {...shellNavigationProps}
    >
      <header className="shortcut-card-head">
        <h2 id={titleID}>Keyboard shortcuts</h2>
        <button
          type="button"
          className="shortcut-card-close"
          aria-label="Close keyboard shortcuts"
          onClick={close}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </header>

      <div className="shortcut-card-body">
        {pillarGroup && (
          <section className="shortcut-card-section" data-testid="shortcut-section-pillar">
            <h3>{pillarGroup.title}</h3>
            <dl>
              {pillarGroup.entries.map((entry) => (
                <div className="shortcut-card-row" key={entry.id}>
                  <dt>{entry.label}</dt>
                  <dd><KeyChips binding={entry.binding} /></dd>
                </div>
              ))}
              {pillarGroup.pillar && fixedShortcuts[pillarGroup.pillar]?.map((entry) => (
                <div className="shortcut-card-row" key={entry.label}>
                  <dt>{entry.label}</dt>
                  <dd><FixedKeyChips entry={entry} /></dd>
                </div>
              ))}
            </dl>
          </section>
        )}

        <div className="shortcut-card-shared">
          {sharedGroups.map((group) => (
            <section className="shortcut-card-section" key={group.key} data-testid={'shortcut-section-' + group.key}>
              <h3>{group.title}</h3>
              <dl>
                {group.entries.map((entry) => (
                  <div className="shortcut-card-row" key={entry.id}>
                    <dt>{entry.label}</dt>
                    <dd><KeyChips binding={entry.binding} /></dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>

      <footer className="shortcut-card-foot">
        <span className="shortcut-card-hint">Press a shortcut to run it</span>
        <Link
          to="/settings/shortcuts"
          className="shortcut-card-settings"
          data-testid="shortcut-card-settings-link"
          onClick={closeWithoutRestore}
        >
          All shortcuts in User Settings
          <ArrowUpRight size={14} aria-hidden="true" />
        </Link>
      </footer>
    </div>
  );
}
