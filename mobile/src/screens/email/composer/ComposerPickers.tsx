import {
  Camera,
  Check,
  Clock,
  FileText,
  HardDrive,
  Image as ImageIcon,
  Paperclip,
  X,
} from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  addCivilDays,
  formatWallDateTimeLabel,
  instantToWallClock,
  wallClockToInstant,
  weekdayOfCivilDate,
} from '../../../calendar-primitives';
import {
  ActionSheet,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  type ActionSheetAction,
} from '../../../surfaces';
import { useTheme } from '../../../theme';
import type {
  MailAccountResource,
  MailFollowUpSpec,
  MailIdentityResource,
  MailSignatureResource,
} from './types';

function PickerSheetFrame({
  visible,
  title,
  onClose,
  testID,
  children,
}: {
  readonly visible: boolean;
  readonly title: string;
  readonly onClose: () => void;
  readonly testID: string;
  readonly children: React.ReactNode;
}) {
  const { theme } = useTheme();
  const { colors, typography } = theme;

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onClose}
      avoidKeyboard
      backdropAccessibilityLabel={`Close ${title}`}
      tabletMaxWidth={440}
      testID={testID}
    >
      <View style={[styles.sheetHeader, { borderBottomColor: colors.borderHairline }]}>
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
      <SwipeDismissSheetScrollView
        style={styles.sheetScroll}
        keyboardShouldPersistTaps="handled"
      >
        {children}
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

// ---------------------------------------------------------------------------
// 1. From (Sending Identity) Picker
// ---------------------------------------------------------------------------

export interface IdentityPickerModalProps {
  readonly visible: boolean;
  readonly identities: readonly MailIdentityResource[];
  readonly accounts: readonly MailAccountResource[];
  readonly selectedIdentityId: string;
  readonly selectedAccountId: string;
  readonly onSelect: (identity: MailIdentityResource) => void;
  readonly onClose: () => void;
}

export function IdentityPickerModal({
  visible,
  identities,
  accounts,
  selectedIdentityId,
  selectedAccountId,
  onSelect,
  onClose,
}: IdentityPickerModalProps) {
  const { theme } = useTheme();
  const { colors } = theme;

  const actions = useMemo<readonly ActionSheetAction[]>(() => {
    const accountsById = new Map(accounts.map((a) => [a.id, a]));
    return identities.map((identity) => {
      const account = accountsById.get(identity.account_id);
      const isSelected =
        identity.id === selectedIdentityId ||
        (!selectedIdentityId && identity.account_id === selectedAccountId && identity.is_primary);
      const isCrossAccount = identity.account_id !== selectedAccountId;
      return {
        id: identity.id,
        label: identity.display_name
          ? `${identity.display_name} <${identity.email}>`
          : identity.email,
        detail: `${account?.name || account?.email || identity.account_id}${
          isCrossAccount ? ' · Moves draft to this account' : ''
        }`,
        selected: isSelected,
        renderIcon: () => (
          <View
            style={[
              styles.accountDot,
              { backgroundColor: account?.color || colors.accent },
            ]}
          />
        ),
        testID: `composer-identity-option-${identity.id}`,
        onPress: () => onSelect(identity),
      };
    });
  }, [accounts, colors.accent, identities, onSelect, selectedAccountId, selectedIdentityId]);

  return (
    <ActionSheet
      visible={visible}
      title="Sending Identity"
      actions={actions}
      onDismiss={onClose}
      tabletMaxWidth={440}
      backdropAccessibilityLabel="Close Sending Identity"
      testID="composer-identity-picker"
    />
  );
}

// ---------------------------------------------------------------------------
// 2. Insert Signature Picker
// ---------------------------------------------------------------------------

export interface SignaturePickerModalProps {
  readonly visible: boolean;
  readonly signatures: readonly MailSignatureResource[];
  readonly selectedSignatureId: string | null;
  readonly onSelect: (signature: MailSignatureResource | null) => void;
  readonly onClose: () => void;
}

export function SignaturePickerModal({
  visible,
  signatures,
  selectedSignatureId,
  onSelect,
  onClose,
}: SignaturePickerModalProps) {
  const actions = useMemo<readonly ActionSheetAction[]>(() => {
    const list: ActionSheetAction[] = [
      {
        id: 'none',
        label: 'No signature',
        detail: 'Remove signature from this message',
        selected: selectedSignatureId === '',
        testID: 'composer-signature-option-none',
        onPress: () => onSelect(null),
      },
    ];
    for (const sig of signatures) {
      list.push({
        id: sig.id,
        label: sig.name,
        detail: sig.body_text || 'HTML signature',
        selected: selectedSignatureId === sig.id,
        testID: `composer-signature-option-${sig.id}`,
        onPress: () => onSelect(sig),
      });
    }
    return list;
  }, [onSelect, selectedSignatureId, signatures]);

  return (
    <ActionSheet
      visible={visible}
      title="Insert signature"
      actions={actions}
      onDismiss={onClose}
      tabletMaxWidth={440}
      backdropAccessibilityLabel="Close Insert signature"
      testID="composer-signature-picker"
    />
  );
}

// ---------------------------------------------------------------------------
// 3. Scheduled Send ("Send later") Picker
// ---------------------------------------------------------------------------

export interface ScheduleSendPreset {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly deliverAt: Date;
}

export function buildScheduleSendPresets(zone: string, now: Date = new Date()): ScheduleSendPreset[] {
  const wallNow = instantToWallClock(now, zone);
  const todayStr = wallNow.slice(0, 10);
  const presets: ScheduleSendPreset[] = [];

  // Later today (+2 hours rounded to next hour if still before 21:00)
  const currentHour = Number(wallNow.slice(11, 13)) || 0;
  if (currentHour < 20) {
    const laterHour = String(Math.min(21, currentHour + 2)).padStart(2, '0');
    const laterWall = `${todayStr}T${laterHour}:00:00`;
    const dt = new Date(wallClockToInstant(laterWall, zone));
    if (dt.getTime() > now.getTime()) {
      presets.push({
        id: 'later_today',
        label: 'Later today',
        subtitle: formatWallDateTimeLabel(laterWall, {
          timeFormat: '12h',
          dateFormat: 'auto',
          weekStart: 'sunday',
        }),
        deliverAt: dt,
      });
    }
  }

  // Tomorrow morning (9:00 AM)
  const tomorrowKey = addCivilDays(todayStr, 1);
  const tomorrowWall = `${tomorrowKey}T09:00:00`;
  presets.push({
    id: 'tomorrow_morning',
    label: 'Tomorrow morning',
    subtitle: formatWallDateTimeLabel(tomorrowWall, {
      timeFormat: '12h',
      dateFormat: 'auto',
      weekStart: 'sunday',
    }),
    deliverAt: new Date(wallClockToInstant(tomorrowWall, zone)),
  });

  // Monday morning (9:00 AM)
  const dow = weekdayOfCivilDate(todayStr) ?? 1;
  const daysUntilMonday = dow === 1 ? 7 : (8 - dow) % 7;
  const mondayKey = addCivilDays(todayStr, daysUntilMonday);
  const mondayWall = `${mondayKey}T09:00:00`;
  presets.push({
    id: 'monday_morning',
    label: 'Monday morning',
    subtitle: formatWallDateTimeLabel(mondayWall, {
      timeFormat: '12h',
      dateFormat: 'auto',
      weekStart: 'sunday',
    }),
    deliverAt: new Date(wallClockToInstant(mondayWall, zone)),
  });

  return presets;
}

export interface ScheduleSendPickerModalProps {
  readonly visible: boolean;
  readonly zone: string;
  readonly onSchedule: (deliverAt: Date) => void;
  readonly onClose: () => void;
}

export function ScheduleSendPickerModal({
  visible,
  zone,
  onSchedule,
  onClose,
}: ScheduleSendPickerModalProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const presets = buildScheduleSendPresets(zone);
  const [customWall, setCustomWall] = useState('');
  const [customError, setCustomError] = useState<string | null>(null);

  const handleApplyCustom = () => {
    const trimmed = customWall.trim();
    const normalized = trimmed.length === 16 ? `${trimmed}:00` : trimmed;
    const ms = wallClockToInstant(normalized, zone);
    if (!Number.isFinite(ms) || ms <= Date.now()) {
      setCustomError('Enter a future date and time (YYYY-MM-DDTHH:MM).');
      return;
    }
    setCustomError(null);
    onSchedule(new Date(ms));
    onClose();
  };

  return (
    <PickerSheetFrame
      visible={visible}
      title="Send later"
      onClose={onClose}
      testID="composer-schedule-picker"
    >
      {presets.map((preset) => (
        <Pressable
          key={preset.id}
          testID={`composer-schedule-preset-${preset.id}`}
          onPress={() => {
            onSchedule(preset.deliverAt);
            onClose();
          }}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.optionRow,
            {
              borderBottomColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Clock size={16} color={colors.accent} strokeWidth={1.9} />
          <View style={styles.optionTextCol}>
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              {preset.label}
            </Text>
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              {preset.subtitle}
            </Text>
          </View>
        </Pressable>
      ))}

      <View style={styles.customBlock}>
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          Custom date & time ({zone})
        </Text>
        <View style={styles.customRow}>
          <TextInput
            testID="composer-schedule-custom-input"
            value={customWall}
            onChangeText={(text) => {
              setCustomWall(text);
              setCustomError(null);
            }}
            placeholder="YYYY-MM-DDTHH:MM"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              typography.secondary,
              styles.customInput,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgCanvas,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          />
          <Pressable
            testID="composer-schedule-custom-apply"
            onPress={handleApplyCustom}
            accessibilityRole="button"
            style={[styles.applyBtn, { backgroundColor: colors.accent, borderRadius: radii.sm }]}
          >
            <Text style={[typography.caption, styles.applyBtnText]}>Schedule</Text>
          </Pressable>
        </View>
        {customError ? (
          <Text style={[typography.caption, { color: colors.statusErr }]}>{customError}</Text>
        ) : null}
      </View>
    </PickerSheetFrame>
  );
}

// ---------------------------------------------------------------------------
// 4. Follow-up Reminder Picker
// ---------------------------------------------------------------------------

export interface FollowUpPickerModalProps {
  readonly visible: boolean;
  readonly value: MailFollowUpSpec | null;
  readonly zone: string;
  readonly onChange: (next: MailFollowUpSpec | null) => void;
  readonly onClose: () => void;
}

export function FollowUpPickerModal({
  visible,
  value,
  zone,
  onChange,
  onClose,
}: FollowUpPickerModalProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const [customWall, setCustomWall] = useState('');
  const [customError, setCustomError] = useState<string | null>(null);

  const presets: readonly { readonly preset: '2d' | '3d' | '1w'; readonly label: string }[] = [
    { preset: '2d', label: 'If no reply in 2 days' },
    { preset: '3d', label: 'If no reply in 3 days' },
    { preset: '1w', label: 'If no reply in 1 week' },
  ];

  const handleApplyCustom = () => {
    const trimmed = customWall.trim();
    const normalized = trimmed.length === 16 ? `${trimmed}:00` : trimmed;
    const ms = wallClockToInstant(normalized, zone);
    if (!Number.isFinite(ms) || ms <= Date.now()) {
      setCustomError('Enter a future date and time (YYYY-MM-DDTHH:MM).');
      return;
    }
    setCustomError(null);
    onChange({ remind_at: new Date(ms).toISOString() });
    onClose();
  };

  return (
    <PickerSheetFrame
      visible={visible}
      title="Follow-up Reminder"
      onClose={onClose}
      testID="composer-followup-picker"
    >
      {value ? (
        <Pressable
          testID="composer-followup-clear"
          onPress={() => {
            onChange(null);
            onClose();
          }}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.optionRow,
            {
              borderBottomColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
            Clear Follow-up Reminder
          </Text>
        </Pressable>
      ) : null}

      {presets.map((item) => {
        const selected = value?.preset === item.preset;
        return (
          <Pressable
            key={item.preset}
            testID={`composer-followup-preset-${item.preset}`}
            onPress={() => {
              onChange({ preset: item.preset });
              onClose();
            }}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            style={({ pressed }) => [
              styles.optionRow,
              {
                borderBottomColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            <View style={styles.optionTextCol}>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {item.label}
              </Text>
            </View>
            {selected ? <Check size={18} color={colors.accent} strokeWidth={2.2} /> : null}
          </Pressable>
        );
      })}

      <View style={styles.customBlock}>
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          Custom reminder ({zone})
        </Text>
        <View style={styles.customRow}>
          <TextInput
            testID="composer-followup-custom-input"
            value={customWall}
            onChangeText={(text) => {
              setCustomWall(text);
              setCustomError(null);
            }}
            placeholder="YYYY-MM-DDTHH:MM"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              typography.secondary,
              styles.customInput,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgCanvas,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          />
          <Pressable
            testID="composer-followup-custom-apply"
            onPress={handleApplyCustom}
            accessibilityRole="button"
            style={[styles.applyBtn, { backgroundColor: colors.accent, borderRadius: radii.sm }]}
          >
            <Text style={[typography.caption, styles.applyBtnText]}>Set</Text>
          </Pressable>
        </View>
        {customError ? (
          <Text style={[typography.caption, { color: colors.statusErr }]}>{customError}</Text>
        ) : null}
      </View>
    </PickerSheetFrame>
  );
}

// ---------------------------------------------------------------------------
// 5. Attachment Source Sheet (Camera / Photo Library / Drive / Document)
// ---------------------------------------------------------------------------

export interface AttachmentSourceModalProps {
  readonly visible: boolean;
  readonly plainText: boolean;
  readonly isOffline?: boolean;
  readonly onPickCameraInline: () => void;
  readonly onPickLibraryInline: () => void;
  readonly onPickLibraryAttachment: () => void;
  readonly onPickDocument: () => void;
  readonly onPickDrive?: () => void;
  readonly onClose: () => void;
}

export function AttachmentSourceModal({
  visible,
  plainText,
  isOffline = false,
  onPickCameraInline,
  onPickLibraryInline,
  onPickLibraryAttachment,
  onPickDocument,
  onPickDrive,
  onClose,
}: AttachmentSourceModalProps) {
  const { theme } = useTheme();
  const { colors } = theme;
  const pendingActionRef = useRef<(() => void) | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
      pendingActionRef.current = null;
    };
  }, []);

  const flushPendingAction = () => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    action?.();
  };

  // On iOS, presenting PHPickerViewController, UIDocumentPickerViewController, or
  // another native modal in the same tick that a React Native <Modal> begins dismissing
  // can be ignored by UIKit. Defer briefly until the closing modal tears down.
  const runAfterModalCloses = (action: () => void) => {
    onClose();
    const isNativeIos =
      Platform.OS === 'ios' && typeof process?.env?.JEST_WORKER_ID === 'undefined';
    if (!isNativeIos) {
      action();
      return;
    }
    pendingActionRef.current = action;
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
    }
    fallbackTimerRef.current = setTimeout(() => {
      flushPendingAction();
    }, 340);
  };

  const actions: readonly ActionSheetAction[] = [
    ...(!plainText
      ? [
          {
            id: 'camera-inline',
            label: 'Take photo (inline)',
            detail: 'Converts HEIC to JPEG automatically',
            icon: Camera,
            dismissOnPress: false,
            testID: 'composer-attach-camera-inline',
            onPress: () => runAfterModalCloses(onPickCameraInline),
          },
          {
            id: 'library-inline',
            label: 'Insert inline photo',
            detail: 'Shows inside message body with resize presets',
            icon: ImageIcon,
            dismissOnPress: false,
            testID: 'composer-attach-library-inline',
            onPress: () => runAfterModalCloses(onPickLibraryInline),
          },
        ]
      : []),
    {
      id: 'photo-file',
      label: 'Attach photo as file',
      icon: Paperclip,
      dismissOnPress: false,
      testID: 'composer-attach-photo-file',
      onPress: () => runAfterModalCloses(onPickLibraryAttachment),
    },
    ...(onPickDrive
      ? [
          {
            id: 'drive',
            label: 'Attach from Drive',
            detail: isOffline
              ? 'Offline — connect to attach from Drive'
              : 'Copy files from your Outpost Drive',
            disabled: isOffline,
            dismissOnPress: false,
            accessibilityLabel: 'Attach from Drive',
            renderIcon: ({ size }: { readonly size: number }) => (
              <HardDrive size={size} color={colors.accentText} strokeWidth={1.9} />
            ),
            testID: 'composer-attach-drive',
            onPress: () => runAfterModalCloses(onPickDrive),
          },
        ]
      : []),
    {
      id: 'document',
      label: 'Choose file',
      icon: FileText,
      dismissOnPress: false,
      testID: 'composer-attach-document',
      onPress: () => runAfterModalCloses(onPickDocument),
    },
  ];

  return (
    <ActionSheet
      visible={visible}
      title="Attach or insert photo"
      actions={actions}
      onDismiss={onClose}
      tabletMaxWidth={440}
      backdropAccessibilityLabel="Close Attach or insert photo"
      testID="composer-attach-picker"
    />
  );
}

const styles = StyleSheet.create({
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  closeBtn: {
    minWidth: 36,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetScroll: {
    flexGrow: 0,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  accountDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    flexShrink: 0,
  },
  optionTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  customBlock: {
    padding: 16,
    gap: 8,
  },
  customRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  customInput: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
  applyBtn: {
    minHeight: 38,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  applyBtnText: {
    color: '#FFFFFF',
    fontWeight: '600',
  },
});
