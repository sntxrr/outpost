//! Native OS keyring credential backend (Linux Secret Service / KWallet,
//! macOS Keychain, Windows Credential Manager).

use zeroize::Zeroizing;

use crate::config::AccountKey;
use crate::error::{DriveError, Result};
use crate::keystore::{CredentialStore, StoredCredentials};

const KEYRING_SERVICE: &str = "outpost-drive";
const KEYRING_PROBE_ENTRY: &str = "__outpost_drive_availability_probe__";
const KEYRING_PROBE_VALUE: &str = "outpost-drive-probe";

/// Low-level OS keyring operations abstracted for testability.
pub trait OsKeyringDriver: Send + Sync {
    /// Checks whether the OS keyring backend is reachable, unlocked, and writable.
    fn check_available(&self) -> Result<()>;

    /// Stores a UTF-8 secret under `(service, account)`.
    fn set_secret(&self, service: &str, account: &str, secret: &str) -> Result<()>;

    /// Retrieves a UTF-8 secret under `(service, account)`, returning `Ok(None)` when absent.
    fn get_secret(&self, service: &str, account: &str) -> Result<Option<Zeroizing<String>>>;

    /// Deletes a secret under `(service, account)` (idempotent when absent).
    fn delete_secret(&self, service: &str, account: &str) -> Result<()>;
}

/// Default OS keyring driver backed by the `keyring` crate (freedesktop Secret
/// Service / KWallet on Linux, Keychain on macOS, Credential Manager on Windows).
#[derive(Debug, Default, Clone)]
pub struct NativeKeyringDriver;

impl NativeKeyringDriver {
    pub fn new() -> Self {
        Self
    }

    fn map_keyring_error(err: keyring::Error) -> DriveError {
        match err {
            keyring::Error::NoStorageAccess(inner) => DriveError::KeystoreUnavailable {
                detail: inner.to_string(),
            },
            keyring::Error::PlatformFailure(inner) => DriveError::KeystoreUnavailable {
                detail: inner.to_string(),
            },
            other => DriveError::KeystoreIo(other.to_string()),
        }
    }
}

impl OsKeyringDriver for NativeKeyringDriver {
    fn check_available(&self) -> Result<()> {
        // Perform a write -> read -> delete probe so locked or read-only
        // keyrings fail closed immediately rather than failing later on save.
        let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_PROBE_ENTRY)
            .map_err(Self::map_keyring_error)?;
        entry
            .set_password(KEYRING_PROBE_VALUE)
            .map_err(Self::map_keyring_error)?;
        let read_res = entry.get_password().map_err(Self::map_keyring_error);
        let delete_res = match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(Self::map_keyring_error(err)),
        };
        let value = read_res?;
        delete_res?;
        if value != KEYRING_PROBE_VALUE {
            return Err(DriveError::KeystoreUnavailable {
                detail: "OS keyring probe readback mismatch".to_string(),
            });
        }
        Ok(())
    }

    fn set_secret(&self, service: &str, account: &str, secret: &str) -> Result<()> {
        let entry = keyring::Entry::new(service, account).map_err(Self::map_keyring_error)?;
        entry.set_password(secret).map_err(Self::map_keyring_error)
    }

    fn get_secret(&self, service: &str, account: &str) -> Result<Option<Zeroizing<String>>> {
        let entry = keyring::Entry::new(service, account).map_err(Self::map_keyring_error)?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(Zeroizing::new(secret))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(Self::map_keyring_error(err)),
        }
    }

    fn delete_secret(&self, service: &str, account: &str) -> Result<()> {
        let entry = keyring::Entry::new(service, account).map_err(Self::map_keyring_error)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(Self::map_keyring_error(err)),
        }
    }
}

/// Credential store backed by the native OS keyring.
pub struct OsKeyringStore<D: OsKeyringDriver = NativeKeyringDriver> {
    driver: D,
}

impl<D: OsKeyringDriver> OsKeyringStore<D> {
    pub fn new(driver: D) -> Self {
        Self { driver }
    }

    /// Fails closed with `DriveError::KeystoreUnavailable` when no OS keyring daemon is reachable.
    pub fn ensure_available(&self) -> Result<()> {
        self.driver.check_available()
    }
}

impl<D: OsKeyringDriver> CredentialStore for OsKeyringStore<D> {
    fn save(&self, key: &AccountKey, creds: &StoredCredentials) -> Result<()> {
        let payload =
            Zeroizing::new(serde_json::to_string(creds).map_err(|e| {
                DriveError::KeystoreIo(format!("failed to encode credentials: {e}"))
            })?);
        self.driver
            .set_secret(KEYRING_SERVICE, &key.storage_id(), payload.as_str())
    }

    fn load(&self, key: &AccountKey) -> Result<Option<StoredCredentials>> {
        let Some(raw) = self.driver.get_secret(KEYRING_SERVICE, &key.storage_id())? else {
            return Ok(None);
        };
        let creds = serde_json::from_str::<StoredCredentials>(raw.as_str())
            .map_err(|e| DriveError::KeystoreIo(format!("corrupt keyring payload: {e}")))?;
        Ok(Some(creds))
    }

    fn delete(&self, key: &AccountKey) -> Result<()> {
        self.driver
            .delete_secret(KEYRING_SERVICE, &key.storage_id())
    }
}

#[cfg(test)]
pub(crate) struct UnavailableKeyringDriver {
    reason: String,
}

#[cfg(test)]
impl UnavailableKeyringDriver {
    pub(crate) fn new(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
        }
    }
}

#[cfg(test)]
impl OsKeyringDriver for UnavailableKeyringDriver {
    fn check_available(&self) -> Result<()> {
        Err(DriveError::KeystoreUnavailable {
            detail: self.reason.clone(),
        })
    }

    fn set_secret(&self, _service: &str, _account: &str, _secret: &str) -> Result<()> {
        Err(DriveError::KeystoreUnavailable {
            detail: self.reason.clone(),
        })
    }

    fn get_secret(&self, _service: &str, _account: &str) -> Result<Option<Zeroizing<String>>> {
        Err(DriveError::KeystoreUnavailable {
            detail: self.reason.clone(),
        })
    }

    fn delete_secret(&self, _service: &str, _account: &str) -> Result<()> {
        Err(DriveError::KeystoreUnavailable {
            detail: self.reason.clone(),
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::InstanceUrl;
    use crate::keystore::SecretString;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemoryKeyringDriver {
        entries: Mutex<HashMap<(String, String), String>>,
        read_only: bool,
    }

    impl OsKeyringDriver for MemoryKeyringDriver {
        fn check_available(&self) -> Result<()> {
            if self.read_only {
                return Err(DriveError::KeystoreUnavailable {
                    detail: "keyring is locked".to_string(),
                });
            }
            self.set_secret(KEYRING_SERVICE, KEYRING_PROBE_ENTRY, KEYRING_PROBE_VALUE)?;
            let val = self.get_secret(KEYRING_SERVICE, KEYRING_PROBE_ENTRY)?;
            self.delete_secret(KEYRING_SERVICE, KEYRING_PROBE_ENTRY)?;
            if val.as_deref().map(String::as_str) != Some(KEYRING_PROBE_VALUE) {
                return Err(DriveError::KeystoreUnavailable {
                    detail: "probe readback mismatch".to_string(),
                });
            }
            Ok(())
        }

        fn set_secret(&self, service: &str, account: &str, secret: &str) -> Result<()> {
            if self.read_only {
                return Err(DriveError::KeystoreUnavailable {
                    detail: "keyring is locked".to_string(),
                });
            }
            self.entries.lock().unwrap().insert(
                (service.to_string(), account.to_string()),
                secret.to_string(),
            );
            Ok(())
        }

        fn get_secret(&self, service: &str, account: &str) -> Result<Option<Zeroizing<String>>> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .get(&(service.to_string(), account.to_string()))
                .cloned()
                .map(Zeroizing::new))
        }

        fn delete_secret(&self, service: &str, account: &str) -> Result<()> {
            self.entries
                .lock()
                .unwrap()
                .remove(&(service.to_string(), account.to_string()));
            Ok(())
        }
    }

    #[test]
    fn os_keyring_store_isolates_accounts_and_round_trips() {
        let store = OsKeyringStore::new(MemoryKeyringDriver::default());
        store.ensure_available().unwrap();

        let url1 = InstanceUrl::parse("https://one.example.com").unwrap();
        let url2 = InstanceUrl::parse("https://two.example.com").unwrap();
        let key1 = AccountKey::new(url1.clone(), "usr_alice").unwrap();
        let key2 = AccountKey::new(url2.clone(), "usr_alice").unwrap();

        let creds1 = StoredCredentials {
            instance_url: url1,
            user_id: "usr_alice".to_string(),
            family_id: Some("oaf_1".to_string()),
            access_token: SecretString::new("tok-1"),
            refresh_token: Some(SecretString::new("ref-1")),
            scope: "drive:read drive:write offline_access".to_string(),
            expires_at_unix: 1000,
            pending_refresh_attempt_id: None,
        };
        let creds2 = StoredCredentials {
            instance_url: url2,
            user_id: "usr_alice".to_string(),
            family_id: Some("oaf_2".to_string()),
            access_token: SecretString::new("tok-2"),
            refresh_token: None,
            scope: "drive:read".to_string(),
            expires_at_unix: 2000,
            pending_refresh_attempt_id: Some("attempt-123".to_string()),
        };

        store.save(&key1, &creds1).unwrap();
        store.save(&key2, &creds2).unwrap();

        assert_eq!(store.load(&key1).unwrap(), Some(creds1));
        assert_eq!(store.load(&key2).unwrap(), Some(creds2));

        store.delete(&key1).unwrap();
        assert_eq!(store.load(&key1).unwrap(), None);
        assert!(store.load(&key2).unwrap().is_some());
        // Deleting an already-deleted entry is idempotent.
        store.delete(&key1).unwrap();
    }

    #[test]
    fn locked_or_readonly_keyring_fails_closed_on_probe() {
        let locked = MemoryKeyringDriver {
            entries: Mutex::new(HashMap::new()),
            read_only: true,
        };
        let store = OsKeyringStore::new(locked);
        let err = store
            .ensure_available()
            .expect_err("locked keyring must fail closed during write/read/delete probe");
        assert!(matches!(err, DriveError::KeystoreUnavailable { .. }));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn native_linux_keyring_fails_closed_when_secret_service_is_absent() {
        // Inside headless Linux CI / container environments without a running D-Bus
        // Secret Service daemon, NativeKeyringDriver MUST fail closed.
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some() {
            return;
        }
        let store = OsKeyringStore::new(NativeKeyringDriver::new());
        let err = store
            .ensure_available()
            .expect_err("headless Linux without Secret Service must fail closed");
        assert!(matches!(err, DriveError::KeystoreUnavailable { .. }));
    }
}
