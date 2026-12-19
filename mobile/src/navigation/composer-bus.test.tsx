import { act, render, screen } from '@testing-library/react-native';
import React, { useState } from 'react';
import { Text } from 'react-native';

import {
  consumeComposerRequest,
  openComposer,
  parseMailtoUrl,
  resetComposerBus,
  subscribeComposerRequests,
  takePendingComposerRequest,
  useComposerLauncher,
  type ComposerSeed,
} from './composer-bus';

describe('composer-bus', () => {
  afterEach(() => {
    resetComposerBus();
  });

  it('delivers openComposer(seed) immediately to active subscribers and supports Email, Contacts, and Email Group seeds', () => {
    const received: ComposerSeed[] = [];
    const unsubscribe = subscribeComposerRequests((req) => {
      received.push(req.seed);
    });

    const req1 = openComposer({
      mode: 'reply',
      messageId: 'msg_101',
      threadId: 'thr_101',
      to: [{ email: 'alice@example.test', name: 'Alice' }],
      subject: 'Re: Launch checklist',
      source: 'email',
    });

    const req2 = openComposer({
      mode: 'new',
      bcc: [
        { email: 'a@example.test', name: 'A' },
        { email: 'b@example.test', name: 'B' },
      ],
      source: 'contacts-group',
    });

    expect(req2.seq).toBeGreaterThan(req1.seq);
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      mode: 'reply',
      messageId: 'msg_101',
      to: [{ email: 'alice@example.test', name: 'Alice' }],
    });
    expect(received[1]).toMatchObject({
      mode: 'new',
      bcc: [
        { email: 'a@example.test', name: 'A' },
        { email: 'b@example.test', name: 'B' },
      ],
      source: 'contacts-group',
    });
    // Consumed by active subscriber -> no stale pending request left behind.
    expect(takePendingComposerRequest()).toBeNull();

    unsubscribe();
  });

  it('queues pending launch requests until a composer host mounts and consumes them via useComposerLauncher', async () => {
    openComposer({
      mode: 'new',
      to: [{ email: 'maya@example.test', name: 'Maya Lin' }],
      subject: 'Hello',
      source: 'contacts',
    });

    const launches: ComposerSeed[] = [];

    function ComposerHostHarness() {
      const [lastSubject, setLastSubject] = useState('none');
      useComposerLauncher((seed) => {
        launches.push(seed);
        setLastSubject(seed.subject ?? '(empty)');
      });
      return <Text testID="composer-subject">{lastSubject}</Text>;
    }

    await render(<ComposerHostHarness />);
    expect(screen.getByTestId('composer-subject').props.children).toBe('Hello');
    expect(launches).toHaveLength(1);

    // Subsequent launches while mounted are delivered immediately.
    await act(async () => {
      openComposer({ subject: 'Follow-up' });
    });
    expect(screen.getByTestId('composer-subject').props.children).toBe('Follow-up');
    expect(launches).toHaveLength(2);
  });

  it('allows explicit consumeComposerRequest to clear matching pending seq', () => {
    const req = openComposer({ subject: 'Pending' });
    consumeComposerRequest(req.seq);
    expect(takePendingComposerRequest()).toBeNull();
  });

  it('parses mailto: URLs cleanly into ComposerSeed and rejects invalid/non-mailto URLs', () => {
    expect(
      parseMailtoUrl(
        'mailto:alice@example.test,bob@example.test?cc=carol%40example.test&bcc=dave@example.test&subject=Quarterly%20Review&body=Hi%20team%0ASee%20attached',
      ),
    ).toEqual({
      mode: 'new',
      to: [{ email: 'alice@example.test' }, { email: 'bob@example.test' }],
      cc: [{ email: 'carol@example.test' }],
      bcc: [{ email: 'dave@example.test' }],
      subject: 'Quarterly Review',
      body: 'Hi team\nSee attached',
      source: 'mailto',
    });

    // Empty path recipient with query params (e.g. mailto:?subject=Hello&to=info@example.test)
    expect(parseMailtoUrl('mailto:?to=info@example.test&subject=Hello+World')).toEqual({
      mode: 'new',
      to: [{ email: 'info@example.test' }],
      subject: 'Hello World',
      source: 'mailto',
    });

    // Display name in angle brackets
    expect(parseMailtoUrl('mailto:Maya%20Lin%20%3Cmaya%40example.test%3E')).toEqual({
      mode: 'new',
      to: [{ email: 'maya@example.test', name: 'Maya Lin' }],
      source: 'mailto',
    });

    // Rejects non-mailto and unsafe schemes
    expect(parseMailtoUrl('https://example.test')).toBeNull();
    expect(parseMailtoUrl('javascript:alert(1)')).toBeNull();
    expect(parseMailtoUrl('')).toBeNull();
  });
});
