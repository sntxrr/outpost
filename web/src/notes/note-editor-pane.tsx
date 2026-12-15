import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useBlocker, useNavigate } from '@tanstack/react-router';
import type { EditorView } from '@codemirror/view';
import { AlertTriangle, ArrowLeft, Check, ChevronLeft, Copy, Folder, RotateCcw, Trash2 } from 'lucide-react';
import {
  lazy, Suspense, useCallback, useEffect, useEffectEvent, useId, useImperativeHandle, useRef, useState,
  type FormEvent, type KeyboardEvent, type RefObject,
} from 'react';
import { APIError } from '../api/result';
import { IconButton, Tip } from '../components/ui/icon-button';
import { preferencesQuery, useCapabilities } from '../api/queries';
import { useCreateRegistry } from '../shell/create-actions';
import { PillarBar } from '../shell/pillar-frame';
import { recordRecentItem } from '../shell/recent-items';
import { useUnloadBlocker } from '../shell/unload-guard';
import { AddToTasksMenu } from '../tasks/add-to-tasks';
import { toMarkdownFilename, type NoteDocument } from './api';
import { useNotesDraft } from './note-draft-store';
import { useNoteSession } from './use-note-session';
import { NoteConflictDiff } from './note-conflict-diff';
import { leadingHeading, leadingHeadingRange } from './frontmatter';
import { NoteMenuButton, type NoteMenuActions } from './note-actions';
import { moveNoteWithUndo, NoteMoveDialog } from './move-dialog';
import type { EditorMode } from './editor-buffer';
import { NoteTemplateDialog } from './templates';
import '../drive/drive.css';
import './notes.css';

/** Names Outpost gives a note nobody has titled yet: the field shows them as an empty "Untitled". */
const placeholderTitle = /^Untitled(?: \d+)?$/;

const MarkdownEditor = lazy(() => import('./markdown-editor').then((m) => ({ default: m.MarkdownEditor })));

const MAX_REMEMBERED_MODES = 24;
const rememberedEditorModes = new Map<string, EditorMode>();

function editorModeKey(userID: string, itemID: string): string {
  return `${userID}\0${itemID}`;
}

function readRememberedEditorMode(userID: string, itemID: string): EditorMode {
  return rememberedEditorModes.get(editorModeKey(userID, itemID)) ?? 'styled';
}

function saveRememberedEditorMode(userID: string, itemID: string, mode: EditorMode) {
  const key = editorModeKey(userID, itemID);
  rememberedEditorModes.delete(key);
  rememberedEditorModes.set(key, mode);
  while (rememberedEditorModes.size > MAX_REMEMBERED_MODES) {
    const oldest = rememberedEditorModes.keys().next().value;
    if (oldest === undefined) break;
    rememberedEditorModes.delete(oldest);
  }
}

let lastCopyAnnouncement = '';

function legacyCopyText(text: string): boolean {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

const FOCUS_STEAL_GUARD_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="textbox"], dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]';

export interface FocusTargetLike {
  closest(selector: string): unknown;
}

export interface FocusContainerLike {
  contains(target: unknown): boolean;
}

/**
 * Returns false if the user has already moved focus into an interactive input,
 * combobox, dialog, or menu outside this editor pane (for example opening the
 * header search bar with Cmd/Ctrl+K while the lazy editor chunk finishes loading).
 */
export function shouldAutoFocusNoteTitle(
  active: FocusTargetLike | null,
  pane: FocusContainerLike | null,
  doc?: { body?: unknown; documentElement?: unknown },
): boolean {
  if (!active || active === doc?.body || active === doc?.documentElement) return true;
  if (pane && pane.contains(active)) return true;
  return active.closest(FOCUS_STEAL_GUARD_SELECTOR) === null;
}

/** What the Notes page can ask of the open note. */
export interface NoteEditorHandle {
  /** Saves pending edits; false when they could not be saved. */
  flush: () => Promise<boolean>;
  /** Puts the cursor in the title (or the heading that is the title), selected, to rename it. */
  focusTitle: () => void;
  openMove: () => void;
}

export interface NoteEditorPaneProps {
  userID: string;
  itemID: string;
  surface: 'notes' | 'drive';
  backFolder?: string;
  /** On a phone, the way back to the list, named for it. */
  back?: { label: string; onBack: () => void };
  autoFocusTitle?: boolean;
  onTitleFocused?: () => void;
  onOpen?: (note: NoteDocument) => void;
  /** A Notes search to mark in the note's text. */
  highlight?: string;
  /** Optional Notes tag filter triggered by Cmd/Ctrl+Click on inline `#tag` pills. */
  onFilterTag?: (tag: string) => void;
  /** The note's ⋯ menu and the toolbar's Delete button, read each time the menu opens. */
  menu?: (doc: NoteDocument) => NoteMenuActions;
  handleRef?: RefObject<NoteEditorHandle | null>;
}

export function NoteEditorPane({
  userID,
  itemID,
  surface,
  backFolder,
  back,
  autoFocusTitle = false,
  onTitleFocused,
  onOpen,
  highlight,
  onFilterTag,
  menu,
  handleRef,
}: NoteEditorPaneProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: capabilities } = useCapabilities(userID);
  const readOnly = Boolean(capabilities && (capabilities.drive.read_only || !capabilities.features.drive_write));
  const canDelete = Boolean(capabilities?.features.drive_write && capabilities.drive.can_delete);
  const session = useNoteSession(userID, itemID, { readOnly });
  const { doc, problem, working } = session;
  const [mode, setMode] = useState<EditorMode>(() => readRememberedEditorMode(userID, itemID));
  useEffect(() => {
    saveRememberedEditorMode(userID, itemID, mode);
  }, [userID, itemID, mode]);
  const [moveOpen, setMoveOpen] = useState(false);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const editorWidth = prefs?.notes_editor_width ?? 'standard';
  const [insertTemplate, setInsertTemplate] = useState<(source: string) => void>();
  const openTemplate = useCallback((insert: (source: string) => void) => {
    setInsertTemplate(() => insert);
  }, []);

  const [titleValue, setTitleValue] = useState('');
  const [infoSlot, setInfoSlot] = useState<HTMLSpanElement | null>(null);
  const [formatSlot, setFormatSlot] = useState<HTMLDivElement | null>(null);
  // When the body opens with `# <note title>`, that heading is the title: the
  // title field hides and editing the heading renames the file.
  // `synced` is the heading text the file name last matched; only an edit away from it renames.
  const [bodyTitle, setBodyTitle] = useState<{ id: string; heading: string | null; synced: string }>();
  const titleInBody = bodyTitle?.id === itemID && bodyTitle.heading !== null;
  // The editor reports its leading heading once it has loaded, so this also says the body is ready.
  const [editorReady, setEditorReady] = useState(false);
  const [menuActions, setMenuActions] = useState<NoteMenuActions>();
  const onLeadingHeading = useCallback((heading: string | null) => {
    setEditorReady(true);
    setBodyTitle((previous) => {
      if (previous?.id === itemID) return previous.heading === heading ? previous : { ...previous, heading };
      return heading !== null && heading === docTitleRef.current ? { id: itemID, heading, synced: heading } : previous;
    });
  }, [itemID]);
  const docTitleRef = useRef<string | undefined>(undefined);
  docTitleRef.current = doc?.title;
  const [renameError, setRenameError] = useState('');
  const [confirmation, setConfirmation] = useState<{ kind: 'reload' } | { kind: 'overwrite'; etag: string } | null>(null);
  const [confirmError, setConfirmError] = useState('');
  const [copyFeedback, setCopyFeedback] = useState<{ state: 'idle' | 'copied' | 'failed'; message: string }>({
    state: 'idle', message: '',
  });
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const paneRef = useRef<HTMLElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const confirmationRef = useRef<HTMLDialogElement | null>(null);
  const cancelConfirmationRef = useRef<HTMLButtonElement | null>(null);
  const leaveDialogRef = useRef<HTMLDialogElement | null>(null);
  const stayButtonRef = useRef<HTMLButtonElement | null>(null);

  const titleID = useId();
  const pathID = useId();
  const titleErrorID = useId();
  const confirmationTitleID = useId();
  const leaveDialogTitleID = useId();
  const editorOrigin = useId();

  const handleEditorChange = useCallback((nextContent: string) => {
    session.onChange(nextContent, editorOrigin);
  }, [editorOrigin, session.onChange]);

  const shownTitle = (title: string | undefined) => title === undefined || placeholderTitle.test(title) ? '' : title;
  useEffect(() => {
    setTitleValue(shownTitle(doc?.title));
    setRenameError('');
  }, [doc?.title]);

  const reveal = useEffectEvent((loaded: NoteDocument) => onOpen?.(loaded));
  useEffect(() => {
    if (doc && problem?.kind !== 'missing') reveal(doc);
    // A body save must not reset the folder the user is browsing.
  }, [doc?.path, problem?.kind]);

  useEffect(() => {
    if (!doc || problem?.kind === 'missing') return;
    recordRecentItem(userID, {
      kind: surface === 'notes' ? 'note' : 'file',
      id: doc.id,
      title: doc.title,
      subtitle: doc.path,
    });
  }, [doc?.id, doc?.path, doc?.title, problem?.kind, surface, userID]);

  function navigateToNote(note: NoteDocument) {
    const options = { replace: true, ignoreBlocker: true };
    if (note.in_note_folder) {
      return navigate({ ...options, to: '/notes/$noteId', params: { noteId: note.id } });
    }
    return navigate({
      ...options, to: '/drive',
      search: { folder: note.parent_id || undefined, file: note.id },
    });
  }

  useEffect(() => {
    if (!doc || problem || working || session.dirty()) return;
    if ((surface === 'notes') !== doc.in_note_folder ||
        (surface === 'drive' && backFolder !== (doc.parent_id || undefined))) {
      void navigateToNote(doc);
    }
  }, [doc, surface, backFolder, problem, working]);

  function focusTitle() {
    const view = editorViewRef.current;
    // The heading that is the title: select its text, without the `#` marks.
    const heading = titleInBody && view ? leadingHeadingRange(view.state.doc.toString()) : null;
    if (view && heading) {
      view.dispatch({ selection: { anchor: heading.from, head: heading.to }, scrollIntoView: true });
      view.focus();
      return;
    }
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }

  useImperativeHandle(handleRef, () => ({
    flush: async () => {
      await session.flushSave();
      return !session.pending() && !session.dirty();
    },
    focusTitle,
    openMove: () => setMoveOpen(true),
  }));

  useEffect(() => {
    // Wait for the body, so a title that lives in the body's heading is the one focused.
    if (!autoFocusTitle || !doc || !editorReady) return;
    if (shouldAutoFocusNoteTitle(document.activeElement, paneRef.current, document)) {
      focusTitle();
    }
    onTitleFocused?.();
  }, [autoFocusTitle, doc, editorReady, onTitleFocused]);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  const titleDirty = !titleInBody && !!doc && titleValue !== shownTitle(doc.title);

  useEffect(() => {
    if (surface !== 'notes') return;
    useNotesDraft.getState().setActive(userID, itemID, session.isDirty || titleDirty);
  }, [surface, userID, itemID, session.isDirty, titleDirty]);

  useEffect(() => () => {
    if (surface === 'notes') {
      useNotesDraft.getState().clearItem(userID, itemID);
    }
  }, [surface, userID, itemID]);

  useUnloadBlocker(() => session.dirty() || session.pending() || titleDirty);

  const navBlocker = useBlocker({
    shouldBlockFn: async () => {
      let renameOk = true;
      if (!titleInBody && doc && titleValue !== shownTitle(doc.title)) {
        renameOk = await commitRename(false);
      }
      await session.flushSave();
      return !renameOk || session.dirty();
    },
    enableBeforeUnload: false,
    withResolver: true,
  });

  useEffect(() => {
    const dialog = leaveDialogRef.current;
    if (navBlocker.status === 'blocked' && !dialog?.open) {
      dialog?.showModal();
      stayButtonRef.current?.focus();
    } else if (navBlocker.status !== 'blocked' && dialog?.open) {
      dialog.close();
    }
  }, [navBlocker.status]);

  const toggleMode = useCallback(() => {
    setMode((prev) => (prev === 'styled' ? 'raw' : 'styled'));
  }, []);

  async function commitRename(focusBodyAfter = false): Promise<boolean> {
    if (!canDelete || !doc || problem) return true;
    if (session.offline) {
      setRenameError('Could not rename this note while offline.');
      return false;
    }
    if (!titleValue.trim() && placeholderTitle.test(doc.title)) {
      setRenameError('');
      if (focusBodyAfter) editorViewRef.current?.focus();
      return true;
    }
    const nextFileName = toMarkdownFilename(titleValue);
    if (!nextFileName) {
      setRenameError('Enter a note title.');
      return false;
    }
    if (nextFileName === doc.name) {
      setTitleValue(shownTitle(doc.title));
      setRenameError('');
      if (focusBodyAfter) editorViewRef.current?.focus();
      return true;
    }
    setRenameError('');
    try {
      const renamed = await session.rename(nextFileName);
      if (renamed && focusBodyAfter) editorViewRef.current?.focus();
      return Boolean(renamed);
    } catch (error) {
      setRenameError(error instanceof APIError ? error.message : 'Could not rename this note.');
      return false;
    }
  }

  async function renameFromHeading() {
    if (bodyTitle?.id !== itemID) return;
    const { synced } = bodyTitle;
    // Read the heading from the editor itself: the reported one can lag the last keystroke.
    const view = editorViewRef.current;
    const heading = view ? leadingHeading(view.state.doc.toString()) : bodyTitle.heading;
    // Only a heading the user edited renames, so a rename made elsewhere (Drive) is never undone.
    if (!heading?.trim() || heading === synced || !canDelete || !doc || problem || session.offline) return;
    const nextFileName = toMarkdownFilename(heading);
    if (!nextFileName || nextFileName === doc.name) return;
    try {
      // Save the body first, so a rename that rewrites links in this note doesn't collide with an unsaved draft.
      await session.flushSave();
      if (session.dirty() || session.pending()) return;
      if (await session.rename(nextFileName)) {
        setBodyTitle((previous) => previous?.id === itemID ? { ...previous, synced: heading } : previous);
      }
      setRenameError('');
    } catch (error) {
      setRenameError(error instanceof APIError ? error.message : 'Could not rename this note.');
    }
  }

  const handleTitleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void commitRename(true);
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setTitleValue(shownTitle(doc?.title));
      setRenameError('');
      editorViewRef.current?.focus();
    }
  };

  const handleCopyUnsaved = async () => {
    const text = session.draft();
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      } else {
        ok = legacyCopyText(text);
      }
    } catch {
      ok = legacyCopyText(text);
    }

    clearTimeout(copyTimerRef.current);
    let message = ok ? 'Copied' : 'Copy failed';
    if (message === lastCopyAnnouncement) {
      message += '\u00A0';
    }
    lastCopyAnnouncement = message;
    setCopyFeedback({ state: ok ? 'copied' : 'failed', message });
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
      setConfirmError(error instanceof APIError ? error.message : 'Could not load the latest version from storage.');
    }
  }

  async function saveRecovery(action: 'copy' | 'recreate') {
    const created = await session.createRecovery(action);
    if (created) void navigateToNote(created);
  }

  function closeNote() {
    session.discard();
    const options = { replace: true, ignoreBlocker: true };
    if (surface === 'notes') {
      void navigate({ ...options, to: '/notes' });
    } else {
      void navigate({ ...options, to: '/drive', search: { folder: doc?.parent_id || backFolder } });
    }
  }

  async function refreshLocations() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['notes', userID] }),
      queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
    ]);
  }

  async function moveNote(destination: string | undefined, destinationName?: string) {
    if (!doc) return;
    await session.flushSave();
    if (session.pending() || session.dirty() || problem) throw new Error('Finish saving the note before moving it.');
    // The note stays open: its new path shows once the session reloads it.
    await moveNoteWithUndo({
      note: doc, destination, destinationName,
      after: () => {
        session.refresh();
        void refreshLocations();
      },
    });
  }

  const backTarget = doc?.parent_id || undefined;
  const missing = problem?.kind === 'missing';
  const conflict = problem?.kind === 'conflict' ? problem : null;
  const recovering = missing && session.dirty();
  const overwriting = confirmation?.kind === 'overwrite';

  if (!doc || (missing && !recovering)) {
    return (
      <section className="work-surface notes-editor-surface" aria-label="Markdown editor">
        {back ? (
          <PillarBar className="notes-editor-header">
            <button type="button" className="notes-phone-back" onClick={back.onBack}>
              <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" /><span><span className="sr-only">Back to </span><bdi>{back.label}</bdi></span>
            </button>
          </PillarBar>
        ) : surface === 'drive' ? (
          <PillarBar className="notes-editor-header">
            <Link to="/drive" search={{ folder: backFolder }} className="notes-back-link">
              <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />Back to folder
            </Link>
          </PillarBar>
        ) : (
          <PillarBar className="notes-editor-header" aria-hidden="true" />
        )}
        <div className="notes-editor-message">
          {session.loading === 'opening' || session.loading === 'indexing' ? (
            <p role="status">{session.loading === 'indexing' ? 'Indexing files…' : 'Opening note…'}</p>
          ) : missing ? (
            <><p role="status">This Markdown file was deleted or is no longer available.</p>
              <button type="button" className="secondary-button" onClick={closeNote}>Close note</button></>
          ) : (
            <><p role="alert">{session.error || 'Could not open this Markdown file.'}</p>
              <button type="button" className="secondary-button" onClick={session.refresh}>Try again</button></>
          )}
        </div>
      </section>
    );
  }

  return (
    <section ref={paneRef} className="work-surface notes-editor-surface" aria-label={doc.title} data-testid="note-editor-pane" tabIndex={-1}>
      <PillarBar className="notes-editor-header">
        <div className="notes-editor-meta">
          {back && (
            <button type="button" className="notes-phone-back" onClick={back.onBack}>
              <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" /><span><span className="sr-only">Back to </span><bdi>{back.label}</bdi></span>
            </button>
          )}
          {surface === 'drive' && (
            <Link to="/drive" search={{ folder: backTarget }} className="notes-back-link">
              <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />Back to folder
            </Link>
          )}
          {surface === 'notes' && canDelete ? (
            <Tip side="bottom" label="Move note">
              <button type="button" className="notes-folder-chip" aria-describedby={pathID}
                aria-label={`Move note (in ${folderName(doc.path)})`}
                disabled={working || Boolean(problem) || session.offline}
                onClick={() => setMoveOpen(true)}>
                <Folder size={14} strokeWidth={1.75} aria-hidden="true" /><bdi>{folderName(doc.path)}</bdi>
              </button>
            </Tip>
          ) : (
            <span className="notes-folder-chip" aria-describedby={pathID}>
              <Folder size={14} strokeWidth={1.75} aria-hidden="true" /><bdi>{folderName(doc.path)}</bdi>
            </span>
          )}
          <span id={pathID} className="sr-only" data-testid="note-path"><bdi>{doc.path}</bdi></span>
        </div>

        <div ref={setFormatSlot} className="notes-format-slot" />

        <div className="notes-editor-controls">
          <span className="notes-save-status" role="status" data-testid="note-save-status"
            data-alert={problem || session.offline ? true : undefined}>
            {problem ? 'Autosave paused' : session.offline
              ? session.dirty() && session.local === 'stored' ? 'Offline · saved locally' : 'Offline'
              : session.status === 'saving' ? 'Saving…' : session.notice || (session.status === 'saved' ? 'Saved' : '')}
          </span>
          <div role="toolbar" aria-label="Note editor controls" className="notes-toolbar">
            <AddToTasksMenu
              userID={userID}
              target={{ kind: doc.in_note_folder ? 'note' : 'file', id: doc.id, title: doc.title }}
              variant="icon"
              testID="notes-add-to-tasks"
            />
            <span ref={setInfoSlot} className="notes-info-slot" />
            <div role="group" aria-label="Editor mode" className="pillar-view-switcher notes-mode-group">
              <Tip side="bottom" label="Styled view" shortcut="mod+e">
                <button
                  type="button"
                  className="pillar-view-option notes-mode-button"
                  aria-pressed={mode === 'styled'}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setMode('styled')}
                >
                  Styled
                </button>
              </Tip>
              <Tip side="bottom" label="Raw Markdown" shortcut="mod+e">
                <button
                  type="button"
                  className="pillar-view-option notes-mode-button"
                  aria-pressed={mode === 'raw'}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setMode('raw')}
                >
                  Raw
                </button>
              </Tip>
            </div>
            {menu && <>
              {canDelete && menu(doc).remove && <IconButton icon={Trash2} label="Delete note" className="notes-delete-button"
                disabled={working || session.offline} onClick={() => menu(doc).remove?.()} />}
              <NoteMenuButton title={doc.title} className="notes-editor-menu"
                actions={{ ...(menuActions ?? menu(doc)), ...(back ? { mode: { value: mode, set: setMode } } : {}) }}
                onOpenChange={(open) => { if (open) setMenuActions(menu(doc)); }} />
            </>}
          </div>
        </div>
      </PillarBar>

      {moveOpen && <NoteMoveDialog userID={userID} note={doc} close={() => setMoveOpen(false)} move={moveNote} />}

      {problem && (
        <div className="notes-conflict-banner" data-testid={conflict ? 'note-conflict-banner' : 'note-deleted-banner'}>
          <AlertTriangle size={18} aria-hidden="true" />
          <div className="notes-conflict-copy">
            <div role="alert">
              <strong>{conflict ? 'This note changed in storage' : 'This note is missing from storage'}</strong>
              <p>{conflict ? 'Choose which version to keep. Your edits are still open.'
                : 'Your edits are still open. Recreate the file or save them in a new file.'}</p>
            </div>
            {conflict && <NoteConflictDiff latest={conflict.latest?.content} draft={session.comparisonDraft} />}
          </div>
          <div className="notes-conflict-actions">
            {conflict && <button type="button" className="primary-button" disabled={working}
              onClick={() => confirmResolution({ kind: 'reload' })}>
              <RotateCcw size={16} strokeWidth={1.5} aria-hidden="true" />Reload latest
            </button>}
            {session.dirty() && <button type="button" className="secondary-button" disabled={working}
              onClick={() => void saveRecovery('copy')}>
              {conflict ? 'Save as Conflict Copy' : 'Save as copy'}
            </button>}
            {conflict && session.dirty() && <button type="button" className="secondary-button"
              disabled={working || !conflict.latest || session.offline}
              onClick={() => conflict.latest && confirmResolution({ kind: 'overwrite', etag: conflict.latest.etag })}>
              Overwrite
            </button>}
            {recovering && <>
              <button type="button" className="primary-button" disabled={working}
                onClick={() => void saveRecovery('recreate')}>Recreate file</button>
              <button type="button" className="secondary-button" disabled={working}
                onClick={closeNote}>Discard &amp; close</button>
            </>}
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

      {session.error && (
        <div className="notes-error-banner" role="alert">
          <span>{session.error}</span>
          {!problem && session.dirty() && <button type="button" className="secondary-button"
            onClick={() => void session.flushSave()}>Retry save</button>}
        </div>
      )}
      {session.dirty() && session.local === 'failed' && (
        <p className="notes-error-banner" role="alert">This browser could not store a recovery draft. Keep this note open until it saves.</p>
      )}

      <div className="notes-editor-column" data-editor-width={editorWidth} data-title-in-body={titleInBody || undefined}
        onBlur={(event) => {
          if (titleInBody && !event.currentTarget.contains(event.relatedTarget)) void renameFromHeading();
        }}>
        <form className="notes-title-form" onSubmit={handleTitleSubmit} hidden={titleInBody}>
          <label htmlFor={titleID} className="sr-only">Note title</label>
          <input
            ref={titleInputRef}
            id={titleID}
            type="text"
            className="notes-title-input"
            data-testid="note-title-input"
            value={titleValue}
            disabled={Boolean(problem) || session.offline}
            readOnly={working || !canDelete}
            aria-invalid={renameError ? 'true' : undefined}
            aria-describedby={renameError ? titleErrorID : undefined}
            placeholder="Untitled"
            autoComplete="off"
            onChange={(event) => {
              setTitleValue(event.currentTarget.value);
              if (renameError) setRenameError('');
            }}
            onBlur={() => void commitRename(false)}
            onKeyDown={handleTitleKeyDown}
          />
          {renameError && !titleInBody && (
            <p id={titleErrorID} className="notes-title-error" role="alert">
              {renameError}
            </p>
          )}
        </form>
        {renameError && titleInBody && <p className="notes-title-error" role="alert">{renameError}</p>}

        <Suspense fallback={<p className="notes-editor-status" role="status">Loading editor…</p>}>
          <MarkdownEditor
            surface={surface}
            note={doc}
            userID={userID}
            docKey={`${doc.id}:${session.source.revision}`}
            initialContent={session.draftContent}
            liveContent={session.draftContent}
            liveOrigin={session.draftOrigin}
            editorOrigin={editorOrigin}
            mode={mode}
            propertiesDisabled={Boolean(problem)}
            onChange={handleEditorChange}
            onToggleMode={toggleMode}
            editorViewRef={editorViewRef}
            openTemplate={prefs?.notes_templates_folder_id ? openTemplate : undefined}
            infoSlot={infoSlot}
            formatSlot={formatSlot}
            onLeadingHeading={onLeadingHeading}
            highlight={highlight}
            onFilterTag={onFilterTag}
            autoFocusTitle={autoFocusTitle}
          />
        </Suspense>
      </div>

      {insertTemplate && prefs?.notes_templates_folder_id && <NoteTemplateDialog
        userID={userID} folderID={prefs.notes_templates_folder_id}
        action={{ kind: 'insert', itemID, insert: insertTemplate }} close={() => setInsertTemplate(undefined)} />}

      <dialog
        ref={confirmationRef}
        className="notes-confirm-dialog"
        aria-labelledby={confirmationTitleID}
        data-testid={overwriting ? 'overwrite-note-dialog' : 'reload-latest-dialog'}
        onCancel={(event) => { if (session.pending()) event.preventDefault(); }}
      >
        <div className="notes-confirm-content">
          <h1 id={confirmationTitleID}>{overwriting ? 'Overwrite the version in storage?' : 'Reload latest version?'}</h1>
          <p>{overwriting ? 'Your draft will replace the version shown in the comparison.'
            : 'Reloading from storage will discard your unsaved edits.'}</p>
          {confirmError && <p className="inline-error" role="alert">{confirmError}</p>}
          <div className="account-actions">
            <button ref={cancelConfirmationRef} type="button" className="secondary-button" disabled={working}
              onClick={() => confirmationRef.current?.close()}>Cancel</button>
            <button type="button" className="primary-button" disabled={working}
              onClick={() => void resolveConfirmation()}>
              {overwriting ? 'Overwrite version in storage' : 'Discard and reload'}
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={leaveDialogRef}
        className="notes-confirm-dialog"
        aria-labelledby={leaveDialogTitleID}
        data-testid="leave-unsaved-dialog"
        onCancel={(event) => {
          event.preventDefault();
          useCreateRegistry.getState().clearPendingCreate();
          navBlocker.reset?.();
        }}
      >
        <div className="notes-confirm-content">
          <h1 id={leaveDialogTitleID}>Leave without saving?</h1>
          <p>
            You have unsaved changes in this note. Stay to copy or resolve them, or discard your unsaved edits and leave.
          </p>
          <div className="account-actions">
            <button
              ref={stayButtonRef}
              type="button"
              className="secondary-button"
              onClick={() => {
                useCreateRegistry.getState().clearPendingCreate();
                navBlocker.reset?.();
              }}
            >
              Stay on note
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => { session.discard(); navBlocker.proceed?.(); }}
            >
              Discard and leave
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}

function folderName(path: string) {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return 'Drive';
  const parent = path.slice(0, slash);
  return parent.slice(parent.lastIndexOf('/') + 1);
}
