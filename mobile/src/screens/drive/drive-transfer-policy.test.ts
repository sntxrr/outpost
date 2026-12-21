import {
  AVAILABLE_OFFLINE_CONFIRM_BYTES,
  CELLULAR_HOLD_BYTES,
  DEFAULT_SIMPLE_UPLOAD_MAX_BYTES,
  DEFAULT_TUS_CHUNK_BYTES_WIFI,
  TUS_CHUNK_BYTES_CELLULAR,
  buildOfflineLocalRelPath,
  planDriveUpload,
  planOfflineDownload,
  shouldConfirmFolderOffline,
} from './drive-transfer-policy';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

describe('drive-transfer-policy', () => {
  it('routes <=5 MiB to simple upload (capped by capabilities.limits.max_simple_upload_bytes) and >5 MiB to tus', () => {
    expect(planDriveUpload({ byteSize: 0, network: 'wifi' }).tier).toBe('simple');
    expect(planDriveUpload({ byteSize: DEFAULT_SIMPLE_UPLOAD_MAX_BYTES, network: 'wifi' }).tier).toBe('simple');
    expect(planDriveUpload({ byteSize: DEFAULT_SIMPLE_UPLOAD_MAX_BYTES + 1, network: 'wifi' }).tier).toBe('tus');

    // Server cap lower than 5 MiB caps simple upload size too.
    expect(
      planDriveUpload({
        byteSize: 2 * MiB + 1,
        network: 'wifi',
        limits: { maxSimpleUploadBytes: 2 * MiB },
      }).tier,
    ).toBe('tus');

    // Server cap higher than 5 MiB does NOT raise mobile's 5 MiB simple upload ceiling.
    expect(
      planDriveUpload({
        byteSize: 6 * MiB,
        network: 'wifi',
        limits: { maxSimpleUploadBytes: 25 * MiB },
      }).tier,
    ).toBe('tus');
  });

  it('picks 4 MiB cellular chunks and up to tus_chunk_bytes (default 16 MiB) on Wi-Fi/Ethernet', () => {
    const wifi = planDriveUpload({ byteSize: 20 * MiB, network: 'wifi' });
    expect(wifi.chunkSizeBytes).toBe(DEFAULT_TUS_CHUNK_BYTES_WIFI);
    expect(wifi.nativeChunkSizeBytes).toBe(16 * MiB);

    const eth = planDriveUpload({ byteSize: 20 * MiB, network: 'ethernet' });
    expect(eth.chunkSizeBytes).toBe(DEFAULT_TUS_CHUNK_BYTES_WIFI);

    const cell = planDriveUpload({ byteSize: 20 * MiB, network: 'cellular' });
    expect(cell.chunkSizeBytes).toBe(TUS_CHUNK_BYTES_CELLULAR);
    expect(cell.nativeChunkSizeBytes).toBe(4 * MiB);

    const capped = planDriveUpload({
      byteSize: 20 * MiB,
      network: 'wifi',
      limits: { tusChunkBytes: 8 * MiB },
    });
    expect(capped.chunkSizeBytes).toBe(8 * MiB);
    expect(capped.nativeChunkSizeBytes).toBe(4 * MiB);
  });

  it('holds >100 MiB uploads on cellular until Wi-Fi unless enabled or manually overridden', () => {
    const atLimit = planDriveUpload({ byteSize: CELLULAR_HOLD_BYTES, network: 'cellular' });
    expect(atLimit.requiresUnmeteredNetwork).toBe(false);
    expect(atLimit.initialStatus).toBe('queued');

    const held = planDriveUpload({ byteSize: CELLULAR_HOLD_BYTES + 1, network: 'cellular' });
    expect(held.requiresUnmeteredNetwork).toBe(true);
    expect(held.initialStatus).toBe('waiting_wifi');

    const wifiLarge = planDriveUpload({ byteSize: CELLULAR_HOLD_BYTES + 1, network: 'wifi' });
    expect(wifiLarge.requiresUnmeteredNetwork).toBe(true);
    expect(wifiLarge.initialStatus).toBe('queued');

    const allowed = planDriveUpload({
      byteSize: CELLULAR_HOLD_BYTES + 1,
      network: 'cellular',
      allowCellularLargeTransfers: true,
    });
    expect(allowed.requiresUnmeteredNetwork).toBe(false);
    expect(allowed.initialStatus).toBe('queued');

    const forced = planDriveUpload({
      byteSize: CELLULAR_HOLD_BYTES + 1,
      network: 'cellular',
      forceCellular: true,
    });
    expect(forced.requiresUnmeteredNetwork).toBe(false);
    expect(forced.initialStatus).toBe('queued');
  });

  it('pauses automatic Available Offline refreshes >100 MiB on cellular unless enabled or overridden', () => {
    const smallRefresh = planOfflineDownload({
      byteSize: 50 * MiB,
      network: 'cellular',
      isAutomaticRefresh: true,
    });
    expect(smallRefresh.initialStatus).toBe('queued');
    expect(smallRefresh.requiresUnmeteredNetwork).toBe(false);

    const largeRefresh = planOfflineDownload({
      byteSize: 120 * MiB,
      network: 'cellular',
      isAutomaticRefresh: true,
    });
    expect(largeRefresh.initialStatus).toBe('waiting_wifi');
    expect(largeRefresh.requiresUnmeteredNetwork).toBe(true);

    const overridden = planOfflineDownload({
      byteSize: 120 * MiB,
      network: 'cellular',
      isAutomaticRefresh: true,
      forceCellular: true,
    });
    expect(overridden.initialStatus).toBe('queued');
    expect(overridden.requiresUnmeteredNetwork).toBe(false);

    const explicitLarge = planOfflineDownload({
      byteSize: 120 * MiB,
      network: 'cellular',
      isAutomaticRefresh: false,
    });
    expect(explicitLarge.initialStatus).toBe('waiting_wifi');
    expect(explicitLarge.requiresUnmeteredNetwork).toBe(true);
  });

  it('requires confirmation whenever a folder summary totals >= 1 GiB', () => {
    expect(shouldConfirmFolderOffline({ file_count: 10, folder_count: 2, total_bytes: GiB - 1 })).toBe(false);
    expect(shouldConfirmFolderOffline({ file_count: 10, folder_count: 2, total_bytes: AVAILABLE_OFFLINE_CONFIRM_BYTES })).toBe(true);
    expect(shouldConfirmFolderOffline({ file_count: 100, folder_count: 5, total_bytes: 2 * GiB })).toBe(true);
  });

  it('builds safe, deterministic offline relative paths without traversal segments', () => {
    expect(buildOfflineLocalRelPath('itm_123', 'Report Final.pdf')).toBe('itm_123/Report Final.pdf');
    expect(buildOfflineLocalRelPath('itm_123', '../etc/passwd')).toBe('itm_123/passwd');
    expect(buildOfflineLocalRelPath('itm_123', '..')).toBe('itm_123/file');
  });
});
