import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createMemoryDocumentsProviderBridge,
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
} from '../../modules/outpost-documents-provider/src';
import {
  createMemoryFileProviderBridge,
  DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
} from '../../modules/outpost-file-provider/src';
import {
  createDeviceSettingsStore,
  DEVICE_SETTING_KEYS,
  openMobileStorage,
  type DeviceSettingsStore,
  type MobileStorage,
} from '../storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import type { SyncChangeItem } from '../sync/types';
import {
  createFilesProviderController,
  isFilesProviderDriveSyncChange,
  teardownNativeFilesProviders,
} from './index';

function makeChange(overrides: Partial<SyncChangeItem> = {}): SyncChangeItem {
  return {
    seq: 1,
    pillar: 'drive',
    resource_type: 'file',
    resource_id: 'itm_doc_1',
    parent_id: 'itm_folder_work',
    op: 'upsert',
    ...overrides,
  };
}

describe('FilesProviderController', () => {
  let tempDir: string;
  let storage: MobileStorage;
  let settings: DeviceSettingsStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-files-provider-ctrl-'));
    storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      },
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    settings = createDeviceSettingsStore({ durableStore: storage.durable });
  });

  afterEach(async () => {
    await storage.close().catch(() => undefined);
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('sync change classification', () => {
    it('matches Drive items and Drive-backed Notes while ignoring non-Drive pillars and scratchpad/pins', () => {
      expect(isFilesProviderDriveSyncChange(makeChange({ pillar: 'drive', resource_type: 'file' }))).toBe(true);
      expect(isFilesProviderDriveSyncChange(makeChange({ pillar: 'DRIVE', resource_type: 'folder' }))).toBe(true);
      expect(isFilesProviderDriveSyncChange(makeChange({ pillar: 'notes', resource_type: 'note' }))).toBe(true);
      expect(isFilesProviderDriveSyncChange(makeChange({ pillar: 'notes', resource_type: 'note_metadata' }))).toBe(true);
      expect(isFilesProviderDriveSyncChange(makeChange({ pillar: 'notes', resource_type: 'scratchpad' }))).toBe(false);
      expect(isFilesProviderDriveSyncChange(makeChange({ pillar: 'notes', resource_type: 'note_pin' }))).toBe(false);
      expect(isFilesProviderDriveSyncChange(makeChange({ pillar: 'mail', resource_type: 'message' }))).toBe(false);
      expect(isFilesProviderDriveSyncChange(makeChange({ pillar: 'calendar', resource_type: 'event' }))).toBe(false);
    });
  });

  describe('iOS File Provider', () => {
    it('registers and removes the Outpost Drive domain, persisting the toggle per device', async () => {
      const fileProvider = createMemoryFileProviderBridge();
      const controller = createFilesProviderController({
        platform: 'ios',
        fileProvider,
      });

      expect(controller.getSnapshot()).toMatchObject({
        platform: 'ios',
        supported: true,
        hydrated: false,
        enabled: false,
      });

      const enableRes = await controller.setEnabled(true, settings);
      expect(enableRes).toEqual({ ok: true });
      expect(controller.isEnabled()).toBe(true);
      expect(await fileProvider.listDomains()).toEqual([
        {
          id: DEFAULT_FILE_PROVIDER_DOMAIN_ID,
          displayName: DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
        },
      ]);
      expect(
        await settings.getBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, false),
      ).toBe(true);

      const disableRes = await controller.setEnabled(false, settings);
      expect(disableRes).toEqual({ ok: true });
      expect(controller.isEnabled()).toBe(false);
      expect(await fileProvider.listDomains()).toEqual([]);
      expect(fileProvider.getClearStateCount()).toBeGreaterThanOrEqual(1);
      expect(
        await settings.getBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, true),
      ).toBe(false);
    });

    it('reconciles persisted enabled state on startup hydrateFromSettings', async () => {
      await settings.setBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, true);
      const fileProvider = createMemoryFileProviderBridge();
      const controller = createFilesProviderController({
        platform: 'ios',
        fileProvider,
      });

      const snap = await controller.hydrateFromSettings(settings);
      expect(snap).toMatchObject({
        hydrated: true,
        enabled: true,
        lastError: null,
      });
      expect(await fileProvider.listDomains()).toEqual([
        {
          id: DEFAULT_FILE_PROVIDER_DOMAIN_ID,
          displayName: DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
        },
      ]);
    });

    it('removes a stale iOS domain during hydrateFromSettings when saved setting is false', async () => {
      await settings.setBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, false);
      const fileProvider = createMemoryFileProviderBridge({
        initialDomains: [
          {
            id: DEFAULT_FILE_PROVIDER_DOMAIN_ID,
            displayName: DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
          },
        ],
      });
      const controller = createFilesProviderController({
        platform: 'ios',
        fileProvider,
      });

      const snap = await controller.hydrateFromSettings(settings);
      expect(snap.enabled).toBe(false);
      expect(await fileProvider.listDomains()).toEqual([]);
    });

    it('signals .workingSet on Drive sync commits when enabled, coalescing synchronous bursts, and skips when disabled', async () => {
      const fileProvider = createMemoryFileProviderBridge();
      const controller = createFilesProviderController({
        platform: 'ios',
        fileProvider,
      });

      // Disabled: must not signal.
      expect(await controller.notifyDriveChanges([makeChange()])).toBe(false);
      expect(fileProvider.getSignals()).toEqual([]);

      await controller.setEnabled(true, settings);

      // Non-Drive changes: must not signal.
      expect(
        await controller.notifyDriveChanges([
          makeChange({ pillar: 'mail', resource_type: 'message' }),
          makeChange({ pillar: 'notes', resource_type: 'scratchpad' }),
        ]),
      ).toBe(false);
      expect(fileProvider.getSignals()).toEqual([]);

      // Synchronous burst of Drive changes coalesces into one .workingSet signal.
      const [r1, r2, r3] = await Promise.all([
        controller.notifyDriveChanges([makeChange({ seq: 10, resource_id: 'itm_1' })]),
        controller.notifyDriveChanges([makeChange({ seq: 11, resource_id: 'itm_2' })]),
        controller.notifyDriveChanges([makeChange({ seq: 12, pillar: 'notes', resource_type: 'note' })]),
      ]);
      expect([r1, r2, r3]).toEqual([true, true, true]);
      expect(fileProvider.getSignals()).toEqual([
        {
          domainId: DEFAULT_FILE_PROVIDER_DOMAIN_ID,
          containerIdentifier: 'workingSet',
        },
      ]);
    });

    it('reverts native registration if persisting the device setting fails', async () => {
      const fileProvider = createMemoryFileProviderBridge();
      const controller = createFilesProviderController({
        platform: 'ios',
        fileProvider,
      });
      const failingSettings: DeviceSettingsStore = {
        ...settings,
        async setBoolean() {
          throw new Error('SQLite disk full');
        },
      };

      const res = await controller.setEnabled(true, failingSettings);
      expect(res.ok).toBe(false);
      expect(res.error).toContain('SQLite disk full');
      expect(controller.isEnabled()).toBe(false);
      expect(await fileProvider.listDomains()).toEqual([]);
    });

    it('tears down immediately via removeAllDomains() + clearState()', async () => {
      const fileProvider = createMemoryFileProviderBridge();
      const removeAllSpy = jest.spyOn(fileProvider, 'removeAllDomains');
      const clearStateSpy = jest.spyOn(fileProvider, 'clearState');

      const controller = createFilesProviderController({
        platform: 'ios',
        fileProvider,
      });
      await controller.setEnabled(true, settings);

      await controller.teardown();

      expect(removeAllSpy).toHaveBeenCalledTimes(1);
      expect(clearStateSpy).toHaveBeenCalledTimes(1);
      expect(await fileProvider.listDomains()).toEqual([]);
      expect(controller.getSnapshot()).toMatchObject({
        enabled: false,
        hydrated: false,
      });
    });
  });

  describe('Android DocumentsProvider', () => {
    it('enables and disables DocumentsProvider and persists the toggle per device', async () => {
      const documentsProvider = createMemoryDocumentsProviderBridge();
      const controller = createFilesProviderController({
        platform: 'android',
        documentsProvider,
      });

      expect(controller.getSnapshot()).toMatchObject({
        platform: 'android',
        supported: true,
        enabled: false,
      });

      const enableRes = await controller.setEnabled(true, settings);
      expect(enableRes).toEqual({ ok: true });
      expect(controller.isEnabled()).toBe(true);
      expect(await documentsProvider.isEnabled()).toBe(true);
      expect(
        await settings.getBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, false),
      ).toBe(true);

      const disableRes = await controller.setEnabled(false, settings);
      expect(disableRes).toEqual({ ok: true });
      expect(controller.isEnabled()).toBe(false);
      expect(await documentsProvider.isEnabled()).toBe(false);
      expect(documentsProvider.getClearStateCount()).toBeGreaterThanOrEqual(1);
      expect(
        await settings.getBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, true),
      ).toBe(false);
    });

    it('reconciles persisted enabled state on startup hydrateFromSettings', async () => {
      await settings.setBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, true);
      const documentsProvider = createMemoryDocumentsProviderBridge();
      const controller = createFilesProviderController({
        platform: 'android',
        documentsProvider,
      });

      const snap = await controller.hydrateFromSettings(settings);
      expect(snap).toMatchObject({
        hydrated: true,
        enabled: true,
      });
      expect(await documentsProvider.isEnabled()).toBe(true);
    });

    it('notifies affected parent folders via notifyDocumentsChanged on Drive sync commits when enabled', async () => {
      const documentsProvider = createMemoryDocumentsProviderBridge();
      const controller = createFilesProviderController({
        platform: 'android',
        documentsProvider,
      });

      expect(await controller.notifyDriveChanges([makeChange()])).toBe(false);
      expect(documentsProvider.getDocumentNotifications()).toEqual([]);

      await controller.setEnabled(true, settings);

      await Promise.all([
        controller.notifyDriveChanges([makeChange({ seq: 1, parent_id: 'itm_dir_a' })]),
        controller.notifyDriveChanges([makeChange({ seq: 2, parent_id: 'itm_dir_a' })]),
        controller.notifyDriveChanges([makeChange({ seq: 3, parent_id: null })]),
        controller.notifyDriveChanges([makeChange({ seq: 4, pillar: 'tasks', resource_type: 'task' })]),
      ]);

      expect(documentsProvider.getDocumentNotifications()).toEqual([
        'itm_dir_a',
        DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
      ]);
    });

    it('tears down immediately via setEnabled(false) + clearState() + notifyRootsChanged()', async () => {
      const documentsProvider = createMemoryDocumentsProviderBridge();
      const setEnabledSpy = jest.spyOn(documentsProvider, 'setEnabled');
      const clearStateSpy = jest.spyOn(documentsProvider, 'clearState');
      const notifyRootsSpy = jest.spyOn(documentsProvider, 'notifyRootsChanged');

      const controller = createFilesProviderController({
        platform: 'android',
        documentsProvider,
      });
      await controller.setEnabled(true, settings);
      setEnabledSpy.mockClear();
      clearStateSpy.mockClear();
      notifyRootsSpy.mockClear();

      await controller.teardown();

      expect(setEnabledSpy).toHaveBeenCalledWith(false);
      expect(clearStateSpy).toHaveBeenCalledTimes(1);
      expect(notifyRootsSpy).toHaveBeenCalledTimes(1);
      expect(await documentsProvider.isEnabled()).toBe(false);
      expect(controller.getSnapshot()).toMatchObject({
        enabled: false,
        hydrated: false,
      });
    });
  });

  describe('unsupported platform and teardown error resilience', () => {
    it('fails cleanly when platform is unsupported', async () => {
      const controller = createFilesProviderController({ platform: 'unsupported' });
      expect(controller.getSnapshot().supported).toBe(false);
      const res = await controller.setEnabled(true, settings);
      expect(res.ok).toBe(false);
      expect(await controller.notifyDriveChanges([makeChange()])).toBe(false);
      await expect(controller.teardown()).resolves.toBeUndefined();
    });

    it('runs every native teardown step even when an earlier step throws', async () => {
      const fileProvider = createMemoryFileProviderBridge();
      jest.spyOn(fileProvider, 'removeAllDomains').mockRejectedValueOnce(new Error('domain err'));
      const iosClearSpy = jest.spyOn(fileProvider, 'clearState');

      await expect(
        teardownNativeFilesProviders({ platform: 'ios', fileProvider }),
      ).rejects.toThrow('domain err');
      expect(iosClearSpy).toHaveBeenCalledTimes(1);

      const documentsProvider = createMemoryDocumentsProviderBridge({ initialEnabled: true });
      jest.spyOn(documentsProvider, 'setEnabled').mockRejectedValueOnce(new Error('set err'));
      const androidClearSpy = jest.spyOn(documentsProvider, 'clearState');
      const androidRootsSpy = jest.spyOn(documentsProvider, 'notifyRootsChanged');

      await expect(
        teardownNativeFilesProviders({ platform: 'android', documentsProvider }),
      ).rejects.toThrow('set err');
      expect(androidClearSpy).toHaveBeenCalledTimes(1);
      expect(androidRootsSpy).toHaveBeenCalledTimes(1);
    });
  });
});
