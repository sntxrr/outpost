import React from 'react';

import { ConflictCompareSheet } from '@/surfaces';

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
 * Two-version compare for a `412` on a Note or the `Scratchpad` backed by the
 * shared `ConflictCompareSheet` primitive (ADR-0038).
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
  return (
    <ConflictCompareSheet
      visible={visible}
      title={
        kind === 'scratchpad'
          ? 'Scratchpad changed on another device'
          : 'This note changed on another device'
      }
      description="Compare both versions and choose what to keep. Nothing you typed is lost."
      remoteLabel="Latest in storage"
      remoteText={latest}
      localLabel="Your draft"
      localText={draft}
      busy={busy}
      error={error}
      onReloadLatest={onReloadLatest}
      onSaveCopy={onSaveCopy}
      saveCopyLabel={
        kind === 'scratchpad' ? 'Save local copy as Note' : 'Save as Conflict Copy'
      }
      onOverwrite={onOverwrite}
      onCopyUnsaved={onCopyUnsaved}
      onDismiss={onDismiss}
      tabletMaxWidth={860}
      backdropAccessibilityLabel="Close version compare"
      testID={testID}
    />
  );
}
