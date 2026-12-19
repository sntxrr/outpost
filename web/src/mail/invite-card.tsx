import {
  CalendarCheck,
  CalendarClock,
  CalendarDays,
  CalendarX2,
  Check,
  Link2,
  MapPin,
  ShieldAlert,
  TriangleAlert,
  User,
  X,
} from 'lucide-react';
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { components } from '../api/schema';
import type { CounterProposalPayload } from '../calendar/counter-proposal';

const CounterProposalForm = lazy(() =>
  import('../calendar/counter-proposal-form').then((mod) => ({ default: mod.CounterProposalForm })),
);
import { EventUrlText, JoinMeetingButton, LinkedText } from '../calendar/event-links';
import { findMeetingLink, safeHttpURL } from '../calendar/links';
import {
  formatMediumDate,
  formatTime,
  resolveTimeZone,
  toDayKey,
  useDateTimePreferences,
  type DateTimePrefsInput,
} from '../lib/date-time';
import './invite-card.css';

/** What the invite card shows, as the invitation API returns it. */
export type InvitationView = components['schemas']['MailInvitation'];

export type Answer = 'accepted' | 'tentative' | 'declined';

/** A local, writable Calendar a new invitation can be saved in. */
export interface InviteCalendarChoice {
  id: string;
  name: string;
}

const answers: { status: Answer; label: string }[] = [
  { status: 'accepted', label: 'Accept' },
  { status: 'tentative', label: 'Maybe' },
  { status: 'declined', label: 'Decline' },
];

const replyVerbs: Record<string, string> = {
  accepted: 'accepted',
  tentative: 'said maybe to',
  declined: 'declined',
  needs_action: 'has not answered',
};

/** Shows a time range in the User's time zone. All-day ends are exclusive. */
export function formatInvitationTime(
  start: string,
  end: string,
  allDay: boolean,
  zone?: string,
  prefs?: DateTimePrefsInput,
): string {
  const effectivePrefs: DateTimePrefsInput = zone ? { ...prefs, timezone: zone } : (prefs ?? {});
  if (allDay) {
    const startDay = start.slice(0, 10);
    const endDay = end ? end.slice(0, 10) : '';
    const last = endDay
      ? new Date(Date.parse(endDay + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10)
      : startDay;
    const startText = formatMediumDate(startDay, effectivePrefs);
    return last > startDay
      ? `${startText} – ${formatMediumDate(last, effectivePrefs)} · All day`
      : `${startText} · All day`;
  }
  // A floating time (no Z or offset) stays unshifted in date-time.ts;
  // an instant with Z/offset is projected into effectivePrefs.timezone.
  const startDate = formatMediumDate(start, effectivePrefs);
  const startTime = formatTime(start, effectivePrefs);
  if (!end) return `${startDate} · ${startTime}`;
  const endDate = formatMediumDate(end, effectivePrefs);
  const endTime = formatTime(end, effectivePrefs);
  const sameDay = toDayKey(start, effectivePrefs) === toDayKey(end, effectivePrefs);
  return sameDay
    ? `${startDate} · ${startTime} – ${endTime}`
    : `${startDate} ${startTime} – ${endDate} ${endTime}`;
}

function partyLabel(party: { name?: string; address: string }) {
  return party.name ? `${party.name} <${party.address}>` : party.address;
}

export interface InviteCardState {
  kind: string;
  choosing: boolean;
  noCalendar: boolean;
  canAnswer: boolean;
  canCounter: boolean;
  showCounterButton: boolean;
  counterBlockedNote?: string;
  canApply: boolean;
  applyLabel: string;
  autoAppliedLabel?: string;
  canAcceptCounter: boolean;
  canDeclineCounter: boolean;
  counterDecisionLabel?: string;
  counterOutdated: boolean;
  occurrenceIndicator: boolean;
  responseNote?: string;
  untrustedWarning?: string;
}

/** Derives UI state, action availability, and guidance copy for a Mail invitation card. */
export function getInviteCardState(
  invitation: InvitationView,
  calendars: readonly InviteCalendarChoice[] = [],
): InviteCardState {
  const { method } = invitation;
  const cancelled = method === 'cancel';
  const choosing = method === 'request' && !invitation.saved && (invitation.can_reply || invitation.can_counter);
  const noCalendar = choosing && calendars.length === 0;
  const canAnswer = method === 'request' && invitation.can_reply && !noCalendar;
  const canCounter = method === 'request' && invitation.can_counter && !noCalendar;
  const showCounterButton =
    method === 'request' && (canCounter || Boolean(invitation.counter_blocked_reason) || (noCalendar && invitation.can_counter));
  const kind = cancelled
    ? 'Cancelled event'
    : method === 'reply'
      ? 'Answer to your invitation'
      : method === 'counter'
        ? 'New time proposed'
        : method === 'declinecounter'
          ? 'Time proposal declined'
          : invitation.state === 'newer' && invitation.saved
            ? 'Updated invitation'
            : 'Invitation';
  const applyLabel = cancelled
    ? 'Remove from Calendar'
    : method === 'reply'
      ? 'Update guest list'
      : 'Update event';
  const autoAppliedLabel = invitation.auto_applied
    ? cancelled
      ? 'Removed automatically from your Calendar'
      : method === 'reply'
        ? 'Guest list updated automatically'
        : method === 'request'
          ? 'Updated automatically on your Calendar'
          : undefined
    : undefined;

  let responseNote: string | undefined;
  if (method === 'request') {
    if (!invitation.can_reply && invitation.reply_blocked_reason) {
      responseNote = invitation.reply_blocked_reason;
    } else if (noCalendar) {
      responseNote = 'Add a Calendar that isn’t synced or read-only to save email invitations and answer them.';
    } else if (invitation.saved?.synced && invitation.can_reply) {
      responseNote = invitation.occurrence
        ? 'Your answer for this occurrence goes through your synced Calendar.'
        : 'Your answer goes through your synced Calendar.';
    } else if (invitation.occurrence && canAnswer) {
      responseNote = 'Your answer applies to this occurrence only.';
    }
  }

  let counterBlockedNote: string | undefined;
  if (
    method === 'request' &&
    !canCounter &&
    !noCalendar &&
    invitation.counter_blocked_reason &&
    invitation.counter_blocked_reason !== responseNote
  ) {
    counterBlockedNote = invitation.counter_blocked_reason;
  }

  const counterDecisionLabel =
    method === 'counter' && invitation.counter_decision === 'accepted'
      ? 'Accepted new time'
      : method === 'counter' && invitation.counter_decision === 'declined'
        ? 'Declined proposal'
        : undefined;

  const canAcceptCounter = method === 'counter' && !invitation.counter_decision && invitation.can_accept_counter;
  const canDeclineCounter = method === 'counter' && !invitation.counter_decision && invitation.can_decline_counter;
  const counterOutdated =
    method === 'counter' &&
    !invitation.counter_decision &&
    invitation.trusted &&
    Boolean(invitation.saved) &&
    !canAcceptCounter &&
    !canDeclineCounter &&
    invitation.state === 'outdated';

  let untrustedWarning: string | undefined;
  if (!invitation.trusted) {
    if (method === 'request') {
      if (invitation.state === 'newer' && invitation.saved) {
        untrustedWarning = 'This update isn’t from the event’s organizer. Answering keeps the event as it is in your Calendar.';
      }
    } else if (method === 'counter') {
      untrustedWarning = 'This message isn’t from the guest who proposed the new time, so it can’t change your Calendar.';
    } else if (method === 'declinecounter') {
      untrustedWarning = 'This message isn’t from the event’s organizer, so it may not be genuine.';
    } else {
      untrustedWarning = 'This message isn’t from the event’s organizer, so it can’t change your Calendar.';
    }
  }

  return {
    kind,
    choosing,
    noCalendar,
    canAnswer,
    canCounter,
    showCounterButton,
    counterBlockedNote,
    canApply: invitation.can_apply,
    applyLabel,
    autoAppliedLabel,
    canAcceptCounter,
    canDeclineCounter,
    counterDecisionLabel,
    counterOutdated,
    occurrenceIndicator: invitation.occurrence,
    responseNote,
    untrustedWarning,
  };
}

export function InviteCard({
  invitation,
  userID,
  timezone,
  calendars = [],
  calendarID = '',
  onCalendarChange,
  pending = false,
  error,
  statusMessage,
  onRespond,
  onApply,
  onCounter,
  onAcceptCounter,
  onDeclineCounter,
}: {
  invitation: InvitationView;
  userID?: string;
  timezone?: string;
  /** Calendars a new invitation can be saved in. */
  calendars?: InviteCalendarChoice[];
  calendarID?: string;
  onCalendarChange?: (id: string) => void;
  pending?: boolean;
  error?: string;
  statusMessage?: string;
  onRespond?: (status: Answer) => void;
  onApply?: () => void;
  onCounter?: (payload: CounterProposalPayload, callbacks?: { onSuccess?: () => void }) => void;
  onAcceptCounter?: () => void;
  onDeclineCounter?: (comment: string, callbacks?: { onSuccess?: () => void }) => void;
}) {
  const id = useId();
  const counterFormID = `${id}-counter-form`;
  const counterBlockedID = `${id}-counter-blocked`;
  const declineFormID = `${id}-decline-form`;
  const declineHeadingID = `${id}-decline-heading`;
  const declineNoteID = `${id}-decline-note`;

  const proposeButtonRef = useRef<HTMLButtonElement>(null);
  const declineButtonRef = useRef<HTMLButtonElement>(null);
  const declineNoteRef = useRef<HTMLTextAreaElement>(null);
  const decisionRef = useRef<HTMLParagraphElement>(null);
  const returnFocusAfterProposeRef = useRef(false);
  const focusDecisionRef = useRef(false);

  const [proposing, setProposing] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [declineComment, setDeclineComment] = useState('');

  useEffect(() => {
    if (declining) {
      declineNoteRef.current?.focus();
    }
  }, [declining]);

  useLayoutEffect(() => {
    if (!proposing && returnFocusAfterProposeRef.current) {
      returnFocusAfterProposeRef.current = false;
      proposeButtonRef.current?.focus();
    }
  }, [proposing]);

  useLayoutEffect(() => {
    if (invitation.counter_decision && focusDecisionRef.current) {
      focusDecisionRef.current = false;
      decisionRef.current?.focus();
    }
  }, [invitation.counter_decision]);

  const dateTimePrefs = useDateTimePreferences(userID);
  const effectivePrefs = useMemo(
    () => (timezone ? { ...dateTimePrefs, timezone: resolveTimeZone(timezone, dateTimePrefs.timezone) } : dateTimePrefs),
    [dateTimePrefs, timezone],
  );
  const zone = effectivePrefs.timezone;
  const { method } = invitation;
  const cancelled = method === 'cancel';
  const isCounter = method === 'counter';
  const isDeclineCounter = method === 'declinecounter';
  const when = invitation.start
    ? formatInvitationTime(invitation.start, invitation.end, invitation.all_day, zone, effectivePrefs)
    : '';
  const hasProposedTime = isCounter && Boolean(invitation.proposed_start);
  const proposedWhen = hasProposedTime
    ? formatInvitationTime(invitation.proposed_start!, invitation.proposed_end ?? '', invitation.proposed_all_day, zone, effectivePrefs)
    : '';
  const proposedTimeDiffers =
    hasProposedTime &&
    (invitation.start !== invitation.proposed_start ||
      invitation.end !== (invitation.proposed_end ?? '') ||
      invitation.all_day !== invitation.proposed_all_day);
  const showOriginalTime = hasProposedTime && Boolean(invitation.start) && (Boolean(invitation.saved) || proposedTimeDiffers);
  const strikeOriginalTime = showOriginalTime && proposedTimeDiffers && invitation.counter_decision !== 'declined';

  const join = cancelled || isDeclineCounter ? undefined : findMeetingLink(invitation);
  const urlHref = safeHttpURL(invitation.url);
  const showUrl = Boolean(invitation.url) && (!join || urlHref !== join.href);
  const clashes = invitation.clashes ?? [];
  const rawChanges = invitation.changes ?? [];
  const changes = isCounter
    ? rawChanges.filter((c) => c.field !== 'start' && c.field !== 'end' && c.field !== 'timezone')
    : rawChanges;
  const state = getInviteCardState(invitation, calendars);
  const showProposeForm = proposing && state.canCounter;
  const showDeclineForm = declining && state.canDeclineCounter;

  function handleDeclineSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !state.canDeclineCounter) return;
    focusDecisionRef.current = true;
    onDeclineCounter?.(declineComment.trim(), {
      onSuccess: () => {
        setDeclining(false);
        setDeclineComment('');
      },
    });
  }

  return (
    <section
      className="mail-invite-card"
      aria-labelledby={id}
      data-method={method}
      data-occurrence={state.occurrenceIndicator ? 'true' : undefined}
      data-testid="mail-invite-card"
    >
      <header className="mail-invite-header">
        {cancelled || isDeclineCounter ? (
          <CalendarX2 size={18} aria-hidden="true" />
        ) : isCounter ? (
          <CalendarClock size={18} aria-hidden="true" />
        ) : (
          <CalendarDays size={18} aria-hidden="true" />
        )}
        <div className="mail-invite-title">
          <div className="mail-invite-kind-row">
            <p className="mail-invite-kind">{state.kind}</p>
            {state.occurrenceIndicator && (
              <span className="mail-invite-occurrence" data-testid="mail-invite-occurrence-badge">
                One occurrence
              </span>
            )}
          </div>
          <h3 id={id}>{invitation.summary || '(No title)'}</h3>
        </div>
      </header>

      {method === 'reply' && invitation.replier && (
        <p className="mail-invite-reply">
          {partyLabel(invitation.replier)} {replyVerbs[invitation.replier.status ?? ''] ?? 'answered'}{' '}
          {invitation.occurrence ? 'one occurrence of this event.' : 'this event.'}
        </p>
      )}

      {isCounter && invitation.replier && (
        <p className="mail-invite-reply">
          {partyLabel(invitation.replier)}{' '}
          {invitation.replier.status === 'declined'
            ? 'declined the original time and proposed a new time for '
            : invitation.replier.status === 'tentative'
              ? 'said maybe to the original time and proposed a new time for '
              : 'proposed a new time for '}
          {invitation.occurrence ? 'one occurrence of this event.' : 'this event.'}
        </p>
      )}

      <dl className="mail-invite-details">
        {hasProposedTime ? (
          <>
            {showOriginalTime && (
              <>
                <dt>Original time</dt>
                <dd
                  className="mail-invite-original-time"
                  data-superseded={strikeOriginalTime ? 'true' : undefined}
                  data-testid="mail-invite-original-time"
                >
                  <time dateTime={invitation.start}>{when}</time>
                  {invitation.recurrence_summary && <span className="muted"> · {invitation.recurrence_summary}</span>}
                </dd>
              </>
            )}
            <dt>Proposed time</dt>
            <dd className="mail-invite-proposed-time" data-testid="mail-invite-proposed-time">
              <time dateTime={invitation.proposed_start}>{proposedWhen}</time>
            </dd>
          </>
        ) : (
          when && (
            <>
              <dt>{isDeclineCounter ? 'Original time' : 'When'}</dt>
              <dd data-testid={isDeclineCounter ? 'mail-invite-original-time' : undefined}>
                <time dateTime={invitation.start}>{when}</time>
                {invitation.recurrence_summary && <span className="muted"> · {invitation.recurrence_summary}</span>}
              </dd>
            </>
          )
        )}
        {invitation.location && (
          <>
            <dt>
              <MapPin size={14} aria-hidden="true" />
              <span className="sr-only">Where</span>
            </dt>
            <dd>
              <LinkedText text={invitation.location} />
            </dd>
          </>
        )}
        {showUrl && invitation.url && (
          <>
            <dt>
              <Link2 size={14} aria-hidden="true" />
              <span className="sr-only">Link</span>
            </dt>
            <dd>
              <EventUrlText value={invitation.url} />
            </dd>
          </>
        )}
        {invitation.organizer.address && (
          <>
            <dt>
              <User size={14} aria-hidden="true" />
              <span className="sr-only">Organizer</span>
            </dt>
            <dd>{partyLabel(invitation.organizer)}</dd>
          </>
        )}
      </dl>

      {(isCounter || isDeclineCounter) && invitation.comment && (
        <div className="mail-invite-comment" data-testid="mail-invite-comment">
          <p className="mail-invite-comment-label">{isCounter ? 'Guest note' : 'Organizer note'}</p>
          <p className="mail-invite-comment-body">{invitation.comment}</p>
        </div>
      )}

      {join && (
        <div className="mail-invite-join">
          <JoinMeetingButton href={join.href} />
        </div>
      )}

      {invitation.description && (
        <p className="mail-invite-description">
          <LinkedText text={invitation.description} />
        </p>
      )}

      {clashes.length > 0 && (
        <p className="mail-invite-clash" data-testid="mail-invite-clash">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>
            {isCounter ? 'Proposed time clashes with ' : 'Clashes with '}
            {clashes
              .map((c) => `${c.summary || '(No title)'} (${formatInvitationTime(c.start, c.end, c.all_day, effectivePrefs.timezone, effectivePrefs)})`)
              .join(', ')}
          </span>
        </p>
      )}

      {changes.length > 0 && (
        <div className="mail-invite-changes">
          <p>What changed</p>
          <ul aria-label="What changed">
            {changes.map((c) => (
              <li key={c.field}>
                <span className="mail-invite-change-label">{c.label}:</span> <del>{c.local || 'None'}</del>{' '}
                <ins>{c.remote || 'None'}</ins>
              </li>
            ))}
          </ul>
        </div>
      )}

      {state.untrustedWarning && (
        <p className="mail-invite-warning" data-testid="mail-invite-untrusted-warning">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{state.untrustedWarning}</span>
        </p>
      )}

      {state.autoAppliedLabel && (
        <p className="mail-invite-auto-applied" data-testid="mail-invite-auto-applied">
          <Check size={14} aria-hidden="true" />
          <span>{state.autoAppliedLabel}</span>
        </p>
      )}

      {invitation.saved && method === 'request' && invitation.state !== 'newer' && (!state.autoAppliedLabel || invitation.state === 'outdated') && (
        <p className="mail-invite-saved muted">
          <CalendarCheck size={14} aria-hidden="true" />
          <span>
            {invitation.state === 'outdated' ? 'Your Calendar has a newer version of this event.' : 'In your Calendar.'}
          </span>
        </p>
      )}

      {state.counterDecisionLabel && (
        <p
          ref={decisionRef}
          tabIndex={-1}
          className="mail-invite-counter-decision"
          data-decision={invitation.counter_decision}
          data-testid="mail-invite-counter-decision"
        >
          {invitation.counter_decision === 'accepted' ? (
            <Check size={14} aria-hidden="true" />
          ) : (
            <X size={14} aria-hidden="true" />
          )}
          <span>{state.counterDecisionLabel}</span>
        </p>
      )}

      {state.counterOutdated && !error && (
        <p className="mail-invite-warning" data-testid="mail-invite-counter-outdated">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>This event has moved since this time was proposed, so this proposal is outdated.</span>
        </p>
      )}

      {(state.canAcceptCounter || state.canDeclineCounter) && (
        <div className="mail-invite-respond">
          <div className="mail-invite-actions">
            {state.canAcceptCounter && (
              <button
                type="button"
                className="primary-button"
                aria-disabled={pending || undefined}
                onClick={() => {
                  if (!pending) {
                    setDeclining(false);
                    focusDecisionRef.current = true;
                    onAcceptCounter?.();
                  }
                }}
              >
                Accept new time
              </button>
            )}
            {state.canDeclineCounter && (
              <button
                ref={declineButtonRef}
                type="button"
                className="secondary-button"
                aria-expanded={showDeclineForm}
                aria-controls={showDeclineForm ? declineFormID : undefined}
                aria-disabled={pending || undefined}
                onClick={() => {
                  if (!pending) setDeclining((open) => !open);
                }}
              >
                Decline proposal
              </button>
            )}
          </div>
          {showDeclineForm && (
            <form
              id={declineFormID}
              className="mail-invite-decline-form"
              aria-labelledby={declineHeadingID}
              aria-busy={pending || undefined}
              data-testid="mail-invite-decline-form"
              onSubmit={handleDeclineSubmit}
            >
              <p id={declineHeadingID} className="mail-invite-decline-heading">
                Decline time proposal
              </p>
              <div className="mail-invite-decline-field">
                <label htmlFor={declineNoteID}>Note for guest (optional)</label>
                <textarea
                  ref={declineNoteRef}
                  id={declineNoteID}
                  name="comment"
                  rows={2}
                  maxLength={2000}
                  readOnly={pending}
                  aria-disabled={pending || undefined}
                  value={declineComment}
                  placeholder="Let them know why this time doesn’t work"
                  onChange={(event) => {
                    if (!pending) setDeclineComment(event.currentTarget.value);
                  }}
                />
              </div>
              <div className="mail-invite-actions">
                <button type="submit" className="primary-button" aria-disabled={pending || undefined}>
                  Send decline
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  aria-disabled={pending || undefined}
                  onClick={() => {
                    if (!pending) {
                      setDeclining(false);
                      declineButtonRef.current?.focus();
                    }
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {state.canApply && (
        <div className="mail-invite-actions">
          <button
            type="button"
            className="secondary-button"
            aria-disabled={pending || undefined}
            onClick={() => {
              if (!pending) onApply?.();
            }}
          >
            {state.applyLabel}
          </button>
        </div>
      )}

      {method === 'request' && (
        <div className="mail-invite-respond">
          {state.choosing && calendars.length > 0 && (
            <label className="mail-invite-calendar">
              <span>Save to</span>
              <select
                value={calendarID}
                disabled={pending}
                onChange={(event) => onCalendarChange?.(event.currentTarget.value)}
              >
                {calendars.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div role="group" aria-label="Your answer" className="mail-invite-actions">
            {answers.map(({ status, label }) => (
              <button
                key={status}
                type="button"
                className="secondary-button"
                aria-pressed={invitation.status === status}
                aria-disabled={pending || !state.canAnswer || undefined}
                data-blocked={!pending && !state.canAnswer ? 'true' : undefined}
                onClick={() => {
                  if (!pending && state.canAnswer && (!invitation.saved || invitation.status !== status)) {
                    setProposing(false);
                    onRespond?.(status);
                  }
                }}
              >
                {label}
              </button>
            ))}
            {state.showCounterButton && (
              <button
                ref={proposeButtonRef}
                type="button"
                className="secondary-button"
                aria-expanded={showProposeForm}
                aria-controls={showProposeForm ? counterFormID : undefined}
                aria-disabled={pending || !state.canCounter || undefined}
                aria-describedby={!state.canCounter && state.counterBlockedNote ? counterBlockedID : undefined}
                data-blocked={!pending && !state.canCounter ? 'true' : undefined}
                onClick={() => {
                  if (!pending && state.canCounter) {
                    setProposing((open) => !open);
                  }
                }}
              >
                Propose new time
              </button>
            )}
          </div>
          {showProposeForm && (
            <Suspense fallback={null}>
              <CounterProposalForm
                id={counterFormID}
                source={{ start: invitation.start, end: invitation.end, allDay: invitation.all_day }}
                timezone={zone}
                calendarID={state.choosing && calendarID ? calendarID : undefined}
                recurrenceID={invitation.occurrence ? invitation.recurrence_id : undefined}
                occurrenceNote={invitation.occurrence ? 'Your proposed time applies to this occurrence only.' : undefined}
                pending={pending}
                onSubmit={(payload) => {
                  onCounter?.(payload, {
                    onSuccess: () => {
                      returnFocusAfterProposeRef.current = true;
                      setProposing(false);
                    },
                  });
                }}
                onCancel={() => {
                  setProposing(false);
                  proposeButtonRef.current?.focus();
                }}
              />
            </Suspense>
          )}
          {state.responseNote && <p className="mail-invite-note muted">{state.responseNote}</p>}
          {state.counterBlockedNote && (
            <p id={counterBlockedID} className="mail-invite-note muted" data-testid="mail-invite-counter-blocked">
              {state.counterBlockedNote}
            </p>
          )}
        </div>
      )}

      {statusMessage && (
        <p className="mail-invite-note mail-invite-status" role="status" data-testid="mail-invite-status">
          {statusMessage}
        </p>
      )}

      {error && (
        <p className="mail-invite-note inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
