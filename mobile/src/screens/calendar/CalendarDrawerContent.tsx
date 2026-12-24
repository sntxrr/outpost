import {
  AlertTriangle,
  Cake,
  Check,
  CheckSquare,
  Lock,
  MoreHorizontal,
  Palette,
  Pencil,
  Plus,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import type { CalendarResource } from '@/calendar-primitives';
import { useTheme } from '@/theme';

import {
  BIRTHDAYS_CALENDAR_COLOR,
  CALENDAR_COLOR_PALETTE,
  TASKS_CALENDAR_COLOR,
  nextCalendarColor,
  syncAttentionReason,
  syncConnectionNeedsAttention,
  type CalendarSyncConnection,
} from './calendar-projection';

type CalendarFormState =
  | { readonly mode: 'create'; readonly name: string; readonly color: string }
  | {
      readonly mode: 'edit-local';
      readonly calendar: CalendarResource;
      readonly name: string;
      readonly color: string;
    }
  | {
      readonly mode: 'edit-color';
      readonly calendar: CalendarResource;
      readonly color: string;
    }
  | { readonly mode: 'confirm-delete'; readonly calendar: CalendarResource }
  | null;

export interface CalendarDrawerContentProps {
  readonly calendars: readonly CalendarResource[];
  readonly syncConnections?: readonly CalendarSyncConnection[];
  readonly birthdaysEnabled?: boolean;
  readonly showBirthdays: boolean;
  readonly tasksEnabled?: boolean;
  readonly showTasks: boolean;
  readonly inTrash: boolean;
  readonly trashRetentionDays?: number;
  readonly busy?: boolean;
  readonly isOffline?: boolean;
  readonly pendingCalendarIds?: ReadonlySet<string>;
  readonly pendingBuiltInVisibility?: boolean;
  readonly errorMessage?: string | null;
  readonly onToggleCalendar: (calendar: CalendarResource) => void | Promise<void>;
  readonly onToggleBirthdays: () => void | Promise<void>;
  readonly onToggleTasks: () => void | Promise<void>;
  readonly onCreateCalendar?: (input: {
    readonly name: string;
    readonly color: string;
  }) => boolean | void | Promise<boolean | void>;
  readonly onUpdateCalendar?: (
    calendar: CalendarResource,
    patch: { readonly name?: string; readonly color?: string },
  ) => boolean | void | Promise<boolean | void>;
  readonly onDeleteCalendar?: (calendar: CalendarResource) => boolean | void | Promise<boolean | void>;
  readonly onOpenSyncSettings?: (connectionId?: string) => void;
  readonly onOpenTrash: () => void;
  readonly testID?: string;
}

const ACCOUNT_KINDS = new Set<CalendarSyncConnection['kind']>(['caldav', 'google']);

/**
 * Full Calendar `App Drawer` content (#1118):
 * - Grouped calendars: Local, Synced accounts (with warning icon linking to web Settings
 *   ONLY when `syncConnectionNeedsAttention` is true), Subscriptions, and `"From apps"`
 *   heading for Birthdays and `Tasks calendar` (with lock icons on read-only calendars)
 * - Visibility toggles, 8-swatch Outpost color picker, create/rename/(delete) local calendars
 * - Calendar Trash navigation entry
 */
export function CalendarDrawerContent({
  calendars,
  syncConnections = [],
  birthdaysEnabled = true,
  showBirthdays,
  tasksEnabled = true,
  showTasks,
  inTrash,
  trashRetentionDays = 30,
  busy = false,
  isOffline = false,
  pendingCalendarIds,
  pendingBuiltInVisibility = false,
  errorMessage = null,
  onToggleCalendar,
  onToggleBirthdays,
  onToggleTasks,
  onCreateCalendar,
  onUpdateCalendar,
  onDeleteCalendar,
  onOpenSyncSettings,
  onOpenTrash,
  testID = 'calendar-drawer-content',
}: CalendarDrawerContentProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [expandedCalendarId, setExpandedCalendarId] = useState<string | null>(null);
  const [formState, setFormState] = useState<CalendarFormState>(null);

  const connectionsById = useMemo(() => {
    const map = new Map<string, CalendarSyncConnection>();
    for (const conn of syncConnections) {
      map.set(conn.id, conn);
    }
    return map;
  }, [syncConnections]);

  const { localCalendars, accountSections, fallbackSyncedCalendars, subscriptionCalendars, subscriptionsAttention } =
    useMemo(() => {
      const local: CalendarResource[] = [];
      const syncedByConn = new Map<string, CalendarResource[]>();
      const fallbackSynced: CalendarResource[] = [];
      const subscriptions: CalendarResource[] = [];

      for (const cal of calendars) {
        if (!cal.sync_connection_id) {
          if (cal.read_only) {
            subscriptions.push(cal);
          } else {
            local.push(cal);
          }
          continue;
        }
        const conn = connectionsById.get(cal.sync_connection_id);
        if (conn && conn.kind === 'ical_feed') {
          subscriptions.push(cal);
        } else if (conn && ACCOUNT_KINDS.has(conn.kind)) {
          const list = syncedByConn.get(conn.id) ?? [];
          list.push(cal);
          syncedByConn.set(conn.id, list);
        } else {
          fallbackSynced.push(cal);
        }
      }

      const accounts = syncConnections
        .filter((conn) => ACCOUNT_KINDS.has(conn.kind))
        .map((conn) => ({
          connection: conn,
          calendars: syncedByConn.get(conn.id) ?? [],
          needsAttention: syncConnectionNeedsAttention(conn),
          attentionReason: syncAttentionReason(conn),
        }))
        .filter((entry) => entry.calendars.length > 0 || entry.needsAttention);

      const subConnIds = new Set(
        subscriptions.map((c) => c.sync_connection_id).filter((id): id is string => Boolean(id)),
      );
      const failingSubConns = syncConnections.filter(
        (conn) =>
          (conn.kind === 'ical_feed' && (subConnIds.has(conn.id) || syncConnectionNeedsAttention(conn))) &&
          syncConnectionNeedsAttention(conn),
      );
      const subAttention =
        failingSubConns.length === 0
          ? null
          : {
              connectionId: failingSubConns.length === 1 ? failingSubConns[0]!.id : undefined,
              reason:
                failingSubConns.length === 1
                  ? syncAttentionReason(failingSubConns[0]!)
                  : `${failingSubConns.length} subscriptions need attention`,
            };

      return {
        localCalendars: local,
        accountSections: accounts,
        fallbackSyncedCalendars: fallbackSynced,
        subscriptionCalendars: subscriptions,
        subscriptionsAttention: subAttention,
      };
    }, [calendars, connectionsById, syncConnections]);

  const mutationsDisabled = busy || isOffline;

  const handleSubmitForm = async () => {
    if (!formState || mutationsDisabled) {
      return;
    }
    try {
      if (formState.mode === 'create') {
        const trimmed = formState.name.trim();
        if (!trimmed || !onCreateCalendar) {
          return;
        }
        const ok = await onCreateCalendar({ name: trimmed, color: formState.color });
        if (ok !== false) {
          setFormState(null);
        }
        return;
      }
      if (formState.mode === 'edit-local') {
        const trimmed = formState.name.trim();
        if (!trimmed || !onUpdateCalendar) {
          return;
        }
        const ok = await onUpdateCalendar(formState.calendar, {
          name: trimmed,
          color: formState.color,
        });
        if (ok !== false) {
          setFormState(null);
          setExpandedCalendarId(null);
        }
        return;
      }
      if (formState.mode === 'edit-color') {
        if (!onUpdateCalendar) {
          return;
        }
        const ok = await onUpdateCalendar(formState.calendar, { color: formState.color });
        if (ok !== false) {
          setFormState(null);
          setExpandedCalendarId(null);
        }
        return;
      }
      if (formState.mode === 'confirm-delete') {
        if (!onDeleteCalendar) {
          return;
        }
        const ok = await onDeleteCalendar(formState.calendar);
        if (ok !== false) {
          setFormState(null);
          setExpandedCalendarId(null);
        }
      }
    } catch {
      // Keep the inline form open with the user's input so they can retry or fix it.
    }
  };

  const renderColorSwatches = (selectedColor: string, onSelect: (color: string) => void) => (
    <View style={styles.swatchesGrid} accessibilityRole="radiogroup" accessibilityLabel="Calendar color">
      {CALENDAR_COLOR_PALETTE.map((swatch) => {
        const selected = swatch.color.toLowerCase() === selectedColor.toLowerCase();
        return (
          <Pressable
            key={swatch.color}
            testID={`calendar-drawer-color-swatch-${swatch.color}`}
            onPress={() => onSelect(swatch.color)}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            accessibilityLabel={swatch.name}
            style={[
              styles.colorSwatchOption,
              {
                backgroundColor: swatch.color,
                borderColor: selected ? colors.textPrimary : 'transparent',
              },
            ]}
          >
            {selected ? <Check size={13} color="#ffffff" strokeWidth={2.75} /> : null}
          </Pressable>
        );
      })}
    </View>
  );

  const renderInlineFormCard = (activeForm: NonNullable<CalendarFormState>) => (
    <View
      testID={
        activeForm.mode === 'confirm-delete'
          ? 'calendar-drawer-delete-confirm'
          : 'calendar-drawer-form'
      }
      style={[
        styles.formCard,
        {
          backgroundColor: colors.bgElevated,
          borderColor:
            activeForm.mode === 'confirm-delete' ? colors.statusErr : colors.borderStrong,
          borderRadius: radii.md,
          padding: spacing.md,
          gap: spacing.sm,
        },
      ]}
    >
      <View style={styles.formHeader}>
        <Text style={[typography.secondary, styles.formTitle, { color: colors.textPrimary }]}>
          {activeForm.mode === 'create'
            ? 'New calendar'
            : activeForm.mode === 'edit-local'
              ? `Rename ${activeForm.calendar.name}`
              : activeForm.mode === 'edit-color'
                ? `Color for ${activeForm.calendar.name}`
                : `Move "${activeForm.calendar.name}" to Trash?`}
        </Text>
        <Pressable
          testID="calendar-drawer-form-cancel-icon"
          onPress={() => setFormState(null)}
          accessibilityRole="button"
          accessibilityLabel="Cancel"
          hitSlop={8}
        >
          <X size={16} color={colors.textMuted} strokeWidth={2} />
        </Pressable>
      </View>

      {activeForm.mode === 'create' || activeForm.mode === 'edit-local' ? (
        <TextInput
          testID="calendar-drawer-name-input"
          value={activeForm.name}
          onChangeText={(nextName) => setFormState({ ...activeForm, name: nextName })}
          placeholder="Calendar name"
          placeholderTextColor={colors.textMuted}
          maxLength={128}
          style={[
            typography.secondary,
            styles.textInput,
            {
              color: colors.textPrimary,
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: radii.sm,
            },
          ]}
        />
      ) : null}

      {activeForm.mode === 'create' ||
      activeForm.mode === 'edit-local' ||
      activeForm.mode === 'edit-color'
        ? renderColorSwatches(activeForm.color, (nextColor) =>
            setFormState({ ...activeForm, color: nextColor }),
          )
        : null}

      {activeForm.mode === 'confirm-delete' ? (
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          {`This calendar and its events will move to Trash for ${trashRetentionDays} days. You can restore them together from Trash.`}
        </Text>
      ) : null}

      <View style={styles.formActions}>
        <Pressable
          testID="calendar-drawer-form-cancel"
          onPress={() => setFormState(null)}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.formBtn,
            {
              borderRadius: radii.sm,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.textPrimary }]}>Cancel</Text>
        </Pressable>
        <Pressable
          testID="calendar-drawer-form-submit"
          disabled={
            mutationsDisabled ||
            ((activeForm.mode === 'create' || activeForm.mode === 'edit-local') &&
              !activeForm.name.trim())
          }
          onPress={() => void handleSubmitForm()}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.formBtn,
            {
              borderRadius: radii.sm,
              borderColor:
                activeForm.mode === 'confirm-delete' ? colors.statusErr : colors.accent,
              backgroundColor:
                activeForm.mode === 'confirm-delete' ? colors.statusErr : colors.accent,
              opacity: pressed ? 0.85 : mutationsDisabled ? 0.5 : 1,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
            {activeForm.mode === 'confirm-delete' ? 'Move to Trash' : 'Save'}
          </Text>
        </Pressable>
      </View>
    </View>
  );

  const renderCalendarRow = (calendar: CalendarResource, isLocal: boolean) => {
    const visible = !calendar.hidden;
    const isExpanded = expandedCalendarId === calendar.id;
    const swatchColor = calendar.color || colors.accent;
    const canManage = Boolean(onUpdateCalendar || (isLocal && onDeleteCalendar));
    const toggleDisabled = mutationsDisabled || Boolean(pendingCalendarIds?.has(calendar.id));
    const inlineFormForRow =
      formState && formState.mode !== 'create' && formState.calendar.id === calendar.id
        ? formState
        : null;

    return (
      <View
        key={calendar.id}
        testID={`calendar-drawer-row-${calendar.id}`}
        style={styles.calendarRowGroup}
      >
        <View style={styles.calendarRow}>
          <Pressable
            testID={`calendar-drawer-cal-${calendar.id}`}
            onPress={() => void onToggleCalendar(calendar)}
            disabled={toggleDisabled}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: visible, disabled: toggleDisabled }}
            accessibilityLabel={`${calendar.name}${calendar.read_only ? ', read only' : ''}`}
            style={({ pressed }) => [
              styles.calendarRowToggle,
              { borderRadius: radii.sm, opacity: toggleDisabled ? 0.55 : 1 },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <View
              style={[
                styles.checkboxSwatch,
                {
                  borderColor: swatchColor,
                  backgroundColor: visible ? swatchColor : 'transparent',
                },
              ]}
            >
              {visible ? <Check size={11} color="#ffffff" strokeWidth={2.5} /> : null}
            </View>
            <Text
              numberOfLines={1}
              style={[typography.secondary, styles.calendarName, { color: colors.textPrimary }]}
            >
              {calendar.name}
            </Text>
          </Pressable>

          {calendar.read_only ? (
            <View
              testID={`calendar-drawer-lock-${calendar.id}`}
              accessibilityLabel={`${calendar.name} is read only`}
              style={styles.lockWrap}
            >
              <Lock size={13} color={colors.textMuted} strokeWidth={1.85} />
            </View>
          ) : null}

          {canManage ? (
            <Pressable
              testID={`calendar-drawer-actions-${calendar.id}`}
              onPress={() =>
                setExpandedCalendarId((prev) => (prev === calendar.id ? null : calendar.id))
              }
              accessibilityRole="button"
              accessibilityLabel={`Options for ${calendar.name}`}
              style={({ pressed }) => [
                styles.iconActionBtn,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <MoreHorizontal size={16} color={colors.textMuted} strokeWidth={1.9} />
            </Pressable>
          ) : null}
        </View>

        {isExpanded ? (
          <View
            testID={`calendar-drawer-actions-menu-${calendar.id}`}
            style={[
              styles.inlineActionRow,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          >
            {isLocal && onUpdateCalendar ? (
              <Pressable
                testID={`calendar-drawer-edit-${calendar.id}`}
                disabled={mutationsDisabled}
                onPress={() =>
                  setFormState({
                    mode: 'edit-local',
                    calendar,
                    name: calendar.name,
                    color: swatchColor,
                  })
                }
                accessibilityRole="button"
                accessibilityLabel={`Rename ${calendar.name}`}
                style={({ pressed }) => [
                  styles.inlineActionChip,
                  { borderRadius: radii.xs, opacity: mutationsDisabled ? 0.5 : 1 },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Pencil size={13} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.textPrimary }]}>Rename</Text>
              </Pressable>
            ) : null}

            {onUpdateCalendar ? (
              <Pressable
                testID={`calendar-drawer-color-${calendar.id}`}
                disabled={mutationsDisabled}
                onPress={() =>
                  setFormState({
                    mode: 'edit-color',
                    calendar,
                    color: swatchColor,
                  })
                }
                accessibilityRole="button"
                accessibilityLabel={`Change color for ${calendar.name}`}
                style={({ pressed }) => [
                  styles.inlineActionChip,
                  { borderRadius: radii.xs, opacity: mutationsDisabled ? 0.5 : 1 },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Palette size={13} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.textPrimary }]}>Color</Text>
              </Pressable>
            ) : null}

            {isLocal && onDeleteCalendar ? (
              <Pressable
                testID={`calendar-drawer-delete-${calendar.id}`}
                disabled={mutationsDisabled}
                onPress={() => setFormState({ mode: 'confirm-delete', calendar })}
                accessibilityRole="button"
                accessibilityLabel={`Move ${calendar.name} to Trash`}
                style={({ pressed }) => [
                  styles.inlineActionChip,
                  { borderRadius: radii.xs, opacity: mutationsDisabled ? 0.5 : 1 },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.statusErr }]}>Move to Trash</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {inlineFormForRow ? renderInlineFormCard(inlineFormForRow) : null}
      </View>
    );
  };

  return (
    <ScrollView
      testID={testID}
      style={styles.scroll}
      contentContainerStyle={[styles.content, { padding: spacing.md, gap: spacing.md }]}
      showsVerticalScrollIndicator={false}
    >
      {isOffline ? (
        <View
          testID="calendar-drawer-offline"
          style={[
            styles.offlineBanner,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <WifiOff size={14} color={colors.textMuted} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            Connect to manage calendars or change visibility.
          </Text>
        </View>
      ) : null}

      {errorMessage ? (
        <View
          testID="calendar-drawer-error"
          accessibilityRole="alert"
          style={[
            styles.noticeBox,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.statusErr,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.statusErr }]}>{errorMessage}</Text>
        </View>
      ) : null}

      {/* Local calendars section */}
      <View style={styles.section} testID="calendar-drawer-section-local">
        <View style={styles.sectionHeader}>
          <Text style={[typography.caption, styles.sectionTitle, { color: colors.textMuted }]}>
            Local
          </Text>
          {onCreateCalendar ? (
            <Pressable
              testID="calendar-drawer-new-calendar"
              disabled={mutationsDisabled}
              onPress={() =>
                setFormState({
                  mode: 'create',
                  name: '',
                  color: nextCalendarColor(calendars.map((c) => c.color)),
                })
              }
              accessibilityRole="button"
              accessibilityLabel="New local calendar"
              style={({ pressed }) => [
                styles.iconActionBtn,
                { borderRadius: radii.sm, opacity: mutationsDisabled ? 0.45 : 1 },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <Plus size={15} color={colors.textSecondary} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>
        {formState?.mode === 'create' ? renderInlineFormCard(formState) : null}
        {localCalendars.length === 0 ? (
          <Text style={[typography.caption, styles.emptySectionHint, { color: colors.textMuted }]}>
            No local calendars
          </Text>
        ) : (
          localCalendars.map((cal) => renderCalendarRow(cal, true))
        )}
      </View>

      {/* Synced account sections (with warning icon ONLY when sync needs attention) */}
      {accountSections.map(({ connection, calendars: accountCalendars, needsAttention, attentionReason }) => (
        <View
          key={connection.id}
          style={styles.section}
          testID={`calendar-drawer-section-account-${connection.id}`}
        >
          <View style={styles.sectionHeader}>
            <Text
              numberOfLines={1}
              style={[typography.caption, styles.sectionTitle, { color: colors.textMuted }]}
            >
              {connection.name}
            </Text>
            {needsAttention ? (
              onOpenSyncSettings ? (
                <Pressable
                  testID={`calendar-drawer-sync-warning-${connection.id}`}
                  onPress={() => onOpenSyncSettings(connection.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`Sync needs attention for ${connection.name}: ${attentionReason}. Open web Settings.`}
                  style={({ pressed }) => [
                    styles.iconActionBtn,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <AlertTriangle size={15} color={colors.statusWarn} strokeWidth={2} />
                </Pressable>
              ) : (
                <View
                  testID={`calendar-drawer-sync-warning-${connection.id}`}
                  accessibilityLabel={`Sync needs attention for ${connection.name}: ${attentionReason}`}
                  style={styles.iconActionBtn}
                >
                  <AlertTriangle size={15} color={colors.statusWarn} strokeWidth={2} />
                </View>
              )
            ) : null}
          </View>
          {accountCalendars.map((cal) => renderCalendarRow(cal, false))}
        </View>
      ))}

      {/* Fallback Synced accounts section when syncConnections aren't loaded yet */}
      {fallbackSyncedCalendars.length > 0 ? (
        <View style={styles.section} testID="calendar-drawer-section-synced">
          <View style={styles.sectionHeader}>
            <Text style={[typography.caption, styles.sectionTitle, { color: colors.textMuted }]}>
              Synced accounts
            </Text>
          </View>
          {fallbackSyncedCalendars.map((cal) => renderCalendarRow(cal, false))}
        </View>
      ) : null}

      {/* Subscriptions section */}
      {subscriptionCalendars.length > 0 ? (
        <View style={styles.section} testID="calendar-drawer-section-subscriptions">
          <View style={styles.sectionHeader}>
            <Text style={[typography.caption, styles.sectionTitle, { color: colors.textMuted }]}>
              Subscriptions
            </Text>
            {subscriptionsAttention ? (
              onOpenSyncSettings ? (
                <Pressable
                  testID="calendar-drawer-subscriptions-warning"
                  onPress={() => onOpenSyncSettings(subscriptionsAttention.connectionId)}
                  accessibilityRole="button"
                  accessibilityLabel={`Sync needs attention for Subscriptions: ${subscriptionsAttention.reason}. Open web Settings.`}
                  style={({ pressed }) => [
                    styles.iconActionBtn,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <AlertTriangle size={15} color={colors.statusWarn} strokeWidth={2} />
                </Pressable>
              ) : (
                <View
                  testID="calendar-drawer-subscriptions-warning"
                  accessibilityLabel={`Sync needs attention for Subscriptions: ${subscriptionsAttention.reason}`}
                  style={styles.iconActionBtn}
                >
                  <AlertTriangle size={15} color={colors.statusWarn} strokeWidth={2} />
                </View>
              )
            ) : null}
          </View>
          {subscriptionCalendars.map((cal) => renderCalendarRow(cal, false))}
        </View>
      ) : null}

      {/* "From apps" heading for Birthdays and Tasks calendar */}
      {birthdaysEnabled || tasksEnabled ? (
        <View style={styles.section} testID="calendar-drawer-section-from-apps">
          <View style={styles.sectionHeader}>
            <Text style={[typography.caption, styles.sectionTitle, { color: colors.textMuted }]}>
              From apps
            </Text>
          </View>

          {birthdaysEnabled ? (
            <View style={styles.calendarRow}>
              <Pressable
                testID="calendar-drawer-builtin-birthdays"
                onPress={() => void onToggleBirthdays()}
                disabled={mutationsDisabled || pendingBuiltInVisibility}
                accessibilityRole="checkbox"
                accessibilityState={{
                  checked: showBirthdays,
                  disabled: mutationsDisabled || pendingBuiltInVisibility,
                }}
                accessibilityLabel="Birthdays, read only"
                style={({ pressed }) => [
                  styles.calendarRowToggle,
                  {
                    borderRadius: radii.sm,
                    opacity: mutationsDisabled || pendingBuiltInVisibility ? 0.55 : 1,
                  },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <View
                  style={[
                    styles.checkboxSwatch,
                    {
                      borderColor: BIRTHDAYS_CALENDAR_COLOR,
                      backgroundColor: showBirthdays ? BIRTHDAYS_CALENDAR_COLOR : 'transparent',
                    },
                  ]}
                >
                  {showBirthdays ? <Check size={11} color="#ffffff" strokeWidth={2.5} /> : null}
                </View>
                <Cake size={15} color={BIRTHDAYS_CALENDAR_COLOR} strokeWidth={1.9} />
                <Text
                  numberOfLines={1}
                  style={[typography.secondary, styles.calendarName, { color: colors.textPrimary }]}
                >
                  Birthdays
                </Text>
              </Pressable>
              <View
                testID="calendar-drawer-lock-birthdays"
                accessibilityLabel="Birthdays is read only"
                style={styles.lockWrap}
              >
                <Lock size={13} color={colors.textMuted} strokeWidth={1.85} />
              </View>
            </View>
          ) : null}

          {tasksEnabled ? (
            <View style={styles.calendarRow}>
              <Pressable
                testID="calendar-drawer-builtin-tasks"
                onPress={() => void onToggleTasks()}
                disabled={mutationsDisabled || pendingBuiltInVisibility}
                accessibilityRole="checkbox"
                accessibilityState={{
                  checked: showTasks,
                  disabled: mutationsDisabled || pendingBuiltInVisibility,
                }}
                accessibilityLabel="Tasks calendar, read only"
                style={({ pressed }) => [
                  styles.calendarRowToggle,
                  {
                    borderRadius: radii.sm,
                    opacity: mutationsDisabled || pendingBuiltInVisibility ? 0.55 : 1,
                  },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <View
                  style={[
                    styles.checkboxSwatch,
                    {
                      borderColor: TASKS_CALENDAR_COLOR,
                      backgroundColor: showTasks ? TASKS_CALENDAR_COLOR : 'transparent',
                    },
                  ]}
                >
                  {showTasks ? <Check size={11} color="#ffffff" strokeWidth={2.5} /> : null}
                </View>
                <CheckSquare size={15} color={TASKS_CALENDAR_COLOR} strokeWidth={1.9} />
                <Text
                  numberOfLines={1}
                  style={[typography.secondary, styles.calendarName, { color: colors.textPrimary }]}
                >
                  Tasks calendar
                </Text>
              </Pressable>
              <View
                testID="calendar-drawer-lock-tasks"
                accessibilityLabel="Tasks calendar is read only"
                style={styles.lockWrap}
              >
                <Lock size={13} color={colors.textMuted} strokeWidth={1.85} />
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Calendar Trash navigation entry */}
      <View style={[styles.trashSection, { borderTopColor: colors.borderHairline }]}>
        <Pressable
          testID="calendar-drawer-trash"
          onPress={onOpenTrash}
          accessibilityRole="button"
          accessibilityState={{ selected: inTrash }}
          accessibilityLabel="Calendar Trash"
          style={({ pressed }) => [
            styles.trashRow,
            {
              borderRadius: radii.sm,
              backgroundColor: inTrash
                ? colors.bgSubtle
                : pressed
                  ? colors.bgHover
                  : 'transparent',
            },
          ]}
        >
          <Trash2
            size={16}
            color={inTrash ? colors.accentText : colors.textSecondary}
            strokeWidth={1.85}
          />
          <Text
            style={[
              typography.secondary,
              {
                color: inTrash ? colors.accentText : colors.textPrimary,
                fontWeight: inTrash ? '600' : '500',
              },
            ]}
          >
            Trash
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  content: {
    paddingBottom: 24,
  },
  noticeBox: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  formCard: {
    borderWidth: 1,
  },
  formHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  formTitle: {
    fontWeight: '600',
    flex: 1,
  },
  textInput: {
    borderWidth: 1,
    minHeight: 38,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  swatchesGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingVertical: 2,
  },
  colorSwatchOption: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  formActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    paddingTop: 2,
  },
  formBtn: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  section: {
    gap: 2,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 28,
    paddingHorizontal: 4,
  },
  sectionTitle: {
    fontWeight: '600',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
    flex: 1,
  },
  emptySectionHint: {
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  calendarRowGroup: {
    gap: 4,
  },
  calendarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 42,
    gap: 4,
  },
  calendarRowToggle: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 42,
    paddingHorizontal: 6,
    minWidth: 0,
  },
  checkboxSwatch: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calendarName: {
    flex: 1,
    minWidth: 0,
  },
  lockWrap: {
    width: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconActionBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    marginHorizontal: 6,
  },
  inlineActionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  trashSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
  },
  trashRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 42,
    paddingHorizontal: 8,
  },
});
