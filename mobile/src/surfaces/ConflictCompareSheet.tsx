import {
  AlertTriangle,
  Check,
  ClipboardCopy,
  CopyPlus,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react-native';
import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { useResponsiveLayout } from '../layout';
import { chromeMetrics, useTheme } from '../theme';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from './SwipeDismissSheet';

export interface ConflictCompareExtraAction {
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void | Promise<void>;
  readonly tone?: 'default' | 'danger';
  readonly disabled?: boolean;
  readonly testID?: string;
}

export interface ConflictCompareSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly description?: string | null;
  /** Header label for the server/storage version pane (default `'Latest on server'`). */
  readonly remoteLabel?: string;
  /** Latest remote text; `null` indicates loading (or failed load when `remoteLoadFailed` is true). */
  readonly remoteText: string | null;
  readonly remoteEmptyPlaceholder?: string;
  /** Set `true` when fetching the latest remote version failed. */
  readonly remoteLoadFailed?: boolean;
  readonly remoteLoadFailedMessage?: string;
  /** Header label for the local draft pane (default `'Your draft'`). */
  readonly localLabel?: string;
  readonly localText: string;
  readonly localEmptyPlaceholder?: string;
  /** Uses monospace font for Markdown/code comparison (default `true`). */
  readonly monospace?: boolean;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onReloadLatest: () => void | Promise<void>;
  readonly reloadLabel?: string;
  readonly onOverwrite?: () => void | Promise<void>;
  readonly overwriteLabel?: string;
  /** Optional "Save as Conflict Copy" / "Save local copy as Note" action. */
  readonly onSaveCopy?: () => void | Promise<void>;
  readonly saveCopyLabel?: string;
  /** Optional "Copy unsaved text" action. */
  readonly onCopyUnsaved?: () => void | Promise<void>;
  readonly copyUnsavedLabel?: string;
  readonly copied?: boolean;
  /** Optional "Discard my draft and close" action. */
  readonly onDiscard?: () => void | Promise<void>;
  readonly discardLabel?: string;
  /** Optional retry handler shown when `remoteLoadFailed` is true. */
  readonly onRetryRemote?: () => void | Promise<void>;
  readonly retryRemoteLabel?: string;
  readonly extraActions?: readonly ConflictCompareExtraAction[];
  readonly onDismiss: () => void;
  readonly tabletMaxWidth?: number;
  readonly useModal?: boolean;
  readonly backdropAccessibilityLabel?: string;
  readonly testID?: string;
  readonly sheetTestID?: string;
}

/**
 * Shared two-version compare sheet for `412 Precondition Failed` conflicts
 * across Notes, Scratchpad, Task descriptions, and Drive `.md` (ADR-0038).
 * Stacks panes vertically on phones and places them side by side on tablets.
 */
export function ConflictCompareSheet({
  visible,
  title,
  subtitle,
  description = 'Compare both versions and choose what to keep. Nothing you typed is lost.',
  remoteLabel = 'Latest on server',
  remoteText,
  remoteEmptyPlaceholder = '(Empty)',
  remoteLoadFailed = false,
  remoteLoadFailedMessage = 'Could not load the latest version.',
  localLabel = 'Your draft',
  localText,
  localEmptyPlaceholder = '(Empty)',
  monospace = true,
  busy = false,
  error,
  onReloadLatest,
  reloadLabel = 'Reload latest',
  onOverwrite,
  overwriteLabel = 'Overwrite',
  onSaveCopy,
  saveCopyLabel = 'Save as Conflict Copy',
  onCopyUnsaved,
  copyUnsavedLabel = 'Copy unsaved text',
  copied = false,
  onDiscard,
  discardLabel = 'Discard my draft and close',
  onRetryRemote,
  retryRemoteLabel = 'Try again',
  extraActions,
  onDismiss,
  tabletMaxWidth = 820,
  useModal = true,
  backdropAccessibilityLabel = 'Close version conflict comparison',
  testID = 'conflict-compare-sheet',
  sheetTestID,
}: ConflictCompareSheetProps) {
  const layout = useResponsiveLayout();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const sideBySide = !layout.isPhone;
  const panelRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const buttonRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const contentTextStyle = monospace ? typography.mono : typography.body;
  const remoteUnavailable = remoteText === null;

  const handleClose = () => {
    if (busy) {
      return;
    }
    onDismiss();
  };

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      confirmDismiss={() => !busy}
      swipeEnabled={!busy}
      dismissOnBackdropPress={!busy}
      tabletMaxWidth={tabletMaxWidth}
      useModal={useModal}
      backdropAccessibilityLabel={backdropAccessibilityLabel}
      testID={testID}
      sheetTestID={sheetTestID}
    >
      <View
        style={[
          styles.header,
          {
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.lg,
            paddingVertical: spacing.md,
            gap: spacing.sm,
          },
        ]}
      >
        <AlertTriangle size={18} color={colors.statusWarn} strokeWidth={2} />
        <View style={styles.headerText}>
          <Text
            accessibilityRole="header"
            style={[typography.bodySemibold, { color: colors.textPrimary }]}
          >
            {title}
          </Text>
          {subtitle ? (
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
        <Pressable
          testID={`${testID}-close`}
          disabled={busy}
          onPress={handleClose}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={backdropAccessibilityLabel}
          accessibilityState={{ disabled: busy }}
          style={[styles.closeButton, { opacity: busy ? 0.45 : 1 }]}
        >
          <X size={18} color={colors.textMuted} strokeWidth={2} />
        </Pressable>
      </View>

      <SwipeDismissSheetScrollView
        contentContainerStyle={{
          paddingHorizontal: spacing.lg,
          paddingVertical: spacing.md,
          gap: spacing.md,
        }}
      >
        {description ? (
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            {description}
          </Text>
        ) : null}

        <View
          testID={`${testID}-versions`}
          style={[
            sideBySide ? styles.row : styles.column,
            { gap: spacing.sm },
          ]}
        >
          <View
            testID={`${testID}-remote`}
            style={[
              styles.panel,
              sideBySide ? styles.panelSide : null,
              {
                borderColor: colors.borderHairline,
                borderRadius: panelRadius,
                backgroundColor: colors.bgSubtle,
              },
            ]}
          >
            <Text
              style={[
                typography.caption,
                styles.panelLabel,
                { color: colors.textSecondary, padding: spacing.sm },
              ]}
            >
              {remoteLabel}
            </Text>
            <ScrollView
              nestedScrollEnabled
              style={styles.panelScroll}
              contentContainerStyle={{ paddingHorizontal: spacing.sm, paddingBottom: spacing.sm }}
            >
              {remoteText === null ? (
                remoteLoadFailed ? (
                  <Text style={[typography.secondary, { color: colors.statusErr }]}>
                    {remoteLoadFailedMessage}
                  </Text>
                ) : (
                  <ActivityIndicator
                    testID={`${testID}-remote-loading`}
                    color={colors.textMuted}
                  />
                )
              ) : (
                <Text
                  selectable
                  style={[
                    contentTextStyle,
                    { color: remoteText ? colors.textPrimary : colors.textMuted },
                  ]}
                >
                  {remoteText || remoteEmptyPlaceholder}
                </Text>
              )}
            </ScrollView>
          </View>

          <View
            testID={`${testID}-local`}
            style={[
              styles.panel,
              sideBySide ? styles.panelSide : null,
              {
                borderColor: colors.selectionBorder,
                borderRadius: panelRadius,
                backgroundColor: colors.bgSubtle,
              },
            ]}
          >
            <Text
              style={[
                typography.caption,
                styles.panelLabel,
                { color: colors.accentText, padding: spacing.sm },
              ]}
            >
              {localLabel}
            </Text>
            <ScrollView
              nestedScrollEnabled
              style={styles.panelScroll}
              contentContainerStyle={{ paddingHorizontal: spacing.sm, paddingBottom: spacing.sm }}
            >
              <Text
                selectable
                style={[
                  contentTextStyle,
                  { color: localText ? colors.textPrimary : colors.textMuted },
                ]}
              >
                {localText || localEmptyPlaceholder}
              </Text>
            </ScrollView>
          </View>
        </View>

        {error ? (
          <Text
            testID={`${testID}-error`}
            accessibilityRole="alert"
            style={[typography.caption, { color: colors.statusErr }]}
          >
            {error}
          </Text>
        ) : null}

        <View style={[styles.actionsWrap, { gap: spacing.xs }]}>
          {remoteLoadFailed && onRetryRemote ? (
            <Pressable
              testID={`${testID}-retry`}
              disabled={busy}
              onPress={() => {
                if (!busy) {
                  void onRetryRemote();
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={retryRemoteLabel}
              accessibilityState={{ disabled: busy }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.accent,
                  backgroundColor: pressed ? colors.accentHover : colors.accent,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              <RefreshCw size={15} color={colors.accentFg} strokeWidth={2} />
              <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                {retryRemoteLabel}
              </Text>
            </Pressable>
          ) : (
            <>
              <Pressable
                testID={`${testID}-reload`}
                disabled={busy || remoteUnavailable}
                onPress={() => {
                  if (!busy && !remoteUnavailable) {
                    void onReloadLatest();
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={reloadLabel}
                accessibilityState={{ disabled: busy || remoteUnavailable }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: busy || remoteUnavailable ? 0.5 : 1,
                  },
                ]}
              >
                <RefreshCw size={15} color={colors.textPrimary} strokeWidth={2} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  {reloadLabel}
                </Text>
              </Pressable>

              {onOverwrite ? (
                <Pressable
                  testID={`${testID}-overwrite`}
                  disabled={busy || remoteUnavailable}
                  onPress={() => {
                    if (!busy && !remoteUnavailable) {
                      void onOverwrite();
                    }
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={overwriteLabel}
                  accessibilityState={{ disabled: busy || remoteUnavailable }}
                  style={({ pressed }) => [
                    styles.actionButton,
                    {
                      borderRadius: buttonRadius,
                      borderColor: colors.accent,
                      backgroundColor: pressed ? colors.accentHover : colors.accent,
                      opacity: busy || remoteUnavailable ? 0.5 : 1,
                    },
                  ]}
                >
                  <Upload size={15} color={colors.accentFg} strokeWidth={2} />
                  <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                    {overwriteLabel}
                  </Text>
                </Pressable>
              ) : null}
            </>
          )}

          {onSaveCopy ? (
            <Pressable
              testID={`${testID}-save-copy`}
              disabled={busy}
              onPress={() => {
                if (!busy) {
                  void onSaveCopy();
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={saveCopyLabel}
              accessibilityState={{ disabled: busy }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              <CopyPlus size={15} color={colors.textPrimary} strokeWidth={2} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {saveCopyLabel}
              </Text>
            </Pressable>
          ) : null}

          {onCopyUnsaved ? (
            <Pressable
              testID={`${testID}-copy-unsaved`}
              disabled={busy}
              onPress={() => {
                if (!busy) {
                  void onCopyUnsaved();
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={copied ? 'Copied unsaved text' : copyUnsavedLabel}
              accessibilityState={{ disabled: busy }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              {copied ? (
                <Check size={15} color={colors.statusOk} strokeWidth={2.2} />
              ) : (
                <ClipboardCopy size={15} color={colors.textPrimary} strokeWidth={2} />
              )}
              <Text
                style={[
                  typography.bodyMedium,
                  { color: copied ? colors.statusOk : colors.textPrimary },
                ]}
              >
                {copied ? 'Copied unsaved text' : copyUnsavedLabel}
              </Text>
            </Pressable>
          ) : null}

          {onDiscard ? (
            <Pressable
              testID={`${testID}-discard`}
              disabled={busy}
              onPress={() => {
                if (!busy) {
                  void onDiscard();
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={discardLabel}
              accessibilityState={{ disabled: busy }}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              <Trash2 size={15} color={colors.statusErr} strokeWidth={2} />
              <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
                {discardLabel}
              </Text>
            </Pressable>
          ) : null}

          {extraActions?.map((extra) => {
            const disabled = busy || Boolean(extra.disabled);
            const danger = extra.tone === 'danger';
            return (
              <Pressable
                key={extra.id}
                testID={extra.testID ?? `${testID}-extra-${extra.id}`}
                disabled={disabled}
                onPress={() => {
                  if (!disabled) {
                    void extra.onPress();
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={extra.label}
                accessibilityState={{ disabled }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: disabled ? 0.5 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    typography.bodyMedium,
                    { color: danger ? colors.statusErr : colors.textPrimary },
                  ]}
                >
                  {extra.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  closeButton: {
    minWidth: 36,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  column: {
    flexDirection: 'column',
  },
  panel: {
    borderWidth: 1,
    minHeight: 112,
    maxHeight: 260,
    overflow: 'hidden',
  },
  panelSide: {
    flex: 1,
    minWidth: 0,
    maxHeight: 360,
  },
  panelLabel: {
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  panelScroll: {
    flexGrow: 0,
  },
  actionsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  actionButton: {
    minHeight: chromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
});
