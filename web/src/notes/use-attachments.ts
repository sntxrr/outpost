import { QueryObserver, useQuery, useQueryClient } from '@tanstack/react-query';
import type { EditorView } from '@codemirror/view';
import {
  attachmentHostAdapter,
  attachmentInput,
  insertAttachment,
  trackAttachmentRange,
  type AttachmentRange,
  type AttachmentResolveState,
} from '@outpost/notes-editor-core';
import { useMemo, useRef, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import { contentItemURL, downloadItemURL } from '../drive/download';
import { useDriveUploads } from '../drive/uploads';
import type { NoteDocument } from './api';
import { attachmentSource, getAttachmentMetadata, isInlineImage, resolveAttachment, searchAttachmentImages, type AttachmentSyntax } from './attachment-api';

type Picker = { view: EditorView; range: AttachmentRange; query: string };
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Try again.';

export function useAttachments(userID: string, note: NoteDocument) {
  const queryClient = useQueryClient();
  const { data: preferences } = useQuery(preferencesQuery(userID));
  const uploads = useDriveUploads();
  const [notice, setNotice] = useState('');
  const [picker, setPicker] = useState<Picker>();
  const [pickerError, setPickerError] = useState('');
  const [picking, setPicking] = useState(false);

  const latest = useRef({ note, preferences, uploads });
  latest.current = { note, preferences, uploads };

  function upload(view: EditorView, files: File[], position: number) {
    const { note, preferences, uploads } = latest.current;
    if (!uploads.limit || !preferences) {
      setNotice(uploads.readOnly ? 'This Workspace is read-only.' : 'Uploads are unavailable right now.');
      return;
    }
    const range = trackAttachmentRange(view, position);
    if (!range) {
      setNotice('Place the cursor in the note body to attach a file.');
      return;
    }
    setNotice('');
    const { location, folder_id } = preferences.notes_attachment_destination;
    const base = location === 'custom' ? folder_id
      : location === 'same_folder' ? note.parent_id : note.note_folder_id ?? note.parent_id;
    const folders = location === 'note_folder' ? ['attachments'] : [];
    const syntax = preferences.notes_attachment_syntax;
    let remaining = files.length;
    let inserted = false;
    let inserting = Promise.resolve();
    uploads.enqueue(files.map((file) => ({ file, folders })), base, (completed) => {
      // Uploads can outlive a view and finish faster than their metadata reads.
      // Serialize link insertion in completion order and keep the mapped anchor
      // alive for retryable jobs until they finish or the user clears them.
      inserting = inserting.then(async () => {
        if (!completed) return;
        const { item: result, reportDetail } = completed;
        const skipped = 'The note changed or closed before its attachment link could be inserted.';
        if (!range.current()) {
          reportDetail(skipped);
          return;
        }
        const meta = await getAttachmentMetadata(result.id).catch(() => undefined);
        const image = meta !== undefined && isInlineImage(meta);
        const item = image && syntax === 'wiki'
          ? await resolveAttachment(note.id, { item_id: result.id }).catch(() => meta ?? result)
          : meta ?? result;
        const source = attachmentSource(latest.current.note.path, item, image, syntax);
        if (insertAttachment(view, range, source, inserted)) inserted = true;
        else reportDetail(skipped);
      }).catch((error: unknown) => {
        completed?.reportDetail('Could not insert the attachment link. ' + errorMessage(error));
      }).finally(() => {
        if (--remaining === 0) range.release();
      });
    });
  }

  async function insertExisting(view: EditorView, range: AttachmentRange, id: string, syntax: AttachmentSyntax) {
    const { id: noteID } = latest.current.note;
    const [item, meta] = await Promise.all([
      resolveAttachment(noteID, { item_id: id }),
      getAttachmentMetadata(id),
    ]);
    if (!isInlineImage(meta)) throw new Error('This Drive file cannot be displayed as an inline image.');
    if (!insertAttachment(view, range, attachmentSource(latest.current.note.path, item, true, syntax))) {
      throw new Error('The insertion point changed. Select the image again.');
    }
  }

  function open(view: EditorView, from: number, to: number, query = '') {
    const range = trackAttachmentRange(view, from, to);
    if (!range) return;
    setPickerError('');
    setPicker({ view, range, query });
  }

  async function select(view: EditorView, from: number, to: number, id: string) {
    const range = trackAttachmentRange(view, from, to);
    if (!range) return;
    setNotice('');
    try {
      await insertExisting(view, range, id, latest.current.preferences?.notes_attachment_syntax ?? 'wiki');
    } catch (error) {
      if (range.current()) setNotice(errorMessage(error));
    } finally {
      range.release();
    }
  }

  function closePicker() {
    if (picking) return;
    picker?.range.release();
    setPicker(undefined);
  }

  async function pick(id: string) {
    if (!picker || picking) return;
    setPicking(true);
    setPickerError('');
    try {
      await insertExisting(picker.view, picker.range, id, latest.current.preferences?.notes_attachment_syntax ?? 'wiki');
      picker.range.release();
      setPicker(undefined);
    } catch (error) {
      setPickerError(errorMessage(error));
    } finally {
      setPicking(false);
    }
  }

  // The editor owns one view. Event handlers read current preferences and note
  // metadata without replacing the buffer, selection, or undo history.
  const handlers = useRef({ upload, open, select });
  handlers.current = { upload, open, select };
  const extensions = useMemo(() => [
    attachmentInput((...args) => handlers.current.upload(...args)),
  ], []);
  const scope = useMemo(() => attachmentHostAdapter.of({
    openPicker: (...args) => handlers.current.open(...args),
    selectImage: (...args) => void handlers.current.select(...args),
    searchImages: async (query, signal) => {
      const res = await searchAttachmentImages(query, signal);
      return res.items ?? [];
    },
    resolve: (request, signal) =>
      resolveAttachment(note.id, { target: request.target, syntax: request.syntax }, signal),
    subscribeResolve: (request, onUpdate) => {
      const observer = new QueryObserver(queryClient, {
        queryKey: ['note-attachments', userID, note.id, note.path, request.syntax, request.target],
        queryFn: ({ signal }) => resolveAttachment(note.id, { target: request.target, syntax: request.syntax }, signal),
        staleTime: 60_000,
        retry: false,
      });
      const emit = (result: ReturnType<typeof observer.getCurrentResult>) => {
        const state: AttachmentResolveState = result.status === 'success'
          ? { status: 'success', data: result.data }
          : { status: result.status };
        onUpdate(state);
      };
      const unsubscribe = observer.subscribe(emit);
      emit(observer.getCurrentResult());
      return unsubscribe;
    },
    contentURL: (attachment, versionKey) => contentItemURL(attachment.id) + '?v=' + encodeURIComponent(versionKey),
    downloadURL: (attachment) => downloadItemURL(attachment.id),
  }), [queryClient, userID, note.id, note.path]);

  return { extensions, scope, notice, picker, pickerError, picking, closePicker, pick };
}
