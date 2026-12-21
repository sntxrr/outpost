import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, CircleAlert } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { SwipeDismissSheet, SwipeDismissSheetFlatList } from '../surfaces/SwipeDismissSheet';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import {
  fetchCalendars,
  filterWritableCalendars,
  filterWritableLocalCalendars,
  persistInviteCalendarChoice,
  resolveDefaultInviteCalendarId,
  type InviteCalendarPreferenceStore,
  type PersistInviteCalendarResult,
} from './calendars';
import type { CalendarResource } from './types';

export type WritableCalendarScope = 'local' | 'all';

export interface WritableCalendarAutomaticOption {
  /** Label shown for the automatic choice (default `'Automatic'`). */
  readonly label?: string;
  /** Optional subtitle below the automatic option (e.g. `'Uses Personal (first visible writable calendar)'`). */
  readonly description?: string | null;
}

export interface WritableCalendarPickerSheetProps {
  readonly visible: boolean;
  readonly calendars: readonly CalendarResource[];
  /** Selected calendar ID, or `''` / `null` when Automatic is selected. */
  readonly selectedId?: string | null;
  /**
   * Which writable calendars to include:
   * - `'local'` (default): writable Outpost-hosted local calendars (`filterWritableLocalCalendars`)
   * - `'all'`: all writable calendars, both local and synced (`filterWritableCalendars`)
   */
  readonly scope?: WritableCalendarScope;
  /** Prepends an explicit Automatic option (used by Calendar Settings). */
  readonly automaticOption?: boolean | WritableCalendarAutomaticOption;
  /** Show a `"Synced"` label on synced writable calendars (defaults to `scope === 'all'`). */
  readonly showSyncedBadge?: boolean;
  readonly title?: string;
  readonly onSelect: (calendar: CalendarResource) => void;
  readonly onSelectAutomatic?: () => void;
  readonly onDismiss: () => void;
  readonly backdropAccessibilityLabel?: string;
  readonly testID?: string;
}

export interface WritableCalendarPickerProps {
  /** Selected calendar ID (controlled). Defaults to `mailInviteCalendarId` or first eligible calendar. */
  readonly value?: string | null;
  /** Called when the user picks a calendar or when the initial default resolves. */
  readonly onChange: (calendarId: string, calendar: CalendarResource) => void;
  /**
   * Which writable calendars to include:
   * - `'local'` (default): writable local calendars (Mail Compose invites, incoming `.ics` Invite Cards)
   * - `'all'`: all writable local & synced calendars (Calendar Quick Create, Event Editor, Settings)
   */
  readonly scope?: WritableCalendarScope;
  /** Optional `"Automatic"` row prepended to the picker (used by Calendar Settings). */
  readonly automaticOption?: boolean | WritableCalendarAutomaticOption;
  /** Called when the user chooses the Automatic option. */
  readonly onSelectAutomatic?: () => void;
  /**
   * Whether to notify `onChange` once when an initial default calendar resolves for an
   * empty/invalid `value`. Defaults to `true` unless `automaticOption` is enabled.
   */
  readonly autoSelectDefault?: boolean;
  /** Show a `"Synced"` badge next to synced writable calendars. Defaults to `scope === 'all'`. */
  readonly showSyncedBadge?: boolean;
  /** Heading displayed inside the picker sheet. Defaults to `"Choose calendar"`. */
  readonly sheetTitle?: string;
  /** Custom empty-state message when no eligible writable calendars exist. */
  readonly emptyMessage?: string;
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
  /**
   * Persist choice to `mail_invite_calendar_id` (and `localStore`) on selection.
   * Defaults to `true` for `scope === 'local'` and `false` for `scope === 'all'`.
   */
  readonly persistChoice?: boolean;
  /** Optional callback notified once persistence finishes. */
  readonly onPersisted?: (result: PersistInviteCalendarResult) => void;
  /** Field label displayed above the trigger. Defaults to `"Calendar"`. */
  readonly label?: string | null;
  readonly disabled?: boolean;
  readonly testID?: string;
}

const DEFAULT_SWATCH_COLOR = '#3b82f6';

export function safeSwatchColor(color?: string | null): string {
  const trimmed = color?.trim() ?? '';
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : DEFAULT_SWATCH_COLOR;
}

function normalizeAutomaticOption(
  automaticOption: boolean | WritableCalendarAutomaticOption | undefined,
): { readonly label: string; readonly description: string | null } | null {
  if (!automaticOption) {
    return null;
  }
  if (automaticOption === true) {
    return { label: 'Automatic', description: null };
  }
  return {
    label: automaticOption.label?.trim() || 'Automatic',
    description: automaticOption.description ?? null,
  };
}

function filterByScope(
  calendars: readonly CalendarResource[],
  scope: WritableCalendarScope,
): CalendarResource[] {
  return scope === 'all'
    ? filterWritableCalendars(calendars)
    : filterWritableLocalCalendars(calendars);
}

type PickerSheetRow =
  | {
      readonly kind: 'automatic';
      readonly key: '__automatic__';
      readonly label: string;
      readonly description: string | null;
    }
  | {
      readonly kind: 'calendar';
      readonly key: string;
      readonly calendar: CalendarResource;
    };

/**
 * Shared swipe-dismissible writable calendar picker sheet (zero raw `<Modal>`).
 * Used directly by `WritableCalendarPicker` and by custom triggers such as
 * Settings' default-calendar `SurfaceRow`.
 */
export function WritableCalendarPickerSheet({
  visible,
  calendars,
  selectedId,
  scope = 'local',
  automaticOption,
  showSyncedBadge,
  title = 'Choose calendar',
  onSelect,
  onSelectAutomatic,
  onDismiss,
  backdropAccessibilityLabel = 'Close calendar picker',
  testID = 'writable-calendar-picker',
}: WritableCalendarPickerSheetProps) {
  const { theme } = useTheme();
  const { colors, chromeMetrics, typography } = theme;

  const eligible = useMemo(() => filterByScope(calendars, scope), [calendars, scope]);
  const resolvedAuto = useMemo(
    () => normalizeAutomaticOption(automaticOption),
    [automaticOption],
  );
  const resolvedShowSyncedBadge = showSyncedBadge ?? scope === 'all';

  const rows = useMemo<readonly PickerSheetRow[]>(() => {
    const calendarRows: PickerSheetRow[] = eligible.map((calendar) => ({
      kind: 'calendar',
      key: calendar.id,
      calendar,
    }));
    if (!resolvedAuto) {
      return calendarRows;
    }
    return [
      {
        kind: 'automatic',
        key: '__automatic__',
        label: resolvedAuto.label,
        description: resolvedAuto.description,
      },
      ...calendarRows,
    ];
  }, [eligible, resolvedAuto]);

  const matchedCalendar = useMemo(
    () => (selectedId ? eligible.find((cal) => cal.id === selectedId) ?? null : null),
    [eligible, selectedId],
  );

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      maxHeightRatio={0.7}
      backdropAccessibilityLabel={backdropAccessibilityLabel}
      testID={`${testID}-modal`}
      sheetTestID={`${testID}-sheet`}
    >
      <View
        style={[
          styles.sheetHeader,
          { borderBottomColor: colors.borderHairline },
        ]}
      >
        <Text
          accessibilityRole="header"
          style={[typography.heading, { color: colors.textPrimary }]}
        >
          {title}
        </Text>
      </View>

      <SwipeDismissSheetFlatList
        data={rows}
        keyExtractor={(item) => item.key}
        bounces={false}
        removeClippedSubviews={false}
        style={styles.list}
        renderItem={({ item, index }) => {
          const isLast = index === rows.length - 1;

          if (item.kind === 'automatic') {
            const isSelected = !matchedCalendar;
            return (
              <Pressable
                testID={`${testID}-option-automatic`}
                accessibilityRole="radio"
                accessibilityLabel={item.label}
                accessibilityState={{ selected: isSelected }}
                onPress={() => {
                  onSelectAutomatic?.();
                  onDismiss();
                }}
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
                <View style={styles.optionTextColumn}>
                  <Text
                    numberOfLines={1}
                    style={[
                      isSelected ? typography.bodySemibold : typography.body,
                      { color: isSelected ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {item.label}
                  </Text>
                  {item.description ? (
                    <Text
                      numberOfLines={2}
                      style={[typography.caption, { color: colors.textMuted }]}
                    >
                      {item.description}
                    </Text>
                  ) : null}
                </View>
                {isSelected ? (
                  <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                ) : null}
              </Pressable>
            );
          }

          const calendar = item.calendar;
          const isSelected = calendar.id === matchedCalendar?.id;
          return (
            <Pressable
              testID={`${testID}-option-${calendar.id}`}
              accessibilityRole="radio"
              accessibilityLabel={calendar.name}
              accessibilityState={{ selected: isSelected }}
              onPress={() => {
                onSelect(calendar);
                onDismiss();
              }}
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
                testID={`${testID}-option-swatch-${calendar.id}`}
                style={[
                  styles.swatch,
                  { backgroundColor: safeSwatchColor(calendar.color) },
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
                {calendar.name}
              </Text>
              {resolvedShowSyncedBadge && calendar.sync_connection_id ? (
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  Synced
                </Text>
              ) : null}
              {isSelected ? (
                <Check size={16} color={colors.accentText} strokeWidth={2.2} />
              ) : null}
            </Pressable>
          );
        }}
      />
    </SwipeDismissSheet>
  );
}

/**
 * Unified native writable Calendar picker shared across Mail Compose invites
 * (`scope="local"`), incoming `.ics` Invite Cards (`scope="local"`), Calendar
 * Quick Create / Event Editor (`scope="all"`), and Calendar Settings
 * (`scope="all"` + `automaticOption`).
 */
export function WritableCalendarPicker({
  value,
  onChange,
  scope = 'local',
  automaticOption,
  onSelectAutomatic,
  autoSelectDefault,
  showSyncedBadge,
  sheetTitle = 'Choose calendar',
  emptyMessage,
  apiClient,
  calendars: providedCalendars,
  mailInviteCalendarId,
  calendarDefaultId,
  preferencesEtag,
  queryClient,
  localStore,
  persistChoice,
  onPersisted,
  label = 'Calendar',
  disabled = false,
  testID = 'writable-calendar-picker',
}: WritableCalendarPickerProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;

  const resolvedAutoOption = useMemo(
    () => normalizeAutomaticOption(automaticOption),
    [automaticOption],
  );
  const resolvedPersistChoice = persistChoice ?? scope === 'local';
  const resolvedAutoSelectDefault = autoSelectDefault ?? !resolvedAutoOption;
  const resolvedShowSyncedBadge = showSyncedBadge ?? scope === 'all';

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
  const storedLocalId =
    localStore && localStoreResult.store === localStore ? localStoreResult.value : null;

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
  const eligibleCalendars = useMemo(
    () => filterByScope(rawCalendars, scope),
    [rawCalendars, scope],
  );

  const activeSelectedId = value !== undefined ? value : internalSelectedId;

  const effectiveSelectedId = useMemo(() => {
    if (resolvedAutoOption) {
      if (!activeSelectedId) {
        return null;
      }
      return eligibleCalendars.some((cal) => cal.id === activeSelectedId)
        ? activeSelectedId
        : null;
    }

    if (scope === 'local') {
      return resolveDefaultInviteCalendarId(eligibleCalendars, {
        selectedId: activeSelectedId,
        mailInviteCalendarId: mailInviteCalendarId ?? storedLocalId,
        calendarDefaultId,
      });
    }

    const candidates = [activeSelectedId, calendarDefaultId];
    for (const candidate of candidates) {
      if (candidate && eligibleCalendars.some((cal) => cal.id === candidate)) {
        return candidate;
      }
    }
    return eligibleCalendars.find((cal) => !cal.hidden)?.id ?? eligibleCalendars[0]?.id ?? null;
  }, [
    resolvedAutoOption,
    activeSelectedId,
    eligibleCalendars,
    scope,
    mailInviteCalendarId,
    storedLocalId,
    calendarDefaultId,
  ]);

  const selectedCalendar = useMemo(
    () => eligibleCalendars.find((cal) => cal.id === effectiveSelectedId) ?? null,
    [eligibleCalendars, effectiveSelectedId],
  );

  // Notify caller once when a default calendar resolves and no valid value was provided.
  // Wait until localStore.read() completes so persisted preferences win over synchronous defaults.
  useEffect(() => {
    if (!resolvedAutoSelectDefault || loadState !== 'ready' || !localStoreReady || !selectedCalendar) {
      return;
    }
    const currentValueValid = Boolean(
      value && eligibleCalendars.some((cal) => cal.id === value),
    );
    if (!currentValueValid && lastNotifiedDefaultRef.current !== selectedCalendar.id) {
      lastNotifiedDefaultRef.current = selectedCalendar.id;
      onChangeRef.current(selectedCalendar.id, selectedCalendar);
    }
  }, [
    resolvedAutoSelectDefault,
    loadState,
    localStoreReady,
    selectedCalendar,
    value,
    eligibleCalendars,
  ]);

  const handleSelect = useCallback(
    (calendar: CalendarResource) => {
      setInternalSelectedId(calendar.id);
      lastNotifiedDefaultRef.current = calendar.id;
      onChange(calendar.id, calendar);

      if (resolvedPersistChoice) {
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
    [
      onChange,
      resolvedPersistChoice,
      apiClient,
      preferencesEtag,
      queryClient,
      localStore,
      onPersisted,
    ],
  );

  const handleSelectAutomatic = useCallback(() => {
    setInternalSelectedId('');
    onSelectAutomatic?.();
  }, [onSelectAutomatic]);

  const handleRetry = useCallback(() => {
    setReloadToken((n) => n + 1);
  }, []);

  const resolvedEmptyMessage =
    emptyMessage ??
    (scope === 'all'
      ? 'No writable calendar is available.'
      : 'No writable local calendar is available.');

  const triggerText = selectedCalendar
    ? selectedCalendar.name
    : resolvedAutoOption
      ? resolvedAutoOption.label
      : 'Select calendar';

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
      ) : eligibleCalendars.length === 0 && !resolvedAutoOption ? (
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
            {resolvedEmptyMessage}
          </Text>
        </View>
      ) : (
        <Pressable
          testID={`${testID}-trigger`}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={label ? `${label}: ${triggerText}` : triggerText}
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
              {triggerText}
            </Text>
            {resolvedShowSyncedBadge && selectedCalendar?.sync_connection_id ? (
              <Text style={[typography.micro, { color: colors.textMuted }]}>Synced</Text>
            ) : null}
          </View>
          <ChevronDown size={16} color={colors.textSecondary} />
        </Pressable>
      )}

      <WritableCalendarPickerSheet
        visible={modalOpen}
        calendars={rawCalendars}
        selectedId={selectedCalendar?.id ?? null}
        scope={scope}
        automaticOption={automaticOption}
        showSyncedBadge={resolvedShowSyncedBadge}
        title={sheetTitle}
        onSelect={handleSelect}
        onSelectAutomatic={handleSelectAutomatic}
        onDismiss={() => setModalOpen(false)}
        testID={testID}
      />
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
  sheetHeader: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  list: {
    flexGrow: 0,
  },
  optionRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  optionTextColumn: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  optionLabel: {
    flex: 1,
    minWidth: 0,
  },
});
