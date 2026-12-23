import { useMutation, useQueryClient } from '@tanstack/react-query';
import { BookUser, Check, Ellipsis, Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { checkResponse, requireData } from '../api/result';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { ContextMenu } from '../components/ui/context-menu';
import { Dialog } from '../components/ui/dialog';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuCheckboxIndicator, MenuCheckboxItem, MenuItem, MenuLinkItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { showToast } from '../components/ui/toast';
import { formatSingleTrashToast } from '../components/ui/trash-toast';
import type { AddressBook } from './contact-bulk-dialog';
import { bookDropKey, type ContactDropController } from './contact-drag';
import { ContactGroupSidebar } from './contact-groups';
import { useHeldCount } from './held-deletes';

type BookDialog = { kind: 'create' } | { kind: 'rename' | 'delete'; book: AddressBook };

export function contactCount(n: number) {
  return n === 1 ? '1 contact' : `${n} contacts`;
}

// AddressBookSidebar lists the Address Books with their counts. The open
// book shows its Groups under it. Each book's ⋯ menu holds the actions that
// used to sit open in the sidebar: rename, DAV visibility, export, delete.
export function AddressBookSidebar({ userID, books, activeBook, groupID, trashActive = false, busy, suppressContextTouch = false, drop, retryMoreBooks, revealBookTarget, select, selectTrash, addMembers, created, deleted }: {
  userID: string;
  books: AddressBook[];
  activeBook: string;
  groupID: string;
  trashActive?: boolean;
  busy: boolean;
  /** Suppresses right-click menus on touch/phone surfaces where ⋯ is always visible. */
  suppressContextTouch?: boolean;
  drop?: ContactDropController;
  retryMoreBooks?: () => void;
  /** When set, scrolls the matching Address Book row into view once loaded. */
  revealBookTarget?: { bookID: string; seq: number };
  /** Opens a book, or one of its Groups. */
  select: (groupID: string, bookID: string) => void;
  selectTrash: () => void;
  addMembers: (groupID: string) => void;
  created: (bookID: string) => void;
  deleted: (bookID: string) => void;
}) {
  const navRef = useRef<HTMLElement>(null);
  const lastScrolledBookSeqRef = useRef(0);
  useEffect(() => {
    if (!revealBookTarget || revealBookTarget.seq === lastScrolledBookSeqRef.current) return;
    if (!books.some((b) => b.id === revealBookTarget.bookID)) return;
    const row = navRef.current?.querySelector<HTMLElement>(`.contacts-nav-row[data-book-id="${CSS.escape(revealBookTarget.bookID)}"]`);
    if (!row) return;
    lastScrolledBookSeqRef.current = revealBookTarget.seq;
    row.scrollIntoView({ block: 'nearest' });
  }, [revealBookTarget, books]);
  const cache = useQueryClient();
  const root = ['contacts', userID];
  const [dialog, setDialog] = useState<BookDialog>();
  // The checkbox shows the requested state until the list refreshes.
  const [exposing, setExposing] = useState<{ id: string; exposed: boolean }>();
  const exposure = useMutation({
    mutationFn: async ({ id, exposed }: { id: string; exposed: boolean }) => requireData(await apiClient.POST('/api/v1/address-books/{id}/dav-exposure', {
      params: { path: { id } }, body: { dav_exposed: exposed },
    })),
    onSuccess: (book) => {
      showToast({ message: book.dav_exposed ? `${book.name} is shown to DAV clients` : `${book.name} is hidden from DAV clients` });
      return Promise.all([
        cache.invalidateQueries({ queryKey: [...root, 'books'] }),
        cache.invalidateQueries({ queryKey: ['calendar', userID, 'sync-connections'] }),
      ]);
    },
    onError: (error) => showToast({ message: 'Could not change DAV visibility', detail: error.message, tone: 'error' }),
    onSettled: () => setExposing(undefined),
  });
  const remove = useMutation({
    mutationFn: async (book: AddressBook) => checkResponse(await apiClient.DELETE('/api/v1/address-books/{id}', {
      params: { path: { id: book.id } },
    })),
    onSuccess: async (_, book) => {
      setDialog(undefined);
      deleted(book.id);
      await cache.invalidateQueries({ queryKey: root });
      showToast({
        ...formatSingleTrashToast(book.name, 'address book'),
        action: {
          label: 'Undo',
          run: () => {
            void (async () => {
              try {
                requireData(await apiClient.POST('/api/v1/contacts/trash/address-books/{id}/restore', {
                  params: { path: { id: book.id } },
                }));
                await cache.invalidateQueries({ queryKey: root });
              } catch (failure) {
                showToast({
                  tone: 'error',
                  message: `Could not restore ${book.name}`,
                  detail: failure instanceof Error ? failure.message : undefined,
                });
              }
            })();
          },
        },
      });
    },
  });
  const headingID = useId();
  const listID = useId();
  const heldCount = useHeldCount();

  function renderBookMenuItems(book: AddressBook) {
    const local = !book.sync_connection_id;
    const exposed = exposing?.id === book.id ? exposing.exposed : book.dav_exposed;
    return (
      <>
        {local && <MenuItem className="menu-item" disabled={busy} onClick={() => setDialog({ kind: 'rename', book })}>Rename…</MenuItem>}
        <MenuCheckboxItem className="menu-item" checked={exposed} disabled={busy || exposure.isPending}
          onCheckedChange={(checked) => {
            const next = { id: book.id, exposed: checked };
            setExposing(next);
            exposure.mutate(next);
          }}>
          <span className="menu-check"><MenuCheckboxIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuCheckboxIndicator></span>
          Show {book.name} to DAV clients
        </MenuCheckboxItem>
        <MenuLinkItem className="menu-item" href={`/api/v1/address-books/${book.id}/export`} download>
          Export as vCard
        </MenuLinkItem>
        {local && <>
          <MenuSeparator className="menu-separator" />
          <MenuItem className="menu-item" data-tone="danger" disabled={busy}
            onClick={() => { remove.reset(); setDialog({ kind: 'delete', book }); }}>Move to Trash…</MenuItem>
        </>}
      </>
    );
  }

  return (
    <div className="contacts-books">
      <div className="contacts-nav-heading">
        <h2 id={headingID}>Address Books</h2>
        <IconButton icon={Plus} label="New address book" disabled={busy} onClick={() => setDialog({ kind: 'create' })} />
      </div>
      <nav ref={navRef} aria-labelledby={headingID}>
        <ContextMenu<AddressBook>
          triggerClassName="contacts-nav-context"
          markTarget
          suppressTouch={suppressContextTouch}
          ignoreTouchEvents
          focusSelector=".contacts-nav-item"
          finalFocus={(state) => {
            if (document.querySelector('.dialog[data-open], dialog[open], [role="dialog"], [role="alertdialog"]')) {
              return false;
            }
            const button = state?.element.querySelector<HTMLElement>('.contacts-nav-item');
            return button?.isConnected ? button : true;
          }}
          label={(state) => (state ? 'More actions for ' + state.target.name : 'Address book actions')}
          resolveTarget={(event) => {
            const target = event.target;
            const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
            const row = el?.closest<HTMLElement>('.contacts-nav-row[data-book-id]') ?? null;
            const id = row?.dataset.bookId;
            if (!row || !id) return null;
            const book = books.find((entry) => entry.id === id);
            return book ? { id, element: row, target: book } : null;
          }}
          renderMenu={(state) => renderBookMenuItems(state.target)}
        >
          <ul className="contacts-nav-list">
            {books.map((book) => {
              const open = !trashActive && book.id === activeBook;
              const count = Math.max(0, book.contact_count - heldCount('book:' + book.id));
              return (
                <li key={book.id}>
                  <div
                    className="contacts-nav-row"
                    data-book-id={book.id}
                    data-drop={drop?.getDropState(bookDropKey(book.id))}
                    {...(drop?.bookProps(book) ?? {})}
                  >
                    <button type="button" className="contacts-nav-item"
                      aria-current={open && !groupID ? 'true' : undefined} aria-expanded={open} disabled={busy}
                      aria-describedby={`${listID}-${book.id}`} onClick={() => select('', book.id)}>
                      <BookUser size={16} strokeWidth={1.5} aria-hidden="true" />
                      <span className="contacts-nav-label">{book.name}{!book.writable && <small> · Read only</small>}</span>
                      {/* Read as the button's description, so its name stays the book's name. */}
                      <span className="contacts-nav-count" aria-hidden="true">
                        <span className="sr-only" id={`${listID}-${book.id}`}>{contactCount(count)}</span>
                        {count}
                      </span>
                    </button>
                    <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton icon={Ellipsis}
                      label={'More actions for ' + book.name} className="contacts-nav-more" />} />}>
                      {renderBookMenuItems(book)}
                    </Menu>
                  </div>
                  {open && <ContactGroupSidebar scope={{ userID, bookID: book.id }} book={book} groupID={groupID} disabled={busy} readOnly={!book.writable}
                    synced={!!book.sync_connection_id} suppressContextTouch={suppressContextTouch} drop={drop}
                    select={(id) => select(id, book.id)} addMembers={addMembers} />}
                </li>
              );
            })}
          </ul>
        </ContextMenu>
      </nav>
      {retryMoreBooks && (
        <div className="contacts-inline-retry" role="status">
          <span>Could not load all address books.</span>
          <button type="button" className="secondary-button contacts-retry-button" onClick={retryMoreBooks}>Try again</button>
        </div>
      )}
      <div className="contacts-trash-nav">
        <button
          type="button"
          className="contacts-nav-item"
          data-testid="contacts-trash-nav"
          aria-current={trashActive ? 'true' : undefined}
          disabled={busy}
          onClick={selectTrash}
        >
          <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
          <span className="contacts-nav-label">Trash</span>
        </button>
      </div>
      {dialog && dialog.kind !== 'delete' && <BookNameDialog userID={userID} book={dialog.kind === 'rename' ? dialog.book : undefined}
        close={() => setDialog(undefined)} saved={(book) => {
          setDialog(undefined);
          if (dialog.kind === 'create') created(book.id);
        }} />}
      {dialog?.kind === 'delete' && <ConfirmDialog title={`Move ${dialog.book.name} to Trash?`} confirmLabel="Move to Trash" destructive
        message="This address book, its contacts, and its groups will move to Trash for 30 days. You can restore them together from Trash."
        onConfirm={() => remove.mutate(dialog.book)} pending={remove.isPending} error={remove.error?.message}
        close={() => setDialog(undefined)} testID="delete-address-book" />}
    </div>
  );
}

export function BookNameDialog({ userID, book, initialName, close, saved }: {
  userID: string; book?: AddressBook; initialName?: string; close: () => void; saved: (book: AddressBook) => void;
}) {
  const cache = useQueryClient();
  const field = useRef<HTMLInputElement>(null);
  const key = useRef<{ name: string; key: string }>(undefined);
  const fieldID = useId();
  const save = useMutation({
    mutationFn: async (name: string) => {
      if (book) {
        return requireData(await apiClient.PATCH('/api/v1/address-books/{id}', { params: { path: { id: book.id } }, body: { name } }));
      }
      if (key.current?.name !== name) key.current = { name, key: newIdempotencyKey() };
      return requireData(await apiClient.POST('/api/v1/address-books', { body: { name }, headers: { 'Idempotency-Key': key.current.key } }));
    },
    onSuccess: async (result) => {
      saved(result);
      await cache.invalidateQueries({ queryKey: ['contacts', userID, 'books'] });
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = field.current?.value.trim() ?? '';
    if (name && !save.isPending) save.mutate(name);
  }
  return (
    <Dialog title={book ? 'Rename address book' : 'New address book'} testID="address-book-dialog" variant="account"
      initialFocus={field} close={() => { if (!save.isPending) close(); }}>
      <form className="account-form" onSubmit={submit}>
        <div className="account-field">
          <label htmlFor={fieldID}>Name</label>
          <input id={fieldID} ref={field} required maxLength={128} autoComplete="off" defaultValue={book?.name ?? initialName}
            disabled={save.isPending} />
        </div>
        {save.error && <p role="alert">{save.error.message}</p>}
        <div className="account-actions">
          <button type="button" className="secondary-button" disabled={save.isPending} onClick={close}>Cancel</button>
          <button type="submit" className="primary-button" disabled={save.isPending}>{book ? 'Save name' : 'Create address book'}</button>
        </div>
      </form>
    </Dialog>
  );
}
