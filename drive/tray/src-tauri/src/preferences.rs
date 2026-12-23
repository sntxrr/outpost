//! Preferences storage (`config.toml`), `systemd --user` launch-at-login,
//! PEM CA certificate validation, safe OS opener, and browser OAuth / safe
//! sign-out helpers (Ticket #1300 / ADR-0039).

use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use outpost_drive_core::config::InstanceUrl;
use outpost_drive_core::tls::build_tls_client_config;
use outpost_drive_ipc::{AsyncIpcClient, DaemonStatus, IpcRequest};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::{Result, UiError};

/// Systemd user unit name installed by Outpost Drive.
pub const SYSTEMD_SERVICE_NAME: &str = "outpost-drive.service";

/// Default CLI binary used for browser OAuth login & safe logout flows.
pub const DEFAULT_CLI_BIN: &str = "outpost-drive";

/// Environment variable overriding the `outpost-drive` CLI binary path.
pub const ENV_CLI_BIN: &str = "OUTPOST_DRIVE_CLI_BIN";

/// Minimum fixed auto-cache byte cap (64 MiB).
pub const MIN_FIXED_CACHE_CAP_BYTES: u64 = 64 * 1024 * 1024;

/// Default auto-cache cap percentage (ADR-0039).
pub const DEFAULT_CACHE_CAP_PERCENT: u8 = 20;

/// User-facing auto-cache cap setting persisted under `[cache]` in `config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum AutoCacheCapPref {
    Percent { percent: u8 },
    Bytes { bytes: u64 },
}

impl Default for AutoCacheCapPref {
    fn default() -> Self {
        Self::Percent {
            percent: DEFAULT_CACHE_CAP_PERCENT,
        }
    }
}

impl AutoCacheCapPref {
    /// Validates bounds before writing to `config.toml`.
    pub fn validate(&self) -> Result<()> {
        match *self {
            Self::Percent { percent } => {
                if percent == 0 || percent > 100 {
                    return Err(UiError::InvalidConfig(format!(
                        "auto-cache percentage must be between 1 and 100, got {percent}"
                    )));
                }
                Ok(())
            }
            Self::Bytes { bytes } => {
                if bytes < MIN_FIXED_CACHE_CAP_BYTES {
                    return Err(UiError::InvalidConfig(format!(
                        "fixed auto-cache cap must be at least 64 MiB ({MIN_FIXED_CACHE_CAP_BYTES} bytes)"
                    )));
                }
                Ok(())
            }
        }
    }
}

/// Complete Preferences payload returned to the Offline Manager UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreferencesSnapshot {
    pub launch_at_login: bool,
    pub launch_at_login_available: bool,
    pub auto_cache_cap: AutoCacheCapPref,
    pub ca_cert_path: Option<String>,
    pub update_check_enabled: bool,
    pub instance_url: Option<String>,
    pub mountpoint: Option<String>,
}

/// Sign-out request mode matching CLI `outpost-drive logout` & ADR-0039.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignOutMode {
    Standard,
    ExportUnsaved,
    Discard,
}

/// Structured outcome of a sign-out request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SignOutOutcome {
    NeedsConfirmation {
        pending_changes_count: usize,
        conflicts_count: usize,
        default_export_dir: String,
    },
    SignedOut {
        message: String,
    },
}

/// Simple status message returned by sign-in / action helpers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionMessage {
    pub message: String,
}

/// Injectable seam for `systemctl --user` launch-at-login management.
pub trait SystemdController: Send + Sync {
    /// Returns `Some(true)` if enabled, `Some(false)` if disabled, or `None` if `systemctl` is unavailable.
    fn is_enabled(&self) -> Option<bool>;
    /// Enables or disables `outpost-drive.service`.
    fn set_enabled(&self, enabled: bool) -> Result<()>;
}

/// Real argv-only `systemctl --user` controller (never invokes a shell).
#[derive(Debug, Clone)]
pub struct OsSystemdController {
    systemctl_bin: PathBuf,
}

impl Default for OsSystemdController {
    fn default() -> Self {
        Self {
            systemctl_bin: PathBuf::from("systemctl"),
        }
    }
}

impl SystemdController for OsSystemdController {
    fn is_enabled(&self) -> Option<bool> {
        let output = Command::new(&self.systemctl_bin)
            .args(["--user", "is-enabled", SYSTEMD_SERVICE_NAME])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let state = stdout.trim();
        if state == "enabled" || state == "enabled-runtime" || state == "static" {
            Some(true)
        } else if state == "disabled" || state == "masked" || state == "indirect" {
            Some(false)
        } else if output.status.success() {
            Some(true)
        } else {
            // Non-systemd environment or unit not installed -> unavailable.
            None
        }
    }

    fn set_enabled(&self, enabled: bool) -> Result<()> {
        let verb = if enabled { "enable" } else { "disable" };
        let output = Command::new(&self.systemctl_bin)
            .args(["--user", verb, SYSTEMD_SERVICE_NAME])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| {
                UiError::CommandFailed(format!(
                    "failed to run systemctl --user {verb} {SYSTEMD_SERVICE_NAME}: {e}"
                ))
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(UiError::CommandFailed(format!(
                "systemctl --user {verb} {SYSTEMD_SERVICE_NAME} failed: {}",
                stderr.trim()
            )));
        }
        Ok(())
    }
}

/// Injectable seam for opening local files, folders, or validated URLs via the OS opener.
pub trait ProcessOpener: Send + Sync {
    fn open_target(&self, target: &str) -> Result<()>;
}

/// Real non-blocking argv-only OS opener (`xdg-open` on Linux, `open` on macOS).
#[derive(Debug, Clone)]
pub struct OsProcessOpener {
    bin: PathBuf,
}

impl Default for OsProcessOpener {
    fn default() -> Self {
        #[cfg(target_os = "macos")]
        let bin = PathBuf::from("open");
        #[cfg(not(target_os = "macos"))]
        let bin = PathBuf::from("xdg-open");
        Self { bin }
    }
}

impl ProcessOpener for OsProcessOpener {
    fn open_target(&self, target: &str) -> Result<()> {
        let mut child = Command::new(&self.bin)
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                UiError::CommandFailed(format!("failed to invoke {}: {e}", self.bin.display()))
            })?;
        // Reap asynchronously on a detached thread so the UI never blocks or leaves zombies.
        let _ = std::thread::Builder::new()
            .name("outpost-ui-open-reap".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
        Ok(())
    }
}

/// Injectable seam for invoking `outpost-drive login` / `outpost-drive logout`.
pub trait CliRunner: Send + Sync {
    /// Spawns browser OAuth/PKCE sign-in asynchronously (`outpost-drive login ...`).
    fn spawn_login(&self, args: &[String]) -> Result<()>;
    /// Runs `outpost-drive logout ...` and captures its exit status and output.
    fn run_logout(&self, args: &[String]) -> Result<String>;
}

/// Real argv-only CLI runner invoking `outpost-drive`.
#[derive(Debug, Clone)]
pub struct OsCliRunner {
    bin: PathBuf,
}

impl Default for OsCliRunner {
    fn default() -> Self {
        let bin = std::env::var_os(ENV_CLI_BIN)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_CLI_BIN));
        Self { bin }
    }
}

impl CliRunner for OsCliRunner {
    fn spawn_login(&self, args: &[String]) -> Result<()> {
        let mut child = Command::new(&self.bin)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                UiError::CommandFailed(format!("failed to launch {}: {e}", self.bin.display()))
            })?;
        let _ = std::thread::Builder::new()
            .name("outpost-ui-login-reap".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
        Ok(())
    }

    fn run_logout(&self, args: &[String]) -> Result<String> {
        let output = Command::new(&self.bin)
            .args(args)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| {
                UiError::CommandFailed(format!("failed to run {}: {e}", self.bin.display()))
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let detail = if !stderr.trim().is_empty() {
                stderr.trim().to_string()
            } else if !stdout.trim().is_empty() {
                stdout.trim().to_string()
            } else {
                format!("exit status {}", output.status)
            };
            return Err(UiError::CommandFailed(format!(
                "outpost-drive logout failed: {detail}"
            )));
        }
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok(if stdout.is_empty() {
            "Signed out of Outpost Drive.".to_string()
        } else {
            stdout
        })
    }
}

/// Resolves `$XDG_CONFIG_HOME/outpost-drive/config.toml` (falling back to `$HOME/.config/...`).
pub fn default_config_path() -> Result<PathBuf> {
    resolve_config_path_from_env(
        std::env::var_os("XDG_CONFIG_HOME").as_deref(),
        std::env::var_os("HOME").map(PathBuf::from).as_deref(),
    )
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
        UiError::InvalidConfig(
            "cannot resolve config path: neither absolute XDG_CONFIG_HOME nor HOME is set"
                .to_string(),
        )
    })?;
    Ok(home
        .join(".config")
        .join("outpost-drive")
        .join("config.toml"))
}

/// Resolves the canonical unsaved-backup export directory `~/Outpost Drive (Unsaved Backup)`.
pub fn default_unsaved_backup_dir() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map(|h| h.join("Outpost Drive (Unsaved Backup)"))
        .unwrap_or_else(|| PathBuf::from("Outpost Drive (Unsaved Backup)"))
}

fn load_config_table(path: &Path) -> Result<toml::Table> {
    match fs::read_to_string(path) {
        Ok(raw) => toml::from_str(&raw).map_err(|e| {
            UiError::InvalidConfig(format!("failed to parse {}: {e}", path.display()))
        }),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(toml::Table::new()),
        Err(err) => Err(UiError::Io(err)),
    }
}

fn save_config_table_atomic(path: &Path, table: &toml::Table) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let encoded = toml::to_string_pretty(table)
        .map_err(|e| UiError::InvalidConfig(format!("failed to serialize config: {e}")))?;

    let tmp_name = format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("config.toml"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);

    let mut opts = OpenOptions::new();
    opts.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path)?;
    file.write_all(encoded.as_bytes())?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp_path, path)?;
    Ok(())
}

/// Reads current Preferences snapshot from `config.toml` and `systemd`.
pub fn load_preferences(
    config_path: &Path,
    systemd: &dyn SystemdController,
) -> Result<PreferencesSnapshot> {
    let table = load_config_table(config_path)?;

    let instance_url = table
        .get("instance_url")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let mountpoint = table
        .get("mountpoint")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let ca_cert_path = table
        .get("ca_cert_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);

    let update_check_enabled = table
        .get("updates")
        .and_then(|v| v.as_table())
        .and_then(|t| t.get("check_enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let auto_cache_cap = parse_cache_cap_from_table(&table);
    let launch_state = systemd.is_enabled();

    Ok(PreferencesSnapshot {
        launch_at_login: launch_state.unwrap_or(false),
        launch_at_login_available: launch_state.is_some(),
        auto_cache_cap,
        ca_cert_path,
        update_check_enabled,
        instance_url,
        mountpoint,
    })
}

fn parse_cache_cap_from_table(table: &toml::Table) -> AutoCacheCapPref {
    let Some(cache) = table.get("cache").and_then(|v| v.as_table()) else {
        return AutoCacheCapPref::default();
    };
    if let Some(bytes) = cache.get("cap_bytes").and_then(|v| v.as_integer()) {
        if let Ok(b) = u64::try_from(bytes) {
            if b >= MIN_FIXED_CACHE_CAP_BYTES {
                return AutoCacheCapPref::Bytes { bytes: b };
            }
        }
    }
    if let Some(pct) = cache.get("cap_percent").and_then(|v| v.as_integer()) {
        if (1..=100).contains(&pct) {
            return AutoCacheCapPref::Percent { percent: pct as u8 };
        }
    }
    AutoCacheCapPref::default()
}

/// Saves the user's auto-cache cap setting into `config.toml` while preserving all other keys.
pub fn save_auto_cache_cap(config_path: &Path, cap: &AutoCacheCapPref) -> Result<()> {
    cap.validate()?;
    let mut table = load_config_table(config_path)?;
    let cache_tbl = table
        .entry("cache".to_string())
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    let Some(cache_map) = cache_tbl.as_table_mut() else {
        return Err(UiError::InvalidConfig(
            "config.toml [cache] entry must be a TOML table".to_string(),
        ));
    };
    match *cap {
        AutoCacheCapPref::Percent { percent } => {
            cache_map.remove("cap_bytes");
            cache_map.insert(
                "cap_percent".to_string(),
                toml::Value::Integer(percent.into()),
            );
        }
        AutoCacheCapPref::Bytes { bytes } => {
            let as_i64 = i64::try_from(bytes).map_err(|_| {
                UiError::InvalidConfig(
                    "auto-cache cap bytes exceeds TOML integer range".to_string(),
                )
            })?;
            cache_map.remove("cap_percent");
            cache_map.insert("cap_bytes".to_string(), toml::Value::Integer(as_i64));
        }
    }
    save_config_table_atomic(config_path, &table)
}

/// Validates and saves (or clears) the optional per-Instance PEM CA certificate pin.
pub fn save_ca_cert_path(config_path: &Path, ca_cert_path: Option<&Path>) -> Result<()> {
    let mut table = load_config_table(config_path)?;
    match ca_cert_path {
        Some(path) => {
            // Strictly validate that the file exists and parses as valid PEM root CA cert(s)
            // using outpost-drive-core's rustls TLS builder before persisting!
            build_tls_client_config(Some(path)).map_err(|e| {
                UiError::InvalidConfig(format!(
                    "invalid custom CA certificate PEM {}: {e}",
                    path.display()
                ))
            })?;
            table.insert(
                "ca_cert_path".to_string(),
                toml::Value::String(path.display().to_string()),
            );
        }
        None => {
            table.remove("ca_cert_path");
        }
    }
    save_config_table_atomic(config_path, &table)
}

/// Saves the opt-out passive update check preference (`updates.check_enabled`) in `config.toml`.
pub fn save_update_check_enabled(config_path: &Path, enabled: bool) -> Result<()> {
    let mut table = load_config_table(config_path)?;
    let updates_tbl = table
        .entry("updates".to_string())
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    let Some(updates_map) = updates_tbl.as_table_mut() else {
        return Err(UiError::InvalidConfig(
            "config.toml [updates] entry must be a TOML table".to_string(),
        ));
    };
    updates_map.insert("check_enabled".to_string(), toml::Value::Boolean(enabled));
    save_config_table_atomic(config_path, &table)
}

/// Opens the Drive web app (`<instance_url>/drive`) after strictly validating `instance_url`
/// against Outpost's HTTPS-only (plus same-machine loopback HTTP) policy.
pub fn open_drive_in_browser(instance_url_raw: &str, opener: &dyn ProcessOpener) -> Result<()> {
    let parsed = InstanceUrl::parse(instance_url_raw)
        .map_err(|e| UiError::InvalidConfig(format!("invalid Instance URL: {e}")))?;
    let drive_url = parsed.endpoint("/drive");
    opener.open_target(&drive_url)
}

/// Validates and opens an Outpost Drive GitHub Releases URL (`https://github.com/tumbleweedlabs/outpost/...`).
pub fn open_release_url(raw_url: &str, opener: &dyn ProcessOpener) -> Result<()> {
    let trimmed = raw_url.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|e| UiError::InvalidConfig(format!("invalid release URL: {e}")))?;
    let path_lower = parsed.path().to_ascii_lowercase();
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || !path_lower.starts_with("/tumbleweedlabs/outpost/")
    {
        return Err(UiError::InvalidConfig(
            "release URL must point to https://github.com/tumbleweedlabs/outpost/".to_string(),
        ));
    }
    opener.open_target(trimmed)
}

/// Starts the browser OAuth/PKCE login flow via `outpost-drive login` (zero custom password form).
pub fn start_browser_sign_in(
    config_path: &Path,
    instance_url_override: Option<&str>,
    cli: &dyn CliRunner,
) -> Result<ActionMessage> {
    let table = load_config_table(config_path)?;
    let raw_url = instance_url_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| table.get("instance_url").and_then(|v| v.as_str()));

    let mut args = vec!["login".to_string()];
    if let Some(url_str) = raw_url {
        let validated = InstanceUrl::parse(url_str)
            .map_err(|e| UiError::InvalidConfig(format!("invalid Instance URL: {e}")))?;
        args.push("--server".to_string());
        args.push(validated.as_str().to_string());
    }
    if let Some(ca) = table
        .get("ca_cert_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
    {
        args.push("--ca-cert".to_string());
        args.push(ca.to_string());
    }

    cli.spawn_login(&args)?;
    Ok(ActionMessage {
        message: "Opened browser sign-in flow. Complete authentication in your browser."
            .to_string(),
    })
}

/// Executes sign-out with ADR-0039 unsaved-changes safety guard matching `outpost-drive logout`.
pub async fn execute_sign_out(
    socket_path: &Path,
    mode: SignOutMode,
    export_dir: &Path,
    cli: &dyn CliRunner,
) -> Result<SignOutOutcome> {
    if mode == SignOutMode::Standard {
        if let Ok(mut client) = AsyncIpcClient::connect(socket_path).await {
            if let Ok(status) = client
                .request_typed::<DaemonStatus>(IpcRequest::GetStatus)
                .await
            {
                let pending = status.sync.pending_changes_count;
                let conflicts = status.sync.conflicts_count;
                if pending > 0 || conflicts > 0 {
                    return Ok(SignOutOutcome::NeedsConfirmation {
                        pending_changes_count: pending,
                        conflicts_count: conflicts,
                        default_export_dir: export_dir.display().to_string(),
                    });
                }
            }
        }
    }

    let args = match mode {
        SignOutMode::Standard => vec!["logout".to_string()],
        SignOutMode::ExportUnsaved => vec![
            "logout".to_string(),
            "--export-unsaved".to_string(),
            export_dir.display().to_string(),
        ],
        SignOutMode::Discard => vec!["logout".to_string(), "--discard".to_string()],
    };
    let message = cli.run_logout(&args)?;
    Ok(SignOutOutcome::SignedOut { message })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::{Arc, Mutex};

    use outpost_drive_ipc::protocol::{AccountStatusSummary, SyncStatusSummary};
    use outpost_drive_ipc::{
        IpcError, IpcHandler, IpcServer, IpcServerConfig, RequestContext, TrayModeSnapshot,
    };

    struct FakeSystemd {
        state: Mutex<Option<bool>>,
    }

    impl SystemdController for FakeSystemd {
        fn is_enabled(&self) -> Option<bool> {
            *self.state.lock().unwrap()
        }
        fn set_enabled(&self, enabled: bool) -> Result<()> {
            *self.state.lock().unwrap() = Some(enabled);
            Ok(())
        }
    }

    #[derive(Default)]
    struct RecordingOpener {
        targets: Mutex<Vec<String>>,
    }

    impl ProcessOpener for RecordingOpener {
        fn open_target(&self, target: &str) -> Result<()> {
            self.targets.lock().unwrap().push(target.to_string());
            Ok(())
        }
    }

    #[derive(Default)]
    struct RecordingCli {
        login_calls: Mutex<Vec<Vec<String>>>,
        logout_calls: Mutex<Vec<Vec<String>>>,
    }

    impl CliRunner for RecordingCli {
        fn spawn_login(&self, args: &[String]) -> Result<()> {
            self.login_calls.lock().unwrap().push(args.to_vec());
            Ok(())
        }
        fn run_logout(&self, args: &[String]) -> Result<String> {
            self.logout_calls.lock().unwrap().push(args.to_vec());
            Ok("Signed out cleanly".to_string())
        }
    }

    #[test]
    fn config_updates_preserve_existing_keys_and_validate_ca_pem_and_cache_cap() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg_path = tmp.path().join("config.toml");
        fs::write(
            &cfg_path,
            "instance_url = \"https://cloud.example.com\"\nuser_id = \"usr_1\"\nallow_file_keystore = true\n",
        )
        .unwrap();

        let systemd = FakeSystemd {
            state: Mutex::new(Some(true)),
        };

        // Valid percentage cap
        save_auto_cache_cap(&cfg_path, &AutoCacheCapPref::Percent { percent: 35 }).unwrap();
        // Invalid percentage rejected
        assert!(save_auto_cache_cap(&cfg_path, &AutoCacheCapPref::Percent { percent: 0 }).is_err());
        assert!(
            save_auto_cache_cap(&cfg_path, &AutoCacheCapPref::Percent { percent: 101 }).is_err()
        );
        // Invalid tiny fixed cap rejected
        assert!(save_auto_cache_cap(&cfg_path, &AutoCacheCapPref::Bytes { bytes: 1024 }).is_err());

        // Invalid CA cert PEM rejected without mutating config
        let bad_pem = tmp.path().join("bad.pem");
        fs::write(&bad_pem, b"not a pem certificate").unwrap();
        assert!(save_ca_cert_path(&cfg_path, Some(&bad_pem)).is_err());

        // Valid self-signed CA cert PEM accepted
        let cert =
            rcgen::generate_simple_self_signed(vec!["cloud.example.test".to_string()]).unwrap();
        let good_pem = tmp.path().join("ca.pem");
        fs::write(&good_pem, cert.cert.pem()).unwrap();
        save_ca_cert_path(&cfg_path, Some(&good_pem)).unwrap();

        // Update check toggle persisted
        save_update_check_enabled(&cfg_path, false).unwrap();

        let snap = load_preferences(&cfg_path, &systemd).unwrap();
        assert!(snap.launch_at_login);
        assert!(snap.launch_at_login_available);
        assert_eq!(
            snap.auto_cache_cap,
            AutoCacheCapPref::Percent { percent: 35 }
        );
        assert_eq!(snap.ca_cert_path, Some(good_pem.display().to_string()));
        assert!(!snap.update_check_enabled);
        assert_eq!(
            snap.instance_url.as_deref(),
            Some("https://cloud.example.com")
        );

        // Existing unrelated keys (user_id, allow_file_keystore) are preserved!
        let raw = fs::read_to_string(&cfg_path).unwrap();
        assert!(raw.contains("user_id = \"usr_1\""));
        assert!(raw.contains("allow_file_keystore = true"));

        // Clearing CA cert removes ca_cert_path
        save_ca_cert_path(&cfg_path, None).unwrap();
        let after_clear = load_preferences(&cfg_path, &systemd).unwrap();
        assert_eq!(after_clear.ca_cert_path, None);
    }

    #[test]
    fn url_openers_enforce_https_and_github_repo_allowlist() {
        let opener = RecordingOpener::default();

        open_drive_in_browser("https://cloud.example.com/", &opener).unwrap();
        open_drive_in_browser("http://127.0.0.1:8080", &opener).unwrap();
        assert!(open_drive_in_browser("http://evil.example.com", &opener).is_err());
        assert!(open_drive_in_browser("javascript:alert(1)", &opener).is_err());
        assert!(open_drive_in_browser("file:///etc/passwd", &opener).is_err());

        open_release_url(
            "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
            &opener,
        )
        .unwrap();
        assert!(open_release_url("https://evil.example.com/phish", &opener).is_err());
        assert!(
            open_release_url("http://github.com/tumbleweedlabs/outpost/releases", &opener).is_err()
        );

        assert_eq!(
            *opener.targets.lock().unwrap(),
            vec![
                "https://cloud.example.com/drive".to_string(),
                "http://127.0.0.1:8080/drive".to_string(),
                "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0".to_string(),
            ]
        );
    }

    #[test]
    fn browser_sign_in_passes_validated_server_and_ca_cert_via_argv() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg_path = tmp.path().join("config.toml");
        fs::write(&cfg_path, "ca_cert_path = \"/etc/ssl/private-ca.pem\"\n").unwrap();

        let cli = RecordingCli::default();
        assert!(start_browser_sign_in(&cfg_path, Some("http://insecure.example"), &cli).is_err());

        start_browser_sign_in(&cfg_path, Some("https://cloud.example.com/"), &cli).unwrap();
        let calls = cli.login_calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![vec![
                "login".to_string(),
                "--server".to_string(),
                "https://cloud.example.com".to_string(),
                "--ca-cert".to_string(),
                "/etc/ssl/private-ca.pem".to_string(),
            ]]
        );
    }

    struct StatusOnlyHandler {
        pending: usize,
        conflicts: usize,
    }

    impl IpcHandler for StatusOnlyHandler {
        fn handle_request<'a>(
            &'a self,
            _ctx: RequestContext,
            request: IpcRequest,
        ) -> Pin<
            Box<dyn Future<Output = std::result::Result<serde_json::Value, IpcError>> + Send + 'a>,
        > {
            let pending = self.pending;
            let conflicts = self.conflicts;
            Box::pin(async move {
                match request {
                    IpcRequest::GetStatus => Ok(serde_json::to_value(DaemonStatus {
                        daemon_pid: 1,
                        version: "0.1.0".to_string(),
                        mountpoint: "/home/alice/Outpost Drive".to_string(),
                        mounted: true,
                        account: AccountStatusSummary {
                            signed_in: true,
                            instance_url: Some("https://cloud.example.com".to_string()),
                            user_id: Some("usr_1".to_string()),
                            locked: false,
                            lock_reason: None,
                        },
                        sync: SyncStatusSummary {
                            state: "idle".to_string(),
                            online: true,
                            paused: false,
                            cursor_seq: 1,
                            pending_changes_count: pending,
                            active_transfers: 0,
                            conflicts_count: conflicts,
                            state_token: 1,
                            last_error: None,
                        },
                        tray_mode: TrayModeSnapshot::default(),
                        cache: None,
                        updates: None,
                    })?),
                    _ => Err(IpcError::InvalidRequest("unexpected".to_string())),
                }
            })
        }
    }

    #[tokio::test]
    async fn sign_out_blocks_with_unsaved_warning_then_supports_export_and_discard() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");
        let export_dir = tmp.path().join("Outpost Drive (Unsaved Backup)");
        let srv = IpcServer::start(
            &sock,
            Arc::new(StatusOnlyHandler {
                pending: 2,
                conflicts: 1,
            }),
            IpcServerConfig::default(),
        )
        .unwrap();

        let cli = RecordingCli::default();
        let standard = execute_sign_out(&sock, SignOutMode::Standard, &export_dir, &cli)
            .await
            .unwrap();
        assert_eq!(
            standard,
            SignOutOutcome::NeedsConfirmation {
                pending_changes_count: 2,
                conflicts_count: 1,
                default_export_dir: export_dir.display().to_string(),
            }
        );
        assert!(cli.logout_calls.lock().unwrap().is_empty());

        let exported = execute_sign_out(&sock, SignOutMode::ExportUnsaved, &export_dir, &cli)
            .await
            .unwrap();
        assert!(matches!(exported, SignOutOutcome::SignedOut { .. }));

        let discarded = execute_sign_out(&sock, SignOutMode::Discard, &export_dir, &cli)
            .await
            .unwrap();
        assert!(matches!(discarded, SignOutOutcome::SignedOut { .. }));

        assert_eq!(
            *cli.logout_calls.lock().unwrap(),
            vec![
                vec![
                    "logout".to_string(),
                    "--export-unsaved".to_string(),
                    export_dir.display().to_string(),
                ],
                vec!["logout".to_string(), "--discard".to_string()],
            ]
        );

        srv.shutdown().await;
    }
}
