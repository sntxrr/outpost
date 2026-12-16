import {
  customZonedDateTime,
  formatScheduledTime,
  wallClockParts,
  zonedInstant,
} from './time-presets';

export type FollowUpPresetID = '2d' | '3d' | '1w';

export interface FollowUpPreset {
  id: FollowUpPresetID;
  label: string;
  remindAt: Date;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_CUSTOM_HOUR = 9;

/**
 * Retroactive and reschedule Follow-up Reminder presets matching backend
 * relative offsets (`2d`, `3d`, `1w`).
 */
export function followUpPresets(now: Date): FollowUpPreset[] {
  const base = now.getTime();
  return [
    { id: '2d', label: '2 days', remindAt: new Date(base + 2 * DAY_MS) },
    { id: '3d', label: '3 days', remindAt: new Date(base + 3 * DAY_MS) },
    { id: '1w', label: '1 week', remindAt: new Date(base + 7 * DAY_MS) },
  ];
}

/**
 * Default wall-clock date and time for "Pick date & time…" in the User's
 * timezone: preserves a still-future existing `remind_at` when rescheduling,
 * otherwise defaults to tomorrow at 9:00 AM in `zone`.
 */
export function defaultFollowUpCustomParts(
  now: Date,
  zone: string,
  currentRemindAt?: string | Date | null,
): { date: string; time: string } {
  if (currentRemindAt) {
    const parsed = currentRemindAt instanceof Date ? currentRemindAt : new Date(currentRemindAt);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > now.getTime()) {
      return wallClockParts(parsed, zone);
    }
  }
  const today = wallClockParts(now, zone).date;
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const tomorrowUTC = new Date(Date.UTC(y, m - 1, d) + DAY_MS);
  const target = zonedInstant(
    tomorrowUTC.getUTCFullYear(),
    tomorrowUTC.getUTCMonth() + 1,
    tomorrowUTC.getUTCDate(),
    DEFAULT_CUSTOM_HOUR,
    0,
    zone,
  );
  return wallClockParts(target, zone);
}

export { customZonedDateTime as customFollowUpDateTime, formatScheduledTime as formatFollowUpTime, wallClockParts };
