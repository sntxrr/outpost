# Outpost Drive Linux `hicolor` Icons & Emblems

Shared theme-aware SVG icons installed into `/usr/share/icons/hicolor/scalable/` by Linux packages and referenced across Dolphin (#1302), Nautilus/Nemo/Caja (#1301), the `.desktop` launcher, and the daemon-owned `ksni` SNI tray host (#1298).

## File-manager emblems (`hicolor/scalable/emblems/`)

All emblems follow the calm circle-family design using `currentColor` and KDE `<style id="current-color-scheme">` classes (`ColorScheme-Text` / `ColorScheme-NegativeText`) with zero hardcoded opaque colors so they adapt cleanly across Light and Dark themes.

| `PathSyncState` / `ItemSyncState` | Emblem icon name | Visual |
| --- | --- | --- |
| `online_only` | `emblem-outpost-online-only` | Subtle cloud outline |
| `downloading` | `emblem-outpost-downloading` | Circle with down arrow |
| `uploading` / `pending_changes` | `emblem-outpost-uploading` | Circle with up arrow |
| `available_offline` | `emblem-outpost-available-offline` | Circle with check |
| `conflict` / `error` | `emblem-outpost-conflict` | Warning triangle |
| `cached` / `ignored` / `outside_mount` | *(none)* | No badge |

Canonical Rust mapping: `outpost_drive_tray::emblem_name_for_state` (matching `outpost_drive_ipc::PathSyncState::emblem_name`).

## Symbolic tray icons (`hicolor/scalable/status/`)

| State | Icon name |
| --- | --- |
| Idle / up to date | `outpost-drive-symbolic` |
| Syncing / pending changes | `outpost-drive-syncing-symbolic` |
| Warning / conflicts / locked / update needed / error | `outpost-drive-warning-symbolic` |
| Paused / signed out | `outpost-drive-paused-symbolic` |

## Application launcher icon (`hicolor/scalable/apps/`)

- `outpost-drive` (`outpost-drive.svg`) — referenced by `Icon=outpost-drive` in `outpost-drive.desktop`.
