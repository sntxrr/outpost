//! Signed revocation decision flow and `lock` vs. `wipe` execution (ADR-0039).
//!
//! Never trusts an unverified SSE disconnect or network error to execute a
//! destructive wipe:
//! - On SSE `event: auth.revoked` (or failed refresh), confirms
//!   `revocation_action: "wipe" | "lock"` by calling `POST /api/v1/oauth/token`
//!   with the stored refresh token.
//! - Defaults safely to `RevocationAction::Lock` when no revocation notice exists
//!   (e.g. >90 days offline after `oauth_drive_revocations` pruning) or when the
//!   field is absent.
//! - `lock` drops credentials + disposable cache tier + already-synced
//!   `Available Offline` bytes while preserving `Available Offline` marks,
//!   durable `Pending Changes`, and unresolved conflicts.
//! - `wipe` drops credentials + disposable cache tier + durable tier completely.
//! - HTTP `426 app_too_old` and transient transport/5xx errors NEVER trigger
//!   a lock or wipe.

use std::sync::Arc;

use uuid::Uuid;
use zeroize::Zeroizing;

use crate::adapter::{ContentStore, OsSyncAdapter};
use crate::auth::refresh_tokens;
use crate::config::AccountKey;
use crate::error::{DriveError, Result};
use crate::http::DriveHttpClient;
use crate::keystore::{CredentialStore, StoredCredentials};
use crate::protocol::RevocationAction;
use crate::storage::AccountStorage;

/// Final resolved revocation decision after consulting `POST /api/v1/oauth/token`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RevocationDecision {
    /// Action to execute (`Wipe` or `Lock`).
    pub action: RevocationAction,
    /// `true` when the server explicitly returned `revocation_action: "wipe" | "lock"`,
    /// `false` when no notice existed (e.g. >90-day retention fallback) and the client
    /// defaulted safely to `Lock`.
    pub server_confirmed: bool,
}

/// Result of checking a stored refresh token against `POST /api/v1/oauth/token`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevocationVerification {
    /// Server rejected the dead refresh token with `400 invalid_grant`.
    Confirmed(RevocationDecision),
    /// Token exchange actually succeeded; credentials were rotated and persisted.
    StillValid(StoredCredentials),
}

/// Result of running the full revocation decision + execution workflow.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevocationOutcome {
    /// Confirmed revocation action was executed on local storage and keystore.
    Executed {
        decision: RevocationDecision,
        trigger_reason: Option<String>,
    },
    /// Verification showed the refresh token is still valid; nothing was wiped or locked.
    TokenStillValid(StoredCredentials),
}

/// Classifies the optional `revocation_action` returned on `400 invalid_grant` into a
/// concrete [`RevocationDecision`], defaulting safely to [`RevocationAction::Lock`]
/// when no server notice is present.
pub fn classify_invalid_grant(revocation_action: Option<RevocationAction>) -> RevocationDecision {
    match revocation_action {
        Some(action) => RevocationDecision {
            action,
            server_confirmed: true,
        },
        None => RevocationDecision {
            action: RevocationAction::Lock,
            server_confirmed: false,
        },
    }
}

/// Coordinates verification with `POST /api/v1/oauth/token` and executes `lock` or
/// `wipe` across keystore, two-tier storage, `ContentStore`, and `OsSyncAdapter`.
pub struct RevocationCoordinator<'a> {
    client: &'a DriveHttpClient,
    keystore: &'a dyn CredentialStore,
    account_key: &'a AccountKey,
    storage: &'a Arc<AccountStorage>,
    content_store: &'a Arc<dyn ContentStore>,
    os_adapter: &'a Arc<dyn OsSyncAdapter>,
}

impl<'a> RevocationCoordinator<'a> {
    /// Constructs a coordinator for one `(instance_url, user_id)` account.
    pub fn new(
        client: &'a DriveHttpClient,
        keystore: &'a dyn CredentialStore,
        account_key: &'a AccountKey,
        storage: &'a Arc<AccountStorage>,
        content_store: &'a Arc<dyn ContentStore>,
        os_adapter: &'a Arc<dyn OsSyncAdapter>,
    ) -> Self {
        Self {
            client,
            keystore,
            account_key,
            storage,
            content_store,
            os_adapter,
        }
    }

    /// Calls `POST /api/v1/oauth/token` with the stored refresh token to confirm
    /// whether the server recorded `revocation_action: "wipe"` or `"lock"`.
    ///
    /// - Never executes a destructive wipe on network errors, 5xx errors, or
    ///   `426 app_too_old`.
    /// - If no refresh token is stored locally, fails safe to `Lock` (`server_confirmed = false`).
    pub async fn verify_with_token_endpoint(&self) -> Result<RevocationVerification> {
        let Some(mut creds) = self.keystore.load(self.account_key)? else {
            return Ok(RevocationVerification::Confirmed(classify_invalid_grant(
                None,
            )));
        };

        let Some(refresh_token) = creds
            .refresh_token
            .as_ref()
            .filter(|t| !t.is_empty())
            .map(|t| Zeroizing::new(t.expose_secret().to_string()))
        else {
            return Ok(RevocationVerification::Confirmed(classify_invalid_grant(
                None,
            )));
        };

        // Persist attempt_id before sending so if the refresh token turns out to be
        // still valid, Outpost's 72-hour retry grace window stays intact.
        let attempt_id = match creds.pending_refresh_attempt_id.clone() {
            Some(existing) if !existing.trim().is_empty() => existing,
            _ => {
                let new_id = Uuid::new_v4().to_string();
                creds.pending_refresh_attempt_id = Some(new_id.clone());
                self.keystore.save(self.account_key, &creds)?;
                new_id
            }
        };

        match refresh_tokens(self.client, refresh_token.as_str(), &attempt_id).await {
            Ok(resp) => {
                let mut updated = resp.into_stored_credentials(
                    self.account_key.instance_url.clone(),
                    &self.account_key.user_id,
                );
                if updated.family_id.is_none() {
                    updated.family_id = creds.family_id;
                }
                if updated.refresh_token.is_none() {
                    updated.refresh_token = creds.refresh_token;
                }
                updated.pending_refresh_attempt_id = None;
                self.keystore.save(self.account_key, &updated)?;
                Ok(RevocationVerification::StillValid(updated))
            }
            Err(DriveError::OAuthInvalidGrant {
                revocation_action, ..
            }) => Ok(RevocationVerification::Confirmed(classify_invalid_grant(
                revocation_action,
            ))),
            Err(DriveError::ProtocolTooOld {
                min_revision,
                message,
            }) => {
                self.os_adapter.on_protocol_too_old(min_revision)?;
                Err(DriveError::ProtocolTooOld {
                    min_revision,
                    message,
                })
            }
            Err(err) => Err(err),
        }
    }

    /// Handles an online SSE `event: auth.revoked` notification:
    /// 1. Immediately notifies `OsSyncAdapter::on_revocation_started` (unmounts drive).
    /// 2. Confirms `revocation_action: "wipe" | "lock"` via `POST /api/v1/oauth/token`
    ///    using the stored refresh token.
    /// 3. Executes `lock` or `wipe` only after confirmation (defaulting to `lock` if no
    ///    notice exists).
    pub async fn handle_sse_auth_revoked(&self, reason: &str) -> Result<RevocationOutcome> {
        let trimmed = reason.trim();
        let reason_opt = (!trimmed.is_empty()).then_some(trimmed);
        self.os_adapter.on_revocation_started(reason_opt)?;

        match self.verify_with_token_endpoint().await? {
            RevocationVerification::StillValid(creds) => {
                Ok(RevocationOutcome::TokenStillValid(creds))
            }
            RevocationVerification::Confirmed(decision) => {
                self.execute_action(decision.action, reason_opt)?;
                Ok(RevocationOutcome::Executed {
                    decision,
                    trigger_reason: reason_opt.map(str::to_string),
                })
            }
        }
    }

    /// Handles an already-received `400 invalid_grant` refresh error (e.g. offline
    /// reconnect where `refresh_and_persist` already consulted `POST /api/v1/oauth/token`).
    pub fn handle_refresh_invalid_grant(
        &self,
        revocation_action: Option<RevocationAction>,
        reason: Option<&str>,
    ) -> Result<RevocationOutcome> {
        let decision = classify_invalid_grant(revocation_action);
        self.os_adapter.on_revocation_started(reason)?;
        self.execute_action(decision.action, reason)?;
        Ok(RevocationOutcome::Executed {
            decision,
            trigger_reason: reason.map(str::to_string),
        })
    }

    /// Executes the confirmed `RevocationAction` (`Lock` or `Wipe`) across credentials,
    /// byte caches, two-tier SQLite storage, and the OS adapter.
    pub fn execute_action(&self, action: RevocationAction, reason: Option<&str>) -> Result<()> {
        match action {
            RevocationAction::Lock => {
                self.keystore.delete(self.account_key)?;
                self.content_store.purge_synced_offline_bytes()?;
                self.storage.delete_cache_tier()?;
                self.storage.mark_locked(reason)?;
                self.os_adapter.on_account_locked(reason)?;
                Ok(())
            }
            RevocationAction::Wipe => {
                self.keystore.delete(self.account_key)?;
                self.content_store.purge_all_bytes()?;
                self.storage.delete_cache_tier()?;
                self.storage.delete_durable_tier()?;
                self.os_adapter.on_account_wiped(reason)?;
                Ok(())
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::Mutex;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use crate::adapter::{LocalContentStore, TreeChangeBatch};
    use crate::config::{DriveClientConfig, InstanceUrl};
    use crate::keystore::{passphrase_secret, FileKeySource, FileKeystore, SecretString};
    use crate::storage::{
        AvailableOfflineMark, ConflictRecord, PendingChangeRecord, RemoteDriveItem, StorageRoots,
    };

    #[derive(Default)]
    struct RecordingOsAdapter {
        events: Mutex<Vec<String>>,
    }

    impl RecordingOsAdapter {
        fn events(&self) -> Vec<String> {
            self.events.lock().unwrap().clone()
        }
    }

    impl OsSyncAdapter for RecordingOsAdapter {
        fn on_tree_reconciled(&self, _batch: &TreeChangeBatch) -> Result<()> {
            self.events.lock().unwrap().push("reconciled".to_string());
            Ok(())
        }

        fn on_revocation_started(&self, reason: Option<&str>) -> Result<()> {
            self.events
                .lock()
                .unwrap()
                .push(format!("started:{}", reason.unwrap_or("")));
            Ok(())
        }

        fn on_account_locked(&self, reason: Option<&str>) -> Result<()> {
            self.events
                .lock()
                .unwrap()
                .push(format!("locked:{}", reason.unwrap_or("")));
            Ok(())
        }

        fn on_account_wiped(&self, reason: Option<&str>) -> Result<()> {
            self.events
                .lock()
                .unwrap()
                .push(format!("wiped:{}", reason.unwrap_or("")));
            Ok(())
        }

        fn on_protocol_too_old(&self, min_revision: u32) -> Result<()> {
            self.events
                .lock()
                .unwrap()
                .push(format!("too_old:{min_revision}"));
            Ok(())
        }
    }

    async fn spawn_token_server(status_line: &'static str, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        });
        format!("http://{addr}")
    }

    struct Fixture {
        _tmp: tempfile::TempDir,
        client: DriveHttpClient,
        keystore: FileKeystore,
        account_key: AccountKey,
        storage: Arc<AccountStorage>,
        content_store: Arc<dyn ContentStore>,
        local_content: LocalContentStore,
        os_adapter: Arc<RecordingOsAdapter>,
        os_adapter_dyn: Arc<dyn OsSyncAdapter>,
    }

    fn setup_fixture(base_url: &str) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let url = InstanceUrl::parse(base_url).unwrap();
        let account_key = AccountKey::new(url.clone(), "usr_1").unwrap();
        let client = DriveHttpClient::new(DriveClientConfig::new(url.clone())).unwrap();
        let keystore = FileKeystore::open(
            tmp.path().join("creds.enc"),
            FileKeySource::Passphrase(passphrase_secret("test-revocation-key")),
        )
        .unwrap();
        let creds = StoredCredentials {
            instance_url: url,
            user_id: "usr_1".to_string(),
            family_id: Some("oaf_1".to_string()),
            access_token: SecretString::new("acc_dead"),
            refresh_token: Some(SecretString::new("ref_dead")),
            scope: "drive:read drive:write offline_access".to_string(),
            expires_at_unix: 1_900_000_000,
            pending_refresh_attempt_id: None,
        };
        keystore.save(&account_key, &creds).unwrap();

        let roots = StorageRoots::from_xdg_dirs(tmp.path().join("cache"), tmp.path().join("data"));
        let storage = Arc::new(AccountStorage::open(&roots, &account_key).unwrap());
        storage
            .replace_remote_tree(
                &[RemoteDriveItem {
                    id: "drv_1".to_string(),
                    parent_id: String::new(),
                    name: "doc.md".to_string(),
                    kind: "file".to_string(),
                    size_bytes: 12,
                    modified_at: None,
                    path: "doc.md".to_string(),
                    mime_type: Some("text/markdown".to_string()),
                    write_etag: Some("etag-1".to_string()),
                    content_sha256: None,
                    last_modified_device_name: None,
                    last_modified_source: None,
                    starred: false,
                    hidden: false,
                }],
                10,
            )
            .unwrap();
        fs::write(storage.paths().blocks_dir.join("drv_1.0.blk"), b"block").unwrap();

        let local_content = LocalContentStore::new(storage.paths().clone());
        local_content
            .write_offline_bytes("drv_1", b"synced-offline-bytes")
            .unwrap();
        storage
            .set_available_offline_mark(&AvailableOfflineMark {
                item_id: "drv_1".to_string(),
                marked_at: 10,
                recursive: false,
            })
            .unwrap();
        storage
            .upsert_pending_change(&PendingChangeRecord {
                id: "pch_1".to_string(),
                item_id: Some("drv_1".to_string()),
                parent_id: None,
                op: "upload".to_string(),
                payload_path: Some("staged/pch_1.bin".to_string()),
                expected_write_etag: Some("etag-1".to_string()),
                idempotency_key: Some("idem-1".to_string()),
                created_at: 11,
                state: "queued".to_string(),
                last_error: None,
            })
            .unwrap();
        fs::write(storage.paths().staged_dir.join("pch_1.bin"), b"unsent-edit").unwrap();
        storage
            .upsert_conflict(&ConflictRecord {
                id: "cnf_1".to_string(),
                item_id: "drv_1".to_string(),
                local_path: "doc.md".to_string(),
                server_copy_path: Some("conflicts/cnf_1.bin".to_string()),
                local_modified_at: None,
                server_modified_at: None,
                server_write_etag: None,
                server_content_sha256: None,
                server_device_name: None,
                server_source: None,
                reason: "version_conflict".to_string(),
                created_at: 12,
            })
            .unwrap();
        fs::write(
            storage.paths().conflicts_dir.join("cnf_1.bin"),
            b"server-copy",
        )
        .unwrap();

        let content_store: Arc<dyn ContentStore> = Arc::new(local_content.clone());
        let os_adapter = Arc::new(RecordingOsAdapter::default());
        let os_adapter_dyn: Arc<dyn OsSyncAdapter> = os_adapter.clone();

        Fixture {
            _tmp: tmp,
            client,
            keystore,
            account_key,
            storage,
            content_store,
            local_content,
            os_adapter,
            os_adapter_dyn,
        }
    }

    #[tokio::test]
    async fn sse_revoked_confirms_wipe_via_token_endpoint_and_deletes_both_tiers() {
        let url = spawn_token_server(
            "400 Bad Request",
            r#"{"error":"invalid_grant","revocation_action":"wipe"}"#,
        )
        .await;
        let f = setup_fixture(&url);
        let coord = RevocationCoordinator::new(
            &f.client,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );

        let outcome = coord
            .handle_sse_auth_revoked("device_revoked")
            .await
            .unwrap();
        assert_eq!(
            outcome,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Wipe,
                    server_confirmed: true,
                },
                trigger_reason: Some("device_revoked".to_string()),
            }
        );

        // Credentials, cache tier, AND durable tier must all be completely removed.
        assert_eq!(f.keystore.load(&f.account_key).unwrap(), None);
        assert!(!f.storage.paths().cache_dir.exists());
        assert!(!f.storage.paths().data_dir.exists());
        assert_eq!(
            f.os_adapter.events(),
            vec!["started:device_revoked", "wiped:device_revoked"]
        );
    }

    #[tokio::test]
    async fn sse_revoked_lock_and_no_notice_default_preserve_marks_pending_and_conflicts() {
        // Empty revocation_action (e.g. >90 days pruned) must default safely to Lock.
        let url = spawn_token_server("400 Bad Request", r#"{"error":"invalid_grant"}"#).await;
        let f = setup_fixture(&url);
        let coord = RevocationCoordinator::new(
            &f.client,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );

        let outcome = coord
            .handle_sse_auth_revoked("password_changed")
            .await
            .unwrap();
        assert_eq!(
            outcome,
            RevocationOutcome::Executed {
                decision: RevocationDecision {
                    action: RevocationAction::Lock,
                    server_confirmed: false,
                },
                trigger_reason: Some("password_changed".to_string()),
            }
        );

        // Credentials, disposable cache, and synced offline bytes are dropped.
        assert_eq!(f.keystore.load(&f.account_key).unwrap(), None);
        assert!(!f.storage.paths().cache_dir.exists());
        assert!(!f.local_content.has_offline_bytes("drv_1").unwrap());

        // Durable tier preserves marks, Pending Changes (+ staged payload), conflicts (+ server copy), and lock status.
        assert!(f.storage.lock_status().unwrap().locked);
        assert_eq!(
            f.storage.lock_status().unwrap().reason.as_deref(),
            Some("password_changed")
        );
        assert_eq!(f.storage.list_available_offline_marks().unwrap().len(), 1);
        assert_eq!(f.storage.list_pending_changes().unwrap().len(), 1);
        assert_eq!(
            fs::read(f.storage.paths().staged_dir.join("pch_1.bin")).unwrap(),
            b"unsent-edit"
        );
        assert_eq!(f.storage.list_conflicts().unwrap().len(), 1);
        assert_eq!(
            fs::read(f.storage.paths().conflicts_dir.join("cnf_1.bin")).unwrap(),
            b"server-copy"
        );
        assert_eq!(
            f.os_adapter.events(),
            vec!["started:password_changed", "locked:password_changed"]
        );
    }

    #[tokio::test]
    async fn sse_revoked_does_not_wipe_when_token_endpoint_returns_500_or_426() {
        let url_500 = spawn_token_server(
            "500 Internal Server Error",
            r#"{"code":"internal_error","detail":"temporary outage"}"#,
        )
        .await;
        let f = setup_fixture(&url_500);
        let coord = RevocationCoordinator::new(
            &f.client,
            &f.keystore,
            &f.account_key,
            &f.storage,
            &f.content_store,
            &f.os_adapter_dyn,
        );
        let err = coord
            .handle_sse_auth_revoked("device_revoked")
            .await
            .expect_err("500 must fail without destructive wipe");
        assert!(matches!(err, DriveError::OAuthError { .. }));
        assert!(f.keystore.load(&f.account_key).unwrap().is_some());
        assert!(f.storage.paths().data_dir.exists());
        assert!(f.local_content.has_offline_bytes("drv_1").unwrap());

        let url_426 = spawn_token_server(
            "426 Upgrade Required",
            r#"{"code":"app_too_old","detail":"update drive","min_drive_protocol_revision":4}"#,
        )
        .await;
        let f2 = setup_fixture(&url_426);
        let coord2 = RevocationCoordinator::new(
            &f2.client,
            &f2.keystore,
            &f2.account_key,
            &f2.storage,
            &f2.content_store,
            &f2.os_adapter_dyn,
        );
        let err2 = coord2
            .handle_sse_auth_revoked("device_revoked")
            .await
            .expect_err("426 must never lock or wipe");
        assert!(err2.is_protocol_too_old());
        assert!(f2.keystore.load(&f2.account_key).unwrap().is_some());
        assert!(f2.storage.paths().data_dir.exists());
        assert_eq!(
            f2.os_adapter.events(),
            vec!["started:device_revoked", "too_old:4"]
        );
    }
}
