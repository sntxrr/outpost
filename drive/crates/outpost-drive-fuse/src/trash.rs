//! FreeDesktop `.Trash-$UID` path classification for `outpost-drive-fuse` (Ticket #1293).
//!
//! Linux file managers (Dolphin, Nautilus, Folio, `gio trash`) move deleted files into
//! `<mount>/.Trash-<uid>/files/<name>` alongside `<mount>/.Trash-<uid>/info/<name>.trashinfo`.
//! Outpost Drive intercepts `.Trash-<uid>` locally so it NEVER syncs to the server and
//! translates moves into `.Trash-<uid>/files/...` directly into Outpost server Trash
//! (`POST /api/v1/drive/trash` via `OfflineWriteEngine::queue_trash`).

/// Classification of a normalized relative path with respect to FreeDesktop `.Trash-$UID`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrashPathKind {
    /// Not inside any top-level `.Trash-<uid>` directory.
    NotTrash,
    /// Top-level `.Trash-<uid>` directory itself (e.g. `.Trash-1000`).
    TrashRoot,
    /// `.Trash-<uid>/files` directory itself.
    TrashFilesDir,
    /// A file or folder placed inside `.Trash-<uid>/files/...` (the target of a
    /// FreeDesktop trash `rename()`).
    TrashFilesEntry,
    /// `.Trash-<uid>/info`, `.Trash-<uid>/info/*.trashinfo`, `.Trash-<uid>/expunged`,
    /// or other auxiliary metadata inside `.Trash-<uid>`.
    TrashMetadata,
}

/// Returns `true` if `segment` is a FreeDesktop per-user top-level trash directory
/// name of the form `.Trash-<digits>` (e.g. `.Trash-1000`, `.Trash-0`).
pub fn is_trash_root_name(segment: &str) -> bool {
    let Some(suffix) = segment.strip_prefix(".Trash-") else {
        return false;
    };
    !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
}

/// Classifies a normalized relative path inside the mount (without leading `/`).
pub fn classify_trash_path(rel_path: &str) -> TrashPathKind {
    let trimmed = rel_path.trim_matches('/');
    if trimmed.is_empty() {
        return TrashPathKind::NotTrash;
    }
    let mut parts = trimmed.split('/');
    let Some(first) = parts.next() else {
        return TrashPathKind::NotTrash;
    };
    if !is_trash_root_name(first) {
        return TrashPathKind::NotTrash;
    }
    let Some(second) = parts.next() else {
        return TrashPathKind::TrashRoot;
    };
    if second == "files" {
        if parts.next().is_some() {
            TrashPathKind::TrashFilesEntry
        } else {
            TrashPathKind::TrashFilesDir
        }
    } else {
        TrashPathKind::TrashMetadata
    }
}

/// Returns `true` when `rel_path` belongs to the local `.Trash-<uid>` intercept layer
/// and must NEVER sync to Outpost.
pub fn is_trash_path(rel_path: &str) -> bool {
    classify_trash_path(rel_path) != TrashPathKind::NotTrash
}

/// Returns `true` when `rel_path` is a destination entry under `.Trash-<uid>/files/...`,
/// meaning moving a synced Drive item here maps directly to `OfflineWriteEngine::queue_trash`.
pub fn is_trash_files_entry(rel_path: &str) -> bool {
    classify_trash_path(rel_path) == TrashPathKind::TrashFilesEntry
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_freedesktop_trash_paths_accurately() {
        assert_eq!(classify_trash_path(""), TrashPathKind::NotTrash);
        assert_eq!(classify_trash_path("Notes/doc.md"), TrashPathKind::NotTrash);
        assert_eq!(
            classify_trash_path("Folder/.Trash-1000/files/x.txt"),
            TrashPathKind::NotTrash
        );
        assert_eq!(classify_trash_path(".Trash-"), TrashPathKind::NotTrash);
        assert_eq!(classify_trash_path(".Trash-abc"), TrashPathKind::NotTrash);

        assert_eq!(classify_trash_path(".Trash-1000"), TrashPathKind::TrashRoot);
        assert_eq!(classify_trash_path(".Trash-0"), TrashPathKind::TrashRoot);
        assert_eq!(
            classify_trash_path(".Trash-1000/files"),
            TrashPathKind::TrashFilesDir
        );
        assert_eq!(
            classify_trash_path(".Trash-1000/files/report.pdf"),
            TrashPathKind::TrashFilesEntry
        );
        assert_eq!(
            classify_trash_path(".Trash-1000/files/SubDir/file.txt"),
            TrashPathKind::TrashFilesEntry
        );
        assert_eq!(
            classify_trash_path(".Trash-1000/info"),
            TrashPathKind::TrashMetadata
        );
        assert_eq!(
            classify_trash_path(".Trash-1000/info/report.pdf.trashinfo"),
            TrashPathKind::TrashMetadata
        );
        assert_eq!(
            classify_trash_path(".Trash-1000/directorysizes"),
            TrashPathKind::TrashMetadata
        );

        assert!(is_trash_path(".Trash-1000/info/a.trashinfo"));
        assert!(is_trash_files_entry(".Trash-1000/files/a.txt"));
        assert!(!is_trash_files_entry(".Trash-1000/info/a.trashinfo"));
        assert!(!is_trash_path(".obsidian/app.json"));
    }
}
