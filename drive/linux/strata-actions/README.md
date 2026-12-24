# Outpost Drive Custom Actions for Strata

These four [Strata Custom Actions](https://github.com/lgse/strata/blob/main/docs/custom-actions.md) add Outpost Drive actions under Strata's right-click **Actions** submenu:

- **Make Available Offline** (`outpost-make-available-offline`) — multi-select, runs `outpost-drive offline`
- **Free Up Space** (`outpost-free-up-space`) — multi-select, runs `outpost-drive free-up-space`
- **Copy Share Link** (`outpost-copy-share-link`) — single item, runs `outpost-drive share create --copy`
- **Resolve Conflict…** (`outpost-resolve-conflicts`) — opens Outpost Drive's Sync Conflicts view (`outpost-drive open-ui --tab conflicts`)

Every script reads Strata's NUL-delimited `$STRATA_ACTION_PATHS` file and passes paths directly via `argv` (`-- "${paths[@]}"`) with zero shell interpolation.

## Install

Copy each action directory into `~/.config/strata/actions/` (use a regular copy rather than symlinks, because Strata refuses symlinked action directories, manifests, and entrypoints):

```bash
mkdir -p ~/.config/strata/actions
chmod 0700 ~/.config/strata/actions
for action in outpost-make-available-offline outpost-free-up-space outpost-copy-share-link outpost-resolve-conflicts; do
  rm -rf ~/.config/strata/actions/"$action"
  cp -a /usr/share/outpost-drive/strata/actions/"$action" ~/.config/strata/actions/"$action"
  chmod 0700 ~/.config/strata/actions/"$action"
  chmod 0600 ~/.config/strata/actions/"$action"/action.toml
  chmod 0700 ~/.config/strata/actions/"$action"/run.sh
done
```
