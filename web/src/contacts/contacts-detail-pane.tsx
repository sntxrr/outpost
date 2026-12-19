import { Upload, UserPlus, UserRound } from 'lucide-react';
import type { RefObject } from 'react';
import { PillarBar } from '../shell/pillar-frame';
import { ContactCard } from './contact-card';
import { ContactForm } from './contact-form';
import { displayName } from './contact-list';
import type { SelectedContact } from './contacts-types';
import type { ContactDraftGuard } from './use-contact-draft-guard';
import type { ContactsData } from './use-contacts-data';
import type { ContactsMutations } from './use-contacts-mutations';

export interface ContactsDetailPaneProps {
  userID: string;
  contactID: string;
  phone: boolean;
  data: ContactsData;
  draft: ContactDraftGuard;
  mutations: ContactsMutations;
  editContactShortcut: string | undefined;
  detailPaneRef: RefObject<HTMLDivElement | null>;
  onReloadContact: () => void;
  onBack: () => void;
  onMoveCard: (contact: SelectedContact) => void;
  onNewContact: () => void;
  onImport: () => void;
}

export function ContactsDetailPane({
  userID,
  contactID,
  phone,
  data,
  draft,
  mutations,
  editContactShortcut,
  detailPaneRef,
  onReloadContact,
  onBack,
  onMoveCard,
  onNewContact,
  onImport,
}: ContactsDetailPaneProps) {
  const { activeBook, card, detail, sourceBook, cardBook, readOnlySource, readOnlyCard, noDestination } = data;
  const { mode, restoredDraft, seedInitial, formRevision, trackDirty, handleDraftChange, guard, clearDraft, setMode } = draft;
  const { save, busy, changed, deleteContacts } = mutations;

  // Google Contacts takes Contact and group changes from Outpost, but not yet photo changes.
  const photosWritable = !!(mode === 'new' ? sourceBook : cardBook)?.photos_writable;
  const etag = detail.data?.etag ?? '';
  const canMoveCard = !readOnlyCard && !noDestination;

  const staleNotice = changed ? (
    <div className="contact-stale-notice">
      <p role="alert">
        This Contact changed. Reload it to see the latest version.
        {mode === 'edit' && ' Reloading discards your unsaved edits.'}
      </p>
      <button type="button" className="secondary-button" disabled={detail.isFetching} onClick={onReloadContact}>
        Reload Contact
      </button>
    </div>
  ) : undefined;

  const showForm = mode === 'new' || (mode === 'edit' && (card ?? (restoredDraft?.mode === 'edit' ? restoredDraft.original : undefined)));
  const awaitingRestoredContactURL = Boolean(restoredDraft?.mode === 'edit' && restoredDraft.contactID && !contactID);

  return (
    <section className="contacts-detail" aria-label="Contact details">
      {showForm ? (
        <ContactForm
          key={mode + (contactID || restoredDraft?.contactID || '') + ':' + formRevision}
          card={mode === 'new' ? undefined : (card ?? restoredDraft?.original)}
          etag={restoredDraft?.mode === 'edit' ? restoredDraft.ifMatch : etag}
          pending={busy}
          changed={changed}
          photos={photosWritable}
          onDirty={trackDirty}
          restoredDraft={restoredDraft?.mode === mode ? restoredDraft : undefined}
          initial={mode === 'new' ? seedInitial : undefined}
          onDraftChange={handleDraftChange}
          detailRef={detailPaneRef}
          staleNotice={staleNotice}
          saveError={changed ? null : save.error}
          onClearSaveError={save.error && !changed ? () => save.reset() : undefined}
          history={!awaitingRestoredContactURL}
          cancel={() => guard(() => { clearDraft(); save.reset(); setMode(undefined); })}
          dismiss={() => { clearDraft(); save.reset(); setMode(undefined); }}
          save={(body, key, ifMatch) => save.mutate({ body, key, ifMatch })}
        />
      ) : card ? (
        <ContactCard
          userID={userID}
          card={card}
          readOnly={readOnlyCard}
          busy={busy}
          back={phone ? onBack : undefined}
          editShortcut={editContactShortcut}
          detailRef={detailPaneRef}
          staleNotice={staleNotice}
          edit={() => guard(() => { clearDraft(); save.reset(); setMode('edit'); })}
          remove={() => deleteContacts(
            [{ id: card.id, if_match: etag, name: displayName(card) }],
            card.address_book_id,
            card.following_task_count ?? 0,
          )}
          move={!canMoveCard ? undefined : () => onMoveCard({ id: card.id, if_match: etag, name: displayName(card) })}
        />
      ) : (
        <>
          <PillarBar className="contacts-detail-bar" aria-hidden="true" />
          <div className="contacts-detail-body" ref={detailPaneRef}>
            {staleNotice}
            {!contactID && !mode && activeBook && (
              <EmptyContacts
                title="Select a contact"
                create={readOnlySource ? undefined : onNewContact}
                importing={onImport}
                disabled={busy}
              />
            )}
          </div>
        </>
      )}
    </section>
  );
}

// EmptyContacts fills an empty pane with the two ways to get contacts in.
export function EmptyContacts({ title, create, importing, disabled }: {
  title: string; create?: () => void; importing: () => void; disabled: boolean;
}) {
  return (
    <div className="contacts-empty">
      <UserRound size={32} strokeWidth={1.5} aria-hidden="true" />
      <p>{title}</p>
      <div>
        {create && <button type="button" className="primary-button" disabled={disabled} onClick={create}>
          <UserPlus size={16} strokeWidth={1.5} aria-hidden="true" />New contact
        </button>}
        <button type="button" className="secondary-button" disabled={disabled} onClick={importing}>
          <Upload size={16} strokeWidth={1.5} aria-hidden="true" />Import vCard…
        </button>
      </div>
    </div>
  );
}
