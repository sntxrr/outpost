import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { SurfaceRow, TwoPaneLayout } from '../../src/surfaces';
import { syntheticNotes } from '../../src/synthetic';
import { useTheme } from '../../src/theme';

/**
 * Starter Notes shell on synthetic data (replaced with full Notes editor + keyboard bar in #1031).
 */
export default function NotesTabScreen() {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const [selectedId, setSelectedId] = useState<string>(syntheticNotes[0]?.id ?? '');
  const [detailOpen, setDetailOpen] = useState(false);

  const selectedNote =
    syntheticNotes.find((n) => n.id === selectedId) ?? syntheticNotes[0];

  const listPane = (
    <ScrollView
      contentContainerStyle={{ paddingVertical: theme.surfaceMetrics.itemUsesCard ? spacing.md : 0 }}
      showsVerticalScrollIndicator={false}
    >
      {syntheticNotes.map((note, idx) => (
        <SurfaceRow
          key={note.id}
          selected={note.id === selectedId}
          isLast={idx === syntheticNotes.length - 1}
          accessibilityLabel={note.title}
          onPress={() => {
            setSelectedId(note.id);
            setDetailOpen(true);
          }}
        >
          <View style={styles.noteHeader}>
            <Text
              numberOfLines={1}
              style={[typography.bodySemibold, styles.noteTitle, { color: colors.textPrimary }]}
            >
              {note.title}
            </Text>
            <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
              {note.folder_name}
            </Text>
          </View>
          <Text
            numberOfLines={2}
            style={[typography.secondary, { color: colors.textSecondary }]}
          >
            {note.preview_markdown}
          </Text>
        </SurfaceRow>
      ))}
    </ScrollView>
  );

  const detailPane = selectedNote ? (
    <ScrollView
      contentContainerStyle={{
        padding: theme.surfaceMetrics.contentPaddingHorizontal,
        gap: spacing.md,
      }}
      showsVerticalScrollIndicator={false}
    >
      <Text style={[typography.title, { color: colors.textPrimary }]}>
        {selectedNote.title}
      </Text>
      <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
        {`${selectedNote.rel_path} · ${selectedNote.display_updated}`}
      </Text>
      <Text style={[typography.body, { color: colors.textPrimary }]}>
        {selectedNote.content}
      </Text>
    </ScrollView>
  ) : null;

  return (
    <TwoPaneLayout
      testID="notes-screen"
      listPane={listPane}
      detailPane={detailPane}
      hasSelection={Boolean(selectedNote)}
      isDetailOpen={detailOpen}
      onBack={() => setDetailOpen(false)}
      backLabel="Notes"
    />
  );
}

const styles = StyleSheet.create({
  noteHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  noteTitle: {
    flex: 1,
  },
});
