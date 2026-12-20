import * as Haptics from 'expo-haptics';
import { Check, ChevronLeft, ChevronRight, X } from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { useTheme } from '../theme';
import type { CalendarTimeFormat, CalendarWeekStart } from './types';
import {
  addCivilMonths,
  combineWallDateTime,
  formatCivilDateKey,
  formatWallTime,
  getOrderedWeekdays,
  monthGridDays,
  parseCivilDate,
  parseClockTime,
} from './wall-clock';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

function todayCivilDateKey(): string {
  const now = new Date();
  return formatCivilDateKey(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

function formatClockKey(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export interface CalendarDatePickerModalProps {
  readonly visible: boolean;
  readonly title: string;
  readonly value: string;
  readonly weekStart?: CalendarWeekStart;
  readonly onSelect: (dateKey: string) => void;
  readonly onClose: () => void;
  readonly testID?: string;
}

export function CalendarDatePickerModal({
  visible,
  title,
  value,
  weekStart = 'sunday',
  onSelect,
  onClose,
  testID = 'calendar-date-picker-modal',
}: CalendarDatePickerModalProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;

  const todayKey = useMemo(() => todayCivilDateKey(), []);
  const initialParts = useMemo(
    () => parseCivilDate(value) ?? parseCivilDate(todayKey)!,
    [todayKey, value],
  );

  const [viewYear, setViewYear] = useState(initialParts.year);
  const [viewMonth, setViewMonth] = useState(initialParts.month);
  const [prevSyncKey, setPrevSyncKey] = useState(`${visible}:${value}`);
  const syncKey = `${visible}:${value}`;
  if (prevSyncKey !== syncKey) {
    setPrevSyncKey(syncKey);
    if (visible) {
      const parts = parseCivilDate(value) ?? parseCivilDate(todayCivilDateKey())!;
      setViewYear(parts.year);
      setViewMonth(parts.month);
    }
  }

  const weekdays = useMemo(() => getOrderedWeekdays(weekStart), [weekStart]);
  const gridDays = useMemo(
    () => monthGridDays(formatCivilDateKey(viewYear, viewMonth, 1), weekStart),
    [viewMonth, viewYear, weekStart],
  );

  const handleShiftMonth = (delta: number) => {
    const shifted = addCivilMonths(formatCivilDateKey(viewYear, viewMonth, 1), delta);
    const parsed = parseCivilDate(shifted);
    if (parsed) {
      setViewYear(parsed.year);
      setViewMonth(parsed.month);
    }
  };

  const handlePickDay = (dateKey: string) => {
    void Haptics.selectionAsync().catch(() => undefined);
    onSelect(dateKey);
    onClose();
  };

  if (!visible) return null;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View testID={testID} style={styles.backdropWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Close ${title}`}
          onPress={onClose}
          style={[styles.backdrop, { backgroundColor: colors.overlayScrim }]}
        />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: radii.lg,
            },
          ]}
        >
          <View style={[styles.header, { borderBottomColor: colors.borderHairline }]}>
            <Text style={[typography.heading, { color: colors.textPrimary }]}>{title}</Text>
            <View style={styles.headerRight}>
              <Pressable
                testID={`${testID}-today`}
                onPress={() => handlePickDay(todayKey)}
                accessibilityRole="button"
                accessibilityLabel="Select today"
                style={[
                  styles.todayChip,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  Today
                </Text>
              </Pressable>
              <Pressable
                testID={`${testID}-close`}
                onPress={onClose}
                accessibilityRole="button"
                accessibilityLabel={`Close ${title}`}
                style={styles.closeBtn}
              >
                <X size={18} color={colors.textSecondary} strokeWidth={2} />
              </Pressable>
            </View>
          </View>

          <View style={styles.monthBar}>
            <Pressable
              testID={`${testID}-prev-month`}
              onPress={() => handleShiftMonth(-1)}
              accessibilityRole="button"
              accessibilityLabel="Previous month"
              style={styles.monthNavBtn}
            >
              <ChevronLeft size={18} color={colors.textPrimary} strokeWidth={2} />
            </Pressable>
            <Text
              testID={`${testID}-month-label`}
              style={[typography.bodySemibold, { color: colors.textPrimary }]}
            >
              {`${MONTH_NAMES[viewMonth - 1]} ${viewYear}`}
            </Text>
            <Pressable
              testID={`${testID}-next-month`}
              onPress={() => handleShiftMonth(1)}
              accessibilityRole="button"
              accessibilityLabel="Next month"
              style={styles.monthNavBtn}
            >
              <ChevronRight size={18} color={colors.textPrimary} strokeWidth={2} />
            </Pressable>
          </View>

          <View style={styles.weekdayRow}>
            {weekdays.map((wd) => (
              <View key={wd.code} style={styles.weekdayCell}>
                <Text style={[typography.micro, { color: colors.textMuted, fontWeight: '600' }]}>
                  {wd.short.slice(0, 2)}
                </Text>
              </View>
            ))}
          </View>

          <View style={styles.daysGrid}>
            {gridDays.map((dateKey) => {
              const parts = parseCivilDate(dateKey);
              if (!parts) return null;
              const inCurrentMonth = parts.month === viewMonth && parts.year === viewYear;
              const isSelected = dateKey === value;
              const isToday = dateKey === todayKey;
              return (
                <Pressable
                  key={dateKey}
                  testID={`${testID}-day-${dateKey}`}
                  onPress={() => handlePickDay(dateKey)}
                  accessibilityRole="button"
                  accessibilityLabel={dateKey}
                  accessibilityState={{ selected: isSelected }}
                  style={styles.dayCellWrap}
                >
                  <View
                    style={[
                      styles.dayCircle,
                      {
                        borderRadius: radii.pill,
                        backgroundColor: isSelected ? colors.accent : 'transparent',
                        borderColor: isToday && !isSelected ? colors.accent : 'transparent',
                        borderWidth: isToday && !isSelected ? 1.5 : 0,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        typography.secondary,
                        {
                          color: isSelected
                            ? '#FFFFFF'
                            : inCurrentMonth
                              ? colors.textPrimary
                              : colors.textMuted,
                          fontWeight: isSelected || isToday ? '700' : '400',
                        },
                      ]}
                    >
                      {parts.day}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>
    </Modal>
  );
}

export interface CalendarTimePickerModalProps {
  readonly visible: boolean;
  readonly title: string;
  readonly value: string;
  readonly timeFormat?: CalendarTimeFormat;
  readonly stepMinutes?: number;
  readonly onSelect: (timeKey: string) => void;
  readonly onClose: () => void;
  readonly testID?: string;
}

const TIME_ROW_HEIGHT = 44;

export function CalendarTimePickerModal({
  visible,
  title,
  value,
  timeFormat = '12h',
  stepMinutes = 15,
  onSelect,
  onClose,
  testID = 'calendar-time-picker-modal',
}: CalendarTimePickerModalProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);

  const normalizedValue = useMemo(() => {
    const parsed = parseClockTime(value);
    return parsed ? formatClockKey(parsed.hour, parsed.minute) : '09:00';
  }, [value]);

  const timeSlots = useMemo(() => {
    const step = Math.max(5, Math.min(60, stepMinutes));
    const slots: string[] = [];
    for (let total = 0; total < 24 * 60; total += step) {
      const hour = Math.floor(total / 60);
      const minute = total % 60;
      slots.push(formatClockKey(hour, minute));
    }
    if (!slots.includes(normalizedValue)) {
      slots.push(normalizedValue);
      slots.sort();
    }
    return slots;
  }, [normalizedValue, stepMinutes]);

  useEffect(() => {
    if (!visible) return;
    const selectedIndex = timeSlots.indexOf(normalizedValue);
    if (selectedIndex < 0) return;
    const timer = setTimeout(() => {
      scrollRef.current?.scrollTo({
        y: Math.max(0, selectedIndex * TIME_ROW_HEIGHT - TIME_ROW_HEIGHT * 2),
        animated: false,
      });
    }, 30);
    return () => clearTimeout(timer);
  }, [normalizedValue, timeSlots, visible]);

  const handlePickTime = (slot: string) => {
    void Haptics.selectionAsync().catch(() => undefined);
    onSelect(slot);
    onClose();
  };

  if (!visible) return null;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View testID={testID} style={styles.backdropWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Close ${title}`}
          onPress={onClose}
          style={[styles.backdrop, { backgroundColor: colors.overlayScrim }]}
        />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: radii.lg,
            },
          ]}
        >
          <View style={[styles.header, { borderBottomColor: colors.borderHairline }]}>
            <Text style={[typography.heading, { color: colors.textPrimary }]}>{title}</Text>
            <Pressable
              testID={`${testID}-close`}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={`Close ${title}`}
              style={styles.closeBtn}
            >
              <X size={18} color={colors.textSecondary} strokeWidth={2} />
            </Pressable>
          </View>

          <ScrollView ref={scrollRef} style={styles.timeList}>
            {timeSlots.map((slot) => {
              const selected = slot === normalizedValue;
              const label = formatWallTime(combineWallDateTime('2026-01-01', slot), { timeFormat });
              return (
                <Pressable
                  key={slot}
                  testID={`${testID}-slot-${slot}`}
                  onPress={() => handlePickTime(slot)}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected }}
                  style={({ pressed }) => [
                    styles.timeRow,
                    {
                      borderBottomColor: colors.borderHairline,
                      backgroundColor: selected
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={[
                      selected ? typography.bodySemibold : typography.body,
                      { color: selected ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {label}
                  </Text>
                  {selected ? <Check size={16} color={colors.accentText} strokeWidth={2.2} /> : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdropWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  sheet: {
    width: '100%',
    maxWidth: 380,
    maxHeight: '78%',
    borderWidth: 1,
    overflow: 'hidden',
    zIndex: 2,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  todayChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: 1,
  },
  closeBtn: {
    minWidth: 34,
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  monthBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 6,
  },
  monthNavBtn: {
    minWidth: 36,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  weekdayRow: {
    flexDirection: 'row',
    paddingHorizontal: 10,
    paddingBottom: 4,
  },
  weekdayCell: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 4,
  },
  daysGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 10,
    paddingBottom: 14,
  },
  dayCellWrap: {
    width: '14.2857%',
    aspectRatio: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayCircle: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  timeList: {
    maxHeight: 340,
  },
  timeRow: {
    height: TIME_ROW_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
