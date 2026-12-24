//! Decoupled runtime hooks and extension seams for `outpost-drive-fuse` (ADR-0039).
//!
//! These traits decouple the FUSE3 mount from:
//! - Dynamic OAuth access token / online-offline state ([`AccessProvider`])
//! - Downstream virtual root files such as `.trackerignore` (Ticket #1294, [`VirtualEntryProvider`])
//! - Downstream thumbnailer read guards and `readdir` media pre-population hooks
//!   (Ticket #1294, [`ReadGuard`])

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, RwLock};

use outpost_drive_core::content::ItemHydrationState;
use outpost_drive_core::storage::RemoteDriveItem;

/// Current connectivity and OAuth bearer token state for remote Drive reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccessState {
    /// Connected to the Outpost Instance with a current bearer token.
    Online { access_token: String },
    /// Offline (serve only locally available durable offline files, auto-cache blocks,
    /// staged `Pending Changes`, and local-only ignored files).
    Offline,
}

/// Dynamic provider of current Online/Offline state and bearer tokens.
pub trait AccessProvider: Send + Sync {
    fn current_access(&self) -> AccessState;
}

/// Thread-safe mutable [`AccessProvider`] suitable for daemons and tests.
#[derive(Debug)]
pub struct StaticAccessProvider {
    state: RwLock<AccessState>,
}

impl StaticAccessProvider {
    /// Creates an online provider with the given bearer token.
    pub fn online(access_token: impl Into<String>) -> Self {
        Self {
            state: RwLock::new(AccessState::Online {
                access_token: access_token.into(),
            }),
        }
    }

    /// Creates an offline provider.
    pub fn offline() -> Self {
        Self {
            state: RwLock::new(AccessState::Offline),
        }
    }

    /// Switches to online mode with an updated bearer token.
    pub fn set_online(&self, access_token: impl Into<String>) {
        if let Ok(mut guard) = self.state.write() {
            *guard = AccessState::Online {
                access_token: access_token.into(),
            };
        }
    }

    /// Switches to offline mode.
    pub fn set_offline(&self) {
        if let Ok(mut guard) = self.state.write() {
            *guard = AccessState::Offline;
        }
    }
}

impl AccessProvider for StaticAccessProvider {
    fn current_access(&self) -> AccessState {
        self.state
            .read()
            .map(|guard| guard.clone())
            .unwrap_or(AccessState::Offline)
    }
}

/// Read-only virtual file synthesized at the FUSE mount root (for example,
/// `.trackerignore` for GNOME LocalSearch in Ticket #1294).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VirtualFileEntry {
    /// Single filename at the mount root (must not contain `/`).
    pub name: String,
    /// Immutable file contents (typically empty for `.trackerignore`).
    pub data: Arc<[u8]>,
    /// POSIX permission bits (default `0o444`).
    pub mode: u16,
}

impl VirtualFileEntry {
    /// Creates a 0-byte read-only (`0o444`) virtual root file.
    pub fn empty_readonly(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            data: Arc::from([] as [u8; 0]),
            mode: 0o444,
        }
    }
}

/// Extension seam supplying read-only virtual files at the mount root.
pub trait VirtualEntryProvider: Send + Sync {
    /// Returns virtual files to synthesize in the mount root directory.
    fn root_virtual_files(&self) -> Vec<VirtualFileEntry>;
}

/// Default [`VirtualEntryProvider`] synthesizing no extra virtual root files.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopVirtualEntryProvider;

impl VirtualEntryProvider for NoopVirtualEntryProvider {
    fn root_virtual_files(&self) -> Vec<VirtualFileEntry> {
        Vec::new()
    }
}

/// Context passed to [`ReadGuard::check_read`] before serving a remote/cached read.
#[derive(Debug, Clone)]
pub struct ReadGuardContext<'a> {
    /// Process ID of the FUSE caller (for full `/proc/<pid>/cmdline` inspection in #1294).
    pub pid: u32,
    /// User ID of the FUSE caller when provided by the kernel.
    pub uid: Option<u32>,
    /// Stable Drive item ID.
    pub item_id: &'a str,
    /// Normalized relative Drive path (e.g. `"Photos/vacation.jpg"`).
    pub rel_path: &'a str,
    /// Logical file size in bytes.
    pub size_bytes: u64,
    /// Byte offset of this `read(2)` request.
    pub offset: u64,
    /// Requested byte length.
    pub len: u32,
    /// Current local hydration state (`OnlineOnly`, `Cached`, `AvailableOffline`, etc.).
    pub hydration_state: ItemHydrationState,
    /// Known MIME type from remote metadata, if any.
    pub mime_type: Option<&'a str>,
    /// File modification time in Unix seconds (`stat.st_mtime`, used for `Thumb::MTime`).
    pub modified_at_secs: i64,
    /// Whether the target Drive item is hidden (used for `?show_hidden=true` on `/thumbnail`).
    pub hidden: bool,
}

/// Decision returned by [`ReadGuard::check_read`].
///
/// Guards MUST NEVER fabricate fake file bytes; they only allow a read to proceed or
/// deny it with a POSIX errno (such as `EIO`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadGuardDecision {
    /// Allow the read to proceed normally.
    Allow,
    /// Deny the read with the given POSIX errno (e.g. `libc::EIO`).
    Deny(i32),
}

/// Object-safe hook invoked on FUSE `read` and `readdir` (designed for Ticket #1294's
/// full-cmdline thumbnailer guard and proactive XDG thumbnail cache pre-population).
pub trait ReadGuard: Send + Sync {
    /// Evaluates whether a FUSE read may proceed. Executed inside the request's
    /// interruptible/sleep-safe wait wrapper so blocked guards cancel cleanly.
    fn check_read<'a>(
        &'a self,
        ctx: ReadGuardContext<'a>,
    ) -> Pin<Box<dyn Future<Output = ReadGuardDecision> + Send + 'a>>;

    /// Notifies the guard after `readdir` lists a synced folder so background
    /// thumbnail pre-population can inspect `online_only` media files.
    fn on_readdir(&self, _folder_rel_path: &str, _items: &[RemoteDriveItem]) {}
}

/// Default [`ReadGuard`] permitting all reads without restriction.
#[derive(Debug, Default, Clone, Copy)]
pub struct AllowAllReadGuard;

impl ReadGuard for AllowAllReadGuard {
    fn check_read<'a>(
        &'a self,
        _ctx: ReadGuardContext<'a>,
    ) -> Pin<Box<dyn Future<Output = ReadGuardDecision> + Send + 'a>> {
        Box::pin(async { ReadGuardDecision::Allow })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_access_provider_switches_between_online_and_offline() {
        let provider = StaticAccessProvider::online("tok_1");
        assert_eq!(
            provider.current_access(),
            AccessState::Online {
                access_token: "tok_1".to_string()
            }
        );
        provider.set_offline();
        assert_eq!(provider.current_access(), AccessState::Offline);
        provider.set_online("tok_2");
        assert_eq!(
            provider.current_access(),
            AccessState::Online {
                access_token: "tok_2".to_string()
            }
        );
    }

    #[test]
    fn virtual_file_entry_default_is_zero_bytes_readonly() {
        let entry = VirtualFileEntry::empty_readonly(".trackerignore");
        assert_eq!(entry.name, ".trackerignore");
        assert!(entry.data.is_empty());
        assert_eq!(entry.mode, 0o444);
    }
}
