package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	// ErrActiveShareLinkBlocked is returned when a mutation opted into the MCP
	// active Share Link write wall targets an item or destination covered by an
	// active Share Link (directly or via an ancestor folder).
	ErrActiveShareLinkBlocked = errors.New("drive: item is covered by an active Share Link")

	// ErrNotPDF is returned by ReadIndexedPDFText when the target file is not a PDF.
	ErrNotPDF = errors.New("drive: item is not a PDF file")
)

type shareLinkWriteWallKey struct{}

// WithShareLinkWriteWall returns a context that opts Drive and Notes mutations
// into the MCP active Share Link write wall. When active, create, write,
// append, tag edit, copy-into, restore-into, move, and rename operations reject
// any item or destination covered by an active Share Link (including ancestor
// folders), checked both pre-flight and where the write commits (including S3
// background workers).
func WithShareLinkWriteWall(ctx context.Context) context.Context {
	return context.WithValue(ctx, shareLinkWriteWallKey{}, true)
}

// HasShareLinkWriteWall reports whether ctx opts into the MCP active Share Link
// write wall.
func HasShareLinkWriteWall(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	enabled, _ := ctx.Value(shareLinkWriteWallKey{}).(bool)
	return enabled
}

// IsNoteFolderPath reports whether relPath is the protected Workspace Notes
// folder or any descendant inside it.
func IsNoteFolderPath(relPath string) bool {
	clean := strings.TrimSuffix(relPath, "/")
	return clean == notesRoot || strings.HasPrefix(clean, notesRoot+"/")
}

// strictAncestorPaths returns every strict ancestor folder path of relPath
// (for example, "A/B/C.md" -> ["A", "A/B"]).
func strictAncestorPaths(relPath string) []string {
	clean := strings.TrimSuffix(relPath, "/")
	if clean == "" || clean == "." || !strings.ContainsRune(clean, '/') {
		return nil
	}
	var ancestors []string
	for cur := path.Dir(clean); cur != "." && cur != "/" && cur != ""; cur = path.Dir(cur) {
		ancestors = append(ancestors, cur)
	}
	return ancestors
}

func (s *Service) checkShareLinkWriteWall(
	ctx context.Context,
	workspaceID, itemID, relPath string,
	includeDescendants bool,
) error {
	return s.checkShareLinkWriteWallTx(ctx, s.store.Queries().DB(), workspaceID, itemID, relPath, includeDescendants)
}

func (s *Service) checkShareLinkWriteWallTx(
	ctx context.Context,
	dbtx sqlcgen.DBTX,
	workspaceID, itemID, relPath string,
	includeDescendants bool,
) error {
	blocked, err := s.hasActiveShareLinkCoverageTx(ctx, dbtx, workspaceID, itemID, relPath, includeDescendants)
	if err != nil {
		return err
	}
	if blocked {
		return ErrActiveShareLinkBlocked
	}
	return nil
}

// hasActiveShareLinkCoverageTx reports whether itemID or relPath in workspaceID
// is covered by any unrevoked, unexpired Share Link (directly, via an ancestor
// folder, or — when includeDescendants is true — via a descendant item).
func (s *Service) hasActiveShareLinkCoverageTx(
	ctx context.Context,
	dbtx sqlcgen.DBTX,
	workspaceID, itemID, relPath string,
	includeDescendants bool,
) (bool, error) {
	rel := strings.TrimSuffix(relPath, "/")
	if rel == "." {
		rel = ""
	}
	if itemID == "" && rel == "" {
		return false, nil
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var clauses []string
	args := make([]any, 0, 12)
	args = append(args, workspaceID, nowStr)

	if itemID != "" {
		clauses = append(clauses, "s.item_id = ?")
		args = append(args, itemID)
	}
	if rel != "" {
		clauses = append(clauses, "(d.id IS NOT NULL AND (d.rel_path < '.trash/' OR d.rel_path >= '.trash0') AND (d.rel_path = ? OR outpost_filename_key(d.rel_path) = ?))")
		args = append(args, rel, db.FoldText(rel))

		if ancestors := strictAncestorPaths(rel); len(ancestors) > 0 {
			exactPH := make([]string, len(ancestors))
			foldedPH := make([]string, len(ancestors))
			for i := range ancestors {
				exactPH[i] = "?"
				foldedPH[i] = "?"
			}
			clauses = append(clauses, fmt.Sprintf(
				"(d.id IS NOT NULL AND d.kind = 'folder' AND (d.rel_path < '.trash/' OR d.rel_path >= '.trash0') AND (d.rel_path IN (%s) OR outpost_filename_key(d.rel_path) IN (%s)))",
				strings.Join(exactPH, ", "),
				strings.Join(foldedPH, ", "),
			))
			for _, anc := range ancestors {
				args = append(args, anc)
			}
			for _, anc := range ancestors {
				args = append(args, db.FoldText(anc))
			}
		}

		if includeDescendants {
			clauses = append(clauses, "(d.id IS NOT NULL AND (d.rel_path < '.trash/' OR d.rel_path >= '.trash0') AND d.rel_path >= ? AND d.rel_path < ?)")
			args = append(args, rel+"/", rel+"0")
		}
	}

	query := `SELECT EXISTS (
		SELECT 1
		FROM share_links AS s
		LEFT JOIN drive_items AS d ON d.workspace_id = s.workspace_id AND d.id = s.item_id
		WHERE s.workspace_id = ?
		  AND s.revoked_at IS NULL
		  AND (s.expires_at IS NULL OR s.expires_at > ?)
		  AND (` + strings.Join(clauses, " OR ") + `)
	)`
	var exists bool
	if err := dbtx.QueryRowContext(ctx, query, args...).Scan(&exists); err != nil {
		return false, fmt.Errorf("drive: check active share link coverage: %w", err)
	}
	return exists, nil
}

func (s *Service) checkS3PlanShareLinkWallTx(
	ctx context.Context,
	dbtx sqlcgen.DBTX,
	workspaceID string,
	action S3Action,
	plan s3MutationPlan,
) error {
	switch action {
	case S3Trash, S3Purge, S3Empty:
		return nil
	case S3Rename, S3Move:
		if err := s.checkShareLinkWriteWallTx(ctx, dbtx, workspaceID, plan.ItemID, plan.Source, plan.Folder); err != nil {
			return err
		}
		if plan.Target != "" {
			if err := s.checkShareLinkWriteWallTx(ctx, dbtx, workspaceID, "", plan.Target, false); err != nil {
				return err
			}
		}
		return nil
	case S3Copy:
		if plan.Target != "" {
			return s.checkShareLinkWriteWallTx(ctx, dbtx, workspaceID, "", plan.Target, false)
		}
		return nil
	case S3Restore:
		if plan.ItemID != "" {
			if err := s.checkShareLinkWriteWallTx(ctx, dbtx, workspaceID, plan.ItemID, "", false); err != nil {
				return err
			}
		}
		if plan.Target != "" {
			return s.checkShareLinkWriteWallTx(ctx, dbtx, workspaceID, "", plan.Target, false)
		}
		if plan.OriginalPath != "" {
			return s.checkShareLinkWriteWallTx(ctx, dbtx, workspaceID, "", path.Dir(plan.OriginalPath), false)
		}
		return nil
	default:
		return nil
	}
}

func (s *Service) checkS3PlansShareLinkWallTx(
	ctx context.Context,
	dbtx sqlcgen.DBTX,
	workspaceID string,
	action S3Action,
	plans []s3MutationPlan,
) error {
	for _, plan := range plans {
		if err := s.checkS3PlanShareLinkWallTx(ctx, dbtx, workspaceID, action, plan); err != nil {
			return err
		}
	}
	return nil
}

// PDFTextStatus describes the state of indexed PDF plain text in drive_fts.
// Non-ready statuses are advisory snapshots of the current search index:
// callers should surface the status to the user/model instead of polling in a
// tight loop, because a pending PDF may take time to extract and an unavailable
// PDF (for example, indexed while pdftotext was absent) may later populate
// after a backfill.
type PDFTextStatus string

const (
	// PDFTextReady means drive_fts holds extracted plain text for the PDF.
	PDFTextReady PDFTextStatus = "ready"
	// PDFTextPending means PDF text extraction is queued or awaiting indexing.
	PDFTextPending PDFTextStatus = "pending"
	// PDFTextUnavailable means no extracted plain text is available (for example:
	// scanned/image-only, encrypted/malformed, zero-byte or oversized PDF,
	// missing pdftotext during background extraction, or search index disabled).
	PDFTextUnavailable PDFTextStatus = "unavailable"
)

const (
	pdfTextPendingMessage     = "text unavailable/pending: PDF text extraction is pending"
	pdfTextUnavailableMessage = "text unavailable/pending: indexed PDF text is unavailable"
)

// PDFTextOptions configures ReadIndexedPDFText.
type PDFTextOptions struct {
	ShowHidden         bool
	ExcludeNoteFolders bool
}

// PDFTextResult is returned by Service.ReadIndexedPDFText using only indexed
// drive_fts state without spawning inline pdftotext subprocesses.
type PDFTextResult struct {
	Item    Item          `json:"item"`
	Status  PDFTextStatus `json:"status"`
	Message string        `json:"message,omitempty"`
	Text    string        `json:"text,omitempty"`
}

// ReadIndexedPDFText returns the drive_fts-indexed plain text for a PDF item
// (or a clear pending/unavailable status) strictly from SQLite without reading
// PDF bytes or spawning inline pdftotext subprocesses.
func (s *Service) ReadIndexedPDFText(ctx context.Context, workspaceID, itemID string, opts PDFTextOptions) (PDFTextResult, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return PDFTextResult{}, err
	}
	s.TouchWorkspace(workspaceID)

	var result PDFTextResult
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := findBrowsableItem(ctx, q, workspaceID, itemID, opts.ShowHidden)
		if err != nil {
			return err
		}
		if row.Kind != "file" || (opts.ExcludeNoteFolders && IsNoteFolderPath(row.RelPath)) {
			return ErrNotFound
		}
		if driveBodyFormat(row.Name, row.Kind) != bodyPDF {
			return ErrNotPDF
		}

		item, err := itemWithStar(ctx, q, row)
		if err != nil {
			return err
		}
		batch := []Item{item}
		if err := s.attachDriveItemTagsTx(ctx, q, workspaceID, batch); err != nil {
			return err
		}
		item = batch[0]
		item.LatestSeq, err = wsync.LatestSeqTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}

		if !s.searchEnabled {
			result = PDFTextResult{
				Item:    item,
				Status:  PDFTextUnavailable,
				Message: pdfTextUnavailableMessage,
			}
			return nil
		}

		var body sql.NullString
		err = q.DB().QueryRowContext(ctx, `
			SELECT f.body_text
			FROM drive_fts_entries AS e
			JOIN drive_fts AS f ON f.rowid = e.fts_rowid
			WHERE e.workspace_id = ? AND e.item_id = ?`,
			workspaceID, row.ID,
		).Scan(&body)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			if row.SizeBytes <= 0 || row.SizeBytes > maxSearchPDFInput || row.Classification == externalTool {
				result = PDFTextResult{
					Item:    item,
					Status:  PDFTextUnavailable,
					Message: pdfTextUnavailableMessage,
				}
			} else {
				result = PDFTextResult{
					Item:    item,
					Status:  PDFTextPending,
					Message: pdfTextPendingMessage,
				}
			}
			return nil
		case err != nil:
			return fmt.Errorf("drive: read indexed PDF text: %w", err)
		case hasExtractedDriveBody(body):
			result = PDFTextResult{
				Item:   item,
				Status: PDFTextReady,
				Text:   body.String,
			}
			return nil
		case body.Valid && (body.String == pendingDriveBody || body.String == ""):
			result = PDFTextResult{
				Item:    item,
				Status:  PDFTextPending,
				Message: pdfTextPendingMessage,
			}
			return nil
		default:
			result = PDFTextResult{
				Item:    item,
				Status:  PDFTextUnavailable,
				Message: pdfTextUnavailableMessage,
			}
			return nil
		}
	})
	return result, err
}
