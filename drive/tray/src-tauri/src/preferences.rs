//! Preferences storage (`config.toml`), `systemd --user` launch-at-login,
//! PEM CA certificate validation, persistent Linux clipboard helpers, safe OS
//! opener, and browser OAuth / safe sign-out helpers (Ticket #1300 / ADR-0039).

use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use outpost_drive_core::config::InstanceUrl;
use outpost_drive_core::content::AutoCacheCap;
use outpost_drive_core::tls::build_tls_client_config;
use outpost_drive_ipc::{
    AsyncIpcClient, CacheCapSpec, DaemonStatus, IpcRequest, LogoutParams, LogoutResult,
};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::error::{Result, UiError};

/// Systemd user unit name installed by Outpost Drive.
pub const SYSTEMD_SERVICE_NAME: &str = "outpost-drive.service";

/// Default CLI binary used for browser OAuth login & offline logout fallback.
pub const DEFAULT_CLI_BIN: &str = "outpost-drive";

/// Environment variable overriding the `outpost-drive` CLI binary path.
pub const ENV_CLI_BIN: &str = "OUTPOST_DRIVE_CLI_BIN";

/// Minimum fixed auto-cache byte cap (64 MiB).
pub const MIN_FIXED_CACHE_CAP_BYTES: u64 = 64 * 1024 * 1024;

/// Default auto-cache cap percentage (ADR-0039).
pub const DEFAULT_CACHE_CAP_PERCENT: u8 = 20;

/// User-facing auto-cache cap setting exchanged with the frontend UI.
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

impl From<AutoCacheCap> for AutoCacheCapPref {
    fn from(value: AutoCacheCap) -> Self {
        match value {
            AutoCacheCap::Percent(percent) => Self::Percent { percent },
            AutoCacheCap::FixedBytes(bytes) => Self::Bytes { bytes },
        }
    }
}

impl From<CacheCapSpec> for AutoCacheCapPref {
    fn from(value: CacheCapSpec) -> Self {
        match value {
            CacheCapSpec::Percent { percent } => Self::Percent { percent },
            CacheCapSpec::FixedBytes { bytes } => Self::Bytes { bytes },
        }
    }
}

impl AutoCacheCapPref {
    /// Validates bounds before applying or writing to `config.toml`.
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

    /// Converts into `outpost_drive_core::content::AutoCacheCap` (matching `DriveAppConfig`).
    pub fn to_core_cap(&self) -> AutoCacheCap {
        match *self {
            Self::Percent { percent } => AutoCacheCap::Percent(percent),
            Self::Bytes { bytes } => AutoCacheCap::FixedBytes(bytes),
        }
    }

    /// Converts into IPC `CacheCapSpec` for `IpcRequest::SetCacheLimit`.
    pub fn to_ipc_spec(&self) -> CacheCapSpec {
        match *self {
            Self::Percent { percent } => CacheCapSpec::Percent { percent },
            Self::Bytes { bytes } => CacheCapSpec::FixedBytes { bytes },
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
        let _ = std::thread::Builder::new()
            .name("outpost-ui-open-reap".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
        Ok(())
    }
}

/// Injectable seam for writing text to a Linux persistent clipboard helper (surviving
/// `outpost-drive-ui` blur-exit) via stdin only (never passing tokens in argv).
pub trait PersistentClipboardWriter: Send + Sync {
    /// Returns `Ok(true)` if handed off to a persistent clipboard daemon helper,
    /// or `Ok(false)` if no external helper is available and caller should fall back.
    fn try_copy_persistent(&self, text: &str) -> Result<bool>;
}

/// Hands copied text via stdin to `wl-copy` (Wayland) or `xclip`/`xsel` (X11) so copied
/// `Share Link`s survive when this compact floating window closes on blur.
#[derive(Debug, Default, Clone)]
pub struct LinuxClipboardHelper;

impl LinuxClipboardHelper {
    fn spawn_stdin_helper(bin: &str, args: &[&str], text: &str) -> std::io::Result<bool> {
        let mut child = Command::new(bin)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(text.as_bytes())?;
            drop(stdin);
        }
        // `wl-copy`, `xclip`, and `xsel` fork a background selection owner and exit 0 quickly;
        // wait on a detached thread if they hold foreground so we never block the UI.
        let _ = std::thread::Builder::new()
            .name("outpost-ui-clip-reap".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
        Ok(true)
    }
}

impl PersistentClipboardWriter for LinuxClipboardHelper {
    fn try_copy_persistent(&self, text: &str) -> Result<bool> {
        #[cfg(target_os = "linux")]
        {
            if std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
                && Self::spawn_stdin_helper("wl-copy", &[], text).is_ok()
            {
                return Ok(true);
            }
            if std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty()) {
                if Self::spawn_stdin_helper("xclip", &["-selection", "clipboard"], text).is_ok() {
                    return Ok(true);
                }
                if Self::spawn_stdin_helper("xsel", &["--clipboard", "--input"], text).is_ok() {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = text;
            Ok(false)
        }
    }
}

/// Injectable seam for invoking `outpost-drive login` / `outpost-drive logout`.
pub trait CliRunner: Send + Sync {
    /// Spawns browser OAuth/PKCE sign-in (`outpost-drive login ...`) with piped stderr
    /// so the caller can monitor exit status and surface errors instead of discarding them.
    fn spawn_login(&self, args: &[String]) -> Result<Option<Child>>;
    /// Runs `outpost-drive logout ...` (offline fallback when daemon is unreachable).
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
    fn spawn_login(&self, args: &[String]) -> Result<Option<Child>> {
        let child = Command::new(&self.bin)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                UiError::CommandFailed(format!("failed to launch {}: {e}", self.bin.display()))
            })?;
        Ok(Some(child))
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

/// Resolves symlink targets so editing a symlinked `config.toml` writes to the target
/// rather than replacing the symlink itself.
fn resolve_config_write_target(path: &Path) -> PathBuf {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
        }
        _ => path.to_path_buf(),
    }
}

/// Acquires an exclusive sibling lock file (`config.toml.lock`) around config read-modify-write.
fn acquire_config_lock(target: &Path) -> Result<Option<File>> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let lock_name = format!(
        ".{}.lock",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("config.toml")
    );
    let lock_path = target.with_file_name(lock_name);
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(&lock_path)?;
    #[cfg(unix)]
    {
        use rustix::fs::{flock, FlockOperation};
        flock(&file, FlockOperation::LockExclusive)
            .map_err(|err| UiError::Io(std::io::Error::from_raw_os_error(err.raw_os_error())))?;
    }
    Ok(Some(file))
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

fn save_config_table_atomic(target: &Path, table: &toml::Table) -> Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let encoded = toml::to_string_pretty(table)
        .map_err(|e| UiError::InvalidConfig(format!("failed to serialize config: {e}")))?;

    let tmp_name = format!(
        ".{}.tmp.{}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("config.toml"),
        std::process::id()
    );
    let tmp_path = target.with_file_name(tmp_name);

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
    fs::rename(&tmp_path, target)?;
    Ok(())
}

/// Reads current Preferences snapshot from `config.toml`, `systemd`, and optional live daemon cap.
pub fn load_preferences(
    config_path: &Path,
    systemd: &dyn SystemdController,
    live_configured_cap: Option<CacheCapSpec>,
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

    let auto_cache_cap = live_configured_cap
        .map(AutoCacheCapPref::from)
        .unwrap_or_else(|| parse_cache_cap_from_table(&table));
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
    if let Some(cap_val) = cache.get("cap") {
        if let Ok(parsed) = cap_val.clone().try_into::<AutoCacheCap>() {
            return AutoCacheCapPref::from(parsed);
        }
    }
    AutoCacheCapPref::default()
}

/// Saves the user's auto-cache cap setting into `config.toml` under `[cache] cap` matching
/// `DriveAppConfig::cache.cap` (used when daemon is offline/signed-out; when signed in,
/// callers prefer `IpcRequest::SetCacheLimit` which persists AND evicts live!).
pub fn save_auto_cache_cap(config_path: &Path, cap: &AutoCacheCapPref) -> Result<()> {
    cap.validate()?;
    let target = resolve_config_write_target(config_path);
    let _lock = acquire_config_lock(&target)?;
    let mut table = load_config_table(&target)?;
    let cache_tbl = table
        .entry("cache".to_string())
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    let Some(cache_map) = cache_tbl.as_table_mut() else {
        return Err(UiError::InvalidConfig(
            "config.toml [cache] entry must be a TOML table".to_string(),
        ));
    };
    let encoded_cap = toml::Value::try_from(cap.to_core_cap())
        .map_err(|e| UiError::InvalidConfig(format!("failed to encode auto-cache cap: {e}")))?;
    cache_map.insert("cap".to_string(), encoded_cap);
    save_config_table_atomic(&target, &table)
}

/// Validates and saves (or clears) the optional per-Instance PEM CA certificate pin.
pub fn save_ca_cert_path(config_path: &Path, ca_cert_path: Option<&Path>) -> Result<()> {
    if let Some(path) = ca_cert_path {
        build_tls_client_config(Some(path)).map_err(|e| {
            UiError::InvalidConfig(format!(
                "invalid custom CA certificate PEM {}: {e}",
                path.display()
            ))
        })?;
    }
    let target = resolve_config_write_target(config_path);
    let _lock = acquire_config_lock(&target)?;
    let mut table = load_config_table(&target)?;
    match ca_cert_path {
        Some(path) => {
            let as_str = path.to_str().ok_or_else(|| {
                UiError::InvalidPath(
                    "custom CA certificate path contains non-UTF-8 characters".to_string(),
                )
            })?;
            table.insert(
                "ca_cert_path".to_string(),
                toml::Value::String(as_str.to_string()),
            );
        }
        None => {
            table.remove("ca_cert_path");
        }
    }
    save_config_table_atomic(&target, &table)
}

/// Saves the opt-out passive update check preference (`updates.check_enabled`) in `config.toml`.
pub fn save_update_check_enabled(config_path: &Path, enabled: bool) -> Result<()> {
    let target = resolve_config_write_target(config_path);
    let _lock = acquire_config_lock(&target)?;
    let mut table = load_config_table(&target)?;
    let updates_tbl = table
        .entry("updates".to_string())
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    let Some(updates_map) = updates_tbl.as_table_mut() else {
        return Err(UiError::InvalidConfig(
            "config.toml [updates] entry must be a TOML table".to_string(),
        ));
    };
    updates_map.insert("check_enabled".to_string(), toml::Value::Boolean(enabled));
    save_config_table_atomic(&target, &table)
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

/// Builds argv and starts browser OAuth/PKCE login via `outpost-drive login` (zero custom password form).
/// Passes `--user-id` when unlocking a locked account so the CLI unlocks the preserved local state.
pub fn start_browser_sign_in(
    config_path: &Path,
    instance_url_override: Option<&str>,
    locked_user_id: Option<&str>,
    cli: &dyn CliRunner,
) -> Result<(ActionMessage, Option<Child>)> {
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
    if let Some(uid) = locked_user_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--user-id".to_string());
        args.push(uid.to_string());
    }
    if let Some(ca) = table
        .get("ca_cert_path")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
    {
        args.push("--ca-cert".to_string());
        args.push(ca.to_string());
    }

    let child = cli.spawn_login(&args)?;
    Ok((
        ActionMessage {
            message: "Opened browser sign-in flow. Complete authentication in your browser."
                .to_string(),
        },
        child,
    ))
}

/// Executes sign-out with ADR-0039 unsaved-changes safety guard for both signed-in and
/// locked accounts, preferring atomic daemon IPC (`IpcRequest::Logout`) and falling back
/// to `outpost-drive logout` CLI only when the daemon socket is unreachable.
pub async fn execute_sign_out(
    socket_path: &Path,
    mode: SignOutMode,
    export_dir: &Path,
    cli: &dyn CliRunner,
) -> Result<SignOutOutcome> {
    if let Ok(mut client) = AsyncIpcClient::connect(socket_path).await {
        if mode == SignOutMode::Standard {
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

        let params = match mode {
            SignOutMode::Standard => LogoutParams {
                export_unsaved_dir: None,
                discard: false,
            },
            SignOutMode::ExportUnsaved => LogoutParams {
                export_unsaved_dir: Some(export_dir.display().to_string()),
                discard: false,
            },
            SignOutMode::Discard => LogoutParams {
                export_unsaved_dir: None,
                discard: true,
            },
        };
        let res: LogoutResult = client.request_typed(IpcRequest::Logout(params)).await?;
        let message = if let Some(dir) = res.exported_dir {
            format!(
                "Exported {} unsaved file(s) to {} and signed out.",
                res.exported_files, dir
            )
        } else {
            "Signed out of Outpost Drive.".to_string()
        };
        return Ok(SignOutOutcome::SignedOut { message });
    }

    // Daemon socket unreachable -> fall back to local CLI logout.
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
        fn spawn_login(&self, args: &[String]) -> Result<Option<Child>> {
            self.login_calls.lock().unwrap().push(args.to_vec());
            Ok(None)
        }
        fn run_logout(&self, args: &[String]) -> Result<String> {
            self.logout_calls.lock().unwrap().push(args.to_vec());
            Ok("Signed out cleanly".to_string())
        }
    }

    #[test]
    fn config_updates_match_daemon_cap_schema_preserve_symlinks_and_validate_ca_pem() {
        let tmp = tempfile::tempdir().unwrap();
        let real_cfg = tmp.path().join("real-config.toml");
        let link_cfg = tmp.path().join("config.toml");
        fs::write(
            &real_cfg,
            "instance_url = \"https://cloud.example.com\"\nuser_id = \"usr_1\"\nallow_file_keystore = true\n",
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_cfg, &link_cfg).unwrap();
        #[cfg(not(unix))]
        fs::copy(&real_cfg, &link_cfg).unwrap();

        let systemd = FakeSystemd {
            state: Mutex::new(Some(true)),
        };

        save_auto_cache_cap(&link_cfg, &AutoCacheCapPref::Percent { percent: 35 }).unwrap();
        assert!(save_auto_cache_cap(&link_cfg, &AutoCacheCapPref::Percent { percent: 0 }).is_err());
        assert!(
            save_auto_cache_cap(&link_cfg, &AutoCacheCapPref::Percent { percent: 101 }).is_err()
        );
        assert!(save_auto_cache_cap(&link_cfg, &AutoCacheCapPref::Bytes { bytes: 1024 }).is_err());

        // Verify symlink itself was NOT clobbered!
        #[cfg(unix)]
        assert!(fs::symlink_metadata(&link_cfg)
            .unwrap()
            .file_type()
            .is_symlink());

        // Verify `[cache] cap` matches `AutoCacheCap` TOML schema!
        let parsed_table = load_config_table(&real_cfg).unwrap();
        let raw_cap = parsed_table["cache"]["cap"].clone();
        let decoded_core: AutoCacheCap = raw_cap.try_into().unwrap();
        assert_eq!(decoded_core, AutoCacheCap::Percent(35));

        // Invalid CA cert PEM rejected without mutating config
        let bad_pem = tmp.path().join("bad.pem");
        fs::write(&bad_pem, b"not a pem certificate").unwrap();
        assert!(save_ca_cert_path(&link_cfg, Some(&bad_pem)).is_err());

        // Valid self-signed CA cert PEM accepted
        let cert =
            rcgen::generate_simple_self_signed(vec!["cloud.example.test".to_string()]).unwrap();
        let good_pem = tmp.path().join("ca.pem");
        fs::write(&good_pem, cert.cert.pem()).unwrap();
        save_ca_cert_path(&link_cfg, Some(&good_pem)).unwrap();

        save_update_check_enabled(&link_cfg, false).unwrap();

        let snap = load_preferences(&link_cfg, &systemd, None).unwrap();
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

        // Live daemon configured_cap overrides file value when present
        let snap_live = load_preferences(
            &link_cfg,
            &systemd,
            Some(CacheCapSpec::FixedBytes {
                bytes: 2 * 1024 * 1024 * 1024,
            }),
        )
        .unwrap();
        assert_eq!(
            snap_live.auto_cache_cap,
            AutoCacheCapPref::Bytes {
                bytes: 2 * 1024 * 1024 * 1024
            }
        );

        let raw = fs::read_to_string(&real_cfg).unwrap();
        assert!(raw.contains("user_id = \"usr_1\""));
        assert!(raw.contains("allow_file_keystore = true"));

        save_ca_cert_path(&link_cfg, None).unwrap();
        let after_clear = load_preferences(&link_cfg, &systemd, None).unwrap();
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
    fn browser_sign_in_passes_validated_server_locked_user_id_and_ca_cert_via_argv() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg_path = tmp.path().join("config.toml");
        fs::write(&cfg_path, "ca_cert_path = \"/etc/ssl/private-ca.pem\"\n").unwrap();

        let cli = RecordingCli::default();
        assert!(
            start_browser_sign_in(&cfg_path, Some("http://insecure.example"), None, &cli).is_err()
        );

        start_browser_sign_in(
            &cfg_path,
            Some("https://cloud.example.com/"),
            Some("usr_locked_1"),
            &cli,
        )
        .unwrap();
        let calls = cli.login_calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![vec![
                "login".to_string(),
                "--server".to_string(),
                "https://cloud.example.com".to_string(),
                "--user-id".to_string(),
                "usr_locked_1".to_string(),
                "--ca-cert".to_string(),
                "/etc/ssl/private-ca.pem".to_string(),
            ]]
        );
    }

    struct StatusAndLogoutHandler {
        pending: usize,
        conflicts: usize,
        logout_calls: Mutex<Vec<LogoutParams>>,
    }

    impl IpcHandler for StatusAndLogoutHandler {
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
                            signed_in: false,
                            instance_url: Some("https://cloud.example.com".to_string()),
                            user_id: Some("usr_1".to_string()),
                            locked: true,
                            lock_reason: Some("password_changed".to_string()),
                        },
                        sync: SyncStatusSummary {
                            state: "locked".to_string(),
                            online: false,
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
                    IpcRequest::Logout(params) => {
                        self.logout_calls.lock().unwrap().push(params.clone());
                        Ok(serde_json::to_value(LogoutResult {
                            signed_out: true,
                            unmounted: true,
                            token_revoked: true,
                            exported_dir: params.export_unsaved_dir,
                            exported_files: 2,
                            discarded_pending_changes: usize::from(params.discard),
                            discarded_conflicts: 0,
                        })?)
                    }
                    _ => Err(IpcError::InvalidRequest("unexpected".to_string())),
                }
            })
        }
    }

    #[tokio::test]
    async fn sign_out_blocks_locked_unsaved_work_and_routes_export_and_discard_via_daemon_ipc() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("outpost-drive").join("ipc.sock");
        let export_dir = tmp.path().join("Outpost Drive (Unsaved Backup)");
        let handler = Arc::new(StatusAndLogoutHandler {
            pending: 2,
            conflicts: 1,
            logout_calls: Mutex::new(Vec::new()),
        });
        let srv =
            IpcServer::start(&sock, Arc::clone(&handler) as _, IpcServerConfig::default()).unwrap();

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
        assert!(handler.logout_calls.lock().unwrap().is_empty());

        let exported = execute_sign_out(&sock, SignOutMode::ExportUnsaved, &export_dir, &cli)
            .await
            .unwrap();
        assert!(matches!(exported, SignOutOutcome::SignedOut { .. }));

        let discarded = execute_sign_out(&sock, SignOutMode::Discard, &export_dir, &cli)
            .await
            .unwrap();
        assert!(matches!(discarded, SignOutOutcome::SignedOut { .. }));

        let calls = handler.logout_calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[0].export_unsaved_dir.as_deref(),
            Some(export_dir.to_string_lossy().as_ref())
        );
        assert!(!calls[0].discard);
        assert!(calls[1].discard);

        srv.shutdown().await;
    }
}
