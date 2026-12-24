//! Built-in safe ignore matcher for Outpost Drive (ADR-0039).
//!
//! Filters OS/app junk, temp, lock, and swap files (`.DS_Store`, `desktop.ini`,
//! `Thumbs.db`, `.directory`, `.stfolder`, `.outpost-drive-status.json`,
//! `.strata-copy-*`, `.goutputstream-*`, `*.part`, `*.crdownload`, `.~lock.*#`,
//! `*.swp`, `*.swo`, `*~`, `#*#`) and `.git/` at any depth while syncing all
//! other hidden files and folders (including `.obsidian/` and dotfiles inside
//! `.obsidian/`).

/// Stateless built-in safe ignore matcher shared across Outpost Drive sync,
/// offline hydration, FUSE3, and offline write queueing.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct IgnoreMatcher;

impl IgnoreMatcher {
    /// Creates a new default built-in ignore matcher.
    pub const fn new() -> Self {
        Self
    }

    /// Returns `true` if a single filename or directory component should be ignored.
    pub fn is_ignored_name(&self, name: &str) -> bool {
        is_ignored_name(name)
    }

    /// Returns `true` if a relative or absolute Drive path should be ignored.
    pub fn is_ignored_path(&self, path: &str) -> bool {
        is_ignored_path(path)
    }
}

/// Returns `true` if a single filename or directory component matches the built-in
/// Outpost Drive ignore list.
pub fn is_ignored_name(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    if name == ".git"
        || name == ".stfolder"
        || name == ".outpost-drive-status.json"
        || name == ".DS_Store"
        || name == ".directory"
    {
        return true;
    }
    if name.eq_ignore_ascii_case("desktop.ini") || name.eq_ignore_ascii_case("thumbs.db") {
        return true;
    }
    if (name.starts_with(".strata-copy-") && name.len() > ".strata-copy-".len())
        || (name.starts_with(".goutputstream-") && name.len() > ".goutputstream-".len())
    {
        return true;
    }
    if (name.ends_with(".part") && name.len() > ".part".len())
        || (name.ends_with(".crdownload") && name.len() > ".crdownload".len())
    {
        return true;
    }
    if name.starts_with(".~lock.") && name.ends_with('#') && name.len() >= ".~lock.#".len() {
        return true;
    }
    if name.ends_with(".swp") || name.ends_with(".swo") || name.ends_with('~') {
        return true;
    }
    if name.len() >= 2 && name.starts_with('#') && name.ends_with('#') {
        return true;
    }
    false
}

/// Returns `true` if any component of `path` matches the built-in Outpost Drive
/// ignore list (including `.git/` at any depth and OS/app junk, lock, swap, or
/// backup files/directories).
pub fn is_ignored_path(path: &str) -> bool {
    for segment in path.split(['/', '\\']) {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if is_ignored_name(segment) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_os_junk_lock_swap_and_backup_files() {
        let ignored = [
            ".DS_Store",
            "Photos/.DS_Store",
            "Notes/.obsidian/.DS_Store",
            "desktop.ini",
            "Desktop.ini",
            "DESKTOP.INI",
            "Folder/desktop.ini",
            "Thumbs.db",
            "thumbs.db",
            "THUMBS.DB",
            "Photos/Thumbs.db",
            ".directory",
            "Projects/.directory",
            ".stfolder",
            ".stfolder/marker",
            "SyncRoot/.stfolder",
            "SyncRoot/.stfolder/sub/file.txt",
            ".outpost-drive-status.json",
            "Notes/.outpost-drive-status.json",
            "Notes/Sub/.outpost-drive-status.json",
            ".strata-copy-fc569f02-594b-479b-9a76-b8c65c9c77ab",
            "Important/.strata-copy-dec842fb-b9a5-4ff1-93b6-7ddafe53cd3a",
            ".goutputstream-A1B2C3",
            "Docs/.goutputstream-9Z8Y7X",
            "report.pdf.part",
            "Downloads/archive.tar.gz.part",
            "video.mp4.crdownload",
            "Downloads/installer.iso.crdownload",
            ".~lock.Budget.ods#",
            "Finance/.~lock.Budget.ods#",
            ".~lock.#",
            "notes.md.swp",
            ".notes.md.swp",
            "Notes/notes.md.swo",
            "draft.txt~",
            "Notes/.obsidian/app.json~",
            "#notes.md#",
            "Notes/#autosave.md#",
            "##",
            "temp~/child.txt",
        ];

        for path in ignored {
            assert!(
                is_ignored_path(path),
                "expected built-in ignore list to ignore {path:?}"
            );
        }
    }

    #[test]
    fn ignores_git_directory_at_any_depth_but_syncs_git_dotfiles() {
        let ignored = [
            ".git",
            ".git/",
            ".git/HEAD",
            ".git/objects/pack/pack-123.idx",
            "Projects/app/.git",
            "Projects/app/.git/config",
            "a/b/c/.git/refs/heads/main",
            r"Projects\app\.git\HEAD",
            "./Projects/.git/index",
            "/Projects/.git/HEAD",
        ];
        for path in ignored {
            assert!(
                is_ignored_path(path),
                "expected .git path {path:?} to be ignored"
            );
        }

        let synced = [
            ".gitignore",
            "Projects/app/.gitignore",
            "Projects/app/.gitattributes",
            "Projects/app/.gitmodules",
            "Projects/app/.gitkeep",
            "Projects/my.git/readme.md",
            "Projects/.git_backup/notes.md",
        ];
        for path in synced {
            assert!(
                !is_ignored_path(path),
                "expected git-related regular file {path:?} NOT to be ignored"
            );
        }
    }

    #[test]
    fn syncs_hidden_files_and_folders_including_obsidian() {
        let synced = [
            "",
            ".obsidian",
            ".obsidian/app.json",
            "Notes/.obsidian/workspace.json",
            "Notes/.obsidian/.hidden-plugin-state",
            "Notes/.obsidian/plugins/my-plugin/data.json",
            ".env",
            ".env.local",
            ".editorconfig",
            ".github/workflows/ci.yml",
            "Docs/#not-closed-autosave.md",
            "Docs/#",
            "Docs/.~lock.not-closed.odt",
            "Docs/notes.md.swp.bak",
            "Docs/report.part.txt",
            "Docs/.part",
            "Docs/.crdownload",
            "Docs/.goutputstream-",
            "Docs/regular.md",
        ];
        for path in synced {
            assert!(
                !is_ignored_path(path),
                "expected {path:?} to sync (NOT ignored)"
            );
        }
    }

    #[test]
    fn matcher_struct_matches_single_names_and_paths() {
        let matcher = IgnoreMatcher::new();
        assert!(matcher.is_ignored_name(".git"));
        assert!(matcher.is_ignored_name(".stfolder"));
        assert!(matcher.is_ignored_name(".outpost-drive-status.json"));
        assert!(matcher.is_ignored_name(".DS_Store"));
        assert!(matcher.is_ignored_name(".~lock.file.docx#"));
        assert!(!matcher.is_ignored_name(".obsidian"));
        assert!(!matcher.is_ignored_name(".gitignore"));
        assert!(matcher.is_ignored_path("Vault/.git/HEAD"));
        assert!(matcher.is_ignored_path("Vault/.stfolder/syncthing"));
        assert!(matcher.is_ignored_path("Vault/.outpost-drive-status.json"));
        assert!(!matcher.is_ignored_path("Vault/.obsidian/app.json"));
    }
}
