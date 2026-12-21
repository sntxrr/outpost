import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openDurableDatabase } from './durable-db';
import {
  DEVICE_SETTING_KEYS,
  createDeviceSettingsStore,
} from './device-settings-store';
import { createNodeSqliteDriver } from './node-sqlite-adapter';

describe('device settings store (durable.db, per signed-in scope)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-device-settings-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('defaults to off, survives reopening durable.db, and can be turned back off', async () => {
    const dbPath = path.join(tempDir, 'durable.db');
    const driver = createNodeSqliteDriver();
    const key = DEVICE_SETTING_KEYS.allowCellularLargeTransfers;

    const first = await openDurableDatabase({ dbPath, driver });
    try {
      const settings = createDeviceSettingsStore({ durableStore: first });
      expect(await settings.getBoolean(key, false)).toBe(false);
      await settings.setBoolean(key, true);
      expect(await settings.getBoolean(key, false)).toBe(true);
    } finally {
      await first.close();
    }

    const reopened = await openDurableDatabase({ dbPath, driver });
    try {
      const settings = createDeviceSettingsStore({ durableStore: reopened });
      expect(await settings.getBoolean(key, false)).toBe(true);
      await settings.setBoolean(key, false);
      expect(await settings.getBoolean(key, true)).toBe(false);
    } finally {
      await reopened.close();
    }
  });

  it('falls back to the default when a stored value is not a boolean', async () => {
    const durable = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      await durable.db.run(
        `INSERT INTO device_settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
        [DEVICE_SETTING_KEYS.allowCellularLargeTransfers, '"yes"', '2026-12-20T00:00:00.000Z'],
      );
      const settings = createDeviceSettingsStore({ durableStore: durable });
      expect(await settings.getBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, false)).toBe(
        false,
      );
    } finally {
      await durable.close();
    }
  });
});
