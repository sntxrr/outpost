import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { requireData } from '@outpost/api-client';

import {
  assertSingleSmtpDelivery,
  connectFakeMailAccount,
  startTestOutpostServer,
  waitForMailOutboxTerminal,
} from './harness';

describe('outpost-fakemail integration harness smoke', () => {
  it('connects a Mail Account against outpost-fakemail, sends through live Outpost, and delivers exact-once over SMTP without sleeps', async (t) => {
    const server = await startTestOutpostServer({
      fakeMail: true,
      signal: t.signal,
    });
    t.after(() => server.stop());

    assert.ok(server.fakeMail, 'expected startTestOutpostServer({ fakeMail: true }) to expose fakeMail');
    const fakeMail = server.fakeMail;

    const session = await server.bootstrapMobileSession({
      deviceName: 'FakeMail Smoke Test Device',
      devicePlatform: 'ios',
    });

    const account = await connectFakeMailAccount(session, fakeMail, {
      name: 'Personal',
    });
    assert.equal(account.email, fakeMail.username);
    assert.equal(account.has_smtp, true);

    const draftResult = await session.apiClient.POST('/api/v1/mail/drafts', {
      params: {
        header: {
          'Idempotency-Key': randomUUID(),
        },
      },
      body: {
        account_id: account.id,
        to: [{ address: 'sam@linhome.example', name: 'Sam Lin' }],
        subject: 'Wave 1 fakemail smoke delivery',
        body_html: '<p>Hello from the mobile integration harness.</p>',
        body_text: 'Hello from the mobile integration harness.',
      },
    });
    assert.equal(draftResult.response.status, 201);
    const draft = requireData(draftResult);

    const sendIdempotencyKey = randomUUID();
    const firstSendResult = await session.apiClient.POST('/api/v1/mail/drafts/{id}/send', {
      params: {
        path: { id: draft.id },
        header: {
          'If-Match': draft.etag,
          'Idempotency-Key': sendIdempotencyKey,
        },
      },
    });
    assert.equal(firstSendResult.response.status, 202);
    const outbox = requireData(firstSendResult);

    // Replaying the same Idempotency-Key must return the same Outbox entry without sending twice.
    const replaySendResult = await session.apiClient.POST('/api/v1/mail/drafts/{id}/send', {
      params: {
        path: { id: draft.id },
        header: {
          'If-Match': draft.etag,
          'Idempotency-Key': sendIdempotencyKey,
        },
      },
    });
    assert.ok(
      replaySendResult.response.status === 200 || replaySendResult.response.status === 202,
      `Expected idempotent /send replay to return 200 or 202, got ${replaySendResult.response.status}`,
    );
    const replayedOutbox = requireData(replaySendResult);
    assert.equal(replayedOutbox.id, outbox.id);

    const terminalOutbox = await waitForMailOutboxTerminal(server, session, outbox.id, {
      signal: t.signal,
    });
    assert.equal(
      terminalOutbox.status,
      'sent',
      `Expected Outbox entry to finish sent, got ${terminalOutbox.status}: ${terminalOutbox.last_error ?? ''}`,
    );
    assert.equal(terminalOutbox.sent_copy, 'appended');
    assert.ok(terminalOutbox.smtp_accepted_at, 'Expected smtp_accepted_at to be populated');

    const delivered = await assertSingleSmtpDelivery(fakeMail, {
      from: fakeMail.username,
      to: ['sam@linhome.example'],
      subject: 'Wave 1 fakemail smoke delivery',
      bodyContains: 'Hello from the mobile integration harness.',
    });
    assert.equal(delivered.username, fakeMail.username);
  });
});
