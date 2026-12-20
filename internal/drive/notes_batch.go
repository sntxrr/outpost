package drive

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// MaxNoteBatchItems caps the IDs one notes batch request may name.
	MaxNoteBatchItems = 100
	// NoteBatchByteBudget caps the note content bytes one batch response
	// carries. The first note returned is always whole, even above it.
	NoteBatchByteBudget = 8 << 20
)

// NoteBatchItem is a full Markdown note with its pin state and the metadata
// parsed from the same bytes as Content, so an offline copy stays consistent.
type NoteBatchItem struct {
	NoteDocument
	Pinned   bool               `json:"pinned" doc:"True when the note is pinned in Notes."`
	Title    string             `json:"title" doc:"YAML title when provided, otherwise the filename without its .md extension."`
	Tags     []string           `json:"tags" nullable:"false" doc:"Normalized explicit tags without a leading hash, parsed from content."`
	Headings []notemeta.Heading `json:"headings" nullable:"false" doc:"Markdown headings parsed from content, in document order."`
}

// NoteBatch is one bounded response for a set of requested note IDs.
type NoteBatch struct {
	Items        []NoteBatchItem `json:"items" nullable:"false" doc:"Requested notes in request order, each with its full content."`
	MissingIDs   []string        `json:"missing_ids" nullable:"false" doc:"Requested IDs that are not readable Markdown notes in this Workspace: unknown, trashed, not Markdown, not valid UTF-8, or larger than the 10 MiB note limit."`
	TruncatedIDs []string        `json:"truncated_ids" nullable:"false" doc:"Requested IDs left out of this response by the 8 MiB byte budget, or because the note changed while it was read. Request them again."`
	LatestSeq    int64           `json:"-"`
}

// GetNotesBatch reads up to MaxNoteBatchItems notes in request order. It stops
// adding notes once their content would pass NoteBatchByteBudget and reports
// the rest as truncated, except that the first note it returns is always
// returned whole so every request makes progress.
func (s *Service) GetNotesBatch(ctx context.Context, workspaceID string, itemIDs []string) (NoteBatch, error) {
	batch := NoteBatch{Items: []NoteBatchItem{}, MissingIDs: []string{}, TruncatedIDs: []string{}}
	ids := uniqueStrings(itemIDs)
	if len(ids) == 0 || len(ids) > MaxNoteBatchItems {
		return batch, ErrInvalidSelection
	}

	s.TouchWorkspace(workspaceID)
	unlock := s.lockWorkspace(workspaceID)
	if err := s.workspaceStatus(workspaceID); err != nil {
		unlock()
		return batch, err
	}
	rows := make(map[string]sqlcgen.DriveItem, len(ids))
	pinned := make(map[string]bool)
	var folders []sqlcgen.DriveItem
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		if folders, err = q.ListRegisteredNoteFolders(ctx, workspaceID); err != nil {
			return err
		}
		for _, itemID := range ids {
			row, err := findVisibleItem(ctx, q, workspaceID, itemID)
			if errors.Is(err, ErrNotFound) {
				continue
			}
			if err != nil {
				return err
			}
			if row.Kind == "file" && IsMarkdownName(row.Name) && !isTrashPath(row.RelPath) {
				rows[itemID] = row
			}
		}
		if pinned, err = notePinsTx(ctx, q, workspaceID, ids); err != nil {
			return err
		}
		batch.LatestSeq, err = wsync.LatestSeqTx(ctx, q, workspaceID)
		return err
	})
	if err != nil {
		unlock()
		return batch, err
	}
	var backend storageBackend
	if len(rows) > 0 {
		backend, err = s.openReadBackend(ctx, s.store.Queries(), workspaceID)
	}
	unlock()
	if err != nil {
		return batch, err
	}
	if backend != nil {
		defer backend.Close()
	}

	used := 0
	for i, itemID := range ids {
		row, ok := rows[itemID]
		if !ok {
			batch.MissingIDs = append(batch.MissingIDs, itemID)
			continue
		}
		if row.SizeBytes > MaxNoteBytes {
			// Never readable here, so it must not hold back the notes after it.
			batch.MissingIDs = append(batch.MissingIDs, itemID)
			continue
		}
		if len(batch.Items) > 0 && row.SizeBytes > int64(NoteBatchByteBudget-used) {
			batch.TruncatedIDs = append(batch.TruncatedIDs, ids[i:]...)
			break
		}
		if err := ctx.Err(); err != nil {
			return batch, err
		}
		var onOpen func(*Content, error)
		if backend.Kind() == StorageBackendS3 {
			onOpen = func(content *Content, openErr error) {
				s.reconcileS3ReadContent(ctx, workspaceID, row, content, openErr)
			}
		}
		doc, err := readNoteFromBackendWithHook(ctx, backend, row, folders, onOpen)
		switch {
		case errors.Is(err, ErrContentChanged):
			batch.TruncatedIDs = append(batch.TruncatedIDs, itemID)
			continue
		case errors.Is(err, ErrNotFound), errors.Is(err, ErrUnsafePath), errors.Is(err, ErrNoteTooLarge), errors.Is(err, ErrInvalidUTF8):
			batch.MissingIDs = append(batch.MissingIDs, itemID)
			continue
		case err != nil:
			return batch, err
		}
		if len(batch.Items) > 0 && used+len(doc.Content) > NoteBatchByteBudget {
			batch.TruncatedIDs = append(batch.TruncatedIDs, ids[i:]...)
			break
		}
		used += len(doc.Content)
		// A pin outlives a move out of the Notes tree but no longer counts.
		batch.Items = append(batch.Items, noteBatchItem(doc, doc.InNoteFolder && pinned[itemID]))
	}
	return batch, nil
}

func noteBatchItem(doc NoteDocument, pinned bool) NoteBatchItem {
	// Parse the returned bytes with the same rules and size cap as the
	// metadata index, so tags and headings always match Content.
	projection := parseNoteProjection([]byte(doc.Content), noteProjectionOptions{})
	title := projection.Title
	if title == "" {
		title = doc.Title
	}
	tags := projection.Tags
	if tags == nil {
		tags = []string{}
	}
	headings := projection.Headings
	if headings == nil {
		headings = []notemeta.Heading{}
	}
	return NoteBatchItem{NoteDocument: doc, Pinned: pinned, Title: title, Tags: tags, Headings: headings}
}

func notePinsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, ids []string) (map[string]bool, error) {
	raw, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := q.DB().QueryContext(ctx, `
		SELECT item_id FROM note_pins
		WHERE workspace_id = ? AND item_id IN (SELECT value FROM json_each(?))`, workspaceID, string(raw))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	pinned := make(map[string]bool)
	for rows.Next() {
		var itemID string
		if err := rows.Scan(&itemID); err != nil {
			return nil, err
		}
		pinned[itemID] = true
	}
	return pinned, rows.Err()
}

func isTrashPath(relPath string) bool {
	return relPath >= ".trash/" && relPath < ".trash0"
}

func uniqueStrings(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	return out
}
