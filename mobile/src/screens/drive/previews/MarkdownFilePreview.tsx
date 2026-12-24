import type { components, OutpostApiClient } from '@outpost/api-client';
import { AlertTriangle, Code2, FileText, WifiOff } from 'lucide-react-native';
import { useQuery } from '@tanstack/react-query';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Pressable, StyleSheet, View } from 'react-native';

import { useOptionalMobileRuntime } from '@/core';
import {
  createMobileMarkdownEditorHost,
  MarkdownEditorSheet,
  useNotesAttachmentPreferences,
  type EditorMode,
  type MarkdownAttachTarget,
  type MarkdownEditorSheetHandle,
} from '@/markdown-editor';
import { openInAppLink } from '@/navigation';
import {
  DRIVE_PENDING_ACTIONS,
  driveItemQueueKey,
  enqueueDriveFileEdit,
  type DriveFileCreatePayload,
  type DriveFileEditPayload,
} from '@/queue';
import { joinStoragePath, type DurableStore } from '@/storage';
import { chromeMetrics, useTheme } from '@/theme';

import type { DriveItem } from '../drive-logic';
import type { DrivePreviewItemActions, DrivePreviewRenderProps } from '../preview-host';
import {
  DrivePreviewNeedsConnectionError,
  decodeUtf8Prefix,
  loadDriveText,
  toFileUri,
  type DrivePreviewEnv,
} from './drive-file-source';
import {
  createMarkdownAutosave,
  type MarkdownAutosave,
  type MarkdownAutosaveSnapshot,
  type MarkdownSaveResult,
} from './markdown-autosave';
import { MarkdownConflictSheet } from './MarkdownConflictSheet';
import { describePreviewError, useDriveShare } from './preview-hooks';
import { useDrivePreviewEnv } from './preview-env';
import { PreviewButton, PreviewFrame, PreviewMessage } from './PreviewFrame';

type NoteDocument = components['schemas']['NoteDocument'];

interface ConflictState {
  /** `null` while the version in storage loads. */
  readonly latest: string | null;
  readonly etag: string | null;
  readonly error: string | null;
  readonly busy: boolean;
}

/** Largest `.md` file opened read-only from the device while offline (matches `MaxNoteBytes`). */
const OFFLINE_MARKDOWN_MAX_BYTES = 10 * 1024 * 1024;

interface LoadedMarkdown {
  readonly content: string;
  readonly etag: string | null;
  readonly inNoteFolder: boolean;
  readonly path: string;
  /** Folder holding the file, and its Note folder when it is in one (attachment destination). */
  readonly parentId: string | null;
  readonly noteFolderId: string | null;
  /** `true` when opened read-only (offline without queue, unknown cached ETag, or truncated >10 MiB). */
  readonly readOnly: boolean;
  /** `true` when loaded from a queued offline edit/create in `Pending Changes`. */
  readonly fromPendingQueue: boolean;
}

async function loadLatestPendingMarkdownDraft(
  env: DrivePreviewEnv,
  durableStore: DurableStore | null,
  pendingUploadsDir: string | null,
  item: DriveItem,
): Promise<LoadedMarkdown | null> {
  if (!durableStore) {
    return null;
  }
  const rows = await durableStore
    .listPendingChangesForItem(driveItemQueueKey(item.id))
    .catch(() => []);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (
      row.action !== DRIVE_PENDING_ACTIONS.FILE_EDIT &&
      row.action !== DRIVE_PENDING_ACTIONS.FILE_CREATE
    ) {
      continue;
    }
    const payload = row.payload as (DriveFileEditPayload | DriveFileCreatePayload) | null;
    if (!payload) {
      continue;
    }
    let text: string | null =
      typeof payload.inlineTextContent === 'string' ? payload.inlineTextContent : null;
    if (text === null && payload.localRelPath) {
      const absPath =
        pendingUploadsDir &&
        !payload.localRelPath.startsWith('/') &&
        !payload.localRelPath.startsWith('file://')
          ? joinStoragePath(pendingUploadsDir, payload.localRelPath)
          : payload.localRelPath;
      const uri = toFileUri(absPath);
      if (env.fileOps.exists(uri)) {
        const bytes = await env.fileOps
          .readPrefix(uri, OFFLINE_MARKDOWN_MAX_BYTES)
          .catch(() => null);
        if (bytes) {
          text = decodeUtf8Prefix(bytes);
        }
      }
    }
    if (text !== null) {
      const baseEtag =
        row.action === DRIVE_PENDING_ACTIONS.FILE_EDIT
          ? ((payload as DriveFileEditPayload).baseWriteEtag ?? row.ifMatch ?? null)
          : null;
      return {
        content: text,
        etag: baseEtag,
        inNoteFolder: false,
        path: item.path,
        parentId: payload.parentId ?? item.parent_id ?? null,
        noteFolderId: null,
        readOnly: false,
        fromPendingQueue: true,
      };
    }
  }
  return null;
}

async function fetchNoteDocument(apiClient: OutpostApiClient, id: string): Promise<NoteDocument> {
  const res = await apiClient.GET('/api/v1/notes/{id}', { params: { path: { id } } });
  if (!res.data) {
    if (res.response.status === 413) {
      throw new Error('This file is too large to edit on a phone. Share it to another app to open it.');
    }
    throw new Error(`Couldn’t open this file (HTTP ${res.response.status}).`);
  }
  return res.data;
}

async function loadMarkdown(
  env: DrivePreviewEnv,
  apiClient: OutpostApiClient | null,
  item: DriveItem,
  isOffline: boolean,
  canQueueOfflineEdit: boolean,
  durableStore: DurableStore | null,
  pendingUploadsDir: string | null,
): Promise<LoadedMarkdown> {
  // Always load the newest queued local draft first so reopening a file after an
  // offline edit (even before or after reconnect while still queued) never drops edits.
  const pendingDraft = await loadLatestPendingMarkdownDraft(
    env,
    durableStore,
    pendingUploadsDir,
    item,
  );
  if (pendingDraft) {
    return {
      ...pendingDraft,
      readOnly: !canQueueOfflineEdit,
    };
  }

  if (!isOffline && apiClient) {
    const doc = await fetchNoteDocument(apiClient, item.id);
    return {
      content: doc.content,
      etag: doc.etag,
      inNoteFolder: doc.in_note_folder,
      path: doc.path,
      parentId: doc.parent_id ?? null,
      noteFolderId: doc.note_folder_id ?? null,
      readOnly: false,
      fromPendingQueue: false,
    };
  }
  // Offline: read the `Available Offline` (or cached) copy. Only allow editing when
  // the cached bytes carry their own matching version ETag and are not truncated, so
  // stale bytes are never paired with a newer listing ETag or truncated >10 MiB.
  const text = await loadDriveText(env, item, { isOffline: true, maxPreviewBytes: OFFLINE_MARKDOWN_MAX_BYTES });
  const bytesEtag = text.contentEtag?.trim() || null;
  const editableOffline = canQueueOfflineEdit && Boolean(bytesEtag) && !text.truncated;
  return {
    content: text.text,
    etag: bytesEtag,
    inNoteFolder: false,
    path: item.path,
    parentId: item.parent_id ?? null,
    noteFolderId: null,
    readOnly: !editableOffline,
    fromPendingQueue: false,
  };
}

function useLiveRefGetter<T>(value: T): () => T {
  const ref = useRef<T>(value);
  useLayoutEffect(() => {
    ref.current = value;
  }, [value]);
  return useCallback(() => ref.current, []);
}

export function describeSaveStatus(
  snapshot: MarkdownAutosaveSnapshot | null,
  readOnly: boolean,
  queuedOffline = false,
): string | null {
  if (readOnly) return 'Offline · read only';
  switch (snapshot?.status) {
    case 'saving':
      return queuedOffline ? 'Saving offline…' : 'Saving…';
    case 'dirty':
      return 'Edited';
    case 'saved':
      return queuedOffline ? 'Saved offline · Waiting to sync' : 'Saved';
    case 'conflict':
      return 'Changed somewhere else';
    case 'failed':
      return 'Not saved';
    default:
      return null;
  }
}

/**
 * Standalone `.md` files open in the full Markdown editor (`surface="drive"`): autosave
 * through the Notes API with `If-Match`, a two-version compare on `412`, and no
 * Note-Folder-only `[[` wikilink creation for files outside a Note Folder.
 */
export function MarkdownFilePreview({
  request,
  apiClient,
  isOffline,
  isAvailableOffline,
  itemActions,
  onClose,
  onOpenDetails,
  embedded = false,
  onRegisterBeforeClose,
}: DrivePreviewRenderProps) {
  const { item } = request;
  const env = useDrivePreviewEnv();
  const mobileRuntime = useOptionalMobileRuntime();
  const queueEngine = mobileRuntime?.queueEngine ?? null;
  const durableStore = mobileRuntime?.storage?.durable ?? null;
  const driveStagingStore = mobileRuntime?.driveStagingStore ?? null;
  const pendingUploadsDir = mobileRuntime?.storage?.layout.pendingUploadsDir ?? null;
  const canQueueOfflineEdit = queueEngine !== null && durableStore !== null;
  const { theme } = useTheme();
  const { colors, radii } = theme;
  const editorRef = useRef<MarkdownEditorSheetHandle>(null);
  const [mode, setMode] = useState<EditorMode>('styled');
  // After Reload latest, the editor shows the stored version (bumping `revision` reloads it).
  const [editorDoc, setEditorDoc] = useState<{ readonly content: string; readonly revision: number } | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [conflictHidden, setConflictHidden] = useState(false);
  const [closeNotice, setCloseNotice] = useState<string | null>(null);
  // The connection when the file opened (or on Try again): a flicker never reloads the editor.
  const [openedOffline, setOpenedOffline] = useState(isOffline);

  // Live getter so connection transitions mid-edit never rebuild autosave with stale ETag/text.
  const getLiveSaveDeps = useLiveRefGetter({
    isOffline,
    apiClient,
    queueEngine,
    durableStore,
    driveStagingStore,
  });

  // Keyed outside `['drive']`, so a Drive invalidation never reloads the open editor.
  const doc = useQuery<LoadedMarkdown>({
    queryKey: ['drive-preview-markdown', item.id, openedOffline, canQueueOfflineEdit],
    queryFn: () =>
      loadMarkdown(
        env,
        apiClient,
        item,
        openedOffline,
        canQueueOfflineEdit,
        durableStore,
        pendingUploadsDir,
      ),
    networkMode: 'always',
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const loaded = doc.data ?? null;
  const [savedOfflineQueued, setSavedOfflineQueued] = useState(false);

  // Set when the user chose to throw away unsaved edits: unmount must not save them.
  const discardedRef = useRef(false);

  const loadLatest = useCallback(() => {
    if (!apiClient) return;
    // The compare loads the version now in storage. A failure keeps `latest` empty and
    // offers Try again, so Reload / Overwrite never act on a version that never loaded.
    setConflict({ latest: null, etag: null, error: null, busy: false });
    fetchNoteDocument(apiClient, item.id).then(
      (latest) => setConflict({ latest: latest.content, etag: latest.etag, error: null, busy: false }),
      (error: unknown) => setConflict({ latest: null, etag: null, error: describePreviewError(error), busy: false }),
    );
  }, [apiClient, item.id]);
  const getLoadLatest = useLiveRefGetter(loadLatest);

  const autosave = useMemo<MarkdownAutosave | null>(() => {
    if (!loaded || loaded.readOnly) return null;
    const openConflict = () => {
      setConflictHidden(false);
      getLoadLatest()();
    };
    return createMarkdownAutosave({
      initialContent: loaded.content,
      initialEtag: loaded.etag ?? 'offline',
      save: async (content, currentEtag): Promise<MarkdownSaveResult> => {
        const live = getLiveSaveDeps();
        const hasPendingForItem = live.durableStore
          ? (
              await live.durableStore
                .listPendingChangesForItem(driveItemQueueKey(item.id))
                .catch(() => [])
            ).length > 0
          : false;
        const effectiveEtag = currentEtag !== 'offline' ? currentEtag : null;
        const onlineClient = live.apiClient;
        const mustQueue =
          live.isOffline ||
          !onlineClient ||
          !effectiveEtag ||
          loaded.fromPendingQueue ||
          hasPendingForItem;

        if (mustQueue || !onlineClient || !effectiveEtag) {
          if (!live.queueEngine || !live.durableStore) {
            return {
              ok: false,
              conflict: false,
              message: 'No connection. Changes could not be saved offline.',
            };
          }
          await enqueueDriveFileEdit(
            live.queueEngine,
            live.durableStore,
            {
              itemId: item.id,
              name: item.name,
              parentId: loaded.parentId,
              mimeType: 'text/markdown',
              textContent: content,
              baseWriteEtag: effectiveEtag,
            },
            live.driveStagingStore ?? undefined,
          );
          setSavedOfflineQueued(true);
          return { ok: true, etag: currentEtag };
        }

        const res = await onlineClient.PUT('/api/v1/notes/{id}', {
          params: { path: { id: item.id }, header: { 'If-Match': effectiveEtag } },
          body: { content },
        });
        if (res.data) {
          setSavedOfflineQueued(false);
          return { ok: true, etag: res.data.etag };
        }
        if (res.response.status === 412) {
          openConflict();
          return { ok: false, conflict: true };
        }
        return { ok: false, conflict: false, message: `Couldn’t save (HTTP ${res.response.status}).` };
      },
    });
  }, [getLiveSaveDeps, getLoadLatest, item.id, item.name, loaded]);

  const subscribe = useCallback((listener: () => void) => (autosave ? autosave.subscribe(listener) : () => undefined), [autosave]);
  const getSnapshot = useCallback(() => autosave?.snapshot() ?? null, [autosave]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const conflictOpen = snapshot?.status === 'conflict';
  // No etag: the stored copy changes as autosave runs, so Share always revalidates.
  const share = useDriveShare(env, item, { etag: null, isOffline, mimeType: 'text/markdown' });

  /** Pulls the editor's latest text into autosave (the WebView debounces its own updates). */
  const pullEditorText = useCallback(async () => {
    if (!autosave) return;
    const latest = await editorRef.current?.flushMarkdown().catch(() => null);
    if (typeof latest === 'string') autosave.edit(latest);
  }, [autosave]);

  const saveNow = useCallback(async () => {
    if (!autosave) return null;
    await pullEditorText();
    return autosave.flush();
  }, [autosave, pullEditorText]);

  useEffect(() => {
    if (!autosave) return undefined;
    // Save right away when the app goes to the background.
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') void saveNow();
    });
    return () => {
      sub.remove();
      if (discardedRef.current) autosave.dispose();
      else void autosave.flush().finally(() => autosave.dispose());
    };
  }, [autosave, saveNow]);

  const { attachmentSyntax, attachmentDestination } = useNotesAttachmentPreferences(apiClient);
  const notePath = loaded?.path ?? item.path;
  const host = useMemo(
    () =>
      createMobileMarkdownEditorHost({
        apiClient,
        noteId: loaded?.inNoteFolder ? item.id : null,
        notePath,
        ...(attachmentSyntax ? { attachmentSyntax } : {}),
        automaticFileCache: env.automaticFileCache,
        instanceUrl: env.instanceUrl,
        getAccessToken: env.getAccessToken,
      }),
    [apiClient, attachmentSyntax, env, item.id, loaded?.inNoteFolder, notePath],
  );
  const attachParentId = loaded?.parentId ?? null;
  const attachNoteFolderId = loaded?.noteFolderId ?? null;
  const attachTarget = useMemo<MarkdownAttachTarget | undefined>(
    () => (loaded && !loaded.readOnly ? { parentId: attachParentId, noteFolderId: attachNoteFolderId } : undefined),
    [attachNoteFolderId, attachParentId, loaded],
  );

  const discardAndClose = useCallback(() => {
    discardedRef.current = true;
    onClose();
  }, [onClose]);

  /** Saves and checks whether closing is safe (conflict or save error keeps the editor open). */
  const canClose = useCallback(async (): Promise<boolean> => {
    if (!autosave) {
      return true;
    }
    if (closeNotice) {
      discardedRef.current = true;
      return true;
    }
    const result = await saveNow();
    if (!result || result.status === 'saved') {
      return true;
    }
    if (result.status === 'conflict') {
      setConflictHidden(false);
    } else if (result.status === 'failed') {
      setCloseNotice(`Couldn’t save your changes${result.error ? `: ${result.error}` : '.'} Close again to discard them.`);
    }
    return false;
  }, [autosave, closeNotice, saveNow]);

  /** Saves, then closes. Resolves `false` when the preview stayed open (conflict or failure). */
  const close = useCallback(async (): Promise<boolean> => {
    const allowed = await canClose();
    if (allowed) {
      onClose();
    }
    return allowed;
  }, [canClose, onClose]);

  useEffect(() => {
    if (!embedded || !onRegisterBeforeClose) {
      return;
    }
    onRegisterBeforeClose(canClose);
    return () => {
      onRegisterBeforeClose(null);
    };
  }, [canClose, embedded, onRegisterBeforeClose]);

  // Links leave Drive when presented in a full-screen Modal (save and close first so the
  // target isn't hidden under the Modal). When embedded inside OverlayDetailHost, save in
  // place and push onto the overlay stack so Back unwinds directly back to this file.
  const openLinkOutside = useCallback(
    (uri: string, label: string) => {
      if (embedded) {
        void saveNow().finally(() => {
          openInAppLink(uri, { label });
        });
        return;
      }
      void close().then((closed) => {
        if (closed) openInAppLink(uri, { label });
      });
    },
    [close, embedded, saveNow],
  );
  const openAttachmentOutside = useCallback(
    (id: string, name: string) => openLinkOutside(`outpost-item://file/${encodeURIComponent(id)}`, name),
    [openLinkOutside],
  );

  const shareMarkdown = useCallback(() => {
    // Share what is on screen: save pending edits first.
    void saveNow().then(() => share.share());
  }, [saveNow, share]);

  const wrappedItemActions = useMemo<DrivePreviewItemActions | undefined>(() => {
    if (!itemActions) {
      return undefined;
    }
    return {
      ...itemActions,
      ...(itemActions.onRename
        ? { onRename: (target: DriveItem) => void saveNow().finally(() => itemActions.onRename?.(target)) }
        : {}),
      ...(itemActions.onMove
        ? { onMove: (target: DriveItem) => void saveNow().finally(() => itemActions.onMove?.(target)) }
        : {}),
      ...(itemActions.onCopy
        ? { onCopy: (target: DriveItem) => void saveNow().finally(() => itemActions.onCopy?.(target)) }
        : {}),
      ...(itemActions.onTrash
        ? {
            onTrash: async (target: DriveItem) => {
              // Persist pending edits before trashing so Undo restores the latest content,
              // and mark discarded BEFORE calling onTrash so unmount never fires a stale
              // PUT against a trashed file.
              await saveNow().catch(() => undefined);
              discardedRef.current = true;
              const result = await itemActions.onTrash?.(target);
              if (result === false) {
                discardedRef.current = false;
              }
              return result;
            },
          }
        : {}),
    };
  }, [itemActions, saveNow]);

  const reloadLatest = () => {
    if (!autosave || !conflict?.etag || conflict.latest === null) return;
    autosave.reloadLatest(conflict.latest, conflict.etag);
    setEditorDoc((prev) => ({ content: conflict.latest ?? '', revision: (prev?.revision ?? 0) + 1 }));
    setConflict(null);
  };

  const overwrite = () => {
    if (!autosave || !conflict?.etag || conflict.latest === null) return;
    setConflict({ ...conflict, busy: true });
    void autosave.overwrite(conflict.latest, conflict.etag).then((result) => {
      if (result.status === 'saved') {
        setConflict(null);
      } else if (result.status === 'failed') {
        setConflict((prev) => (prev ? { ...prev, busy: false, error: result.error } : prev));
      }
    });
  };

  const toolbarActions = loaded ? (
    <>
      {conflictOpen && conflictHidden ? (
        <Pressable
          testID="drive-md-compare"
          onPress={() => setConflictHidden(false)}
          accessibilityRole="button"
          accessibilityLabel="Compare versions"
          style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
        >
          <AlertTriangle size={20} color={colors.statusWarn} />
        </Pressable>
      ) : null}
      <Pressable
        testID="drive-md-mode"
        onPress={() => {
          const next: EditorMode = mode === 'styled' ? 'raw' : 'styled';
          editorRef.current?.setMode(next);
          setMode(next);
        }}
        accessibilityRole="button"
        accessibilityLabel={mode === 'styled' ? 'Show Markdown source' : 'Show formatted text'}
        style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
      >
        {mode === 'styled' ? <Code2 size={20} color={colors.textPrimary} /> : <FileText size={20} color={colors.textPrimary} />}
      </Pressable>
    </>
  ) : null;

  let body: React.ReactNode;
  if (doc.isError) {
    const offline = doc.error instanceof DrivePreviewNeedsConnectionError;
    body = (
      <PreviewMessage
        testID="drive-md-error"
        icon={offline ? <WifiOff size={44} color={colors.textMuted} strokeWidth={1.4} /> : undefined}
        title={offline ? 'Not saved on this device' : 'Couldn’t open this file'}
        detail={describePreviewError(doc.error)}
        actions={
          <PreviewButton
            label="Try again"
            onPress={() => {
              if (openedOffline !== isOffline) setOpenedOffline(isOffline);
              else void doc.refetch();
            }}
            testID="drive-md-retry"
          />
        }
      />
    );
  } else if (!loaded) {
    body = <PreviewMessage testID="drive-md-loading" busy title="Loading…" />;
  } else {
    body = (
      <MarkdownEditorSheet
        ref={editorRef}
        testID="drive-md-editor"
        docKey={`drive:${item.id}`}
        revision={editorDoc?.revision ?? 0}
        initialMarkdown={editorDoc?.content ?? loaded.content}
        title={item.name}
        surface={loaded.inNoteFolder ? 'note' : 'drive'}
        supportsNoteWikilinks={loaded.inNoteFolder}
        currentItemId={item.id}
        readOnly={loaded.readOnly}
        autoFocus={!loaded.readOnly}
        showHeader={false}
        framed={!embedded}
        hostSlot={embedded ? 'overlay' : 'primary'}
        initialMode={mode}
        onModeChange={setMode}
        host={host}
        apiClient={apiClient}
        isOffline={isOffline}
        notePath={notePath}
        {...(attachmentSyntax ? { attachmentSyntax } : {})}
        attachTarget={attachTarget}
        attachDestination={attachmentDestination}
        onChangeMarkdown={(markdown) => autosave?.edit(markdown)}
        onOpenItemLink={openLinkOutside}
        onOpenAttachment={openAttachmentOutside}
      />
    );
  }

  return (
    <PreviewFrame
      item={item}
      subtitle={loaded ? describeSaveStatus(snapshot, loaded.readOnly, savedOfflineQueued || isOffline) : null}
      onClose={() => void close()}
      onOpenDetails={onOpenDetails}
      onShare={shareMarkdown}
      shareBusy={share.busy}
      shareProgress={share.progressState}
      onCancelShare={share.cancel}
      isOffline={isOffline}
      isAvailableOffline={isAvailableOffline}
      itemActions={wrappedItemActions}
      notice={closeNotice ?? share.notice ?? (snapshot?.status === 'failed' ? snapshot.error : null)}
      toolbarActions={toolbarActions}
      embedded={embedded}
      testID="drive-md-preview"
      frameBody={false}
      childOwnsBottomSafeArea
    >
      <View style={styles.fill}>{body}</View>
      {conflictOpen && !conflictHidden && conflict && snapshot ? (
        <MarkdownConflictSheet
          fileName={item.name}
          latest={conflict.latest}
          draft={snapshot.draft}
          busy={conflict.busy}
          error={conflict.error}
          onReloadLatest={reloadLatest}
          onOverwrite={overwrite}
          onRetryLatest={loadLatest}
          onDiscard={discardAndClose}
          onDismiss={() => setConflictHidden(true)}
        />
      ) : null}
    </PreviewFrame>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  iconButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
