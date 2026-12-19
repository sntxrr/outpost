import { InfiniteQueryObserver, QueryClient, type InfiniteData } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { buildLayout, indexLetter, letterHeight, rowHeight } from './contact-list';
import type { ContactSummary } from './contacts-types';
import {
  contactsIndexQueryKey,
  contactsWindowQueryKey,
  getDirectionalNextPageParam,
  mergeDirectionalPages,
  reconcileLetterAnchor,
  resolveEffectiveAnchorOffset,
  resolveJumpAnchor,
  resolveWindowStartOffset,
  type ContactIndexSection,
  type ContactWindowPage,
  type WindowAnchor,
} from './use-contacts-window';

function makeContact(i: number, firstName: string, lastName = ''): ContactSummary {
  return {
    id: `cnt_${String(i).padStart(3, '0')}`,
    address_book_id: 'abk_1',
    etag: `"v1-${i}"`,
    first_name: firstName,
    last_name: lastName,
    display_name: lastName ? `${firstName} ${lastName}` : firstName,
    organization: '',
  };
}

describe('use-contacts-window', () => {
  it('keys index and both directional window queries under the shared contacts list prefix for invalidation', async () => {
    const client = new QueryClient();
    const indexKey = contactsIndexQueryKey('usr_1', 'abk_1', 'first', 'grp_1');
    const afterKey = contactsWindowQueryKey('usr_1', 'abk_1', 'first', 'grp_1', 'cur_n', 'after');
    const beforeKey = contactsWindowQueryKey('usr_1', 'abk_1', 'first', 'grp_1', 'cur_n', 'before');

    client.setQueryData(indexKey, { total_count: 1, sections: [] });
    client.setQueryData(afterKey, { pages: [], pageParams: [] });
    client.setQueryData(beforeKey, { pages: [], pageParams: [] });

    await client.invalidateQueries({ queryKey: ['contacts', 'usr_1', 'list', 'abk_1'] });
    expect(client.getQueryState(indexKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(afterKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(beforeKey)?.isInvalidated).toBe(true);

    client.setQueryData(indexKey, { total_count: 2, sections: [] });
    client.setQueryData(afterKey, { pages: [], pageParams: [] });
    client.setQueryData(beforeKey, { pages: [], pageParams: [] });
    await client.invalidateQueries({ queryKey: ['contacts', 'usr_1', 'list'] });
    expect(client.getQueryState(indexKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(afterKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(beforeKey)?.isInvalidated).toBe(true);
  });

  it('keeps both backward and forward pages intact across refetches after jumping and loading upward', async () => {
    const allContacts = Array.from({ length: 20 }, (_, i) => makeContact(i, `Contact ${String(i).padStart(2, '0')}`));
    const pageSize = 5;
    const anchor: WindowAnchor = { offset: 10, cursor: 'at:10', letter: 'C' };

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const afterObserver = new InfiniteQueryObserver<
      ContactWindowPage,
      Error,
      InfiniteData<ContactWindowPage, string | undefined>,
      ReturnType<typeof contactsWindowQueryKey>,
      string | undefined
    >(client, {
      queryKey: contactsWindowQueryKey('usr_1', 'abk_1', 'first', '', anchor.cursor!, 'after'),
      initialPageParam: anchor.cursor,
      queryFn: async ({ pageParam }) => {
        const start = pageParam?.startsWith('at:')
          ? Number(pageParam.slice(3))
          : pageParam
            ? Number(pageParam) + 1
            : 0;
        const items = allContacts.slice(start, start + pageSize);
        const hasMore = start + pageSize < allContacts.length;
        return {
          items,
          has_more: hasMore,
          next_cursor: hasMore ? String(start + pageSize - 1) : null,
        };
      },
      getNextPageParam: getDirectionalNextPageParam,
    });

    const beforeObserver = new InfiniteQueryObserver<
      ContactWindowPage,
      Error,
      InfiniteData<ContactWindowPage, string>,
      ReturnType<typeof contactsWindowQueryKey>,
      string
    >(client, {
      queryKey: contactsWindowQueryKey('usr_1', 'abk_1', 'first', '', anchor.cursor!, 'before'),
      initialPageParam: anchor.cursor!,
      queryFn: async ({ pageParam }) => {
        const end = pageParam.startsWith('at:') ? Number(pageParam.slice(3)) : Number(pageParam);
        const start = Math.max(0, end - pageSize);
        const items = allContacts.slice(start, end);
        const hasMore = start > 0;
        return {
          items,
          has_more: hasMore,
          next_cursor: hasMore ? String(start) : null,
        };
      },
      getNextPageParam: getDirectionalNextPageParam,
    });

    // 1. Initial jumped page loads [10..14].
    await afterObserver.refetch();
    const after1 = afterObserver.getCurrentResult();
    expect(after1.hasNextPage).toBe(true);
    const merged1 = mergeDirectionalPages(undefined, after1.data?.pages);
    expect(merged1.rawRows.map((c) => c.id)).toEqual(allContacts.slice(10, 15).map((c) => c.id));
    expect(resolveWindowStartOffset(true, anchor.offset, merged1.beforeCount, true)).toBe(10);

    // 2. Scroll up: first before page loads [5..9].
    await beforeObserver.refetch();
    const before1 = beforeObserver.getCurrentResult();
    expect(before1.hasNextPage).toBe(true);
    const merged2 = mergeDirectionalPages(before1.data?.pages, after1.data?.pages);
    expect(merged2.rawRows.map((c) => c.id)).toEqual(allContacts.slice(5, 15).map((c) => c.id));
    expect(resolveWindowStartOffset(true, anchor.offset, merged2.beforeCount, Boolean(before1.hasNextPage))).toBe(5);

    // 3. Refetch BOTH queries (simulating SSE/mutation invalidation after upward pagination):
    // neither direction is truncated, and hasNextPage stays true for loading [15..19].
    await Promise.all([beforeObserver.refetch(), afterObserver.refetch()]);
    const beforeRefetched = beforeObserver.getCurrentResult();
    const afterRefetched = afterObserver.getCurrentResult();
    expect(afterRefetched.hasNextPage).toBe(true);
    expect(beforeRefetched.hasNextPage).toBe(true);
    const mergedRefetched = mergeDirectionalPages(beforeRefetched.data?.pages, afterRefetched.data?.pages);
    expect(mergedRefetched.rawRows.map((c) => c.id)).toEqual(allContacts.slice(5, 15).map((c) => c.id));

    // 4. Continue scrolling up to offset 0 and down to offset 19.
    await beforeObserver.fetchNextPage();
    await afterObserver.fetchNextPage();
    const beforeEnd = beforeObserver.getCurrentResult();
    const afterEnd = afterObserver.getCurrentResult();
    const mergedAll = mergeDirectionalPages(beforeEnd.data?.pages, afterEnd.data?.pages);
    expect(mergedAll.rawRows.map((c) => c.id)).toEqual(allContacts.map((c) => c.id));
    expect(resolveWindowStartOffset(true, anchor.offset, mergedAll.beforeCount, Boolean(beforeEnd.hasNextPage))).toBe(0);
    expect(beforeEnd.hasNextPage).toBe(false);
    expect(afterEnd.hasNextPage).toBe(false);
  });

  it('re-aligns anchor offset and reconciles letter cursor when inserts or deletes shift sections', () => {
    const anchor: WindowAnchor = { offset: 500, cursor: 'cur:M', letter: 'M' };
    const shiftedAfterDelete: ContactIndexSection[] = [
      { letter: 'A', offset: 0, count: 499, start_cursor: 'cur:A' },
      { letter: 'M', offset: 499, count: 20, start_cursor: 'cur:M' },
    ];
    expect(resolveEffectiveAnchorOffset(anchor, shiftedAfterDelete)).toBe(499);
    expect(reconcileLetterAnchor(anchor, shiftedAfterDelete)).toBeNull();

    // If a new contact sorts first in M (or the first M row was deleted) so start_cursor
    // changed, do not shift the old cursor's rows into the wrong slot; reconcile both cursor and offset.
    const shiftedFirstRowChanged: ContactIndexSection[] = [
      { letter: 'A', offset: 0, count: 500, start_cursor: 'cur:A' },
      { letter: 'M', offset: 500, count: 21, start_cursor: 'cur:M0' },
    ];
    expect(resolveEffectiveAnchorOffset(anchor, shiftedFirstRowChanged)).toBe(500);
    expect(reconcileLetterAnchor(anchor, shiftedFirstRowChanged)).toEqual({
      offset: 500,
      cursor: 'cur:M0',
      letter: 'M',
    });

    // If the entire M section disappears, reconcile resets to offset 0.
    const sectionGone: ContactIndexSection[] = [
      { letter: 'A', offset: 0, count: 500, start_cursor: 'cur:A' },
    ];
    expect(reconcileLetterAnchor(anchor, sectionGone)).toEqual({ offset: 0 });

    // resolveJumpAnchor skips refetch when offset is already in loaded window and preserves contactID.
    expect(resolveJumpAnchor({ offset: 12, cursor: 'at:12' }, { windowStartOffset: 10, rawLength: 5 })).toBeNull();
    expect(resolveJumpAnchor({ offset: 2, cursor: 'at:2', letter: 'A' }, { windowStartOffset: 10, rawLength: 5 }))
      .toEqual({ offset: 2, cursor: 'at:2', letter: 'A', contactID: undefined });
    expect(resolveJumpAnchor({ offset: 25, cursor: 'at:25', contactID: 'cnt_025' }, { windowStartOffset: 0, rawLength: 10 }))
      .toEqual({ offset: 25, cursor: 'at:25', letter: undefined, contactID: 'cnt_025' });
    expect(resolveJumpAnchor({ offset: 0, cursor: 'at:0', letter: 'A' }, { windowStartOffset: 10, rawLength: 5 }))
      .toEqual({ offset: 0 });
  });

  it('keeps row positions stable on upward prepend and compacts heldDeletes cleanly', () => {
    const sections: ContactIndexSection[] = [
      { letter: 'A', offset: 0, count: 2, start_cursor: 'at:0' },
      { letter: 'B', offset: 2, count: 2, start_cursor: 'at:2' },
      { letter: 'C', offset: 4, count: 2, start_cursor: 'at:4' },
    ];
    const allRows = [
      makeContact(0, 'Ada'),
      makeContact(1, 'Alan'),
      makeContact(2, 'Bea'),
      makeContact(3, 'Ben'),
      makeContact(4, 'Clara'),
      makeContact(5, 'Cy'),
    ];

    const before = buildLayout({
      rows: allRows.slice(4),
      rawRows: allRows.slice(4),
      heldDeletes: new Set(),
      windowStartOffset: 4,
      sections,
      totalCount: 6,
      hasNextPage: false,
      sort: 'first',
    });
    const claraTopBefore = before.rowTops[0];
    expect(claraTopBefore).toBe(letterHeight * 3 + rowHeight * 4);

    const after = buildLayout({
      rows: allRows.slice(2),
      rawRows: allRows.slice(2),
      heldDeletes: new Set(),
      windowStartOffset: 2,
      sections,
      totalCount: 6,
      hasNextPage: false,
      sort: 'first',
    });
    expect(after.rowTops[2]).toBe(claraTopBefore);
    expect(after.height).toBe(before.height);

    const held = new Set([allRows[2]!.id, allRows[3]!.id]);
    const compacted = buildLayout({
      rows: allRows.slice(2).filter((r) => !held.has(r.id)),
      rawRows: allRows.slice(2),
      heldDeletes: held,
      windowStartOffset: 2,
      sections,
      totalCount: 6,
      hasNextPage: false,
      sort: 'first',
    });
    expect(compacted.letters.map((l) => l.letter)).toEqual(['A', 'C']);
    expect(compacted.rowTops[0]).toBe(letterHeight * 2 + rowHeight * 2);
    expect(compacted.rowDisplayIndices[0]).toBe(2);
    expect(compacted.height).toBe(letterHeight * 2 + rowHeight * 4);
  });

  it('matches server 27-bucket letter folding', () => {
    expect(indexLetter('Alice')).toBe('A');
    expect(indexLetter('Élodie')).toBe('E');
    expect(indexLetter('Åsa')).toBe('A');
    expect(indexLetter('Łukasz')).toBe('L');
    expect(indexLetter('Øyvind')).toBe('O');
    expect(indexLetter('Đorđe')).toBe('D');
    expect(indexLetter('Ægir')).toBe('A');
    expect(indexLetter('Œuvre')).toBe('O');
    expect(indexLetter('straße')).toBe('S');
    expect(indexLetter('Þór')).toBe('T');
    expect(indexLetter('ırmak')).toBe('I');
    expect(indexLetter('Ａlpha')).toBe('A');
    expect(indexLetter('411')).toBe('#');
    expect(indexLetter('東京')).toBe('#');
    expect(indexLetter('')).toBe('#');
  });
});
