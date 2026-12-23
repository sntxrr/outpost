import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronRight, Search, UserPlus, UsersRound } from 'lucide-react';
import { type RefObject, useDeferredValue, useEffect, useId, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery, profileQuery } from '../api/queries';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { AccountFields, ActionError, Field, newAccount, submit, SubmitButton, useAction, value } from '../account/controls';
import { DateTime } from '../account/pagination';
import { CopyValue } from '../account/secret';
import { useStepUp } from '../account/step-up';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Dialog } from '../components/ui/dialog';
import { EmptyState } from '../components/ui/empty-state';
import { Sheet } from '../components/ui/sheet';
import { showToast } from '../components/ui/toast';
import { formatSize } from '../drive/views';
import { formatInviteStorage, StorageOverrideFields, storageModeLabel, type StorageOverrideState, useStorageOverride } from './storage-override-fields';
import { UserStorageUsageDialog } from './storage-usage';
import { WorkspaceStorageDialog } from './workspace-storage';
import './users.css';

type User = components['schemas']['AdminUserRepresentation'];
type UserPatch = components['schemas']['AdminUserPatch'];
type Invite = components['schemas']['InviteRepresentation'];
type CreatedInvite = components['schemas']['InviteCreatedOutputBody'];
type ResetLink = components['schemas']['ResetLink'];
type StorageSummary = components['schemas']['UserStorageSummary'];

// Admins run small Instances, so the page loads every User and Invite once
// and filters as the admin types.
const maxPages = 100;

// Persists focus restoration across the `/admin/users/$userId` -> `/admin/users`
// route transition, where TanStack Router swaps sibling route components and
// unmounts `UserSheet` synchronously.
let pendingUsersFocus: { userID: string | null } | null = null;

async function allPages<Item>(fetch: (cursor: string | undefined) => Promise<{ items: Item[] | null; next_cursor: string | null; has_more: boolean }>) {
  const items: Item[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetch(cursor);
    items.push(...(result.items ?? []));
    if (!result.has_more || !result.next_cursor) break;
    cursor = result.next_cursor;
  }
  return items;
}

function useUsers(adminID: string) {
  return useQuery({
    queryKey: ['admin', 'users', adminID],
    queryFn: ({ signal }) => allPages<User>(async (cursor) =>
      requireData(await apiClient.GET('/api/v1/admin/users', { signal, params: { query: { cursor, limit: 200 } } }))),
  });
}

export function useInvites(adminID: string) {
  return useQuery({
    queryKey: ['admin', 'invites', adminID],
    queryFn: ({ signal }) => allPages<Invite>(async (cursor) =>
      requireData(await apiClient.GET('/api/v1/admin/invites', { signal, params: { query: { cursor, limit: 200 } } }))),
  });
}

/** Storage totals per User, shared with the Overview page's query. */
function useStorageTotals(adminID: string) {
  const overview = useQuery({
    queryKey: ['admin', 'system', 'overview', adminID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/admin/system/overview', { signal })),
  });
  return new Map<string, StorageSummary>((overview.data?.user_storage ?? []).map((row) => [row.user_id, row]));
}

/** Whether Admin outbound Email delivery is configured, shared with AdminSMTP's query. */
function useSMTPConfigured(adminID: string) {
  const smtp = useQuery({
    queryKey: ['admin', 'smtp', adminID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/admin/settings/smtp', { signal })),
  });
  return {
    configured: smtp.data?.configured ?? false,
    loaded: smtp.isSuccess,
    pending: smtp.isPending,
  };
}

function nameOf(user: User) {
  return user.display_name || user.username;
}

function initialsOf(text: string) {
  const words = text.trim().split(/[\s._@-]+/).filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? '')).toUpperCase() || '?';
}

function matches(query: string, ...fields: string[]) {
  const needle = query.trim().toLowerCase();
  return !needle || fields.some((field) => field.toLowerCase().includes(needle));
}

/** Why an admin can't suspend, delete or demote this User, or '' when they can. */
function protection(user: User, adminID: string, users: User[]) {
  if (user.id === adminID) return 'This is your account. Another admin can change it.';
  const activeAdmins = users.filter((other) => other.is_admin && other.status === 'active').length;
  if (user.is_admin && user.status === 'active' && activeAdmins <= 1) return 'This is the only active admin. Make someone else an admin first.';
  return '';
}

export function Users({ userID, openUserID }: { userID: string; openUserID?: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const users = useUsers(userID);
  const invites = useInvites(userID);
  const storage = useStorageTotals(userID);
  const smtp = useSMTPConfigured(userID);
  const sectionRef = useRef<HTMLElement>(null);
  const addUserRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [adding, setAdding] = useState(false);
  // Kept here: the invite it replaced leaves the table while the link shows.
  const [link, setLink] = useState<CreatedInvite>();
  // Kept here: revoking removes the invite row during refresh(), so the dialog
  // must outlive InviteRow and fall back to Add user once the row is gone.
  // `revokedRef` guards against TanStack Query committing the row removal after
  // `close()` runs, when a DOM-only lookup would still find the doomed button.
  const [revoking, setRevoking] = useState<Invite>();
  const revokedRef = useRef(false);
  const startRevoke = (invite: Invite) => {
    revokedRef.current = false;
    setRevoking(invite);
  };
  const allUsers = users.data ?? [];
  const shownUsers = allUsers.filter((user) => matches(deferredQuery, user.display_name, user.username, user.email));
  const openInvites = (invites.data ?? []).filter((invite) => invite.status === 'pending' || invite.status === 'expired');
  const shownInvites = openInvites.filter((invite) => matches(deferredQuery, invite.email));
  const openUser = openUserID ? allUsers.find((user) => user.id === openUserID) : undefined;
  const loading = users.isPending || invites.isPending;
  const empty = !loading && shownUsers.length === 0 && shownInvites.length === 0;

  useEffect(() => {
    if (openUserID) {
      pendingUsersFocus = null;
      return;
    }
    if (loading || !pendingUsersFocus) return;
    const pending = pendingUsersFocus;
    pendingUsersFocus = null;
    const root = sectionRef.current;
    const rowLink = pending.userID && root
      ? root.querySelector<HTMLElement>(`a[data-admin-user-link="${CSS.escape(pending.userID)}"]`)
      : null;
    const target = rowLink?.isConnected ? rowLink : addUserRef.current;
    target?.focus({ preventScroll: true });
  }, [openUserID, loading]);

  return (
    <section ref={sectionRef} className="admin-users" aria-labelledby="users-title" data-testid="admin-users">
      <h2 id="users-title" className="sr-only">Users and invites</h2>
      <div className="admin-users-toolbar">
        <search className="admin-users-search" aria-label="Find Users">
          <Search size={16} aria-hidden="true" />
          <input type="search" aria-label="Find by name or email" placeholder="Find by name or email" value={query}
            autoComplete="off" spellCheck={false} onChange={(event) => setQuery(event.target.value)} />
        </search>
        <button ref={addUserRef} type="button" className="primary-button admin-users-add" onClick={() => setAdding(true)}>
          <UserPlus size={16} aria-hidden="true" />Add user
        </button>
      </div>
      <ActionError error={users.error ?? invites.error} />
      {loading && <p role="status">Loading…</p>}
      {empty && (query
        ? <p className="muted" role="status">No users or invites match “{query.trim()}”.</p>
        : <EmptyState icon={UsersRound} message="No users yet" />)}
      {!loading && !empty && (
        <div className="admin-users-table-wrap">
          <table className="admin-users-table" data-testid="admin-users-table">
            <caption className="sr-only">Users and pending invites</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Role</th>
                <th scope="col">Status</th>
                <th scope="col">Storage</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {shownUsers.map((user) => (
                <UserRow key={user.id} user={user} isSelf={user.id === userID} storage={storage.get(user.id)} />
              ))}
              {shownInvites.map((invite) => (
                <InviteRow key={invite.id} invite={invite} adminID={userID}
                  smtpConfigured={smtp.configured} smtpLoaded={smtp.loaded} smtpPending={smtp.pending}
                  showLink={setLink} onRevoke={startRevoke} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {link && (
        <Dialog variant="account" title="New invite link" testID="invite-link-result"
          finalFocus={() =>
            sectionRef.current?.querySelector<HTMLElement>(`button[data-invite-renew="${CSS.escape(link.email)}"]`)
            ?? addUserRef.current}
          close={() => setLink(undefined)}>
          <InviteLink invite={link} onNavigate={() => setLink(undefined)} />
          <button type="button" className="secondary-button" onClick={() => setLink(undefined)}>Done</button>
        </Dialog>
      )}
      {revoking && (
        <ConfirmDialog
          key={revoking.id}
          title={'Revoke the invite for ' + revoking.email + '?'}
          confirmLabel="Revoke invite"
          destructive
          message="The link stops working. You can send a new invite later."
          finalFocus={() => {
            if (revokedRef.current) return addUserRef.current;
            return sectionRef.current?.querySelector<HTMLElement>(`button[data-invite-revoke="${CSS.escape(revoking.id)}"]`)
              ?? addUserRef.current;
          }}
          onConfirm={async () => {
            checkResponse(await apiClient.DELETE('/api/v1/admin/invites/{id}', { params: { path: { id: revoking.id } } }));
            revokedRef.current = true;
            await queryClient.invalidateQueries({ queryKey: ['admin', 'invites', userID] });
            showToast({ message: 'Invite revoked' });
          }}
          close={() => setRevoking(undefined)}
        />
      )}
      {adding && (
        <AddUserDialog adminID={userID} smtpConfigured={smtp.configured} smtpLoaded={smtp.loaded} smtpPending={smtp.pending}
          close={() => setAdding(false)} />
      )}
      {openUserID && openUser && (
        <UserSheet key={openUser.id} user={openUser} adminID={userID} users={allUsers} storage={storage.get(openUser.id)}
          smtpConfigured={smtp.configured} smtpLoaded={smtp.loaded} smtpPending={smtp.pending}
          close={() => {
            pendingUsersFocus = { userID: openUser.id };
            void navigate({ to: '/admin/users' });
          }} />
      )}
      {openUserID && users.isSuccess && !openUser && (
        <p role="alert" className="inline-error">That user no longer exists. <Link to="/admin/users">Back to Users & invites</Link></p>
      )}
    </section>
  );
}

function StatusBadge({ status }: { status: 'active' | 'suspended' | 'pending' | 'expired' }) {
  const label = { active: 'Active', suspended: 'Suspended', pending: 'Pending', expired: 'Expired' }[status];
  return <span className="admin-users-status" data-status={status}>{label}</span>;
}

function UserRow({ user, isSelf, storage }: { user: User; isSelf: boolean; storage?: StorageSummary }) {
  const name = nameOf(user);
  return (
    <tr data-testid="admin-user-row" data-kind="user">
      <th scope="row">
        <span className="admin-users-avatar" aria-hidden="true">{initialsOf(name)}</span>
        <span className="admin-users-name">
          <span>
            <Link to="/admin/users/$userId" params={{ userId: user.id }} className="admin-users-open"
              data-admin-user-link={user.id}>{name}</Link>
            {isSelf && <span className="muted"> (you)</span>}
          </span>
          <span className="admin-users-phone-email">{user.email} · {user.is_admin ? 'Admin' : 'User'}</span>
        </span>
      </th>
      <td className="admin-users-email">{user.email}</td>
      <td className="admin-users-role">{user.is_admin ? 'Admin' : 'User'}</td>
      <td className="admin-users-status-cell"><StatusBadge status={user.status === 'suspended' ? 'suspended' : 'active'} /></td>
      <td className="admin-users-storage">{storage ? formatSize(storage.total_bytes) : '—'}</td>
      <td className="admin-users-chevron"><ChevronRight size={16} aria-hidden="true" /></td>
    </tr>
  );
}

function InviteRow({ invite, adminID, smtpConfigured, smtpLoaded, smtpPending, showLink, onRevoke }: {
  invite: Invite; adminID: string; smtpConfigured: boolean; smtpLoaded: boolean; smtpPending: boolean;
  showLink: (link: CreatedInvite) => void;
  onRevoke: (invite: Invite) => void;
}) {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const renew = useAction();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['admin', 'invites', adminID] });
  const storageSummary = formatInviteStorage(invite.storage);
  const hasCustomStorage = invite.storage?.backend === 'local' || invite.storage?.backend === 's3';
  return (
    <tr data-testid="admin-invite-row" data-kind="invite">
      <th scope="row" colSpan={2}>
        <span className="admin-users-avatar" data-kind="invite" aria-hidden="true">{initialsOf(invite.email)}</span>
        <span className="admin-users-name">
          <span>{invite.email}</span>
          <span className="admin-users-phone-email">
            Invited · expires <DateTime value={invite.expires_at} />
            {hasCustomStorage && <> · {storageSummary}</>}
          </span>
        </span>
      </th>
      <td className="admin-users-role">Invite</td>
      <td className="admin-users-status-cell"><StatusBadge status={invite.status === 'expired' ? 'expired' : 'pending'} /></td>
      <td className="admin-users-storage" data-kind="invite">{storageSummary}</td>
      <td className="admin-users-actions">
        {/* Outpost keeps only a hash of each link, so a lost link is replaced with a new one. */}
        <button type="button" className="secondary-button" data-invite-renew={invite.email} disabled={renew.pending || smtpPending}
          onClick={() => void renew.run(() => {
            const runRenew = async () => {
              const body = smtpConfigured ? { send_email: true } : !smtpLoaded ? { send_email: false } : {};
              const renewed = requireData(await apiClient.POST('/api/v1/admin/invites/{id}/renew', {
                params: { path: { id: invite.id } },
                body,
              }));
              showLink(renewed);
              await refresh();
            };
            return hasCustomStorage ? stepUp(runRenew) : runRenew();
          })}>{renew.pending ? 'Working…' : 'New link'}</button>
        <button type="button" className="secondary-button" data-invite-revoke={invite.id} onClick={() => onRevoke(invite)}>
          {invite.status === 'pending' ? 'Revoke' : 'Remove'}
        </button>
        <ActionError error={renew.error} />
      </td>
    </tr>
  );
}

function InviteLink({ invite, onNavigate }: { invite: CreatedInvite; onNavigate?: () => void }) {
  const status = invite.email_delivery.status;
  if (status === 'queued') {
    return (
      <>
        <p>
          Invite created — email queued for {invite.email}. It works once and expires <DateTime value={invite.expires_at} />.
        </p>
        <CopyValue label="Copy invite link" value={invite.url} />
        <p className="muted admin-users-email-note">
          If delivery fails, check{' '}
          <Link to="/admin/jobs" className="admin-users-inline-link" onClick={onNavigate}>Admin → Background jobs</Link>{' '}
          or share the link above yourself.
        </p>
      </>
    );
  }
  const copyIntro = status === 'skipped'
    ? `No email was sent, so send this link to ${invite.email} yourself.`
    : `Outpost doesn’t email it yet, so send it to ${invite.email} yourself.`;
  return (
    <>
      <p>{copyIntro} It works once and expires <DateTime value={invite.expires_at} />.</p>
      <CopyValue label="Copy invite link" value={invite.url} />
    </>
  );
}

function StorageDisclosure({
  detailsRef,
  state,
  pending,
  fieldError,
  errorID,
  onChange,
}: {
  detailsRef: RefObject<HTMLDetailsElement | null>;
  state: StorageOverrideState;
  pending: boolean;
  fieldError: boolean;
  errorID: string;
  onChange: () => void;
}) {
  return (
    <details
      ref={detailsRef}
      className="admin-users-storage-details"
      data-testid="add-user-storage-details"
      onInvalidCapture={() => {
        if (detailsRef.current && !detailsRef.current.open) detailsRef.current.open = true;
      }}
    >
      <summary>
        <ChevronRight size={15} className="admin-users-storage-chevron" aria-hidden="true" />
        <span className="admin-users-storage-summary-label">Storage location</span>
        <span className="admin-users-storage-summary-value" data-custom={state.isCustom ? 'true' : undefined}>
          {storageModeLabel(state.mode)}
        </span>
      </summary>
      <div className="admin-users-storage-body">
        <StorageOverrideFields
          state={state}
          separateDefault
          pending={pending}
          fieldError={fieldError}
          errorID={errorID}
          onChange={onChange}
        />
      </div>
    </details>
  );
}

const storageValidationPattern = /\b(absolute path|existing directory|s3-compatible|storage settings|bucket|endpoint|prefix|delete requires write)\b/i;

function isStorageFieldError(error: Error | null, storageCustom: boolean) {
  if (!storageCustom || !(error instanceof APIError)) return false;
  if (error.code === 'workspace_storage_overlap') return true;
  return error.status === 422 && storageValidationPattern.test(error.message);
}

function shouldRevealStorageDetails(error: Error | null, storageCustom: boolean) {
  if (!storageCustom || !(error instanceof APIError)) return false;
  return isStorageFieldError(error, storageCustom) || error.code === 'storage_connection_failed';
}

function useStorageErrorFocus(
  formRef: RefObject<HTMLFormElement | null>,
  detailsRef: RefObject<HTMLDetailsElement | null>,
  pending: boolean,
  revealDetails: boolean,
  fieldError: boolean,
  mode: StorageOverrideState['mode'],
) {
  useEffect(() => {
    if (pending || mode === 'default') return;
    if (revealDetails && detailsRef.current && !detailsRef.current.open) {
      detailsRef.current.open = true;
    }
    if (!fieldError) return;
    const targetName = mode === 'local' ? 'local_root' : 's3_endpoint';
    const input = formRef.current?.elements.namedItem(targetName);
    if (input instanceof HTMLInputElement) input.focus();
  }, [detailsRef, fieldError, formRef, mode, pending, revealDetails]);
}

function AddUserDialog({ adminID, smtpConfigured, smtpLoaded, smtpPending, close }: {
  adminID: string; smtpConfigured: boolean; smtpLoaded: boolean; smtpPending: boolean; close: () => void;
}) {
  const instance = useQuery(instanceQuery);
  const canInvite = instance.data?.login_modes?.includes('built_in') ?? true;
  const [mode, setMode] = useState<'invite' | 'password'>('invite');
  const [invite, setInvite] = useState<CreatedInvite>();
  const action = useAction();
  const choiceName = useId();

  if (invite) {
    return (
      <Dialog variant="account" title="Invite link ready" testID="invite-link-result" close={close}>
        <InviteLink invite={invite} onNavigate={close} />
        <button type="button" className="primary-button" onClick={close}>Done</button>
      </Dialog>
    );
  }
  return (
    <Dialog variant="account" title="Add user" testID="add-user-dialog" close={close}>
      <fieldset className="admin-users-choice" disabled={action.pending}>
        <legend className="sr-only">How to add them</legend>
        <label>
          <input type="radio" name={choiceName} checked={mode === 'invite'}
            onChange={() => { setMode('invite'); action.clearError(); }} disabled={!canInvite} />
          <span><strong>Create invite link</strong><small>They choose their own password.</small></span>
        </label>
        <label>
          <input type="radio" name={choiceName} checked={mode === 'password'}
            onChange={() => { setMode('password'); action.clearError(); }} />
          <span><strong>Create with a password</strong><small>You set it and tell them.</small></span>
        </label>
      </fieldset>
      {!canInvite && <p className="muted">Invite links need password sign-in, which is off under Sign-in & security.</p>}
      {mode === 'invite' ? (
        <CreateInviteForm
          adminID={adminID}
          canInvite={canInvite}
          smtpConfigured={smtpConfigured}
          smtpLoaded={smtpLoaded}
          smtpPending={smtpPending}
          action={action}
          onCreated={setInvite}
          close={close}
        />
      ) : (
        <CreateUserForm
          adminID={adminID}
          action={action}
          close={close}
        />
      )}
    </Dialog>
  );
}

function CreateInviteForm({ adminID, canInvite, smtpConfigured, smtpLoaded, smtpPending, action, onCreated, close }: {
  adminID: string; canInvite: boolean; smtpConfigured: boolean; smtpLoaded: boolean; smtpPending: boolean;
  action: ReturnType<typeof useAction>; onCreated: (invite: CreatedInvite) => void; close: () => void;
}) {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const [sendEmail, setSendEmail] = useState(true);
  const storage = useStorageOverride({ initialMode: 'default', separateDefault: true });
  const formRef = useRef<HTMLFormElement>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const errorID = useId();
  const storageError = isStorageFieldError(action.error, storage.isCustom);
  const revealStorage = shouldRevealStorageDetails(action.error, storage.isCustom);

  useStorageErrorFocus(formRef, detailsRef, action.pending, revealStorage, storageError, storage.mode);

  return (
    <form ref={formRef} className="account-form" method="post" action="/api/v1/admin/invites" aria-label="Create invite link"
      onSubmit={submit((form) => {
        const email = value(form, 'email').trim();
        const assignment = storage.toAssignment(form);
        const body = {
          email,
          ...(smtpConfigured ? { send_email: sendEmail } : !smtpLoaded ? { send_email: false } : {}),
          ...(assignment ? { storage: assignment } : {}),
        };
        const createInvite = async () => {
          const created = requireData(await apiClient.POST('/api/v1/admin/invites', { body }));
          onCreated(created);
          await queryClient.invalidateQueries({ queryKey: ['admin', 'invites', adminID] });
        };
        void action.run(() => (assignment ? stepUp(createInvite) : createInvite()));
      })}>
      <Field name="email" label="Their email" type="email" maxLength={254} required autoFocus
        onChange={() => action.clearError()} />
      {smtpConfigured && (
        <label className="check-field admin-users-email-check">
          <input type="checkbox" name="send_email" checked={sendEmail} disabled={action.pending}
            onChange={(event) => setSendEmail(event.currentTarget.checked)} />
          <span>Email invite link to user</span>
        </label>
      )}
      {smtpLoaded && !smtpConfigured && (
        <p className="muted admin-users-email-note" data-testid="invite-email-off-note">
          Outpost won’t email this link yet. Set up{' '}
          <Link to="/admin/email" className="admin-users-inline-link" onClick={close}>Email delivery</Link>{' '}
          to send invites automatically.
        </p>
      )}
      <StorageDisclosure
        detailsRef={detailsRef}
        state={storage}
        pending={action.pending}
        fieldError={storageError}
        errorID={errorID}
        onChange={action.clearError}
      />
      <SubmitButton pending={action.pending} disabled={!canInvite || smtpPending}>Create invite link</SubmitButton>
      {storageError
        ? <p id={errorID} role="alert" className="inline-error">{action.error?.message}</p>
        : <ActionError error={action.error} />}
    </form>
  );
}

function CreateUserForm({ adminID, action, close }: {
  adminID: string; action: ReturnType<typeof useAction>; close: () => void;
}) {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const storage = useStorageOverride({ initialMode: 'default', separateDefault: true });
  const formRef = useRef<HTMLFormElement>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const errorID = useId();
  const storageError = isStorageFieldError(action.error, storage.isCustom);
  const revealStorage = shouldRevealStorageDetails(action.error, storage.isCustom);

  useStorageErrorFocus(formRef, detailsRef, action.pending, revealStorage, storageError, storage.mode);

  return (
    <form ref={formRef} className="account-form" method="post" action="/api/v1/admin/users" aria-label="Create with a password"
      data-testid="create-user-form" onSubmit={submit((form) => {
        const account = newAccount(form, 'admin_');
        const assignment = storage.toAssignment(form);
        const body = {
          ...account,
          email: account.email ?? '',
          ...(assignment ? { storage: assignment } : {}),
        };
        void action.run(() => stepUp(async () => {
          const user = requireData(await apiClient.POST('/api/v1/admin/users', { body }));
          await queryClient.invalidateQueries({ queryKey: ['admin', 'users', adminID] });
          showToast({ message: user.email + ' was added' });
          close();
        }));
      })}>
      <AccountFields prefix="admin_" />
      <StorageDisclosure
        detailsRef={detailsRef}
        state={storage}
        pending={action.pending}
        fieldError={storageError}
        errorID={errorID}
        onChange={action.clearError}
      />
      <SubmitButton pending={action.pending}>Create user</SubmitButton>
      {storageError
        ? <p id={errorID} role="alert" className="inline-error">{action.error?.message}</p>
        : <ActionError error={action.error} />}
    </form>
  );
}

type Confirming = 'admin' | 'suspend' | 'delete' | 'share-links' | null;

function UserSheet({ user, adminID, users, storage, smtpConfigured, smtpLoaded, smtpPending, close }: {
  user: User; adminID: string; users: User[]; storage?: StorageSummary;
  smtpConfigured: boolean; smtpLoaded: boolean; smtpPending: boolean; close: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const stepUp = useStepUp();
  const action = useAction();
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [emailResetLink, setEmailResetLink] = useState(true);
  const [reset, setReset] = useState<ResetLink>();
  const [storageOpen, setStorageOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const resetTriggerRef = useRef<HTMLButtonElement | null>(null);
  const deletedRef = useRef(false);
  const name = nameOf(user);
  const path = { id: user.id };
  const endpoint = '/api/v1/admin/users/{id}' as const;
  const active = user.status === 'active';
  const locked = protection(user, adminID, users);
  const isSelf = user.id === adminID;
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['admin', 'users', adminID] });

  useEffect(() => () => {
    if (!pendingUsersFocus && typeof window !== 'undefined' && window.location.pathname === '/admin/users') {
      pendingUsersFocus = { userID: deletedRef.current ? null : user.id };
    }
  }, [user.id]);

  const update = (body: UserPatch) => stepUp(async () => {
    checkResponse(await apiClient.PATCH(endpoint, { params: { path }, body }));
    if (isSelf) await queryClient.invalidateQueries({ queryKey: profileQuery.queryKey });
    await refresh();
  });

  const resetLink = (kind: 'password' | 'totp', trigger: HTMLButtonElement | null) => {
    resetTriggerRef.current = trigger;
    void action.run(() => stepUp(async () => {
      const body = smtpConfigured
        ? { kind, send_email: emailResetLink }
        : !smtpLoaded
          ? { kind, send_email: false }
          : { kind };
      setReset(requireData(await apiClient.POST('/api/v1/admin/users/{id}/reset-links', { params: { path }, body })));
    }));
  };

  return (
    <Sheet title={name} testID="admin-user-sheet" size="full" history={false} finalFocus={() => false} close={close}>
      <div className="admin-user-sheet">
        <div className="admin-user-summary">
          <span className="admin-users-avatar" data-size="large" aria-hidden="true">{initialsOf(name)}</span>
          <div>
            <p>{user.email}{isSelf && <span className="muted"> (you)</span>}</p>
            <p className="muted">
              {user.is_admin ? 'Admin' : 'User'} · {active ? 'Active' : 'Suspended'}
              {user.username && user.username !== name && <> · @{user.username}</>}
              {' · Joined '}<DateTime value={user.created_at} />
            </p>
          </div>
        </div>

        <section className="admin-user-group" aria-labelledby="user-storage-title">
          <h3 id="user-storage-title">Storage</h3>
          <p>
            {storage ? formatSize(storage.total_bytes) + ' used' : 'Usage not counted yet'}
            {storage?.status === 'warning' && <> · <span className="admin-users-status" data-status="expired">Approaching limit</span></>}
            {storage?.status === 'exceeded' && <> · <span className="admin-users-status" data-status="suspended">Limit reached</span></>}
          </p>
          <div className="admin-user-actions">
            <button type="button" className="secondary-button" onClick={() => setUsageOpen(true)}>Space used</button>
            <button type="button" className="secondary-button" onClick={() => setStorageOpen(true)}>Storage location</button>
          </div>
        </section>

        <section className="admin-user-group" aria-labelledby="user-access-title">
          <h3 id="user-access-title">Access</h3>
          {active && (
            <div className="admin-user-reset-group">
              {smtpConfigured && (
                <label className="check-field admin-users-email-check">
                  <input type="checkbox" name="send_reset_email" checked={emailResetLink} disabled={action.pending}
                    onChange={(event) => setEmailResetLink(event.currentTarget.checked)} />
                  <span>Email link to {user.email}</span>
                </label>
              )}
              <div className="admin-user-actions">
                <button type="button" className="secondary-button" disabled={action.pending || smtpPending} onClick={(event) => resetLink('password', event.currentTarget)}>Password reset link</button>
                <button type="button" className="secondary-button" disabled={action.pending || smtpPending} onClick={(event) => resetLink('totp', event.currentTarget)}>2FA reset link</button>
              </div>
              {smtpLoaded && !smtpConfigured && (
                <p className="muted admin-users-email-note" data-testid="reset-email-off-note">
                  Reset links stay links you copy until{' '}
                  <Link to="/admin/email" className="admin-users-inline-link">Email delivery</Link>{' '}
                  is set up.
                </p>
              )}
            </div>
          )}
          <div className="admin-user-actions">
            <button type="button" className="secondary-button" disabled={Boolean(user.is_admin && locked)}
              onClick={() => setConfirming('admin')}>{user.is_admin ? 'Revoke admin' : 'Make admin'}</button>
          </div>
          {!active && <p className="muted">Reset links are available once the account is unsuspended.</p>}
          {user.is_admin && locked && <p className="muted" data-testid="admin-user-locked">{locked}</p>}
          <ActionError error={action.error} />
        </section>

        <section className="admin-user-group" aria-labelledby="user-sharing-title">
          <h3 id="user-sharing-title">Sharing</h3>
          <div className="admin-user-actions">
            <button type="button" className="secondary-button" onClick={() => setConfirming('share-links')}>Revoke all Share Links</button>
          </div>
        </section>

        <section className="admin-user-group admin-user-danger" aria-labelledby="user-danger-title">
          <h3 id="user-danger-title">Danger zone</h3>
          {locked && <p className="muted" data-testid="admin-user-danger-locked">{locked}</p>}
          <div className="admin-user-actions">
            <button type="button" className="secondary-button" data-tone="danger" disabled={Boolean(locked)}
              onClick={() => setConfirming('suspend')}>{active ? 'Suspend' : 'Unsuspend'}</button>
            <button type="button" className="secondary-button" data-tone="danger" disabled={Boolean(locked)}
              onClick={() => setConfirming('delete')}>Delete permanently</button>
          </div>
        </section>
      </div>

      {confirming === 'admin' && (
        <ConfirmDialog title={user.is_admin ? `Revoke admin for ${name}?` : `Make ${name} an admin?`}
          confirmLabel={user.is_admin ? 'Revoke admin' : 'Make admin'}
          message={user.is_admin ? `${name} will lose access to Admin.` : `${name} will be able to manage users and server settings.`}
          onConfirm={() => update({ is_admin: !user.is_admin })} close={() => setConfirming(null)} />
      )}
      {confirming === 'share-links' && (
        <ConfirmDialog title={`Revoke all Share Links for ${name}?`} confirmLabel="Revoke all Share Links" destructive
          message={`Every current Share Link owned by ${name} stops working for good.`}
          onConfirm={() => stepUp(async () => {
            checkResponse(await apiClient.POST('/api/v1/admin/users/{id}/share-links/revoke', { params: { path } }));
            if (isSelf) await queryClient.invalidateQueries({ queryKey: ['shares', adminID] });
            showToast({ message: 'Share Links revoked' });
          })} close={() => setConfirming(null)} />
      )}
      {confirming === 'suspend' && (
        <ConfirmDialog title={active ? `Suspend ${name}?` : `Unsuspend ${name}?`} confirmLabel={active ? 'Suspend' : 'Unsuspend'}
          destructive={active}
          message={active ? `${name} is signed out everywhere and can't sign in until you unsuspend them. Their data stays.`
            : `${name} will be able to sign in again.`}
          onConfirm={() => update({ status: active ? 'suspended' : 'active' })} close={() => setConfirming(null)} />
      )}
      {confirming === 'delete' && (
        <ConfirmDialog title={`Delete ${name} permanently?`} confirmLabel="Delete user permanently" destructive typeToConfirm={user.email}
          message={`${name}’s account, mail, files, notes, calendars and contacts are deleted for good. This can’t be undone.`}
          finalFocus={() => (deletedRef.current ? false : true)}
          onConfirm={() => stepUp(async () => {
            checkResponse(await apiClient.DELETE(endpoint, { params: { path } }));
            deletedRef.current = true;
            pendingUsersFocus = { userID: null };
            await refresh();
            showToast({ message: name + ' was deleted' });
            void navigate({ to: '/admin/users' });
          })} close={() => setConfirming(null)} />
      )}
      {usageOpen && <UserStorageUsageDialog adminID={adminID} userID={user.id} label={name} close={() => setUsageOpen(false)} />}
      {storageOpen && <WorkspaceStorageDialog userID={user.id} label={name} close={() => setStorageOpen(false)} />}
      {reset && (
        <Dialog variant="account" title={reset.kind === 'password' ? 'Password reset link' : '2FA reset link'}
          testID="reset-link-result" finalFocus={resetTriggerRef} close={() => setReset(undefined)}>
          <ResetLinkResult reset={reset} name={name} email={user.email} onNavigate={() => setReset(undefined)} />
          <button type="button" className="secondary-button" onClick={() => setReset(undefined)}>Done</button>
        </Dialog>
      )}
    </Sheet>
  );
}

function ResetLinkResult({ reset, name, email, onNavigate }: {
  reset: ResetLink; name: string; email: string; onNavigate?: () => void;
}) {
  const status = reset.email_delivery.status;
  const label = reset.kind === 'password' ? 'Password reset link' : '2FA reset link';
  if (status === 'queued') {
    return (
      <>
        <p>
          {label} created — email queued for {email}. It works once and expires <DateTime value={reset.expires_at} />.
        </p>
        <CopyValue label="Copy reset link" value={reset.url} />
        <p className="muted admin-users-email-note">
          If delivery fails, check{' '}
          <Link to="/admin/jobs" className="admin-users-inline-link" onClick={onNavigate}>Admin → Background jobs</Link>{' '}
          or share the link above yourself.
        </p>
      </>
    );
  }
  const copyIntro = status === 'skipped'
    ? `No email was sent, so send this link to ${name} yourself.`
    : `Send it to ${name} yourself.`;
  return (
    <>
      <p>{copyIntro} It works once and expires <DateTime value={reset.expires_at} />.</p>
      <CopyValue label="Copy reset link" value={reset.url} />
    </>
  );
}
