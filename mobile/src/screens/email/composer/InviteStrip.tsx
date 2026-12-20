import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import { CalendarPlus, Info, Link2, MapPin, X } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import {
  RecurrenceEditor,
  TimeZonePicker,
  WritableCalendarPicker,
  allDayExclusiveEndToInclusive,
  allDayInclusiveEndToExclusive,
  getDeviceTimeZone,
  nextWholeHourWallRange,
  normalizeTimeZone,
  shiftEndForStartChange,
  toggleAllDayWindow,
  validateAllDayRange,
  validateRecurrenceRule,
  validateTimedRange,
  type CalendarResource,
  type MailDraftCalendarInvite,
  type RememberedTimedWindow,
} from '../../../calendar-primitives';
import { useTheme } from '../../../theme';
import type { ComposerPreferencesSnapshot } from './types';

export interface InviteStripProps {
  readonly value: MailDraftCalendarInvite;
  readonly onChange: (next: MailDraftCalendarInvite) => void;
  readonly onRemove: () => void;
  readonly isOffline: boolean;
  readonly apiClient?: OutpostApiClient | null;
  readonly calendars?: readonly CalendarResource[];
  readonly preferences?: ComposerPreferencesSnapshot;
  readonly queryClient?: QueryClient;
  readonly testID?: string;
}

export function createDefaultCalendarInvite(
  preferences?: ComposerPreferencesSnapshot,
  now: Date = new Date(),
): MailDraftCalendarInvite {
  const zone = normalizeTimeZone(preferences?.calendar_timezone, getDeviceTimeZone());
  const range = nextWholeHourWallRange(now, zone);
  return {
    all_day: false,
    start: range.start,
    end: range.end,
    timezone: zone,
    ...(preferences?.mail_invite_calendar_id
      ? { calendar_id: preferences.mail_invite_calendar_id }
      : {}),
  };
}

export function isValidConferenceUrl(raw: string | undefined): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateDraftCalendarInvite(
  invite: MailDraftCalendarInvite | null | undefined,
): string | null {
  if (!invite) {
    return null;
  }
  const startStr = invite.start?.trim() ?? '';
  const endStr = invite.end?.trim() ?? '';
  if (!startStr || !endStr) {
    return 'Calendar invite requires a start and end time.';
  }
  const rangeRes = invite.all_day
    ? validateAllDayRange(startStr, endStr)
    : validateTimedRange(startStr, endStr);
  if (!rangeRes.valid) {
    return rangeRes.error ?? 'Calendar invite end time must be after start time.';
  }
  if (!isValidConferenceUrl(invite.conference_url)) {
    return 'Enter a valid http:// or https:// video link.';
  }
  if (invite.recurrence && invite.recurrence.frequency !== 'none') {
    const recRes = validateRecurrenceRule(invite.recurrence, startStr);
    if (!recRes.valid) {
      return recRes.error ?? 'Calendar invite repeat rule is invalid.';
    }
  }
  return null;
}

export function InviteStrip({
  value,
  onChange,
  onRemove,
  isOffline,
  apiClient,
  calendars,
  preferences,
  queryClient,
  testID = 'composer-invite-strip',
}: InviteStripProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const [rememberedTimed, setRememberedTimed] = useState<RememberedTimedWindow | null>(null);

  const allDay = Boolean(value.all_day);
  const effectiveZone = normalizeTimeZone(
    value.timezone ?? preferences?.calendar_timezone,
    getDeviceTimeZone(),
  );
  const startStr = value.start ?? '';
  const endStr = value.end ?? '';
  const displayEndStr = allDay ? allDayExclusiveEndToInclusive(endStr) : endStr;

  const rangeValidation = useMemo(() => {
    if (!startStr || !endStr) return { valid: true as const };
    return allDay ? validateAllDayRange(startStr, endStr) : validateTimedRange(startStr, endStr);
  }, [allDay, endStr, startStr]);

  const conferenceValid = isValidConferenceUrl(value.conference_url);

  const handleToggleAllDay = (nextAllDay: boolean) => {
    const toggled = toggleAllDayWindow(
      {
        start: startStr,
        end: endStr,
        allDay,
        timezone: effectiveZone,
      },
      nextAllDay,
      effectiveZone,
      rememberedTimed,
    );
    if (toggled.remembered) {
      setRememberedTimed(toggled.remembered);
    }
    onChange({
      ...value,
      all_day: nextAllDay,
      start: toggled.start,
      end: toggled.end,
      ...(nextAllDay ? { timezone: undefined } : { timezone: toggled.timezone }),
    });
  };

  const handleStartChange = (nextStart: string) => {
    if (!allDay && startStr && endStr) {
      const shiftedEnd = shiftEndForStartChange(startStr, endStr, nextStart, false);
      onChange({
        ...value,
        start: nextStart,
        end: shiftedEnd || endStr,
      });
      return;
    }
    onChange({ ...value, start: nextStart });
  };

  const handleEndChange = (nextEndInput: string) => {
    const storedEnd = allDay ? allDayInclusiveEndToExclusive(nextEndInput) : nextEndInput;
    onChange({ ...value, end: storedEnd });
  };

  return (
    <View
      testID={testID}
      style={[
        styles.card,
        {
          backgroundColor: colors.bgSubtle,
          borderColor: colors.borderHairline,
          borderRadius: radii.md,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.headerTitleCluster}>
          <CalendarPlus size={16} color={colors.accent} strokeWidth={2} />
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            Meeting invite
          </Text>
        </View>
        <Pressable
          testID="composer-invite-remove"
          onPress={onRemove}
          accessibilityRole="button"
          accessibilityLabel="Remove meeting invite"
          hitSlop={8}
          style={styles.removeButton}
        >
          <X size={16} color={colors.textSecondary} strokeWidth={2} />
        </Pressable>
      </View>

      {isOffline ? (
        <View
          testID="composer-invite-offline-notice"
          accessibilityRole="alert"
          style={[
            styles.offlineNotice,
            {
              backgroundColor: colors.waitingSurface,
              borderColor: colors.statusWarn,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Info size={15} color={colors.statusWarn} strokeWidth={2} />
          <Text style={[typography.caption, styles.offlineNoticeText, { color: colors.textPrimary }]}>
            Offline meeting invites never send automatically in the background — open Outpost when
            connected to confirm and send.
          </Text>
        </View>
      ) : null}

      <WritableCalendarPicker
        testID="composer-invite-calendar-picker"
        value={value.calendar_id ?? null}
        onChange={(calendarId) => onChange({ ...value, calendar_id: calendarId })}
        apiClient={apiClient}
        calendars={calendars}
        mailInviteCalendarId={preferences?.mail_invite_calendar_id}
        calendarDefaultId={preferences?.calendar_default_id}
        preferencesEtag={preferences?.etag}
        queryClient={queryClient}
        label="Calendar"
      />

      <View style={styles.allDayRow}>
        <Text style={[typography.secondary, { color: colors.textPrimary }]}>All-day</Text>
        <Switch
          testID="composer-invite-all-day-switch"
          value={allDay}
          onValueChange={handleToggleAllDay}
          accessibilityLabel="All-day event"
        />
      </View>

      <View style={styles.dateRow}>
        <View style={styles.dateCol}>
          <Text style={[typography.caption, { color: colors.textMuted }]}>Start</Text>
          <TextInput
            testID="composer-invite-start-input"
            value={startStr}
            onChangeText={handleStartChange}
            placeholder={allDay ? 'YYYY-MM-DD' : 'YYYY-MM-DDTHH:MM'}
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              typography.secondary,
              styles.fieldInput,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgCanvas,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          />
        </View>
        <View style={styles.dateCol}>
          <Text style={[typography.caption, { color: colors.textMuted }]}>End</Text>
          <TextInput
            testID="composer-invite-end-input"
            value={displayEndStr}
            onChangeText={handleEndChange}
            placeholder={allDay ? 'YYYY-MM-DD' : 'YYYY-MM-DDTHH:MM'}
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              typography.secondary,
              styles.fieldInput,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgCanvas,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          />
        </View>
      </View>

      {!rangeValidation.valid ? (
        <Text
          testID="composer-invite-range-error"
          style={[typography.caption, { color: colors.statusErr }]}
        >
          {rangeValidation.error}
        </Text>
      ) : null}

      {!allDay ? (
        <TimeZonePicker
          testID="composer-invite-timezone-picker"
          value={effectiveZone}
          onChange={(zone) => onChange({ ...value, timezone: zone })}
          label="Timezone"
        />
      ) : null}

      <View style={styles.iconInputRow}>
        <MapPin size={15} color={colors.textMuted} strokeWidth={1.9} />
        <TextInput
          testID="composer-invite-location-input"
          value={value.location ?? ''}
          onChangeText={(location) =>
            onChange({ ...value, location: location || undefined })
          }
          placeholder="Location"
          placeholderTextColor={colors.textMuted}
          style={[
            typography.secondary,
            styles.inlineFieldInput,
            {
              color: colors.textPrimary,
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        />
      </View>

      <View style={styles.iconInputRow}>
        <Link2 size={15} color={colors.textMuted} strokeWidth={1.9} />
        <TextInput
          testID="composer-invite-video-input"
          value={value.conference_url ?? ''}
          onChangeText={(conference_url) =>
            onChange({ ...value, conference_url: conference_url || undefined })
          }
          placeholder="Video meeting link (https://...)"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          style={[
            typography.secondary,
            styles.inlineFieldInput,
            {
              color: colors.textPrimary,
              backgroundColor: colors.bgCanvas,
              borderColor: conferenceValid ? colors.borderHairline : colors.statusErr,
              borderRadius: radii.sm,
            },
          ]}
        />
      </View>

      {!conferenceValid ? (
        <Text
          testID="composer-invite-video-error"
          style={[typography.caption, { color: colors.statusErr }]}
        >
          Video meeting link must start with http:// or https://.
        </Text>
      ) : null}

      <RecurrenceEditor
        testID="composer-invite-recurrence"
        value={value.recurrence ?? null}
        start={startStr}
        onChange={(recurrence) => onChange({ ...value, recurrence })}
        weekStart={preferences?.calendar_week_start ?? 'sunday'}
        dateFormat={preferences?.date_format ?? 'auto'}
        collapsible
        defaultExpanded={false}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: 14,
    marginVertical: 8,
    padding: 12,
    borderWidth: 1,
    gap: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headerTitleCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  removeButton: {
    minWidth: 32,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  offlineNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 8,
    borderWidth: 1,
  },
  offlineNoticeText: {
    flex: 1,
  },
  allDayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  dateRow: {
    flexDirection: 'row',
    gap: 8,
  },
  dateCol: {
    flex: 1,
    gap: 4,
  },
  fieldInput: {
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
  },
  iconInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  inlineFieldInput: {
    flex: 1,
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
  },
});
