import * as Clipboard from 'expo-clipboard';
import React, { useCallback, useState } from 'react';

import {
  copyTaskDescriptionConflictText,
  resolveTaskDescriptionConflictOverwrite,
  resolveTaskDescriptionConflictReloadLatest,
  type PendingChangesEngine,
} from '@/queue';
import type { DurableWave2StagingStore } from '@/storage';
import { ConflictCompareSheet } from '@/surfaces';

export interface TaskDescriptionConflictModalProps {
  readonly visible: boolean;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly taskRef?: string;
  readonly localDescription: string;
  readonly serverDescription: string;
  readonly serverEtag: string | null;
  /** Durable pending change ID when backed by `task_description_conflicts` in `durable.db`. */
  readonly pendingChangeId?: string | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  /** Injectable clipboard writer (defaults to `expo-clipboard`). */
  readonly copyToClipboard?: (text: string) => void | Promise<void>;
  readonly onReloadLatest: (result: {
    readonly serverDescription: string;
    readonly serverEtag: string | null;
  }) => void | Promise<void>;
  readonly onOverwrite: (result: {
    readonly description: string;
    readonly serverEtag: string | null;
  }) => void | Promise<void>;
  readonly onClose: () => void;
  readonly testID?: string;
}

/**
 * Two-version compare sheet for `412 Precondition Failed` conflicts on a Task's
 * Markdown `description` (ADR-0036 / ADR-0038 / #1117 / #1213).
 *
 * Composes shared `ConflictCompareSheet` and bridges both durable offline
 * conflicts (`task_description_conflicts` in `durable.db`) and online `412`
 * conflicts, offering **Reload latest**, **Overwrite** (anchored to the reviewed
 * server ETag/prose), and **Copy unsaved text**.
 */
export function TaskDescriptionConflictModal({
  visible,
  taskId,
  taskTitle,
  taskRef,
  localDescription,
  serverDescription,
  serverEtag,
  pendingChangeId = null,
  queueEngine = null,
  stagingStore = null,
  copyToClipboard,
  onReloadLatest,
  onOverwrite,
  onClose,
  testID = 'task-desc-conflict-modal',
}: TaskDescriptionConflictModalProps) {
  const [busyAction, setBusyAction] = useState<'reload' | 'overwrite' | 'copy' | null>(null);
  const [copied, setCopied] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const resetKey = `${visible}:${taskId}:${pendingChangeId ?? ''}`;
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    if (visible) {
      setBusyAction(null);
      setCopied(false);
      setErrorMsg(null);
    }
  }

  const writeClipboard = useCallback(
    async (text: string) => {
      if (copyToClipboard) {
        await copyToClipboard(text);
        return;
      }
      await Clipboard.setStringAsync(text);
    },
    [copyToClipboard],
  );

  const handleCopyUnsaved = useCallback(async () => {
    if (busyAction) return;
    setBusyAction('copy');
    setErrorMsg(null);
    try {
      if (stagingStore && pendingChangeId) {
        await copyTaskDescriptionConflictText(
          stagingStore,
          pendingChangeId,
          writeClipboard,
        );
      } else {
        await writeClipboard(localDescription);
      }
      setCopied(true);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not copy unsaved text.',
      );
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, localDescription, pendingChangeId, stagingStore, writeClipboard]);

  const handleReloadLatest = useCallback(async () => {
    if (busyAction) return;
    setBusyAction('reload');
    setErrorMsg(null);
    try {
      let resolvedServerDesc = serverDescription;
      let resolvedServerEtag = serverEtag;
      if (pendingChangeId && queueEngine && stagingStore) {
        const res = await resolveTaskDescriptionConflictReloadLatest(
          queueEngine,
          stagingStore,
          pendingChangeId,
        );
        resolvedServerDesc = res.serverDescription;
        resolvedServerEtag = res.serverEtag;
      } else if (stagingStore) {
        await stagingStore.deleteTaskDescriptionConflict(taskId).catch(() => undefined);
      }
      await onReloadLatest({
        serverDescription: resolvedServerDesc,
        serverEtag: resolvedServerEtag,
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not reload latest description.',
      );
    } finally {
      setBusyAction(null);
    }
  }, [
    busyAction,
    onReloadLatest,
    pendingChangeId,
    queueEngine,
    serverDescription,
    serverEtag,
    stagingStore,
    taskId,
  ]);

  const handleOverwrite = useCallback(async () => {
    if (busyAction) return;
    setBusyAction('overwrite');
    setErrorMsg(null);
    try {
      if (pendingChangeId && queueEngine && stagingStore) {
        await resolveTaskDescriptionConflictOverwrite(
          queueEngine,
          stagingStore,
          pendingChangeId,
          {
            description: localDescription,
            ...(serverEtag ? { serverEtag } : {}),
          },
        );
      } else if (stagingStore) {
        await stagingStore.deleteTaskDescriptionConflict(taskId).catch(() => undefined);
      }
      await onOverwrite({
        description: localDescription,
        serverEtag,
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not overwrite description.',
      );
    } finally {
      setBusyAction(null);
    }
  }, [
    busyAction,
    localDescription,
    onOverwrite,
    pendingChangeId,
    queueEngine,
    serverEtag,
    stagingStore,
    taskId,
  ]);

  return (
    <ConflictCompareSheet
      visible={visible}
      title="Description conflict"
      subtitle={taskRef ? `${taskRef} · ${taskTitle}` : taskTitle}
      description="This task’s description was updated on another device while you were editing. Compare both versions before choosing how to resolve it."
      remoteLabel="Latest on server"
      remoteText={serverDescription}
      remoteEmptyPlaceholder="(Empty description)"
      localLabel="Your unsaved version"
      localText={localDescription}
      localEmptyPlaceholder="(Empty description)"
      busy={busyAction !== null}
      error={errorMsg}
      onReloadLatest={handleReloadLatest}
      onOverwrite={handleOverwrite}
      onCopyUnsaved={handleCopyUnsaved}
      copied={copied}
      onDismiss={onClose}
      tabletMaxWidth={720}
      backdropAccessibilityLabel="Close description conflict"
      testID={testID}
      sheetTestID={`${testID}-surface`}
    />
  );
}
