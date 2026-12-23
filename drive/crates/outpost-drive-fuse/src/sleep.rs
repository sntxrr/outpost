//! System sleep / suspend safety for `outpost-drive-fuse` (Ticket #1293 / ADR-0039).
//!
//! Subscribes to systemd-logind's `org.freedesktop.login1.Manager.PrepareForSleep(bool)`
//! D-Bus signal and cancels all in-flight remote FUSE waits immediately when
//! `going_to_sleep == true` so Linux suspend/hibernate/shutdown never hangs waiting on
//! network I/O, then arms a fresh cancellation token on resume (`going_to_sleep == false`).

use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;

/// D-Bus destination for systemd-logind.
pub const LOGIN1_DESTINATION: &str = "org.freedesktop.login1";
/// D-Bus object path for systemd-logind Manager.
pub const LOGIN1_PATH: &str = "/org/freedesktop/login1";
/// D-Bus interface for systemd-logind Manager.
pub const LOGIN1_INTERFACE: &str = "org.freedesktop.login1.Manager";
/// D-Bus signal name emitted before suspend (`true`) and after resume (`false`).
pub const PREPARE_FOR_SLEEP_SIGNAL: &str = "PrepareForSleep";

#[derive(Debug)]
struct SleepState {
    sleeping: bool,
    active_token: CancellationToken,
}

/// Thread-safe sleep cancellation coordinator shared between the FUSE filesystem and
/// the `org.freedesktop.login1.Manager.PrepareForSleep` D-Bus listener.
#[derive(Debug)]
pub struct SleepGuard {
    state: Mutex<SleepState>,
}

impl Default for SleepGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl SleepGuard {
    /// Creates an active (awake) `SleepGuard`.
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SleepState {
                sleeping: false,
                active_token: CancellationToken::new(),
            }),
        }
    }

    /// Returns `true` while the system is preparing for / in sleep.
    pub fn is_sleeping(&self) -> bool {
        self.state.lock().map(|s| s.sleeping).unwrap_or(false)
    }

    /// Returns the current [`CancellationToken`] for in-flight remote FUSE waits.
    /// When `is_sleeping()` is `true`, the returned token is already cancelled.
    pub fn current_token(&self) -> CancellationToken {
        match self.state.lock() {
            Ok(s) => s.active_token.clone(),
            Err(_) => {
                let tok = CancellationToken::new();
                tok.cancel();
                tok
            }
        }
    }

    /// Handles a `PrepareForSleep(going_to_sleep)` signal.
    ///
    /// - `true`: immediately cancels all in-flight remote FUSE waits and rejects new
    ///   remote waits until resume.
    /// - `false`: clears the sleep state and installs a fresh uncancelled token so
    ///   post-resume reads succeed normally.
    pub fn on_prepare_for_sleep(&self, going_to_sleep: bool) {
        if let Ok(mut state) = self.state.lock() {
            if going_to_sleep {
                state.sleeping = true;
                state.active_token.cancel();
            } else {
                state.sleeping = false;
                if state.active_token.is_cancelled() {
                    state.active_token = CancellationToken::new();
                }
            }
        }
    }
}

/// Spawns a background task listening to `org.freedesktop.login1.Manager.PrepareForSleep`
/// on the system D-Bus (when available) until `shutdown` is cancelled.
#[cfg(target_os = "linux")]
pub fn spawn_login1_sleep_listener(
    guard: Arc<SleepGuard>,
    shutdown: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let Ok(conn) = zbus::Connection::system().await else {
            // Minimal container or non-systemd host without a system D-Bus daemon:
            // degrade cleanly while keeping `SleepGuard` directly drivable.
            return;
        };
        let _ = run_prepare_for_sleep_loop(conn, guard, shutdown, None).await;
    })
}

/// Runs a `PrepareForSleep` listener on an explicit D-Bus connection (used both by
/// [`spawn_login1_sleep_listener`] and live D-Bus integration tests against a private
/// `dbus-daemon`).
///
/// If `ready_tx` is provided, sends `()` once the D-Bus signal match rule is registered
/// on the bus so callers/tests can synchronize deterministically with zero `sleep`.
#[cfg(target_os = "linux")]
pub async fn run_prepare_for_sleep_loop(
    conn: zbus::Connection,
    guard: Arc<SleepGuard>,
    shutdown: CancellationToken,
    ready_tx: Option<tokio::sync::oneshot::Sender<()>>,
) -> std::result::Result<(), String> {
    use zbus::MatchRule;

    let rule = MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .interface(LOGIN1_INTERFACE)
        .map_err(|e| format!("build login1 interface rule: {e}"))?
        .path(LOGIN1_PATH)
        .map_err(|e| format!("build login1 path rule: {e}"))?
        .member(PREPARE_FOR_SLEEP_SIGNAL)
        .map_err(|e| format!("build login1 member rule: {e}"))?
        .build();

    let mut stream = zbus::MessageStream::for_match_rule(rule, &conn, Some(64))
        .await
        .map_err(|e| format!("subscribe PrepareForSleep match rule: {e}"))?;

    if let Some(tx) = ready_tx {
        let _ = tx.send(());
    }

    loop {
        tokio::select! {
            biased;
            () = shutdown.cancelled() => break,
            maybe_msg = futures_next_message(&mut stream) => {
                let Some(msg_res) = maybe_msg else {
                    break;
                };
                if let Ok(msg) = msg_res {
                    if let Ok(going_to_sleep) = msg.body().deserialize::<bool>() {
                        guard.on_prepare_for_sleep(going_to_sleep);
                    }
                }
            }
        }
    }

    Ok(())
}

#[cfg(target_os = "linux")]
async fn futures_next_message(
    stream: &mut zbus::MessageStream,
) -> Option<zbus::Result<zbus::Message>> {
    use std::future::poll_fn;
    use std::pin::Pin;
    use zbus::export::ordered_stream::OrderedStream;
    let mut pinned = Pin::new(stream);
    poll_fn(|cx| match pinned.as_mut().poll_next_before(cx, None) {
        std::task::Poll::Ready(zbus::export::ordered_stream::PollResult::Item { data, .. }) => {
            std::task::Poll::Ready(Some(data))
        }
        std::task::Poll::Ready(zbus::export::ordered_stream::PollResult::Terminated) => {
            std::task::Poll::Ready(None)
        }
        std::task::Poll::Ready(zbus::export::ordered_stream::PollResult::NoneBefore)
        | std::task::Poll::Pending => std::task::Poll::Pending,
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sleep_guard_cancels_in_flight_wait_and_resets_on_resume() {
        let guard = Arc::new(SleepGuard::new());
        assert!(!guard.is_sleeping());

        let tok1 = guard.current_token();
        assert!(!tok1.is_cancelled());

        guard.on_prepare_for_sleep(true);
        assert!(guard.is_sleeping());
        assert!(tok1.is_cancelled());
        assert!(guard.current_token().is_cancelled());

        guard.on_prepare_for_sleep(false);
        assert!(!guard.is_sleeping());
        let tok2 = guard.current_token();
        assert!(!tok2.is_cancelled());
        // Previously cancelled token stays cancelled.
        assert!(tok1.is_cancelled());
    }
}
