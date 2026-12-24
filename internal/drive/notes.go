package drive

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	MaxNoteBytes          = 10 << 20
	maxAutoNumberAttempts = 10000
	notePreviewBytes      = 2048
	maxS3FallbackPreviews = 16
	s3PreviewConcurrency  = 4
)

var (
	ErrNoteTooLarge    = errors.New("drive: Markdown file exceeds editable size limit")
	ErrNotMarkdown     = errors.New("drive: item is not a Markdown file")
	ErrInvalidUTF8     = errors.New("drive: Markdown file is not valid UTF-8")
	ErrNoNoteFolder    = errors.New("drive: no registered Note Folder")
	ErrUnknownNoteView = errors.New("drive: unknown note listing view")
	ErrInvalidNoteView = errors.New("drive: recent view cannot be combined with folder, pinned, tag, or non-modified sort filters")
)

type NoteFolder struct {
	ID   string `json:"id" doc:"Stable type-prefixed Drive folder ID."`
	Name string `json:"name"`
	Path string `json:"path" doc:"Workspace-relative folder path."`
}

type NoteFolderList struct {
	Items         []NoteFolder      `json:"items"`
	Unavailable   string            `json:"unavailable,omitempty"`
	FormerFolders []string          `json:"former_folders,omitempty"`
	NoteCounts    []NoteFolderCount `json:"note_counts" doc:"Notes directly inside each folder of the Notes tree. Folders with no notes are left out."`
	PinnedCount   int64             `json:"pinned_count" doc:"Pinned Markdown notes across the Workspace Notes tree."`
}

type NoteFolderCount struct {
	FolderID string `json:"folder_id" doc:"Drive folder ID."`
	Count    int64  `json:"count" doc:"Markdown notes directly inside the folder."`
}

type NoteSummary struct {
	ID           string    `json:"id" doc:"Shared Drive/Notes item ID."`
	ParentID     string    `json:"parent_id,omitempty" doc:"Immediate parent folder ID."`
	NoteFolderID string    `json:"note_folder_id,omitempty" doc:"Owning registered Note Folder ID, if inside one."`
	Name         string    `json:"name" doc:"Filename including the .md extension."`
	Title        string    `json:"title" doc:"Display title without the .md extension."`
	Path         string    `json:"path" doc:"Workspace-relative item path."`
	RelPath      string    `json:"rel_path,omitempty" doc:"Path relative to the owning Note Folder."`
	SizeBytes    int64     `json:"size_bytes"`
	ModifiedAt   time.Time `json:"modified_at"`
}

type ListedNote struct {
	NoteSummary
	Pinned          bool   `json:"pinned" doc:"True when the note is pinned in Notes."`
	PreviewMarkdown string `json:"preview_markdown,omitempty" doc:"Bounded Markdown prefix for a navigation card, when requested and available."`
}

type NoteList struct {
	pagination.Page[ListedNote]
	LatestSeq int64 `json:"-"`
}

type NoteDocument struct {
	NoteSummary
	ETag         string `json:"etag" doc:"Current strong ETag from live storage."`
	InNoteFolder bool   `json:"in_note_folder" doc:"True when the Markdown file belongs to a registered Note Folder."`
	Content      string `json:"content" doc:"Exact UTF-8 Markdown document bytes."`
}

type NoteSaveResult struct {
	NoteSummary
	ETag         string `json:"etag" doc:"Updated strong ETag from live storage."`
	InNoteFolder bool   `json:"in_note_folder" doc:"True when the Markdown file belongs to a registered Note Folder."`
}

type NoteRenameResult struct {
	NoteSaveResult
	LinkUpdates *LinkUpdateSummary `json:"link_updates,omitempty"`
	Content     *string            `json:"content,omitempty" doc:"Updated Markdown bytes when the renamed Note linked to itself."`
}

type NoteCreateOptions struct {
	AutoNumber          bool
	DriveDestination    bool
	Template            NoteTemplate
	Before              func(context.Context, *sqlcgen.Queries) (*NoteDocument, error)
	Remember            func(context.Context, *sqlcgen.Queries, NoteDocument) error
	wikilinkDestination func(context.Context, *sqlcgen.Queries) (string, string, error)
}

// IsMarkdownName reports whether a filename represents a Markdown note.
func IsMarkdownName(name string) bool {
	return len(name) > 3 && strings.EqualFold(path.Ext(name), ".md")
}

func noteTitle(name string) string {
	if IsMarkdownName(name) {
		return name[:len(name)-3]
	}
	return name
}

func owningNoteFolder(relPath string, folders []sqlcgen.DriveItem) (sqlcgen.DriveItem, bool) {
	for _, folder := range folders {
		if strings.HasPrefix(relPath, folder.RelPath+"/") {
			return folder, true
		}
	}
	return sqlcgen.DriveItem{}, false
}

func isWithinNoteFolder(folderPath string, folders []sqlcgen.DriveItem) (sqlcgen.DriveItem, bool) {
	for _, folder := range folders {
		if folderPath == folder.RelPath || strings.HasPrefix(folderPath, folder.RelPath+"/") {
			return folder, true
		}
	}
	return sqlcgen.DriveItem{}, false
}

func noteSummaryView(row sqlcgen.DriveItem, folders []sqlcgen.DriveItem) (NoteSummary, bool) {
	summary := NoteSummary{
		ID:         row.ID,
		ParentID:   row.ParentID,
		Name:       row.Name,
		Title:      noteTitle(row.Name),
		Path:       row.RelPath,
		SizeBytes:  row.SizeBytes,
		ModifiedAt: time.Unix(0, row.ModifiedNs).UTC(),
	}
	owner, inFolder := owningNoteFolder(row.RelPath, folders)
	if inFolder {
		summary.NoteFolderID = owner.ID
		summary.RelPath = strings.TrimPrefix(row.RelPath, owner.RelPath+"/")
	}
	return summary, inFolder
}

func noteSummaryFromItem(item Item, folders []sqlcgen.DriveItem) (NoteSummary, bool) {
	var modified time.Time
	if item.ModifiedAt != nil {
		modified = *item.ModifiedAt
	}
	summary := NoteSummary{
		ID:         item.ID,
		ParentID:   item.ParentID,
		Name:       item.Name,
		Title:      noteTitle(item.Name),
		Path:       item.Path,
		SizeBytes:  item.SizeBytes,
		ModifiedAt: modified,
	}
	owner, inFolder := owningNoteFolder(item.Path, folders)
	if inFolder {
		summary.NoteFolderID = owner.ID
		summary.RelPath = strings.TrimPrefix(item.Path, owner.RelPath+"/")
	}
	return summary, inFolder
}

func numberedNoteName(name string, n int) string {
	return suffixedName(name, " "+strconv.Itoa(n), true)
}

func (s *Service) ListNoteFolders(ctx context.Context, workspaceID string) (NoteFolderList, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteFolderList{}, err
	}
	var out NoteFolderList
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		out.FormerFolders, err = q.ListFormerNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		if message, ok := s.notesUnavailable.Load(workspaceID); ok && len(rows) == 0 {
			out.Unavailable = message.(string)
		}
		out.Items = make([]NoteFolder, 0, len(rows))
		for _, row := range rows {
			out.Items = append(out.Items, NoteFolder{
				ID:   row.ID,
				Name: row.Name,
				Path: row.RelPath,
			})
		}
		counts, err := q.CountNotesByParent(ctx, workspaceID)
		if err != nil {
			return err
		}
		out.NoteCounts = make([]NoteFolderCount, 0, len(counts))
		for _, count := range counts {
			out.NoteCounts = append(out.NoteCounts, NoteFolderCount{FolderID: count.ParentID, Count: count.NoteCount})
		}
		out.PinnedCount, err = q.CountPinnedNotes(ctx, workspaceID)
		if err != nil {
			return err
		}
		return nil
	})
	return out, err
}

type NoteListOptions struct {
	View     string
	ParentID string
	Tags     []string
	Pinned   bool
	Direct   bool
	Preview  bool
	Sort     string
	Cursor   string
	Limit    int
}

func (s *Service) ListNotes(ctx context.Context, workspaceID string, opts NoteListOptions) (NoteList, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteList{}, err
	}
	limit, err := pagination.NormalizeLimit(opts.Limit)
	if err != nil {
		return NoteList{}, err
	}
	if opts.View != "" && opts.View != "all" && opts.View != "recent" {
		return NoteList{}, ErrUnknownNoteView
	}
	recentView := opts.View == "recent"
	if recentView {
		if opts.ParentID != "" || opts.Direct || opts.Pinned || len(opts.Tags) > 0 || (opts.Sort != "" && opts.Sort != "modified") {
			return NoteList{}, ErrInvalidNoteView
		}
		opts.Sort = "modified"
	} else if opts.Sort == "" {
		opts.Sort = "modified"
	}
	tags, err := noteTagFilters(opts.Tags)
	if err != nil {
		return NoteList{}, err
	}
	tagPathsJSON := "[]"
	var hasTagFilter int64
	if len(tags) > 0 {
		raw, marshalErr := json.Marshal(tags)
		if marshalErr != nil {
			return NoteList{}, marshalErr
		}
		tagPathsJSON = string(raw)
		hasTagFilter = 1
	}
	pinFirst := int64(1)
	if recentView {
		pinFirst = 0
	}
	params := sqlcgen.ListNotesInRegisteredFoldersParams{
		HasTagFilter: hasTagFilter,
		TagPathsJson: tagPathsJSON,
		WorkspaceID:  workspaceID,
		ParentID:     opts.ParentID,
		PinFirst:     pinFirst,
		SortBy:       opts.Sort,
		PageSize:     int64(limit + 1),
	}
	if opts.Direct {
		params.Direct = 1
	}
	if opts.Pinned {
		params.PinnedOnly = 1
	}
	scope := workspaceID + ":" + opts.ParentID + ":" + opts.Sort + ":" + strconv.FormatBool(opts.Direct) + ":"
	if recentView {
		scope += "view=recent:"
	}
	if opts.Pinned {
		scope += "pinned:"
	}
	if len(tags) > 0 {
		scope += "tags=" + strings.Join(tags, ",") + ":"
	}
	if opts.Cursor != "" {
		cursor, err := pagination.DecodeCursor(opts.Cursor)
		if err != nil {
			return NoteList{}, err
		}
		key, ok := strings.CutPrefix(cursor.Timestamp, scope)
		if !ok {
			return NoteList{}, pagination.ErrInvalidCursor
		}
		parts := strings.SplitN(key, "\x00", 3)
		if len(parts) != 3 {
			return NoteList{}, pagination.ErrInvalidCursor
		}
		pinned, pinErr := strconv.ParseInt(parts[0], 10, 64)
		modified, modErr := strconv.ParseInt(parts[1], 10, 64)
		_, idErr := id.Parse(id.PrefixItem, cursor.ID)
		if pinErr != nil || pinned < 0 || pinned > 1 || (recentView && pinned != 0) || modErr != nil || idErr != nil {
			return NoteList{}, pagination.ErrInvalidCursor
		}
		params.HasCursor = 1
		params.AfterPinned = pinned
		params.AfterModified = modified
		params.AfterName = parts[2]
		params.AfterID = cursor.ID
		if opts.Sort == "created" {
			params.AfterCreated = cursor.ID
		}
	}

	var list NoteList
	var previewRoot *os.Root
	var previewS3 *s3WorkspaceTarget
	var previewRows []sqlcgen.ListNotesInRegisteredFoldersRow
	var missingPreview []int
	unlock := func() {}
	if opts.Preview {
		unlock = s.lockWorkspace(workspaceID)
	}
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		folders, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		if list.LatestSeq, err = wsync.LatestSeqTx(ctx, q, workspaceID); err != nil {
			return err
		}
		if opts.ParentID != "" {
			folder, err := findVisibleItem(ctx, q, workspaceID, opts.ParentID)
			if err != nil {
				return err
			}
			if folder.Kind != "folder" {
				return ErrNotFound
			}
			if _, ok := isWithinNoteFolder(folder.RelPath, folders); !ok {
				return ErrNotFound
			}
			params.FilterPrefixStart = folder.RelPath + "/"
			params.FilterPrefixEnd = folder.RelPath + "0"
		}
		rows, err := q.ListNotesInRegisteredFolders(ctx, params)
		if err != nil {
			return err
		}
		page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.ListNotesInRegisteredFoldersRow) pagination.Cursor {
			return pagination.Cursor{
				Timestamp: scope + strconv.FormatInt(row.SortPinned, 10) + "\x00" + strconv.FormatInt(row.SortModified, 10) + "\x00" + row.SortName,
				ID:        row.DriveItem.ID,
			}
		})
		if err != nil {
			return err
		}
		items := make([]ListedNote, 0, len(page.Items))
		for _, row := range page.Items {
			summary, _ := noteSummaryView(row.DriveItem, folders)
			items = append(items, ListedNote{NoteSummary: summary, Pinned: row.Pinned == 1})
		}
		list.Page = pagination.Page[ListedNote]{
			Items:      items,
			NextCursor: page.NextCursor,
			HasMore:    page.HasMore,
		}
		if opts.Preview && len(items) > 0 {
			var cached map[string]string
			if s.notePreviewEnabled {
				cached, err = s.loadCachedNotePreviews(ctx, q, workspaceID, items)
				if err != nil {
					return err
				}
			}
			for i, item := range items {
				if preview, ok := cached[item.ID]; ok {
					list.Items[i].PreviewMarkdown = preview
				} else {
					missingPreview = append(missingPreview, i)
				}
			}
			if len(missingPreview) > 0 {
				// Pair the indexed items with the same storage binding. A preview
				// is best-effort and a missing file does not fail navigation.
				previewRoot, _ = s.openWorkspaceStorage(ctx, q, workspaceID)
				if previewRoot == nil {
					if slug, slugErr := q.GetDriveStorageSlug(ctx, workspaceID); slugErr == nil {
						if target, ok := s.resolveS3Target(workspaceID, slug); ok {
							previewS3 = &target
						}
					}
				}
				previewRows = page.Items
			}
		}
		return nil
	})
	unlock()
	if previewRoot != nil {
		defer previewRoot.Close()
		for _, i := range missingPreview {
			if ctx.Err() != nil {
				break
			}
			list.Items[i].PreviewMarkdown = readNotePreview(previewRoot, previewRows[i].DriveItem)
		}
	} else if previewS3 != nil && len(missingPreview) > 0 {
		s.fillS3NotePreviews(ctx, *previewS3, previewRows, missingPreview, list.Items)
	}
	return list, err
}

func (s *Service) loadCachedNotePreviews(ctx context.Context, q *sqlcgen.Queries, workspaceID string, items []ListedNote) (map[string]string, error) {
	ids := make([]string, len(items))
	for i, item := range items {
		ids[i] = item.ID
	}
	rawIDs, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := q.DB().QueryContext(ctx, `
		SELECT m.item_id, m.preview_markdown
		FROM json_each(?) AS req
		JOIN note_metadata AS m ON m.workspace_id = ? AND m.item_id = req.value
		JOIN eligible_notes AS e ON e.workspace_id = m.workspace_id AND e.item_id = m.item_id
		 AND e.content_version = m.content_version
		WHERE m.preview_markdown IS NOT NULL`,
		string(rawIDs), workspaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	previews := make(map[string]string, len(items))
	for rows.Next() {
		var itemID, preview string
		if err := rows.Scan(&itemID, &preview); err != nil {
			return nil, err
		}
		previews[itemID] = preview
	}
	return previews, rows.Err()
}

func (s *Service) fillS3NotePreviews(ctx context.Context, target s3WorkspaceTarget, rows []sqlcgen.ListNotesInRegisteredFoldersRow, missing []int, items []ListedNote) {
	var todo []int
	for _, i := range missing {
		row := rows[i].DriveItem
		if row.SizeBytes <= 0 || s3RowETag(row) == "" {
			continue
		}
		todo = append(todo, i)
		if len(todo) >= maxS3FallbackPreviews {
			break
		}
	}
	if len(todo) == 0 {
		return
	}
	client := s.newS3Client(target.cfg)
	results := make([]string, len(todo))
	sem := make(chan struct{}, min(s3PreviewConcurrency, len(todo)))
	var wg sync.WaitGroup
	for pos, idx := range todo {
		if ctx.Err() != nil {
			break
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(pos, idx int) {
			defer func() {
				<-sem
				wg.Done()
			}()
			if ctx.Err() != nil {
				return
			}
			results[pos] = readS3NotePreview(ctx, client, target, rows[idx].DriveItem)
		}(pos, idx)
	}
	wg.Wait()
	for pos, idx := range todo {
		items[idx].PreviewMarkdown = results[pos]
	}
}

func readS3NotePreview(ctx context.Context, client *s3Client, target s3WorkspaceTarget, row sqlcgen.DriveItem) string {
	if row.SizeBytes <= 0 {
		return ""
	}
	etag := s3RowETag(row)
	if etag == "" {
		return ""
	}
	end := min(row.SizeBytes, int64(notePreviewBytes)) - 1
	resp, err := client.GetObject(ctx, target.objectKey(row.RelPath), s3GetOptions{
		IfMatch: etag,
		Range:   fmt.Sprintf("bytes=0-%d", end),
	})
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, notePreviewBytes))
	if err != nil {
		return ""
	}
	return validUTF8Prefix(raw)
}

func readNotePreview(root *os.Root, row sqlcgen.DriveItem) string {
	file, _, err := openIndexedFile(root, row)
	if err != nil {
		return ""
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, notePreviewBytes))
	if err != nil {
		return ""
	}
	// A byte limit may split a final UTF-8 character.
	return validUTF8Prefix(raw)
}

func (s *Service) GetNote(ctx context.Context, workspaceID, itemID string) (NoteDocument, error) {
	unlock := s.lockWorkspace(workspaceID)
	row, backend, err := s.resolveBrowsableReadBackend(ctx, workspaceID, itemID, false)
	if err != nil {
		unlock()
		return NoteDocument{}, err
	}
	if row.Kind != "file" {
		unlock()
		_ = backend.Close()
		return NoteDocument{}, ErrNotFound
	}
	if !IsMarkdownName(row.Name) {
		unlock()
		_ = backend.Close()
		return NoteDocument{}, ErrNotMarkdown
	}
	folders, err := s.store.Queries().ListRegisteredNoteFolders(ctx, workspaceID)
	unlock()
	defer backend.Close()
	if err != nil {
		return NoteDocument{}, err
	}

	var onOpen func(*Content, error)
	if backend.Kind() == StorageBackendS3 {
		onOpen = func(content *Content, openErr error) {
			s.reconcileS3ReadContent(ctx, workspaceID, row, content, openErr)
		}
	}
	return readNoteFromBackendWithHook(ctx, backend, row, folders, onOpen)
}

func (s *Service) CreateNote(ctx context.Context, workspaceID, parentID, rawName string, content []byte, options NoteCreateOptions) (NoteDocument, error) {
	if len(content) > MaxNoteBytes {
		return NoteDocument{}, ErrNoteTooLarge
	}
	if !utf8.Valid(content) {
		return NoteDocument{}, ErrInvalidUTF8
	}
	var name string
	if options.wikilinkDestination == nil {
		if rawName == "" {
			rawName = "Untitled.md"
			options.AutoNumber = true
		}
		var err error
		name, err = normalizeName(rawName)
		if err != nil || !IsMarkdownName(name) {
			return NoteDocument{}, ErrInvalidName
		}
	}
	if err := s.CheckWritable(ctx, workspaceID); err != nil {
		return NoteDocument{}, err
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteDocument{}, err
	}

	stage := s.uploadStagePrefix() + uuid.NewString() + ".tmp"
	var staging *os.Root
	var stagedSHA256 string
	stageContent := func() error {
		if staging == nil {
			var err error
			staging, err = s.openUploadStaging()
			if err != nil {
				return err
			}
		}
		var err error
		stagedSHA256, err = stageBytesWithSHA256(staging, stage, bytes.NewReader(content))
		return err
	}
	defer func() {
		if staging != nil {
			_ = staging.Remove(stage)
			_ = staging.Close()
		}
	}()
	if options.Template.ID == "" {
		if err := stageContent(); err != nil {
			return NoteDocument{}, err
		}
	}

	var replay *NoteDocument
	var etag string
	var folders []sqlcgen.DriveItem
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if options.Before != nil {
			replayed, err := options.Before(ctx, m.queries)
			replay = replayed
			if err != nil || replay != nil {
				return err
			}
		}
		if options.wikilinkDestination != nil {
			var err error
			parentID, name, err = options.wikilinkDestination(ctx, m.queries)
			if err != nil {
				return err
			}
		}
		destination, registered, err := noteDestination(ctx, m.queries, workspaceID, parentID, options)
		if err != nil {
			return err
		}
		folders = registered
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, parentID, destination, false); err != nil {
				return err
			}
		}

		var template string
		if options.Template.ID != "" {
			template, err = m.readNoteTemplate(ctx, options.Template)
			if err != nil {
				return err
			}
		}

		for n := 1; n <= maxAutoNumberAttempts; n++ {
			candidate := name
			if n > 1 {
				candidate = numberedNoteName(name, n)
			}
			if options.Template.ID != "" {
				rendered, err := expandNoteTemplate(template, noteTitle(candidate), options.Template.At)
				if err != nil {
					return err
				}
				content = []byte(rendered)
			}
			if staging == nil || options.Template.ID != "" {
				if err := stageContent(); err != nil {
					return err
				}
			}
			etag, err = m.commitStagedAt(ctx, staging, stage, stage, destination, candidate, FileCommitOptions{
				contentSHA256: stagedSHA256,
			})
			if etag != "" {
				if options.Remember != nil {
					m.finalize = func(ctx context.Context, q *sqlcgen.Queries, committed []Item) error {
						summary, inFolder := noteSummaryFromItem(firstItem(committed), folders)
						return options.Remember(ctx, q, NoteDocument{
							NoteSummary:  summary,
							ETag:         etag,
							InNoteFolder: inFolder,
							Content:      string(content),
						})
					}
				}
				return err
			}
			if errors.Is(err, ErrPartialMutation) {
				m.needsScan = true
			}
			if !errors.Is(err, ErrNameTaken) || !options.AutoNumber {
				return err
			}
			if options.Template.ID != "" {
				if err := staging.Remove(stage); err != nil {
					return err
				}
			}
		}
		return ErrNameTaken
	})
	if replay != nil {
		return *replay, err
	}
	if err != nil {
		return NoteDocument{}, err
	}
	summary, inFolder := noteSummaryFromItem(firstItem(items), folders)
	return NoteDocument{
		NoteSummary:  summary,
		ETag:         etag,
		InNoteFolder: inFolder,
		Content:      string(content),
	}, nil
}

func (s *Service) SaveNoteContent(ctx context.Context, workspaceID, itemID, ifMatch string, content []byte, authorize func(context.Context, *sqlcgen.Queries) error) (NoteSaveResult, error) {
	if len(content) > MaxNoteBytes {
		return NoteSaveResult{}, ErrNoteTooLarge
	}
	if !utf8.Valid(content) {
		return NoteSaveResult{}, ErrInvalidUTF8
	}
	if err := s.CheckWritable(ctx, workspaceID); err != nil {
		return NoteSaveResult{}, err
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteSaveResult{}, err
	}

	staging, err := s.openUploadStaging()
	if err != nil {
		return NoteSaveResult{}, err
	}
	defer staging.Close()
	stage := s.uploadStagePrefix() + uuid.NewString() + ".tmp"
	contentSHA256, err := stageBytesWithSHA256(staging, stage, bytes.NewReader(content))
	if err != nil {
		return NoteSaveResult{}, err
	}
	defer staging.Remove(stage)

	var etag string
	var folders []sqlcgen.DriveItem
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if authorize != nil {
			if err := authorize(ctx, m.queries); err != nil {
				return err
			}
		}
		row, err := findVisibleItem(ctx, m.queries, workspaceID, itemID)
		if err != nil {
			return err
		}
		if row.Kind != "file" {
			return ErrNotFound
		}
		if !IsMarkdownName(row.Name) {
			return ErrNotMarkdown
		}
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, row.ID, row.RelPath, false); err != nil {
				return err
			}
		}
		folders, err = m.queries.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		parentPath := path.Dir(row.RelPath)
		etag, err = m.commitStagedAt(ctx, staging, stage, stage, parentPath, row.Name, FileCommitOptions{
			IfMatch:       ifMatch,
			exactName:     true,
			preserveMode:  true,
			skipThumbnail: true,
			contentSHA256: contentSHA256,
		})
		return err
	})
	if err != nil {
		return NoteSaveResult{}, err
	}
	summary, inFolder := noteSummaryFromItem(firstItem(items), folders)
	return NoteSaveResult{
		NoteSummary:  summary,
		ETag:         etag,
		InNoteFolder: inFolder,
	}, nil
}

func (m *storageMutation) commitLocalLinkSource(ctx context.Context, row sqlcgen.DriveItem, ifMatch string, rewrite localLinkRewrite) (string, error) {
	parent, err := m.openFolder(path.Dir(row.RelPath))
	if err != nil {
		return "", err
	}
	defer parent.Close()

	var observed fs.FileInfo
	validateLive := func() error {
		// Local storage checks the live fingerprint immediately before atomic
		// exchange. Outpost writes serialize under the Workspace mutation lock;
		// external tools write to the filesystem directly (see ADR-0013).
		info, err := liveItem(parent, row)
		if err != nil {
			return err
		}
		currentETag := uploadETag(m.workspaceID, row.RelPath, info)
		if currentETag != ifMatch {
			return &UploadConflict{
				Stale:      true,
				Name:       row.Name,
				ETag:       currentETag,
				ModifiedAt: info.ModTime().UTC(),
			}
		}
		observed = info
		return nil
	}
	if err := validateLive(); err != nil {
		return "", err
	}
	info, err := commitLocalLinkRewrite(ctx, parent, row.Name, observed, rewrite, validateLive)
	if info != nil {
		m.applied = append(m.applied, appliedMutation{entries: []foundItem{{
			relPath: row.RelPath, info: info, class: classify(row.Name, false, visible), preserveIdentity: true,
			localID: localIdentityIn(parent, row.Name, info), contentSHA256: sha256Hex([]byte(rewrite.after)),
		}}})
		return uploadETag(m.workspaceID, row.RelPath, info), err
	}
	if errors.Is(err, ErrPartialMutation) {
		m.needsScan = true
	}
	return "", err
}

func (s *Service) RenameNote(ctx context.Context, workspaceID, itemID, rawName, ifMatch string, authorize func(context.Context, *sqlcgen.Queries) error) (NoteRenameResult, error) {
	name, err := normalizeName(rawName)
	if err != nil || !IsMarkdownName(name) {
		return NoteRenameResult{}, ErrInvalidName
	}
	updateLinks, err := s.shouldAutoUpdateNoteLinks(ctx, workspaceID)
	if err != nil {
		return NoteRenameResult{}, err
	}
	var unchanged *NoteSaveResult
	var links moveLinkReport
	var etag string
	var folders []sqlcgen.DriveItem
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if authorize != nil {
			if err := authorize(ctx, m.queries); err != nil {
				return err
			}
		}
		row, err := findVisibleItem(ctx, m.queries, workspaceID, itemID)
		if err != nil {
			return err
		}
		if row.Kind != "file" {
			return ErrNotFound
		}
		if !IsMarkdownName(row.Name) {
			return ErrNotMarkdown
		}
		folders, err = m.queries.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		parentPath := path.Dir(row.RelPath)
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, row.ID, row.RelPath, false); err != nil {
				return err
			}
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, "", itemPath(parentPath, name), false); err != nil {
				return err
			}
		}
		if updateLinks && row.Name != name {
			m.linkReport, m.linkResultItemID = &links, itemID
			if err := s.collectLinkUpdates(ctx, m, row, itemPath(parentPath, name)); err != nil {
				return err
			}
		}
		entry, err := m.backend.Stat(ctx, row.RelPath, storageStatOptions{Kind: "file", RequireETag: true})
		if err != nil {
			return err
		}
		if ifMatch != "" && entry.WriteETag != ifMatch {
			return &UploadConflict{
				Stale:      true,
				Name:       row.Name,
				ETag:       entry.WriteETag,
				ModifiedAt: entry.ModifiedAt,
			}
		}
		if row.Name == name {
			summary, inFolder := noteSummaryView(row, folders)
			summary.SizeBytes = entry.Size
			summary.ModifiedAt = entry.ModifiedAt
			unchanged = &NoteSaveResult{
				NoteSummary:  summary,
				ETag:         entry.WriteETag,
				InNoteFolder: inFolder,
			}
			return nil
		}
		if m.s3 != nil {
			source := s3ObjectMeta{Size: entry.Size, LastModified: entry.ModifiedAt, ETag: entry.RawETag}
			etag, err = s.renameS3Note(ctx, m, row, source, name)
			return err
		}
		parent, err := m.openFolder(parentPath)
		if err != nil {
			return err
		}
		defer parent.Close()
		err = m.moveObservedItem(ctx, parent, parent, parentPath, row, name, true, entry.LocalInfo, "")
		if len(m.applied) > 0 {
			committed := m.applied[len(m.applied)-1].entries[0]
			etag = uploadETag(workspaceID, committed.relPath, committed.info)
		}
		return err
	})
	if unchanged != nil {
		return NoteRenameResult{NoteSaveResult: *unchanged}, err
	}
	if err != nil {
		return NoteRenameResult{}, err
	}
	item := firstItem(items)
	result := NoteRenameResult{LinkUpdates: links.result()}
	if links.rewritten != nil {
		item, etag = links.rewritten.Item, links.rewritten.ETag
		result.Content = &links.rewritten.Content
	}
	summary, inFolder := noteSummaryFromItem(item, folders)
	result.NoteSaveResult = NoteSaveResult{NoteSummary: summary, ETag: etag, InNoteFolder: inFolder}
	return result, nil
}
