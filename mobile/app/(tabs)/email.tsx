import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { SurfaceRow, TwoPaneLayout } from '../../src/surfaces';
import { syntheticMailThreads } from '../../src/synthetic';
import { useTheme } from '../../src/theme';

/**
 * Starter Email shell on synthetic data (replaced with full Email list + thread screen in #1030).
 */
export default function EmailTabScreen() {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const [selectedId, setSelectedId] = useState<string>(syntheticMailThreads[0]?.id ?? '');
  const [detailOpen, setDetailOpen] = useState(false);

  const selectedThread =
    syntheticMailThreads.find((t) => t.id === selectedId) ?? syntheticMailThreads[0];

  const listPane = (
    <ScrollView
      contentContainerStyle={{ paddingVertical: theme.surfaceMetrics.itemUsesCard ? spacing.md : 0 }}
      showsVerticalScrollIndicator={false}
    >
      {syntheticMailThreads.map((thread, idx) => (
        <SurfaceRow
          key={thread.id}
          selected={thread.id === selectedId}
          isLast={idx === syntheticMailThreads.length - 1}
          accessibilityLabel={`${thread.from.name}: ${thread.subject}`}
          onPress={() => {
            setSelectedId(thread.id);
            setDetailOpen(true);
          }}
        >
          <View style={styles.rowHeader}>
            <Text
              numberOfLines={1}
              style={[
                thread.is_read ? typography.bodyMedium : typography.bodySemibold,
                styles.sender,
                { color: colors.textPrimary },
              ]}
            >
              {thread.from.name}
            </Text>
            <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
              {thread.display_time}
            </Text>
          </View>
          <Text
            numberOfLines={1}
            style={[
              thread.is_read ? typography.body : typography.bodyMedium,
              { color: colors.textPrimary },
            ]}
          >
            {thread.subject}
          </Text>
          <Text
            numberOfLines={2}
            style={[typography.secondary, { color: colors.textSecondary }]}
          >
            {thread.snippet}
          </Text>
        </SurfaceRow>
      ))}
    </ScrollView>
  );

  const detailPane = selectedThread ? (
    <ScrollView
      contentContainerStyle={{
        padding: theme.surfaceMetrics.contentPaddingHorizontal,
        gap: spacing.md,
      }}
      showsVerticalScrollIndicator={false}
    >
      <Text style={[typography.title, { color: colors.textPrimary }]}>
        {selectedThread.subject}
      </Text>
      <Text style={[typography.secondary, { color: colors.textMuted }]}>
        {`${selectedThread.from.name} <${selectedThread.from.address}> · ${selectedThread.display_time}`}
      </Text>
      {selectedThread.messages.map((message) => (
        <View
          key={message.id}
          style={[
            styles.messageBlock,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: theme.radii.md,
              padding: spacing.md,
              gap: spacing.sm,
            },
          ]}
        >
          <View style={styles.rowHeader}>
            <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
              {message.from.name}
            </Text>
            <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
              {message.display_time}
            </Text>
          </View>
          {message.body_paragraphs.map((paragraph, pIdx) => (
            <Text
              key={`${message.id}-${pIdx}`}
              style={[typography.body, { color: colors.textPrimary }]}
            >
              {paragraph}
            </Text>
          ))}
        </View>
      ))}
    </ScrollView>
  ) : null;

  return (
    <TwoPaneLayout
      testID="email-screen"
      listPane={listPane}
      detailPane={detailPane}
      hasSelection={Boolean(selectedThread)}
      isDetailOpen={detailOpen}
      onBack={() => setDetailOpen(false)}
      backLabel="Inbox"
    />
  );
}

const styles = StyleSheet.create({
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sender: {
    flex: 1,
  },
  messageBlock: {
    borderWidth: 1,
  },
});
