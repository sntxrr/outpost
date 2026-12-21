import { ClipboardCopy, CopyPlus, RefreshCw, Upload } from 'lucide-react-native';
import React from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '@/layout';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from '@/surfaces';
import { useTheme } from '@/theme';

export interface NoteConflictSheetProps {
  readonly visible: boolean;
  /** "Latest in storage"; `null` while it is still being read. */
  readonly latest: string | null;
  /** "Your draft". */
  readonly draft: string;
  /** `scratchpad` offers "Save local copy as Note" instead of "Save as Conflict Copy". */
  readonly kind: 'note' | 'scratchpad';
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onReloadLatest: () => void;
  readonly onSaveCopy: () => void;
  readonly onOverwrite: () => void;
  readonly onCopyUnsaved: () => void;
  readonly onDismiss: () => void;
  readonly testID?: string;
}

/**
 * Two-version compare for a `412` on a Note or the `Scratchpad`: "Latest in storage"
 * vs "Your draft" (stacked on phones, side by side on tablets). Nothing typed is lost:
 * Reload latest, Save as Conflict Copy (Save local copy as Note for the Scratchpad),
 * Overwrite, or Copy unsaved text.
 */
export function NoteConflictSheet({
  visible,
  latest,
  draft,
  kind,
  busy = false,
  error,
  onReloadLatest,
  onSaveCopy,
  onOverwrite,
  onCopyUnsaved,
  onDismiss,
  testID = 'note-conflict-sheet',
}: NoteConflictSheetProps) {
  const layout = useResponsiveLayout();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const sideBySide = !layout.isPhone;
  const panelRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;

  const versionPanel = (label: string, text: string | null, panelTestID: string) => (
    <View
      testID={panelTestID}
      style={[
        styles.panel,
        sideBySide ? styles.panelSide : null,
        { borderColor: colors.borderHairline, borderRadius: panelRadius, backgroundColor: colors.bgSubtle },
      ]}
    >
      <Text style={[typography.caption, styles.panelLabel, { color: colors.textSecondary, padding: spacing.sm }]}>
        {label}
      </Text>
      <ScrollView nestedScrollEnabled style={styles.panelScroll} contentContainerStyle={{ padding: spacing.sm }}>
        {text === null ? (
          <ActivityIndicator testID={`${panelTestID}-loading`} color={colors.textMuted} />
        ) : (
          <Text selectable style={[typography.mono, { color: colors.textPrimary }]}>
            {text || ' '}
          </Text>
        )}
      </ScrollView>
    </View>
  );

  const actions: readonly {
    readonly id: string;
    readonly label: string;
    readonly icon: typeof RefreshCw;
    readonly onPress: () => void;
    readonly disabled?: boolean;
  }[] = [
    { id: 'reload', label: 'Reload latest', icon: RefreshCw, onPress: onReloadLatest },
    {
      id: 'copy',
      label: kind === 'scratchpad' ? 'Save local copy as Note' : 'Save as Conflict Copy',
      icon: CopyPlus,
      onPress: onSaveCopy,
    },
    { id: 'overwrite', label: 'Overwrite', icon: Upload, onPress: onOverwrite, disabled: latest === null },
    { id: 'copy-text', label: 'Copy unsaved text', icon: ClipboardCopy, onPress: onCopyUnsaved },
  ];

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      tabletMaxWidth={860}
      backdropAccessibilityLabel="Close version compare"
      testID={testID}
    >
      <View style={{ padding: spacing.md, gap: spacing.xs }}>
        <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
          {kind === 'scratchpad' ? 'Scratchpad changed on another device' : 'This note changed on another device'}
        </Text>
        <Text style={[typography.secondary, { color: colors.textSecondary }]}>
          Compare both versions and choose what to keep. Nothing you typed is lost.
        </Text>
      </View>
      <SwipeDismissSheetScrollView contentContainerStyle={{ paddingHorizontal: spacing.md, gap: spacing.sm }}>
        <View testID={`${testID}-versions`} style={[sideBySide ? styles.row : styles.column, { gap: spacing.sm }]}>
          {versionPanel('Latest in storage', latest, `${testID}-latest`)}
          {versionPanel('Your draft', draft, `${testID}-draft`)}
        </View>
        {error ? (
          <Text accessibilityRole="alert" style={[typography.secondary, { color: colors.statusErr }]}>
            {error}
          </Text>
        ) : null}
        <View style={[styles.actions, { gap: spacing.xs, paddingBottom: spacing.md }]}>
          {actions.map((action) => {
            const Icon = action.icon;
            const disabled = busy || action.disabled;
            return (
              <Pressable
                key={action.id}
                testID={`${testID}-${action.id}`}
                disabled={disabled}
                onPress={action.onPress}
                accessibilityRole="button"
                accessibilityState={{ disabled: Boolean(disabled) }}
                style={({ pressed }) => [
                  styles.action,
                  {
                    borderRadius: panelRadius,
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: disabled ? 0.5 : 1,
                  },
                ]}
              >
                <Icon size={16} color={colors.textPrimary} strokeWidth={1.9} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>{action.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  column: {
    flexDirection: 'column',
  },
  panel: {
    borderWidth: 1,
    minHeight: 120,
    maxHeight: 260,
    overflow: 'hidden',
  },
  panelSide: {
    flex: 1,
    minWidth: 0,
    maxHeight: 360,
  },
  panelLabel: {
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  panelScroll: {
    flexGrow: 0,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    minHeight: 44,
  },
});
