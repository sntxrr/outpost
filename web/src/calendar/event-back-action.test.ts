import { describe, expect, it } from 'vitest';
import {
  createPhoneCreateBaseline,
  isQuickCreateDirty,
  resolveEventDialogBackAction,
  type EventDialogBackInput,
} from './event-back-action';
import { createCalendarDraftFields, isCalendarDraftDirty } from './event-draft-store';
import type { CreateDraft } from './quick-create';

function makeBackInput(overrides: Partial<EventDialogBackInput> = {}): EventDialogBackInput {
  return {
    mode: 'edit',
    pending: false,
    readOnly: false,
    dirty: false,
    summary: 'Team standup',
    allDay: false,
    start: '2027-01-05T09:00:00',
    end: '2027-01-05T09:30:00',
    startTimeValid: true,
    endTimeValid: true,
    timingUntouched: true,
    calendarRequired: true,
    calendarID: 'cal-1',
    needsInviteConfirm: false,
    hasSendStep: false,
    hasTimeChange: false,
    hasError: false,
    ...overrides,
  };
}

describe('resolveEventDialogBackAction', () => {
  it('stays open and re-arms Back while a save is pending', () => {
    expect(resolveEventDialogBackAction(makeBackInput({ pending: true, dirty: true }))).toEqual({
      kind: 'stay',
      rearmBack: true,
    });
  });

  it('closes cleanly without saving when an editing form is untouched', () => {
    expect(resolveEventDialogBackAction(makeBackInput({ mode: 'edit', dirty: false }))).toEqual({
      kind: 'close-clean',
      clearDraft: true,
      rearmBack: false,
    });
    expect(
      resolveEventDialogBackAction(makeBackInput({ mode: 'create', dirty: false, summary: '' })),
    ).toEqual({
      kind: 'close-clean',
      clearDraft: true,
      rearmBack: false,
    });
    expect(
      resolveEventDialogBackAction(makeBackInput({ mode: 'quick', dirty: false, summary: '' })),
    ).toEqual({
      kind: 'close-clean',
      clearDraft: true,
      rearmBack: false,
    });
  });

  it('auto-saves valid dirty edits and re-arms Back until async close completes', () => {
    expect(resolveEventDialogBackAction(makeBackInput({ mode: 'edit', dirty: true }))).toEqual({
      kind: 'auto-save',
      from: 'edit',
      rearmBack: true,
    });
    expect(resolveEventDialogBackAction(makeBackInput({ mode: 'create', dirty: true }))).toEqual({
      kind: 'auto-save',
      from: 'create',
      rearmBack: true,
    });
    expect(resolveEventDialogBackAction(makeBackInput({ mode: 'quick', dirty: true }))).toEqual({
      kind: 'auto-save',
      from: 'quick',
      rearmBack: true,
    });
  });

  it('keeps the page open with validation feedback when required title is blank on a dirty draft', () => {
    expect(
      resolveEventDialogBackAction(makeBackInput({ mode: 'edit', dirty: true, summary: '   ' })),
    ).toEqual({
      kind: 'validation-error',
      field: 'summary',
      message: 'Enter an event title.',
      rearmBack: true,
    });
    expect(
      resolveEventDialogBackAction(makeBackInput({ mode: 'create', dirty: true, summary: '' })),
    ).toEqual({
      kind: 'validation-error',
      field: 'summary',
      message: 'Enter an event title.',
      rearmBack: true,
    });
  });

  it('keeps the page open when timed inputs have unparsed invalid text even before draft state changes', () => {
    expect(
      resolveEventDialogBackAction(makeBackInput({ dirty: false, startTimeValid: false })),
    ).toEqual({
      kind: 'validation-error',
      field: 'start-time',
      rearmBack: true,
    });
    expect(
      resolveEventDialogBackAction(makeBackInput({ dirty: false, endTimeValid: false })),
    ).toEqual({
      kind: 'validation-error',
      field: 'end-time',
      rearmBack: true,
    });
  });

  it('keeps the page open with timing error when end is before start', () => {
    const decision = resolveEventDialogBackAction(
      makeBackInput({
        mode: 'edit',
        dirty: true,
        timingUntouched: false,
        start: '2027-01-05T11:00:00',
        end: '2027-01-05T10:00:00',
      }),
    );
    expect(decision).toEqual({
      kind: 'validation-error',
      field: 'end',
      timingError: {
        field: 'end',
        message: 'End must be after start.',
      },
      rearmBack: true,
    });
  });

  it('allows untouched zero-duration edits to save title changes when timing is untouched', () => {
    expect(
      resolveEventDialogBackAction(
        makeBackInput({
          mode: 'edit',
          dirty: true,
          timingUntouched: true,
          start: '2027-01-05T11:00:00',
          end: '2027-01-05T11:00:00',
        }),
      ),
    ).toEqual({
      kind: 'auto-save',
      from: 'edit',
      rearmBack: true,
    });
  });

  it('keeps the page open when recurrence until precedes the start date', () => {
    expect(
      resolveEventDialogBackAction(
        makeBackInput({
          mode: 'create',
          dirty: true,
          start: '2027-01-10T09:00:00',
          end: '2027-01-10T10:00:00',
          timingUntouched: false,
          recurrenceUntil: '2027-01-09',
        }),
      ),
    ).toEqual({
      kind: 'validation-error',
      field: 'recurrence-until',
      rearmBack: true,
    });
  });

  it('opens the invite confirmation step instead of silently saving when attendees need email notice', () => {
    expect(
      resolveEventDialogBackAction(
        makeBackInput({
          mode: 'edit',
          dirty: true,
          needsInviteConfirm: true,
        }),
      ),
    ).toEqual({
      kind: 'confirm-invite',
      from: 'edit',
      rearmBack: true,
    });
  });

  it('steps back from invite confirmation into the editor and keeps Back armed', () => {
    expect(
      resolveEventDialogBackAction(
        makeBackInput({
          mode: 'invite',
          hasSendStep: true,
        }),
      ),
    ).toEqual({
      kind: 'return-from-invite',
      rearmBack: true,
    });
  });

  it('returns to details from editScope, respondScope, and delete confirmation sheets', () => {
    expect(resolveEventDialogBackAction(makeBackInput({ mode: 'editScope' }))).toEqual({
      kind: 'return-to-details',
      cancelledAction: 'edit',
      rearmBack: false,
    });
    expect(resolveEventDialogBackAction(makeBackInput({ mode: 'respondScope' }))).toEqual({
      kind: 'return-to-details',
      cancelledAction: 'respond',
      rearmBack: false,
    });
    expect(resolveEventDialogBackAction(makeBackInput({ mode: 'delete' }))).toEqual({
      kind: 'return-to-details',
      cancelledAction: 'delete',
      rearmBack: false,
    });
    expect(
      resolveEventDialogBackAction(makeBackInput({ mode: 'editScope', hasTimeChange: true })),
    ).toEqual({
      kind: 'close-clean',
      clearDraft: false,
      rearmBack: false,
    });
    expect(
      resolveEventDialogBackAction(makeBackInput({ mode: 'delete', startAction: 'delete' })),
    ).toEqual({
      kind: 'close-clean',
      clearDraft: false,
      rearmBack: false,
    });
    expect(resolveEventDialogBackAction(makeBackInput({ mode: 'duplicate' }))).toEqual({
      kind: 'close-clean',
      clearDraft: false,
      rearmBack: false,
    });
  });
});

describe('isQuickCreateDirty', () => {
  const base: CreateDraft = {
    day: '2027-01-05',
    start: 11 * 60,
    end: 12 * 60,
    allDay: false,
    summary: '',
    calendar_id: 'cal-1',
  };

  it('returns false when untouched and true once any field is typed or changed', () => {
    expect(isQuickCreateDirty(base, base)).toBe(false);
    expect(isQuickCreateDirty({ ...base, summary: 'Dentist' }, base)).toBe(true);
    expect(isQuickCreateDirty({ ...base, summary: ' ' }, base)).toBe(true);
    expect(isQuickCreateDirty({ ...base, day: '2027-01-06' }, base)).toBe(true);
    expect(isQuickCreateDirty({ ...base, start: 12 * 60, end: 13 * 60 }, base)).toBe(true);
    expect(isQuickCreateDirty({ ...base, allDay: true }, base)).toBe(true);
    expect(isQuickCreateDirty({ ...base, calendar_id: 'cal-2' }, base)).toBe(true);
  });

  it('treats a pre-populated summary as dirty', () => {
    const prefilled: CreateDraft = { ...base, summary: 'Restored title' };
    expect(isQuickCreateDirty(prefilled, prefilled)).toBe(true);
  });
});

describe('createPhoneCreateBaseline', () => {
  const base = createCalendarDraftFields('2027-01-05', 'cal-1', 'UTC');

  it('keeps untouched Mail-seeded fields clean so Back closes without creating an event', () => {
    const seeds = {
      seedTitle: 'Project kickoff',
      seedDescription: 'Notes from email',
      seedLinkedEmail: {
        message_id: 'msg-1',
        subject: 'Project kickoff',
        sender: 'Cara Lin',
      },
      seedUrl: 'https://example.test/kickoff',
      seedLocation: 'Room 4',
    };
    const phoneBaseline = createPhoneCreateBaseline(base, seeds);
    const initialDraft = {
      ...base,
      summary: seeds.seedTitle,
      description: seeds.seedDescription,
      linkedEmail: seeds.seedLinkedEmail,
      url: seeds.seedUrl,
      location: seeds.seedLocation,
    };

    expect(isCalendarDraftDirty(initialDraft, phoneBaseline, 'create')).toBe(false);
    expect(isCalendarDraftDirty({ ...initialDraft, location: 'Room 5' }, phoneBaseline, 'create')).toBe(true);
    expect(isCalendarDraftDirty({ ...initialDraft, linkedEmail: undefined }, phoneBaseline, 'create')).toBe(true);
  });

  it('still treats a user-typed quick-create title expanded via More options as dirty', () => {
    const phoneBaseline = createPhoneCreateBaseline(base, {});
    const expandedDraft = { ...base, summary: 'Dentist appointment' };

    expect(isCalendarDraftDirty(expandedDraft, phoneBaseline, 'create')).toBe(true);
  });
});
