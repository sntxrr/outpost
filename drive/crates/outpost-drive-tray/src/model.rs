//! Pure, D-Bus-independent tray presentation and `dbusmenu` model (Ticket #1298 / ADR-0039).

use std::path::{Path, PathBuf};

use outpost_drive_core::updates::{CompatibilityState, NoticeSeverity, UpdateStatusKind};
use outpost_drive_ipc::{DaemonStatus, UiTab};

use crate::emblems::{
    EMBLEM_CONFLICT, TRAY_ICON_IDLE, TRAY_ICON_PAUSED, TRAY_ICON_SYNCING, TRAY_ICON_WARNING,
};

/// Canonical application title displayed in the tray tooltip and SNI metadata.
pub const TRAY_TITLE: &str = "Outpost Drive";

/// Snapshot of daemon state projected onto the SNI tray icon, tooltip, and `dbusmenu`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TraySnapshot {
    pub signed_in: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    /// Daemon sync state string (`"idle" | "syncing" | "paused" | "offline" | "locked" | "signed_out" | "error"`).
    pub sync_state: String,
    pub online: bool,
    pub paused: bool,
    pub mounted: bool,
    pub mountpoint: PathBuf,
    pub pending_changes_count: usize,
    pub active_transfers: usize,
    pub conflicts_count: usize,
    pub last_error: Option<String>,
    /// Optional update / protocol compatibility notice severity.
    pub update_severity: Option<NoticeSeverity>,
    /// Optional update / protocol compatibility headline (e.g. `"Update Outpost Drive"`).
    pub update_headline: Option<String>,
    /// `true` when the Instance requires or warns about a client/server update.
    pub needs_update: bool,
}

impl Default for TraySnapshot {
    fn default() -> Self {
        Self {
            signed_in: false,
            locked: false,
            lock_reason: None,
            sync_state: "signed_out".to_string(),
            online: false,
            paused: false,
            mounted: false,
            mountpoint: PathBuf::from("~/Outpost Drive"),
            pending_changes_count: 0,
            active_transfers: 0,
            conflicts_count: 0,
            last_error: None,
            update_severity: None,
            update_headline: None,
            needs_update: false,
        }
    }
}

impl From<&DaemonStatus> for TraySnapshot {
    fn from(status: &DaemonStatus) -> Self {
        let (update_severity, update_headline, needs_update) =
            if let Some(ref updates) = status.updates {
                let compat_needs_update = matches!(
                    updates.compatibility.state,
                    CompatibilityState::ClientTooOld
                        | CompatibilityState::ServerTooOld
                        | CompatibilityState::UpdateRecommended
                );
                let has_banner = updates.severity != NoticeSeverity::None
                    || updates.update.state == UpdateStatusKind::UpdateAvailable;
                (
                    has_banner.then_some(updates.severity),
                    updates.banner_headline.clone(),
                    compat_needs_update,
                )
            } else {
                (None, None, false)
            };

        Self {
            signed_in: status.account.signed_in,
            locked: status.account.locked,
            lock_reason: status.account.lock_reason.clone(),
            sync_state: status.sync.state.clone(),
            online: status.sync.online,
            paused: status.sync.paused,
            mounted: status.mounted,
            mountpoint: PathBuf::from(&status.mountpoint),
            pending_changes_count: status.sync.pending_changes_count,
            active_transfers: status.sync.active_transfers,
            conflicts_count: status.sync.conflicts_count,
            last_error: status.sync.last_error.clone(),
            update_severity,
            update_headline,
            needs_update,
        }
    }
}

/// High-level SNI status mapping to `ksni::Status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayStatusLevel {
    Active,
    NeedsAttention,
}

/// Visual disposition for a `dbusmenu` action entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuDisposition {
    Normal,
    Alert,
}

/// User-initiated command emitted by tray left-click `Activate` or `dbusmenu` clicks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrayCommand {
    /// Invoke `outpost-drive open-ui [--tab <tab>]` (focuses Omarchy or spawns Offline Manager).
    OpenUi { tab: UiTab },
    /// Pause (`true`) or resume (`false`) background synchronization.
    TogglePause { pause: bool },
    /// Open the active Outpost Drive mount folder (e.g. `~/Outpost Drive`) via `xdg-open`.
    OpenMountFolder { mountpoint: PathBuf },
    /// Cleanly unmount and shut down the resident daemon.
    Quit,
}

/// Platform-neutral menu item model converted 1:1 into `ksni::MenuItem`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrayMenuSpecItem {
    Action {
        /// Plain display label (before `dbusmenu` underscore escaping).
        label: String,
        enabled: bool,
        icon_name: Option<&'static str>,
        disposition: MenuDisposition,
        command: Option<TrayCommand>,
    },
    Separator,
}

/// Complete tray visual & menu projection derived from a [`TraySnapshot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayPresentation {
    pub icon_name: &'static str,
    pub status_level: TrayStatusLevel,
    pub tooltip_title: String,
    pub tooltip_description: String,
    pub status_summary: String,
    pub menu: Vec<TrayMenuSpecItem>,
}

impl TrayPresentation {
    /// Builds the complete tray icon, status level, tooltip, and `dbusmenu` structure
    /// from the current [`TraySnapshot`] and optional `$HOME` path (for `~` shortening).
    pub fn from_snapshot(snapshot: &TraySnapshot, home_dir: Option<&Path>) -> Self {
        let blocking_update = snapshot.needs_update
            && matches!(snapshot.update_severity, Some(NoticeSeverity::Blocking));
        let warning_update = snapshot.needs_update
            && matches!(
                snapshot.update_severity,
                Some(NoticeSeverity::Warning) | None
            );
        let info_update = !snapshot.needs_update && snapshot.update_headline.is_some();

        let has_attention_issue = blocking_update
            || warning_update
            || snapshot.locked
            || snapshot.conflicts_count > 0
            || snapshot.sync_state == "error";

        let is_syncing = snapshot.signed_in
            && !snapshot.locked
            && !snapshot.paused
            && (snapshot.sync_state == "syncing"
                || snapshot.sync_state == "verifying_revocation"
                || snapshot.active_transfers > 0
                || (snapshot.online && snapshot.pending_changes_count > 0));

        let icon_name = if has_attention_issue {
            TRAY_ICON_WARNING
        } else if snapshot.paused || !snapshot.signed_in {
            TRAY_ICON_PAUSED
        } else if is_syncing {
            TRAY_ICON_SYNCING
        } else {
            TRAY_ICON_IDLE
        };

        let status_level = if has_attention_issue {
            TrayStatusLevel::NeedsAttention
        } else {
            TrayStatusLevel::Active
        };

        let status_summary = build_status_summary(snapshot, blocking_update);
        let tooltip_description =
            build_tooltip_description(snapshot, &status_summary, blocking_update);

        let mut menu = Vec::with_capacity(9);

        // 1. Primary status summary line (always visible, disabled informational header).
        menu.push(TrayMenuSpecItem::Action {
            label: status_summary.clone(),
            enabled: false,
            icon_name: None,
            disposition: if has_attention_issue {
                MenuDisposition::Alert
            } else {
                MenuDisposition::Normal
            },
            command: None,
        });

        // Optional clickable banner when an update notice is active.
        if blocking_update || warning_update || info_update {
            let banner_label = if blocking_update || warning_update {
                match snapshot.update_headline.as_deref() {
                    Some(h) if !h.trim().is_empty() => format!("Needs update: {}", h.trim()),
                    _ => "Needs update".to_string(),
                }
            } else {
                match snapshot.update_headline.as_deref() {
                    Some(h) if !h.trim().is_empty() => h.trim().to_string(),
                    _ => "Update available".to_string(),
                }
            };
            menu.push(TrayMenuSpecItem::Action {
                label: banner_label,
                enabled: true,
                icon_name: (blocking_update || warning_update).then_some(EMBLEM_CONFLICT),
                disposition: if blocking_update || warning_update {
                    MenuDisposition::Alert
                } else {
                    MenuDisposition::Normal
                },
                command: Some(TrayCommand::OpenUi { tab: UiTab::Status }),
            });
        }

        menu.push(TrayMenuSpecItem::Separator);

        // 2. Conflicts count item (shown & highlighted when conflicts > 0).
        if snapshot.conflicts_count > 0 {
            let conflict_label = if snapshot.conflicts_count == 1 {
                "1 Conflict — Resolve".to_string()
            } else {
                format!("{} Conflicts — Resolve", snapshot.conflicts_count)
            };
            menu.push(TrayMenuSpecItem::Action {
                label: conflict_label,
                enabled: true,
                icon_name: Some(EMBLEM_CONFLICT),
                disposition: MenuDisposition::Alert,
                command: Some(TrayCommand::OpenUi {
                    tab: UiTab::Conflicts,
                }),
            });
        }

        // 3. Pause Sync / Resume Sync toggle.
        let (pause_label, next_pause) = if snapshot.paused {
            ("Resume Sync", false)
        } else {
            ("Pause Sync", true)
        };
        menu.push(TrayMenuSpecItem::Action {
            label: pause_label.to_string(),
            enabled: snapshot.signed_in && !snapshot.locked,
            icon_name: None,
            disposition: MenuDisposition::Normal,
            command: Some(TrayCommand::TogglePause { pause: next_pause }),
        });

        menu.push(TrayMenuSpecItem::Separator);

        // 4. Open Offline Manager (`outpost-drive open-ui`).
        menu.push(TrayMenuSpecItem::Action {
            label: "Open Offline Manager".to_string(),
            enabled: true,
            icon_name: None,
            disposition: MenuDisposition::Normal,
            command: Some(TrayCommand::OpenUi { tab: UiTab::Status }),
        });

        // 5. Open active mount folder (e.g. `Open ~/Outpost Drive`).
        menu.push(TrayMenuSpecItem::Action {
            label: format_open_mount_label(&snapshot.mountpoint, home_dir),
            enabled: snapshot.mounted,
            icon_name: None,
            disposition: MenuDisposition::Normal,
            command: Some(TrayCommand::OpenMountFolder {
                mountpoint: snapshot.mountpoint.clone(),
            }),
        });

        menu.push(TrayMenuSpecItem::Separator);

        // 6. Quit (clean daemon shutdown).
        menu.push(TrayMenuSpecItem::Action {
            label: "Quit".to_string(),
            enabled: true,
            icon_name: None,
            disposition: MenuDisposition::Normal,
            command: Some(TrayCommand::Quit),
        });

        Self {
            icon_name,
            status_level,
            tooltip_title: TRAY_TITLE.to_string(),
            tooltip_description,
            status_summary,
            menu,
        }
    }
}

fn build_status_summary(snapshot: &TraySnapshot, blocking_update: bool) -> String {
    if blocking_update {
        return match snapshot.update_headline.as_deref() {
            Some(h) if !h.trim().is_empty() => format!("Needs update — {}", h.trim()),
            _ => "Needs update".to_string(),
        };
    }
    if snapshot.locked {
        return "Locked — sign in again to unlock".to_string();
    }
    if !snapshot.signed_in {
        return "Signed out".to_string();
    }
    if snapshot.conflicts_count > 0 {
        return if snapshot.conflicts_count == 1 {
            "1 sync conflict to resolve".to_string()
        } else {
            format!("{} sync conflicts to resolve", snapshot.conflicts_count)
        };
    }
    if snapshot.paused {
        return "Sync paused".to_string();
    }
    if snapshot.sync_state == "verifying_revocation" {
        return "Verifying session...".to_string();
    }
    if snapshot.sync_state == "error" {
        return "Sync error".to_string();
    }
    if !snapshot.online || snapshot.sync_state == "offline" {
        return if snapshot.pending_changes_count > 0 {
            format!(
                "Offline — {} Pending Changes",
                snapshot.pending_changes_count
            )
        } else {
            "Offline".to_string()
        };
    }
    if snapshot.sync_state == "syncing"
        || snapshot.active_transfers > 0
        || snapshot.pending_changes_count > 0
    {
        return if snapshot.pending_changes_count > 0 {
            format!(
                "Syncing — {} Pending Changes",
                snapshot.pending_changes_count
            )
        } else {
            "Syncing...".to_string()
        };
    }
    "Up to date".to_string()
}

fn build_tooltip_description(
    snapshot: &TraySnapshot,
    status_summary: &str,
    blocking_update: bool,
) -> String {
    if snapshot.locked {
        if let Some(reason) = snapshot
            .lock_reason
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return format!("{status_summary} ({reason})");
        }
    }
    if snapshot.sync_state == "error" {
        if let Some(err) = snapshot
            .last_error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return format!("{status_summary}: {err}");
        }
    }
    if let Some(headline) = snapshot
        .update_headline
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !blocking_update)
    {
        return format!("{status_summary} ({headline})");
    }
    status_summary.to_string()
}

/// Formats the `"Open <mountpoint>"` menu item label, collapsing `home_dir` prefix to `~`.
pub fn format_open_mount_label(mountpoint: &Path, home_dir: Option<&Path>) -> String {
    if let Some(home) = home_dir {
        if let Ok(rel) = mountpoint.strip_prefix(home) {
            if rel.as_os_str().is_empty() {
                return "Open ~".to_string();
            }
            return format!("Open ~/{}", rel.display());
        }
    }
    format!("Open {}", mountpoint.display())
}

/// Escapes `_` as `__` so `com.canonical.dbusmenu` displays literal underscores
/// instead of stripping them as keyboard mnemonics.
pub fn escape_dbusmenu_label(label: &str) -> String {
    label.replace('_', "__")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use outpost_drive_core::updates::{
        CompatibilityStatus, UpdateAndCompatibilityStatus, UpdateStatus,
    };
    use outpost_drive_ipc::protocol::{AccountStatusSummary, SyncStatusSummary};
    use outpost_drive_ipc::TrayModeSnapshot;

    fn signed_in_idle_snapshot() -> TraySnapshot {
        TraySnapshot {
            signed_in: true,
            locked: false,
            lock_reason: None,
            sync_state: "idle".to_string(),
            online: true,
            paused: false,
            mounted: true,
            mountpoint: PathBuf::from("/home/alice/Outpost Drive"),
            pending_changes_count: 0,
            active_transfers: 0,
            conflicts_count: 0,
            last_error: None,
            update_severity: None,
            update_headline: None,
            needs_update: false,
        }
    }

    fn action_items(pres: &TrayPresentation) -> Vec<(&str, bool, Option<&TrayCommand>)> {
        pres.menu
            .iter()
            .filter_map(|item| match item {
                TrayMenuSpecItem::Action {
                    label,
                    enabled,
                    command,
                    ..
                } => Some((label.as_str(), *enabled, command.as_ref())),
                TrayMenuSpecItem::Separator => None,
            })
            .collect()
    }

    #[test]
    fn idle_signed_in_menu_has_complete_actions_and_hides_conflicts_when_zero() {
        let snap = signed_in_idle_snapshot();
        let pres = TrayPresentation::from_snapshot(&snap, Some(Path::new("/home/alice")));

        assert_eq!(pres.icon_name, TRAY_ICON_IDLE);
        assert_eq!(pres.status_level, TrayStatusLevel::Active);
        assert_eq!(pres.status_summary, "Up to date");

        let actions = action_items(&pres);
        assert_eq!(
            actions,
            vec![
                ("Up to date", false, None),
                (
                    "Pause Sync",
                    true,
                    Some(&TrayCommand::TogglePause { pause: true })
                ),
                (
                    "Open Offline Manager",
                    true,
                    Some(&TrayCommand::OpenUi { tab: UiTab::Status })
                ),
                (
                    "Open ~/Outpost Drive",
                    true,
                    Some(&TrayCommand::OpenMountFolder {
                        mountpoint: PathBuf::from("/home/alice/Outpost Drive")
                    })
                ),
                ("Quit", true, Some(&TrayCommand::Quit)),
            ]
        );
    }

    #[test]
    fn paused_state_switches_toggle_to_resume_and_uses_paused_icon() {
        let mut snap = signed_in_idle_snapshot();
        snap.paused = true;
        snap.sync_state = "paused".to_string();

        let pres = TrayPresentation::from_snapshot(&snap, Some(Path::new("/home/alice")));
        assert_eq!(pres.icon_name, TRAY_ICON_PAUSED);
        assert_eq!(pres.status_summary, "Sync paused");

        let actions = action_items(&pres);
        assert!(actions.contains(&(
            "Resume Sync",
            true,
            Some(&TrayCommand::TogglePause { pause: false })
        )));
    }

    #[test]
    fn conflicts_show_highlighted_menu_item_opening_conflicts_tab() {
        let mut snap = signed_in_idle_snapshot();
        snap.conflicts_count = 3;

        let pres = TrayPresentation::from_snapshot(&snap, Some(Path::new("/home/alice")));
        assert_eq!(pres.icon_name, TRAY_ICON_WARNING);
        assert_eq!(pres.status_level, TrayStatusLevel::NeedsAttention);
        assert_eq!(pres.status_summary, "3 sync conflicts to resolve");

        let conflict_item = pres.menu.iter().find_map(|item| match item {
            TrayMenuSpecItem::Action {
                label,
                enabled,
                icon_name,
                disposition,
                command,
            } if label.contains("Conflicts") => Some((
                label.as_str(),
                *enabled,
                *icon_name,
                *disposition,
                command.clone(),
            )),
            _ => None,
        });
        assert_eq!(
            conflict_item,
            Some((
                "3 Conflicts — Resolve",
                true,
                Some(EMBLEM_CONFLICT),
                MenuDisposition::Alert,
                Some(TrayCommand::OpenUi {
                    tab: UiTab::Conflicts
                }),
            ))
        );
    }

    #[test]
    fn locked_and_needs_update_states_surface_attention_banners_and_disable_pause_when_locked() {
        let mut locked = signed_in_idle_snapshot();
        locked.signed_in = false;
        locked.locked = true;
        locked.mounted = false;
        locked.sync_state = "locked".to_string();

        let pres_locked = TrayPresentation::from_snapshot(&locked, Some(Path::new("/home/alice")));
        assert_eq!(pres_locked.icon_name, TRAY_ICON_WARNING);
        assert_eq!(pres_locked.status_level, TrayStatusLevel::NeedsAttention);
        assert!(pres_locked.status_summary.starts_with("Locked"));
        let actions_locked = action_items(&pres_locked);
        assert!(actions_locked.contains(&(
            "Pause Sync",
            false,
            Some(&TrayCommand::TogglePause { pause: true })
        )));
        assert!(actions_locked.contains(&(
            "Open ~/Outpost Drive",
            false,
            Some(&TrayCommand::OpenMountFolder {
                mountpoint: PathBuf::from("/home/alice/Outpost Drive")
            })
        )));

        // Blocking protocol-too-old update status from DaemonStatus
        let compat = CompatibilityStatus::from_protocol_too_old(1, 2, None);
        let update_status = UpdateStatus {
            state: UpdateStatusKind::UpToDate,
            current_version: "0.1.0".to_string(),
            latest_version: None,
            release_tag: None,
            release_url: None,
            published_at: None,
            last_checked_at_unix: None,
            next_check_after_unix: None,
            check_enabled_locally: true,
            allowed_by_instance: Some(true),
            notice_headline: None,
            notice_detail: None,
            last_error: None,
        };
        let combined = UpdateAndCompatibilityStatus::from_parts(compat, update_status);
        let daemon_status = DaemonStatus {
            daemon_pid: 100,
            version: "0.1.0".to_string(),
            mountpoint: "/home/alice/Outpost Drive".to_string(),
            mounted: true,
            account: AccountStatusSummary {
                signed_in: true,
                instance_url: Some("https://cloud.example.com".to_string()),
                user_id: Some("u1".to_string()),
                locked: false,
                lock_reason: None,
            },
            sync: SyncStatusSummary {
                state: "idle".to_string(),
                online: true,
                paused: false,
                cursor_seq: 1,
                pending_changes_count: 0,
                active_transfers: 0,
                conflicts_count: 0,
                state_token: 1,
                last_error: None,
            },
            tray_mode: TrayModeSnapshot::default(),
            cache: None,
            updates: Some(combined),
        };

        let snap_update = TraySnapshot::from(&daemon_status);
        assert!(snap_update.needs_update);
        let pres_update =
            TrayPresentation::from_snapshot(&snap_update, Some(Path::new("/home/alice")));
        assert_eq!(pres_update.icon_name, TRAY_ICON_WARNING);
        assert_eq!(pres_update.status_level, TrayStatusLevel::NeedsAttention);
        assert!(pres_update.status_summary.contains("Needs update"));
    }

    #[test]
    fn syncing_state_uses_syncing_icon_and_canonical_pending_changes_vocabulary() {
        let mut snap = signed_in_idle_snapshot();
        snap.sync_state = "syncing".to_string();
        snap.pending_changes_count = 4;

        let pres = TrayPresentation::from_snapshot(&snap, Some(Path::new("/home/alice")));
        assert_eq!(pres.icon_name, TRAY_ICON_SYNCING);
        assert_eq!(pres.status_summary, "Syncing — 4 Pending Changes");
    }

    #[test]
    fn dbusmenu_label_escapes_underscores_literally() {
        assert_eq!(
            escape_dbusmenu_label("Open /mnt/user_drive/Outpost_Drive"),
            "Open /mnt/user__drive/Outpost__Drive"
        );
    }

    #[test]
    fn informational_update_notice_and_verifying_revocation_and_error_tooltips() {
        let mut info_snap = signed_in_idle_snapshot();
        info_snap.update_severity = Some(NoticeSeverity::Info);
        info_snap.update_headline = Some("Update Outpost Drive".to_string());
        info_snap.needs_update = false;
        let pres_info = TrayPresentation::from_snapshot(&info_snap, Some(Path::new("/home/alice")));
        assert_eq!(pres_info.icon_name, TRAY_ICON_IDLE);
        assert_eq!(pres_info.status_level, TrayStatusLevel::Active);
        assert!(action_items(&pres_info).contains(&(
            "Update Outpost Drive",
            true,
            Some(&TrayCommand::OpenUi { tab: UiTab::Status })
        )));

        let mut verifying = signed_in_idle_snapshot();
        verifying.sync_state = "verifying_revocation".to_string();
        let pres_verify =
            TrayPresentation::from_snapshot(&verifying, Some(Path::new("/home/alice")));
        assert_eq!(pres_verify.status_summary, "Verifying session...");
        assert_eq!(pres_verify.icon_name, TRAY_ICON_SYNCING);

        let mut errored = signed_in_idle_snapshot();
        errored.sync_state = "error".to_string();
        errored.last_error = Some("disk full".to_string());
        let pres_err = TrayPresentation::from_snapshot(&errored, Some(Path::new("/home/alice")));
        assert_eq!(pres_err.tooltip_description, "Sync error: disk full");
    }
}
