// SQLite vector store for embeddings: per-index float32 vec0 virtual tables
// partitioned by workspace_id, content-addressed chunk metadata, cascading item
// references, the durable dirty_seq queue, model-switch index lifecycle,
// explicit item/workspace purge helpers, and orphan cleanup.
package embeddings

import (
	"context"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// ItemKind identifies the canonical entity type referenced by an embedding.
type ItemKind string

const (
	ItemKindNote  ItemKind = "note"
	ItemKindDrive ItemKind = "drive"
	ItemKindMail  ItemKind = "mail"
)

// Valid reports whether k is a supported canonical item kind.
func (k ItemKind) Valid() bool {
	switch k {
	case ItemKindNote, ItemKindDrive, ItemKindMail:
		return true
	default:
		return false
	}
}

// IndexStatus tracks the lifecycle state of an embedding index generation.
type IndexStatus string

const (
	IndexStatusBuilding IndexStatus = "building"
	IndexStatusActive   IndexStatus = "active"
	IndexStatusRetiring IndexStatus = "retiring"
)

const (
	// QuantizationFloat32 is the sole supported on-disk vector precision
	// (32-bit float[<dim>] with cosine distance, settled in Stage 1 #806).
	QuantizationFloat32 = "float32"

	// DefaultDimensions is the default EmbeddingGemma 300M vector dimension.
	DefaultDimensions = 768

	// DefaultIndexSimilarityFloor is the settled default cosine-similarity floor
	// stored on newly created embedding indexes when callers do not override it.
	DefaultIndexSimilarityFloor = 0.30

	// MaxVectorSearchK is sqlite-vec's hard upper bound on the vec0 k parameter.
	MaxVectorSearchK = 4096

	vecTablePrefix      = "embedding_vec_"
	chunkTriggerPrefix  = "embedding_chunks_after_delete_"
	purgeBatchSize      = 200
	defaultDirtyLimit   = 64
)

var (
	// ErrIndexNotFound indicates no embedding_indexes row exists for the given ID.
	ErrIndexNotFound = errors.New("embeddings: index not found")
	// ErrInvalidItemKind indicates an unsupported item_kind value.
	ErrInvalidItemKind = errors.New("embeddings: invalid item kind")
	// ErrInvalidVector indicates an empty, non-finite, zero-norm, or wrong-dimension vector.
	ErrInvalidVector = errors.New("embeddings: invalid vector")
	// ErrInvalidIndexState indicates an operation is not valid for the index's lifecycle status.
	ErrInvalidIndexState = errors.New("embeddings: invalid index state")

	vecTableNamePattern     = regexp.MustCompile(`^embedding_vec_[1-9][0-9]*$`)
	chunkTriggerNamePattern = regexp.MustCompile(`^embedding_chunks_after_delete_[1-9][0-9]*$`)
)

// IndexSpec defines the immutable model/dimension parameters of an index generation.
type IndexSpec struct {
	Model           string
	Dimensions      int
	SimilarityFloor float64
}

// Index represents one row in embedding_indexes.
type Index struct {
	ID              int64
	Model           string
	Dimensions      int
	Quantization    string
	VecTableName    string
	SimilarityFloor float64
	Status          IndexStatus
	CreatedAt       string
	UpdatedAt       string
	ActivatedAt     string
}

// ChunkInput describes one chunk and its float32 vector to store under a content hash.
type ChunkInput struct {
	ChunkIndex  int
	ChunkHash   string
	ExcerptText string
	Vector      []float32
}

// StoredChunk describes one persisted row in embedding_chunks.
type StoredChunk struct {
	ChunkRowID  int64
	IndexID     int64
	WorkspaceID string
	ContentHash string
	ChunkIndex  int
	ChunkHash   string
	ExcerptText string
}

// ItemRef represents one row in embedding_item_refs.
type ItemRef struct {
	IndexID     int64
	WorkspaceID string
	ItemKind    ItemKind
	ItemID      string
	ContentHash string
	UpdatedAt   string
}

// DirtyItem represents one pending item in embedding_dirty_items.
type DirtyItem struct {
	WorkspaceID string
	ItemKind    ItemKind
	ItemID      string
	DirtySeq    int64
	UpdatedAt   string
}

// RuntimeState represents the singleton row in embedding_runtime_state.
type RuntimeState struct {
	Enabled          bool
	ActiveModel      string
	ActiveDimensions int
	UpdatedAt        string
}

// VectorSearchOptions configures a Workspace-partitioned k-NN search.
type VectorSearchOptions struct {
	IndexID         int64
	WorkspaceID     string
	ItemKind        ItemKind // optional; empty matches all item kinds
	QueryVector     []float32
	K               int
	SimilarityFloor *float64 // optional; nil uses the index's stored SimilarityFloor
}

// VectorHit represents one k-NN match joined back to its item reference and chunk excerpt.
type VectorHit struct {
	ChunkRowID  int64
	ItemKind    ItemKind
	ItemID      string
	ContentHash string
	ChunkIndex  int
	ExcerptText string
	Distance    float64
	Similarity  float64
}

// DrainResult summarizes one DrainDirtyBatch pass.
type DrainResult struct {
	Attempted int
	Completed int
	Requeued  int
	Failed    int
}

// OrphanSweepResult summarizes cleanup performed by SweepOrphans.
type OrphanSweepResult struct {
	DeletedItemRefs   int64
	DeletedChunks     int64
	DeletedVectors    int64
	DroppedTables     int64
	DeletedDirtyItems int64
}

// ClearVectorsResult summarizes rows and tables removed by ClearAllVectors.
type ClearVectorsResult struct {
	DroppedIndexes    int64
	DroppedTables     int64
	DeletedChunks     int64
	DeletedItemRefs   int64
	DeletedDirtyItems int64
}

// IndexStats summarizes metadata, indexed counts, and approximate float32
// vector storage bytes for one embedding_indexes generation.
type IndexStats struct {
	ID                int64       `json:"id"`
	Model             string      `json:"model"`
	Dimensions        int         `json:"dimensions"`
	Quantization      string      `json:"quantization"`
	SimilarityFloor   float64     `json:"similarity_floor"`
	Status            IndexStatus `json:"status"`
	ChunkCount        int64       `json:"chunk_count"`
	ItemCount         int64       `json:"item_count"`
	ApproxVectorBytes int64       `json:"approx_vector_bytes"`
	CreatedAt         string      `json:"created_at,omitempty"`
	UpdatedAt         string      `json:"updated_at,omitempty"`
	ActivatedAt       string      `json:"activated_at,omitempty"`
}

// StoreStats summarizes persisted embedding index generations, total chunks,
// pending dirty items, and approximate stored float32 vector bytes across all
// indexes.
type StoreStats struct {
	ActiveIndex       *IndexStats  `json:"active_index,omitempty"`
	BuildingIndex     *IndexStats  `json:"building_index,omitempty"`
	Indexes           []IndexStats `json:"indexes,omitempty"`
	TotalChunkCount   int64        `json:"total_chunk_count"`
	TotalVectorBytes  int64        `json:"total_vector_bytes"`
	PendingDirtyCount int64        `json:"pending_dirty_count"`
}

// Store owns SQLite persistence and sqlite-vec (vec0) operations for embeddings.
type Store struct {
	db    *db.Store
	clock clock.Clock
}

// NewStore creates a new embeddings Store backed by dbStore.
func NewStore(dbStore *db.Store, clk clock.Clock) *Store {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &Store{
		db:    dbStore,
		clock: clk,
	}
}

// EncodeFloat32Vector validates vec and encodes it as little-endian IEEE-754
// float32 bytes for sqlite-vec float[<dim>] columns.
func EncodeFloat32Vector(vec []float32, expectedDim int) ([]byte, error) {
	if len(vec) == 0 {
		return nil, fmt.Errorf("%w: empty vector", ErrInvalidVector)
	}
	if expectedDim > 0 && len(vec) != expectedDim {
		return nil, fmt.Errorf("%w: got dimension %d, want %d", ErrInvalidVector, len(vec), expectedDim)
	}
	buf := make([]byte, len(vec)*4)
	nonZero := false
	for i, v := range vec {
		fv := float64(v)
		if math.IsNaN(fv) || math.IsInf(fv, 0) {
			return nil, fmt.Errorf("%w: non-finite element at index %d", ErrInvalidVector, i)
		}
		if v != 0 {
			nonZero = true
		}
		binary.LittleEndian.PutUint32(buf[i*4:], math.Float32bits(v))
	}
	if !nonZero {
		return nil, fmt.Errorf("%w: zero-norm vector is undefined for cosine distance", ErrInvalidVector)
	}
	return buf, nil
}

// DecodeFloat32Vector decodes a little-endian IEEE-754 float32 vector blob.
func DecodeFloat32Vector(raw []byte) ([]float32, error) {
	if len(raw) == 0 || len(raw)%4 != 0 {
		return nil, fmt.Errorf("%w: invalid float32 blob length %d", ErrInvalidVector, len(raw))
	}
	out := make([]float32, len(raw)/4)
	for i := range out {
		out[i] = math.Float32frombits(binary.LittleEndian.Uint32(raw[i*4:]))
	}
	return out, nil
}

func vecTableName(indexID int64) string {
	return fmt.Sprintf("%s%d", vecTablePrefix, indexID)
}

func chunkAfterDeleteTriggerName(indexID int64) string {
	return fmt.Sprintf("%s%d", chunkTriggerPrefix, indexID)
}

func validateVecTableName(name string) error {
	if !vecTableNamePattern.MatchString(name) {
		return fmt.Errorf("embeddings: invalid vec0 table name %q", name)
	}
	return nil
}

func validateSimilarityFloor(floor float64) error {
	if math.IsNaN(floor) || math.IsInf(floor, 0) || floor < -1.0 || floor > 1.0 {
		return fmt.Errorf("embeddings: similarity floor %v must be in [-1.0, 1.0]", floor)
	}
	return nil
}

func similarityFloorsEqual(a, b float64) bool {
	return math.Abs(a-b) <= 1e-9
}

// GetRuntimeState reads the singleton embedding_runtime_state row. When no row
// exists yet (or on pre-embeddings migration upgrade fixtures), it returns a
// disabled zero RuntimeState.
func (s *Store) GetRuntimeState(ctx context.Context) (RuntimeState, error) {
	exists, err := tableExistsTx(ctx, s.db.Reader(), "embedding_runtime_state")
	if err != nil {
		return RuntimeState{}, err
	}
	if !exists {
		return RuntimeState{}, nil
	}
	var (
		enabled int
		state   RuntimeState
	)
	err = s.db.Reader().QueryRowContext(ctx, `
		SELECT enabled, active_model, active_dimensions, updated_at
		FROM embedding_runtime_state
		WHERE id = 1
	`).Scan(&enabled, &state.ActiveModel, &state.ActiveDimensions, &state.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return RuntimeState{}, nil
	}
	if err != nil {
		return RuntimeState{}, fmt.Errorf("embeddings: get runtime state: %w", err)
	}
	state.Enabled = enabled == 1
	return state, nil
}

// SetRuntimeState upserts the singleton embedding_runtime_state row.
func (s *Store) SetRuntimeState(ctx context.Context, state RuntimeState) error {
	if state.ActiveDimensions < 0 {
		return fmt.Errorf("embeddings: active_dimensions must be >= 0, got %d", state.ActiveDimensions)
	}
	now := db.FormatTime(s.clock.Now())
	enabledInt := 0
	if state.Enabled {
		enabledInt = 1
	}
	return s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO embedding_runtime_state (id, enabled, active_model, active_dimensions, updated_at)
			VALUES (1, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				enabled = excluded.enabled,
				active_model = excluded.active_model,
				active_dimensions = excluded.active_dimensions,
				updated_at = excluded.updated_at
		`, enabledInt, state.ActiveModel, state.ActiveDimensions, now)
		if err != nil {
			return fmt.Errorf("embeddings: set runtime state: %w", err)
		}
		return nil
	})
}

// SetEnabled toggles embedding_runtime_state.enabled while preserving
// active_model and active_dimensions.
func (s *Store) SetEnabled(ctx context.Context, enabled bool) error {
	now := db.FormatTime(s.clock.Now())
	enabledInt := 0
	if enabled {
		enabledInt = 1
	}
	return s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if !enabled {
			exists, err := tableExistsTx(ctx, q.DB(), "embedding_runtime_state")
			if err != nil {
				return err
			}
			if !exists {
				return nil
			}
		}
		_, err := q.DB().ExecContext(ctx, `
			INSERT INTO embedding_runtime_state (id, enabled, active_model, active_dimensions, updated_at)
			VALUES (1, ?, '', 0, ?)
			ON CONFLICT (id) DO UPDATE SET
				enabled = excluded.enabled,
				updated_at = excluded.updated_at
		`, enabledInt, now)
		if err != nil {
			return fmt.Errorf("embeddings: set enabled=%v: %w", enabled, err)
		}
		return nil
	})
}

// EnsureBuildingIndex returns an existing building index matching spec, or
// creates a new building index generation along with its per-index float[<dim>]
// vec0 virtual table and AFTER DELETE chunk cleanup trigger on the writer pool.
// The returned boolean reports whether a new index generation was created.
func (s *Store) EnsureBuildingIndex(ctx context.Context, spec IndexSpec) (Index, bool, error) {
	model := strings.TrimSpace(spec.Model)
	if model == "" {
		return Index{}, false, errors.New("embeddings: model is required")
	}
	if spec.Dimensions <= 0 {
		return Index{}, false, fmt.Errorf("embeddings: dimensions must be > 0, got %d", spec.Dimensions)
	}
	if err := validateSimilarityFloor(spec.SimilarityFloor); err != nil {
		return Index{}, false, err
	}

	var (
		out     Index
		created bool
	)
	now := db.FormatTime(s.clock.Now())
	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()
		existing, ok, err := queryIndexWhere(ctx, dbtx,
			"WHERE model = ? AND dimensions = ? AND quantization = ? AND status = 'building' LIMIT 1",
			model, spec.Dimensions, QuantizationFloat32,
		)
		if err != nil {
			return err
		}
		if ok {
			if similarityFloorsEqual(existing.SimilarityFloor, spec.SimilarityFloor) {
				if err := ensureVecTableAndTriggerTx(ctx, dbtx, existing.ID, existing.VecTableName, existing.Dimensions); err != nil {
					return err
				}
				out = existing
				created = false
				return nil
			}
			// Stale building index for the same (model, dimensions, quantization)
			// has an outdated similarity floor (for example an interrupted Stage 1
			// build superseded by a per-model profile); drop it cleanly before
			// creating the replacement building index.
			if err := dropIndexTx(ctx, dbtx, existing.ID, now); err != nil {
				return err
			}
		}

		placeholder := "pending_" + uuid.NewString()
		res, err := dbtx.ExecContext(ctx, `
			INSERT INTO embedding_indexes (
				model, dimensions, quantization, vec_table_name,
				similarity_floor, status, created_at, updated_at, activated_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')
		`, model, spec.Dimensions, QuantizationFloat32, placeholder, spec.SimilarityFloor, string(IndexStatusBuilding), now, now)
		if err != nil {
			return fmt.Errorf("embeddings: insert building index: %w", err)
		}
		id, err := res.LastInsertId()
		if err != nil {
			return fmt.Errorf("embeddings: read inserted index id: %w", err)
		}
		tableName := vecTableName(id)
		if _, err := dbtx.ExecContext(ctx,
			"UPDATE embedding_indexes SET vec_table_name = ? WHERE id = ?",
			tableName, id,
		); err != nil {
			return fmt.Errorf("embeddings: assign vec table name: %w", err)
		}
		if err := ensureVecTableAndTriggerTx(ctx, dbtx, id, tableName, spec.Dimensions); err != nil {
			return err
		}
		out = Index{
			ID:              id,
			Model:           model,
			Dimensions:      spec.Dimensions,
			Quantization:    QuantizationFloat32,
			VecTableName:    tableName,
			SimilarityFloor: spec.SimilarityFloor,
			Status:          IndexStatusBuilding,
			CreatedAt:       now,
			UpdatedAt:       now,
			ActivatedAt:     "",
		}
		created = true
		return nil
	})
	if err != nil {
		return Index{}, false, err
	}
	return out, created, nil
}

func ensureVecTableAndTriggerTx(ctx context.Context, dbtx sqlcgen.DBTX, indexID int64, tableName string, dimensions int) error {
	if indexID <= 0 {
		return fmt.Errorf("embeddings: invalid index id %d", indexID)
	}
	if err := validateVecTableName(tableName); err != nil {
		return err
	}
	if dimensions <= 0 {
		return fmt.Errorf("embeddings: invalid dimensions %d", dimensions)
	}

	// Create the per-index vec0 virtual table strictly using 32-bit float[<dim>]
	// with cosine distance and workspace_id partition key.
	createTableSQL := fmt.Sprintf(`
		CREATE VIRTUAL TABLE IF NOT EXISTS %s USING vec0(
			workspace_id TEXT PARTITION KEY,
			embedding float[%d] distance_metric=cosine
		)
	`, tableName, dimensions)
	if _, err := dbtx.ExecContext(ctx, createTableSQL); err != nil {
		return fmt.Errorf("embeddings: create vec0 table %s: %w", tableName, err)
	}

	triggerName := chunkAfterDeleteTriggerName(indexID)
	createTriggerSQL := fmt.Sprintf(`
		CREATE TRIGGER IF NOT EXISTS %s
		AFTER DELETE ON embedding_chunks
		WHEN OLD.index_id = %d
		BEGIN
			DELETE FROM %s WHERE rowid = OLD.chunk_rowid;
		END
	`, triggerName, indexID, tableName)
	if _, err := dbtx.ExecContext(ctx, createTriggerSQL); err != nil {
		return fmt.Errorf("embeddings: create chunk cleanup trigger %s: %w", triggerName, err)
	}
	return nil
}

// EnsureVecTableAndTrigger idempotently creates the runtime vec0 table and
// AFTER DELETE cleanup trigger for an existing embedding_indexes row.
func (s *Store) EnsureVecTableAndTrigger(ctx context.Context, indexID int64) error {
	return s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		idx, ok, err := queryIndexWhere(ctx, q.DB(), "WHERE id = ?", indexID)
		if err != nil {
			return err
		}
		if !ok {
			return ErrIndexNotFound
		}
		return ensureVecTableAndTriggerTx(ctx, q.DB(), idx.ID, idx.VecTableName, idx.Dimensions)
	})
}

// GetIndex returns the embedding_indexes row for indexID or ErrIndexNotFound.
func (s *Store) GetIndex(ctx context.Context, indexID int64) (Index, error) {
	idx, ok, err := queryIndexWhere(ctx, s.db.Reader(), "WHERE id = ?", indexID)
	if err != nil {
		return Index{}, err
	}
	if !ok {
		return Index{}, ErrIndexNotFound
	}
	return idx, nil
}

// GetActiveIndex returns the currently active embedding index, if any.
func (s *Store) GetActiveIndex(ctx context.Context) (Index, bool, error) {
	return queryIndexWhere(ctx, s.db.Reader(), "WHERE status = 'active' LIMIT 1")
}

// GetActiveIndexForModel returns the currently active index only if its
// (model, dimensions, quantization) matches the requested model and dimensions.
// This enforces the model-switch rule: query vectors from model B never query
// an index built by model A.
func (s *Store) GetActiveIndexForModel(ctx context.Context, model string, dimensions int) (Index, bool, error) {
	return queryIndexWhere(ctx, s.db.Reader(),
		"WHERE status = 'active' AND model = ? AND dimensions = ? AND quantization = ? LIMIT 1",
		strings.TrimSpace(model), dimensions, QuantizationFloat32,
	)
}

// ListIndexes returns all embedding index generations ordered by id ASC.
func (s *Store) ListIndexes(ctx context.Context) ([]Index, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT id, model, dimensions, quantization, vec_table_name,
		       similarity_floor, status, created_at, updated_at, activated_at
		FROM embedding_indexes
		ORDER BY id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("embeddings: list indexes: %w", err)
	}
	defer rows.Close()

	out := make([]Index, 0)
	for rows.Next() {
		idx, err := scanIndex(rows)
		if err != nil {
			return nil, fmt.Errorf("embeddings: scan index: %w", err)
		}
		out = append(out, idx)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("embeddings: iterate indexes: %w", err)
	}
	return out, nil
}

// PromoteIndex atomically promotes a building index generation to active,
// marking any previously active index generation as retiring and updating
// embedding_runtime_state's active model metadata. It returns the retired
// indexes so callers can drop them cleanly via DropIndex or DropRetiringIndexes.
func (s *Store) PromoteIndex(ctx context.Context, indexID int64) ([]Index, error) {
	now := db.FormatTime(s.clock.Now())
	var retired []Index

	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()
		target, ok, err := queryIndexWhere(ctx, dbtx, "WHERE id = ?", indexID)
		if err != nil {
			return err
		}
		if !ok {
			return ErrIndexNotFound
		}
		switch target.Status {
		case IndexStatusActive:
			return nil
		case IndexStatusRetiring:
			return fmt.Errorf("%w: cannot promote retiring index %d", ErrInvalidIndexState, indexID)
		case IndexStatusBuilding:
		default:
			return fmt.Errorf("%w: unexpected status %q for index %d", ErrInvalidIndexState, target.Status, indexID)
		}

		// Ensure target vec0 table and trigger exist before making it active.
		if err := ensureVecTableAndTriggerTx(ctx, dbtx, target.ID, target.VecTableName, target.Dimensions); err != nil {
			return err
		}

		// Demote any currently active index to retiring before activating target
		// so the partial unique index idx_embedding_indexes_single_active holds.
		prevActive, hasPrev, err := queryIndexWhere(ctx, dbtx, "WHERE status = 'active' AND id <> ? LIMIT 1", indexID)
		if err != nil {
			return err
		}
		if hasPrev {
			if _, err := dbtx.ExecContext(ctx,
				"UPDATE embedding_indexes SET status = ?, updated_at = ? WHERE id = ?",
				string(IndexStatusRetiring), now, prevActive.ID,
			); err != nil {
				return fmt.Errorf("embeddings: retire previous active index %d: %w", prevActive.ID, err)
			}
			prevActive.Status = IndexStatusRetiring
			prevActive.UpdatedAt = now
			retired = append(retired, prevActive)
		}

		if _, err := dbtx.ExecContext(ctx,
			"UPDATE embedding_indexes SET status = ?, updated_at = ?, activated_at = ? WHERE id = ?",
			string(IndexStatusActive), now, now, indexID,
		); err != nil {
			return fmt.Errorf("embeddings: activate index %d: %w", indexID, err)
		}

		// Record active model metadata while preserving the enabled flag.
		if _, err := dbtx.ExecContext(ctx, `
			INSERT INTO embedding_runtime_state (id, enabled, active_model, active_dimensions, updated_at)
			VALUES (1, 0, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				active_model = excluded.active_model,
				active_dimensions = excluded.active_dimensions,
				updated_at = excluded.updated_at
		`, target.Model, target.Dimensions, now); err != nil {
			return fmt.Errorf("embeddings: update runtime state active model: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return retired, nil
}

// DropIndex removes an index generation's trigger, vec0 virtual table, and
// embedding_indexes metadata row (cascading to embedding_chunks and
// embedding_item_refs). The trigger is dropped before the vec0 table so the
// cascade delete on embedding_chunks never references a dropped virtual table.
func (s *Store) DropIndex(ctx context.Context, indexID int64) error {
	now := db.FormatTime(s.clock.Now())
	return s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return dropIndexTx(ctx, q.DB(), indexID, now)
	})
}

func dropIndexTx(ctx context.Context, dbtx sqlcgen.DBTX, indexID int64, now string) error {
	idx, ok, err := queryIndexWhere(ctx, dbtx, "WHERE id = ?", indexID)
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}
	if err := validateVecTableName(idx.VecTableName); err != nil {
		return err
	}

	triggerName := chunkAfterDeleteTriggerName(idx.ID)
	if _, err := dbtx.ExecContext(ctx, fmt.Sprintf("DROP TRIGGER IF EXISTS %s", triggerName)); err != nil {
		return fmt.Errorf("embeddings: drop trigger %s: %w", triggerName, err)
	}
	if _, err := dbtx.ExecContext(ctx, fmt.Sprintf("DROP TABLE IF EXISTS %s", idx.VecTableName)); err != nil {
		return fmt.Errorf("embeddings: drop vec0 table %s: %w", idx.VecTableName, err)
	}
	if _, err := dbtx.ExecContext(ctx, "DELETE FROM embedding_indexes WHERE id = ?", idx.ID); err != nil {
		return fmt.Errorf("embeddings: delete index row %d: %w", idx.ID, err)
	}
	if idx.Status == IndexStatusActive {
		if _, err := dbtx.ExecContext(ctx, `
			UPDATE embedding_runtime_state
			SET active_model = '', active_dimensions = 0, updated_at = ?
			WHERE id = 1
		`, now); err != nil {
			return fmt.Errorf("embeddings: clear runtime state active model after dropping active index %d: %w", idx.ID, err)
		}
	}
	return nil
}

// DropRetiringIndexes drops every index generation currently in retiring status
// and returns how many were dropped.
func (s *Store) DropRetiringIndexes(ctx context.Context) (int, error) {
	now := db.FormatTime(s.clock.Now())
	var dropped int
	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()
		rows, err := dbtx.QueryContext(ctx, "SELECT id FROM embedding_indexes WHERE status = 'retiring' ORDER BY id ASC")
		if err != nil {
			return fmt.Errorf("embeddings: list retiring indexes: %w", err)
		}
		var ids []int64
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				_ = rows.Close()
				return fmt.Errorf("embeddings: scan retiring index id: %w", err)
			}
			ids = append(ids, id)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return fmt.Errorf("embeddings: iterate retiring indexes: %w", err)
		}
		if err := rows.Close(); err != nil {
			return fmt.Errorf("embeddings: close retiring indexes: %w", err)
		}

		for _, id := range ids {
			if err := dropIndexTx(ctx, dbtx, id, now); err != nil {
				return err
			}
			dropped++
		}
		return nil
	})
	return dropped, err
}

// HasContentChunks reports whether (indexID, workspaceID, contentHash) already
// has stored chunks in embedding_chunks, enabling callers to skip re-embedding
// duplicate content (such as identical Mail copies across Gmail folders).
func (s *Store) HasContentChunks(ctx context.Context, indexID int64, workspaceID, contentHash string) (bool, error) {
	if indexID <= 0 || workspaceID == "" || contentHash == "" {
		return false, nil
	}
	var exists int
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT 1
		FROM embedding_chunks
		WHERE index_id = ? AND workspace_id = ? AND content_hash = ?
		LIMIT 1
	`, indexID, workspaceID, contentHash).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("embeddings: check existing content chunks: %w", err)
	}
	return true, nil
}

// LinkExistingContent attaches (workspaceID, kind, itemID) to already-stored
// chunks for (indexID, workspaceID, contentHash) without writing new vectors.
// Returns (true, nil) if chunks existed and the reference was upserted, or
// (false, nil) if no chunks exist for contentHash yet.
func (s *Store) LinkExistingContent(ctx context.Context, indexID int64, workspaceID string, kind ItemKind, itemID, contentHash string) (bool, error) {
	return s.linkExistingContentWithProfile(ctx, nil, indexID, workspaceID, kind, itemID, contentHash)
}

func (s *Store) linkExistingContentWithProfile(ctx context.Context, profile *ModelProfile, indexID int64, workspaceID string, kind ItemKind, itemID, contentHash string) (bool, error) {
	if !kind.Valid() {
		return false, fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	if indexID <= 0 || workspaceID == "" || itemID == "" || contentHash == "" {
		return false, errors.New("embeddings: indexID, workspaceID, itemID, and contentHash are required")
	}

	now := db.FormatTime(s.clock.Now())
	var linked bool
	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()
		idx, ok, err := queryIndexWhere(ctx, dbtx, "WHERE id = ?", indexID)
		if err != nil {
			return err
		}
		if !ok {
			return ErrIndexNotFound
		}
		if idx.Status == IndexStatusRetiring {
			return fmt.Errorf("%w: cannot write to retiring index %d", ErrInvalidIndexState, indexID)
		}
		if kind == ItemKindNote {
			eligible, err := isNoteEligibleTx(ctx, dbtx, workspaceID, itemID)
			if err != nil {
				return err
			}
			if !eligible {
				if err := PurgeItemsTx(ctx, dbtx, workspaceID, kind, []string{itemID}); err != nil {
					return err
				}
				linked = true
				return nil
			}
		} else if kind == ItemKindDrive {
			eligible, err := isDriveEligibleTx(ctx, dbtx, workspaceID, itemID)
			if err != nil {
				return err
			}
			if !eligible {
				if err := PurgeItemsTx(ctx, dbtx, workspaceID, kind, []string{itemID}); err != nil {
					return err
				}
				linked = true
				return nil
			}
		} else if kind == ItemKindMail {
			effectiveProfile := ResolveModelProfile(idx.Model)
			if profile != nil {
				effectiveProfile = *profile
			}
			state, err := isMailEligibleTx(ctx, dbtx, effectiveProfile, workspaceID, itemID, contentHash)
			if err != nil {
				return err
			}
			switch state {
			case mailIneligible:
				if err := PurgeItemsTx(ctx, dbtx, workspaceID, kind, []string{itemID}); err != nil {
					return err
				}
				linked = true
				return nil
			case mailContentMismatch:
				// Mail message text changed concurrently (for example, edited or
				// an archived_text=2 evicted HTML-only message had its
				// archive-fetched text_body cleared by opt-out purge); skip
				// attaching stale chunks without reviving purged vectors.
				linked = true
				return nil
			}
		}

		var exists int
		err = dbtx.QueryRowContext(ctx, `
			SELECT 1
			FROM embedding_chunks
			WHERE index_id = ? AND workspace_id = ? AND content_hash = ?
			LIMIT 1
		`, indexID, workspaceID, contentHash).Scan(&exists)
		if errors.Is(err, sql.ErrNoRows) {
			linked = false
			return nil
		}
		if err != nil {
			return fmt.Errorf("embeddings: check content chunks for link: %w", err)
		}

		if err := upsertItemRefTx(ctx, dbtx, indexID, workspaceID, kind, itemID, contentHash, now); err != nil {
			return err
		}
		linked = true
		return nil
	})
	return linked, err
}

// UpsertItemChunks stores content-addressed chunks and float32 vectors for
// (indexID, workspaceID, contentHash) if not already present, and points
// (indexID, workspaceID, kind, itemID) at contentHash. If the item previously
// pointed to a different contentHash that has no other references, the old
// chunks and their vec0 rows are removed in the same transaction.
func (s *Store) UpsertItemChunks(ctx context.Context, indexID int64, workspaceID string, kind ItemKind, itemID, contentHash string, chunks []ChunkInput) error {
	return s.upsertItemChunksWithProfile(ctx, nil, indexID, workspaceID, kind, itemID, contentHash, chunks)
}

func (s *Store) upsertItemChunksWithProfile(ctx context.Context, profile *ModelProfile, indexID int64, workspaceID string, kind ItemKind, itemID, contentHash string, chunks []ChunkInput) error {
	if !kind.Valid() {
		return fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	if indexID <= 0 || workspaceID == "" || itemID == "" || contentHash == "" {
		return errors.New("embeddings: indexID, workspaceID, itemID, and contentHash are required")
	}
	if len(chunks) == 0 {
		return errors.New("embeddings: at least one chunk is required")
	}
	seenChunkIdx := make(map[int]struct{}, len(chunks))
	for _, c := range chunks {
		if c.ChunkIndex < 0 {
			return fmt.Errorf("embeddings: chunk_index must be >= 0, got %d", c.ChunkIndex)
		}
		if _, dup := seenChunkIdx[c.ChunkIndex]; dup {
			return fmt.Errorf("embeddings: duplicate chunk_index %d", c.ChunkIndex)
		}
		seenChunkIdx[c.ChunkIndex] = struct{}{}
	}

	now := db.FormatTime(s.clock.Now())
	return s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()
		idx, ok, err := queryIndexWhere(ctx, dbtx, "WHERE id = ?", indexID)
		if err != nil {
			return err
		}
		if !ok {
			return ErrIndexNotFound
		}
		if idx.Status == IndexStatusRetiring {
			return fmt.Errorf("%w: cannot write to retiring index %d", ErrInvalidIndexState, indexID)
		}
		if err := validateVecTableName(idx.VecTableName); err != nil {
			return err
		}
		if kind == ItemKindNote {
			eligible, err := isNoteEligibleTx(ctx, dbtx, workspaceID, itemID)
			if err != nil {
				return err
			}
			if !eligible {
				// Note became ineligible (trashed or left Notes) while an
				// embedding call was in flight; ensure it remains purged
				// instead of writing stale vectors back.
				return PurgeItemsTx(ctx, dbtx, workspaceID, kind, []string{itemID})
			}
		} else if kind == ItemKindDrive {
			eligible, err := isDriveEligibleTx(ctx, dbtx, workspaceID, itemID)
			if err != nil {
				return err
			}
			if !eligible {
				// Drive item became ineligible (trashed, deleted, moved into
				// Notes, or cleared to empty/metadata-only body) while an
				// embedding call was in flight; ensure it remains purged
				// instead of writing stale vectors back.
				return PurgeItemsTx(ctx, dbtx, workspaceID, kind, []string{itemID})
			}
		} else if kind == ItemKindMail {
			effectiveProfile := ResolveModelProfile(idx.Model)
			if profile != nil {
				effectiveProfile = *profile
			}
			state, err := isMailEligibleTx(ctx, dbtx, effectiveProfile, workspaceID, itemID, contentHash)
			if err != nil {
				return err
			}
			switch state {
			case mailIneligible:
				// Mail message became ineligible (deleted, moved to Drafts,
				// marked is_draft=1, reset to body_fetched=0 by opt-out purge,
				// or cleared to empty text) while an embedding call was in
				// flight; ensure it remains purged instead of writing stale
				// vectors or excerpt_text back.
				return PurgeItemsTx(ctx, dbtx, workspaceID, kind, []string{itemID})
			case mailContentMismatch:
				// Mail message text changed concurrently (for example, edited or
				// an archived_text=2 evicted HTML-only message had its
				// archive-fetched text_body cleared by opt-out purge); skip
				// writing stale chunks and excerpt_text without reviving purged
				// vectors.
				return nil
			}
		}

		encoded := make([][]byte, len(chunks))
		for i, c := range chunks {
			blob, err := EncodeFloat32Vector(c.Vector, idx.Dimensions)
			if err != nil {
				return fmt.Errorf("embeddings: chunk %d: %w", c.ChunkIndex, err)
			}
			encoded[i] = blob
		}

		// Reuse existing content-addressed chunks if already stored for this
		// (index_id, workspace_id, content_hash).
		var existingCount int
		if err := dbtx.QueryRowContext(ctx, `
			SELECT COUNT(*)
			FROM embedding_chunks
			WHERE index_id = ? AND workspace_id = ? AND content_hash = ?
		`, indexID, workspaceID, contentHash).Scan(&existingCount); err != nil {
			return fmt.Errorf("embeddings: count existing chunks: %w", err)
		}

		if existingCount == 0 {
			insertVecSQL := fmt.Sprintf(
				"INSERT INTO %s (rowid, workspace_id, embedding) VALUES (?, ?, ?)",
				idx.VecTableName,
			)
			for i, c := range chunks {
				res, err := dbtx.ExecContext(ctx, `
					INSERT INTO embedding_chunks (
						index_id, workspace_id, content_hash, chunk_index,
						chunk_hash, excerpt_text, created_at
					)
					VALUES (?, ?, ?, ?, ?, ?, ?)
				`, indexID, workspaceID, contentHash, c.ChunkIndex, c.ChunkHash, c.ExcerptText, now)
				if err != nil {
					return fmt.Errorf("embeddings: insert chunk %d: %w", c.ChunkIndex, err)
				}
				rowID, err := res.LastInsertId()
				if err != nil {
					return fmt.Errorf("embeddings: read chunk_rowid: %w", err)
				}
				if _, err := dbtx.ExecContext(ctx, insertVecSQL, rowID, workspaceID, encoded[i]); err != nil {
					return fmt.Errorf("embeddings: insert vec0 row %d: %w", rowID, err)
				}
			}
		}

		return upsertItemRefTx(ctx, dbtx, indexID, workspaceID, kind, itemID, contentHash, now)
	})
}

func upsertItemRefTx(ctx context.Context, dbtx sqlcgen.DBTX, indexID int64, workspaceID string, kind ItemKind, itemID, contentHash, now string) error {
	var noteID, driveID, mailID any
	switch kind {
	case ItemKindNote:
		noteID = itemID
	case ItemKindDrive:
		driveID = itemID
	case ItemKindMail:
		mailID = itemID
	default:
		return fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}

	_, err := dbtx.ExecContext(ctx, `
		INSERT INTO embedding_item_refs (
			index_id, workspace_id, item_kind, item_id, content_hash,
			note_item_id, drive_item_id, mail_message_id, updated_at
		)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (index_id, workspace_id, item_kind, item_id)
		DO UPDATE SET
			content_hash = excluded.content_hash,
			updated_at = excluded.updated_at
	`, indexID, workspaceID, string(kind), itemID, contentHash, noteID, driveID, mailID, now)
	if err != nil {
		return fmt.Errorf("embeddings: upsert item ref (%s/%s): %w", kind, itemID, err)
	}
	return nil
}

// GetChunkVectorByHash looks up a previously stored float32 vector for
// (indexID, workspaceID, chunkHash) so incremental Note/Drive edits can reuse
// unchanged chunk vectors without re-calling the embedding model.
func (s *Store) GetChunkVectorByHash(ctx context.Context, indexID int64, workspaceID, chunkHash string) ([]float32, bool, error) {
	if indexID <= 0 || workspaceID == "" || chunkHash == "" {
		return nil, false, nil
	}

	var (
		vec   []float32
		found bool
	)
	err := s.db.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		idx, ok, err := queryIndexWhere(ctx, tx, "WHERE id = ?", indexID)
		if err != nil {
			return err
		}
		if !ok {
			return ErrIndexNotFound
		}
		if err := validateVecTableName(idx.VecTableName); err != nil {
			return err
		}

		var rowID int64
		err = tx.QueryRowContext(ctx, `
			SELECT chunk_rowid
			FROM embedding_chunks
			WHERE index_id = ? AND workspace_id = ? AND chunk_hash = ?
			LIMIT 1
		`, indexID, workspaceID, chunkHash).Scan(&rowID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("embeddings: lookup chunk by chunk_hash: %w", err)
		}

		var raw []byte
		err = tx.QueryRowContext(ctx,
			fmt.Sprintf("SELECT embedding FROM %s WHERE rowid = ?", idx.VecTableName),
			rowID,
		).Scan(&raw)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("embeddings: read vec0 embedding for rowid %d: %w", rowID, err)
		}

		decoded, err := DecodeFloat32Vector(raw)
		if err != nil {
			return err
		}
		vec = decoded
		found = true
		return nil
	})
	return vec, found, err
}

// GetItemRef reads one embedding_item_refs row if present.
func (s *Store) GetItemRef(ctx context.Context, indexID int64, workspaceID string, kind ItemKind, itemID string) (ItemRef, bool, error) {
	var (
		ref     ItemRef
		kindStr string
	)
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT index_id, workspace_id, item_kind, item_id, content_hash, updated_at
		FROM embedding_item_refs
		WHERE index_id = ? AND workspace_id = ? AND item_kind = ? AND item_id = ?
	`, indexID, workspaceID, string(kind), itemID).Scan(
		&ref.IndexID, &ref.WorkspaceID, &kindStr, &ref.ItemID, &ref.ContentHash, &ref.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return ItemRef{}, false, nil
	}
	if err != nil {
		return ItemRef{}, false, fmt.Errorf("embeddings: get item ref: %w", err)
	}
	ref.ItemKind = ItemKind(kindStr)
	return ref, true, nil
}

// ListChunksForContent returns all stored chunks for (indexID, workspaceID, contentHash)
// ordered by chunk_index ASC.
func (s *Store) ListChunksForContent(ctx context.Context, indexID int64, workspaceID, contentHash string) ([]StoredChunk, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT chunk_rowid, index_id, workspace_id, content_hash, chunk_index, chunk_hash, excerpt_text
		FROM embedding_chunks
		WHERE index_id = ? AND workspace_id = ? AND content_hash = ?
		ORDER BY chunk_index ASC
	`, indexID, workspaceID, contentHash)
	if err != nil {
		return nil, fmt.Errorf("embeddings: list chunks: %w", err)
	}
	defer rows.Close()

	out := make([]StoredChunk, 0)
	for rows.Next() {
		var c StoredChunk
		if err := rows.Scan(&c.ChunkRowID, &c.IndexID, &c.WorkspaceID, &c.ContentHash, &c.ChunkIndex, &c.ChunkHash, &c.ExcerptText); err != nil {
			return nil, fmt.Errorf("embeddings: scan chunk: %w", err)
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("embeddings: iterate chunks: %w", err)
	}
	return out, nil
}

// SearchVectors runs a strictly Workspace-partitioned k-NN cosine search on the
// reader pool, discards hits below the similarity floor, and joins surviving
// chunks back to their item references.
//
// When opts.ItemKind is set, vec0 is still partitioned by workspace_id (not
// item_kind), so SearchVectors progressively over-fetches up to
// MaxVectorSearchK until at least opts.K matching chunks of opts.ItemKind are
// found or the workspace's vectors are exhausted, then returns all item refs
// attached to those top opts.K matching chunks.
func (s *Store) SearchVectors(ctx context.Context, opts VectorSearchOptions) ([]VectorHit, error) {
	if opts.IndexID <= 0 {
		return nil, errors.New("embeddings: IndexID is required")
	}
	if opts.WorkspaceID == "" {
		return nil, errors.New("embeddings: WorkspaceID is required")
	}
	if opts.K <= 0 || opts.K > MaxVectorSearchK {
		return nil, fmt.Errorf("embeddings: K must be in [1, %d], got %d", MaxVectorSearchK, opts.K)
	}
	if opts.ItemKind != "" && !opts.ItemKind.Valid() {
		return nil, fmt.Errorf("%w: %q", ErrInvalidItemKind, opts.ItemKind)
	}
	if opts.SimilarityFloor != nil {
		if err := validateSimilarityFloor(*opts.SimilarityFloor); err != nil {
			return nil, err
		}
	}

	var hits []VectorHit
	err := s.db.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		idx, ok, err := queryIndexWhere(ctx, tx, "WHERE id = ?", opts.IndexID)
		if err != nil {
			return err
		}
		if !ok {
			return ErrIndexNotFound
		}
		if err := validateVecTableName(idx.VecTableName); err != nil {
			return err
		}

		queryBlob, err := EncodeFloat32Vector(opts.QueryVector, idx.Dimensions)
		if err != nil {
			return err
		}

		floor := idx.SimilarityFloor
		if opts.SimilarityFloor != nil {
			floor = *opts.SimilarityFloor
		}

		querySQL := fmt.Sprintf(`
			WITH knn AS (
				SELECT rowid, distance
				FROM %s
				WHERE workspace_id = ?
				  AND embedding MATCH ?
				  AND k = ?
			)
			SELECT knn.rowid, knn.distance,
			       COALESCE(c.content_hash, ''), COALESCE(c.chunk_index, 0), COALESCE(c.excerpt_text, ''),
			       COALESCE(r.item_kind, ''), COALESCE(r.item_id, '')
			FROM knn
			LEFT JOIN embedding_chunks AS c
			  ON c.chunk_rowid = knn.rowid
			 AND c.index_id = ?
			 AND c.workspace_id = ?
			LEFT JOIN embedding_item_refs AS r
			  ON r.index_id = c.index_id
			 AND r.workspace_id = c.workspace_id
			 AND r.content_hash = c.content_hash
			 AND (? = '' OR r.item_kind = ?)
			ORDER BY knn.distance ASC, knn.rowid ASC, r.item_kind ASC, r.item_id ASC
		`, idx.VecTableName)

		kindFilter := string(opts.ItemKind)
		fetchK := opts.K
		if kindFilter != "" && fetchK < MaxVectorSearchK {
			fetchK = min(opts.K*4, MaxVectorSearchK)
		}

		for {
			rows, err := tx.QueryContext(ctx, querySQL,
				opts.WorkspaceID, queryBlob, fetchK,
				opts.IndexID, opts.WorkspaceID,
				kindFilter, kindFilter,
			)
			if err != nil {
				return fmt.Errorf("embeddings: vec0 knn search: %w", err)
			}

			rawChunks := make(map[int64]struct{})
			matchedChunks := make(map[int64]struct{})
			batchHits := make([]VectorHit, 0)
			belowFloorReached := false

			for rows.Next() {
				var (
					h       VectorHit
					kindStr string
				)
				if err := rows.Scan(
					&h.ChunkRowID, &h.Distance, &h.ContentHash,
					&h.ChunkIndex, &h.ExcerptText, &kindStr, &h.ItemID,
				); err != nil {
					_ = rows.Close()
					return fmt.Errorf("embeddings: scan vector hit: %w", err)
				}
				rawChunks[h.ChunkRowID] = struct{}{}
				if math.IsNaN(h.Distance) || math.IsInf(h.Distance, 0) {
					continue
				}
				h.Similarity = 1.0 - h.Distance
				if h.Similarity < floor {
					belowFloorReached = true
					continue
				}
				if kindStr == "" || h.ItemID == "" {
					continue
				}
				if _, already := matchedChunks[h.ChunkRowID]; !already {
					if len(matchedChunks) >= opts.K {
						continue
					}
					matchedChunks[h.ChunkRowID] = struct{}{}
				}
				h.ItemKind = ItemKind(kindStr)
				batchHits = append(batchHits, h)
			}
			if err := rows.Err(); err != nil {
				_ = rows.Close()
				return fmt.Errorf("embeddings: iterate vector hits: %w", err)
			}
			if err := rows.Close(); err != nil {
				return fmt.Errorf("embeddings: close vector hits: %w", err)
			}

			hits = batchHits
			// Stop if: no kind filter, we found opts.K matching chunks, we already
			// passed the similarity floor (results are distance-ordered), vec0 had
			// fewer than fetchK rows left, or we reached MaxVectorSearchK.
			if kindFilter == "" ||
				len(matchedChunks) >= opts.K ||
				belowFloorReached ||
				len(rawChunks) < fetchK ||
				fetchK >= MaxVectorSearchK {
				return nil
			}
			fetchK = min(fetchK*2, MaxVectorSearchK)
		}
	})
	if err != nil {
		return nil, err
	}
	return hits, nil
}

// MarkDirtyTx upserts (workspaceID, kind, itemID) into embedding_dirty_items
// inside the caller's write transaction, atomically incrementing dirty_seq if
// the row already exists. Returns the resulting dirty_seq.
func MarkDirtyTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string, kind ItemKind, itemID string, now time.Time) (int64, error) {
	if !kind.Valid() {
		return 0, fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	if workspaceID == "" || itemID == "" {
		return 0, errors.New("embeddings: workspaceID and itemID are required")
	}

	ts := db.FormatTime(now)
	var seq int64
	err := dbtx.QueryRowContext(ctx, `
		INSERT INTO embedding_dirty_items (workspace_id, item_kind, item_id, dirty_seq, updated_at)
		VALUES (?, ?, ?, 1, ?)
		ON CONFLICT (workspace_id, item_kind, item_id)
		DO UPDATE SET
			dirty_seq = embedding_dirty_items.dirty_seq + 1,
			updated_at = excluded.updated_at
		RETURNING dirty_seq
	`, workspaceID, string(kind), itemID, ts).Scan(&seq)
	if err != nil {
		return 0, fmt.Errorf("embeddings: mark dirty (%s/%s): %w", kind, itemID, err)
	}
	return seq, nil
}

// MarkDirtyIfEnabledTx records a dirty item inside the caller's write
// transaction only when embedding_runtime_state.enabled = 1. When disabled,
// zero dirty rows are written and (0, false, nil) is returned.
func MarkDirtyIfEnabledTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string, kind ItemKind, itemID string, now time.Time) (int64, bool, error) {
	if !kind.Valid() {
		return 0, false, fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	if workspaceID == "" || itemID == "" {
		return 0, false, errors.New("embeddings: workspaceID and itemID are required")
	}

	var enabled int
	err := dbtx.QueryRowContext(ctx, "SELECT enabled FROM embedding_runtime_state WHERE id = 1").Scan(&enabled)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && enabled != 1) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("embeddings: check runtime enabled state: %w", err)
	}
	seq, err := MarkDirtyTx(ctx, dbtx, workspaceID, kind, itemID, now)
	if err != nil {
		return 0, false, err
	}
	return seq, true, nil
}

// MarkDirty upserts (workspaceID, kind, itemID) into embedding_dirty_items and
// returns its resulting dirty_seq.
func (s *Store) MarkDirty(ctx context.Context, workspaceID string, kind ItemKind, itemID string) (int64, error) {
	var seq int64
	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		seq, err = MarkDirtyTx(ctx, q.DB(), workspaceID, kind, itemID, s.clock.Now())
		return err
	})
	return seq, err
}

// MarkDirtyIfEnabled marks an item dirty only when embedding_runtime_state.enabled = 1.
func (s *Store) MarkDirtyIfEnabled(ctx context.Context, workspaceID string, kind ItemKind, itemID string) (int64, bool, error) {
	var (
		seq    int64
		marked bool
	)
	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		seq, marked, err = MarkDirtyIfEnabledTx(ctx, q.DB(), workspaceID, kind, itemID, s.clock.Now())
		return err
	})
	return seq, marked, err
}

// ListDirtyItems returns up to limit pending dirty items ordered oldest-first.
func (s *Store) ListDirtyItems(ctx context.Context, limit int) ([]DirtyItem, error) {
	return s.listDirtyItems(ctx, "", limit)
}

// ListDirtyItemsByKind returns up to limit pending dirty items of one ItemKind
// ordered oldest-first.
func (s *Store) ListDirtyItemsByKind(ctx context.Context, kind ItemKind, limit int) ([]DirtyItem, error) {
	if !kind.Valid() {
		return nil, fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	return s.listDirtyItems(ctx, kind, limit)
}

func (s *Store) listDirtyItems(ctx context.Context, kind ItemKind, limit int) ([]DirtyItem, error) {
	if limit <= 0 {
		limit = defaultDirtyLimit
	}
	var (
		rows *sql.Rows
		err  error
	)
	if kind == "" {
		rows, err = s.db.Reader().QueryContext(ctx, `
			SELECT workspace_id, item_kind, item_id, dirty_seq, updated_at
			FROM embedding_dirty_items
			ORDER BY updated_at ASC, workspace_id ASC, item_kind ASC, item_id ASC
			LIMIT ?
		`, limit)
	} else {
		rows, err = s.db.Reader().QueryContext(ctx, `
			SELECT workspace_id, item_kind, item_id, dirty_seq, updated_at
			FROM embedding_dirty_items
			WHERE item_kind = ?
			ORDER BY updated_at ASC, workspace_id ASC, item_kind ASC, item_id ASC
			LIMIT ?
		`, string(kind), limit)
	}
	if err != nil {
		return nil, fmt.Errorf("embeddings: list dirty items: %w", err)
	}
	defer rows.Close()

	out := make([]DirtyItem, 0)
	for rows.Next() {
		var (
			d       DirtyItem
			kindStr string
		)
		if err := rows.Scan(&d.WorkspaceID, &kindStr, &d.ItemID, &d.DirtySeq, &d.UpdatedAt); err != nil {
			return nil, fmt.Errorf("embeddings: scan dirty item: %w", err)
		}
		d.ItemKind = ItemKind(kindStr)
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("embeddings: iterate dirty items: %w", err)
	}
	return out, nil
}

// DirtyCompleteResult describes the outcome of Store.CompleteDirtyItem.
type DirtyCompleteResult int

const (
	// DirtyCompleteDeleted means the dirty row matched expectedSeq and was removed.
	DirtyCompleteDeleted DirtyCompleteResult = iota
	// DirtyCompleteRequeued means the dirty row still exists with a newer dirty_seq
	// because a concurrent edit arrived while expectedSeq was being processed.
	DirtyCompleteRequeued
	// DirtyCompleteMissing means the dirty row was already absent (for example,
	// concurrently removed by a purge, Trash/Drafts move, or cascade delete).
	DirtyCompleteMissing
)

// CompleteDirtyItem deletes a dirty item row only if its dirty_seq still equals
// expectedSeq, distinguishing whether the row was deleted, remains queued with
// a bumped dirty_seq, or was already gone (e.g. concurrently purged).
func (s *Store) CompleteDirtyItem(ctx context.Context, workspaceID string, kind ItemKind, itemID string, expectedSeq int64) (DirtyCompleteResult, error) {
	if !kind.Valid() {
		return DirtyCompleteMissing, fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	var outcome DirtyCompleteResult
	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()
		res, err := dbtx.ExecContext(ctx, `
			DELETE FROM embedding_dirty_items
			WHERE workspace_id = ?
			  AND item_kind = ?
			  AND item_id = ?
			  AND dirty_seq = ?
		`, workspaceID, string(kind), itemID, expectedSeq)
		if err != nil {
			return fmt.Errorf("embeddings: complete dirty item (%s/%s): %w", kind, itemID, err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("embeddings: complete dirty rows affected: %w", err)
		}
		if n > 0 {
			outcome = DirtyCompleteDeleted
			return nil
		}
		var exists int
		err = dbtx.QueryRowContext(ctx, `
			SELECT 1 FROM embedding_dirty_items
			WHERE workspace_id = ?
			  AND item_kind = ?
			  AND item_id = ?
			LIMIT 1
		`, workspaceID, string(kind), itemID).Scan(&exists)
		if errors.Is(err, sql.ErrNoRows) {
			outcome = DirtyCompleteMissing
			return nil
		}
		if err != nil {
			return fmt.Errorf("embeddings: check remaining dirty item (%s/%s): %w", kind, itemID, err)
		}
		outcome = DirtyCompleteRequeued
		return nil
	})
	return outcome, err
}

// DeferDirtyItem moves a pending dirty item to the back of the updated_at FIFO
// order without deleting it (and without overwriting a newer concurrent edit's
// timestamp if dirty_seq already advanced).
func (s *Store) DeferDirtyItem(ctx context.Context, workspaceID string, kind ItemKind, itemID string, expectedSeq int64) error {
	if !kind.Valid() {
		return fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	now := db.FormatTime(s.clock.Now())
	return s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
			UPDATE embedding_dirty_items
			SET updated_at = ?
			WHERE workspace_id = ?
			  AND item_kind = ?
			  AND item_id = ?
			  AND dirty_seq = ?
		`, now, workspaceID, string(kind), itemID, expectedSeq)
		if err != nil {
			return fmt.Errorf("embeddings: defer dirty item (%s/%s): %w", kind, itemID, err)
		}
		return nil
	})
}

// DrainDirtyBatch snapshots up to limit pending dirty items, invokes fn for
// each item, and removes the dirty row only if its dirty_seq has not advanced
// since the snapshot. When fn returns an error on a single item (and ctx is
// not cancelled), DrainDirtyBatch defers that item to the back of the FIFO
// queue so it cannot head-of-line block healthy items, continues draining the
// rest of the batch, and returns the joined errors alongside DrainResult.
func (s *Store) DrainDirtyBatch(ctx context.Context, limit int, fn func(ctx context.Context, item DirtyItem) error) (DrainResult, error) {
	items, err := s.ListDirtyItems(ctx, limit)
	if err != nil {
		return DrainResult{}, err
	}
	var (
		res  DrainResult
		errs []error
	)
	for _, item := range items {
		if ctxErr := ctx.Err(); ctxErr != nil {
			errs = append(errs, ctxErr)
			return res, errors.Join(errs...)
		}
		res.Attempted++
		if err := fn(ctx, item); err != nil {
			if ctx.Err() != nil {
				errs = append(errs, err)
				return res, errors.Join(errs...)
			}
			res.Failed++
			errs = append(errs, err)
			if deferErr := s.DeferDirtyItem(ctx, item.WorkspaceID, item.ItemKind, item.ItemID, item.DirtySeq); deferErr != nil {
				errs = append(errs, deferErr)
			}
			continue
		}
		state, err := s.CompleteDirtyItem(ctx, item.WorkspaceID, item.ItemKind, item.ItemID, item.DirtySeq)
		if err != nil {
			errs = append(errs, err)
			return res, errors.Join(errs...)
		}
		switch state {
		case DirtyCompleteDeleted:
			res.Completed++
		case DirtyCompleteRequeued:
			res.Requeued++
		case DirtyCompleteMissing:
			// Concurrently purged/deleted; do not count as Requeued.
			res.Completed++
		}
	}
	return res, errors.Join(errs...)
}

// PurgeItemsTx explicitly removes embedding_item_refs, pending
// embedding_dirty_items, and any newly unreferenced embedding_chunks (which
// triggers vec0 row deletion) for arbitrary itemIDs inside the caller's write
// transaction. It always runs regardless of whether embeddings are currently
// enabled, making it safe for deleteDriveFTSTx, Note Trash/folder moves,
// Storage Backend rebinds, and Mail archive opt-out purges.
func PurgeItemsTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string, kind ItemKind, itemIDs []string) error {
	if !kind.Valid() {
		return fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	if workspaceID == "" {
		return errors.New("embeddings: workspaceID is required")
	}
	deduped := deduplicateNonEmptyStrings(itemIDs)
	if len(deduped) == 0 {
		return nil
	}

	type hashKey struct {
		indexID     int64
		contentHash string
	}

	for start := 0; start < len(deduped); start += purgeBatchSize {
		end := min(start+purgeBatchSize, len(deduped))
		batch := deduped[start:end]
		placeholders := strings.Repeat("?,", len(batch)-1) + "?"

		args := make([]any, 0, 2+len(batch))
		args = append(args, workspaceID, string(kind))
		for _, id := range batch {
			args = append(args, id)
		}

		// Record affected (index_id, content_hash) pairs before deleting refs so
		// we can also run an explicit unreferenced-chunk cleanup pass.
		rows, err := dbtx.QueryContext(ctx, fmt.Sprintf(`
			SELECT DISTINCT index_id, content_hash
			FROM embedding_item_refs
			WHERE workspace_id = ?
			  AND item_kind = ?
			  AND item_id IN (%s)
		`, placeholders), args...)
		if err != nil {
			return fmt.Errorf("embeddings: query item refs for purge: %w", err)
		}
		var affected []hashKey
		for rows.Next() {
			var hk hashKey
			if err := rows.Scan(&hk.indexID, &hk.contentHash); err != nil {
				_ = rows.Close()
				return fmt.Errorf("embeddings: scan affected hash for purge: %w", err)
			}
			affected = append(affected, hk)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return fmt.Errorf("embeddings: iterate affected hashes for purge: %w", err)
		}
		if err := rows.Close(); err != nil {
			return fmt.Errorf("embeddings: close affected hashes for purge: %w", err)
		}

		if _, err := dbtx.ExecContext(ctx, fmt.Sprintf(`
			DELETE FROM embedding_item_refs
			WHERE workspace_id = ?
			  AND item_kind = ?
			  AND item_id IN (%s)
		`, placeholders), args...); err != nil {
			return fmt.Errorf("embeddings: delete item refs for purge: %w", err)
		}

		if _, err := dbtx.ExecContext(ctx, fmt.Sprintf(`
			DELETE FROM embedding_dirty_items
			WHERE workspace_id = ?
			  AND item_kind = ?
			  AND item_id IN (%s)
		`, placeholders), args...); err != nil {
			return fmt.Errorf("embeddings: delete dirty items for purge: %w", err)
		}

		// Defense-in-depth: the AFTER DELETE trigger on embedding_item_refs
		// already removes unreferenced chunks (and fires the vec0 trigger), but
		// explicitly deleting any still-unreferenced chunks guarantees cleanup
		// even if a caller purged outside normal trigger paths.
		for _, hk := range affected {
			if _, err := dbtx.ExecContext(ctx, `
				DELETE FROM embedding_chunks
				WHERE index_id = ?
				  AND workspace_id = ?
				  AND content_hash = ?
				  AND NOT EXISTS (
				      SELECT 1 FROM embedding_item_refs
				      WHERE index_id = ?
				        AND workspace_id = ?
				        AND content_hash = ?
				  )
			`, hk.indexID, workspaceID, hk.contentHash, hk.indexID, workspaceID, hk.contentHash); err != nil {
				return fmt.Errorf("embeddings: purge unreferenced chunks: %w", err)
			}
		}
	}
	return nil
}

// PurgeItems removes embedding_item_refs, pending embedding_dirty_items, and
// unreferenced chunks/vectors for arbitrary itemIDs in workspaceID regardless
// of whether embeddings are currently enabled.
func (s *Store) PurgeItems(ctx context.Context, workspaceID string, kind ItemKind, itemIDs []string) error {
	return s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return PurgeItemsTx(ctx, q.DB(), workspaceID, kind, itemIDs)
	})
}

// PurgeWorkspaceTx removes all embedding_item_refs, embedding_dirty_items, and
// embedding_chunks (and via per-index triggers, vec0 rows) for workspaceID
// regardless of whether embeddings are currently enabled.
func PurgeWorkspaceTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string) error {
	if workspaceID == "" {
		return errors.New("embeddings: workspaceID is required")
	}
	if _, err := dbtx.ExecContext(ctx, "DELETE FROM embedding_item_refs WHERE workspace_id = ?", workspaceID); err != nil {
		return fmt.Errorf("embeddings: purge workspace item refs: %w", err)
	}
	if _, err := dbtx.ExecContext(ctx, "DELETE FROM embedding_dirty_items WHERE workspace_id = ?", workspaceID); err != nil {
		return fmt.Errorf("embeddings: purge workspace dirty items: %w", err)
	}
	if _, err := dbtx.ExecContext(ctx, "DELETE FROM embedding_chunks WHERE workspace_id = ?", workspaceID); err != nil {
		return fmt.Errorf("embeddings: purge workspace chunks: %w", err)
	}
	return nil
}

// PurgeWorkspace removes all embedding references, dirty items, chunks, and
// vec0 rows for workspaceID regardless of whether embeddings are enabled.
func (s *Store) PurgeWorkspace(ctx context.Context, workspaceID string) error {
	return s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return PurgeWorkspaceTx(ctx, q.DB(), workspaceID)
	})
}

const resetKindBatchSize = 200

// ResetKindEmbeddings deletes embedding_item_refs (cascading via triggers to
// unreferenced embedding_chunks and embedding_vec_<id> rows) and pending
// embedding_dirty_items for kind in bounded write transactions, honoring
// cooperative cancellation via shouldStop and ctx.Err(). It also rewinds any
// incomplete embeddings.backfill job checkpoints so the next backfill scans
// kind from the beginning. Workspaces listed in excludeWorkspaces are left
// untouched (for example when a Workspace's storage is temporarily unavailable
// during search reindex). Returns the number of embedding_item_refs rows cleared.
func (s *Store) ResetKindEmbeddings(ctx context.Context, kind ItemKind, excludeWorkspaces []string, shouldStop func() bool) (int64, error) {
	if !kind.Valid() {
		return 0, fmt.Errorf("%w: %q", ErrInvalidItemKind, kind)
	}
	excluded := deduplicateNonEmptyStrings(excludeWorkspaces)
	var excludeClause string
	var excludedJSON string
	if len(excluded) > 0 {
		raw, err := json.Marshal(excluded)
		if err != nil {
			return 0, fmt.Errorf("embeddings: marshal excluded workspaces: %w", err)
		}
		excludedJSON = string(raw)
		excludeClause = " AND workspace_id NOT IN (SELECT value FROM json_each(?))"
	}

	var cleared int64
	for {
		if shouldStop != nil && shouldStop() {
			if cleared > 0 && ctx.Err() == nil {
				_ = s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
					return rewindBackfillCheckpointTx(ctx, q.DB(), kind)
				})
			}
			return cleared, db.ErrSearchReindexCancelled
		}
		if err := ctx.Err(); err != nil {
			return cleared, err
		}

		var batchDeleted int64
		if err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if shouldStop != nil && shouldStop() {
				return db.ErrSearchReindexCancelled
			}
			dbtx := q.DB()
			args := []any{string(kind)}
			if excludedJSON != "" {
				args = append(args, excludedJSON)
			}
			args = append(args, resetKindBatchSize)

			res, err := dbtx.ExecContext(ctx, fmt.Sprintf(`
				DELETE FROM embedding_item_refs
				WHERE rowid IN (
					SELECT rowid FROM embedding_item_refs
					WHERE item_kind = ?%s
					ORDER BY rowid
					LIMIT ?
				)
			`, excludeClause), args...)
			if err != nil {
				return fmt.Errorf("embeddings: reset %s item refs: %w", kind, err)
			}
			n, err := res.RowsAffected()
			if err != nil {
				return fmt.Errorf("embeddings: count reset %s item refs: %w", kind, err)
			}
			batchDeleted = n
			return nil
		}); err != nil {
			if errors.Is(err, db.ErrSearchReindexCancelled) && cleared > 0 && ctx.Err() == nil {
				_ = s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
					return rewindBackfillCheckpointTx(ctx, q.DB(), kind)
				})
			}
			return cleared, err
		}
		cleared += batchDeleted
		if batchDeleted < resetKindBatchSize {
			break
		}
	}

	if shouldStop != nil && shouldStop() {
		if cleared > 0 && ctx.Err() == nil {
			_ = s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return rewindBackfillCheckpointTx(ctx, q.DB(), kind)
			})
		}
		return cleared, db.ErrSearchReindexCancelled
	}
	if err := ctx.Err(); err != nil {
		return cleared, err
	}

	if err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if shouldStop != nil && shouldStop() {
			return db.ErrSearchReindexCancelled
		}
		dbtx := q.DB()
		args := []any{string(kind)}
		if excludedJSON != "" {
			args = append(args, excludedJSON)
		}
		if _, err := dbtx.ExecContext(ctx, fmt.Sprintf(`
			DELETE FROM embedding_dirty_items
			WHERE item_kind = ?%s
		`, excludeClause), args...); err != nil {
			return fmt.Errorf("embeddings: reset %s dirty items: %w", kind, err)
		}
		return rewindBackfillCheckpointTx(ctx, dbtx, kind)
	}); err != nil {
		if errors.Is(err, db.ErrSearchReindexCancelled) && cleared > 0 && ctx.Err() == nil {
			_ = s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return rewindBackfillCheckpointTx(ctx, q.DB(), kind)
			})
		}
		return cleared, err
	}
	return cleared, nil
}

func rewindBackfillCheckpointTx(ctx context.Context, dbtx sqlcgen.DBTX, kind ItemKind) error {
	rows, err := dbtx.QueryContext(ctx, `
		SELECT id, status, COALESCE(progress_json, '')
		FROM jobs
		WHERE kind = ?
		  AND (
		      status IN ('queued', 'running')
		      OR (progress_json IS NOT NULL AND progress_json <> '')
		  )
	`, JobKindBackfill)
	if err != nil {
		return fmt.Errorf("embeddings: query backfill checkpoints to rewind: %w", err)
	}
	type pendingUpdate struct {
		id  string
		raw string
	}
	var updates []pendingUpdate
	for rows.Next() {
		var jobID, status, raw string
		if err := rows.Scan(&jobID, &status, &raw); err != nil {
			_ = rows.Close()
			return fmt.Errorf("embeddings: scan backfill checkpoint: %w", err)
		}
		var cp BackfillCheckpoint
		if raw != "" {
			if err := json.Unmarshal([]byte(raw), &cp); err != nil {
				continue
			}
			if cp.Done {
				continue
			}
		} else if status != "queued" && status != "running" {
			continue
		}

		changed := false
		if idx := slices.Index(cp.CompletedKinds, kind); idx >= 0 {
			cp.CompletedKinds = slices.Delete(cp.CompletedKinds, idx, idx+1)
			changed = true
		}
		if cp.CurrentKind == kind {
			cp.CurrentKind = ""
			cp.Cursor = BackfillCursor{}
			changed = true
		}
		// For active (queued/running) backfill jobs, always bump RewindSeq and
		// record kind in RewoundKinds so an in-flight slice's saveBackfillCheckpoint
		// detects the concurrent reset and defers instead of overwriting or completing.
		if status == "queued" || status == "running" {
			cp.RewindSeq++
			if !slices.Contains(cp.RewoundKinds, kind) {
				cp.RewoundKinds = append(cp.RewoundKinds, kind)
			}
			changed = true
		}
		if !changed {
			continue
		}
		encoded, err := json.Marshal(cp)
		if err != nil {
			_ = rows.Close()
			return fmt.Errorf("embeddings: marshal rewound backfill checkpoint: %w", err)
		}
		updates = append(updates, pendingUpdate{id: jobID, raw: string(encoded)})
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return fmt.Errorf("embeddings: iterate backfill checkpoints: %w", err)
	}
	if err := rows.Close(); err != nil {
		return fmt.Errorf("embeddings: close backfill checkpoints: %w", err)
	}
	for _, u := range updates {
		if _, err := dbtx.ExecContext(ctx, `UPDATE jobs SET progress_json = ? WHERE id = ?`, u.raw, u.id); err != nil {
			return fmt.Errorf("embeddings: update rewound backfill checkpoint: %w", err)
		}
	}
	return nil
}

// SweepOrphans deletes Note item references no longer in eligible_notes,
// removes any unreferenced embedding_chunks rows, removes any stray vec0 rows
// that have no matching embedding_chunks row, drops any stray
// embedding_vec_<id> virtual tables whose index row no longer exists, and
// deletes orphaned dirty rows.
func (s *Store) SweepOrphans(ctx context.Context) (OrphanSweepResult, error) {
	var result OrphanSweepResult
	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()

		// 0. Delete Note embedding_item_refs whose Note is no longer in
		// eligible_notes (for example moved to Trash, moved out of an active
		// Note Folder, or after a Note Folder ceased to be active), while
		// preserving rows for Notes currently inside the transient
		// missing-item grace window (missing_since <> 0) just like notes_fts.
		// The AFTER DELETE trigger on embedding_item_refs cleans up newly
		// unreferenced embedding_chunks and their vec0 rows.
		refRes, err := dbtx.ExecContext(ctx, `
			DELETE FROM embedding_item_refs
			WHERE item_kind = 'note'
			  AND NOT EXISTS (
				SELECT 1 FROM eligible_notes e
				WHERE e.workspace_id = embedding_item_refs.workspace_id
				  AND e.item_id = embedding_item_refs.item_id
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM drive_items d
				WHERE d.workspace_id = embedding_item_refs.workspace_id
				  AND d.id = embedding_item_refs.item_id
				  AND d.missing_since <> 0
			  )
		`)
		if err != nil {
			return fmt.Errorf("embeddings: sweep ineligible note item refs: %w", err)
		}
		if n, err := refRes.RowsAffected(); err == nil {
			result.DeletedItemRefs = n
		}

		// 0b. Delete Drive embedding_item_refs whose canonical Drive file is no
		// longer eligible (deleted, trashed, external_tool, moved into active
		// Notes, or reduced to an empty/metadata-only drive_fts body), while
		// preserving rows for files inside the transient missing-item grace
		// window (missing_since <> 0) just like Notes.
		driveRefRes, err := dbtx.ExecContext(ctx, `
			DELETE FROM embedding_item_refs
			WHERE item_kind = 'drive'
			  AND NOT EXISTS (
				SELECT 1 FROM drive_items d
				WHERE d.workspace_id = embedding_item_refs.workspace_id
				  AND d.id = embedding_item_refs.item_id
				  AND d.kind = 'file'
				  AND d.classification IN ('visible', 'hidden')
				  AND (d.rel_path < '.trash/' OR d.rel_path >= '.trash0')
				  AND (
					d.missing_since <> 0
					OR (
						NOT EXISTS (
							SELECT 1 FROM eligible_notes e
							WHERE e.workspace_id = d.workspace_id
							  AND e.item_id = d.id
						)
						AND NOT EXISTS (
							SELECT 1
							FROM drive_fts_entries fe
							JOIN drive_fts f ON f.rowid = fe.fts_rowid
							WHERE fe.workspace_id = d.workspace_id
							  AND fe.item_id = d.id
							  AND (f.body_text IS NULL OR trim(f.body_text, ' ' || char(9) || char(10) || char(13)) = '')
						)
					)
				  )
			  )
		`)
		if err != nil {
			return fmt.Errorf("embeddings: sweep ineligible drive item refs: %w", err)
		}
		if n, err := driveRefRes.RowsAffected(); err == nil {
			result.DeletedItemRefs += n
		}

		// 0c. Delete Mail embedding_item_refs whose message no longer exists,
		// has body_fetched = 0, is a draft (is_draft <> 0), or resides in a
		// Drafts folder (f.role = 'drafts'). The AFTER DELETE trigger on
		// embedding_item_refs (and step 1 below) removes newly unreferenced
		// chunks and their vec0 rows.
		mailRefRes, err := dbtx.ExecContext(ctx, `
			DELETE FROM embedding_item_refs
			WHERE item_kind = 'mail'
			  AND NOT EXISTS (
				SELECT 1
				FROM mail_messages m
				JOIN mail_folders f
				  ON f.id = m.folder_id
				 AND f.workspace_id = m.workspace_id
				WHERE m.workspace_id = embedding_item_refs.workspace_id
				  AND m.id = embedding_item_refs.item_id
				  AND m.body_fetched = 1
				  AND m.is_draft = 0
				  AND f.role <> 'drafts'
			  )
		`)
		if err != nil {
			return fmt.Errorf("embeddings: sweep ineligible mail item refs: %w", err)
		}
		if n, err := mailRefRes.RowsAffected(); err == nil {
			result.DeletedItemRefs += n
		}

		// 1. Delete unreferenced embedding_chunks rows (triggers clean up vec0 rows).
		res, err := dbtx.ExecContext(ctx, `
			DELETE FROM embedding_chunks
			WHERE NOT EXISTS (
				SELECT 1 FROM embedding_item_refs r
				WHERE r.index_id = embedding_chunks.index_id
				  AND r.workspace_id = embedding_chunks.workspace_id
				  AND r.content_hash = embedding_chunks.content_hash
			)
		`)
		if err != nil {
			return fmt.Errorf("embeddings: sweep unreferenced chunks: %w", err)
		}
		if n, err := res.RowsAffected(); err == nil {
			result.DeletedChunks = n
		}

		// 2. Load known indexes and sweep stray vec0 rows in each live vec0 table.
		indexes, err := listIndexesTx(ctx, dbtx)
		if err != nil {
			return err
		}
		knownTables := make(map[string]struct{}, len(indexes))
		knownTriggers := make(map[string]struct{}, len(indexes))
		for _, idx := range indexes {
			if err := validateVecTableName(idx.VecTableName); err != nil {
				continue
			}
			knownTables[idx.VecTableName] = struct{}{}
			knownTriggers[chunkAfterDeleteTriggerName(idx.ID)] = struct{}{}

			exists, err := tableExistsTx(ctx, dbtx, idx.VecTableName)
			if err != nil {
				return err
			}
			if !exists {
				continue
			}

			rows, err := dbtx.QueryContext(ctx, fmt.Sprintf(`
				SELECT v.rowid
				FROM %s AS v
				LEFT JOIN embedding_chunks AS c
				  ON c.chunk_rowid = v.rowid
				 AND c.index_id = ?
				WHERE c.chunk_rowid IS NULL
			`, idx.VecTableName), idx.ID)
			if err != nil {
				return fmt.Errorf("embeddings: scan orphan vec0 rows in %s: %w", idx.VecTableName, err)
			}
			var orphanRowIDs []int64
			for rows.Next() {
				var rowID int64
				if err := rows.Scan(&rowID); err != nil {
					_ = rows.Close()
					return fmt.Errorf("embeddings: scan orphan rowid in %s: %w", idx.VecTableName, err)
				}
				orphanRowIDs = append(orphanRowIDs, rowID)
			}
			if err := rows.Err(); err != nil {
				_ = rows.Close()
				return fmt.Errorf("embeddings: iterate orphan rowids in %s: %w", idx.VecTableName, err)
			}
			if err := rows.Close(); err != nil {
				return fmt.Errorf("embeddings: close orphan rowids in %s: %w", idx.VecTableName, err)
			}

			deleteVecSQL := fmt.Sprintf("DELETE FROM %s WHERE rowid = ?", idx.VecTableName)
			for _, rowID := range orphanRowIDs {
				if _, err := dbtx.ExecContext(ctx, deleteVecSQL, rowID); err != nil {
					return fmt.Errorf("embeddings: delete orphan vec0 rowid %d in %s: %w", rowID, idx.VecTableName, err)
				}
				result.DeletedVectors++
			}
		}

		// 3. Drop any stray embedding_vec_<id> virtual tables with no index row.
		tblRows, err := dbtx.QueryContext(ctx, `
			SELECT name
			FROM sqlite_master
			WHERE type = 'table'
			  AND name LIKE 'embedding_vec_%'
		`)
		if err != nil {
			return fmt.Errorf("embeddings: list vec0 tables for orphan sweep: %w", err)
		}
		var strayTables []string
		for tblRows.Next() {
			var name string
			if err := tblRows.Scan(&name); err != nil {
				_ = tblRows.Close()
				return fmt.Errorf("embeddings: scan vec0 table name: %w", err)
			}
			if !vecTableNamePattern.MatchString(name) {
				continue
			}
			if _, ok := knownTables[name]; !ok {
				strayTables = append(strayTables, name)
			}
		}
		if err := tblRows.Err(); err != nil {
			_ = tblRows.Close()
			return fmt.Errorf("embeddings: iterate vec0 tables: %w", err)
		}
		if err := tblRows.Close(); err != nil {
			return fmt.Errorf("embeddings: close vec0 table scan: %w", err)
		}

		for _, name := range strayTables {
			idStr := strings.TrimPrefix(name, vecTablePrefix)
			if indexID, err := strconv.ParseInt(idStr, 10, 64); err == nil && indexID > 0 {
				if _, err := dbtx.ExecContext(ctx, fmt.Sprintf("DROP TRIGGER IF EXISTS %s", chunkAfterDeleteTriggerName(indexID))); err != nil {
					return fmt.Errorf("embeddings: drop stray trigger for %s: %w", name, err)
				}
			}
			if _, err := dbtx.ExecContext(ctx, fmt.Sprintf("DROP TABLE IF EXISTS %s", name)); err != nil {
				return fmt.Errorf("embeddings: drop stray vec0 table %s: %w", name, err)
			}
			result.DroppedTables++
		}

		// 4. Drop any stray per-index chunk triggers whose index row no longer exists.
		trgRows, err := dbtx.QueryContext(ctx, `
			SELECT name
			FROM sqlite_master
			WHERE type = 'trigger'
			  AND name LIKE 'embedding_chunks_after_delete_%'
		`)
		if err != nil {
			return fmt.Errorf("embeddings: list chunk triggers for orphan sweep: %w", err)
		}
		var strayTriggers []string
		for trgRows.Next() {
			var name string
			if err := trgRows.Scan(&name); err != nil {
				_ = trgRows.Close()
				return fmt.Errorf("embeddings: scan chunk trigger name: %w", err)
			}
			if !chunkTriggerNamePattern.MatchString(name) {
				continue
			}
			if _, ok := knownTriggers[name]; !ok {
				strayTriggers = append(strayTriggers, name)
			}
		}
		if err := trgRows.Err(); err != nil {
			_ = trgRows.Close()
			return fmt.Errorf("embeddings: iterate chunk triggers: %w", err)
		}
		if err := trgRows.Close(); err != nil {
			return fmt.Errorf("embeddings: close chunk trigger scan: %w", err)
		}
		for _, name := range strayTriggers {
			if _, err := dbtx.ExecContext(ctx, fmt.Sprintf("DROP TRIGGER IF EXISTS %s", name)); err != nil {
				return fmt.Errorf("embeddings: drop stray trigger %s: %w", name, err)
			}
		}

		// 5. Delete dirty rows whose canonical Note is no longer in
		// eligible_notes (outside the transient missing-item grace window) or
		// whose Drive/Mail row no longer exists.
		dirtyRes, err := dbtx.ExecContext(ctx, `
			DELETE FROM embedding_dirty_items
			WHERE (item_kind = 'note' AND NOT EXISTS (
				SELECT 1 FROM eligible_notes e
				WHERE e.workspace_id = embedding_dirty_items.workspace_id
				  AND e.item_id = embedding_dirty_items.item_id
			) AND NOT EXISTS (
				SELECT 1 FROM drive_items d
				WHERE d.workspace_id = embedding_dirty_items.workspace_id
				  AND d.id = embedding_dirty_items.item_id
				  AND d.missing_since <> 0
			))
			OR (item_kind = 'drive' AND NOT EXISTS (
				SELECT 1 FROM drive_items d
				WHERE d.workspace_id = embedding_dirty_items.workspace_id
				  AND d.id = embedding_dirty_items.item_id
				  AND d.kind = 'file'
				  AND d.classification IN ('visible', 'hidden')
				  AND (d.rel_path < '.trash/' OR d.rel_path >= '.trash0')
				  AND (
					d.missing_since <> 0
					OR (
						NOT EXISTS (
							SELECT 1 FROM eligible_notes e
							WHERE e.workspace_id = d.workspace_id
							  AND e.item_id = d.id
						)
						AND NOT EXISTS (
							SELECT 1
							FROM drive_fts_entries fe
							JOIN drive_fts f ON f.rowid = fe.fts_rowid
							WHERE fe.workspace_id = d.workspace_id
							  AND fe.item_id = d.id
							  AND (f.body_text IS NULL OR trim(f.body_text, ' ' || char(9) || char(10) || char(13)) = '')
						)
					)
				  )
			))
			OR (item_kind = 'mail' AND NOT EXISTS (
				SELECT 1
				FROM mail_messages m
				JOIN mail_folders f
				  ON f.id = m.folder_id
				 AND f.workspace_id = m.workspace_id
				WHERE m.workspace_id = embedding_dirty_items.workspace_id
				  AND m.id = embedding_dirty_items.item_id
				  AND m.body_fetched = 1
				  AND m.is_draft = 0
				  AND f.role <> 'drafts'
			))
		`)
		if err != nil {
			return fmt.Errorf("embeddings: sweep orphan dirty items: %w", err)
		}
		if n, err := dirtyRes.RowsAffected(); err == nil {
			result.DeletedDirtyItems = n
		}
		return nil
	})
	return result, err
}

func isNoteEligibleTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID, itemID string) (bool, error) {
	var found int
	err := dbtx.QueryRowContext(ctx,
		`SELECT 1 FROM eligible_notes WHERE workspace_id = ? AND item_id = ? LIMIT 1`,
		workspaceID, itemID,
	).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("embeddings: verify note eligibility: %w", err)
	}
	return true, nil
}

func isDriveEligibleTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID, itemID string) (bool, error) {
	var found int
	err := dbtx.QueryRowContext(ctx, `
		SELECT 1
		FROM drive_items AS d
		WHERE d.workspace_id = ?
		  AND d.id = ?
		  AND d.kind = 'file'
		  AND d.classification IN ('visible', 'hidden')
		  AND d.missing_since = 0
		  AND (d.rel_path < '.trash/' OR d.rel_path >= '.trash0')
		  AND NOT EXISTS (
			SELECT 1 FROM eligible_notes AS e
			WHERE e.workspace_id = d.workspace_id
			  AND e.item_id = d.id
		  )
		  AND NOT EXISTS (
			SELECT 1
			FROM drive_fts_entries AS fe
			JOIN drive_fts AS f ON f.rowid = fe.fts_rowid
			WHERE fe.workspace_id = d.workspace_id
			  AND fe.item_id = d.id
			  AND (f.body_text IS NULL OR trim(f.body_text, ' ' || char(9) || char(10) || char(13)) = '')
		  )
		LIMIT 1
	`, workspaceID, itemID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("embeddings: verify drive eligibility: %w", err)
	}
	return true, nil
}

type mailEligibility int

const (
	mailEligibleMatch mailEligibility = iota
	mailIneligible
	mailContentMismatch
)

func isMailEligibleTx(ctx context.Context, dbtx sqlcgen.DBTX, profile ModelProfile, workspaceID, itemID, expectedContentHash string) (mailEligibility, error) {
	var (
		subject     string
		textBody    string
		snippet     string
		bodyFetched int64
		isDraft     int64
		folderRole  string
	)
	err := dbtx.QueryRowContext(ctx, `
		SELECT m.subject, m.text_body, m.snippet, m.body_fetched, m.is_draft, f.role
		FROM mail_messages AS m
		JOIN mail_folders AS f
		  ON f.id = m.folder_id
		 AND f.workspace_id = m.workspace_id
		WHERE m.workspace_id = ?
		  AND m.id = ?
		LIMIT 1
	`, workspaceID, itemID).Scan(&subject, &textBody, &snippet, &bodyFetched, &isDraft, &folderRole)
	if errors.Is(err, sql.ErrNoRows) {
		return mailIneligible, nil
	}
	if err != nil {
		return mailIneligible, fmt.Errorf("embeddings: verify mail eligibility: %w", err)
	}
	if bodyFetched == 0 || isDraft != 0 || folderRole == "drafts" {
		return mailIneligible, nil
	}
	currentHash, ok := MailContentHashForProfile(profile, subject, textBody, snippet)
	if !ok {
		return mailIneligible, nil
	}
	if currentHash != expectedContentHash {
		return mailContentMismatch, nil
	}
	return mailEligibleMatch, nil
}

func tableExistsTx(ctx context.Context, dbtx sqlcgen.DBTX, name string) (bool, error) {
	var found int
	err := dbtx.QueryRowContext(ctx,
		"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		name,
	).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("embeddings: check table %s existence: %w", name, err)
	}
	return true, nil
}

func listIndexesTx(ctx context.Context, dbtx sqlcgen.DBTX) ([]Index, error) {
	rows, err := dbtx.QueryContext(ctx, `
		SELECT id, model, dimensions, quantization, vec_table_name,
		       similarity_floor, status, created_at, updated_at, activated_at
		FROM embedding_indexes
		ORDER BY id ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("embeddings: list indexes: %w", err)
	}
	defer rows.Close()

	out := make([]Index, 0)
	for rows.Next() {
		idx, err := scanIndex(rows)
		if err != nil {
			return nil, fmt.Errorf("embeddings: scan index: %w", err)
		}
		out = append(out, idx)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("embeddings: iterate indexes: %w", err)
	}
	return out, nil
}

type indexScanner interface {
	Scan(dest ...any) error
}

func scanIndex(sc indexScanner) (Index, error) {
	var (
		idx    Index
		status string
	)
	if err := sc.Scan(
		&idx.ID, &idx.Model, &idx.Dimensions, &idx.Quantization, &idx.VecTableName,
		&idx.SimilarityFloor, &status, &idx.CreatedAt, &idx.UpdatedAt, &idx.ActivatedAt,
	); err != nil {
		return Index{}, err
	}
	idx.Status = IndexStatus(status)
	return idx, nil
}

func queryIndexWhere(ctx context.Context, dbtx sqlcgen.DBTX, whereClause string, args ...any) (Index, bool, error) {
	row := dbtx.QueryRowContext(ctx, `
		SELECT id, model, dimensions, quantization, vec_table_name,
		       similarity_floor, status, created_at, updated_at, activated_at
		FROM embedding_indexes
	`+" "+whereClause, args...)
	idx, err := scanIndex(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Index{}, false, nil
	}
	if err != nil {
		return Index{}, false, fmt.Errorf("embeddings: query index: %w", err)
	}
	return idx, true, nil
}

// ClearAllVectors purges every embedding index generation, its vec0 virtual
// table and cleanup trigger, and all rows from embedding_dirty_items,
// embedding_item_refs, embedding_chunks, and embedding_indexes inside a single
// write transaction so subsequent VACUUM or backups reclaim vector storage.
// Active embedding jobs should be cancelled before calling ClearAllVectors.
func (s *Store) ClearAllVectors(ctx context.Context) (ClearVectorsResult, error) {
	now := db.FormatTime(s.clock.Now())
	var result ClearVectorsResult

	err := s.db.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		dbtx := q.DB()
		exists, err := tableExistsTx(ctx, dbtx, "embedding_indexes")
		if err != nil {
			return err
		}
		if !exists {
			return nil
		}

		// 1. Drop all per-index chunk cleanup triggers first so deleting from
		// embedding_chunks never references an already-dropped vec0 table.
		trigRows, err := dbtx.QueryContext(ctx, `
			SELECT name
			FROM sqlite_master
			WHERE type = 'trigger'
			  AND name LIKE 'embedding_chunks_after_delete_%'
		`)
		if err != nil {
			return fmt.Errorf("embeddings: list chunk triggers for clear: %w", err)
		}
		var triggers []string
		for trigRows.Next() {
			var name string
			if err := trigRows.Scan(&name); err != nil {
				_ = trigRows.Close()
				return fmt.Errorf("embeddings: scan chunk trigger name for clear: %w", err)
			}
			if chunkTriggerNamePattern.MatchString(name) {
				triggers = append(triggers, name)
			}
		}
		if err := trigRows.Err(); err != nil {
			_ = trigRows.Close()
			return fmt.Errorf("embeddings: iterate chunk triggers for clear: %w", err)
		}
		if err := trigRows.Close(); err != nil {
			return fmt.Errorf("embeddings: close chunk trigger scan for clear: %w", err)
		}
		for _, name := range triggers {
			if _, err := dbtx.ExecContext(ctx, fmt.Sprintf("DROP TRIGGER IF EXISTS %s", name)); err != nil {
				return fmt.Errorf("embeddings: drop trigger %s during clear: %w", name, err)
			}
		}

		// 2. Drop every embedding_vec_<id> virtual table (which also removes
		// sqlite-vec's internal shadow tables).
		tblRows, err := dbtx.QueryContext(ctx, `
			SELECT name
			FROM sqlite_master
			WHERE type = 'table'
			  AND name LIKE 'embedding_vec_%'
		`)
		if err != nil {
			return fmt.Errorf("embeddings: list vec0 tables for clear: %w", err)
		}
		var vecTables []string
		for tblRows.Next() {
			var name string
			if err := tblRows.Scan(&name); err != nil {
				_ = tblRows.Close()
				return fmt.Errorf("embeddings: scan vec0 table name for clear: %w", err)
			}
			if vecTableNamePattern.MatchString(name) {
				vecTables = append(vecTables, name)
			}
		}
		if err := tblRows.Err(); err != nil {
			_ = tblRows.Close()
			return fmt.Errorf("embeddings: iterate vec0 tables for clear: %w", err)
		}
		if err := tblRows.Close(); err != nil {
			return fmt.Errorf("embeddings: close vec0 table scan for clear: %w", err)
		}
		for _, name := range vecTables {
			if _, err := dbtx.ExecContext(ctx, fmt.Sprintf("DROP TABLE IF EXISTS %s", name)); err != nil {
				return fmt.Errorf("embeddings: drop vec0 table %s during clear: %w", name, err)
			}
			result.DroppedTables++
		}

		// 3. Delete all rows from embedding tables. Delete embedding_chunks
		// before embedding_item_refs so chunk cleanup happens in one bulk
		// delete (and reports exact DeletedChunks) instead of row-by-row via
		// the AFTER DELETE ON embedding_item_refs trigger.
		if res, err := dbtx.ExecContext(ctx, `DELETE FROM embedding_dirty_items`); err != nil {
			return fmt.Errorf("embeddings: clear dirty items: %w", err)
		} else if n, err := res.RowsAffected(); err == nil {
			result.DeletedDirtyItems = n
		}

		if res, err := dbtx.ExecContext(ctx, `DELETE FROM embedding_chunks`); err != nil {
			return fmt.Errorf("embeddings: clear chunks: %w", err)
		} else if n, err := res.RowsAffected(); err == nil {
			result.DeletedChunks = n
		}

		if res, err := dbtx.ExecContext(ctx, `DELETE FROM embedding_item_refs`); err != nil {
			return fmt.Errorf("embeddings: clear item refs: %w", err)
		} else if n, err := res.RowsAffected(); err == nil {
			result.DeletedItemRefs = n
		}

		if res, err := dbtx.ExecContext(ctx, `DELETE FROM embedding_indexes`); err != nil {
			return fmt.Errorf("embeddings: clear indexes: %w", err)
		} else if n, err := res.RowsAffected(); err == nil {
			result.DroppedIndexes = n
		}

		// 4. Clear active model/dimension metadata in embedding_runtime_state.
		rsExists, err := tableExistsTx(ctx, dbtx, "embedding_runtime_state")
		if err != nil {
			return err
		}
		if rsExists {
			if _, err := dbtx.ExecContext(ctx, `
				UPDATE embedding_runtime_state
				SET active_model = '', active_dimensions = 0, updated_at = ?
				WHERE id = 1
			`, now); err != nil {
				return fmt.Errorf("embeddings: reset runtime state after clear: %w", err)
			}
		}
		return nil
	})
	return result, err
}

// Stats returns a consistent, privacy-safe aggregate snapshot of persisted
// embedding indexes, chunk and item counts, pending dirty queue count, and
// approximate stored float32 vector payload size in bytes.
func (s *Store) Stats(ctx context.Context) (StoreStats, error) {
	var stats StoreStats
	err := s.db.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		exists, err := tableExistsTx(ctx, tx, "embedding_indexes")
		if err != nil {
			return err
		}
		if !exists {
			return nil
		}

		indexes, err := listIndexesTx(ctx, tx)
		if err != nil {
			return err
		}

		chunkCounts := make(map[int64]int64, len(indexes))
		chunkRows, err := tx.QueryContext(ctx, `
			SELECT index_id, COUNT(*)
			FROM embedding_chunks
			GROUP BY index_id
		`)
		if err != nil {
			return fmt.Errorf("embeddings: count chunks by index: %w", err)
		}
		for chunkRows.Next() {
			var idxID, cnt int64
			if err := chunkRows.Scan(&idxID, &cnt); err != nil {
				_ = chunkRows.Close()
				return fmt.Errorf("embeddings: scan chunk count: %w", err)
			}
			chunkCounts[idxID] = cnt
		}
		if err := chunkRows.Err(); err != nil {
			_ = chunkRows.Close()
			return fmt.Errorf("embeddings: iterate chunk counts: %w", err)
		}
		if err := chunkRows.Close(); err != nil {
			return fmt.Errorf("embeddings: close chunk counts: %w", err)
		}

		itemCounts := make(map[int64]int64, len(indexes))
		itemRows, err := tx.QueryContext(ctx, `
			SELECT index_id, COUNT(*)
			FROM embedding_item_refs
			GROUP BY index_id
		`)
		if err != nil {
			return fmt.Errorf("embeddings: count item refs by index: %w", err)
		}
		for itemRows.Next() {
			var idxID, cnt int64
			if err := itemRows.Scan(&idxID, &cnt); err != nil {
				_ = itemRows.Close()
				return fmt.Errorf("embeddings: scan item ref count: %w", err)
			}
			itemCounts[idxID] = cnt
		}
		if err := itemRows.Err(); err != nil {
			_ = itemRows.Close()
			return fmt.Errorf("embeddings: iterate item ref counts: %w", err)
		}
		if err := itemRows.Close(); err != nil {
			return fmt.Errorf("embeddings: close item ref counts: %w", err)
		}

		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM embedding_dirty_items`).Scan(&stats.PendingDirtyCount); err != nil {
			return fmt.Errorf("embeddings: count pending dirty items: %w", err)
		}

		stats.Indexes = make([]IndexStats, 0, len(indexes))
		for _, idx := range indexes {
			chunks := chunkCounts[idx.ID]
			items := itemCounts[idx.ID]
			approxBytes := chunks * int64(idx.Dimensions) * 4
			entry := IndexStats{
				ID:                idx.ID,
				Model:             idx.Model,
				Dimensions:        idx.Dimensions,
				Quantization:      idx.Quantization,
				SimilarityFloor:   idx.SimilarityFloor,
				Status:            idx.Status,
				ChunkCount:        chunks,
				ItemCount:         items,
				ApproxVectorBytes: approxBytes,
				CreatedAt:         idx.CreatedAt,
				UpdatedAt:         idx.UpdatedAt,
				ActivatedAt:       idx.ActivatedAt,
			}
			stats.Indexes = append(stats.Indexes, entry)
			stats.TotalChunkCount += chunks
			stats.TotalVectorBytes += approxBytes
			switch idx.Status {
			case IndexStatusActive:
				cp := entry
				stats.ActiveIndex = &cp
			case IndexStatusBuilding:
				cp := entry
				stats.BuildingIndex = &cp
			}
		}
		return nil
	})
	return stats, err
}

func deduplicateNonEmptyStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}
