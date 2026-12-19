import { Archive, CalendarClock, Columns3, Sun, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { TagBrowser } from '../components/ui/tag-browser';
import type { TaskCounts, TaskTagCount } from './api/types';
import type { TasksSearch, TasksView } from './search-params';
import './sidebar.css';

export function SideLink({
  icon: Icon,
  label,
  count,
  active,
  testID,
  onClick,
}: {
  icon: typeof Sun;
  label: string;
  count?: number;
  active: boolean;
  testID?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="tasks-side-link"
      aria-current={active ? 'page' : undefined}
      data-testid={testID}
      onClick={onClick}
    >
      <Icon size={15} aria-hidden="true" />
      <span>{label}</span>
      {count !== undefined && count > 0 && (
        <span className="tasks-side-count" data-testid={testID ? `${testID}-count` : undefined}>
          {count}
        </span>
      )}
    </button>
  );
}

export function TasksSidebar({
  view,
  counts,
  taskTags,
  taskTagsLoading,
  taskTagsError,
  onRetryTaskTags,
  activeTags,
  defaultTagsOpen = false,
  sidebarTagsSlot,
  onNavigateView,
  onToggleTag,
}: {
  view: TasksView;
  counts?: TaskCounts;
  taskTags?: readonly TaskTagCount[];
  taskTagsLoading?: boolean;
  taskTagsError?: boolean;
  onRetryTaskTags?: () => void;
  activeTags: readonly string[];
  defaultTagsOpen?: boolean;
  sidebarTagsSlot?: ReactNode;
  onNavigateView: (patch: TasksSearch) => void;
  onToggleTag: (path: string) => void;
}) {
  return (
    <nav className="tasks-sidebar" aria-label="Task views" data-testid="tasks-sidebar">
      <SideLink
        icon={Columns3}
        label="Board"
        active={view === 'board' || view === 'list'}
        onClick={() => onNavigateView({ view: 'board' })}
      />
      <SideLink
        icon={Sun}
        label="Today"
        count={counts?.today_count}
        active={view === 'today'}
        testID="tasks-side-today"
        onClick={() => onNavigateView({ view: 'today' })}
      />
      <SideLink
        icon={CalendarClock}
        label="Upcoming"
        count={counts?.upcoming_count}
        active={view === 'upcoming'}
        testID="tasks-side-upcoming"
        onClick={() => onNavigateView({ view: 'upcoming' })}
      />
      <SideLink
        icon={Archive}
        label="Archive"
        active={view === 'archive'}
        testID="tasks-side-archive"
        onClick={() => onNavigateView({ view: 'archive' })}
      />
      <SideLink
        icon={Trash2}
        label="Trash"
        active={view === 'trash'}
        testID="tasks-side-trash"
        onClick={() => onNavigateView({ view: 'trash' })}
      />
      {sidebarTagsSlot ?? (
        <TagBrowser
          className="tasks-tag-browser"
          testID="tasks-tag-browser"
          pillsTestID="tasks-tag-pills"
          pillTestIDPrefix="tasks-side-tag-"
          groupLabel="Filter tasks by tag"
          defaultOpen={defaultTagsOpen}
          tags={taskTags}
          selected={activeTags}
          isLoading={taskTagsLoading}
          isError={taskTagsError}
          onRetry={onRetryTaskTags}
          onToggle={onToggleTag}
        />
      )}
    </nav>
  );
}
