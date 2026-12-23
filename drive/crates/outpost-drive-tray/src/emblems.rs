//! Canonical `hicolor` emblem and symbolic tray icon names shared across
//! Dolphin (#1302), Nautilus/Nemo/Caja (#1301), and the daemon tray host (#1298).

pub use outpost_drive_ipc::PathSyncState as ItemSyncState;

/// Subtle cloud outline (`online_only`).
pub const EMBLEM_ONLINE_ONLY: &str = "emblem-outpost-online-only";
/// Circle with down arrow (`downloading`).
pub const EMBLEM_DOWNLOADING: &str = "emblem-outpost-downloading";
/// Circle with up arrow (`uploading` / `Pending Changes`).
pub const EMBLEM_UPLOADING: &str = "emblem-outpost-uploading";
/// Circle with check (`available_offline`).
pub const EMBLEM_AVAILABLE_OFFLINE: &str = "emblem-outpost-available-offline";
/// Warning triangle (`conflict` / `error`).
pub const EMBLEM_CONFLICT: &str = "emblem-outpost-conflict";

/// GTK symbolic variant for `online_only` (recolored by GTK Light/Dark themes).
pub const EMBLEM_ONLINE_ONLY_SYMBOLIC: &str = "emblem-outpost-online-only-symbolic";
/// GTK symbolic variant for `downloading`.
pub const EMBLEM_DOWNLOADING_SYMBOLIC: &str = "emblem-outpost-downloading-symbolic";
/// GTK symbolic variant for `uploading` / `Pending Changes`.
pub const EMBLEM_UPLOADING_SYMBOLIC: &str = "emblem-outpost-uploading-symbolic";
/// GTK symbolic variant for `available_offline`.
pub const EMBLEM_AVAILABLE_OFFLINE_SYMBOLIC: &str = "emblem-outpost-available-offline-symbolic";
/// GTK symbolic variant for `conflict` / `error`.
pub const EMBLEM_CONFLICT_SYMBOLIC: &str = "emblem-outpost-conflict-symbolic";

/// Exhaustive ordered list of all 5 canonical Outpost Drive `hicolor/scalable/emblems/` icon names.
pub const ALL_EMBLEM_NAMES: [&str; 5] = [
    EMBLEM_ONLINE_ONLY,
    EMBLEM_DOWNLOADING,
    EMBLEM_UPLOADING,
    EMBLEM_AVAILABLE_OFFLINE,
    EMBLEM_CONFLICT,
];

/// Exhaustive ordered list of all 5 GTK `-symbolic` emblem names under `hicolor/scalable/emblems/`.
pub const ALL_SYMBOLIC_EMBLEM_NAMES: [&str; 5] = [
    EMBLEM_ONLINE_ONLY_SYMBOLIC,
    EMBLEM_DOWNLOADING_SYMBOLIC,
    EMBLEM_UPLOADING_SYMBOLIC,
    EMBLEM_AVAILABLE_OFFLINE_SYMBOLIC,
    EMBLEM_CONFLICT_SYMBOLIC,
];

/// Symbolic tray icon for idle / up-to-date state.
pub const TRAY_ICON_IDLE: &str = "outpost-drive-symbolic";
/// Symbolic tray icon for active syncing or queued Pending Changes.
pub const TRAY_ICON_SYNCING: &str = "outpost-drive-syncing-symbolic";
/// Symbolic tray icon for conflicts, errors, locked account, or required update.
pub const TRAY_ICON_WARNING: &str = "outpost-drive-warning-symbolic";
/// Symbolic tray icon for paused sync or signed-out state.
pub const TRAY_ICON_PAUSED: &str = "outpost-drive-paused-symbolic";

/// Exhaustive ordered list of all 4 symbolic tray icon names under `hicolor/scalable/status/`.
pub const ALL_TRAY_ICON_NAMES: [&str; 4] = [
    TRAY_ICON_IDLE,
    TRAY_ICON_SYNCING,
    TRAY_ICON_WARNING,
    TRAY_ICON_PAUSED,
];

/// Full-color application icon name under `hicolor/scalable/apps/` (referenced by `.desktop`).
pub const APP_ICON_NAME: &str = "outpost-drive";

/// Maps a canonical [`ItemSyncState`] to its `hicolor` emblem icon name.
///
/// `Cached` (auto-cached, synced), `Ignored`, and `OutsideMount` intentionally map
/// to `None` (no file-manager badge).
pub const fn emblem_name_for_state(state: ItemSyncState) -> Option<&'static str> {
    match state {
        ItemSyncState::OnlineOnly => Some(EMBLEM_ONLINE_ONLY),
        ItemSyncState::Downloading => Some(EMBLEM_DOWNLOADING),
        ItemSyncState::Uploading | ItemSyncState::PendingChanges => Some(EMBLEM_UPLOADING),
        ItemSyncState::AvailableOffline => Some(EMBLEM_AVAILABLE_OFFLINE),
        ItemSyncState::Conflict | ItemSyncState::Error => Some(EMBLEM_CONFLICT),
        ItemSyncState::Cached | ItemSyncState::Ignored | ItemSyncState::OutsideMount => None,
    }
}

/// Maps a canonical [`ItemSyncState`] to its GTK `-symbolic` `hicolor` emblem icon name
/// (consumed by Nautilus, Nemo, and Caja #1301 so GTK recolors emblems for Light/Dark themes).
pub const fn symbolic_emblem_name_for_state(state: ItemSyncState) -> Option<&'static str> {
    match state {
        ItemSyncState::OnlineOnly => Some(EMBLEM_ONLINE_ONLY_SYMBOLIC),
        ItemSyncState::Downloading => Some(EMBLEM_DOWNLOADING_SYMBOLIC),
        ItemSyncState::Uploading | ItemSyncState::PendingChanges => Some(EMBLEM_UPLOADING_SYMBOLIC),
        ItemSyncState::AvailableOffline => Some(EMBLEM_AVAILABLE_OFFLINE_SYMBOLIC),
        ItemSyncState::Conflict | ItemSyncState::Error => Some(EMBLEM_CONFLICT_SYMBOLIC),
        ItemSyncState::Cached | ItemSyncState::Ignored | ItemSyncState::OutsideMount => None,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn emblem_mapping_covers_all_states_and_matches_ipc_contract() {
        let cases = [
            (
                ItemSyncState::OnlineOnly,
                Some("emblem-outpost-online-only"),
            ),
            (
                ItemSyncState::Downloading,
                Some("emblem-outpost-downloading"),
            ),
            (ItemSyncState::Uploading, Some("emblem-outpost-uploading")),
            (
                ItemSyncState::PendingChanges,
                Some("emblem-outpost-uploading"),
            ),
            (
                ItemSyncState::AvailableOffline,
                Some("emblem-outpost-available-offline"),
            ),
            (ItemSyncState::Conflict, Some("emblem-outpost-conflict")),
            (ItemSyncState::Error, Some("emblem-outpost-conflict")),
            (ItemSyncState::Cached, None),
            (ItemSyncState::Ignored, None),
            (ItemSyncState::OutsideMount, None),
        ];

        for (state, expected) in cases {
            assert_eq!(emblem_name_for_state(state), expected, "state={state:?}");
            assert_eq!(
                state.emblem_name(),
                expected,
                "IPC PathSyncState::emblem_name drifted for {state:?}"
            );
            if let Some(name) = expected {
                assert!(
                    ALL_EMBLEM_NAMES.contains(&name),
                    "{name} missing from ALL_EMBLEM_NAMES"
                );
                let sym = symbolic_emblem_name_for_state(state).unwrap();
                assert_eq!(sym, format!("{name}-symbolic"));
                assert!(
                    ALL_SYMBOLIC_EMBLEM_NAMES.contains(&sym),
                    "{sym} missing from ALL_SYMBOLIC_EMBLEM_NAMES"
                );
            } else {
                assert_eq!(symbolic_emblem_name_for_state(state), None);
            }
        }
    }
}
