import {
  ALARM_UNITS,
  ALARM_UNIT_MAX,
  ALARM_UNIT_MINUTES,
  alarmDraftToMinutes,
  alarmUnitWord,
  changeAlarmUnit,
  formatAlarmOffset,
  minutesToAlarmValue,
  serializeAlarmDrafts,
  validateAlarmDraft,
  validateAlarmDrafts,
  type AlarmDraft,
  type AlarmUnit,
} from './alarm-units';

describe('Calendar reminder unit math, caps, validation, and wire serialization', () => {
  it.each<{
    readonly minutesBefore: number;
    readonly expectedValue: string;
    readonly expectedUnit: AlarmUnit;
  }>([
    { minutesBefore: 43200, expectedValue: '30', expectedUnit: 'days' },
    { minutesBefore: 40320, expectedValue: '4', expectedUnit: 'weeks' },
    { minutesBefore: 20160, expectedValue: '2', expectedUnit: 'weeks' },
    { minutesBefore: 10080, expectedValue: '1', expectedUnit: 'weeks' },
    { minutesBefore: 2880, expectedValue: '2', expectedUnit: 'days' },
    { minutesBefore: 1440, expectedValue: '1', expectedUnit: 'days' },
    { minutesBefore: 1500, expectedValue: '25', expectedUnit: 'hours' },
    { minutesBefore: 120, expectedValue: '2', expectedUnit: 'hours' },
    { minutesBefore: 60, expectedValue: '1', expectedUnit: 'hours' },
    { minutesBefore: 90, expectedValue: '90', expectedUnit: 'minutes' },
    { minutesBefore: 15, expectedValue: '15', expectedUnit: 'minutes' },
    { minutesBefore: 1, expectedValue: '1', expectedUnit: 'minutes' },
    { minutesBefore: 0, expectedValue: '0', expectedUnit: 'minutes' },
    { minutesBefore: -10, expectedValue: '0', expectedUnit: 'minutes' },
    { minutesBefore: Number.NaN, expectedValue: '0', expectedUnit: 'minutes' },
    // Exceeding every larger unit's cap falls back to minutes without silently truncating.
    { minutesBefore: 50400, expectedValue: '50400', expectedUnit: 'minutes' },
  ])(
    'minutesToAlarmValue($minutesBefore) -> $expectedValue $expectedUnit',
    ({ minutesBefore, expectedValue, expectedUnit }) => {
      expect(minutesToAlarmValue(minutesBefore)).toEqual({
        value: expectedValue,
        unit: expectedUnit,
      });
    },
  );

  it('defines exact unit ordering, minute multipliers, and per-unit caps', () => {
    expect(ALARM_UNITS).toEqual(['minutes', 'hours', 'days', 'weeks']);
    expect(ALARM_UNIT_MINUTES).toEqual({
      minutes: 1,
      hours: 60,
      days: 1440,
      weeks: 10080,
    });
    expect(ALARM_UNIT_MAX).toEqual({
      minutes: 43200,
      hours: 720,
      days: 30,
      weeks: 4,
    });
  });

  it.each<{
    readonly value: string;
    readonly unit: AlarmUnit;
    readonly expectedMinutes: number;
  }>([
    { value: '0', unit: 'minutes', expectedMinutes: 0 },
    { value: '15', unit: 'minutes', expectedMinutes: 15 },
    { value: '43200', unit: 'minutes', expectedMinutes: 43200 },
    { value: '1', unit: 'hours', expectedMinutes: 60 },
    { value: '2', unit: 'hours', expectedMinutes: 120 },
    { value: '720', unit: 'hours', expectedMinutes: 43200 },
    { value: '1', unit: 'days', expectedMinutes: 1440 },
    { value: '30', unit: 'days', expectedMinutes: 43200 },
    { value: '1', unit: 'weeks', expectedMinutes: 10080 },
    { value: '4', unit: 'weeks', expectedMinutes: 40320 },
  ])(
    'alarmDraftToMinutes($value $unit) -> $expectedMinutes',
    ({ value, unit, expectedMinutes }) => {
      expect(alarmDraftToMinutes({ value, unit })).toBe(expectedMinutes);
    },
  );

  it.each<{
    readonly from: AlarmDraft;
    readonly nextUnit: AlarmUnit;
    readonly expected: AlarmDraft;
  }>([
    {
      from: { key: 1, value: '15', unit: 'minutes' },
      nextUnit: 'hours',
      expected: { key: 1, value: '15', unit: 'hours' },
    },
    {
      from: { key: 1, value: '15', unit: 'minutes' },
      nextUnit: 'days',
      expected: { key: 1, value: '15', unit: 'days' },
    },
    {
      from: { key: 1, value: '15', unit: 'minutes' },
      nextUnit: 'weeks',
      expected: { key: 1, value: '4', unit: 'weeks' },
    },
    {
      from: { key: 2, position: 1, value: '2', unit: 'days' },
      nextUnit: 'weeks',
      expected: { key: 2, position: 1, value: '2', unit: 'weeks' },
    },
    {
      from: { key: 3, value: '60', unit: 'hours' },
      nextUnit: 'days',
      expected: { key: 3, value: '30', unit: 'days' },
    },
    {
      from: { key: 4, value: '1000', unit: 'minutes' },
      nextUnit: 'hours',
      expected: { key: 4, value: '720', unit: 'hours' },
    },
    {
      from: { key: 5, value: '', unit: 'minutes' },
      nextUnit: 'weeks',
      expected: { key: 5, value: '', unit: 'weeks' },
    },
  ])(
    'changeAlarmUnit clamps oversized values and preserves in-range or blank values ($from.value $from.unit -> $nextUnit)',
    ({ from, nextUnit, expected }) => {
      expect(changeAlarmUnit(from, nextUnit)).toEqual(expected);
    },
  );

  it.each<{
    readonly label: string;
    readonly draft: Pick<AlarmDraft, 'value' | 'unit'>;
    readonly valid: boolean;
    readonly expectedErrorSubstr?: string;
  }>([
    { label: '0 minutes', draft: { value: '0', unit: 'minutes' }, valid: true },
    { label: '43,200 minutes (cap)', draft: { value: '43200', unit: 'minutes' }, valid: true },
    {
      label: '43,201 minutes (over cap)',
      draft: { value: '43201', unit: 'minutes' },
      valid: false,
      expectedErrorSubstr: '43,200 minutes',
    },
    { label: '720 hours (cap)', draft: { value: '720', unit: 'hours' }, valid: true },
    {
      label: '721 hours (over cap)',
      draft: { value: '721', unit: 'hours' },
      valid: false,
      expectedErrorSubstr: '720 hours',
    },
    { label: '30 days (cap)', draft: { value: '30', unit: 'days' }, valid: true },
    {
      label: '31 days (over cap)',
      draft: { value: '31', unit: 'days' },
      valid: false,
      expectedErrorSubstr: '30 days',
    },
    { label: '4 weeks (cap)', draft: { value: '4', unit: 'weeks' }, valid: true },
    {
      label: '5 weeks (over cap)',
      draft: { value: '5', unit: 'weeks' },
      valid: false,
      expectedErrorSubstr: '4 weeks',
    },
    {
      label: 'empty string',
      draft: { value: '', unit: 'minutes' },
      valid: false,
      expectedErrorSubstr: 'valid reminder',
    },
    {
      label: 'negative value',
      draft: { value: '-5', unit: 'minutes' },
      valid: false,
      expectedErrorSubstr: 'valid reminder',
    },
    {
      label: 'fractional value',
      draft: { value: '1.5', unit: 'hours' },
      valid: false,
      expectedErrorSubstr: 'valid reminder',
    },
    {
      label: 'non-numeric text',
      draft: { value: 'abc', unit: 'days' },
      valid: false,
      expectedErrorSubstr: 'valid reminder',
    },
  ])('validateAlarmDraft enforces cap and integer rules for $label', ({ draft, valid, expectedErrorSubstr }) => {
    const res = validateAlarmDraft(draft);
    expect(res.valid).toBe(valid);
    if (!res.valid && expectedErrorSubstr) {
      expect(res.error).toContain(expectedErrorSubstr);
    }
  });

  it('validateAlarmDrafts returns the first error across reminder rows or null when all valid', () => {
    expect(
      validateAlarmDrafts([
        { key: 1, value: '15', unit: 'minutes' },
        { key: 2, value: '4', unit: 'weeks' },
      ]),
    ).toBeNull();
    expect(
      validateAlarmDrafts([
        { key: 1, value: '15', unit: 'minutes' },
        { key: 2, value: '5', unit: 'weeks' },
      ]),
    ).toContain('4 weeks');
  });

  it('serializeAlarmDrafts emits exact minutes_before wire payloads and preserves position while dropping invalid rows', () => {
    expect(
      serializeAlarmDrafts([
        { key: 1, position: 0, value: '30', unit: 'days' },
        { key: 2, position: 1, value: '1', unit: 'weeks' },
        { key: 3, value: '1', unit: 'days' },
        { key: 4, value: '1', unit: 'hours' },
        { key: 5, value: '15', unit: 'minutes' },
        { key: 6, value: '5', unit: 'weeks' }, // over cap -> dropped defensively
        { key: 7, value: '', unit: 'minutes' }, // blank -> dropped defensively
      ]),
    ).toEqual([
      { minutes_before: 43200, position: 0 },
      { minutes_before: 10080, position: 1 },
      { minutes_before: 1440 },
      { minutes_before: 60 },
      { minutes_before: 15 },
    ]);
  });

  it('formats singular/plural unit words and read-only reminder offsets in cleanest unit', () => {
    expect(alarmUnitWord('minutes', 1)).toBe('minute');
    expect(alarmUnitWord('minutes', 15)).toBe('minutes');
    expect(alarmUnitWord('hours', 1)).toBe('hour');
    expect(alarmUnitWord('hours', 2)).toBe('hours');
    expect(alarmUnitWord('days', 1)).toBe('day');
    expect(alarmUnitWord('days', 30)).toBe('days');
    expect(alarmUnitWord('weeks', 1)).toBe('week');
    expect(alarmUnitWord('weeks', 4)).toBe('weeks');

    expect(formatAlarmOffset(0)).toBe('At start');
    expect(formatAlarmOffset(1)).toBe('1 minute before start');
    expect(formatAlarmOffset(15)).toBe('15 minutes before start');
    expect(formatAlarmOffset(60)).toBe('1 hour before start');
    expect(formatAlarmOffset(120)).toBe('2 hours before start');
    expect(formatAlarmOffset(1440)).toBe('1 day before start');
    expect(formatAlarmOffset(43200)).toBe('30 days before start');
    expect(formatAlarmOffset(10080)).toBe('1 week before start');
    expect(formatAlarmOffset(40320)).toBe('4 weeks before start');
  });
});
