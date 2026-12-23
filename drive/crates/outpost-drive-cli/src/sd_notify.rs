//! Pure-Rust, zero-`unsafe` systemd `sd_notify` implementation (Ticket #1295 / ADR-0039).
//!
//! Sends `READY=1`, `STOPPING=1`, and `STATUS=...` datagrams to `$NOTIFY_SOCKET`,
//! supporting both filesystem Unix datagram paths and Linux abstract namespace
//! sockets (`@...`). Silently returns `Ok(false)` when `$NOTIFY_SOCKET` is unset.

use std::ffi::OsStr;
use std::io;

/// Sends `READY=1` to `$NOTIFY_SOCKET` (MUST be called strictly AFTER the FUSE3
/// mount succeeds and appears in `/proc/self/mountinfo`).
pub fn notify_ready() -> io::Result<bool> {
    notify_state("READY=1")
}

/// Sends `STOPPING=1` to `$NOTIFY_SOCKET` at the start of clean shutdown.
pub fn notify_stopping() -> io::Result<bool> {
    notify_state("STOPPING=1")
}

/// Sends a single-line human-readable `STATUS=...` update to `$NOTIFY_SOCKET`.
pub fn notify_status(status: &str) -> io::Result<bool> {
    let sanitized = status.replace(['\r', '\n'], " ");
    notify_state(&format!("STATUS={sanitized}"))
}

/// Sends an arbitrary newline-delimited systemd notify state payload using
/// `$NOTIFY_SOCKET` from the current process environment.
pub fn notify_state(state: &str) -> io::Result<bool> {
    let Some(socket_env) = std::env::var_os("NOTIFY_SOCKET").filter(|v| !v.is_empty()) else {
        return Ok(false);
    };
    send_to_notify_socket(&socket_env, state)
}

/// Sends `state` directly to `notify_socket` (filesystem path or `@abstract` name).
pub fn send_to_notify_socket(notify_socket: &OsStr, state: &str) -> io::Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::net::UnixDatagram;

        let raw = notify_socket.as_bytes();
        if raw.is_empty() {
            return Ok(false);
        }

        let sock = UnixDatagram::unbound()?;
        #[cfg(target_os = "linux")]
        if let Some(abstract_name) = raw.strip_prefix(b"@") {
            use std::os::linux::net::SocketAddrExt;
            use std::os::unix::net::SocketAddr;

            let addr = SocketAddr::from_abstract_name(abstract_name)?;
            sock.send_to_addr(state.as_bytes(), &addr)?;
            return Ok(true);
        }

        if raw[0] != b'/' {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "NOTIFY_SOCKET must start with '/' or '@' (on Linux)",
            ));
        }

        let path = std::path::Path::new(notify_socket);
        sock.send_to(state.as_bytes(), path)?;
        Ok(true)
    }

    #[cfg(not(unix))]
    {
        let _ = (notify_socket, state);
        Ok(false)
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixDatagram;

    #[test]
    fn sends_ready_and_stopping_datagrams_to_unix_datagram_socket() {
        let tmp = tempfile::tempdir().unwrap();
        let sock_path = tmp.path().join("notify.sock");
        let receiver = UnixDatagram::bind(&sock_path).unwrap();

        assert!(send_to_notify_socket(sock_path.as_os_str(), "READY=1").unwrap());
        let mut buf = [0u8; 128];
        let n = receiver.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"READY=1");

        assert!(send_to_notify_socket(sock_path.as_os_str(), "STOPPING=1").unwrap());
        let n2 = receiver.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n2], b"STOPPING=1");
    }

    #[test]
    fn rejects_relative_notify_socket_path() {
        let err = send_to_notify_socket(OsStr::new("relative/notify.sock"), "READY=1").unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }
}
