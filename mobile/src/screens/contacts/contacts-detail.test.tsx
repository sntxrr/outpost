import { APIError, createOutpostClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Alert, Dimensions } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth';
import { PREFERENCES_QUERY_KEY } from '@/calendar-primitives/calendars';
import * as AuthorizedImageModule from '@/core/AuthorizedImage';
import {
  OverlayDetailHost,
  openInAppLink,
  resetComposerBus,
  resetLinkRouter,
  takePendingComposerRequest,
} from '@/navigation';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider, type ModePreference, type SurfaceStyle } from '@/theme';

import { ContactDetailPane, registerContactsOverlayRenderer } from './ContactDetailPane';
import { ContactEditorSheet, cropContactPhotoToSquareDataUri } from './ContactEditorSheet';
import { ContactPhotoCropModal } from './ContactPhotoCropModal';
import { ContactsScreen } from './ContactsScreen';
import { ContactsTrashView } from './ContactsTrashView';
import {
  buildPhoneSmsUrl,
  buildPhoneTelUrl,
  buildRecentMailSearchQuery,
  buildSafeWebUrl,
  buildSurgicalContactEdit,
  computeSquarePhotoCrop,
  CONTACT_PHOTO_MAX_PX,
  createContactDraftFields,
  findContactMailVIP,
  isPreconditionError,
  OFFLINE_CONTACTS_EDIT_MESSAGE,
  PHOTOS_NOT_WRITABLE_NOTE,
  resolveDefaultWritableBookId,
  validateContactDraft,
  type AddressBook,
  type ContactDetail,
  type GroupSummary,
  type MailAccountResource,
  type MailSearchHit,
  type MailVIPResource,
  type TaskResource,
} from './contacts-queries';

function makeBook(overrides: Partial<AddressBook> = {}): AddressBook {
  return {
    id: 'ab_personal',
    name: 'Personal',
    slug: 'personal',
    color: '#3b82f6',
    contact_count: 5,
    dav_exposed: true,
    photos_writable: true,
    writable: true,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<ContactDetail> = {}): ContactDetail {
  return {
    id: 'cnt_ada',
    address_book_id: 'ab_personal',
    display_name: 'Ada Lovelace',
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    department: 'Computing',
    email: 'ada@example.com',
    phone: '+1 (555) 010-1234',
    etag: '"etag-ada-v1"',
    following_task_count: 0,
    has_photo: false,
    details: [
      { kind: 'EMAIL', line: 10, label: 'Work', value: 'ada@example.com' },
      { kind: 'TEL', line: 11, label: 'Mobile', value: '+1 (555) 010-1234' },
      {
        kind: 'ADR',
        line: 12,
        label: 'Office',
        value: '',
        address: {
          street: '10 Downing St',
          locality: 'London',
          postal_code: 'SW1A 2AA',
          country: 'UK',
        },
      },
      { kind: 'URL', line: 13, label: 'Blog', value: 'https://analytical.example.com' },
      { kind: 'BDAY', line: 14, label: '', value: '1815-12-10' },
      { kind: 'NOTE', line: 15, label: '', value: 'First computer programmer.' },
    ],
    ...overrides,
  };
}

describe('Contacts detail & surgical vCard domain helpers', () => {
  it('builds safe Call (tel:), SMS (sms:), and web URLs', () => {
    expect(buildPhoneTelUrl('+1 (555) 010-1234')).toBe('tel:+15550101234');
    expect(buildPhoneTelUrl('tel:+44 20 7946 0958')).toBe('tel:+442079460958');
    expect(buildPhoneSmsUrl('+1 (555) 010-1234')).toBe('sms:+15550101234');
    expect(buildPhoneTelUrl('---')).toBeNull();

    expect(buildSafeWebUrl('example.com/ada')).toBe('https://example.com/ada');
    expect(buildSafeWebUrl('https://github.com/ada')).toBe('https://github.com/ada');
    expect(buildSafeWebUrl('javascript:alert(1)')).toBeNull();
  });

  it('computes centered square crop rectangles capped at 512x512 without upscaling', () => {
    expect(CONTACT_PHOTO_MAX_PX).toBe(512);
    expect(computeSquarePhotoCrop(1600, 900)).toEqual({
      originX: 350,
      originY: 0,
      width: 900,
      height: 900,
      targetSize: 512,
    });
    expect(computeSquarePhotoCrop(300, 420)).toEqual({
      originX: 0,
      originY: 60,
      width: 300,
      height: 300,
      targetSize: 300,
    });
  });

  it('builds Recent Mail queries across up to 3 deduplicated valid email addresses', () => {
    const query = buildRecentMailSearchQuery([
      'ada@example.com',
      'ADA@example.com',
      'not-an-email',
      'lovelace@work.org',
      'third@org.net',
      'fourth@ignored.net',
    ]);
    expect(query.addresses).toEqual([
      'ada@example.com',
      'lovelace@work.org',
      'third@org.net',
    ]);
    expect(query.fullQuery).toBe(
      'with:"ada@example.com" with:"lovelace@work.org" with:"third@org.net"',
    );
    expect(query.cardQuery).toBe(
      'with:"ada@example.com" with:"lovelace@work.org" with:"third@org.net" -in:drafts',
    );
  });

  it('matches Mail VIP entries strictly by contact kind and contact_id', () => {
    const vips: MailVIPResource[] = [
      {
        id: 'mvp_email',
        kind: 'email',
        email_address: 'ada@example.com',
        display_name: 'ada@example.com',
        emails: ['ada@example.com'],
        created_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 'mvp_contact',
        kind: 'contact',
        contact_id: 'cnt_ada',
        display_name: 'Ada Lovelace',
        emails: ['ada@example.com'],
        created_at: '2026-01-02T00:00:00Z',
      },
    ];
    expect(findContactMailVIP(vips, 'cnt_ada')?.id).toBe('mvp_contact');
    expect(findContactMailVIP(vips, 'cnt_missing')).toBeUndefined();
  });

  it('defaults new contact target book to active writable book or first writable book from All Contacts / read-only scope', () => {
    const readOnly = makeBook({ id: 'ab_ro', name: 'Corp', writable: false });
    const personal = makeBook({ id: 'ab_personal', name: 'Personal', writable: true });
    const team = makeBook({ id: 'ab_team', name: 'Team', writable: true });
    const books = [readOnly, personal, team];

    expect(resolveDefaultWritableBookId(books, { kind: 'all' })).toBe('ab_personal');
    expect(resolveDefaultWritableBookId(books, { kind: 'book', bookId: 'ab_ro' })).toBe(
      'ab_personal',
    );
    expect(resolveDefaultWritableBookId(books, { kind: 'book', bookId: 'ab_team' })).toBe(
      'ab_team',
    );
    expect(
      resolveDefaultWritableBookId(books, { kind: 'group', bookId: 'ab_team', groupId: 'grp_1' }),
    ).toBe('ab_team');
    expect(resolveDefaultWritableBookId([readOnly], { kind: 'all' })).toBeNull();
  });

  it('builds lossless surgical vCard PATCH payloads preserving line numbers, custom X-ABLABEL, other_date, and removals', () => {
    const original = makeDetail();
    const fields = createContactDraftFields(original);

    // Unmodified draft produces an empty patch.
    expect(buildSurgicalContactEdit(original, fields)).toEqual({});

    // Edit last name, rename an existing email label (X-ABLABEL), remove the URL line, and add an Other important date.
    const nextNames = { ...fields.names, last_name: 'Byron' };
    const nextRows = fields.rows.map((row) => {
      if (row.line === 10) {
        return { ...row, label: 'Research' };
      }
      if (row.line === 13) {
        return { ...row, removed: true };
      }
      return row;
    });
    nextRows.push({
      key: fields.nextKey + 1,
      kind: 'ANNIVERSARY',
      other_date: true,
      line: -1,
      label: 'First Paper',
      value: '1843-09-01',
      removed: false,
    });

    const patch = buildSurgicalContactEdit(original, {
      names: nextNames,
      rows: nextRows,
      photo: undefined,
    });

    expect(patch).toEqual({
      last_name: 'Byron',
      details: [
        { kind: 'EMAIL', line: 10, label: 'Research', value: 'ada@example.com' },
        { kind: 'URL', line: 13, label: 'Blog', value: '', address: undefined },
        {
          kind: 'ANNIVERSARY',
          other_date: true,
          line: -1,
          label: 'First Paper',
          value: '1843-09-01',
        },
      ],
    });
  });

  it('validates contact drafts and detects 412/428 precondition errors', () => {
    const blank = createContactDraftFields(undefined);
    expect(validateContactDraft(undefined, blank)?.field).toBe('first_name');

    const badDate = {
      ...blank,
      names: { ...blank.names, first_name: 'Ada' },
      rows: [
        ...blank.rows,
        { key: 99, kind: 'BDAY' as const, line: -1, label: '', value: '2026-02-30', removed: false },
      ],
    };
    expect(validateContactDraft(undefined, badDate)?.field).toBe(99);

    const goodYearlessBday = {
      ...blank,
      names: { ...blank.names, first_name: 'Ada' },
      rows: [
        ...blank.rows,
        { key: 100, kind: 'BDAY' as const, line: -1, label: '', value: '--1210', removed: false },
      ],
    };
    expect(validateContactDraft(undefined, goodYearlessBday)).toBeNull();

    expect(isPreconditionError(new APIError(412, 'precondition_failed'))).toBe(true);
    expect(isPreconditionError(new APIError(428, 'precondition_required'))).toBe(true);
    expect(isPreconditionError(new APIError(409, 'conflict'))).toBe(false);
  });
});

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(payload: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return new Response(payload === undefined ? null : JSON.stringify(payload), {
    status,
    headers: {
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(extraHeaders ?? {}),
    },
  });
}

function mockViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };
}

function createFakeDetailServer(options?: {
  books?: AddressBook[];
  detailsById?: Record<string, ContactDetail>;
  groupsByBook?: Record<string, GroupSummary[]>;
  membershipsByContact?: Record<string, { items: GroupSummary[]; inline_categories: string[] }>;
  mailAccounts?: MailAccountResource[];
  vips?: MailVIPResource[];
  recentMail?: MailSearchHit[];
  linkedTasks?: TaskResource[];
  /** The User's synced `external_lookups_enabled` (Address → Maps gate). Defaults to on. */
  externalLookupsEnabled?: boolean;
}) {
  const requests: RecordedRequest[] = [];
  const books: AddressBook[] = options?.books ?? [
    makeBook({ id: 'ab_personal', name: 'Personal', writable: true, photos_writable: true }),
    makeBook({ id: 'ab_team', name: 'Team', color: '#10b981', writable: true, photos_writable: false }),
    makeBook({
      id: 'ab_corp',
      name: 'Corp Directory',
      color: '#f59e0b',
      sync_connection_id: 'conn_corp',
      writable: false,
      photos_writable: false,
    }),
  ];
  const detailsById: Record<string, ContactDetail> = {
    cnt_ada: makeDetail({
      id: 'cnt_ada',
      address_book_id: 'ab_personal',
      details: [
        { kind: 'EMAIL', line: 10, label: 'Work', value: 'ada@example.com' },
        { kind: 'EMAIL', line: 11, label: 'Personal', value: 'ada.home@example.net' },
        { kind: 'TEL', line: 12, label: 'Mobile', value: '+1-555-010-1234' },
        { kind: 'TEL', line: 13, label: 'Office', value: '+1-555-010-5678' },
        {
          kind: 'ADR',
          line: 14,
          label: 'Office',
          value: '',
          address: { street: '10 Downing St', locality: 'London', country: 'UK' },
        },
        { kind: 'URL', line: 15, label: 'Blog', value: 'https://analytical.example.com' },
        { kind: 'BDAY', line: 16, label: '', value: '1815-12-10' },
        { kind: 'NOTE', line: 17, label: '', value: 'Pioneer of computing.' },
      ],
    }),
    cnt_zoe: makeDetail({
      id: 'cnt_zoe',
      address_book_id: 'ab_corp',
      display_name: 'Zoe Alvarez',
      first_name: 'Zoe',
      last_name: 'Alvarez',
      organization: 'Corp Global',
      email: 'zoe@corp.example.com',
      phone: '+1-555-019-9999',
      etag: '"etag-zoe-v1"',
      details: [
        { kind: 'EMAIL', line: 20, label: 'Work', value: 'zoe@corp.example.com' },
        { kind: 'TEL', line: 21, label: 'Work', value: '+1-555-019-9999' },
      ],
    }),
    ...(options?.detailsById ?? {}),
  };

  const groupsByBook: Record<string, GroupSummary[]> = options?.groupsByBook ?? {
    ab_personal: [
      { id: 'grp_family', address_book_id: 'ab_personal', name: 'Family', etag: '"grp-fam-v1"', member_count: 1 },
      { id: 'grp_vip', address_book_id: 'ab_personal', name: 'VIP Clients', etag: '"grp-vip-v1"', member_count: 0 },
    ],
    ab_corp: [
      { id: 'grp_exec', address_book_id: 'ab_corp', name: 'Leadership', etag: '"grp-exec-v1"', member_count: 1 },
    ],
  };

  const membershipsByContact: Record<string, { items: GroupSummary[]; inline_categories: string[] }> =
    options?.membershipsByContact ?? {
      cnt_ada: {
        items: [groupsByBook.ab_personal![0]!],
        inline_categories: ['Alumni', 'Conference 2025'],
      },
      cnt_zoe: {
        items: [groupsByBook.ab_corp![0]!],
        inline_categories: ['Directory Sync'],
      },
    };

  const mailAccounts: MailAccountResource[] = options?.mailAccounts ?? [
    {
      id: 'mac_1',
      name: 'Work Mail',
      email: 'me@example.com',
      color: '#3b82f6',
      auth_kind: 'password',
      etag: '"mac-1"',
      has_pinned_cert: false,
      has_smtp: true,
      include_in_all_inboxes: true,
      local_copy_window: '90d',
      plain_text_default: false,
      protocol: 'imap',
      provider: 'generic',
      saves_sent_mail: false,
      search_all_mail: false,
      smtp_max_message_bytes: 26214400,
      imap_host: 'imap.example.com',
      imap_port: 993,
      imap_security: 'tls',
      imap_username: 'me@example.com',
      smtp_host: 'smtp.example.com',
      smtp_port: 465,
      smtp_security: 'tls',
      smtp_username: 'me@example.com',
      state: 'ready',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ];

  let vips: MailVIPResource[] = [...(options?.vips ?? [])];

  const recentMail: MailSearchHit[] = options?.recentMail ?? [
    {
      id: 'msg_1',
      account_id: 'mac_1',
      folder_id: 'mfl_inbox',
      folder_name: 'Inbox',
      folder_role: 'inbox',
      thread_id: 'thr_1',
      uid: 101,
      etag: '"m1"',
      subject: 'Engine blueprints',
      subject_highlight: { text: 'Engine blueprints', spans: [] },
      snippet: 'Attached are the latest notes.',
      from: { name: 'Ada Lovelace', address: 'ada@example.com' },
      to: [{ name: 'Me', address: 'me@example.com' }],
      received_at: '2026-12-18T10:00:00Z',
      sort_at: '2026-12-18T10:00:00Z',
      size_bytes: 1200,
      has_attachments: false,
      has_html: false,
      is_answered: false,
      is_draft: false,
      is_flagged: false,
      is_pinned: false,
      is_read: true,
    },
  ];

  const linkedTasks: TaskResource[] = options?.linkedTasks ?? [
    {
      id: 'tsk_1',
      ref: 'T-42',
      task_number: 42,
      title: 'Send birthday card to Ada',
      description: '',
      priority: 'medium',
      column_id: 'col_1',
      position: 'a0',
      has_recurrence: false,
      version: 1,
      etag: '"t1"',
      links: [{ kind: 'contact', target_id: 'cnt_ada', title: 'Ada Lovelace', status: 'live' }],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    {
      id: 'tsk_wait',
      ref: 'T-43',
      task_number: 43,
      title: 'Waiting on Ada Lovelace for notes',
      description: '',
      priority: 'medium',
      column_id: 'col_1',
      position: 'a1',
      has_recurrence: false,
      is_blocked: true,
      waiting_on: [{ kind: 'contact', target_id: 'cnt_ada', label: 'Ada Lovelace', status: 'live' }],
      version: 1,
      etag: '"t2"',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ];

  const fakeFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const rawBody = method !== 'GET' && method !== 'HEAD' ? await req.text() : '';
    const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    requests.push({ method, path: url.pathname, search: url.search, headers, body: parsedBody });

    if (method === 'GET' && url.pathname === '/api/v1/address-books') {
      return jsonResponse({ items: books, has_more: false, next_cursor: null });
    }

    if (method === 'GET' && url.pathname === '/api/v1/me/capabilities') {
      return jsonResponse({
        capabilities: [MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE],
        features: { external_lookups: true },
      });
    }

    if (method === 'GET' && url.pathname === '/api/v1/me/preferences') {
      return jsonResponse({ external_lookups_enabled: options?.externalLookupsEnabled ?? true });
    }

    const detailMatch = /^\/api\/v1\/contacts\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && detailMatch) {
      const card = detailsById[detailMatch[1]!];
      if (!card) return jsonResponse({ title: 'Not found' }, 404);
      return jsonResponse(card, 200, { ETag: card.etag });
    }

    const membershipsMatch = /^\/api\/v1\/contacts\/([^/]+)\/groups$/.exec(url.pathname);
    if (method === 'GET' && membershipsMatch) {
      const m = membershipsByContact[membershipsMatch[1]!] ?? { items: [], inline_categories: [] };
      return jsonResponse({ items: m.items, inline_categories: m.inline_categories, has_more: false, next_cursor: null });
    }

    const exportMatch = /^\/api\/v1\/contacts\/([^/]+)\/export$/.exec(url.pathname);
    if (method === 'GET' && exportMatch) {
      return new Response('BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Exported Contact\r\nEND:VCARD\r\n', {
        status: 200,
        headers: { 'Content-Type': 'text/vcard' },
      });
    }

    const groupEditMatch = /^\/api\/v1\/contact-groups\/([^/]+)$/.exec(url.pathname);
    if (method === 'PATCH' && groupEditMatch) {
      const groupId = groupEditMatch[1]!;
      const body = parsedBody as { add_contact_ids?: string[]; remove_contact_ids?: string[] };
      const allGroups = Object.values(groupsByBook).flat();
      const grp = allGroups.find((g) => g.id === groupId);
      if (grp && body.add_contact_ids) {
        for (const cid of body.add_contact_ids) {
          const entry = membershipsByContact[cid] ?? { items: [], inline_categories: [] };
          if (!entry.items.some((g) => g.id === groupId)) {
            entry.items = [...entry.items, grp];
          }
          membershipsByContact[cid] = entry;
        }
      }
      if (body.remove_contact_ids) {
        for (const cid of body.remove_contact_ids) {
          const entry = membershipsByContact[cid];
          if (entry) {
            entry.items = entry.items.filter((g) => g.id !== groupId);
          }
        }
      }
      return jsonResponse({ vcard: 'BEGIN:VCARD\nEND:VCARD' }, 200);
    }

    if (method === 'GET' && url.pathname === '/api/v1/mail/accounts') {
      return jsonResponse({ items: mailAccounts, has_more: false, next_cursor: null });
    }

    if (method === 'GET' && url.pathname === '/api/v1/mail/vips') {
      return jsonResponse({
        items: vips,
        resolved_emails: vips.flatMap((v) => v.emails),
      });
    }

    if (method === 'POST' && url.pathname === '/api/v1/mail/vips') {
      const body = parsedBody as { contact_id: string };
      const card = detailsById[body.contact_id];
      const created: MailVIPResource = {
        id: `mvp_${body.contact_id}`,
        kind: 'contact',
        contact_id: body.contact_id,
        display_name: card?.display_name ?? body.contact_id,
        emails: card?.email ? [card.email] : [],
        created_at: '2026-12-19T00:00:00Z',
      };
      vips = [created, ...vips];
      return jsonResponse(created, 201);
    }

    const vipDelMatch = /^\/api\/v1\/mail\/vips\/([^/]+)$/.exec(url.pathname);
    if (method === 'DELETE' && vipDelMatch) {
      vips = vips.filter((v) => v.id !== vipDelMatch[1]);
      return jsonResponse(undefined, 204);
    }

    if (method === 'GET' && url.pathname === '/api/v1/mail/search') {
      return jsonResponse({
        items: recentMail,
        total_count: recentMail.length,
        has_more: false,
        next_cursor: null,
      });
    }

    if (method === 'GET' && url.pathname === '/api/v1/tasks/linked') {
      return jsonResponse({ items: linkedTasks });
    }

    if (method === 'GET' && url.pathname === '/api/v1/tasks/columns') {
      return jsonResponse({
        items: [
          { id: 'col_1', name: 'Inbox', role: 'inbox', position: 0 },
          { id: 'col_done', name: 'Done', role: 'done', position: 1 },
        ],
      });
    }

    if (method === 'POST' && url.pathname === '/api/v1/tasks') {
      const body = (parsedBody ?? {}) as Record<string, unknown>;
      const created: TaskResource = {
        id: 'tsk_created',
        ref: 'T-44',
        task_number: 44,
        title: String(body.title ?? ''),
        description: '',
        priority: 'none',
        column_id: 'col_1',
        position: 'a2',
        has_recurrence: false,
        version: 1,
        etag: '"t44"',
        created_at: '2026-12-20T00:00:00Z',
        updated_at: '2026-12-20T00:00:00Z',
      };
      linkedTasks.push(created);
      return jsonResponse(created, 201);
    }

    const completeMatch = /^\/api\/v1\/tasks\/([^/]+)\/complete$/.exec(url.pathname);
    if (method === 'POST' && completeMatch) {
      const idx = linkedTasks.findIndex((t) => t.id === completeMatch[1]);
      const target = idx >= 0 ? linkedTasks[idx]! : linkedTasks[0]!;
      const updated: TaskResource = {
        ...target,
        column_id: 'col_done',
        completed_at: '2026-12-20T10:00:00Z',
        version: target.version + 1,
        etag: `"t-done-${target.version + 1}"`,
      };
      if (idx >= 0) linkedTasks[idx] = updated;
      return jsonResponse(updated, 200);
    }

    const bulkMatch = /^\/api\/v1\/address-books\/([^/]+)\/contacts\/bulk$/.exec(url.pathname);
    if (method === 'POST' && bulkMatch) {
      const body = parsedBody as { contacts?: { id: string }[] };
      return jsonResponse({ count: body.contacts?.length ?? 1 });
    }

    return jsonResponse({ title: `Not found: ${method} ${url.pathname}` }, 404);
  };

  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    fetch: fakeFetch,
    auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
  });

  return { apiClient, requests, books, groupsByBook, detailsById };
}

describe('ContactDetailPane', () => {
  beforeEach(() => {
    resetComposerBus();
    resetLinkRouter();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetComposerBus();
    resetLinkRouter();
  });

  it('renders 4-button quick-action bar (Call/SMS/Email/Add to Tasks + multi-value picker), tap-to-act + Copy on every field, Mail VIP, groups + imported categories, Recent Mail, and interactive Waiting On & Linked Tasks with inline checkboxes', async () => {
    const metrics = mockViewport(390, 844);
    const server = createFakeDetailServer();
    const openUrl = jest.fn().mockResolvedValue(undefined);
    const openWebBrowser = jest.fn().mockResolvedValue(undefined);
    const copyToClipboard = jest.fn().mockResolvedValue(undefined);
    const onShowAllInMail = jest.fn();
    const mapsOpened: string[] = [];
    const mapsHandoffDeps = {
      platform: 'android' as const,
      canOpenURL: async () => true,
      openURL: async (url: string) => {
        mapsOpened.push(url);
      },
      chooseApp: async () => null,
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactDetailPane
              contactId="cnt_ada"
              book={server.books[0]}
              books={server.books}
              groupsByBook={server.groupsByBook}
              apiClient={server.apiClient}
              openUrl={openUrl}
              mapsHandoffDeps={mapsHandoffDeps}
              openWebBrowser={openWebBrowser}
              copyToClipboard={copyToClipboard}
              onShowAllInMail={onShowAllInMail}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('contact-detail-name').props.children).toBe('Ada Lovelace');
        expect(screen.getByTestId('contact-mail-vip-toggle')).toBeTruthy();
        expect(screen.getByText('Engine blueprints')).toBeTruthy();
        expect(screen.getByTestId('linked-task-row-T-42')).toBeTruthy();
        expect(screen.getByTestId('contact-waiting-on-tasks')).toBeTruthy();
        expect(screen.getByTestId('linked-task-row-T-43')).toBeTruthy();
      });

      // Wave 2 4-button quick-action bar (Call, Message, Email, Add to Tasks).
      expect(screen.getByTestId('contact-quick-call')).toBeTruthy();
      expect(screen.getByTestId('contact-quick-sms')).toBeTruthy();
      expect(screen.getByTestId('contact-quick-email')).toBeTruthy();
      expect(screen.getByTestId('contact-quick-add-to-tasks')).toBeTruthy();

      // Multi-phone Call opens quick picker and dials selected number via tel:.
      await fireEvent.press(screen.getByTestId('contact-quick-call'));
      expect(screen.getByTestId('contact-quick-picker')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('contact-quick-picker-choice-1'));
      expect(openUrl).toHaveBeenCalledWith('tel:+15550105678');

      // Multi-phone SMS opens quick picker and sends sms:.
      await fireEvent.press(screen.getByTestId('contact-quick-sms'));
      await fireEvent.press(screen.getByTestId('contact-quick-picker-choice-0'));
      expect(openUrl).toHaveBeenCalledWith('sms:+15550101234');

      // Multi-email Email opens quick picker and dispatches to #1085 composer bus.
      await fireEvent.press(screen.getByTestId('contact-quick-email'));
      await fireEvent.press(screen.getByTestId('contact-quick-picker-choice-1'));
      const pendingCompose = takePendingComposerRequest();
      expect(pendingCompose?.seed.source).toBe('contacts');
      expect(pendingCompose?.seed.to).toEqual([
        { email: 'ada.home@example.net', name: 'Ada Lovelace' },
      ]);

      // Tap-to-act on Address opens Maps and URL opens system browser; Copy works on every field.
      await fireEvent.press(await screen.findByTestId('contact-field-act-14'));
      await waitFor(() => {
        expect(mapsOpened).toEqual(['geo:0,0?q=10%20Downing%20St%2C%20London%2C%20UK']);
      });

      await fireEvent.press(screen.getByTestId('contact-field-act-15'));
      expect(openWebBrowser).toHaveBeenCalledWith('https://analytical.example.com/');

      await fireEvent.press(screen.getByTestId('contact-field-copy-10'));
      expect(copyToClipboard).toHaveBeenCalledWith('ada@example.com');
      await fireEvent.press(screen.getByTestId('contact-field-copy-17'));
      expect(copyToClipboard).toHaveBeenCalledWith('Pioneer of computing.');

      // Mail VIP toggle creates and removes contact VIP.
      await fireEvent.press(screen.getByTestId('contact-mail-vip-toggle'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) =>
              r.method === 'POST' &&
              r.path === '/api/v1/mail/vips' &&
              (r.body as { contact_id?: string })?.contact_id === 'cnt_ada',
          ),
        ).toBe(true);
      });

      await waitFor(() => {
        expect(screen.getByTestId('contact-mail-vip-toggle').props.accessibilityState?.selected).toBe(
          true,
        );
      });

      await fireEvent.press(screen.getByTestId('contact-mail-vip-toggle'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) => r.method === 'DELETE' && r.path === '/api/v1/mail/vips/mvp_cnt_ada',
          ),
        ).toBe(true);
      });

      // Group chips (+ / x when writable) and read-only Imported categories.
      expect(screen.getByTestId('contact-group-chip-grp_family')).toBeTruthy();
      expect(screen.getByTestId('contact-imported-categories')).toBeTruthy();
      expect(screen.getByText('Alumni')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('contact-group-add-button'));
      await fireEvent.press(screen.getByTestId('contact-group-picker-grp_vip'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) =>
              r.method === 'PATCH' &&
              r.path === '/api/v1/contact-groups/grp_vip' &&
              JSON.stringify(r.body).includes('cnt_ada'),
          ),
        ).toBe(true);
      });

      await fireEvent.press(screen.getByTestId('contact-group-remove-grp_family'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) =>
              r.method === 'PATCH' &&
              r.path === '/api/v1/contact-groups/grp_family' &&
              JSON.stringify(r.body).includes('remove_contact_ids'),
          ),
        ).toBe(true);
      });

      // Recent Mail "Show all in Mail" callback.
      await fireEvent.press(screen.getByTestId('contact-recent-mail-show-all'));
      expect(onShowAllInMail).toHaveBeenCalledWith(
        'with:"ada@example.com" with:"ada.home@example.net"',
      );

      // Linked Tasks & Waiting On Tasks have working inline checkboxes (#1126).
      await fireEvent.press(screen.getByTestId('linked-task-checkbox-T-43'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) => r.method === 'POST' && r.path === '/api/v1/tasks/tsk_wait/complete',
          ),
        ).toBe(true);
      });

      // 4th quick-action button ("Add to Tasks") opens AddToTasksSheet -> New task pre-filled with "Waiting on @Ada Lovelace".
      await fireEvent.press(screen.getByTestId('contact-quick-add-to-tasks'));
      await waitFor(() => {
        expect(screen.getByTestId('add-to-tasks-new-task')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-input').props.value).toBe(
          'Waiting on @Ada Lovelace',
        );
      });
      await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) =>
              r.method === 'POST' &&
              r.path === '/api/v1/tasks' &&
              JSON.stringify(r.body).includes('"waiting_on"') &&
              JSON.stringify(r.body).includes('cnt_ada'),
          ),
        ).toBe(true);
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('shows a Contact address as plain text with no Maps handoff when optional external lookups are off', async () => {
    const metrics = mockViewport(390, 844);
    const server = createFakeDetailServer({ externalLookupsEnabled: false });
    const mapsOpened: string[] = [];
    const canOpenURL = jest.fn(async () => true);
    const mapsHandoffDeps = {
      platform: 'ios' as const,
      canOpenURL,
      openURL: async (url: string) => {
        mapsOpened.push(url);
      },
      chooseApp: async () => 'apple' as const,
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactDetailPane
              contactId="cnt_ada"
              book={server.books[0]}
              books={server.books}
              groupsByBook={server.groupsByBook}
              apiClient={server.apiClient}
              mapsHandoffDeps={mapsHandoffDeps}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      const addressRow = await screen.findByTestId('contact-field-14');
      // Wait until the opt-out preference has loaded, then the row stays plain text.
      await waitFor(() => {
        expect(queryClient.getQueryData(PREFERENCES_QUERY_KEY)).toEqual({
          external_lookups_enabled: false,
        });
      });
      expect(addressRow).toHaveTextContent(/10 Downing St/);
      expect(screen.queryByTestId('contact-field-act-14')).toBeNull();
      // Copy still works on the plain address.
      expect(screen.getByTestId('contact-field-copy-14')).toBeTruthy();
      expect(canOpenURL).not.toHaveBeenCalled();
      expect(mapsOpened).toEqual([]);
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('shows read-only lock banner hiding Edit/Delete/Move/Group-edit while keeping Copy to writable book, Export .vcf, Call/SMS/Email, and Mail VIP active', async () => {
    const metrics = mockViewport(390, 844);
    const server = createFakeDetailServer();
    const exportVCard = jest.fn().mockResolvedValue(undefined);
    const onCopyToBook = jest.fn().mockResolvedValue(undefined);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactDetailPane
              contactId="cnt_zoe"
              book={server.books[2]}
              books={server.books}
              groupsByBook={server.groupsByBook}
              apiClient={server.apiClient}
              exportVCard={exportVCard}
              onCopyToBook={onCopyToBook}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Zoe Alvarez')).toBeTruthy();
        expect(screen.getByTestId('contact-readonly-banner')).toBeTruthy();
        expect(screen.getByTestId('contact-mail-vip-toggle')).toBeTruthy();
      });

      // Edit, Delete, Move, and Group + / x are hidden on read-only Address Books.
      expect(screen.queryByTestId('contact-action-edit')).toBeNull();
      expect(screen.queryByTestId('contact-action-delete')).toBeNull();
      expect(screen.queryByTestId('contact-action-move')).toBeNull();
      expect(screen.queryByTestId('contact-group-add-button')).toBeNull();
      expect(screen.queryByTestId('contact-group-remove-grp_exec')).toBeNull();

      // Mail VIP works on read-only/synced books too.
      await fireEvent.press(screen.getByTestId('contact-mail-vip-toggle'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) =>
              r.method === 'POST' &&
              r.path === '/api/v1/mail/vips' &&
              (r.body as { contact_id?: string })?.contact_id === 'cnt_zoe',
          ),
        ).toBe(true);
      });

      // Export .vcf works on read-only books.
      await fireEvent.press(screen.getByTestId('contact-action-export-vcf'));
      expect(exportVCard).toHaveBeenCalledWith('cnt_zoe', 'Zoe Alvarez');

      // Copy to writable Address Book works on read-only books.
      await fireEvent.press(screen.getByTestId('contact-action-copy'));
      expect(screen.getByTestId('contact-book-transfer-picker')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('contact-book-transfer-option-ab_personal'));
      expect(onCopyToBook).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cnt_zoe' }),
        '"etag-zoe-v1"',
        'ab_personal',
      );
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('fetches Mail VIPs in parallel with Mail accounts without a serial waterfall while still hiding Mail VIP when no account is connected', async () => {
    const metrics = mockViewport(390, 844);
    let resolveMailAccounts!: (response: Response) => void;
    const mailAccountsPending = new Promise<Response>((resolve) => {
      resolveMailAccounts = resolve;
    });

    const baseServer = createFakeDetailServer();
    const requestPaths: string[] = [];
    const customFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      requestPaths.push(`${req.method.toUpperCase()} ${url.pathname}`);
      if (req.method.toUpperCase() === 'GET' && url.pathname === '/api/v1/mail/accounts') {
        return mailAccountsPending;
      }
      if (req.method.toUpperCase() === 'GET' && url.pathname === '/api/v1/mail/vips') {
        return jsonResponse({ items: [], resolved_emails: [] });
      }
      if (req.method.toUpperCase() === 'GET' && url.pathname === '/api/v1/contacts/cnt_ada') {
        const card = baseServer.detailsById.cnt_ada!;
        return jsonResponse(card, 200, { ETag: card.etag });
      }
      if (req.method.toUpperCase() === 'GET' && url.pathname === '/api/v1/contacts/cnt_ada/groups') {
        return jsonResponse({ items: [], inline_categories: [], has_more: false, next_cursor: null });
      }
      if (req.method.toUpperCase() === 'GET' && url.pathname === '/api/v1/tasks/linked') {
        return jsonResponse({ items: [] });
      }
      if (req.method.toUpperCase() === 'GET' && url.pathname === '/api/v1/mail/search') {
        return jsonResponse({ items: [], total_count: 0, has_more: false, next_cursor: null });
      }
      return jsonResponse({ items: [] });
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: customFetch,
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactDetailPane
              contactId="cnt_ada"
              book={baseServer.books[0]}
              books={baseServer.books}
              groupsByBook={baseServer.groupsByBook}
              apiClient={apiClient}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      // While /api/v1/mail/accounts is still pending, /api/v1/mail/vips MUST already be requested in parallel.
      await waitFor(() => {
        expect(screen.getByTestId('contact-detail-name').props.children).toBe('Ada Lovelace');
        expect(requestPaths).toContain('GET /api/v1/mail/accounts');
        expect(requestPaths).toContain('GET /api/v1/mail/vips');
      });

      // Toggle stays hidden until mail accounts confirm at least one connected account.
      expect(screen.queryByTestId('contact-mail-vip-toggle')).toBeNull();

      // Resolving mail accounts immediately unlocks the toggle with zero additional VIP request.
      const vipCountBeforeResolve = requestPaths.filter((p) => p === 'GET /api/v1/mail/vips').length;
      await act(async () => {
        resolveMailAccounts(
          jsonResponse({
            items: [
              {
                id: 'mac_1',
                name: 'Work Mail',
                email: 'me@example.com',
                color: '#3b82f6',
                auth_kind: 'password',
                etag: '"mac-1"',
                has_pinned_cert: false,
                has_smtp: true,
                include_in_all_inboxes: true,
                local_copy_window: '90d',
                plain_text_default: false,
                protocol: 'imap',
                provider: 'generic',
                saves_sent_mail: false,
                search_all_mail: false,
                smtp_max_message_bytes: 26214400,
                imap_host: 'imap.example.com',
                imap_port: 993,
                imap_security: 'tls',
                imap_username: 'me@example.com',
                smtp_host: 'smtp.example.com',
                smtp_port: 465,
                smtp_security: 'tls',
                smtp_username: 'me@example.com',
                state: 'ready',
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            ],
            has_more: false,
            next_cursor: null,
          }),
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId('contact-mail-vip-toggle')).toBeTruthy();
      });
      expect(requestPaths.filter((p) => p === 'GET /api/v1/mail/vips').length).toBe(
        vipCountBeforeResolve,
      );
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('hides Mail VIP when trashed or when no Mail Account is connected, and guards mutations offline with "Connect to edit contacts"', async () => {
    const metrics = mockViewport(390, 844);
    const serverNoMail = createFakeDetailServer({ mailAccounts: [] });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const openUrl = jest.fn().mockResolvedValue(undefined);
    const view1 = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactDetailPane
              contactId="cnt_ada"
              summary={{
                id: 'cnt_ada',
                address_book_id: 'ab_personal',
                display_name: 'Ada Lovelace',
                first_name: 'Ada',
                last_name: 'Lovelace',
                organization: 'Analytical Engine',
                email: 'ada@example.com',
                phone: '+1-555-010-1234',
                etag: '"etag-ada-v1"',
              }}
              book={serverNoMail.books[0]}
              books={serverNoMail.books}
              groupsByBook={serverNoMail.groupsByBook}
              apiClient={serverNoMail.apiClient}
              openUrl={openUrl}
              onEdit={jest.fn()}
              onDelete={jest.fn()}
              isOffline
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('contact-detail-name').props.children).toBe('Ada Lovelace');
      });
      // Cached Call/SMS/Email still work offline.
      await fireEvent.press(screen.getByTestId('contact-quick-call'));
      expect(openUrl).toHaveBeenCalledWith('tel:+15550101234');
      // No Mail Account connected -> Mail VIP hidden.
      expect(screen.queryByTestId('contact-mail-vip-toggle')).toBeNull();
      // Offline state shows exact copy and disables mutation controls.
      expect(screen.getByTestId('contact-offline-banner')).toBeTruthy();
      expect(screen.getByText(OFFLINE_CONTACTS_EDIT_MESSAGE)).toBeTruthy();
      expect(screen.getByTestId('contact-action-edit').props.accessibilityState?.disabled).toBe(
        true,
      );
      expect(screen.getByTestId('contact-action-delete').props.accessibilityState?.disabled).toBe(
        true,
      );
    } finally {
      await view1.unmount();
      queryClient.clear();
    }

    // With Mail Account connected but trashed=true -> Mail VIP still hidden.
    const serverWithMail = createFakeDetailServer();
    const view2 = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactDetailPane
              contactId="cnt_ada"
              book={serverWithMail.books[0]}
              books={serverWithMail.books}
              groupsByBook={serverWithMail.groupsByBook}
              apiClient={serverWithMail.apiClient}
              trashed
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
      });
      expect(screen.queryByTestId('contact-mail-vip-toggle')).toBeNull();
    } finally {
      await view2.unmount();
      queryClient.clear();
    }
  });

  it('registers with #1085 OverlayDetailHost so in-app contact links open ContactDetailPane in an overlay', async () => {
    const metrics = mockViewport(390, 844);
    const server = createFakeDetailServer();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const unregister = registerContactsOverlayRenderer({
      getApiClient: () => server.apiClient,
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <OverlayDetailHost />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await act(async () => {
        openInAppLink('/contacts/cnt_ada', { label: 'Ada Lovelace' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-host')).toBeTruthy();
        expect(screen.getByTestId('contact-detail-pane')).toBeTruthy();
        expect(screen.getByTestId('contact-quick-call')).toBeTruthy();
      });
    } finally {
      await view.unmount();
      unregister();
      queryClient.clear();
    }
  });
});

describe('ContactEditorSheet', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('creates a contact with writable Address Book picker, square <=512px photo cropper, collapsible More name & More fields with custom X-ABLABEL, and photos_writable:false inline note', async () => {
    const metrics = mockViewport(390, 844);
    const books = [
      makeBook({ id: 'ab_ro', name: 'Corp RO', writable: false, photos_writable: false }),
      makeBook({ id: 'ab_personal', name: 'Personal', writable: true, photos_writable: true }),
      makeBook({ id: 'ab_google', name: 'Google Contacts', writable: true, photos_writable: false }),
    ];

    const requests: RecordedRequest[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const method = req.method.toUpperCase();
      const rawBody = method !== 'GET' ? await req.text() : '';
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      requests.push({
        method,
        path: url.pathname,
        search: url.search,
        headers,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      });

      if (method === 'POST' && /^\/api\/v1\/address-books\/[^/]+\/contacts$/.test(url.pathname)) {
        const created = makeDetail({
          id: 'cnt_new',
          address_book_id: 'ab_personal',
          first_name: 'Grace',
          last_name: 'Hopper',
          display_name: 'Grace Hopper',
          etag: '"etag-grace-1"',
        });
        return jsonResponse(created, 201, { ETag: '"etag-grace-1"' });
      }
      return jsonResponse({ title: 'Not found' }, 404);
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });

    const onSaved = jest.fn();
    const pickAndCropPhoto = jest.fn().mockResolvedValue({
      dataUri: 'data:image/jpeg;base64,AAAA',
      width: 512,
      height: 512,
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="light">
          <ContactEditorSheet
            mode="create"
            books={books}
            defaultBookId="ab_personal"
            apiClient={apiClient}
            pickAndCropPhoto={pickAndCropPhoto}
            onSaved={onSaved}
            onClose={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      // Shared WritableAddressBookPicker lists only writable books (not read-only ab_ro).
      await fireEvent.press(screen.getByTestId('contact-editor-book-picker-trigger'));
      expect(screen.getByTestId('contact-editor-book-picker-option-ab_personal')).toBeTruthy();
      expect(screen.getByTestId('contact-editor-book-picker-option-ab_google')).toBeTruthy();
      expect(screen.queryByTestId('contact-editor-book-picker-option-ab_ro')).toBeNull();

      // Switching to Google Contacts (photos_writable: false) disables photo editing with inline note.
      await fireEvent.press(screen.getByTestId('contact-editor-book-picker-option-ab_google'));
      expect(screen.getByTestId('contact-editor-photos-disabled-note')).toBeTruthy();
      expect(screen.getByText(PHOTOS_NOT_WRITABLE_NOTE)).toBeTruthy();
      expect(screen.queryByTestId('contact-editor-photo-pick')).toBeNull();

      // Switch back to Personal (photos_writable: true) and crop a square photo <=512x512.
      await fireEvent.press(screen.getByTestId('contact-editor-book-picker-trigger'));
      await fireEvent.press(screen.getByTestId('contact-editor-book-picker-option-ab_personal'));
      expect(screen.queryByTestId('contact-editor-photos-disabled-note')).toBeNull();
      await fireEvent.press(screen.getByTestId('contact-editor-photo-pick'));
      await waitFor(() => {
        expect(screen.getByTestId('contact-editor-photo-confirm')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('contact-editor-photo-confirm'));

      // Fill primary fields + expand More name fields + expand More fields with custom X-ABLABEL.
      await fireEvent.changeText(screen.getByTestId('contact-editor-first_name'), 'Grace');
      await fireEvent.changeText(screen.getByTestId('contact-editor-last_name'), 'Hopper');
      await fireEvent.changeText(screen.getByTestId('contact-editor-organization'), 'US Navy');

      await fireEvent.press(screen.getByTestId('contact-editor-more-names-toggle'));
      await fireEvent.changeText(screen.getByTestId('contact-editor-name_prefix'), 'Rear Admiral');

      await fireEvent.press(screen.getByTestId('contact-editor-more-fields-toggle'));
      await fireEvent.press(screen.getByTestId('contact-editor-add-X-ABDATE'));
      const customLabelInputs = screen.getAllByTestId(/^contact-editor-row-label-/);
      const customValueInputs = screen.getAllByTestId(/^contact-editor-row-value-/);
      await fireEvent.changeText(customLabelInputs[customLabelInputs.length - 1]!, 'Compiler Day');
      await fireEvent.changeText(customValueInputs[customValueInputs.length - 1]!, '1952-01-01');

      await fireEvent.press(screen.getByTestId('contact-editor-save'));

      await waitFor(() => {
        expect(onSaved).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'cnt_new' }),
          '"etag-grace-1"',
        );
      });

      const postReq = requests.find(
        (r) => r.method === 'POST' && r.path === '/api/v1/address-books/ab_personal/contacts',
      );
      expect(postReq).toBeDefined();
      expect(postReq?.headers['idempotency-key']).toBeTruthy();
      expect(postReq?.body).toMatchObject({
        first_name: 'Grace',
        last_name: 'Hopper',
        organization: 'US Navy',
        name_prefix: 'Rear Admiral',
        photo: 'data:image/jpeg;base64,AAAA',
        details: expect.arrayContaining([
          expect.objectContaining({
            kind: 'ANNIVERSARY',
            other_date: true,
            label: 'Compiler Day',
            value: '1952-01-01',
          }),
        ]),
      });
    } finally {
      await view.unmount();
    }
  });

  it('opens ContactPhotoCropModal, exports pinch/pan custom <=512x512 crop, saves, evicts AuthorizedImage cache, and invalidates ["mail", "sender-photos"]', async () => {
    const metrics = mockViewport(390, 844);
    const books = [makeBook({ id: 'ab_personal', writable: true, photos_writable: true })];
    const original = makeDetail({
      id: 'cnt_ada',
      etag: '"etag-ada-v1"',
      first_name: 'Ada',
      last_name: 'Lovelace',
      has_photo: true,
      photo_url: '/api/v1/contacts/cnt_ada/photo',
    });

    const requests: RecordedRequest[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const method = req.method.toUpperCase();
      const rawBody = method !== 'GET' ? await req.text() : '';
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      requests.push({
        method,
        path: url.pathname,
        search: url.search,
        headers,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      });

      if (method === 'PATCH' && url.pathname === '/api/v1/contacts/cnt_ada') {
        const parsedBody = rawBody ? (JSON.parse(rawBody) as { photo?: string }) : {};
        const removed = parsedBody.photo === '';
        return jsonResponse(
          {
            ...original,
            etag: removed ? '"etag-ada-v3"' : '"etag-ada-v2"',
            has_photo: !removed,
            photo_url: removed ? undefined : '/api/v1/contacts/cnt_ada/photo',
          },
          200,
          { ETag: removed ? '"etag-ada-v3"' : '"etag-ada-v2"' },
        );
      }
      return jsonResponse({ title: 'Not found' }, 404);
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });

    const cropCalls: { originX: number; originY: number; width: number; height: number }[] = [];
    const resizeCalls: { width?: number; height?: number }[] = [];
    const fakeManipulator = {
      manipulate: jest.fn(() => ({
        crop: jest.fn((rect: { originX: number; originY: number; width: number; height: number }) => {
          cropCalls.push(rect);
          return {
            resize: jest.fn((size: { width?: number; height?: number }) => {
              resizeCalls.push(size);
              return {
                renderAsync: jest.fn(async () => ({
                  saveAsync: jest.fn(async () => ({
                    uri: 'file:///cropped.jpg',
                    width: size.width ?? 400,
                    height: size.height ?? 400,
                    base64: 'CUSTOMCROP',
                  })),
                })),
              };
            }),
          };
        }),
      })),
    };

    const pickPhotoAsset = jest.fn().mockResolvedValue({
      uri: 'file:///picked-landscape.jpg',
      width: 1600,
      height: 800,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const evictSpy = jest.spyOn(AuthorizedImageModule, 'evictAuthorizedImageCache');
    const onSaved = jest.fn();

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialMode="light">
            <ContactEditorSheet
              mode="edit"
              contact={original}
              etag={original.etag}
              books={books}
              apiClient={apiClient}
              pickPhotoAsset={pickPhotoAsset}
              photoManipulator={fakeManipulator}
              onSaved={onSaved}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      // Pick photo opens interactive ContactPhotoCropModal (not silent center-crop)
      await fireEvent.press(screen.getByTestId('contact-editor-photo-pick'));
      await waitFor(() => {
        expect(screen.getByTestId('contact-photo-crop-modal')).toBeTruthy();
      });

      // Pinch to 2x zoom and pan right (+200pt) to frame the left-center of the 1600x800 landscape photo
      const getMockGesture = (
        GestureHandler as unknown as {
          __getMockGestureByTestId: (id: string) => {
            handlers: {
              onUpdate?: (e: Record<string, unknown>) => void;
              onEnd?: (e: Record<string, unknown>, success: boolean) => void;
            };
          } | undefined;
        }
      ).__getMockGestureByTestId;

      const pinchGesture = getMockGesture('contact-photo-crop-pinch');
      const panGesture = getMockGesture('contact-photo-crop-pan');
      const doubleTapGesture = getMockGesture('contact-photo-crop-double-tap');
      expect(pinchGesture).toBeDefined();
      expect(panGesture).toBeDefined();
      expect(doubleTapGesture).toBeDefined();

      // Double-tap zooms in to 2.5x and double-tap again resets back to 1.0x
      await act(async () => {
        doubleTapGesture?.handlers.onEnd?.({ x: 160, y: 160 }, true);
      });
      expect(screen.getByText('2.5×')).toBeTruthy();
      await act(async () => {
        doubleTapGesture?.handlers.onEnd?.({ x: 160, y: 160 }, true);
      });
      expect(screen.getByText('1.0×')).toBeTruthy();

      await act(async () => {
        pinchGesture?.handlers.onUpdate?.({ scale: 2 });
        pinchGesture?.handlers.onEnd?.({ scale: 2 }, true);
        panGesture?.handlers.onUpdate?.({ translationX: 200, translationY: 0 });
        panGesture?.handlers.onEnd?.({ translationX: 200, translationY: 0 }, true);
      });

      // Confirm crop -> exports exact custom square crop <=512x512 (not silent 800x800 center crop!)
      await fireEvent.press(screen.getByTestId('contact-photo-crop-confirm'));
      await waitFor(() => {
        expect(screen.queryByTestId('contact-photo-crop-modal')).toBeNull();
      });

      expect(cropCalls).toHaveLength(1);
      // At 2x zoom on 1600x800, crop side is 400x400 (<=512, never upscaled) and shifted left of center (< 600)
      expect(cropCalls[0]!.width).toBe(400);
      expect(cropCalls[0]!.height).toBe(400);
      expect(cropCalls[0]!.originX).toBeLessThan(600);
      expect(resizeCalls[0]).toEqual({ width: 400, height: 400 });

      // Save contact -> sends custom JPEG, evicts AuthorizedImage cache, invalidates ['mail', 'sender-photos']
      await fireEvent.press(screen.getByTestId('contact-editor-save'));
      await waitFor(() => {
        expect(onSaved).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'cnt_ada' }),
          '"etag-ada-v2"',
        );
      });

      const patchReq = requests.find(
        (r) => r.method === 'PATCH' && r.path === '/api/v1/contacts/cnt_ada',
      );
      expect(patchReq?.body).toEqual({
        photo: 'data:image/jpeg;base64,CUSTOMCROP',
      });
      expect(evictSpy).toHaveBeenCalledWith('/api/v1/contacts/cnt_ada/photo', undefined);
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['mail', 'sender-photos'],
      });

      // Now remove photo and save -> sends photo: "" and also evicts + invalidates sender-photos
      evictSpy.mockClear();
      invalidateSpy.mockClear();
      await fireEvent.press(screen.getByTestId('contact-editor-photo-remove'));
      await fireEvent.press(screen.getByTestId('contact-editor-save'));
      await waitFor(() => {
        expect(onSaved).toHaveBeenCalledTimes(2);
      });
      expect(evictSpy).toHaveBeenCalledWith('/api/v1/contacts/cnt_ada/photo', undefined);
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['mail', 'sender-photos'],
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('handles simultaneous pinch+pan with 2->1 finger lift without jump, off-center focal zoom, and 0-dimension photo safety', async () => {
    const metrics = mockViewport(390, 844);
    const cropCalls: { originX: number; originY: number; width: number; height: number }[] = [];
    const fakeManipulator = {
      manipulate: jest.fn(() => ({
        crop: jest.fn((rect: { originX: number; originY: number; width: number; height: number }) => {
          cropCalls.push(rect);
          return {
            resize: jest.fn((size: { width?: number; height?: number }) => ({
              renderAsync: jest.fn(async () => ({
                saveAsync: jest.fn(async () => ({
                  uri: 'file:///sim.jpg',
                  width: size.width ?? 512,
                  height: size.height ?? 512,
                  base64: 'SIMCROP',
                })),
              })),
            })),
          };
        }),
      })),
    };

    const onConfirm = jest.fn();
    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="dark">
          <ContactPhotoCropModal
            visible
            asset={{ uri: 'file:///square.jpg', width: 1000, height: 1000 }}
            manipulator={fakeManipulator}
            onCancel={jest.fn()}
            onConfirm={onConfirm}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      const getMockGesture = (
        GestureHandler as unknown as {
          __getMockGestureByTestId: (id: string) => {
            handlers: {
              onStart?: (e: Record<string, unknown>) => void;
              onUpdate?: (e: Record<string, unknown>) => void;
              onEnd?: (e: Record<string, unknown>, success: boolean) => void;
            };
          } | undefined;
        }
      ).__getMockGestureByTestId;

      const pinch = getMockGesture('contact-photo-crop-pinch');
      const pan = getMockGesture('contact-photo-crop-pan');
      expect(pinch).toBeDefined();
      expect(pan).toBeDefined();

      // Viewport width on 390pt phone = min(390 - 48, 320) = 320 (center = 160, 160).
      // Start simultaneous pinch (centered) + pan right by +40pt, then lift 1 finger (pinch ends),
      // then continue dragging right to cumulative translationX = +60pt (+20pt more).
      // Without double-counting, total translationX = +60pt (NOT +40 + 60 = +100pt!).
      await act(async () => {
        pinch?.handlers.onStart?.({});
        pan?.handlers.onStart?.({});
        pinch?.handlers.onUpdate?.({ scale: 2, focalX: 160, focalY: 160 });
        pan?.handlers.onUpdate?.({ translationX: 40, translationY: 0 });
        // Lift 1 finger: pinch finishes while pan continues
        pinch?.handlers.onEnd?.({ scale: 2, focalX: 160, focalY: 160 }, true);
        pan?.handlers.onUpdate?.({ translationX: 60, translationY: 0 });
        pan?.handlers.onEnd?.({ translationX: 60, translationY: 0 }, true);
      });

      await fireEvent.press(screen.getByTestId('contact-photo-crop-confirm'));
      await waitFor(() => {
        expect(onConfirm).toHaveBeenCalledTimes(1);
      });

      // Exact math check for 1000x1000 at 2x zoom, viewport 320, tx = +60:
      // effectiveScale = (320 / 1000) * 2 = 0.64; dispW = 640
      // originX = round(((640 - 320)/2 - 60) / 0.64) = round(100 / 0.64) = 156 (whereas double-counted +100 would yield 94!)
      expect(cropCalls[0]).toEqual({
        originX: 156,
        originY: 250,
        width: 500,
        height: 500,
      });

      // Verify 0-dimension photo never collapses to 1x1 crop
      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialMode="dark">
            <ContactPhotoCropModal
              visible
              asset={{ uri: 'file:///zero.jpg', width: 0, height: 0 }}
              manipulator={fakeManipulator}
              onCancel={jest.fn()}
              onConfirm={onConfirm}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await fireEvent.press(screen.getByTestId('contact-photo-crop-confirm'));
      await waitFor(() => {
        expect(onConfirm).toHaveBeenCalledTimes(2);
      });
      expect(cropCalls[1]).toEqual({
        originX: 0,
        originY: 0,
        width: 512,
        height: 512,
      });
    } finally {
      await view.unmount();
    }
  });

  it('sends surgical PATCH with If-Match and supports 412/428 conflict recovery + offline guard', async () => {
    const metrics = mockViewport(390, 844);
    const books = [makeBook({ id: 'ab_personal', writable: true, photos_writable: true })];
    const original = makeDetail({
      id: 'cnt_ada',
      etag: '"etag-v1"',
      first_name: 'Ada',
      last_name: 'Lovelace',
    });

    let patchAttempts = 0;
    const requests: RecordedRequest[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const method = req.method.toUpperCase();
      const rawBody = method !== 'GET' ? await req.text() : '';
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      requests.push({
        method,
        path: url.pathname,
        search: url.search,
        headers,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      });

      if (method === 'PATCH' && url.pathname === '/api/v1/contacts/cnt_ada') {
        patchAttempts += 1;
        if (patchAttempts === 1) {
          return jsonResponse(
            {
              title: 'Precondition Failed',
              detail: 'Contact changed elsewhere.',
              current_etag: '"etag-v2"',
            },
            412,
          );
        }
        const updated = { ...original, last_name: 'King', etag: '"etag-v3"' };
        return jsonResponse(updated, 200, { ETag: '"etag-v3"' });
      }
      if (method === 'GET' && url.pathname === '/api/v1/contacts/cnt_ada') {
        const latest = { ...original, etag: '"etag-v2"' };
        return jsonResponse(latest, 200, { ETag: '"etag-v2"' });
      }
      return jsonResponse({ title: 'Not found' }, 404);
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });

    const onSaved = jest.fn();
    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="light">
          <ContactEditorSheet
            mode="edit"
            contact={original}
            etag={original.etag}
            books={books}
            apiClient={apiClient}
            onSaved={onSaved}
            onClose={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      await fireEvent.changeText(screen.getByTestId('contact-editor-last_name'), 'King');
      await fireEvent.press(screen.getByTestId('contact-editor-save'));

      // First PATCH sends If-Match: "etag-v1" and hits 412 -> displays conflict recovery UI.
      await waitFor(() => {
        expect(screen.getByTestId('contact-editor-conflict-banner')).toBeTruthy();
      });
      expect(requests[0]?.headers['if-match']).toBe('"etag-v1"');
      expect(requests[0]?.body).toEqual({ last_name: 'King' });

      // Overwrite with my changes retries PATCH with current_etag "etag-v2".
      await fireEvent.press(screen.getByTestId('contact-editor-conflict-overwrite'));
      await waitFor(() => {
        expect(onSaved).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'cnt_ada', last_name: 'King' }),
          '"etag-v3"',
        );
      });
      const secondPatch = requests.filter((r) => r.method === 'PATCH')[1];
      expect(secondPatch?.headers['if-match']).toBe('"etag-v2"');
    } finally {
      await view.unmount();
    }

    // 428 Precondition Required also opens conflict banner and supports Reload latest.
    let reloaded = false;
    const fake428Fetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (req.method === 'PATCH' && url.pathname === '/api/v1/contacts/cnt_ada') {
        return jsonResponse({ title: 'Precondition Required' }, 428);
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/contacts/cnt_ada') {
        reloaded = true;
        return jsonResponse({ ...original, last_name: 'ServerLast', etag: '"etag-v9"' }, 200, {
          ETag: '"etag-v9"',
        });
      }
      return jsonResponse({ title: 'Not found' }, 404);
    };
    const api428Client = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fake428Fetch,
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });
    const view428 = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="light">
          <ContactEditorSheet
            mode="edit"
            contact={original}
            etag={original.etag}
            books={books}
            apiClient={api428Client}
            onSaved={jest.fn()}
            onClose={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      await fireEvent.changeText(screen.getByTestId('contact-editor-last_name'), 'DraftLast');
      await fireEvent.press(screen.getByTestId('contact-editor-save'));
      await waitFor(() => {
        expect(screen.getByTestId('contact-editor-conflict-banner')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('contact-editor-conflict-reload'));
      await waitFor(() => {
        expect(reloaded).toBe(true);
        expect(screen.queryByTestId('contact-editor-conflict-banner')).toBeNull();
        expect(screen.getByTestId('contact-editor-last_name').props.value).toBe('ServerLast');
      });
    } finally {
      await view428.unmount();
    }

    // Offline editor disables Save and shows "Connect to edit contacts".
    const offlineView = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="light">
          <ContactEditorSheet
            mode="edit"
            contact={original}
            etag={original.etag}
            books={books}
            apiClient={apiClient}
            isOffline
            onSaved={jest.fn()}
            onClose={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      expect(screen.getByTestId('contact-editor-offline-banner')).toBeTruthy();
      expect(screen.getByText(OFFLINE_CONTACTS_EDIT_MESSAGE)).toBeTruthy();
      expect(screen.getByTestId('contact-editor-save').props.accessibilityState?.disabled).toBe(
        true,
      );
    } finally {
      await offlineView.unmount();
    }
  });

  it('cropContactPhotoToSquareDataUri clamps output to <=512x512 JPEG data URI', async () => {
    const saveAsync = jest.fn().mockResolvedValue({
      uri: 'file:///tmp/cropped.jpg',
      width: 512,
      height: 512,
      base64: 'SGVsbG8=',
    });
    const renderAsync = jest.fn().mockResolvedValue({ saveAsync });
    const resize = jest.fn().mockReturnValue({ renderAsync });
    const crop = jest.fn().mockReturnValue({ resize });
    const manipulate = jest.fn().mockReturnValue({ crop });

    const cropped = await cropContactPhotoToSquareDataUri(
      { uri: 'file:///tmp/src.jpg', width: 2048, height: 1024 },
      { manipulate },
    );

    expect(crop).toHaveBeenCalledWith({
      originX: 512,
      originY: 0,
      width: 1024,
      height: 1024,
    });
    expect(resize).toHaveBeenCalledWith({ width: 512, height: 512 });
    expect(cropped).toEqual({
      dataUri: 'data:image/jpeg;base64,SGVsbG8=',
      width: 512,
      height: 512,
    });
  });

  it('hosts ContactEditorSheet in multi-detent SwipeDismissSheet with scroll coordination and confirmDiscardChanges guard when dirty', async () => {
    const metrics = mockViewport(390, 844);
    const books = [makeBook({ id: 'ab_personal', writable: true, photos_writable: true })];
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const onClose = jest.fn();

    const getMockGesture = (id: string) =>
      (
        GestureHandler as unknown as {
          __getMockGestureByTestId: (testId: string) => {
            handlers: Record<string, (...args: unknown[]) => unknown>;
          } | undefined;
        }
      ).__getMockGestureByTestId(id);

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="light">
          <ContactEditorSheet
            mode="create"
            books={books}
            defaultBookId="ab_personal"
            apiClient={null}
            onSaved={jest.fn()}
            onClose={onClose}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      // Create mode mounts on SwipeDismissSheet with native scroll coordination.
      expect(screen.getByTestId('contact-editor-sheet-surface')).toBeTruthy();
      expect(getMockGesture('contact-editor-sheet-pan')).toBeDefined();
      expect(getMockGesture('contact-editor-scroll-native')).toBeDefined();

      // Clean cancel dismisses immediately without discard prompt.
      await fireEvent.press(screen.getByTestId('contact-editor-cancel'));
      expect(alertSpy).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);

      // Re-open dirty and swipe down -> triggers confirmDiscardChanges().
      onClose.mockClear();
      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialMode="light">
            <ContactEditorSheet
              mode="create"
              books={books}
              defaultBookId="ab_personal"
              apiClient={null}
              onSaved={jest.fn()}
              onClose={onClose}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await fireEvent.changeText(screen.getByTestId('contact-editor-first_name'), 'Grace');

      // Keep editing keeps the sheet open.
      alertSpy.mockImplementationOnce((_title, _msg, buttons) => {
        buttons?.find((b) => b.style === 'cancel')?.onPress?.();
      });
      const pan = getMockGesture('contact-editor-sheet-pan');
      await act(async () => {
        pan?.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
        pan?.handlers.onStart?.({ translationY: 0, velocityY: 0 });
        pan?.handlers.onUpdate?.({ translationY: 220, velocityY: 900 });
        pan?.handlers.onEnd?.({ translationY: 220, velocityY: 900 }, true);
        pan?.handlers.onFinalize?.({ translationY: 220, velocityY: 900 }, true);
      });
      expect(alertSpy).toHaveBeenCalledWith(
        'Discard changes?',
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
      );
      expect(onClose).not.toHaveBeenCalled();

      // Choosing Discard dismisses and invokes onClose.
      alertSpy.mockImplementationOnce((_title, _msg, buttons) => {
        buttons?.find((b) => b.style === 'destructive')?.onPress?.();
      });
      await fireEvent.press(screen.getByTestId('contact-editor-cancel'));
      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    } finally {
      await view.unmount();
    }
  });
});

describe('ContactsTrashView', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('displays 30-day retention list, supports Restore, Delete permanently, Empty Trash, never shows Mail VIP, and guards offline with "Connect to edit contacts"', async () => {
    const metrics = mockViewport(390, 844);
    const items = [
      {
        id: 'tr_1',
        address_book_id: 'ab_personal',
        address_book_name: 'Personal',
        display_name: 'Deleted Ada',
        organization: 'Analytical Engine',
        deleted_at: '2026-12-15T12:00:00Z',
      },
      {
        id: 'tr_2',
        address_book_id: 'ab_team',
        address_book_name: 'Team',
        display_name: 'Deleted Bob',
        deleted_at: '2026-12-16T12:00:00Z',
      },
    ];
    const onRestore = jest.fn().mockResolvedValue(undefined);
    const onDeletePermanent = jest.fn().mockResolvedValue(undefined);
    const onEmptyTrash = jest.fn().mockResolvedValue(undefined);

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="light">
          <ContactsTrashView
            items={items}
            retentionDays={30}
            isLoading={false}
            onRestore={onRestore}
            onDeletePermanent={onDeletePermanent}
            onEmptyTrash={onEmptyTrash}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      expect(screen.getByTestId('contacts-trash-view')).toBeTruthy();
      expect(screen.getByText(/30 days/)).toBeTruthy();
      expect(screen.getByText('Deleted Ada')).toBeTruthy();
      expect(screen.queryByText(/Mail VIP/i)).toBeNull();

      // Restore item 1.
      await fireEvent.press(screen.getByTestId('contacts-trash-restore-tr_1'));
      expect(onRestore).toHaveBeenCalledWith('tr_1');

      // Delete permanently item 2 with confirmation via shared ConfirmSheet.
      await fireEvent.press(screen.getByTestId('contacts-trash-delete-tr_2'));
      expect(screen.getByTestId('contacts-trash-confirm-delete')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('contacts-trash-confirm-delete-confirm'));
      expect(onDeletePermanent).toHaveBeenCalledWith('tr_2');

      // Empty Trash with confirmation via shared ConfirmSheet.
      await fireEvent.press(screen.getByTestId('contacts-trash-empty-button'));
      expect(screen.getByTestId('contacts-trash-confirm-empty')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('contacts-trash-confirm-empty-confirm'));
      expect(onEmptyTrash).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
    }

    // Offline state shows "Connect to edit contacts" and disables all trash mutations.
    const offlineView = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="dark">
          <ContactsTrashView
            items={items}
            retentionDays={30}
            isLoading={false}
            isOffline
            onRestore={onRestore}
            onDeletePermanent={onDeletePermanent}
            onEmptyTrash={onEmptyTrash}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      expect(screen.getByTestId('contacts-trash-offline-banner')).toBeTruthy();
      expect(screen.getByText(OFFLINE_CONTACTS_EDIT_MESSAGE)).toBeTruthy();
      expect(
        screen.getByTestId('contacts-trash-restore-tr_1').props.accessibilityState?.disabled,
      ).toBe(true);
      expect(
        screen.getByTestId('contacts-trash-delete-tr_1').props.accessibilityState?.disabled,
      ).toBe(true);
      expect(
        screen.getByTestId('contacts-trash-empty-button').props.accessibilityState?.disabled,
      ).toBe(true);
    } finally {
      await offlineView.unmount();
    }
  });

  it('renders trashed local Address Book bundles alongside separate individually-trashed contacts with preview, atomic restore, permanent delete confirmation, and offline guards', async () => {
    const metrics = mockViewport(390, 844);
    const items = [
      {
        id: 'tr_solo',
        address_book_id: '',
        address_book_name: 'Clients',
        display_name: 'Individually Trashed Grace',
        deleted_at: '2026-12-18T12:00:00Z',
      },
    ];
    const books = [
      {
        id: 'ab_clients',
        name: 'Clients',
        slug: 'clients',
        color: '#8b5cf6',
        dav_exposed: true,
        contact_count: 2,
        group_count: 1,
        deleted_at: '2026-12-19T12:00:00Z',
      },
    ];
    const onRestore = jest.fn().mockResolvedValue(undefined);
    const onDeletePermanent = jest.fn().mockResolvedValue(undefined);
    const onRestoreBook = jest.fn().mockResolvedValue(undefined);
    const onDeletePermanentBook = jest.fn().mockResolvedValue(undefined);
    const onLoadBookDetail = jest.fn().mockResolvedValue({
      ...books[0]!,
      groups: [{ id: 'grp_vip', name: 'VIP', member_count: 2 }],
      contacts: [
        {
          id: 'cnt_bundled_1',
          address_book_id: '',
          address_book_name: 'Clients',
          address_book_trash_id: 'ab_clients',
          display_name: 'Bundled Ada',
          organization: 'Analytical Engine',
          deleted_at: '2026-12-19T12:00:00Z',
        },
      ],
    });
    const onEmptyTrash = jest.fn().mockResolvedValue(undefined);

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="light">
          <ContactsTrashView
            items={items}
            books={books}
            retentionDays={30}
            isLoading={false}
            onRestore={onRestore}
            onDeletePermanent={onDeletePermanent}
            onRestoreBook={onRestoreBook}
            onDeletePermanentBook={onDeletePermanentBook}
            onLoadBookDetail={onLoadBookDetail}
            onEmptyTrash={onEmptyTrash}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      // Single bundle entry for trashed Address Book + separate row for individually-trashed contact.
      expect(screen.getByTestId('contacts-trash-book-row-ab_clients')).toBeTruthy();
      expect(screen.getByTestId('contacts-trash-row-tr_solo')).toBeTruthy();
      expect(screen.getByText('Clients')).toBeTruthy();
      expect(screen.getByText('Address Book')).toBeTruthy();
      expect(screen.getByText(/2 contacts · 1 group/)).toBeTruthy();
      expect(screen.getByText(/Formerly in Clients/)).toBeTruthy();
      expect(screen.queryByText('Bundled Ada')).toBeNull();

      // Tapping bundle row opens read-only preview sheet with groups and bundled contacts.
      await fireEvent.press(screen.getByTestId('contacts-trash-book-preview-trigger-ab_clients'));
      await waitFor(() => {
        expect(onLoadBookDetail).toHaveBeenCalledWith('ab_clients');
        expect(screen.getByTestId('contacts-trash-book-preview-sheet')).toBeTruthy();
        expect(screen.getByText('VIP (2)')).toBeTruthy();
        expect(screen.getByText('Bundled Ada')).toBeTruthy();
      });

      // Restore directly from bundle row.
      await fireEvent.press(screen.getByTestId('contacts-trash-restore-book-ab_clients'));
      expect(onRestoreBook).toHaveBeenCalledWith('ab_clients');

      // Delete permanently opens ConfirmSheet for the Address Book bundle.
      await fireEvent.press(screen.getByTestId('contacts-trash-delete-book-ab_clients'));
      expect(screen.getByTestId('contacts-trash-confirm-delete-book')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('contacts-trash-confirm-delete-book-confirm'));
      expect(onDeletePermanentBook).toHaveBeenCalledWith('ab_clients');
    } finally {
      await view.unmount();
    }

    // Book-only Trash still exposes Empty Trash and disables bundle actions when offline.
    const bookOnlyOfflineView = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="dark">
          <ContactsTrashView
            items={[]}
            books={books}
            retentionDays={30}
            isLoading={false}
            isOffline
            onRestore={onRestore}
            onDeletePermanent={onDeletePermanent}
            onRestoreBook={onRestoreBook}
            onDeletePermanentBook={onDeletePermanentBook}
            onEmptyTrash={onEmptyTrash}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      expect(screen.getByTestId('contacts-trash-empty-button')).toBeTruthy();
      expect(
        screen.getByTestId('contacts-trash-restore-book-ab_clients').props.accessibilityState
          ?.disabled,
      ).toBe(true);
      expect(
        screen.getByTestId('contacts-trash-delete-book-ab_clients').props.accessibilityState
          ?.disabled,
      ).toBe(true);
    } finally {
      await bookOnlyOfflineView.unmount();
    }
  });
});

function createFullContactsScreenServer(options?: {
  trashBooks?: {
    id: string;
    name: string;
    slug: string;
    color: string;
    dav_exposed: boolean;
    contact_count: number;
    group_count: number;
    deleted_at: string;
    groups?: { id: string; name: string; member_count: number }[];
    contacts?: {
      id: string;
      address_book_id: string;
      address_book_name: string;
      address_book_trash_id?: string;
      display_name: string;
      organization?: string;
      deleted_at: string;
    }[];
  }[];
  serverSupportsAddressBookTrash?: boolean;
  failAddressBookTrashList?: boolean;
  initialTrashItems?: {
    id: string;
    address_book_id: string;
    address_book_name: string;
    display_name: string;
    organization?: string;
    deleted_at: string;
  }[];
}) {
  const requests: RecordedRequest[] = [];
  let restoredBookSeq = 0;
  let books: AddressBook[] = [
    makeBook({ id: 'ab_personal', name: 'Personal', writable: true, photos_writable: true }),
    makeBook({ id: 'ab_projects', name: 'Projects', color: '#8b5cf6', writable: true, photos_writable: true }),
    makeBook({
      id: 'ab_synced',
      name: 'iCloud',
      color: '#10b981',
      sync_connection_id: 'conn_icloud',
      writable: true,
      photos_writable: true,
    }),
    makeBook({
      id: 'ab_ro',
      name: 'Corp Directory',
      color: '#f59e0b',
      sync_connection_id: 'conn_corp',
      writable: false,
      photos_writable: false,
    }),
  ];
  const supportsBookTrash = options?.serverSupportsAddressBookTrash ?? true;
  let failBookTrashList = options?.failAddressBookTrashList ?? false;
  let trashBooks = [...(options?.trashBooks ?? [])];

  let detailsById: Record<string, ContactDetail> = {
    cnt_ada: makeDetail({
      id: 'cnt_ada',
      address_book_id: 'ab_personal',
      display_name: 'Ada Lovelace',
      first_name: 'Ada',
      last_name: 'Lovelace',
      etag: '"etag-ada-v1"',
      following_task_count: 2,
    }),
    cnt_icloud: makeDetail({
      id: 'cnt_icloud',
      address_book_id: 'ab_synced',
      display_name: 'Alan Turing',
      first_name: 'Alan',
      last_name: 'Turing',
      organization: 'Bletchley',
      email: 'alan@bletchley.example.com',
      phone: '+44-20-7946-0958',
      etag: '"etag-alan-v1"',
      following_task_count: 0,
      details: [
        { kind: 'EMAIL', line: 30, label: 'Work', value: 'alan@bletchley.example.com' },
      ],
    }),
  };

  let trashItems = options?.initialTrashItems ?? [
    {
      id: 'tr_old',
      address_book_id: 'ab_personal',
      address_book_name: 'Personal',
      display_name: 'Charles Babbage',
      organization: 'Difference Engine',
      deleted_at: '2026-12-10T10:00:00Z',
    },
  ];

  const fakeFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const rawBody = method !== 'GET' && method !== 'HEAD' ? await req.text() : '';
    const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    requests.push({ method, path: url.pathname, search: url.search, headers, body: parsedBody });

    if (method === 'GET' && url.pathname === '/api/v1/address-books') {
      return jsonResponse({ items: books, has_more: false, next_cursor: null });
    }
    if (method === 'GET' && url.pathname === '/api/v1/contacts') {
      const summaries = Object.values(detailsById).map((d) => ({
        id: d.id,
        address_book_id: d.address_book_id,
        display_name: d.display_name,
        first_name: d.first_name,
        last_name: d.last_name,
        organization: d.organization,
        email: d.email,
        phone: d.phone,
        etag: d.etag,
      }));
      return jsonResponse({ items: summaries, has_more: false, next_cursor: null });
    }
    if (method === 'GET' && url.pathname === '/api/v1/contacts/index') {
      const count = Object.keys(detailsById).length;
      return jsonResponse({
        total_count: count,
        sections: [{ letter: 'A', offset: 0, count, start_cursor: 'cur_A' }],
      });
    }
    if (method === 'GET' && /^\/api\/v1\/address-books\/[^/]+\/groups$/.test(url.pathname)) {
      return jsonResponse({ items: [], has_more: false, next_cursor: null });
    }
    if (method === 'GET' && url.pathname === '/api/v1/sync/connections') {
      return jsonResponse({ items: [], has_more: false, next_cursor: null });
    }
    if (method === 'GET' && url.pathname === '/api/v1/mail/accounts') {
      return jsonResponse({ items: [], has_more: false, next_cursor: null });
    }
    if (method === 'GET' && url.pathname === '/api/v1/tasks/linked') {
      return jsonResponse({ items: [] });
    }
    if (method === 'GET' && /^\/api\/v1\/contacts\/([^/]+)\/groups$/.test(url.pathname)) {
      return jsonResponse({ items: [], inline_categories: [], has_more: false, next_cursor: null });
    }

    if (method === 'GET' && url.pathname === '/api/v1/contacts/trash/address-books') {
      if (!supportsBookTrash) {
        return jsonResponse({ title: 'Not found' }, 404);
      }
      if (failBookTrashList) {
        return jsonResponse({ title: 'Service unavailable', detail: 'Could not load trashed books' }, 503);
      }
      return jsonResponse({
        items: trashBooks.map(({ groups: _g, contacts: _c, ...summary }) => summary),
        retention_days: 30,
        has_more: false,
        next_cursor: null,
      });
    }
    const trashBookDetailMatch = /^\/api\/v1\/contacts\/trash\/address-books\/([^/]+)$/.exec(
      url.pathname,
    );
    if (method === 'GET' && trashBookDetailMatch) {
      if (!supportsBookTrash) {
        return jsonResponse({ title: 'Not found' }, 404);
      }
      const found = trashBooks.find((b) => b.id === trashBookDetailMatch[1]);
      if (!found) return jsonResponse({ title: 'Not found' }, 404);
      return jsonResponse({
        ...found,
        groups: found.groups ?? [],
        contacts: found.contacts ?? [],
      });
    }
    const trashBookRestoreMatch =
      /^\/api\/v1\/contacts\/trash\/address-books\/([^/]+)\/restore$/.exec(url.pathname);
    if (method === 'POST' && trashBookRestoreMatch) {
      const id = trashBookRestoreMatch[1]!;
      const found = trashBooks.find((b) => b.id === id);
      trashBooks = trashBooks.filter((b) => b.id !== id);
      const restoredId = `ab_restored_${++restoredBookSeq}`;
      const restoredBook = makeBook({
        id: restoredId,
        name: found?.name ?? 'Restored Book',
        slug: found?.slug ?? 'restored-book',
        color: found?.color ?? '#8b5cf6',
        contact_count: found?.contact_count ?? 0,
      });
      books = [...books, restoredBook];
      return jsonResponse({
        address_book: restoredBook,
        restored_contacts: found?.contact_count ?? 0,
        restored_groups: found?.group_count ?? 0,
      });
    }
    if (method === 'DELETE' && trashBookDetailMatch) {
      trashBooks = trashBooks.filter((b) => b.id !== trashBookDetailMatch[1]);
      return jsonResponse(undefined, 204);
    }

    const addressBookDeleteMatch = /^\/api\/v1\/address-books\/([^/]+)$/.exec(url.pathname);
    if (method === 'DELETE' && addressBookDeleteMatch) {
      const id = addressBookDeleteMatch[1]!;
      const existing = books.find((b) => b.id === id);
      books = books.filter((b) => b.id !== id);
      if (supportsBookTrash && existing) {
        trashBooks = [
          {
            id: existing.id,
            name: existing.name,
            slug: existing.slug,
            color: existing.color,
            dav_exposed: existing.dav_exposed,
            contact_count: existing.contact_count,
            group_count: 1,
            deleted_at: '2026-12-20T12:00:00Z',
            groups: [{ id: 'grp_proj', name: 'Core Team', member_count: 1 }],
            contacts: [
              {
                id: 'cnt_proj_1',
                address_book_id: '',
                address_book_name: existing.name,
                address_book_trash_id: existing.id,
                display_name: 'Katherine Johnson',
                organization: 'NASA',
                deleted_at: '2026-12-20T12:00:00Z',
              },
            ],
          },
          ...trashBooks,
        ];
      }
      return jsonResponse(undefined, 204);
    }

    if (method === 'GET' && url.pathname === '/api/v1/contacts/trash') {
      return jsonResponse({
        items: trashItems,
        retention_days: 30,
        has_more: false,
        next_cursor: null,
      });
    }
    const restoreMatch = /^\/api\/v1\/contacts\/trash\/([^/]+)\/restore$/.exec(url.pathname);
    if (method === 'POST' && restoreMatch) {
      const id = restoreMatch[1]!;
      trashItems = trashItems.filter((t) => t.id !== id);
      const restored = makeDetail({ id, display_name: 'Restored Person' });
      detailsById = { ...detailsById, [id]: restored };
      return jsonResponse(restored, 200, { ETag: restored.etag });
    }
    const trashDelMatch = /^\/api\/v1\/contacts\/trash\/([^/]+)$/.exec(url.pathname);
    if (method === 'DELETE' && trashDelMatch) {
      trashItems = trashItems.filter((t) => t.id !== trashDelMatch[1]);
      return jsonResponse(undefined, 204);
    }
    if (method === 'POST' && url.pathname === '/api/v1/contacts/trash/empty') {
      const count = trashItems.length + trashBooks.length;
      trashItems = [];
      trashBooks = [];
      return jsonResponse({ deleted_count: count }, 200);
    }

    const detailMatch = /^\/api\/v1\/contacts\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && detailMatch) {
      const card = detailsById[detailMatch[1]!];
      if (!card) return jsonResponse({ title: 'Not found' }, 404);
      return jsonResponse(card, 200, { ETag: card.etag });
    }
    if (method === 'DELETE' && detailMatch) {
      const id = detailMatch[1]!;
      const card = detailsById[id];
      if (card) {
        const next = { ...detailsById };
        delete next[id];
        detailsById = next;
        trashItems = [
          {
            id,
            address_book_id: card.address_book_id,
            address_book_name: books.find((b) => b.id === card.address_book_id)?.name ?? 'Contacts',
            display_name: card.display_name ?? card.first_name,
            organization: card.organization,
            deleted_at: '2026-12-19T00:00:00Z',
          },
          ...trashItems,
        ];
      }
      return jsonResponse(undefined, 204);
    }

    return jsonResponse({ title: `Not found: ${method} ${url.pathname}` }, 404);
  };

  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    fetch: fakeFetch,
    auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
  });
  return {
    apiClient,
    requests,
    setFailBookTrashList(fail: boolean) {
      failBookTrashList = fail;
    },
  };
}

describe('ContactsScreen detail CRUD, delete confirmations, Undo toast, Trash, and tablet 3-Surface parity', () => {
  beforeEach(() => {
    resetComposerBus();
    resetLinkRouter();
    resetToastStore();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetComposerBus();
    resetLinkRouter();
    resetToastStore();
  });

  it('shows 3-way birthday-task delete ActionSheet, synced-book ConfirmSheet warning, global ToastHost Undo toast, Contacts -> Calendar handoff, and Workspace Trash actions', async () => {
    const metrics = mockViewport(1180, 820);
    const server = createFullContactsScreenServer();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={server.apiClient}
              capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
              instanceUrl="https://outpost.example.test"
            />
            <ToastHost reduceMotion />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('contact-detail-pane')).toBeTruthy();
        expect(screen.getByTestId('contact-detail-name').props.children).toBe('Ada Lovelace');
      });

      // Contacts -> Calendar handoff from ContactDetailPane opens unified CalendarCreateEventSheet pre-filled with name & email.
      await fireEvent.press(screen.getByTestId('contact-action-add-to-calendar'));
      await waitFor(() => {
        expect(screen.getByTestId('contact-calendar-create-sheet')).toBeTruthy();
        expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe(
          'Meeting with Ada Lovelace',
        );
      });
      await fireEvent.press(screen.getByTestId('calendar-quick-create-more-options'));
      await waitFor(() => {
        const editor = screen.getByTestId('calendar-event-editor-sheet');
        expect(editor).toBeTruthy();
        expect(within(editor).getByText('ada@example.com')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('calendar-editor-cancel'));
      await waitFor(() => {
        expect(screen.queryByTestId('contact-calendar-create-sheet')).toBeNull();
      });

      // Contact with following_task_count = 2 triggers 3-way ActionSheet (keep / delete / cancel).
      await fireEvent.press(screen.getByTestId('contact-action-delete'));
      expect(screen.getByTestId('contact-delete-following-dialog')).toBeTruthy();
      expect(screen.getByTestId('contact-delete-following-keep')).toBeTruthy();
      expect(screen.getByTestId('contact-delete-following-delete')).toBeTruthy();
      expect(screen.getByTestId('contact-delete-following-cancel')).toBeTruthy();

      // Choose "Delete contact only" (keep) first via cancel -> re-open -> verify keep path.
      await fireEvent.press(screen.getByTestId('contact-delete-following-cancel'));
      expect(screen.queryByTestId('contact-delete-following-dialog')).toBeNull();

      await fireEvent.press(screen.getByTestId('contact-action-delete'));
      await fireEvent.press(screen.getByTestId('contact-delete-following-keep'));
      await waitFor(() => {
        const delReq = server.requests.find(
          (r) =>
            r.method === 'DELETE' &&
            r.path === '/api/v1/contacts/cnt_ada' &&
            r.search.includes('following_tasks_action=keep'),
        );
        expect(delReq).toBeDefined();
        expect(delReq?.headers['if-match']).toBe('"etag-ada-v1"');
      });

      // Unified global ToastHost Undo toast appears and restores the contact via POST /api/v1/contacts/trash/{id}/restore.
      await waitFor(() => {
        expect(screen.getByText('Undo')).toBeTruthy();
      });
      await fireEvent.press(screen.getByText('Undo'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) => r.method === 'POST' && r.path === '/api/v1/contacts/trash/cnt_ada/restore',
          ),
        ).toBe(true);
      });

      // Synced-book contact delete shows upstream-sync warning ConfirmSheet.
      await fireEvent.press(screen.getByTestId('contact-row-cnt_icloud'));
      await waitFor(() => {
        expect(screen.getByTestId('contact-detail-name').props.children).toBe('Alan Turing');
      });
      await fireEvent.press(screen.getByTestId('contact-action-delete'));
      expect(screen.getByTestId('contact-delete-synced-dialog')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('contact-delete-synced-cancel'));
      expect(screen.queryByTestId('contact-delete-synced-dialog')).toBeNull();

      // Switch to Workspace Trash and exercise Restore + Empty Trash end-to-end.
      await fireEvent.press(screen.getByTestId('drawer-contacts-trash'));
      await waitFor(() => {
        expect(screen.getByTestId('contacts-trash-view')).toBeTruthy();
        expect(screen.getByText('Charles Babbage')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('contacts-trash-empty-button'));
      await fireEvent.press(screen.getByTestId('contacts-trash-confirm-empty-confirm'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) => r.method === 'POST' && r.path === '/api/v1/contacts/trash/empty',
          ),
        ).toBe(true);
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('supports local Address Book bundle Trash, Undo toast, preview, and atomic restore when address_book_trash is advertised', async () => {
    const metrics = mockViewport(1180, 820);
    const server = createFullContactsScreenServer();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={server.apiClient}
              capabilities={[
                MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
                MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH,
              ]}
              instanceUrl="https://outpost.example.test"
            />
            <ToastHost reduceMotion />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('drawer-book-ab_projects')).toBeTruthy();
      });

      // Move local Address Book to Trash -> Undo toast appears and atomically restores it under a fresh ID.
      await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_projects'));
      expect(within(screen.getByTestId('drawer-book-delete-ab_projects')).getByText('Move to Trash')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('drawer-book-delete-ab_projects'));
      expect(screen.getByText('Move "Projects" to Trash?')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('drawer-book-delete-confirm-confirm'));

      await waitFor(() => {
        expect(
          server.requests.some(
            (r) => r.method === 'DELETE' && r.path === '/api/v1/address-books/ab_projects',
          ),
        ).toBe(true);
        expect(screen.getByText('Undo')).toBeTruthy();
      });

      // Tapping Undo on the toast atomically restores the local Address Book bundle (server assigns a new ID).
      await fireEvent.press(screen.getByText('Undo'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) =>
              r.method === 'POST' &&
              r.path === '/api/v1/contacts/trash/address-books/ab_projects/restore',
          ),
        ).toBe(true);
        expect(screen.getByTestId('drawer-book-actions-ab_restored_1')).toBeTruthy();
      });

      // Move the restored book to Trash again so we can inspect and permanently delete its bundle.
      await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_restored_1'));
      await fireEvent.press(screen.getByTestId('drawer-book-delete-ab_restored_1'));
      await fireEvent.press(screen.getByTestId('drawer-book-delete-confirm-confirm'));

      // Navigate to Trash and inspect + permanently delete the bundle entry while solo contact stays separate.
      await fireEvent.press(screen.getByTestId('drawer-contacts-trash'));
      await waitFor(() => {
        expect(screen.getByTestId('contacts-trash-book-row-ab_restored_1')).toBeTruthy();
        expect(screen.getByTestId('contacts-trash-row-tr_old')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('contacts-trash-book-preview-trigger-ab_restored_1'));
      await waitFor(() => {
        expect(screen.getByTestId('contacts-trash-book-preview-sheet')).toBeTruthy();
        expect(screen.getByText('Core Team (1)')).toBeTruthy();
        expect(screen.getByText('Katherine Johnson')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('contacts-trash-preview-delete-book'));
      expect(screen.getByTestId('contacts-trash-confirm-delete-book')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('contacts-trash-confirm-delete-book-confirm'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) =>
              r.method === 'DELETE' &&
              r.path === '/api/v1/contacts/trash/address-books/ab_restored_1',
          ),
        ).toBe(true);
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('never calls /api/v1/contacts/trash/address-books and keeps permanent-delete copy without Undo when address_book_trash is absent', async () => {
    const metrics = mockViewport(1180, 820);
    const server = createFullContactsScreenServer({ serverSupportsAddressBookTrash: false });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={server.apiClient}
              capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
              instanceUrl="https://outpost.example.test"
            />
            <ToastHost reduceMotion />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('drawer-book-ab_projects')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_projects'));
      expect(within(screen.getByTestId('drawer-book-delete-ab_projects')).queryByText('Move to Trash')).toBeNull();
      expect(within(screen.getByTestId('drawer-book-delete-ab_projects')).getByText('Delete permanently')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('drawer-book-delete-ab_projects'));
      expect(screen.getByText('Delete "Projects" permanently?')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('drawer-book-delete-confirm-confirm'));

      await waitFor(() => {
        expect(
          server.requests.some(
            (r) => r.method === 'DELETE' && r.path === '/api/v1/address-books/ab_projects',
          ),
        ).toBe(true);
        expect(screen.getByText('Deleted "Projects" permanently')).toBeTruthy();
      });

      // Older server: toast has landed with permanent-delete confirmation and zero Undo button.
      expect(screen.queryByText('Undo')).toBeNull();
      expect(screen.queryByText(/Moved "Projects" to Trash/)).toBeNull();

      await fireEvent.press(screen.getByTestId('drawer-contacts-trash'));
      await waitFor(() => {
        expect(screen.getByTestId('contacts-trash-view')).toBeTruthy();
        expect(screen.getByText('Charles Babbage')).toBeTruthy();
      });

      expect(
        server.requests.some((r) => r.path.startsWith('/api/v1/contacts/trash/address-books')),
      ).toBe(false);
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('surfaces load error with retry instead of empty state when trashed books fail to load, and keeps Empty Trash warning honest about address books', async () => {
    const metrics = mockViewport(1180, 820);

    // Case A: zero solo contacts + trashed books request fails -> shows load error & retry, never "Trash is empty".
    const emptySoloServer = createFullContactsScreenServer({
      initialTrashItems: [],
      failAddressBookTrashList: true,
      trashBooks: [
        {
          id: 'ab_lost',
          name: 'Hidden Book',
          slug: 'hidden-book',
          color: '#3b82f6',
          dav_exposed: true,
          contact_count: 1,
          group_count: 0,
          deleted_at: '2026-12-20T12:00:00Z',
        },
      ],
    });
    const qcA = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const viewA = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={qcA}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={emptySoloServer.apiClient}
              capabilities={[
                MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
                MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH,
              ]}
              instanceUrl="https://outpost.example.test"
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('drawer-contacts-trash')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('drawer-contacts-trash'));
      await waitFor(() => {
        expect(screen.getByTestId('contacts-trash-load-error')).toBeTruthy();
        expect(screen.getByTestId('contacts-trash-load-error-empty')).toBeTruthy();
      });
      expect(screen.queryByTestId('contacts-trash-empty')).toBeNull();

      // Recovery on retry reveals the trashed Address Book bundle.
      emptySoloServer.setFailBookTrashList(false);
      await fireEvent.press(screen.getByTestId('contacts-trash-retry-button'));
      await waitFor(() => {
        expect(screen.getByTestId('contacts-trash-book-row-ab_lost')).toBeTruthy();
        expect(screen.queryByTestId('contacts-trash-load-error')).toBeNull();
      });
    } finally {
      await viewA.unmount();
      qcA.clear();
    }

    // Case B: solo contact loaded while trashed books failed -> Empty Trash still warns about address books.
    const partialServer = createFullContactsScreenServer({
      failAddressBookTrashList: true,
    });
    const qcB = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const viewB = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={qcB}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={partialServer.apiClient}
              capabilities={[
                MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
                MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH,
              ]}
              instanceUrl="https://outpost.example.test"
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('drawer-contacts-trash')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('drawer-contacts-trash'));
      await waitFor(() => {
        expect(screen.getByTestId('contacts-trash-load-error')).toBeTruthy();
        expect(screen.getByTestId('contacts-trash-empty-button')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('contacts-trash-empty-button'));
      expect(screen.getByTestId('contacts-trash-confirm-empty')).toBeTruthy();
      expect(
        screen.getByText(
          'Every contact and address book in Contacts Trash will be permanently deleted. This cannot be undone.',
        ),
      ).toBeTruthy();
    } finally {
      await viewB.unmount();
      qcB.clear();
    }
  });

  it.each<[SurfaceStyle, ModePreference]>([
    ['inset', 'light'],
    ['inset', 'dark'],
    ['hybrid', 'light'],
    ['hybrid', 'dark'],
    ['flat', 'light'],
    ['flat', 'dark'],
  ])(
    'renders tablet detail pane and editor sheet with %s Surface style in %s mode',
    async (surface, mode) => {
      const metrics = mockViewport(1024, 768);
      const server = createFullContactsScreenServer();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      const view = await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode={mode}>
              <ContactsScreen
                apiClient={server.apiClient}
                capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
                instanceUrl="https://outpost.example.test"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByTestId('contacts-two-pane-detail-pane')).toBeTruthy();
          expect(screen.getByTestId('contact-detail-pane')).toBeTruthy();
        });

        await fireEvent.press(screen.getByTestId('contacts-new-button'));
        expect(screen.getByTestId('contact-editor-tablet-sheet')).toBeTruthy();
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    },
  );
});
