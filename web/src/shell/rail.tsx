/*
 * The Navigation Rail: the six Pillars down the left edge, below the
 * Workspace Header. On tablet and desktop it shows icons only, each with a
 * tooltip naming it and its shortcut, until the User pins it open with the
 * button at its foot; then every Pillar shows its name. The choice holds on
 * every page (see state.ts). On an upright phone the Pillars become the bottom
 * app bar; on a sideways phone they become a slim icon-only left strip and the
 * pin button stays hidden.
 */
import { Link } from '@tanstack/react-router';
import { Pin, PinOff } from 'lucide-react';
import { Tip } from '../components/ui/icon-button';
import { useIsPhone } from '../lib/phone';
import { MailRailBadge, useMailRailAriaLabel } from '../mail/shell-slots';
import { shortcutBinding, type ShortcutDefinition } from '../shortcuts/registry';
import { TasksRailBadge, useTasksBadgeMode, useTasksRailAriaLabel } from '../tasks/rail-badge';
import { shellNavigationProps } from './chrome';
import { isDraftPillar, usePillarDraftFlags } from './drafts';
import { pillars } from './pillars';
import { useShellState } from './state';
import './rail.css';

export function Rail({ userID, shortcuts }: { userID: string; shortcuts: readonly ShortcutDefinition[] }) {
  const pinned = useShellState((s) => s.railPinned);
  const toggleRail = useShellState((s) => s.toggleRail);
  const isPhone = useIsPhone();
  const expanded = pinned && !isPhone;
  const PinIcon = pinned ? PinOff : Pin;
  const pinLabel = pinned ? 'Unpin navigation rail (icons only)' : 'Pin navigation rail open (show labels)';
  const mailAriaLabel = useMailRailAriaLabel('Mail');
  const tasksBadgeMode = useTasksBadgeMode(userID);
  const tasksAriaLabel = useTasksRailAriaLabel(userID, 'Tasks', tasksBadgeMode);
  const draftFlags = usePillarDraftFlags(userID);

  return (
    <div className="rail" data-expanded={expanded} data-testid="navigation-rail" {...shellNavigationProps}>
      <nav className="rail-pillars" aria-label="Workspace navigation">
        {pillars.map(({ path: to, title, icon: Icon, action }) => {
          const slug = to.slice(1);
          const hasDraft = isDraftPillar(slug) && draftFlags[slug];
          const baseLabel = to === '/mail' ? mailAriaLabel : to === '/tasks' ? tasksAriaLabel : title;
          const entryLabel = hasDraft ? `${baseLabel}, unsaved draft` : baseLabel;
          return (
            <Tip side="right" key={to} label={entryLabel} shortcut={shortcutBinding(action, shortcuts)} disabled={expanded || isPhone}>
              <Link to={to} search={to === '/drive' ? {} : undefined} className="rail-entry pillar-link" aria-label={entryLabel}
                activeProps={{ 'aria-current': 'page' }} data-testid={'nav-' + slug}
                data-has-draft={hasDraft ? 'true' : undefined}>
                <span className="rail-icon-wrap">
                  <Icon size={18} aria-hidden="true" />
                  {hasDraft && (
                    <span
                      className="rail-draft-dot"
                      data-testid={`nav-${slug}-draft-dot`}
                      aria-hidden="true"
                    />
                  )}
                </span>
                <span className="rail-label">{title}</span>
                {to === '/mail' && <MailRailBadge />}
                {to === '/tasks' && <TasksRailBadge userID={userID} badgeMode={tasksBadgeMode} />}
              </Link>
            </Tip>
          );
        })}
      </nav>
      {/* The rail's foot: quiet controls that belong to the rail itself. */}
      <div className="rail-foot">
        <Tip side="right" label={pinLabel} shortcut={shortcutBinding('shell.toggleRail', shortcuts)}>
          <button type="button" className="rail-entry rail-toggle"
            aria-label={pinLabel} aria-expanded={pinned} data-testid="rail-toggle" onClick={toggleRail}>
            <PinIcon size={18} aria-hidden="true" /><span className="rail-label">{pinned ? 'Unpin' : 'Pin open'}</span>
          </button>
        </Tip>
      </div>
    </div>
  );
}
