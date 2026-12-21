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

const unitLabels: Record<AlarmUnit, { singular: string; plural: string }> = {
  minutes: { singular: 'minute', plural: 'minutes' },
  hours: { singular: 'hour', plural: 'hours' },
  days: { singular: 'day', plural: 'days' },
  weeks: { singular: 'week', plural: 'weeks' },
};

export type AlarmDraft = {
  key: number;
  position?: number;
  value: string;
  unit: AlarmUnit;
};

/**
 * Picks the cleanest exact display unit for a stored minutes_before offset
 * within each unit's cap (e.g. 43,200 -> 30 days, 10,080 -> 1 week,
 * 1,440 -> 1 day, 60 -> 1 hour, 0 -> 0 minutes).
 */
export function minutesToAlarmValue(minutesBefore: number): { value: string; unit: AlarmUnit } {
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

/** Converts an AlarmDraft back to whole minutes before start. */
export function alarmDraftToMinutes(alarm: Pick<AlarmDraft, 'value' | 'unit'>): number {
  return Number(alarm.value) * ALARM_UNIT_MINUTES[alarm.unit];
}

/**
 * Updates a reminder's unit, clamping an already-entered oversized numeric
 * value to the new unit's cap while leaving blank or in-range values intact.
 */
export function changeAlarmUnit(alarm: AlarmDraft, unit: AlarmUnit): AlarmDraft {
  const trimmed = alarm.value.trim();
  if (trimmed === '') return { ...alarm, unit };
  const parsed = Number(trimmed);
  const max = ALARM_UNIT_MAX[unit];
  if (Number.isFinite(parsed) && parsed > max) {
    return { ...alarm, value: String(max), unit };
  }
  return { ...alarm, unit };
}

export function alarmUnitWord(unit: AlarmUnit, amount: number): string {
  return amount === 1 ? unitLabels[unit].singular : unitLabels[unit].plural;
}

/** Formats a stored minutes_before offset for read-only event details. */
export function formatAlarmOffset(minutesBefore: number): string {
  if (minutesBefore <= 0) return 'At start';
  const { value, unit } = minutesToAlarmValue(minutesBefore);
  return `${value} ${alarmUnitWord(unit, Number(value))} before start`;
}
