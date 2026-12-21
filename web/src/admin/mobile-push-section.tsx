/*
 * Admin -> General: Mobile push notifications section (separate from Web Push).
 *
 * Wired to GET /api/v1/admin/mobile-push, POST /api/v1/admin/mobile-push/enroll
 * (behind Step-up Re-authentication), PATCH /api/v1/admin/settings
 * (`mobile_push_enabled`), and live Admin SSE `mobile_push.updated` updates.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertOctagon,
  CheckCircle2,
  ExternalLink,
  Lock,
  Megaphone,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ActionError, useAction } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { profileQuery } from '../api/queries';
import { requireData } from '../api/result';
import { RelativeTime } from '../components/ui/relative-time';
import { showToast } from '../components/ui/toast';
import { subscribeAdminMobilePushUpdated } from './events';
import { adminMobilePushKey, useAdminMobilePush } from './mobile-push-queries';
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
  locked?: boolean;
  contact_email: string;
  contact_email_locked?: boolean;
  relay_instance_id?: string | null;
  using_custom_relay?: boolean;
  enrolled_at?: string | null;
  last_heartbeat_at?: string | null;
  revoked_at?: string | null;
  revoked_reason?: string | null;
  notices: MobilePushNotice[];
}

type MobilePushSectionBaseProps = {
  /** Pre-fills the optional contact email when no contact email is saved yet. */
  defaultContactEmail?: string;
  /** Optional custom enrollment handler (defaults to POST /api/v1/admin/mobile-push/enroll). */
  onEnroll?: (contactEmail: string) => Promise<void>;
  /** Optional custom toggle handler (defaults to PATCH /api/v1/admin/settings). */
  onToggleEnabled?: (enabled: boolean) => Promise<void>;
};

export type MobilePushSectionProps = MobilePushSectionBaseProps & (
  | {
      /** Signed-in Admin's user ID for live API queries, mutations, and SSE updates. */
      userID: string;
      /** Optional controlled state override. */
      state?: MobilePushState;
    }
  | {
      /** Optional user ID when controlled state is provided directly. */
      userID?: string;
      /** Controlled state override for unit tests or isolated rendering. */
      state: MobilePushState;
    }
);

const GENERIC_REVOKED_REASON_PATTERN =
  /^(?:instance has been revoked|instance access was revoked by the push relay)\.?$/i;

function formatRevokedReason(rawReason?: string | null): string | null {
  const trimmed = rawReason?.trim() ?? '';
  if (!trimmed || GENERIC_REVOKED_REASON_PATTERN.test(trimmed)) return null;
  return trimmed;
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
export function mobilePushStatusLabel(
  state: Pick<MobilePushState, 'status' | 'managed_by_config' | 'locked'>,
): string {
  if (state.status === 'revoked') return 'Revoked';
  if (state.managed_by_config || state.locked) return 'Managed by config';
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

export function MobilePushSection({
  userID,
  state: controlledState,
  defaultContactEmail,
  onEnroll,
  onToggleEnabled,
}: MobilePushSectionProps) {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const { data: profile } = useQuery(profileQuery);
  const liveQuery = useAdminMobilePush(userID ?? '', controlledState === undefined && Boolean(userID));
  const prefilledEmail = defaultContactEmail ?? profile?.email ?? '';

  const [emailInput, setEmailInput] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);

  const action = useAction();
  const headingID = useId();
  const emailID = useId();
  const emailHintID = useId();
  const emailErrorID = useId();
  const switchErrorID = useId();

  useEffect(() => {
    if (controlledState !== undefined || !userID) return;
    return subscribeAdminMobilePushUpdated({
      onReconnected() {
        void queryClient.invalidateQueries({ queryKey: adminMobilePushKey(userID) });
      },
      onUpdated(updated) {
        const key = adminMobilePushKey(userID);
        void queryClient.cancelQueries({ queryKey: key });
        queryClient.setQueryData(key, updated);
        void queryClient.invalidateQueries({ queryKey: ['admin', 'general', userID] });
        void queryClient.invalidateQueries({ queryKey: ['capabilities'] });
      },
    });
  }, [controlledState, queryClient, userID]);

  const currentState: MobilePushState | undefined = controlledState ?? liveQuery.data;

  if (!currentState) {
    return (
      <section
        id="mobile-push"
        className="admin-setting-rows admin-mobile-push"
        aria-labelledby={headingID}
        data-testid="admin-mobile-push-section"
      >
        <div className="mobile-push-header">
          <div className="mobile-push-heading-group">
            <h2 id={headingID}>Mobile push notifications</h2>
          </div>
        </div>
        {liveQuery.error ? (
          <ActionError error={liveQuery.error} />
        ) : (
          <p className="muted mobile-push-lead">Loading mobile push status…</p>
        )}
      </section>
    );
  }

  const isManaged = Boolean(currentState.managed_by_config || currentState.locked);
  const isContactEmailLocked = Boolean(currentState.contact_email_locked);
  const effectiveEmail = isContactEmailLocked
    ? currentState.contact_email
    : (emailInput ?? (currentState.contact_email || prefilledEmail));
  const statusLabel = mobilePushStatusLabel(currentState);
  const statusTone = mobilePushStatusTone(currentState);
  const notices = (currentState.notices ?? []).slice(0, MAX_OPERATOR_NOTICES);
  const specificRevokedReason = formatRevokedReason(currentState.revoked_reason);
  const isEnrolled = Boolean(currentState.relay_instance_id);
  const canToggle = !isManaged && currentState.status !== 'revoked' && isEnrolled;

  const handleEnrollSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isContactEmailLocked) {
      const validationError = validateContactEmail(effectiveEmail);
      if (validationError) {
        setEmailError(validationError);
        emailInputRef.current?.focus();
        return;
      }
    }
    setEmailError(null);
    const trimmedEmail = effectiveEmail.trim();
    void action.run(async () => {
      if (onEnroll) {
        await onEnroll(trimmedEmail);
      } else {
        try {
          await stepUp(async () => {
            const updated = requireData(
              await apiClient.POST('/api/v1/admin/mobile-push/enroll', {
                body: isContactEmailLocked ? {} : { contact_email: trimmedEmail },
              }),
            );
            if (userID) {
              const mobilePushKey = adminMobilePushKey(userID);
              await queryClient.cancelQueries({ queryKey: mobilePushKey });
              queryClient.setQueryData(mobilePushKey, updated);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['admin', 'general', userID] }),
                queryClient.invalidateQueries({ queryKey: ['capabilities'] }),
              ]);
            }
          });
        } catch (err) {
          if (userID) {
            void queryClient.invalidateQueries({ queryKey: adminMobilePushKey(userID) });
          }
          throw err;
        }
      }
      setEmailInput(null);
      showToast({ message: 'Mobile push notifications are on' });
    });
  };

  const handleToggle = (nextEnabled: boolean) => {
    void action.run(async () => {
      if (onToggleEnabled) {
        await onToggleEnabled(nextEnabled);
      } else {
        try {
          await stepUp(async () => {
            const updatedSettings = requireData(
              await apiClient.PATCH('/api/v1/admin/settings', {
                body: { mobile_push_enabled: nextEnabled },
              }),
            );
            if (userID) {
              const generalKey = ['admin', 'general', userID];
              const mobilePushKey = adminMobilePushKey(userID);
              await Promise.all([
                queryClient.cancelQueries({ queryKey: generalKey }),
                queryClient.cancelQueries({ queryKey: mobilePushKey }),
              ]);
              queryClient.setQueryData(generalKey, updatedSettings);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: mobilePushKey }),
                queryClient.invalidateQueries({ queryKey: ['capabilities'] }),
              ]);
            }
          });
        } catch (err) {
          if (userID) {
            void queryClient.invalidateQueries({ queryKey: adminMobilePushKey(userID) });
          }
          throw err;
        }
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
      data-status={isManaged && currentState.status !== 'revoked' ? 'managed_by_config' : currentState.status}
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
            {currentState.status !== 'revoked' && isManaged && (
              <Lock size={12} aria-hidden="true" />
            )}
            {currentState.status === 'enabled' && !isManaged && (
              <CheckCircle2 size={12} aria-hidden="true" />
            )}
            {currentState.status === 'disabled' && !isManaged && (
              <Smartphone size={12} aria-hidden="true" />
            )}
            {statusLabel}
          </span>
        </div>
        {isManaged && currentState.status === 'revoked' && (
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
              {specificRevokedReason && <> Reason: {specificRevokedReason}</>}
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
                : isManaged
                  ? currentState.status === 'enabled'
                    ? 'On (managed by server config). Weekly heartbeats stay active while enabled.'
                    : 'Off (managed by server config). Update your server config file or environment variables to enable it.'
                  : currentState.status === 'enabled'
                    ? 'On. Enrolled with the Push Relay; weekly heartbeats pause if you turn this off.'
                    : isEnrolled
                      ? 'Off. Paused on this server; your enrollment stays ready if you turn it back on.'
                      : 'Off. This Instance never contacts the Push Relay until you enable mobile push.'}
            </span>
            {currentState.status === 'enabled' && (currentState.last_heartbeat_at || currentState.using_custom_relay) && (
              <small className="muted">
                {currentState.last_heartbeat_at && (
                  <>
                    Last relay heartbeat <RelativeTime value={currentState.last_heartbeat_at} midSentence />
                    {currentState.using_custom_relay && ' · '}
                  </>
                )}
                {currentState.using_custom_relay && 'Custom relay configured'}
              </small>
            )}
            {isManaged && (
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

        {(currentState.status === 'enabled' || isManaged || currentState.status === 'revoked' || isEnrolled) && (
          <div className="admin-setting-row" data-testid="mobile-push-contact-summary-row">
            <dt>Contact email</dt>
            <dd className="admin-setting-value">
              <span>{currentState.contact_email || 'Not shared'}</span>
              <small className="muted">
                Optional address shared with the Push Relay operator for outages or policy updates.
              </small>
              {isContactEmailLocked && (
                <span className="admin-setting-badges">
                  <span className="admin-setting-badge">
                    <Lock size={12} aria-hidden="true" />
                    Managed by config
                  </span>
                </span>
              )}
            </dd>
          </div>
        )}
      </dl>

      {currentState.status === 'disabled' && !isManaged && !isEnrolled && (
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
            <div className="mobile-push-email-label-row">
              <label htmlFor={emailID}>Contact email (optional)</label>
              {isContactEmailLocked && (
                <span className="admin-setting-badge" data-testid="mobile-push-contact-email-managed-badge">
                  <Lock size={12} aria-hidden="true" />
                  Managed by config
                </span>
              )}
            </div>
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
              disabled={action.pending || isContactEmailLocked}
              aria-invalid={emailError ? 'true' : undefined}
              aria-describedby={emailDescribedBy}
              data-testid="mobile-push-contact-email-input"
              onChange={(event) => {
                setEmailInput(event.currentTarget.value);
                if (emailError) setEmailError(null);
              }}
              onBlur={() => {
                if (isContactEmailLocked) return;
                const err = validateContactEmail(effectiveEmail);
                setEmailError(err);
              }}
            />
            <small id={emailHintID} className="muted">
              {isContactEmailLocked
                ? 'Configured by your server config file or environment variables.'
                : 'Pre-filled from your admin account and completely optional. No verification email is sent; leave blank if you prefer not to share an address.'}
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

      {(currentState.status !== 'disabled' || isManaged || isEnrolled) && (
        <MobilePushPrivacyNotice compact />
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
