//! Persistent user configuration (`$XDG_CONFIG_HOME/outpost-drive/config.toml`)
//! and default path resolution for Outpost Drive (Ticket #1295 / ADR-0039).

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use outpost_drive_core::config::{AccountKey, InstanceUrl, UpdatesConfig};
use outpost_drive_core::content::AutoCacheCap;
use outpost_drive_ipc::{CacheCapSpec, TrayModeName};
use serde::{Deserialize, Serialize};

use crate::error::{CliError, Result};

/// Default canonical mount folder name inside `$HOME` (ADR-0039).
pub const DEFAULT_MOUNT_DIR_NAME: &str = "Outpost Drive";

/// Default folder inside `$HOME` for exported unsaved copies during sign-out (ADR-0039).
pub const DEFAULT_UNSAVED_BACKUP_DIR_NAME: &str = "Outpost Drive (Unsaved Backup)";

/// Default `systemd-creds` credential name for headless encrypted file keystore.
pub const DEFAULT_SYSTEMD_CREDENTIAL_NAME: &str = "outpost-drive-keystore-key";

/// Default encrypted file keystore filename inside `$XDG_DATA_HOME/outpost-drive/`.
pub const DEFAULT_KEYSTORE_FILENAME: &str = "credentials.enc";

/// `[tray]` section of `config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TrayConfigSection {
    #[serde(default)]
    pub mode: TrayModeName,
}

/// `[cache]` section of `config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CacheConfigSection {
    #[serde(default)]
    pub cap: AutoCacheCap,
}

impl CacheConfigSection {
    /// Converts the persisted [`AutoCacheCap`] to the IPC [`CacheCapSpec`].
    pub fn to_ipc_spec(&self) -> CacheCapSpec {
        auto_cache_cap_to_ipc(self.cap)
    }
}

/// Converts core [`AutoCacheCap`] into IPC [`CacheCapSpec`].
pub fn auto_cache_cap_to_ipc(cap: AutoCacheCap) -> CacheCapSpec {
    match cap {
        AutoCacheCap::Percent(percent) => CacheCapSpec::Percent { percent },
        AutoCacheCap::FixedBytes(bytes) => CacheCapSpec::FixedBytes { bytes },
    }
}

/// Converts IPC [`CacheCapSpec`] into core [`AutoCacheCap`].
pub fn ipc_cap_to_auto_cache(spec: CacheCapSpec) -> Result<AutoCacheCap> {
    match spec {
        CacheCapSpec::Percent { percent } if percent <= 100 => Ok(AutoCacheCap::Percent(percent)),
        CacheCapSpec::Percent { percent } => Err(CliError::InvalidArgument(format!(
            "cache limit percentage must be in 0..=100, got {percent}%"
        ))),
        CacheCapSpec::FixedBytes { bytes } => Ok(AutoCacheCap::FixedBytes(bytes)),
    }
}

/// Persisted Outpost Drive configuration loaded from `$XDG_CONFIG_HOME/outpost-drive/config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct DriveAppConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mountpoint: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ca_cert_path: Option<PathBuf>,
    #[serde(default)]
    pub allow_file_keystore: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keystore_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub systemd_credential_name: Option<String>,
    #[serde(default)]
    pub tray: TrayConfigSection,
    #[serde(default)]
    pub cache: CacheConfigSection,
    #[serde(default)]
    pub updates: UpdatesConfig,
}

impl DriveAppConfig {
    /// Loads configuration from `path`, returning [`Self::default`] if the file does not exist.
    pub fn load_or_default(path: &Path) -> Result<Self> {
        match fs::read_to_string(path) {
            Ok(raw) => toml::from_str(&raw)
                .map_err(|e| CliError::Config(format!("failed to parse {}: {e}", path.display()))),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(source) => Err(CliError::Io {
                path: Some(path.to_path_buf()),
                source,
            }),
        }
    }

    /// Saves configuration atomically to `path` (creating parent directories if needed).
    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|source| CliError::Io {
                path: Some(parent.to_path_buf()),
                source,
            })?;
        }
        let body = toml::to_string_pretty(self)
            .map_err(|e| CliError::Config(format!("failed to serialize config: {e}")))?;
        let tmp = path.with_extension("toml.tmp");
        fs::write(&tmp, body.as_bytes()).map_err(|source| CliError::Io {
            path: Some(tmp.clone()),
            source,
        })?;
        fs::rename(&tmp, path).map_err(|source| CliError::Io {
            path: Some(path.to_path_buf()),
            source,
        })?;
        Ok(())
    }

    /// Parses the configured `(instance_url, user_id)` pair if both are present.
    pub fn account_key(&self) -> Result<Option<AccountKey>> {
        match (self.instance_url.as_deref(), self.user_id.as_deref()) {
            (Some(url_raw), Some(uid)) => {
                let url = InstanceUrl::parse(url_raw)?;
                Ok(Some(AccountKey::new(url, uid)?))
            }
            (None, None) => Ok(None),
            _ => Err(CliError::Config(
                "config must set both instance_url and user_id together".to_string(),
            )),
        }
    }

    /// Resolves the effective mountpoint (`config.mountpoint` or `~/Outpost Drive`).
    pub fn resolved_mountpoint(&self) -> Result<PathBuf> {
        if let Some(ref mp) = self.mountpoint {
            return Ok(mp.clone());
        }
        default_mountpoint()
    }
}

/// Resolves `$XDG_CONFIG_HOME/outpost-drive/config.toml` (falling back to `$HOME/.config/...`).
pub fn default_config_path() -> Result<PathBuf> {
    let xdg = std::env::var_os("XDG_CONFIG_HOME");
    let home = std::env::var_os("HOME").map(PathBuf::from);
    resolve_config_path_from_env(xdg.as_deref(), home.as_deref())
}

/// Deterministic helper for testing XDG config resolution.
pub fn resolve_config_path_from_env(
    xdg_config_home: Option<&OsStr>,
    home: Option<&Path>,
) -> Result<PathBuf> {
    if let Some(raw) = xdg_config_home.filter(|v| !v.is_empty()) {
        let p = Path::new(raw);
        if p.is_absolute() {
            return Ok(p.join("outpost-drive").join("config.toml"));
        }
    }
    let home = home.filter(|p| p.is_absolute()).ok_or_else(|| {
        CliError::Config(
            "cannot resolve config path: neither absolute XDG_CONFIG_HOME nor absolute HOME is set"
                .to_string(),
        )
    })?;
    Ok(home
        .join(".config")
        .join("outpost-drive")
        .join("config.toml"))
}

/// Resolves the canonical default mountpoint `~/Outpost Drive` (ADR-0039).
pub fn default_mountpoint() -> Result<PathBuf> {
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| {
            CliError::Config(
                "cannot resolve default mountpoint ~/Outpost Drive: absolute HOME is not set"
                    .to_string(),
            )
        })?;
    Ok(home.join(DEFAULT_MOUNT_DIR_NAME))
}

/// Resolves the canonical unsaved-backup export directory
/// `~/Outpost Drive (Unsaved Backup)` (ADR-0039 / Ticket #1296).
pub fn default_unsaved_backup_dir() -> Result<PathBuf> {
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| {
            CliError::Config(
                "cannot resolve ~/Outpost Drive (Unsaved Backup): absolute HOME is not set"
                    .to_string(),
            )
        })?;
    Ok(home.join(DEFAULT_UNSAVED_BACKUP_DIR_NAME))
}

/// Resolves `~/.config/omarchy/shell.json` (honoring `XDG_CONFIG_HOME` when absolute).
pub fn default_omarchy_shell_json_path() -> Option<PathBuf> {
    if let Some(raw) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        let p = Path::new(&raw);
        if p.is_absolute() {
            return Some(p.join("omarchy").join("shell.json"));
        }
    }
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())?;
    Some(home.join(".config").join("omarchy").join("shell.json"))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn config_roundtrip_and_default_when_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("outpost-drive").join("config.toml");

        let empty = DriveAppConfig::load_or_default(&path).unwrap();
        assert_eq!(empty.tray.mode, TrayModeName::Auto);
        assert!(empty.updates.check_enabled);

        let cfg = DriveAppConfig {
            instance_url: Some("https://cloud.example.com".to_string()),
            user_id: Some("usr_1".to_string()),
            mountpoint: Some(tmp.path().join("Outpost Drive")),
            tray: TrayConfigSection {
                mode: TrayModeName::Never,
            },
            ..DriveAppConfig::default()
        };
        cfg.save(&path).unwrap();

        let reloaded = DriveAppConfig::load_or_default(&path).unwrap();
        assert_eq!(reloaded, cfg);
        assert_eq!(reloaded.account_key().unwrap().unwrap().user_id, "usr_1");
    }

    #[test]
    fn config_path_honors_absolute_xdg_and_falls_back_to_home() {
        let p1 = resolve_config_path_from_env(
            Some(OsStr::new("/etc/xdg-custom")),
            Some(Path::new("/home/alice")),
        )
        .unwrap();
        assert_eq!(
            p1,
            PathBuf::from("/etc/xdg-custom/outpost-drive/config.toml")
        );

        let p2 = resolve_config_path_from_env(
            Some(OsStr::new("relative/bad")),
            Some(Path::new("/home/alice")),
        )
        .unwrap();
        assert_eq!(
            p2,
            PathBuf::from("/home/alice/.config/outpost-drive/config.toml")
        );
    }
}
