import * as authStoreModule from '../../modules/outpost-auth-store/src';
import { createMemoryTextFileStore } from '../auth/wipe';
import type { StorageFilesystem } from '../storage/types';
import {
  createDurableIntakeStore,
  type StagedIntakeFileRecord,
} from './intake-storage';

function createMemoryFs(): StorageFilesystem & { readonly files: Map<string, string> } {
  const files = new Map<string, string>();
  const dirs = new Set<string>();

  const norm = (p: string) => p.replace(/\/+$/, '');

  return {
    files,
    async ensureDir(dirPath: string) {
      dirs.add(norm(dirPath));
    },
    async exists(targetPath: string) {
      const p = norm(targetPath);
      if (files.has(p) || dirs.has(p)) return true;
      const prefix = `${p}/`;
      for (const k of files.keys()) {
        if (k.startsWith(prefix)) return true;
      }
      return false;
    },
    async remove(targetPath: string) {
      const p = norm(targetPath);
      files.delete(p);
      dirs.delete(p);
      const prefix = `${p}/`;
      for (const k of [...files.keys()]) {
        if (k.startsWith(prefix)) files.delete(k);
      }
      for (const d of [...dirs]) {
        if (d.startsWith(prefix)) dirs.delete(d);
      }
    },
    async removeIfEmptyDir(dirPath: string) {
      const p = norm(dirPath);
      const prefix = `${p}/`;
      const hasChild = [...files.keys()].some((k) => k.startsWith(prefix));
      if (!hasChild) dirs.delete(p);
    },
    async clearDirContents(dirPath: string) {
      const p = norm(dirPath);
      const prefix = `${p}/`;
      for (const k of [...files.keys()]) {
        if (k.startsWith(prefix)) files.delete(k);
      }
    },
    async sizeBytes(targetPath: string) {
      const p = norm(targetPath);
      const content = files.get(p);
      return content ? Buffer.byteLength(content, 'utf8') : 0;
    },
    async listFiles(dirPath: string) {
      const p = norm(dirPath);
      const prefix = `${p}/`;
      const out: string[] = [];
      for (const k of files.keys()) {
        if (k.startsWith(prefix)) {
          out.push(k.slice(prefix.length));
        }
      }
      return out.sort();
    },
  };
}

describe('DurableIntakeStore (#1240)', () => {
  it('copies an iOS file:// .ics into durable intake storage and survives simulated OS kill/relaunch', async () => {
    const fs = createMemoryFs();
    const textStore = {
      async readText(filePath: string) {
        return fs.files.get(filePath.replace(/\/+$/, '')) ?? null;
      },
      async writeText(filePath: string, content: string) {
        fs.files.set(filePath.replace(/\/+$/, ''), content);
      },
      async deleteFile(filePath: string) {
        fs.files.delete(filePath.replace(/\/+$/, ''));
      },
    };
    const sampleIcs =
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:evt_1\r\nSUMMARY:Standup\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';

    const store1 = createDurableIntakeStore({
      intakeDir: 'file:///app/Documents/outpost-intake',
      filesystem: fs,
      textFiles: textStore,
      readSourceText: async (uri) => (uri.endsWith('standup.ics') ? sampleIcs : null),
      generateId: () => 'intake_ios_1',
      now: () => '2026-12-22T09:00:00Z',
    });

    const staged = await store1.stageIncomingUri('file:///app/Documents/Inbox/standup.ics', {
      instanceUrl: 'https://mail.example.com',
      userId: 'usr_1',
    });

    expect(staged).toEqual<StagedIntakeFileRecord>({
      id: 'intake_ios_1',
      kind: 'ics',
      filePath: 'file:///app/Documents/outpost-intake/intake_ios_1.ics',
      originalName: 'standup.ics',
      mimeType: 'text/calendar',
      sizeBytes: Buffer.byteLength(sampleIcs, 'utf8'),
      instanceUrl: 'https://mail.example.com',
      userId: 'usr_1',
      createdAt: '2026-12-22T09:00:00Z',
    });

    // Simulate OS kill while App Lock is active: brand-new store instance reads persisted intake records
    // even after the original Inbox file is gone.
    const store2 = createDurableIntakeStore({
      intakeDir: 'file:///app/Documents/outpost-intake',
      filesystem: fs,
      textFiles: textStore,
      readSourceText: async () => {
        throw new Error('Inbox file already deleted by iOS');
      },
    });

    const pending = await store2.listPendingIntakeFiles();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).toBe('intake_ios_1');
    expect(await store2.readStagedContent(pending[0]!)).toBe(sampleIcs);

    await store2.deleteStagedRecord('intake_ios_1');
    expect(await store2.listPendingIntakeFiles()).toEqual([]);
  });

  it('delegates Android content:// URIs to native ContentResolver copier and persists metadata for kill recovery', async () => {
    const fs = createMemoryFs();
    const textStore = {
      async readText(filePath: string) {
        return fs.files.get(filePath.replace(/\/+$/, '')) ?? null;
      },
      async writeText(filePath: string, content: string) {
        fs.files.set(filePath.replace(/\/+$/, ''), content);
      },
      async deleteFile(filePath: string) {
        fs.files.delete(filePath.replace(/\/+$/, ''));
      },
    };
    const vcfPayload = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nEND:VCARD\r\n';

    const nativeCopy = jest.fn().mockImplementation(async () => {
      const copiedUri = 'file:///data/app/no_backup/outpost-intake/intake_and_1.vcf';
      fs.files.set(copiedUri, vcfPayload);
      return {
        id: 'intake_and_1',
        kind: 'vcf' as const,
        filePath: '/data/app/no_backup/outpost-intake/intake_and_1.vcf',
        fileUri: copiedUri,
        originalName: 'ada.vcf',
        mimeType: 'text/vcard',
        sizeBytes: Buffer.byteLength(vcfPayload, 'utf8'),
      };
    });

    const store = createDurableIntakeStore({
      intakeDir: 'file:///data/app/no_backup/outpost-intake',
      filesystem: fs,
      textFiles: textStore,
      nativeCopyContentUri: nativeCopy,
      now: () => '2026-12-22T09:05:00Z',
    });

    const staged = await store.stageIncomingUri('content://com.android.providers.downloads/document/77');

    expect(nativeCopy).toHaveBeenCalledWith('content://com.android.providers.downloads/document/77');
    expect(staged.kind).toBe('vcf');
    expect(staged.originalName).toBe('ada.vcf');
    expect(await store.readStagedContent(staged)).toBe(vcfPayload);

    await store.clearAll();
    expect(await store.listPendingIntakeFiles()).toEqual([]);
    expect(fs.files.size).toBe(0);
  });

  it('persists and recovers active 202 Accepted import jobs across app restarts', async () => {
    const fs = createMemoryFs();
    const textStore = createMemoryTextFileStore();
    const store = createDurableIntakeStore({
      intakeDir: 'file:///app/Documents/outpost-intake',
      filesystem: fs,
      textFiles: {
        readText: (p) => textStore.readText(p),
        writeText: async (p, c) => {
          fs.files.set(p, c);
          await textStore.writeText(p, c);
        },
        deleteFile: async (p) => {
          fs.files.delete(p);
          await textStore.deleteFile(p);
        },
      },
    });

    await store.saveActiveImportJob({
      jobId: 'job_42',
      kind: 'ics',
      label: 'team.ics',
      instanceUrl: 'https://mail.example.com',
      userId: 'usr_1',
      startedAt: '2026-12-22T09:10:00Z',
    });

    const active = await store.listActiveImportJobs({
      instanceUrl: 'https://mail.example.com',
      userId: 'usr_1',
    });
    expect(active).toHaveLength(1);
    expect(active[0]?.jobId).toBe('job_42');

    // Different user never sees another user's recovered job.
    expect(
      await store.listActiveImportJobs({
        instanceUrl: 'https://mail.example.com',
        userId: 'usr_other',
      }),
    ).toEqual([]);

    await store.deleteActiveImportJob('job_42');
    expect(
      await store.listActiveImportJobs({
        instanceUrl: 'https://mail.example.com',
        userId: 'usr_1',
      }),
    ).toEqual([]);
  });

  it('reads Android no_backup hand-off .ics files via native helper without falling back to expo-file-system', async () => {
    const fs = createMemoryFs();
    const textStore = {
      async readText(filePath: string) {
        return fs.files.get(filePath.replace(/\/+$/, '')) ?? null;
      },
      async writeText(filePath: string, content: string) {
        fs.files.set(filePath.replace(/\/+$/, ''), content);
      },
      async deleteFile(filePath: string) {
        fs.files.delete(filePath.replace(/\/+$/, ''));
      },
    };
    const sampleIcs =
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:evt_nb\r\nSUMMARY:Native Bridge\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
    const handoffFileUri =
      'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-handoff/files/cap_1/invite.ics';

    const readSpy = jest
      .spyOn(authStoreModule, 'readAndroidNoBackupText')
      .mockResolvedValueOnce({ handled: true, value: sampleIcs });

    try {
      const store = createDurableIntakeStore({
        intakeDir: 'file:///data/user/0/com.tumbleweedlabs.outpost/no_backup/outpost-intake',
        filesystem: fs,
        textFiles: textStore,
        generateId: () => 'intake_nb_1',
        now: () => '2026-12-22T09:15:00Z',
      });

      const staged = await store.stageIncomingUri(handoffFileUri, {
        instanceUrl: 'https://mail.example.com',
        userId: 'usr_1',
      });

      expect(readSpy).toHaveBeenCalledWith(handoffFileUri);
      expect(staged.kind).toBe('ics');
      expect(staged.originalName).toBe('invite.ics');
      expect(await store.readStagedContent(staged)).toBe(sampleIcs);
    } finally {
      readSpy.mockRestore();
    }
  });
});
