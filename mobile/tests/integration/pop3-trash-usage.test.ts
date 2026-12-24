import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { requireData } from '@outpost/api-client';

import { hasCapability, MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import {
  DEFAULT_POP3_TRASH_CAP_BYTES,
  resolveAccountPop3TrashUsage,
  selectPop3TrashWarningBanners,
  supportsPop3TrashUsage,
} from '../../src/screens/email/pop3-trash-usage';
import { connectMobileSseStream } from '../../src/sync';
import {
  startTestFakeMailServer,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

const MIB = 1024 * 1024;

async function fetchMetaCapabilities(server: TestOutpostServer): Promise<readonly string[]> {
  const res = await fetch(`${server.baseUrl}/api/v1/meta`);
  assert.equal(res.status, 200, `GET /api/v1/meta failed (${res.status})`);
  const meta = (await res.json()) as { capabilities?: string[] };
  return meta.capabilities ?? [];
}

/**
 * Triggers a POP3 Mail Account sync and waits event-driven over the live Mail
 * SSE stream until the durable sync job finishes (no sleeps or fixed deadlines).
 */
async function syncPop3AccountToCompletion(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  signal?: AbortSignal,
): Promise<void> {
  const streamAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let jobId = '';
  let resolveDone!: () => void;
  let rejectDone!: (error: unknown) => void;
  const donePromise = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const finishSuccess = () => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    resolveDone();
  };
  const finishError = (error: unknown) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    rejectDone(error);
  };

  const checkJob = () => {
    if (settled || !jobId) return;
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
          const job = requireData(
            await session.apiClient.GET('/api/v1/jobs/{id}', {
              params: { path: { id: jobId } },
            }),
          );
          if (job.status === 'succeeded') {
            finishSuccess();
            return;
          }
          if (job.status === 'failed' || job.status === 'cancelled') {
            finishError(
              new Error(
                `POP3 sync job ${jobId} ended with status ${job.status}: ${job.last_error ?? ''}`,
              ),
            );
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
            const data = requireData(res);
            assert.ok(data.job_id, 'Expected durable job_id from sync');
            jobId = data.job_id;
            checkJob();
          })
          .catch(finishError);
      } else {
        checkJob();
      }
    },
    onEvent() {
      checkJob();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `Mail SSE stream ended before POP3 sync job completed (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    finishError,
  );

  try {
    await donePromise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

describe('Mobile POP3 500 MiB Trash/Spam storage cap & ADR-0037 capability gating (#1325)', () => {
  it('tracks combined Trash + Spam usage across >=75% and >=100%, never blocks moves or auto-deletes, and clears on Empty when pop3_trash_usage is advertised', async (t) => {
    const fakeMail = await startTestFakeMailServer({ signal: t.signal });
    t.after(async () => {
      await fakeMail.stop();
    });

    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
      await server.stop();
    });

    const metaCaps = await fetchMetaCapabilities(server);
    if (!hasCapability(metaCaps, MOBILE_CAPABILITIES.POP3_TRASH_USAGE)) {
      t.skip(
        'Server does not advertise pop3_trash_usage capability (ADR-0037 older-server floor compatibility)',
      );
      return;
    }

    const session = await server.bootstrapMobileSession({
      email: 'pop3-cap@example.test',
      username: 'pop3cap',
    });
    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(
      hasCapability(meCaps.capabilities, MOBILE_CAPABILITIES.POP3_TRASH_USAGE),
      'GET /api/v1/me/capabilities must advertise pop3_trash_usage identically to /api/v1/meta',
    );
    assert.deepEqual([...metaCaps].sort(), [...meCaps.capabilities].sort());
    assert.equal(supportsPop3TrashUsage(meCaps.capabilities), true);

    for (const subject of ['Trash chunk', 'Spam chunk', 'Over cap move']) {
      await fakeMail.deliverPop3({
        from: 'Samira <samira@studio.example>',
        to: [fakeMail.username],
        subject,
        body: `Body for ${subject}`,
      });
    }

    const account = requireData(
      await session.apiClient.POST('/api/v1/mail/accounts', {
        body: {
          name: 'Home POP',
          email: fakeMail.username,
          color: '#3b82f6',
          provider: 'pop3',
          imap_host: fakeMail.pop3Host,
          imap_port: fakeMail.pop3Port,
          imap_security: 'local_bridge',
          imap_username: fakeMail.username,
          imap_password: fakeMail.password,
        },
      }),
    );
    assert.equal(account.protocol, 'pop3');
    assert.equal(account.pop3?.trash_usage?.used_bytes, 0);
    assert.equal(account.pop3?.trash_usage?.cap_bytes, DEFAULT_POP3_TRASH_CAP_BYTES);
    assert.equal(account.pop3?.trash_usage?.level, 'normal');

    await syncPop3AccountToCompletion(server, session, account.id, t.signal);

    // Create Spam folder and assign RoleSpam.
    const spamCreated = requireData(
      await session.apiClient.POST('/api/v1/mail/folders', {
        body: { account_id: account.id, name: 'Spam' },
      }),
    );
    requireData(
      await session.apiClient.PUT('/api/v1/mail/accounts/{id}/folder-roles', {
        params: { path: { id: account.id } },
        body: { overrides: [{ role: 'spam', folder_id: spamCreated.id }] },
      }),
    );

    const foldersPage = requireData(
      await session.apiClient.GET('/api/v1/mail/folders', {
        params: { query: { account_id: account.id } },
      }),
    );
    const folders = foldersPage.items ?? [];
    const inbox = folders.find((f) => f.role === 'inbox');
    const trash = folders.find((f) => f.role === 'trash');
    const spam = folders.find((f) => f.role === 'spam');
    assert.ok(inbox && trash && spam, 'Expected local Inbox, Trash, and Spam folders');

    const msgsPage = requireData(
      await session.apiClient.GET('/api/v1/mail/messages', {
        params: { query: { folder_id: inbox.id } },
      }),
    );
    const bySubject = new Map((msgsPage.items ?? []).map((m) => [m.subject, m]));
    assert.equal(bySubject.size, 3);

    const db = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
    try {
      const stmt = db.prepare('UPDATE mail_messages SET size_bytes = ? WHERE id = ?');
      stmt.run(250 * MIB, bySubject.get('Trash chunk')!.id);
      stmt.run(150 * MIB, bySubject.get('Spam chunk')!.id);
      stmt.run(120 * MIB, bySubject.get('Over cap move')!.id);
    } finally {
      db.close();
    }

    // Move Trash chunk (250 MiB) to Trash and Spam chunk (150 MiB) to Spam -> 400 MiB (80%, warning).
    requireData(
      await session.apiClient.POST('/api/v1/mail/messages/actions', {
        body: { action: 'trash', message_ids: [bySubject.get('Trash chunk')!.id] },
      }),
    );
    requireData(
      await session.apiClient.POST('/api/v1/mail/messages/actions', {
        body: { action: 'spam', message_ids: [bySubject.get('Spam chunk')!.id] },
      }),
    );

    const warnAccounts = requireData(await session.apiClient.GET('/api/v1/mail/accounts')).items ?? [];
    const warnFolders = requireData(await session.apiClient.GET('/api/v1/mail/folders')).items ?? [];
    const warnBanners = selectPop3TrashWarningBanners({
      selection: { kind: 'unified', id: 'all_inboxes' },
      accounts: warnAccounts,
      folders: warnFolders,
      capabilities: meCaps.capabilities,
    });
    assert.equal(warnBanners.length, 1);
    assert.equal(warnBanners[0]?.level, 'warning');
    assert.equal(warnBanners[0]?.usage.used_bytes, 400 * MIB);
    assert.equal(warnBanners[0]?.canEmptyTrash, true);
    assert.equal(warnBanners[0]?.canEmptySpam, true);

    // Moving Over cap move (120 MiB) to Trash pushes combined usage to 520 MiB (104%, exceeded) and is NEVER blocked.
    requireData(
      await session.apiClient.POST('/api/v1/mail/messages/actions', {
        body: { action: 'trash', message_ids: [bySubject.get('Over cap move')!.id] },
      }),
    );
    // Moving to Spam while already above 100% also succeeds.
    requireData(
      await session.apiClient.POST('/api/v1/mail/messages/actions', {
        body: {
          action: 'move',
          message_ids: [bySubject.get('Over cap move')!.id],
          destination_folder_id: spam.id,
        },
      }),
    );

    // Syncing again never auto-deletes POP3 Trash or Spam mail.
    await syncPop3AccountToCompletion(server, session, account.id, t.signal);

    const overAccounts = requireData(await session.apiClient.GET('/api/v1/mail/accounts')).items ?? [];
    const overFolders = requireData(await session.apiClient.GET('/api/v1/mail/folders')).items ?? [];
    const overBanners = selectPop3TrashWarningBanners({
      selection: { kind: 'folder', id: trash.id },
      selectedFolder: overFolders.find((f) => f.id === trash.id),
      accounts: overAccounts,
      folders: overFolders,
      capabilities: meCaps.capabilities,
    });
    assert.equal(overBanners.length, 1);
    assert.equal(overBanners[0]?.level, 'exceeded');
    assert.equal(overBanners[0]?.usage.used_bytes, 520 * MIB);
    assert.equal(overBanners[0]?.usage.trash_bytes, 250 * MIB);
    assert.equal(overBanners[0]?.usage.spam_bytes, 270 * MIB);

    // Inline Empty Trash drops usage to 270 MiB (normal), and Empty Spam drops it to 0.
    const emptyTrashRes = requireData(
      await session.apiClient.POST('/api/v1/mail/folders/{id}/empty', {
        params: { path: { id: trash.id } },
      }),
    );
    assert.equal(emptyTrashRes.folder.total_count, 0);
    assert.equal(emptyTrashRes.folder.pop3_trash_usage?.used_bytes, 270 * MIB);
    assert.equal(emptyTrashRes.folder.pop3_trash_usage?.level, 'normal');

    const emptySpamRes = requireData(
      await session.apiClient.POST('/api/v1/mail/folders/{id}/empty', {
        params: { path: { id: spam.id } },
      }),
    );
    assert.equal(emptySpamRes.folder.total_count, 0);
    assert.equal(emptySpamRes.folder.pop3_trash_usage?.used_bytes, 0);
    assert.equal(emptySpamRes.folder.pop3_trash_usage?.level, 'normal');
  });

  it('suppresses POP3 Trash/Spam cap banners cleanly when pop3_trash_usage is absent (ADR-0037 older Instance)', async (t) => {
    const fakeMail = await startTestFakeMailServer({ signal: t.signal });
    t.after(async () => {
      await fakeMail.stop();
    });

    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'pop3-cap-legacy@example.test',
      username: 'pop3caplegacy',
    });
    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    const olderInstanceCaps = meCaps.capabilities.filter(
      (cap) => cap !== MOBILE_CAPABILITIES.POP3_TRASH_USAGE,
    );
    assert.equal(supportsPop3TrashUsage(olderInstanceCaps), false);

    await fakeMail.deliverPop3({
      from: 'Samira <samira@studio.example>',
      to: [fakeMail.username],
      subject: 'Legacy POP3 mail',
      body: 'Older server compatibility check',
    });

    const account = requireData(
      await session.apiClient.POST('/api/v1/mail/accounts', {
        body: {
          name: 'Legacy POP',
          email: fakeMail.username,
          color: '#3b82f6',
          provider: 'pop3',
          imap_host: fakeMail.pop3Host,
          imap_port: fakeMail.pop3Port,
          imap_security: 'local_bridge',
          imap_username: fakeMail.username,
          imap_password: fakeMail.password,
        },
      }),
    );
    await syncPop3AccountToCompletion(server, session, account.id, t.signal);

    const folders =
      requireData(
        await session.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: account.id } },
        }),
      ).items ?? [];
    const inbox = folders.find((f) => f.role === 'inbox')!;
    const trash = folders.find((f) => f.role === 'trash')!;
    const msgs =
      requireData(
        await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: inbox.id } },
        }),
      ).items ?? [];
    assert.equal(msgs.length, 1);

    const db = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
    try {
      db.prepare('UPDATE mail_messages SET size_bytes = ? WHERE id = ?').run(
        520 * MIB,
        msgs[0]!.id,
      );
    } finally {
      db.close();
    }

    requireData(
      await session.apiClient.POST('/api/v1/mail/messages/actions', {
        body: { action: 'trash', message_ids: [msgs[0]!.id] },
      }),
    );

    const accountsAfter = requireData(await session.apiClient.GET('/api/v1/mail/accounts')).items ?? [];
    const foldersAfter = requireData(await session.apiClient.GET('/api/v1/mail/folders')).items ?? [];
    const pop3Acct = accountsAfter.find((a) => a.id === account.id);
    const trashAfter = foldersAfter.find((f) => f.id === trash.id);

    assert.equal(
      resolveAccountPop3TrashUsage(pop3Acct, foldersAfter, olderInstanceCaps, trashAfter),
      null,
    );
    assert.deepEqual(
      selectPop3TrashWarningBanners({
        selection: { kind: 'folder', id: trash.id },
        selectedFolder: trashAfter,
        accounts: accountsAfter,
        folders: foldersAfter,
        capabilities: olderInstanceCaps,
      }),
      [],
    );

    // Baseline inline Empty Trash still works cleanly against an older server.
    const emptied = requireData(
      await session.apiClient.POST('/api/v1/mail/folders/{id}/empty', {
        params: { path: { id: trash.id } },
      }),
    );
    assert.equal(emptied.deleted_count, 1);
    assert.equal(emptied.folder.total_count, 0);
  });
});
