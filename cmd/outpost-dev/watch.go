package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/fsnotify/fsnotify"
)

// changeKind says what a saved file affects.
type changeKind uint8

const (
	changeBackend changeKind = 1 << iota // rebuild and restart the backend
	changeWebDeps                        // reinstall web dependencies and restart Vite
)

// An editor save is often several file events. Wait for this much quiet first.
const settleDelay = 150 * time.Millisecond

// classify decides what a changed path affects. Vite watches web/src and
// packages/*/src itself, so only backend sources and web/shared package
// manifests matter here.
func classify(repo, path string) changeKind {
	rel, err := filepath.Rel(repo, path)
	if err != nil {
		return 0
	}
	rel = filepath.ToSlash(rel)
	base := filepath.Base(rel)
	if strings.HasPrefix(base, ".") || strings.HasSuffix(base, "~") || strings.HasPrefix(base, "#") {
		return 0
	}
	switch {
	case rel == "web/package-lock.json":
		return changeWebDeps
	case strings.HasPrefix(rel, "packages/"):
		parts := strings.Split(strings.TrimPrefix(rel, "packages/"), "/")
		if len(parts) == 2 && (parts[1] == "package.json" || parts[1] == "package-lock.json") {
			return changeWebDeps
		}
		return 0
	case rel == "go.mod" || rel == "go.sum":
		return changeBackend
	case strings.HasPrefix(rel, "web/") && !strings.Contains(strings.TrimPrefix(rel, "web/"), "/"):
		if strings.HasSuffix(base, ".go") && !strings.HasSuffix(base, "_test.go") {
			return changeBackend
		}
		return 0
	case strings.HasPrefix(rel, "cmd/outpost/") || strings.HasPrefix(rel, "internal/"):
		if strings.HasSuffix(base, "_test.go") || strings.Contains("/"+rel, "/testdata/") {
			return 0
		}
		return changeBackend
	}
	return 0
}

// watcher reports saved changes under a checkout, grouped once they settle.
type watcher struct {
	repo    string
	fs      *fsnotify.Watcher
	changes chan changeKind
	done    chan struct{}
	logf    func(string, ...any)
}

func newWatcher(repo string, logf func(string, ...any)) (*watcher, error) {
	fsw, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, err
	}
	w := &watcher{repo: repo, fs: fsw, changes: make(chan changeKind), done: make(chan struct{}), logf: logf}
	// cmd is watched so that cmd/outpost is picked up again after it is
	// removed and recreated, as a branch switch can do.
	for _, dir := range []string{repo, filepath.Join(repo, "cmd"), filepath.Join(repo, "web")} {
		if err := fsw.Add(dir); err != nil {
			fsw.Close()
			return nil, err
		}
	}
	for _, tree := range []string{
		filepath.Join(repo, "cmd", "outpost"),
		filepath.Join(repo, "internal"),
	} {
		if err := w.addTree(tree); err != nil {
			fsw.Close()
			return nil, err
		}
	}
	if err := w.addPackageRoots(filepath.Join(repo, "packages")); err != nil {
		fsw.Close()
		return nil, err
	}
	go w.loop()
	return w, nil
}

// Changes delivers the kinds of change seen since the last receive.
func (w *watcher) Changes() <-chan changeKind { return w.changes }

func (w *watcher) Close() {
	close(w.done)
	w.fs.Close()
}

// addPackageRoots watches packages/ and each immediate packages/<pkg> directory
// so package manifest edits are observed without adding watches on deeper
// source directories that Vite HMR watches itself.
func (w *watcher) addPackageRoots(packagesDir string) error {
	entries, err := os.ReadDir(packagesDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if err := w.fs.Add(packagesDir); err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		name := entry.Name()
		if name == "node_modules" || strings.HasPrefix(name, ".") {
			continue
		}
		if err := w.fs.Add(filepath.Join(packagesDir, name)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

func (w *watcher) addTree(root string) error {
	return filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if !entry.IsDir() {
			return nil
		}
		if name := entry.Name(); name == "testdata" || name == "node_modules" || (strings.HasPrefix(name, ".") && path != root) {
			return filepath.SkipDir
		}
		return w.fs.Add(path)
	})
}

func (w *watcher) loop() {
	var pending changeKind
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	defer timer.Stop()
	// Offer pending changes only once they have settled. A nil channel never sends.
	var ready chan changeKind
	for {
		select {
		case <-w.done:
			return
		case event, ok := <-w.fs.Events:
			if !ok {
				return
			}
			// Spotlight, backups and virus scanners change file attributes
			// without changing files.
			if event.Op == fsnotify.Chmod {
				continue
			}
			kind := classify(w.repo, event.Name)
			if event.Has(fsnotify.Create) {
				if info, err := os.Stat(event.Name); err == nil && info.IsDir() {
					if dirKind := w.watchKindForDir(event.Name); dirKind != 0 {
						var watchErr error
						if dirKind == changeWebDeps {
							if filepath.Clean(event.Name) == filepath.Join(w.repo, "packages") {
								watchErr = w.addPackageRoots(event.Name)
							} else {
								watchErr = w.fs.Add(event.Name)
							}
						} else {
							watchErr = w.addTree(event.Name)
						}
						if watchErr != nil {
							w.logf("watch %s: %v", event.Name, watchErr)
						}
						// Files written before the watch was added send no event,
						// so a new folder counts as a change itself.
						kind = dirKind
					}
				}
			}
			if kind == 0 {
				continue
			}
			pending |= kind
			ready = nil
			timer.Reset(settleDelay)
		case <-timer.C:
			ready = w.changes
		case ready <- pending:
			pending, ready = 0, nil
		case err, ok := <-w.fs.Errors:
			if !ok {
				return
			}
			w.logf("file watcher: %v", err)
		}
	}
}

// watchKindForDir reports the change kind for a newly created directory inside
// a watched tree, or 0 if the directory should not be watched.
func (w *watcher) watchKindForDir(path string) changeKind {
	rel, err := filepath.Rel(w.repo, path)
	if err != nil {
		return 0
	}
	rel = filepath.ToSlash(rel)
	if strings.HasPrefix(rel+"/", "cmd/outpost/") || strings.HasPrefix(rel+"/", "internal/") {
		return changeBackend
	}
	if rel == "packages" {
		return changeWebDeps
	}
	if rest, ok := strings.CutPrefix(rel, "packages/"); ok {
		// Only package root folders (packages/<pkg>) hold manifests that require
		// restarting Vite; deeper source folders are watched by Vite HMR.
		if rest != "" && !strings.Contains(rest, "/") && rest != "node_modules" && !strings.HasPrefix(rest, ".") {
			return changeWebDeps
		}
	}
	return 0
}
