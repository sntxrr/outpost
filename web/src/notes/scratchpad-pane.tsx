/*
 * Full Notes Scratchpad editor surface shown when selecting Scratchpad in the
 * Notes App Drawer (/notes?view=scratchpad).
 *
 * Shares the exact same same-tab NoteSession with WorkbenchScratchpadPanel via
 * useScratchpadSession so edits stay live-synced across both surfaces with
 * zero 412 conflicts, provides the full Notes FormatBar, and offers Save as Note.
 */
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Check, ChevronLeft, Copy, FilePlus2, NotebookPen, RotateCcw } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import { APIError } from '../api/result';
import { Tip } from '../components/ui/icon-button';
import { useDriveUploads } from '../drive/uploads';
import { PillarBar } from '../shell/pillar-frame';
import { useUnloadBlocker } from '../shell/unload-guard';
import { NoteConflictDiff } from './note-conflict-diff';
import { useSaveScratchpadAsNote, useScratchpadSession } from './use-scratchpad';
import './notes.css';

const MarkdownEditor = lazy(() => import('./markdown-editor').then((m) => ({ default: m.MarkdownEditor })));

export interface NotesScratchpadPaneProps {
  userID: string;
  back?: { label: string; onBack: () => void };
  onFilterTag?: (tag: string) => void;
}

export function NotesScratchpadPane({ userID, back, onFilterTag }: NotesScratchpadPaneProps) {
  const { canWrite, readOnly } = useDriveUploads();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const editorWidth = prefs?.notes_editor_width ?? 'standard';
  const session = useScratchpadSession(userID);
  const editorOrigin = useId();
  const [formatSlot, setFormatSlot] = useState<HTMLDivElement | null>(null);
  const [confirmation, setConfirmation] = useState<{ kind: 'reload' } | { kind: 'overwrite'; etag: string } | null>(null);
  const [confirmError, setConfirmError] = useState('');
  const [copyFeedback, setCopyFeedback] = useState<{ state: 'idle' | 'copied' | 'failed'; message: string }>({
    state: 'idle',
    message: '',
  });
  const confirmationRef = useRef<HTMLDialogElement | null>(null);
  const cancelConfirmationRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const confirmationTitleID = useId();

  const { promoting, promoteError, clearPromoteError, saveAsNote } = useSaveScratchpadAsNote(userID, session, {
    canWrite,
    readOnly,
  });

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);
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

  const handleCopyUnsaved = async () => {
    const text = session.draft();
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    clearTimeout(copyTimerRef.current);
    setCopyFeedback({ state: ok ? 'copied' : 'failed', message: ok ? 'Copied' : 'Copy failed' });
    copyTimerRef.current = setTimeout(() => {
      setCopyFeedback({ state: 'idle', message: '' });
    }, 2500);
  };

  function confirmResolution(action: NonNullable<typeof confirmation>) {
    setConfirmError('');
    setConfirmation(action);
    confirmationRef.current?.showModal();
    cancelConfirmationRef.current?.focus();
  }

  async function resolveConfirmation() {
    if (!confirmation || session.pending()) return;
    if (confirmation.kind === 'overwrite') {
      await session.overwrite(confirmation.etag);
      confirmationRef.current?.close();
      return;
    }
    try {
      if (await session.reloadLatest()) confirmationRef.current?.close();
    } catch (error) {
      setConfirmError(error instanceof APIError ? error.message : 'Could not load the latest Scratchpad.');
    }
  }

  const { doc, problem, working } = session;
  const conflict = problem?.kind === 'conflict' ? problem : null;
  const overwriting = confirmation?.kind === 'overwrite';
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
      <section className="work-surface notes-editor-surface" aria-label="Scratchpad" data-testid="notes-scratchpad-pane">
        <PillarBar className="notes-editor-header">
          {back && (
            <button type="button" className="notes-phone-back" onClick={back.onBack}>
              <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              <span><span className="sr-only">Back to </span><bdi>{back.label}</bdi></span>
            </button>
          )}
        </PillarBar>
        <div className="notes-editor-message">
          {session.loading === 'opening' || session.loading === 'indexing' ? (
            <p role="status">Opening Scratchpad…</p>
          ) : (
            <>
              <p role="alert">{session.error || 'Could not open Scratchpad.'}</p>
              <button type="button" className="secondary-button" onClick={session.refresh}>Try again</button>
            </>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="work-surface notes-editor-surface" aria-label="Scratchpad" data-testid="notes-scratchpad-pane" tabIndex={-1}>
      <PillarBar className="notes-editor-header">
        <div className="notes-editor-meta">
          {back && (
            <button type="button" className="notes-phone-back" onClick={back.onBack}>
              <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              <span><span className="sr-only">Back to </span><bdi>{back.label}</bdi></span>
            </button>
          )}
          <span className="notes-folder-chip">
            <NotebookPen size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Scratchpad</span>
          </span>
        </div>

        <div ref={setFormatSlot} className="notes-format-slot" />

        <div className="notes-editor-controls">
          <span
            className="notes-save-status"
            role="status"
            data-testid="notes-scratchpad-status"
            data-alert={problem || session.offline ? true : undefined}
          >
            {statusText}
          </span>
          <div role="toolbar" aria-label="Scratchpad actions" className="notes-toolbar">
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
                className="notes-scratchpad-promote"
                data-testid="notes-scratchpad-save-as-note"
                disabled={!canPromote}
                onClick={() => void saveAsNote()}
              >
                <FilePlus2 size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>Save as Note</span>
              </button>
            </Tip>
          </div>
        </div>
      </PillarBar>

      {conflict && (
        <div className="notes-conflict-banner" data-testid="notes-scratchpad-conflict-banner">
          <AlertTriangle size={18} aria-hidden="true" />
          <div className="notes-conflict-copy">
            <div role="alert">
              <strong>Scratchpad changed in storage</strong>
              <p>Choose which version to keep. Your edits are still open.</p>
            </div>
            <NoteConflictDiff latest={conflict.latest?.content} draft={session.comparisonDraft} />
          </div>
          <div className="notes-conflict-actions">
            <button
              type="button"
              className="primary-button"
              disabled={working}
              onClick={() => confirmResolution({ kind: 'reload' })}
            >
              <RotateCcw size={16} strokeWidth={1.5} aria-hidden="true" />Reload latest
            </button>
            {session.dirty() && (
              <button
                type="button"
                className="secondary-button"
                disabled={working || !conflict.latest || session.offline}
                onClick={() => conflict.latest && confirmResolution({ kind: 'overwrite', etag: conflict.latest.etag })}
              >
                Overwrite
              </button>
            )}
            <span className="notes-copy-wrap">
              <button
                type="button"
                className="secondary-button"
                data-copied={copyFeedback.state === 'copied' || undefined}
                data-failed={copyFeedback.state === 'failed' || undefined}
                onClick={() => void handleCopyUnsaved()}
              >
                {copyFeedback.state === 'copied' ? <Check size={16} strokeWidth={1.5} aria-hidden="true" /> : <Copy size={16} strokeWidth={1.5} aria-hidden="true" />}
                Copy unsaved text
              </button>
              <span className="notes-copy-status" role="status" data-visible={copyFeedback.message ? 'true' : 'false'}>
                {copyFeedback.message}
              </span>
            </span>
          </div>
        </div>
      )}

      {(promoteError || session.error) && (
        <div className="notes-error-banner" role="alert" data-testid="notes-scratchpad-error">
          <span>{promoteError || session.error}</span>
          {!problem && session.dirty() && (
            <button type="button" className="secondary-button" onClick={() => void session.flushSave()}>
              Retry save
            </button>
          )}
        </div>
      )}

      {session.dirty() && session.local === 'failed' && (
        <p className="notes-error-banner" role="alert">
          This browser could not store a recovery draft. Keep Scratchpad open until it saves.
        </p>
      )}

      <div className="notes-editor-column notes-scratchpad-column" data-editor-width={editorWidth}>
        <div className="notes-scratchpad-heading">
          <h1 className="notes-scratchpad-title">Scratchpad</h1>
          <p className="notes-scratchpad-subtitle">Private quick notes synced with Workbench.</p>
        </div>

        <Suspense fallback={<p className="notes-editor-status" role="status">Loading editor…</p>}>
          <MarkdownEditor
            standalone
            surface="scratchpad"
            docKey={`${doc.id}:${session.source.revision}`}
            userID={userID}
            initialContent={session.draftContent}
            liveContent={session.draftContent}
            liveOrigin={session.draftOrigin}
            editorOrigin={editorOrigin}
            formatSlot={formatSlot}
            placeholder="Jot down quick notes…"
            ariaLabel="Scratchpad"
            className="notes-scratchpad-editor-host"
            testID="notes-scratchpad-editor"
            onFilterTag={onFilterTag}
            onChange={handleEditorChange}
            onBlur={handleEditorBlur}
          />
        </Suspense>
      </div>

      <dialog
        ref={confirmationRef}
        className="notes-confirm-dialog"
        aria-labelledby={confirmationTitleID}
        data-testid={overwriting ? 'overwrite-scratchpad-dialog' : 'reload-scratchpad-dialog'}
        onCancel={(event) => { if (session.pending()) event.preventDefault(); }}
      >
        <div className="notes-confirm-content">
          <h1 id={confirmationTitleID}>{overwriting ? 'Overwrite the saved Scratchpad?' : 'Reload latest Scratchpad?'}</h1>
          <p>{overwriting
            ? 'Your draft will replace the saved Scratchpad shown in the comparison.'
            : 'Reloading will discard your unsaved Scratchpad edits.'}</p>
          {confirmError && <p className="inline-error" role="alert">{confirmError}</p>}
          <div className="account-actions">
            <button ref={cancelConfirmationRef} type="button" className="secondary-button" disabled={working}
              onClick={() => confirmationRef.current?.close()}>Cancel</button>
            <button type="button" className="primary-button" disabled={working}
              onClick={() => void resolveConfirmation()}>
              {overwriting ? 'Overwrite Scratchpad' : 'Discard and reload'}
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}
