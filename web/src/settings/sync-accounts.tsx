import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Ellipsis, Plus } from 'lucide-react';
import { ActionError, Field, SecretField, submit, useAction, value } from '../account/controls';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { SwitchRow } from '../components/ui/switch-row';
import { useSettingsNativeSheet } from './native-sheet';
import '../calendar/calendar.css';
import './settings.css';

type Connection = components['schemas']['SyncConnectionResource'];
type Collection = components['schemas']['SyncCollectionResource'];
type Discovered = components['schemas']['DiscoveredCalendar'];
type Conflict = components['schemas']['SyncConflictResource'];
type ConflictDocument = components['schemas']['SyncConflictDocument'];
type ConflictPolicyName = components['schemas']['SetSyncConflictPolicyRequest']['conflict_policy'];
type Calendar = components['schemas']['CalendarResource'];
type AddressBook = components['schemas']['AddressBook'];
type DiscoveredBook = components['schemas']['DiscoveredAddressBook'];
type Provider = 'icloud' | 'google' | 'fastmail' | 'generic';

const discoverPath = '/api/v1/sync/connections/caldav/discover' as const;
const connectPath = '/api/v1/sync/connections/caldav' as const;
const googleDiscoverPath = '/api/v1/sync/connections/google/discover' as const;
const googleConnectPath = '/api/v1/sync/connections/google' as const;

const providers: { id: Provider; name: string; summary: string; guide: string }[] = [
  {
    id: 'icloud', name: 'iCloud', summary: 'Calendars and contacts · app-specific password',
    guide: 'Sign in at account.apple.com, open Sign-In and Security, and create an app-specific password for Outpost. ' +
      'Use your Apple Account email as the username.',
  },
  {
    id: 'google', name: 'Google', summary: 'Calendars and contacts · sign in with Google',
    guide: 'Sign in with your Google account and choose the calendars and contacts to follow. Calendar edits, ' +
      'invitations and your answers to them go back to Google, and Google emails the guests as usual. Contacts are ' +
      'read only.',
  },
  {
    id: 'fastmail', name: 'Fastmail', summary: 'Calendars and contacts · app password',
    guide: 'In Fastmail, open Settings → Privacy & Security and create an app password with calendar (CalDAV) ' +
      'and contacts (CardDAV) access. ' +
      'Use your Fastmail email address as the username.',
  },
  {
    id: 'generic', name: 'Other CalDAV server', summary: 'Any CalDAV or CardDAV address',
    guide: 'Enter the CalDAV or CardDAV address your provider documents, such as https://cloud.example.com/remote.php/dav/. ' +
      'Outpost finds your calendars and address books from there.',
  },
];

export function providerName(provider?: string) {
  if (provider === 'microsoft365') return 'Microsoft 365';
  return providers.find(({ id }) => id === provider)?.name ?? 'CalDAV';
}

/** Account kinds listed under Calendar accounts rather than subscriptions. */
export const accountKinds = ['caldav', 'google'];

export type OAuthReturn = { grant: string; provider: Provider | ''; reauthorized: string; error: string };

/** Reads and clears the OAuth callback result from the address bar once. */
export function useOAuthReturn(): OAuthReturn {
  const [params] = useState(() => {
    const search = new URLSearchParams(window.location.search);
    const result = {
      grant: search.get('oauth_grant') ?? '', provider: (search.get('provider') ?? '') as Provider | '',
      reauthorized: search.get('reauthorized') ?? '', error: search.get('oauth_error') ?? '',
    };
    if (result.grant || result.reauthorized || result.error) {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
    return result;
  });
  return params;
}

const oauthMessages: Record<string, string> = {
  denied: 'The provider sign-in was cancelled.',
  expired: 'The provider sign-in expired. Try again.',
  exchange: 'The provider did not accept the sign-in. Ask an Admin to check the OAuth application.',
  account: 'You signed in with a different Google account. Reauthorize with the account this connection follows, or connect the other account separately.',
};

/** What the page says after a provider sign-in that did not end in the Add account dialog. */
export function oauthReturnNotice(returned: OAuthReturn) {
  if (returned.error) return oauthMessages[returned.error] ?? 'The provider sign-in failed. Try again.';
  return returned.reauthorized ? 'Signed in again. Sync resumed.' : '';
}

function useOAuthChoices() {
  return useQuery({
    queryKey: ['sync-oauth-choices'],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/sync/oauth-applications', { signal })).items ?? [],
  });
}

async function startOAuth(applicationID: string, connectionID?: string) {
  const result = requireData(await apiClient.POST('/api/v1/sync/oauth/authorizations', {
    body: { application_id: applicationID, connection_id: connectionID },
  }));
  window.location.assign(result.authorization_url);
}

/**
 * The Add account dialog's body: choose a provider and sign in, then choose
 * the calendars and address books to follow.
 */
export function ConnectAccountForm({ userID, grant, grantProvider, connected }: {
  userID: string; grant: string; grantProvider: Provider | ''; connected: (name: string) => void;
}) {
  const client = useQueryClient();
  const choices = useOAuthChoices();
  // Nothing is picked until a provider tile is chosen, except on the way back from a sign-in.
  const [picked, setPicked] = useState<Provider | undefined>(grantProvider || undefined);
  const provider = picked ?? 'icloud';
  const [chosenMethod, setMethod] = useState<string>(grant ? 'oauth' : 'password');
  const [found, setFound] = useState<{
    calendars: Discovered[]; books: DiscoveredBook[]; account: Record<string, string>; google: boolean;
    contactsAccess?: ContactsAccess; contactsDetail?: string;
  }>();
  const action = useAction();
  const retryKey = useRef<string | undefined>(undefined);
  const guideID = useId();
  const pickedHeading = useRef<HTMLHeadingElement>(null);
  const guide = providers.find(({ id }) => id === provider)!;
  const oauthChoices = (choices.data ?? []).filter((choice) => choice.provider === provider);
  // Google only offers sign-in, so it starts on the first Google sign-in.
  const google = provider === 'google';
  const method = google && chosenMethod === 'password' ? (oauthChoices[0]?.id ?? '') : chosenMethod;

  // Returning from a provider sign-in lists the calendars right away.
  const discoveredGrant = useRef(false);
  useEffect(() => {
    if (!grant || !grantProvider || discoveredGrant.current) return;
    discoveredGrant.current = true;
    void action.run(() => grantProvider === 'google' ? discover({ oauth_grant_id: grant }, true) :
      discover({ provider: grantProvider, oauth_grant_id: grant }, false));
  });

  async function discover(account: Record<string, string>, google: boolean) {
    const result = requireData(await apiClient.POST(google ? googleDiscoverPath : discoverPath, { body: account as never }));
    setFound({
      calendars: result.calendars ?? [], books: result.address_books ?? [], account, google,
      contactsAccess: result.contacts_access, contactsDetail: result.contacts_detail,
    });
    retryKey.current = undefined;
  }
  // Move focus to the calendar list once discovery shows it.
  useEffect(() => { if (found) pickedHeading.current?.focus(); }, [found]);

  if (!picked) return <div className="mail-add-providers" data-testid="sync-provider-picker">
    <p className="muted">Choose where your calendars and contacts live. Changes you make in Outpost go back to the
      provider unless you make them read only.</p>
    <ul className="mail-provider-tiles" aria-label="Calendar and contacts providers">
      {providers.map((choice) => <li key={choice.id}>
        <button type="button" className="mail-provider-tile" onClick={() => { setPicked(choice.id); setMethod('password'); }}>
          <span className="mail-provider-option-title">{choice.name}</span>
          <span className="mail-provider-option-meta">{choice.summary}</span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </li>)}
    </ul>
  </div>;

  // The sign-in form stays mounted behind the picker, so Back keeps what was typed.
  return <>
    <form className="account-form sync-connect-form" method="post" action={discoverPath} aria-label="Connect an account"
      hidden={!!found}
      onSubmit={submit((data) => {
        void action.run(async () => {
          if (method !== 'password') {
            await startOAuth(method);
            return;
          }
          await discover({
            provider, username: value(data, 'username').trim(), password: value(data, 'password'),
            ...(provider === 'generic' ? { server_url: value(data, 'server_url').trim() } : {}),
          }, false);
        });
      })}>
      <div className="sync-provider-picked">
        <h3>{guide.name}</h3>
        <button type="button" className="text-button" disabled={action.pending}
          onClick={() => { setPicked(undefined); action.clearError(); }}>Change provider</button>
      </div>
      <p id={guideID} className="muted">{guide.guide}</p>
      {google && choices.isSuccess && oauthChoices.length === 0 &&
        <p role="status">Google sign-in is not set up yet. Ask an admin to set it up under Admin → Connected accounts.</p>}
      {oauthChoices.length > 0 && <fieldset disabled={action.pending}>
        <legend>Sign-in method</legend>
        {!google && <label><input type="radio" name="method" value="password" checked={method === 'password'}
          onChange={() => setMethod('password')} /> App password</label>}
        {oauthChoices.map((choice) => <label key={choice.id}>
          <input type="radio" name="method" value={choice.id} checked={method === choice.id}
            onChange={() => setMethod(choice.id)} /> Sign in with {choice.name}
        </label>)}
      </fieldset>}
      {method === 'password' && <fieldset className="account-form" disabled={action.pending}>
        <legend className="sr-only">Account details</legend>
        {provider === 'generic' && <Field label="Server URL" name="server_url" type="url" required maxLength={4096}
          autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />}
        <Field label="Username" name="username" required maxLength={320} autoComplete="off"
          autoCapitalize="none" autoCorrect="off" spellCheck={false} />
        <SecretField label="App password" name="password" required maxLength={1024} autoComplete="off" />
      </fieldset>}
      <button className="primary-button" type="submit" disabled={action.pending || !method}>
        {method === 'password' ? 'Find calendars and address books' : 'Continue to sign-in'}
      </button>
      {action.pending && <p role="status">Contacting the provider…</p>}
      {!found && <ActionError error={action.error} />}
    </form>
    {found && <form className="account-form" method="post" action={found.google ? googleConnectPath : connectPath}
      aria-labelledby="pick-title" onSubmit={submit((data) => void action.run(async () => {
        const chosen = data.getAll('calendar');
        const books = data.getAll('address_book');
        requireData(await apiClient.POST(found.google ? googleConnectPath : connectPath, {
          body: {
            ...found.account, calendars: found.calendars.filter(({ href }) => chosen.includes(href)),
            address_books: found.books.filter(({ href }) => books.includes(href)),
          } as never,
          params: { header: { 'Idempotency-Key': retryKey.current ??= newIdempotencyKey() } },
        }));
        await refreshSynced(client, userID);
        connected(found.account.username || providerName(found.google ? 'google' : provider));
      }))}>
      <h4 id="pick-title" ref={pickedHeading} tabIndex={-1}>
        Found {plural(found.calendars.length, 'calendar')}{found.books.length > 0 && ' and ' + plural(found.books.length, 'address book')}
      </h4>
      <fieldset disabled={action.pending}>
        <legend>Calendars to follow</legend>
        {found.calendars.map((calendar) => <label key={calendar.href}>
          <input type="checkbox" name="calendar" value={calendar.href} defaultChecked /> {calendar.name}
          {!calendar.writable && <small> · read only on the provider</small>}
        </label>)}
        {found.calendars.length === 0 && <p>No event calendars were found. You can still connect and follow calendars later.</p>}
      </fieldset>
      {found.books.length > 0 && <fieldset disabled={action.pending}>
        <legend>Address Books to follow</legend>
        {found.books.map((book) => <label key={book.href}>
          <input type="checkbox" name="address_book" value={book.href} defaultChecked /> {book.name}
        </label>)}
      </fieldset>}
      {found.google && found.contactsAccess && found.contactsAccess !== 'available' &&
        <p role="status">{discoveredContactsHint(found.contactsAccess, found.contactsDetail)}</p>}
      <p>Collections you leave unchecked stay available here.</p>
      <ActionError error={action.error} />
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" disabled={action.pending} onClick={() => setFound(undefined)}>Back</button>
        <button className="primary-button" type="submit" disabled={action.pending}>Connect account</button>
      </div>
    </form>}
  </>;
}

type ContactsAccess = 'available' | 'sign_in_again' | 'admin_required' | 'unavailable';

/** Why a Google sign-in did not offer its contacts, and how to add them. */
function discoveredContactsHint(access: ContactsAccess, detail?: string) {
  switch (access) {
    case 'sign_in_again': return 'Google did not let Outpost see your contacts. To add them, go Back, sign in again and ' +
      'allow Outpost to see your contacts. You can also connect now and add contacts later with Reauthorize.';
    case 'admin_required': return 'Outpost\'s Google sign-in does not ask for contacts yet, so only Calendars are listed. ' +
      'Ask an Admin to add the Contacts scope. After you connect, use Reauthorize on this account to add your contacts.';
    default: return `Google Contacts could not be reached, so only Calendars are listed. ${detail ?? ''}`.trim();
  }
}

/** How to add the contacts of a connected Google account, when they are missing. */
function connectionContactsHint(access: Connection['contacts_access']) {
  switch (access) {
    case 'sign_in_again': return 'Google is not letting Outpost see this account\'s contacts. Choose Reauthorize, sign in, ' +
      'and allow Outpost to see your contacts.';
    case 'admin_required': return 'To follow this account\'s contacts too, an Admin must first add the Contacts scope to the ' +
      'Google sign-in option under Provider sign-in (OAuth). Then choose Reauthorize.';
    default: return '';
  }
}

function plural(n: number, noun: string, many = noun + 's') {
  return `${n} ${n === 1 ? noun : many}`;
}

/** Synced Calendars and Address Books both live under these query roots. */
export async function refreshSynced(client: ReturnType<typeof useQueryClient>, userID: string) {
  await Promise.all([
    client.invalidateQueries({ queryKey: ['calendar', userID] }),
    client.invalidateQueries({ queryKey: ['contacts', userID] }),
  ]);
}

export function collectionStatus(collection: Collection) {
  const items = collection.pillar === 'contacts' ? 'contacts' : 'events';
  if (collection.state === 'empty_guard') return `Reported empty · ${items} kept`;
  if (collection.state === 'error') return 'Needs attention';
  if (!collection.available) return 'No longer on the provider · cached copy kept';
  if (collection.followed) return 'Following';
  return 'Available';
}

/** Local changes still on their way to the provider. */
function pendingSummary(connection: Connection) {
  const pending = connection.pending_changes ?? 0;
  const failed = connection.failed_changes ?? 0;
  return pending > 0 ? plural(pending, 'change', 'changes') + ' waiting to send' + (failed > 0 ? ` (${failed} retrying)` : '') : '';
}

/** Whether the account has unsent local changes or conflicts to show. */
export function hasSyncChanges(connection: Connection) {
  return (connection.pending_changes ?? 0) > 0 || (connection.conflicts ?? 0) > 0;
}

/**
 * The live change count of an account. The conflict count is a button that
 * opens the conflict drawer.
 */
export function SyncChanges({ connection, userID }: { connection: Connection; userID: string }) {
  const [open, setOpen] = useState(false);
  const pending = pendingSummary(connection);
  const conflicts = connection.conflicts ?? 0;
  return <>
    {pending}
    {pending && conflicts > 0 && ' · '}
    {conflicts > 0 && <button type="button" className="text-button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {plural(conflicts, 'conflict')} to review
    </button>}
    {/* A dialog may not sit inside the paragraph that holds this count. */}
    {open && createPortal(<ConflictDrawer {...{ connection, userID }} close={() => setOpen(false)} />, document.body)}
  </>;
}

function collectionAccess(connection: Connection, collection: Collection) {
  if (!collection.remote_writable) return 'Read only on the provider';
  if (connection.needs_write_access) return 'Read only until you reauthorize';
  if (connection.read_only) return 'Read only for this account';
  return collection.read_only ? 'Read only' : 'Two-way sync';
}

const readOnlyCopy = 'Outpost stops sending changes. Changes already saved are still sent.';
const davExposureCopy = 'Turn on "Show on other devices" to use a calendar or address book in apps such as Apple Calendar, ' +
  'Apple Contacts and DAVx⁵. Read-only ones stay read only there.';

function webhookCopy(connection: Connection) {
  switch (connection.webhooks) {
    case 'active': return 'Instant updates are on: Google tells Outpost when these Calendars change.';
    case 'pending': return 'Instant updates start with the next sync.';
    default: return ['Instant updates are not working, so Outpost checks on its regular schedule.', connection.webhooks_detail]
      .filter(Boolean).join(' ');
  }
}

/** A Google account signed in with read-only access has no switches until it is reauthorized. */
function isTwoWay(connection: Connection) {
  return connection.kind === 'caldav' || (connection.kind === 'google' && !connection.needs_write_access);
}

/**
 * Whether Reauthorize sits on the page as a button: when sign-in failed, or
 * when the page asks for it (read-only Google access, contacts not allowed).
 * Otherwise it waits in the account's More menu.
 */
export function reauthorizeShown(connection: Connection) {
  return connection.state === 'reauthorization_required' || !!connection.needs_write_access ||
    !!connectionContactsHint(connection.contacts_access);
}

/**
 * What sits under an account's sync status: unsent changes and conflicts,
 * why something is missing, and Reauthorize.
 */
export function AccountStatusNotes({ connection, userID, reauthorizing, setReauthorizing }: {
  connection: Connection; userID: string; reauthorizing: boolean; setReauthorizing: (on: boolean) => void;
}) {
  const contactsHint = connectionContactsHint(connection.contacts_access);
  return <>
    {hasSyncChanges(connection) && <p role="status" className="sync-connection-changes"><SyncChanges {...{ connection, userID }} /></p>}
    {contactsHint && <p className="sync-connection-note">{contactsHint}</p>}
    {connection.kind === 'google' && connection.webhooks && connection.webhooks !== 'off' &&
      <p className="sync-connection-note">{webhookCopy(connection)}</p>}
    {connection.needs_write_access && <p className="sync-connection-note" id={connection.id + '-write-access'}>
      {connection.name} was signed in with read-only access, so Outpost can only read it. To edit its events and answer
      invitations, reauthorize and allow Outpost to see, edit, share and delete your Google calendars.
    </p>}
    {reauthorizing ? <ReauthorizeForm {...{ connection, userID }} done={() => setReauthorizing(false)} /> :
      reauthorizeShown(connection) && <div className="sync-connection-actions">
        <button type="button" className="secondary-button" onClick={() => setReauthorizing(true)}
          aria-describedby={connection.needs_write_access ? connection.id + '-write-access' : undefined}>Reauthorize</button>
      </div>}
  </>;
}

/** The followed and available calendars and address books of one account, one row each. */
export function AccountCollections({ connection, userID }: { connection: Connection; userID: string }) {
  const [unfollow, setUnfollow] = useState<Collection>();
  const [creating, setCreating] = useState(false);
  const client = useQueryClient();
  const action = useAction();
  const refresh = () => refreshSynced(client, userID);
  const collections = connection.collections ?? [];
  // Shows the requested value until the refreshed account arrives.
  const [requested, setRequested] = useState<{ key: string; on: boolean }>();
  const switchedOn = (key: string, on: boolean) => requested?.key === key ? requested.on : on;
  const flip = (key: string, on: boolean, send: () => Promise<Parameters<typeof checkResponse>[0]>) => {
    setRequested({ key, on });
    void action.run(async () => {
      try {
        checkResponse(await send());
        await refresh();
      } finally {
        setRequested(undefined);
      }
    });
  };
  const setReadOnly = (path: '/api/v1/sync/connections/{id}/read-only' | '/api/v1/sync/collections/{id}/read-only', id: string, readOnly: boolean) =>
    flip(id, readOnly, () => apiClient.POST(path, { params: { path: { id } }, body: { read_only: readOnly } }));
  const setDAVExposed = (id: string, exposed: boolean) =>
    flip(id + ':dav', exposed, () => apiClient.POST('/api/v1/sync/collections/{id}/dav-exposure', {
      params: { path: { id } }, body: { dav_exposed: exposed },
    }));
  const run = (path: '/api/v1/sync/collections/{id}/follow' | '/api/v1/sync/collections/{id}/allow-empty', id: string) =>
    void action.run(async () => {
      requireData(await apiClient.POST(path, { params: { path: { id } } }));
      await refresh();
    });
  const lists = [
    { label: 'Calendars in ', heading: 'Calendars', items: collections.filter(({ pillar }) => pillar !== 'contacts') },
    { label: 'Address Books in ', heading: 'Address books', items: collections.filter(({ pillar }) => pillar === 'contacts') },
  ].filter(({ items }) => items.length > 0);
  const twoWay = isTwoWay(connection);
  const contactsHint = connectionContactsHint(connection.contacts_access);
  const canCreate = connection.kind === 'google' && twoWay && !connection.read_only;
  return <section className="settings-group sync-collections" aria-labelledby={connection.id + '-collections'}>
    <div className="settings-group-header">
      <h3 id={connection.id + '-collections'}>Calendars and address books</h3>
      {canCreate && !creating && <button type="button" className="secondary-button" onClick={() => setCreating(true)}>
        <Plus size={15} aria-hidden="true" />New calendar
      </button>}
    </div>
    {collections.some(({ followed }) => followed) && <p className="muted sync-collections-hint">{davExposureCopy}</p>}
    {canCreate && creating && <NewGoogleCalendar {...{ connection, userID }} done={() => setCreating(false)} />}
    {twoWay && collections.length > 0 && <div className="sync-collections-account">
      <SwitchRow label="Make the whole account read only" description={readOnlyCopy}
        checked={switchedOn(connection.id, !!connection.read_only)} busy={action.pending}
        onChange={(on) => setReadOnly('/api/v1/sync/connections/{id}/read-only', connection.id, on)} />
    </div>}
    {collections.length === 0 && <p className="muted">Nothing to follow yet. The next sync lists what the provider offers.</p>}
    {lists.map(({ label, heading, items }) => <Fragment key={label}>
      {lists.length > 1 && <h4 className="sync-subheading">{heading}</h4>}
      <ul className="sync-collection-rows" aria-label={label + connection.name}>
        {items.map((collection) => {
          const canStop = collection.followed || !collection.available;
          const canFollow = !collection.followed && collection.available && (collection.pillar !== 'contacts' || !contactsHint);
          const kept = collection.pillar === 'contacts' ? 'contacts' : 'events';
          // The Read only switch already says whether changes go back.
          const hasReadOnlySwitch = twoWay && collection.followed && collection.remote_writable;
          return <li key={collection.id} className="sync-collection-row" data-followed={collection.followed || undefined}>
            <div className="sync-collection-text">
              <strong>{collection.name}</strong>
              <span className="sync-collection-status" data-tone={collection.state === 'error' ? 'error' : undefined}>
                {collectionStatus(collection)}{collection.followed && !(hasReadOnlySwitch && !connection.read_only) &&
                  <> · {collectionAccess(connection, collection)}</>}
              </span>
              {collection.detail && <span className="sync-collection-detail">{collection.detail}</span>}
            </div>
            <div className="sync-collection-controls">
              {hasReadOnlySwitch && <SwitchRow
                label={<><span aria-hidden="true">Read only</span><span className="sr-only">Read only: {collection.name}</span></>}
                checked={switchedOn(collection.id, collection.read_only)} busy={action.pending} disabled={!!connection.read_only}
                onChange={(on) => setReadOnly('/api/v1/sync/collections/{id}/read-only', collection.id, on)} />}
              {collection.followed && <SwitchRow
                label={<><span aria-hidden="true">Show on other devices</span><span className="sr-only">Show {collection.name} on other devices</span></>}
                checked={switchedOn(collection.id + ':dav', collection.dav_exposed)} busy={action.pending}
                onChange={(on) => setDAVExposed(collection.id, on)} />}
              {canFollow && <button type="button" className="secondary-button" disabled={action.pending}
                aria-label={'Follow ' + collection.name} onClick={() => run('/api/v1/sync/collections/{id}/follow', collection.id)}>Follow</button>}
              {collection.state === 'empty_guard' && <button type="button" className="secondary-button" disabled={action.pending}
                onClick={() => run('/api/v1/sync/collections/{id}/allow-empty', collection.id)}>
                Confirm empty and remove local {kept}
              </button>}
              {canStop && <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton icon={Ellipsis}
                label="More" aria-label={'More for ' + collection.name} className="sync-collection-menu" />} />}>
                <MenuItem className="menu-item" onClick={() => setUnfollow(collection)}>
                  {collection.available ? 'Stop following' : 'Remove'}
                </MenuItem>
              </Menu>}
            </div>
          </li>;
        })}
      </ul>
    </Fragment>)}
    <ActionError error={action.error} />
    {unfollow && <UnfollowDialog collection={unfollow} userID={userID} close={() => setUnfollow(undefined)} />}
  </section>;
}

/** Creates a Calendar on Google. Google assigns its ID, so this waits for Google. */
function NewGoogleCalendar({ connection, userID, done }: { connection: Connection; userID: string; done: () => void }) {
  const client = useQueryClient();
  const action = useAction();
  const titleID = useId();
  return <form className="account-form" method="post" aria-labelledby={titleID}
    action={`/api/v1/sync/connections/${connection.id}/calendars`}
    onSubmit={submit((data, form) => void action.run(async () => {
      requireData(await apiClient.POST('/api/v1/sync/connections/{id}/calendars', {
        params: { path: { id: connection.id } }, body: { name: value(data, 'name').trim() },
      }));
      form.reset();
      await refreshSynced(client, userID);
      done();
    }))}>
    <h4 id={titleID}>New Calendar in {connection.name}</h4>
    <fieldset className="account-form" disabled={action.pending}>
      <legend className="sr-only">Calendar details</legend>
      <Field label="Calendar name" name="name" required maxLength={128} autoComplete="off" />
    </fieldset>
    <ActionError error={action.error} />
    <div className="calendar-event-actions">
      <button className="secondary-button" type="button" disabled={action.pending} onClick={done}>Cancel</button>
      <button className="primary-button" type="submit" disabled={action.pending}>Create on Google</button>
    </div>
  </form>;
}

const policyChoices: { id: ConflictPolicyName; label: string; hint: string }[] = [
  { id: 'review', label: 'Ask me to review it', hint: 'The provider\'s version shows, and your edit waits in the conflict list.' },
  { id: 'remote_wins', label: 'Keep the provider\'s version', hint: 'Your edit is dropped without asking.' },
  {
    id: 'local_wins', label: 'Send my edit again',
    hint: 'Outpost sends your edit over the provider\'s version. If the provider keeps changing it, or the Calendar or Address Book is read only, you review it instead.',
  },
];

/**
 * What Outpost does when a local edit and a provider change collide: one
 * collapsed row that names the current choice and opens the three options.
 */
export function ConflictPolicy({ connection, userID }: { connection: Connection; userID: string }) {
  const client = useQueryClient();
  const action = useAction();
  const [requested, setRequested] = useState<ConflictPolicyName>();
  const current = requested ?? connection.conflict_policy ?? 'review';
  if (!isTwoWay(connection)) return null;
  const choose = (policy: ConflictPolicyName) => {
    setRequested(policy);
    void action.run(async () => {
      try {
        checkResponse(await apiClient.POST('/api/v1/sync/connections/{id}/conflict-policy', {
          params: { path: { id: connection.id } }, body: { conflict_policy: policy },
        }));
        await refreshSynced(client, userID);
      } finally {
        setRequested(undefined);
      }
    });
  };
  const label = policyChoices.find(({ id }) => id === current)?.label;
  return <details className="settings-group sync-conflict-row" data-testid="sync-conflict-policy">
    <summary>
      <span className="sync-conflict-row-title">When edits conflict</span>
      <span className="sync-conflict-row-value">{label}</span>
      <ChevronRight size={16} aria-hidden="true" className="sync-conflict-row-chevron" />
    </summary>
    <fieldset className="sync-conflict-policy" disabled={action.pending}>
      <legend className="sr-only">When your edit and a provider change collide in {connection.name}</legend>
      {policyChoices.map((choice) => <label key={choice.id} className="sync-conflict-choice">
        <input type="radio" name={connection.id + '-conflict-policy'} value={choice.id} checked={current === choice.id}
          aria-describedby={connection.id + '-policy-' + choice.id} onChange={() => choose(choice.id)} />
        <span>{choice.label}<small id={connection.id + '-policy-' + choice.id}>{choice.hint}</small></span>
      </label>)}
      <p className="muted">Changing this leaves conflicts already listed as they are. Edits the provider refuses outright are always listed.</p>
      <ActionError error={action.error} />
    </fieldset>
  </details>;
}

const conflictReasons: Record<Conflict['reason'], string> = {
  changed_remotely: 'Changed on the provider first',
  deleted_remotely: 'Deleted on the provider first',
  rejected: 'The provider refused the change',
};

const conflictFallbacks: Record<Conflict['kind'], string> = {
  event: 'Untitled event',
  contact: 'Unnamed Contact',
  group: 'Unnamed Contact Group',
};

const conflictNouns: Record<Conflict['kind'], string> = {
  event: 'event',
  contact: 'Contact',
  group: 'Contact Group',
};

const untitled = (conflict: Conflict) => conflict.summary || conflictFallbacks[conflict.kind];

/**
 * Local changes the provider did not take, in one drawer. The provider's copy
 * is already live; each edit waits here until the User picks a side.
 */
function ConflictDrawer({ connection, userID, close }: { connection: Connection; userID: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const confirmID = useId();
  const client = useQueryClient();
  const bulk = useAction();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');
  const conflicts = useQuery({
    // Under the Calendar key, so a sync or a resolution refreshes the list.
    queryKey: ['calendar', userID, 'sync-conflicts', connection.id, connection.conflicts],
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: Conflict[] = [];
      do {
        const page = requireData(await apiClient.GET('/api/v1/sync/connections/{id}/conflicts', {
          signal, params: { path: { id: connection.id }, query: { after } },
        }));
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
  });
  const sheet = useSettingsNativeSheet({
    open: true,
    dialogRef: dialog,
    busy: bulk.pending,
    onDismiss: () => {
      if (!bulk.pending) dialog.current?.close();
    },
  });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  const items = conflicts.data ?? [];
  const last = items.at(-1);
  return <dialog ref={sheet.ref} className={sheet.sheetClass ? `calendar-event-dialog sync-conflict-drawer sync-sheet-dialog ${sheet.sheetClass}` : 'calendar-event-dialog sync-conflict-drawer'} aria-labelledby={titleID}
    onPointerDown={sheet.onPointerDown} onPointerUp={sheet.onPointerUp}
    onCancel={(event) => { if (bulk.pending) event.preventDefault(); }} onClose={close}>
    {sheet.isPhone && <div className={sheet.handleClass} aria-hidden="true" />}
    <h2 id={titleID}>Conflicts in {connection.name}</h2>
    <p>The provider's version is showing in Outpost. Your edit is saved here until you choose what to keep.</p>
    <p role="status">{notice}</p>
    {conflicts.isPending && <p role="status">Loading conflicts…</p>}
    {conflicts.isError && <p role="alert">Could not load conflicts.</p>}
    {conflicts.isSuccess && items.length === 0 && <p>Nothing left to review.</p>}
    {items.length > 0 && <div className="sync-conflict-list">
      {items.map((conflict) => <ConflictItem key={conflict.id} {...{ conflict, userID }} resolved={setNotice} />)}
    </div>}
    {confirming && last && <div className="sync-conflict-confirm" role="group" aria-labelledby={confirmID}>
      <p id={confirmID}>Discard your {plural(items.length, 'edit')} and keep the provider's version of each?
        Conflicts that arrive after this list loaded stay.</p>
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" disabled={bulk.pending} onClick={() => setConfirming(false)}>Cancel</button>
        <button className="primary-button" type="button" disabled={bulk.pending} onClick={() => void bulk.run(async () => {
          const result = requireData(await apiClient.POST('/api/v1/sync/connections/{id}/conflicts/keep-remote', {
            params: { path: { id: connection.id } }, body: { through_id: last.id },
          }));
          setConfirming(false);
          const noun = items.every(({ kind }) => kind === 'event') ? 'event' : 'item';
          setNotice(`Kept the provider's version of ${plural(result.resolved, noun)}.`);
          await refreshSynced(client, userID);
        })}>Keep remote for all {items.length}</button>
      </div>
    </div>}
    <ActionError error={bulk.error} />
    <div className="calendar-event-actions">
      <button className="secondary-button" type="button" autoFocus disabled={bulk.pending} onClick={() => dialog.current?.close()}>Close</button>
      {items.length > 1 && !confirming && <button className="secondary-button" type="button" onClick={() => setConfirming(true)}>
        Keep remote for all
      </button>}
    </div>
  </dialog>;
}

function ConflictItem({ conflict, userID, resolved }: { conflict: Conflict; userID: string; resolved: (notice: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  return <details className="sync-conflict" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary><strong>{untitled(conflict)}</strong> · {conflictReasons[conflict.reason]}</summary>
    {expanded && <ConflictDetail {...{ conflict, userID, resolved }} />}
  </details>;
}

/** Writable Calendars that can hold a duplicated edit. */
function useWritableCalendars(userID: string) {
  return useQuery({
    // The agenda reads the same list under this key.
    queryKey: ['calendar', userID, 'calendars'],
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: Calendar[] = [];
      do {
        const page = requireData(await apiClient.GET('/api/v1/calendars', { signal, params: { query: { after } } }));
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items.sort((a, b) => a.order - b.order);
    },
    select: (calendars) => calendars.filter((calendar) => !calendar.read_only),
  });
}

/** Writable Address Books that can hold a duplicated Contact. */
function useWritableAddressBooks(userID: string, enabled: boolean) {
  return useQuery({
    queryKey: ['contacts', userID, 'address-books', 'writable'],
    enabled,
    queryFn: async ({ signal }) => {
      let cursor: string | undefined;
      const items: AddressBook[] = [];
      do {
        const page = requireData(await apiClient.GET('/api/v1/address-books', { signal, params: { query: { cursor } } }));
        items.push(...(page.items ?? []));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return items.filter((book) => book.writable);
    },
  });
}

function ConflictDetail({ conflict, userID, resolved }: { conflict: Conflict; userID: string; resolved: (notice: string) => void }) {
  const client = useQueryClient();
  const action = useAction();
  const targetID = useId();
  const params = { path: { id: conflict.id } };
  const versions = useQuery({
    queryKey: ['calendar', userID, 'sync-conflict', conflict.id],
    staleTime: 0,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/sync/conflicts/{id}', { params, signal })),
  });
  const event = conflict.kind === 'event';
  const noun = conflictNouns[conflict.kind];
  const calendars = useWritableCalendars(userID);
  const books = useWritableAddressBooks(userID, conflict.kind === 'contact');
  const [chosen, setChosen] = useState<string>();
  // One retry key per copy request, so a resent click never makes two copies.
  const [copyKey, setCopyKey] = useState(newIdempotencyKey);
  const doc = versions.data;
  const writable: { id: string; name: string }[] = (event ? calendars.data : books.data) ?? [];
  const home = event ? doc?.calendar_id : doc?.address_book_id;
  const target = chosen ?? (writable.find(({ id }) => id === home) ?? writable[0])?.id;
  const deleted = conflict.local_op === 'delete';
  // A Contact Group cannot be copied: a second group with the same name collides.
  const copyable = !deleted && conflict.kind !== 'group';
  const finish = async (notice: string) => {
    resolved(notice);
    await refreshSynced(client, userID);
  };
  return <div className="sync-conflict-detail">
    {conflict.detail && <p>{conflict.detail}</p>}
    {versions.isPending && <p role="status">Loading both versions…</p>}
    {versions.isError && <p role="alert">Could not load the versions.</p>}
    {doc && <>
      <ChangedFields conflict={doc} />
      <details>
        <summary>{event ? 'Raw iCalendar' : 'Raw vCard'}</summary>
        <h3>Provider version (showing in Outpost)</h3>
        {doc.remote_icalendar
          ? <pre className="sync-conflict-raw" tabIndex={0} aria-label="Provider version">{doc.remote_icalendar}</pre>
          : <p>The provider deleted this {noun}.</p>}
        <h3>{deleted ? 'Your version (you deleted it)' : 'Your version (not sent)'}</h3>
        <pre className="sync-conflict-raw" tabIndex={0} aria-label="Your version">{doc.local_icalendar}</pre>
      </details>
      {!doc.writable && <p>Outpost may not change this provider {event ? 'Calendar' : 'Address Book'}, so it cannot overwrite
        the provider's version. Allow changes to the {event ? 'Calendar' : 'Address Book'}
        {copyable ? <>, or keep your edit as a separate {noun}.</> : '.'}</p>}
      {copyable && writable.length > 0 && <label className="sync-conflict-target" htmlFor={targetID}>
        {event ? 'Calendar' : 'Address Book'} for the copy
        <select id={targetID} value={target} disabled={action.pending} onChange={(event) => {
          setChosen(event.currentTarget.value);
          setCopyKey(newIdempotencyKey());
        }}>
          {writable.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select>
      </label>}
      <ActionError error={action.error} />
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" disabled={action.pending} onClick={() => void action.run(async () => {
          checkResponse(await apiClient.POST('/api/v1/sync/conflicts/{id}/keep-remote', { params }));
          await finish(`Kept the provider's version of ${untitled(conflict)}.`);
        })}>Keep remote</button>
        <button className="secondary-button" type="button" disabled={action.pending || !doc.writable} onClick={() => void action.run(async () => {
          try {
            checkResponse(await apiClient.POST('/api/v1/sync/conflicts/{id}/overwrite', {
              params: { ...params, header: { 'If-Match': doc.etag } },
            }));
          } catch (error) {
            // A newer provider copy arrived: show it before trying again.
            if (error instanceof APIError && error.status === 412) await versions.refetch();
            throw error;
          }
          await finish(deleted ? `Deleting ${untitled(conflict)} on the provider.` : `Sending your edit of ${untitled(conflict)} to the provider.`);
        })}>Overwrite remote with my edit</button>
        {copyable && <button className="secondary-button" type="button" disabled={action.pending || !target}
          onClick={() => void action.run(async () => {
            const request = { params: { ...params, header: { 'Idempotency-Key': copyKey } }, body: { target_id: target } };
            if (event) requireData(await apiClient.POST('/api/v1/sync/conflicts/{id}/duplicate', request));
            else requireData(await apiClient.POST('/api/v1/sync/conflicts/{id}/duplicate-contact', request));
            await finish(`Saved your edit of ${untitled(conflict)} as a separate ${noun}.`);
          })}>Duplicate as a separate item</button>}
      </div>
    </>}
  </div>;
}

/** The event, Contact or Contact Group fields that differ, side by side. */
function ChangedFields({ conflict }: { conflict: ConflictDocument }) {
  const captionID = useId();
  const changes = conflict.changes ?? [];
  if (changes.length === 0) {
    return <p>{conflict.kind === 'event' ? 'No event fields differ. Compare the raw iCalendar below.'
      : 'No Contact fields differ. Compare the raw vCard below.'}</p>;
  }
  return <div className="sync-conflict-table" role="region" tabIndex={0} aria-labelledby={captionID}>
    <table>
      <caption id={captionID}>What changed</caption>
      <thead>
        <tr><th scope="col">Field</th><th scope="col">Provider (showing)</th><th scope="col">Yours (not sent)</th></tr>
      </thead>
      <tbody>
        {changes.map((change) => <tr key={change.field}>
          <th scope="row">{change.label}</th>
          <td>{change.remote || <span className="sync-conflict-empty">{conflict.remote_icalendar ? 'Not set' : 'Deleted'}</span>}</td>
          <td>{change.local || <span className="sync-conflict-empty">{conflict.local_op === 'delete' ? 'Deleted' : 'Not set'}</span>}</td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}

function ReauthorizeForm({ connection, userID, done }: { connection: Connection; userID: string; done: () => void }) {
  const client = useQueryClient();
  const choices = useOAuthChoices();
  const action = useAction();
  const titleID = useId();
  const oauth = connection.auth_kind === 'oauth';
  const choice = (choices.data ?? []).find(({ provider }) => provider === connection.provider);
  return <form className="account-form" method="post" aria-labelledby={titleID}
    action={`/api/v1/sync/connections/${connection.id}/reauthorize`}
    onSubmit={submit((data, form) => void action.run(async () => {
      if (oauth) {
        if (!choice) throw new Error('Ask an Admin to configure the provider sign-in again.');
        await startOAuth(choice.id, connection.id);
        return;
      }
      requireData(await apiClient.POST('/api/v1/sync/connections/{id}/reauthorize', {
        params: { path: { id: connection.id } },
        body: { username: value(data, 'username').trim(), password: value(data, 'password') },
      }));
      form.reset();
      await refreshSynced(client, userID);
      done();
    }))}>
    <h5 id={titleID}>Reauthorize {connection.name}</h5>
    {!oauth && <fieldset className="account-form" disabled={action.pending}>
      <legend className="sr-only">New credentials</legend>
      <Field label="Username" name="username" required maxLength={320} defaultValue={connection.account_label}
        autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      <SecretField label="New app password" name="password" required maxLength={1024} autoComplete="off" />
    </fieldset>}
    <ActionError error={action.error} />
    <div className="calendar-event-actions">
      <button className="secondary-button" type="button" disabled={action.pending} onClick={done}>Cancel</button>
      <button className="primary-button" type="submit" disabled={action.pending}>{oauth ? 'Sign in again' : 'Save and sync'}</button>
    </div>
  </form>;
}

function UnfollowDialog({ collection, userID, close }: { collection: Collection; userID: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const client = useQueryClient();
  const action = useAction();
  const path = '/api/v1/sync/collections/{id}/unfollow' as const;
  const params = { path: { id: collection.id } };
  const book = collection.pillar === 'contacts';
  const items = book ? 'contacts' : 'events';
  const count = useQuery({
    queryKey: ['sync-unfollow', userID, collection.id],
    staleTime: 0,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(path, { params, signal })),
  });
  const sheet = useSettingsNativeSheet({
    open: true,
    dialogRef: dialog,
    busy: action.pending,
    onDismiss: () => {
      if (!action.pending) dialog.current?.close();
    },
  });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  return <dialog ref={sheet.ref} className={sheet.sheetClass ? `calendar-event-dialog sync-sheet-dialog ${sheet.sheetClass}` : 'calendar-event-dialog'} aria-labelledby={titleID}
    onPointerDown={sheet.onPointerDown} onPointerUp={sheet.onPointerUp}
    onCancel={(event) => { if (action.pending) event.preventDefault(); }} onClose={close}>
    {sheet.isPhone && <div className={sheet.handleClass} aria-hidden="true" />}
    <h2 id={titleID}>{collection.available ? 'Stop following' : 'Remove'} {collection.name}?</h2>
    {count.isPending && <p role="status">Counting {items}…</p>}
    {count.isError && <p role="alert">Could not count affected {items}.</p>}
    <form className="account-form" method="post" aria-labelledby={titleID}
      onSubmit={submit((form) => void action.run(async () => {
        if (!count.data) return;
        try {
          checkResponse(await apiClient.POST(path, { params, body: {
            expected_events: count.data.events, expected_contacts: count.data.contacts,
            keep_copies: value(form, 'copies') === 'keep',
          } }));
        } catch (error) {
          if (error instanceof APIError && error.code === 'disconnect_count_changed') await count.refetch();
          throw error;
        }
        await refreshSynced(client, userID);
        dialog.current?.close();
      }))}>
      {count.data && <fieldset disabled={action.pending || count.isFetching}>
        <legend>{book ? plural(count.data.contacts, 'contact') : plural(count.data.events, 'event')} affected</legend>
        <label><input type="radio" name="copies" value="remove" defaultChecked /> Remove synced copies from Outpost</label>
        <label><input type="radio" name="copies" value="keep" /> Keep as a local {book ? 'Address Book' : 'Calendar'}</label>
      </fieldset>}
      {book && <p>Removing also deletes the Contact Groups imported with this Address Book.</p>}
      <p>The provider keeps its copy either way.</p>
      <ActionError error={action.error} />
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" autoFocus disabled={action.pending} onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="primary-button" type="submit" disabled={action.pending || count.isFetching || !count.data}>
          {collection.available ? 'Stop following' : 'Remove'}
        </button>
      </div>
    </form>
  </dialog>;
}
