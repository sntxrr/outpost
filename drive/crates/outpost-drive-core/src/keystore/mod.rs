//! Credential storage for Outpost Drive (ADR-0039).
//!
//! Defaults to native OS keyring storage (Linux Secret Service / KWallet,
//! macOS Keychain, Windows Credential Manager) and **fails closed** when no
//! OS keyring is available unless the user explicitly opts in via
//! `--allow-file-keystore`, backed by a `0600` XChaCha20-Poly1305 encrypted
//! file using strictly an off-file wrapping key (`systemd-creds` or Argon2id
//! user passphrase unlocked into memory).

pub mod file;
pub mod os_keyring;

use std::fmt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::config::{AccountKey, InstanceUrl};
use crate::error::Result;

pub use file::{FileKeySource, FileKeystore};
pub use os_keyring::{NativeKeyringDriver, OsKeyringDriver, OsKeyringStore};

/// Secret string wrapper that zeroizes on drop and always redacts `Debug` output.
#[derive(Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct SecretString(String);

impl SecretString {
    /// Wraps a sensitive string value.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// Exposes the underlying secret string slice.
    pub fn expose_secret(&self) -> &str {
        &self.0
    }

    /// Returns `true` if the secret is empty.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl Serialize for SecretString {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for SecretString {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self(raw))
    }
}

/// Persisted OAuth tokens and device-family identity for one `(instance_url, user_id)` account.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredCredentials {
    pub instance_url: InstanceUrl,
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family_id: Option<String>,
    pub access_token: SecretString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<SecretString>,
    pub scope: String,
    pub expires_at_unix: i64,
    /// Stable UUID persisted *before* sending a refresh grant so a dropped
    /// response can safely retry within Outpost's 72-hour retry grace window
    /// without triggering refresh-token reuse revocation (ADR-0039).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_refresh_attempt_id: Option<String>,
}

impl StoredCredentials {
    /// Derives the canonical `(instance_url, user_id)` storage key.
    pub fn account_key(&self) -> Result<AccountKey> {
        AccountKey::new(self.instance_url.clone(), &self.user_id)
    }
}

impl fmt::Debug for StoredCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredCredentials")
            .field("instance_url", &self.instance_url)
            .field("user_id", &self.user_id)
            .field("family_id", &self.family_id)
            .field("access_token", &self.access_token)
            .field("refresh_token", &self.refresh_token)
            .field("scope", &self.scope)
            .field("expires_at_unix", &self.expires_at_unix)
            .field(
                "pending_refresh_attempt_id",
                &self.pending_refresh_attempt_id,
            )
            .finish()
    }
}

/// Abstract credential store keyed by `(instance_url, user_id)`.
pub trait CredentialStore: Send + Sync {
    /// Stores or replaces credentials for `key`.
    fn save(&self, key: &AccountKey, creds: &StoredCredentials) -> Result<()>;

    /// Loads credentials for `key`, returning `Ok(None)` if not stored.
    fn load(&self, key: &AccountKey) -> Result<Option<StoredCredentials>>;

    /// Removes credentials for `key` (idempotent when already absent).
    fn delete(&self, key: &AccountKey) -> Result<()>;
}

/// Keystore selection policy enforcing OS keyring by default and failing closed
/// unless `--allow-file-keystore` is explicitly requested.
#[derive(Clone)]
pub enum KeystorePolicy {
    /// Default posture: require a working native OS keyring (Secret Service / KWallet
    /// on Linux, Keychain on macOS, Credential Manager on Windows). Fails closed if unavailable.
    OsKeyringOnly,
    /// Explicit opt-in (`--allow-file-keystore`): use a `0600` XChaCha20-Poly1305
    /// encrypted file keystore unlocked by an off-file wrapping key.
    AllowFileKeystore {
        path: PathBuf,
        key_source: FileKeySource,
    },
}

impl fmt::Debug for KeystorePolicy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OsKeyringOnly => f.write_str("KeystorePolicy::OsKeyringOnly"),
            Self::AllowFileKeystore { path, key_source } => f
                .debug_struct("KeystorePolicy::AllowFileKeystore")
                .field("path", path)
                .field("key_source", key_source)
                .finish(),
        }
    }
}

/// Opens a credential store according to `policy` using the native OS keyring driver.
pub fn open_keystore(policy: KeystorePolicy) -> Result<Box<dyn CredentialStore>> {
    open_keystore_with_driver(policy, NativeKeyringDriver::new())
}

/// Opens a credential store with an injectable OS keyring driver (for unit testing).
pub fn open_keystore_with_driver<D: OsKeyringDriver + 'static>(
    policy: KeystorePolicy,
    driver: D,
) -> Result<Box<dyn CredentialStore>> {
    match policy {
        KeystorePolicy::OsKeyringOnly => {
            let store = OsKeyringStore::new(driver);
            store.ensure_available()?;
            Ok(Box::new(store))
        }
        KeystorePolicy::AllowFileKeystore { path, key_source } => {
            let store = FileKeystore::open(path, key_source)?;
            Ok(Box::new(store))
        }
    }
}

/// Helper to construct a `Zeroizing<String>` passphrase for `FileKeySource::Passphrase`.
pub fn passphrase_secret(passphrase: impl Into<String>) -> Zeroizing<String> {
    Zeroizing::new(passphrase.into())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::error::DriveError;
    use os_keyring::UnavailableKeyringDriver;

    fn sample_creds() -> (AccountKey, StoredCredentials) {
        let url = InstanceUrl::parse("https://cloud.example.com").unwrap();
        let key = AccountKey::new(url.clone(), "usr_01").unwrap();
        let creds = StoredCredentials {
            instance_url: url,
            user_id: "usr_01".to_string(),
            family_id: Some("oaf_01".to_string()),
            access_token: SecretString::new("secret-access-token"),
            refresh_token: Some(SecretString::new("secret-refresh-token")),
            scope: "drive:read drive:write offline_access".to_string(),
            expires_at_unix: 1_800_000_000,
            pending_refresh_attempt_id: None,
        };
        (key, creds)
    }

    #[test]
    fn stored_credentials_debug_redacts_tokens() {
        let (_, creds) = sample_creds();
        let rendered = format!("{creds:?}");
        assert!(!rendered.contains("secret-access-token"));
        assert!(!rendered.contains("secret-refresh-token"));
        assert!(rendered.contains("[REDACTED]"));
    }

    #[test]
    fn default_policy_fails_closed_when_os_keyring_is_absent() {
        let err = match open_keystore_with_driver(
            KeystorePolicy::OsKeyringOnly,
            UnavailableKeyringDriver::new("no Secret Service daemon running"),
        ) {
            Ok(_) => panic!("must fail closed when OS keyring is unavailable"),
            Err(e) => e,
        };
        assert!(matches!(err, DriveError::KeystoreUnavailable { .. }));
        assert!(err.to_string().contains("--allow-file-keystore"));
    }
}
