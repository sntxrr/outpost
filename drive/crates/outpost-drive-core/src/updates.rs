//! Passive opt-out daily GitHub Releases update check and structured
//! `UpdateAndCompatibilityStatus` (ADR-0039 / ADR-0037).
//!
//! Package-manager respectful by design:
//! - Zero telemetry: sends no Instance URL, user/device identifier, auth token,
//!   protocol header, or installed version to GitHub.
//! - Never self-downloads, verifies, or overwrites binaries.
//! - Opt-out by default (`UpdatesConfig::check_enabled = true`), and obeys BOTH
//!   local user config and the `Instance`'s `features.external_lookups` capability
//!   (plus any successor global outside-calls off switch).
//! - Always skips automatic checks while signed out or before capabilities are known.

use std::cmp::Ordering;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ETAG, IF_NONE_MATCH};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::config::{is_loopback_dev_host, UpdatesConfig};
use crate::error::{DriveError, Result};
use crate::http::{CapabilitiesResponse, InstanceMeta};
use crate::protocol::{ProtocolCompatibility, DRIVE_PROTOCOL_REVISION};
use crate::storage::ensure_private_dir;
use crate::tls::build_tls_client_config;

/// Prefix required on Outpost Drive release git tags (`drive-vX.Y.Z`).
pub const DRIVE_RELEASE_TAG_PREFIX: &str = "drive-v";

/// Default GitHub Releases API endpoint for Outpost Drive update checks.
///
/// Uses `/releases?per_page=30` (paginating via `Link: rel="next"` when needed)
/// rather than `/releases/latest` because `tumbleweedlabs/outpost` is a monorepo
/// where server (`v*`) and mobile (`mobile-v*`) releases publish independently
/// of Drive (`drive-v*`) releases.
pub const DEFAULT_GITHUB_RELEASES_URL: &str =
    "https://api.github.com/repos/tumbleweedlabs/outpost/releases?per_page=30";

/// General GitHub Releases page used as fallback `action_url` when a compatibility
/// banner needs an update link without a newer discovered release tag.
pub const GITHUB_RELEASES_PAGE_URL: &str = "https://github.com/tumbleweedlabs/outpost/releases";

/// Canonical base URL for Outpost Drive release tag pages on GitHub.
pub const GITHUB_RELEASE_TAG_BASE_URL: &str =
    "https://github.com/tumbleweedlabs/outpost/releases/tag/";

/// Minimum Outpost server version that supports Outpost Drive Wave 1 capabilities
/// (used strictly for user-facing `"Needs Outpost server X or later"` copy, ADR-0037).
pub const MIN_DRIVE_SERVER_VERSION: &str = "1.1.0";

/// Default passive update check cadence: once per 24 hours.
pub const DEFAULT_UPDATE_CHECK_INTERVAL_SECS: u64 = 86_400;

/// Static zero-telemetry User-Agent sent to GitHub Releases API.
/// Intentionally omits version, OS, device name, user ID, and Instance URL.
const ZERO_TELEMETRY_USER_AGENT: &str = "OutpostDrive";

const UPDATE_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const UPDATE_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_GITHUB_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_GITHUB_RELEASE_PAGES: usize = 5;
const MIN_RATE_LIMIT_BACKOFF_SECS: i64 = 60;
const DEFAULT_RATE_LIMIT_BACKOFF_SECS: i64 = 3_600;
const MAX_RATE_LIMIT_BACKOFF_SECS: i64 = 86_400;

/// Parsed SemVer 2.0.0 version for Outpost Drive (`drive-vX.Y.Z` release tags and
/// local app versions). Build metadata (`+...`) is preserved for display and ignored
/// in precedence comparisons per SemVer 2.0.0.
#[derive(Debug, Clone, Eq, Serialize, Deserialize)]
pub struct DriveVersion {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    #[serde(default)]
    pub prerelease: Vec<PrereleaseIdent>,
    #[serde(default)]
    pub build_metadata: Option<String>,
}

/// One dot-separated identifier inside a SemVer 2.0.0 prerelease suffix.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PrereleaseIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PrereleaseIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNumeric(_)) => Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PrereleaseIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for DriveVersion {
    fn eq(&self, other: &Self) -> bool {
        self.major == other.major
            && self.minor == other.minor
            && self.patch == other.patch
            && self.prerelease == other.prerelease
    }
}

impl Ord for DriveVersion {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(
                || match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                    (true, true) => Ordering::Equal,
                    // A normal release has higher precedence than a pre-release.
                    (true, false) => Ordering::Greater,
                    (false, true) => Ordering::Less,
                    (false, false) => self.prerelease.cmp(&other.prerelease),
                },
            )
    }
}

impl PartialOrd for DriveVersion {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for DriveVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.prerelease.is_empty() {
            f.write_str("-")?;
            for (idx, ident) in self.prerelease.iter().enumerate() {
                if idx > 0 {
                    f.write_str(".")?;
                }
                match ident {
                    PrereleaseIdent::Numeric(n) => write!(f, "{n}")?,
                    PrereleaseIdent::AlphaNumeric(s) => f.write_str(s)?,
                }
            }
        }
        if let Some(build) = self.build_metadata.as_deref() {
            write!(f, "+{build}")?;
        }
        Ok(())
    }
}

impl DriveVersion {
    /// Parses a GitHub release tag strictly prefixed with `"drive-v"` (e.g.
    /// `"drive-v0.2.0"` or `"drive-v1.0.0-rc.1"`). Server (`v*`) and mobile
    /// (`mobile-v*`) tags return `None`.
    pub fn parse_release_tag(tag: &str) -> Option<Self> {
        let rest = tag.trim().strip_prefix(DRIVE_RELEASE_TAG_PREFIX)?;
        Self::parse_semver_core(rest)
    }

    /// Parses a local Outpost Drive version string (`"0.1.0"`, `"v0.1.0"`, or
    /// `"drive-v0.1.0"`).
    pub fn parse_app_version(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let rest = trimmed
            .strip_prefix(DRIVE_RELEASE_TAG_PREFIX)
            .or_else(|| trimmed.strip_prefix('v'))
            .unwrap_or(trimmed);
        Self::parse_semver_core(rest)
    }

    /// Returns `true` when this version carries a prerelease suffix.
    pub fn is_prerelease(&self) -> bool {
        !self.prerelease.is_empty()
    }

    /// Returns the canonical GitHub release tag (`drive-v<version>`).
    pub fn release_tag(&self) -> String {
        format!("{DRIVE_RELEASE_TAG_PREFIX}{self}")
    }

    fn parse_semver_core(raw: &str) -> Option<Self> {
        let (without_build, build_metadata) = match raw.split_once('+') {
            Some((left, build)) => {
                if !is_valid_build_metadata(build) {
                    return None;
                }
                (left, Some(build.to_string()))
            }
            None => (raw, None),
        };

        let (core, prerelease_str) = match without_build.split_once('-') {
            Some((left, pre)) => (left, Some(pre)),
            None => (without_build, None),
        };

        let mut parts = core.split('.');
        let major = parse_semver_numeric(parts.next()?)?;
        let minor = parse_semver_numeric(parts.next()?)?;
        let patch = parse_semver_numeric(parts.next()?)?;
        if parts.next().is_some() {
            return None;
        }

        let prerelease = match prerelease_str {
            None => Vec::new(),
            Some(pre) => {
                if pre.is_empty() {
                    return None;
                }
                let mut idents = Vec::new();
                for seg in pre.split('.') {
                    if seg.is_empty()
                        || !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    {
                        return None;
                    }
                    if seg.bytes().all(|b| b.is_ascii_digit()) {
                        let num = parse_semver_numeric(seg)?;
                        idents.push(PrereleaseIdent::Numeric(num));
                    } else {
                        idents.push(PrereleaseIdent::AlphaNumeric(seg.to_string()));
                    }
                }
                idents
            }
        };

        Some(Self {
            major,
            minor,
            patch,
            prerelease,
            build_metadata,
        })
    }
}

fn parse_semver_numeric(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if s.len() > 1 && s.starts_with('0') {
        return None;
    }
    s.parse::<u64>().ok()
}

fn is_valid_build_metadata(raw: &str) -> bool {
    if raw.is_empty() {
        return false;
    }
    raw.split('.')
        .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

/// Injectable clock for passive update cadence and rate-limit testing.
pub trait UpdateClock: Send + Sync {
    /// Returns the current Unix timestamp in seconds.
    fn now_unix_secs(&self) -> i64;
}

/// Production [`UpdateClock`] backed by [`SystemTime::now`].
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemUpdateClock;

impl UpdateClock for SystemUpdateClock {
    fn now_unix_secs(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    }
}

/// Persisted state for the passive once-daily GitHub Releases check.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCheckState {
    #[serde(default)]
    pub last_checked_at_unix: Option<i64>,
    #[serde(default)]
    pub last_attempt_at_unix: Option<i64>,
    #[serde(default)]
    pub etag: Option<String>,
    #[serde(default)]
    pub checked_url: Option<String>,
    #[serde(default)]
    pub checked_include_prereleases: Option<bool>,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub release_tag: Option<String>,
    #[serde(default)]
    pub release_url: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub rate_limited_until_unix: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
}

/// Injectable persistence store for [`UpdateCheckState`].
pub trait UpdateStateStore: Send + Sync {
    fn load(&self) -> Result<UpdateCheckState>;
    fn save(&self, state: &UpdateCheckState) -> Result<()>;
}

/// Thread-safe in-memory [`UpdateStateStore`] for tests and ephemeral runs.
#[derive(Debug, Default)]
pub struct InMemoryUpdateStateStore {
    state: Mutex<UpdateCheckState>,
}

impl InMemoryUpdateStateStore {
    pub fn new(initial: UpdateCheckState) -> Self {
        Self {
            state: Mutex::new(initial),
        }
    }
}

impl UpdateStateStore for InMemoryUpdateStateStore {
    fn load(&self) -> Result<UpdateCheckState> {
        self.state
            .lock()
            .map(|g| g.clone())
            .map_err(|_| DriveError::StorageDb("update state mutex poisoned".to_string()))
    }

    fn save(&self, state: &UpdateCheckState) -> Result<()> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| DriveError::StorageDb("update state mutex poisoned".to_string()))?;
        *guard = state.clone();
        Ok(())
    }
}

/// Atomic `0600` JSON file [`UpdateStateStore`] stored under the cache tier
/// (e.g. `$XDG_CACHE_HOME/outpost-drive/update_check.json`).
#[derive(Debug, Clone)]
pub struct FileUpdateStateStore {
    path: PathBuf,
}

impl FileUpdateStateStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl UpdateStateStore for FileUpdateStateStore {
    fn load(&self) -> Result<UpdateCheckState> {
        let raw = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(UpdateCheckState::default());
            }
            Err(source) => {
                return Err(DriveError::Io {
                    path: self.path.clone(),
                    source,
                });
            }
        };
        serde_json::from_slice(&raw).map_err(|e| {
            DriveError::InvalidResponse(format!(
                "corrupt update check state at {}: {e}",
                self.path.display()
            ))
        })
    }

    fn save(&self, state: &UpdateCheckState) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            ensure_private_dir(parent)?;
        }
        let encoded = serde_json::to_vec_pretty(state).map_err(|e| {
            DriveError::InvalidConfig(format!("failed to serialize update check state: {e}"))
        })?;
        let tmp_name = format!(
            ".{}.tmp.{}",
            self.path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("update_check.json"),
            uuid::Uuid::new_v4().simple()
        );
        let tmp_path = self.path.with_file_name(tmp_name);

        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path).map_err(|source| DriveError::Io {
            path: tmp_path.clone(),
            source,
        })?;
        if let Err(source) = f.write_all(&encoded).and_then(|()| f.sync_all()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(DriveError::Io {
                path: tmp_path,
                source,
            });
        }
        drop(f);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(source) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
                let _ = fs::remove_file(&tmp_path);
                return Err(DriveError::Io {
                    path: tmp_path,
                    source,
                });
            }
        }

        if let Err(source) = fs::rename(&tmp_path, &self.path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(DriveError::Io {
                path: self.path.clone(),
                source,
            });
        }
        Ok(())
    }
}

/// Configuration for [`UpdateChecker`].
#[derive(Debug, Clone)]
pub struct UpdateCheckerConfig {
    /// GitHub Releases API endpoint URL (injectable for tests; HTTPS-only except loopback HTTP).
    pub releases_url: String,
    /// Installed Outpost Drive client version (defaults to `CARGO_PKG_VERSION`).
    pub current_version: DriveVersion,
    /// Minimum interval between automatic GitHub checks (default: 24 hours).
    pub check_interval_secs: u64,
    /// Whether prerelease `drive-vX.Y.Z-...` tags should be considered updates (default: `false`).
    pub include_prereleases: bool,
    /// Optional custom PEM CA certificate for HTTPS test servers.
    pub ca_cert_path: Option<PathBuf>,
}

impl Default for UpdateCheckerConfig {
    fn default() -> Self {
        let current_version =
            DriveVersion::parse_app_version(env!("CARGO_PKG_VERSION")).unwrap_or(DriveVersion {
                major: 0,
                minor: 1,
                patch: 0,
                prerelease: Vec::new(),
                build_metadata: None,
            });
        Self {
            releases_url: DEFAULT_GITHUB_RELEASES_URL.to_string(),
            current_version,
            check_interval_secs: DEFAULT_UPDATE_CHECK_INTERVAL_SECS,
            include_prereleases: false,
            ca_cert_path: None,
        }
    }
}

/// Runtime inputs governing whether an automatic passive update check is permitted.
#[derive(Debug, Clone)]
pub struct UpdateCheckContext<'a> {
    /// Whether an Outpost Drive account is currently signed in.
    pub signed_in: bool,
    /// Most recently fetched `GET /api/v1/me/capabilities` response, or `None` if unknown.
    pub capabilities: Option<&'a CapabilitiesResponse>,
    /// Local user preferences (`updates.check_enabled`, opt-out default `true`).
    pub local_config: &'a UpdatesConfig,
}

/// Outcome of evaluating the local + Instance outside-calls gates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateCheckGate {
    Allowed,
    DisabledByUser,
    SkippedSignedOut,
    SkippedCapabilitiesUnknown,
    DisabledByInstance,
}

/// Evaluates whether an automatic GitHub Releases update check is permitted without
/// performing any network I/O.
pub fn evaluate_update_check_gate(ctx: &UpdateCheckContext<'_>) -> UpdateCheckGate {
    if !ctx.local_config.check_enabled {
        return UpdateCheckGate::DisabledByUser;
    }
    if !ctx.signed_in {
        return UpdateCheckGate::SkippedSignedOut;
    }
    let Some(caps) = ctx.capabilities else {
        return UpdateCheckGate::SkippedCapabilitiesUnknown;
    };
    if !caps.allows_external_lookups() {
        return UpdateCheckGate::DisabledByInstance;
    }
    UpdateCheckGate::Allowed
}

/// Passive update-check state consumed by the CLI, Omarchy plugin, and Offline Manager UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStatusKind {
    UpToDate,
    UpdateAvailable,
    DisabledByUser,
    DisabledByInstance,
    SkippedSignedOut,
    SkippedCapabilitiesUnknown,
    NotCheckedYet,
    RateLimited,
    CheckFailed,
}

/// Structured result of the passive once-daily GitHub Releases update check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateStatus {
    pub state: UpdateStatusKind,
    pub current_version: String,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub release_tag: Option<String>,
    #[serde(default)]
    pub release_url: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub last_checked_at_unix: Option<i64>,
    #[serde(default)]
    pub next_check_after_unix: Option<i64>,
    pub check_enabled_locally: bool,
    #[serde(default)]
    pub allowed_by_instance: Option<bool>,
    #[serde(default)]
    pub notice_headline: Option<String>,
    #[serde(default)]
    pub notice_detail: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum GitHubReleasesPayload {
    List(Vec<GitHubRelease>),
    Single(Box<GitHubRelease>),
}

/// Passive, zero-telemetry, package-manager-respectful GitHub Releases update checker.
pub struct UpdateChecker {
    http: Client,
    config: UpdateCheckerConfig,
    base_url: Url,
    clock: Arc<dyn UpdateClock>,
    store: Arc<dyn UpdateStateStore>,
    /// Serializes concurrent in-process `check_if_due` calls so duplicate requests
    /// are never sent simultaneously.
    check_lock: tokio::sync::Mutex<()>,
    /// In-memory state fallback so unwritable cache directories never cause
    /// repeated unthrottled requests.
    fallback_state: Mutex<Option<UpdateCheckState>>,
}

impl UpdateChecker {
    /// Creates an `UpdateChecker` with the given config, clock, and state store.
    pub fn new(
        config: UpdateCheckerConfig,
        clock: Arc<dyn UpdateClock>,
        store: Arc<dyn UpdateStateStore>,
    ) -> Result<Self> {
        let parsed_url = validate_releases_url(&config.releases_url)?;
        let tls_config = build_tls_client_config(config.ca_cert_path.as_deref())?;

        let mut default_headers = HeaderMap::new();
        default_headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/vnd.github+json"),
        );
        default_headers.insert(
            reqwest::header::HeaderName::from_static("x-github-api-version"),
            HeaderValue::from_static("2022-11-28"),
        );

        let mut builder = Client::builder()
            .use_preconfigured_tls(tls_config)
            .default_headers(default_headers)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(UPDATE_CONNECT_TIMEOUT)
            .timeout(UPDATE_REQUEST_TIMEOUT)
            .user_agent(ZERO_TELEMETRY_USER_AGENT);

        if parsed_url.scheme() == "http" {
            builder = builder.no_proxy();
        }

        let http = builder.build()?;
        Ok(Self {
            http,
            config,
            base_url: parsed_url,
            clock,
            store,
            check_lock: tokio::sync::Mutex::new(()),
            fallback_state: Mutex::new(None),
        })
    }

    /// Returns the checker's configuration.
    pub fn config(&self) -> &UpdateCheckerConfig {
        &self.config
    }

    fn load_state(&self) -> UpdateCheckState {
        let fallback = self.fallback_state.lock().ok().and_then(|g| g.clone());
        match self.store.load() {
            Ok(disk) => match fallback {
                Some(mem) if state_recency(&mem) > state_recency(&disk) => mem,
                _ => disk,
            },
            Err(_) => fallback.unwrap_or_default(),
        }
    }

    fn persist_state(&self, state: &UpdateCheckState) {
        if let Ok(mut guard) = self.fallback_state.lock() {
            *guard = Some(state.clone());
        }
        let _ = self.store.save(state);
    }

    fn config_matches_state(&self, state: &UpdateCheckState) -> bool {
        let url_ok = state
            .checked_url
            .as_deref()
            .is_none_or(|u| u == self.config.releases_url);
        let pre_ok = state
            .checked_include_prereleases
            .is_none_or(|p| p == self.config.include_prereleases);
        url_ok && pre_ok
    }

    /// Reads the current cached [`UpdateStatus`] without performing any network request.
    pub fn current_status(&self, ctx: &UpdateCheckContext<'_>) -> UpdateStatus {
        let gate = evaluate_update_check_gate(ctx);
        let state = self.load_state();
        let now = self.clock.now_unix_secs();
        self.build_status(ctx, gate, &state, now)
    }

    /// Runs the passive once-daily GitHub Releases check if permitted by both local
    /// config and `Instance` capabilities and if the daily cadence (or rate-limit
    /// backoff) allows it.
    ///
    /// Never downloads binaries, never sends telemetry, and handles offline / rate-limit
    /// / malformed responses gracefully without returning a fatal error.
    pub async fn check_if_due(&self, ctx: &UpdateCheckContext<'_>) -> UpdateStatus {
        let gate = evaluate_update_check_gate(ctx);
        if gate != UpdateCheckGate::Allowed {
            let state = self.load_state();
            let now = self.clock.now_unix_secs();
            return self.build_status(ctx, gate, &state, now);
        }

        let _guard = self.check_lock.lock().await;
        let mut state = self.load_state();
        let now = self.clock.now_unix_secs();

        // If the configured releases URL or prerelease policy changed, invalidate the
        // cached ETag and cadence timestamp so the new target is checked cleanly.
        if !self.config_matches_state(&state) {
            state.etag = None;
            state.last_checked_at_unix = None;
            state.last_attempt_at_unix = None;
            state.rate_limited_until_unix = None;
        }

        // Respect active rate-limit backoff (bounded against backwards clock jumps).
        if active_rate_limit_until(now, state.rate_limited_until_unix).is_some() {
            return self.build_status(ctx, gate, &state, now);
        }

        // Enforce strict once-daily cadence across BOTH successful checks and failed
        // attempts so transient server/network/parse errors never spam GitHub.
        if let Some(last) = latest_attempt_timestamp(&state) {
            if now.abs_diff(last) < self.config.check_interval_secs {
                return self.build_status(ctx, gate, &state, now);
            }
        }

        let mut next_url: Option<Url> = Some(self.base_url.clone());
        let mut page_one_etag: Option<String> = None;
        let mut best_release: Option<(DriveVersion, String, String, Option<String>)> = None;

        for page_idx in 0..MAX_GITHUB_RELEASE_PAGES {
            let Some(page_url) = next_url.take() else {
                break;
            };

            let mut req = self.http.get(page_url.clone());
            if page_idx == 0 {
                if let Some(etag) = state
                    .etag
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if let Ok(val) = HeaderValue::from_str(etag) {
                        req = req.header(IF_NONE_MATCH, val);
                    }
                }
            }

            let resp = match req.send().await {
                Ok(r) => r,
                Err(err) => {
                    state.last_attempt_at_unix = Some(now);
                    state.checked_url = Some(self.config.releases_url.clone());
                    state.checked_include_prereleases = Some(self.config.include_prereleases);
                    state.rate_limited_until_unix = None;
                    state.last_error = Some(format!("update check unavailable: {err}"));
                    self.persist_state(&state);
                    return self.build_status(ctx, gate, &state, now);
                }
            };

            let status = resp.status();
            if page_idx == 0 && status == StatusCode::NOT_MODIFIED {
                state.last_checked_at_unix = Some(now);
                state.last_attempt_at_unix = Some(now);
                state.checked_url = Some(self.config.releases_url.clone());
                state.checked_include_prereleases = Some(self.config.include_prereleases);
                state.rate_limited_until_unix = None;
                state.last_error = None;
                self.persist_state(&state);
                return self.build_status(ctx, gate, &state, now);
            }

            if is_github_rate_limited(&resp) {
                let until = compute_rate_limit_until(now, resp.headers());
                state.rate_limited_until_unix = Some(until);
                state.checked_url = Some(self.config.releases_url.clone());
                state.checked_include_prereleases = Some(self.config.include_prereleases);
                state.last_error = Some(format!(
                    "GitHub Releases API rate limit reached (HTTP {})",
                    status.as_u16()
                ));
                self.persist_state(&state);
                return self.build_status(ctx, gate, &state, now);
            }

            if !status.is_success() {
                state.last_attempt_at_unix = Some(now);
                state.checked_url = Some(self.config.releases_url.clone());
                state.checked_include_prereleases = Some(self.config.include_prereleases);
                state.rate_limited_until_unix = None;
                state.last_error = Some(format!(
                    "GitHub Releases API returned HTTP {}",
                    status.as_u16()
                ));
                self.persist_state(&state);
                return self.build_status(ctx, gate, &state, now);
            }

            if page_idx == 0 {
                page_one_etag = resp
                    .headers()
                    .get(ETAG)
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
            }
            let link_next = parse_next_link_url(resp.headers(), &self.base_url);

            let body = match read_bounded_body(resp, MAX_GITHUB_RESPONSE_BYTES).await {
                Ok(bytes) => bytes,
                Err(msg) => {
                    state.last_attempt_at_unix = Some(now);
                    state.checked_url = Some(self.config.releases_url.clone());
                    state.checked_include_prereleases = Some(self.config.include_prereleases);
                    state.rate_limited_until_unix = None;
                    state.last_error = Some(msg);
                    self.persist_state(&state);
                    return self.build_status(ctx, gate, &state, now);
                }
            };

            let payload: GitHubReleasesPayload = match serde_json::from_slice(&body) {
                Ok(p) => p,
                Err(err) => {
                    state.last_attempt_at_unix = Some(now);
                    state.checked_url = Some(self.config.releases_url.clone());
                    state.checked_include_prereleases = Some(self.config.include_prereleases);
                    state.rate_limited_until_unix = None;
                    state.last_error = Some(format!("invalid GitHub Releases JSON: {err}"));
                    self.persist_state(&state);
                    return self.build_status(ctx, gate, &state, now);
                }
            };

            let releases = match payload {
                GitHubReleasesPayload::List(list) => list,
                GitHubReleasesPayload::Single(one) => vec![*one],
            };

            if let Some((ver, rel)) =
                select_latest_drive_release(&releases, self.config.include_prereleases)
            {
                let tag = ver.release_tag();
                let release_url = sanitize_release_html_url(rel.html_url.as_deref(), &tag);
                let published_at = rel
                    .published_at
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                match &best_release {
                    Some((best_ver, _, _, _)) if &ver <= best_ver => {}
                    _ => best_release = Some((ver, tag, release_url, published_at)),
                }
                // GitHub lists releases newest-first; once a page contains a valid
                // `drive-v*` release we don't need to fetch older pages.
                break;
            }

            if releases.is_empty() {
                break;
            }
            next_url = link_next;
        }

        state.last_checked_at_unix = Some(now);
        state.last_attempt_at_unix = Some(now);
        state.checked_url = Some(self.config.releases_url.clone());
        state.checked_include_prereleases = Some(self.config.include_prereleases);
        state.etag = page_one_etag;
        state.rate_limited_until_unix = None;
        state.last_error = None;

        if let Some((ver, tag, release_url, published_at)) = best_release {
            state.latest_version = Some(ver.to_string());
            state.release_tag = Some(tag);
            state.release_url = Some(release_url);
            state.published_at = published_at;
        }
        // If no `drive-v*` release appeared on the scanned pages (for example,
        // many newer server/mobile releases pushed Drive releases past the scan
        // window), preserve any previously cached `latest_version` instead of
        // falsely clearing a known update.

        self.persist_state(&state);
        self.build_status(ctx, gate, &state, now)
    }

    fn build_status(
        &self,
        ctx: &UpdateCheckContext<'_>,
        gate: UpdateCheckGate,
        state: &UpdateCheckState,
        now: i64,
    ) -> UpdateStatus {
        let allowed_by_instance = if ctx.signed_in {
            ctx.capabilities
                .map(CapabilitiesResponse::allows_external_lookups)
        } else {
            None
        };

        let current_version = self.config.current_version.to_string();

        // When disabled by user or Instance, or signed out / capabilities unknown,
        // suppress passive GitHub update banners cleanly.
        let suppressed_kind = match gate {
            UpdateCheckGate::Allowed => None,
            UpdateCheckGate::DisabledByUser => Some(UpdateStatusKind::DisabledByUser),
            UpdateCheckGate::SkippedSignedOut => Some(UpdateStatusKind::SkippedSignedOut),
            UpdateCheckGate::SkippedCapabilitiesUnknown => {
                Some(UpdateStatusKind::SkippedCapabilitiesUnknown)
            }
            UpdateCheckGate::DisabledByInstance => Some(UpdateStatusKind::DisabledByInstance),
        };
        if let Some(kind) = suppressed_kind {
            return UpdateStatus {
                state: kind,
                current_version,
                latest_version: None,
                release_tag: None,
                release_url: None,
                published_at: None,
                last_checked_at_unix: state.last_checked_at_unix,
                next_check_after_unix: None,
                check_enabled_locally: ctx.local_config.check_enabled,
                allowed_by_instance,
                notice_headline: None,
                notice_detail: None,
                last_error: None,
            };
        }

        let latest_parsed = state
            .latest_version
            .as_deref()
            .and_then(DriveVersion::parse_app_version);
        let has_newer = latest_parsed
            .as_ref()
            .is_some_and(|latest| latest > &self.config.current_version);
        let active_rl = active_rate_limit_until(now, state.rate_limited_until_unix);

        // Preserve any previously discovered newer version even if a subsequent
        // daily refresh hits a transient failure or rate limit; surface the error
        // alongside in `last_error` so `current_status()` and `check_if_due()`
        // always agree.
        let kind = if has_newer {
            UpdateStatusKind::UpdateAvailable
        } else if active_rl.is_some() {
            UpdateStatusKind::RateLimited
        } else if state.last_error.is_some()
            && state
                .last_attempt_at_unix
                .is_some_and(|a| state.last_checked_at_unix.is_none_or(|c| a >= c))
        {
            UpdateStatusKind::CheckFailed
        } else if state.last_checked_at_unix.is_none() {
            UpdateStatusKind::NotCheckedYet
        } else {
            UpdateStatusKind::UpToDate
        };

        let interval_i64 = i64::try_from(self.config.check_interval_secs).unwrap_or(i64::MAX);
        let next_check_after_unix = if let Some(until) = active_rl {
            Some(until)
        } else {
            latest_attempt_timestamp(state).map(|last| last.saturating_add(interval_i64))
        };

        let (notice_headline, notice_detail) = if kind == UpdateStatusKind::UpdateAvailable {
            let latest_str = state.latest_version.as_deref().unwrap_or("newer");
            (
                Some("Update Outpost Drive".to_string()),
                Some(format!(
                    "Outpost Drive {latest_str} is available (installed: {current_version}). Update using your package manager."
                )),
            )
        } else {
            (None, None)
        };

        UpdateStatus {
            state: kind,
            current_version,
            latest_version: state.latest_version.clone(),
            release_tag: state.release_tag.clone(),
            release_url: state.release_url.clone(),
            published_at: state.published_at.clone(),
            last_checked_at_unix: state.last_checked_at_unix,
            next_check_after_unix,
            check_enabled_locally: ctx.local_config.check_enabled,
            allowed_by_instance,
            notice_headline,
            notice_detail,
            last_error: state.last_error.clone(),
        }
    }
}

fn state_recency(state: &UpdateCheckState) -> i64 {
    state
        .last_attempt_at_unix
        .into_iter()
        .chain(state.last_checked_at_unix)
        .chain(state.rate_limited_until_unix)
        .max()
        .unwrap_or(i64::MIN)
}

fn latest_attempt_timestamp(state: &UpdateCheckState) -> Option<i64> {
    match (state.last_checked_at_unix, state.last_attempt_at_unix) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

/// Returns `Some(until)` only when `until` is in the future and within the maximum
/// backoff window (preventing a backwards clock correction from stalling checks).
fn active_rate_limit_until(now: i64, until: Option<i64>) -> Option<i64> {
    let u = until?;
    if now < u && u.saturating_sub(now) <= MAX_RATE_LIMIT_BACKOFF_SECS {
        Some(u)
    } else {
        None
    }
}

/// Extracts a safe same-origin `rel="next"` pagination URL from an RFC 8288 `Link` header.
fn parse_next_link_url(headers: &HeaderMap, base: &Url) -> Option<Url> {
    for val in headers.get_all("link") {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for part in raw.split(',') {
            let mut segments = part.split(';');
            let Some(url_part) = segments.next().map(str::trim) else {
                continue;
            };
            let is_next = segments.any(|param| {
                let trimmed = param.trim();
                trimmed.eq_ignore_ascii_case("rel=\"next\"")
                    || trimmed.eq_ignore_ascii_case("rel=next")
            });
            if !is_next {
                continue;
            }
            let Some(inner) = url_part.strip_prefix('<').and_then(|s| s.strip_suffix('>')) else {
                continue;
            };
            let Ok(candidate) = validate_releases_url(inner) else {
                continue;
            };
            // Restrict pagination strictly to the same origin (scheme, host, port).
            if candidate.scheme() == base.scheme()
                && candidate.host_str() == base.host_str()
                && candidate.port_or_known_default() == base.port_or_known_default()
            {
                return Some(candidate);
            }
        }
    }
    None
}

fn validate_releases_url(raw: &str) -> Result<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DriveError::InvalidConfig(
            "update releases URL must not be empty".to_string(),
        ));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|e| DriveError::InvalidConfig(format!("invalid update releases URL: {e}")))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(DriveError::InvalidConfig(
            "embedded credentials are not allowed in update releases URL".to_string(),
        ));
    }
    if parsed.fragment().is_some() {
        return Err(DriveError::InvalidConfig(
            "fragments are not allowed in update releases URL".to_string(),
        ));
    }
    let host = parsed.host().ok_or_else(|| {
        DriveError::InvalidConfig("update releases URL must include a host".to_string())
    })?;
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback_dev_host(&host) => Ok(parsed),
        "http" => Err(DriveError::InvalidConfig(format!(
            "HTTPS is required for update releases URL host {host}"
        ))),
        other => Err(DriveError::InvalidConfig(format!(
            "unsupported scheme {other:?} for update releases URL"
        ))),
    }
}

fn select_latest_drive_release(
    releases: &[GitHubRelease],
    include_prereleases: bool,
) -> Option<(DriveVersion, &GitHubRelease)> {
    let mut best: Option<(DriveVersion, &GitHubRelease)> = None;
    for release in releases {
        if release.draft {
            continue;
        }
        let Some(version) = DriveVersion::parse_release_tag(&release.tag_name) else {
            continue;
        };
        if !include_prereleases && (release.prerelease || version.is_prerelease()) {
            continue;
        }
        match &best {
            Some((best_ver, _)) if &version <= best_ver => {}
            _ => best = Some((version, release)),
        }
    }
    best
}

fn sanitize_release_html_url(raw: Option<&str>, tag: &str) -> String {
    let fallback = format!("{GITHUB_RELEASE_TAG_BASE_URL}{tag}");
    let Some(candidate) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return fallback;
    };
    let Ok(parsed) = Url::parse(candidate) else {
        return fallback;
    };
    let path_lower = parsed.path().to_ascii_lowercase();
    if parsed.scheme() == "https"
        && parsed.host_str() == Some("github.com")
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && path_lower.starts_with("/tumbleweedlabs/outpost/")
    {
        candidate.to_string()
    } else {
        fallback
    }
}

fn is_github_rate_limited(resp: &reqwest::Response) -> bool {
    let status = resp.status();
    if status == StatusCode::TOO_MANY_REQUESTS {
        return true;
    }
    if status == StatusCode::FORBIDDEN {
        if resp.headers().get("retry-after").is_some() {
            return true;
        }
        if resp
            .headers()
            .get("x-ratelimit-remaining")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            == Some("0")
        {
            return true;
        }
    }
    false
}

fn compute_rate_limit_until(now: i64, headers: &HeaderMap) -> i64 {
    let min_until = now.saturating_add(MIN_RATE_LIMIT_BACKOFF_SECS);
    let max_until = now.saturating_add(MAX_RATE_LIMIT_BACKOFF_SECS);

    if let Some(secs) = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|&s| s > 0)
    {
        return now.saturating_add(secs).clamp(min_until, max_until);
    }

    if let Some(reset_unix) = headers
        .get("x-ratelimit-reset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok())
    {
        return reset_unix.clamp(min_until, max_until);
    }

    now.saturating_add(DEFAULT_RATE_LIMIT_BACKOFF_SECS)
        .clamp(min_until, max_until)
}

async fn read_bounded_body(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> std::result::Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("failed to read GitHub Releases response: {e}"))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "GitHub Releases response exceeded maximum size of {max_bytes} bytes"
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Named Outpost Drive capabilities advertised on `/api/v1/meta` and `/api/v1/me/capabilities`
/// paired with their minimum Outpost server version for `"Needs Outpost server X or later"` copy.
pub const DRIVE_CAPABILITY_MIN_VERSIONS: &[(&str, &str)] = &[
    ("drive_oauth", MIN_DRIVE_SERVER_VERSION),
    ("drive_recursive_list", MIN_DRIVE_SERVER_VERSION),
    ("drive_mutation_preconditions", MIN_DRIVE_SERVER_VERSION),
    ("drive_device_attribution", MIN_DRIVE_SERVER_VERSION),
    ("drive_content_sha256", MIN_DRIVE_SERVER_VERSION),
];

/// Formats the canonical ADR-0037 notice copy: `"Needs Outpost server X or later"`.
pub fn format_needs_outpost_server(min_server_version: &str) -> String {
    let trimmed = min_server_version.trim();
    if trimmed.is_empty() {
        "Needs a newer Outpost server".to_string()
    } else {
        format!("Needs Outpost server {trimmed} or later")
    }
}

/// Structured notice for one named capability absent from the `Instance`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MissingCapabilityNotice {
    pub capability: String,
    pub required_server_version: String,
    /// Exact ADR-0037 copy: `"Needs Outpost server X or later"`.
    pub message: String,
}

/// Server compatibility state evaluated from `GET /api/v1/meta` or HTTP `426 app_too_old`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompatibilityState {
    Unknown,
    Compatible,
    UpdateRecommended,
    ClientTooOld,
    ServerTooOld,
}

/// Structured server compatibility status for CLI, Omarchy plugin, and Offline Manager UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompatibilityStatus {
    pub state: CompatibilityState,
    /// `true` when sync must pause due to incompatibility (`ClientTooOld` or `ServerTooOld`).
    /// Never wipes local credentials, caches, or `Pending Changes`.
    pub sync_paused: bool,
    pub client_protocol_revision: u32,
    #[serde(default)]
    pub server_protocol_revision: Option<u32>,
    #[serde(default)]
    pub min_drive_protocol_revision: Option<u32>,
    #[serde(default)]
    pub warn_drive_protocol_revision: Option<u32>,
    #[serde(default)]
    pub server_version: Option<String>,
    #[serde(default)]
    pub minimum_server_version: Option<String>,
    #[serde(default)]
    pub headline: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub missing_capabilities: Vec<MissingCapabilityNotice>,
}

impl CompatibilityStatus {
    /// Unknown compatibility state (e.g. while signed out or before `/api/v1/meta` is fetched).
    pub fn unknown(client_protocol_revision: u32) -> Self {
        Self {
            state: CompatibilityState::Unknown,
            sync_paused: false,
            client_protocol_revision,
            server_protocol_revision: None,
            min_drive_protocol_revision: None,
            warn_drive_protocol_revision: None,
            server_version: None,
            minimum_server_version: None,
            headline: None,
            detail: None,
            missing_capabilities: Vec::new(),
        }
    }

    /// Evaluates compatibility from `GET /api/v1/meta` and this client's Drive protocol revision.
    pub fn from_meta(meta: &InstanceMeta, client_protocol_revision: u32) -> Self {
        let eval = meta.evaluate_compatibility(client_protocol_revision);
        let missing_capabilities = Self::evaluate_missing_capabilities(&meta.capabilities);
        let server_version = Some(meta.server_version.clone());

        match eval {
            ProtocolCompatibility::Compatible => Self {
                state: CompatibilityState::Compatible,
                sync_paused: false,
                client_protocol_revision,
                server_protocol_revision: Some(meta.drive_protocol_revision),
                min_drive_protocol_revision: Some(meta.min_drive_protocol_revision),
                warn_drive_protocol_revision: Some(meta.warn_drive_protocol_revision),
                server_version,
                minimum_server_version: None,
                headline: None,
                detail: None,
                missing_capabilities,
            },
            ProtocolCompatibility::UpdateRecommended {
                client_revision,
                warn_revision,
                server_revision,
            } => Self {
                state: CompatibilityState::UpdateRecommended,
                sync_paused: false,
                client_protocol_revision: client_revision,
                server_protocol_revision: Some(server_revision),
                min_drive_protocol_revision: Some(meta.min_drive_protocol_revision),
                warn_drive_protocol_revision: Some(warn_revision),
                server_version,
                minimum_server_version: None,
                headline: Some("Update Outpost Drive".to_string()),
                detail: Some(format!(
                    "This version of Outpost Drive will soon need an update for this Instance (client revision {client_revision}, recommended >= {warn_revision}). Update using your package manager."
                )),
                missing_capabilities,
            },
            ProtocolCompatibility::TooOld {
                client_revision,
                min_revision,
                server_revision,
            } => Self {
                state: CompatibilityState::ClientTooOld,
                sync_paused: true,
                client_protocol_revision: client_revision,
                server_protocol_revision: Some(server_revision),
                min_drive_protocol_revision: Some(min_revision),
                warn_drive_protocol_revision: Some(meta.warn_drive_protocol_revision),
                server_version,
                minimum_server_version: None,
                headline: Some("Update Outpost Drive".to_string()),
                detail: Some(format!(
                    "This version of Outpost Drive is too old for this Instance (requires protocol revision >= {min_revision}). Sync is paused; your local files and Pending Changes are untouched."
                )),
                missing_capabilities,
            },
            ProtocolCompatibility::ServerTooOld => {
                let needs_msg = format_needs_outpost_server(MIN_DRIVE_SERVER_VERSION);
                Self {
                    state: CompatibilityState::ServerTooOld,
                    sync_paused: true,
                    client_protocol_revision,
                    server_protocol_revision: (meta.drive_protocol_revision > 0)
                        .then_some(meta.drive_protocol_revision),
                    min_drive_protocol_revision: (meta.min_drive_protocol_revision > 0)
                        .then_some(meta.min_drive_protocol_revision),
                    warn_drive_protocol_revision: (meta.warn_drive_protocol_revision > 0)
                        .then_some(meta.warn_drive_protocol_revision),
                    server_version,
                    minimum_server_version: Some(MIN_DRIVE_SERVER_VERSION.to_string()),
                    headline: Some(needs_msg.clone()),
                    detail: Some(format!(
                        "This Instance does not support Outpost Drive yet ({needs_msg}). Sync is paused until your Instance Admin updates Outpost."
                    )),
                    missing_capabilities,
                }
            }
        }
    }

    /// Constructs a blocking `ClientTooOld` status directly from an HTTP `426 app_too_old`
    /// refusal (`DriveError::ProtocolTooOld`), preserving all local files and `Pending Changes`.
    pub fn from_protocol_too_old(
        client_protocol_revision: u32,
        min_revision: u32,
        server_message: Option<&str>,
    ) -> Self {
        let base_msg = server_message
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                if min_revision > 0 {
                    format!(
                        "Outpost Drive protocol revision is no longer supported (server requires revision >= {min_revision})."
                    )
                } else {
                    "Outpost Drive protocol revision is no longer supported.".to_string()
                }
            });
        let sep = if base_msg.ends_with(['.', '!', '?']) {
            " "
        } else {
            ". "
        };
        let detail = format!(
            "{base_msg}{sep}Sync is paused; your local files and Pending Changes are untouched."
        );
        Self {
            state: CompatibilityState::ClientTooOld,
            sync_paused: true,
            client_protocol_revision,
            server_protocol_revision: None,
            min_drive_protocol_revision: (min_revision > 0).then_some(min_revision),
            warn_drive_protocol_revision: None,
            server_version: None,
            minimum_server_version: None,
            headline: Some("Update Outpost Drive".to_string()),
            detail: Some(detail),
            missing_capabilities: Vec::new(),
        }
    }

    /// Converts [`DriveError::ProtocolTooOld`] into a blocking [`CompatibilityStatus`],
    /// returning `None` for all other errors.
    pub fn from_drive_error(client_protocol_revision: u32, err: &DriveError) -> Option<Self> {
        match err {
            DriveError::ProtocolTooOld {
                min_revision,
                message,
            } => Some(Self::from_protocol_too_old(
                client_protocol_revision,
                *min_revision,
                Some(message),
            )),
            _ => None,
        }
    }

    /// Evaluates which expected Outpost Drive capabilities are absent from `capabilities`
    /// and formats canonical `"Needs Outpost server X or later"` notices for each.
    pub fn evaluate_missing_capabilities(capabilities: &[String]) -> Vec<MissingCapabilityNotice> {
        DRIVE_CAPABILITY_MIN_VERSIONS
            .iter()
            .filter(|(cap, _)| !capabilities.iter().any(|c| c == cap))
            .map(|(cap, min_ver)| MissingCapabilityNotice {
                capability: (*cap).to_string(),
                required_server_version: (*min_ver).to_string(),
                message: format_needs_outpost_server(min_ver),
            })
            .collect()
    }
}

impl Default for CompatibilityStatus {
    fn default() -> Self {
        Self::unknown(DRIVE_PROTOCOL_REVISION)
    }
}

/// Visual severity for combined update and server compatibility banners.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeSeverity {
    None,
    Info,
    Warning,
    Blocking,
}

/// Combined structured update and server compatibility status for consumption by the
/// CLI (#1296), Omarchy plugin (#1299), and Offline Manager UI (#1300).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateAndCompatibilityStatus {
    pub compatibility: CompatibilityStatus,
    pub update: UpdateStatus,
    pub severity: NoticeSeverity,
    #[serde(default)]
    pub banner_headline: Option<String>,
    #[serde(default)]
    pub banner_detail: Option<String>,
    #[serde(default)]
    pub action_url: Option<String>,
}

impl UpdateAndCompatibilityStatus {
    /// Combines server compatibility state and passive update check state into a
    /// prioritized notice banner suitable for CLI, Omarchy, and Tauri UI rendering.
    pub fn from_parts(compatibility: CompatibilityStatus, update: UpdateStatus) -> Self {
        // Only point at a specific release tag URL when that release is actually
        // newer than the installed binary; otherwise fall back to the general
        // GitHub Releases page so update banners never link to the installed version
        // or omit an action link when passive checks are disabled.
        let newer_release_url = if update.state == UpdateStatusKind::UpdateAvailable {
            update.release_url.clone()
        } else {
            None
        };
        let update_action_url = Some(
            newer_release_url
                .clone()
                .unwrap_or_else(|| GITHUB_RELEASES_PAGE_URL.to_string()),
        );

        let (severity, banner_headline, banner_detail, action_url) = match compatibility.state {
            CompatibilityState::ClientTooOld => (
                NoticeSeverity::Blocking,
                compatibility
                    .headline
                    .clone()
                    .or_else(|| Some("Update Outpost Drive".to_string())),
                compatibility.detail.clone(),
                update_action_url,
            ),
            CompatibilityState::ServerTooOld => (
                NoticeSeverity::Blocking,
                compatibility
                    .headline
                    .clone()
                    .or_else(|| Some(format_needs_outpost_server(MIN_DRIVE_SERVER_VERSION))),
                compatibility.detail.clone(),
                None,
            ),
            CompatibilityState::UpdateRecommended => (
                NoticeSeverity::Warning,
                compatibility
                    .headline
                    .clone()
                    .or_else(|| Some("Update Outpost Drive".to_string())),
                compatibility.detail.clone(),
                update_action_url,
            ),
            CompatibilityState::Compatible | CompatibilityState::Unknown => {
                if update.state == UpdateStatusKind::UpdateAvailable {
                    (
                        NoticeSeverity::Info,
                        update
                            .notice_headline
                            .clone()
                            .or_else(|| Some("Update Outpost Drive".to_string())),
                        update.notice_detail.clone(),
                        newer_release_url,
                    )
                } else if let Some(first_missing) = compatibility.missing_capabilities.first() {
                    (
                        NoticeSeverity::Info,
                        Some(first_missing.message.clone()),
                        Some(format!(
                            "Some Outpost Drive features require a newer Instance ({}).",
                            first_missing.message
                        )),
                        None,
                    )
                } else {
                    (NoticeSeverity::None, None, None, None)
                }
            }
        };

        Self {
            compatibility,
            update,
            severity,
            banner_headline,
            banner_detail,
            action_url,
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::UpdatesConfig;
    use crate::http::CapabilitiesResponse;

    #[test]
    fn drive_version_parses_release_tags_and_compares_semver_strictly() {
        assert!(DriveVersion::parse_release_tag("v1.2.3").is_none());
        assert!(DriveVersion::parse_release_tag("mobile-v1.2.3").is_none());
        assert!(DriveVersion::parse_release_tag("drive-v01.2.3").is_none());
        assert!(DriveVersion::parse_release_tag("drive-v1.2").is_none());
        assert!(DriveVersion::parse_release_tag("drive-v1.2.3.4").is_none());
        assert!(DriveVersion::parse_release_tag("drive-v1.2.3-").is_none());
        assert!(DriveVersion::parse_release_tag("drive-v1.2.3+").is_none());

        let v010_rc1 = DriveVersion::parse_release_tag("drive-v0.1.0-rc.1").unwrap();
        let v010_rc2 = DriveVersion::parse_release_tag("drive-v0.1.0-rc.2").unwrap();
        let v010_rc10 = DriveVersion::parse_release_tag("drive-v0.1.0-rc.10").unwrap();
        let v010 = DriveVersion::parse_release_tag("drive-v0.1.0").unwrap();
        let v010_build = DriveVersion::parse_app_version("0.1.0+git.abc123").unwrap();
        let v020 = DriveVersion::parse_release_tag("drive-v0.2.0").unwrap();

        assert!(v010_rc1.is_prerelease());
        assert!(!v010.is_prerelease());
        assert!(v010_rc1 < v010_rc2);
        assert!(v010_rc2 < v010_rc10);
        assert!(v010_rc10 < v010);
        assert_eq!(v010, v010_build);
        assert!(v010 < v020);
        assert_eq!(v020.release_tag(), "drive-v0.2.0");
    }

    #[test]
    fn capabilities_outside_calls_gating_respects_external_lookups_and_successor_switches() {
        let allowed = CapabilitiesResponse {
            user_id: None,
            capabilities: vec!["external_lookups_preference".to_string()],
            features: serde_json::json!({ "external_lookups": true, "share_links": true }),
            drive: serde_json::json!({}),
            limits: serde_json::json!({ "share_max_lifetime_hours": 168 }),
        };
        assert!(allowed.allows_external_lookups());
        assert!(allowed.share_links_enabled());
        assert_eq!(allowed.share_max_lifetime_hours(), Some(168));

        let disabled_lookups = CapabilitiesResponse {
            user_id: None,
            capabilities: vec![],
            features: serde_json::json!({ "external_lookups": false }),
            drive: serde_json::json!({}),
            limits: serde_json::json!({}),
        };
        assert!(!disabled_lookups.allows_external_lookups());

        let disabled_successor = CapabilitiesResponse {
            user_id: None,
            capabilities: vec![],
            features: serde_json::json!({ "external_lookups": true, "external_calls": false }),
            drive: serde_json::json!({}),
            limits: serde_json::json!({}),
        };
        assert!(!disabled_successor.allows_external_lookups());

        let disabled_inverted = CapabilitiesResponse {
            user_id: None,
            capabilities: vec![],
            features: serde_json::json!({
                "external_lookups": true,
                "disable_optional_external_calls": true
            }),
            drive: serde_json::json!({}),
            limits: serde_json::json!({}),
        };
        assert!(!disabled_inverted.allows_external_lookups());

        let successor_only_enabled = CapabilitiesResponse {
            user_id: None,
            capabilities: vec![],
            features: serde_json::json!({ "external_calls": true }),
            drive: serde_json::json!({}),
            limits: serde_json::json!({}),
        };
        assert!(successor_only_enabled.allows_external_lookups());

        let empty_fail_closed = CapabilitiesResponse {
            user_id: None,
            capabilities: vec![],
            features: serde_json::json!({}),
            drive: serde_json::json!({}),
            limits: serde_json::json!({}),
        };
        assert!(!empty_fail_closed.allows_external_lookups());

        // Local UpdatesConfig defaults to opt-out enabled (true).
        let cfg: UpdatesConfig = serde_json::from_str("{}").unwrap();
        assert!(cfg.check_enabled);
        let opt_out: UpdatesConfig = serde_json::from_str(r#"{"check_enabled": false}"#).unwrap();
        assert!(!opt_out.check_enabled);
    }

    struct FakeClock {
        now: std::sync::atomic::AtomicI64,
    }

    impl FakeClock {
        fn new(initial: i64) -> Arc<Self> {
            Arc::new(Self {
                now: std::sync::atomic::AtomicI64::new(initial),
            })
        }

        fn advance(&self, secs: i64) {
            self.now
                .fetch_add(secs, std::sync::atomic::Ordering::SeqCst);
        }
    }

    impl UpdateClock for FakeClock {
        fn now_unix_secs(&self) -> i64 {
            self.now.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    struct MockReleaseServer {
        addr: std::net::SocketAddr,
        hit_count: Arc<std::sync::atomic::AtomicUsize>,
        captured_requests: Arc<Mutex<Vec<String>>>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl Drop for MockReleaseServer {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    type MockHttpResponse = (&'static str, Vec<(&'static str, &'static str)>, String);

    async fn spawn_mock_github_server(responses: Vec<MockHttpResponse>) -> MockReleaseServer {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hit_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let captured_requests = Arc::new(Mutex::new(Vec::new()));
        let hit_clone = Arc::clone(&hit_count);
        let reqs_clone = Arc::clone(&captured_requests);

        let handle = tokio::spawn(async move {
            let mut iter = responses.into_iter();
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                hit_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                reqs_clone
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());

                let (status_line, headers, body) =
                    iter.next()
                        .unwrap_or(("500 Internal Server Error", vec![], String::new()));
                let mut resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    resp.push_str(&format!("{k}: {v}\r\n"));
                }
                resp.push_str("\r\n");
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.write_all(body.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        MockReleaseServer {
            addr,
            hit_count,
            captured_requests,
            handle,
        }
    }

    fn caps_with_external_lookups(enabled: bool) -> CapabilitiesResponse {
        CapabilitiesResponse {
            user_id: None,
            capabilities: vec![
                "drive_oauth".to_string(),
                "external_lookups_preference".to_string(),
            ],
            features: serde_json::json!({ "external_lookups": enabled }),
            drive: serde_json::json!({}),
            limits: serde_json::json!({}),
        }
    }

    #[tokio::test]
    async fn passive_update_check_skips_network_when_signed_out_unknown_caps_opt_out_or_instance_disabled(
    ) {
        let server = spawn_mock_github_server(vec![]).await;
        let clock = FakeClock::new(1_800_000_000);
        let store = Arc::new(InMemoryUpdateStateStore::default());
        let checker = UpdateChecker::new(
            UpdateCheckerConfig {
                releases_url: format!(
                    "http://{}/repos/tumbleweedlabs/outpost/releases",
                    server.addr
                ),
                current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                ..Default::default()
            },
            clock,
            store,
        )
        .unwrap();

        let enabled_cfg = UpdatesConfig {
            check_enabled: true,
        };
        let disabled_cfg = UpdatesConfig {
            check_enabled: false,
        };
        let allowed_caps = caps_with_external_lookups(true);
        let denied_caps = caps_with_external_lookups(false);
        let denied_successor_caps = CapabilitiesResponse {
            user_id: None,
            capabilities: vec![],
            features: serde_json::json!({
                "external_lookups": true,
                "external_calls": false
            }),
            drive: serde_json::json!({}),
            limits: serde_json::json!({}),
        };

        // 1. Signed out -> skipped, 0 HTTP calls
        let s1 = checker
            .check_if_due(&UpdateCheckContext {
                signed_in: false,
                capabilities: Some(&allowed_caps),
                local_config: &enabled_cfg,
            })
            .await;
        assert_eq!(s1.state, UpdateStatusKind::SkippedSignedOut);
        assert_eq!(s1.allowed_by_instance, None);

        // 2. Signed in, capabilities unknown -> skipped, 0 HTTP calls
        let s2 = checker
            .check_if_due(&UpdateCheckContext {
                signed_in: true,
                capabilities: None,
                local_config: &enabled_cfg,
            })
            .await;
        assert_eq!(s2.state, UpdateStatusKind::SkippedCapabilitiesUnknown);
        assert_eq!(s2.allowed_by_instance, None);

        // 3. Local opt-out disabled -> skipped, 0 HTTP calls
        let s3 = checker
            .check_if_due(&UpdateCheckContext {
                signed_in: true,
                capabilities: Some(&allowed_caps),
                local_config: &disabled_cfg,
            })
            .await;
        assert_eq!(s3.state, UpdateStatusKind::DisabledByUser);
        assert!(!s3.check_enabled_locally);

        // 4. Instance features.external_lookups == false -> skipped, 0 HTTP calls
        let s4 = checker
            .check_if_due(&UpdateCheckContext {
                signed_in: true,
                capabilities: Some(&denied_caps),
                local_config: &enabled_cfg,
            })
            .await;
        assert_eq!(s4.state, UpdateStatusKind::DisabledByInstance);
        assert_eq!(s4.allowed_by_instance, Some(false));

        // 5. Successor global outside-calls switch off -> skipped, 0 HTTP calls
        let s5 = checker
            .check_if_due(&UpdateCheckContext {
                signed_in: true,
                capabilities: Some(&denied_successor_caps),
                local_config: &enabled_cfg,
            })
            .await;
        assert_eq!(s5.state, UpdateStatusKind::DisabledByInstance);
        assert_eq!(s5.allowed_by_instance, Some(false));

        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "zero external HTTP requests may fire when any gate denies"
        );
    }

    #[tokio::test]
    async fn passive_update_check_enforces_daily_cadence_zero_telemetry_semver_and_304() {
        let releases_body = serde_json::json!([
            {
                "tag_name": "v1.9.0",
                "draft": false,
                "prerelease": false,
                "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/v1.9.0"
            },
            {
                "tag_name": "mobile-v2.0.0",
                "draft": false,
                "prerelease": false,
                "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/mobile-v2.0.0"
            },
            {
                "tag_name": "drive-v0.11.0-rc.1",
                "draft": false,
                "prerelease": false,
                "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.11.0-rc.1"
            },
            {
                "tag_name": "drive-v0.12.0",
                "draft": true,
                "prerelease": false,
                "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.12.0"
            },
            {
                "tag_name": "drive-v0.2.0",
                "draft": false,
                "prerelease": false,
                "html_url": "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
                "published_at": "2026-11-01T00:00:00Z"
            },
            {
                "tag_name": "drive-v0.10.0",
                "draft": false,
                "prerelease": false,
                "html_url": "javascript:alert(1)",
                "published_at": "2026-12-20T00:00:00Z"
            }
        ])
        .to_string();

        let server = spawn_mock_github_server(vec![
            (
                "200 OK",
                vec![
                    ("Content-Type", "application/json"),
                    ("ETag", "\"rel-etag-1\""),
                ],
                releases_body,
            ),
            ("304 Not Modified", vec![], String::new()),
        ])
        .await;

        let clock = FakeClock::new(1_800_000_000);
        let store = Arc::new(InMemoryUpdateStateStore::default());
        let checker = UpdateChecker::new(
            UpdateCheckerConfig {
                releases_url: format!("http://{}/releases", server.addr),
                current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                check_interval_secs: DEFAULT_UPDATE_CHECK_INTERVAL_SECS,
                include_prereleases: false,
                ca_cert_path: None,
            },
            clock.clone() as Arc<dyn UpdateClock>,
            store,
        )
        .unwrap();

        let caps = caps_with_external_lookups(true);
        let cfg = UpdatesConfig::default();
        let ctx = UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&caps),
            local_config: &cfg,
        };

        // First check hits server once and picks drive-v0.10.0 with sanitized URL.
        let status1 = checker.check_if_due(&ctx).await;
        assert_eq!(status1.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(status1.latest_version.as_deref(), Some("0.10.0"));
        assert_eq!(status1.release_tag.as_deref(), Some("drive-v0.10.0"));
        assert_eq!(
            status1.release_url.as_deref(),
            Some("https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.10.0")
        );
        assert_eq!(
            status1.notice_headline.as_deref(),
            Some("Update Outpost Drive")
        );
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        // Verify zero telemetry headers on request 1.
        let req1 = server.captured_requests.lock().unwrap()[0].to_ascii_lowercase();
        assert!(req1.contains("user-agent: outpostdrive\r\n"));
        assert!(!req1.contains("authorization:"));
        assert!(!req1.contains("x-outpost-drive-protocol:"));
        assert!(!req1.contains("0.1.0"));

        // 23h59m59s later -> cached, ZERO additional HTTP requests.
        clock.advance(86_399);
        let status2 = checker.check_if_due(&ctx).await;
        assert_eq!(status2.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        // Exactly 24h later -> sends If-None-Match, gets 304 Not Modified, preserves cached update.
        clock.advance(1);
        let status3 = checker.check_if_due(&ctx).await;
        assert_eq!(status3.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(status3.latest_version.as_deref(), Some("0.10.0"));
        assert_eq!(status3.last_checked_at_unix, Some(1_800_000_000 + 86_400));
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            2
        );
        let req2 = server.captured_requests.lock().unwrap()[1].to_ascii_lowercase();
        assert!(req2.contains("if-none-match: \"rel-etag-1\""));
    }

    #[tokio::test]
    async fn passive_update_check_handles_rate_limit_backoff_and_offline_gracefully() {
        let server = spawn_mock_github_server(vec![
            (
                "403 Forbidden",
                vec![
                    ("X-RateLimit-Remaining", "0"),
                    ("X-RateLimit-Reset", "1800001800"),
                ],
                r#"{"message":"API rate limit exceeded"}"#.to_string(),
            ),
            (
                "200 OK",
                vec![("Content-Type", "application/json")],
                serde_json::json!([
                    {
                        "tag_name": "drive-v0.1.0",
                        "draft": false,
                        "prerelease": false
                    }
                ])
                .to_string(),
            ),
        ])
        .await;

        let clock = FakeClock::new(1_800_000_000);
        let store = Arc::new(InMemoryUpdateStateStore::default());
        let checker = UpdateChecker::new(
            UpdateCheckerConfig {
                releases_url: format!("http://{}/releases", server.addr),
                current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                ..Default::default()
            },
            clock.clone() as Arc<dyn UpdateClock>,
            store,
        )
        .unwrap();

        let caps = caps_with_external_lookups(true);
        let cfg = UpdatesConfig::default();
        let ctx = UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&caps),
            local_config: &cfg,
        };

        // 1. Hit rate limit -> graceful RateLimited, records backoff until 1_800_001_800
        let rl1 = checker.check_if_due(&ctx).await;
        assert_eq!(rl1.state, UpdateStatusKind::RateLimited);
        assert_eq!(rl1.next_check_after_unix, Some(1_800_001_800));
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        // 2. Before reset -> ZERO extra requests
        clock.advance(1_799);
        let rl2 = checker.check_if_due(&ctx).await;
        assert_eq!(rl2.state, UpdateStatusKind::RateLimited);
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        // 3. After reset -> succeeds and reports UpToDate
        clock.advance(1);
        let ok = checker.check_if_due(&ctx).await;
        assert_eq!(ok.state, UpdateStatusKind::UpToDate);
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            2
        );

        // 4. Offline / connection-refused check fails gracefully without panicking
        let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);

        let offline_checker = UpdateChecker::new(
            UpdateCheckerConfig {
                releases_url: format!("http://{closed_addr}/releases"),
                current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                ..Default::default()
            },
            FakeClock::new(1_800_000_000),
            Arc::new(InMemoryUpdateStateStore::default()),
        )
        .unwrap();
        let offline = offline_checker.check_if_due(&ctx).await;
        assert_eq!(offline.state, UpdateStatusKind::CheckFailed);
        assert!(offline.last_error.is_some());
        assert_eq!(offline.last_checked_at_unix, None);
        assert_eq!(offline.next_check_after_unix, Some(1_800_086_400));
    }

    #[tokio::test]
    async fn failed_checks_strictly_obey_daily_cadence_and_unwritable_store_fallback() {
        let caps = caps_with_external_lookups(true);
        let cfg = UpdatesConfig::default();
        let ctx = UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&caps),
            local_config: &cfg,
        };

        for (status_line, body) in [
            ("500 Internal Server Error", String::new()),
            ("404 Not Found", String::new()),
            ("301 Moved Permanently", String::new()),
            ("200 OK", "{not valid json".to_string()),
        ] {
            let server = spawn_mock_github_server(vec![(status_line, vec![], body)]).await;
            let clock = FakeClock::new(1_800_000_000);
            let checker = UpdateChecker::new(
                UpdateCheckerConfig {
                    releases_url: format!("http://{}/releases", server.addr),
                    current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                    ..Default::default()
                },
                clock.clone() as Arc<dyn UpdateClock>,
                Arc::new(InMemoryUpdateStateStore::default()),
            )
            .unwrap();

            let first = checker.check_if_due(&ctx).await;
            assert_eq!(first.state, UpdateStatusKind::CheckFailed);
            assert_eq!(first.next_check_after_unix, Some(1_800_086_400));
            assert_eq!(
                checker.current_status(&ctx).state,
                UpdateStatusKind::CheckFailed
            );

            // Repeat calls within 24 hours must make ZERO extra HTTP requests.
            for _ in 0..4 {
                let again = checker.check_if_due(&ctx).await;
                assert_eq!(again.state, UpdateStatusKind::CheckFailed);
                assert_eq!(again.next_check_after_unix, Some(1_800_086_400));
            }
            assert_eq!(
                server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
                1,
                "status {status_line} must not retry within 24h"
            );
        }

        // Unwritable state store falls back to in-memory throttling.
        struct FailingStore;
        impl UpdateStateStore for FailingStore {
            fn load(&self) -> Result<UpdateCheckState> {
                Err(DriveError::StorageDb("read-only".to_string()))
            }
            fn save(&self, _state: &UpdateCheckState) -> Result<()> {
                Err(DriveError::StorageDb("read-only".to_string()))
            }
        }
        let server =
            spawn_mock_github_server(vec![("500 Internal Server Error", vec![], String::new())])
                .await;
        let checker = UpdateChecker::new(
            UpdateCheckerConfig {
                releases_url: format!("http://{}/releases", server.addr),
                current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                ..Default::default()
            },
            FakeClock::new(1_800_000_000),
            Arc::new(FailingStore),
        )
        .unwrap();
        let _ = checker.check_if_due(&ctx).await;
        let _ = checker.check_if_due(&ctx).await;
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
    }

    #[tokio::test]
    async fn known_update_stays_visible_across_subsequent_failures_rate_limits_and_pagination() {
        let page1_only_server = serde_json::json!([
            { "tag_name": "v1.6.0", "draft": false, "prerelease": false },
            { "tag_name": "mobile-v1.2.0", "draft": false, "prerelease": false }
        ])
        .to_string();
        let page2_drive = serde_json::json!([
            {
                "tag_name": "drive-v0.3.0",
                "draft": false,
                "prerelease": false,
                "html_url": "https://github.com/other-org/evil/releases/tag/drive-v0.3.0"
            }
        ])
        .to_string();

        // Spawn listener manually so page 1's Link header can point to the listener's own address.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_task = Arc::clone(&hits);
        let p1 = page1_only_server.clone();
        let p2 = page2_drive;
        let server_task = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let responses = vec![
                // Day 1 page 1 -> Link: rel="next" to page 2
                (
                    "200 OK",
                    vec![
                        ("Content-Type".to_string(), "application/json".to_string()),
                        ("ETag".to_string(), "\"page1-etag\"".to_string()),
                        (
                            "Link".to_string(),
                            format!("<http://{addr}/releases?page=2>; rel=\"next\""),
                        ),
                    ],
                    p1.clone(),
                ),
                // Day 1 page 2 -> drive-v0.3.0
                (
                    "200 OK",
                    vec![("Content-Type".to_string(), "application/json".to_string())],
                    p2,
                ),
                // Day 2 -> transient 500
                ("500 Internal Server Error", vec![], String::new()),
                // Day 3 -> rate limit 403
                (
                    "403 Forbidden",
                    vec![
                        ("X-RateLimit-Remaining".to_string(), "0".to_string()),
                        ("X-RateLimit-Reset".to_string(), "1800176400".to_string()),
                    ],
                    String::new(),
                ),
                // Day 4 -> 200 OK with only non-Drive releases (no Link next)
                (
                    "200 OK",
                    vec![("Content-Type".to_string(), "application/json".to_string())],
                    p1,
                ),
            ];
            for (status, hdrs, body) in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                hits_task.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in hdrs {
                    resp.push_str(&format!("{k}: {v}\r\n"));
                }
                resp.push_str("\r\n");
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.write_all(body.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        let clock = FakeClock::new(1_800_000_000);
        let store = Arc::new(InMemoryUpdateStateStore::default());
        let checker = Arc::new(
            UpdateChecker::new(
                UpdateCheckerConfig {
                    releases_url: format!("http://{addr}/releases"),
                    current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                    ..Default::default()
                },
                clock.clone() as Arc<dyn UpdateClock>,
                Arc::clone(&store) as Arc<dyn UpdateStateStore>,
            )
            .unwrap(),
        );

        let caps = caps_with_external_lookups(true);
        let cfg = UpdatesConfig::default();
        let ctx = UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&caps),
            local_config: &cfg,
        };

        // Day 1: concurrent callers serialize and paginate page 1 -> page 2, finding drive-v0.3.0
        // and sanitizing the cross-repo GitHub URL back to tumbleweedlabs/outpost.
        let (day1_a, day1_b) = tokio::join!(checker.check_if_due(&ctx), checker.check_if_due(&ctx));
        assert_eq!(day1_a.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(day1_b.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(day1_a.latest_version.as_deref(), Some("0.3.0"));
        assert_eq!(
            day1_a.release_url.as_deref(),
            Some("https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.3.0")
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);

        // Day 2: 500 error preserves UpdateAvailable AND headline, while exposing last_error.
        clock.advance(86_400);
        let day2 = checker.check_if_due(&ctx).await;
        assert_eq!(day2.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(
            day2.notice_headline.as_deref(),
            Some("Update Outpost Drive")
        );
        assert!(day2.last_error.is_some());
        assert_eq!(checker.current_status(&ctx), day2);

        // Day 3: 403 rate limit preserves UpdateAvailable AND headline, with next_check_after_unix.
        clock.advance(86_400);
        let day3 = checker.check_if_due(&ctx).await;
        assert_eq!(day3.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(
            day3.notice_headline.as_deref(),
            Some("Update Outpost Drive")
        );
        assert_eq!(day3.next_check_after_unix, Some(1_800_176_400));
        assert_eq!(checker.current_status(&ctx), day3);

        // Day 4: 200 OK with only non-Drive releases preserves previously known drive-v0.3.0.
        clock.advance(86_400);
        let day4 = checker.check_if_due(&ctx).await;
        assert_eq!(day4.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(day4.latest_version.as_deref(), Some("0.3.0"));
        assert_eq!(day4.last_error, None);

        server_task.abort();
    }

    #[tokio::test]
    async fn config_change_invalidates_etag_and_backwards_clock_caps_rate_limit() {
        let server = spawn_mock_github_server(vec![
            (
                "200 OK",
                vec![
                    ("Content-Type", "application/json"),
                    ("ETag", "\"etag-stable\""),
                ],
                serde_json::json!([
                    { "tag_name": "drive-v0.2.0-rc.1", "draft": false, "prerelease": true }
                ])
                .to_string(),
            ),
            (
                "200 OK",
                vec![("Content-Type", "application/json")],
                serde_json::json!([
                    { "tag_name": "drive-v0.2.0-rc.1", "draft": false, "prerelease": true }
                ])
                .to_string(),
            ),
        ])
        .await;

        let store = Arc::new(InMemoryUpdateStateStore::new(UpdateCheckState {
            // Simulate a far-future rate_limited_until_unix left over from a bad RTC clock.
            rate_limited_until_unix: Some(1_900_000_000),
            ..Default::default()
        }));
        let clock = FakeClock::new(1_800_000_000);
        let caps = caps_with_external_lookups(true);
        let cfg = UpdatesConfig::default();
        let ctx = UpdateCheckContext {
            signed_in: true,
            capabilities: Some(&caps),
            local_config: &cfg,
        };

        let stable_checker = UpdateChecker::new(
            UpdateCheckerConfig {
                releases_url: format!("http://{}/releases", server.addr),
                current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                include_prereleases: false,
                ..Default::default()
            },
            clock.clone() as Arc<dyn UpdateClock>,
            Arc::clone(&store) as Arc<dyn UpdateStateStore>,
        )
        .unwrap();

        // Far-future rate_limited_until_unix is ignored rather than blocking for years.
        let s1 = stable_checker.check_if_due(&ctx).await;
        assert_eq!(s1.state, UpdateStatusKind::UpToDate);
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        // Switching include_prereleases to true invalidates ETag + cadence and re-fetches.
        let pre_checker = UpdateChecker::new(
            UpdateCheckerConfig {
                releases_url: format!("http://{}/releases", server.addr),
                current_version: DriveVersion::parse_app_version("0.1.0").unwrap(),
                include_prereleases: true,
                ..Default::default()
            },
            clock.clone() as Arc<dyn UpdateClock>,
            store as Arc<dyn UpdateStateStore>,
        )
        .unwrap();
        let s2 = pre_checker.check_if_due(&ctx).await;
        assert_eq!(s2.state, UpdateStatusKind::UpdateAvailable);
        assert_eq!(s2.latest_version.as_deref(), Some("0.2.0-rc.1"));
        assert_eq!(
            server.hit_count.load(std::sync::atomic::Ordering::SeqCst),
            2
        );
        let req2 = server.captured_requests.lock().unwrap()[1].to_ascii_lowercase();
        assert!(!req2.contains("if-none-match:"));
    }

    #[test]
    fn file_update_state_store_persists_atomically_with_private_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("update_check.json");
        let store = FileUpdateStateStore::new(&path);

        assert_eq!(store.load().unwrap(), UpdateCheckState::default());

        let saved = UpdateCheckState {
            last_checked_at_unix: Some(1_800_000_000),
            last_attempt_at_unix: Some(1_800_000_000),
            etag: Some("\"etag-1\"".to_string()),
            checked_url: Some(DEFAULT_GITHUB_RELEASES_URL.to_string()),
            checked_include_prereleases: Some(false),
            latest_version: Some("0.2.0".to_string()),
            release_tag: Some("drive-v0.2.0".to_string()),
            release_url: Some(
                "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0".to_string(),
            ),
            published_at: Some("2026-12-23T00:00:00Z".to_string()),
            rate_limited_until_unix: None,
            last_error: None,
        };
        store.save(&saved).unwrap();
        assert_eq!(store.load().unwrap(), saved);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn update_and_compatibility_status_prioritizes_426_warn_server_too_old_and_passive_updates() {
        use crate::http::OAuthMeta;

        let make_meta = |rev: u32, min: u32, warn: u32, caps: Vec<&str>| InstanceMeta {
            instance_name: "Home Outpost".to_string(),
            server_version: "1.1.0".to_string(),
            api_version: "1".to_string(),
            drive_protocol_revision: rev,
            min_drive_protocol_revision: min,
            warn_drive_protocol_revision: warn,
            capabilities: caps.into_iter().map(str::to_string).collect(),
            initialized: true,
            oauth: OAuthMeta {
                authorization_endpoint: "https://cloud.example.test/api/v1/oauth/authorize"
                    .to_string(),
                token_endpoint: "https://cloud.example.test/api/v1/oauth/token".to_string(),
                revocation_endpoint: "https://cloud.example.test/api/v1/oauth/revoke".to_string(),
            },
        };

        let update_available = UpdateStatus {
            state: UpdateStatusKind::UpdateAvailable,
            current_version: "0.1.0".to_string(),
            latest_version: Some("0.2.0".to_string()),
            release_tag: Some("drive-v0.2.0".to_string()),
            release_url: Some(
                "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0".to_string(),
            ),
            published_at: None,
            last_checked_at_unix: Some(1_800_000_000),
            next_check_after_unix: Some(1_800_086_400),
            check_enabled_locally: true,
            allowed_by_instance: Some(true),
            notice_headline: Some("Update Outpost Drive".to_string()),
            notice_detail: Some(
                "Outpost Drive 0.2.0 is available (installed: 0.1.0). Update using your package manager."
                    .to_string(),
            ),
            last_error: None,
        };

        // 1. Compatible + UpdateAvailable -> Info banner
        let full_caps = vec![
            "drive_oauth",
            "drive_recursive_list",
            "drive_mutation_preconditions",
            "drive_device_attribution",
            "drive_content_sha256",
        ];
        let compat_ok = CompatibilityStatus::from_meta(&make_meta(1, 1, 1, full_caps.clone()), 1);
        assert_eq!(compat_ok.state, CompatibilityState::Compatible);
        assert!(!compat_ok.sync_paused);
        assert!(compat_ok.missing_capabilities.is_empty());

        let combined_info =
            UpdateAndCompatibilityStatus::from_parts(compat_ok, update_available.clone());
        assert_eq!(combined_info.severity, NoticeSeverity::Info);
        assert_eq!(
            combined_info.banner_headline.as_deref(),
            Some("Update Outpost Drive")
        );
        assert_eq!(
            combined_info.action_url.as_deref(),
            Some("https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0")
        );

        // 2. warn_drive_protocol_revision -> Warning banner, sync NOT paused
        let compat_warn = CompatibilityStatus::from_meta(&make_meta(3, 1, 2, full_caps), 1);
        assert_eq!(compat_warn.state, CompatibilityState::UpdateRecommended);
        assert!(!compat_warn.sync_paused);
        let combined_warn =
            UpdateAndCompatibilityStatus::from_parts(compat_warn, update_available.clone());
        assert_eq!(combined_warn.severity, NoticeSeverity::Warning);
        assert_eq!(
            combined_warn.banner_headline.as_deref(),
            Some("Update Outpost Drive")
        );

        // 3. 426 app_too_old -> Blocking banner, sync paused, preserves local data
        let err_426 = DriveError::ProtocolTooOld {
            min_revision: 3,
            message: "Outpost Drive protocol revision is no longer supported; please update Outpost Drive".to_string(),
        };
        let compat_426 = CompatibilityStatus::from_drive_error(1, &err_426).unwrap();
        assert_eq!(compat_426.state, CompatibilityState::ClientTooOld);
        assert!(compat_426.sync_paused);
        assert_eq!(compat_426.min_drive_protocol_revision, Some(3));
        let combined_426 =
            UpdateAndCompatibilityStatus::from_parts(compat_426.clone(), update_available.clone());
        assert_eq!(combined_426.severity, NoticeSeverity::Blocking);
        assert_eq!(
            combined_426.banner_headline.as_deref(),
            Some("Update Outpost Drive")
        );
        assert!(combined_426
            .banner_detail
            .as_deref()
            .unwrap()
            .contains("please update Outpost Drive. Sync is paused; your local files and Pending Changes are untouched."));

        // 3b. 426 with checks disabled falls back to general GitHub Releases page (never None).
        let disabled_update = UpdateStatus {
            state: UpdateStatusKind::DisabledByUser,
            current_version: "0.1.0".to_string(),
            latest_version: None,
            release_tag: None,
            release_url: None,
            published_at: None,
            last_checked_at_unix: None,
            next_check_after_unix: None,
            check_enabled_locally: false,
            allowed_by_instance: Some(true),
            notice_headline: None,
            notice_detail: None,
            last_error: None,
        };
        let combined_426_disabled =
            UpdateAndCompatibilityStatus::from_parts(compat_426, disabled_update);
        assert_eq!(
            combined_426_disabled.action_url.as_deref(),
            Some(GITHUB_RELEASES_PAGE_URL)
        );

        // 3c. UpToDate + UpdateRecommended never links to the already-installed tag.
        let up_to_date_same_tag = UpdateStatus {
            state: UpdateStatusKind::UpToDate,
            current_version: "0.1.0".to_string(),
            latest_version: Some("0.1.0".to_string()),
            release_tag: Some("drive-v0.1.0".to_string()),
            release_url: Some(
                "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.1.0".to_string(),
            ),
            published_at: None,
            last_checked_at_unix: Some(1_800_000_000),
            next_check_after_unix: Some(1_800_086_400),
            check_enabled_locally: true,
            allowed_by_instance: Some(true),
            notice_headline: None,
            notice_detail: None,
            last_error: None,
        };
        let compat_warn_2 =
            CompatibilityStatus::from_meta(&make_meta(3, 1, 2, vec!["drive_oauth"]), 1);
        assert_eq!(compat_warn_2.state, CompatibilityState::UpdateRecommended);
        let combined_warn_same =
            UpdateAndCompatibilityStatus::from_parts(compat_warn_2, up_to_date_same_tag);
        assert_eq!(
            combined_warn_same.action_url.as_deref(),
            Some(GITHUB_RELEASES_PAGE_URL)
        );

        // 4. ServerTooOld -> Blocking banner with "Needs Outpost server 1.1.0 or later"
        let compat_server_old = CompatibilityStatus::from_meta(&make_meta(0, 0, 0, vec![]), 1);
        assert_eq!(compat_server_old.state, CompatibilityState::ServerTooOld);
        assert!(compat_server_old.sync_paused);
        let combined_server_old =
            UpdateAndCompatibilityStatus::from_parts(compat_server_old, update_available);
        assert_eq!(combined_server_old.severity, NoticeSeverity::Blocking);
        assert_eq!(
            combined_server_old.banner_headline.as_deref(),
            Some("Needs Outpost server 1.1.0 or later")
        );
        assert_eq!(combined_server_old.action_url, None);

        // 5. JSON round-trip for CLI / Omarchy / Tray IPC consumers
        let serialized = serde_json::to_string(&combined_426).unwrap();
        let deserialized: UpdateAndCompatibilityStatus = serde_json::from_str(&serialized).unwrap();
        assert_eq!(deserialized, combined_426);
    }
}
