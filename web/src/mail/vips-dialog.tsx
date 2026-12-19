import { BookUser, Clock, Crown, Mail, Trash2, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { IconButton } from '../components/ui/icon-button';
import {
  suggestionOptionID,
  useRecipientSuggestions,
  type RecipientSuggestion,
} from './compose/recipient-suggestions';
import {
  buildVIPEmailSet,
  useCreateMailVIP,
  useDeleteMailVIP,
  useMailVIPs,
} from './vips-api';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';
import './vips-dialog.css';

/**
 * Shared Manage VIPs modal dialog launched from the VIP Mail View header /
 * empty state and User Settings -> Mail -> Mail views (`#mail-vips`).
 * Supports adding active Contacts or recent correspondents via autocomplete
 * (as well as raw email addresses) and removing VIP entries immediately.
 */
export function ManageVIPsDialog({
  userID,
  onClose,
}: {
  userID: string;
  onClose: () => void;
}) {
  const titleID = useId();
  const listID = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [listDismissed, setListDismissed] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [removingID, setRemovingID] = useState<string | null>(null);

  const vipsQuery = useMailVIPs(userID);
  const createVIP = useCreateMailVIP(userID);
  const deleteVIP = useDeleteMailVIP(userID);

  const modal = usePhoneNativeDialog({
    open: true,
    onClose,
    dirty: query.trim().length > 0,
    desktopLightDismiss: true,
  });

  useEffect(() => {
    const dialog = modal.dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [modal.dialogRef]);

  const items = useMemo(() => vipsQuery.data?.items ?? [], [vipsQuery.data]);
  const vipEmailSet = useMemo(() => buildVIPEmailSet(vipsQuery.data), [vipsQuery.data]);
  const vipContactIDs = useMemo(
    () => new Set(items.map((vip) => vip.contact_id).filter((id): id is string => Boolean(id))),
    [items],
  );
  const takenEmails = useMemo(() => new Set<string>(vipEmailSet), [vipEmailSet]);

  const suggestionsState = useRecipientSuggestions(userID, query, takenEmails);
  const suggestions = useMemo(() => {
    if (listDismissed) return [];
    const seenContact = new Set<string>();
    const out: RecipientSuggestion[] = [];
    for (const item of suggestionsState.items) {
      if (item.source === 'contact' && item.contact_id) {
        if (vipContactIDs.has(item.contact_id) || seenContact.has(item.contact_id)) continue;
        seenContact.add(item.contact_id);
      }
      out.push(item);
    }
    return out;
  }, [listDismissed, suggestionsState.items, vipContactIDs]);

  const boundedActive = suggestions.length > 0 ? Math.min(activeIndex, suggestions.length - 1) : -1;

  function submitContactOrEmail(body: { contact_id?: string; email_address?: string }) {
    setFormError(null);
    createVIP.mutate(body, {
      onSuccess: () => {
        setQuery('');
        setActiveIndex(0);
        setListDismissed(false);
        setFormError(null);
        inputRef.current?.focus();
      },
      onError: (error) => {
        setFormError(error instanceof Error ? error.message : 'Could not add VIP.');
      },
    });
  }

  function pickSuggestion(item: RecipientSuggestion) {
    if (item.source === 'contact' && item.contact_id) {
      submitContactOrEmail({ contact_id: item.contact_id });
    } else {
      submitContactOrEmail({ email_address: item.address });
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (createVIP.isPending) return;
    if (boundedActive >= 0 && suggestions[boundedActive] && !query.includes('@')) {
      pickSuggestion(suggestions[boundedActive]!);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setFormError('Search a contact or enter an email address.');
      return;
    }
    const exactSuggestion = suggestions.find(
      (item) => item.address.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (exactSuggestion) {
      pickSuggestion(exactSuggestion);
      return;
    }
    submitContactOrEmail({ email_address: trimmed });
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (suggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveIndex((prev) => (prev + 1) % suggestions.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
        return;
      }
      if (event.key === 'Enter' && boundedActive >= 0) {
        event.preventDefault();
        pickSuggestion(suggestions[boundedActive]!);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setListDismissed(true);
        return;
      }
    }
  }

  function handleRemove(vipID: string) {
    setFormError(null);
    setRemovingID(vipID);
    deleteVIP.mutate(vipID, {
      onError: (error) => {
        setFormError(error instanceof Error ? error.message : 'Could not remove VIP.');
      },
      onSettled: () => {
        setRemovingID((current) => (current === vipID ? null : current));
      },
    });
  }

  return (
    <dialog
      {...modal.dialogProps}
      className={`modal-dialog mail-vips-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      data-testid="mail-vips-dialog"
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-vips-dialog-handle" />
      <div className="mail-vips-head">
        <h2 id={titleID}>
          <Crown size={18} strokeWidth={1.75} className="mail-vips-head-icon" aria-hidden="true" />
          Manage VIPs
        </h2>
        <IconButton icon={X} label="Close" onClick={modal.closeDialog} />
      </div>

      <p className="mail-vips-help">
        Mail from your VIPs appears in the VIP view and shows a subtle indicator in Inbox and folders. Linked Contacts automatically match every email address on the contact.
      </p>

      <form className="mail-vips-add-form" onSubmit={handleSubmit}>
        <div className="mail-vips-input-row">
          <div className="mail-vips-combobox-wrap">
            <input
              ref={inputRef}
              type="text"
              className="mail-vips-input"
              role="combobox"
              aria-label="Add VIP contact or email"
              aria-expanded={suggestions.length > 0}
              aria-controls={listID}
              aria-autocomplete="list"
              aria-activedescendant={
                boundedActive >= 0 ? suggestionOptionID(listID, boundedActive) : undefined
              }
              autoComplete="off"
              spellCheck={false}
              autoFocus
              placeholder="Search contacts or enter an email address…"
              data-testid="mail-vips-input"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
                setListDismissed(false);
                setFormError(null);
              }}
              onKeyDown={handleInputKeyDown}
            />

            {suggestions.length > 0 && (
              <ul
                id={listID}
                role="listbox"
                aria-label="VIP suggestions"
                className="mail-vips-suggestions"
                data-testid="mail-vips-suggestions"
              >
                {suggestions.map((item, index) => {
                  const Icon = item.source === 'contact' ? BookUser : Clock;
                  const key = item.contact_id ? `contact:${item.contact_id}` : `email:${item.address}`;
                  return (
                    <li
                      key={key}
                      id={suggestionOptionID(listID, index)}
                      role="option"
                      aria-selected={index === boundedActive}
                      className="mail-vips-suggestion"
                      data-source={item.source}
                      data-testid="mail-vip-suggestion"
                      onPointerMove={() => setActiveIndex(index)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => pickSuggestion(item)}
                    >
                      <Icon size={14} strokeWidth={1.75} aria-hidden="true" className="mail-vips-suggestion-icon" />
                      <span className="mail-vips-suggestion-text">
                        {item.name && <span className="mail-vips-suggestion-name">{item.name}</span>}
                        <span className="mail-vips-suggestion-address">{item.address}</span>
                      </span>
                      <span className="mail-vips-suggestion-source">
                        {item.source === 'contact' ? item.address_book || 'Contact' : 'Recent'}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <button
            type="submit"
            className="primary-button"
            disabled={createVIP.isPending || query.trim() === ''}
            data-testid="mail-vips-add-button"
          >
            {createVIP.isPending ? 'Adding…' : 'Add'}
          </button>
        </div>

        {formError && (
          <p role="alert" className="inline-error" data-testid="mail-vips-error">
            {formError}
          </p>
        )}
      </form>

      <div className="mail-vips-list-wrap">
        {vipsQuery.isPending ? (
          <p role="status" className="muted">Loading VIPs…</p>
        ) : vipsQuery.isError ? (
          <p role="alert" className="inline-error">Could not load VIPs.</p>
        ) : items.length === 0 ? (
          <p className="mail-vips-empty" data-testid="mail-vips-empty">
            No VIPs added yet. Search your contacts or enter an email address above.
          </p>
        ) : (
          <ul className="mail-vips-list" data-testid="mail-vips-list">
            {items.map((vip) => {
              const isContact = vip.kind === 'contact';
              const metaParts = [vip.organization, vip.address_book_name].filter(Boolean);
              const busy = removingID === vip.id;
              return (
                <li
                  key={vip.id}
                  className="mail-vip-row"
                  data-testid="mail-vip-row"
                  data-vip-id={vip.id}
                  data-vip-kind={vip.kind}
                >
                  <span className="mail-vip-row-icon" aria-hidden="true">
                    {isContact ? <BookUser size={15} strokeWidth={1.75} /> : <Mail size={15} strokeWidth={1.75} />}
                  </span>
                  <div className="mail-vip-row-body">
                    <div className="mail-vip-row-title-line">
                      <span className="mail-vip-row-name">{vip.display_name}</span>
                      {isContact && (
                        <span className="mail-vip-row-meta">
                          {metaParts.length > 0 ? metaParts.join(' · ') : 'Contact'}
                        </span>
                      )}
                    </div>
                    {isContact && (
                      <span className="mail-vip-row-emails">
                        {vip.emails.length > 0 ? vip.emails.join(', ') : 'No email addresses on this contact'}
                      </span>
                    )}
                  </div>
                  <IconButton
                    icon={Trash2}
                    label={`Remove ${vip.display_name} from VIPs`}
                    disabled={busy}
                    data-testid="mail-vip-remove"
                    onClick={() => handleRemove(vip.id)}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="mail-vips-foot">
        <button type="button" className="secondary-button" onClick={modal.closeDialog}>
          Done
        </button>
      </div>
    </dialog>
  );
}
