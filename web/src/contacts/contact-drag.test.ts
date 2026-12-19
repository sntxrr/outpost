import { describe, expect, it, vi } from 'vitest';
import type { DragEvent } from 'react';
import {
  CONTACTS_DRAG_TYPE,
  contactDragLimit,
  evaluateBookDrop,
  evaluateGroupDrop,
  isContactDrag,
  readContactDragPayload,
  resolveDraggedContacts,
  writeContactDragPayload,
  type ContactDragPayload,
} from './contact-drag';

function fakeDragEvent(initial: Record<string, string> = {}): DragEvent & {
  store: Record<string, string>;
  effectAllowed: string;
} {
  const store = { ...initial };
  const dataTransfer = {
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    get types() {
      return Object.keys(store);
    },
    setData(type: string, value: string) {
      store[type] = value;
    },
    getData(type: string) {
      return store[type] ?? '';
    },
    setDragImage: vi.fn(),
  };
  return {
    dataTransfer,
    store,
    get effectAllowed() {
      return dataTransfer.effectAllowed;
    },
  } as unknown as DragEvent & { store: Record<string, string>; effectAllowed: string };
}

describe('contact drag helpers', () => {
  it('drags all selected contacts with captured ETags when dragging a selected row, and only the row when unselected', () => {
    const ada = { id: 'cnt_ada', address_book_id: 'abk_personal', etag: '"v2"', display_name: 'Ada Lovelace', first_name: 'Ada', last_name: 'Lovelace', organization: '', email: '', phone: '' };
    const lin = { id: 'cnt_lin', address_book_id: 'abk_personal', etag: '"v1"', display_name: 'Lin', first_name: 'Lin', last_name: '', organization: '', email: '', phone: '' };
    const selected = [
      { id: 'cnt_ada', if_match: '"v1"', name: 'Ada Lovelace' },
      { id: 'cnt_grace', if_match: '"v3"', name: 'Grace Hopper' },
    ];

    expect(
      resolveDraggedContacts(ada, true, selected, { id: 'cnt_ada', if_match: '"v2"', name: 'Ada Lovelace' }),
    ).toEqual(selected);

    expect(
      resolveDraggedContacts(lin, false, selected, { id: 'cnt_lin', if_match: '"v1"', name: 'Lin' }),
    ).toEqual([{ id: 'cnt_lin', if_match: '"v1"', name: 'Lin' }]);
  });

  it('evaluates Contact Group drops for same book, other book, read-only book, same group, and limits', () => {
    const payload: ContactDragPayload = {
      sourceBookID: 'abk_personal',
      sourceGroupID: '',
      fromSearch: false,
      contacts: [{ id: 'cnt_1', if_match: '"e1"', name: 'Ada' }],
    };
    const personal = { id: 'abk_personal', name: 'Personal', writable: true };
    const readonlyBook = { id: 'abk_ro', name: 'Directory', writable: false };

    expect(
      evaluateGroupDrop(payload, {
        group: { id: 'grp_1', address_book_id: 'abk_personal', name: 'Neighbors' },
        book: personal,
      }),
    ).toEqual({ status: 'valid' });

    // Dragging while already viewing that group list is a no-op.
    expect(
      evaluateGroupDrop(
        { ...payload, sourceGroupID: 'grp_1' },
        { group: { id: 'grp_1', address_book_id: 'abk_personal', name: 'Neighbors' }, book: personal },
      ),
    ).toEqual({ status: 'noop' });

    // Dragging a contact from another Address Book is refused with an explanation.
    expect(
      evaluateGroupDrop(
        { ...payload, sourceBookID: 'abk_work', fromSearch: true },
        { group: { id: 'grp_1', address_book_id: 'abk_personal', name: 'Neighbors' }, book: personal },
      ),
    ).toEqual({
      status: 'invalid',
      reason: 'other-book',
      title: "Can't add to Neighbors",
      detail: 'Groups only hold contacts from Personal.',
    });

    // Dropping onto a group in a read-only Address Book is refused with an explanation.
    expect(
      evaluateGroupDrop(
        { ...payload, sourceBookID: 'abk_ro' },
        { group: { id: 'grp_ro', address_book_id: 'abk_ro', name: 'Staff' }, book: readonlyBook },
      ),
    ).toEqual({
      status: 'invalid',
      reason: 'read-only',
      title: 'Directory is read only',
      detail: "You can't change groups in a read-only address book.",
    });

    // Over the server limit is refused.
    const tooMany = Array.from({ length: contactDragLimit + 1 }, (_, i) => ({ id: `cnt_${i}`, name: `P${i}` }));
    expect(
      evaluateGroupDrop(
        { ...payload, contacts: tooMany },
        { group: { id: 'grp_1', address_book_id: 'abk_personal', name: 'Neighbors' }, book: personal },
      ),
    ).toMatchObject({ status: 'invalid', reason: 'too-many' });
  });

  it('evaluates Address Book drops for writable destination, same book, read-only destination, and read-only source', () => {
    const payload: ContactDragPayload = {
      sourceBookID: 'abk_personal',
      sourceGroupID: '',
      fromSearch: false,
      contacts: [{ id: 'cnt_1', if_match: '"e1"', name: 'Ada' }],
    };

    expect(evaluateBookDrop(payload, { id: 'abk_work', name: 'Work', writable: true })).toEqual({ status: 'valid' });
    expect(evaluateBookDrop(payload, { id: 'abk_personal', name: 'Personal', writable: true })).toEqual({ status: 'noop' });
    expect(evaluateBookDrop(payload, { id: 'abk_ro', name: 'Directory', writable: false })).toEqual({
      status: 'invalid',
      reason: 'read-only',
      title: 'Directory is read only',
      detail: "Contacts can't be copied or moved into a read-only address book.",
    });

    // Dragging from a read-only source onto a writable destination is valid (opens Copy-only prompt).
    expect(
      evaluateBookDrop(
        { ...payload, sourceBookID: 'abk_ro' },
        { id: 'abk_work', name: 'Work', writable: true },
      ),
    ).toEqual({ status: 'valid' });
  });

  it('round-trips serialized drag payloads via DataTransfer', () => {
    const event = fakeDragEvent();
    const payload: ContactDragPayload = {
      sourceBookID: 'abk_personal',
      sourceGroupID: 'grp_1',
      fromSearch: false,
      contacts: [
        { id: 'cnt_1', if_match: '"e1"', name: 'Ada Lovelace' },
        { id: 'cnt_2', if_match: '"e2"', name: 'Grace Hopper' },
      ],
    };
    writeContactDragPayload(event, payload);
    expect(event.effectAllowed).toBe('copyMove');
    expect(isContactDrag(event)).toBe(true);
    expect(event.store['text/plain']).toBe('2 contacts');
    expect(event.store[CONTACTS_DRAG_TYPE]).toBeTruthy();
    expect(readContactDragPayload(event)).toEqual(payload);
  });
});
