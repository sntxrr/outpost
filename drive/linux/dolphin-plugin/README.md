# Outpost Drive KDE Dolphin Plugin (Qt6 / KF6)

Paired native KDE Plasma 6 / Dolphin C++ plugins backed by a single shared, strictly non-blocking `QLocalSocket` helper library (`liboutpost_drive_dolphin_ipc.so`) speaking `outpost-drive-ipc` v1 NDJSON over `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock` (or `$OUTPOST_DRIVE_SOCKET`).

## Installed Artifacts

- `kf6/overlayicon/outpostdriveoverlayplugin.so` — `KOverlayIconPlugin` serving canonical circle-family `hicolor` emblems (`emblem-outpost-online-only`, `emblem-outpost-downloading`, `emblem-outpost-uploading`, `emblem-outpost-available-offline`, `emblem-outpost-conflict`; `cached` renders no badge) and emitting `overlaysChanged()` on live IPC push events.
- `kf6/kfileitemaction/outpostdrivefileitemaction.so` — `KAbstractFileItemActionPlugin` rendering state-aware multi-select context menu actions (*Make Available Offline*, *Free Up Space*, *Copy Share Link* on single items, and *Resolve Conflict…* launching `outpost-drive open-ui --tab conflicts` directly via `QProcess::startDetached`).
- `<libdir>/outpost-drive/liboutpost_drive_dolphin_ipc.so*` — shared private helper library linked by both plugins so one Dolphin process keeps a single persistent IPC socket, mount-root cache, and path-status cache.

## Build & Test

```bash
# Inside the Linux test container:
drive/ci/linux-test-env.sh --no-fuse -- drive/ci/09-dolphin.sh
```

Or directly on a KDE Plasma 6 / KF6 development host:

```bash
cmake -S drive/linux/dolphin-plugin -B build -G Ninja -DBUILD_TESTING=ON
cmake --build build
QT_QPA_PLATFORM=offscreen ctest --test-dir build --output-on-failure
```
