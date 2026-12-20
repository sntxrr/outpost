import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, CircleAlert, X } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import {
  fetchCalendars,
  filterWritableLocalCalendars,
  persistInviteCalendarChoice,
  resolveDefaultInviteCalendarId,
  type InviteCalendarPreferenceStore,
  type PersistInviteCalendarResult,
} from './calendars';
import type { CalendarResource } from './types';

export interface WritableCalendarPickerProps {
  /** Selected calendar ID (controlled). Defaults to `mailInviteCalendarId` or first writable local calendar. */
  readonly value?: string | null;
  /** Called when the user picks a calendar or when the initial default resolves. */
  readonly onChange: (calendarId: string, calendar: CalendarResource) => void;
  /** Optional API client used to query `GET /api/v1/calendars` and persist `mail_invite_calendar_id`. */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional preloaded calendars list (skips fetching when provided). */
  readonly calendars?: readonly CalendarResource[];
  /** Saved `mail_invite_calendar_id` preference used as the default choice. */
  readonly mailInviteCalendarId?: string | null;
  /** Optional `calendar_default_id` fallback preference. */
  readonly calendarDefaultId?: string | null;
  /** Optional preferences ETag forwarded via `If-Match` when persisting `mail_invite_calendar_id`. */
  readonly preferencesEtag?: string | null;
  /** Optional QueryClient updated after persisting preferences. */
  readonly queryClient?: QueryClient;
  /** Optional local store used to remember the user's choice offline/standalone. */
  readonly localStore?: InviteCalendarPreferenceStore | null;
  /** Persist choice to `mail_invite_calendar_id` (and `localStore`) on selection. Defaults to `true`. */
  readonly persistChoice?: boolean;
  /** Optional callback notified once persistence finishes. */
  readonly onPersisted?: (result: PersistInviteCalendarResult) => void;
  /** Field label displayed above the trigger. Defaults to `"Calendar"`. */
  readonly label?: string;
  readonly disabled?: boolean;
  readonly testID?: string;
}

const DEFAULT_SWATCH_COLOR = '#3b82f6';

export function safeSwatchColor(color?: string | null): string {
  const trimmed = color?.trim() ?? '';
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : DEFAULT_SWATCH_COLOR;
}

/**
 * Native writable local Calendar picker consumed by Mail Compose "Add invite"
 * (#1093), incoming `.ics` Invite Cards (#1092), and Wave 2 Calendar.
 */
export function WritableCalendarPicker({
  value,
  onChange,
  apiClient,
  calendars: providedCalendars,
  mailInviteCalendarId,
  calendarDefaultId,
  preferencesEtag,
  queryClient,
  localStore,
  persistChoice = true,
  onPersisted,
  label = 'Calendar',
  disabled = false,
  testID = 'writable-calendar-picker',
}: WritableCalendarPickerProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { colors, chromeMetrics, radii, typography } = theme;

  const [fetchState, setFetchState] = useState<{
    readonly status: 'loading' | 'ready' | 'error';
    readonly items: CalendarResource[];
    readonly forToken: number;
  }>({
    status: 'loading',
    items: [],
    forToken: 0,
  });
  const [reloadToken, setReloadToken] = useState(0);
  const [localStoreResult, setLocalStoreResult] = useState<{
    readonly store: InviteCalendarPreferenceStore | undefined;
    readonly value: string | null;
  }>({ store: undefined, value: null });
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(value ?? null);
  const [modalOpen, setModalOpen] = useState(false);

  const onChangeRef = useRef(onChange);
  const lastNotifiedDefaultRef = useRef<string | null>(null);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    if (!localStore) {
      return;
    }
    let cancelled = false;
    void localStore
      .read()
      .then((saved) => {
        if (!cancelled) {
          setLocalStoreResult({ store: localStore, value: saved ?? null });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLocalStoreResult({ store: localStore, value: null });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [localStore]);

  const localStoreReady = !localStore || localStoreResult.store === localStore;
  const storedLocalId = localStore && localStoreResult.store === localStore ? localStoreResult.value : null;

  useEffect(() => {
    if (providedCalendars || !apiClient) {
      return;
    }
    const controller = new AbortController();
    const token = reloadToken;
    void fetchCalendars(apiClient, { signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted) {
          setFetchState({ status: 'ready', items, forToken: token });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFetchState({ status: 'error', items: [], forToken: token });
        }
      });
    return () => {
      controller.abort();
    };
  }, [apiClient, providedCalendars, reloadToken]);

  const loadState: 'loading' | 'ready' | 'error' =
    providedCalendars || !apiClient
      ? 'ready'
      : fetchState.forToken === reloadToken
        ? fetchState.status
        : 'loading';

  const rawCalendars = providedCalendars ?? fetchState.items;
  const writableLocal = useMemo(
    () => filterWritableLocalCalendars(rawCalendars),
    [rawCalendars],
  );

  const activeSelectedId = value !== undefined ? value : internalSelectedId;

  const effectiveSelectedId = useMemo(
    () =>
      resolveDefaultInviteCalendarId(writableLocal, {
        selectedId: activeSelectedId,
        mailInviteCalendarId: mailInviteCalendarId ?? storedLocalId,
        calendarDefaultId,
      }),
    [writableLocal, activeSelectedId, mailInviteCalendarId, storedLocalId, calendarDefaultId],
  );

  const selectedCalendar = useMemo(
    () => writableLocal.find((cal) => cal.id === effectiveSelectedId) ?? null,
    [writableLocal, effectiveSelectedId],
  );

  // Notify caller once when a default calendar resolves and no valid value was provided.
  // Wait until localStore.read() completes so persisted preferences win over synchronous defaults.
  useEffect(() => {
    if (loadState !== 'ready' || !localStoreReady || !selectedCalendar) return;
    const currentValueValid = Boolean(
      value && writableLocal.some((cal) => cal.id === value),
    );
    if (!currentValueValid && lastNotifiedDefaultRef.current !== selectedCalendar.id) {
      lastNotifiedDefaultRef.current = selectedCalendar.id;
      onChangeRef.current(selectedCalendar.id, selectedCalendar);
    }
  }, [loadState, localStoreReady, selectedCalendar, value, writableLocal]);

  const handleSelect = useCallback(
    (calendar: CalendarResource) => {
      setModalOpen(false);
      setInternalSelectedId(calendar.id);
      lastNotifiedDefaultRef.current = calendar.id;
      onChange(calendar.id, calendar);

      if (persistChoice) {
        void persistInviteCalendarChoice({
          calendarId: calendar.id,
          apiClient,
          ifMatch: preferencesEtag,
          queryClient,
          localStore,
        }).then((result) => {
          onPersisted?.(result);
        });
      }
    },
    [onChange, persistChoice, apiClient, preferencesEtag, queryClient, localStore, onPersisted],
  );

  const handleRetry = useCallback(() => {
    setReloadToken((n) => n + 1);
  }, []);

  return (
    <View testID={testID} style={styles.container}>
      {label ? (
        <Text style={[typography.caption, styles.fieldLabel, { color: colors.textSecondary }]}>
          {label}
        </Text>
      ) : null}

      {loadState === 'loading' ? (
        <View
          testID={`${testID}-loading`}
          style={[
            styles.statusRow,
            {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: radii.sm,
            },
          ]}
        >
          <ActivityIndicator size="small" color={colors.accent} />
          <Text style={[typography.body, { color: colors.textMuted }]}>
            Loading calendars…
          </Text>
        </View>
      ) : loadState === 'error' ? (
        <View
          testID={`${testID}-error`}
          accessibilityRole="alert"
          style={[
            styles.statusRow,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.statusErr,
              borderRadius: radii.sm,
            },
          ]}
        >
          <CircleAlert size={16} color={colors.statusErr} />
          <Text style={[typography.body, styles.statusText, { color: colors.textPrimary }]}>
            Could not load calendars.
          </Text>
          <Pressable
            testID={`${testID}-retry`}
            accessibilityRole="button"
            accessibilityLabel="Retry loading calendars"
            onPress={handleRetry}
            style={styles.retryButton}
          >
            <Text style={[typography.bodySemibold, { color: colors.accentText }]}>
              Try again
            </Text>
          </Pressable>
        </View>
      ) : writableLocal.length === 0 ? (
        <View
          testID={`${testID}-empty`}
          accessibilityRole="alert"
          style={[
            styles.statusRow,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <CircleAlert size={16} color={colors.textMuted} />
          <Text style={[typography.body, styles.statusText, { color: colors.textSecondary }]}>
            No writable local calendar is available.
          </Text>
        </View>
      ) : (
        <Pressable
          testID={`${testID}-trigger`}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={
            selectedCalendar
              ? `${label}: ${selectedCalendar.name}`
              : `${label}: Select calendar`
          }
          accessibilityState={{ disabled, expanded: modalOpen }}
          onPress={() => setModalOpen(true)}
          style={({ pressed }) => [
            styles.trigger,
            {
              backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: radii.sm,
              opacity: disabled ? 0.55 : 1,
            },
          ]}
        >
          <View style={styles.triggerLeft}>
            {selectedCalendar ? (
              <View
                testID={`${testID}-swatch`}
                style={[
                  styles.swatch,
                  { backgroundColor: safeSwatchColor(selectedCalendar.color) },
                ]}
              />
            ) : null}
            <Text
              numberOfLines={1}
              style={[typography.bodyMedium, styles.triggerText, { color: colors.textPrimary }]}
            >
              {selectedCalendar?.name ?? 'Select calendar'}
            </Text>
          </View>
          <ChevronDown size={16} color={colors.textSecondary} />
        </Pressable>
      )}

      <Modal
        visible={modalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setModalOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            testID={`${testID}-backdrop`}
            accessibilityRole="button"
            accessibilityLabel="Close calendar picker"
            onPress={() => setModalOpen(false)}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />

          <View
            testID={`${testID}-sheet`}
            style={[
              styles.sheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.md,
                paddingBottom: Math.max(insets.bottom, 12),
              },
            ]}
          >
            <View
              style={[
                styles.sheetHeader,
                { borderBottomColor: colors.borderHairline },
              ]}
            >
              <Text style={[typography.heading, { color: colors.textPrimary }]}>
                Choose calendar
              </Text>
              <Pressable
                testID={`${testID}-close`}
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={() => setModalOpen(false)}
                style={styles.closeButton}
              >
                <X size={18} color={colors.textSecondary} />
              </Pressable>
            </View>

            <FlatList
              data={writableLocal}
              keyExtractor={(item) => item.id}
              bounces={false}
              removeClippedSubviews={false}
              renderItem={({ item, index }) => {
                const isSelected = item.id === selectedCalendar?.id;
                const isLast = index === writableLocal.length - 1;
                return (
                  <Pressable
                    testID={`${testID}-option-${item.id}`}
                    accessibilityRole="radio"
                    accessibilityLabel={item.name}
                    accessibilityState={{ selected: isSelected }}
                    onPress={() => handleSelect(item)}
                    style={({ pressed }) => [
                      styles.optionRow,
                      !isLast && {
                        borderBottomWidth: chromeMetrics.hairlineWidth,
                        borderBottomColor: colors.borderHairline,
                      },
                      {
                        backgroundColor: isSelected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : 'transparent',
                      },
                    ]}
                  >
                    <View
                      testID={`${testID}-option-swatch-${item.id}`}
                      style={[
                        styles.swatch,
                        { backgroundColor: safeSwatchColor(item.color) },
                      ]}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        isSelected ? typography.bodySemibold : typography.body,
                        styles.optionLabel,
                        { color: isSelected ? colors.accentText : colors.textPrimary },
                      ]}
                    >
                      {item.name}
                    </Text>
                    {isSelected ? (
                      <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                    ) : null}
                  </Pressable>
                );
              }}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 6,
  },
  fieldLabel: {
    marginBottom: 2,
  },
  trigger: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  triggerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  triggerText: {
    flex: 1,
    minWidth: 0,
  },
  swatch: {
    width: 12,
    height: 12,
    borderRadius: 6,
    flexShrink: 0,
  },
  statusRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusText: {
    flex: 1,
  },
  retryButton: {
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  sheet: {
    borderWidth: 1,
    maxHeight: '70%',
    overflow: 'hidden',
  },
  sheetHeader: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  optionRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  optionLabel: {
    flex: 1,
    minWidth: 0,
  },
});
