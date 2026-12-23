# Outpost Drive plugin for Strata

This Luau annotation plugin (`api_version = 2`, `kinds = ["annotations"]`) adds live Outpost Drive sync status to [Strata](https://github.com/lgse/strata) without spawning subprocesses:

- **Per-item sync badges** for **Online only**, **Downloading**, **Uploading**, **Available offline**, **Pending sync**, and **Sync conflict** (synced cached files stay clean without clutter badges).
- **Dimmed rows** for **Online only** items so you can tell at a glance what is not stored locally.
- **Sortable Sync Status column** in List view, shown automatically inside Outpost Drive folders and hidden everywhere else.
- **Header bar status pills** when syncing, paused, offline, locked, or when **Sync Conflicts** need attention.

The plugin reads the hidden, read-only `.outpost-drive-status.json` file exposed by `outpost-drive-fuse` directly inside each mounted folder using `strata.fs.read_text`. Outside Outpost Drive mounts it stays completely inactive.

## Install

Copy the plugin directory into Strata's user plugins folder (use a regular copy rather than symlinks, because Strata ignores symlinked `locales/` files):

```bash
# From a native package install (/usr/share/outpost-drive/strata/plugin)
mkdir -p ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive
cp -a /usr/share/outpost-drive/strata/plugin/. ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/
```

Or from a source checkout:

```bash
mkdir -p ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive
cp -a drive/linux/strata-plugin/. ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/
```

Then open **Settings → Plugins** in Strata and turn on **Outpost Drive**.
