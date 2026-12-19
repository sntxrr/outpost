import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { DatePicker } from '../components/ui/date-picker';
import { TimeCombobox } from '../components/ui/time-combobox';
import { clockTimeToMinutes } from '../lib/clock-time';
import {
  buildCounterProposalPayload,
  createCounterProposalDraft,
  switchCounterDraftScope,
  toggleCounterDraftAllDay,
  updateCounterDraftEnd,
  updateCounterDraftStart,
  validateCounterProposal,
  type CounterOriginalStatus,
  type CounterProposalDraft,
  type CounterProposalPayload,
  type CounterProposalSource,
  type CounterProposalValidationError,
  type CounterScope,
} from './counter-proposal';
import { validEventDuration } from './event-timing';
import {
  splitWallDateTime,
  updateTimedEndDate,
  updateTimedEndTime,
  updateTimedStartDate,
  updateTimedStartTime,
} from './wall-fields';
import './counter-proposal.css';

export function CounterProposalForm({
  id,
  source,
  seriesSource,
  timezone,
  calendarID,
  recurrenceID,
  allowScopeChoice = false,
  occurrenceNote,
  hideHeading = false,
  onDirtyChange,
  pending = false,
  onSubmit,
  onCancel,
}: {
  id?: string;
  source: CounterProposalSource;
  /** Series master start/end used when switching a recurring proposal to "All events". */
  seriesSource?: CounterProposalSource;
  /** Viewer's IANA time zone (or UTC) used for timed proposals. */
  timezone: string;
  /** Local Calendar to save an unsaved Mail invitation into. */
  calendarID?: string;
  /** Occurrence identity for single-occurrence recurring proposals. */
  recurrenceID?: string;
  /** Show "This event only" vs "All events" choice (Calendar recurring events). */
  allowScopeChoice?: boolean;
  /** Optional guidance note for single-occurrence Mail invitations. */
  occurrenceNote?: string;
  /** Omit the inner heading when an enclosing phone Sheet already renders the title. */
  hideHeading?: boolean;
  /** Notifies an enclosing phone Sheet when the user edits any proposal field. */
  onDirtyChange?: (dirty: boolean) => void;
  pending?: boolean;
  onSubmit: (payload: CounterProposalPayload) => void;
  onCancel: () => void;
}) {
  const autoID = useId();
  const formID = id ?? `${autoID}-form`;
  const headingID = `${autoID}-heading`;
  const startDateID = `${autoID}-start-date`;
  const startDateLabelID = `${autoID}-start-date-label`;
  const startTimeID = `${autoID}-start-time`;
  const endDateID = `${autoID}-end-date`;
  const endDateLabelID = `${autoID}-end-date-label`;
  const endTimeID = `${autoID}-end-time`;
  const allDayID = `${autoID}-all-day`;
  const exclusiveID = `${autoID}-exclusive`;
  const commentID = `${autoID}-comment`;
  const validationID = `${autoID}-validation`;

  const startDateWrapRef = useRef<HTMLDivElement>(null);
  const startTimeWrapRef = useRef<HTMLDivElement>(null);
  const endDateWrapRef = useRef<HTMLDivElement>(null);
  const endTimeWrapRef = useRef<HTMLDivElement>(null);

  const [draft, setDraft] = useState<CounterProposalDraft>(() =>
    createCounterProposalDraft(source, timezone, 'occurrence'),
  );
  const initialDraftRef = useRef<CounterProposalDraft>(draft);
  const [validation, setValidation] = useState<CounterProposalValidationError | undefined>();
  const [startTimeValid, setStartTimeValid] = useState(true);
  const [endTimeValid, setEndTimeValid] = useState(true);

  const lastValidDurationRef = useRef<{ allDay: boolean; duration: number } | undefined>(undefined);

  useEffect(() => {
    if (!onDirtyChange) return;
    const init = initialDraftRef.current;
    const isDirty =
      draft.start !== init.start ||
      draft.end !== init.end ||
      draft.allDay !== init.allDay ||
      draft.status !== init.status ||
      draft.scope !== init.scope ||
      draft.comment !== init.comment;
    onDirtyChange(isDirty);
  }, [draft, onDirtyChange]);

  useEffect(() => {
    const duration = validEventDuration(draft.start, draft.end, draft.allDay);
    if (duration !== undefined) {
      lastValidDurationRef.current = { allDay: draft.allDay, duration };
    }
  }, [draft.start, draft.end, draft.allDay]);

  useEffect(() => {
    if (draft.allDay) {
      setStartTimeValid(true);
      setEndTimeValid(true);
    }
  }, [draft.allDay]);

  useEffect(() => {
    startDateWrapRef.current?.querySelector<HTMLButtonElement>('button.date-picker-trigger')?.focus();
  }, []);

  const startParts = splitWallDateTime(draft.start);
  const endParts = splitWallDateTime(draft.end);
  const startMinutes = !draft.allDay && startParts.time ? clockTimeToMinutes(startParts.time) : undefined;
  const sameTimedDay = !draft.allDay && Boolean(startParts.date && (!endParts.date || endParts.date === startParts.date));

  function commitDraft(next: CounterProposalDraft) {
    setDraft(next);
    if (validation && !validateCounterProposal(next)) {
      setValidation(undefined);
    }
  }

  function handleStartChange(value: string) {
    if (pending) return;
    const currentDuration = validEventDuration(draft.start, draft.end, draft.allDay);
    const preserved =
      currentDuration ??
      (lastValidDurationRef.current?.allDay === draft.allDay ? lastValidDurationRef.current.duration : undefined);
    commitDraft(updateCounterDraftStart(draft, value, preserved));
  }

  function handleEndChange(value: string) {
    if (pending) return;
    commitDraft(updateCounterDraftEnd(draft, value));
  }

  function handleAllDayChange(checked: boolean) {
    if (pending) return;
    commitDraft(toggleCounterDraftAllDay(draft, checked));
  }

  function handleStatusChange(status: CounterOriginalStatus) {
    if (pending) return;
    setDraft((current) => ({ ...current, status }));
  }

  function handleScopeChange(scope: CounterScope) {
    if (pending) return;
    const targetSource = scope === 'series' && seriesSource ? seriesSource : source;
    const next = switchCounterDraftScope(draft, scope, targetSource, timezone);
    const nextDuration = validEventDuration(next.start, next.end, next.allDay);
    lastValidDurationRef.current = nextDuration !== undefined ? { allDay: next.allDay, duration: nextDuration } : undefined;
    setStartTimeValid(true);
    setEndTimeValid(true);
    commitDraft(next);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (!draft.allDay && !startTimeValid) {
      startTimeWrapRef.current?.querySelector<HTMLInputElement>('input.time-combobox-input')?.focus();
      return;
    }
    if (!draft.allDay && !endTimeValid) {
      endTimeWrapRef.current?.querySelector<HTMLInputElement>('input.time-combobox-input')?.focus();
      return;
    }
    const issue = validateCounterProposal(draft);
    if (issue) {
      setValidation(issue);
      if (issue.field === 'start') {
        startDateWrapRef.current?.querySelector<HTMLButtonElement>('button.date-picker-trigger')?.focus();
      } else if (sameTimedDay) {
        endTimeWrapRef.current?.querySelector<HTMLInputElement>('input.time-combobox-input')?.focus();
      } else {
        endDateWrapRef.current?.querySelector<HTMLButtonElement>('button.date-picker-trigger')?.focus();
      }
      return;
    }
    setValidation(undefined);
    onSubmit(
      buildCounterProposalPayload(draft, {
        calendarID,
        recurrenceID,
      }),
    );
  }

  const startDescribedBy = validation?.field === 'start' ? validationID : undefined;
  const endDescribedBy =
    [draft.allDay ? exclusiveID : undefined, validation?.field === 'end' ? validationID : undefined]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <form
      id={formID}
      className="counter-proposal-form"
      aria-labelledby={hideHeading ? undefined : headingID}
      aria-label={hideHeading ? 'Propose new time' : undefined}
      aria-busy={pending || undefined}
      noValidate
      data-testid="counter-proposal-form"
      onSubmit={handleSubmit}
    >
      {!hideHeading && (
        <p id={headingID} className="counter-proposal-heading">
          Propose new time
        </p>
      )}

      {occurrenceNote && <p className="counter-proposal-hint">{occurrenceNote}</p>}

      {allowScopeChoice && recurrenceID && seriesSource && (
        <fieldset className="counter-proposal-choice-group" disabled={pending}>
          <legend>Applies to</legend>
          <div className="counter-proposal-radios">
            <label className="counter-proposal-radio">
              <input
                type="radio"
                name={`${autoID}-scope`}
                value="occurrence"
                checked={draft.scope === 'occurrence'}
                onChange={() => handleScopeChange('occurrence')}
              />
              <span>This event only</span>
            </label>
            <label className="counter-proposal-radio">
              <input
                type="radio"
                name={`${autoID}-scope`}
                value="series"
                checked={draft.scope === 'series'}
                onChange={() => handleScopeChange('series')}
              />
              <span>All events</span>
            </label>
          </div>
        </fieldset>
      )}

      <div className="counter-proposal-allday">
        <input
          id={allDayID}
          name="all_day"
          type="checkbox"
          checked={draft.allDay}
          disabled={pending}
          onChange={(event) => handleAllDayChange(event.currentTarget.checked)}
        />
        <label htmlFor={allDayID}>All day</label>
      </div>

      {draft.allDay ? (
        <div className="counter-proposal-times">
          <div ref={startDateWrapRef} className="counter-proposal-field">
            <label id={startDateLabelID} htmlFor={startDateID}>Start date</label>
            <DatePicker
              id={startDateID}
              labelledBy={startDateLabelID}
              popoverLabel="Choose proposed start date"
              value={draft.start}
              readOnly={pending}
              invalid={validation?.field === 'start'}
              describedBy={startDescribedBy}
              size="compact"
              testID="counter-proposal-start-date"
              onChange={(nextDate) => {
                if (nextDate) handleStartChange(nextDate);
              }}
            />
          </div>
          <div ref={endDateWrapRef} className="counter-proposal-field">
            <label id={endDateLabelID} htmlFor={endDateID}>End date</label>
            <DatePicker
              id={endDateID}
              labelledBy={endDateLabelID}
              popoverLabel="Choose proposed end date"
              value={draft.end}
              readOnly={pending}
              invalid={validation?.field === 'end'}
              describedBy={endDescribedBy}
              size="compact"
              testID="counter-proposal-end-date"
              onChange={(nextDate) => {
                if (nextDate) handleEndChange(nextDate);
              }}
            />
          </div>
        </div>
      ) : (
        <div className="counter-proposal-datetime-stack">
          <div className="counter-proposal-datetime-row">
            <div ref={startDateWrapRef} className="counter-proposal-field">
              <label id={startDateLabelID} htmlFor={startDateID}>Start date</label>
              <DatePicker
                id={startDateID}
                labelledBy={startDateLabelID}
                popoverLabel="Choose proposed start date"
                value={startParts.date}
                readOnly={pending}
                invalid={validation?.field === 'start'}
                describedBy={startDescribedBy}
                size="compact"
                testID="counter-proposal-start-date"
                onChange={(nextDate) => {
                  if (nextDate) handleStartChange(updateTimedStartDate(nextDate, draft.start));
                }}
              />
            </div>
            <div ref={startTimeWrapRef} className="counter-proposal-field">
              <label htmlFor={startTimeID}>Start time</label>
              <TimeCombobox
                id={startTimeID}
                popupLabel="Proposed start time options"
                value={startParts.time}
                stepMinutes={30}
                required
                readOnly={pending}
                invalid={validation?.field === 'start'}
                describedBy={startDescribedBy}
                size="compact"
                testID="counter-proposal-start-time"
                onValidityChange={(valid) => setStartTimeValid(valid)}
                onChange={(nextTime) => {
                  if (nextTime) handleStartChange(updateTimedStartTime(nextTime, draft.start, startParts.date));
                }}
              />
            </div>
          </div>
          <div className="counter-proposal-datetime-row">
            <div ref={endDateWrapRef} className="counter-proposal-field">
              <label id={endDateLabelID} htmlFor={endDateID}>End date</label>
              <DatePicker
                id={endDateID}
                labelledBy={endDateLabelID}
                popoverLabel="Choose proposed end date"
                value={endParts.date}
                readOnly={pending}
                invalid={validation?.field === 'end'}
                describedBy={endDescribedBy}
                size="compact"
                testID="counter-proposal-end-date"
                onChange={(nextDate) => {
                  if (nextDate) handleEndChange(updateTimedEndDate(nextDate, draft.end, draft.start));
                }}
              />
            </div>
            <div ref={endTimeWrapRef} className="counter-proposal-field">
              <label htmlFor={endTimeID}>End time</label>
              <TimeCombobox
                id={endTimeID}
                popupLabel="Proposed end time options"
                value={endParts.time}
                stepMinutes={sameTimedDay ? 15 : 30}
                referenceMinutes={sameTimedDay ? startMinutes : undefined}
                showDuration={sameTimedDay && startMinutes !== undefined}
                allowMidnightEnd={sameTimedDay}
                required
                readOnly={pending}
                invalid={validation?.field === 'end'}
                describedBy={endDescribedBy}
                size="compact"
                testID="counter-proposal-end-time"
                onValidityChange={(valid) => setEndTimeValid(valid)}
                onChange={(nextTime) => {
                  if (nextTime) handleEndChange(updateTimedEndTime(nextTime, draft.end, draft.start, startParts.date));
                }}
              />
            </div>
          </div>
        </div>
      )}

      {draft.allDay && (
        <p id={exclusiveID} className="counter-proposal-hint">
          The end date is the first day after the event.
        </p>
      )}

      {validation && (
        <p id={validationID} className="counter-proposal-error" role="alert">
          {validation.message}
        </p>
      )}

      <fieldset className="counter-proposal-choice-group" disabled={pending}>
        <legend>Your answer for the original time</legend>
        <div className="counter-proposal-radios">
          <label className="counter-proposal-radio">
            <input
              type="radio"
              name={`${autoID}-status`}
              value="tentative"
              checked={draft.status === 'tentative'}
              onChange={() => handleStatusChange('tentative')}
            />
            <span>Maybe</span>
          </label>
          <label className="counter-proposal-radio">
            <input
              type="radio"
              name={`${autoID}-status`}
              value="declined"
              checked={draft.status === 'declined'}
              onChange={() => handleStatusChange('declined')}
            />
            <span>Decline</span>
          </label>
        </div>
      </fieldset>

      <div className="counter-proposal-field">
        <label htmlFor={commentID}>Note (optional)</label>
        <textarea
          id={commentID}
          name="comment"
          rows={2}
          maxLength={2000}
          readOnly={pending}
          aria-disabled={pending || undefined}
          value={draft.comment}
          placeholder="Add a note for the organizer"
          onChange={(event) => {
            if (pending) return;
            const comment = event.currentTarget.value;
            setDraft((current) => ({ ...current, comment }));
          }}
        />
      </div>

      <div className="counter-proposal-actions">
        <button type="submit" className="primary-button" aria-disabled={pending || undefined}>
          Send proposal
        </button>
        <button
          type="button"
          className="secondary-button"
          aria-disabled={pending || undefined}
          onClick={() => {
            if (!pending) onCancel();
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
