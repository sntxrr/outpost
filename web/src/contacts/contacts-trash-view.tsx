import { ArrowLeft, BookUser, RotateCcw, Tags, Trash2, UserRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { IconButton } from '../components/ui/icon-button';
import { PillarBar } from '../shell/pillar-frame';

export interface TrashedContactSummary {
  id: string;
  address_book_id: string;
  address_book_name: string;
  address_book_trash_id?: string;
  display_name: string;
  first_name?: string;
  last_name?: string;
  organization?: string;
  has_photo?: boolean;
  deleted_at: string;
}

export interface TrashedContactDetail extends TrashedContactSummary {
  title?: string;
  nickname?: string;
  birthday?: string;
  notes?: string;
  emails?: Array<{ value: string; type?: string }>;
  phones?: Array<{ value: string; type?: string }>;
  addresses?: Array<{
    street?: string;
    city?: string;
    region?: string;
    postal_code?: string;
    country?: string;
    type?: string;
  }>;
  urls?: Array<{ value: string; type?: string }>;
  groups?: Array<{ id: string; name: string }>;
}

export interface TrashedAddressBookSummary {
  id: string;
  name: string;
  slug: string;
  color: string;
  dav_exposed: boolean;
  contact_count: number;
  group_count: number;
  deleted_at: string;
}

export interface TrashedAddressBookDetail extends TrashedAddressBookSummary {
  groups: Array<{ id: string; name: string; member_count: number }>;
  contacts: TrashedContactSummary[];
}

function formatDeletedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

function contactCountLabel(count: number): string {
  return count === 1 ? '1 contact' : `${count} contacts`;
}

function groupCountLabel(count: number): string {
  return count === 1 ? '1 group' : `${count} groups`;
}

type MergedTrashEntry =
  | { kind: 'book'; deletedAt: string; id: string; book: TrashedAddressBookSummary }
  | { kind: 'contact'; deletedAt: string; id: string; contact: TrashedContactSummary };

export function ContactsTrashListPane({
  items,
  books = [],
  selectedID,
  selectedBookID = '',
  retentionDays,
  phone,
  loading,
  error,
  hasNextPage,
  hasMoreContacts = false,
  hasMoreBooks = false,
  fetchingNextPage,
  pendingEmptyTrash,
  busy,
  onRetry,
  onLoadMore,
  onSelect,
  onSelectBook,
  onOpenLists,
  onEmptyTrash,
}: {
  items: readonly TrashedContactSummary[];
  books?: readonly TrashedAddressBookSummary[];
  selectedID: string;
  selectedBookID?: string;
  retentionDays: number;
  phone: boolean;
  loading: boolean;
  error: Error | null;
  hasNextPage: boolean;
  hasMoreContacts?: boolean;
  hasMoreBooks?: boolean;
  fetchingNextPage: boolean;
  pendingEmptyTrash: boolean;
  busy: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
  onSelect: (id: string) => void;
  onSelectBook?: (id: string) => void;
  onOpenLists: () => void;
  onEmptyTrash: () => Promise<void>;
}) {
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  const entries = useMemo<MergedTrashEntry[]>(() => {
    const combined: MergedTrashEntry[] = [
      ...books.map((book): MergedTrashEntry => ({ kind: 'book', deletedAt: book.deleted_at, id: book.id, book })),
      ...items.map((contact): MergedTrashEntry => ({ kind: 'contact', deletedAt: contact.deleted_at, id: contact.id, contact })),
    ];
    combined.sort((a, b) => {
      if (a.deletedAt !== b.deletedAt) return a.deletedAt > b.deletedAt ? -1 : 1;
      if (a.kind !== b.kind) return a.kind === 'book' ? -1 : 1;
      return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
    });
    // When either separately-paginated stream still has older pages, hold back
    // entries older than the newest incomplete cursor watermark so Load more
    // only appends rows at the bottom instead of inserting above shown rows.
    const watermarks: string[] = [];
    if (hasMoreContacts && items.length > 0) watermarks.push(items[items.length - 1]!.deleted_at);
    if (hasMoreBooks && books.length > 0) watermarks.push(books[books.length - 1]!.deleted_at);
    if (watermarks.length === 0) return combined;
    watermarks.sort();
    const cutoff = watermarks[watermarks.length - 1]!;
    return combined.filter((entry) => entry.deletedAt >= cutoff);
  }, [books, items, hasMoreContacts, hasMoreBooks]);

  const hasEntries = entries.length > 0;

  return (
    <section className="contacts-list contacts-trash-list-pane" aria-label="Contacts Trash">
      <PillarBar className="contacts-list-bar">
        {phone && (
          <IconButton icon={BookUser} label="Address Books" onClick={onOpenLists} />
        )}
        <h2 className="contacts-bar-title">Trash</h2>
        {hasEntries && (
          <button
            type="button"
            className="secondary-button contacts-empty-trash-btn"
            data-tone="danger"
            data-testid="contacts-empty-trash"
            disabled={busy || pendingEmptyTrash}
            onClick={() => setConfirmEmpty(true)}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Empty Trash</span>
          </button>
        )}
      </PillarBar>

      <div className="contacts-list-body contacts-trash-list-body">
        <p className="contacts-trash-note">
          Items in Trash are permanently deleted after {retentionDays} days.
        </p>

        {loading && <p className="contacts-trash-empty" role="status">Loading Trash…</p>}
        {error && (
          <div className="contacts-trash-empty" role="alert">
            <p>Could not load Trash.</p>
            <button type="button" className="secondary-button" onClick={onRetry}>
              Try again
            </button>
          </div>
        )}
        {!loading && !error && !hasEntries && (
          <div className="contacts-trash-empty" data-testid="contacts-trash-empty">
            <Trash2 size={28} strokeWidth={1.5} aria-hidden="true" />
            <p>Trash is empty.</p>
          </div>
        )}
        {!loading && !error && hasEntries && (
          <div className="contacts-trash-scroll">
            <ul className="contacts-trash-list" data-testid="contacts-trash-list">
              {entries.map((entry) => {
                if (entry.kind === 'book') {
                  const { book } = entry;
                  const selected = book.id === selectedBookID;
                  const deletedLabel = formatDeletedDate(book.deleted_at);
                  const subtitle = [
                    contactCountLabel(book.contact_count),
                    book.group_count > 0 ? groupCountLabel(book.group_count) : '',
                    deletedLabel ? `Deleted ${deletedLabel}` : '',
                  ].filter(Boolean).join(' · ');
                  return (
                    <li key={`book:${book.id}`} data-testid={`contacts-trash-book-row-${book.id}`}>
                      <button
                        type="button"
                        className="contacts-trash-item contacts-trash-item--book"
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => onSelectBook?.(book.id)}
                      >
                        <span className="contacts-trash-item-head">
                          <span
                            className="contacts-trash-book-dot"
                            style={{ backgroundColor: book.color }}
                            aria-hidden="true"
                          />
                          <BookUser size={14} strokeWidth={1.75} aria-hidden="true" className="contacts-trash-book-icon" />
                          <span className="contacts-trash-item-name">{book.name}</span>
                          <span className="contacts-trash-bundle-badge">Address Book</span>
                        </span>
                        {subtitle && <span className="contacts-trash-item-meta">{subtitle}</span>}
                      </button>
                    </li>
                  );
                }

                const { contact: item } = entry;
                const name = item.display_name.trim() || '(No name)';
                const selected = item.id === selectedID;
                const deletedLabel = formatDeletedDate(item.deleted_at);
                const bookLabel = item.address_book_name
                  ? (item.address_book_id ? item.address_book_name : `Formerly in ${item.address_book_name}`)
                  : '';
                const subtitle = [item.organization, bookLabel, deletedLabel ? `Deleted ${deletedLabel}` : '']
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <li key={`contact:${item.id}`} data-testid={`contacts-trash-row-${item.id}`}>
                    <button
                      type="button"
                      className="contacts-trash-item"
                      aria-current={selected ? 'true' : undefined}
                      onClick={() => onSelect(item.id)}
                    >
                      <span className="contacts-trash-item-name">{name}</span>
                      {subtitle && <span className="contacts-trash-item-meta">{subtitle}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
            {hasNextPage && (
              <div className="contacts-trash-load-more">
                <button
                  type="button"
                  className="secondary-button"
                  data-testid="contacts-trash-load-more"
                  disabled={fetchingNextPage}
                  onClick={onLoadMore}
                >
                  {fetchingNextPage ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {confirmEmpty && (
        <ConfirmDialog
          title="Empty Contacts Trash?"
          message={books.length > 0
            ? 'Every contact and address book in Contacts Trash will be permanently deleted. This cannot be undone.'
            : 'Every contact in Contacts Trash will be permanently deleted. This cannot be undone.'}
          confirmLabel="Empty Trash"
          destructive
          pending={pendingEmptyTrash}
          testID="contacts-empty-trash-confirm"
          onConfirm={async () => {
            try {
              await onEmptyTrash();
              setConfirmEmpty(false);
            } catch {
              // Caller displays error toast.
            }
          }}
          close={() => setConfirmEmpty(false)}
        />
      )}
    </section>
  );
}

export function ContactsTrashDetailPane({
  detail,
  bookDetail,
  loading,
  error,
  phone,
  pendingRestore,
  pendingPermanentDelete,
  onBack,
  onRestore,
  onPermanentDelete,
  onRestoreBook,
  onPermanentDeleteBook,
}: {
  detail?: TrashedContactDetail;
  bookDetail?: TrashedAddressBookDetail;
  loading: boolean;
  error: Error | null;
  phone: boolean;
  pendingRestore: boolean;
  pendingPermanentDelete: boolean;
  onBack: () => void;
  onRestore: (detail: TrashedContactDetail) => void;
  onPermanentDelete: (detail: TrashedContactDetail) => Promise<void>;
  onRestoreBook?: (detail: TrashedAddressBookDetail) => void;
  onPermanentDeleteBook?: (detail: TrashedAddressBookDetail) => Promise<void>;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const busy = pendingRestore || pendingPermanentDelete;

  const hasSelection = Boolean(detail || bookDetail);
  const contactTitle = detail?.display_name.trim() || '(No name)';
  const deletedLabel = bookDetail
    ? formatDeletedDate(bookDetail.deleted_at)
    : detail ? formatDeletedDate(detail.deleted_at) : '';

  return (
    <section className="contacts-detail" aria-label="Trashed item details" data-testid="contacts-trash-detail">
      <PillarBar className="contacts-detail-bar">
        {phone && hasSelection && (
          <IconButton icon={ArrowLeft} label="Back to Trash" onClick={onBack} />
        )}
        {hasSelection && (
          <div className="contacts-trash-detail-actions">
            <button
              type="button"
              className="primary-button"
              data-testid="contacts-trash-restore"
              disabled={busy}
              onClick={() => {
                if (bookDetail) onRestoreBook?.(bookDetail);
                else if (detail) onRestore(detail);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>{bookDetail ? 'Restore Address Book' : 'Restore'}</span>
            </button>
            <button
              type="button"
              className="secondary-button"
              data-tone="danger"
              data-testid="contacts-trash-delete-permanent"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>Delete permanently</span>
            </button>
          </div>
        )}
      </PillarBar>

      <div className="contacts-detail-body">
        {loading && <p className="contacts-trash-empty" role="status">Loading…</p>}
        {error && <p className="contacts-trash-empty" role="alert">Could not load this trashed item.</p>}
        {!loading && !error && !hasSelection && (
          <div className="contacts-empty">
            <UserRound size={32} strokeWidth={1.5} aria-hidden="true" />
            <p>Select a trashed contact or address book to preview it before restoring or deleting permanently.</p>
          </div>
        )}
        {!loading && !error && bookDetail && (
          <article className="contacts-trash-card contacts-trash-book-card">
            <header className="contacts-trash-card-header">
              <div className="contacts-trash-book-title-row">
                <span
                  className="contacts-trash-book-dot contacts-trash-book-dot--lg"
                  style={{ backgroundColor: bookDetail.color }}
                  aria-hidden="true"
                />
                <BookUser size={20} strokeWidth={1.6} aria-hidden="true" />
                <h1>{bookDetail.name}</h1>
              </div>
              <p className="contacts-trash-card-status">
                <span>Address Book in Trash</span>
                <span>· {contactCountLabel(bookDetail.contact_count)}</span>
                {bookDetail.group_count > 0 && <span>· {groupCountLabel(bookDetail.group_count)}</span>}
                {deletedLabel && <span>· Deleted {deletedLabel}</span>}
              </p>
              <p className="contacts-trash-bundle-note">
                Restoring brings back this address book, its groups, memberships, and contacts together.
              </p>
            </header>

            {bookDetail.groups.length > 0 && (
              <div className="contacts-trash-groups">
                <span className="contacts-trash-groups-label">
                  <Tags size={13} aria-hidden="true" />
                  Groups:
                </span>
                <ul>
                  {bookDetail.groups.map((group) => (
                    <li key={group.id} className="contacts-trash-group-pill">
                      {group.name} ({group.member_count})
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="contacts-trash-bundle-section">
              <h2>Contacts in this Address Book</h2>
              {bookDetail.contacts.length === 0 ? (
                <p className="contacts-trash-bundle-empty">No contacts were in this address book.</p>
              ) : (
                <>
                  <ul className="contacts-trash-bundle-contacts" data-testid="contacts-trash-book-contacts">
                    {bookDetail.contacts.map((c) => {
                      const cName = c.display_name.trim() || '(No name)';
                      return (
                        <li key={c.id} className="contacts-trash-bundle-contact-row">
                          <span className="contacts-trash-bundle-contact-name">{cName}</span>
                          {c.organization && (
                            <span className="contacts-trash-bundle-contact-org">{c.organization}</span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  {bookDetail.contact_count > bookDetail.contacts.length && (
                    <p className="contacts-trash-bundle-more">
                      Showing {bookDetail.contacts.length} of {bookDetail.contact_count} contacts.
                    </p>
                  )}
                </>
              )}
            </div>
          </article>
        )}
        {!loading && !error && !bookDetail && detail && (
          <article className="contacts-trash-card">
            <header className="contacts-trash-card-header">
              <h1>{contactTitle}</h1>
              {(detail.title || detail.organization) && (
                <p className="contacts-trash-card-org">
                  {[detail.title, detail.organization].filter(Boolean).join(' · ')}
                </p>
              )}
              <p className="contacts-trash-card-status">
                <span>In Trash</span>
                {detail.address_book_name && (
                  <span>
                    · {detail.address_book_id
                      ? `From ${detail.address_book_name}`
                      : `Formerly in ${detail.address_book_name} (deleted)`}
                  </span>
                )}
                {deletedLabel && <span>· Deleted {deletedLabel}</span>}
              </p>
              {!detail.address_book_id && (
                <p className="contacts-trash-bundle-note">
                  Its original address book was deleted. Restoring places this contact in your active address book.
                </p>
              )}
            </header>

            {detail.groups && detail.groups.length > 0 && (
              <div className="contacts-trash-groups">
                <span className="contacts-trash-groups-label">
                  <Tags size={13} aria-hidden="true" />
                  Former groups:
                </span>
                <ul>
                  {detail.groups.map((group) => (
                    <li key={group.id} className="contacts-trash-group-pill">{group.name}</li>
                  ))}
                </ul>
              </div>
            )}

            <dl className="contacts-trash-fields">
              {detail.emails?.map((email, idx) => (
                <div key={`email-${idx}`} className="contacts-trash-field">
                  <dt>{email.type ? `Email (${email.type})` : 'Email'}</dt>
                  <dd>{email.value}</dd>
                </div>
              ))}
              {detail.phones?.map((phoneItem, idx) => (
                <div key={`phone-${idx}`} className="contacts-trash-field">
                  <dt>{phoneItem.type ? `Phone (${phoneItem.type})` : 'Phone'}</dt>
                  <dd>{phoneItem.value}</dd>
                </div>
              ))}
              {detail.addresses?.map((addr, idx) => {
                const formatted = [addr.street, addr.city, addr.region, addr.postal_code, addr.country]
                  .filter(Boolean)
                  .join(', ');
                if (!formatted) return null;
                return (
                  <div key={`addr-${idx}`} className="contacts-trash-field">
                    <dt>{addr.type ? `Address (${addr.type})` : 'Address'}</dt>
                    <dd>{formatted}</dd>
                  </div>
                );
              })}
              {detail.urls?.map((url, idx) => (
                <div key={`url-${idx}`} className="contacts-trash-field">
                  <dt>{url.type ? `Website (${url.type})` : 'Website'}</dt>
                  <dd>{url.value}</dd>
                </div>
              ))}
              {detail.nickname && (
                <div className="contacts-trash-field">
                  <dt>Nickname</dt>
                  <dd>{detail.nickname}</dd>
                </div>
              )}
              {detail.birthday && (
                <div className="contacts-trash-field">
                  <dt>Birthday</dt>
                  <dd>{detail.birthday}</dd>
                </div>
              )}
              {detail.notes && (
                <div className="contacts-trash-field">
                  <dt>Notes</dt>
                  <dd>{detail.notes}</dd>
                </div>
              )}
            </dl>
          </article>
        )}
      </div>

      {confirmDelete && bookDetail && (
        <ConfirmDialog
          title="Delete Address Book permanently?"
          message={`"${bookDetail.name}" and its ${contactCountLabel(bookDetail.contact_count)} will be removed permanently. This cannot be undone.`}
          confirmLabel="Delete permanently"
          destructive
          pending={pendingPermanentDelete}
          testID="contacts-trash-delete-confirm"
          onConfirm={async () => {
            try {
              await onPermanentDeleteBook?.(bookDetail);
              setConfirmDelete(false);
            } catch {
              // Caller displays error toast.
            }
          }}
          close={() => setConfirmDelete(false)}
        />
      )}

      {confirmDelete && !bookDetail && detail && (
        <ConfirmDialog
          title="Delete permanently?"
          message={`"${contactTitle}" will be removed permanently. This cannot be undone.`}
          confirmLabel="Delete permanently"
          destructive
          pending={pendingPermanentDelete}
          testID="contacts-trash-delete-confirm"
          onConfirm={async () => {
            try {
              await onPermanentDelete(detail);
              setConfirmDelete(false);
            } catch {
              // Caller displays error toast.
            }
          }}
          close={() => setConfirmDelete(false)}
        />
      )}
    </section>
  );
}
