//! Full-command-line (`/proc/<pid>/cmdline`) thumbnailer process detection
//! (Ticket #1294 / ADR-0039).
//!
//! Strictly inspects the NUL-delimited argument vector from `/proc/<pid>/cmdline`
//! — never matching bare process names for multi-purpose binaries such as
//! `kioworker` or `bwrap` so ordinary KDE Dolphin file copies (`kioworker .../file.so file ...`)
//! and non-thumbnailer sandboxes are never affected.

use std::fs;
use std::path::Path;

const MAX_WRAPPER_DEPTH: usize = 4;

/// Abstraction over `/proc/<pid>/cmdline` reading so unit and live FUSE tests can
/// inject deterministic process argv mappings without spawning real thumbnailer binaries.
pub trait ProcessCmdlineReader: Send + Sync {
    /// Returns the full NUL-split argv of process `pid`, or `None` if unavailable
    /// (for example, short-lived process exited or permission denied).
    fn read_cmdline(&self, pid: u32) -> Option<Vec<String>>;
}

/// Production [`ProcessCmdlineReader`] backed by Linux `/proc/<pid>/cmdline`.
#[derive(Debug, Default, Clone, Copy)]
pub struct ProcfsCmdlineReader;

impl ProcessCmdlineReader for ProcfsCmdlineReader {
    fn read_cmdline(&self, pid: u32) -> Option<Vec<String>> {
        let path = format!("/proc/{pid}/cmdline");
        let raw = fs::read(path).ok()?;
        let argv = parse_proc_cmdline(&raw);
        if argv.is_empty() {
            None
        } else {
            Some(argv)
        }
    }
}

/// Parses raw NUL-separated `/proc/<pid>/cmdline` bytes into an argument vector.
pub fn parse_proc_cmdline(mut raw: &[u8]) -> Vec<String> {
    while raw.last() == Some(&0) {
        raw = &raw[..raw.len() - 1];
    }
    if raw.is_empty() {
        return Vec::new();
    }
    raw.split(|&b| b == 0)
        .map(|part| String::from_utf8_lossy(part).into_owned())
        .collect()
}

/// Returns `true` when `argv` (from `/proc/<pid>/cmdline`) identifies a desktop
/// thumbnailer reader whose deep reads on cold large `online_only` files must be guarded.
///
/// Guarantees:
/// - `kioworker` / `kioslave5` / `kioslave` match **only** when argv designates the
///   KIO thumbnail plugin (`thumbnail.so` / `kio_thumbnail.so` / `thumbnail` protocol),
///   never for ordinary `file.so` copy/move/trash workers or bare binary names.
/// - `bwrap` matches **only** when the wrapped executable after `bwrap`'s options is
///   a thumbnailer (including `glycin-loaders`, `gdk-pixbuf-thumbnailer`,
///   `ffmpegthumbnailer`, `evince-thumbnailer`, `totem-video-thumbnailer`,
///   `gsf-office-thumbnailer`, `pdftoppm`, `gs`, or `*-thumbnailer`), never for
///   bare `bwrap` or non-thumbnailer commands like `bwrap ... -- cp ...`.
pub fn is_thumbnailer_cmdline(argv: &[String]) -> bool {
    classify_argv(argv, 0, false)
}

fn classify_argv(argv: &[String], depth: usize, inside_bwrap: bool) -> bool {
    if argv.is_empty() || depth > MAX_WRAPPER_DEPTH {
        return false;
    }

    let exe = argv[0].as_str();
    let base = exe_basename(exe);
    if base.is_empty() {
        return false;
    }

    // 1. Multi-purpose KDE KIO worker: MUST inspect plugin/protocol args, NEVER bare name.
    if matches!(base, "kioworker" | "kioslave5" | "kioslave") {
        return is_kio_thumbnail_worker(argv);
    }

    // 2. Bubblewrap sandbox: MUST inspect wrapped command past bwrap flags, NEVER bare name.
    if base == "bwrap" {
        let Some(wrapped) = extract_bwrap_wrapped_argv(&argv[1..]) else {
            return false;
        };
        return classify_argv(wrapped, depth + 1, true);
    }

    // 3. `env` wrapper (commonly used inside desktop sandboxes): unwrap to target command.
    if base == "env" {
        if let Some(split_cmd) = extract_env_split_string(&argv[1..]) {
            return classify_argv(&split_cmd, depth + 1, inside_bwrap);
        }
        let Some(wrapped) = extract_env_wrapped_argv(&argv[1..]) else {
            return false;
        };
        return classify_argv(wrapped, depth + 1, inside_bwrap);
    }

    // 4. Script interpreters running an explicit thumbnailer script
    //    (e.g. `python3 /usr/bin/foo-thumbnailer ...` or `sh /usr/libexec/foo-thumbnailer ...`).
    if is_script_interpreter(base) {
        if let Some(script_argv) = extract_interpreter_script_argv(&argv[1..]) {
            return classify_argv(script_argv, depth + 1, inside_bwrap);
        }
        return false;
    }

    // 5. Glycin image/thumbnail loaders (GNOME 47+ / Nautilus / Loupe sandboxed loaders).
    if base == "glycin-loaders"
        || base.starts_with("glycin-")
        || exe.split('/').any(|seg| seg == "glycin-loaders")
    {
        return true;
    }

    // 6. Ghostscript specifically when sandboxed inside `bwrap` (GNOME PostScript thumbnailer).
    if inside_bwrap && base == "gs" {
        return true;
    }

    // 7. Dedicated thumbnailer binaries (still verified from full /proc/<pid>/cmdline).
    matches!(
        base,
        "ffmpegthumbnailer"
            | "pdftoppm"
            | "evince-thumbnailer"
            | "papers-thumbnailer"
            | "atril-thumbnailer"
            | "xreader-thumbnailer"
            | "gdk-pixbuf-thumbnailer"
            | "totem-video-thumbnailer"
            | "gsf-office-thumbnailer"
            | "heif-thumbnailer"
            | "raw-thumbnailer"
            | "gnome-thumbnail-font"
            | "mate-thumbnail-font"
            | "tumblerd"
    ) || base.ends_with("-thumbnailer")
}

fn exe_basename(exe: &str) -> &str {
    Path::new(exe)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(exe)
}

/// Checks KDE `kioworker <plugin.so> <protocol> <socket>` / `kioslave5 ...` arguments.
fn is_kio_thumbnail_worker(argv: &[String]) -> bool {
    let Some(plugin_arg) = argv.get(1) else {
        return false;
    };
    let plugin_base = exe_basename(plugin_arg);
    if matches!(plugin_base, "thumbnail.so" | "kio_thumbnail.so") {
        return true;
    }
    let protocol_is_thumbnail = argv.get(2).map(String::as_str) == Some("thumbnail");
    protocol_is_thumbnail && plugin_arg.ends_with(".so") && plugin_base.contains("thumbnail")
}

/// Skips `bwrap` option flags and their parameter tokens to locate the wrapped command slice.
fn extract_bwrap_wrapped_argv(args: &[String]) -> Option<&[String]> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            return args.get(i + 1..).filter(|s| !s.is_empty());
        }
        if !arg.starts_with('-') {
            return Some(&args[i..]);
        }
        // `--flag=value` carries its parameter inline.
        if arg.contains('=') {
            i += 1;
            continue;
        }
        let extra = match arg {
            // 3-argument bwrap options
            "--overlay" => 3,
            // 2-argument bwrap options
            "--bind" | "--bind-try" | "--dev-bind" | "--dev-bind-try" | "--ro-bind"
            | "--ro-bind-try" | "--bind-fd" | "--ro-bind-fd" | "--bind-data" | "--ro-bind-data"
            | "--file" | "--symlink" | "--setenv" | "--chmod" => 2,
            // 1-argument bwrap options
            "--argv0" | "--chdir" | "--uid" | "--gid" | "--hostname" | "--unsetenv"
            | "--lock-file" | "--sync-fd" | "--block-fd" | "--userns-block-fd" | "--userns"
            | "--userns2" | "--pidns" | "--info-fd" | "--json-status-fd" | "--seccomp"
            | "--add-seccomp-fd" | "--exec-label" | "--file-label" | "--cap-add" | "--cap-drop"
            | "--perms" | "--size" | "--proc" | "--dev" | "--tmpfs" | "--mqueue" | "--dir"
            | "--remount-ro" | "--overlay-src" | "--tmp-overlay" | "--ro-overlay" | "--args" => 1,
            // 0-argument flags (--unshare-all, --new-session, --die-with-parent, --clearenv, etc.)
            _ => 0,
        };
        i = i.saturating_add(1 + extra);
    }
    None
}

/// Handles `env -S "FOO=1 /usr/bin/foo-thumbnailer ..."` split-string invocations.
fn extract_env_split_string(args: &[String]) -> Option<Vec<String>> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            return None;
        }
        let split_val = if matches!(arg, "-S" | "--split-string") {
            args.get(i + 1).map(String::as_str)
        } else if let Some(rest) = arg.strip_prefix("--split-string=") {
            Some(rest)
        } else if let Some(rest) = arg.strip_prefix("-S") {
            (!rest.is_empty()).then_some(rest)
        } else {
            None
        };
        if let Some(raw) = split_val {
            let tokens: Vec<String> = raw
                .split_whitespace()
                .filter(|t| !t.is_empty() && !t.contains('='))
                .map(ToOwned::to_owned)
                .collect();
            if !tokens.is_empty() {
                return Some(tokens);
            }
            return None;
        }
        if matches!(arg, "-u" | "--unset" | "-C" | "--chdir") {
            i = i.saturating_add(2);
            continue;
        }
        if arg.starts_with('-') || arg.contains('=') {
            i += 1;
            continue;
        }
        return None;
    }
    None
}

fn is_script_interpreter(base: &str) -> bool {
    matches!(
        base,
        "python" | "python3" | "sh" | "bash" | "dash" | "perl" | "ruby"
    ) || base
        .strip_prefix("python3.")
        .is_some_and(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()))
}

/// Skips interpreter flags to locate the executed script path (returning `None` for
/// inline `-c`/`-m`/`-e` invocations so user shell commands never false-positive).
fn extract_interpreter_script_argv(args: &[String]) -> Option<&[String]> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            return args.get(i + 1..).filter(|s| !s.is_empty());
        }
        if matches!(arg, "-c" | "-m" | "-e" | "-E") {
            return None;
        }
        if matches!(arg, "-W" | "-X" | "-o" | "-I") {
            i = i.saturating_add(2);
            continue;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }
        return Some(&args[i..]);
    }
    None
}

/// Skips `env` flags and `KEY=VAL` assignments to locate the wrapped executable.
fn extract_env_wrapped_argv(args: &[String]) -> Option<&[String]> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            return args.get(i + 1..).filter(|s| !s.is_empty());
        }
        if matches!(
            arg,
            "-u" | "--unset" | "-C" | "--chdir" | "-S" | "--split-string"
        ) {
            i = i.saturating_add(2);
            continue;
        }
        if arg.starts_with('-') || arg.contains('=') {
            i += 1;
            continue;
        }
        return Some(&args[i..]);
    }
    None
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    fn s(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|p| (*p).to_string()).collect()
    }

    #[test]
    fn parses_nul_delimited_proc_cmdline() {
        let raw = b"/usr/lib/kf6/kioworker\0/usr/lib/qt6/plugins/kf6/kio/thumbnail.so\0thumbnail\0local:/run/sock\0";
        assert_eq!(
            parse_proc_cmdline(raw),
            s(&[
                "/usr/lib/kf6/kioworker",
                "/usr/lib/qt6/plugins/kf6/kio/thumbnail.so",
                "thumbnail",
                "local:/run/sock",
            ])
        );
        assert!(parse_proc_cmdline(b"").is_empty());
        assert!(parse_proc_cmdline(b"\0\0").is_empty());
    }

    #[test]
    fn kioworker_matches_only_thumbnail_plugin_never_file_copy_or_bare_name() {
        // Real KDE 6 thumbnailer worker -> MATCH
        assert!(is_thumbnailer_cmdline(&s(&[
            "/usr/lib/kf6/kioworker",
            "/usr/lib/qt6/plugins/kf6/kio/thumbnail.so",
            "thumbnail",
            "local:/run/user/1000/dolphin123.1.kioworker.socket",
        ])));
        // Real KDE 5 kioslave5 thumbnailer -> MATCH
        assert!(is_thumbnailer_cmdline(&s(&[
            "/usr/lib/kf5/kioslave5",
            "/usr/lib/qt5/plugins/kf5/kio/thumbnail.so",
            "thumbnail",
            "local:/run/user/1000/dolphin123.socket",
        ])));

        // Ordinary Dolphin file copy/move worker -> NEVER MATCH!
        assert!(!is_thumbnailer_cmdline(&s(&[
            "/usr/lib/kf6/kioworker",
            "/usr/lib/qt6/plugins/kf6/kio/file.so",
            "file",
            "local:/run/user/1000/dolphin123.2.kioworker.socket",
        ])));
        // Ordinary Dolphin trash worker -> NEVER MATCH!
        assert!(!is_thumbnailer_cmdline(&s(&[
            "/usr/lib/kf6/kioworker",
            "/usr/lib/qt6/plugins/kf6/kio/trash.so",
            "trash",
            "local:/run/user/1000/dolphin123.3.kioworker.socket",
        ])));
        // Bare process name alone -> NEVER MATCH!
        assert!(!is_thumbnailer_cmdline(&s(&["kioworker"])));
        assert!(!is_thumbnailer_cmdline(&s(&["/usr/lib/kf6/kioworker"])));
    }

    #[test]
    fn bwrap_matches_only_wrapped_thumbnailers_never_normal_sandboxes_or_filenames() {
        // GNOME bwrap + gdk-pixbuf-thumbnailer
        assert!(is_thumbnailer_cmdline(&s(&[
            "bwrap",
            "--ro-bind",
            "/usr",
            "/usr",
            "--unshare-all",
            "--die-with-parent",
            "--",
            "/usr/bin/gdk-pixbuf-thumbnailer",
            "-s",
            "256",
            "file:///home/alice/Outpost%20Drive/big.jpg",
            "/tmp/out.png",
        ])));
        // GNOME bwrap + glycin-loaders without `--`
        assert!(is_thumbnailer_cmdline(&s(&[
            "/usr/bin/bwrap",
            "--ro-bind",
            "/usr",
            "/usr",
            "--setenv",
            "FOO",
            "BAR",
            "--unshare-all",
            "/usr/libexec/glycin-loaders/2+/glycin-image-rs",
            "--dbus-fd",
            "12",
        ])));
        // GNOME bwrap + ffmpegthumbnailer
        assert!(is_thumbnailer_cmdline(&s(&[
            "bwrap",
            "--ro-bind",
            "/usr",
            "/usr",
            "--",
            "ffmpegthumbnailer",
            "-i",
            "/tmp/in.mp4",
        ])));
        // GNOME bwrap + gs (PostScript thumbnailer)
        assert!(is_thumbnailer_cmdline(&s(&[
            "bwrap",
            "--unshare-all",
            "--",
            "/usr/bin/gs",
            "-dSAFER",
        ])));

        // Bare bwrap or bwrap running cp/bash even on a file named "ffmpegthumbnailer.mp4" -> NEVER MATCH!
        assert!(!is_thumbnailer_cmdline(&s(&["bwrap"])));
        assert!(!is_thumbnailer_cmdline(&s(&[
            "bwrap",
            "--ro-bind",
            "/usr",
            "/usr",
            "--",
            "/usr/bin/cp",
            "/home/alice/Outpost Drive/ffmpegthumbnailer.mp4",
            "/tmp/copy.mp4",
        ])));
        assert!(!is_thumbnailer_cmdline(&s(&[
            "/usr/bin/bwrap",
            "--bind",
            "/",
            "/",
            "/bin/bash",
            "-c",
            "cat /home/alice/Outpost Drive/movie.mkv",
        ])));
        // GNOME bwrap with --argv0 + gdk-pixbuf-thumbnailer
        assert!(is_thumbnailer_cmdline(&s(&[
            "bwrap",
            "--ro-bind",
            "/usr",
            "/usr",
            "--argv0",
            "thumbnail-sandbox",
            "/usr/bin/gdk-pixbuf-thumbnailer",
            "in.png",
            "out.png",
        ])));
        // Scripted thumbnailer via python3 and env -S
        assert!(is_thumbnailer_cmdline(&s(&[
            "/usr/bin/python3",
            "-u",
            "/usr/bin/ebook-thumbnailer",
            "book.epub",
            "out.png",
        ])));
        assert!(is_thumbnailer_cmdline(&s(&[
            "/usr/bin/env",
            "-S",
            "FOO=1 /usr/bin/ffmpegthumbnailer -i video.mp4",
        ])));
        // Normal python3 script or `python3 -c` referencing a filename must NEVER match
        assert!(!is_thumbnailer_cmdline(&s(&[
            "/usr/bin/python3",
            "/home/alice/backup.py",
            "ffmpegthumbnailer.mp4",
        ])));
        assert!(!is_thumbnailer_cmdline(&s(&[
            "/usr/bin/python3",
            "-c",
            "print('ffmpegthumbnailer')",
        ])));
        // Standalone gs outside bwrap -> NOT matched
        assert!(!is_thumbnailer_cmdline(&s(&["/usr/bin/gs", "doc.ps"])));
    }

    #[test]
    fn standalone_thumbnailers_and_ordinary_apps_classify_accurately() {
        for cmd in [
            s(&["/usr/libexec/glycin-loaders/2+/glycin-image-rs"]),
            s(&["glycin-loaders"]),
            s(&["/usr/bin/ffmpegthumbnailer", "-i", "video.mp4"]),
            s(&["/usr/bin/pdftoppm", "-png", "-f", "1", "doc.pdf"]),
            s(&["/usr/bin/evince-thumbnailer", "doc.pdf", "out.png"]),
            s(&["/usr/bin/gdk-pixbuf-thumbnailer", "-s", "256", "a", "b"]),
            s(&["/usr/bin/totem-video-thumbnailer", "movie.mkv", "out.png"]),
            s(&["/usr/bin/gsf-office-thumbnailer", "-i", "a.docx"]),
            s(&["/usr/bin/custom-raw-thumbnailer", "img.dng"]),
        ] {
            assert!(
                is_thumbnailer_cmdline(&cmd),
                "expected thumbnailer: {cmd:?}"
            );
        }

        for cmd in [
            s(&["/usr/bin/cp", "a.mp4", "b.mp4"]),
            s(&["/usr/bin/cat", "big.png"]),
            s(&["/usr/bin/vlc", "movie.mkv"]),
            s(&["/usr/bin/dolphin"]),
            s(&["/usr/bin/nautilus"]),
            s(&["/usr/bin/folio"]),
            s(&[]),
        ] {
            assert!(
                !is_thumbnailer_cmdline(&cmd),
                "expected non-thumbnailer: {cmd:?}"
            );
        }
    }
}
