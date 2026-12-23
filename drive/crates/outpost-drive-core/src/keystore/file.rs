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
use std::sync::Mutex;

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
const MIN_SYSTEMD_CREDENTIAL_BYTES: usize = 32;
const HKDF_INFO_SYSTEMD_CREDS: &[u8] = b"outpost-drive.keystore.v1.systemd-creds";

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
    /// Reads `$CREDENTIALS_DIRECTORY/<credential_name>`. Fails closed if
    /// `$CREDENTIALS_DIRECTORY` is unset, overlaps the keystore directory tree,
    /// has group-write/world permissions, or contains fewer than 32 bytes.
    SystemdCredential {
        credential_name: String,
        #[cfg(test)]
        credentials_dir_override: Option<PathBuf>,
    },
    /// Interactive user passphrase held only in zeroized memory and stretched
    /// via Argon2id on unlock. Never written to disk.
    Passphrase(Zeroizing<String>),
}

impl FileKeySource {
    /// Creates a `systemd-creds` wrapping key source that reads strictly from
    /// `$CREDENTIALS_DIRECTORY/<credential_name>`.
    pub fn systemd_credential(credential_name: impl Into<String>) -> Self {
        Self::SystemdCredential {
            credential_name: credential_name.into(),
            #[cfg(test)]
            credentials_dir_override: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn systemd_credential_from_dir(
        credential_name: impl Into<String>,
        credentials_dir: PathBuf,
    ) -> Self {
        Self::SystemdCredential {
            credential_name: credential_name.into(),
            credentials_dir_override: Some(credentials_dir),
        }
    }
}

impl fmt::Debug for FileKeySource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SystemdCredential {
                credential_name, ..
            } => f
                .debug_struct("FileKeySource::SystemdCredential")
                .field("credential_name", credential_name)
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

/// Encrypted `0600` XChaCha20-Poly1305 file keystore serialized across both
/// threads (in-process mutex) and processes (advisory OS file lock).
pub struct FileKeystore {
    path: PathBuf,
    key_source: FileKeySource,
    lock: Mutex<()>,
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

        let store = Self {
            path,
            key_source,
            lock: Mutex::new(()),
        };
        store.validate_key_source()?;
        if keystore_file_present(&store.path)? {
            verify_keystore_file_permissions(&store.path)?;
            let _ = store.read_all_unlocked()?;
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
                #[cfg(test)]
                credentials_dir_override,
            } => {
                #[cfg(test)]
                let dir_override = credentials_dir_override.as_deref();
                #[cfg(not(test))]
                let dir_override: Option<&Path> = None;

                let _ = self.load_systemd_credential_bytes(credential_name, dir_override)?;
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

        let creds_dir_canonical = fs::canonicalize(&creds_dir).map_err(|e| {
            DriveError::KeystoreInvalidConfig(format!(
                "failed to open systemd credentials directory {}: {e}",
                creds_dir.display()
            ))
        })?;

        let cred_path = creds_dir_canonical.join(credential_name);
        let cred_canonical = fs::canonicalize(&cred_path).map_err(|e| {
            DriveError::KeystoreInvalidConfig(format!(
                "failed to open systemd credential at {}: {e}",
                cred_path.display()
            ))
        })?;

        // Ensure the resolved credential stays inside $CREDENTIALS_DIRECTORY (no symlink escape).
        if !cred_canonical.starts_with(&creds_dir_canonical) {
            return Err(DriveError::KeystoreInvalidConfig(format!(
                "systemd credential {} resolves outside CREDENTIALS_DIRECTORY",
                cred_path.display()
            )));
        }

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

        // Enforce ADR-0039 invariant: wrapping key MUST NOT live beside or anywhere inside
        // the keystore's directory tree (nor may the keystore live inside $CREDENTIALS_DIRECTORY).
        if let Some(ks_parent) = self.path.parent() {
            let ks_parent_canon = canonicalize_nearest_ancestor(ks_parent);
            if cred_canonical.starts_with(&ks_parent_canon)
                || ks_parent_canon.starts_with(&creds_dir_canonical)
            {
                return Err(DriveError::KeystoreInvalidConfig(
                    "wrapping key directory must not overlap with the encrypted keystore directory tree".to_string(),
                ));
            }
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = meta.permissions().mode() & 0o777;
            // Allow owner read/write and group read (systemd adds a read ACL for
            // system services with `User=`, which surfaces as the group-read mask bit),
            // while rejecting group-write, group-exec, and all world permissions.
            if mode & 0o037 != 0 {
                return Err(DriveError::KeystoreInvalidConfig(format!(
                    "systemd credential {} has overly broad permissions {:04o} (group-write/exec and world access forbidden)",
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
                #[cfg(test)]
                credentials_dir_override,
            } => {
                #[cfg(test)]
                let dir_override = credentials_dir_override.as_deref();
                #[cfg(not(test))]
                let dir_override: Option<&Path> = None;

                let cred = self.load_systemd_credential_bytes(credential_name, dir_override)?;
                Ok(hkdf_sha256_32(
                    salt,
                    cred.as_slice(),
                    HKDF_INFO_SYSTEMD_CREDS,
                ))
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

    fn acquire_file_lock(&self) -> Result<File> {
        let parent = self.path.parent().ok_or_else(|| {
            DriveError::KeystoreInvalidConfig("keystore path has no parent directory".to_string())
        })?;
        ensure_private_dir(parent)?;

        let file_name = self
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| {
                DriveError::KeystoreInvalidConfig("invalid keystore filename".to_string())
            })?;
        let lock_path = parent.join(format!(".{file_name}.lock"));

        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let lock_file = opts.open(&lock_path).map_err(|source| DriveError::Io {
            path: lock_path.clone(),
            source,
        })?;
        lock_file.lock().map_err(|source| DriveError::Io {
            path: lock_path,
            source,
        })?;
        Ok(lock_file)
    }

    fn read_all_unlocked(&self) -> Result<KeystorePlaintext> {
        if !keystore_file_present(&self.path)? {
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

    fn write_all_unlocked(&self, data: &KeystorePlaintext) -> Result<()> {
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
        let _guard = self
            .lock
            .lock()
            .map_err(|_| DriveError::KeystoreIo("keystore mutex poisoned".to_string()))?;
        let _flock = self.acquire_file_lock()?;
        let mut store = self.read_all_unlocked()?;
        store.accounts.insert(key.storage_id(), creds.clone());
        self.write_all_unlocked(&store)
    }

    fn load(&self, key: &AccountKey) -> Result<Option<StoredCredentials>> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| DriveError::KeystoreIo("keystore mutex poisoned".to_string()))?;
        if !keystore_file_present(&self.path)? {
            return Ok(None);
        }
        let _flock = self.acquire_file_lock()?;
        let store = self.read_all_unlocked()?;
        Ok(store.accounts.get(&key.storage_id()).cloned())
    }

    fn delete(&self, key: &AccountKey) -> Result<()> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| DriveError::KeystoreIo("keystore mutex poisoned".to_string()))?;
        if !keystore_file_present(&self.path)? {
            return Ok(());
        }
        let _flock = self.acquire_file_lock()?;
        let mut store = self.read_all_unlocked()?;
        if store.accounts.remove(&key.storage_id()).is_some() {
            self.write_all_unlocked(&store)?;
        }
        Ok(())
    }
}

/// Pure-Rust RFC 5869 HKDF-SHA256 deriving a single 32-byte output key.
fn hkdf_sha256_32(salt: &[u8], ikm: &[u8], info: &[u8]) -> Zeroizing<[u8; KEY_LEN]> {
    let prk = hmac_sha256(salt, ikm);
    let mut expand_input = Zeroizing::new(Vec::with_capacity(info.len() + 1));
    expand_input.extend_from_slice(info);
    expand_input.push(1u8);
    hmac_sha256(prk.as_ref(), expand_input.as_slice())
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> Zeroizing<[u8; 32]> {
    const BLOCK_SIZE: usize = 64;
    let mut k_block = Zeroizing::new([0u8; BLOCK_SIZE]);
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        k_block[..32].copy_from_slice(&digest);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = Zeroizing::new([0x36u8; BLOCK_SIZE]);
    let mut opad = Zeroizing::new([0x5cu8; BLOCK_SIZE]);
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad.as_ref());
    inner.update(msg);
    let mut inner_hash = Zeroizing::new([0u8; 32]);
    inner_hash.copy_from_slice(&inner.finalize());

    let mut outer = Sha256::new();
    outer.update(opad.as_ref());
    outer.update(inner_hash.as_ref());
    let outer_hash = outer.finalize();

    let mut out = Zeroizing::new([0u8; 32]);
    out.copy_from_slice(&outer_hash);
    out
}

/// Resolves the canonical path of `path` or, if `path` does not yet exist,
/// canonicalizes its deepest existing ancestor and appends the remaining segments.
fn canonicalize_nearest_ancestor(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon;
    }
    let mut tail = Vec::new();
    let mut cur = path;
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            tail.push(name.to_os_string());
        }
        if let Ok(mut canon) = fs::canonicalize(parent) {
            for seg in tail.into_iter().rev() {
                canon.push(seg);
            }
            return canon;
        }
        cur = parent;
    }
    path.to_path_buf()
}

/// Returns `Ok(true)` if any entry exists at `path`, `Ok(false)` ONLY on `NotFound`,
/// and propagates permission or other filesystem errors instead of masking them as empty.
fn keystore_file_present(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(source) => Err(DriveError::Io {
            path: path.to_path_buf(),
            source,
        }),
    }
}

/// Ensures `dir` exists, setting mode `0700` on every newly created directory
/// component and rejecting an existing group- or world-writable parent directory.
fn ensure_private_dir(dir: &Path) -> Result<()> {
    let mut missing = Vec::new();
    let mut cur = dir;
    while !cur.exists() {
        missing.push(cur.to_path_buf());
        match cur.parent() {
            Some(p) if !p.as_os_str().is_empty() => cur = p,
            _ => break,
        }
    }

    for seg in missing.into_iter().rev() {
        fs::create_dir(&seg).map_err(|source| DriveError::Io {
            path: seg.clone(),
            source,
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&seg, fs::Permissions::from_mode(0o700)).map_err(|source| {
                DriveError::Io {
                    path: seg.clone(),
                    source,
                }
            })?;
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::metadata(dir).map_err(|source| DriveError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o022 != 0 {
            return Err(DriveError::KeystoreInvalidConfig(format!(
                "keystore directory {} has unsafe permissions {:04o} (must not be group/world writable)",
                dir.display(),
                mode
            )));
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

    // Fsync parent directory so a sudden power loss cannot revert the rename to
    // an older already-rotated refresh token.
    #[cfg(unix)]
    {
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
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
            pending_refresh_attempt_id: None,
        };
        (key, creds)
    }

    #[test]
    fn passphrase_file_keystore_encrypts_at_0600_and_rejects_wrong_passphrase_or_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let ks_path = dir.path().join("a").join("b").join("credentials.enc");
        let (key, creds) = sample_entry();

        let store = FileKeystore::open(
            ks_path.clone(),
            FileKeySource::Passphrase(passphrase_secret("correct horse battery staple")),
        )
        .unwrap();
        store.save(&key, &creds).unwrap();

        // 1. Verify file mode is strictly 0600 and every created parent directory is 0700.
        #[cfg(unix)]
        {
            let mode = fs::metadata(&ks_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "keystore file must be 0600");
            assert_eq!(
                fs::metadata(dir.path().join("a"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(dir.path().join("a").join("b"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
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
    fn systemd_creds_file_keystore_round_trips_and_enforces_tree_and_perm_invariants() {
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
            FileKeySource::systemd_credential_from_dir(
                "drive-keystore-key",
                creds_dir.path().to_path_buf(),
            ),
        )
        .unwrap();
        store.save(&key, &creds).unwrap();
        assert_eq!(store.load(&key).unwrap(), Some(creds.clone()));

        // 1. Group-read (0440, matching systemd User= read ACLs) is accepted;
        //    group-write (0660) and world-read (0644) fail closed.
        #[cfg(unix)]
        {
            fs::set_permissions(&cred_file, fs::Permissions::from_mode(0o440)).unwrap();
            let acl_store = FileKeystore::open(
                ks_path.clone(),
                FileKeySource::systemd_credential_from_dir(
                    "drive-keystore-key",
                    creds_dir.path().to_path_buf(),
                ),
            )
            .unwrap();
            assert_eq!(acl_store.load(&key).unwrap(), Some(creds));

            for bad_mode in [0o644, 0o660, 0o404] {
                fs::set_permissions(&cred_file, fs::Permissions::from_mode(bad_mode)).unwrap();
                let perm_err = match FileKeystore::open(
                    ks_path.clone(),
                    FileKeySource::systemd_credential_from_dir(
                        "drive-keystore-key",
                        creds_dir.path().to_path_buf(),
                    ),
                ) {
                    Ok(_) => panic!("mode {bad_mode:04o} credential must fail closed"),
                    Err(e) => e,
                };
                assert!(matches!(perm_err, DriveError::KeystoreInvalidConfig(_)));
            }
            fs::set_permissions(&cred_file, fs::Permissions::from_mode(0o400)).unwrap();
        }

        // 2. Key stored beside OR inside a child directory of the keystore MUST fail closed!
        let nested_cred_dir = ks_dir.path().join("nested");
        fs::create_dir_all(&nested_cred_dir).unwrap();
        let nested_key = nested_cred_dir.join("bad-key");
        fs::write(&nested_key, key_material).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&nested_key, fs::Permissions::from_mode(0o400)).unwrap();
        let nested_err = match FileKeystore::open(
            ks_path.clone(),
            FileKeySource::systemd_credential_from_dir("bad-key", nested_cred_dir),
        ) {
            Ok(_) => panic!("wrapping key inside keystore tree must be rejected"),
            Err(e) => e,
        };
        assert!(matches!(nested_err, DriveError::KeystoreInvalidConfig(_)));

        // 3. Key shorter than 32 bytes fails closed.
        let short_key = creds_dir.path().join("short-key");
        fs::write(&short_key, [7u8; 16]).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&short_key, fs::Permissions::from_mode(0o400)).unwrap();
        let short_err = match FileKeystore::open(
            ks_path.clone(),
            FileKeySource::systemd_credential_from_dir("short-key", creds_dir.path().to_path_buf()),
        ) {
            Ok(_) => panic!("16-byte key must fail closed"),
            Err(e) => e,
        };
        assert!(matches!(short_err, DriveError::KeystoreInvalidConfig(_)));

        // 4. Keystore file loosened to 0644 MUST fail closed!
        #[cfg(unix)]
        {
            fs::set_permissions(&ks_path, fs::Permissions::from_mode(0o644)).unwrap();
            let ks_perm_err = match FileKeystore::open(
                ks_path.clone(),
                FileKeySource::systemd_credential_from_dir(
                    "drive-keystore-key",
                    creds_dir.path().to_path_buf(),
                ),
            ) {
                Ok(_) => panic!("0644 keystore file must fail closed"),
                Err(e) => e,
            };
            assert!(matches!(ks_perm_err, DriveError::KeystoreInvalidConfig(_)));
            fs::set_permissions(&ks_path, fs::Permissions::from_mode(0o600)).unwrap();
        }

        // 5. Opening a systemd-creds keystore with a passphrase fails closed (mode mismatch).
        let mode_err = match FileKeystore::open(
            ks_path.clone(),
            FileKeySource::Passphrase(passphrase_secret("wrong mode")),
        ) {
            Ok(_) => panic!("mode mismatch must fail closed"),
            Err(e) => e,
        };
        assert!(matches!(mode_err, DriveError::KeystoreDecryptionFailed(_)));

        // 6. Empty passphrase fails closed.
        let empty_err = match FileKeystore::open(
            ks_dir.path().join("empty-pass.enc"),
            FileKeySource::Passphrase(passphrase_secret("")),
        ) {
            Ok(_) => panic!("empty passphrase must fail closed"),
            Err(e) => e,
        };
        assert!(matches!(empty_err, DriveError::KeystoreInvalidConfig(_)));

        // 7. Symlink (including dangling symlink) at keystore path fails closed.
        #[cfg(unix)]
        {
            let link_path = ks_dir.path().join("symlink.enc");
            std::os::unix::fs::symlink(&ks_path, &link_path).unwrap();
            let sym_err = match FileKeystore::open(
                link_path,
                FileKeySource::systemd_credential_from_dir(
                    "drive-keystore-key",
                    creds_dir.path().to_path_buf(),
                ),
            ) {
                Ok(_) => panic!("symlink keystore must fail closed"),
                Err(e) => e,
            };
            assert!(matches!(sym_err, DriveError::KeystoreInvalidConfig(_)));

            let dangling_link = ks_dir.path().join("dangling.enc");
            std::os::unix::fs::symlink(ks_dir.path().join("nonexistent"), &dangling_link).unwrap();
            let dangling_err = match FileKeystore::open(
                dangling_link,
                FileKeySource::systemd_credential_from_dir(
                    "drive-keystore-key",
                    creds_dir.path().to_path_buf(),
                ),
            ) {
                Ok(_) => panic!("dangling symlink keystore must fail closed"),
                Err(e) => e,
            };
            assert!(matches!(dangling_err, DriveError::KeystoreInvalidConfig(_)));
        }

        // 8. Delete removes the entry cleanly.
        let reopened = FileKeystore::open(
            ks_path,
            FileKeySource::systemd_credential_from_dir(
                "drive-keystore-key",
                creds_dir.path().to_path_buf(),
            ),
        )
        .unwrap();
        reopened.delete(&key).unwrap();
        assert_eq!(reopened.load(&key).unwrap(), None);
    }

    #[test]
    fn hkdf_sha256_matches_rfc5869_test_case_1() {
        // RFC 5869 Appendix A.1 (first 32 bytes of L=42 OKM).
        let ikm = [0x0bu8; 22];
        let salt: [u8; 13] = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c,
        ];
        let info: [u8; 10] = [0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9];
        let okm = hkdf_sha256_32(&salt, &ikm, &info);
        let expected_hex = "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf";
        let actual_hex: String = okm.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(actual_hex, expected_hex);
    }
}
