/*
 * Workbench Scratchpad panel backed by the Workspace's private on-disk
 * Scratchpad (/api/v1/notes/scratchpad).
 *
 * Shares a single same-tab NoteSession instance with Notes -> Scratchpad via
 * sharedScratchpadSessionRegistry (use-scratchpad.ts) and lazy-loads
 * CodeMirror + FormatBar inside the Workbench chunk so neither enters entry,
 * workspace, or /mail.
 */
import { useNavigate } from '@tanstack/react-router';
import { AlertTriangle, ExternalLink, FilePlus2, RotateCcw } from 'lucide-react';
import { lazy, Suspense, useCallback, useId, useState } from 'react';
import { IconButton, Tip } from '../components/ui/icon-button';
import { useDriveUploads } from '../drive/uploads';
import {
  deriveScratchpadNoteTitle,
  useSaveScratchpadAsNote,
  useScratchpadSession,
} from '../notes/use-scratchpad';
import { useUnloadBlocker } from '../shell/unload-guard';
import './workbench-scratchpad.css';

export { deriveScratchpadNoteTitle };

const ScratchpadMarkdownEditor = lazy(() =>
  import('../notes/markdown-editor').then((module) => ({ default: module.MarkdownEditor })),
);

export interface WorkbenchScratchpadPanelProps {
  userID: string;
}

export function WorkbenchScratchpadPanel({ userID }: WorkbenchScratchpadPanelProps) {
  const navigate = useNavigate();
  const { canWrite, readOnly } = useDriveUploads();
  const session = useScratchpadSession(userID);
  const editorOrigin = useId();
  const [formatSlot, setFormatSlot] = useState<HTMLDivElement | null>(null);
  const { promoting, promoteError, clearPromoteError, saveAsNote } = useSaveScratchpadAsNote(userID, session, {
    canWrite,
    readOnly,
  });

  useUnloadBlocker(() => session.dirty() || session.pending());

  const handleEditorChange = useCallback((nextContent: string) => {
    clearPromoteError();
    session.onChange(nextContent, editorOrigin);
  }, [clearPromoteError, editorOrigin, session.onChange]);

  const handleEditorBlur = useCallback(() => {
    if (session.dirty()) {
      void session.flushSave();
    }
  }, [session.dirty, session.flushSave]);

  const handleOpenInNotes = useCallback(() => {
    void navigate({
      to: '/notes',
      search: { view: 'scratchpad' },
    });
  }, [navigate]);

  const { doc, problem, working } = session;
  const conflict = problem?.kind === 'conflict';
  const hasContent = session.draftContent.trim().length > 0;
  const canPromote =
    canWrite &&
    !readOnly &&
    Boolean(doc) &&
    hasContent &&
    !promoting &&
    !session.offline &&
    !problem;

  const statusText = problem
    ? 'Autosave paused'
    : session.offline
      ? session.dirty() && session.local === 'stored'
        ? 'Offline · saved locally'
        : 'Offline'
      : promoting
        ? 'Saving note…'
        : session.status === 'saving'
          ? 'Saving…'
          : session.notice || (session.status === 'saved' ? 'Saved' : '');

  if (!doc) {
    return (
      <div className="workbench-scratchpad-panel" data-testid="workbench-scratchpad">
        <div className="workbench-scratchpad-state">
          {session.loading === 'opening' || session.loading === 'indexing' ? (
            <p role="status">Opening Scratchpad…</p>
          ) : (
            <>
              <p role="alert">{session.error || 'Could not open Scratchpad.'}</p>
              <button
                type="button"
                className="secondary-button"
                data-testid="workbench-scratchpad-retry"
                onClick={session.refresh}
              >
                Try again
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="workbench-scratchpad-panel" data-testid="workbench-scratchpad" tabIndex={-1}>
      <div className="workbench-scratchpad-toolbar">
        <span
          className="workbench-scratchpad-status"
          role="status"
          data-testid="workbench-scratchpad-status"
          data-alert={Boolean(problem || session.offline) || undefined}
        >
          {statusText}
        </span>
        <div className="workbench-scratchpad-actions">
          <IconButton
            icon={ExternalLink}
            label="Open Scratchpad in Notes"
            data-testid="workbench-scratchpad-open-notes"
            onClick={handleOpenInNotes}
          />
          <Tip
            side="bottom"
            label={
              readOnly || !canWrite
                ? 'This Workspace is read-only'
                : hasContent
                  ? 'Save Scratchpad as a new Note and clear it'
                  : 'Write something in Scratchpad first'
            }
          >
            <button
              type="button"
              className="workbench-scratchpad-promote"
              data-testid="workbench-scratchpad-save-as-note"
              disabled={!canPromote}
              onClick={() => void saveAsNote()}
            >
              <FilePlus2 size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>Save as Note</span>
            </button>
          </Tip>
        </div>
      </div>

      <div className="workbench-scratchpad-format-row">
        <div ref={setFormatSlot} className="notes-format-slot" />
      </div>

      {problem && (
        <div
          className="workbench-scratchpad-banner"
          data-tone="warn"
          role="alert"
          data-testid="workbench-scratchpad-problem"
        >
          <span className="workbench-scratchpad-banner-text">
            <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {conflict
                ? 'Scratchpad changed in storage.'
                : 'Scratchpad could not be synced.'}
            </span>
          </span>
          <span className="workbench-scratchpad-banner-actions">
            {conflict && (
              <button
                type="button"
                className="workbench-scratchpad-banner-btn"
                disabled={working}
                onClick={() => void session.reloadLatest()}
              >
                <RotateCcw size={12} strokeWidth={1.75} aria-hidden="true" /> Reload
              </button>
            )}
            <button
              type="button"
              className="workbench-scratchpad-banner-btn"
              onClick={handleOpenInNotes}
            >
              Resolve in Notes
            </button>
          </span>
        </div>
      )}

      {(promoteError || session.error) && (
        <div
          className="workbench-scratchpad-banner"
          data-tone="error"
          role="alert"
          data-testid="workbench-scratchpad-error"
        >
          <span className="workbench-scratchpad-banner-text">
            {promoteError || session.error}
          </span>
          {!problem && session.dirty() && (
            <button
              type="button"
              className="workbench-scratchpad-banner-btn"
              onClick={() => void session.flushSave()}
            >
              Retry save
            </button>
          )}
        </div>
      )}

      {session.dirty() && session.local === 'failed' && (
        <div className="workbench-scratchpad-banner" data-tone="error" role="alert">
          <span className="workbench-scratchpad-banner-text">
            This browser could not store a recovery draft. Keep Scratchpad open until it saves.
          </span>
        </div>
      )}

      <div className="workbench-scratchpad-editor">
        <Suspense
          fallback={
            <div className="workbench-scratchpad-state">
              <p role="status">Loading editor…</p>
            </div>
          }
        >
          <ScratchpadMarkdownEditor
            standalone
            surface="workbench"
            docKey={`${doc.id}:${session.source.revision}`}
            userID={userID}
            initialContent={session.draftContent}
            liveContent={session.draftContent}
            liveOrigin={session.draftOrigin}
            editorOrigin={editorOrigin}
            formatSlot={formatSlot}
            placeholder="Jot down quick notes…"
            ariaLabel="Scratchpad"
            className="workbench-scratchpad-editor-host"
            testID="workbench-scratchpad-editor"
            onChange={handleEditorChange}
            onBlur={handleEditorBlur}
          />
        </Suspense>
      </div>
    </div>
  );
}
