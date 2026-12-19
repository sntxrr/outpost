import { useCallback, useEffect, useLayoutEffect, useId, useRef, useState, type FormEvent, type PointerEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { PHONE_OVERLAY_CLASSES } from '../lib/overlay-history';
import type { CalendarResource } from './dates';
import { useCalendarPhoneNativeOverlay } from './use-phone-native-sheet';

const newCalendar = 'new';
const maxFileSize = 5 * 1024 * 1024;
type ImportFile = components['schemas']['CalendarImportFile'];
type ImportPreview = components['schemas']['CalendarImportPreview'];
type Policy = NonNullable<components['schemas']['CalendarImportRequest']['duplicate_policy']>;
type Progress = {
  total: number; processed: number; created: number; updated: number;
  skipped: number; conflicts: number; warnings: number;
};

export function CalendarImportDialog({ open, userID, calendars, onClose, retryKey }: {
  open: boolean;
  userID: string;
  calendars: CalendarResource[];
  onClose: () => void;
  retryKey: (body: object) => string;
}) {
  const client = useQueryClient();
  const dialog = useRef<HTMLDialogElement | null>(null);
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const heading = useId();
  const [target, setTarget] = useState<string>();
  const [name, setName] = useState('');
  const [preview, setPreview] = useState<{ file: ImportFile; result: ImportPreview }>();
  const [policy, setPolicy] = useState<Policy>('skip');
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState('');
  const [jobID, setJobID] = useState<string>();
  const setDialogNode = useCallback((node: HTMLDialogElement | null) => {
    dialog.current = node;
    setDialogEl(node);
  }, []);
  const job = useQuery({
    queryKey: ['jobs', userID, jobID],
    enabled: !!jobID,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/jobs/{id}', {
      signal, params: { path: { id: jobID! } },
    })),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'succeeded' || status === 'failed' || status === 'cancelled' ? false : 2000;
    },
  });
  const finished = job.data?.status === 'succeeded' || job.data?.status === 'failed' || job.data?.status === 'cancelled';
  const progress = job.data?.progress as Progress | undefined;
  const destination = target ?? calendars[0]?.id ?? newCalendar;
  const synced = !!calendars.find(({ id }) => id === destination)?.sync_connection_id;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    element.showModal();
    fileInput.current?.focus();
    return () => { if (element.open) element.close(); };
  }, [open]);

  function resetPreview() {
    setPreview(undefined);
    setPolicy('skip');
    setError('');
  }

  function close() {
    if (busy.current) return;
    // Close before React removes the dialog so Chromium restores invoker focus.
    dialog.current?.close();
    if (!jobID || finished) {
      setJobID(undefined);
      setTarget(undefined);
      setName('');
      resetPreview();
    }
    onClose();
  }

  const sheetDirty = finished
    ? false
    : (pending || Boolean(preview) || Boolean(jobID) || name.trim() !== '' ? true : undefined);

  const { isPhone, canBackdropDismiss } = useCalendarPhoneNativeOverlay({
    open,
    dialogEl,
    isSheet: true,
    dirty: sheetDirty,
    onBack: () => {
      if (busy.current) return false;
      close();
    },
  });

  function isOutsideDialog(event: PointerEvent<HTMLDialogElement>, element: HTMLDialogElement) {
    const rect = element.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || jobID) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      if (!preview) {
        const file = fileInput.current?.files?.[0];
        if (!file) return;
        if (file.size > maxFileSize) throw new Error('Choose an iCalendar file of 5 MiB or less.');
        let icalendar: string;
        try {
          icalendar = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
        } catch {
          throw new Error('Choose an iCalendar file saved as UTF-8.');
        }
        const body: ImportFile = destination === newCalendar
          ? { new_calendar_name: name.trim(), icalendar }
          : { calendar_id: destination, icalendar };
        const result = requireData(await apiClient.POST('/api/v1/calendar/imports/preview', { body }));
        setPreview({ file: body, result });
      } else {
        const body = {
          ...preview.file,
          duplicate_policy: policy,
          expected_etags: policy === 'update'
            ? Object.fromEntries((preview.result.collisions ?? []).map(({ uid, etag }) => [uid, etag]))
            : undefined,
        };
        const accepted = requireData(await apiClient.POST('/api/v1/calendar/imports', {
          body, params: { header: { 'Idempotency-Key': retryKey(body) } },
        }));
        setJobID(accepted.job_id);
      }
    } catch (error) {
      if (error instanceof APIError && (error.status === 412 || error.status === 428)) {
        resetPreview();
        setError('A matching event changed. Preview the file again before importing.');
      } else {
        setError(error instanceof Error ? error.message : 'Could not import the Calendar file.');
      }
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  // The Workspace stream invalidates jobs and Calendar queries. Refresh once
  // at completion as well so the imported events appear after a stream gap.
  const success = job.data?.status === 'succeeded';
  useEffect(() => {
    if (success) void client.invalidateQueries({ queryKey: ['calendar', userID] });
  }, [client, success, userID]);

  if (!open) return null;
  const warnings = preview?.result.warnings ?? [];
  const collisions = preview?.result.collisions ?? [];

  return (
    <dialog
      ref={setDialogNode}
      className={`calendar-event-dialog calendar-event-dialog-full ${PHONE_OVERLAY_CLASSES.sheet}`}
      data-phone-form={isPhone ? 'sheet' : undefined}
      aria-labelledby={heading}
      onCancel={(event) => { event.preventDefault(); close(); }}
      onClose={(event) => {
        if (event.target !== event.currentTarget) return;
        if (busy.current && !event.currentTarget.open) {
          event.currentTarget.showModal();
        }
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current =
          canBackdropDismiss &&
          event.target === event.currentTarget &&
          isOutsideDialog(event, event.currentTarget);
      }}
      onPointerUp={(event) => {
        const wasOutside = pressedOutsideRef.current;
        pressedOutsideRef.current = false;
        if (
          canBackdropDismiss &&
          wasOutside &&
          event.target === event.currentTarget &&
          isOutsideDialog(event, event.currentTarget)
        ) {
          close();
        }
      }}
    >
      {isPhone && (
        <div
          className={PHONE_OVERLAY_CLASSES.handle}
          aria-hidden="true"
          data-testid="calendar-import-dialog-handle"
        />
      )}
      <div className={isPhone ? 'calendar-event-sheet-body' : 'calendar-event-dialog-inner'}>
        <h2 id={heading}>Import calendar events</h2>
        {error && <p role="alert">{error}</p>}
        {jobID ? <>
          {!finished && <div className="calendar-event-fields">
            <progress aria-label="Calendar import progress" max={progress?.total || undefined} value={progress?.processed} />
            <p role="status">{progress ? `${progress.processed} of ${progress.total} processed` : 'Preparing import…'}</p>
          </div>}
          {job.isError && <p role="alert">Could not load import progress. The status will be checked again.</p>}
          {finished && <div role="status" className="calendar-event-fields">
            <strong>{success ? 'Import complete' : 'Import stopped'}</strong>
            {progress && <p>{progress.created} imported, {progress.updated} updated, {progress.skipped} skipped.
              {progress.conflicts > 0 && ` ${progress.conflicts} changed after preview and were left as-is.`}
              {progress.warnings > 0 && ` ${progress.warnings} file warnings.`}</p>}
            {!success && job.data?.last_error && <p>{job.data.last_error}</p>}
          </div>}
          <div className="calendar-event-actions"><button type="button" className="secondary-button" onClick={close}>Close</button></div>
        </> : <form className="calendar-event-fields" aria-labelledby={heading} aria-busy={pending} onSubmit={submit}>
          <label>iCalendar file
            <input name="file" ref={fileInput} type="file" accept=".ics,text/calendar" required disabled={pending} onChange={resetPreview} />
          </label>
          <label>Destination calendar
            <select name="calendar" value={destination} disabled={pending} onChange={(event) => { setTarget(event.currentTarget.value); resetPreview(); }}>
              {calendars.map((calendar) => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}
              <option value={newCalendar}>Create a local calendar</option>
            </select>
          </label>
          {destination === newCalendar && <label>New calendar name
            <input name="calendar-name" required maxLength={128} value={name} disabled={pending}
              onChange={(event) => { setName(event.currentTarget.value); resetPreview(); }} />
          </label>}
          {preview && <>
            <p role="status">{preview.result.events} {preview.result.events === 1 ? 'event' : 'events'} or series · {preview.result.components} event {preview.result.components === 1 ? 'component' : 'components'}</p>
            {collisions.length > 0 && <details>
              <summary>{collisions.length} matching {collisions.length === 1 ? 'UID' : 'UIDs'}</summary>
              <ul className="list-disc ps-5">
                {collisions.map(({ entry, uid }) => <li key={entry}>Entry {entry} · {uid}</li>)}
              </ul>
            </details>}
            {warnings.length > 0 && <details open>
              <summary>{warnings.length} import {warnings.length === 1 ? 'warning' : 'warnings'}</summary>
              <ul className="list-disc ps-5">
                {warnings.map(({ entry, uid, message }, index) =>
                  <li key={index}>Entry {entry}{uid && ` · ${uid}`} · {message}</li>)}
              </ul>
            </details>}
            <label>Matching events
              <select name="duplicate-policy" value={policy} disabled={pending} onChange={(event) => setPolicy(event.currentTarget.value as Policy)}>
                <option value="skip">Skip existing</option>
                <option value="update">Update existing</option>
                <option value="duplicate">Import as duplicates</option>
              </select>
            </label>
            {policy === 'duplicate' && <small>Matching events get new UIDs. New events keep their original UIDs.</small>}
            {synced && <small>This Calendar syncs with a provider account. Imported and updated events are sent there too.</small>}
          </>}
          <div className="calendar-event-actions">
            <button type="button" className="secondary-button" onClick={close} disabled={pending}>Cancel</button>
            <button type="submit" className="primary-button" disabled={pending || preview?.result.events === 0}>
              {preview ? 'Import events' : 'Preview import'}
            </button>
          </div>
        </form>}
      </div>
    </dialog>
  );
}
