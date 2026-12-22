import type { DurableStore } from './durable-db';

/**
 * Small settings that belong to this device and this signed-in account, kept in
 * `durable.db` so clearing the cache never resets them and signing out removes
 * them with the rest of the account's data (ADR-0036).
 */
export const DEVICE_SETTING_KEYS = {
  /** "Allow large transfers over cellular" (Drive uploads and offline downloads over 100 MiB). */
  allowCellularLargeTransfers: 'drive.allow_cellular_large_transfers',
  /** "Drive in Files app" toggle exposing Outpost Drive to iOS Files / Android SAF (#1246). */
  driveInFilesApp: 'drive.in_files_app',
  /** Opt-in biometric/passcode App Lock gate (off by default, #1239). */
  appLockEnabled: 'security.app_lock_enabled',
  /** App Lock background grace timeout in seconds (0 = Immediately, 60, 300, 900). */
  appLockTimeoutSeconds: 'security.app_lock_timeout_seconds',
} as const;

export type DeviceSettingKey = (typeof DEVICE_SETTING_KEYS)[keyof typeof DEVICE_SETTING_KEYS];

export interface DeviceSettingsStore {
  getBoolean(key: DeviceSettingKey, fallback: boolean): Promise<boolean>;
  setBoolean(key: DeviceSettingKey, value: boolean): Promise<void>;
  getNumber(key: DeviceSettingKey, fallback: number): Promise<number>;
  setNumber(key: DeviceSettingKey, value: number): Promise<void>;
}

export interface CreateDeviceSettingsStoreOptions {
  readonly durableStore: DurableStore;
  readonly now?: () => string;
}

export function createDeviceSettingsStore({
  durableStore,
  now = () => new Date().toISOString(),
}: CreateDeviceSettingsStoreOptions): DeviceSettingsStore {
  return {
    async getBoolean(key, fallback) {
      const row = await durableStore.db.getFirst<{ value_json: string }>(
        `SELECT value_json FROM device_settings WHERE key = ?`,
        [key],
      );
      if (!row) {
        return fallback;
      }
      try {
        const parsed: unknown = JSON.parse(row.value_json);
        return typeof parsed === 'boolean' ? parsed : fallback;
      } catch {
        return fallback;
      }
    },

    async setBoolean(key, value) {
      await durableStore.db.run(
        `INSERT INTO device_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        [key, JSON.stringify(value), now()],
      );
    },

    async getNumber(key, fallback) {
      const row = await durableStore.db.getFirst<{ value_json: string }>(
        `SELECT value_json FROM device_settings WHERE key = ?`,
        [key],
      );
      if (!row) {
        return fallback;
      }
      try {
        const parsed: unknown = JSON.parse(row.value_json);
        return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : fallback;
      } catch {
        return fallback;
      }
    },

    async setNumber(key, value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new RangeError(`Device setting "${key}" must be a finite number`);
      }
      await durableStore.db.run(
        `INSERT INTO device_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        [key, JSON.stringify(value), now()],
      );
    },
  };
}
