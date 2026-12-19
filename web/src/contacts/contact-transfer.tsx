import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useImperativeHandle, useRef, useState, type FormEvent, type Ref } from 'react';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { showToast } from '../components/ui/toast';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';

type AddressBook = components['schemas']['AddressBook'];
type ImportSource = components['schemas']['ContactImportSource'];
type Policy = NonNullable<components['schemas']['StartContactImportInputBody']['duplicate_policy']>;
const newBook = 'new';
const maxFileBytes = 25 * 1024 * 1024;

type Progress = {
  phase?: 'reading' | 'applying' | 'complete';
  total?: number;
  created?: number;
  updated?: number;
  skipped?: number;
  malformed?: number;
  type_conflicts?: number;
};

function count(n: number, singular: string, plural = singular + 's') {
  return n + ' ' + (n === 1 ? singular : plural);
}

export type ContactImportHandle = { open: () => void; running: boolean };

// importSummary is the one line a finished import leaves behind.
export function importSummary(progress?: Progress) {
  if (!progress) return 'Import complete';
  const imported = (progress.created ?? 0) + (progress.updated ?? 0);
  const skipped = (progress.skipped ?? 0) + (progress.malformed ?? 0);
  return `${imported} imported, ${skipped} skipped`;
}

// ContactImport is the import dialog. Something else opens it through
// `handle`, such as the list's ⋯ menu.
export function ContactImport({ handle, userID, books, activeBook, imported }: {
  handle: Ref<ContactImportHandle>;
  userID: string;
  books: AddressBook[];
  activeBook: string;
  imported: (bookID: string) => void;
}) {
  const title = useId();
  const [isOpen, setIsOpen] = useState(false);
  const [target, setTarget] = useState(newBook);
  const [policy, setPolicy] = useState<Policy>('skip');
  const cache = useQueryClient();
  const submitKey = useRef<string>(undefined);
  const preview = useMutation({
    mutationFn: async (form: FormData) => {
      const file = form.get('vcard');
      if (!(file instanceof File) || !file.size) throw new Error('Choose a vCard file.');
      if (file.size > maxFileBytes) throw new Error('The vCard file exceeds 25 MiB.');
      let vcard: string;
      try {
        vcard = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      } catch {
        throw new Error('Choose a vCard file encoded as UTF-8.');
      }
      const source: ImportSource = target === newBook
        ? { vcard, new_address_book_name: String(form.get('bookName') ?? '').trim() }
        : { vcard, address_book_id: target };
      const report = requireData(await apiClient.POST('/api/v1/contacts/import/preview', { body: source }));
      return { source, report };
    },
  });
  const start = useMutation({
    mutationFn: async (source: ImportSource) =>
      requireData(await apiClient.POST('/api/v1/contacts/import', {
        body: { ...source, duplicate_policy: policy },
        headers: { 'Idempotency-Key': submitKey.current ??= newIdempotencyKey() },
      })),
    onSuccess: () => preview.reset(),
  });
  const jobID = start.data?.job_id ?? '';
  const job = useQuery({
    queryKey: ['jobs', userID, jobID],
    enabled: !!jobID,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/jobs/{id}', {
      params: { path: { id: jobID } }, signal,
    })),
    // job.updated invalidates the query immediately. Polling covers a missed
    // notification or a Workspace event stream that is reconnecting.
    refetchInterval: ({ state }) => ['succeeded', 'failed', 'cancelled'].includes(state.data?.status ?? '') ? false : 2500,
  });
  const report = preview.data?.report;
  const warningsByEntry = report?.entries?.filter(({ warnings }) => warnings?.length) ?? [];
  const progress = job.data?.progress as Progress | undefined;
  const succeeded = job.data?.status === 'succeeded';
  const failed = job.data?.status === 'failed' || job.data?.status === 'cancelled';
  const applying = job.data?.status === 'running' && progress?.phase === 'applying';
  const pending = preview.isPending || start.isPending;
  const error = preview.error || start.error || job.error;

  useEffect(() => {
    if (!succeeded) return;
    void cache.invalidateQueries({ queryKey: ['contacts', userID] });
    showToast({ message: importSummary(progress) });
    // The toast is for the moment the job finishes, not every progress tick.
  }, [cache, succeeded, userID]);

  function resetPreview() {
    preview.reset();
    submitKey.current = undefined;
    start.reset();
    setPolicy('skip');
  }

  function onClose() {
    setIsOpen(false);
    if (succeeded && start.data) imported(start.data.address_book_id);
    if (succeeded || failed) resetPreview();
  }

  const modal = usePhoneNativeDialog({
    open: isOpen,
    busy: start.isPending,
    onClose,
  });

  function open() {
    if (!jobID) {
      setTarget(books.some(({ id }) => id === activeBook) ? activeBook : books[0]?.id ?? newBook);
      resetPreview();
    }
    modal.dialogRef.current?.showModal();
    setIsOpen(true);
  }

  useImperativeHandle(handle, () => ({ open, running: !!jobID }));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (preview.data) start.mutate(preview.data.source);
    else preview.mutate(new FormData(event.currentTarget));
  }

  return <>
    <dialog
      className={`contact-vcard-dialog contact-import-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={title}
      {...modal.dialogProps}
    >
      {modal.isPhone && (
        <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="contact-import-dialog-handle" />
      )}
      <div className="contact-native-sheet-body">
        <div className="contact-vcard-heading">
          <h2 id={title}>Import vCard</h2>
          <button type="button" disabled={start.isPending} onClick={modal.closeDialog}>Close</button>
        </div>
        {isOpen && !jobID && <form onSubmit={submit}>
          <fieldset disabled={pending}>
            <label>
              vCard file
              <input name="vcard" type="file" accept=".vcf,.vcard,text/vcard" required onChange={resetPreview} />
            </label>
            <label>
              Import into Address Book
              <select value={target} onChange={(event) => { setTarget(event.target.value); resetPreview(); }}>
                {books.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                <option value={newBook}>Create a new Address Book</option>
              </select>
            </label>
            {target === newBook && <label>
              New Address Book name
              <input name="bookName" required maxLength={128} onChange={resetPreview} />
            </label>}
            {report && <section aria-label="Import preview">
              <p role="status">{[
                count(report.contacts, 'Contact'),
                count(report.groups, 'Group'),
                report.malformed + ' malformed',
                count(report.collisions, 'UID collision'),
              ].join(' · ')}</p>
              {warningsByEntry.length > 0 && <ul className="contact-import-warnings">
                {warningsByEntry.map(({ entry, name, warnings }) =>
                  <li key={entry}><strong>Entry {entry}{name && ' · ' + name}</strong>
                    <ul>{warnings?.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                  </li>)}
              </ul>}
              <label>
                Duplicate policy
                <select value={policy} onChange={(event) => { setPolicy(event.target.value as Policy); submitKey.current = undefined; start.reset(); }}>
                  <option value="skip">Skip existing</option>
                  <option value="update">Update existing</option>
                  <option value="duplicate">Import as duplicates (new UIDs)</option>
                </select>
              </label>
            </section>}
            <button type="submit" disabled={!!report && report.contacts + report.groups === 0}>
              {report ? 'Import cards' : 'Preview import'}
            </button>
          </fieldset>
        </form>}
        {error && <p role="alert">{error.message}</p>}
        {pending && <p role="status">{start.isPending ? 'Starting import…' : 'Preparing preview…'}</p>}
        {jobID && <section aria-label="Import progress">
          {!succeeded && !failed && <>
            <p role="status">{applying ? `Saving the import from ${count(progress?.total ?? 0, 'entry', 'entries')}…`
              : job.data?.status === 'running' ? 'Reading vCards…' : 'Waiting for import…'}</p>
            <progress aria-label="vCard import stages" max={2} value={applying ? 1 : undefined} />
          </>}
          {succeeded && <p role="status">
            {progress
              ? `${importSummary(progress)} · ${progress.created} new · ${progress.updated} updated · ${progress.malformed} unreadable`
              : 'Import complete.'}
          </p>}
          {!!progress?.type_conflicts && <p>{count(progress.type_conflicts, 'UID matched a different card type', 'UIDs matched a different card type')}.</p>}
          {failed && <p role="alert">{job.data?.last_error ?? 'The import did not complete.'}</p>}
          {(succeeded || failed) && <button type="button" onClick={modal.closeDialog}>Done</button>}
        </section>}
      </div>
    </dialog>
  </>;
}

/** Downloads the chosen Contacts as one vCard file; a failure shows as a toast. */
export function useExportSelectedContacts(ids: string[]) {
  return useMutation({
    mutationFn: async (overrideIDs?: string[]) => {
      const contactIDs = overrideIDs ?? ids;
      const result = await apiClient.POST('/api/v1/contacts/export', { body: { contact_ids: contactIDs }, parseAs: 'blob' });
      checkResponse(result);
      if (!result.data) throw new Error('Outpost returned an empty response.');
      const url = URL.createObjectURL(result.data);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'contacts.vcf';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    onError: (error) => showToast({ tone: 'error', message: 'Could not export the contacts', detail: error.message }),
  });
}
