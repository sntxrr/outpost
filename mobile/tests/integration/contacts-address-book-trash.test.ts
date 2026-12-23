import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checkResponse,
  createOutpostClient,
  newIdempotencyKey,
  requireData,
} from '@outpost/api-client';

import { hasCapability, MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import {
  deleteAddressBookTrashItem,
  fetchAddressBookTrashDetail,
  fetchAddressBookTrashListIfSupported,
  mergeContactsTrashEntries,
  resolveLocalAddressBookDeleteCopy,
  restoreAddressBookTrashItem,
  supportsAddressBookTrash,
} from '../../src/screens/contacts/address-book-trash';
import { startTestOutpostServer, type TestOutpostServer } from './harness';

async function fetchMetaCapabilities(server: TestOutpostServer): Promise<readonly string[]> {
  const res = await fetch(`${server.baseUrl}/api/v1/meta`);
  assert.equal(res.status, 200, `GET /api/v1/meta failed (${res.status})`);
  const meta = (await res.json()) as { capabilities?: string[] };
  return meta.capabilities ?? [];
}

describe('Mobile Contacts local Address Book bundle Trash & ADR-0037 capability gating (#1320)', () => {
  it('verifies local Address Book bundle Trash, detail preview, atomic restore, permanent delete, and solo-contact separation when address_book_trash is advertised', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
      await server.stop();
    });

    const metaCaps = await fetchMetaCapabilities(server);
    if (!hasCapability(metaCaps, MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH)) {
      t.skip(
        'Server does not advertise address_book_trash capability (ADR-0037 older-server floor compatibility)',
      );
      return;
    }

    const session = await server.bootstrapMobileSession({
      email: 'contacts-book-trash@example.test',
      username: 'contactsbooktrash',
    });

    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(
      hasCapability(meCaps.capabilities, MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH),
      'GET /api/v1/me/capabilities must advertise address_book_trash identically to /api/v1/meta',
    );
    assert.deepEqual([...metaCaps].sort(), [...meCaps.capabilities].sort());
    assert.equal(supportsAddressBookTrash(meCaps.capabilities), true);

    const deleteCopy = resolveLocalAddressBookDeleteCopy('Project Team', meCaps.capabilities, 30);
    assert.equal(deleteCopy.recoverable, true);
    assert.equal(deleteCopy.menuLabel, 'Move to Trash');
    assert.equal(deleteCopy.confirmButtonLabel, 'Move to Trash');
    assert.match(deleteCopy.confirmMessage, /move to Trash for 30 days/i);

    // 1. Create a local Address Book with a Contact Group, a grouped live Contact,
    //    and a separate Contact trashed individually before the book is deleted.
    const book = requireData(
      await session.apiClient.POST('/api/v1/address-books', {
        headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: { name: 'Project Team', color: '#8b5cf6' },
      }),
    );

    requireData(
      await session.apiClient.POST('/api/v1/address-books/{id}/groups', {
        params: { path: { id: book.id } },
        headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: { name: 'Core Leads' },
      }),
    );
    const createdGroups =
      requireData(
        await session.apiClient.GET('/api/v1/address-books/{id}/groups', {
          params: { path: { id: book.id } },
        }),
      ).items ?? [];
    const group = createdGroups.find((g) => g.name === 'Core Leads');
    assert.ok(group, 'Expected created Contact Group in /api/v1/address-books/{id}/groups');
    const groupEtag = group.etag;
    assert.ok(groupEtag, 'Expected ETag on created Contact Group');

    const groupedContactRes = await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
      params: { path: { id: book.id } },
      headers: { 'Idempotency-Key': newIdempotencyKey() },
      body: {
        first_name: 'Ada',
        last_name: 'Lovelace',
        organization: 'Analytical Engine',
      },
    });
    const groupedContact = requireData(groupedContactRes);

    const soloContactRes = await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
      params: { path: { id: book.id } },
      headers: { 'Idempotency-Key': newIdempotencyKey() },
      body: {
        first_name: 'Solo',
        last_name: 'Departed',
      },
    });
    const soloContact = requireData(soloContactRes);
    const soloEtag = soloContactRes.response.headers.get('ETag') ?? soloContact.etag;

    // Add Ada to Core Leads.
    requireData(
      await session.apiClient.PATCH('/api/v1/contact-groups/{id}', {
        params: { path: { id: group.id } },
        headers: { 'If-Match': groupEtag },
        body: { add_contact_ids: [groupedContact.id] },
      }),
    );

    // Trash Solo Departed individually first so it must remain separate from the book bundle.
    checkResponse(
      await session.apiClient.DELETE('/api/v1/contacts/{id}', {
        params: { path: { id: soloContact.id } },
        headers: { 'If-Match': soloEtag },
      }),
    );

    // 2. Move the local Address Book to Trash.
    checkResponse(
      await session.apiClient.DELETE('/api/v1/address-books/{id}', {
        params: { path: { id: book.id } },
      }),
    );

    const liveBooksAfterDelete =
      requireData(await session.apiClient.GET('/api/v1/address-books')).items ?? [];
    assert.equal(
      liveBooksAfterDelete.some((b) => b.id === book.id),
      false,
      'Trashed Address Book must disappear from live /api/v1/address-books',
    );

    // 3. Verify bundle Trash listing, solo Trash separation, detail preview, and merged list.
    const trashedBooks = await fetchAddressBookTrashListIfSupported(
      session.apiClient,
      meCaps.capabilities,
    );
    const bundle = (trashedBooks.items ?? []).find((b) => b.id === book.id);
    assert.ok(bundle, 'Expected deleted local Address Book in /api/v1/contacts/trash/address-books');
    assert.equal(bundle.name, 'Project Team');
    assert.equal(bundle.contact_count, 1);
    assert.equal(bundle.group_count, 1);

    const soloTrash = requireData(await session.apiClient.GET('/api/v1/contacts/trash'));
    const soloItems = soloTrash.items ?? [];
    const soloEntry = soloItems.find((item) => item.id === soloContact.id);
    assert.ok(soloEntry, 'Individually-trashed contact must stay separate in /api/v1/contacts/trash');
    assert.equal(soloEntry.address_book_id, '');
    assert.equal(soloEntry.address_book_name, 'Project Team');
    assert.equal(
      soloItems.some((item) => item.id === groupedContact.id),
      false,
      'Bundled contact must not duplicate as an individual row in /api/v1/contacts/trash',
    );

    const bundleDetail = await fetchAddressBookTrashDetail(session.apiClient, book.id);
    assert.equal(bundleDetail.groups.length, 1);
    assert.equal(bundleDetail.groups[0]?.name, 'Core Leads');
    assert.equal(bundleDetail.groups[0]?.member_count, 1);
    assert.equal(bundleDetail.contacts.length, 1);
    assert.equal(bundleDetail.contacts[0]?.id, groupedContact.id);

    const merged = mergeContactsTrashEntries(soloItems, trashedBooks.items ?? []);
    assert.ok(merged.some((e) => e.kind === 'book' && e.id === book.id));
    assert.ok(merged.some((e) => e.kind === 'contact' && e.id === soloContact.id));

    // 4. Atomically restore the bundle and confirm book, group, membership, and grouped contact return
    //    while the individually-trashed contact remains separate in Trash.
    const restored = await restoreAddressBookTrashItem(session.apiClient, book.id);
    assert.equal(restored.address_book.name, 'Project Team');
    assert.equal(restored.restored_contacts, 1);
    assert.equal(restored.restored_groups, 1);

    const restoredBookId = restored.address_book.id;
    const restoredContacts =
      requireData(
        await session.apiClient.GET('/api/v1/address-books/{id}/contacts', {
          params: { path: { id: restoredBookId } },
        }),
      ).items ?? [];
    assert.deepEqual(
      restoredContacts.map((c) => c.id),
      [groupedContact.id],
    );

    const restoredGroups =
      requireData(
        await session.apiClient.GET('/api/v1/address-books/{id}/groups', {
          params: { path: { id: restoredBookId } },
        }),
      ).items ?? [];
    assert.equal(restoredGroups.length, 1);
    assert.equal(restoredGroups[0]?.name, 'Core Leads');
    assert.equal(restoredGroups[0]?.member_count, 1);

    const restoredMemberships = requireData(
      await session.apiClient.GET('/api/v1/contacts/{id}/groups', {
        params: { path: { id: groupedContact.id } },
      }),
    );
    assert.equal(
      (restoredMemberships.items ?? []).some((g) => g.name === 'Core Leads'),
      true,
      'Restored contact must retain its Contact Group membership',
    );

    const soloTrashAfterRestore =
      requireData(await session.apiClient.GET('/api/v1/contacts/trash')).items ?? [];
    assert.ok(
      soloTrashAfterRestore.some((item) => item.id === soloContact.id),
      'Individually-trashed contact must remain separate in Trash after bundle restore',
    );

    // 5. Re-trash and permanently delete the trashed Address Book bundle.
    checkResponse(
      await session.apiClient.DELETE('/api/v1/address-books/{id}', {
        params: { path: { id: restoredBookId } },
      }),
    );
    await deleteAddressBookTrashItem(session.apiClient, restoredBookId);

    const trashedBooksAfterPermanentDelete = await fetchAddressBookTrashListIfSupported(
      session.apiClient,
      meCaps.capabilities,
    );
    assert.equal(
      (trashedBooksAfterPermanentDelete.items ?? []).some((b) => b.id === restoredBookId),
      false,
    );
    const soloTrashAfterBookPurge =
      requireData(await session.apiClient.GET('/api/v1/contacts/trash')).items ?? [];
    assert.ok(
      soloTrashAfterBookPurge.some((item) => item.id === soloContact.id),
      'Permanently deleting the book bundle must not delete the separate individually-trashed contact',
    );
  });

  it('keeps honest permanent-delete copy and skips /api/v1/contacts/trash/address-books when address_book_trash is absent (ADR-0037 older Instance)', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'contacts-book-legacy@example.test',
      username: 'contactsbooklegacy',
    });

    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    const olderInstanceCaps = meCaps.capabilities.filter(
      (cap) => cap !== MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH,
    );

    assert.equal(supportsAddressBookTrash(olderInstanceCaps), false);

    // Without address_book_trash, deletion copy stays an honest permanent-delete warning.
    const legacyCopy = resolveLocalAddressBookDeleteCopy('Legacy Book', olderInstanceCaps, 30);
    assert.equal(legacyCopy.recoverable, false);
    assert.equal(legacyCopy.menuLabel, 'Delete permanently');
    assert.equal(legacyCopy.confirmTitle, 'Delete "Legacy Book" permanently?');
    assert.equal(legacyCopy.confirmButtonLabel, 'Delete permanently');
    assert.match(legacyCopy.confirmMessage, /permanently deletes/i);
    assert.match(legacyCopy.confirmMessage, /cannot be undone/i);
    assert.doesNotMatch(legacyCopy.confirmMessage, /Trash/i);

    // Spy on HTTP requests against the live server to prove zero calls hit
    // /api/v1/contacts/trash/address-books when the capability is absent.
    const requestedPaths: string[] = [];
    const countingFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requestedPaths.push(url.pathname);
      return fetch(input, init);
    };
    const countingClient = createOutpostClient({
      baseUrl: server.baseUrl,
      auth: { mode: 'bearer', getAccessToken: async () => session.accessToken },
      fetch: countingFetch,
    });

    const emptyBooks = await fetchAddressBookTrashListIfSupported(
      countingClient,
      olderInstanceCaps,
    );
    assert.deepEqual(emptyBooks.items, []);
    assert.equal(
      requestedPaths.some((p) => p.startsWith('/api/v1/contacts/trash/address-books')),
      false,
      'Must never request /api/v1/contacts/trash/address-books when address_book_trash is absent',
    );

    // Baseline local Address Book create/delete and solo Contacts Trash continue working cleanly.
    const book = requireData(
      await countingClient.POST('/api/v1/address-books', {
        headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: { name: 'Legacy Book' },
      }),
    );
    checkResponse(
      await countingClient.DELETE('/api/v1/address-books/{id}', {
        params: { path: { id: book.id } },
      }),
    );
    const soloTrash = requireData(await countingClient.GET('/api/v1/contacts/trash'));
    assert.ok(Array.isArray(soloTrash.items));
    assert.equal(
      requestedPaths.some((p) => p.startsWith('/api/v1/contacts/trash/address-books')),
      false,
    );
  });
});
