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
const MAX_PARENT_PID_DEPTH: usize = 3;

/// Abstraction over `/proc/<pid>/cmdline` (and optional `/proc/<pid>/status` parent PID)
/// reading so unit and live FUSE tests can inject deterministic process trees without
/// spawning real thumbnailer binaries.
pub trait ProcessCmdlineReader: Send + Sync {
    /// Returns the full NUL-split argv of process `pid`, or `None` if unavailable
    /// (for example, short-lived process exited or permission denied).
    fn read_cmdline(&self, pid: u32) -> Option<Vec<String>>;

    /// Returns the host parent PID (`PPid`) of process `pid` when available so child
    /// decoders spawned by a guarded thumbnail worker (such as `ffmpeg`, `magick`,
    /// `dcraw`, or `unsquashfs` under `strata --preview-helper thumbnail-*`) are also
    /// recognized accurately.
    fn read_parent_pid(&self, _pid: u32) -> Option<u32> {
        None
    }
}

/// Production [`ProcessCmdlineReader`] backed by Linux `/proc/<pid>/cmdline` and `/proc/<pid>/status`.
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

    fn read_parent_pid(&self, pid: u32) -> Option<u32> {
        let path = format!("/proc/{pid}/status");
        let raw = fs::read_to_string(path).ok()?;
        parse_proc_status_ppid(&raw)
    }
}

/// Parses the `PPid:` line from Linux `/proc/<pid>/status`.
pub fn parse_proc_status_ppid(status: &str) -> Option<u32> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("PPid:") {
            let pid = rest.trim().parse::<u32>().ok()?;
            return (pid > 1).then_some(pid);
        }
    }
    None
}

/// Returns `true` if `pid` (or up to 3 ancestor processes via `PPid`) identifies a
/// desktop thumbnailer worker.
///
/// Checking immediate ancestors catches child decoders spawned by a guarded sandboxed
/// thumbnail helper (for example `ffmpeg`, `magick`/`convert`, `dcraw`, `simple_dcraw`,
/// or `unsquashfs` launched inside `strata --preview-helper thumbnail-*`) while never
/// matching ordinary user commands or explicit previews.
pub fn is_thumbnailer_pid(reader: &dyn ProcessCmdlineReader, pid: u32) -> bool {
    let mut current = pid;
    let mut seen = [0u32; MAX_PARENT_PID_DEPTH + 1];
    for step in 0..seen.len() {
        if current == 0 || seen[..step].contains(&current) {
            return false;
        }
        seen[step] = current;
        if let Some(argv) = reader.read_cmdline(current) {
            if is_thumbnailer_cmdline(&argv) {
                return true;
            }
        }
        let Some(ppid) = reader.read_parent_pid(current) else {
            return false;
        };
        if ppid <= 1 {
            return false;
        }
        current = ppid;
    }
    false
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
/// - `bwrap` matches **only** when the wrapped executable after `bwrap`'s options (and any
///   inner `prlimit`/`env` wrappers) is a thumbnailer (including `glycin-loaders`,
///   `gdk-pixbuf-thumbnailer`, `ffmpegthumbnailer`, `evince-thumbnailer`,
///   `totem-video-thumbnailer`, `gsf-office-thumbnailer`, `pdftoppm`, `gs`,
///   `strata --preview-helper thumbnail-*`, or `*-thumbnailer`), never for bare `bwrap`,
///   explicit `strata --preview-helper preview-*` / `inspect-image` / `media-metadata` /
///   `archive-list` helpers, or non-thumbnailer commands like `bwrap ... -- cp ...`.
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

    // 3. `prlimit` resource-limit wrapper (used inside Strata's `bwrap` preview sandbox):
    //    MUST inspect wrapped command past prlimit flags, NEVER bare name.
    if base == "prlimit" {
        let Some(wrapped) = extract_prlimit_wrapped_argv(&argv[1..]) else {
            return false;
        };
        return classify_argv(wrapped, depth + 1, inside_bwrap);
    }

    // 4. `env` wrapper (commonly used inside desktop sandboxes): unwrap to target command.
    if base == "env" {
        if let Some(split_cmd) = extract_env_split_string(&argv[1..]) {
            return classify_argv(&split_cmd, depth + 1, inside_bwrap);
        }
        let Some(wrapped) = extract_env_wrapped_argv(&argv[1..]) else {
            return false;
        };
        return classify_argv(wrapped, depth + 1, inside_bwrap);
    }

    // 5. Strata preview/thumbnail helper: match ONLY `--preview-helper thumbnail-*` operations
    //    and STL thumbnail renders (`--preview-helper preview-model ... :transparent:...`),
    //    never explicit previews (`preview-*` with a theme surface color), `inspect-image`,
    //    `media-metadata`, `archive-list`, or bare `strata`.
    if base == "strata" {
        return is_strata_thumbnail_helper(argv);
    }

    // 5b. `ffmpeg` invoked specifically with a thumbnail video filter (such as Strata's
    //     fallback after `ffmpegthumbnailer`: `ffmpeg ... -vf thumbnail=10,scale=...`).
    if base == "ffmpeg" {
        return is_ffmpeg_thumbnail_filter(argv);
    }

    // 6. Script interpreters running an explicit thumbnailer script
    //    (e.g. `python3 /usr/bin/foo-thumbnailer ...` or `sh /usr/libexec/foo-thumbnailer ...`).
    if is_script_interpreter(base) {
        if let Some(script_argv) = extract_interpreter_script_argv(&argv[1..]) {
            return classify_argv(script_argv, depth + 1, inside_bwrap);
        }
        return false;
    }

    // 7. Glycin image/thumbnail loaders (GNOME 47+ / Nautilus / Loupe sandboxed loaders).
    if base == "glycin-loaders"
        || base.starts_with("glycin-")
        || exe.split('/').any(|seg| seg == "glycin-loaders")
    {
        return true;
    }

    // 8. Ghostscript specifically when sandboxed inside `bwrap` (GNOME PostScript thumbnailer).
    if inside_bwrap && base == "gs" {
        return true;
    }

    // 9. Dedicated thumbnailer binaries (still verified from full /proc/<pid>/cmdline).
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

/// Checks Strata's sandboxed thumbnail worker arguments:
/// - `/app/strata --preview-helper thumbnail-<kind> <input> <output> ...`
/// - `/app/strata --preview-helper preview-model <input> <output> <fmt>:<w>x<h>:<accent>:transparent:<view> ...`
///   (Strata uses `preview-model` with `surface = "transparent"` for STL thumbnails,
///   whereas explicit previews pass a 6-digit hex theme surface color.)
///
/// Explicitly rejects preview operations (`preview-*` with non-transparent surface),
/// `inspect-image`, `media-metadata`, `archive-list`, and bare `strata`.
fn is_strata_thumbnail_helper(argv: &[String]) -> bool {
    if argv.get(1).map(String::as_str) != Some("--preview-helper") {
        return false;
    }
    let Some(op) = argv.get(2).map(String::as_str) else {
        return false;
    };
    if op
        .strip_prefix("thumbnail-")
        .is_some_and(|suffix| !suffix.is_empty())
    {
        return true;
    }
    if op == "preview-model" {
        if let Some(model_arg) = argv.get(5).map(String::as_str) {
            let mut parts = model_arg.split(':');
            // Format: `<format>:<w>x<h>:<accent>:<surface>:<view>`
            if parts.nth(3) == Some("transparent")
                && parts.next().is_some()
                && parts.next().is_none()
            {
                return true;
            }
        }
    }
    false
}

/// Returns `true` when `ffmpeg` is invoked specifically with a `thumbnail` video filter
/// (`-vf thumbnail=...` / `-filter:v thumbnail=...`), as used by Strata's video-thumbnail
/// fallback when `ffmpegthumbnailer` fails, without matching general transcodes or playback.
fn is_ffmpeg_thumbnail_filter(argv: &[String]) -> bool {
    let mut i = 1usize;
    while i < argv.len() {
        let arg = argv[i].as_str();
        if matches!(arg, "-vf" | "-filter:v") {
            if let Some(filter) = argv.get(i + 1).map(String::as_str) {
                if filter.split(',').any(|stage| {
                    stage.trim() == "thumbnail" || stage.trim().starts_with("thumbnail=")
                }) {
                    return true;
                }
            }
            i = i.saturating_add(2);
            continue;
        }
        i += 1;
    }
    false
}

/// Skips util-linux `prlimit` option flags to locate the wrapped command slice.
///
/// In util-linux `prlimit(1)`, resource flags (`--as`, `--cpu`, `--fsize`, `-v`, `-t`, `-f`,
/// etc.) take an optional inline argument (`--as=...` or `-v123`), while `-p`/`--pid` and
/// `-o`/`--output` take a required argument. `--` terminates options.
fn extract_prlimit_wrapped_argv(args: &[String]) -> Option<&[String]> {
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            return args.get(i + 1..).filter(|s| !s.is_empty());
        }
        if !arg.starts_with('-') {
            return Some(&args[i..]);
        }
        if arg.contains('=') {
            i += 1;
            continue;
        }
        if matches!(arg, "-p" | "--pid" | "-o" | "--output") {
            i = i.saturating_add(2);
            continue;
        }
        i += 1;
    }
    None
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
            s(&["/usr/bin/strata"]),
            s(&[]),
        ] {
            assert!(
                !is_thumbnailer_cmdline(&cmd),
                "expected non-thumbnailer: {cmd:?}"
            );
        }
    }

    #[test]
    fn strata_bwrap_prlimit_matches_only_thumbnail_operations() {
        for op in [
            "thumbnail-image",
            "thumbnail-raw",
            "thumbnail-pdf",
            "thumbnail-video",
            "thumbnail-appimage",
            "thumbnail-model",
            "thumbnail-cover",
        ] {
            // Exact argv shape emitted by lgse/strata crates/strata-preview/src/sandbox/command.rs
            let cmd = s(&[
                "/usr/bin/bwrap",
                "--info-fd",
                "2",
                "--unshare-all",
                "--die-with-parent",
                "--new-session",
                "--clearenv",
                "--setenv",
                "PATH",
                "/usr/bin",
                "--setenv",
                "HOME",
                "/nonexistent",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--size",
                "67108864",
                "--tmpfs",
                "/tmp",
                "--dir",
                "/app",
                "--ro-bind",
                "/usr",
                "/usr",
                "--ro-bind",
                "/usr/bin/strata",
                "/app/strata",
                "--ro-bind",
                "/home/alice/Outpost Drive/big.png",
                "/input.png",
                "--bind",
                "/tmp/out",
                "/output",
                "--setenv",
                "MALLOC_ARENA_MAX",
                "1",
                "--",
                "/usr/bin/prlimit",
                "--as=2147483648",
                "--cpu=10",
                "--fsize=67108864",
                "--",
                "/app/strata",
                "--preview-helper",
                op,
                "/input.png",
                "/output/result.png",
                "256",
                "automatic",
            ]);
            assert!(
                is_thumbnailer_cmdline(&cmd),
                "expected Strata thumbnail helper {op} to match"
            );
        }

        // Short prlimit flags without `--` separator also unwrap cleanly.
        assert!(is_thumbnailer_cmdline(&s(&[
            "bwrap",
            "--unshare-all",
            "--",
            "prlimit",
            "-v2147483648",
            "-t10",
            "-f67108864",
            "/app/strata",
            "--preview-helper",
            "thumbnail-image",
            "/input.jpg",
            "/output/result.png",
            "256",
            "automatic",
        ])));

        // Explicit preview, inspect, metadata, and archive-list operations MUST NEVER match.
        for op in [
            "preview-image",
            "preview-image-at",
            "preview-raw",
            "preview-pdf",
            "preview-pdf-text",
            "preview-cover",
            "preview-document",
            "preview-workbook",
            "preview-model",
            "preview-media",
            "preview-audio",
            "inspect-image",
            "convert-image",
            "media-metadata",
            "raw-metadata",
            "archive-list",
            "audio-peaks",
            "video-storyboard",
            "thumbnail-",
        ] {
            let cmd = s(&[
                "/usr/bin/bwrap",
                "--unshare-all",
                "--",
                "/usr/bin/prlimit",
                "--as=2147483648",
                "--cpu=10",
                "--fsize=67108864",
                "--",
                "/app/strata",
                "--preview-helper",
                op,
                "/input.png",
                "/output/result.png",
                "800",
                "automatic",
            ]);
            assert!(
                !is_thumbnailer_cmdline(&cmd),
                "Strata non-thumbnail helper {op} must NOT match"
            );
        }

        // Bare strata, bare prlimit, or bwrap + prlimit wrapping cp MUST NEVER match.
        assert!(!is_thumbnailer_cmdline(&s(&["/usr/bin/prlimit"])));
        assert!(!is_thumbnailer_cmdline(&s(&[
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--",
        ])));
        assert!(!is_thumbnailer_cmdline(&s(&[
            "/usr/bin/strata",
            "/home/alice/Outpost Drive/thumbnail-image.png",
        ])));
        assert!(!is_thumbnailer_cmdline(&s(&[
            "bwrap",
            "--ro-bind",
            "/usr",
            "/usr",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--",
            "/usr/bin/cp",
            "/home/alice/Outpost Drive/thumbnail-image.png",
            "/tmp/copy.png",
        ])));
    }

    #[test]
    fn strata_stl_transparent_thumbnail_and_ffmpeg_fallback_and_parent_pid_walk() {
        // STL thumbnail uses `preview-model` with `:transparent:` surface -> MATCH!
        assert!(is_thumbnailer_cmdline(&s(&[
            "/usr/bin/bwrap",
            "--unshare-all",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--cpu=10",
            "--fsize=67108864",
            "--",
            "/app/strata",
            "--preview-helper",
            "preview-model",
            "/input.stl",
            "/output/result.png",
            "stl:256x256:cccccc:transparent:isometric",
            "software",
        ])));
        // Explicit STL preview uses a 6-digit hex theme surface color -> NEVER MATCH!
        assert!(!is_thumbnailer_cmdline(&s(&[
            "/usr/bin/bwrap",
            "--unshare-all",
            "--",
            "/usr/bin/prlimit",
            "--as=2147483648",
            "--",
            "/app/strata",
            "--preview-helper",
            "preview-model",
            "/input.stl",
            "/output/result.png",
            "stl:800x600:cccccc:1e1e2e:isometric",
            "software",
        ])));

        // Strata's ffmpeg video-thumbnail fallback -> MATCH!
        assert!(is_thumbnailer_cmdline(&s(&[
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-threads",
            "1",
            "-i",
            "/input.mp4",
            "-an",
            "-frames:v",
            "1",
            "-vf",
            "thumbnail=10,scale=256:256:force_original_aspect_ratio=decrease",
            "/tmp/thumbnail.png",
        ])));
        // Ordinary ffmpeg transcode -> NEVER MATCH!
        assert!(!is_thumbnailer_cmdline(&s(&[
            "ffmpeg",
            "-i",
            "/home/alice/Outpost Drive/movie.mp4",
            "-c",
            "copy",
            "/tmp/out.mkv",
        ])));

        // /proc/<pid>/status PPid parsing
        assert_eq!(
            parse_proc_status_ppid("Name:\tffmpeg\nState:\tR\nPid:\t42\nPPid:\t41\n"),
            Some(41)
        );
        assert_eq!(parse_proc_status_ppid("PPid:\t1\n"), None);
        assert_eq!(parse_proc_status_ppid("PPid:\t0\n"), None);

        // Parent PID ancestry walk catches child decoders (`magick`, `dcraw`, `unsquashfs`, `ffmpeg`)
        // spawned by `strata --preview-helper thumbnail-*`, while allowing them under `preview-image`.
        struct TreeReader(std::collections::HashMap<u32, (Vec<String>, Option<u32>)>);
        impl ProcessCmdlineReader for TreeReader {
            fn read_cmdline(&self, pid: u32) -> Option<Vec<String>> {
                self.0.get(&pid).map(|(argv, _)| argv.clone())
            }
            fn read_parent_pid(&self, pid: u32) -> Option<u32> {
                self.0.get(&pid).and_then(|(_, ppid)| *ppid)
            }
        }

        let mut map = std::collections::HashMap::new();
        map.insert(
            100,
            (
                s(&[
                    "/app/strata",
                    "--preview-helper",
                    "thumbnail-raw",
                    "/input.dng",
                    "/output/result.png",
                    "256",
                    "automatic",
                ]),
                Some(1),
            ),
        );
        map.insert(101, (s(&["dcraw", "-c", "/input.dng"]), Some(100)));
        map.insert(
            200,
            (
                s(&[
                    "/app/strata",
                    "--preview-helper",
                    "preview-raw",
                    "/input.dng",
                    "/output/result.png",
                    "800",
                    "automatic",
                ]),
                Some(1),
            ),
        );
        map.insert(201, (s(&["dcraw", "-c", "/input.dng"]), Some(200)));
        // Cycle guard
        map.insert(300, (s(&["cat", "a"]), Some(301)));
        map.insert(301, (s(&["sh", "-c", "cat a"]), Some(300)));

        let reader = TreeReader(map);
        assert!(is_thumbnailer_pid(&reader, 101));
        assert!(!is_thumbnailer_pid(&reader, 201));
        assert!(!is_thumbnailer_pid(&reader, 300));
    }
}
