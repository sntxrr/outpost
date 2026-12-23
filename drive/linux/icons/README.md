# Outpost Drive Linux `hicolor` Icons & Emblems

Shared theme-aware SVG icons installed into `/usr/share/icons/hicolor/scalable/` by Linux packages and referenced across Dolphin (#1302), Nautilus/Nemo/Caja (#1301), the `.desktop` launcher, and the daemon-owned `ksni` SNI tray host (#1298).

## File-manager emblems (`hicolor/scalable/emblems/`)

All emblems follow the calm circle-family design using pure filled paths (zero SVG strokes so GTK3/GTK4/GNOME Shell symbolic recoloring and KDE `KIconLoader` both render crisp geometry) with `currentColor` and KDE `<style id="current-color-scheme">` classes (`ColorScheme-Text` / `ColorScheme-NegativeText`) and zero hardcoded opaque colors.

Each of the 5 states ships both the canonical name (for KDE Dolphin #1302 and IPC) and a `-symbolic` variant (for GTK file managers Nautilus, Nemo, and Caja #1301, where GTK recolors icons ending in `-symbolic` to follow Light and Dark desktop themes).

| `PathSyncState` / `ItemSyncState` | Canonical emblem (Dolphin / IPC) | GTK symbolic emblem (Nautilus/Nemo/Caja) | Visual |
| --- | --- | --- | --- |
| `online_only` | `emblem-outpost-online-only` | `emblem-outpost-online-only-symbolic` | Subtle cloud outline |
| `downloading` | `emblem-outpost-downloading` | `emblem-outpost-downloading-symbolic` | Circle with down arrow |
| `uploading` / `pending_changes` | `emblem-outpost-uploading` | `emblem-outpost-uploading-symbolic` | Circle with up arrow |
| `available_offline` | `emblem-outpost-available-offline` | `emblem-outpost-available-offline-symbolic` | Circle with check |
| `conflict` / `error` | `emblem-outpost-conflict` | `emblem-outpost-conflict-symbolic` | Warning triangle |
| `cached` / `ignored` / `outside_mount` | *(none)* | *(none)* | No badge |

Canonical Rust mappings: `outpost_drive_tray::emblem_name_for_state` (matching `outpost_drive_ipc::PathSyncState::emblem_name`) and `outpost_drive_tray::symbolic_emblem_name_for_state`.

## Symbolic tray icons (`hicolor/scalable/status/`)

All symbolic tray icons use pure filled paths (`fill="currentColor"`, zero strokes) so GNOME Shell, GTK3/AppIndicator, and KDE Plasma recolor them reliably in Light and Dark panels.

| State | Icon name |
| --- | --- |
| Idle / up to date | `outpost-drive-symbolic` |
| Syncing / pending changes | `outpost-drive-syncing-symbolic` |
| Warning / conflicts / locked / update needed / error | `outpost-drive-warning-symbolic` |
| Paused / signed out | `outpost-drive-paused-symbolic` |

## Application launcher icon (`hicolor/scalable/apps/`)

- `outpost-drive` (`outpost-drive.svg`) — referenced by `Icon=outpost-drive` in `outpost-drive.desktop`.
