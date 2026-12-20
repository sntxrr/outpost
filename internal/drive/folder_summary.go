package drive

import (
	"context"
	"database/sql"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// ErrNotFolder reports an operation that needs a folder but was given a file.
var ErrNotFolder = errors.New("drive: item is not a folder")

// FolderSummary totals everything inside a folder, at any depth.
type FolderSummary struct {
	FileCount   int64 `json:"file_count" doc:"Files anywhere inside the folder."`
	FolderCount int64 `json:"folder_count" doc:"Folders anywhere inside the folder, not counting the folder itself."`
	TotalBytes  int64 `json:"total_bytes" doc:"Total size in bytes of those files, as currently indexed."`
}

// FolderSummary counts a folder's live indexed descendants. Hidden and tool
// items count only when showHidden is set, matching Drive listings. Trash and
// items missing from storage never count.
func (s *Service) FolderSummary(ctx context.Context, workspaceID, itemID string, showHidden bool) (FolderSummary, error) {
	var summary FolderSummary
	s.TouchWorkspace(workspaceID)
	if err := s.workspaceStatus(workspaceID); err != nil {
		return summary, err
	}
	if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
		return summary, ErrNotFound
	}
	var hidden int64
	if showHidden {
		hidden = 1
	}
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		folder, err := q.GetBrowsableDriveItem(ctx, sqlcgen.GetBrowsableDriveItemParams{WorkspaceID: workspaceID, ID: itemID, ShowHidden: hidden})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if folder.Kind != "folder" {
			return ErrNotFolder
		}
		// Descendants share the folder's path prefix, so the
		// (workspace_id, rel_path) index finds them as one range
		// ('0' is the character after '/').
		return q.DB().QueryRowContext(ctx, `
			SELECT COALESCE(SUM(kind = 'file'), 0),
			       COALESCE(SUM(kind = 'folder'), 0),
			       COALESCE(SUM(CASE kind WHEN 'file' THEN size_bytes ELSE 0 END), 0)
			FROM drive_items
			WHERE workspace_id = ?1
			  AND rel_path > ?2 || '/' AND rel_path < ?2 || '0'
			  AND missing_since = 0
			  AND (rel_path < '.trash/' OR rel_path >= '.trash0')
			  AND (classification = 'visible' OR (?3 = 1 AND classification IN ('hidden', 'external_tool')))`,
			workspaceID, folder.RelPath, hidden).Scan(&summary.FileCount, &summary.FolderCount, &summary.TotalBytes)
	})
	return summary, err
}
