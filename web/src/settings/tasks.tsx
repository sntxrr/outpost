import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { SettingName, useSavedMarks } from '../components/ui/switch-row';
import { TimeCombobox } from '../components/ui/time-combobox';
import { useDateTimePreferences } from '../lib/date-time';
import { savePreferences } from './save-preferences';
import './settings.css';
import './tasks.css';

type TasksPreferencePatch = Pick<
  components['schemas']['PreferencePatch'],
  | 'tasks_auto_archive'
  | 'tasks_default_timed_reminder'
  | 'tasks_default_date_reminder'
  | 'tasks_date_reminder_time'
>;

type TasksAutoArchive = NonNullable<TasksPreferencePatch['tasks_auto_archive']>;
type TasksDefaultTimedReminder = NonNullable<TasksPreferencePatch['tasks_default_timed_reminder']>;
type TasksDefaultDateReminder = NonNullable<TasksPreferencePatch['tasks_default_date_reminder']>;

const AUTO_ARCHIVE_OPTIONS: readonly { value: TasksAutoArchive; label: string }[] = [
  { value: '1w', label: 'After 1 week' },
  { value: '2w', label: 'After 2 weeks' },
  { value: '1m', label: 'After 1 month' },
  { value: 'never', label: 'Never' },
];

const TIMED_REMINDER_OPTIONS: readonly { value: TasksDefaultTimedReminder; label: string }[] = [
  { value: 'at_time', label: 'At the due time' },
  { value: '5m', label: '5 minutes before' },
  { value: '15m', label: '15 minutes before' },
  { value: '30m', label: '30 minutes before' },
  { value: '60m', label: '60 minutes before' },
  { value: '1d', label: '1 day before' },
  { value: 'none', label: 'No reminder' },
];

const DATE_REMINDER_OPTIONS: readonly { value: TasksDefaultDateReminder; label: string }[] = [
  { value: 'none', label: 'No reminder' },
  { value: 'on_day', label: 'On the day' },
  { value: 'day_before', label: 'The day before' },
];

const CLOCK_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseAutoArchive(value: string): TasksAutoArchive {
  return AUTO_ARCHIVE_OPTIONS.some((option) => option.value === value) ? (value as TasksAutoArchive) : '2w';
}

function parseTimedReminder(value: string): TasksDefaultTimedReminder {
  return TIMED_REMINDER_OPTIONS.some((option) => option.value === value) ? (value as TasksDefaultTimedReminder) : 'at_time';
}

function parseDateReminder(value: string): TasksDefaultDateReminder {
  return DATE_REMINDER_OPTIONS.some((option) => option.value === value) ? (value as TasksDefaultDateReminder) : 'none';
}

export function TasksSettings({ userID }: { userID: string }) {
  const client = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs, isError } = useQuery(options);
  const { timeFormat } = useDateTimePreferences(userID);
  const marks = useSavedMarks();
  // Show each pick immediately while sequential mutations commit with the latest ETag.
  const [draft, setDraft] = useState<TasksPreferencePatch>({});
  const mutationKey = ['settings', 'tasks', userID];
  const change = useMutation({
    mutationKey,
    scope: { id: mutationKey.join(':') },
    mutationFn: async (body: TasksPreferencePatch) => {
      const current = client.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        client,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          body,
          params: { header: { 'If-Match': current.etag } },
        }),
        'Tasks preferences changed in another session. Try again.',
      );
    },
    onSuccess: (_data, body) => {
      for (const key of Object.keys(body)) marks.saved(key);
    },
    onError: () => {
      setDraft({});
    },
    onSettled: () => {
      if (client.isMutating({ mutationKey }) <= 1) setDraft({});
    },
  });

  const autoArchive: TasksAutoArchive = draft.tasks_auto_archive ?? prefs?.tasks_auto_archive ?? '2w';
  const timedReminder: TasksDefaultTimedReminder =
    draft.tasks_default_timed_reminder ?? prefs?.tasks_default_timed_reminder ?? 'at_time';
  const dateReminder: TasksDefaultDateReminder =
    draft.tasks_default_date_reminder ?? prefs?.tasks_default_date_reminder ?? 'none';
  const savedDateReminderTime = draft.tasks_date_reminder_time ?? prefs?.tasks_date_reminder_time ?? '09:00';

  const autoArchiveID = useId();
  const timedReminderID = useId();
  const dateReminderID = useId();
  const dateReminderTimeID = useId();
  const dateReminderTimeHelpID = useId();

  const archiveSectionError = Boolean(change.error && change.variables && 'tasks_auto_archive' in change.variables);
  const remindersSectionError = Boolean(
    change.error
      && change.variables
      && (
        'tasks_default_timed_reminder' in change.variables
        || 'tasks_default_date_reminder' in change.variables
        || 'tasks_date_reminder_time' in change.variables
      ),
  );

  function save(patch: TasksPreferencePatch) {
    setDraft((current) => ({ ...current, ...patch }));
    change.mutate(patch);
  }

  function commitReminderTime(value: string) {
    const hhmm = value.trim().slice(0, 5);
    if (CLOCK_TIME_PATTERN.test(hhmm) && hhmm !== savedDateReminderTime) {
      save({ tasks_date_reminder_time: hhmm });
    }
  }

  return (
    <>
      <section className="settings-group" data-testid="tasks-settings-archive" aria-labelledby="settings-tasks-archive">
        <h2 id="settings-tasks-archive">Auto-archive</h2>
        {isError && <p role="alert">Could not load Tasks preferences.</p>}
        <div id="tasks-auto-archive" className="account-field">
          <SettingName htmlFor={autoArchiveID} saved={marks.count('tasks_auto_archive')}>
            Auto-archive finished tasks
          </SettingName>
          <select
            id={autoArchiveID}
            data-testid="tasks-auto-archive-select"
            value={autoArchive}
            disabled={!prefs}
            onChange={(event) => save({ tasks_auto_archive: parseAutoArchive(event.currentTarget.value) })}
          >
            {AUTO_ARCHIVE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
          <p className="muted settings-help">
            Finished tasks move from Done to Archive after this time. Repeating tasks are never auto-archived.
          </p>
        </div>
        {archiveSectionError && change.error && <p className="inline-error" role="alert">{change.error.message}</p>}
      </section>

      <section className="settings-group" data-testid="tasks-settings-reminders" aria-labelledby="settings-tasks-reminders">
        <h2 id="settings-tasks-reminders">Default reminders</h2>
        <p className="muted settings-help">
          Sets what a new task starts with. Each task can still change its own reminder.
        </p>
        <div className="tasks-settings-fields">
          <div id="tasks-default-timed-reminder" className="account-field">
            <SettingName htmlFor={timedReminderID} saved={marks.count('tasks_default_timed_reminder')}>
              Tasks with a time
            </SettingName>
            <select
              id={timedReminderID}
              data-testid="tasks-default-timed-reminder-select"
              value={timedReminder}
              disabled={!prefs}
              onChange={(event) => save({ tasks_default_timed_reminder: parseTimedReminder(event.currentTarget.value) })}
            >
              {TIMED_REMINDER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </div>
          <div id="tasks-default-date-reminder" className="account-field">
            <SettingName htmlFor={dateReminderID} saved={marks.count('tasks_default_date_reminder')}>
              Tasks with only a date
            </SettingName>
            <select
              id={dateReminderID}
              data-testid="tasks-default-date-reminder-select"
              value={dateReminder}
              disabled={!prefs}
              onChange={(event) => save({ tasks_default_date_reminder: parseDateReminder(event.currentTarget.value) })}
            >
              {DATE_REMINDER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="tasks-settings-fields">
          <div id="tasks-date-reminder-time" className="account-field tasks-settings-time">
            <SettingName htmlFor={dateReminderTimeID} saved={marks.count('tasks_date_reminder_time')}>
              Time of day for date-only reminders
            </SettingName>
            <TimeCombobox
              id={dateReminderTimeID}
              label="Time of day for date-only reminders"
              describedBy={dateReminderTimeHelpID}
              value={savedDateReminderTime}
              timeFormat={timeFormat}
              required
              disabled={!prefs}
              testID="tasks-date-reminder-time-input"
              onChange={commitReminderTime}
            />
            <p id={dateReminderTimeHelpID} className="muted settings-help">
              Used whenever a date-only task has a reminder.
            </p>
          </div>
        </div>
        {remindersSectionError && change.error && <p className="inline-error" role="alert">{change.error.message}</p>}
      </section>

      <p className="muted settings-help tasks-settings-links">
        Manage desktop task reminders and the Tasks badge in <Link to="/settings/notifications">Notifications</Link>.
      </p>
    </>
  );
}
