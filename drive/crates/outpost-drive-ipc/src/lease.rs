//! Connection-bound plugin liveness lease registry with TTL expiration
//! (Ticket #1295 / ADR-0039).
//!
//! Used by `omarchy-shell` (`com.tumbleweedlabs.outpost-drive`) and the Offline
//! Manager UI (`outpost-drive-ui`) to prove live presence over IPC. Leases are
//! automatically revoked the instant the owning IPC connection drops OR when
//! their TTL elapses without renewal.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::protocol::{
    DEFAULT_PLUGIN_LEASE_TTL_SECS, MAX_PLUGIN_LEASE_TTL_SECS, MIN_PLUGIN_LEASE_TTL_SECS,
};

/// Injectable clock for deterministic TTL expiry tests (zero sleeps).
pub trait LeaseClock: Send + Sync {
    fn now_unix_secs(&self) -> i64;
}

/// System wall clock implementation.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemLeaseClock;

impl LeaseClock for SystemLeaseClock {
    fn now_unix_secs(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    }
}

/// Active lease entry held by one IPC connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginLeaseEntry {
    pub plugin_id: String,
    pub kind: Option<String>,
    pub conn_id: u64,
    pub expires_at_unix: i64,
}

/// Thread-safe registry of connection-scoped plugin liveness leases.
#[derive(Clone)]
pub struct PluginLeaseRegistry {
    clock: Arc<dyn LeaseClock>,
    /// Keyed by `(plugin_id, conn_id)` so multiple connections (e.g. rolling reconnect)
    /// do not prematurely revoke a replacement connection's lease.
    leases: Arc<Mutex<BTreeMap<(String, u64), PluginLeaseEntry>>>,
}

impl Default for PluginLeaseRegistry {
    fn default() -> Self {
        Self::new(Arc::new(SystemLeaseClock))
    }
}

impl PluginLeaseRegistry {
    /// Creates a new registry backed by `clock`.
    pub fn new(clock: Arc<dyn LeaseClock>) -> Self {
        Self {
            clock,
            leases: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    /// Clamps a requested TTL into `[MIN_PLUGIN_LEASE_TTL_SECS, MAX_PLUGIN_LEASE_TTL_SECS]`.
    pub fn clamp_ttl_secs(requested: Option<u64>) -> u64 {
        requested
            .unwrap_or(DEFAULT_PLUGIN_LEASE_TTL_SECS)
            .clamp(MIN_PLUGIN_LEASE_TTL_SECS, MAX_PLUGIN_LEASE_TTL_SECS)
    }

    /// Acquires or renews a lease for `(plugin_id, conn_id)`.
    /// Returns `(expires_at_unix, changed)` where `changed` is `true` when the set of
    /// active plugin IDs changed.
    pub fn acquire(
        &self,
        plugin_id: &str,
        kind: Option<String>,
        conn_id: u64,
        ttl_secs: Option<u64>,
    ) -> (i64, bool) {
        let now = self.clock.now_unix_secs();
        let ttl = Self::clamp_ttl_secs(ttl_secs) as i64;
        let expires_at = now.saturating_add(ttl);
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = active_ids_locked(&guard, now);
        prune_expired_locked(&mut guard, now);
        guard.insert(
            (plugin_id.to_string(), conn_id),
            PluginLeaseEntry {
                plugin_id: plugin_id.to_string(),
                kind,
                conn_id,
                expires_at_unix: expires_at,
            },
        );
        let after = active_ids_locked(&guard, now);
        (expires_at, before != after)
    }

    /// Explicitly releases `(plugin_id, conn_id)`. Returns `true` if active plugin set changed.
    pub fn release(&self, plugin_id: &str, conn_id: u64) -> bool {
        let now = self.clock.now_unix_secs();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = active_ids_locked(&guard, now);
        prune_expired_locked(&mut guard, now);
        guard.remove(&(plugin_id.to_string(), conn_id));
        let after = active_ids_locked(&guard, now);
        before != after
    }

    /// Releases all leases owned by `conn_id` when that IPC client disconnects.
    /// Returns `true` if the set of active plugin IDs changed.
    pub fn release_connection(&self, conn_id: u64) -> bool {
        let now = self.clock.now_unix_secs();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = active_ids_locked(&guard, now);
        prune_expired_locked(&mut guard, now);
        guard.retain(|_, entry| entry.conn_id != conn_id);
        let after = active_ids_locked(&guard, now);
        before != after
    }

    /// Prunes expired leases and returns `true` if the set of active plugin IDs changed.
    pub fn prune_expired(&self) -> bool {
        let now = self.clock.now_unix_secs();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = active_ids_locked(&guard, now);
        prune_expired_locked(&mut guard, now);
        let after = active_ids_locked(&guard, now);
        before != after
    }

    /// Returns `true` when `plugin_id` currently has at least one non-expired lease.
    pub fn is_active(&self, plugin_id: &str) -> bool {
        let now = self.clock.now_unix_secs();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        prune_expired_locked(&mut guard, now);
        guard
            .values()
            .any(|e| e.plugin_id == plugin_id && e.expires_at_unix > now)
    }

    /// Returns the sorted list of unique currently active plugin IDs.
    pub fn active_plugin_ids(&self) -> Vec<String> {
        let now = self.clock.now_unix_secs();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        prune_expired_locked(&mut guard, now);
        active_ids_locked(&guard, now)
    }

    /// Returns the soonest lease expiration timestamp among currently active leases, if any.
    pub fn next_expiry_unix(&self) -> Option<i64> {
        let now = self.clock.now_unix_secs();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        prune_expired_locked(&mut guard, now);
        guard.values().map(|e| e.expires_at_unix).min()
    }
}

fn prune_expired_locked(leases: &mut BTreeMap<(String, u64), PluginLeaseEntry>, now: i64) {
    leases.retain(|_, entry| entry.expires_at_unix > now);
}

fn active_ids_locked(leases: &BTreeMap<(String, u64), PluginLeaseEntry>, now: i64) -> Vec<String> {
    let mut ids: Vec<String> = leases
        .values()
        .filter(|e| e.expires_at_unix > now)
        .map(|e| e.plugin_id.clone())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};

    struct FakeClock(AtomicI64);
    impl FakeClock {
        fn new(t: i64) -> Self {
            Self(AtomicI64::new(t))
        }
        fn advance(&self, secs: i64) {
            self.0.fetch_add(secs, Ordering::SeqCst);
        }
    }
    impl LeaseClock for FakeClock {
        fn now_unix_secs(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }

    #[test]
    fn lease_expires_on_ttl_and_releases_on_disconnect_without_clobbering_sibling_conn() {
        let clock = Arc::new(FakeClock::new(1000));
        let reg = PluginLeaseRegistry::new(clock.clone());

        let (exp1, changed) = reg.acquire("com.tumbleweedlabs.outpost-drive", None, 1, Some(30));
        assert_eq!(exp1, 1030);
        assert!(changed);
        assert!(reg.is_active("com.tumbleweedlabs.outpost-drive"));

        // Second connection acquires rolling renewal lease for the same plugin.
        let (exp2, changed2) = reg.acquire("com.tumbleweedlabs.outpost-drive", None, 2, Some(60));
        assert_eq!(exp2, 1060);
        assert!(!changed2);

        // First connection disconnects -> plugin stays active via connection 2.
        assert!(!reg.release_connection(1));
        assert!(reg.is_active("com.tumbleweedlabs.outpost-drive"));

        // Advance past connection 2's TTL -> expires cleanly.
        clock.advance(60);
        assert!(!reg.is_active("com.tumbleweedlabs.outpost-drive"));
        assert!(reg.active_plugin_ids().is_empty());
    }
}
