import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AttendeeField } from './attendee-field';

describe('AttendeeField contact photos', () => {
  it('renders real Contact photo when photo_url is present and initials fallback when absent', () => {
    const client = new QueryClient();
    client.setQueryData(['contacts', 'user-1', 'search', 'attendees', 'a'], {
      items: [
        {
          id: 'cnt_ada',
          address_book_id: 'ab_1',
          address_book: 'Personal',
          emails: ['ada@example.test'],
          name_highlight: { text: 'Ada Lovelace', spans: [] },
          organization: '',
          photo_url: '/api/v1/contacts/cnt_ada/photo?v=2',
        },
        {
          id: 'cnt_alan',
          address_book_id: 'ab_1',
          address_book: 'Personal',
          emails: ['alan@example.test'],
          name_highlight: { text: 'Alan Turing', spans: [] },
          organization: '',
        },
      ],
      total_count: 2,
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AttendeeField
          userID="user-1"
          attendees={[]}
          text="a"
          setAttendees={() => {}}
          setText={() => {}}
        />
      </QueryClientProvider>,
    );

    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('src="/api/v1/contacts/cnt_ada/photo?v=2"');
    expect(html).toContain('data-avatar-source="photo"');
    expect(html).toContain('Alan Turing');
    expect(html).toContain('data-avatar-source="initials"');
    expect(html).toContain('>AT<');
  });

  it('omits hidden self addresses from attendee suggestions case-insensitively', () => {
    const client = new QueryClient();
    client.setQueryData(['contacts', 'user-1', 'search', 'attendees', 'alice'], {
      items: [
        {
          id: 'cnt_alice',
          address_book_id: 'ab_1',
          address_book: 'Personal',
          emails: ['Alice.Sync@Gmail.COM', 'alice.other@example.test'],
          name_highlight: { text: 'Alice Sync', spans: [] },
          organization: '',
        },
      ],
      total_count: 1,
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AttendeeField
          userID="user-1"
          attendees={[]}
          excludedSelf={['alice.sync@gmail.com']}
          text="alice"
          setAttendees={() => {}}
          setText={() => {}}
        />
      </QueryClientProvider>,
    );

    expect(html).not.toContain('Alice.Sync@Gmail.COM');
    expect(html).toContain('alice.other@example.test');
  });
});
