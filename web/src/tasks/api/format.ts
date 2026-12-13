import {
  formatMinutesOfDay,
  formatShortDate,
  type DateTimePrefsInput,
  type TimeFormat,
} from '../../lib/date-time';
import type { Task } from './types';

export function hhmmToMinutes(hhmm: string): number | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return undefined;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return undefined;
  return hh * 60 + mm;
}

export function minutesToHHMM(minutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.floor(minutes)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Normalizes a canonical `HH:MM` or `HH:MM:SS` value to Tasks' `HH:MM` API format, or `''` when invalid/empty. */
export function normalizeTaskClockTime(value: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(value.trim());
  return match ? `${match[1]}:${match[2]}` : '';
}

export function formatTaskTime(hhmm: string, timeFormat?: TimeFormat): string {
  const mins = hhmmToMinutes(hhmm);
  if (mins === undefined) return hhmm;
  return formatMinutesOfDay(mins, timeFormat ? { timeFormat } : undefined);
}

export function isTaskEffectivelyDone(task: Task, today: string): boolean {
  if (!task.completed_at) return false;
  if (task.return_date && task.return_date <= today) return false;
  return true;
}

export function effectiveShowDate(task: Task): string | undefined {
  if (task.completed_at && task.return_date) return task.return_date;
  return task.start_date;
}

export function formatDueDate(isoDate: string, today: string, prefs?: DateTimePrefsInput): string {
  if (isoDate === today) return 'Today';
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(date.getTime())) return isoDate;
  const [ty, tm, td] = today.split('-').map(Number);
  if (ty && tm && td) {
    const todayUTC = Date.UTC(ty, tm - 1, td);
    const diffDays = Math.round((date.getTime() - todayUTC) / 86_400_000);
    if (diffDays === 1) return 'Tomorrow';
    if (diffDays === -1) return 'Yesterday';
  }
  const includeYear = Boolean(ty && y !== ty);
  return formatShortDate(isoDate, prefs, { includeYear }) || isoDate;
}
