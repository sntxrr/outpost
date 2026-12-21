import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData, type components } from '@outpost/api-client';

import {
  clearDrivePickerMemory,
  loadRememberedDriveFolder,
  setRememberedDriveFolder,
} from '../../src/screens/drive/drive-picker-memory';
import {
  attachDriveFileToDraft,
  saveAllMailAttachmentsToDrive,
  saveMailPartToDrive,
} from '../../src/screens/email/mail-drive-api';
import { openMobileStorage } from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import { connectMobileSseStream } from '../../src/sync';
import {
  assertSingleSmtpDelivery,
  connectFakeMailAccount,
  createTempMobileStorageRoots,
  startTestOutpostServer,
  waitForMailOutboxTerminal,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

/**
 * Triggers a Mail Account sync and waits event-driven over the live Mail SSE stream
 * until `predicate` returns a non-null result (zero sleeps or fixed deadlines).
 */
async function syncAccountAndWaitFor<T>(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  predicate: () => Promise<T | null>,
  signal?: AbortSignal,
): Promise<T> {
  const streamAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveFound!: (value: T) => void;
  let rejectFound!: (error: unknown) => void;
  const foundPromise = new Promise<T>((resolve, reject) => {
    resolveFound = resolve;
    rejectFound = reject;
  });

  const finishSuccess = (value: T) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    resolveFound(value);
  };

  const finishError = (error: unknown) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    rejectFound(error);
  };

  const check = () => {
    if (settled) return;
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    void (async () => {
      try {
        for (;;) {
          recheckQueued = false;
          if (settled) return;
          const result = await predicate();
          if (result !== null) {
            finishSuccess(result);
            return;
          }
          if (!recheckQueued) return;
        }
      } catch (error) {
        finishError(error);
      } finally {
        checking = false;
      }
    })();
  };

  let syncTriggered = false;
  const streamPromise = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: combinedSignal,
    pillars: ['mail'],
    onOpen() {
      if (!syncTriggered) {
        syncTriggered = true;
        void session.apiClient
          .POST('/api/v1/mail/accounts/{id}/sync', {
            params: { path: { id: accountId } },
          })
          .then((res) => {
            if (res.response.status !== 202) {
              finishError(
                new Error(
                  `POST /api/v1/mail/accounts/${accountId}/sync failed (${res.response.status})`,
                ),
              );
              return;
            }
            check();
          })
          .catch(finishError);
      } else {
        check();
      }
    },
    onEvent() {
      check();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `Mail SSE stream ended before condition met (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    return await foundPromise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

async function uploadDriveFile(
  server: TestOutpostServer,
  session: TestMobileSession,
  options: {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly parentId?: string;
    readonly contentType?: string;
  },
): Promise<components['schemas']['Item']> {
  const params = new URLSearchParams({ name: options.name });
  if (options.parentId) {
    params.set('parent_id', options.parentId);
  }
  const res = await fetch(`${server.baseUrl}/api/v1/drive/items/upload?${params.toString()}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      'X-Outpost-Mobile-Protocol': '1',
      'Content-Type': options.contentType ?? 'application/octet-stream',
      'Idempotency-Key': newIdempotencyKey(),
    },
    body: Buffer.from(options.bytes),
  });
  if (res.status !== 200 && res.status !== 201) {
    assert.fail(`uploadDriveFile(${options.name}) failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as components['schemas']['Item'];
}

async function downloadDriveFileBytes(
  server: TestOutpostServer,
  session: TestMobileSession,
  itemId: string,
): Promise<Uint8Array> {
  const res = await fetch(
    `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(itemId)}/download`,
    {
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'X-Outpost-Mobile-Protocol': '1',
      },
    },
  );
  if (res.status !== 200) {
    assert.fail(`downloadDriveFileBytes(${itemId}) failed (${res.status}): ${await res.text()}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

function buildMultipartAttachmentEmail(params: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly messageId: string;
  readonly attachments: readonly {
    readonly filename: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
    readonly inline?: boolean;
    readonly contentId?: string;
  }[];
}): string {
  const mixedBoundary = '----outpost-wave3-mail-drive-mixed';
  const relatedBoundary = '----outpost-wave3-mail-drive-related';
  const inlineParts = params.attachments.filter((att) => att.inline);
  const regularParts = params.attachments.filter((att) => !att.inline);

  const lines: string[] = [
    `From: Sender <${params.from}>`,
    `To: Recipient <${params.to}>`,
    `Subject: ${params.subject}`,
    'Date: Sun, 20 Dec 2026 12:00:00 +0000',
    `Message-ID: <${params.messageId}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
    '',
  ];

  if (inlineParts.length > 0) {
    const imgTags = inlineParts
      .map((att) => `<img src="cid:${att.contentId ?? att.filename}" alt="${att.filename}" />`)
      .join('');
    lines.push(
      `--${mixedBoundary}`,
      `Content-Type: multipart/related; boundary="${relatedBoundary}"`,
      '',
      `--${relatedBoundary}`,
      'Content-Type: text/html; charset=utf-8',
      '',
      `<p>Please find the quarterly attachments below.</p>${imgTags}`,
      '',
    );
    for (const att of inlineParts) {
      lines.push(
        `--${relatedBoundary}`,
        `Content-Type: ${att.contentType}; name="${att.filename}"`,
        `Content-Disposition: inline; filename="${att.filename}"`,
        `Content-ID: <${att.contentId ?? att.filename}>`,
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from(att.bytes).toString('base64'),
        '',
      );
    }
    lines.push(`--${relatedBoundary}--`, '');
  } else {
    lines.push(
      `--${mixedBoundary}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Please find the quarterly attachments below.',
      '',
    );
  }

  for (const att of regularParts) {
    lines.push(
      `--${mixedBoundary}`,
      `Content-Type: ${att.contentType}; name="${att.filename}"`,
      `Content-Disposition: attachment; filename="${att.filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(att.bytes).toString('base64'),
      '',
    );
  }
  lines.push(`--${mixedBoundary}--`, '');
  return lines.join('\r\n');
}

describe('Wave 3 Mail <-> Drive TLS integration against live outpost + outpost-fakemail (#1156)', () => {
  it('verifies Save to Drive, Save all to Drive, remembered destination folder, and Attach from Drive end to end', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      clearDrivePickerMemory();
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail;
    assert.ok(fakeMail, 'expected fakeMail to be running');

    const session = await server.bootstrapMobileSession({
      email: 'mail-drive@example.test',
      username: 'maildrive',
    });
    const account = await connectFakeMailAccount(session, fakeMail, {
      name: 'Personal',
    });

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    // 1. Deliver a real MIME email with 2 regular attachments, then sync via SSE.
    const reportBytes = new TextEncoder().encode('%PDF-1.4\nQuarterly Report Payload #1156\n');
    const notesBytes = new TextEncoder().encode('Action items:\n- Ship Wave 3 Mail <-> Drive\n');

    await fakeMail.deliverMessage({
      subject: 'Q4 Deliverables with Attachments',
      body: '',
      raw: buildMultipartAttachmentEmail({
        from: 'finance@partner.example',
        to: fakeMail.username,
        subject: 'Q4 Deliverables with Attachments',
        messageId: 'wave3-mail-drive-1156@partner.example',
        attachments: [
          {
            filename: 'quarterly-report.pdf',
            contentType: 'application/pdf',
            bytes: reportBytes,
          },
          {
            filename: 'release-notes.txt',
            contentType: 'text/plain',
            bytes: notesBytes,
          },
        ],
      }),
    });

    const syncedMsg = await syncAccountAndWaitFor<components['schemas']['MailMessageSummary']>(
      server,
      session,
      account.id,
      async () => {
        const folders = await session.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: account.id } },
        });
        const inbox = folders.data?.items?.find((f) => f.role === 'inbox');
        if (!inbox) return null;
        const msgs = await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { account_id: account.id, folder_id: inbox.id } },
        });
        return (
          msgs.data?.items?.find((m) => m.subject === 'Q4 Deliverables with Attachments') ?? null
        );
      },
      t.signal,
    );

    const detail = requireData(
      await session.apiClient.GET('/api/v1/mail/messages/{id}', {
        params: { path: { id: syncedMsg.id } },
      }),
    );
    const regularAttachments = (detail.attachments ?? []).filter((a) => !a.inline);
    assert.equal(regularAttachments.length, 2);
    const reportAtt = regularAttachments.find((a) => a.filename === 'quarterly-report.pdf');
    assert.ok(reportAtt, 'expected quarterly-report.pdf attachment');

    // 2. Create Drive folder "Mail Saves", Save single attachment with Idempotency-Key, verify bytes + idempotent replay + folder memory.
    const mailSavesFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        body: { name: 'Mail Saves' },
      }),
    );
    const singleSaveKey = newIdempotencyKey();
    const singleSaved = await saveMailPartToDrive({
      apiClient: session.apiClient,
      messageId: syncedMsg.id,
      partId: reportAtt.part_id,
      folderId: mailSavesFolder.id,
      idempotencyKey: singleSaveKey,
    });
    assert.equal(singleSaved.items.length, 1);
    const savedReport = singleSaved.items[0]!;
    assert.equal(savedReport.name, 'quarterly-report.pdf');
    assert.equal(savedReport.parent_id, mailSavesFolder.id);

    const downloadedReport = await downloadDriveFileBytes(server, session, savedReport.id);
    assert.deepEqual(downloadedReport, reportBytes);

    // Replay same Idempotency-Key -> returns the exact same saved Drive item (no duplicate).
    const replayedSingle = await saveMailPartToDrive({
      apiClient: session.apiClient,
      messageId: syncedMsg.id,
      partId: reportAtt.part_id,
      folderId: mailSavesFolder.id,
      idempotencyKey: singleSaveKey,
    });
    assert.equal(replayedSingle.items.length, 1);
    assert.equal(replayedSingle.items[0]!.id, savedReport.id);

    // Persist "All Mail Saves" as remembered destination, clear in-memory cache, restore from cache.db,
    // and feed the restored folderId directly into live Save all to Drive.
    const allSavesFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        body: { name: 'All Mail Saves' },
      }),
    );
    await setRememberedDriveFolder(storage.cache, 'mail-save-to-drive', {
      folderId: allSavesFolder.id,
      trail: [{ id: allSavesFolder.id, name: allSavesFolder.name }],
    });
    clearDrivePickerMemory();
    const restoredFolder = await loadRememberedDriveFolder(storage.cache, 'mail-save-to-drive');
    assert.deepEqual(restoredFolder, {
      folderId: allSavesFolder.id,
      trail: [{ id: allSavesFolder.id, name: 'All Mail Saves' }],
    });

    // 3. Save all attachments to the restored folderId, verify byte parity and collision numbering on second save.
    const allSaved = await saveAllMailAttachmentsToDrive({
      apiClient: session.apiClient,
      messageId: syncedMsg.id,
      folderId: restoredFolder.folderId,
      idempotencyKey: newIdempotencyKey(),
    });
    assert.equal(allSaved.items.length, 2);
    const savedNames = allSaved.items.map((item) => item.name).sort();
    assert.deepEqual(savedNames, ['quarterly-report.pdf', 'release-notes.txt']);
    const savedNotesItem = allSaved.items.find((item) => item.name === 'release-notes.txt')!;
    assert.deepEqual(await downloadDriveFileBytes(server, session, savedNotesItem.id), notesBytes);

    const allSavedSecond = await saveAllMailAttachmentsToDrive({
      apiClient: session.apiClient,
      messageId: syncedMsg.id,
      folderId: allSavesFolder.id,
      idempotencyKey: newIdempotencyKey(),
    });
    assert.deepEqual(
      allSavedSecond.items.map((item) => item.name).sort(),
      ['quarterly-report (1).pdf', 'release-notes (1).txt'],
    );

    // 4. Upload a Drive file, attach it to a Mail draft via POST /api/v1/mail/drafts/{id}/attachments/from-drive,
    //    save the draft, send over live SMTP, and verify exact attachment delivery on outpost-fakemail.
    const proposalText = 'Outpost Wave 3 Proposal — attached directly from Drive.';
    const proposalBytes = new TextEncoder().encode(proposalText);
    const driveProposal = await uploadDriveFile(server, session, {
      name: 'proposal.txt',
      bytes: proposalBytes,
      parentId: mailSavesFolder.id,
    });

    const draft = requireData(
      await session.apiClient.POST('/api/v1/mail/drafts', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          account_id: account.id,
          to: [{ address: 'colleague@partner.example', name: 'Colleague' }],
          subject: 'Proposal attached from Drive',
          body_html: '<p>See the attached proposal from Drive.</p>',
          body_text: 'See the attached proposal from Drive.',
        },
      }),
    );

    const attachOutcome = await attachDriveFileToDraft({
      apiClient: session.apiClient,
      draftId: draft.id,
      itemId: driveProposal.id,
    });
    assert.equal(attachOutcome.kind, 'attached');
    assert.equal(attachOutcome.attachment.filename, 'proposal.txt');
    assert.equal(attachOutcome.attachment.size_bytes, proposalBytes.byteLength);
    assert.equal(attachOutcome.attachment.inline, false);

    // Save the draft referencing the staged Drive attachment id, then send.
    const updatedDraft = requireData(
      await session.apiClient.PUT('/api/v1/mail/drafts/{id}', {
        params: {
          path: { id: draft.id },
          header: { 'If-Match': draft.etag },
        },
        body: {
          account_id: account.id,
          to: [{ address: 'colleague@partner.example', name: 'Colleague' }],
          subject: 'Proposal attached from Drive',
          body_html: '<p>See the attached proposal from Drive.</p>',
          body_text: 'See the attached proposal from Drive.',
          attachments: [{ id: attachOutcome.attachment.id }],
        },
      }),
    );

    const outbox = requireData(
      await session.apiClient.POST('/api/v1/mail/drafts/{id}/send', {
        params: {
          path: { id: updatedDraft.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            'If-Match': updatedDraft.etag,
          },
        },
      }),
    );
    const terminal = await waitForMailOutboxTerminal(server, session, outbox.id, {
      signal: t.signal,
    });
    assert.equal(
      terminal.status,
      'sent',
      `Expected sent outbox, got ${terminal.status}: ${terminal.last_error ?? ''}`,
    );

    const delivered = await assertSingleSmtpDelivery(fakeMail, {
      from: fakeMail.username,
      to: ['colleague@partner.example'],
      subject: 'Proposal attached from Drive',
      bodyContains: 'proposal.txt',
    });
    const expectedBase64 = Buffer.from(proposalBytes).toString('base64');
    assert.ok(
      delivered.data.includes(proposalText) || delivered.data.includes(expectedBase64),
      'Expected delivered MIME message to include the Drive attachment payload',
    );
  });

  it('returns too_large with shareLinkAvailable when attaching a Drive file that exceeds the account SMTP limit', async (t) => {
    const server = await startTestOutpostServer({
      fakeMail: { smtpMaxMessageBytes: 128 * 1024 },
      signal: t.signal,
    });
    t.after(() => server.stop());

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'mail-drive-limit@example.test',
      username: 'maildrivelimit',
    });
    const account = await connectFakeMailAccount(session, fakeMail, {
      name: 'Tight Limit',
    });

    // Probe the account's SMTP connection so Outpost records the advertised 128 KiB SIZE limit.
    const testRes = await session.apiClient.POST('/api/v1/mail/accounts/{id}/test', {
      params: { path: { id: account.id } },
    });
    assert.equal(testRes.response.status, 200);

    // Upload a 200 KiB file (> 128 KiB SMTP cap).
    const oversizedBytes = new Uint8Array(200 * 1024);
    oversizedBytes.fill(0x41);
    const bigFile = await uploadDriveFile(server, session, {
      name: 'too-big.bin',
      bytes: oversizedBytes,
    });

    const draft = requireData(
      await session.apiClient.POST('/api/v1/mail/drafts', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          account_id: account.id,
          to: [{ address: 'colleague@partner.example' }],
          subject: 'Oversized Drive attachment check',
          body_text: 'Checking over-limit error handling.',
        },
      }),
    );

    const outcome = await attachDriveFileToDraft({
      apiClient: session.apiClient,
      draftId: draft.id,
      itemId: bigFile.id,
    });
    assert.equal(outcome.kind, 'too_large');
    assert.ok(outcome.detail.length > 0);
    assert.equal(outcome.shareLinkAvailable, true);
  });
});
