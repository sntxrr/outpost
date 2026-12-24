//! Configuration, HTTPS-only Instance URL validation, and account keying (ADR-0039).

use std::fmt;
use std::net::IpAddr;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::{Host, Url};

use crate::error::{DriveError, Result};
use crate::protocol::DRIVE_PROTOCOL_REVISION;

/// Validated, canonical Outpost `Instance` base URL.
///
/// Enforces Outpost's HTTPS-only transport posture while honoring the same-machine
/// loopback `http://` development exception (`127.0.0.1`, `[::1]`, `localhost`).
/// Embedded credentials, query strings, and URL fragments are always rejected.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct InstanceUrl(String);

impl InstanceUrl {
    /// Parses and validates an Instance URL according to Outpost's transport policy.
    pub fn parse(raw: &str) -> Result<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(DriveError::InvalidInstanceUrl(
                "Instance URL must not be empty".to_string(),
            ));
        }

        let mut parsed = Url::parse(trimmed)
            .map_err(|e| DriveError::InvalidInstanceUrl(format!("malformed URL: {e}")))?;

        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(DriveError::InvalidInstanceUrl(
                "embedded credentials are not allowed in Instance URL".to_string(),
            ));
        }
        if parsed.query().is_some() || parsed.fragment().is_some() {
            return Err(DriveError::InvalidInstanceUrl(
                "query strings and fragments are not allowed in Instance URL".to_string(),
            ));
        }

        let host = parsed.host().ok_or_else(|| {
            DriveError::InvalidInstanceUrl("Instance URL must include a host".to_string())
        })?;

        match parsed.scheme() {
            "https" => {}
            "http" => {
                if !is_loopback_dev_host(&host) {
                    return Err(DriveError::InvalidInstanceUrl(format!(
                        "HTTPS is required for non-loopback host {}; plain http:// is permitted only for same-machine loopback (127.0.0.1, [::1], localhost)",
                        host
                    )));
                }
            }
            other => {
                return Err(DriveError::InvalidInstanceUrl(format!(
                    "unsupported URL scheme {other:?}; use https://"
                )));
            }
        }

        // Canonicalize: strip trailing slashes on the path so URL joining and
        // (instance_url, user_id) keying stay deterministic.
        let canonical_path = parsed.path().trim_end_matches('/').to_string();
        parsed.set_path(&canonical_path);

        let mut out = parsed.to_string();
        if out.ends_with('/') && canonical_path.is_empty() {
            out.pop();
        }
        Ok(Self(out))
    }

    /// Returns the canonical URL string (no trailing slash).
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Returns `true` when this Instance URL uses plain `http://` on a loopback dev host.
    pub fn is_loopback_http(&self) -> bool {
        self.0.starts_with("http://")
    }

    /// Joins an absolute API path (e.g. `"/api/v1/meta"`) onto the canonical base URL.
    pub fn endpoint(&self, path: &str) -> String {
        if path.starts_with('/') {
            format!("{}{}", self.0, path)
        } else {
            format!("{}/{}", self.0, path)
        }
    }
}

impl fmt::Display for InstanceUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl TryFrom<String> for InstanceUrl {
    type Error = DriveError;

    fn try_from(value: String) -> Result<Self> {
        Self::parse(&value)
    }
}

impl From<InstanceUrl> for String {
    fn from(value: InstanceUrl) -> Self {
        value.0
    }
}

/// Returns `true` strictly for same-machine loopback hosts allowed for local
/// development (`localhost`, `127.0.0.0/8`, and `::1`). Subdomains such as
/// `foo.localhost` or `localhost.evil.com` are rejected.
pub fn is_loopback_dev_host(host: &Host<&str>) -> bool {
    match host {
        Host::Ipv4(addr) => IpAddr::V4(*addr).is_loopback(),
        Host::Ipv6(addr) => IpAddr::V6(*addr).is_loopback(),
        Host::Domain(domain) => {
            let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
            normalized == "localhost"
        }
    }
}

/// Stable `(instance_url, user_id)` key used to isolate credentials, local DBs,
/// caches, and staging directories so multi-account mounts stay additive later.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct AccountKey {
    pub instance_url: InstanceUrl,
    pub user_id: String,
}

impl AccountKey {
    /// Creates a new validated `AccountKey`.
    pub fn new(instance_url: InstanceUrl, user_id: impl Into<String>) -> Result<Self> {
        let user_id = user_id.into().trim().to_string();
        if user_id.is_empty() {
            return Err(DriveError::InvalidConfig(
                "user_id must not be empty".to_string(),
            ));
        }
        Ok(Self {
            instance_url,
            user_id,
        })
    }

    /// Returns a deterministic key string suitable for OS keyring usernames and
    /// encrypted keystore map entries.
    pub fn storage_id(&self) -> String {
        format!("{}|{}", self.instance_url.as_str(), self.user_id)
    }

    /// Returns a deterministic, filesystem-safe, collision-free lowercase hex
    /// directory key derived from `(instance_url, user_id)` via SHA-256.
    pub fn dir_key(&self) -> String {
        let url = self.instance_url.as_str();
        let mut hasher = Sha256::new();
        hasher.update(b"outpost-drive.account-dir.v1\0");
        hasher.update((url.len() as u64).to_be_bytes());
        hasher.update(url.as_bytes());
        hasher.update((self.user_id.len() as u64).to_be_bytes());
        hasher.update(self.user_id.as_bytes());
        let digest = hasher.finalize();
        let mut out = String::with_capacity(64);
        for b in digest {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "{b:02x}");
        }
        out
    }
}

/// Client device metadata sent during OAuth authorization, code exchange, and refresh.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceMetadata {
    pub device_name: String,
    pub device_platform: String,
    pub app_version: String,
}

impl DeviceMetadata {
    /// Builds sensible defaults for the current OS platform.
    pub fn current(device_name: impl Into<String>, app_version: impl Into<String>) -> Self {
        Self {
            device_name: device_name.into(),
            device_platform: std::env::consts::OS.to_string(),
            app_version: app_version.into(),
        }
    }

    /// Detects a friendly local device name (system hostname, falling back to `"Outpost Drive"`).
    pub fn default_device_name() -> String {
        if let Ok(raw) = std::fs::read_to_string("/etc/hostname") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        for var in ["HOSTNAME", "COMPUTERNAME"] {
            if let Ok(val) = std::env::var(var) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
        "Outpost Drive".to_string()
    }
}

/// Local user configuration for passive Outpost Drive update checks (ADR-0039).
///
/// Opt-out by default (`check_enabled = true`). Even when enabled locally, automatic
/// checks are strictly suppressed whenever the client is signed out, before
/// `GET /api/v1/me/capabilities` has been fetched, or when the `Instance` disables
/// external lookups / optional outside calls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdatesConfig {
    /// Whether the passive once-daily GitHub Releases check is enabled locally.
    #[serde(default = "default_true")]
    pub check_enabled: bool,
}

fn default_true() -> bool {
    true
}

impl Default for UpdatesConfig {
    fn default() -> Self {
        Self {
            check_enabled: true,
        }
    }
}

/// Core configuration for connecting to an Outpost Instance.
///
/// Notice there is intentionally NO "ignore TLS errors" toggle: TLS always
/// verifies against the OS root store (`rustls-platform-verifier`) plus an
/// optional per-Instance PEM CA certificate (`ca_cert_path`).
#[derive(Debug, Clone)]
pub struct DriveClientConfig {
    pub instance_url: InstanceUrl,
    /// Optional per-Instance PEM CA certificate file (`--ca-cert <pem>`).
    pub ca_cert_path: Option<PathBuf>,
    /// Integer protocol revision sent in `X-Outpost-Drive-Protocol` and `drive_protocol_revision`.
    pub protocol_revision: u32,
    /// Device metadata advertised to `Signed-in devices`.
    pub device: DeviceMetadata,
}

impl DriveClientConfig {
    /// Creates a configuration using the compiled-in `DRIVE_PROTOCOL_REVISION` and
    /// OS root store TLS verification.
    pub fn new(instance_url: InstanceUrl) -> Self {
        Self {
            instance_url,
            ca_cert_path: None,
            protocol_revision: DRIVE_PROTOCOL_REVISION,
            device: DeviceMetadata::current(
                DeviceMetadata::default_device_name(),
                env!("CARGO_PKG_VERSION"),
            ),
        }
    }

    /// Attaches an optional per-Instance PEM CA certificate path (`--ca-cert <pem>`).
    pub fn with_ca_cert(mut self, path: impl Into<PathBuf>) -> Self {
        self.ca_cert_path = Some(path.into());
        self
    }

    /// Overrides the Drive protocol revision (useful for compatibility testing).
    pub fn with_protocol_revision(mut self, revision: u32) -> Self {
        self.protocol_revision = revision;
        self
    }

    /// Sets custom device metadata sent during OAuth flows.
    pub fn with_device(mut self, device: DeviceMetadata) -> Self {
        self.device = device;
        self
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn https_urls_are_accepted_and_canonicalized() {
        let u = InstanceUrl::parse("  https://cloud.example.com/  ").expect("valid https");
        assert_eq!(u.as_str(), "https://cloud.example.com");
        assert!(!u.is_loopback_http());
        assert_eq!(
            u.endpoint("/api/v1/meta"),
            "https://cloud.example.com/api/v1/meta"
        );

        let with_port = InstanceUrl::parse("https://cloud.example.com:8443/sub/").expect("valid");
        assert_eq!(with_port.as_str(), "https://cloud.example.com:8443/sub");
        assert_eq!(
            with_port.endpoint("api/v1/meta"),
            "https://cloud.example.com:8443/sub/api/v1/meta"
        );
    }

    #[test]
    fn loopback_http_dev_exception_is_honored() {
        for raw in [
            "http://127.0.0.1:8080",
            "http://127.0.0.1:8080/",
            "http://[::1]:8080",
            "http://localhost:8080",
            "http://LOCALHOST:3000/",
        ] {
            let parsed = InstanceUrl::parse(raw).expect("loopback http allowed");
            assert!(parsed.is_loopback_http(), "{raw} should be loopback http");
        }
    }

    #[test]
    fn non_loopback_http_and_malformed_urls_are_rejected() {
        for raw in [
            "",
            "   ",
            "http://cloud.example.com",
            "http://192.168.1.25:8080",
            "http://10.0.0.5:8080",
            "http://0.0.0.0:8080",
            "http://localhost.evil.example:8080",
            "http://sub.localhost:8080",
            "ftp://cloud.example.com",
            "file:///tmp/outpost",
            "https://user:pass@cloud.example.com",
            "https://cloud.example.com?foo=bar",
            "https://cloud.example.com#section",
        ] {
            let err = InstanceUrl::parse(raw).expect_err(&format!("{raw} must fail"));
            assert!(matches!(err, DriveError::InvalidInstanceUrl(_)));
        }
    }

    #[test]
    fn account_key_is_deterministic_and_rejects_empty_user() {
        let url = InstanceUrl::parse("https://cloud.example.com/").expect("valid url");
        let key = AccountKey::new(url.clone(), "usr_123").expect("valid key");
        assert_eq!(key.storage_id(), "https://cloud.example.com|usr_123");

        assert!(AccountKey::new(url, "   ").is_err());
    }
}
