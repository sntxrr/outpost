import type { OutpostApiClient } from '@outpost/api-client';
import { ListPlus, X } from 'lucide-react-native';
import React, { useMemo } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { openInAppLink } from '@/navigation';
import type { CacheStore } from '@/storage';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from '@/surfaces';
import { useTheme } from '@/theme';

import { LinkedTasksSection } from '../tasks/LinkedTasksSection';
import {
  extractNoteOutline,
  relatedLinkLabel,
  useRelatedNoteLinks,
  type NoteOutlineHeading,
  type RelatedNoteLink,
} from './note-info';
import { NEEDS_CONNECTION_LABEL } from './notes-queries';

export interface NoteInfoContentProps {
  readonly noteId: string | null;
  readonly title: string;
  readonly markdown: string;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore: CacheStore | null;
  readonly isOffline: boolean;
  readonly onOpenNote: (noteId: string) => void;
  readonly onAddToTasks: () => void;
  /** Tapping an **Outline** heading moves the editor there. */
  readonly onJumpToHeading?: (heading: NoteOutlineHeading) => void;
  /** Called before leaving the Info view (phones close the sheet first). */
  readonly onBeforeNavigate?: () => void;
  /** When the scroll container is a sheet's, rows render without their own scroll view. */
  readonly inSheet?: boolean;
}

function SectionHeading({ label, action }: { readonly label: string; readonly action?: React.ReactNode }) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  return (
    <View style={styles.sectionHeading}>
      <Text accessibilityRole="header" style={[typography.caption, styles.sectionLabel, { color: colors.textSecondary }]}>
        {label}
      </Text>
      {action}
    </View>
  );
}

function LinkRows({
  links,
  incoming,
  truncated,
  onOpen,
  onOpenFile,
  testID,
}: {
  readonly links: readonly RelatedNoteLink[];
  readonly incoming: boolean;
  readonly truncated: boolean;
  readonly onOpen: (noteId: string) => void;
  /** A linked Drive file that is not a Note (a PDF, an image) opens in the Drive overlay. */
  readonly onOpenFile: (target: { readonly id: string; readonly name: string }) => void;
  readonly testID: string;
}) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  if (links.length === 0) {
    return (
      <Text testID={`${testID}-empty`} style={[typography.secondary, { color: colors.textMuted }]}>
        {incoming ? 'No backlinks yet.' : 'No outgoing links.'}
      </Text>
    );
  }
  return (
    <View testID={testID}>
      {links.map((link, index) => {
        const target = incoming ? link.note : link.target;
        const opensNote = Boolean(target?.in_note_folder);
        return (
          <Pressable
            key={`${link.note.id}:${link.line}:${index}`}
            testID={`${testID}-${target?.id ?? `unresolved-${index}`}`}
            disabled={!target}
            onPress={() => {
              if (!target) return;
              if (opensNote) onOpen(target.id);
              else onOpenFile({ id: target.id, name: target.name });
            }}
            accessibilityRole={target ? 'link' : 'text'}
            style={({ pressed }) => [styles.linkRow, { paddingVertical: spacing.xs, opacity: pressed ? 0.6 : 1 }]}
          >
            <Text numberOfLines={1} style={[typography.bodyMedium, { color: target ? colors.accentText : colors.textMuted }]}>
              {relatedLinkLabel(link, incoming)}
            </Text>
            {incoming && link.excerpt ? (
              <Text numberOfLines={2} style={[typography.secondary, { color: colors.textSecondary }]}>
                {link.excerpt}
              </Text>
            ) : null}
            {!incoming && !target ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>Note or file unavailable</Text>
            ) : null}
          </Pressable>
        );
      })}
      {truncated ? (
        <Text style={[typography.caption, { color: colors.textMuted }]}>{`Showing the first ${links.length} links.`}</Text>
      ) : null}
    </View>
  );
}

/** Info content: **Outline** → **Links** (backlinks, then outgoing) → **Linked Tasks**, always in that order. */
export function NoteInfoContent({
  noteId,
  title,
  markdown,
  apiClient,
  cacheStore,
  isOffline,
  onOpenNote,
  onAddToTasks,
  onJumpToHeading,
  onBeforeNavigate,
  inSheet = false,
}: NoteInfoContentProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const outline = useMemo(() => extractNoteOutline(markdown), [markdown]);
  const savedOnServer = noteId !== null && !noteId.startsWith('local_note_');
  const related = useRelatedNoteLinks({ apiClient, noteId, isOffline, enabled: savedOnServer });

  const open = (id: string) => {
    onBeforeNavigate?.();
    onOpenNote(id);
  };
  const openFile = (target: { readonly id: string; readonly name: string }) => {
    onBeforeNavigate?.();
    openInAppLink(`outpost-item://file/${encodeURIComponent(target.id)}`, { label: target.name });
  };

  const body = (
    <View style={{ gap: spacing.lg, padding: spacing.md }}>
      <View testID="note-info-outline" style={{ gap: spacing.xs }}>
        <SectionHeading label="Outline" />
        {outline.length === 0 ? (
          <Text style={[typography.secondary, { color: colors.textMuted }]}>No headings yet.</Text>
        ) : (
          outline.map((heading) => (
            <Pressable
              key={`${heading.line}:${heading.text}`}
              testID={`note-info-outline-${heading.line}`}
              disabled={!onJumpToHeading}
              onPress={() => {
                onBeforeNavigate?.();
                onJumpToHeading?.(heading);
              }}
              accessibilityRole="button"
              accessibilityLabel={`Go to ${heading.text}`}
              style={({ pressed }) => [
                { paddingVertical: 3, paddingLeft: (heading.level - 1) * spacing.md, borderRadius: radii.xs },
                pressed ? { backgroundColor: colors.bgHover } : null,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[heading.level <= 2 ? typography.bodyMedium : typography.secondary, { color: colors.textPrimary }]}
              >
                {heading.text}
              </Text>
            </Pressable>
          ))
        )}
      </View>

      <View testID="note-info-links" style={{ gap: spacing.xs }}>
        <SectionHeading label="Links" />
        {!savedOnServer ? (
          <Text style={[typography.secondary, { color: colors.textMuted }]}>Links show once this note syncs.</Text>
        ) : isOffline ? (
          <Text style={[typography.secondary, { color: colors.textMuted }]}>{`Links: ${NEEDS_CONNECTION_LABEL}`}</Text>
        ) : related.isPending ? (
          <Text style={[typography.secondary, { color: colors.textMuted }]}>Loading links…</Text>
        ) : related.isError ? (
          <Pressable testID="note-info-links-retry" onPress={() => void related.refetch()} accessibilityRole="button">
            <Text style={[typography.secondary, { color: colors.statusErr }]}>Could not load links. Tap to retry.</Text>
          </Pressable>
        ) : (
          <View style={{ gap: spacing.sm }}>
            <Text style={[typography.micro, { color: colors.textMuted }]}>Backlinks</Text>
            <LinkRows
              links={related.data.backlinks ?? []}
              incoming
              truncated={related.data.backlinks_truncated}
              onOpen={open}
              onOpenFile={openFile}
              testID="note-info-backlinks"
            />
            <Text style={[typography.micro, { color: colors.textMuted }]}>Outgoing links</Text>
            <LinkRows
              links={related.data.outgoing ?? []}
              incoming={false}
              truncated={related.data.outgoing_truncated}
              onOpen={open}
              onOpenFile={openFile}
              testID="note-info-outgoing"
            />
          </View>
        )}
      </View>

      <View testID="note-info-linked-tasks">
        {savedOnServer ? (
          <LinkedTasksSection
            kind="note"
            targetId={noteId}
            heading="Linked Tasks"
            hideWhenEmpty={false}
            emptyText="No linked tasks."
            compact
            apiClient={apiClient}
            cacheStore={cacheStore}
            isOffline={isOffline}
            headerAction={
              <Pressable
                testID="note-info-add-to-tasks"
                onPress={() => {
                  onBeforeNavigate?.();
                  onAddToTasks();
                }}
                accessibilityRole="button"
                accessibilityLabel={`Add “${title || 'Untitled Note'}” to Tasks`}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.addButton,
                  { borderRadius: radii.xs, backgroundColor: pressed ? colors.bgHover : 'transparent' },
                ]}
              >
                <ListPlus size={15} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.accentText }]}>Add</Text>
              </Pressable>
            }
            testID="note-linked-tasks"
          />
        ) : (
          <>
            <SectionHeading label="Linked Tasks" />
            <Text style={[typography.secondary, { color: colors.textMuted }]}>Linked tasks show once this note syncs.</Text>
          </>
        )}
      </View>
    </View>
  );

  if (inSheet) {
    return body;
  }
  return <ScrollView testID="note-info-scroll">{body}</ScrollView>;
}

/** Phones: the Info view as a swipeable bottom sheet. */
export function NoteInfoSheet({
  visible,
  onDismiss,
  ...content
}: NoteInfoContentProps & { readonly visible: boolean; readonly onDismiss: () => void }) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      detents={[420, 'max']}
      initialDetentIndex={0}
      backdropAccessibilityLabel="Close note info"
      testID="note-info-sheet"
    >
      <View style={[styles.sheetHeader, { paddingHorizontal: spacing.md, paddingTop: spacing.xs }]}>
        <Text numberOfLines={1} style={[typography.bodySemibold, { color: colors.textPrimary }]}>
          Info
        </Text>
      </View>
      <SwipeDismissSheetScrollView>
        <NoteInfoContent {...content} inSheet onBeforeNavigate={onDismiss} />
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

/**
 * Tablets: the Info view as a right-hand panel beside the editor. Mobile tablets
 * always render Flat Architectural (#1069), so the panel is a hairline-ruled column
 * whatever Surface style is saved for desktop.
 */
export function NoteInfoSidePanel({
  onClose,
  ...content
}: NoteInfoContentProps & { readonly onClose: () => void }) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const surfaceStyle = {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: colors.borderStrong,
    backgroundColor: colors.bgCanvas,
  };
  return (
    <View testID="note-info-panel" accessibilityLabel="Note info" style={[styles.sidePanel, surfaceStyle]}>
      <View style={[styles.sheetHeader, { paddingHorizontal: spacing.md, paddingTop: spacing.sm }]}>
        <Text numberOfLines={1} style={[typography.bodySemibold, styles.flex, { color: colors.textPrimary }]}>
          Info
        </Text>
        <Pressable
          testID="note-info-panel-close"
          onPress={onClose}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Close info"
        >
          <X size={16} color={colors.textMuted} strokeWidth={1.9} />
        </Pressable>
      </View>
      <NoteInfoContent {...content} />
    </View>
  );
}

const styles = StyleSheet.create({
  sectionHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionLabel: {
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  linkRow: {
    gap: 2,
  },
  addButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 32,
  },
  sidePanel: {
    width: 300,
    overflow: 'hidden',
  },
  flex: {
    flex: 1,
  },
});
