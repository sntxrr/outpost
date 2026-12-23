//! Shared Outpost Drive `hicolor` emblem registry and daemon-owned pure-Rust
//! `ksni` StatusNotifierItem + `dbusmenu` tray host (Ticket #1298 / ADR-0039).

pub mod emblems;
pub mod host;
pub mod model;
pub mod open_folder;

pub use emblems::{
    emblem_name_for_state, symbolic_emblem_name_for_state, ItemSyncState, ALL_EMBLEM_NAMES,
    ALL_SYMBOLIC_EMBLEM_NAMES, ALL_TRAY_ICON_NAMES, APP_ICON_NAME, EMBLEM_AVAILABLE_OFFLINE,
    EMBLEM_AVAILABLE_OFFLINE_SYMBOLIC, EMBLEM_CONFLICT, EMBLEM_CONFLICT_SYMBOLIC,
    EMBLEM_DOWNLOADING, EMBLEM_DOWNLOADING_SYMBOLIC, EMBLEM_ONLINE_ONLY,
    EMBLEM_ONLINE_ONLY_SYMBOLIC, EMBLEM_UPLOADING, EMBLEM_UPLOADING_SYMBOLIC, TRAY_ICON_IDLE,
    TRAY_ICON_PAUSED, TRAY_ICON_SYNCING, TRAY_ICON_WARNING,
};
pub use host::{
    spawn_tray_host, TrayHostConfig, TrayHostHandle, TrayHostStatus, DEFAULT_TRAY_ID,
    ENV_ICON_THEME_PATH,
};
pub use model::{
    escape_dbusmenu_label, format_open_mount_label, MenuDisposition, TrayCommand, TrayMenuSpecItem,
    TrayPresentation, TraySnapshot, TrayStatusLevel, TRAY_TITLE,
};
pub use open_folder::{FolderOpener, XdgFolderOpener, DEFAULT_XDG_OPEN_BIN};
