package drive

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	driveBodyExtractionJob = "drive.search.extract"
	maxSearchTextInput     = 2 << 20
	maxSearchPDFInput      = 25 << 20
	maxSearchBody          = 256 << 10
	searchExtractionLimit  = 30 * time.Second
	searchTextBatchSize    = 16

	// A NULL body is metadata-only and a zero-length body is a legacy
	// metadata row awaiting rebuild. The markers have no FTS5 tokens.
	pendingDriveBody = " "
	emptyDriveBody   = "  "
)

type bodyFormat uint8

const (
	bodyUnsupported bodyFormat = iota
	bodyText
	bodyPDF
)

func bodyFormatForExtension(ext string) bodyFormat {
	switch ext {
	case "", "csv", "tsv":
		// Extensionless files are eligible for byte inspection too.
		return bodyText
	}
	switch extensionMediaMap[ext].category {
	case "pdf":
		return bodyPDF
	case "text", "markdown", "code":
		return bodyText
	}
	return bodyUnsupported
}

func driveBodyFormat(name, kind string) bodyFormat {
	if kind != "file" {
		return bodyUnsupported
	}
	return bodyFormatForExtension(fileExtension(name, kind))
}

func (f bodyFormat) inputLimit() int64 {
	if f == bodyPDF {
		return maxSearchPDFInput
	}
	return maxSearchTextInput
}

func driveBodyEligibility(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, name, class string, format bodyFormat) (eligible, inTrash bool, err error) {
	if format == bodyUnsupported {
		return false, false, nil
	}
	var relPath string
	var size int64
	err = q.DB().QueryRowContext(ctx, `SELECT rel_path, size_bytes FROM drive_items
		WHERE workspace_id = ? AND id = ?`, workspaceID, itemID).Scan(&relPath, &size)
	if errors.Is(err, sql.ErrNoRows) {
		return false, false, nil
	}
	if err != nil {
		return false, false, err
	}
	if strings.HasPrefix(relPath, trashDirectory+"/") {
		return false, true, nil
	}
	if size == 0 || size > format.inputLimit() {
		return false, false, nil
	}
	// Only visible .md files inside an active Note Folder belong to Notes.
	if class == visible && IsMarkdownName(name) {
		var registered bool
		err = q.DB().QueryRowContext(ctx, `SELECT EXISTS (
			SELECT 1 FROM active_note_folders WHERE workspace_id = ?
			AND ? >= rel_path || '/' AND ? < rel_path || '0'
		)`, workspaceID, relPath, relPath).Scan(&registered)
		return !registered, false, err
	}
	return true, false, nil
}

type driveBodyTask struct {
	ItemID string `json:"item_id"`
	RowID  int64  `json:"row_id"`
}

type driveBodyBatch struct {
	text           []driveBodyTask
	pdf            []driveBodyTask
	embeddingsDirty bool
}

func (b *driveBodyBatch) add(task driveBodyTask, format bodyFormat) {
	if format == bodyPDF {
		b.pdf = append(b.pdf, task)
	} else {
		b.text = append(b.text, task)
	}
}

func (s *Service) enqueueDriveBodyBatchTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, batch driveBodyBatch) error {
	if s.jobs == nil {
		return nil
	}
	for group := range slices.Chunk(batch.text, searchTextBatchSize) {
		if err := s.enqueueDriveBodyJobTx(ctx, q, workspaceID, group); err != nil {
			return err
		}
	}
	// Give each PDF its own time and retry budget.
	for _, pdf := range batch.pdf {
		if err := s.enqueueDriveBodyJobTx(ctx, q, workspaceID, []driveBodyTask{pdf}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) enqueueDriveBodyJobTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, tasks []driveBodyTask) error {
	payload, err := json.Marshal(tasks)
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Kind:        driveBodyExtractionJob,
		DedupeKey:   driveBodyExtractionJob + ":" + strconv.FormatInt(tasks[0].RowID, 10),
		Payload:     payload,
		MaxAttempts: 3,
	})
	return err
}

type extractedDriveBody struct {
	task        driveBodyTask
	body        sql.NullString
	contentTags *[]string // Non-nil for Markdown files so source='content' tags sync atomically.
}

func (s *Service) runDriveBodyExtraction(ctx context.Context, rc jobs.RunContext) error {
	var tasks []driveBodyTask
	if err := json.Unmarshal(rc.Job.Payload, &tasks); err != nil {
		return err
	}
	workspaceID := rc.Job.WorkspaceID
	// Startup and storage-rebind scans mark the Workspace as indexing
	// asynchronously. Defer without burning an attempt or holding a maintenance
	// worker slot; finishIndexing wakes deferred extraction jobs immediately.
	if s.isIndexing(workspaceID) {
		return jobs.Defer(jobs.DefaultBaseBackoff, func() bool {
			return s.isIndexing(workspaceID)
		})
	}
	results := make([]extractedDriveBody, 0, len(tasks))
	var readErr error
	var deferred bool
	for _, task := range tasks {
		if err := ctx.Err(); err != nil {
			return err
		}
		result, contentTags, err := s.extractDriveBody(ctx, workspaceID, task)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			continue // This extraction generation was completed or superseded.
		case errors.Is(err, ErrIndexing):
			deferred = true
		case err != nil:
			readErr = err
		default:
			results = append(results, extractedDriveBody{task: task, body: result, contentTags: contentTags})
		}
		if deferred {
			break
		}
	}
	if len(results) > 0 {
		if err := s.publishExtractedDriveBodies(ctx, workspaceID, results); err != nil {
			return errors.Join(readErr, err)
		}
	}
	if deferred {
		return jobs.Defer(jobs.DefaultBaseBackoff, func() bool {
			return s.isIndexing(workspaceID)
		})
	}
	// Retrying the batch only re-reads generations that are still pending.
	return readErr
}

func (s *Service) publishExtractedDriveBodies(ctx context.Context, workspaceID string, results []extractedDriveBody) error {
	if len(results) == 0 {
		return nil
	}
	var anyDirty bool
	var tagChanges []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		anyDirty = false
		tagChanges = nil
		var purgeIDs []string
		var tagNowStr string
		getTagNow := func() string {
			if tagNowStr == "" {
				tagNowStr = db.FormatTime(s.clock.Now())
			}
			return tagNowStr
		}
		for _, result := range results {
			// Invalidation and Note Folder changes replace the mapped row ID.
			// The workspace and canonical item still have to be live at publish.
			res, err := q.DB().ExecContext(ctx, `UPDATE drive_fts SET body_text = ?
				WHERE rowid = ? AND body_text = ? AND EXISTS (
					SELECT 1 FROM drive_fts_entries AS e JOIN drive_items AS i
						ON i.workspace_id = e.workspace_id AND i.id = e.item_id
					WHERE e.workspace_id = ? AND e.item_id = ? AND e.fts_rowid = ?
					AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
				)`, result.body, result.task.RowID, pendingDriveBody, workspaceID, result.task.ItemID, result.task.RowID)
			if err != nil {
				return err
			}
			affected, err := res.RowsAffected()
			if err != nil {
				return err
			}
			if affected == 0 {
				continue
			}
			if s.driveTagsEnabled && result.contentTags != nil {
				live, liveErr := q.GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{
					WorkspaceID: workspaceID,
					ID:          result.task.ItemID,
				})
				if liveErr != nil && !errors.Is(liveErr, sql.ErrNoRows) {
					return liveErr
				}
				if liveErr == nil {
					standalone, checkErr := isStandaloneDriveMarkdownRowTx(ctx, q, live)
					if checkErr != nil {
						return checkErr
					}
					if standalone {
						changed, tagErr := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, live.ID, DriveTagSourceContent, *result.contentTags, getTagNow())
						if tagErr != nil {
							return tagErr
						}
						if changed {
							change, chErr := s.appendChange(ctx, q, workspaceID, live.ID, live.ParentID, wsync.OpUpsert)
							if chErr != nil {
								return chErr
							}
							tagChanges = append(tagChanges, change)
						}
					}
				}
			}
			if hasExtractedDriveBody(result.body) {
				marked, err := s.markDriveEmbeddingDirtyTx(ctx, q.DB(), workspaceID, result.task.ItemID)
				if err != nil {
					return err
				}
				if marked {
					anyDirty = true
				}
			} else {
				purgeIDs = append(purgeIDs, result.task.ItemID)
			}
		}
		if len(purgeIDs) > 0 {
			if err := s.purgeDriveEmbeddingsTx(ctx, q.DB(), workspaceID, purgeIDs); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if len(tagChanges) > 0 {
		s.notifyChanges(tagChanges)
	}
	if anyDirty {
		s.wakeEmbeddingsDirtyWorker(ctx)
	}
	return nil
}

func (s *Service) extractDriveBody(ctx context.Context, workspaceID string, task driveBodyTask) (sql.NullString, *[]string, error) {
	var row sqlcgen.DriveItem
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var pending bool
		err := q.DB().QueryRowContext(ctx, `SELECT EXISTS (
			SELECT 1 FROM drive_fts_entries AS e JOIN drive_fts AS f ON f.rowid = e.fts_rowid
			WHERE e.workspace_id = ? AND e.item_id = ? AND e.fts_rowid = ? AND f.body_text = ?
		)`, workspaceID, task.ItemID, task.RowID, pendingDriveBody).Scan(&pending)
		if err != nil {
			return err
		}
		if !pending {
			return sql.ErrNoRows
		}
		row, err = q.GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{WorkspaceID: workspaceID, ID: task.ItemID})
		return err
	})
	if err != nil {
		return sql.NullString{}, nil, err
	}
	format := driveBodyFormat(row.Name, row.Kind)
	if format == bodyUnsupported {
		return sql.NullString{}, nil, nil
	}
	workCtx, cancel := context.WithTimeout(ctx, searchExtractionLimit)
	defer cancel()
	body, contentTags, err := s.readDriveSearchBody(workCtx, workspaceID, row, format)
	if errors.Is(err, errPDFToolMissing) {
		return sql.NullString{}, nil, nil
	}
	if format == bodyPDF && ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		// A PDF that exhausts its extraction budget keeps metadata only.
		// Cancellation of the job itself remains recoverable on restart.
		return sql.NullString{String: emptyDriveBody, Valid: true}, nil, nil
	}
	if err != nil {
		return sql.NullString{}, nil, err
	}
	if body == "" {
		body = emptyDriveBody
	}
	return sql.NullString{String: body, Valid: true}, contentTags, nil
}

var errPDFToolMissing = errors.New("drive search: pdftotext unavailable")

func (s *Service) readDriveSearchBody(ctx context.Context, workspaceID string, row sqlcgen.DriveItem, format bodyFormat) (string, *[]string, error) {
	var program string
	if format == bodyPDF {
		var err error
		program, err = exec.LookPath("pdftotext")
		if err != nil {
			return "", nil, errPDFToolMissing
		}
	}
	content, err := s.openBrowsableContent(ctx, workspaceID, row.ID, true)
	if err != nil {
		if errors.Is(err, ErrIndexing) {
			return "", nil, ErrIndexing
		}
		return "", nil, errors.New("drive search: content unavailable for extraction")
	}
	defer content.Reader.Close()
	isMD := IsMarkdownName(row.Name)
	emptyTags := func() *[]string {
		if !isMD {
			return nil
		}
		var empty []string
		return &empty
	}
	if content.Size > format.inputLimit() {
		return "", emptyTags(), nil
	}
	if row.LocalVersion != "" && content.ETag != contentETag(row.LocalVersion) {
		return "", nil, ErrContentChanged
	}
	raw, err := io.ReadAll(io.LimitReader(content.Reader, format.inputLimit()+1))
	if err != nil {
		return "", nil, errors.New("drive search: could not read content for extraction")
	}
	if int64(len(raw)) > format.inputLimit() {
		return "", emptyTags(), nil
	}
	var contentTags *[]string
	if isMD {
		tags := parseDriveMarkdownContentTags(raw)
		contentTags = &tags
	}
	if format == bodyPDF {
		if !pdfPrefix(raw) {
			return "", nil, nil
		}
		raw, err = pdfSearchText(ctx, program, raw)
		if err != nil {
			return "", nil, err
		}
	} else if !isTextContent(raw, false) {
		return "", contentTags, nil
	}
	return normalizeDriveSearchBody(raw), contentTags, nil
}

func pdfSearchText(ctx context.Context, program string, raw []byte) ([]byte, error) {
	// Feed the bounded document on stdin. The subprocess gets no Storage
	// Backend paths, credentials, or inherited environment variables.
	args := []string{"-q", "-enc", "UTF-8", "-nopgbrk", "-", "-"}
	if limiter, err := exec.LookPath("prlimit"); err == nil {
		args = append([]string{"--as=536870912", "--cpu=30", "--", program}, args...)
		program = limiter
	}
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Env = []string{"LC_ALL=C"}
	cmd.Stdin = bytes.NewReader(raw)
	cmd.WaitDelay = time.Second
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("drive search: open pdftotext output: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, nil // The optional tool disappeared or cannot be run.
	}
	out, readErr := io.ReadAll(io.LimitReader(stdout, maxSearchBody+1))
	capped := len(out) > maxSearchBody
	if capped || readErr != nil {
		_ = cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if readErr != nil {
		return nil, fmt.Errorf("drive search: read pdftotext output: %w", readErr)
	}
	if waitErr != nil && !capped {
		return nil, nil // Unreadable, encrypted, or malformed PDFs keep metadata.
	}
	return out, nil
}

func (s *Service) hasPDFSearchBackfill(ctx context.Context, workspaceID string) (bool, error) {
	if _, err := exec.LookPath("pdftotext"); err != nil {
		return false, nil
	}
	var needed bool
	err := s.store.Reader().QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM drive_fts_entries AS e
		JOIN drive_fts AS f ON f.rowid = e.fts_rowid
		JOIN drive_items AS i ON i.workspace_id = e.workspace_id AND i.id = e.item_id
		WHERE e.workspace_id = ? AND f.extension = 'pdf' AND f.body_text IS NULL
		AND i.kind = 'file' AND i.classification IN ('visible', 'hidden')
		AND i.missing_since = 0 AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
		AND i.size_bytes > 0 AND i.size_bytes <= ?
	)`, workspaceID, maxSearchPDFInput).Scan(&needed)
	return needed, err
}

func normalizeDriveSearchBody(raw []byte) string {
	// The four private-use runes are reserved for server-generated FTS5
	// highlighting markers. Keep control characters out of returned excerpts.
	text := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r >= '\uE001' && r <= '\uE004' {
			return ' '
		}
		return r
	}, string(bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf})))
	text = strings.Join(strings.Fields(text), " ")
	if len(text) > maxSearchBody {
		end := maxSearchBody
		for !utf8.RuneStart(text[end]) {
			end--
		}
		text = text[:end]
	}
	return text
}
