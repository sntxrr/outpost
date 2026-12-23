# Outpost Drive Linux File-Manager Extension (Nautilus / Nemo / Caja)

Shared, non-blocking Python `InfoProvider` + `MenuProvider` extension for:

- **GNOME Nautilus** (`nautilus-python`, both API 4.0 and Nautilus 49+ API 4.1)
- **Cinnamon Nemo** (`nemo-python`, Nemo 3.0)
- **MATE Caja** (`python-caja`, Caja 2.0)

## Files & Split Packaging Layout (#1304)

Each split package installs the shared `outpost_drive_fm.py` helper alongside its namespace shim inside its own file-manager extension directory so users can install multiple file-manager packages simultaneously without package file conflicts (while keeping `outpost-drive` core free of Python/PyGObject files):

| Package | Installed files |
| --- | --- |
| `outpost-drive-nautilus` | `/usr/share/nautilus-python/extensions/outpost_drive_nautilus.py` + `outpost_drive_fm.py` |
| `outpost-drive-nemo` | `/usr/share/nemo-python/extensions/outpost_drive_nemo.py` + `outpost_drive_fm.py` |
| `outpost-drive-caja` | `/usr/share/caja-python/extensions/outpost_drive_caja.py` + `outpost_drive_fm.py` |

## Compatibility Guarantees

- **No hardcoded `Nautilus` `4.0` pin:** `outpost_drive_nautilus.py` imports the `Nautilus` namespace already pre-loaded by `nautilus-python`, so both Nautilus 4.0 and Nautilus 49's API 4.1 load cleanly.
- **3-way menu signatures:** `get_file_items(*args)` and `get_background_items(*args)` accept both 1-argument `(files,)` / `(folder,)` (Nautilus 4.0/4.1) and 2-argument `(window, files)` / `(window, folder)` (Nautilus 3 / Nemo 3.0 / Caja 2.0).
- **Non-blocking GLib IPC:** Connects asynchronously over `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock` via `GLib.io_add_watch` with exponential reconnect backoff, bounded 1 MiB NDJSON framing, weakref + `file.is_gone()` cache pruning, and live push invalidation via `file.invalidate_extension_info()`.
- **Shared theme-aware emblems (#1298):** Maps states strictly to the canonical `hicolor` `-symbolic` emblem names (`cached`, `ignored`, and `outside_mount` display no badge).

## Running Tests

```bash
drive/ci/linux-test-env.sh --no-fuse -- drive/ci/08-nautilus.sh
```
