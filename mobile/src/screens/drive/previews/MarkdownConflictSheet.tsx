import * as Clipboard from 'expo-clipboard';
import React, { useState } from 'react';

import { ConflictCompareSheet } from '@/surfaces';

export interface MarkdownConflictSheetProps {
  readonly visible?: boolean;
  readonly fileName: string;
  /** `null` while the latest version is loading. */
  readonly latest: string | null;
  readonly draft: string;
  readonly busy?: boolean;
  readonly error?: string | null;
  /** Present inside a native `<Modal>` (defaults to `true` so it covers the full preview including toolbar). */
  readonly useModal?: boolean;
  readonly onReloadLatest: () => void;
  readonly onOverwrite: () => void;
  /** Loads the latest version again after it failed to load. */
  readonly onRetryLatest: () => void;
  /** Closes the file and throws the unsaved draft away. */
  readonly onDiscard: () => void;
  readonly onDismiss: () => void;
  readonly testID?: string;
}

/**
 * `412` two-version compare for a Drive `.md` file: "Latest in storage" vs "Your draft",
 * backed by the shared `ConflictCompareSheet` primitive (ADR-0038).
 */
export function MarkdownConflictSheet({
  visible = true,
  fileName,
  latest,
  draft,
  busy = false,
  error,
  useModal = true,
  onReloadLatest,
  onOverwrite,
  onRetryLatest,
  onDiscard,
  onDismiss,
  testID = 'drive-md-conflict',
}: MarkdownConflictSheetProps) {
  const [copied, setCopied] = useState(false);
  const latestFailed = latest === null && Boolean(error);

  return (
    <ConflictCompareSheet
      visible={visible}
      title={`${fileName} changed somewhere else`}
      description="Your edits weren’t saved, so nothing was lost. Pick the version to keep."
      remoteLabel="Latest in storage"
      remoteText={latest}
      remoteLoadFailed={latestFailed}
      remoteLoadFailedMessage="Couldn’t load the latest version."
      localLabel="Your draft"
      localText={draft}
      busy={busy}
      error={error}
      onReloadLatest={onReloadLatest}
      reloadLabel="Reload latest"
      onOverwrite={onOverwrite}
      overwriteLabel="Overwrite with my draft"
      onRetryRemote={onRetryLatest}
      retryRemoteLabel="Try again"
      onCopyUnsaved={() => {
        void Clipboard.setStringAsync(draft).then(() => setCopied(true));
      }}
      copied={copied}
      onDiscard={onDiscard}
      discardLabel="Discard my draft and close"
      onDismiss={onDismiss}
      useModal={useModal}
      backdropAccessibilityLabel="Close version conflict comparison"
      testID={testID}
    />
  );
}
