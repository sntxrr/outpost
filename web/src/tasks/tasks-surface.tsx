import { ChevronLeft, Columns3, List, X } from 'lucide-react';
import type { ReactNode } from 'react';
import type { TimeFormat } from '../calendar/dates';
import type { SelectionController } from '../components/selection';
import type { PagedList } from '../components/ui/list-end';
import { PillarBar } from '../shell/pillar-frame';
import type {
  Task,
  TaskActionExtensions,
  TaskCardSlots,
  TaskColumn,
  TaskMenuItemSlot,
  TaskWaitingOn,
} from './api/types';
import { ArchiveView, TrashView } from './archive-trash-views';
import { Board } from './board-view';
import { TasksContextMenu } from './context-menu';
import { ListView, type ListGroup, type ListPrefs } from './list-view';
import type { QuickAddSubmitPayload } from './quick-add';
import type { TasksSearch, TasksView } from './search-params';
import { TodayView, UpcomingView } from './today-upcoming-views';
import './tasks.css';

export function phoneTasksViewTitle(view: TasksView): string {
  switch (view) {
    case 'today':
      return 'Today';
    case 'upcoming':
      return 'Upcoming';
    case 'archive':
      return 'Archive';
    case 'trash':
      return 'Trash';
    case 'board':
    case 'list':
      return 'Tasks';
  }
}

export function TasksToolbar({
  view,
  isPhone,
  activeTags,
  toolbarSlot,
  onRemoveTagFilter,
  onNavigateView,
}: {
  view: TasksView;
  isPhone: boolean;
  activeTags: readonly string[];
  toolbarSlot?: ReactNode;
  onRemoveTagFilter: (tag: string) => void;
  onNavigateView: (patch: TasksSearch) => void;
}) {
  return (
    <div className="tasks-bar">
      {activeTags.length > 0 && (
        <div className="tasks-tag-filter-chips" data-testid="tasks-tag-filter-chips">
          {activeTags.map((tag) => (
            <span key={tag} className="tag-pill task-chip tasks-tag-filter-chip" data-testid={`tasks-tag-chip-${tag}`}>
              <span>#{tag}</span>
              <button
                type="button"
                className="task-chip-remove"
                aria-label={`Remove tag filter #${tag}`}
                data-testid={`tasks-tag-chip-remove-${tag}`}
                onClick={() => onRemoveTagFilter(tag)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}
      {toolbarSlot}
      {!isPhone && (view === 'board' || view === 'list') && (
        <div className="tasks-switch" role="radiogroup" aria-label="Layout">
          <button
            type="button"
            role="radio"
            aria-checked={view === 'board'}
            onClick={() => onNavigateView({ view: 'board' })}
          >
            <Columns3 size={14} aria-hidden="true" /> Board
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={view === 'list'}
            onClick={() => onNavigateView({ view: 'list' })}
          >
            <List size={14} aria-hidden="true" /> List
          </button>
        </div>
      )}
    </div>
  );
}

export function TasksSurface({
  userID,
  surfaceRef,
  view,
  effectiveView,
  isPhone,
  phoneNavOpen = false,
  phoneNavContent,
  phoneNavFooter,
  activeTags = [],
  toolbarSlot,
  onOpenPhoneNav,
  onClosePhoneNav,
  onRemoveTagFilter,
  dialogOpen,
  columns,
  columnsLoading,
  tasks,
  tasksLoading,
  archiveTasks,
  archivePageCount,
  archiveLoading,
  archiveError,
  archivePagination,
  trashTasks,
  trashPageCount,
  trashRetentionDays,
  trashLoading,
  trashError,
  trashPagination,
  today,
  timezone,
  timeFormat,
  activeID,
  selection,
  listGroups,
  listPrefs,
  listDoneOpen,
  addingColumnID,
  quickAddSeed,
  quickAddInputRef,
  pendingToggle,
  pendingShowNow,
  pendingUnarchive,
  pendingRestore,
  pendingPermanentDelete,
  pendingEmptyTrash,
  cardSlots,
  columnMenuExtra,
  menuItems,
  actionExtensions,
  onContextMenuOpenChange,
  onChangeListPrefs,
  onToggleListDoneOpen,
  onOpenTask,
  onToggleAdd,
  onCloseAdd,
  onSubmitAdd,
  onToggleDone,
  onMoveTasks,
  onSetPriority,
  onSetDueDate,
  onMakeTask,
  onDropMoveTask,
  onMakeSubtask,
  onPromoteSubtask,
  onCreateColumn,
  onRenameColumn,
  onReorderColumn,
  onDragReorderColumn,
  onRequestDeleteColumn,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
  onShowTaskNow,
  onRetryArchive,
  onUnarchiveTask,
  onRetryTrash,
  onRestoreTask,
  onPermanentDeleteTask,
  onEmptyTrash,
}: {
  userID: string;
  surfaceRef: React.RefObject<HTMLDivElement | null>;
  view: TasksView;
  effectiveView: TasksView;
  isPhone: boolean;
  phoneNavOpen?: boolean;
  phoneNavContent?: ReactNode;
  phoneNavFooter?: ReactNode;
  activeTags?: readonly string[];
  toolbarSlot?: ReactNode;
  onOpenPhoneNav?: () => void;
  onClosePhoneNav?: () => void;
  onRemoveTagFilter?: (tag: string) => void;
  dialogOpen: boolean;
  columns: readonly TaskColumn[];
  columnsLoading: boolean;
  tasks: readonly Task[];
  tasksLoading: boolean;
  archiveTasks: readonly Task[];
  archivePageCount: number;
  archiveLoading: boolean;
  archiveError: Error | null;
  archivePagination: PagedList;
  trashTasks: readonly Task[];
  trashPageCount: number;
  trashRetentionDays?: number;
  trashLoading: boolean;
  trashError: Error | null;
  trashPagination: PagedList;
  today: string;
  timezone: string;
  timeFormat: TimeFormat;
  activeID: string | null;
  selection: SelectionController<Task>;
  listGroups: readonly ListGroup[];
  listPrefs: ListPrefs;
  listDoneOpen: boolean;
  addingColumnID: string | null;
  quickAddSeed: string;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  pendingToggle: boolean;
  pendingShowNow: boolean;
  pendingUnarchive: boolean;
  pendingRestore: boolean;
  pendingPermanentDelete: boolean;
  pendingEmptyTrash: boolean;
  cardSlots?: TaskCardSlots;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
  menuItems?: readonly TaskMenuItemSlot[];
  actionExtensions?: TaskActionExtensions;
  onContextMenuOpenChange: (open: boolean) => void;
  onChangeListPrefs: (next: ListPrefs) => void;
  onToggleListDoneOpen: () => void;
  onOpenTask: (task: Task) => void;
  onToggleAdd: (columnID: string, trigger?: HTMLElement | null) => void;
  onCloseAdd: () => void;
  onSubmitAdd: (columnID: string, payload: QuickAddSubmitPayload) => Promise<boolean>;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onMoveTasks: (targets: readonly Task[], column: TaskColumn) => void;
  onSetPriority: (targets: readonly Task[], priority: Task['priority']) => void;
  onSetDueDate: (targets: readonly Task[], dueDate: string) => void;
  onMakeTask: (subtask: Task) => void;
  onDropMoveTask: (
    task: Task,
    destColumn: TaskColumn,
    neighbor: { before_id?: string; after_id?: string },
  ) => void;
  onMakeSubtask: (source: Task, targetParent: Task) => void;
  onPromoteSubtask: (
    subtask: Task,
    destColumn?: TaskColumn,
    neighbor?: { before_id?: string; after_id?: string },
  ) => void;
  onCreateColumn: (name: string) => Promise<boolean>;
  onRenameColumn: (column: TaskColumn, name: string) => Promise<boolean>;
  onReorderColumn: (column: TaskColumn, direction: 'left' | 'right') => void;
  onDragReorderColumn: (column: TaskColumn, neighbor: { before_id?: string; after_id?: string }) => void;
  onRequestDeleteColumn: (column: TaskColumn, cardCount: number) => void;
  onDismissDeletedBlocker: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted: (task: Task) => void;
  onDeleteTask: (task: Task) => void;
  onShowTaskNow: (task: Task) => void;
  onRetryArchive: () => void;
  onUnarchiveTask: (task: Task) => void;
  onRetryTrash: () => void;
  onRestoreTask: (task: Task) => void;
  onPermanentDeleteTask: (task: Task) => Promise<void>;
  onEmptyTrash: () => Promise<void>;
}) {
  const surfaceContent =
    columnsLoading && columns.length === 0 ? (
      <p className="tasks-empty" role="status">Loading tasks…</p>
    ) : effectiveView === 'board' || effectiveView === 'list' || effectiveView === 'today' || effectiveView === 'upcoming' ? (
      <TasksContextMenu
        tasks={tasks}
        columns={columns}
        today={today}
        selectedTasks={selection.selectedItems}
        selection={selection}
        disabled={isPhone || dialogOpen}
        onOpen={onOpenTask}
        onToggleDone={onToggleDone}
        onMoveToColumn={onMoveTasks}
        onSetPriority={onSetPriority}
        onSetDueDate={onSetDueDate}
        onMakeTask={onMakeTask}
        onDelete={onDeleteTask}
        menuItems={menuItems}
        extensions={actionExtensions}
        onOpenChange={onContextMenuOpenChange}
      >
        {effectiveView === 'board' ? (
          <Board
            userID={userID}
            columns={columns}
            tasks={tasks}
            today={today}
            timeFormat={timeFormat}
            activeID={activeID}
            selection={selection}
            addingColumnID={addingColumnID}
            quickAddSeed={quickAddSeed}
            quickAddInputRef={quickAddInputRef}
            pendingToggle={pendingToggle}
            onOpen={onOpenTask}
            onToggleAdd={onToggleAdd}
            onCloseAdd={onCloseAdd}
            onSubmitAdd={onSubmitAdd}
            onToggleDone={onToggleDone}
            onDropMoveTask={onDropMoveTask}
            onMakeSubtask={onMakeSubtask}
            onPromoteSubtask={onPromoteSubtask}
            onCreateColumn={onCreateColumn}
            onRenameColumn={onRenameColumn}
            onReorderColumn={onReorderColumn}
            onDragReorderColumn={onDragReorderColumn}
            onRequestDeleteColumn={onRequestDeleteColumn}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
            cardSlots={cardSlots}
            columnMenuExtra={columnMenuExtra}
          />
        ) : effectiveView === 'list' ? (
          <ListView
            columns={columns}
            groups={listGroups}
            prefs={listPrefs}
            onChangePrefs={onChangeListPrefs}
            today={today}
            timeFormat={timeFormat}
            isPhone={isPhone}
            doneOpen={listDoneOpen}
            onToggleDoneOpen={onToggleListDoneOpen}
            activeID={activeID}
            selection={selection}
            pendingToggle={pendingToggle}
            onOpen={onOpenTask}
            onToggleDone={onToggleDone}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
            onDropMove={onDropMoveTask}
          />
        ) : effectiveView === 'today' ? (
          <TodayView
            tasks={tasks}
            today={today}
            timeFormat={timeFormat}
            isPhone={isPhone}
            loading={tasksLoading}
            activeID={activeID}
            selection={selection}
            pendingToggle={pendingToggle}
            onOpen={onOpenTask}
            onToggleDone={onToggleDone}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
          />
        ) : (
          <UpcomingView
            tasks={tasks}
            today={today}
            timeFormat={timeFormat}
            isPhone={isPhone}
            loading={tasksLoading}
            activeID={activeID}
            selection={selection}
            pendingToggle={pendingToggle}
            pendingShowNow={pendingShowNow}
            onOpen={onOpenTask}
            onToggleDone={onToggleDone}
            onShowNow={onShowTaskNow}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
          />
        )}
      </TasksContextMenu>
    ) : effectiveView === 'archive' ? (
      <ArchiveView
        tasks={archiveTasks}
        pageCount={archivePageCount}
        today={today}
        timezone={timezone}
        loading={archiveLoading}
        error={archiveError}
        pagination={archivePagination}
        pendingUnarchive={pendingUnarchive}
        onRetry={onRetryArchive}
        onOpen={onOpenTask}
        onUnarchive={onUnarchiveTask}
      />
    ) : (
      <TrashView
        tasks={trashTasks}
        pageCount={trashPageCount}
        retentionDays={trashRetentionDays}
        today={today}
        timezone={timezone}
        loading={trashLoading}
        error={trashError}
        pagination={trashPagination}
        pendingRestore={pendingRestore}
        pendingPermanentDelete={pendingPermanentDelete}
        pendingEmptyTrash={pendingEmptyTrash}
        onRetry={onRetryTrash}
        onRestore={onRestoreTask}
        onPermanentDelete={onPermanentDeleteTask}
        onEmptyTrash={onEmptyTrash}
      />
    );

  return (
    <div
      ref={surfaceRef}
      className="work-surface tasks-surface"
      data-testid="tasks-surface"
      data-phone-screen={isPhone ? (phoneNavOpen ? 'nav' : 'list') : undefined}
    >
      {isPhone && (
        phoneNavOpen ? (
          <PillarBar className="tasks-phone-bar tasks-phone-nav-bar" data-testid="tasks-phone-bar">
            <h2 className="tasks-phone-title">Views</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="Close task views"
              data-testid="tasks-phone-nav-close"
              onClick={onClosePhoneNav}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </PillarBar>
        ) : (
          <PillarBar className="tasks-phone-bar" data-testid="tasks-phone-bar">
            <button
              type="button"
              className="tasks-phone-nav-button"
              aria-label="Task views"
              data-testid="tasks-phone-nav-button"
              onClick={onOpenPhoneNav}
            >
              <ChevronLeft size={18} strokeWidth={1.75} aria-hidden="true" />
              <span>Views</span>
            </button>
            <h2 className="tasks-phone-title" data-testid="tasks-phone-title">
              {phoneTasksViewTitle(view)}
            </h2>
            {(activeTags.length > 0 || toolbarSlot) && (
              <div className="tasks-phone-bar-trailing">
                {activeTags.length > 0 && (
                  <div className="tasks-tag-filter-chips" data-testid="tasks-tag-filter-chips">
                    {activeTags.map((tag) => (
                      <span key={tag} className="tag-pill task-chip tasks-tag-filter-chip" data-testid={`tasks-tag-chip-${tag}`}>
                        <span>#{tag}</span>
                        {onRemoveTagFilter && (
                          <button
                            type="button"
                            className="task-chip-remove"
                            aria-label={`Remove tag filter #${tag}`}
                            data-testid={`tasks-tag-chip-remove-${tag}`}
                            onClick={() => onRemoveTagFilter(tag)}
                          >
                            <X size={11} aria-hidden="true" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                )}
                {toolbarSlot}
              </div>
            )}
          </PillarBar>
        )
      )}
      {isPhone ? (
        <>
          {phoneNavOpen && (
            <div className="tasks-phone-nav-screen" data-testid="tasks-phone-nav">
              {phoneNavContent}
              {phoneNavFooter && <div className="tasks-phone-nav-footer">{phoneNavFooter}</div>}
            </div>
          )}
          <div className="tasks-surface-content" hidden={phoneNavOpen}>
            {surfaceContent}
          </div>
        </>
      ) : (
        surfaceContent
      )}
    </div>
  );
}
