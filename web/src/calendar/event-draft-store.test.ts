import { beforeEach, describe, expect, it } from 'vitest';
import {
  createCalendarDraftFields,
  createCalendarEventDraftSession,
  hasCalendarDraftForUser,
  isCalendarDraftDirty,
  isSameCalendarDraftTarget,
  useCalendarEventDraft,
} from './event-draft-store';

describe('calendar event draft store', () => {
  beforeEach(() => {
    useCalendarEventDraft.getState().clear();
  });

  it('detects dirty changes across fields and quick-edit state', () => {
    const baseline = createCalendarDraftFields('2027-03-14', 'cal-1', 'UTC');
    expect(isCalendarDraftDirty(baseline, baseline, 'quick')).toBe(false);

    expect(isCalendarDraftDirty({ ...baseline, summary: 'Team sync' }, baseline, 'quick')).toBe(true);
    expect(isCalendarDraftDirty({ ...baseline, location: 'Room 4' }, baseline, 'create')).toBe(true);
    expect(isCalendarDraftDirty({ ...baseline, conference_url: 'https://video.example.test/room' }, baseline, 'create')).toBe(true);
    expect(isCalendarDraftDirty({ ...baseline, url: 'https://docs.example.test/brief' }, baseline, 'create')).toBe(true);
    expect(isCalendarDraftDirty({ ...baseline, attendees: ['ada@example.test'] }, baseline, 'create')).toBe(true);
    expect(isCalendarDraftDirty({ ...baseline, attendeeText: 'grace@example.test' }, baseline, 'create')).toBe(true);
    expect(isCalendarDraftDirty({ ...baseline, attendeeText: '   ' }, baseline, 'create')).toBe(false);
    expect(isCalendarDraftDirty({
      ...baseline,
      alarms: [{ key: 1, position: 0, value: '15', unit: 'minutes' }],
    }, baseline, 'create')).toBe(true);
    expect(isCalendarDraftDirty({
      ...baseline,
      linkedEmail: { message_id: 'msg_1', subject: 'Kickoff', sender: 'Ada' },
    }, baseline, 'create')).toBe(true);
    const linkedBaseline = {
      ...baseline,
      linkedEmail: { message_id: 'msg_1', subject: 'Kickoff', sender: 'Ada' },
    };
    expect(isCalendarDraftDirty(linkedBaseline, linkedBaseline, 'edit')).toBe(false);
    expect(isCalendarDraftDirty({ ...linkedBaseline, linkedEmail: undefined }, linkedBaseline, 'edit')).toBe(true);

    const quickBefore = { day: '2027-03-14', start: 540, end: 600, allDay: false, summary: 'Standup', calendar_id: 'cal-1' };
    expect(isCalendarDraftDirty(baseline, baseline, 'quickEdit', { draft: quickBefore, before: quickBefore })).toBe(false);
    expect(isCalendarDraftDirty(baseline, baseline, 'quickEdit', {
      draft: { ...quickBefore, summary: 'Standup updated' },
      before: quickBefore,
    })).toBe(true);
  });

  it('marks a seeded new event draft dirty against its blank baseline', () => {
    const baseline = createCalendarDraftFields('2027-03-14', 'cal-1', 'UTC');
    const fields = { ...baseline, summary: 'Launch review' };
    const session = createCalendarEventDraftSession({
      userID: 'user-a',
      selection: 'new',
      mode: 'quick',
      fields,
      baseline,
      scope: 'occurrence',
    });
    expect(session.dirty).toBe(true);
    useCalendarEventDraft.getState().setSession(session);
    expect(hasCalendarDraftForUser(useCalendarEventDraft.getState().session, 'user-a')).toBe(true);
  });

  it('tracks updates, clears cleanly on save or discard, and preserves dirty drafts on clearIfClean', () => {
    const baseline = createCalendarDraftFields('2027-03-14', 'cal-1', 'UTC');
    useCalendarEventDraft.getState().setSession(createCalendarEventDraftSession({
      userID: 'user-a',
      selection: 'new',
      mode: 'quick',
      fields: baseline,
      baseline,
      scope: 'occurrence',
    }));

    expect(hasCalendarDraftForUser(useCalendarEventDraft.getState().session, 'user-a')).toBe(false);

    // Clean session clears when leaving Calendar.
    useCalendarEventDraft.getState().clearIfClean('user-a');
    expect(useCalendarEventDraft.getState().session).toBeNull();

    // Dirty session survives clearIfClean and updates dirty state reactively.
    useCalendarEventDraft.getState().setSession(createCalendarEventDraftSession({
      userID: 'user-a',
      selection: 'new',
      mode: 'quick',
      fields: baseline,
      baseline,
      scope: 'occurrence',
    }));
    useCalendarEventDraft.getState().updateSession('user-a', (current) => ({
      ...current,
      mode: 'create',
      fields: { ...current.fields, summary: 'Budget review', location: 'Studio B' },
    }));

    expect(useCalendarEventDraft.getState().session?.dirty).toBe(true);
    expect(useCalendarEventDraft.getState().session?.mode).toBe('create');
    expect(hasCalendarDraftForUser(useCalendarEventDraft.getState().session, 'user-a')).toBe(true);

    useCalendarEventDraft.getState().clearIfClean('user-a');
    expect(useCalendarEventDraft.getState().session?.fields.summary).toBe('Budget review');

    // Clearing for save/discard removes the draft.
    useCalendarEventDraft.getState().clear('user-a');
    expect(useCalendarEventDraft.getState().session).toBeNull();
    expect(hasCalendarDraftForUser(useCalendarEventDraft.getState().session, 'user-a')).toBe(false);
  });

  it('isolates drafts by userID and prevents cross-user leakage or mutation', () => {
    const baseline = createCalendarDraftFields('2027-03-14', 'cal-1', 'UTC');
    useCalendarEventDraft.getState().setSession(createCalendarEventDraftSession({
      userID: 'user-a',
      selection: 'new',
      mode: 'quick',
      fields: { ...baseline, summary: 'Private meeting' },
      baseline,
      scope: 'occurrence',
    }));

    expect(hasCalendarDraftForUser(useCalendarEventDraft.getState().session, 'user-a')).toBe(true);
    expect(hasCalendarDraftForUser(useCalendarEventDraft.getState().session, 'user-b')).toBe(false);

    // Updating or clearing with another user's ID leaves user-a's draft untouched.
    useCalendarEventDraft.getState().updateSession('user-b', (current) => ({
      ...current,
      fields: { ...current.fields, summary: 'Tampered' },
    }));
    useCalendarEventDraft.getState().clear('user-b');
    expect(useCalendarEventDraft.getState().session?.fields.summary).toBe('Private meeting');

    // Global clear on sign-out wipes the session completely.
    useCalendarEventDraft.getState().clear();
    expect(useCalendarEventDraft.getState().session).toBeNull();
  });

  it('tracks quickCreate dirtiness and compares draft targets', () => {
    const baseline = createCalendarDraftFields('2027-03-14', 'cal-1', 'UTC');
    const quickBefore = { day: '2027-03-14', start: 540, end: 600, allDay: false, summary: '', calendar_id: 'cal-1' };
    expect(isCalendarDraftDirty(baseline, baseline, 'quickCreate', undefined, { draft: quickBefore, before: quickBefore })).toBe(false);
    expect(isCalendarDraftDirty(baseline, baseline, 'quickCreate', undefined, {
      draft: { ...quickBefore, summary: 'Quick standup' },
      before: quickBefore,
    })).toBe(true);

    expect(isSameCalendarDraftTarget('new', 'new')).toBe(true);
    const eventA = { id: 'evt-a', recurrence_id: '' } as Parameters<typeof isSameCalendarDraftTarget>[0];
    const eventB = { id: 'evt-b', recurrence_id: '' } as Parameters<typeof isSameCalendarDraftTarget>[0];
    expect(isSameCalendarDraftTarget('new', eventA)).toBe(false);
    expect(isSameCalendarDraftTarget(eventA, eventA)).toBe(true);
    expect(isSameCalendarDraftTarget(eventA, eventB)).toBe(false);
  });

  it('seeds conference_url and url independently from an existing event', () => {
    const fields = createCalendarDraftFields('2027-03-14', 'cal-1', 'UTC', {
      summary: 'Design review',
      calendar_id: 'cal-2',
      start: '2027-03-14T15:00:00Z',
      wall_start: '2027-03-14T15:00:00',
      wall_end: '2027-03-14T16:00:00',
      timezone: 'UTC',
      conference_url: 'https://video.example.test/design',
      url: 'https://docs.example.test/design',
      availability: 'busy',
      attendees: [],
      alarm_offsets: [],
      other_alarms: 0,
    });
    expect(fields.conference_url).toBe('https://video.example.test/design');
    expect(fields.url).toBe('https://docs.example.test/design');
    expect(isCalendarDraftDirty(fields, fields, 'edit')).toBe(false);
    expect(isCalendarDraftDirty({ ...fields, conference_url: '' }, fields, 'edit')).toBe(true);
  });

  it('splits hidden self attendees from editable guests and initializes alarms in cleanest display units', () => {
    const fields = createCalendarDraftFields(
      '2027-03-14',
      'cal-1',
      'UTC',
      {
        summary: 'Synced solo event',
        calendar_id: 'cal-2',
        start: '2027-03-14T15:00:00Z',
        wall_start: '2027-03-14T15:00:00',
        wall_end: '2027-03-14T16:00:00',
        timezone: 'UTC',
        availability: 'busy',
        attendees: ['Alice.Sync@Gmail.COM', 'bob@example.org'],
        alarm_offsets: [
          { position: 1, minutes_before: 43200 },
          { position: 2, minutes_before: 10080 },
          { position: 3, minutes_before: 1440 },
          { position: 4, minutes_before: 60 },
        ],
        other_alarms: 0,
      },
      undefined,
      undefined,
      [
        { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' },
        { email: 'bob@example.org', is_self: false, status: 'needs_action' },
      ],
    );

    expect(fields.attendees).toEqual(['bob@example.org']);
    expect(fields.hiddenSelfAttendees).toEqual(['Alice.Sync@Gmail.COM']);
    expect(fields.alarms).toEqual([
      { key: 1, position: 1, value: '30', unit: 'days' },
      { key: 2, position: 2, value: '1', unit: 'weeks' },
      { key: 3, position: 3, value: '1', unit: 'days' },
      { key: 4, position: 4, value: '1', unit: 'hours' },
    ]);
    // Equivalent unit representations (e.g. 60 minutes vs 1 hour) should mark dirty only when value/unit changes.
    expect(isCalendarDraftDirty(fields, fields, 'edit')).toBe(false);
    expect(isCalendarDraftDirty({ ...fields, attendees: [] }, fields, 'edit')).toBe(true);
  });
});
