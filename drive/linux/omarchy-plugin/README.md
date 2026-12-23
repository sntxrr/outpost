# Outpost Drive for Omarchy Shell

Native Omarchy 4.6+ `omarchy-shell` plugin (`com.tumbleweedlabs.outpost-drive`,
`kinds: ["service", "bar-widget"]`) delivering Outpost Drive status, Offline Manager,
Sync Conflict resolution, and Share Links directly inside Omarchy's `KeyboardPanel`.

## Requirements

- Omarchy 4.6+ (`omarchy-shell`)
- `outpost-drive` daemon and CLI installed from the Outpost Drive Linux packages
  (AUR, `.deb`, `.rpm`, or AppImage — see the Outpost Drive documentation).
- Optional: `folio` (for *Show in Folio*), `wl-copy` (for copying Share Links),
  and `zenity` or `kdialog` (for the native file/folder picker).

## Adding to Omarchy

Use Omarchy's plugin manager against the published plugin repository:

```
omarchy plugin add https://github.com/tumbleweedlabs/omarchy-outpost-drive-plugin.git --enable
```

When enabled alongside the running `outpost-drive` daemon, this plugin holds an active
plugin liveness lease over `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock`, automatically
suppressing the generic system tray icon in `tray.mode = "auto"` and restoring it
immediately if the plugin is disabled or unloaded.

## Removing

```
omarchy plugin remove com.tumbleweedlabs.outpost-drive
```

Removing or disabling the plugin does not touch your Outpost Drive mount, local
files, or configuration.

## Security & Privacy

This plugin contains pure QML, JavaScript, SVG, and JSON translation files only:
no bundled binaries, no privilege escalation, and no shell interpolation. All file
sync, authentication, credential storage, and remote API traffic remain inside the
`outpost-drive` daemon.

## License

Apache-2.0
