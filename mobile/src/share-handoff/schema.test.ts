import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { type StorageRootPaths } from '../storage';
import {
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../storage/node-sqlite-adapter';
import {
  SHARE_HANDOFF_CAPTURES_SUBDIR,
  SHARE_HANDOFF_FILES_SUBDIR,
  SHARE_HANDOFF_SCHEMA_VERSION,
  parseShareHandoffCapture,
  resolveShareHandoffRootDir,
  resolveStagedFileEntryPath,
  resolveStagedHandoffFilePath,
  serializeShareHandoffCapture,
  type ShareHandoffCapture,
} from './schema';
import { createShareHandoffStore } from './storage';

const BASE_ENVELOPE = {
  schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
  captureId: 'cap_01J9ABCDEF123456',
  instanceUrl: 'https://outpost.example.com/',
  userId: 'usr_alice',
  createdAt: '2026-12-22T09:00:00.000Z',
  idempotencyKey: '550e8400-e29b-41d4-a716-446655440000',
  sourcePlatform: 'ios' as const,
};

describe('Share hand-off schema & durable store (#1241)', () => {
  it('parses and normalizes all 9 versioned capture kinds cleanly', () => {
    const samples: ShareHandoffCapture[] = [
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_drive',
        kind: 'drive_upload',
        payload: {
          parentId: 'fld_receipts',
          files: [
            {
              relativePath: 'files/cap_drive/receipt.pdf',
              fileName: 'receipt.pdf',
              mimeType: 'application/pdf',
              byteSize: 2048,
            },
          ],
          nativeTransferIds: ['tx_native_1'],
        },
      },
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_scratchpad',
        kind: 'scratchpad_append',
        payload: {
          text: '- Read https://example.org/post',
          sourceUrl: 'https://example.org/post',
        },
      },
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_note',
        kind: 'new_note',
        payload: {
          title: 'Article clippings',
          content: 'Key takeaways from the article.',
          parentId: 'fld_notes_inbox',
        },
      },
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_task',
        kind: 'quick_task',
        payload: {
          title: 'Review contract PDF',
          description: 'Shared from Safari',
        },
      },
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_mail',
        kind: 'mail_compose',
        payload: {
          subject: 'Photos from site visit',
          body: 'See attached.',
          to: ['bob@example.com'],
          files: [
            {
              relativePath: 'files/cap_mail/photo.jpg',
              fileName: 'photo.jpg',
              mimeType: 'image/jpeg',
              byteSize: 4096,
            },
          ],
        },
      },
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_open',
        kind: 'open_workspace_url',
        payload: {
          url: 'https://outpost.example.com/mail/thread/thr_99',
        },
      },
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_webcal',
        kind: 'webcal_subscribe',
        payload: {
          url: 'webcal://calendar.example.org/team.ics',
          initialName: 'Team Schedule',
        },
      },
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_ics',
        kind: 'import_ics',
        payload: {
          file: {
            relativePath: 'files/cap_ics/invite.ics',
            fileName: 'invite.ics',
            mimeType: 'text/calendar',
            byteSize: 512,
          },
        },
      },
      {
        ...BASE_ENVELOPE,
        captureId: 'cap_vcf',
        kind: 'import_vcf',
        payload: {
          file: {
            relativePath: 'files/cap_vcf/contact.vcf',
            fileName: 'contact.vcf',
            mimeType: 'text/vcard',
            byteSize: 320,
          },
        },
      },
    ];

    for (const sample of samples) {
      const json = serializeShareHandoffCapture(sample);
      const parsed = parseShareHandoffCapture(json);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.capture.schemaVersion).toBe(SHARE_HANDOFF_SCHEMA_VERSION);
      expect(parsed.capture.instanceUrl).toBe('https://outpost.example.com');
      expect(parsed.capture.userId).toBe('usr_alice');
      expect(parsed.capture.captureId).toBe(sample.captureId);
      expect(parsed.capture.idempotencyKey).toBe(BASE_ENVELOPE.idempotencyKey);
      expect(parsed.capture.kind).toBe(sample.kind);
      expect(parsed.capture.payload).toEqual(sample.payload);
    }
  });

  it('rejects unsupported schemaVersion, missing envelope fields, non-https instanceUrl, and path traversal', () => {
    const futureVersion = parseShareHandoffCapture(
      JSON.stringify({
        ...BASE_ENVELOPE,
        schemaVersion: 99,
        kind: 'scratchpad_append',
        payload: { text: 'hello' },
      }),
    );
    expect(futureVersion).toEqual(
      expect.objectContaining({ ok: false, reason: 'unsupported_version' }),
    );

    const httpInstance = parseShareHandoffCapture(
      JSON.stringify({
        ...BASE_ENVELOPE,
        instanceUrl: 'http://outpost.example.com',
        kind: 'scratchpad_append',
        payload: { text: 'hello' },
      }),
    );
    expect(httpInstance).toEqual(expect.objectContaining({ ok: false, reason: 'invalid_schema' }));

    const badCaptureId = parseShareHandoffCapture(
      JSON.stringify({
        ...BASE_ENVELOPE,
        captureId: '../escape',
        kind: 'scratchpad_append',
        payload: { text: 'hello' },
      }),
    );
    expect(badCaptureId).toEqual(expect.objectContaining({ ok: false, reason: 'invalid_schema' }));

    const emptyScratchpad = parseShareHandoffCapture(
      JSON.stringify({
        ...BASE_ENVELOPE,
        kind: 'scratchpad_append',
        payload: { text: '   ' },
      }),
    );
    expect(emptyScratchpad).toEqual(
      expect.objectContaining({ ok: false, reason: 'invalid_schema' }),
    );

    const traversalFile = parseShareHandoffCapture(
      JSON.stringify({
        ...BASE_ENVELOPE,
        kind: 'import_ics',
        payload: {
          file: {
            relativePath: '../../etc/passwd',
            fileName: 'passwd',
          },
        },
      }),
    );
    expect(traversalFile).toEqual(expect.objectContaining({ ok: false, reason: 'invalid_schema' }));

    expect(resolveStagedHandoffFilePath('/app-group/outpost-handoff', '../secret.txt')).toBeNull();
    expect(resolveStagedHandoffFilePath('/app-group/outpost-handoff', '/etc/passwd')).toBeNull();
    expect(
      resolveStagedHandoffFilePath(
        '/app-group/outpost-handoff',
        `${SHARE_HANDOFF_FILES_SUBDIR}/cap_1/photo.jpg`,
      ),
    ).toBe('/app-group/outpost-handoff/files/cap_1/photo.jpg');
  });

  it('lists captures sorted by createdAt, ignores .tmp files, and deletes capture JSON plus staged files cleanly', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-share-store-'));
    try {
      const roots: StorageRootPaths = {
        persistentBaseDir: path.join(tempDir, 'docs'),
        cacheBaseDir: path.join(tempDir, 'cache'),
        handoffBaseDir: path.join(tempDir, 'app-group'),
      };
      const handoffRoot = resolveShareHandoffRootDir(roots);
      expect(handoffRoot).toBe(path.join(tempDir, 'app-group', 'outpost-handoff'));

      const filesystem = createNodeStorageFilesystem();
      const textFiles = createNodeTextFileStore();
      const store = createShareHandoffStore({
        handoffRootDir: handoffRoot,
        filesystem,
        textFiles,
      });

      const laterCapture: ShareHandoffCapture = {
        ...BASE_ENVELOPE,
        captureId: 'cap_second',
        createdAt: '2026-12-22T09:10:00.000Z',
        kind: 'quick_task',
        payload: { title: 'Second' },
      };
      const earlierCapture: ShareHandoffCapture = {
        ...BASE_ENVELOPE,
        captureId: 'cap_first',
        createdAt: '2026-12-22T09:05:00.000Z',
        kind: 'drive_upload',
        payload: {
          files: [
            {
              relativePath: 'files/cap_first/doc.pdf',
              fileName: 'doc.pdf',
              mimeType: 'application/pdf',
              byteSize: 12,
            },
          ],
        },
      };

      await store.writeCapture(laterCapture);
      await store.writeCapture(earlierCapture);
      // Simulate staged payload bytes + an in-progress atomic `.tmp` write from Swift/Kotlin.
      const stagedDir = path.join(handoffRoot, SHARE_HANDOFF_FILES_SUBDIR, 'cap_first');
      await filesystem.ensureDir(stagedDir);
      const stagedFile = path.join(stagedDir, 'doc.pdf');
      await writeFile(stagedFile, 'pdf-contents');
      await writeFile(
        path.join(handoffRoot, SHARE_HANDOFF_CAPTURES_SUBDIR, 'cap_inflight.json.tmp'),
        '{"partial":',
      );

      const entries = await store.listCaptureFiles();
      expect(entries.map((entry) => entry.parsed.ok && entry.parsed.capture.captureId)).toEqual([
        'cap_first',
        'cap_second',
      ]);

      await store.deleteCaptureEntry(entries[0]!);
      expect(await filesystem.exists(entries[0]!.filePath)).toBe(false);
      expect(await filesystem.exists(stagedFile)).toBe(false);
      expect(await filesystem.exists(stagedDir)).toBe(false);

      const remaining = await store.listCaptureFiles();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.parsed.ok && remaining[0]!.parsed.capture.captureId).toBe('cap_second');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('resolves Android no_backup hand-off paths consistently across /data/user/0 and /data/data aliases while blocking escapes', () => {
    const androidRoot = 'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-handoff';
    expect(
      resolveStagedFileEntryPath(androidRoot, {
        filePath:
          '/data/data/com.tumbleweedlabs.outpost/no_backup/outpost-handoff/files/cap_9/invite.ics',
        fileName: 'invite.ics',
      }),
    ).toBe(`${androidRoot}/files/cap_9/invite.ics`);

    expect(
      resolveStagedFileEntryPath(androidRoot, {
        filePath: '/data/data/com.tumbleweedlabs.outpost/files/cache.db',
        fileName: 'cache.db',
      }),
    ).toBeNull();
  });
});
