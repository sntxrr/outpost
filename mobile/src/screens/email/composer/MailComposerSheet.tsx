import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Bell,
  CalendarPlus,
  ChevronDown,
  ChevronUp,
  Clock,
  FileText,
  Minimize2,
  Paperclip,
  PenLine,
  Quote,
  Send,
  Trash2,
  Type,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import type { CalendarResource, MailDraftCalendarInvite } from '../../../calendar-primitives';
import { useResponsiveLayout } from '../../../layout';
import {
  DEFAULT_BLOCKED_CSP,
  MailHtmlReader,
  prepareMailHtmlDocument,
} from '../../../mail';
import {
  ComposerEngineEditor,
  ComposerToolbar,
  INITIAL_COMPOSER_TOOLBAR_STATE,
  type ComposerEngineHandle,
  type ComposerToolbarState,
  type SelectedComposerImage,
} from '../../../mail/composer-engine';
import {
  SHEET_CLOSE_SPRING_CONFIG,
  SHEET_OPEN_SPRING_CONFIG,
  SHEET_SETTLE_SPRING_CONFIG,
  clampSheetSettleVelocity,
  computeSheetCloseVelocity,
  shadowTokenToStyle,
} from '../../../surfaces';
import { useTheme } from '../../../theme';
import { formatByteSize } from './attachment-manager';
import {
  formatFollowUpSpecLabel,
  type FollowUpSuggestion,
} from './follow-up-detector';
import { htmlToPlainText } from './html-text';
import { InviteStrip } from './InviteStrip';
import { RecipientField } from './RecipientField';
import type { SendCheck } from './send-checks';
import type {
  ComposerDraftState,
  ComposerPreferencesSnapshot,
  ComposerPresentationState,
  ComposerRecipientChip,
  ComposerSaveStatus,
  MailAccountResource,
  MailIdentityResource,
  RecipientSuggestion,
} from './types';

const COMPOSER_MINIMIZE_DRAG_DISTANCE = 96;
const COMPOSER_MINIMIZE_FLICK_VELOCITY = 750;
const COMPOSER_MINIMIZE_FLICK_MIN_DISTANCE = 14;
const COMPOSER_REVERSE_VELOCITY_BLOCK = 200;

function writeSV<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

function shouldMinimizeComposerOnRelease(
  translationY: number,
  velocityY: number,
): boolean {
  'worklet';
  if (translationY <= 0) {
    return false;
  }
  if (velocityY <= -COMPOSER_REVERSE_VELOCITY_BLOCK) {
    return false;
  }
  return (
    translationY >= COMPOSER_MINIMIZE_DRAG_DISTANCE ||
    (velocityY >= COMPOSER_MINIMIZE_FLICK_VELOCITY &&
      translationY >= COMPOSER_MINIMIZE_FLICK_MIN_DISTANCE)
  );
}

export interface MailComposerSheetProps {
  readonly presentation: ComposerPresentationState;
  readonly modalSubsheetOpen?: boolean;
  /** Optional explicit Reduced Motion override; defaults to system Reduce Motion. */
  readonly reduceMotion?: boolean;
  readonly draft: ComposerDraftState;
  readonly accounts: readonly MailAccountResource[];
  readonly identities: readonly MailIdentityResource[];
  readonly preferences: ComposerPreferencesSnapshot;
  readonly calendars?: readonly CalendarResource[];
  readonly apiClient?: OutpostApiClient | null;
  readonly queryClient?: QueryClient;
  readonly instanceUrl?: string | null;
  readonly isOffline: boolean;
  readonly saveStatus: ComposerSaveStatus;
  readonly sendError: string | null;
  readonly sizeError: string | null;
  readonly sending: boolean;
  readonly zone: string;
  readonly sendChecks: readonly SendCheck[];
  readonly pendingSendConfirmPhase: 'send' | 'schedule' | null;
  readonly followUpSuggestion: FollowUpSuggestion | null;
  readonly editorRef: React.RefObject<ComposerEngineHandle | null>;
  readonly onMinimize: () => void;
  readonly onClose: () => void;
  readonly onDiscard: () => void;
  readonly onOpenIdentityPicker: () => void;
  readonly onChangeTo: (next: readonly ComposerRecipientChip[]) => void;
  readonly onChangeCc: (next: readonly ComposerRecipientChip[]) => void;
  readonly onChangeBcc: (next: readonly ComposerRecipientChip[]) => void;
  readonly onSearchSuggestions?: (query: string) => Promise<readonly RecipientSuggestion[]>;
  readonly onChangeSubject: (subject: string) => void;
  readonly onTogglePlainText: () => void;
  readonly onBodyHtmlChange: (html: string) => void;
  readonly onBodyTextChange: (text: string) => void;
  readonly onOpenSignaturePicker: () => void;
  readonly onRemoveSignature: () => void;
  readonly onQuoteInline: () => void;
  readonly onRemoveQuote: () => void;
  readonly onOpenAttachPicker: () => void;
  readonly onInsertInlinePhoto: () => void;
  readonly onRemoveAttachment: (id: string) => void;
  readonly onToggleInvite: () => void;
  readonly onChangeInvite: (next: MailDraftCalendarInvite) => void;
  readonly onRemoveInvite: () => void;
  readonly onOpenSchedulePicker: () => void;
  readonly onOpenFollowUpPicker: () => void;
  readonly onAcceptFollowUpSuggestion: (suggestion: FollowUpSuggestion) => void;
  readonly onDismissFollowUpSuggestion: () => void;
  readonly onAddMissingRecipient: (suggestion: RecipientSuggestion) => void;
  readonly onDismissSendCheck: (dismissKey: string) => void;
  readonly onPressSend: () => void;
  readonly onConfirmSendAnyway: () => void;
  readonly onCancelSendConfirm: () => void;
  readonly onComposeMailto?: (url: string) => void;
}

export function MailComposerSheet({
  presentation,
  modalSubsheetOpen = false,
  reduceMotion,
  draft,
  accounts,
  identities,
  preferences,
  calendars,
  apiClient,
  queryClient,
  instanceUrl,
  isOffline,
  saveStatus,
  sendError,
  sizeError,
  sending,
  zone,
  sendChecks,
  pendingSendConfirmPhase,
  followUpSuggestion,
  editorRef,
  onMinimize,
  onClose,
  onDiscard,
  onOpenIdentityPicker,
  onChangeTo,
  onChangeCc,
  onChangeBcc,
  onSearchSuggestions,
  onChangeSubject,
  onTogglePlainText,
  onBodyHtmlChange,
  onBodyTextChange,
  onOpenSignaturePicker,
  onRemoveSignature,
  onQuoteInline,
  onRemoveQuote,
  onOpenAttachPicker,
  onInsertInlinePhoto,
  onRemoveAttachment,
  onToggleInvite,
  onChangeInvite,
  onRemoveInvite,
  onOpenSchedulePicker,
  onOpenFollowUpPicker,
  onAcceptFollowUpSuggestion,
  onDismissFollowUpSuggestion,
  onAddMissingRecipient,
  onDismissSendCheck,
  onPressSend,
  onConfirmSendAnyway,
  onCancelSendConfirm,
  onComposeMailto,
}: MailComposerSheetProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, radii, shadows, typography } = theme;

  const [showCcBcc, setShowCcBcc] = useState(
    draft.cc.length > 0 || draft.bcc.length > 0,
  );
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [toolbarState, setToolbarState] = useState<ComposerToolbarState>(
    INITIAL_COMPOSER_TOOLBAR_STATE,
  );
  const [selectedImage, setSelectedImage] = useState<SelectedComposerImage | null>(null);

  const isVisible = presentation === 'open';
  const isTabletSheet = layout.windowWidth >= 768 && !layout.isPhone;
  const effectiveReduceMotion = Boolean(reduceMotion);
  const reduceMotionMode = effectiveReduceMotion ? ReduceMotion.Always : ReduceMotion.System;
  const dismissDistance = Math.max(360, layout.windowHeight);

  const [isExiting, setIsExiting] = useState(false);
  const [prevVisible, setPrevVisible] = useState(isVisible);
  if (prevVisible !== isVisible) {
    setPrevVisible(isVisible);
    if (isVisible || effectiveReduceMotion) {
      setIsExiting(false);
    } else {
      setIsExiting(true);
    }
  }
  const translateY = useSharedValue(isVisible ? 0 : dismissDistance);
  const backdropOpacity = useSharedValue(isVisible ? 1 : 0);
  const dismissDistanceSV = useSharedValue(dismissDistance);
  const animTokenSV = useSharedValue(0);
  const panDismissedSV = useSharedValue(false);
  const panExitDoneSV = useSharedValue(false);
  const panDidCommitSV = useSharedValue(false);
  const wasVisibleRef = useRef(isVisible);

  useEffect(() => {
    writeSV(dismissDistanceSV, dismissDistance);
  }, [dismissDistance, dismissDistanceSV]);

  const clearExitingState = useCallback(() => {
    setIsExiting(false);
  }, []);

  const notifyPanMinimize = useCallback(() => {
    Keyboard.dismiss();
    onMinimize();
  }, [onMinimize]);

  useEffect(() => {
    const prev = wasVisibleRef.current;
    wasVisibleRef.current = isVisible;
    if (prev === isVisible) {
      return;
    }

    if (isVisible) {
      writeSV(animTokenSV, animTokenSV.value + 1);
      writeSV(panDismissedSV, false);
      writeSV(panExitDoneSV, false);
      if (effectiveReduceMotion) {
        cancelAnimation(translateY);
        cancelAnimation(backdropOpacity);
        writeSV(translateY, 0);
        writeSV(backdropOpacity, 1);
      } else {
        writeSV(translateY, dismissDistance);
        writeSV(backdropOpacity, 0);
        writeSV(
          translateY,
          withSpring(0, {
            ...SHEET_OPEN_SPRING_CONFIG,
            reduceMotion: reduceMotionMode,
          }),
        );
        writeSV(
          backdropOpacity,
          withSpring(1, {
            ...SHEET_OPEN_SPRING_CONFIG,
            reduceMotion: reduceMotionMode,
          }),
        );
      }
      return;
    }

    // Transitioning open -> minimized / closed
    editorRef.current?.blur();
    if (panDismissedSV.value) {
      writeSV(panDismissedSV, false);
      if (panExitDoneSV.value) {
        writeSV(panExitDoneSV, false);
        queueMicrotask(() => {
          clearExitingState();
        });
      }
      return;
    }

    if (effectiveReduceMotion) {
      writeSV(animTokenSV, animTokenSV.value + 1);
      cancelAnimation(translateY);
      cancelAnimation(backdropOpacity);
      writeSV(translateY, dismissDistance);
      writeSV(backdropOpacity, 0);
      return;
    }

    const token = animTokenSV.value + 1;
    writeSV(animTokenSV, token);
    writeSV(
      backdropOpacity,
      withSpring(0, {
        ...SHEET_CLOSE_SPRING_CONFIG,
        reduceMotion: reduceMotionMode,
      }),
    );
    writeSV(
      translateY,
      withSpring(
        dismissDistance,
        {
          ...SHEET_CLOSE_SPRING_CONFIG,
          reduceMotion: reduceMotionMode,
        },
        () => {
          'worklet';
          if (animTokenSV.value === token) {
            scheduleOnRN(clearExitingState);
          }
        },
      ),
    );
  }, [
    animTokenSV,
    backdropOpacity,
    clearExitingState,
    dismissDistance,
    editorRef,
    effectiveReduceMotion,
    isVisible,
    panDismissedSV,
    panExitDoneSV,
    reduceMotionMode,
    translateY,
  ]);

  const headerPanGesture = Gesture.Pan()
    .withTestId('composer-header-pan')
    .enabled(isVisible && !modalSubsheetOpen)
    .activeOffsetY(8)
    .failOffsetX([-24, 24])
    .onStart(() => {
      'worklet';
      writeSV(panDidCommitSV, false);
      cancelAnimation(translateY);
      cancelAnimation(backdropOpacity);
    })
    .onUpdate((event) => {
      'worklet';
      const clampedY = Math.max(0, event.translationY);
      writeSV(translateY, clampedY);
      const denom = Math.max(240, dismissDistanceSV.value);
      writeSV(backdropOpacity, Math.max(0, Math.min(1, 1 - clampedY / denom)));
    })
    .onEnd((event) => {
      'worklet';
      if (shouldMinimizeComposerOnRelease(event.translationY, event.velocityY)) {
        writeSV(panDidCommitSV, true);
        writeSV(panDismissedSV, true);
        writeSV(panExitDoneSV, false);
        const token = animTokenSV.value + 1;
        writeSV(animTokenSV, token);
        const targetY = dismissDistanceSV.value;
        if (effectiveReduceMotion) {
          cancelAnimation(translateY);
          cancelAnimation(backdropOpacity);
          writeSV(translateY, targetY);
          writeSV(backdropOpacity, 0);
          writeSV(panExitDoneSV, true);
          scheduleOnRN(notifyPanMinimize);
          return;
        }
        const closeVelocity = computeSheetCloseVelocity(event.velocityY);
        writeSV(
          backdropOpacity,
          withSpring(0, {
            ...SHEET_CLOSE_SPRING_CONFIG,
            reduceMotion: reduceMotionMode,
          }),
        );
        writeSV(
          translateY,
          withSpring(
            targetY,
            {
              ...SHEET_CLOSE_SPRING_CONFIG,
              velocity: closeVelocity,
              reduceMotion: reduceMotionMode,
            },
            () => {
              'worklet';
              if (animTokenSV.value === token) {
                writeSV(panExitDoneSV, true);
                scheduleOnRN(clearExitingState);
              }
            },
          ),
        );
        scheduleOnRN(notifyPanMinimize);
        return;
      }
      const settleVelocity = clampSheetSettleVelocity(event.velocityY);
      writeSV(
        translateY,
        withSpring(0, {
          ...SHEET_SETTLE_SPRING_CONFIG,
          velocity: settleVelocity,
          reduceMotion: reduceMotionMode,
        }),
      );
      writeSV(
        backdropOpacity,
        withSpring(1, {
          ...SHEET_SETTLE_SPRING_CONFIG,
          reduceMotion: reduceMotionMode,
        }),
      );
    })
    .onFinalize((_event, success) => {
      'worklet';
      if (!success && !panDidCommitSV.value) {
        writeSV(
          translateY,
          withSpring(0, {
            ...SHEET_SETTLE_SPRING_CONFIG,
            reduceMotion: reduceMotionMode,
          }),
        );
        writeSV(
          backdropOpacity,
          withSpring(1, {
            ...SHEET_SETTLE_SPRING_CONFIG,
            reduceMotion: reduceMotionMode,
          }),
        );
      }
    });

  const sheetAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  const backdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.value,
  }));

  const isVisuallyMounted = isVisible || isExiting;

  const activeIdentity = useMemo(
    () =>
      identities.find((i) => i.id === draft.identityId) ??
      identities.find((i) => i.account_id === draft.accountId && i.is_primary) ??
      identities[0],
    [draft.accountId, draft.identityId, identities],
  );

  const activeAccount = useMemo(
    () => accounts.find((a) => a.id === draft.accountId) ?? accounts[0],
    [accounts, draft.accountId],
  );

  const fromLabel = activeIdentity
    ? activeIdentity.display_name
      ? `${activeIdentity.display_name} <${activeIdentity.email}>`
      : activeIdentity.email
    : activeAccount?.email || 'Select account';

  const saveStatusText = isOffline
    ? 'Offline'
    : saveStatus === 'saving'
      ? 'Saving…'
      : saveStatus === 'saved'
        ? 'Saved'
        : saveStatus === 'offline_saved'
          ? 'Saved offline'
          : saveStatus === 'error'
            ? 'Save failed'
            : '';

  const followUpLabel = formatFollowUpSpecLabel(draft.followUp, zone);
  const regularAttachments = draft.attachments.filter((a) => !a.inline);

  const preparedQuoteDoc = useMemo(() => {
    if (!draft.quoteHtml.trim()) return null;
    return prepareMailHtmlDocument(
      {
        id: `quote:${draft.localDraftId}`,
        html: draft.quoteHtml,
        content_security_policy: DEFAULT_BLOCKED_CSP,
        remote_content_blocked: true,
        blocked_remote_count: 0,
        inline_images: [],
        remote_images_loaded: false,
        remote_image_count: 0,
        sender_address: '',
        sender_always_loads: false,
      },
      {
        instanceUrl: instanceUrl || 'https://outpost.invalid',
      },
    );
  }, [draft.localDraftId, draft.quoteHtml, instanceUrl]);

  const signaturePreviewText = useMemo(
    () => (draft.signatureHtml ? htmlToPlainText(draft.signatureHtml) : ''),
    [draft.signatureHtml],
  );

  const tabletSurfaceStyle: ViewStyle = {
    backgroundColor: colors.bgCanvas,
    borderRadius: radii.none,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  };

  const canSend = !sending && (draft.to.length > 0 || draft.cc.length > 0 || draft.bcc.length > 0);
  const ccBccVisible = showCcBcc || draft.cc.length > 0 || draft.bcc.length > 0;

  const sheetBody = (
    <View style={[styles.sheetColumn, { backgroundColor: colors.bgCanvas }]}>
      {/* Top Composer Header Bar — downward pan collapses cleanly into ComposerMinimizeBar */}
      <GestureDetector gesture={headerPanGesture}>
        <View
          testID="composer-header"
          style={[
            styles.header,
            {
              backgroundColor: colors.bgChrome,
              borderBottomColor: colors.borderHairline,
              paddingTop: isTabletSheet ? 0 : insets.top,
            },
          ]}
        >
          <View style={styles.grabHandleWrap} pointerEvents="none">
            <View
              testID="composer-header-grab-handle"
              style={[styles.grabHandle, { backgroundColor: colors.borderStrong }]}
            />
          </View>
          <View style={styles.headerRow}>
          <Pressable
            testID="composer-close-button"
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close composer"
            style={styles.headerIconBtn}
          >
            <X size={20} color={colors.textPrimary} strokeWidth={2} />
          </Pressable>

          <View style={styles.headerTitleCluster}>
            <Text
              numberOfLines={1}
              style={[typography.heading, { color: colors.textPrimary }]}
            >
              {draft.mode === 'reply' || draft.mode === 'reply_all'
                ? 'Reply'
                : draft.mode === 'forward'
                  ? 'Forward'
                  : 'New message'}
            </Text>
            {saveStatusText ? (
              <Text
                testID="composer-save-status"
                style={[typography.caption, { color: colors.textMuted }]}
              >
                {saveStatusText}
              </Text>
            ) : null}
          </View>

          <View style={styles.headerActions}>
            <Pressable
              testID="composer-minimize-button"
              onPress={onMinimize}
              accessibilityRole="button"
              accessibilityLabel="Minimize draft"
              style={styles.headerIconBtn}
            >
              <Minimize2 size={18} color={colors.textSecondary} strokeWidth={2} />
            </Pressable>

            <Pressable
              testID="composer-discard-button"
              onPress={onDiscard}
              accessibilityRole="button"
              accessibilityLabel="Discard draft"
              style={styles.headerIconBtn}
            >
              <Trash2 size={18} color={colors.textSecondary} strokeWidth={2} />
            </Pressable>

            <Pressable
              testID="composer-schedule-button"
              onPress={onOpenSchedulePicker}
              disabled={!canSend}
              accessibilityRole="button"
              accessibilityLabel="Send later"
              style={[styles.headerIconBtn, !canSend && styles.disabledBtn]}
            >
              <Clock size={18} color={colors.textPrimary} strokeWidth={2} />
            </Pressable>

            <Pressable
              testID="composer-send-button"
              onPress={onPressSend}
              disabled={!canSend}
              accessibilityRole="button"
              accessibilityLabel={isOffline ? 'Queue send' : 'Send'}
              style={[
                styles.sendButton,
                {
                  backgroundColor: canSend ? colors.accent : colors.bgSubtle,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Send
                size={15}
                color={canSend ? '#FFFFFF' : colors.textMuted}
                strokeWidth={2.1}
              />
              <Text
                style={[
                  typography.caption,
                  {
                    color: canSend ? '#FFFFFF' : colors.textMuted,
                    fontWeight: '700',
                  },
                ]}
              >
                {sending ? 'Sending…' : isOffline ? 'Queue' : 'Send'}
              </Text>
            </Pressable>
          </View>
        </View>
        </View>
      </GestureDetector>

      {/* Scrollable Fields + Body Area */}
      <ScrollView
        testID="composer-scroll"
        style={styles.scrollArea}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: 72 + insets.bottom },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {/* From (Sending Identity) row */}
        <Pressable
          testID="composer-from-row"
          onPress={onOpenIdentityPicker}
          accessibilityRole="button"
          accessibilityLabel={`From ${fromLabel}`}
          style={[styles.fieldRow, { borderBottomColor: colors.borderHairline }]}
        >
          <Text
            numberOfLines={1}
            style={[typography.secondary, styles.fieldLabel, { color: colors.textMuted }]}
          >
            From
          </Text>
          <View style={styles.fromValueRow}>
            {activeAccount?.color ? (
              <View style={[styles.accountDot, { backgroundColor: activeAccount.color }]} />
            ) : null}
            <Text
              testID="composer-from-value"
              numberOfLines={1}
              style={[typography.body, styles.fromValueText, { color: colors.textPrimary }]}
            >
              {fromLabel}
            </Text>
            <ChevronDown size={15} color={colors.textMuted} strokeWidth={2} />
          </View>
        </Pressable>

        {/* To / Cc / Bcc */}
        <RecipientField
          label="To"
          fieldKey="to"
          chips={draft.to}
          onChange={onChangeTo}
          onSearchSuggestions={onSearchSuggestions}
          rightAccessory={
            !ccBccVisible ? (
              <Pressable
                testID="composer-cc-bcc-toggle"
                onPress={() => setShowCcBcc(true)}
                accessibilityRole="button"
                accessibilityLabel="Show Cc and Bcc"
                hitSlop={8}
              >
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  Cc/Bcc
                </Text>
              </Pressable>
            ) : null
          }
        />

        {ccBccVisible ? (
          <>
            <RecipientField
              label="Cc"
              fieldKey="cc"
              chips={draft.cc}
              onChange={onChangeCc}
              onSearchSuggestions={onSearchSuggestions}
            />
            <RecipientField
              label="Bcc"
              fieldKey="bcc"
              chips={draft.bcc}
              onChange={onChangeBcc}
              onSearchSuggestions={onSearchSuggestions}
            />
          </>
        ) : null}

        {/* Subject */}
        <View style={[styles.fieldRow, { borderBottomColor: colors.borderHairline }]}>
          <Text
            numberOfLines={1}
            style={[typography.secondary, styles.fieldLabel, { color: colors.textMuted }]}
          >
            Subject
          </Text>
          <TextInput
            testID="composer-subject-input"
            value={draft.subject}
            onChangeText={onChangeSubject}
            placeholder="Subject"
            placeholderTextColor={colors.textMuted}
            multiline={false}
            numberOfLines={1}
            returnKeyType="next"
            onSubmitEditing={() => editorRef.current?.focus('start')}
            style={[typography.body, styles.subjectInput, { color: colors.textPrimary }]}
            accessibilityLabel="Subject"
          />
        </View>

        {/* Secondary Composer Action Chips (Add invite, Follow-up, Attach, Plain text) */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.chipsStripScroll}
          contentContainerStyle={[
            styles.chipsStrip,
            { borderBottomColor: colors.borderHairline },
          ]}
        >
          <Pressable
            testID="composer-add-invite-button"
            onPress={onToggleInvite}
            accessibilityRole="button"
            accessibilityState={{ selected: Boolean(draft.calendarInvite) }}
            style={[
              styles.actionChip,
              {
                borderRadius: radii.pill,
                borderColor: draft.calendarInvite ? colors.accent : colors.borderHairline,
                backgroundColor: draft.calendarInvite ? colors.selectionBg : colors.bgSubtle,
              },
            ]}
          >
            <CalendarPlus
              size={14}
              color={draft.calendarInvite ? colors.accentText : colors.textSecondary}
              strokeWidth={2}
            />
            <Text
              style={[
                typography.caption,
                {
                  color: draft.calendarInvite ? colors.accentText : colors.textPrimary,
                  fontWeight: '600',
                },
              ]}
            >
              {draft.calendarInvite ? 'Invite added' : 'Add invite'}
            </Text>
          </Pressable>

          <Pressable
            testID="composer-followup-button"
            onPress={onOpenFollowUpPicker}
            accessibilityRole="button"
            accessibilityState={{ selected: Boolean(draft.followUp) }}
            style={[
              styles.actionChip,
              {
                borderRadius: radii.pill,
                borderColor: draft.followUp ? colors.accent : colors.borderHairline,
                backgroundColor: draft.followUp ? colors.selectionBg : colors.bgSubtle,
              },
            ]}
          >
            <Bell
              size={14}
              color={draft.followUp ? colors.accentText : colors.textSecondary}
              strokeWidth={2}
            />
            <Text
              style={[
                typography.caption,
                {
                  color: draft.followUp ? colors.accentText : colors.textPrimary,
                  fontWeight: '600',
                },
              ]}
            >
              {followUpLabel ? `Follow up: ${followUpLabel}` : 'Follow-up'}
            </Text>
          </Pressable>

          <Pressable
            testID="composer-attach-button"
            onPress={onOpenAttachPicker}
            accessibilityRole="button"
            style={[
              styles.actionChip,
              {
                borderRadius: radii.pill,
                borderColor: colors.borderHairline,
                backgroundColor: colors.bgSubtle,
              },
            ]}
          >
            <Paperclip size={14} color={colors.textSecondary} strokeWidth={2} />
            <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
              Attach
            </Text>
          </Pressable>

          <Pressable
            testID="composer-plain-text-toggle"
            onPress={onTogglePlainText}
            accessibilityRole="button"
            accessibilityState={{ selected: draft.plainText }}
            style={[
              styles.actionChip,
              {
                borderRadius: radii.pill,
                borderColor: draft.plainText ? colors.accent : colors.borderHairline,
                backgroundColor: draft.plainText ? colors.selectionBg : colors.bgSubtle,
              },
            ]}
          >
            <Type
              size={14}
              color={draft.plainText ? colors.accentText : colors.textSecondary}
              strokeWidth={2}
            />
            <Text
              style={[
                typography.caption,
                {
                  color: draft.plainText ? colors.accentText : colors.textPrimary,
                  fontWeight: '600',
                },
              ]}
            >
              {draft.plainText ? 'Plain text' : 'Rich text'}
            </Text>
          </Pressable>
        </ScrollView>

        {/* Inline Errors (Send / Oversized attachment) */}
        {sizeError ? (
          <View
            testID="composer-size-error"
            accessibilityRole="alert"
            style={[
              styles.alertBanner,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.statusErr,
                borderRadius: radii.sm,
              },
            ]}
          >
            <AlertTriangle size={15} color={colors.statusErr} strokeWidth={2} />
            <Text style={[typography.caption, styles.alertText, { color: colors.statusErr }]}>
              {sizeError}
            </Text>
          </View>
        ) : null}

        {sendError ? (
          <View
            testID="composer-send-error"
            accessibilityRole="alert"
            style={[
              styles.alertBanner,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.statusErr,
                borderRadius: radii.sm,
              },
            ]}
          >
            <AlertTriangle size={15} color={colors.statusErr} strokeWidth={2} />
            <Text style={[typography.caption, styles.alertText, { color: colors.statusErr }]}>
              {sendError}
            </Text>
          </View>
        ) : null}

        {/* Local Send Checks Strip */}
        {sendChecks.length > 0 ? (
          <View
            testID="composer-send-checks-strip"
            style={[
              styles.checksContainer,
              {
                backgroundColor: colors.waitingSurface,
                borderColor: colors.statusWarn,
                borderRadius: radii.md,
              },
            ]}
          >
            {sendChecks.map((check) => (
              <View
                key={check.dismissKey}
                testID={`composer-send-check-${check.kind}`}
                style={styles.checkRow}
              >
                <View style={styles.checkTextCol}>
                  <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                    {check.kind === 'forgotten_attachment'
                      ? 'Did you mean to attach a file?'
                      : check.kind === 'empty_subject'
                        ? 'Send this message without a subject?'
                        : check.kind === 'relative_day_schedule'
                          ? `Message mentions "${check.matchedPhrase}" but is scheduled for a different day.`
                          : `Did you mean to add ${check.candidateName}?`}
                  </Text>
                  {check.kind === 'missing_recipient' ? (
                    <View style={styles.missingMatchesRow}>
                      {check.matches.slice(0, 3).map((match) => (
                        <Pressable
                          key={match.address}
                          testID={`composer-add-missing-${match.address.toLowerCase()}`}
                          onPress={() => onAddMissingRecipient(match)}
                          accessibilityRole="button"
                          style={[
                            styles.miniActionPill,
                            {
                              backgroundColor: colors.bgElevated,
                              borderColor: colors.borderHairline,
                              borderRadius: radii.pill,
                            },
                          ]}
                        >
                          <Text style={[typography.caption, { color: colors.accentText }]}>
                            + {match.name || match.address}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  ) : null}
                </View>
                <Pressable
                  testID={`composer-dismiss-check-${check.dismissKey}`}
                  onPress={() => onDismissSendCheck(check.dismissKey)}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss warning"
                  hitSlop={6}
                >
                  <X size={14} color={colors.textSecondary} strokeWidth={2} />
                </Pressable>
              </View>
            ))}

            {pendingSendConfirmPhase ? (
              <View style={styles.confirmActionsRow}>
                <Pressable
                  testID="composer-send-checks-confirm"
                  onPress={onConfirmSendAnyway}
                  accessibilityRole="button"
                  style={[
                    styles.confirmBtn,
                    { backgroundColor: colors.accent, borderRadius: radii.sm },
                  ]}
                >
                  <Text style={[typography.caption, { color: '#FFFFFF', fontWeight: '700' }]}>
                    {pendingSendConfirmPhase === 'schedule' ? 'Schedule anyway' : 'Send anyway'}
                  </Text>
                </Pressable>
                <Pressable
                  testID="composer-send-checks-cancel"
                  onPress={onCancelSendConfirm}
                  accessibilityRole="button"
                  style={[
                    styles.confirmBtn,
                    {
                      backgroundColor: colors.bgElevated,
                      borderColor: colors.borderHairline,
                      borderWidth: 1,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textPrimary }]}>Review</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Local Follow-up Reminder Suggestion Chip */}
        {followUpSuggestion ? (
          <View
            testID="composer-followup-suggestion-chip"
            style={[
              styles.suggestionBanner,
              {
                backgroundColor: colors.selectionBg,
                borderColor: colors.accent,
                borderRadius: radii.md,
              },
            ]}
          >
            <Bell size={14} color={colors.accentText} strokeWidth={2} />
            <Pressable
              testID="composer-followup-suggestion-accept"
              onPress={() => onAcceptFollowUpSuggestion(followUpSuggestion)}
              accessibilityRole="button"
              style={styles.suggestionBannerBtn}
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Remind to follow up{' '}
                {formatFollowUpSpecLabel({ remind_at: followUpSuggestion.remindAt.toISOString() }, zone)}
              </Text>
            </Pressable>
            <Pressable
              testID="composer-followup-suggestion-dismiss"
              onPress={onDismissFollowUpSuggestion}
              accessibilityRole="button"
              accessibilityLabel="Dismiss follow-up suggestion"
              hitSlop={6}
            >
              <X size={14} color={colors.accentText} strokeWidth={2} />
            </Pressable>
          </View>
        ) : null}

        {/* Compact "Add invite" Meeting Strip (#1086 Calendar primitives) */}
        {draft.calendarInvite ? (
          <InviteStrip
            value={draft.calendarInvite}
            onChange={onChangeInvite}
            onRemove={onRemoveInvite}
            isOffline={isOffline}
            apiClient={apiClient}
            calendars={calendars}
            preferences={preferences}
            queryClient={queryClient}
          />
        ) : null}

        {/* Regular Attachments List */}
        {regularAttachments.length > 0 ? (
          <View testID="composer-attachments-list" style={styles.attachmentsWrap}>
            {regularAttachments.map((att) => (
              <View
                key={att.id}
                testID={`composer-attachment-${att.id}`}
                style={[
                  styles.attachmentChip,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <FileText size={14} color={colors.textSecondary} strokeWidth={1.9} />
                <Text
                  numberOfLines={1}
                  style={[typography.caption, styles.attachmentName, { color: colors.textPrimary }]}
                >
                  {att.filename}
                </Text>
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  {att.uploading ? 'Uploading…' : formatByteSize(att.sizeBytes)}
                </Text>
                <Pressable
                  testID={`composer-attachment-remove-${att.id}`}
                  onPress={() => onRemoveAttachment(att.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${att.filename}`}
                  hitSlop={6}
                >
                  <X size={13} color={colors.textMuted} strokeWidth={2} />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}

        {/* Editable Body Area: Gate 2 Tiptap DOM editor (always kept mounted!) or Plain Text */}
        <View style={styles.editorSection}>
          <View
            style={
              draft.plainText
                ? styles.hiddenWarmEditor
                : styles.richEditorWrap
            }
          >
            <ComposerEngineEditor
              ref={editorRef}
              testID="composer-rich-editor"
              visible={isVisible && !draft.plainText}
              warmImmediately
              placeholder="Write your message"
              showToolbar={false}
              onHtmlChange={(html) => onBodyHtmlChange(html)}
              onToolbarStateChange={setToolbarState}
              onSelectedImageChange={setSelectedImage}
              onInsertPhoto={onInsertInlinePhoto}
              onAttach={onOpenAttachPicker}
              onPickSignature={onOpenSignaturePicker}
            />
          </View>

          {draft.plainText ? (
            <TextInput
              testID="composer-plain-body-input"
              value={draft.bodyText}
              onChangeText={onBodyTextChange}
              placeholder="Write your message"
              placeholderTextColor={colors.textMuted}
              multiline
              textAlignVertical="top"
              style={[
                typography.body,
                styles.plainBodyInput,
                { color: colors.textPrimary },
              ]}
              accessibilityLabel="Plain text message body"
            />
          ) : null}
        </View>

        {/* Clean Swappable Signature Slot below editable body (Rich-text & Plain-text modes) */}
        <View
          testID="composer-signature-slot"
          style={[
            styles.signatureSlot,
            {
              borderTopColor: colors.borderHairline,
              backgroundColor: colors.bgSubtle,
              borderRadius: radii.sm,
            },
          ]}
        >
          <View style={styles.signatureHeader}>
            <View style={styles.signatureTitleRow}>
              <PenLine size={13} color={colors.textMuted} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
                Signature
              </Text>
            </View>
            <View style={styles.signatureActions}>
              <Pressable
                testID="composer-signature-change"
                onPress={onOpenSignaturePicker}
                accessibilityRole="button"
              >
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  {draft.signatureHtml || draft.signatureId ? 'Change' : 'Insert signature'}
                </Text>
              </Pressable>
              {draft.signatureHtml || draft.signatureId ? (
                <Pressable
                  testID="composer-signature-remove"
                  onPress={onRemoveSignature}
                  accessibilityRole="button"
                >
                  <Text style={[typography.caption, { color: colors.textMuted }]}>Remove</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
          {draft.plainText ? (
            <Text
              testID="composer-signature-preview"
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {draft.signatureId ? 'Plain-text signature applied' : 'No signature'}
            </Text>
          ) : signaturePreviewText ? (
            <Text
              testID="composer-signature-preview"
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {signaturePreviewText}
            </Text>
          ) : (
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              No signature
            </Text>
          )}
        </View>

        {/* Collapsed quote_html viewable via read-only MailHtmlReader (#1083) */}
        {preparedQuoteDoc ? (
          <View
            testID="composer-quote-section"
            style={[
              styles.quoteCard,
              {
                borderColor: colors.borderHairline,
                backgroundColor: colors.bgSubtle,
                borderRadius: radii.sm,
              },
            ]}
          >
            <View style={styles.quoteBar}>
              <Pressable
                testID="composer-quote-toggle"
                onPress={() => setQuoteExpanded((prev) => !prev)}
                accessibilityRole="button"
                accessibilityState={{ expanded: quoteExpanded }}
                style={styles.quoteToggleBtn}
              >
                <Quote size={14} color={colors.textSecondary} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                  {quoteExpanded ? 'Hide quoted message' : 'Show quoted message'}
                </Text>
                {quoteExpanded ? (
                  <ChevronUp size={14} color={colors.textMuted} strokeWidth={2} />
                ) : (
                  <ChevronDown size={14} color={colors.textMuted} strokeWidth={2} />
                )}
              </Pressable>

              <View style={styles.quoteActionCluster}>
                <Pressable
                  testID="composer-quote-inline-button"
                  onPress={onQuoteInline}
                  accessibilityRole="button"
                >
                  <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                    Quote inline
                  </Text>
                </Pressable>
                <Pressable
                  testID="composer-quote-remove-button"
                  onPress={onRemoveQuote}
                  accessibilityRole="button"
                >
                  <Text style={[typography.caption, { color: colors.statusErr, fontWeight: '600' }]}>
                    Remove quote
                  </Text>
                </Pressable>
              </View>
            </View>

            {quoteExpanded ? (
              <View testID="composer-quote-reader-wrap" style={styles.quoteReaderWrap}>
                <MailHtmlReader
                  testID="composer-quote-html-reader"
                  document={preparedQuoteDoc}
                  subject={draft.subject}
                  onComposeMailto={onComposeMailto}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>

      {/* Hoisted outside ScrollView so KeyboardStickyView genuinely sticks above the software keyboard */}
      {isVisible && !draft.plainText ? (
        <ComposerToolbar
          toolbarState={toolbarState}
          selectedImage={selectedImage}
          onCommand={(cmd) => editorRef.current?.execCommand(cmd)}
          onSetLink={(href) => editorRef.current?.setLink(href)}
          onInsertPhoto={onInsertInlinePhoto}
          onAttach={onOpenAttachPicker}
          onPickSignature={onOpenSignaturePicker}
          onDismissKeyboard={() => {
            editorRef.current?.blur();
            Keyboard.dismiss();
          }}
          onSelectImageWidth={(width) => editorRef.current?.setSelectedImageWidth(width)}
          onUpdateImageAlt={(alt) => editorRef.current?.setSelectedImageAlt(alt)}
          onRemoveImage={() => editorRef.current?.removeSelectedImage()}
          onClearImageSelection={() => editorRef.current?.clearImageSelection()}
        />
      ) : null}
    </View>
  );

  // Keep the sheet & warm Tiptap DOM host at ONE invariant React tree depth
  // across closed, minimized, phone-open, and tablet-open states so React never
  // unmounts/remounts `ComposeEditorDom` (which would drop `loadDraft` calls
  // and throw stale native `DomWebView` tag errors).
  return (
    <View
      testID={isVisible ? 'mail-composer-host-open' : 'composer-parked-host'}
      pointerEvents={isVisible ? 'auto' : 'none'}
      importantForAccessibility={isVisible ? 'yes' : 'no-hide-descendants'}
      accessibilityElementsHidden={!isVisible}
      accessibilityViewIsModal={isVisible && !modalSubsheetOpen}
      style={
        !isVisuallyMounted
          ? styles.parkedOverlay
          : isTabletSheet
            ? styles.tabletOverlayRoot
            : styles.phoneOverlayRoot
      }
    >
      {isVisuallyMounted && isTabletSheet ? (
        <Animated.View
          pointerEvents={isVisible ? 'auto' : 'none'}
          style={[
            styles.backdrop,
            { backgroundColor: colors.overlayScrim },
            backdropAnimatedStyle,
          ]}
        >
          <Pressable
            testID="composer-tablet-backdrop"
            onPress={onMinimize}
            accessibilityRole="button"
            accessibilityLabel="Minimize composer"
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
      ) : null}
      <Animated.View
        testID={isTabletSheet ? 'composer-tablet-sheet' : 'composer-phone-sheet'}
        style={[
          !isVisuallyMounted
            ? styles.phoneSheet
            : isTabletSheet
              ? [
                  styles.tabletSheet,
                  tabletSurfaceStyle,
                  shadowTokenToStyle(shadows.shadowOverlay),
                ]
              : styles.phoneSheet,
          isVisuallyMounted ? sheetAnimatedStyle : null,
        ]}
      >
        <View
          style={
            isVisuallyMounted && isTabletSheet
              ? [
                  styles.tabletSheetInner,
                  tabletSurfaceStyle.borderRadius
                    ? { borderRadius: tabletSurfaceStyle.borderRadius, overflow: 'hidden' }
                    : null,
                ]
              : styles.phoneSheet
          }
        >
          {sheetBody}
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  parkedOverlay: {
    position: 'absolute',
    left: -10000,
    top: 0,
    width: '100%',
    height: '100%',
    opacity: 0,
    zIndex: -1,
  },
  phoneOverlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 45,
  },
  phoneSheet: {
    flex: 1,
    minHeight: 0,
  },
  tabletOverlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 45,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  tabletSheet: {
    width: '86%',
    maxWidth: 740,
    height: '86%',
    maxHeight: 840,
    minHeight: 460,
    zIndex: 46,
  },
  tabletSheetInner: {
    flex: 1,
    minHeight: 0,
  },
  sheetColumn: {
    flex: 1,
    minHeight: 0,
  },
  header: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  grabHandleWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 6,
    paddingBottom: 2,
  },
  grabHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    opacity: 0.55,
  },
  headerRow: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    gap: 6,
  },
  headerIconBtn: {
    minWidth: 38,
    minHeight: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabledBtn: {
    opacity: 0.4,
  },
  headerTitleCluster: {
    flex: 1,
    minWidth: 0,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  sendButton: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 34,
    paddingHorizontal: 12,
    gap: 5,
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    paddingBottom: 72,
  },
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    paddingHorizontal: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  fieldLabel: {
    minWidth: 64,
    flexShrink: 0,
  },
  fromValueRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  accountDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  fromValueText: {
    flex: 1,
    minWidth: 0,
  },
  subjectInput: {
    flex: 1,
    minHeight: 38,
    paddingVertical: 6,
  },
  chipsStripScroll: {
    flexGrow: 0,
    flexShrink: 0,
  },
  chipsStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  actionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 5,
  },
  alertBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginHorizontal: 14,
    marginTop: 8,
    padding: 10,
    borderWidth: 1,
    gap: 8,
  },
  alertText: {
    flex: 1,
  },
  checksContainer: {
    marginHorizontal: 14,
    marginTop: 8,
    padding: 10,
    borderWidth: 1,
    gap: 8,
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  checkTextCol: {
    flex: 1,
    gap: 6,
  },
  missingMatchesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  miniActionPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderWidth: 1,
  },
  confirmActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 4,
  },
  confirmBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  suggestionBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 14,
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    gap: 8,
  },
  suggestionBannerBtn: {
    flex: 1,
  },
  attachmentsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 14,
    paddingTop: 8,
    gap: 8,
  },
  attachmentChip: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 6,
    maxWidth: '100%',
  },
  attachmentName: {
    maxWidth: 180,
  },
  editorSection: {
    flex: 1,
    minHeight: 220,
  },
  richEditorWrap: {
    flex: 1,
    minHeight: 220,
  },
  hiddenWarmEditor: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    height: 1,
    opacity: 0,
    overflow: 'hidden',
  },
  plainBodyInput: {
    flex: 1,
    minHeight: 220,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  signatureSlot: {
    marginHorizontal: 14,
    marginTop: 8,
    padding: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  signatureHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  signatureTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  signatureActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  quoteCard: {
    marginHorizontal: 14,
    marginTop: 10,
    padding: 10,
    borderWidth: 1,
    gap: 8,
  },
  quoteBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
  },
  quoteToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  quoteActionCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  quoteReaderWrap: {
    marginTop: 4,
  },
});
