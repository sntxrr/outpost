//! Pure parsing and formatting helpers for CLI arguments and human output
//! (Ticket #1296 / ADR-0039).

use std::path::{Component, Path, PathBuf};

use outpost_drive_core::content::DEFAULT_AUTO_CACHE_CAP_PERCENT;
use outpost_drive_core::shares::format_unix_secs_rfc3339;
use outpost_drive_ipc::CacheCapSpec;

use crate::error::{CliError, Result};

/// Parses a `cache limit <percent|bytes|auto>` value into a [`CacheCapSpec`].
///
/// Accepted forms:
/// - `"auto"` or `"default"` -> `20%` (ADR-0039 default)
/// - `"<0..=100>%"` (e.g. `"20%"`, `"15%"`)
/// - Raw integer bytes (`"1073741824"`, `"512B"`)
/// - Binary IEC units (`KiB`, `MiB`, `GiB`, `TiB`, or shorthand `K`, `M`, `G`, `T`)
/// - Decimal SI units (`KB`, `MB`, `GB`, `TB`)
/// - Fractional numbers with units (e.g. `"1.5GiB"`, `"2.5GB"`)
pub fn parse_cache_limit(raw: &str) -> Result<CacheCapSpec> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::InvalidArgument(
            "cache limit must not be empty (examples: 20%, 5GiB, auto)".to_string(),
        ));
    }

    if trimmed.eq_ignore_ascii_case("auto") || trimmed.eq_ignore_ascii_case("default") {
        return Ok(CacheCapSpec::Percent {
            percent: DEFAULT_AUTO_CACHE_CAP_PERCENT,
        });
    }

    if let Some(pct_raw) = trimmed.strip_suffix('%') {
        let pct_str = pct_raw.trim();
        let pct: u8 = pct_str.parse().map_err(|_| {
            CliError::InvalidArgument(format!(
                "invalid cache percentage {trimmed:?}: expected an integer 0%..=100%"
            ))
        })?;
        if pct > 100 {
            return Err(CliError::InvalidArgument(format!(
                "cache percentage must be between 0% and 100%, got {pct}%"
            )));
        }
        return Ok(CacheCapSpec::Percent { percent: pct });
    }

    let bytes = parse_byte_size(trimmed)?;
    Ok(CacheCapSpec::FixedBytes { bytes })
}

/// Parses a byte size string (raw integer or `<number><unit>`).
pub fn parse_byte_size(raw: &str) -> Result<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.starts_with('+') {
        return Err(CliError::InvalidArgument(format!(
            "invalid byte size {raw:?}: expected a non-negative size (e.g. 5GiB, 500MiB, 20%)"
        )));
    }

    let split_idx = trimmed
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(trimmed.len());
    let num_part = trimmed[..split_idx].trim();
    let unit_part = trimmed[split_idx..].trim();

    if num_part.is_empty() {
        return Err(CliError::InvalidArgument(format!(
            "invalid byte size {raw:?}: missing numeric value"
        )));
    }

    let multiplier: u128 = match unit_part.to_ascii_lowercase().as_str() {
        "" | "b" => 1,
        "k" | "kib" => 1024,
        "m" | "mib" => 1024 * 1024,
        "g" | "gib" => 1024 * 1024 * 1024,
        "t" | "tib" => 1024 * 1024 * 1024 * 1024,
        "kb" => 1_000,
        "mb" => 1_000_000,
        "gb" => 1_000_000_000,
        "tb" => 1_000_000_000_000,
        other => {
            return Err(CliError::InvalidArgument(format!(
                "unknown byte size unit {other:?} in {raw:?} (use B, KiB, MiB, GiB, TiB, KB, MB, GB, TB, or %)"
            )));
        }
    };

    if let Some((whole_str, frac_str)) = num_part.split_once('.') {
        if frac_str.is_empty()
            || frac_str.contains('.')
            || !whole_str.bytes().all(|b| b.is_ascii_digit())
            || !frac_str.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(CliError::InvalidArgument(format!(
                "invalid numeric value in byte size {raw:?}"
            )));
        }
        if multiplier == 1 {
            return Err(CliError::InvalidArgument(format!(
                "fractional byte count is not valid without a unit: {raw:?}"
            )));
        }
        let whole: u128 = if whole_str.is_empty() {
            0
        } else {
            whole_str
                .parse()
                .map_err(|_| CliError::InvalidArgument(format!("byte size too large: {raw:?}")))?
        };
        if frac_str.len() > 9 {
            return Err(CliError::InvalidArgument(format!(
                "too many fractional digits in byte size {raw:?}"
            )));
        }
        let frac: u128 = frac_str.parse().map_err(|_| {
            CliError::InvalidArgument(format!("invalid fractional byte size {raw:?}"))
        })?;
        let scale = 10u128.pow(frac_str.len() as u32);
        let total = whole
            .checked_mul(multiplier)
            .and_then(|w| w.checked_add(frac.checked_mul(multiplier)? / scale))
            .ok_or_else(|| {
                CliError::InvalidArgument(format!("byte size overflows u64: {raw:?}"))
            })?;
        u64::try_from(total)
            .map_err(|_| CliError::InvalidArgument(format!("byte size overflows u64: {raw:?}")))
    } else {
        let whole: u128 = num_part.parse().map_err(|_| {
            CliError::InvalidArgument(format!("invalid numeric value in byte size {raw:?}"))
        })?;
        let total = whole.checked_mul(multiplier).ok_or_else(|| {
            CliError::InvalidArgument(format!("byte size overflows u64: {raw:?}"))
        })?;
        u64::try_from(total)
            .map_err(|_| CliError::InvalidArgument(format!("byte size overflows u64: {raw:?}")))
    }
}

/// Parses `--expires <dur|rfc3339>` for `share create` into a UTC RFC 3339 timestamp.
///
/// Accepts:
/// - Compact durations: `"30m"`, `"24h"`, `"7d"`, `"2w"`, `"1d12h"`, `"90s"`
/// - Explicit UTC RFC 3339 timestamps: `"2027-01-01T00:00:00Z"`
pub fn parse_share_expires(raw: &str, now_unix_secs: i64) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::InvalidArgument(
            "--expires value must not be empty (examples: 24h, 7d, 30m, 2027-01-01T00:00:00Z)"
                .to_string(),
        ));
    }

    if is_rfc3339_utc_like(trimmed) {
        return Ok(trimmed.to_string());
    }

    let secs = parse_duration_secs(trimmed)?;
    let target = now_unix_secs
        .checked_add(i64::try_from(secs).map_err(|_| {
            CliError::InvalidArgument(format!("--expires duration is too large: {raw:?}"))
        })?)
        .ok_or_else(|| {
            CliError::InvalidArgument(format!("--expires timestamp overflows: {raw:?}"))
        })?;
    Ok(format_unix_secs_rfc3339(target))
}

/// Parses a positive duration string composed of `<n><unit>` segments (`s`, `m`, `h`, `d`, `w`).
pub fn parse_duration_secs(raw: &str) -> Result<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::InvalidArgument(
            "duration must not be empty".to_string(),
        ));
    }

    let bytes = trimmed.as_bytes();
    let mut i = 0usize;
    let mut total: u64 = 0;

    while i < bytes.len() {
        let num_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == num_start {
            return Err(CliError::InvalidArgument(format!(
                "invalid duration {raw:?}: expected segments like 30m, 24h, 7d, 2w"
            )));
        }
        let val: u64 = trimmed[num_start..i].parse().map_err(|_| {
            CliError::InvalidArgument(format!("duration value too large in {raw:?}"))
        })?;

        let unit_start = i;
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        let unit = &trimmed[unit_start..i];
        let mult: u64 = match unit.to_ascii_lowercase().as_str() {
            "s" | "sec" | "secs" => 1,
            "m" | "min" | "mins" => 60,
            "h" | "hr" | "hrs" => 3_600,
            "d" | "day" | "days" => 86_400,
            "w" | "wk" | "wks" => 7 * 86_400,
            "" => {
                return Err(CliError::InvalidArgument(format!(
                    "missing duration unit in {raw:?} (use s, m, h, d, or w)"
                )));
            }
            other => {
                return Err(CliError::InvalidArgument(format!(
                    "unknown duration unit {other:?} in {raw:?} (use s, m, h, d, or w)"
                )));
            }
        };

        let part = val
            .checked_mul(mult)
            .ok_or_else(|| CliError::InvalidArgument(format!("duration overflow in {raw:?}")))?;
        total = total
            .checked_add(part)
            .ok_or_else(|| CliError::InvalidArgument(format!("duration overflow in {raw:?}")))?;
    }

    if total == 0 {
        return Err(CliError::InvalidArgument(format!(
            "duration must be greater than zero: {raw:?}"
        )));
    }
    Ok(total)
}

fn is_rfc3339_utc_like(s: &str) -> bool {
    // Basic shape: YYYY-MM-DDTHH:MM:SSZ (or with fractional seconds / offset)
    let b = s.as_bytes();
    b.len() >= 20
        && b[4] == b'-'
        && b[7] == b'-'
        && (b[10] == b'T' || b[10] == b't')
        && b[13] == b':'
        && b[16] == b':'
        && (s.ends_with('Z') || s.ends_with('z') || s.contains('+') || b[19..].contains(&b'-'))
}

/// Formats a byte count into a calm, readable binary unit string (`B`, `KiB`, `MiB`, `GiB`, `TiB`).
pub fn format_bytes(bytes: u64) -> String {
    const KIB: f64 = 1024.0;
    const MIB: f64 = KIB * 1024.0;
    const GIB: f64 = MIB * 1024.0;
    const TIB: f64 = GIB * 1024.0;

    let b = bytes as f64;
    if bytes < 1024 {
        format!("{bytes} B")
    } else if b < MIB {
        format!("{:.1} KiB", b / KIB)
    } else if b < GIB {
        format!("{:.1} MiB", b / MIB)
    } else if b < TIB {
        format!("{:.2} GiB", b / GIB)
    } else {
        format!("{:.2} TiB", b / TIB)
    }
}

/// Formats a conflict timestamp string (which the daemon emits as Unix epoch seconds,
/// or may already be an RFC 3339 timestamp) into a human-readable UTC RFC 3339 string.
pub fn format_conflict_timestamp(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(secs) = trimmed.parse::<i64>() {
        format_unix_secs_rfc3339(secs)
    } else {
        trimmed.to_string()
    }
}

/// Normalizes `.` and `..` segments lexically without touching the filesystem.
pub fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !path.is_absolute() {
                    out.push("..");
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

/// Converts a potentially relative filesystem path into an absolute, lexically
/// normalized path anchored to the caller's current working directory.
pub fn absolutize_path(path: &Path) -> Result<PathBuf> {
    if path.is_absolute() {
        return Ok(normalize_lexical_path(path));
    }
    let cwd = std::env::current_dir().map_err(|source| CliError::Io { path: None, source })?;
    Ok(normalize_lexical_path(&cwd.join(path)))
}

/// Resolves a CLI path argument against `cwd` and `mountpoint`:
/// - Absolute paths are lexically normalized and mapped across symlinked mountpoints.
/// - Relative paths invoked from inside `mountpoint` (including through a symlinked `$HOME`)
///   resolve relative to `cwd` under `mountpoint`.
/// - Relative paths invoked from outside `mountpoint` are treated as Drive-relative paths.
pub fn resolve_cli_drive_path(raw: &Path, cwd: Option<&Path>, mountpoint: &Path) -> String {
    let norm_mp = normalize_lexical_path(mountpoint);
    let canon_mp = std::fs::canonicalize(&norm_mp).ok();

    if raw.is_absolute() {
        let norm_raw = normalize_lexical_path(raw);
        if norm_raw.starts_with(&norm_mp) {
            return norm_raw.display().to_string();
        }
        if let Some(ref cmp) = canon_mp {
            if let Ok(rel) = norm_raw.strip_prefix(cmp) {
                return norm_mp.join(rel).display().to_string();
            }
            if let Ok(canon_raw) = std::fs::canonicalize(&norm_raw) {
                if let Ok(rel) = canon_raw.strip_prefix(cmp) {
                    return norm_mp.join(rel).display().to_string();
                }
            }
        }
        return norm_raw.display().to_string();
    }

    if let Some(dir) = cwd {
        let norm_cwd = normalize_lexical_path(dir);
        if norm_cwd.starts_with(&norm_mp) {
            let joined = normalize_lexical_path(&norm_cwd.join(raw));
            return joined.display().to_string();
        }
        if let Some(ref cmp) = canon_mp {
            let canon_cwd = std::fs::canonicalize(&norm_cwd).unwrap_or_else(|_| norm_cwd.clone());
            if let Ok(rel_cwd) = canon_cwd.strip_prefix(cmp) {
                let joined = normalize_lexical_path(&norm_mp.join(rel_cwd).join(raw));
                return joined.display().to_string();
            }
        }
    }
    normalize_lexical_path(raw).display().to_string()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn parse_cache_limit_accepts_auto_percents_and_units() {
        assert_eq!(
            parse_cache_limit("auto").unwrap(),
            CacheCapSpec::Percent { percent: 20 }
        );
        assert_eq!(
            parse_cache_limit("default").unwrap(),
            CacheCapSpec::Percent { percent: 20 }
        );
        assert_eq!(
            parse_cache_limit("15%").unwrap(),
            CacheCapSpec::Percent { percent: 15 }
        );
        assert_eq!(
            parse_cache_limit("0%").unwrap(),
            CacheCapSpec::Percent { percent: 0 }
        );
        assert_eq!(
            parse_cache_limit("100%").unwrap(),
            CacheCapSpec::Percent { percent: 100 }
        );
        assert_eq!(
            parse_cache_limit("5GiB").unwrap(),
            CacheCapSpec::FixedBytes {
                bytes: 5 * 1024 * 1024 * 1024
            }
        );
        assert_eq!(
            parse_cache_limit("1.5GiB").unwrap(),
            CacheCapSpec::FixedBytes {
                bytes: 1_610_612_736
            }
        );
        assert_eq!(
            parse_cache_limit("500MB").unwrap(),
            CacheCapSpec::FixedBytes { bytes: 500_000_000 }
        );
        assert_eq!(
            parse_cache_limit("1048576").unwrap(),
            CacheCapSpec::FixedBytes { bytes: 1_048_576 }
        );

        assert!(parse_cache_limit("101%").is_err());
        assert!(parse_cache_limit("-5%").is_err());
        assert!(parse_cache_limit("5PB").is_err());
        assert!(parse_cache_limit("1.5B").is_err());
        assert!(parse_cache_limit("").is_err());
    }

    #[test]
    fn parse_share_expires_handles_durations_and_rfc3339() {
        // 2026-01-01T00:00:00Z = 1767225600
        let base = 1_767_225_600i64;
        assert_eq!(
            parse_share_expires("24h", base).unwrap(),
            "2026-01-02T00:00:00Z"
        );
        assert_eq!(
            parse_share_expires("1d12h30m", base).unwrap(),
            "2026-01-02T12:30:00Z"
        );
        assert_eq!(
            parse_share_expires("2027-06-15T12:00:00Z", base).unwrap(),
            "2027-06-15T12:00:00Z"
        );
        assert!(parse_share_expires("0h", base).is_err());
        assert!(parse_share_expires("24", base).is_err());
        assert!(parse_share_expires("tomorrow", base).is_err());
    }

    #[test]
    fn resolve_cli_drive_path_respects_cwd_inside_or_outside_mount() {
        let mp = Path::new("/home/alice/Outpost Drive");
        assert_eq!(
            resolve_cli_drive_path(
                Path::new("note.md"),
                Some(Path::new("/home/alice/Outpost Drive/Notes")),
                mp
            ),
            "/home/alice/Outpost Drive/Notes/note.md"
        );
        assert_eq!(
            resolve_cli_drive_path(
                Path::new("Notes/note.md"),
                Some(Path::new("/home/alice")),
                mp
            ),
            "Notes/note.md"
        );
        assert_eq!(
            resolve_cli_drive_path(
                Path::new("/home/alice/Outpost Drive/Notes/../a.txt"),
                Some(Path::new("/tmp")),
                mp
            ),
            "/home/alice/Outpost Drive/a.txt"
        );
    }

    #[test]
    fn format_bytes_renders_expected_units() {
        assert_eq!(format_bytes(0), "0 B");
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(2048), "2.0 KiB");
        assert_eq!(format_bytes(5 * 1024 * 1024), "5.0 MiB");
        assert_eq!(format_bytes(2 * 1024 * 1024 * 1024), "2.00 GiB");
    }

    #[test]
    fn format_conflict_timestamp_renders_unix_seconds_as_rfc3339() {
        assert_eq!(
            format_conflict_timestamp("1767225600"),
            "2026-01-01T00:00:00Z"
        );
        assert_eq!(
            format_conflict_timestamp(" 1798013100 "),
            "2026-12-23T08:05:00Z"
        );
        assert_eq!(
            format_conflict_timestamp("2026-12-23T08:05:00Z"),
            "2026-12-23T08:05:00Z"
        );
    }
}
