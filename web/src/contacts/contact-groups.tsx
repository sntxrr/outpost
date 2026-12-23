import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { Ellipsis, Plus, Users, X } from 'lucide-react';
import { ContextMenu, ContextMenuActionList, defineContextMenuActions } from '../components/ui/context-menu';
import { Dialog } from '../components/ui/dialog';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { IconButton, Tip } from '../components/ui/icon-button';
import { closeToast, showToast } from '../components/ui/toast';
import { openCompose } from '../mail/compose/store';
import type { AddressBook } from './contact-bulk-dialog';
import { groupDropKey, type ContactDropController } from './contact-drag';
import { useHeldCount } from './held-deletes';
import './contact-groups.css';

type Group = components['schemas']['GroupSummary'];
type Scope = { userID: string; bookID: string };
type GroupAction =
  | { kind: 'create'; name: string; key: string }
  | { kind: 'edit'; group: Group; body: components['schemas']['GroupEdit'] }
  | { kind: 'delete'; group: Group };

export const groupSelectionLimit = 200;

function groupKey({ userID, bookID }: Scope) {
  return ['contacts', userID, 'groups', bookID];
}

function membershipKey({ userID, bookID }: Scope) {
  return ['contacts', userID, 'memberships', bookID];
}

export async function refreshContactGroups(cache: ReturnType<typeof useQueryClient>, scope: Scope) {
  await Promise.all([
    cache.invalidateQueries({ queryKey: groupKey(scope) }),
    cache.invalidateQueries({ queryKey: membershipKey(scope) }),
    cache.invalidateQueries({ queryKey: ['contacts', scope.userID, 'list', scope.bookID] }),
    cache.invalidateQueries({ queryKey: ['contacts', scope.userID, 'search'] }),
  ]);
}

const maxAutoGroupPages = 20;

export function useBookGroups(scope: Scope) {
  const query = useInfiniteQuery({
    queryKey: groupKey(scope),
    enabled: !!scope.bookID,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/address-books/{id}/groups', {
      params: { path: { id: scope.bookID }, query: { cursor: pageParam } }, signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const pageCount = query.data?.pages.length ?? 0;
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError && pageCount < maxAutoGroupPages) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [hasNextPage, isFetching, isError, pageCount, fetchNextPage]);
  const groups = query.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  groups.sort((a, b) => a.name.localeCompare(b.name));
  return { groups, query };
}

function useGroupMutation(scope: Scope) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (action: GroupAction) => {
      if (action.kind === 'create') {
        requireData(await apiClient.POST('/api/v1/address-books/{id}/groups', {
          params: { path: { id: scope.bookID } },
          headers: { 'Idempotency-Key': action.key }, body: { name: action.name },
        }));
        return;
      }
      const params = { path: { id: action.group.id } };
      const headers = { 'If-Match': action.group.etag };
      if (action.kind === 'delete') {
        checkResponse(await apiClient.DELETE('/api/v1/contact-groups/{id}', { params, headers }));
      } else {
        requireData(await apiClient.PATCH('/api/v1/contact-groups/{id}', { params, headers, body: action.body }));
      }
    },
    onSuccess: () => refreshContactGroups(cache, scope),
    onError: (error) => {
      if (groupChanged(error)) return refreshContactGroups(cache, scope);
    },
  });
}

function groupChanged(error: Error | null) {
  return error instanceof APIError && (error.status === 404 || error.status === 412);
}

type DialogAction = { kind: 'create' } | { kind: 'rename' | 'delete'; group: Group };

interface GroupMenuTarget {
  disabled: boolean;
  readOnly: boolean;
  onEmail: () => void;
  onAddMembers: () => void;
  onRename: () => void;
  onDelete: () => void;
}

const groupContextActions = defineContextMenuActions<GroupMenuTarget>([
  {
    id: 'email',
    label: 'Email group',
    disabled: ({ target }) => target.disabled,
    onSelect: ({ target }) => target.onEmail(),
  },
  {
    id: 'add-members',
    label: 'Add members…',
    visible: ({ target }) => !target.readOnly,
    disabled: ({ target }) => target.disabled,
    onSelect: ({ target }) => target.onAddMembers(),
  },
  {
    id: 'rename',
    label: 'Rename…',
    visible: ({ target }) => !target.readOnly,
    disabled: ({ target }) => target.disabled,
    onSelect: ({ target }) => target.onRename(),
  },
  {
    id: 'delete',
    label: 'Delete permanently…',
    tone: 'danger',
    separatorBefore: true,
    visible: ({ target }) => !target.readOnly,
    disabled: ({ target }) => target.disabled,
    onSelect: ({ target }) => target.onDelete(),
  },
]);

export function ContactGroupSidebar({ scope, book, groupID, disabled, readOnly, synced, suppressContextTouch = false, drop, select, addMembers }: {
  scope: Scope;
  book?: AddressBook;
  groupID: string;
  disabled: boolean;
  /** A read-only Address Book shows its Groups without the editing actions. */
  readOnly?: boolean;
  /** Changes in a synced Address Book also reach its provider. */
  synced?: boolean;
  /** Suppresses right-click menus on touch/phone surfaces where ⋯ is always visible. */
  suppressContextTouch?: boolean;
  drop?: ContactDropController;
  select: (id: string) => void;
  addMembers: (id: string) => void;
}) {
  const { groups, query } = useBookGroups(scope);
  const [action, setAction] = useState<DialogAction>();
  const countID = useId();
  const heldCount = useHeldCount();
  const visibleGroups = groups.map(({ member_count, ...group }) => ({
    ...group,
    member_count: member_count === undefined ? undefined : Math.max(0, member_count - heldCount('group:' + group.id)),
  }));
  const groupMenuTarget = (group: Group): GroupMenuTarget => ({
    disabled,
    readOnly: Boolean(readOnly),
    onEmail: () => void emailGroup(group),
    onAddMembers: () => addMembers(group.id),
    onRename: () => setAction({ kind: 'rename', group }),
    onDelete: () => setAction({ kind: 'delete', group }),
  });
  return (
    <div className="contact-groups-sidebar">
      <ContextMenu<Group>
        triggerClassName="contact-groups-context"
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
        label={(state) => (state ? 'More actions for ' + state.target.name : 'Contact group actions')}
        resolveTarget={(event) => {
          const target = event.target;
          const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
          const row = el?.closest<HTMLElement>('.contacts-nav-row[data-group-id]') ?? null;
          const id = row?.dataset.groupId;
          if (!row || !id) return null;
          const group = visibleGroups.find((entry) => entry.id === id);
          return group ? { id, element: row, target: group } : null;
        }}
        renderMenu={(state) => (
          <ContextMenuActionList
            entries={groupContextActions}
            context={{ target: groupMenuTarget(state.target), count: 1 }}
          />
        )}
      >
        <ul aria-label="Contact Groups">
          {visibleGroups.map((group) => (
            <li
              key={group.id}
              className="contacts-nav-row"
              data-group-id={group.id}
              data-drop={drop?.getDropState(groupDropKey(group.id))}
              {...(drop?.groupProps(group, book) ?? {})}
            >
              <button type="button" className="contacts-nav-item" aria-current={groupID === group.id ? 'true' : undefined}
                aria-describedby={`${countID}-${group.id}`} disabled={disabled} onClick={() => select(group.id)}>
                <Users size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="contacts-nav-label">{group.name}</span>
                {group.member_count !== undefined && <span className="contacts-nav-count" aria-hidden="true">
                  <span className="sr-only" id={`${countID}-${group.id}`}>{group.member_count === 1 ? '1 member' : `${group.member_count} members`}</span>
                  {group.member_count}
                </span>}
              </button>
              <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton icon={Ellipsis}
                label={'More actions for ' + group.name} className="contacts-nav-more" />} />}>
                <ContextMenuActionList
                  entries={groupContextActions}
                  context={{ target: groupMenuTarget(group), count: 1 }}
                />
              </Menu>
            </li>
          ))}
        </ul>
      </ContextMenu>
      {query.error && !query.isFetchNextPageError && <p role="alert">{query.error.message}</p>}
      {query.isFetchNextPageError && (
        <div className="contacts-inline-retry" role="status">
          <span>Could not load all groups.</span>
          <button type="button" className="secondary-button contacts-retry-button"
            onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>Try again</button>
        </div>
      )}
      {!readOnly && <button type="button" className="contacts-nav-item contacts-nav-add" disabled={disabled}
        onClick={() => setAction({ kind: 'create' })}><Plus size={16} strokeWidth={1.5} aria-hidden="true" />New group</button>}
      {action && <GroupDialog action={action} scope={scope} synced={synced} close={() => setAction(undefined)} deleted={() => {
        if (action.kind === 'delete' && groupID === action.group.id) select('');
      }} />}
    </div>
  );
}

// Drafts accept at most 500 recipients per header (routes_compose.go).
const maxGroupRecipients = 500;

// groupEmails collects one address per member of a Contact Group: each
// member's first usable email, without repeats. Stops early past the draft
// recipient cap so the caller can tell the user instead of opening an
// unsendable draft.
export async function groupEmails(groupID: string): Promise<{ addresses: string[]; tooMany: boolean }> {
  const addresses = new Map<string, string>();
  let cursor: string | undefined;
  do {
    const page = requireData(await apiClient.GET('/api/v1/contacts/search', {
      params: { query: { group_id: groupID, has_email: true, limit: 200, cursor } },
    }));
    for (const hit of page.items ?? []) {
      const email = hit.emails[0];
      if (email && !addresses.has(email.toLowerCase())) {
        if (addresses.size >= maxGroupRecipients) return { addresses: [...addresses.values()], tooMany: true };
        addresses.set(email.toLowerCase(), email);
      }
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return { addresses: [...addresses.values()], tooMany: false };
}

// emailGroup opens the composer with every member in Bcc, so members do
// not see each other's addresses.
async function emailGroup(group: Group) {
  const busy = showToast({ message: `Collecting addresses in ${group.name}…`, duration: 0 });
  try {
    const { addresses: bcc, tooMany } = await groupEmails(group.id);
    closeToast(busy);
    if (tooMany) {
      showToast({ message: `${group.name} has more than ${maxGroupRecipients} email addresses`, detail: `One message can hold up to ${maxGroupRecipients} recipients.`, tone: 'error' });
    } else if (bcc.length === 0) {
      showToast({ message: `No one in ${group.name} has an email address` });
    } else {
      openCompose({ bcc });
    }
  } catch {
    closeToast(busy);
    showToast({ message: `Could not load the members of ${group.name}`, tone: 'error' });
  }
}

function GroupDialog({ scope, action, synced, close, deleted }: {
  scope: Scope; action: DialogAction; synced?: boolean; close: () => void; deleted: () => void;
}) {
  const mutation = useGroupMutation(scope);
  const field = useRef<HTMLInputElement>(null);
  const pendingCreate = useRef<{ name: string; key: string }>(undefined);
  const fieldID = useId();
  const stale = groupChanged(mutation.error);
  const title = action.kind === 'create' ? 'New group' : action.kind === 'rename' ? 'Rename group' : 'Delete group permanently';
  const submitLabel = action.kind === 'create' ? 'Create group' : action.kind === 'rename' ? 'Save name' : 'Delete group permanently';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.isPending || stale) return;
    const name = field.current?.value.trim() ?? '';
    let change: GroupAction;
    if (action.kind === 'delete') {
      change = { kind: 'delete', group: action.group };
    } else if (action.kind === 'rename') {
      change = { kind: 'edit', group: action.group, body: { name } };
    } else {
      if (pendingCreate.current?.name !== name) pendingCreate.current = { name, key: newIdempotencyKey() };
      change = { kind: 'create', ...pendingCreate.current };
    }
    mutation.mutate(change, { onSuccess: () => {
      close();
      if (change.kind === 'delete') deleted();
    } });
  }

  return (
    <Dialog title={title} testID="contact-group-dialog" variant="account"
      initialFocus={action.kind === 'delete' ? undefined : field} close={() => { if (!mutation.isPending) close(); }}>
      <form className="account-form" onSubmit={submit}>
        {action.kind === 'delete' ? <p>Delete “{action.group.name}” permanently? Its Contacts will stay in this Address Book.
          {synced && ' The Group will also be deleted from the provider account this Address Book syncs with.'}</p> : (
          <div className="account-field">
            <label htmlFor={fieldID}>Group name</label>
            <input id={fieldID} name="name" ref={field} required maxLength={128} autoComplete="off"
              disabled={mutation.isPending} defaultValue={action.kind === 'rename' ? action.group.name : ''} />
          </div>
        )}
        {mutation.error && <p role="alert">{stale ? 'This Group changed. Close the dialog to see the latest version.' : mutation.error.message}</p>}
        <div className="account-actions">
          <button type="button" className="secondary-button" disabled={mutation.isPending} onClick={close}>Cancel</button>
          <button type="submit" className="primary-button" disabled={mutation.isPending || stale}>{submitLabel}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function GroupAssignment({ scope, contactIDs, existing, bulk, initialGroupID, complete, disabled, empty }: {
  scope: Scope;
  contactIDs: string[];
  existing?: Group[];
  bulk?: boolean;
  initialGroupID?: string;
  complete?: (assigned: string[]) => void;
  disabled?: boolean;
  /** Shown instead when there is no Group left to add to. */
  empty?: ReactNode;
}) {
  const { groups, query } = useBookGroups(scope);
  const mutation = useGroupMutation(scope);
  const [groupID, setGroupID] = useState(initialGroupID ?? '');
  const fieldID = useId();
  const choices = groups.filter(({ id }) => !existing?.some((group) => group.id === id));
  const selected = choices.find(({ id }) => id === groupID);
  const pending = disabled || mutation.isPending;
  if (!bulk && !choices.length && !query.hasNextPage && !query.error) return empty ?? null;

  return (
    <form className="contact-group-assignment" onSubmit={(event) => {
      event.preventDefault();
      if (!selected || !contactIDs.length || pending) return;
      mutation.mutate({ kind: 'edit', group: selected, body: { add_contact_ids: contactIDs } }, { onSuccess: () => {
        setGroupID('');
        complete?.(contactIDs);
      } });
    }}>
      {choices.length > 0 && <>
        <label htmlFor={fieldID}>{bulk ? 'Group for selected Contacts' : 'Group for this Contact'}</label>
        <select id={fieldID} name="group" required value={selected?.id ?? ''} disabled={pending}
          onChange={(event) => setGroupID(event.target.value)}>
          <option value="">Choose a Group</option>
          {choices.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select>
        <button type="submit" disabled={pending || !contactIDs.length}>{bulk ? 'Add selected Contacts' : 'Add to Group'}</button>
      </>}
      {query.isFetchNextPageError && (
        <div className="contacts-inline-retry" role="status">
          <span>Could not load all groups.</span>
          <button type="button" className="secondary-button contacts-retry-button"
            onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>Try again</button>
        </div>
      )}
      {bulk && query.isSuccess && !groups.length && <p>Create a Group to assign selected Contacts.</p>}
      {(mutation.error || (query.error && !query.isFetchNextPageError)) && (
        <p role="alert">{(mutation.error || query.error)?.message}</p>
      )}
    </form>
  );
}

export function useAddContactsToGroup(userID: string) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async ({ group, contactIDs }: { group: Group; contactIDs: string[] }) =>
      requireData(await apiClient.PATCH('/api/v1/contact-groups/{id}', {
        params: { path: { id: group.id } },
        headers: { 'If-Match': group.etag },
        body: { add_contact_ids: contactIDs },
      })),
    onSuccess: async (_, { group, contactIDs }) => {
      showToast({
        message: `Added ${contactIDs.length === 1 ? '1 contact' : contactIDs.length + ' contacts'} to ${group.name}`,
      });
      await refreshContactGroups(cache, { userID, bookID: group.address_book_id });
    },
    onError: async (error, { group }) => {
      showToast({
        tone: 'error',
        message: `Could not add to ${group.name}`,
        detail: groupChanged(error) ? 'The group changed somewhere else. Try again.' : error.message,
      });
      if (groupChanged(error)) {
        await refreshContactGroups(cache, { userID, bookID: group.address_book_id });
      }
    },
  });
}

/** "Add to group": one click opens the Groups, a second adds the selected Contacts. */
export function AddToGroupMenu({ scope, contactIDs, disabled, complete }: {
  scope: Scope;
  contactIDs: string[];
  disabled?: boolean;
  complete: (assigned: string[]) => void;
}) {
  const { groups, query } = useBookGroups(scope);
  const addMembers = useAddContactsToGroup(scope.userID);
  function add(group: Group) {
    const ids = contactIDs;
    addMembers.mutate({ group, contactIDs: ids }, {
      onSuccess: () => complete(ids),
    });
  }
  return (
    <Menu side="bottom" align="start" label="Add to group" trigger={
      <MenuTrigger render={<IconButton icon={Users} label="Add to group"
        disabled={disabled || addMembers.isPending || !contactIDs.length} />} />}>
      {groups.map((group) => (
        <MenuItem key={group.id} className="menu-item" onClick={() => add(group)}>{group.name}</MenuItem>
      ))}
      {query.isFetchNextPageError && (
        <MenuItem className="menu-item" closeOnClick={false}
          onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>Retry loading groups</MenuItem>
      )}
      {query.isSuccess && !groups.length && <MenuItem className="menu-item" disabled>No groups yet</MenuItem>}
      {query.isError && !query.isFetchNextPageError && <MenuItem className="menu-item" disabled>Could not load groups</MenuItem>}
    </Menu>
  );
}

export function ContactGroupChips({ scope, contactID, readOnly, assigning, doneAssigning, finalFocus }: {
  scope: Scope; contactID: string; readOnly?: boolean;
  /** Shows the dialog that adds the Contact to a Group. */
  assigning?: boolean; doneAssigning?: () => void; finalFocus?: RefObject<HTMLElement | null>;
}) {
  const query = useInfiniteQuery({
    queryKey: [...membershipKey(scope), contactID],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/contacts/{id}/groups', {
      params: { path: { id: contactID }, query: { cursor: pageParam } }, signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const membershipPages = query.data?.pages.length ?? 0;
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError && membershipPages < maxAutoGroupPages) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [hasNextPage, isFetching, isError, membershipPages, fetchNextPage]);
  const mutation = useGroupMutation(scope);
  const memberships = query.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  const labels = query.data?.pages[0]?.inline_categories ?? [];

  return (
    <div className="contact-card-groups">
      {memberships.length > 0 && <ul className="contact-group-chips" aria-label="Contact Groups">
        {memberships.map((group) => (
          <li key={group.id}>
            <span>{group.name}</span>
            {!readOnly && <Tip side="bottom" label={'Remove from ' + group.name}>
              <button type="button" className="contact-group-chip-remove" aria-label={'Remove from ' + group.name} disabled={mutation.isPending}
                onClick={() => mutation.mutate({ kind: 'edit', group, body: { remove_contact_ids: [contactID] } })}>
                <X size={12} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </Tip>}
          </li>
        ))}
      </ul>}
      {labels.length > 0 && <div className="contact-imported-categories">
        <h3>Imported categories</h3>
        <ul className="contact-group-chips">{labels.map((label) => <li key={label}>{label}</li>)}</ul>
      </div>}
      {query.isFetchNextPageError && (
        <div className="contacts-inline-retry" role="status">
          <span>Could not load all memberships.</span>
          <button type="button" className="secondary-button contacts-retry-button"
            onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>Try again</button>
        </div>
      )}
      {(mutation.error || (query.error && !query.isFetchNextPageError)) && (
        <p role="alert">{(mutation.error || query.error)?.message}</p>
      )}
      {assigning && !readOnly && <Dialog title="Add to group" testID="contact-group-dialog" variant="account" finalFocus={finalFocus}
        close={() => doneAssigning?.()}>
        {query.isSuccess
          ? <GroupAssignment scope={scope} contactIDs={[contactID]} existing={memberships} disabled={mutation.isPending}
            complete={() => doneAssigning?.()} empty={<p>This contact is already in every group.</p>} />
          : <p role="status">Loading groups…</p>}
      </Dialog>}
    </div>
  );
}
