import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildContactChanges,
  createContactDraftFields,
  createContactDraftSession,
  ensureBlankGrowingRows,
  hasContactDraftForUser,
  isBlankGrowingRow,
  isContactDraftDirty,
  isValidContactDateValue,
  nextLabelForKind,
  shouldAutoSaveContactOnBack,
  useContactDraft,
  validateContactDraft,
} from './contact-draft-store';
import type { components } from '../api/schema';

type Card = components['schemas']['ContactOutputBody'];

const sampleCard: Card = {
  id: 'contact-1',
  address_book_id: 'book-1',
  etag: '"etag-1"',
  first_name: 'Ada',
  last_name: 'Lovelace',
  organization: 'Analytical Engine',
  name_prefix: '',
  middle_name: '',
  name_suffix: '',
  department: '',
  has_photo: false,
  details: [
    { kind: 'EMAIL', line: 0, label: 'Work', value: 'ada@engine.test' },
  ],
};

describe('contact draft store', () => {
  beforeEach(() => {
    useContactDraft.getState().clear();
  });

  it('detects dirty changes for new and existing contacts', () => {
    const blankNew = createContactDraftFields(undefined);
    expect(isContactDraftDirty(undefined, blankNew)).toBe(false);
    expect(buildContactChanges(undefined, blankNew)).toEqual({});

    const typedNew = {
      ...blankNew,
      names: { ...blankNew.names, first_name: 'Grace' },
    };
    expect(isContactDraftDirty(undefined, typedNew)).toBe(true);
    expect(buildContactChanges(undefined, typedNew)).toEqual({ first_name: 'Grace' });

    const editFields = createContactDraftFields(sampleCard);
    expect(isContactDraftDirty(sampleCard, editFields)).toBe(false);

    const edited = {
      ...editFields,
      names: { ...editFields.names, last_name: 'Byron' },
    };
    expect(isContactDraftDirty(sampleCard, edited)).toBe(true);
    expect(buildContactChanges(sampleCard, edited)).toEqual({ last_name: 'Byron' });

    // Reverting back to the original value makes the draft clean again.
    const reverted = {
      ...edited,
      names: { ...edited.names, last_name: 'Lovelace' },
    };
    expect(isContactDraftDirty(sampleCard, reverted)).toBe(false);
  });

  it('marks a seeded new contact draft dirty immediately', () => {
    const fields = createContactDraftFields(undefined, { first_name: 'Ada', last_name: 'Lovelace' });
    const session = createContactDraftSession({
      userID: 'user-a',
      mode: 'new',
      bookID: 'book-1',
      contactID: '',
      ifMatch: '',
      fields,
    });
    expect(session.dirty).toBe(true);
    useContactDraft.getState().setSession(session);
    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(true);
  });

  it('updates fields, preserves dirty drafts on clearIfClean, and clears on save or discard', () => {
    const fields = createContactDraftFields(sampleCard);
    useContactDraft.getState().setSession(createContactDraftSession({
      userID: 'user-a',
      mode: 'edit',
      bookID: 'book-1',
      contactID: sampleCard.id,
      ifMatch: '"etag-1"',
      original: sampleCard,
      fields,
    }));

    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(false);
    useContactDraft.getState().clearIfClean('user-a');
    expect(useContactDraft.getState().session).toBeNull();

    useContactDraft.getState().setSession(createContactDraftSession({
      userID: 'user-a',
      mode: 'edit',
      bookID: 'book-1',
      contactID: sampleCard.id,
      ifMatch: '"etag-1"',
      original: sampleCard,
      fields,
    }));
    useContactDraft.getState().updateFields('user-a', {
      ...fields,
      names: { ...fields.names, organization: 'Babbage Labs' },
    });

    expect(useContactDraft.getState().session?.dirty).toBe(true);
    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(true);

    useContactDraft.getState().clearIfClean('user-a');
    expect(useContactDraft.getState().session?.fields.names.organization).toBe('Babbage Labs');

    useContactDraft.getState().clear('user-a');
    expect(useContactDraft.getState().session).toBeNull();
    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(false);
  });

  it('isolates drafts across users', () => {
    const fields = createContactDraftFields(undefined, { first_name: 'Secret' });
    useContactDraft.getState().setSession(createContactDraftSession({
      userID: 'user-a',
      mode: 'new',
      bookID: 'book-1',
      contactID: '',
      ifMatch: '',
      fields,
    }));

    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(true);
    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-b')).toBe(false);

    useContactDraft.getState().updateFields('user-b', createContactDraftFields(undefined));
    useContactDraft.getState().clear('user-b');
    expect(useContactDraft.getState().session?.fields.names.first_name).toBe('Secret');

    useContactDraft.getState().clear();
    expect(useContactDraft.getState().session).toBeNull();
  });

  it('maintains trailing blank Email and Phone growing rows with unused default labels', () => {
    let key = 1;
    const allocKey = () => key++;
    const picked = new Set<number>();

    const initial = ensureBlankGrowingRows([], allocKey, picked);
    expect(initial).toHaveLength(2);
    expect(initial.every(isBlankGrowingRow)).toBe(true);
    expect(initial.find((row) => row.kind === 'EMAIL')?.label).toBe('Home');
    expect(initial.find((row) => row.kind === 'TEL')?.label).toBe('Mobile');

    // Filling the Home email row appends a fresh blank Work email row.
    const withOneEmail = ensureBlankGrowingRows(
      initial.map((row) => row.kind === 'EMAIL' ? { ...row, value: 'ada@home.test' } : row),
      allocKey,
      picked,
    );
    const emails = withOneEmail.filter((row) => row.kind === 'EMAIL');
    expect(emails).toHaveLength(2);
    expect(emails[1]!.value).toBe('');
    expect(emails[1]!.label).toBe('Work');
    expect(nextLabelForKind('EMAIL', withOneEmail)).toBe('Work');

    // User-picked label on the trailing blank row is preserved.
    picked.add(emails[1]!.key);
    const withCustomLabel = ensureBlankGrowingRows(
      withOneEmail.map((row) => row.key === emails[1]!.key ? { ...row, label: 'Personal' } : row),
      allocKey,
      picked,
    );
    expect(withCustomLabel.find((row) => row.key === emails[1]!.key)?.label).toBe('Personal');
  });

  it('validates contact name, organization, nickname, and date fields', () => {
    const blank = createContactDraftFields(undefined);
    expect(validateContactDraft(undefined, blank)).toEqual({
      message: 'Enter a name, nickname, or organization.',
      field: 'first_name',
    });

    // Personal name, company, or nickname satisfies the display-name requirement.
    expect(validateContactDraft(undefined, {
      ...blank,
      names: { ...blank.names, first_name: 'Ada' },
    })).toBeNull();
    expect(validateContactDraft(undefined, {
      ...blank,
      names: { ...blank.names, organization: 'Analytical Engine' },
    })).toBeNull();
    expect(validateContactDraft(undefined, {
      ...blank,
      rows: [...blank.rows, { kind: 'NICKNAME', line: -1, label: '', value: 'Ace', key: 99, removed: false }],
    })).toBeNull();

    // Clearing every name field on an existing contact fails validation.
    const clearedExisting = createContactDraftFields(sampleCard);
    clearedExisting.names.first_name = '';
    clearedExisting.names.last_name = '';
    clearedExisting.names.organization = '';
    expect(validateContactDraft(sampleCard, clearedExisting)).toEqual({
      message: 'Enter a name, nickname, or organization.',
      field: 'first_name',
    });

    // Editing a non-name field on an imported FN-only card preserves its display_name.
    const fnOnlyCard: Card = {
      ...sampleCard,
      display_name: 'Doctor Who',
      first_name: '',
      last_name: '',
      organization: '',
      details: [],
    };
    const fnOnlyFields = createContactDraftFields(fnOnlyCard);
    expect(validateContactDraft(fnOnlyCard, fnOnlyFields)).toBeNull();

    // Date validation matches server internal/contacts/card.go detailValue rules:
    // structured dates (YYYY-MM-DD, YYYYMMDD, --MMDD), no mixed separators or surrounding spaces,
    // extendedDate rejects yearless dates, and vCard 4.0 VALUE=text dates stay editable as free text.
    expect(isValidContactDateValue('2024-02-29')).toBe(true);
    expect(isValidContactDateValue('2024-02-30')).toBe(false);
    expect(isValidContactDateValue('20240229')).toBe(true);
    expect(isValidContactDateValue('2024-0101')).toBe(false);
    expect(isValidContactDateValue('202401-01')).toBe(false);
    expect(isValidContactDateValue(' 2024-01-01')).toBe(false);
    expect(isValidContactDateValue('2024-01-01 ')).toBe(false);
    expect(isValidContactDateValue('   ')).toBe(false);
    expect(isValidContactDateValue('--0229')).toBe(true);
    expect(isValidContactDateValue('--0229', { extendedDate: true })).toBe(false);
    expect(isValidContactDateValue('circa 1800')).toBe(false);
    expect(isValidContactDateValue('circa 1800', { textValue: true })).toBe(true);
    expect(isValidContactDateValue('not-a-date')).toBe(false);

    const invalidDateFields = {
      ...blank,
      names: { ...blank.names, first_name: 'Ada' },
      rows: [...blank.rows, { kind: 'BDAY' as const, line: -1, label: '', value: '2024-02-30', key: 42, removed: false }],
    };
    expect(validateContactDraft(undefined, invalidDateFields)).toEqual({
      message: 'Enter a date as YYYY-MM-DD.',
      field: 42,
    });

    // Leading/trailing or whitespace-only dates are rejected (server does not trim detailValue).
    expect(validateContactDraft(undefined, {
      ...blank,
      names: { ...blank.names, first_name: 'Ada' },
      rows: [...blank.rows, { kind: 'BDAY' as const, line: -1, label: '', value: ' 2024-01-01 ', key: 43, removed: false }],
    })).toEqual({
      message: 'Enter a date as YYYY-MM-DD.',
      field: 43,
    });
    expect(validateContactDraft(undefined, {
      ...blank,
      names: { ...blank.names, first_name: 'Ada' },
      rows: [...blank.rows, { kind: 'BDAY' as const, line: -1, label: '', value: '   ', key: 44, removed: false }],
    })).toEqual({
      message: 'Enter a date as YYYY-MM-DD.',
      field: 44,
    });

    // Mixed separators are rejected.
    expect(validateContactDraft(undefined, {
      ...blank,
      names: { ...blank.names, first_name: 'Ada' },
      rows: [...blank.rows, { kind: 'ANNIVERSARY' as const, line: -1, label: '', value: '2024-0101', key: 45, removed: false }],
    })).toEqual({
      message: 'Enter a date as YYYY-MM-DD.',
      field: 45,
    });

    // Yearless --MMDD is rejected on other_date (X-ABDATE) and on vCard 3.0 cards.
    expect(validateContactDraft(undefined, {
      ...blank,
      names: { ...blank.names, first_name: 'Ada' },
      rows: [...blank.rows, { kind: 'ANNIVERSARY' as const, line: -1, label: '', value: '--0229', other_date: true, key: 46, removed: false }],
    })).toEqual({
      message: 'Enter a date as YYYY-MM-DD.',
      field: 46,
    });
    expect(validateContactDraft(sampleCard, {
      ...createContactDraftFields(sampleCard),
      rows: [...createContactDraftFields(sampleCard).rows, { kind: 'BDAY' as const, line: -1, label: '', value: '--0229', key: 47, removed: false }],
    }, { vcardVersion: '3.0' })).toEqual({
      message: 'Enter a date as YYYY-MM-DD.',
      field: 47,
    });

    // Existing vCard 4.0 VALUE=text dates stay editable as free text instead of being blocked.
    const textDateCard: Card = {
      ...sampleCard,
      details: [
        ...(sampleCard.details ?? []),
        { kind: 'BDAY', line: 5, label: '', value: 'circa 1800' },
      ],
    };
    const textDateFields = createContactDraftFields(textDateCard);
    const editedTextDateFields = {
      ...textDateFields,
      rows: textDateFields.rows.map((row) => row.line === 5 ? { ...row, value: 'circa 1815' } : row),
    };
    expect(validateContactDraft(textDateCard, editedTextDateFields)).toBeNull();
    // On vCard 3.0, free-text dates are still rejected by Go.
    expect(validateContactDraft(textDateCard, editedTextDateFields, { vcardVersion: '3.0' })).toEqual({
      message: 'Enter a date as YYYY-MM-DD.',
      field: textDateFields.rows.find((row) => row.line === 5)!.key,
    });
  });

  it('auto-saves on phone Back only when dirty and user-edited (or unseeded / restored)', () => {
    expect(shouldAutoSaveContactOnBack({ dirty: false, userEdited: false, hasInitialSeed: false, restoredDirty: false })).toBe(false);
    expect(shouldAutoSaveContactOnBack({ dirty: true, userEdited: false, hasInitialSeed: false, restoredDirty: false })).toBe(true);
    // Pre-filled AddContactSheet closes quietly if the user never edited it.
    expect(shouldAutoSaveContactOnBack({ dirty: true, userEdited: false, hasInitialSeed: true, restoredDirty: false })).toBe(false);
    expect(shouldAutoSaveContactOnBack({ dirty: true, userEdited: true, hasInitialSeed: true, restoredDirty: false })).toBe(true);
    expect(shouldAutoSaveContactOnBack({ dirty: true, userEdited: false, hasInitialSeed: true, restoredDirty: true })).toBe(true);
  });
});
