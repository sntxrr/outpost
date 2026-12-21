export type AlarmUnit = 'minutes' | 'hours' | 'days' | 'weeks';

export const ALARM_UNITS: readonly AlarmUnit[] = ['minutes', 'hours', 'days', 'weeks'] as const;

export const ALARM_UNIT_MINUTES: Record<AlarmUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
  weeks: 10080,
};

export const ALARM_UNIT_MAX: Record<AlarmUnit, number> = {
  minutes: 43200,
  hours: 720,
  days: 30,
  weeks: 4,
};

const unitLabels: Record<AlarmUnit, { readonly singular: string; readonly plural: string }> = {
  minutes: { singular: 'minute', plural: 'minutes' },
  hours: { singular: 'hour', plural: 'hours' },
  days: { singular: 'day', plural: 'days' },
  weeks: { singular: 'week', plural: 'weeks' },
};

const unitMaxErrorLabels: Record<AlarmUnit, string> = {
  minutes: '43,200 minutes',
  hours: '720 hours',
  days: '30 days',
  weeks: '4 weeks',
};

export interface AlarmDraft {
  readonly key: number;
  readonly position?: number;
  readonly value: string;
  readonly unit: AlarmUnit;
}

export type SerializedAlarmOffset = {
  readonly minutes_before: number;
  readonly position?: number;
};

export interface AlarmDraftLike {
  readonly key?: number;
  readonly position?: number;
  readonly value: string;
  readonly unit: AlarmUnit;
}

export type AlarmDraftValidationResult =
  | { readonly valid: true; readonly minutesBefore: number }
  | { readonly valid: false; readonly error: string };

/**
 * Picks the cleanest exact display unit for a stored `minutes_before` offset
 * within each unit's cap (e.g. 43,200 -> 30 days, 10,080 -> 1 week,
 * 1,440 -> 1 day, 60 -> 1 hour, 0 -> 0 minutes).
 */
export function minutesToAlarmValue(minutesBefore: number): {
  readonly value: string;
  readonly unit: AlarmUnit;
} {
  if (!Number.isFinite(minutesBefore) || minutesBefore <= 0) {
    return { value: '0', unit: 'minutes' };
  }
  for (const unit of ['weeks', 'days', 'hours'] as const) {
    const step = ALARM_UNIT_MINUTES[unit];
    if (minutesBefore % step === 0) {
      const amount = minutesBefore / step;
      if (amount <= ALARM_UNIT_MAX[unit]) {
        return { value: String(amount), unit };
      }
    }
  }
  return { value: String(minutesBefore), unit: 'minutes' };
}

/** Converts an `AlarmDraft` back to whole minutes before start. */
export function alarmDraftToMinutes(alarm: Pick<AlarmDraft, 'value' | 'unit'>): number {
  return Number(alarm.value) * ALARM_UNIT_MINUTES[alarm.unit];
}

/**
 * Updates a reminder's unit, clamping an already-entered oversized numeric
 * value to the new unit's cap while leaving blank or in-range values intact.
 */
export function changeAlarmUnit(alarm: AlarmDraft, unit: AlarmUnit): AlarmDraft {
  const trimmed = alarm.value.trim();
  if (trimmed === '') {
    return { ...alarm, unit };
  }
  const parsed = Number(trimmed);
  const max = ALARM_UNIT_MAX[unit];
  if (Number.isFinite(parsed) && parsed > max) {
    return { ...alarm, value: String(max), unit };
  }
  return { ...alarm, unit };
}

/** Validates a single reminder draft against integer and per-unit cap rules. */
export function validateAlarmDraft(
  alarm: Pick<AlarmDraft, 'value' | 'unit'>,
): AlarmDraftValidationResult {
  const trimmed = alarm.value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, error: 'Enter a valid reminder amount.' };
  }
  const parsed = Number(trimmed);
  const max = ALARM_UNIT_MAX[alarm.unit];
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { valid: false, error: 'Enter a valid reminder amount.' };
  }
  if (parsed > max) {
    return {
      valid: false,
      error: `Reminder cannot exceed ${unitMaxErrorLabels[alarm.unit]}.`,
    };
  }
  return {
    valid: true,
    minutesBefore: parsed * ALARM_UNIT_MINUTES[alarm.unit],
  };
}

/** Validates a list of reminder drafts, returning the first error message or `null`. */
export function validateAlarmDrafts(alarms: readonly AlarmDraftLike[]): string | null {
  for (const alarm of alarms) {
    const res = validateAlarmDraft(alarm);
    if (!res.valid) {
      return res.error;
    }
  }
  return null;
}

/** Serializes valid reminder drafts into exact API `alarm_offsets` wire payloads (`minutes_before`). */
export function serializeAlarmDrafts(
  alarms: readonly AlarmDraftLike[],
): SerializedAlarmOffset[] {
  const out: SerializedAlarmOffset[] = [];
  for (const alarm of alarms) {
    const res = validateAlarmDraft(alarm);
    if (!res.valid) {
      continue;
    }
    out.push({
      minutes_before: res.minutesBefore,
      ...(typeof alarm.position === 'number' ? { position: alarm.position } : {}),
    });
  }
  return out;
}

export function alarmUnitWord(unit: AlarmUnit, amount: number): string {
  return amount === 1 ? unitLabels[unit].singular : unitLabels[unit].plural;
}

/** Formats a stored `minutes_before` offset for read-only event details. */
export function formatAlarmOffset(minutesBefore: number): string {
  if (!Number.isFinite(minutesBefore) || minutesBefore <= 0) {
    return 'At start';
  }
  const { value, unit } = minutesToAlarmValue(minutesBefore);
  return `${value} ${alarmUnitWord(unit, Number(value))} before start`;
}
