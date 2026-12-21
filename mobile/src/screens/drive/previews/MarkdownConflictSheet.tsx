import * as Clipboard from 'expo-clipboard';
import { AlertTriangle } from 'lucide-react-native';
import React, { useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '@/layout';
import { MODAL_SUPPORTED_ORIENTATIONS } from '@/surfaces';
import { useTheme } from '@/theme';

import { PreviewButton } from './PreviewFrame';

export interface MarkdownConflictSheetProps {
  readonly fileName: string;
  /** `null` while the latest version is loading. */
  readonly latest: string | null;
  readonly draft: string;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onReloadLatest: () => void;
  readonly onOverwrite: () => void;
  /** Loads the latest version again after it failed to load. */
  readonly onRetryLatest: () => void;
  /** Closes the file and throws the unsaved draft away. */
  readonly onDiscard: () => void;
  readonly onDismiss: () => void;
}

/**
 * `412` two-version compare for a Drive `.md` file: "Latest in storage" vs "Your draft",
 * stacked on phones and side by side on tablets.
 */
export function MarkdownConflictSheet({
  fileName,
  latest,
  draft,
  busy = false,
  error,
  onReloadLatest,
  onOverwrite,
  onRetryLatest,
  onDiscard,
  onDismiss,
}: MarkdownConflictSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  // Inset & Cards shows each version as a card; hybrid, flat and phones use hairline panes.
  const paneRadius = surfaceMetrics.itemUsesCard ? radii.md : 0;
  const layout = useResponsiveLayout();
  const [copied, setCopied] = useState(false);
  const latestFailed = latest === null && Boolean(error);

  const pane = (id: string, label: string, text: string | null, placeholder: string) => (
    <View
      testID={`drive-md-conflict-${id}`}
      style={[
        styles.pane,
        {
          borderColor: colors.borderHairline,
          borderRadius: paneRadius,
          backgroundColor: surfaceMetrics.itemUsesCard ? colors.bgSubtle : colors.bgCanvas,
        },
      ]}
    >
      <Text style={[typography.caption, { color: colors.textSecondary, padding: spacing.sm }]}>{label}</Text>
      <ScrollView contentContainerStyle={{ padding: spacing.sm, paddingTop: 0 }}>
        <Text selectable style={[typography.monoSmall, { color: colors.textPrimary }]}>
          {text ?? placeholder}
        </Text>
      </ScrollView>
    </View>
  );

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onDismiss}
    >
      <SafeAreaView testID="drive-md-conflict" style={[styles.root, { backgroundColor: colors.bgCanvas, padding: spacing.lg, gap: spacing.md }]}>
        <View style={[styles.heading, { gap: spacing.sm }]}>
          <AlertTriangle size={20} color={colors.statusWarn} />
          <Text style={[typography.heading, styles.flex, { color: colors.textPrimary }]}>
            {fileName} changed somewhere else
          </Text>
        </View>
        <Text style={[typography.secondary, { color: colors.textSecondary }]}>
          Your edits weren’t saved, so nothing was lost. Pick the version to keep.
        </Text>
        <View style={[styles.panes, { flexDirection: layout.isPhone ? 'column' : 'row', gap: spacing.md }]}>
          {pane('latest', 'Latest in storage', latest, latestFailed ? 'Couldn’t load the latest version.' : 'Loading…')}
          {pane('draft', 'Your draft', draft, '')}
        </View>
        {error ? (
          <Text accessibilityLiveRegion="polite" style={[typography.caption, { color: colors.statusErr }]}>
            {error}
          </Text>
        ) : null}
        <View style={{ gap: spacing.sm }}>
          {latestFailed ? (
            <PreviewButton primary label="Try again" onPress={onRetryLatest} testID="drive-md-conflict-retry" />
          ) : (
            <>
              <PreviewButton
                primary
                label="Reload latest"
                onPress={onReloadLatest}
                busy={busy || latest === null}
                testID="drive-md-conflict-reload"
              />
              <PreviewButton
                label="Overwrite with my draft"
                onPress={onOverwrite}
                busy={busy || latest === null}
                testID="drive-md-conflict-overwrite"
              />
            </>
          )}
          <PreviewButton
            label={copied ? 'Copied' : 'Copy unsaved text'}
            onPress={() => {
              void Clipboard.setStringAsync(draft).then(() => setCopied(true));
            }}
            testID="drive-md-conflict-copy"
          />
          <PreviewButton label="Discard my draft and close" onPress={onDiscard} testID="drive-md-conflict-discard" />
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  heading: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  flex: {
    flex: 1,
  },
  panes: {
    flex: 1,
    minHeight: 0,
  },
  pane: {
    flex: 1,
    minHeight: 0,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
