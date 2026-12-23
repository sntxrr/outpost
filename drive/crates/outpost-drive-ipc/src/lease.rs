//! Connection-bound plugin liveness lease registry with monotonic TTL expiration
//! (Ticket #1295 / ADR-0039).
//!
//! Uses monotonic durations for expiry evaluation so system clock jumps or NTP
//! adjustments never prematurely expire or extend active plugin leases.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::protocol::{
    DEFAULT_PLUGIN_LEASE_TTL_SECS, MAX_PLUGIN_LEASE_TTL_SECS, MIN_PLUGIN_LEASE_TTL_SECS,
};

/// Injectable monotonic + wall clock for deterministic TTL expiry tests (zero sleeps).
pub trait LeaseClock: Send + Sync {
    /// Monotonic elapsed duration since an arbitrary fixed epoch (used for TTL math).
    fn now_monotonic(&self) -> Duration;

    /// Wall-clock Unix seconds (used solely for informational `expires_at_unix` wire field).
    fn now_unix_secs(&self) -> i64;
}

/// System clock backed by [`Instant`] for monotonic TTLs and [`SystemTime`] for wire display.
#[derive(Debug)]
pub struct SystemLeaseClock {
    origin: Instant,
}

impl Default for SystemLeaseClock {
    fn default() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl LeaseClock for SystemLeaseClock {
    fn now_monotonic(&self) -> Duration {
        self.origin.elapsed()
    }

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
    pub expires_at_mono: Duration,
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
        Self::new(Arc::new(SystemLeaseClock::default()))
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
        let now_mono = self.clock.now_monotonic();
        let now_unix = self.clock.now_unix_secs();
        let ttl_u64 = Self::clamp_ttl_secs(ttl_secs);
        let expires_at_mono = now_mono.saturating_add(Duration::from_secs(ttl_u64));
        let expires_at_unix = now_unix.saturating_add(ttl_u64 as i64);

        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = active_ids_locked(&guard, now_mono);
        prune_expired_locked(&mut guard, now_mono);
        guard.insert(
            (plugin_id.to_string(), conn_id),
            PluginLeaseEntry {
                plugin_id: plugin_id.to_string(),
                kind,
                conn_id,
                expires_at_mono,
                expires_at_unix,
            },
        );
        let after = active_ids_locked(&guard, now_mono);
        (expires_at_unix, before != after)
    }

    /// Explicitly releases `(plugin_id, conn_id)`. Returns `true` if active plugin set changed.
    pub fn release(&self, plugin_id: &str, conn_id: u64) -> bool {
        let now_mono = self.clock.now_monotonic();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = active_ids_locked(&guard, now_mono);
        prune_expired_locked(&mut guard, now_mono);
        guard.remove(&(plugin_id.to_string(), conn_id));
        let after = active_ids_locked(&guard, now_mono);
        before != after
    }

    /// Releases all leases owned by `conn_id` when that IPC client disconnects.
    /// Returns `true` if the set of active plugin IDs changed.
    pub fn release_connection(&self, conn_id: u64) -> bool {
        let now_mono = self.clock.now_monotonic();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = active_ids_locked(&guard, now_mono);
        prune_expired_locked(&mut guard, now_mono);
        guard.retain(|_, entry| entry.conn_id != conn_id);
        let after = active_ids_locked(&guard, now_mono);
        before != after
    }

    /// Prunes expired leases and returns `true` if the set of active plugin IDs changed.
    pub fn prune_expired(&self) -> bool {
        let now_mono = self.clock.now_monotonic();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = active_ids_locked(&guard, now_mono);
        prune_expired_locked(&mut guard, now_mono);
        let after = active_ids_locked(&guard, now_mono);
        before != after
    }

    /// Returns `true` when `plugin_id` currently has at least one non-expired lease.
    pub fn is_active(&self, plugin_id: &str) -> bool {
        let now_mono = self.clock.now_monotonic();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        prune_expired_locked(&mut guard, now_mono);
        guard
            .values()
            .any(|e| e.plugin_id == plugin_id && e.expires_at_mono > now_mono)
    }

    /// Returns the sorted list of unique currently active plugin IDs.
    pub fn active_plugin_ids(&self) -> Vec<String> {
        let now_mono = self.clock.now_monotonic();
        let mut guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        prune_expired_locked(&mut guard, now_mono);
        active_ids_locked(&guard, now_mono)
    }

    /// Returns the monotonic remaining duration until the soonest active lease expires.
    /// Returns `Some(Duration::ZERO)` if a lease has just reached expiry and needs pruning.
    pub fn next_expiry_wait(&self) -> Option<Duration> {
        let now_mono = self.clock.now_monotonic();
        let guard = self
            .leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let soonest = guard.values().map(|e| e.expires_at_mono).min()?;
        Some(soonest.saturating_sub(now_mono))
    }
}

fn prune_expired_locked(leases: &mut BTreeMap<(String, u64), PluginLeaseEntry>, now: Duration) {
    leases.retain(|_, entry| entry.expires_at_mono > now);
}

fn active_ids_locked(
    leases: &BTreeMap<(String, u64), PluginLeaseEntry>,
    now: Duration,
) -> Vec<String> {
    let mut ids: Vec<String> = leases
        .values()
        .filter(|e| e.expires_at_mono > now)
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
    use std::sync::atomic::{AtomicU64, Ordering};

    struct FakeClock(AtomicU64);
    impl FakeClock {
        fn new(t: u64) -> Self {
            Self(AtomicU64::new(t))
        }
        fn advance(&self, secs: u64) {
            self.0.fetch_add(secs, Ordering::SeqCst);
        }
    }
    impl LeaseClock for FakeClock {
        fn now_monotonic(&self) -> Duration {
            Duration::from_secs(self.0.load(Ordering::SeqCst))
        }
        fn now_unix_secs(&self) -> i64 {
            1_700_000_000 + self.0.load(Ordering::SeqCst) as i64
        }
    }

    #[test]
    fn lease_expires_on_monotonic_ttl_and_releases_on_disconnect_without_clobbering_sibling_conn() {
        let clock = Arc::new(FakeClock::new(1000));
        let reg = PluginLeaseRegistry::new(clock.clone());

        let (exp1, changed) = reg.acquire("com.tumbleweedlabs.outpost-drive", None, 1, Some(30));
        assert_eq!(exp1, 1_700_001_030);
        assert!(changed);
        assert!(reg.is_active("com.tumbleweedlabs.outpost-drive"));
        assert_eq!(reg.next_expiry_wait(), Some(Duration::from_secs(30)));

        // Second connection acquires rolling renewal lease for the same plugin.
        let (_exp2, changed2) = reg.acquire("com.tumbleweedlabs.outpost-drive", None, 2, Some(60));
        assert!(!changed2);

        // First connection disconnects -> plugin stays active via connection 2.
        assert!(!reg.release_connection(1));
        assert!(reg.is_active("com.tumbleweedlabs.outpost-drive"));

        // Advance past connection 2's TTL -> next_expiry_wait hits zero and expires cleanly.
        clock.advance(60);
        assert_eq!(reg.next_expiry_wait(), Some(Duration::ZERO));
        assert!(!reg.is_active("com.tumbleweedlabs.outpost-drive"));
        assert!(reg.active_plugin_ids().is_empty());
    }
}
