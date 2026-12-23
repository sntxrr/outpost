//! Explicit opt-in (`--allow-file-keystore`) `0600` XChaCha20-Poly1305 encrypted
//! file keystore backed strictly by an off-file wrapping key:
//! - `systemd-creds` (`LoadCredentialEncrypted=` inside `$CREDENTIALS_DIRECTORY`), OR
//! - interactive Argon2id user passphrase unlocked into memory (`Zeroizing<String>`).
//!
//! NEVER stores an encryption key beside the ciphertext file.

use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::config::AccountKey;
use crate::error::{DriveError, Result};
use crate::keystore::{CredentialStore, StoredCredentials};

const KEYSTORE_FORMAT_VERSION: u8 = 1;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 24;
const KEY_LEN: usize = 32;
const MIN_SYSTEMD_CREDENTIAL_BYTES: usize = 16;

// OWASP/RFC 9106 strong interactive Argon2id defaults (64 MiB, 3 iterations, 1 lane).
const ARGON2_M_COST_KIB: u32 = 65_536;
const ARGON2_T_COST: u32 = 3;
const ARGON2_P_COST: u32 = 1;

// Minimum and maximum Argon2id parameter bounds accepted when decrypting an
// existing file, guarding against downgrade and memory-exhaustion attacks.
const ARGON2_MIN_M_COST_KIB: u32 = 16_384;
const ARGON2_MAX_M_COST_KIB: u32 = 524_288;
const ARGON2_MIN_T_COST: u32 = 2;
const ARGON2_MAX_T_COST: u32 = 16;
const ARGON2_MIN_P_COST: u32 = 1;
const ARGON2_MAX_P_COST: u32 = 16;

/// Off-file wrapping key source for `FileKeystore`.
#[derive(Clone)]
pub enum FileKeySource {
    /// Wrapping key supplied by `systemd-creds` (`LoadCredentialEncrypted=`).
    /// Reads `<credentials_dir>/<credential_name>` where `credentials_dir`
    /// defaults to `$CREDENTIALS_DIRECTORY`. Fails closed if the credential
    /// resides in the same directory as the keystore file or has group/other permissions.
    SystemdCredential {
        credential_name: String,
        credentials_dir: Option<PathBuf>,
    },
    /// Interactive user passphrase held only in zeroized memory and stretched
    /// via Argon2id on unlock. Never written to disk.
    Passphrase(Zeroizing<String>),
}

impl fmt::Debug for FileKeySource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SystemdCredential {
                credential_name,
                credentials_dir,
            } => f
                .debug_struct("FileKeySource::SystemdCredential")
                .field("credential_name", credential_name)
                .field("credentials_dir", credentials_dir)
                .finish(),
            Self::Passphrase(_) => f.write_str("FileKeySource::Passphrase([REDACTED])"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum EnvelopeKeyMode {
    SystemdCreds,
    Argon2idPassphrase,
}

impl EnvelopeKeyMode {
    fn aad_label(self) -> &'static str {
        match self {
            Self::SystemdCreds => "outpost-drive-keystore:v1:systemd_creds",
            Self::Argon2idPassphrase => "outpost-drive-keystore:v1:argon2id_passphrase",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Argon2EnvelopeParams {
    m_cost_kib: u32,
    t_cost: u32,
    p_cost: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EncryptedKeystoreEnvelope {
    version: u8,
    cipher: String,
    key_mode: EnvelopeKeyMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    argon2: Option<Argon2EnvelopeParams>,
    salt_b64: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct KeystorePlaintext {
    accounts: BTreeMap<String, StoredCredentials>,
}

/// Encrypted `0600` XChaCha20-Poly1305 file keystore.
pub struct FileKeystore {
    path: PathBuf,
    key_source: FileKeySource,
}

impl FileKeystore {
    /// Validates the keystore path and off-file wrapping key source before returning
    /// a handle. Fails closed on invalid/co-located/permissive key material or
    /// overly permissive existing keystore files.
    pub fn open(path: PathBuf, key_source: FileKeySource) -> Result<Self> {
        if path.as_os_str().is_empty() {
            return Err(DriveError::KeystoreInvalidConfig(
                "keystore file path must not be empty".to_string(),
            ));
        }
        let Some(parent) = path.parent() else {
            return Err(DriveError::KeystoreInvalidConfig(
                "keystore file path must have a parent directory".to_string(),
            ));
        };
        if parent.as_os_str().is_empty() {
            return Err(DriveError::KeystoreInvalidConfig(
                "keystore file path must include a directory".to_string(),
            ));
        }

        let store = Self { path, key_source };
        // Eagerly validate wrapping key constraints (never beside ciphertext, non-empty,
        // strict perms) and existing keystore permissions if the file already exists.
        store.validate_key_source()?;
        if store.path.exists() {
            verify_keystore_file_permissions(&store.path)?;
            // Also verify we can decrypt the existing keystore immediately so wrong
            // passphrases/credentials fail fast on open.
            let _ = store.read_all()?;
        }
        Ok(store)
    }

    /// Returns the filesystem path of the encrypted keystore file.
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn expected_mode(&self) -> EnvelopeKeyMode {
        match self.key_source {
            FileKeySource::SystemdCredential { .. } => EnvelopeKeyMode::SystemdCreds,
            FileKeySource::Passphrase(_) => EnvelopeKeyMode::Argon2idPassphrase,
        }
    }

    fn validate_key_source(&self) -> Result<()> {
        match &self.key_source {
            FileKeySource::Passphrase(pass) => {
                if pass.is_empty() {
                    return Err(DriveError::KeystoreInvalidConfig(
                        "passphrase must not be empty".to_string(),
                    ));
                }
                Ok(())
            }
            FileKeySource::SystemdCredential {
                credential_name,
                credentials_dir,
            } => {
                let _ = self
                    .load_systemd_credential_bytes(credential_name, credentials_dir.as_deref())?;
                Ok(())
            }
        }
    }

    fn load_systemd_credential_bytes(
        &self,
        credential_name: &str,
        credentials_dir_override: Option<&Path>,
    ) -> Result<Zeroizing<Vec<u8>>> {
        if credential_name.is_empty()
            || credential_name == "."
            || credential_name == ".."
            || credential_name.contains('/')
            || credential_name.contains('\\')
            || credential_name.contains('\0')
        {
            return Err(DriveError::KeystoreInvalidConfig(format!(
                "invalid systemd credential name {credential_name:?}"
            )));
        }

        let creds_dir = match credentials_dir_override {
            Some(dir) => dir.to_path_buf(),
            None => std::env::var_os("CREDENTIALS_DIRECTORY")
                .map(PathBuf::from)
                .ok_or_else(|| {
                    DriveError::KeystoreInvalidConfig(
                        "CREDENTIALS_DIRECTORY is not set; pass a systemd LoadCredentialEncrypted= credential or use a passphrase".to_string(),
                    )
                })?,
        };

        let cred_path = creds_dir.join(credential_name);
        let cred_canonical = fs::canonicalize(&cred_path).map_err(|e| {
            DriveError::KeystoreInvalidConfig(format!(
                "failed to open systemd credential at {}: {e}",
                cred_path.display()
            ))
        })?;

        let meta = fs::metadata(&cred_canonical).map_err(|source| DriveError::Io {
            path: cred_canonical.clone(),
            source,
        })?;
        if !meta.is_file() {
            return Err(DriveError::KeystoreInvalidConfig(format!(
                "systemd credential {} is not a regular file",
                cred_canonical.display()
            )));
        }

        // Enforce ADR-0039 invariant: wrapping key MUST NOT live beside the encrypted keystore file.
        if let (Some(cred_parent), Some(ks_parent)) = (cred_canonical.parent(), self.path.parent())
        {
            let ks_parent_canon =
                fs::canonicalize(ks_parent).unwrap_or_else(|_| ks_parent.to_path_buf());
            if cred_parent == ks_parent_canon {
                return Err(DriveError::KeystoreInvalidConfig(
                    "wrapping key file must not live in the same directory as the encrypted keystore file".to_string(),
                ));
            }
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = meta.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                return Err(DriveError::KeystoreInvalidConfig(format!(
                    "systemd credential {} has overly broad permissions {:04o} (must not be group/world accessible)",
                    cred_canonical.display(),
                    mode
                )));
            }
        }

        let bytes = Zeroizing::new(fs::read(&cred_canonical).map_err(|source| DriveError::Io {
            path: cred_canonical.clone(),
            source,
        })?);
        if bytes.len() < MIN_SYSTEMD_CREDENTIAL_BYTES {
            return Err(DriveError::KeystoreInvalidConfig(format!(
                "systemd credential {} must be at least {MIN_SYSTEMD_CREDENTIAL_BYTES} bytes (got {})",
                cred_canonical.display(),
                bytes.len()
            )));
        }
        Ok(bytes)
    }

    fn derive_wrapping_key(
        &self,
        salt: &[u8],
        argon2_params: Option<&Argon2EnvelopeParams>,
    ) -> Result<Zeroizing<[u8; KEY_LEN]>> {
        match &self.key_source {
            FileKeySource::SystemdCredential {
                credential_name,
                credentials_dir,
            } => {
                let cred = self
                    .load_systemd_credential_bytes(credential_name, credentials_dir.as_deref())?;
                let mut hasher = Sha256::new();
                hasher.update(b"outpost-drive.keystore.v1.systemd-creds\0");
                hasher.update(salt);
                hasher.update(cred.as_slice());
                let digest = hasher.finalize();
                let mut key = Zeroizing::new([0u8; KEY_LEN]);
                key.copy_from_slice(&digest);
                Ok(key)
            }
            FileKeySource::Passphrase(passphrase) => {
                if passphrase.is_empty() {
                    return Err(DriveError::KeystoreInvalidConfig(
                        "passphrase must not be empty".to_string(),
                    ));
                }
                let (m_cost, t_cost, p_cost) = match argon2_params {
                    Some(p) => {
                        if !(ARGON2_MIN_M_COST_KIB..=ARGON2_MAX_M_COST_KIB).contains(&p.m_cost_kib)
                            || !(ARGON2_MIN_T_COST..=ARGON2_MAX_T_COST).contains(&p.t_cost)
                            || !(ARGON2_MIN_P_COST..=ARGON2_MAX_P_COST).contains(&p.p_cost)
                        {
                            return Err(DriveError::KeystoreDecryptionFailed(
                                "Argon2id parameters in keystore envelope are outside safe bounds"
                                    .to_string(),
                            ));
                        }
                        (p.m_cost_kib, p.t_cost, p.p_cost)
                    }
                    None => (ARGON2_M_COST_KIB, ARGON2_T_COST, ARGON2_P_COST),
                };
                let params = Params::new(m_cost, t_cost, p_cost, Some(KEY_LEN)).map_err(|e| {
                    DriveError::KeystoreDecryptionFailed(format!("invalid Argon2id params: {e}"))
                })?;
                let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
                let mut key = Zeroizing::new([0u8; KEY_LEN]);
                argon2
                    .hash_password_into(passphrase.as_bytes(), salt, key.as_mut())
                    .map_err(|e| {
                        DriveError::KeystoreDecryptionFailed(format!(
                            "Argon2id key derivation failed: {e}"
                        ))
                    })?;
                Ok(key)
            }
        }
    }

    fn read_all(&self) -> Result<KeystorePlaintext> {
        if !self.path.exists() {
            return Ok(KeystorePlaintext::default());
        }
        verify_keystore_file_permissions(&self.path)?;

        let raw = fs::read(&self.path).map_err(|source| DriveError::Io {
            path: self.path.clone(),
            source,
        })?;
        let env: EncryptedKeystoreEnvelope = serde_json::from_slice(&raw).map_err(|e| {
            DriveError::KeystoreDecryptionFailed(format!("malformed keystore envelope: {e}"))
        })?;

        if env.version != KEYSTORE_FORMAT_VERSION {
            return Err(DriveError::KeystoreDecryptionFailed(format!(
                "unsupported keystore format version {}",
                env.version
            )));
        }
        if env.cipher != "xchacha20-poly1305" {
            return Err(DriveError::KeystoreDecryptionFailed(format!(
                "unsupported keystore cipher {:?}",
                env.cipher
            )));
        }
        if env.key_mode != self.expected_mode() {
            return Err(DriveError::KeystoreDecryptionFailed(
                "keystore envelope key mode does not match configured wrapping key source"
                    .to_string(),
            ));
        }

        let salt = BASE64_STD.decode(&env.salt_b64).map_err(|e| {
            DriveError::KeystoreDecryptionFailed(format!("invalid keystore salt: {e}"))
        })?;
        if salt.len() != SALT_LEN {
            return Err(DriveError::KeystoreDecryptionFailed(
                "invalid keystore salt length".to_string(),
            ));
        }

        let nonce_bytes = BASE64_STD.decode(&env.nonce_b64).map_err(|e| {
            DriveError::KeystoreDecryptionFailed(format!("invalid keystore nonce: {e}"))
        })?;
        if nonce_bytes.len() != NONCE_LEN {
            return Err(DriveError::KeystoreDecryptionFailed(
                "invalid keystore nonce length".to_string(),
            ));
        }

        let ciphertext = BASE64_STD.decode(&env.ciphertext_b64).map_err(|e| {
            DriveError::KeystoreDecryptionFailed(format!("invalid keystore ciphertext: {e}"))
        })?;

        if env.key_mode == EnvelopeKeyMode::Argon2idPassphrase && env.argon2.is_none() {
            return Err(DriveError::KeystoreDecryptionFailed(
                "missing Argon2id parameters in keystore envelope".to_string(),
            ));
        }

        let key = self.derive_wrapping_key(&salt, env.argon2.as_ref())?;
        let cipher = XChaCha20Poly1305::new(key.as_ref().into());
        let nonce = XNonce::from_slice(&nonce_bytes);
        let plaintext = Zeroizing::new(
            cipher
                .decrypt(
                    nonce,
                    Payload {
                        msg: &ciphertext,
                        aad: env.key_mode.aad_label().as_bytes(),
                    },
                )
                .map_err(|_| {
                    DriveError::KeystoreDecryptionFailed(
                        "authentication failed (wrong passphrase/credential or tampered keystore)"
                            .to_string(),
                    )
                })?,
        );

        serde_json::from_slice::<KeystorePlaintext>(&plaintext).map_err(|e| {
            DriveError::KeystoreDecryptionFailed(format!("corrupt keystore plaintext: {e}"))
        })
    }

    fn write_all(&self, data: &KeystorePlaintext) -> Result<()> {
        let parent = self.path.parent().ok_or_else(|| {
            DriveError::KeystoreInvalidConfig("keystore path has no parent directory".to_string())
        })?;
        ensure_private_dir(parent)?;

        let mut salt = [0u8; SALT_LEN];
        let mut nonce_bytes = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut salt);
        OsRng.fill_bytes(&mut nonce_bytes);

        let key_mode = self.expected_mode();
        let argon2 = match key_mode {
            EnvelopeKeyMode::Argon2idPassphrase => Some(Argon2EnvelopeParams {
                m_cost_kib: ARGON2_M_COST_KIB,
                t_cost: ARGON2_T_COST,
                p_cost: ARGON2_P_COST,
            }),
            EnvelopeKeyMode::SystemdCreds => None,
        };

        let key = self.derive_wrapping_key(&salt, argon2.as_ref())?;
        let plaintext = Zeroizing::new(serde_json::to_vec(data).map_err(|e| {
            DriveError::KeystoreIo(format!("failed to serialize keystore payload: {e}"))
        })?);

        let cipher = XChaCha20Poly1305::new(key.as_ref().into());
        let nonce = XNonce::from_slice(&nonce_bytes);
        let ciphertext = cipher
            .encrypt(
                nonce,
                Payload {
                    msg: plaintext.as_slice(),
                    aad: key_mode.aad_label().as_bytes(),
                },
            )
            .map_err(|_| {
                DriveError::KeystoreIo("XChaCha20-Poly1305 encryption failed".to_string())
            })?;

        let envelope = EncryptedKeystoreEnvelope {
            version: KEYSTORE_FORMAT_VERSION,
            cipher: "xchacha20-poly1305".to_string(),
            key_mode,
            argon2,
            salt_b64: BASE64_STD.encode(salt),
            nonce_b64: BASE64_STD.encode(nonce_bytes),
            ciphertext_b64: BASE64_STD.encode(ciphertext),
        };

        let encoded = serde_json::to_vec_pretty(&envelope).map_err(|e| {
            DriveError::KeystoreIo(format!("failed to encode keystore envelope: {e}"))
        })?;

        atomic_write_0600(&self.path, &encoded)
    }
}

impl CredentialStore for FileKeystore {
    fn save(&self, key: &AccountKey, creds: &StoredCredentials) -> Result<()> {
        let mut store = self.read_all()?;
        store.accounts.insert(key.storage_id(), creds.clone());
        self.write_all(&store)
    }

    fn load(&self, key: &AccountKey) -> Result<Option<StoredCredentials>> {
        let store = self.read_all()?;
        Ok(store.accounts.get(&key.storage_id()).cloned())
    }

    fn delete(&self, key: &AccountKey) -> Result<()> {
        if !self.path.exists() {
            return Ok(());
        }
        let mut store = self.read_all()?;
        if store.accounts.remove(&key.storage_id()).is_some() {
            self.write_all(&store)?;
        }
        Ok(())
    }
}

fn ensure_private_dir(dir: &Path) -> Result<()> {
    if !dir.exists() {
        fs::create_dir_all(dir).map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|source| {
                DriveError::Io {
                    path: dir.to_path_buf(),
                    source,
                }
            })?;
        }
    }
    Ok(())
}

fn verify_keystore_file_permissions(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(DriveError::KeystoreInvalidConfig(format!(
            "keystore path {} must be a regular file (not a symlink)",
            path.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o177 != 0 {
            return Err(DriveError::KeystoreInvalidConfig(format!(
                "keystore file {} has unsafe permissions {:04o}; expected 0600",
                path.display(),
                mode
            )));
        }
    }
    Ok(())
}

fn atomic_write_0600(target: &Path, bytes: &[u8]) -> Result<()> {
    let parent = target.parent().ok_or_else(|| {
        DriveError::KeystoreInvalidConfig("keystore path has no parent directory".to_string())
    })?;
    let file_name = target.file_name().and_then(|n| n.to_str()).ok_or_else(|| {
        DriveError::KeystoreInvalidConfig("invalid keystore filename".to_string())
    })?;

    let mut suffix = [0u8; 8];
    OsRng.fill_bytes(&mut suffix);
    let tmp_name = format!(
        ".{file_name}.tmp.{}",
        suffix
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    );
    let tmp_path = parent.join(tmp_name);

    let mut file = create_0600_file(&tmp_path)?;
    if let Err(source) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(DriveError::Io {
            path: tmp_path,
            source,
        });
    }
    drop(file);

    if let Err(source) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(DriveError::Io {
            path: target.to_path_buf(),
            source,
        });
    }
    Ok(())
}

fn create_0600_file(path: &Path) -> Result<File> {
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path).map_err(|source| DriveError::Io {
        path: path.to_path_buf(),
        source,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::config::InstanceUrl;
    use crate::keystore::{passphrase_secret, SecretString};
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    fn sample_entry() -> (AccountKey, StoredCredentials) {
        let url = InstanceUrl::parse("https://drive.example.test").unwrap();
        let key = AccountKey::new(url.clone(), "usr_maya").unwrap();
        let creds = StoredCredentials {
            instance_url: url,
            user_id: "usr_maya".to_string(),
            family_id: Some("oaf_drive_1".to_string()),
            access_token: SecretString::new("access-secret-value-123"),
            refresh_token: Some(SecretString::new("refresh-secret-value-456")),
            scope: "drive:read drive:write offline_access".to_string(),
            expires_at_unix: 1_900_000_000,
        };
        (key, creds)
    }

    #[test]
    fn passphrase_file_keystore_encrypts_at_0600_and_rejects_wrong_passphrase_or_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let ks_path = dir.path().join("sub").join("credentials.enc");
        let (key, creds) = sample_entry();

        let store = FileKeystore::open(
            ks_path.clone(),
            FileKeySource::Passphrase(passphrase_secret("correct horse battery staple")),
        )
        .unwrap();
        store.save(&key, &creds).unwrap();

        // 1. Verify file mode is strictly 0600 and plaintext secrets do not appear on disk.
        #[cfg(unix)]
        {
            let mode = fs::metadata(&ks_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "keystore file must be 0600");
        }
        let raw = fs::read_to_string(&ks_path).unwrap();
        assert!(!raw.contains("access-secret-value-123"));
        assert!(!raw.contains("refresh-secret-value-456"));
        assert!(!raw.contains("correct horse battery staple"));
        assert!(raw.contains("xchacha20-poly1305"));

        // 2. Re-open with the right passphrase and load back cleanly.
        let reopened = FileKeystore::open(
            ks_path.clone(),
            FileKeySource::Passphrase(passphrase_secret("correct horse battery staple")),
        )
        .unwrap();
        assert_eq!(reopened.load(&key).unwrap(), Some(creds.clone()));

        // 3. Re-open with the wrong passphrase -> fails closed with KeystoreDecryptionFailed.
        let wrong_err = match FileKeystore::open(
            ks_path.clone(),
            FileKeySource::Passphrase(passphrase_secret("wrong passphrase")),
        ) {
            Ok(_) => panic!("wrong passphrase must fail"),
            Err(e) => e,
        };
        assert!(matches!(wrong_err, DriveError::KeystoreDecryptionFailed(_)));

        // 4. Tamper with ciphertext -> fails authentication cleanly.
        let mut env: EncryptedKeystoreEnvelope = serde_json::from_str(&raw).unwrap();
        let mut ct = BASE64_STD.decode(&env.ciphertext_b64).unwrap();
        ct[0] ^= 0xff;
        env.ciphertext_b64 = BASE64_STD.encode(ct);
        fs::write(&ks_path, serde_json::to_vec(&env).unwrap()).unwrap();
        let tamper_err = match FileKeystore::open(
            ks_path.clone(),
            FileKeySource::Passphrase(passphrase_secret("correct horse battery staple")),
        ) {
            Ok(_) => panic!("tampered ciphertext must fail"),
            Err(e) => e,
        };
        assert!(matches!(
            tamper_err,
            DriveError::KeystoreDecryptionFailed(_)
        ));
    }

    #[test]
    fn systemd_creds_file_keystore_round_trips_and_forbids_colocated_or_broad_keys() {
        let ks_dir = tempfile::tempdir().unwrap();
        let creds_dir = tempfile::tempdir().unwrap();

        let cred_file = creds_dir.path().join("drive-keystore-key");
        let mut key_material = [0u8; 32];
        OsRng.fill_bytes(&mut key_material);
        fs::write(&cred_file, key_material).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&cred_file, fs::Permissions::from_mode(0o400)).unwrap();

        let ks_path = ks_dir.path().join("credentials.enc");
        let (key, creds) = sample_entry();

        let store = FileKeystore::open(
            ks_path.clone(),
            FileKeySource::SystemdCredential {
                credential_name: "drive-keystore-key".to_string(),
                credentials_dir: Some(creds_dir.path().to_path_buf()),
            },
        )
        .unwrap();
        store.save(&key, &creds).unwrap();
        assert_eq!(store.load(&key).unwrap(), Some(creds));

        // 1. Key stored beside the ciphertext in the SAME directory MUST fail closed!
        let colocated_key = ks_dir.path().join("bad-key");
        fs::write(&colocated_key, key_material).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&colocated_key, fs::Permissions::from_mode(0o400)).unwrap();
        let colocated_err = match FileKeystore::open(
            ks_path.clone(),
            FileKeySource::SystemdCredential {
                credential_name: "bad-key".to_string(),
                credentials_dir: Some(ks_dir.path().to_path_buf()),
            },
        ) {
            Ok(_) => panic!("wrapping key beside ciphertext must be rejected"),
            Err(e) => e,
        };
        assert!(matches!(
            colocated_err,
            DriveError::KeystoreInvalidConfig(_)
        ));

        // 2. Credential file with 0644 permissions MUST fail closed!
        #[cfg(unix)]
        {
            fs::set_permissions(&cred_file, fs::Permissions::from_mode(0o644)).unwrap();
            let perm_err = match FileKeystore::open(
                ks_path.clone(),
                FileKeySource::SystemdCredential {
                    credential_name: "drive-keystore-key".to_string(),
                    credentials_dir: Some(creds_dir.path().to_path_buf()),
                },
            ) {
                Ok(_) => panic!("world-readable credential must fail closed"),
                Err(e) => e,
            };
            assert!(matches!(perm_err, DriveError::KeystoreInvalidConfig(_)));
            fs::set_permissions(&cred_file, fs::Permissions::from_mode(0o400)).unwrap();
        }

        // 3. Keystore file loosened to 0644 MUST fail closed!
        #[cfg(unix)]
        {
            fs::set_permissions(&ks_path, fs::Permissions::from_mode(0o644)).unwrap();
            let ks_perm_err = match FileKeystore::open(
                ks_path.clone(),
                FileKeySource::SystemdCredential {
                    credential_name: "drive-keystore-key".to_string(),
                    credentials_dir: Some(creds_dir.path().to_path_buf()),
                },
            ) {
                Ok(_) => panic!("0644 keystore file must fail closed"),
                Err(e) => e,
            };
            assert!(matches!(ks_perm_err, DriveError::KeystoreInvalidConfig(_)));
            fs::set_permissions(&ks_path, fs::Permissions::from_mode(0o600)).unwrap();
        }

        // 4. Opening a systemd-creds keystore with a passphrase fails closed (mode mismatch).
        let mode_err = match FileKeystore::open(
            ks_path.clone(),
            FileKeySource::Passphrase(passphrase_secret("wrong mode")),
        ) {
            Ok(_) => panic!("mode mismatch must fail closed"),
            Err(e) => e,
        };
        assert!(matches!(mode_err, DriveError::KeystoreDecryptionFailed(_)));

        // 5. Empty passphrase fails closed.
        let empty_err = match FileKeystore::open(
            ks_dir.path().join("empty-pass.enc"),
            FileKeySource::Passphrase(passphrase_secret("")),
        ) {
            Ok(_) => panic!("empty passphrase must fail closed"),
            Err(e) => e,
        };
        assert!(matches!(empty_err, DriveError::KeystoreInvalidConfig(_)));

        // 6. Symlink at keystore path fails closed.
        #[cfg(unix)]
        {
            let link_path = ks_dir.path().join("symlink.enc");
            std::os::unix::fs::symlink(&ks_path, &link_path).unwrap();
            let sym_err = match FileKeystore::open(
                link_path,
                FileKeySource::SystemdCredential {
                    credential_name: "drive-keystore-key".to_string(),
                    credentials_dir: Some(creds_dir.path().to_path_buf()),
                },
            ) {
                Ok(_) => panic!("symlink keystore must fail closed"),
                Err(e) => e,
            };
            assert!(matches!(sym_err, DriveError::KeystoreInvalidConfig(_)));
        }

        // 7. Delete removes the entry cleanly.
        let reopened = FileKeystore::open(
            ks_path,
            FileKeySource::SystemdCredential {
                credential_name: "drive-keystore-key".to_string(),
                credentials_dir: Some(creds_dir.path().to_path_buf()),
            },
        )
        .unwrap();
        reopened.delete(&key).unwrap();
        assert_eq!(reopened.load(&key).unwrap(), None);
    }
}
