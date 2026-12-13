/*
 * The audit log in plain words: each entry reads as what happened, who did
 * it and to whom, and opens to show the raw record. Filters apply as they
 * change. Exports keep the raw action codes.
 */
import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronRight, Download } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, SelectField } from '../account/controls';
import { DateTime } from '../account/pagination';
import { DatePicker } from '../components/ui/date-picker';
import { ListEnd } from '../components/ui/list-end';
import { todayKey, useDateTimePreferences } from '../lib/date-time';
import { useInvites } from './users';
import './audit.css';

type AuditEntry = components['schemas']['AdminAuditLogEntry'];

interface AuditFilters {
  action: string;
  actor: string;
  from: string;
  to: string;
}

type When = 'any' | 'today' | '7' | '30' | 'custom';

const actorPause = 350;

const loopback = new Set(['::1', '127.0.0.1', '::ffff:127.0.0.1', 'localhost']);

const targetWords: Record<string, string> = {
  app_password: 'App password',
  backup: 'Backup',
  instance: 'This server',
  invite: 'Invite',
  job: 'Background job',
  oauth_family: 'App sign-in',
  search_index: 'Search',
  session: 'Device',
  share_link: 'Share link',
  user: 'User',
  workspace: 'User',
};

function shiftDay(dayKey: string, delta: number): string {
  const [y, m, d] = dayKey.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function rangeFor(when: When, custom: { from: string; to: string }, timezone: string) {
  const today = todayKey({ timezone });
  if (when === 'today') return { from: today, to: today };
  if (when === '7') return { from: shiftDay(today, -6), to: today };
  if (when === '30') return { from: shiftDay(today, -29), to: today };
  if (when === 'custom') return custom;
  return { from: '', to: '' };
}

function buildExportURL(format: 'json' | 'csv', filters: AuditFilters, timezone: string, check = false): string {
  const params = new URLSearchParams({ format, timezone });
  if (filters.action) params.set('action', filters.action);
  if (filters.actor) params.set('actor', filters.actor);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (check) params.set('check', 'true');
  return `/api/v1/admin/audit-log/export?${params.toString()}`;
}

/** Who did it, in words. */
export function actorName(entry: AuditEntry) {
  switch (entry.actor_type) {
    case 'cli': return 'Command line';
    case 'env': return 'Server config';
    case 'system': return 'Outpost';
    case 'anonymous': return 'Someone not signed in';
    default: return entry.actor_email ?? entry.actor_username ?? 'Deleted user';
  }
}

/** What it was done to, in words, or nothing when that adds no information. */
/** Who or what an entry was done to. Invites are named by the address they went to, when it is known. */
export function targetName(entry: AuditEntry, inviteEmails?: ReadonlyMap<string, string>) {
  if (!entry.target_type) return entry.target_id ? 'Unknown' : '';
  if (entry.target_type === 'invite' && entry.target_id) {
    const email = inviteEmails?.get(entry.target_id);
    if (email) return 'Invite for ' + email;
  }
  if (entry.target_type === 'user' || entry.target_type === 'workspace') {
    return entry.target_name ?? (entry.target_id ? 'Deleted user' : '');
  }
  return targetWords[entry.target_type] ?? entry.target_type.replace(/_/gu, ' ');
}

/** Where the request came from, in words. */
export function addressName(entry: AuditEntry) {
  const address = entry.client_ip;
  if (address) return loopback.has(address) || address.startsWith('127.') ? 'Local connection' : address;
  if (entry.actor_type === 'cli' || entry.actor_type === 'env') return 'On the server';
  return 'Not recorded';
}

export function AdminAudit({ userID }: { userID: string }) {
  const { timezone, dateFormat, weekStart } = useDateTimePreferences(userID);
  const [action, setAction] = useState('');
  const [actorInput, setActorInput] = useState('');
  const [actor, setActor] = useState('');
  const [when, setWhen] = useState<When>('any');
  const [custom, setCustom] = useState({ from: '', to: '' });
  const [exportingFormat, setExportingFormat] = useState<'json' | 'csv' | null>(null);
  const [exportStatus, setExportStatus] = useState('');
  const [exportError, setExportError] = useState<Error | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const fromID = useId();
  const fromLabelID = useId();
  const toID = useId();
  const toLabelID = useId();
  const rangeErrorID = useId();
  const today = todayKey({ timezone });

  useEffect(() => () => exportRequest.current?.abort(), []);

  // The actor box waits for a pause in typing before it filters.
  useEffect(() => {
    const next = actorInput.trim();
    if (next === actor) return;
    const timer = window.setTimeout(() => setActor(next), actorPause);
    return () => window.clearTimeout(timer);
  }, [actorInput, actor]);

  const range = rangeFor(when, custom, timezone);
  const rangeError = range.from && range.to && range.from > range.to
    ? new Error('The start date is after the end date.') : null;
  const filters: AuditFilters = { action, actor, ...range };
  // Export waits until the Who box has applied what was typed.
  const actorPending = actorInput.trim() !== actor;
  const filtered = Boolean(action || actorInput || when !== 'any');

  useEffect(() => {
    setExportStatus('');
    setExportError(null);
  }, [action, actor, range.from, range.to]);

  const invites = useInvites(userID);
  const inviteEmails = useMemo(() => new Map((invites.data ?? []).map((invite) => [invite.id, invite.email])), [invites.data]);
  const query = useInfiniteQuery({
    queryKey: ['admin', 'audit-log', userID, timezone, filters],
    enabled: !rangeError,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/admin/audit-log', {
      signal,
      params: {
        query: {
          cursor: pageParam,
          action: filters.action || undefined,
          actor: filters.actor || undefined,
          from: filters.from || undefined,
          to: filters.to || undefined,
          timezone,
        },
      },
    })),
    getNextPageParam: (page) => (page.has_more ? page.next_cursor ?? undefined : undefined),
    placeholderData: (previous) => previous,
  });
  const items = useMemo(() => query.data?.pages.flatMap((page) => page.items ?? []) ?? [], [query.data]);
  const firstPage = query.data?.pages[0];
  const retentionDays = firstPage?.retention_days ?? 90;

  const actionOptions = useMemo(() => {
    const labels = firstPage?.action_labels ?? {};
    const codes = [...(firstPage?.actions ?? [])];
    if (action && !codes.includes(action)) codes.push(action);
    return codes
      .map((code) => ({ code, label: labels[code] ?? code }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [firstPage, action]);

  function clear() {
    setAction('');
    setActorInput('');
    setActor('');
    setWhen('any');
    setCustom({ from: '', to: '' });
  }

  async function exportEntries(format: 'json' | 'csv') {
    if (exportRequest.current || rangeError || actorPending) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExportingFormat(format);
    setExportStatus('');
    setExportError(null);
    try {
      const response = await fetch(buildExportURL(format, filters, timezone, true), {
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok) {
        checkResponse({ response, error: await response.json().catch(() => undefined) });
      }
      if (response.status !== 204) {
        await response.body?.cancel();
        throw new Error('Unexpected export check response');
      }
      controller.signal.throwIfAborted();

      // Hand the transfer to the browser so large exports stream straight to disk.
      const link = document.createElement('a');
      link.href = buildExportURL(format, filters, timezone);
      link.download = `outpost-audit-log.${format}`;
      link.click();
      setExportStatus(`Export started as ${format.toUpperCase()}.`);
    } catch (error) {
      if (!controller.signal.aborted) {
        setExportError(error instanceof APIError ? error : new Error('Could not start the audit log export. Try again.'));
      }
    } finally {
      exportRequest.current = null;
      setExportingFormat(null);
    }
  }

  return (
    <div className="admin-audit" data-testid="admin-audit">
      <section className="admin-audit-panel" aria-labelledby="audit-title">
        <div className="admin-audit-header">
          <h2 id="audit-title">Audit log</h2>
        </div>

        <p className="muted">
          Sign-ins and admin changes, newest first. Entries older than {retentionDays} days are removed. Open an entry
          for its full record.
        </p>

        <search aria-label="Filter audit log">
          <form className="admin-audit-filters" onSubmit={(event) => event.preventDefault()}>
            <SelectField label="What happened" name="audit_action" value={action}
              onChange={(event) => setAction(event.currentTarget.value)}>
              <option value="">Everything</option>
              {actionOptions.map(({ code, label }) => <option key={code} value={code}>{label}</option>)}
            </SelectField>
            <Field label="Who" name="audit_actor" type="search" value={actorInput} placeholder="Name or email"
              onChange={(event) => setActorInput(event.currentTarget.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') setActor(actorInput.trim()); }}
              autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} />
            <SelectField label="When" name="audit_when" value={when}
              onChange={(event) => setWhen(event.currentTarget.value as When)}>
              <option value="any">Any time</option>
              <option value="today">Today</option>
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
              <option value="custom">Choose dates…</option>
            </SelectField>
            {when === 'custom' && (
              <>
                <div className="account-field">
                  <label id={fromLabelID} htmlFor={fromID}>From</label>
                  <DatePicker
                    id={fromID}
                    name="audit_from"
                    labelledBy={fromLabelID}
                    popoverLabel="Choose start date"
                    clearLabel="Clear start date"
                    value={custom.from}
                    today={today}
                    dateFormat={dateFormat}
                    weekStart={weekStart}
                    max={custom.to || undefined}
                    allowClear
                    showTodayButton
                    invalid={Boolean(rangeError)}
                    describedBy={rangeError ? rangeErrorID : undefined}
                    testID="audit_from"
                    onChange={(nextDate) => setCustom((prev) => ({ ...prev, from: nextDate }))}
                  />
                </div>
                <div className="account-field">
                  <label id={toLabelID} htmlFor={toID}>To</label>
                  <DatePicker
                    id={toID}
                    name="audit_to"
                    labelledBy={toLabelID}
                    popoverLabel="Choose end date"
                    clearLabel="Clear end date"
                    value={custom.to}
                    today={today}
                    dateFormat={dateFormat}
                    weekStart={weekStart}
                    min={custom.from || undefined}
                    allowClear
                    showTodayButton
                    invalid={Boolean(rangeError)}
                    describedBy={rangeError ? rangeErrorID : undefined}
                    testID="audit_to"
                    onChange={(nextDate) => setCustom((prev) => ({ ...prev, to: nextDate }))}
                  />
                </div>
              </>
            )}
            {filtered && (
              <button type="button" className="text-button admin-audit-clear" onClick={clear}>Clear filters</button>
            )}
          </form>
        </search>

        {/* Export sits under the filters: it exports what they show. */}
        <div className="admin-audit-export">
          {(['csv', 'json'] as const).map((format) => (
            <button key={format} type="button" className="secondary-button"
              disabled={exportingFormat !== null || rangeError !== null || actorPending}
              onClick={() => void exportEntries(format)}>
              <Download size={14} aria-hidden="true" />
              {exportingFormat === format ? `Exporting ${format.toUpperCase()}…` : `Export ${format.toUpperCase()}`}
            </button>
          ))}
        </div>

        {rangeError && <p id={rangeErrorID} role="alert" className="inline-error">{rangeError.message}</p>}
        {!query.isFetchNextPageError && <ActionError error={query.error} />}
        <ActionError error={exportError} />
        {!query.isFetchNextPageError && query.error && !items.length && (
          <div>
            <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Retry</button>
          </div>
        )}

        {query.isPending && !rangeError ? (
          <p className="muted">Loading the audit log…</p>
        ) : items.length === 0 && !query.error ? (
          <p className="admin-audit-empty muted">{filtered ? 'Nothing matches these filters.' : 'Nothing has been recorded yet.'}</p>
        ) : (
          <ol className="admin-audit-list" aria-label="Audit log entries" aria-busy={(query.isFetching && !query.isFetchingNextPage) || undefined}>
            {items.map((entry) => <AuditRow key={entry.id} entry={entry} inviteEmails={inviteEmails} />)}
          </ol>
        )}

        <div className="admin-audit-footer">
          <span>{query.isPending ? '' : `Showing ${items.length} ${items.length === 1 ? 'entry' : 'entries'}`}</span>
          {!query.isPending && !rangeError && (
            <ListEnd
              list={{
                hasNextPage: !query.isPlaceholderData && query.hasNextPage,
                isFetching: query.isFetching,
                isFetchingNextPage: query.isFetchingNextPage,
                isFetchNextPageError: !query.isPlaceholderData && query.isFetchNextPageError,
                fetchNextPage: query.fetchNextPage,
              }}
              loading="Loading more entries…"
              error="Could not load more entries."
              compact
              testID="admin-audit-list-end"
            />
          )}
        </div>

        <p role="status" className={exportStatus ? 'muted' : 'sr-only'}>{exportStatus}</p>
      </section>
    </div>
  );
}

function AuditRow({ entry, inviteEmails }: { entry: AuditEntry; inviteEmails: ReadonlyMap<string, string> }) {
  const who = actorName(entry);
  const target = targetName(entry, inviteEmails);
  const showTarget = target && entry.target_type !== 'instance' && entry.target_id !== entry.actor_id;
  const metadata = entry.metadata && typeof entry.metadata === 'object' ? Object.entries(entry.metadata) : [];
  return (
    <li>
      <details className="admin-audit-entry" data-testid="audit-entry">
        <summary>
          <ChevronRight size={16} aria-hidden="true" className="admin-audit-chevron" />
          <span className="admin-audit-what">
            <strong>{entry.action_label}</strong>
            <span className="muted">{who}{showTarget ? ` → ${target}` : ''}</span>
          </span>
          <span className="admin-audit-when muted"><DateTime value={entry.created_at} /></span>
        </summary>
        <dl className="admin-audit-record">
          <dt>Action code</dt>
          <dd><code>{entry.action}</code></dd>
          <dt>Done by</dt>
          <dd>
            {who}
            {entry.actor_type === 'user' && <> · <code>{entry.actor_id}</code></>}
          </dd>
          {(entry.target_type || entry.target_id) && (
            <>
              <dt>Done to</dt>
              <dd>
                {target}
                {entry.target_id && <> · <code>{entry.target_id}</code></>}
              </dd>
            </>
          )}
          <dt>From</dt>
          <dd>
            {addressName(entry)}
            {entry.client_ip && addressName(entry) !== entry.client_ip && <> · <code>{entry.client_ip}</code></>}
          </dd>
          {metadata.length > 0 && (
            <>
              <dt>Details</dt>
              <dd>
                <ul className="admin-audit-metadata">
                  {metadata.map(([key, value]) => (
                    <li key={key}><span className="muted">{key.replace(/_/gu, ' ')}:</span>{' '}
                      <code>{typeof value === 'string' ? value : JSON.stringify(value)}</code></li>
                  ))}
                </ul>
              </dd>
            </>
          )}
        </dl>
      </details>
    </li>
  );
}
