/*
 * Admin -> General: Mobile push notifications section (separate from Web Push).
 *
 * Screen-first prototype built on the real route and components so #1179 can
 * wire GET /api/v1/admin/mobile-push, POST /api/v1/admin/mobile-push/enroll,
 * and PATCH /api/v1/admin/settings without rewriting the UI.
 */
import { useQuery } from '@tanstack/react-query';
import {
  AlertOctagon,
  CheckCircle2,
  ExternalLink,
  Lock,
  Megaphone,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { ActionError, useAction } from '../account/controls';
import { profileQuery } from '../api/queries';
import { RelativeTime } from '../components/ui/relative-time';
import { showToast } from '../components/ui/toast';
import './mobile-push-section.css';

export type MobilePushStatus = 'disabled' | 'enabled' | 'revoked';

export interface MobilePushNotice {
  id: string;
  text: string;
  published_at: string;
}

export interface MobilePushState {
  status: MobilePushStatus;
  managed_by_config: boolean;
  contact_email: string;
  relay_instance_id?: string | null;
  using_custom_relay?: boolean;
  last_heartbeat_at?: string | null;
  revoked_at?: string | null;
  revoked_reason?: string | null;
  notices: MobilePushNotice[];
}

export interface MobilePushSectionProps {
  /** Controlled state from the live Admin API once wired by #1179. */
  state?: MobilePushState;
  /** Pre-fills the optional contact email when no contact email is saved yet. */
  defaultContactEmail?: string;
  /** Called on one-click enrollment with the optional contact email. */
  onEnroll?: (contactEmail: string) => Promise<void>;
  /** Called when toggling an already-enrolled Instance on or off. */
  onToggleEnabled?: (enabled: boolean) => Promise<void>;
}

export const PUSH_RELAY_TERMS_URL =
  'https://github.com/tumbleweedlabs/outpost/blob/main/docs/push-relay-terms.md';

export const MAX_CONTACT_EMAIL_LENGTH = 254;
export const MAX_OPERATOR_NOTICES = 5;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validates the optional contact email. Blank is always valid. */
export function validateContactEmail(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_CONTACT_EMAIL_LENGTH) {
    return `Contact email must be ${MAX_CONTACT_EMAIL_LENGTH} characters or fewer.`;
  }
  if (!EMAIL_PATTERN.test(trimmed)) {
    return 'Enter a valid email address, or leave this field blank.';
  }
  return null;
}

/** Plain-language status label for the current mobile push state. */
export function mobilePushStatusLabel(state: Pick<MobilePushState, 'status' | 'managed_by_config'>): string {
  if (state.status === 'revoked') return 'Revoked';
  if (state.managed_by_config) return 'Managed by config';
  return state.status === 'enabled' ? 'Enabled' : 'Disabled';
}

/** Visual tone for the status badge. */
export function mobilePushStatusTone(
  state: Pick<MobilePushState, 'status' | 'managed_by_config'>,
): 'ok' | 'danger' | 'neutral' {
  if (state.status === 'revoked') return 'danger';
  if (state.status === 'enabled') return 'ok';
  return 'neutral';
}

type PrototypePreset = 'disabled' | 'enabled' | 'enabled_with_notice' | 'revoked' | 'managed_by_config';

function buildPrototypeState(preset: PrototypePreset, adminEmail: string): MobilePushState {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  switch (preset) {
    case 'enabled':
      return {
        status: 'enabled',
        managed_by_config: false,
        contact_email: adminEmail,
        relay_instance_id: 'rly_01j9example8instance4id',
        using_custom_relay: false,
        last_heartbeat_at: twoHoursAgo,
        notices: [],
      };
    case 'enabled_with_notice':
      return {
        status: 'enabled',
        managed_by_config: false,
        contact_email: adminEmail,
        relay_instance_id: 'rly_01j9example8instance4id',
        using_custom_relay: false,
        last_heartbeat_at: twoHoursAgo,
        notices: [
          {
            id: 'notice-2026-12-maintenance',
            text: 'Scheduled maintenance on Sunday 03:00–03:15 UTC. Mobile push notifications may be delayed by a few minutes; no action is required on your server.',
            published_at: oneDayAgo,
          },
        ],
      };
    case 'revoked':
      return {
        status: 'revoked',
        managed_by_config: false,
        contact_email: adminEmail,
        relay_instance_id: 'rly_01j9example8instance4id',
        using_custom_relay: false,
        last_heartbeat_at: oneDayAgo,
        revoked_at: twoHoursAgo,
        revoked_reason: 'Repeated rate-limit violations from this Instance ID.',
        notices: [],
      };
    case 'managed_by_config':
      return {
        status: 'enabled',
        managed_by_config: true,
        contact_email: adminEmail,
        relay_instance_id: 'rly_01j9example8instance4id',
        using_custom_relay: false,
        last_heartbeat_at: twoHoursAgo,
        notices: [],
      };
    case 'disabled':
    default:
      return {
        status: 'disabled',
        managed_by_config: false,
        contact_email: adminEmail,
        relay_instance_id: null,
        using_custom_relay: false,
        last_heartbeat_at: null,
        notices: [],
      };
  }
}

export function MobilePushSection({
  state: controlledState,
  defaultContactEmail,
  onEnroll,
  onToggleEnabled,
}: MobilePushSectionProps) {
  const { data: profile } = useQuery(profileQuery);
  const prefilledEmail = defaultContactEmail ?? profile?.email ?? '';
  const isPrototype = controlledState === undefined;

  const [prototypeState, setPrototypeState] = useState<MobilePushState>(() =>
    buildPrototypeState('disabled', prefilledEmail),
  );
  const [preset, setPreset] = useState<PrototypePreset>('disabled');
  const [emailInput, setEmailInput] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);

  const action = useAction();
  const headingID = useId();
  const emailID = useId();
  const emailHintID = useId();
  const emailErrorID = useId();
  const switchErrorID = useId();

  const currentState = controlledState ?? prototypeState;
  const effectiveEmail = emailInput ?? (currentState.contact_email || prefilledEmail);
  const statusLabel = mobilePushStatusLabel(currentState);
  const statusTone = mobilePushStatusTone(currentState);
  const notices = currentState.notices.slice(0, MAX_OPERATOR_NOTICES);
  const isEnrolled = Boolean(currentState.relay_instance_id);
  const canToggle = !currentState.managed_by_config && currentState.status !== 'revoked' && isEnrolled;

  const applyPreset = (next: PrototypePreset) => {
    setPreset(next);
    setEmailError(null);
    setEmailInput(null);
    setPrototypeState(buildPrototypeState(next, prefilledEmail));
  };

  const handleEnrollSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validationError = validateContactEmail(effectiveEmail);
    if (validationError) {
      setEmailError(validationError);
      emailInputRef.current?.focus();
      return;
    }
    setEmailError(null);
    const trimmedEmail = effectiveEmail.trim();
    void action.run(async () => {
      if (onEnroll) {
        await onEnroll(trimmedEmail);
      } else {
        setPreset('enabled');
        setPrototypeState((prev) => ({
          ...prev,
          status: 'enabled',
          managed_by_config: false,
          contact_email: trimmedEmail,
          relay_instance_id: prev.relay_instance_id ?? 'rly_01j9example8instance4id',
          last_heartbeat_at: new Date().toISOString(),
          revoked_at: null,
          revoked_reason: null,
        }));
      }
      showToast({ message: 'Mobile push notifications are on' });
    });
  };

  const handleToggle = (nextEnabled: boolean) => {
    void action.run(async () => {
      if (onToggleEnabled) {
        await onToggleEnabled(nextEnabled);
      } else {
        setPreset(nextEnabled ? 'enabled' : 'disabled');
        setPrototypeState((prev) => ({
          ...prev,
          status: nextEnabled ? 'enabled' : 'disabled',
          last_heartbeat_at: nextEnabled ? new Date().toISOString() : prev.last_heartbeat_at,
        }));
      }
      showToast({
        message: nextEnabled
          ? 'Mobile push notifications are on'
          : 'Mobile push notifications are off',
      });
    });
  };

  const emailDescribedBy = [emailHintID, emailError ? emailErrorID : null]
    .filter(Boolean)
    .join(' ');

  return (
    <section
      id="mobile-push"
      className="admin-setting-rows admin-mobile-push"
      aria-labelledby={headingID}
      data-testid="admin-mobile-push-section"
      data-status={currentState.managed_by_config && currentState.status !== 'revoked' ? 'managed_by_config' : currentState.status}
    >
      <div className="mobile-push-header">
        <div className="mobile-push-heading-group">
          <h2 id={headingID}>Mobile push notifications</h2>
          <span
            className="mobile-push-status-pill"
            data-tone={statusTone}
            data-testid="mobile-push-status-badge"
          >
            {currentState.status === 'revoked' && <AlertOctagon size={12} aria-hidden="true" />}
            {currentState.status !== 'revoked' && currentState.managed_by_config && (
              <Lock size={12} aria-hidden="true" />
            )}
            {currentState.status === 'enabled' && !currentState.managed_by_config && (
              <CheckCircle2 size={12} aria-hidden="true" />
            )}
            {currentState.status === 'disabled' && !currentState.managed_by_config && (
              <Smartphone size={12} aria-hidden="true" />
            )}
            {statusLabel}
          </span>
        </div>
        {currentState.managed_by_config && currentState.status === 'revoked' && (
          <span className="admin-setting-badge" data-testid="mobile-push-managed-badge">
            <Lock size={12} aria-hidden="true" />
            Managed by config
          </span>
        )}
      </div>

      <p className="muted mobile-push-lead">
        Delivers wake-up pings to the Outpost iOS and Android apps through the zero-content Push Relay so new mail and reminders arrive when the app is closed. Controlled separately from browser Web Push.
      </p>

      {currentState.status === 'revoked' && (
        <div
          className="mobile-push-banner"
          data-tone="danger"
          role="alert"
          data-testid="mobile-push-revoked-banner"
        >
          <AlertOctagon size={17} aria-hidden="true" />
          <div className="mobile-push-banner-body">
            <strong>Mobile push access was revoked by the Push Relay</strong>
            <p>
              This Instance stopped retrying mobile push deliveries and will not automatically re-enroll.
              {currentState.revoked_reason && <> Reason: {currentState.revoked_reason}</>}
            </p>
            <p className="mobile-push-banner-meta">
              {currentState.revoked_at && (
                <>
                  Revoked <RelativeTime value={currentState.revoked_at} midSentence /> ·{' '}
                </>
              )}
              <a
                href={PUSH_RELAY_TERMS_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="mobile-push-terms-link"
              >
                Push Relay terms
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </p>
          </div>
        </div>
      )}

      {notices.length > 0 && (
        <div
          className="mobile-push-notices"
          role="status"
          aria-label="Push Relay operator notices"
          data-testid="mobile-push-operator-notices"
        >
          {notices.map((notice) => (
            <div
              key={notice.id}
              className="mobile-push-banner"
              data-tone="info"
              data-testid="mobile-push-operator-notice"
            >
              <Megaphone size={16} aria-hidden="true" />
              <div className="mobile-push-banner-body">
                <div className="mobile-push-banner-heading">
                  <strong>Push Relay notice</strong>
                  {notice.published_at && (
                    <span className="mobile-push-banner-meta">
                      <RelativeTime value={notice.published_at} />
                    </span>
                  )}
                </div>
                <p className="mobile-push-notice-text">{notice.text}</p>
              </div>
            </div>
          ))}
        </div>
      )}

      <dl>
        <div className="admin-setting-row" data-testid="mobile-push-state-row">
          <dt>Status</dt>
          <dd className="admin-setting-value">
            <span>
              {currentState.status === 'revoked'
                ? 'Revoked. Mobile push deliveries are halted; mobile apps fall back to local reminder alerts.'
                : currentState.managed_by_config
                  ? currentState.status === 'enabled'
                    ? 'On (managed by server config). Weekly heartbeats stay active while enabled.'
                    : 'Off (managed by server config). Update your server config file or environment variables to enable it.'
                  : currentState.status === 'enabled'
                    ? 'On. Enrolled with the Push Relay; weekly heartbeats pause if you turn this off.'
                    : isEnrolled
                      ? 'Off. Paused on this server; your enrollment stays ready if you turn it back on.'
                      : 'Off. This Instance never contacts the Push Relay until you enable mobile push.'}
            </span>
            {currentState.status === 'enabled' && currentState.last_heartbeat_at && (
              <small className="muted">
                Last relay heartbeat <RelativeTime value={currentState.last_heartbeat_at} midSentence />
                {currentState.using_custom_relay && ' · Custom relay configured'}
              </small>
            )}
            {currentState.managed_by_config && (
              <span className="admin-setting-badges">
                <span className="admin-setting-badge">
                  <Lock size={12} aria-hidden="true" />
                  Managed by config
                </span>
              </span>
            )}
          </dd>
          {canToggle && (
            <dd className="admin-setting-action">
              <label className="admin-switch">
                <input
                  type="checkbox"
                  role="switch"
                  data-testid="mobile-push-switch"
                  checked={currentState.status === 'enabled'}
                  disabled={action.pending}
                  aria-describedby={switchErrorID}
                  onChange={(event) => handleToggle(event.currentTarget.checked)}
                />
                <span className="sr-only">Mobile push notifications</span>
              </label>
              <span id={switchErrorID}>
                <ActionError error={action.error} />
              </span>
            </dd>
          )}
        </div>

        {(currentState.status === 'enabled' || currentState.managed_by_config || currentState.status === 'revoked') && (
          <div className="admin-setting-row" data-testid="mobile-push-contact-summary-row">
            <dt>Contact email</dt>
            <dd className="admin-setting-value">
              <span>{currentState.contact_email || 'Not shared'}</span>
              <small className="muted">
                Optional address shared with the Push Relay operator for outages or policy updates.
              </small>
            </dd>
          </div>
        )}
      </dl>

      {currentState.status === 'disabled' && !currentState.managed_by_config && !isEnrolled && (
        <form
          className="mobile-push-enroll-form"
          method="post"
          action="/api/v1/admin/mobile-push/enroll"
          aria-labelledby={headingID}
          noValidate
          data-testid="mobile-push-enroll-form"
          onSubmit={handleEnrollSubmit}
        >
          <div className="account-field mobile-push-email-field">
            <label htmlFor={emailID}>Contact email (optional)</label>
            <input
              ref={emailInputRef}
              id={emailID}
              name="contact_email"
              type="email"
              maxLength={MAX_CONTACT_EMAIL_LENGTH}
              autoComplete="email"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="done"
              value={effectiveEmail}
              disabled={action.pending}
              aria-invalid={emailError ? 'true' : undefined}
              aria-describedby={emailDescribedBy}
              data-testid="mobile-push-contact-email-input"
              onChange={(event) => {
                setEmailInput(event.currentTarget.value);
                if (emailError) setEmailError(null);
              }}
              onBlur={() => {
                const err = validateContactEmail(effectiveEmail);
                setEmailError(err);
              }}
            />
            <small id={emailHintID} className="muted">
              Pre-filled from your admin account and completely optional. No verification email is sent; leave blank if you prefer not to share an address.
            </small>
            {emailError && (
              <p
                id={emailErrorID}
                role="alert"
                className="inline-error mobile-push-field-error"
                data-testid="mobile-push-contact-email-error"
              >
                {emailError}
              </p>
            )}
          </div>

          <MobilePushPrivacyNotice />

          <ActionError error={action.error} />

          <div className="mobile-push-enroll-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={action.pending}
              data-testid="mobile-push-enable-button"
            >
              {action.pending ? 'Enabling mobile push…' : 'Enable mobile push'}
            </button>
          </div>
        </form>
      )}

      {(currentState.status !== 'disabled' || currentState.managed_by_config || isEnrolled) && (
        <MobilePushPrivacyNotice compact />
      )}

      {isPrototype && (
        <details className="mobile-push-preview" data-testid="mobile-push-prototype-preview">
          <summary>Prototype preview: switch state</summary>
          <div className="mobile-push-preview-buttons" role="group" aria-label="Preview mobile push states">
            {(
              [
                ['disabled', 'Disabled'],
                ['enabled', 'Enabled'],
                ['enabled_with_notice', 'Enabled + notice'],
                ['revoked', 'Revoked'],
                ['managed_by_config', 'Managed by config'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="secondary-button mobile-push-preview-button"
                aria-pressed={preset === key}
                onClick={() => applyPreset(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

/**
 * Plain-English privacy disclosure listing verbatim every field stored by the
 * Push Relay (including platform and app_id) and what it never stores or logs.
 */
function MobilePushPrivacyNotice({ compact = false }: { compact?: boolean }) {
  return (
    <div
      className="mobile-push-privacy"
      data-compact={compact || undefined}
      data-testid="mobile-push-privacy-notice"
    >
      <div className="mobile-push-privacy-header">
        <ShieldCheck size={16} aria-hidden="true" />
        <h3>What the Push Relay stores — and never sees</h3>
      </div>

      <div className="mobile-push-privacy-columns">
        <div className="mobile-push-privacy-group">
          <h4>Stored by the Push Relay</h4>
          <ul>
            <li>Opaque Instance ID and Ed25519 public signing key</li>
            <li>Optional contact email (only if you provide one)</li>
            <li>Outpost version, last-seen time, and aggregate counters</li>
            <li>
              Hashed device token bindings mapped to your Instance ID, <code>platform</code>,{' '}
              <code>app_id</code>, device public key, key counter, challenge state, and activity
              timestamp (pruned after 90 days inactive)
            </li>
          </ul>
        </div>

        <div className="mobile-push-privacy-group">
          <h4>Never stored or logged</h4>
          <ul>
            <li>Notification content (no senders, subjects, bodies, or event/task titles)</li>
            <li>User identities, account emails, or Workspace IDs</li>
            <li>Instance URLs or hostnames</li>
            <li>Raw device push tokens</li>
            <li>Client IP addresses (used in memory only for rate limiting, never logged)</li>
          </ul>
        </div>
      </div>

      <p className="mobile-push-privacy-footer">
        Quiet Instances without heartbeats are pruned after 30 days.{' '}
        <a
          href={PUSH_RELAY_TERMS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="mobile-push-terms-link"
          data-testid="mobile-push-terms-link"
        >
          Read Push Relay terms
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      </p>
    </div>
  );
}
