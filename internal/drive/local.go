// Package drive owns the Workspace's local storage and its SQLite index.
package drive

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/unix"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

const (
	visible      = "visible"
	hidden       = "hidden"
	externalTool = "external_tool"
	protected    = "protected"
	transient    = "transient"
)

var (
	ErrInvalidName = errors.New("drive: invalid filename")
	ErrNameTaken   = errors.New("drive: filename already exists")
	ErrUnsafePath  = errors.New("drive: unsafe storage path")
)

func classify(name string, directory bool, inherited string) string {
	lower := strings.ToLower(name)
	switch {
	case lower == ".trash", lower == ".outpost":
		return protected
	case lower == ".ds_store", lower == ".outpost-drive-status.json", strings.HasPrefix(name, "~$"),
		strings.HasPrefix(lower, ".syncthing.") && strings.HasSuffix(lower, ".tmp"),
		strings.HasPrefix(lower, ".outpost.") && strings.HasSuffix(lower, ".tmp"):
		return transient
	case inherited == externalTool, directory && (lower == ".git" || lower == ".stfolder"):
		return externalTool
	case inherited == hidden, strings.HasPrefix(name, "."):
		return hidden
	default:
		return visible
	}
}

// classifyPath classifies a Workspace-relative path from root to leaf so items
// created, moved, or restored under a hidden folder inherit the hidden class.
func classifyPath(rel string, directory bool) string {
	if rel == "" || rel == "." {
		return visible
	}
	class := visible
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		class = classify(part, i < len(parts)-1 || directory, class)
	}
	return class
}

func normalizeName(name string) (string, error) {
	name = norm.NFC.String(name)
	if name == "" || len(name) > 255 || !utf8.ValidString(name) ||
		strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") ||
		strings.ContainsAny(name, `/\:*?"<>|`) || strings.ContainsFunc(name, unicode.IsControl) {
		return "", ErrInvalidName
	}
	base, _, _ := strings.Cut(name, ".")
	base = strings.ToUpper(strings.TrimRight(base, " "))
	switch base {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return "", ErrInvalidName
	}
	if strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT") {
		for _, digit := range "123456789¹²³" {
			if base[3:] == string(digit) {
				return "", ErrInvalidName
			}
		}
	}
	switch classify(name, true, visible) {
	case protected, transient, externalTool:
		return "", ErrInvalidName
	}
	return name, nil
}

func equivalentName(name string) string {
	return cases.Fold().String(norm.NFC.String(name))
}

// suffixedName leaves room for a suffix without splitting a UTF-8 character.
func suffixedName(name, suffix string, preserveExtension bool) string {
	ext := path.Ext(name)
	if !preserveExtension || len(ext) == len(name) || len(ext)+len(suffix) >= 255 {
		ext = ""
	}
	stem := strings.TrimSuffix(name, ext)
	limit := 255 - len(suffix) - len(ext)
	if len(stem) > limit {
		for !utf8.RuneStart(stem[limit]) {
			limit--
		}
		stem = stem[:limit]
	}
	return stem + suffix + ext
}

// openDirectory pins a single child directory, rejecting symlinks even when
// their targets are inside the containing Root.
func openDirectory(parent *os.Root, name string) (*os.Root, error) {
	before, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, ErrUnsafePath
	}
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	after, err := child.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		_ = child.Close()
		return nil, ErrUnsafePath
	}
	return child, nil
}

func openRelativeDirectory(root *os.Root, rel string) (*os.Root, error) {
	if !fs.ValidPath(rel) || !filepath.IsLocal(rel) {
		return nil, ErrUnsafePath
	}
	if rel == "." {
		return root.OpenRoot(".")
	}
	parent := root
	for part := range strings.SplitSeq(rel, "/") {
		child, err := openDirectory(parent, part)
		if parent != root {
			_ = parent.Close()
		}
		if err != nil {
			return nil, err
		}
		parent = child
	}
	return parent, nil
}

// findEquivalentName preserves external spelling and detects case or Unicode
// normalization collisions on filesystems with case-sensitive lookup.
func findEquivalentName(parent *os.Root, name string) (string, error) {
	return findEquivalentNameExcept(parent, name, "")
}

func findEquivalentNameExcept(parent *os.Root, name, except string) (string, error) {
	dir, err := parent.Open(".")
	if err != nil {
		return "", err
	}
	defer dir.Close()
	key := equivalentName(name)
	var match string
	for {
		entries, err := dir.Readdirnames(128)
		for _, entry := range entries {
			if entry == except {
				continue
			}
			if entry == name {
				return entry, nil
			}
			if equivalentName(entry) == key && (match == "" || entry < match) {
				match = entry
			}
		}
		if errors.Is(err, io.EOF) {
			return match, nil
		}
		if err != nil {
			return "", err
		}
	}
}

func ensureLocalNotes(root *os.Root) (fs.FileInfo, bool, error) {
	name, err := findEquivalentName(root, notesRoot)
	if err != nil {
		return nil, false, err
	}
	if name != "" && name != notesRoot {
		return nil, false, ErrNameTaken
	}
	info, err := root.Lstat(notesRoot)
	created := false
	if errors.Is(err, fs.ErrNotExist) {
		err = root.Mkdir(notesRoot, 0o750)
		created = err == nil
		if err == nil || errors.Is(err, fs.ErrExist) {
			info, err = root.Lstat(notesRoot)
		}
	}
	if err == nil && !info.IsDir() {
		err = ErrNameTaken
	}
	return info, created, err
}

func commitNewFile(ctx context.Context, staging, parent *os.Root, name string, source io.Reader) (fs.FileInfo, error) {
	if err := requireAvailableName(parent, name); err != nil {
		return nil, err
	}
	stage := temporaryName()
	if err := stageBytes(staging, stage, cancelableCopy{ctx: ctx, input: source}); err != nil {
		return nil, err
	}
	defer staging.Remove(stage)
	info, _, err := commitStagedFile(ctx, staging, parent, stage, name, temporaryName(), nil)
	return info, err
}

// commitStagedFile publishes bytes from a private stage. On a different
// filesystem it copies the completed stage to a transient sibling first.
// matchedStaged reports whether the post-rename stat still matches the staged
// file's size and modification time so callers may safely trust a precomputed
// staged digest without re-hashing.
func commitStagedFile(ctx context.Context, staging, parent *os.Root, stage, name, sibling string, replace func() error) (fs.FileInfo, bool, error) {
	info, matched, err := publishFile(ctx, staging, parent, stage, name, replace)
	if !errors.Is(err, unix.EXDEV) {
		return info, matched, err
	}
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	completed, err := staging.Open(stage)
	if err != nil {
		return nil, false, err
	}
	defer completed.Close()
	srcInfo, statErr := completed.Stat()
	if err := stageBytes(parent, sibling, cancelableCopy{ctx: ctx, input: completed}); err != nil {
		return nil, false, err
	}
	defer parent.Remove(sibling)
	if statErr == nil {
		_ = setStagedFileMode(parent, sibling, srcInfo.Mode().Perm())
	}
	committed, sibMatched, err := publishFile(ctx, parent, parent, sibling, name, replace)
	return committed, sibMatched && statErr == nil && committed != nil && committed.Size() == srcInfo.Size(), err
}

func setStagedFileMode(root *os.Root, name string, mode os.FileMode) error {
	f, err := root.Open(name)
	if err != nil {
		return err
	}
	chmodErr := f.Chmod(mode)
	closeErr := f.Close()
	return errors.Join(chmodErr, closeErr)
}

func stageBytes(root *os.Root, stage string, source io.Reader) error {
	file, err := root.OpenFile(stage, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(file, source)
	var syncErr error
	if copyErr == nil {
		syncErr = file.Sync()
	}
	if err := errors.Join(copyErr, syncErr, file.Close()); err != nil {
		_ = root.Remove(stage)
		return err
	}
	return nil
}

// publishFile returns a FileInfo once the final name has been attached, even
// when directory sync fails. The caller must still index visible bytes.
func publishFile(ctx context.Context, staging, parent *os.Root, stage, name string, replace func() error) (fs.FileInfo, bool, error) {
	info, err := staging.Lstat(stage)
	if err != nil {
		return nil, false, err
	}
	if !info.Mode().IsRegular() {
		return nil, false, ErrUnsafePath
	}
	from, err := staging.Open(".")
	if err != nil {
		return nil, false, err
	}
	defer from.Close()
	to, err := parent.Open(".")
	if err != nil {
		return nil, false, err
	}
	defer to.Close()
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	var unlinkErr error
	if replace != nil {
		if err = replace(); err != nil {
			return nil, false, err
		}
		err = unix.Renameat(int(from.Fd()), stage, int(to.Fd()), name)
	} else {
		if err := requireAvailableName(parent, name); err != nil {
			return nil, false, err
		}
		err = renameNoReplace(int(from.Fd()), stage, int(to.Fd()), name)
		if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) || errors.Is(err, unix.EOPNOTSUPP) {
			// Unlink the stage before taking the fingerprint. Unlinking a hard
			// link changes ctime and would otherwise look like an external edit.
			err = unix.Linkat(int(from.Fd()), stage, int(to.Fd()), name, 0)
			if err == nil {
				unlinkErr = staging.Remove(stage)
			}
		}
	}
	if errors.Is(err, fs.ErrExist) {
		return nil, false, ErrNameTaken
	}
	if err != nil {
		return nil, false, err
	}
	committed, err := parent.Lstat(name)
	if err != nil {
		return nil, false, errors.Join(ErrPartialMutation, err)
	}
	if !os.SameFile(info, committed) {
		return nil, false, errors.Join(ErrPartialMutation, ErrUnsafePath)
	}
	matchedStaged := committed.Size() == info.Size() && committed.ModTime().Equal(info.ModTime())
	return committed, matchedStaged, errors.Join(unlinkErr, to.Sync())
}

func requireAvailableName(parent *os.Root, name string) error {
	existing, err := findEquivalentName(parent, name)
	if err != nil {
		return err
	}
	if existing != "" {
		return ErrNameTaken
	}
	return nil
}

func itemPath(parent, name string) string {
	if parent == "." {
		return name
	}
	return path.Join(parent, name)
}

func checkSlug(slug string) error {
	if slug == "" || strings.Trim(slug, "-") != slug ||
		strings.ContainsFunc(slug, func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-')
		}) {
		return fmt.Errorf("%w: invalid storage slug", ErrUnsafePath)
	}
	return nil
}
