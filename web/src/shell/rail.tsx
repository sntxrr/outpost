/*
 * The Navigation Rail: the six Pillars down the left edge, below the
 * Workspace Header. On tablet and desktop it is a fixed slim icons-only rail
 * (~56px), each item with a hover/focus tooltip naming the App and its
 * shortcut. On an upright phone the Pillars become the bottom app bar with
 * visible labels; on a sideways phone they become a slim icon-only left strip.
 */
import { Link } from '@tanstack/react-router';
import { Tip } from '../components/ui/icon-button';
import { useIsPhone } from '../lib/phone';
import { MailRailBadge, useMailRailAriaLabel } from '../mail/shell-slots';
import { shortcutBinding, type ShortcutDefinition } from '../shortcuts/registry';
import { TasksRailBadge, useTasksBadgeMode, useTasksRailAriaLabel } from '../tasks/rail-badge';
import { shellNavigationProps } from './chrome';
import { isDraftPillar, usePillarDraftFlags } from './drafts';
import { pillars } from './pillars';
import './rail.css';

export function Rail({ userID, shortcuts }: { userID: string; shortcuts: readonly ShortcutDefinition[] }) {
  const isPhone = useIsPhone();
  const mailAriaLabel = useMailRailAriaLabel('Mail');
  const tasksBadgeMode = useTasksBadgeMode(userID);
  const tasksAriaLabel = useTasksRailAriaLabel(userID, 'Tasks', tasksBadgeMode);
  const draftFlags = usePillarDraftFlags(userID);

  return (
    <div className="rail" data-testid="navigation-rail" {...shellNavigationProps}>
      <nav className="rail-pillars" aria-label="Workspace navigation">
        {pillars.map(({ path: to, title, icon: Icon, action }) => {
          const slug = to.slice(1);
          const hasDraft = isDraftPillar(slug) && draftFlags[slug];
          const baseLabel = to === '/mail' ? mailAriaLabel : to === '/tasks' ? tasksAriaLabel : title;
          const entryLabel = hasDraft ? `${baseLabel}, unsaved draft` : baseLabel;
          return (
            <Tip side="right" key={to} label={entryLabel} shortcut={shortcutBinding(action, shortcuts)} disabled={isPhone}>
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
    </div>
  );
}
