import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, X } from 'lucide-react';
import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { preferencesQuery } from '../../api/queries';
import { TimeCombobox } from '../../components/ui/time-combobox';
import { showToast } from '../../components/ui/toast';
import { PHONE_OVERLAY_CLASSES } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';
import { normalizeTaskClockTime } from '../api/format';
import { toTaskLinkInputs } from '../api/links';
import { useCreateTask } from '../api/mutations';
import { useTasksCalendarPrefs } from '../api/queries';
import type { Task, TaskColumn, TaskLink, TaskReminder, TaskReminderInput } from '../api/types';
import { linkKey, TaskLinksSection } from '../link-picker';
import { TaskTagEditor } from '../tag-picker';
import {
  Field,
  selectValueToReminderInput,
  TaskDatePickerField,
  TaskReminderField,
  type TaskReminderDefaults,
} from './fields';
import { shouldDropNewTaskDraft } from './helpers';
import { DialogMarkdownEditor } from './lazy-markdown-editor';
import './dialog.css';

export function NewTaskDialogBody({
  userID,
  columnID,
  columns,
  today,
  dialogEl,
  flushRef,
  onCreated,
  onClose,
}: {
  userID: string;
  columnID: string;
  columns: readonly TaskColumn[];
  today: string;
  dialogEl: HTMLDialogElement | null;
  flushRef: MutableRefObject<() => void>;
  onCreated: (ref: string) => void;
  onClose: () => void;
}) {
  const isPhone = useIsPhone();
  const { weekStart, timeFormat } = useTasksCalendarPrefs(userID);
  const dueTimeID = useId();
  const dueTimeLabelID = useId();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const reminderDefaults: TaskReminderDefaults = {
    timed: prefs?.tasks_default_timed_reminder ?? 'at_time',
    date: prefs?.tasks_default_date_reminder ?? 'none',
    dateTime: prefs?.tasks_date_reminder_time || '09:00',
  };
  const createTask = useCreateTask(userID);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [selectedColID, setSelectedColID] = useState(columnID);
  const [priority, setPriority] = useState<Task['priority']>('none');
  const [dueDate, setDueDate] = useState('');
  const [dueTime, setDueTime] = useState('');
  const [reminderOverride, setReminderOverride] = useState<TaskReminderInput | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [links, setLinks] = useState<TaskLink[]>([]);
  const committedRef = useRef(false);
  const closedRef = useRef(false);
  const stateRef = useRef({ title, description, selectedColID, priority, dueDate, dueTime, reminderOverride, tags, links });
  stateRef.current = { title, description, selectedColID, priority, dueDate, dueTime, reminderOverride, tags, links };

  const effectiveDraftReminder = useMemo<TaskReminder | undefined>(() => {
    if (!dueDate) return undefined;
    if (reminderOverride) {
      return reminderOverride.kind === 'none' ? undefined : reminderOverride;
    }
    const defInput = selectValueToReminderInput(
      dueTime ? reminderDefaults.timed : reminderDefaults.date,
    );
    return defInput.kind === 'none' ? undefined : defInput;
  }, [dueDate, dueTime, reminderDefaults.date, reminderDefaults.timed, reminderOverride]);

  const commitDraft = useCallback(
    async (navigateAfter: boolean): Promise<boolean> => {
      if (committedRef.current) return true;
      const {
        title: t,
        description: d,
        selectedColID: colID,
        priority: prio,
        dueDate: due,
        dueTime: time,
        reminderOverride: remOverride,
        tags: draftTags,
        links: draftLinks,
      } = stateRef.current;
      if (shouldDropNewTaskDraft(t, d)) return false;
      const finalTitle = t.trim() || d.trim().split('\n')[0]?.slice(0, 120) || '';
      if (!finalTitle) return false;
      committedRef.current = true;
      try {
        const created = await createTask.mutateAsync({
          title: finalTitle,
          description: d || undefined,
          column_id: colID,
          priority: prio,
          due_date: due || undefined,
          due_time: due && time ? time : undefined,
          reminder: due && remOverride ? remOverride : undefined,
          tags: draftTags.length > 0 ? draftTags : undefined,
          links: draftLinks.length > 0 ? toTaskLinkInputs(draftLinks) : undefined,
        });
        if (navigateAfter && !closedRef.current) onCreated(created.ref);
        return true;
      } catch (err) {
        committedRef.current = false;
        showToast({
          message: 'Could not create task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createTask, onCreated],
  );

  useEffect(() => {
    closedRef.current = false;
    flushRef.current = () => {
      closedRef.current = true;
      void commitDraft(false);
    };
    return () => {
      closedRef.current = true;
    };
  }, [commitDraft, flushRef]);

  const column = columns.find((c) => c.id === selectedColID);
  const canSave = !shouldDropNewTaskDraft(title, description) && !createTask.isPending;

  return (
    <div className="task-dialog-body">
      {isPhone ? (
        <header className={`task-dialog-header ${PHONE_OVERLAY_CLASSES.pageBar}`}>
          <button
            type="button"
            className="icon-button phone-page-back"
            aria-label="Back"
            data-testid="task-dialog-close"
            onClick={() => {
              closedRef.current = true;
              void commitDraft(false);
              onClose();
            }}
          >
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
          <h2 className="task-dialog-phone-title">New task</h2>
          <button
            type="button"
            className="primary-button task-dialog-phone-primary"
            data-testid="task-dialog-save"
            disabled={!canSave}
            onClick={() => {
              void (async () => {
                closedRef.current = true;
                const saved = await commitDraft(false);
                if (saved) onClose();
                else closedRef.current = false;
              })();
            }}
          >
            Save
          </button>
        </header>
      ) : (
        <header className="task-dialog-header">
          <nav className="task-dialog-crumbs" aria-label="Breadcrumb">
            <span className="task-dialog-column">{column?.name ?? 'Inbox'}</span>
            <ChevronRight size={12} aria-hidden="true" />
            <span>New task</span>
          </nav>
          <div className="task-dialog-nav">
            <button
              type="button"
              className="icon-button"
              aria-label="Close"
              data-testid="task-dialog-close"
              onClick={() => {
                closedRef.current = true;
                void commitDraft(false);
                onClose();
              }}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>
      )}
      <div className="task-dialog-columns">
        <div className="task-dialog-main">
          <div className="task-dialog-title-row">
            <input
              type="text"
              autoFocus
              className="task-dialog-title"
              data-testid="task-dialog-title"
              aria-label="Title"
              placeholder="Task title…"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && title.trim()) {
                  event.preventDefault();
                  void commitDraft(true);
                }
              }}
            />
          </div>
          <div className="task-dialog-description">
            <Suspense fallback={<div className="task-dialog-description-loading" aria-busy="true" />}>
              <DialogMarkdownEditor
                standalone
                surface="task"
                showFormatBar
                docKey={`draft-${columnID}`}
                userID={userID}
                initialContent=""
                placeholder="Add a description (Markdown)…"
                ariaLabel="Description"
                enableTaskLinks
                testID="task-dialog-description"
                onChange={setDescription}
              />
            </Suspense>
          </div>
          <section className="task-dialog-section" data-testid="task-dialog-links-slot">
            <h3>Links</h3>
            <TaskLinksSection
              userID={userID}
              links={links}
              onAddLink={(candidate) => {
                setLinks((prev) => {
                  const key = linkKey(candidate.kind, candidate.targetID);
                  if (prev.some((l) => linkKey(l.kind, l.target_id) === key)) return prev;
                  return [
                    ...prev,
                    {
                      kind: candidate.kind,
                      target_id: candidate.targetID,
                      title: candidate.title,
                      status: 'live',
                      ...(candidate.taskRef ? { task_ref: candidate.taskRef } : {}),
                    },
                  ];
                });
              }}
              onRemoveLink={(target) => {
                setLinks((prev) =>
                  prev.filter((l) => !(l.kind === target.kind && l.target_id === target.target_id)),
                );
              }}
            />
          </section>
        </div>
        <aside className="task-dialog-fields">
          <Field label="Stage">
            <select aria-label="Stage" value={selectedColID} onChange={(e) => setSelectedColID(e.target.value)}>
              {columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <TaskDatePickerField
            label="Due date"
            value={dueDate}
            today={today}
            weekStart={weekStart}
            placeholder="No due date"
            testID="task-dialog-due-date"
            clearTestID="task-dialog-due-date-clear"
            onChange={(nextDate) => {
              if (!nextDate) {
                stateRef.current.dueDate = '';
                stateRef.current.dueTime = '';
                stateRef.current.reminderOverride = null;
                setDueDate('');
                setDueTime('');
                setReminderOverride(null);
              } else {
                if (!dueDate) {
                  stateRef.current.reminderOverride = null;
                  setReminderOverride(null);
                }
                stateRef.current.dueDate = nextDate;
                setDueDate(nextDate);
              }
            }}
          />
          <div className="task-field">
            <label id={dueTimeLabelID} className="task-field-label" htmlFor={dueTimeID}>
              Due time
            </label>
            <TimeCombobox
              key={`due-time-${Boolean(dueDate)}`}
              id={dueTimeID}
              label="Due time"
              labelledBy={dueTimeLabelID}
              value={dueTime}
              timeFormat={timeFormat}
              disabled={!dueDate}
              allowClear
              clearTestID="task-dialog-due-time-clear"
              testID="task-dialog-due-time"
              size="compact"
              align="end"
              placeholder={!dueDate ? 'Set a due date first' : timeFormat === '24h' ? 'Add time (e.g. 17:00)' : 'Add time (e.g. 5pm)'}
              portalContainer={dialogEl}
              onChange={(nextTime) => {
                const hhmm = normalizeTaskClockTime(nextTime);
                if (Boolean(dueTime) !== Boolean(hhmm)) {
                  stateRef.current.reminderOverride = null;
                  setReminderOverride(null);
                }
                stateRef.current.dueTime = hhmm;
                setDueTime(hhmm);
              }}
            />
          </div>
          <TaskReminderField
            hasDueDate={Boolean(dueDate)}
            hasDueTime={Boolean(dueDate && dueTime)}
            reminder={effectiveDraftReminder}
            defaults={reminderDefaults}
            timeFormat={timeFormat}
            onChange={setReminderOverride}
          />
          <Field label="Priority">
            <select aria-label="Priority" value={priority} onChange={(e) => setPriority(e.target.value as Task['priority'])}>
              <option value="none">None</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </Field>
          <Field label="Tags">
            <TaskTagEditor userID={userID} tags={tags} onChange={setTags} />
          </Field>
        </aside>
      </div>
      <footer className="task-dialog-footer">
        <span>Draft · closes without saving if empty</span>
      </footer>
    </div>
  );
}
