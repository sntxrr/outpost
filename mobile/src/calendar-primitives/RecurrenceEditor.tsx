import { ChevronDown, ChevronUp, Minus, Plus, Repeat } from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import {
  formatRecurrenceSummary,
  normalizeRecurrenceRule,
  validateRecurrenceRule,
  weekdayCodeForDate,
} from './recurrence';
import type {
  CalendarDateFormat,
  CalendarWeekStart,
  RecurrenceFrequency,
  RecurrenceMonthlyBy,
  RecurrenceRule,
  RecurrenceWeekday,
} from './types';
import {
  formatWallDate,
  getOrderedWeekdays,
  isValidCivilDate,
} from './wall-clock';

export interface RecurrenceEditorProps {
  /** Initial or current recurrence rule matching Outpost's `/api/v1` contract. */
  readonly value?: RecurrenceRule | null;
  /** Event start (`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM[:SS]`) for defaults & validation. */
  readonly start: string;
  /** Called with the canonical Outpost `/api/v1` rule whenever the schedule changes. */
  readonly onChange: (rule: RecurrenceRule | undefined) => void;
  /** First day of the week preference (`calendar_week_start`). Defaults to `'sunday'`. */
  readonly weekStart?: CalendarWeekStart;
  /** Date format preference (`date_format`). Defaults to `'auto'`. */
  readonly dateFormat?: CalendarDateFormat;
  /** Optional BCP-47 locale override (for deterministic formatting). */
  readonly locale?: string;
  /** Optional summary of an imported non-editor RRULE preserved until replaced. */
  readonly advancedSummary?: string;
  /** Whether the editor can be collapsed into a single summary row. Defaults to `false`. */
  readonly collapsible?: boolean;
  /** Initial expanded state when `collapsible` is `true`. Defaults to `true`. */
  readonly defaultExpanded?: boolean;
  readonly disabled?: boolean;
  readonly testID?: string;
}

type EndMode = 'never' | 'date' | 'count';

const FREQUENCY_OPTIONS: readonly {
  readonly id: RecurrenceRule['frequency'];
  readonly label: string;
}[] = [
  { id: 'none', label: 'None' },
  { id: 'daily', label: 'Daily' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'yearly', label: 'Yearly' },
];

const END_OPTIONS: readonly { readonly id: EndMode; readonly label: string }[] = [
  { id: 'never', label: 'Never' },
  { id: 'date', label: 'On date' },
  { id: 'count', label: 'After count' },
];

const UNIT_LABELS: Readonly<Record<RecurrenceFrequency, { singular: string; plural: string }>> = {
  daily: { singular: 'day', plural: 'days' },
  weekly: { singular: 'week', plural: 'weeks' },
  monthly: { singular: 'month', plural: 'months' },
  yearly: { singular: 'year', plural: 'years' },
};

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * Compact native RecurrenceEditor matching Outpost's `/api/v1` `RecurrenceRule`
 * contract (daily/weekly/monthly/yearly intervals, weekday toggles, monthly mode,
 * end-by-date / count / never, validation, and live human-readable summary).
 */
export function RecurrenceEditor({
  value,
  start,
  onChange,
  weekStart = 'sunday',
  dateFormat = 'auto',
  locale,
  advancedSummary,
  collapsible = false,
  defaultExpanded = true,
  disabled = false,
  testID = 'recurrence-editor',
}: RecurrenceEditorProps) {
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, typography } = theme;

  const initialRule = useMemo(() => normalizeRecurrenceRule(value), [value]);
  const startDate = useMemo(() => {
    const candidate = start.trim().slice(0, 10);
    return isValidCivilDate(candidate) ? candidate : '';
  }, [start]);
  const startWeekday = useMemo(() => weekdayCodeForDate(start), [start]);
  const orderedWeekdays = useMemo(() => getOrderedWeekdays(weekStart), [weekStart]);

  const [expanded, setExpanded] = useState(collapsible ? defaultExpanded : true);
  const [preservingAdvanced, setPreservingAdvanced] = useState(
    Boolean(advancedSummary && initialRule.frequency === 'none'),
  );
  const [frequency, setFrequency] = useState<RecurrenceRule['frequency']>(initialRule.frequency);
  const [interval, setInterval] = useState<number>(initialRule.interval ?? 1);
  const [intervalText, setIntervalText] = useState<string>(String(initialRule.interval ?? 1));
  const [weekdays, setWeekdays] = useState<RecurrenceWeekday[]>(
    (initialRule.weekdays as RecurrenceWeekday[] | undefined) ?? [],
  );
  const [monthlyBy, setMonthlyBy] = useState<RecurrenceMonthlyBy>(
    initialRule.monthly_by ?? 'date',
  );
  const [endMode, setEndMode] = useState<EndMode>(() =>
    initialRule.count ? 'count' : initialRule.until ? 'date' : 'never',
  );
  const [count, setCount] = useState<number>(initialRule.count ?? 10);
  const [countText, setCountText] = useState<string>(String(initialRule.count ?? 10));
  const [untilText, setUntilText] = useState<string>(initialRule.until ?? startDate);

  const normalizedValueKey = useMemo(() => JSON.stringify(initialRule), [initialRule]);
  const lastEmittedKeyRef = useRef<string>(normalizedValueKey);

  // Keep internal editor fields in sync when the controlled `value` prop changes externally
  // (e.g. loading another draft or resetting the form).
  useEffect(() => {
    if (normalizedValueKey === lastEmittedKeyRef.current) {
      return;
    }
    lastEmittedKeyRef.current = normalizedValueKey;
    setPreservingAdvanced(Boolean(advancedSummary && initialRule.frequency === 'none'));
    setFrequency(initialRule.frequency);
    const nextInterval = initialRule.interval ?? 1;
    setInterval(nextInterval);
    setIntervalText(String(nextInterval));
    setWeekdays((initialRule.weekdays as RecurrenceWeekday[] | undefined) ?? []);
    setMonthlyBy(initialRule.monthly_by ?? 'date');
    setEndMode(initialRule.count ? 'count' : initialRule.until ? 'date' : 'never');
    const nextCount = initialRule.count ?? 10;
    setCount(nextCount);
    setCountText(String(nextCount));
    setUntilText(initialRule.until ?? startDate);
  }, [advancedSummary, initialRule, normalizedValueKey, startDate]);

  function buildRule(overrides: {
    frequency?: RecurrenceRule['frequency'];
    interval?: number;
    weekdays?: RecurrenceWeekday[];
    monthlyBy?: RecurrenceMonthlyBy;
    endMode?: EndMode;
    count?: number;
    untilText?: string;
  } = {}): RecurrenceRule {
    const nextFreq = overrides.frequency ?? frequency;
    if (nextFreq === 'none') {
      return { frequency: 'none' };
    }
    const nextInterval = overrides.interval ?? interval;
    const nextWeekdays = overrides.weekdays ?? weekdays;
    const nextMonthlyBy = overrides.monthlyBy ?? monthlyBy;
    const nextEndMode = overrides.endMode ?? endMode;
    const nextCount = overrides.count ?? count;
    const nextUntil = (overrides.untilText ?? untilText).trim();

    const rule: RecurrenceRule = { frequency: nextFreq };
    if (nextInterval > 1) {
      rule.interval = nextInterval;
    }
    if ((nextFreq === 'weekly' || nextFreq === 'daily') && nextWeekdays.length > 0) {
      rule.weekdays = nextWeekdays;
    }
    if (nextFreq === 'monthly') {
      rule.monthly_by = nextMonthlyBy;
    }
    if (nextEndMode === 'count') {
      rule.count = nextCount;
    } else if (nextEndMode === 'date' && nextUntil) {
      rule.until = nextUntil;
    }
    return rule;
  }

  const currentRule = buildRule();
  const validation = useMemo(() => {
    if (preservingAdvanced) return { valid: true as const };
    if (frequency !== 'none') {
      const parsedInterval = Number(intervalText.trim());
      if (!intervalText.trim() || !Number.isInteger(parsedInterval) || parsedInterval < 1 || parsedInterval > 999) {
        return { valid: false as const, error: 'Repeat interval must be a whole number from 1 to 999.' };
      }
      if (endMode === 'count') {
        const parsedCount = Number(countText.trim());
        if (!countText.trim() || !Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 10000) {
          return { valid: false as const, error: 'Occurrence count must be a whole number from 1 to 10,000.' };
        }
      }
      if (endMode === 'date' && !untilText.trim()) {
        return { valid: false as const, error: 'Enter a valid repeat end date (YYYY-MM-DD).' };
      }
    }
    return validateRecurrenceRule(currentRule, start);
  }, [preservingAdvanced, frequency, intervalText, endMode, countText, untilText, currentRule, start]);

  const summaryText = useMemo(() => {
    if (preservingAdvanced && advancedSummary) {
      return advancedSummary;
    }
    return formatRecurrenceSummary(currentRule, { dateFormat, locale });
  }, [preservingAdvanced, advancedSummary, currentRule, dateFormat, locale]);

  function emit(overrides: Parameters<typeof buildRule>[0]) {
    setPreservingAdvanced(false);
    const nextRule = buildRule(overrides);
    lastEmittedKeyRef.current = JSON.stringify(normalizeRecurrenceRule(nextRule));
    onChange(nextRule);
  }

  function handleSelectFrequency(nextFreq: RecurrenceRule['frequency']) {
    let nextWeekdays = weekdays;
    if (nextFreq === 'weekly' && nextWeekdays.length === 0 && startWeekday) {
      nextWeekdays = [startWeekday];
      setWeekdays(nextWeekdays);
    } else if (nextFreq !== 'weekly' && nextFreq !== 'daily') {
      nextWeekdays = [];
    }
    setFrequency(nextFreq);
    emit({ frequency: nextFreq, weekdays: nextWeekdays });
  }

  function handleIntervalChange(nextValue: number) {
    const clamped = clampInt(nextValue, 1, 999);
    setInterval(clamped);
    setIntervalText(String(clamped));
    emit({ interval: clamped });
  }

  function handleIntervalTextChange(raw: string) {
    setIntervalText(raw);
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 999) {
      setInterval(parsed);
      emit({ interval: parsed });
    }
  }

  function handleToggleWeekday(code: RecurrenceWeekday) {
    const exists = weekdays.includes(code);
    const nextSet = new Set(weekdays);
    if (exists) {
      nextSet.delete(code);
    } else {
      nextSet.add(code);
    }
    const ordered = orderedWeekdays
      .map((day) => day.code)
      .filter((day) => nextSet.has(day));
    setWeekdays(ordered);
    emit({ weekdays: ordered });
  }

  function handleSelectMonthlyBy(nextMode: RecurrenceMonthlyBy) {
    setMonthlyBy(nextMode);
    emit({ monthlyBy: nextMode });
  }

  function handleSelectEndMode(nextEnd: EndMode) {
    setEndMode(nextEnd);
    let nextUntil = untilText;
    if (nextEnd === 'date' && !nextUntil.trim() && startDate) {
      nextUntil = startDate;
      setUntilText(nextUntil);
    }
    emit({ endMode: nextEnd, untilText: nextUntil });
  }

  function handleCountChange(nextValue: number) {
    const clamped = clampInt(nextValue, 1, 10000);
    setCount(clamped);
    setCountText(String(clamped));
    emit({ count: clamped });
  }

  function handleCountTextChange(raw: string) {
    setCountText(raw);
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 10000) {
      setCount(parsed);
      emit({ count: parsed });
    }
  }

  function handleUntilChange(raw: string) {
    setUntilText(raw);
    const trimmed = raw.trim();
    if (isValidCivilDate(trimmed)) {
      emit({ untilText: trimmed });
    }
  }

  const activeFreq = frequency !== 'none' ? (frequency as RecurrenceFrequency) : null;
  const unitLabel = activeFreq
    ? interval === 1
      ? UNIT_LABELS[activeFreq].singular
      : UNIT_LABELS[activeFreq].plural
    : '';
  const untilPreview =
    endMode === 'date' && isValidCivilDate(untilText.trim())
      ? formatWallDate(untilText.trim(), { dateFormat, locale }, 'medium')
      : '';

  const headerContent = (
    <View style={styles.headerLeft}>
      <Repeat size={15} color={colors.textSecondary} />
      <View style={styles.headerTextWrap}>
        <Text style={[typography.caption, { color: colors.textSecondary }]}>Repeat</Text>
        <Text
          testID={`${testID}-summary`}
          numberOfLines={2}
          style={[typography.bodyMedium, { color: colors.textPrimary }]}
        >
          {summaryText}
        </Text>
      </View>
    </View>
  );

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          backgroundColor: colors.bgSubtle,
          borderColor: colors.borderStrong,
          borderRadius: radii.sm,
        },
      ]}
    >
      {collapsible ? (
        <Pressable
          testID={`${testID}-toggle`}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={`Repeat: ${summaryText}`}
          accessibilityState={{ expanded, disabled }}
          onPress={() => setExpanded((prev) => !prev)}
          style={styles.headerRow}
        >
          {headerContent}
          {expanded ? (
            <ChevronUp size={16} color={colors.textSecondary} />
          ) : (
            <ChevronDown size={16} color={colors.textSecondary} />
          )}
        </Pressable>
      ) : (
        <View style={styles.headerRow}>{headerContent}</View>
      )}

      {expanded ? (
        <View
          style={[
            styles.body,
            {
              borderTopWidth: chromeMetrics.hairlineWidth,
              borderTopColor: colors.borderHairline,
            },
          ]}
        >
          {advancedSummary ? (
            <View
              testID={`${testID}-advanced-banner`}
              style={[
                styles.advancedBanner,
                {
                  backgroundColor: colors.bgCanvas,
                  borderColor: colors.borderHairline,
                  borderRadius: radii.xs,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
                {preservingAdvanced
                  ? 'Keeping imported recurrence schedule.'
                  : 'Saving replaces the imported recurrence schedule.'}
              </Text>
              {!preservingAdvanced ? (
                <Pressable
                  testID={`${testID}-restore-advanced`}
                  accessibilityRole="button"
                  onPress={() => {
                    setPreservingAdvanced(true);
                    setFrequency('none');
                    onChange(undefined);
                  }}
                >
                  <Text style={[typography.caption, { color: colors.accentText }]}>Keep imported</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <View style={styles.pillRow} accessibilityRole="radiogroup" accessibilityLabel="Repeat frequency">
            {FREQUENCY_OPTIONS.map((opt) => {
              const selected = !preservingAdvanced && frequency === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  testID={`${testID}-freq-${opt.id}`}
                  disabled={disabled}
                  accessibilityRole="radio"
                  accessibilityLabel={opt.label}
                  accessibilityState={{ selected, disabled }}
                  onPress={() => handleSelectFrequency(opt.id)}
                  style={[
                    styles.pill,
                    {
                      borderRadius: radii.xs,
                      borderColor: selected ? colors.accent : colors.borderStrong,
                      backgroundColor: selected ? colors.selectionBg : colors.bgCanvas,
                    },
                  ]}
                >
                  <Text
                    style={[
                      selected ? typography.bodySemibold : typography.body,
                      { color: selected ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {!preservingAdvanced && activeFreq ? (
            <>
              <View style={styles.controlRow}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>Every</Text>
                <View style={styles.stepperGroup}>
                  <Pressable
                    testID={`${testID}-interval-dec`}
                    disabled={disabled || interval <= 1}
                    accessibilityRole="button"
                    accessibilityLabel="Decrease repeat interval"
                    onPress={() => handleIntervalChange(interval - 1)}
                    style={[
                      styles.stepperButton,
                      {
                        borderColor: colors.borderStrong,
                        backgroundColor: colors.bgCanvas,
                        borderRadius: radii.xs,
                        opacity: disabled || interval <= 1 ? 0.45 : 1,
                      },
                    ]}
                  >
                    <Minus size={14} color={colors.textPrimary} />
                  </Pressable>
                  <TextInput
                    testID={`${testID}-interval-input`}
                    editable={!disabled}
                    keyboardType="number-pad"
                    value={intervalText}
                    onChangeText={handleIntervalTextChange}
                    accessibilityLabel="Repeat interval"
                    style={[
                      typography.bodyMedium,
                      styles.numberInput,
                      {
                        color: colors.textPrimary,
                        borderColor: colors.borderStrong,
                        backgroundColor: colors.bgCanvas,
                        borderRadius: radii.xs,
                      },
                    ]}
                  />
                  <Pressable
                    testID={`${testID}-interval-inc`}
                    disabled={disabled || interval >= 999}
                    accessibilityRole="button"
                    accessibilityLabel="Increase repeat interval"
                    onPress={() => handleIntervalChange(interval + 1)}
                    style={[
                      styles.stepperButton,
                      {
                        borderColor: colors.borderStrong,
                        backgroundColor: colors.bgCanvas,
                        borderRadius: radii.xs,
                        opacity: disabled || interval >= 999 ? 0.45 : 1,
                      },
                    ]}
                  >
                    <Plus size={14} color={colors.textPrimary} />
                  </Pressable>
                  <Text style={[typography.body, { color: colors.textPrimary }]}>{unitLabel}</Text>
                </View>
              </View>

              {activeFreq === 'weekly' || activeFreq === 'daily' ? (
                <View style={styles.sectionBlock}>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    On days
                  </Text>
                  <View style={styles.weekdayRow}>
                    {orderedWeekdays.map((day) => {
                      const checked = weekdays.includes(day.code);
                      return (
                        <Pressable
                          key={day.code}
                          testID={`${testID}-weekday-${day.code}`}
                          disabled={disabled}
                          accessibilityRole="checkbox"
                          accessibilityLabel={day.long}
                          accessibilityState={{ checked, disabled }}
                          onPress={() => handleToggleWeekday(day.code)}
                          style={[
                            styles.weekdayChip,
                            {
                              borderColor: checked ? colors.accent : colors.borderStrong,
                              backgroundColor: checked ? colors.accent : colors.bgCanvas,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              typography.bodySemibold,
                              { color: checked ? colors.accentFg : colors.textPrimary },
                            ]}
                          >
                            {day.narrow}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {activeFreq === 'monthly' ? (
                <View style={styles.sectionBlock}>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Repeat by
                  </Text>
                  <View style={styles.pillRow}>
                    {(
                      [
                        { id: 'date', label: 'Same date' },
                        { id: 'weekday', label: 'Same weekday' },
                      ] as const
                    ).map((opt) => {
                      const selected = monthlyBy === opt.id;
                      return (
                        <Pressable
                          key={opt.id}
                          testID={`${testID}-monthly-${opt.id}`}
                          disabled={disabled}
                          accessibilityRole="radio"
                          accessibilityLabel={opt.label}
                          accessibilityState={{ selected, disabled }}
                          onPress={() => handleSelectMonthlyBy(opt.id)}
                          style={[
                            styles.pill,
                            {
                              borderRadius: radii.xs,
                              borderColor: selected ? colors.accent : colors.borderStrong,
                              backgroundColor: selected ? colors.selectionBg : colors.bgCanvas,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              selected ? typography.bodySemibold : typography.body,
                              { color: selected ? colors.accentText : colors.textPrimary },
                            ]}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <View style={styles.sectionBlock}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>Ends</Text>
                <View style={styles.pillRow}>
                  {END_OPTIONS.map((opt) => {
                    const selected = endMode === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        testID={`${testID}-end-${opt.id}`}
                        disabled={disabled}
                        accessibilityRole="radio"
                        accessibilityLabel={opt.label}
                        accessibilityState={{ selected, disabled }}
                        onPress={() => handleSelectEndMode(opt.id)}
                        style={[
                          styles.pill,
                          {
                            borderRadius: radii.xs,
                            borderColor: selected ? colors.accent : colors.borderStrong,
                            backgroundColor: selected ? colors.selectionBg : colors.bgCanvas,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            selected ? typography.bodySemibold : typography.body,
                            { color: selected ? colors.accentText : colors.textPrimary },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {endMode === 'date' ? (
                  <View style={styles.untilRow}>
                    <TextInput
                      testID={`${testID}-until-input`}
                      editable={!disabled}
                      value={untilText}
                      onChangeText={handleUntilChange}
                      placeholder="YYYY-MM-DD"
                      placeholderTextColor={colors.textMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      accessibilityLabel="Last repeat date"
                      style={[
                        typography.body,
                        styles.untilInput,
                        {
                          color: colors.textPrimary,
                          borderColor: !validation.valid ? colors.statusErr : colors.borderStrong,
                          backgroundColor: colors.bgCanvas,
                          borderRadius: radii.xs,
                        },
                      ]}
                    />
                    {untilPreview ? (
                      <Text
                        testID={`${testID}-until-preview`}
                        style={[typography.caption, { color: colors.textMuted }]}
                      >
                        {untilPreview}
                      </Text>
                    ) : null}
                  </View>
                ) : null}

                {endMode === 'count' ? (
                  <View style={styles.stepperGroup}>
                    <Pressable
                      testID={`${testID}-count-dec`}
                      disabled={disabled || count <= 1}
                      accessibilityRole="button"
                      accessibilityLabel="Decrease occurrence count"
                      onPress={() => handleCountChange(count - 1)}
                      style={[
                        styles.stepperButton,
                        {
                          borderColor: colors.borderStrong,
                          backgroundColor: colors.bgCanvas,
                          borderRadius: radii.xs,
                          opacity: disabled || count <= 1 ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Minus size={14} color={colors.textPrimary} />
                    </Pressable>
                    <TextInput
                      testID={`${testID}-count-input`}
                      editable={!disabled}
                      keyboardType="number-pad"
                      value={countText}
                      onChangeText={handleCountTextChange}
                      accessibilityLabel="Occurrence count"
                      style={[
                        typography.bodyMedium,
                        styles.numberInput,
                        {
                          color: colors.textPrimary,
                          borderColor: colors.borderStrong,
                          backgroundColor: colors.bgCanvas,
                          borderRadius: radii.xs,
                        },
                      ]}
                    />
                    <Pressable
                      testID={`${testID}-count-inc`}
                      disabled={disabled || count >= 10000}
                      accessibilityRole="button"
                      accessibilityLabel="Increase occurrence count"
                      onPress={() => handleCountChange(count + 1)}
                      style={[
                        styles.stepperButton,
                        {
                          borderColor: colors.borderStrong,
                          backgroundColor: colors.bgCanvas,
                          borderRadius: radii.xs,
                          opacity: disabled || count >= 10000 ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Plus size={14} color={colors.textPrimary} />
                    </Pressable>
                    <Text style={[typography.body, { color: colors.textPrimary }]}>
                      {count === 1 ? 'occurrence' : 'occurrences'}
                    </Text>
                  </View>
                ) : null}
              </View>

              {!validation.valid ? (
                <Text
                  testID={`${testID}-error`}
                  accessibilityRole="alert"
                  style={[typography.caption, { color: colors.statusErr }]}
                >
                  {validation.error}
                </Text>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  headerRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  headerTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  body: {
    paddingHorizontal: 12,
    paddingVertical: 12,
    gap: 12,
  },
  advancedBanner: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  pill: {
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  controlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  stepperGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  stepperButton: {
    width: 36,
    height: 36,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  numberInput: {
    minWidth: 52,
    height: 36,
    paddingHorizontal: 8,
    borderWidth: 1,
    textAlign: 'center',
  },
  sectionBlock: {
    gap: 6,
  },
  weekdayRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 6,
  },
  weekdayChip: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  untilRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  untilInput: {
    minWidth: 132,
    height: 38,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
});
