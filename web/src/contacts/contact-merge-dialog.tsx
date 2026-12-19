import { useQuery } from '@tanstack/react-query';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';

export type MergeChoice = components['schemas']['MergeContactSelection'] & { name: string };

export function ContactMergeDialog({ choices, userID, synced, close, confirm }: {
  choices: MergeChoice[];
  userID: string;
  /** The Address Book syncs with a provider, which also loses the removed Contacts. */
  synced?: boolean;
  close: (selectionChanged: boolean) => void;
  confirm: (survivorID: string) => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const headingID = useId();
  const descriptionID = useId();
  const choiceID = useId();
  const [survivorID, setSurvivorID] = useState('');
  const selected = choices.find(({ id }) => id === survivorID);
  const preview = useQuery({
    queryKey: ['contacts', userID, 'merge-preview', survivorID],
    enabled: !!selected,
    queryFn: async ({ signal }) => {
      const response = await apiClient.GET('/api/v1/contacts/{id}', { params: { path: { id: survivorID } }, signal });
      const contact = requireData(response);
      return {
        details: [contact.organization, contact.details?.find(({ kind }) => kind === 'EMAIL')?.value,
          contact.details?.find(({ kind }) => kind === 'TEL')?.value].filter(Boolean),
        etag: response.response.headers.get('ETag'),
      };
    },
  });
  const stale = (preview.isSuccess && preview.data.etag !== selected?.if_match) ||
    (preview.error instanceof APIError && preview.error.status === 404);
  const modal = usePhoneNativeDialog({
    open: true,
    onClose: () => close(stale),
    dirty: Boolean(survivorID),
  });

  useLayoutEffect(() => {
    const node = modal.dialogRef.current;
    if (node && !node.open) {
      cancel.current?.setAttribute('autofocus', '');
      node.showModal();
    }
  }, [modal.dialogRef]);

  return (
    <dialog
      className={`contact-merge-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={headingID}
      aria-describedby={descriptionID}
      {...modal.dialogProps}
    >
      {modal.isPhone && (
        <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="contact-merge-dialog-handle" />
      )}
      <div className="contact-native-sheet-body">
        <h1 id={headingID}>Merge Contacts</h1>
        <p id={descriptionID}>Details and Group memberships will be combined. The other {choices.length === 2 ? 'Contact' : choices.length - 1 + ' Contacts'} will be permanently removed.
          {synced && ' The provider account this Address Book syncs with will get the same change.'}</p>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!selected || stale || !preview.isSuccess) return;
          modal.closeDialog();
          confirm(selected.id);
        }}>
          <label htmlFor={choiceID}>Contact to keep</label>
          <select id={choiceID} required value={survivorID} onChange={(event) => setSurvivorID(event.target.value)}>
            <option value="" disabled>Choose a Contact</option>
            {choices.map(({ id, name }, index) => (
              <option key={id} value={id}>
                {choices.some((other) => other.id !== id && other.name === name) ? `${name} (${index + 1})` : name}
              </option>
            ))}
          </select>
          {selected && <div className="contact-merge-preview" role="status">
            {stale ? 'This Contact changed. Cancel and select it again.' : preview.isSuccess
              ? (preview.data.details.join(' · ') || 'No organization, email, or phone on this card.')
              : preview.isError ? 'Could not load this Contact.' : 'Loading Contact…'}
          </div>}
          <div className="contact-merge-actions">
            <button type="button" ref={cancel} onClick={modal.closeDialog}>Cancel</button>
            <button type="submit" disabled={!selected || stale || !preview.isSuccess}>Confirm merge</button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
