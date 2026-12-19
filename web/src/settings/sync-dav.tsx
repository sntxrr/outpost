import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { AlertTriangle, CalendarSync, ChevronDown, ChevronLeft, ChevronRight, Ellipsis, KeyRound, Plus, Rss, Unplug } from 'lucide-react';
import { type RefObject, useEffect, useId, useRef, useState } from 'react';
import { ActionError, Field, submit, useAction, value } from '../account/controls';
import { CopyValue } from '../account/secret';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import {
  clearPendingWebcalSubscription,
  peekPendingWebcalSubscription,
  type PendingWebcalSubscription,
} from '../calendar/webcal';
import { EmptyState } from '../components/ui/empty-state';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { RelativeTime } from '../components/ui/relative-time';
import { Sheet } from '../components/ui/sheet';
import { showToast } from '../components/ui/toast';
import { CreateAppPasswordDialog } from './app-passwords';
import {
  AccountCollections, AccountStatusNotes, accountKinds, ConflictPolicy, ConnectAccountForm, oauthReturnNotice, reauthorizeShown, refreshSynced,
  useOAuthReturn,
} from './sync-accounts';
import { syncConnectionsKey, syncConnectionStatus } from './sync-queries';
import { useSettingsNativeSheet } from './native-sheet';
import '../calendar/calendar.css';
import './settings.css';
import './sync-dav.css';

const connectionsPath = '/api/v1/sync/connections' as const;
const feedPath = '/api/v1/sync/connections/calendar-feed' as const;
const disconnectPath = '/api/v1/sync/connections/{id}/disconnect' as const;

type Connection = components['schemas']['SyncConnectionResource'];

export function useSyncConnections(userID: string) {
  return useQuery({
    queryKey: syncConnectionsKey(userID),
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: Connection[] = [];
      do {
        const result = await apiClient.GET(connectionsPath, { signal, params: { query: { after } } });
        const page = requireData(result);
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
    // Catch job transitions when the event stream is reconnecting.
    refetchInterval: ({ state }) => state.data?.some(isSyncing) ? 2500 : false,
  });
}

function isSyncing(connection: Connection) {
  return connection.job_status === 'queued' || connection.job_status === 'running';
}

export function SyncNowButton({ connection, userID }: { connection: Connection; userID: string }) {
  const client = useQueryClient();
  const action = useAction();
  // After Master Key recovery the feed URL or credentials are gone; the
  // status explains what to do.
  if (!connection.refreshable || connection.state === 'reauthorization_required') return null;
  return <>
    <button type="button" className="secondary-button" disabled={action.pending || isSyncing(connection)}
      aria-label={'Sync now for ' + connection.name} onClick={() => void action.run(async () => {
        requireData(await apiClient.POST('/api/v1/sync/connections/{id}/refresh', {
          params: { path: { id: connection.id } },
        }));
        await client.invalidateQueries({ queryKey: syncConnectionsKey(userID) });
      })}>Sync now</button>
    <ActionError error={action.error} />
  </>;
}

/** The Fix action a card offers when an account or feed stopped syncing. */
function needsFix(connection: Connection) {
  if (isSyncing(connection)) return '';
  if (connection.state === 'reauthorization_required') return 'Sign in again';
  if (connection.state === 'error' || connection.state === 'empty_guard' || connection.job_status === 'failed') return 'Fix';
  return '';
}

/** One line: "Up to date · synced 4 minutes ago", or what went wrong and when it last worked. */
function ConnectionStatus({ connection }: { connection: Connection }) {
  const fix = needsFix(connection);
  const synced = !isSyncing(connection) && connection.last_success_at;
  return <span className="sync-card-status" data-tone={fix ? 'error' : undefined}>
    {fix && (connection.state === 'reauthorization_required'
      ? <KeyRound size={14} aria-hidden="true" /> : <AlertTriangle size={14} aria-hidden="true" />)}
    <span>{syncConnectionStatus(connection)}
      {synced && <> · {fix ? 'last synced' : 'synced'} <RelativeTime value={connection.last_success_at!} midSentence /></>}
    </span>
  </span>;
}

/** The provider part of an account's name ("iCloud", "Google", or the server), without the address. */
function connectionTitle(connection: Connection) {
  const suffix = ' · ' + connection.account_label;
  return connection.account_label && connection.name.endsWith(suffix) ? connection.name.slice(0, -suffix.length) : connection.name;
}

/** The address and whether changes go back: "jane@example.com · Two-way sync". No raw server hosts. */
function connectionSubtitle(connection: Connection) {
  if (!accountKinds.includes(connection.kind)) return 'Subscription · Read only';
  return [connection.account_label, connectionMode(connection)].filter(Boolean).join(' · ');
}

function connectionMode(connection: Connection) {
  if (!accountKinds.includes(connection.kind)) return 'Subscription';
  return connection.kind === 'caldav' && !connection.read_only ? 'Two-way sync' : connection.kind === 'google' &&
    !connection.read_only && !connection.needs_write_access ? 'Two-way sync' : 'Read only';
}

function ConnectionCards({ label, connections }: { label: string; connections: Connection[] }) {
  return <ul className="sync-cards" aria-label={label}>
    {connections.map((connection) => {
      const fix = needsFix(connection);
      const Icon = accountKinds.includes(connection.kind) ? CalendarSync : Rss;
      // The whole card is the link; Fix sits above it, left of the chevron.
      return <li key={connection.id} className="sync-card" data-testid={'sync-card-' + connection.id}>
        <Link to="/settings/calendar-contacts/$connectionId" params={{ connectionId: connection.id }}
          className="sync-card-link" aria-label={connection.name}>
          <span className="sync-card-icon" aria-hidden="true"><Icon size={17} /></span>
          <span className="sync-card-text">
            <strong>{connectionTitle(connection)}</strong>
            <span className="muted">{connectionSubtitle(connection)}</span>
            <ConnectionStatus connection={connection} />
          </span>
        </Link>
        {fix && <Link to="/settings/calendar-contacts/$connectionId" params={{ connectionId: connection.id }}
          className="secondary-button sync-card-fix" aria-label={`${fix}: ${connection.name}`}>{fix}</Link>}
        <ChevronRight size={16} aria-hidden="true" className="sync-card-chevron" />
      </li>;
    })}
  </ul>;
}

export function SyncDAVSettings({ userID, admin }: { userID: string; admin: boolean }) {
  const connections = useSyncConnections(userID);
  const returned = useOAuthReturn();
  const [pendingWebcal, setPendingWebcal] = useState<PendingWebcalSubscription | null>(() => peekPendingWebcalSubscription());
  // Coming back from a provider sign-in reopens Add account at the picker;
  // a webcal: link opens the Subscribe sheet with the normalized URL filled in.
  const [adding, setAdding] = useState<'account' | 'subscription' | undefined>(
    returned.grant ? 'account' : pendingWebcal ? 'subscription' : undefined,
  );
  const notice = oauthReturnNotice(returned);
  const addButton = useRef<HTMLButtonElement>(null);
  const subscribeNameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (pendingWebcal && adding === 'subscription') clearPendingWebcalSubscription(pendingWebcal.id);
  }, [adding, pendingWebcal]);
  const all = connections.data ?? [];
  const accounts = all.filter(({ kind }) => accountKinds.includes(kind));
  const feeds = all.filter(({ kind }) => !accountKinds.includes(kind));
  const addMenu = <Menu side="bottom" align="end" label="Add" trigger={
    <MenuTrigger ref={addButton} id="calendar-subscription" className="secondary-button" data-testid="sync-add">
      <Plus size={15} aria-hidden="true" />Add<ChevronDown size={14} aria-hidden="true" />
    </MenuTrigger>}>
    <MenuItem className="menu-item" onClick={() => setAdding('account')}>
      <CalendarSync size={15} aria-hidden="true" />Account…
    </MenuItem>
    <MenuItem className="menu-item" onClick={() => { setPendingWebcal(null); setAdding('subscription'); }}>
      <Rss size={15} aria-hidden="true" />Calendar subscription…
    </MenuItem>
  </Menu>;
  return <>
    <section className="settings-group sync-section" aria-labelledby="sync-title">
      <div className="settings-group-header">
        <h2 id="sync-title">Accounts &amp; subscriptions</h2>
        {all.length > 0 && addMenu}
      </div>
      {notice && <p role="status">{notice}</p>}
      {connections.isPending && <p role="status">Loading connections…</p>}
      {connections.isError && <p role="alert" className="inline-error">Could not load Sync Connections.</p>}
      {connections.isSuccess && all.length === 0 && <EmptyState icon={CalendarSync} testID="sync-empty"
        message="No calendar or contacts accounts yet"
        detail="Follow calendars and address books from iCloud, Google, Fastmail or any CalDAV server, or subscribe to a calendar feed."
        action={<div className="sync-empty-actions">
          <button ref={addButton} type="button" className="primary-button" onClick={() => setAdding('account')}>
            <Plus size={15} aria-hidden="true" />Add account
          </button>
          <button id="calendar-subscription" type="button" className="secondary-button" onClick={() => { setPendingWebcal(null); setAdding('subscription'); }}>
            <Rss size={15} aria-hidden="true" />Subscribe to a calendar
          </button>
        </div>} />}
      {accounts.length > 0 && <ConnectionCards label="Accounts" connections={accounts} />}
      {feeds.length > 0 && <>
        <h3 className="sync-subheading">Subscriptions</h3>
        <ConnectionCards label="Calendar subscriptions" connections={feeds} />
      </>}
    </section>
    <UseOnOtherDevices userID={userID} />
    {admin && <p className="muted sync-admin-link" data-testid="sync-admin-link">
      Provider sign-in and how often Outpost checks for changes are in{' '}
      <Link to="/admin/connected-accounts">Admin → Connected accounts</Link>.
    </p>}
    {adding === 'account' && <Sheet title="Add account" testID="sync-add-account" finalFocus={addButton}
      close={() => setAdding(undefined)}>
      <ConnectAccountForm userID={userID} grant={returned.grant} grantProvider={returned.provider} connected={(name) => {
        setAdding(undefined);
        showToast({ message: `Connected ${name}`, detail: 'The first sync is on its way.' });
      }} />
    </Sheet>}
    {adding === 'subscription' && <Sheet title="Subscribe to a calendar" testID="sync-add-subscription"
      initialFocus={pendingWebcal ? subscribeNameRef : undefined} finalFocus={addButton}
      close={() => { setAdding(undefined); setPendingWebcal(null); }}>
      <SubscribeForm key={pendingWebcal?.id ?? 'manual'} userID={userID} initialURL={pendingWebcal?.url}
        nameRef={subscribeNameRef}
        added={(name) => {
          setAdding(undefined);
          setPendingWebcal(null);
          showToast({ message: `Subscribed to ${name}`, detail: 'The first sync is on its way.' });
        }} />
    </Sheet>}
  </>;
}

/** Server address, username and an app password: what a phone or desktop app needs. */
function UseOnOtherDevices({ userID }: { userID: string }) {
  const [creating, setCreating] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const dav = useQuery({
    queryKey: ['dav-setup', userID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/dav', { signal })),
  });
  return <section id="dav-address" className="settings-group sync-devices" aria-labelledby="dav-setup-title" tabIndex={-1}>
    <h2 id="dav-setup-title">Use on other devices</h2>
    <p className="muted">Add Outpost to Apple Calendar, Apple Contacts, DAVx⁵ or Thunderbird as a CalDAV and CardDAV
      account. Use an app password as the password.</p>
    {dav.isError && <p role="alert" className="inline-error">Could not load the server details.</p>}
    {dav.data && <DAVSetupDetails userID={userID} setup={dav.data} />}
    <div className="sync-devices-actions">
      <button ref={createButton} type="button" className="secondary-button" onClick={() => setCreating(true)}>
        <KeyRound size={15} aria-hidden="true" />Create app password
      </button>
      <Link to="/settings/connected-apps" hash="app-passwords" className="text-button">See your app passwords</Link>
    </div>
    {creating && <CreateAppPasswordDialog userID={userID} finalFocus={createButton} close={() => setCreating(false)} />}
  </section>;
}

/** One account or subscription on its own page. */
export function SyncConnectionDetails({ userID, connectionID }: { userID: string; connectionID: string }) {
  const connections = useSyncConnections(userID);
  const navigate = useNavigate();
  const [disconnecting, setDisconnecting] = useState(false);
  const connection = connections.data?.find(({ id }) => id === connectionID);
  const disconnected = useRef(false);
  const account = !!connection && accountKinds.includes(connection.kind);
  // A failed sign-in opens the form straight away.
  const [reauthorizing, setReauthorizing] = useState(connection?.state === 'reauthorization_required');
  const reauthRequired = connection?.state === 'reauthorization_required';
  useEffect(() => { if (reauthRequired) setReauthorizing(true); }, [reauthRequired]);
  return <div className="settings-subpage">
    <Link to="/settings/calendar-contacts" className="settings-back" data-testid="sync-back">
      <ChevronLeft size={17} aria-hidden="true" />Calendar &amp; contacts
    </Link>
    {connections.isPending && <p role="status">Loading…</p>}
    {connections.isError && <p role="alert" className="inline-error">Could not load this account.</p>}
    {connections.isSuccess && !connection && !disconnected.current && <p role="alert" className="inline-error">
      This account was disconnected. <Link to="/settings/calendar-contacts">Back to Calendar &amp; contacts</Link>
    </p>}
    {connection && <article aria-label={connection.name} className="sync-connection-page">
      <section className="settings-group sync-connection-summary" aria-label="Status">
        {/* Name, address and status read as one block; the buttons come
            after it, beside it on wide screens and under it on phones. */}
        <div className="sync-connection-heading">
          <div className="sync-connection-title">
            <h2>{connectionTitle(connection)}</h2>
            <span className="muted">{connectionSubtitle(connection)}</span>
            <p role="status" className="sync-connection-status">
              <ConnectionStatus connection={connection} />
              {!isSyncing(connection) && connection.detail && <span className="sync-connection-detail">{connection.detail}</span>}
            </p>
          </div>
          <div className="sync-connection-buttons">
            <SyncNowButton {...{ connection, userID }} />
            {account && !reauthorizing && !reauthorizeShown(connection) && <Menu side="bottom" align="end"
              trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More" aria-label={'More for ' + connection.name} />} />}>
              <MenuItem className="menu-item" onClick={() => setReauthorizing(true)}>Reauthorize</MenuItem>
            </Menu>}
          </div>
        </div>
        {account && <AccountStatusNotes {...{ connection, userID, reauthorizing, setReauthorizing }} />}
      </section>
      {account && <>
        <AccountCollections {...{ connection, userID }} />
        <ConflictPolicy {...{ connection, userID }} />
      </>}
      <div className="sync-disconnect">
        <button type="button" className="secondary-button" onClick={() => setDisconnecting(true)}>
          <Unplug size={15} aria-hidden="true" />Disconnect
        </button>
      </div>
      {disconnecting && <DisconnectDialog userID={userID} connection={connection} close={() => setDisconnecting(false)}
        disconnected={(message) => {
          disconnected.current = true;
          showToast({ message });
          void navigate({ to: '/settings/calendar-contacts', replace: true });
        }} />}
    </article>}
  </div>;
}

type DAVSetup = components['schemas']['DavSetupOutputBody'];

function DAVSetupDetails({ userID, setup }: { userID: string; setup: DAVSetup }) {
  const books = useQuery({
    // Under the Contacts key so a change to a book's DAV switch refreshes it.
    queryKey: ['contacts', userID, 'dav-setup-books'],
    queryFn: async ({ signal }) => {
      let cursor: string | undefined;
      const items: components['schemas']['AddressBook'][] = [];
      do {
        const page = requireData(await apiClient.GET('/api/v1/address-books', { signal, params: { query: { cursor } } }));
        items.push(...(page.items ?? []));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return items;
    },
  });
  return <>
    <div className="sync-copy-rows">
      <CopyValue label="Server URL" value={setup.server_url} />
      <CopyValue label="Username" value={setup.username} />
    </div>
    <details className="sync-collection-urls">
      <summary>Collection URLs for clients that ask for one</summary>
      <p>These URLs stay the same when you rename a collection or change your profile. Calendars and Address Books from
        a connected account appear once you turn on "Show on other devices" on that account's page. Birthdays and Tasks
        appear here while their "Show on other devices" switches are on in <Link to="/settings/calendar">Calendar settings</Link>.</p>
      <CopyValue label="Calendars URL" value={setup.calendar_home_url} />
      {(setup.virtual_calendars ?? []).map((calendar) => (
        <CopyValue key={calendar.kind} label={'Calendar URL for ' + calendar.name} value={calendar.url} />
      ))}
      <CopyValue label="Address Books URL" value={setup.contacts_home_url} />
      {books.isError && <p role="alert">Could not load Address Books.</p>}
      {books.data?.filter(({ dav_exposed }) => dav_exposed).map((book) => (
        <CopyValue key={book.id} label={'Address Book URL for ' + book.name}
          value={setup.contacts_home_url + encodeURIComponent(book.slug) + '/'} />
      ))}
    </details>
  </>;
}

function SubscribeForm({ userID, initialURL, nameRef, added }: {
  userID: string;
  initialURL?: string;
  nameRef?: RefObject<HTMLInputElement | null>;
  added: (name: string) => void;
}) {
  const client = useQueryClient();
  const [tested, setTested] = useState<number>();
  const [urlError, setURLError] = useState(false);
  const urlID = useId();
  const action = useAction();
  const formRef = useRef<HTMLFormElement>(null);
  const retryKey = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!urlError || action.pending) return;
    const field = formRef.current?.elements.namedItem('url');
    if (field instanceof HTMLInputElement) field.focus();
  }, [urlError, action.pending]);

  return <form ref={formRef} className="account-form" method="post" action={feedPath}
    aria-label="Subscribe to a calendar feed" onChange={() => { retryKey.current = undefined; }}
    onSubmit={(event) => {
    const testing = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test';
    submit((data, form) => {
      const field = form.elements.namedItem('url');
      if (testing && field instanceof HTMLInputElement && !field.reportValidity()) return;
      setTested(undefined);
      setURLError(false);
      void action.run(async () => {
        const url = value(data, 'url').trim();
        if (testing) {
          try {
            const result = requireData(await apiClient.POST('/api/v1/sync/connections/calendar-feed/test', { body: { url } }));
            setTested(result.events);
          } catch (error) {
            setURLError(true);
            throw error;
          }
          return;
        }
        const name = value(data, 'name').trim();
        requireData(await apiClient.POST(feedPath, {
          body: { url, name },
          params: { header: { 'Idempotency-Key': retryKey.current ??= newIdempotencyKey() } },
        }));
        retryKey.current = undefined;
        await client.invalidateQueries({ queryKey: ['calendar', userID] });
        added(name);
      });
    })(event);
  }}>
    <fieldset className="account-form" disabled={action.pending}>
      <legend className="sr-only">Subscribe to a calendar feed</legend>
      <p className="muted">Paste the address of a calendar someone publishes, such as a team schedule or public
        holidays. Outpost keeps a read-only copy up to date.</p>
      <Field ref={nameRef} label="Calendar name" name="name" autoComplete="off" required maxLength={128} />
      <Field label="iCalendar feed URL" name="url" type="url" required maxLength={4096}
        defaultValue={initialURL}
        autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        aria-invalid={urlError || undefined} aria-describedby={urlError ? urlID : undefined}
        onChange={() => { setTested(undefined); setURLError(false); action.clearError(); }} />
      <div className="calendar-event-actions">
        <button className="secondary-button" type="submit" formNoValidate value="test">Test URL</button>
        <button className="primary-button" type="submit">Add subscription</button>
      </div>
    </fieldset>
    <div id={urlID}><ActionError error={action.error} /></div>
    <p role="status">{tested === undefined ? '' : `Feed is reachable. Found ${tested} ${tested === 1 ? 'event' : 'events'}.`}</p>
  </form>;
}

/** Names what a disconnect affects, by the kinds of collection it follows. */
function affectedItems(events: number, contacts: number, follows: { calendars: boolean; books: boolean }) {
  const parts: string[] = [];
  if (follows.calendars || events || !follows.books) parts.push(`${events} ${events === 1 ? 'event' : 'events'}`);
  if (follows.books || contacts) parts.push(`${contacts} ${contacts === 1 ? 'contact' : 'contacts'}`);
  return parts.join(' and ');
}

function DisconnectDialog({ connection, userID, close, disconnected }: {
  connection: Connection; userID: string; close: () => void; disconnected: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const client = useQueryClient();
  const action = useAction();
  const params = { path: { id: connection.id } };
  const follows = {
    books: !!connection.collections?.some(({ pillar, followed }) => pillar === 'contacts' && followed),
    calendars: !accountKinds.includes(connection.kind) ||
      !!connection.collections?.some(({ pillar, followed }) => pillar !== 'contacts' && followed),
  };
  const local = !accountKinds.includes(connection.kind) ? 'a local Calendar' : follows.books && follows.calendars
    ? 'local Calendars and Address Books' : follows.books ? 'local Address Books' : 'local Calendars';
  const count = useQuery({
    queryKey: ['sync-disconnect', userID, connection.id],
    staleTime: 0,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(disconnectPath, { params, signal })),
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
    <h2 id={titleID}>Disconnect {connection.name}?</h2>
    {count.isPending && <p role="status">Counting affected items…</p>}
    {count.isError && <p role="alert">Could not count affected items.</p>}
    <form className="account-form" method="post" aria-labelledby={titleID} action={disconnectPath.replace('{id}', connection.id)}
      onSubmit={submit((form) => void action.run(async () => {
        if (!count.data) return;
        const { events, contacts } = count.data;
        const keep = value(form, 'copies') === 'keep';
        try {
          checkResponse(await apiClient.POST(disconnectPath, { params, body: {
            expected_events: events, expected_contacts: contacts, keep_copies: keep,
          } }));
        } catch (error) {
          if (error instanceof APIError && error.code === 'disconnect_count_changed') await count.refetch();
          throw error;
        }
        await refreshSynced(client, userID);
        dialog.current?.close();
        const affected = affectedItems(events, contacts, follows);
        disconnected(`Disconnected ${connection.name}. ` +
          (keep ? `Kept ${affected} as ${local}.` : `Removed the synced copies of ${affected}.`));
      }))}>
      {/* A background refresh of the count leaves the choice open: the backend
          refuses a Disconnect whose counts are out of date, and the refetch
          after that refusal runs inside the pending action. */}
      {count.data && <fieldset disabled={action.pending}>
        <legend>{affectedItems(count.data.events, count.data.contacts, follows)} affected</legend>
        <label><input type="radio" name="copies" value="remove" defaultChecked /> Remove synced copies from Outpost</label>
        <label><input type="radio" name="copies" value="keep" /> Keep as {local}</label>
      </fieldset>}
      {follows.books && <p>Removing also deletes the Contact Groups imported with these Address Books.</p>}
      <p>The provider keeps its data either way.</p>
      <ActionError error={action.error} />
      {action.pending && <p role="status">Disconnecting…</p>}
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" autoFocus disabled={action.pending} onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="primary-button" type="submit" disabled={action.pending || !count.data}>Disconnect</button>
      </div>
    </form>
  </dialog>;
}
