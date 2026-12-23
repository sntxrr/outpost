import type { OutpostApiClient } from '@outpost/api-client';
import { CloudOff, Code2, NotebookPen, Type } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  MarkdownEditorSheet,
  createMobileMarkdownEditorHost,
  type EditorMode,
  type MarkdownEditorSheetHandle,
} from '@/markdown-editor';
import { useScratchpadSession, type ScratchpadSnapshot } from '@/notes/scratchpad-session';
import type { PendingChangesEngine } from '@/queue/engine';
import type { DurableNotesStagingStore } from '@/storage';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

import { NoteConflictSheet } from './NoteConflictSheet';
import type { NotesEditorWidth } from './NoteEditorPane';
import type { NoteShareActions } from './note-share';

export interface NotesNoticeAction {
  readonly label: string;
  readonly onPress: () => void;
}

export interface ScratchpadViewProps {
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  readonly isOffline: boolean;
  readonly editorWidth?: NotesEditorWidth;
  readonly onOpenNote: (noteId: string) => void;
  readonly onFilterTag?: (tag: string) => void;
  readonly notify: (message: string, isError?: boolean, action?: NotesNoticeAction) => void;
  readonly copyText?: NoteShareActions['copyText'];
  /**
   * `'scratchpad'` inside Notes; `'workbench'` inside tablet `Workbench`, which keeps its
   * own warm editor so it can sit over an open Note without disturbing it.
   */
  readonly surface?: 'scratchpad' | 'workbench';
  /** False keeps the editor warm but hidden (an inactive `Workbench` tab). */
  readonly visible?: boolean;
  /** Show the large "Scratchpad" title (off inside `Workbench`, where the tab names it). */
  readonly showTitle?: boolean;
  /** Focus the editor with the keyboard up when it opens (default true). */
  readonly autoFocus?: boolean;
  /** Each new value puts the cursor at the end of the text with the keyboard up. */
  readonly focusRequest?: number;
  readonly testID?: string;
}

const WIDTHS: Record<NotesEditorWidth, number | undefined> = { standard: 760, wide: 1040, full: undefined };

function statusLabel(snapshot: ScratchpadSnapshot, isOffline: boolean): string {
  switch (snapshot.status) {
    case 'dirty':
      return 'Edited';
    case 'syncing':
      return isOffline ? 'Saved on this device · syncs when online' : 'Saving…';
    case 'conflict':
      return 'Changed on another device';
    case 'failed':
      return 'Not saved';
    default:
      return snapshot.loadState === 'ready' ? 'Saved' : '';
  }
}

let scratchpadMode: EditorMode = 'styled';

/**
 * Live `Scratchpad` inside Notes, bound to the shared `ScratchpadSession` (the same text
 * as tablet `Workbench`). Edits save through the durable queue; "Save as Note" titles a
 * new Note from the first line, saves it to the Notes folder, clears the Scratchpad only
 * when nothing newer was typed meanwhile, and offers "Saved · Open".
 */
export function ScratchpadView({
  apiClient,
  queueEngine,
  notesStagingStore,
  isOffline,
  editorWidth = 'standard',
  onOpenNote,
  onFilterTag,
  notify,
  copyText,
  surface = 'scratchpad',
  visible = true,
  showTitle = true,
  autoFocus = true,
  focusRequest = 0,
  testID = 'scratchpad-view',
}: ScratchpadViewProps) {
  const isWorkbench = surface === 'workbench';
  const idPrefix = isWorkbench ? 'workbench-scratchpad' : 'scratchpad';
  const layout = useResponsiveLayout();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  const { snapshot, session } = useScratchpadSession({
    ...(apiClient !== undefined ? { apiClient } : {}),
    ...(queueEngine !== undefined ? { engine: queueEngine } : {}),
    ...(notesStagingStore !== undefined ? { stagingStore: notesStagingStore } : {}),
  });
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const editorRef = React.useRef<MarkdownEditorSheetHandle | null>(null);
  const [mode, setMode] = useState<EditorMode>(scratchpadMode);
  const [conflictDismissed, setConflictDismissed] = useState(false);
  const [working, setWorking] = useState(false);

  // The editor reloads only when the text changed somewhere else (Workbench, Reload latest,
  // background adopt/merge). Keep a pure-state map from editor `revision` -> session `revision`
  // so debounced edits emitted before an external update carry their exact `sourceRevision`.
  const [source, setSource] = useState<{
    readonly content: string;
    readonly revision: number;
    readonly sessionRevisions: Readonly<Record<number, number>>;
  }>(() => ({
    content: snapshot.content,
    revision: 1,
    sessionRevisions: { 1: snapshot.revision },
  }));
  const [lastLocal, setLastLocal] = useState(snapshot.content);
  const [lastSessionRevision, setLastSessionRevision] = useState(snapshot.revision);
  if (snapshot.content !== lastLocal || snapshot.revision !== lastSessionRevision) {
    const contentChanged = snapshot.content !== lastLocal;
    const nextRev = contentChanged ? source.revision + 1 : source.revision;
    if (contentChanged) {
      setLastLocal(snapshot.content);
    }
    if (snapshot.revision !== lastSessionRevision) {
      setLastSessionRevision(snapshot.revision);
    }
    setSource({
      content: contentChanged ? snapshot.content : source.content,
      revision: nextRev,
      sessionRevisions: { ...source.sessionRevisions, [nextRev]: snapshot.revision },
    });
  }
  if (!snapshot.conflict && conflictDismissed) setConflictDismissed(false);

  const sessionRevisions = source.sessionRevisions;
  const handleChange = useCallback(
    (markdown: string, sourceRevision?: number) => {
      setLastLocal(markdown);
      const mappedRevision =
        sourceRevision !== undefined ? sessionRevisions[sourceRevision] : undefined;
      session?.setContent(markdown, mappedRevision);
    },
    [session, sessionRevisions],
  );

  // `[[wikilink]]` and `@` Item Link lookups, matching Notes (without file Attach).
  const host = useMemo(
    () =>
      createMobileMarkdownEditorHost({
        apiClient: isOffline ? null : (apiClient ?? null),
        noteId: null,
        notePath: null,
        automaticFileCache: mobileRuntime?.automaticFileCache ?? null,
        instanceUrl:
          coreRuntime?.authSession.state.status === 'signed_in' ? coreRuntime.authSession.state.instanceUrl : null,
        getAccessToken: coreRuntime ? async () => (await coreRuntime.authSession.getAccessToken()) ?? null : null,
      }),
    [apiClient, coreRuntime, isOffline, mobileRuntime],
  );

  // A first load that failed offline tries again as soon as the Instance is back.
  const loadFailed = snapshot.loadState === 'error';
  useEffect(() => {
    if (loadFailed && !isOffline) void session?.refresh().catch(() => undefined);
  }, [isOffline, loadFailed, session]);

  const run = async (work: () => Promise<void>, fallback: string) => {
    setWorking(true);
    try {
      await work();
    } catch (error) {
      notify(error instanceof Error ? error.message : fallback, true);
    } finally {
      setWorking(false);
    }
  };

  const saveAsNote = () =>
    run(async () => {
      if (!session) return;
      // The editor debounces its changes; take what is on screen right now.
      const markdown = await editorRef.current?.flushMarkdown().catch(() => undefined);
      if (markdown !== undefined) handleChange(markdown);
      const result = await session.saveAsNote();
      if (result.kind === 'saved') {
        notify(result.newerEditsKept ? 'Saved · newer edits kept' : 'Saved', false, {
          label: 'Open',
          onPress: () => onOpenNote(result.localNoteId),
        });
        return;
      }
      const reasons: Record<typeof result.reason, string> = {
        empty: 'Write something first.',
        busy: 'Saving… try again in a moment.',
        conflict: 'Choose a version first.',
        failed: 'Fix the Scratchpad in Sync issues first.',
        not_ready: 'The Scratchpad is still loading.',
      };
      notify(reasons[result.reason], result.reason !== 'empty');
    }, 'Could not save as a note.');

  const toggleMode = () => {
    const next: EditorMode = mode === 'styled' ? 'raw' : 'styled';
    scratchpadMode = next;
    setMode(next);
    editorRef.current?.setMode(next);
  };

  const horizontalPadding = surfaceMetrics.contentPaddingHorizontal;
  const maxWidth = layout.isPhone || isWorkbench ? undefined : WIDTHS[editorWidth];
  const radius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const ready = snapshot.loadState === 'ready' || snapshot.content.length > 0;

  // A focus request that arrives while the Scratchpad is still loading waits for the editor
  // to mount instead of being dropped.
  const handledFocusRequestRef = React.useRef(0);
  useEffect(() => {
    if (focusRequest <= handledFocusRequestRef.current || !ready || !editorRef.current) return;
    handledFocusRequestRef.current = focusRequest;
    editorRef.current.focus('end');
  }, [focusRequest, ready]);

  const centeredContentStyle = maxWidth ? { maxWidth, alignSelf: 'center' as const, width: '100%' as const } : null;

  return (
    <View testID={testID} style={styles.container}>
      <View style={styles.column}>
        <View style={[styles.toolbar, { paddingHorizontal: horizontalPadding, paddingTop: spacing.xs }]}>
          <View style={styles.statusRow}>
            {isOffline ? <CloudOff size={13} color={colors.textMuted} strokeWidth={2} /> : null}
            <Text testID={`${idPrefix}-status`} numberOfLines={1} style={[typography.micro, { color: colors.textMuted }]}>
              {statusLabel(snapshot, isOffline)}
            </Text>
          </View>
          <Pressable
            testID={`${idPrefix}-mode-toggle`}
            onPress={toggleMode}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={mode === 'styled' ? 'Switch to Raw Markdown' : 'Switch to Styled'}
            accessibilityState={{ selected: mode === 'raw' }}
            style={({ pressed }) => [
              styles.iconButton,
              {
                borderRadius: radius,
                backgroundColor: mode === 'raw' ? colors.selectionBg : pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            {mode === 'styled' ? (
              <Type size={17} color={colors.textSecondary} strokeWidth={1.9} />
            ) : (
              <Code2 size={17} color={colors.accentText} strokeWidth={1.9} />
            )}
          </Pressable>
          <Pressable
            testID={`${idPrefix}-save-as-note`}
            onPress={() => void saveAsNote()}
            disabled={working || snapshot.promoting || !session || !snapshot.content.trim()}
            accessibilityRole="button"
            accessibilityLabel="Save as Note"
            style={({ pressed }) => [
              styles.saveButton,
              {
                borderRadius: radius,
                borderColor: colors.borderStrong,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: working || snapshot.promoting || !snapshot.content.trim() ? 0.5 : 1,
              },
            ]}
          >
            <NotebookPen size={15} color={colors.textPrimary} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.textPrimary }]}>Save as Note</Text>
          </Pressable>
        </View>
        <HairlineDivider />
        {showTitle || snapshot.error ? (
          <View style={centeredContentStyle}>
            {showTitle ? (
              <Text
                style={[
                  typography.title,
                  { color: colors.textPrimary, paddingHorizontal: horizontalPadding, paddingTop: spacing.sm, paddingBottom: spacing.xs },
                ]}
              >
                Scratchpad
              </Text>
            ) : null}
            {snapshot.error ? (
              <Text
                testID={`${idPrefix}-error`}
                accessibilityRole="alert"
                style={[typography.secondary, { color: colors.statusErr, paddingHorizontal: horizontalPadding }]}
              >
                {snapshot.error}
              </Text>
            ) : null}
          </View>
        ) : null}
        {!session ? (
          <Text style={[typography.secondary, { color: colors.textSecondary, padding: spacing.lg }]}>
            Sign in to use the Scratchpad.
          </Text>
        ) : !ready && loadFailed ? (
          <View
            testID={`${idPrefix}-load-failed`}
            style={{ padding: spacing.lg, gap: spacing.sm, alignItems: 'flex-start' }}
          >
            <Pressable
              testID={`${idPrefix}-retry`}
              onPress={() => void session.refresh().catch(() => undefined)}
              accessibilityRole="button"
              accessibilityLabel="Try loading the Scratchpad again"
              style={({ pressed }) => [
                styles.saveButton,
                {
                  borderRadius: radius,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary }]}>Try again</Text>
            </Pressable>
          </View>
        ) : !ready ? (
          <ActivityIndicator testID={`${idPrefix}-loading`} style={{ padding: spacing.lg }} color={colors.textMuted} />
        ) : (
          <MarkdownEditorSheet
            ref={editorRef}
            host={host}
            testID={`${idPrefix}-markdown-editor`}
            docKey={isWorkbench ? 'scratchpad:workbench' : 'scratchpad:notes'}
            initialMarkdown={source.content}
            revision={source.revision}
            title="Scratchpad"
            placeholder="Jot something down…"
            surface={surface}
            initialMode={mode}
            showHeader={false}
            framed={false}
            contentMaxWidth={maxWidth}
            applyTopSafeArea={false}
            visible={visible}
            autoFocus={autoFocus}
            supportsNoteWikilinks
            onChangeMarkdown={handleChange}
            onModeChange={(next) => {
              scratchpadMode = next;
              setMode(next);
            }}
            onOpenNote={(id) => onOpenNote(id)}
            onFilterTag={onFilterTag}
            style={styles.editor}
          />
        )}
      </View>
      <NoteConflictSheet
        visible={visible && snapshot.conflict !== null && !conflictDismissed}
        latest={snapshot.conflict?.serverContent ?? null}
        draft={snapshot.conflict?.localContent ?? snapshot.content}
        kind="scratchpad"
        busy={working}
        onReloadLatest={() => void run(() => session!.reloadLatest(), 'Could not reload.')}
        onSaveCopy={() =>
          void run(async () => {
            const saved = await session!.saveLocalCopyAsNote();
            if (saved) {
              notify('Saved', false, { label: 'Open', onPress: () => onOpenNote(saved.localNoteId) });
            }
          }, 'Could not save a copy.')
        }
        onOverwrite={() => void run(() => session!.overwrite(), 'Could not overwrite.')}
        onCopyUnsaved={() =>
          void run(async () => {
            await session!.copyUnsavedText(copyText);
            notify('Copied your unsaved text');
          }, 'Could not copy.')
        }
        onDismiss={() => setConflictDismissed(true)}
        testID={`${idPrefix}-conflict-sheet`}
      />
      {visible && snapshot.conflict && conflictDismissed ? (
        <Pressable
          testID={`${idPrefix}-conflict-reopen`}
          onPress={() => setConflictDismissed(false)}
          accessibilityRole="button"
          style={[styles.conflictBar, { backgroundColor: colors.statusWarn, padding: spacing.sm }]}
        >
          <Text style={[typography.caption, { color: colors.bgCanvas }]}>
            Scratchpad changed on another device · Compare versions
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
  },
  column: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
  },
  statusRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconButton: {
    minWidth: 36,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 10,
    minHeight: 34,
  },
  editor: {
    flex: 1,
    minHeight: 0,
  },
  conflictBar: {
    alignItems: 'center',
  },
});
