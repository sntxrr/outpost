import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Link2, Pencil, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode, type RefObject } from 'react';
import { PasswordField, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { useCapabilities } from '../api/queries';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { DatePicker } from '../components/ui/date-picker';
import { Dialog } from '../components/ui/dialog';
import { ListEnd } from '../components/ui/list-end';
import { TimeCombobox } from '../components/ui/time-combobox';
import {
  formatDateTime,
  getDateTimePreferences,
  subscribeDateTimePreferences,
  todayKey,
  useDateTimePreferences,
  type DateFormat,
  type TimeFormat,
  type WeekStart,
} from '../lib/date-time';
import type { Item } from './listing';
import {
  EMPTY_CUSTOM_EXPIRY,
  resolveExpiryISO,
  splitExpiryValue,
  type CustomExpiryInvalidField,
  type CustomExpiryValue,
  type ExpiryPreset,
  type ResolvedExpiry,
} from './share-expiry';
import '../shares/shares.css';

export {
  EMPTY_CUSTOM_EXPIRY,
  resolveExpiryISO,
  splitExpiryValue,
  type CustomExpiryInvalidField,
  type CustomExpiryValue,
  type ExpiryPreset,
  type ResolvedExpiry,
};

export type ShareLink = components['schemas']['ShareLink'];
export type TrashImpact = components['schemas']['TrashImpact'];
export type ShareableItem = Pick<Item, 'id' | 'name' | 'kind'>;

type EditExpiryChoice = 'keep' | ExpiryPreset;

const statusLabels: Record<ShareLink['status'], string> = {
  active: 'Active',
  expired: 'Expired',
  revoked: 'Revoked',
  target_missing: 'Target missing',
  paused: 'Paused',
};

let lastCopyAnnouncement = '';

/** Focuses the DatePicker trigger or TimeCombobox input inside a ShareLinkCustomExpiryFields fieldset. */
export function focusCustomExpiryField(
  fieldset: HTMLFieldSetElement | null,
  target?: CustomExpiryInvalidField,
): void {
  const selector = target === 'time' ? '.time-combobox-input' : '.date-picker-trigger';
  fieldset?.querySelector<HTMLElement>(selector)?.focus();
}

export function ShareLinkCustomExpiryFields({
  value,
  onChange,
  timezone,
  dateFormat,
  timeFormat,
  weekStart,
  disabled = false,
  error = '',
  invalidField,
  onTimeValidityChange,
  dateName = 'expires_at_date',
  timeName = 'expires_at_time',
  dateTestID,
  timeTestID,
  containerRef,
}: {
  value: CustomExpiryValue;
  onChange: (next: CustomExpiryValue) => void;
  timezone: string;
  dateFormat: DateFormat;
  timeFormat: TimeFormat;
  weekStart: WeekStart;
  disabled?: boolean;
  error?: string;
  invalidField?: CustomExpiryInvalidField;
  onTimeValidityChange?: (valid: boolean, errorMessage: string) => void;
  dateName?: string;
  timeName?: string;
  dateTestID?: string;
  timeTestID?: string;
  containerRef?: RefObject<HTMLFieldSetElement | null>;
}) {
  const dateID = useId();
  const dateLabelID = useId();
  const timeID = useId();
  const errorID = useId();
  const today = todayKey({ timezone });
  const dateInvalid = Boolean(error && (invalidField === 'date' || invalidField === 'both' || !invalidField));
  const timeInvalid = Boolean(error && (invalidField === 'time' || invalidField === 'both' || !invalidField));

  return (
    <fieldset ref={containerRef} className="share-custom-expiry">
      <legend>Custom expiration</legend>
      <div className="share-custom-expiry-fields">
        <div className="account-field">
          <label id={dateLabelID} htmlFor={dateID}>Expiration date</label>
          <DatePicker
            id={dateID}
            name={dateName}
            labelledBy={dateLabelID}
            popoverLabel="Choose expiration date"
            clearLabel="Clear expiration date"
            value={value.date}
            today={today}
            min={today}
            dateFormat={dateFormat}
            weekStart={weekStart}
            presets
            allowClear
            showTodayButton
            disabled={disabled}
            invalid={dateInvalid}
            describedBy={dateInvalid ? errorID : undefined}
            testID={dateTestID}
            onChange={(date) => onChange({ ...value, date })}
          />
        </div>
        <div className="account-field">
          <label htmlFor={timeID}>Expiration time</label>
          <TimeCombobox
            id={timeID}
            name={timeName}
            popupLabel="Expiration time options"
            clearLabel="Clear expiration time"
            value={value.time}
            timeFormat={timeFormat}
            stepMinutes={30}
            allowClear
            disabled={disabled}
            invalid={timeInvalid}
            describedBy={timeInvalid ? errorID : undefined}
            onValidityChange={onTimeValidityChange}
            testID={timeTestID}
            onChange={(time) => onChange({ ...value, time })}
          />
        </div>
      </div>
      {error && <p id={errorID} className="drive-error" role="alert">{error}</p>}
    </fieldset>
  );
}

function useShareLinks(userID: string, lifecycle: 'current' | 'archived', itemID?: string) {
  return useInfiniteQuery({
    queryKey: ['shares', userID, itemID, lifecycle],
    initialPageParam: '',
    refetchInterval: 5_000,
    queryFn: async ({ signal, pageParam }) => requireData(await apiClient.GET('/api/v1/shares', {
      signal,
      params: { query: { item_id: itemID, lifecycle, cursor: pageParam || undefined } },
    })),
    getNextPageParam: (page) => page.next_cursor || undefined,
  });
}

function shareLinkName(link: ShareLink) {
  return link.label || link.item_name || 'Unavailable item';
}

export function useSharePolicy(userID: string) {
  const { data } = useCapabilities(userID);
  return { enabled: data?.features.share_links ?? true, maxHours: data?.limits.share_max_lifetime_hours ?? 0 };
}

export function maximumLifetimeLabel(hours: number) {
  return `Instance maximum (${shareLifetime(hours)})`;
}

export function shareLifetime(hours: number) { return `${hours} ${hours === 1 ? 'hour' : 'hours'}`; }

export function ShareLinkCopyButton({ url, label }: { url: string; label: string }) {
  return <CopyButton text={url} kind="link" label={label} />;
}

type CopyButtonProps = {
  kind: 'link' | 'password';
  label: string;
  disabled?: boolean;
} & ({ text: string; getText?: never } | { getText: () => Promise<string | undefined>; text?: never });

function CopyButton({ text, getText, kind, label, disabled }: CopyButtonProps) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [message, setMessage] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => { clearTimeout(timer.current); }, []);

  async function handleCopy() {
    let ok = false;
    try {
      const clipboardText = getText ? await getText() : text;
      if (clipboardText === undefined) return;
      await navigator.clipboard.writeText(clipboardText);
      ok = true;
    } catch {
      ok = false;
    }
    clearTimeout(timer.current);
    let next = ok ? 'Copied' : 'Copy failed';
    if (next === lastCopyAnnouncement) next += '\u00A0';
    lastCopyAnnouncement = next;
    setState(ok ? 'copied' : 'failed');
    setMessage(next);
    timer.current = setTimeout(() => {
      setState('idle');
      setMessage('');
    }, 2200);
  }

  return (
    <span className="share-copy-control">
      <button type="button" className="secondary-button share-copy-button"
        data-copied={state === 'copied' || undefined}
        data-failed={state === 'failed' || undefined}
        aria-label={`Copy ${kind} for ${label}`} disabled={disabled}
        onClick={() => void handleCopy()}>
        {state === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        Copy {kind}
      </button>
      <span className="share-copy-status" role="status">{message}</span>
    </span>
  );
}

export function SharePasswordInput({ name, label, password, setPassword, required, disabled }: {
  name: string;
  label: string;
  password: string;
  setPassword: (password: string) => void;
  required: boolean;
  disabled: boolean;
}) {
  return (
    <>
      <PasswordField name={name} label={label} fresh required={required} value={password} disabled={disabled}
        onChange={(event) => setPassword(event.currentTarget.value)} />
      <button type="button" className="secondary-button" disabled={disabled} onClick={() => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        setPassword(Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''));
      }}>Generate password</button>
    </>
  );
}

function RevealSharePassword({ link, label }: { link: ShareLink; label: string }) {
  const stepUp = useStepUp();
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState<'reveal' | 'copy'>();
  const [error, setError] = useState('');
  const detailsID = useId();
  const lifetime = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  async function requestPassword(action: 'reveal' | 'copy') {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || pending) return;
    setPending(action);
    setPassword('');
    setError('');
    let revealed: string | undefined;
    try {
      await stepUp(async () => {
        if (signal.aborted) return;
        const result = requireData(await apiClient.POST('/api/v1/shares/{id}/password/reveal', {
          params: { path: { id: link.id } },
          signal,
        }));
        if (!signal.aborted) {
          revealed = result.password;
          setPassword(revealed);
        }
      });
      if (!signal.aborted) return revealed;
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof APIError ? reason.message : 'Could not reveal Share Link password.');
    } finally {
      if (!signal.aborted) setPending(undefined);
    }
  }

  return (
    <>
      <button type="button" className="secondary-button" aria-expanded={Boolean(password)} aria-controls={detailsID}
        disabled={Boolean(pending)} onClick={() => { if (password) setPassword(''); else void requestPassword('reveal'); }}>
        {password ? 'Hide password' : 'Reveal password'}
      </button>
      <div id={detailsID} hidden={!password && pending !== 'copy'}>
        {password && <p className="share-row-url"><code>{password}</code></p>}
        {(password || pending === 'copy') &&
          <CopyButton getText={() => requestPassword('copy')} disabled={Boolean(pending)} kind="password" label={label} />}
      </div>
      {error && <p className="drive-error" role="alert">{error}</p>}
    </>
  );
}

export function ShareLinkManager({ userID, item, compact = false, openDialog }: {
  userID: string;
  item: Pick<Item, 'id'>;
  compact?: boolean;
  openDialog?: () => void;
}) {
  const queryClient = useQueryClient();
  const { enabled: sharingEnabled, maxHours } = useSharePolicy(userID);
  const dateTimePrefs = useDateTimePreferences(userID);

  const [label, setLabel] = useState('');
  const [preset, setPreset] = useState<ExpiryPreset>('never');
  const [customExpiry, setCustomExpiry] = useState<CustomExpiryValue>(EMPTY_CUSTOM_EXPIRY);
  const [customError, setCustomError] = useState('');
  const [customInvalidField, setCustomInvalidField] = useState<CustomExpiryInvalidField>();
  const [formError, setFormError] = useState('');
  const [notice, setNotice] = useState('');
  const [creating, setCreating] = useState(false);
  const [passwordInput, setPasswordInput] = useState('');
  const [createdPassword, setCreatedPassword] = useState<{ link: ShareLink; password: string }>();

  const formHeadingID = useId();
  const labelID = useId();
  const presetID = useId();
  const customFieldset = useRef<HTMLFieldSetElement>(null);
  const timeValidRef = useRef(true);
  const passwordName = useId() + '-share-password';

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['shares', userID] });

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) return;
    setFormError('');
    setCustomError('');
    setCustomInvalidField(undefined);
    setNotice('');
    setCreatedPassword(undefined);

    if (preset === 'custom' && !timeValidRef.current) {
      focusCustomExpiryField(customFieldset.current, 'time');
      return;
    }

    const resolved = resolveExpiryISO(preset, customExpiry, dateTimePrefs.timezone);
    if (resolved.error) {
      setCustomError(resolved.error);
      setCustomInvalidField(resolved.invalidField);
      focusCustomExpiryField(customFieldset.current, resolved.invalidField);
      return;
    }

    const form = event.currentTarget;
    const password = value(new FormData(form), passwordName);
    setCreating(true);
    try {
      const created = requireData(await apiClient.POST('/api/v1/shares', {
        body: {
          item_id: item.id,
          label: label.trim() || undefined,
          expires_at: resolved.iso,
          password: password || undefined,
        },
      }));
      form.reset();
      setLabel('');
      setPasswordInput('');
      if (password && created.url) setCreatedPassword({ link: created, password });
      setPreset('never');
      setCustomExpiry(EMPTY_CUSTOM_EXPIRY);
      setCustomInvalidField(undefined);
      timeValidRef.current = true;
      setNotice(`Created Share Link “${shareLinkName(created)}”.`);
      await refresh();
    } catch (reason) {
      setFormError(reason instanceof APIError ? reason.message : 'Could not create Share Link.');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="share-manager" data-compact={compact || undefined}>
      {!sharingEnabled && (
        <p className="share-paused-notice" role="status">
          Sharing is paused Instance-wide by an Admin. Existing links cannot be opened and new links cannot be created.
        </p>
      )}
      <form className="share-create-form" method="post" aria-labelledby={formHeadingID} onSubmit={(e) => void handleCreate(e)}>
        <div className="share-section-heading">
          <h4 id={formHeadingID}>Create Share Link</h4>
          {compact && openDialog && (
            <button type="button" className="text-button" onClick={openDialog}>Open dialog</button>
          )}
        </div>
        <div className="account-field">
          <label htmlFor={labelID}>Link name (optional)</label>
          <input id={labelID} name="label" maxLength={128} autoComplete="off"
            value={label} onChange={(e) => setLabel(e.currentTarget.value)}
            disabled={creating || !sharingEnabled} placeholder="e.g. Client review" />
        </div>
        <div className="account-field">
          <label htmlFor={presetID}>Expiration</label>
          {maxHours > 0 && <small id={`${presetID}-policy`}>Links expire within {shareLifetime(maxHours)}.</small>}
          <select id={presetID} name="expiration_preset" value={preset}
            disabled={creating || !sharingEnabled}
            aria-describedby={maxHours ? `${presetID}-policy` : undefined}
            onChange={(e) => {
              setPreset(e.currentTarget.value as ExpiryPreset);
              setCustomError('');
              setCustomInvalidField(undefined);
              timeValidRef.current = true;
            }}>
            <option value="never">{maxHours ? maximumLifetimeLabel(maxHours) : 'Never expires'}</option>
            <option value="1h">1 hour</option>
            <option value="24h">24 hours</option>
            <option value="7d">7 days</option>
            <option value="30d">30 days</option>
            <option value="custom">Custom date and time</option>
          </select>
        </div>
        {preset === 'custom' && (
          <ShareLinkCustomExpiryFields
            containerRef={customFieldset}
            value={customExpiry}
            timezone={dateTimePrefs.timezone}
            dateFormat={dateTimePrefs.dateFormat}
            timeFormat={dateTimePrefs.timeFormat}
            weekStart={dateTimePrefs.weekStart}
            disabled={creating || !sharingEnabled}
            error={customError}
            invalidField={customInvalidField}
            dateTestID="share-expiry-date"
            timeTestID="share-expiry-time"
            onTimeValidityChange={(valid) => {
              timeValidRef.current = valid;
              if (!valid && customError) {
                setCustomError('');
                setCustomInvalidField(undefined);
              }
            }}
            onChange={(next) => {
              setCustomExpiry(next);
              if (customError) {
                setCustomError('');
                setCustomInvalidField(undefined);
              }
            }}
          />
        )}
        {sharingEnabled && <SharePasswordInput name={passwordName} label="Password (optional)" required={false}
          password={passwordInput} setPassword={setPasswordInput} disabled={creating} />}
        <div className="account-actions">
          <button type="submit" className="primary-button" disabled={creating || !sharingEnabled}>
            <Link2 size={15} aria-hidden="true" />{creating ? 'Creating…' : 'Create Share Link'}
          </button>
        </div>
      </form>

      {formError && <p className="drive-error" role="alert">{formError}</p>}
      <p className="share-notice" role="status">{notice}</p>

      {createdPassword?.link.url && (
        <div className="account-actions" role="group" aria-label="New Share Link">
          <ShareLinkCopyButton url={createdPassword.link.url} label={shareLinkName(createdPassword.link)} />
          <CopyButton text={createdPassword.password} kind="password" label={shareLinkName(createdPassword.link)} />
          <button type="button" className="secondary-button" onClick={() => setCreatedPassword(undefined)}>Done</button>
        </div>
      )}
      <ShareLinkList userID={userID} item={item} onManage={() => setCreatedPassword(undefined)} />
    </div>
  );
}

export function ShareLinkList({ userID, item, onManage }: { userID: string; item?: Pick<Item, 'id'>; onManage?: () => void }) {
  useDateTimePreferences(userID);
  const current = useShareLinks(userID, 'current', item?.id);
  const archive = useShareLinks(userID, 'archived', item?.id);
  const archiveHeadingID = useId();
  const { maxHours } = useSharePolicy(userID);
  const queryClient = useQueryClient();
  const [editingID, setEditingID] = useState<string>();
  const [revokingID, setRevokingID] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['shares', userID] });

  async function handleRevoke(link: ShareLink) {
    if (revokingID) return;
    onManage?.();
    setRevokingID(link.id);
    setError('');
    setNotice('');
    try {
      checkResponse(await apiClient.DELETE('/api/v1/shares/{id}', {
        params: { path: { id: link.id } },
      }));
      if (editingID === link.id) setEditingID(undefined);
      setNotice(`Revoked Share Link “${shareLinkName(link)}”.`);
      await refresh();
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : 'Could not revoke Share Link.');
    } finally {
      setRevokingID(undefined);
    }
  }

  return (
    <div className="share-list-section">
      {item && <h4>Share Links</h4>}
      <p className="share-notice" role="status">{notice}</p>
      {error && <p className="drive-error" role="alert">{error}</p>}
      <ShareLinkRows query={current} label="Current Share Links" empty="No current Share Links." compact={Boolean(item)}>
        {(link) => {
          const displayName = shareLinkName(link);
          return (
            <ShareLinkRow key={link.id} link={link} showTarget={!item}>
              {link.can_copy && link.url
                ? <p className="share-row-url"><code>{link.url}</code></p>
                : <p className="muted">Link URL unavailable to copy.</p>}
              {editingID === link.id ? (
                <ShareLinkEditForm userID={userID} link={link} maxHours={maxHours} onCancel={() => setEditingID(undefined)} onSaved={async (updated) => {
                  setEditingID(undefined);
                  setNotice(`Updated Share Link “${shareLinkName(updated)}”.`);
                  await refresh();
                }} />
              ) : (
                <div className="share-row-actions">
                  {link.can_copy && link.url && <ShareLinkCopyButton url={link.url} label={displayName} />}
                  {link.password_protected && (link.can_reveal_password
                    ? <RevealSharePassword key={`${link.updated_at}:${link.status}`} link={link} label={displayName} />
                    : <p className="muted">Set a new password to enable reveal for this link.</p>)}
                  <button type="button" className="secondary-button"
                    aria-label={`Edit ${displayName}`} onClick={() => { onManage?.(); setEditingID(link.id); }}>
                    <Pencil size={14} aria-hidden="true" />Edit
                  </button>
                  <button type="button" className="secondary-button"
                    aria-label={`Revoke ${displayName}`} disabled={revokingID === link.id}
                    onClick={() => void handleRevoke(link)}>
                    <Trash2 size={14} aria-hidden="true" />{revokingID === link.id ? 'Revoking…' : 'Revoke'}
                  </button>
                </div>
              )}
            </ShareLinkRow>
          );
        }}
      </ShareLinkRows>
      <section className="share-list-section" aria-labelledby={archiveHeadingID}>
        <h4 id={archiveHeadingID}>Archive</h4>
        <ShareLinkRows query={archive} label="Archived Share Links" empty="No expired or revoked Share Links." compact={Boolean(item)}>
          {(link) => <ShareLinkRow key={link.id} link={link} showTarget={!item} />}
        </ShareLinkRows>
      </section>
    </div>
  );
}

function ShareLinkRows({ query, label, empty, compact = false, children }: {
  query: ReturnType<typeof useShareLinks>;
  label: string;
  empty: string;
  compact?: boolean;
  children: (link: ShareLink) => ReactNode;
}) {
  const links = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const listID = label.toLowerCase().replaceAll(/\s+/g, '-');
  return (
    <>
      {query.isPending && <p className="muted" role="status">Loading {label.toLowerCase()}…</p>}
      {query.isError && !query.data && <p className="drive-error" role="alert">Could not load {label.toLowerCase()}.</p>}
      {query.isSuccess && links.length === 0 && !query.hasNextPage && <p className="muted">{empty}</p>}
      {links.length > 0 && <ul className="share-list" aria-label={label}>{links.map(children)}</ul>}
      {query.data && (
        <ListEnd
          list={query}
          loading={`Loading more ${label.toLowerCase()}…`}
          error={`Could not load more ${label.toLowerCase()}.`}
          end={query.data.pages.length > 1 ? `No more ${label.toLowerCase()}` : undefined}
          compact={compact}
          scrollMargin={compact ? '160px' : '240px'}
          testID={`share-links-list-end-${listID}`}
        />
      )}
    </>
  );
}

function ShareLinkRow({ link, showTarget, children }: {
  link: ShareLink;
  showTarget: boolean;
  children?: ReactNode;
}) {
  const dateTimePrefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const revoked = link.status === 'revoked';
  const date = revoked ? link.revoked_at : link.expires_at;
  const dateLabel = revoked ? 'Revoked' : link.status === 'expired' ? 'Expired' : 'Expires';
  const earlierExpiry = revoked && link.expires_at && link.revoked_at &&
    Date.parse(link.expires_at) < Date.parse(link.revoked_at) ? link.expires_at : undefined;
  const target = link.item_path ?? link.item_name;
  return (
    <li className="share-row" data-testid="share-link-row">
      <div className="share-row-header">
        <strong className="share-row-label"><bdi>{shareLinkName(link)}</bdi></strong>
        <span className="share-status" data-status={link.status}>{statusLabels[link.status]}</span>
      </div>
      {showTarget && target && target !== shareLinkName(link) && (
        <p className="share-row-label"><bdi>{target}</bdi></p>
      )}
      <p className="share-row-meta">
        {earlierExpiry && (
          <>Expired <time dateTime={earlierExpiry}>{formatDateTime(earlierExpiry, dateTimePrefs, { style: 'medium' }) || earlierExpiry}</time> · </>
        )}
        {date
          ? <>{dateLabel} <time dateTime={date}>{formatDateTime(date, dateTimePrefs, { style: 'medium' }) || date}</time></>
          : !revoked && 'Never expires'}
        {link.password_protected && ' · Password protected'}
      </p>
      <p className="share-row-meta">
        {link.view_count} {link.view_count === 1 ? 'view' : 'views'} · {link.download_count}{' '}
        {link.download_count === 1 ? 'download' : 'downloads'} · Last access{' '}
        {link.last_accessed_at
          ? <time dateTime={link.last_accessed_at}>{formatDateTime(link.last_accessed_at, dateTimePrefs, { style: 'medium' }) || link.last_accessed_at}</time>
          : '—'}
      </p>
      {children}
    </li>
  );
}

function ShareLinkEditForm({ userID, link, maxHours, onCancel, onSaved }: {
  userID: string;
  link: ShareLink;
  maxHours: number;
  onCancel: () => void;
  onSaved: (updated: ShareLink) => Promise<void>;
}) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const [label, setLabel] = useState(link.label);
  const [expiryChoice, setExpiryChoice] = useState<EditExpiryChoice>('keep');
  const [passwordChoice, setPasswordChoice] = useState('keep');
  const [passwordInput, setPasswordInput] = useState('');
  const [customExpiry, setCustomExpiry] = useState<CustomExpiryValue>(() => splitExpiryValue(link.expires_at, dateTimePrefs.timezone));
  const [customError, setCustomError] = useState('');
  const [customInvalidField, setCustomInvalidField] = useState<CustomExpiryInvalidField>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const labelID = useId();
  const expiryID = useId();
  const customFieldset = useRef<HTMLFieldSetElement>(null);
  const customTouchedRef = useRef(false);
  const timeValidRef = useRef(true);
  const passwordChoiceID = useId();
  const passwordName = useId() + '-new-share-password';

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError('');
    setCustomError('');
    setCustomInvalidField(undefined);

    const body: components['schemas']['UpdateShareLinkInputBody'] = {
      label: label.trim(),
    };
    if (expiryChoice === 'never') {
      body.clear_expiration = true;
    } else if (expiryChoice !== 'keep') {
      if (expiryChoice === 'custom' && !timeValidRef.current) {
        focusCustomExpiryField(customFieldset.current, 'time');
        return;
      }
      const resolved = resolveExpiryISO(expiryChoice, customExpiry, dateTimePrefs.timezone);
      if (resolved.error) {
        setCustomError(resolved.error);
        setCustomInvalidField(resolved.invalidField);
        focusCustomExpiryField(customFieldset.current, resolved.invalidField);
        return;
      }
      body.expires_at = resolved.iso;
    }

    const password = value(new FormData(event.currentTarget), passwordName);
    if (password) body.password = password;
    if (link.password_protected && passwordChoice === 'remove') body.clear_password = true;

    setSaving(true);
    try {
      const updated = requireData(await apiClient.PATCH('/api/v1/shares/{id}', {
        params: { path: { id: link.id } },
        body,
      }));
      await onSaved(updated);
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : 'Could not update Share Link.');
      setSaving(false);
    }
  }

  return (
    <form className="share-edit-form" method="post" aria-label={`Edit ${shareLinkName(link)}`} onSubmit={(e) => void handleSubmit(e)}>
      <div className="account-field">
        <label htmlFor={labelID}>Link name</label>
        <input id={labelID} name="edit_label" maxLength={128} autoComplete="off"
          value={label} onChange={(e) => setLabel(e.currentTarget.value)} disabled={saving} />
      </div>
      <div className="account-field">
        <label htmlFor={expiryID}>Expiration</label>
        {maxHours > 0 && <small id={`${expiryID}-policy`}>Saving caps expiration at {shareLifetime(maxHours)} from now.</small>}
        <select id={expiryID} name="edit_expiration" value={expiryChoice} disabled={saving}
          aria-describedby={maxHours ? `${expiryID}-policy` : undefined}
          onChange={(e) => {
            const nextChoice = e.currentTarget.value as EditExpiryChoice;
            setExpiryChoice(nextChoice);
            if (nextChoice === 'custom' && !customTouchedRef.current) {
              setCustomExpiry(splitExpiryValue(link.expires_at, dateTimePrefs.timezone));
            }
            setError('');
            setCustomError('');
            setCustomInvalidField(undefined);
            timeValidRef.current = true;
          }}>
          <option value="keep">Keep current</option>
          <option value="never">{maxHours ? maximumLifetimeLabel(maxHours) : 'Never expires'}</option>
          <option value="1h">1 hour from now</option>
          <option value="24h">24 hours from now</option>
          <option value="7d">7 days from now</option>
          <option value="30d">30 days from now</option>
          <option value="custom">Custom date and time</option>
        </select>
      </div>
      {expiryChoice === 'custom' && (
        <ShareLinkCustomExpiryFields
          containerRef={customFieldset}
          value={customExpiry}
          timezone={dateTimePrefs.timezone}
          dateFormat={dateTimePrefs.dateFormat}
          timeFormat={dateTimePrefs.timeFormat}
          weekStart={dateTimePrefs.weekStart}
          disabled={saving}
          error={customError}
          invalidField={customInvalidField}
          dateName="edit_expires_at_date"
          timeName="edit_expires_at_time"
          dateTestID="share-edit-expiry-date"
          timeTestID="share-edit-expiry-time"
          onTimeValidityChange={(valid) => {
            timeValidRef.current = valid;
            if (!valid && customError) {
              setCustomError('');
              setCustomInvalidField(undefined);
            }
          }}
          onChange={(next) => {
            customTouchedRef.current = true;
            setCustomExpiry(next);
            if (customError) {
              setCustomError('');
              setCustomInvalidField(undefined);
            }
            if (error) setError('');
          }}
        />
      )}
      {link.password_protected && <div className="account-field">
        <label htmlFor={passwordChoiceID}>Password protection</label>
        <select id={passwordChoiceID} value={passwordChoice} disabled={saving}
          onChange={(event) => { setPasswordChoice(event.currentTarget.value); setPasswordInput(''); }}>
          <option value="keep">Keep current password</option>
          <option value="change">Change password</option>
          <option value="remove">Remove password</option>
        </select>
      </div>}
      {(!link.password_protected || passwordChoice === 'change') && <SharePasswordInput name={passwordName}
        label={link.password_protected ? 'New password' : 'Password (optional)'} required={link.password_protected}
        password={passwordInput} setPassword={setPasswordInput} disabled={saving} />}
      {error && <p className="drive-error" role="alert">{error}</p>}
      <div className="account-actions">
        <button type="submit" className="primary-button" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
        <button type="button" className="secondary-button" disabled={saving} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export function DriveShareDialog({ userID, item, close }: {
  userID: string;
  item: ShareableItem;
  close: () => void;
}) {
  return (
    <Dialog title={`Share ${item.name}`} testID="drive-share-dialog" variant="account" close={close}>
      <p className="muted">
        {item.kind === 'folder'
          ? 'Anyone with a Share Link can browse and download visible files in this folder without an Outpost account.'
          : 'Anyone with a Share Link can preview and download this file without an Outpost account.'}
      </p>
      {item.kind === 'file' && /\.(md|markdown)$/i.test(item.name) && (
        <p className="muted">To include local Note attachments, share a folder that contains the Note and its attachments.</p>
      )}
      <ShareLinkManager userID={userID} item={item} />
    </Dialog>
  );
}

export function TrashRevokeWarningDialog({ items, impact, busy, close, confirm }: {
  items: Item[];
  impact?: TrashImpact;
  busy: boolean;
  close: () => void;
  confirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const selectionLabel = items.length === 1 ? (items[0]?.name ?? 'this item') : `${items.length} selected items`;

  return (
    <Dialog title="Move to Trash and revoke Share Links?" testID="drive-trash-share-warning" variant="account"
      initialFocus={cancelRef}
      dirty={busy}
      close={() => {
        if (busy) return false;
        close();
      }}>
      {impact ? (
        <p>
          Moving <bdi>{selectionLabel}</bdi> to Trash will permanently revoke{' '}
          <strong>{impact.active_share_count} active {impact.active_share_count === 1 ? 'Share Link' : 'Share Links'}</strong> across{' '}
          {impact.affected_item_count} {impact.affected_item_count === 1 ? 'item' : 'items'}.
          Restoring items from Trash will keep them private.
        </p>
      ) : (
        <p>
          Could not verify active Share Links for <bdi>{selectionLabel}</bdi>. Moving items to Trash permanently
          revokes any active Share Links on them and their descendants. Restoring items from Trash will keep them private.
        </p>
      )}
      <div className="account-actions">
        <button ref={cancelRef} type="button" className="secondary-button" disabled={busy} onClick={close}>Cancel</button>
        <button type="button" className="primary-button" disabled={busy} onClick={confirm}>
          {busy ? 'Moving…' : 'Move to Trash'}
        </button>
      </div>
    </Dialog>
  );
}
