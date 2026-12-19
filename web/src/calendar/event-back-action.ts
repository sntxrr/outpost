import type { EventStartAction } from './event-actions';
import type { CalendarEventDraftFields, CalendarEventLinkedEmailDraft } from './event-draft-store';
import { validateEventDraftTiming, type EventTimingValidationError } from './event-timing';
import type { CreateDraft } from './quick-create';

export type EventDialogNonPopoverMode =
  | 'quick'
  | 'create'
  | 'edit'
  | 'editScope'
  | 'respondScope'
  | 'invite'
  | 'duplicate'
  | 'delete';

export type EventDialogEditMode = 'quick' | 'create' | 'edit';

export interface EventDialogBackInput {
  mode: EventDialogNonPopoverMode;
  pending: boolean;
  readOnly: boolean;
  dirty: boolean;
  summary: string;
  allDay: boolean;
  start: string;
  end: string;
  startTimeValid: boolean;
  endTimeValid: boolean;
  timingUntouched: boolean;
  recurrenceUntil?: string;
  calendarRequired: boolean;
  calendarID: string;
  needsInviteConfirm: boolean;
  hasSendStep: boolean;
  hasTimeChange: boolean;
  hasError: boolean;
  startAction?: EventStartAction;
}

export type EventDialogBackDecision =
  | { kind: 'stay'; rearmBack: true }
  | { kind: 'close-clean'; clearDraft: boolean; rearmBack: false }
  | { kind: 'return-to-details'; cancelledAction: 'edit' | 'delete' | 'respond'; rearmBack: false }
  | { kind: 'return-from-invite'; rearmBack: true }
  | {
      kind: 'validation-error';
      field: 'summary' | 'start-time' | 'end-time' | 'start' | 'end' | 'recurrence-until' | 'calendar';
      message?: string;
      timingError?: EventTimingValidationError;
      rearmBack: true;
    }
  | { kind: 'confirm-invite'; from: EventDialogEditMode; rearmBack: true }
  | { kind: 'auto-save'; from: EventDialogEditMode; rearmBack: true };

function isEditMode(mode: EventDialogNonPopoverMode): mode is EventDialogEditMode {
  return mode === 'quick' || mode === 'create' || mode === 'edit';
}

/**
 * Resolves what tapping the phone top-bar Back arrow or pressing browser/Android
 * Back should do inside `EventDialog`:
 * - While pending: stays open and re-arms Back.
 * - On an editing page (`quick` / `create` / `edit`):
 *   - Rejects unparsed invalid timed inputs even before draft state commits.
 *   - Closes cleanly without saving when untouched.
 *   - Validates required title, calendar, start/end ordering, and recurrence end
 *     date when dirty, keeping the page open with feedback and re-arming Back.
 *   - Transitions to the attendee email confirmation step when needed.
 *   - Otherwise auto-saves and keeps Back armed until the async save closes.
 * - On confirmation/picker sheets (`invite`, `editScope`, `respondScope`,
 *   `duplicate`, `delete`): steps back to the previous view or closes cleanly.
 */
export function resolveEventDialogBackAction(input: EventDialogBackInput): EventDialogBackDecision {
  if (input.pending) {
    return { kind: 'stay', rearmBack: true };
  }

  if (input.mode === 'invite' && input.hasSendStep) {
    return { kind: 'return-from-invite', rearmBack: true };
  }

  if (input.mode === 'respondScope') {
    return { kind: 'return-to-details', cancelledAction: 'respond', rearmBack: false };
  }

  if (input.mode === 'delete') {
    if (input.startAction === 'delete' || input.hasError) {
      return { kind: 'close-clean', clearDraft: false, rearmBack: false };
    }
    return { kind: 'return-to-details', cancelledAction: 'delete', rearmBack: false };
  }

  if (input.mode === 'editScope') {
    if (input.hasTimeChange || input.hasError) {
      return { kind: 'close-clean', clearDraft: false, rearmBack: false };
    }
    return { kind: 'return-to-details', cancelledAction: 'edit', rearmBack: false };
  }

  if (!isEditMode(input.mode)) {
    return { kind: 'close-clean', clearDraft: false, rearmBack: false };
  }

  if (input.readOnly) {
    return { kind: 'close-clean', clearDraft: true, rearmBack: false };
  }

  if (!input.allDay && !input.startTimeValid) {
    return { kind: 'validation-error', field: 'start-time', rearmBack: true };
  }

  if (!input.allDay && !input.endTimeValid) {
    return { kind: 'validation-error', field: 'end-time', rearmBack: true };
  }

  if (!input.dirty) {
    return { kind: 'close-clean', clearDraft: true, rearmBack: false };
  }

  if (input.summary.trim() === '') {
    return {
      kind: 'validation-error',
      field: 'summary',
      message: 'Enter an event title.',
      rearmBack: true,
    };
  }

  if (input.calendarRequired && !input.calendarID) {
    return { kind: 'validation-error', field: 'calendar', rearmBack: true };
  }

  if (!input.timingUntouched) {
    const timingError = validateEventDraftTiming({
      allDay: input.allDay,
      start: input.start,
      end: input.end,
    });
    if (timingError) {
      return {
        kind: 'validation-error',
        field: timingError.field,
        timingError,
        rearmBack: true,
      };
    }
  }

  if (input.recurrenceUntil && input.start && input.recurrenceUntil < input.start.slice(0, 10)) {
    return { kind: 'validation-error', field: 'recurrence-until', rearmBack: true };
  }

  if (input.needsInviteConfirm) {
    return { kind: 'confirm-invite', from: input.mode, rearmBack: true };
  }

  return { kind: 'auto-save', from: input.mode, rearmBack: true };
}

/**
 * Builds the clean baseline used by phone Back auto-save when creating a new
 * event. Fields pre-filled from an external trigger (such as Mail "Add to
 * calendar") are unconfirmed suggestions, so including them in the baseline
 * ensures pressing Back without editing closes cleanly instead of creating an
 * unconfirmed event. User-typed quick-create titles (`createDetails.summary`)
 * are intentionally omitted so expanding "More options" still auto-saves on Back.
 */
export function createPhoneCreateBaseline(
  newBaseline: CalendarEventDraftFields,
  seeds: {
    seedTitle?: string;
    seedDescription?: string;
    seedLinkedEmail?: CalendarEventLinkedEmailDraft;
    seedUrl?: string;
    seedLocation?: string;
  },
): CalendarEventDraftFields {
  return {
    ...newBaseline,
    ...(seeds.seedTitle ? { summary: seeds.seedTitle } : {}),
    ...(seeds.seedDescription ? { description: seeds.seedDescription } : {}),
    ...(seeds.seedLinkedEmail ? { linkedEmail: seeds.seedLinkedEmail } : {}),
    ...(seeds.seedUrl ? { url: seeds.seedUrl } : {}),
    ...(seeds.seedLocation ? { location: seeds.seedLocation } : {}),
  };
}

/**
 * Returns true when a phone quick-create draft has typed text or modified
 * timing/calendar fields so stray outside taps and downward swipes do not
 * discard the user's input.
 */
export function isQuickCreateDirty(draft: CreateDraft, initial: CreateDraft): boolean {
  return (
    draft.summary.trim() !== '' ||
    draft.summary !== initial.summary ||
    draft.day !== initial.day ||
    draft.start !== initial.start ||
    draft.end !== initial.end ||
    draft.allDay !== initial.allDay ||
    draft.calendar_id !== initial.calendar_id
  );
}
