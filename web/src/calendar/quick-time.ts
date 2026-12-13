import { DAY_MINUTES } from '../lib/clock-time';

export {
  DAY_MINUTES,
  MAX_CLOCK_MINUTES,
  buildClockTimeOptions,
  clockTimeToMinutes,
  clockTimeToSeconds,
  durationLabel,
  endSuggestions,
  findNearestOptionIndex,
  formatClockTimeValue,
  formatNextDayMidnight,
  hasNonZeroSeconds,
  minutesToClockTime,
  nextWholeHourRange,
  normalizeClockTimeValue,
  parseClockTime,
  parseClockTimeParts,
  parseClockTimeValue,
  partsToClockTimeValue,
  startSuggestions,
  wallTime,
  type BuildClockTimeOptionsParams,
  type ClockTimeParts,
  type ClockTimeSuggestion,
  type ParseClockTimeOptions,
} from '../lib/clock-time';

export type QuickTimingValidationError = {
  field: 'start' | 'end';
  message: string;
};

/**
 * Applies a QuickCreate Start time change using the caller's preserved desired
 * duration so midnight clamping does not permanently shrink the event's length.
 * Rejects `start < 0` or `start >= 1440` (`24:00`) by returning `undefined`.
 */
export function applyQuickStartChange(
  start: number,
  desiredDuration: number,
): { start: number; end: number } | undefined {
  if (!Number.isFinite(start) || start < 0 || start >= DAY_MINUTES) return undefined;
  const duration = Number.isFinite(desiredDuration) && desiredDuration > 0 ? Math.trunc(desiredDuration) : 60;
  return {
    start: Math.trunc(start),
    end: Math.min(DAY_MINUTES, Math.trunc(start) + duration),
  };
}

/**
 * Maps a typed/picked QuickCreate End time in minutes. Midnight (`0`) after a
 * positive Start is interpreted as next-day midnight (`1440`); any other value
 * (including `end <= start`) is preserved so client-side validation flags it.
 */
export function resolveQuickEndChange(end: number, start: number): number {
  if (end === 0 && start > 0) return DAY_MINUTES;
  return end;
}

/** Validates QuickCreate Start/End ordering client-side before submission. */
export function validateQuickTiming(timing: {
  start: number;
  end: number;
  allDay: boolean;
}): QuickTimingValidationError | undefined {
  if (timing.allDay) return undefined;
  if (!Number.isFinite(timing.start) || timing.start < 0 || timing.start >= DAY_MINUTES) {
    return { field: 'start', message: 'Start time must be before midnight.' };
  }
  if (!Number.isFinite(timing.end) || timing.end <= timing.start || timing.end > DAY_MINUTES) {
    return { field: 'end', message: 'End time must be after start time.' };
  }
  return undefined;
}
