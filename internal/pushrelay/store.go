package pushrelay

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	_ "modernc.org/sqlite"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	// TimestampFormat is the fixed-width UTC RFC3339 microsecond layout stored
	// in SQLite TEXT columns so string ordering equals chronological ordering.
	TimestampFormat = "2006-01-02T15:04:05.000000Z"

	defaultBusyTimeoutMS = 5000

	// Takeover rate limits and spike alert threshold per Instance.
	DefaultTakeoverHourlyLimit    = 3
	DefaultTakeoverDailyLimit     = 10
	DefaultTakeoverSpikeThreshold = 5
	DefaultChallengeTTL           = 15 * time.Minute
)

var (
	// ErrInstanceNotFound is returned when relay_instance_id does not exist.
	ErrInstanceNotFound = errors.New("pushrelay: instance not found")
	// ErrInstanceRevoked is returned when a revoked Instance or key attempts to enroll.
	ErrInstanceRevoked = errors.New("pushrelay: instance revoked")
	// ErrStaleKeyCounter is returned when key_counter is not strictly increasing
	// for a (token_hash, device_public_key) pair.
	ErrStaleKeyCounter = errors.New("pushrelay: key_counter must strictly increase")
	// ErrChallengeInvalid is returned when a device ownership challenge is missing,
	// expired, bound to another Instance, or mismatched.
	ErrChallengeInvalid = errors.New("pushrelay: invalid or expired challenge")
	// ErrInvalidNotice is returned when an operator notice violates length or plain-text bounds.
	ErrInvalidNotice = errors.New("pushrelay: invalid operator notice")
	// ErrNoticeNotFound is returned when retiring a notice ID that does not exist.
	ErrNoticeNotFound = errors.New("pushrelay: operator notice not found")
	// ErrInvalidRevokeReason is returned when a revocation reason exceeds bounds
	// or contains disallowed control characters.
	ErrInvalidRevokeReason = errors.New("pushrelay: invalid revocation reason")
)

const maxRevokeReasonRunes = 500

// RateLimitError indicates a sliding-window rate limit was exceeded and carries
// the exact wait duration for the HTTP Retry-After header.
type RateLimitError struct {
	Scope      string
	RetryAfter time.Duration
}

func (e *RateLimitError) Error() string {
	return fmt.Sprintf("pushrelay: rate limit exceeded (%s), retry after %s", e.Scope, e.RetryAfter)
}

// RetryAfterSeconds returns the rounded-up integer Retry-After seconds (>= 1).
func (e *RateLimitError) RetryAfterSeconds() int {
	secs := int(math.Ceil(e.RetryAfter.Seconds()))
	if secs < 1 {
		return 1
	}
	return secs
}

// SendTargetState describes the binding status of a device token for an Instance.
type SendTargetState int

const (
	SendTargetNotRegistered SendTargetState = iota
	SendTargetActive
	SendTargetRebound
)

// InstanceRecord is the metadata stored for an enrolled Outpost Instance.
// It never stores Instance URLs, User identities, or notification content.
type InstanceRecord struct {
	RelayInstanceID   string
	PublicKeyEd25519  string
	OutpostVersion    string
	AdminContactEmail string
	EnrolledAt        time.Time
	LastSeenAt        time.Time
	RevokedAt         *time.Time
	RevokedReason     string
}

// IsRevoked reports whether the Instance has been revoked by the relay operator.
func (r *InstanceRecord) IsRevoked() bool {
	return r != nil && r.RevokedAt != nil
}

// DeviceBinding is an active verified hashed-token binding in the relay store.
// Raw device tokens are never persisted.
type DeviceBinding struct {
	TokenHash          string
	Platform           string
	AppID              string
	APNsEnvironment    string
	RelayInstanceID    string
	DevicePublicKeyAlg string
	DevicePublicKey    string
	KeyCounter         uint64
	CreatedAt          time.Time
	LastActiveAt       time.Time
}

// InstanceCounters holds aggregate content-free diagnostic counters per Instance.
type InstanceCounters struct {
	RelayInstanceID    string
	PushesSent         int64
	PushesRejected     int64
	PushesRateLimited  int64
	TakeoversAttempted int64
	TakeoversCompleted int64
	DeadTokensRemoved  int64
	UpdatedAt          time.Time
}

// DeviceRegistrationParams contains the already-validated inputs for
// BeginDeviceRegistration. Raw device tokens are never passed to the store.
type DeviceRegistrationParams struct {
	RelayInstanceID    string
	Platform           string
	TokenHash          string
	AppID              string
	APNsEnvironment    string
	DevicePublicKeyAlg string
	DevicePublicKey    string // canonical base64url ES256 public key
	KeyCounter         uint64
	ChallengeTTL       time.Duration
}

// DeviceRegistrationResult reports the outcome of BeginDeviceRegistration.
type DeviceRegistrationResult struct {
	Status           string // "active" | "pending_challenge"
	ChallengeNonce   string // non-empty iff Status == "pending_challenge"
	IsTakeover       bool
	TakeoverCount24h int
	TakeoverEventID  int64 // non-zero iff IsTakeover recorded a takeover event
}

// NoticeRecord represents a persisted operator notice in the relay store.
type NoticeRecord struct {
	ID          string `json:"id"`
	Text        string `json:"text"`
	PublishedAt string `json:"published_at"`
	Active      bool   `json:"active"`
}

// PublishNoticeResult reports the published notice and any older active notice
// IDs automatically retired to stay within wire.MaxNotices (5).
type PublishNoticeResult struct {
	Notice     NoticeRecord `json:"notice"`
	RetiredIDs []string     `json:"retired_ids,omitempty"`
}

// VerifyChallengeResult reports metadata about a verified device ownership challenge.
type VerifyChallengeResult struct {
	WasTakeover bool
}

// AggregateCounters holds content-free totals summed across all enrolled Instances.
type AggregateCounters struct {
	PushesSent         int64 `json:"pushes_sent"`
	PushesRejected     int64 `json:"pushes_rejected"`
	PushesRateLimited  int64 `json:"pushes_rate_limited"`
	TakeoversAttempted int64 `json:"takeovers_attempted"`
	TakeoversCompleted int64 `json:"takeovers_completed"`
	DeadTokensRemoved  int64 `json:"dead_tokens_removed"`
}

// InstanceDiagnostic is a content-free operational view of one enrolled Instance.
// It never contains notification content, User IDs, Workspace IDs, Instance URLs,
// raw device tokens, client IPs, or contact email addresses.
type InstanceDiagnostic struct {
	RelayInstanceID    string     `json:"relay_instance_id"`
	OutpostVersion     string     `json:"outpost_version"`
	EnrolledAt         time.Time  `json:"enrolled_at"`
	LastSeenAt         time.Time  `json:"last_seen_at"`
	Revoked            bool       `json:"revoked"`
	RevokedAt          *time.Time `json:"revoked_at,omitempty"`
	RevokedReason      string     `json:"revoked_reason,omitempty"`
	HasContactEmail    bool       `json:"has_contact_email"`
	ActiveDevices      int        `json:"active_devices"`
	PushesSent         int64      `json:"pushes_sent"`
	PushesRejected     int64      `json:"pushes_rejected"`
	PushesRateLimited  int64      `json:"pushes_rate_limited"`
	TakeoversAttempted int64      `json:"takeovers_attempted"`
	TakeoversCompleted int64      `json:"takeovers_completed"`
	DeadTokensRemoved  int64      `json:"dead_tokens_removed"`
}

// StoreDiagnostics is a content-free snapshot of relay database state.
type StoreDiagnostics struct {
	GeneratedAt      time.Time            `json:"generated_at"`
	ActiveInstances  int                  `json:"active_instances"`
	RevokedInstances int                  `json:"revoked_instances"`
	ActiveDevices    map[string]int       `json:"active_devices"`
	ActiveNotices    int                  `json:"active_notices"`
	Totals           AggregateCounters    `json:"totals"`
	Instances        []InstanceDiagnostic `json:"instances"`
}

// PruneResult reports counts of expired records removed during maintenance.
type PruneResult struct {
	DevicesPruned    int64
	InstancesPruned  int64
	ChallengesPruned int64
}

// StoreOptions configures OpenStore.
type StoreOptions struct {
	DBPath                 string
	Clock                  clock.Clock
	TakeoverHourlyLimit    int
	TakeoverDailyLimit     int
	TakeoverSpikeThreshold int
}

// Store owns the lightweight SQLite database for the Push Relay.
type Store struct {
	db                     *sql.DB
	clock                  clock.Clock
	takeoverHourlyLimit    int
	takeoverDailyLimit     int
	takeoverSpikeThreshold int
}

// OpenStore opens (or creates) the Push Relay SQLite database with WAL mode,
// busy_timeout, foreign_keys=ON, and applies the idempotent schema.
func OpenStore(ctx context.Context, opts StoreOptions) (*Store, error) {
	if strings.TrimSpace(opts.DBPath) == "" {
		return nil, errors.New("pushrelay: DBPath is required")
	}
	if opts.DBPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(opts.DBPath), 0o750); err != nil {
			return nil, fmt.Errorf("pushrelay: create db dir: %w", err)
		}
	}

	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	hourlyLimit := opts.TakeoverHourlyLimit
	if hourlyLimit <= 0 {
		hourlyLimit = DefaultTakeoverHourlyLimit
	}
	dailyLimit := opts.TakeoverDailyLimit
	if dailyLimit <= 0 {
		dailyLimit = DefaultTakeoverDailyLimit
	}
	spikeThreshold := opts.TakeoverSpikeThreshold
	if spikeThreshold <= 0 {
		spikeThreshold = DefaultTakeoverSpikeThreshold
	}

	dsn := buildSQLiteDSN(opts.DBPath)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: open sqlite: %w", err)
	}
	// Single-connection writer pool eliminates in-process SQLITE_BUSY contention.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)

	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("pushrelay: ping sqlite: %w", err)
	}

	st := &Store{
		db:                     db,
		clock:                  clk,
		takeoverHourlyLimit:    hourlyLimit,
		takeoverDailyLimit:     dailyLimit,
		takeoverSpikeThreshold: spikeThreshold,
	}
	if err := st.initSchema(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	return st, nil
}

// Close closes the underlying SQLite connection.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// TakeoverSpikeThreshold returns the 24-hour takeover count above which spike
// diagnostics are emitted.
func (s *Store) TakeoverSpikeThreshold() int {
	return s.takeoverSpikeThreshold
}

func buildSQLiteDSN(dbPath string) string {
	q := url.Values{}
	q.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", defaultBusyTimeoutMS))
	q.Add("_pragma", "foreign_keys(ON)")
	if dbPath == ":memory:" {
		return "file::memory:?" + q.Encode()
	}
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "synchronous(NORMAL)")
	u := url.URL{
		Scheme:   "file",
		Path:     filepath.ToSlash(dbPath),
		RawQuery: q.Encode(),
	}
	return u.String()
}

func (s *Store) initSchema(ctx context.Context) error {
	const schema = `
CREATE TABLE IF NOT EXISTS relay_instances (
	relay_instance_id   TEXT PRIMARY KEY,
	public_key_ed25519  TEXT NOT NULL,
	outpost_version     TEXT NOT NULL,
	admin_contact_email TEXT NOT NULL DEFAULT '',
	enrolled_at         TEXT NOT NULL,
	last_seen_at        TEXT NOT NULL,
	revoked_at          TEXT,
	revoked_reason      TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_relay_instances_last_seen
	ON relay_instances(last_seen_at);
CREATE INDEX IF NOT EXISTS idx_relay_instances_pubkey
	ON relay_instances(public_key_ed25519);

CREATE TABLE IF NOT EXISTS relay_devices (
	token_hash             TEXT PRIMARY KEY,
	platform               TEXT NOT NULL,
	app_id                 TEXT NOT NULL,
	apns_environment       TEXT NOT NULL DEFAULT '',
	relay_instance_id      TEXT NOT NULL REFERENCES relay_instances(relay_instance_id) ON DELETE CASCADE,
	device_public_key_alg  TEXT NOT NULL,
	device_public_key      TEXT NOT NULL,
	key_counter            INTEGER NOT NULL,
	created_at             TEXT NOT NULL,
	last_active_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_relay_devices_instance
	ON relay_devices(relay_instance_id);
CREATE INDEX IF NOT EXISTS idx_relay_devices_last_active
	ON relay_devices(last_active_at);

CREATE TABLE IF NOT EXISTS relay_device_challenges (
	token_hash                 TEXT NOT NULL,
	pending_relay_instance_id  TEXT NOT NULL REFERENCES relay_instances(relay_instance_id) ON DELETE CASCADE,
	platform                   TEXT NOT NULL,
	app_id                     TEXT NOT NULL,
	apns_environment           TEXT NOT NULL DEFAULT '',
	device_public_key_alg      TEXT NOT NULL,
	device_public_key          TEXT NOT NULL,
	key_counter                INTEGER NOT NULL,
	challenge_nonce            TEXT NOT NULL,
	created_at                 TEXT NOT NULL,
	expires_at                 TEXT NOT NULL,
	PRIMARY KEY (token_hash, pending_relay_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_relay_device_challenges_expires
	ON relay_device_challenges(expires_at);

CREATE TABLE IF NOT EXISTS relay_device_key_counters (
	token_hash         TEXT NOT NULL,
	device_public_key  TEXT NOT NULL,
	max_counter        INTEGER NOT NULL,
	updated_at         TEXT NOT NULL,
	PRIMARY KEY (token_hash, device_public_key)
);

CREATE TABLE IF NOT EXISTS relay_rebound_bindings (
	token_hash               TEXT NOT NULL,
	prior_relay_instance_id  TEXT NOT NULL REFERENCES relay_instances(relay_instance_id) ON DELETE CASCADE,
	rebound_at               TEXT NOT NULL,
	PRIMARY KEY (token_hash, prior_relay_instance_id)
);

CREATE TABLE IF NOT EXISTS relay_takeover_events (
	id                 INTEGER PRIMARY KEY AUTOINCREMENT,
	relay_instance_id  TEXT NOT NULL REFERENCES relay_instances(relay_instance_id) ON DELETE CASCADE,
	created_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_relay_takeover_events_instance_time
	ON relay_takeover_events(relay_instance_id, created_at);

CREATE TABLE IF NOT EXISTS relay_notices (
	id           TEXT PRIMARY KEY,
	text         TEXT NOT NULL,
	published_at TEXT NOT NULL,
	active       INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_relay_notices_active_published
	ON relay_notices(active, published_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS relay_counters (
	relay_instance_id    TEXT PRIMARY KEY REFERENCES relay_instances(relay_instance_id) ON DELETE CASCADE,
	pushes_sent          INTEGER NOT NULL DEFAULT 0,
	pushes_rejected      INTEGER NOT NULL DEFAULT 0,
	pushes_rate_limited  INTEGER NOT NULL DEFAULT 0,
	takeovers_attempted  INTEGER NOT NULL DEFAULT 0,
	takeovers_completed  INTEGER NOT NULL DEFAULT 0,
	dead_tokens_removed  INTEGER NOT NULL DEFAULT 0,
	updated_at           TEXT NOT NULL
);
`
	if _, err := s.db.ExecContext(ctx, schema); err != nil {
		return fmt.Errorf("pushrelay: init schema: %w", err)
	}
	return nil
}

func formatTime(t time.Time) string {
	return t.UTC().Format(TimestampFormat)
}

func parseTime(raw string) (time.Time, error) {
	return time.Parse(TimestampFormat, raw)
}

// EnrollInstance creates a new Instance row with a fresh opaque relay_instance_id.
func (s *Store) EnrollInstance(ctx context.Context, publicKeyEd25519, outpostVersion, adminContactEmail string) (*InstanceRecord, error) {
	instanceID, err := wire.NewRelayInstanceID()
	if err != nil {
		return nil, err
	}
	now := s.clock.Now().UTC()
	nowStr := formatTime(now)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: begin enroll tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// Prevent a revoked key from bypassing revocation by re-enrolling.
	var revokedExists int
	err = tx.QueryRowContext(ctx, `
		SELECT 1 FROM relay_instances
		WHERE public_key_ed25519 = ? AND revoked_at IS NOT NULL
		LIMIT 1`,
		publicKeyEd25519,
	).Scan(&revokedExists)
	if err == nil {
		return nil, ErrInstanceRevoked
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("pushrelay: check revoked key: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO relay_instances (
			relay_instance_id, public_key_ed25519, outpost_version, admin_contact_email, enrolled_at, last_seen_at
		) VALUES (?, ?, ?, ?, ?, ?)`,
		instanceID, publicKeyEd25519, outpostVersion, adminContactEmail, nowStr, nowStr,
	); err != nil {
		return nil, fmt.Errorf("pushrelay: insert instance: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO relay_counters (relay_instance_id, updated_at) VALUES (?, ?)`,
		instanceID, nowStr,
	); err != nil {
		return nil, fmt.Errorf("pushrelay: insert counters: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("pushrelay: commit enroll: %w", err)
	}

	return &InstanceRecord{
		RelayInstanceID:   instanceID,
		PublicKeyEd25519:  publicKeyEd25519,
		OutpostVersion:    outpostVersion,
		AdminContactEmail: adminContactEmail,
		EnrolledAt:        now,
		LastSeenAt:        now,
	}, nil
}

// GetInstance fetches an enrolled Instance by relay_instance_id.
func (s *Store) GetInstance(ctx context.Context, relayInstanceID string) (*InstanceRecord, error) {
	var rec InstanceRecord
	var enrolledStr, lastSeenStr string
	var revokedStr sql.NullString

	err := s.db.QueryRowContext(ctx, `
		SELECT relay_instance_id, public_key_ed25519, outpost_version, admin_contact_email,
		       enrolled_at, last_seen_at, revoked_at, revoked_reason
		FROM relay_instances
		WHERE relay_instance_id = ?`,
		relayInstanceID,
	).Scan(
		&rec.RelayInstanceID,
		&rec.PublicKeyEd25519,
		&rec.OutpostVersion,
		&rec.AdminContactEmail,
		&enrolledStr,
		&lastSeenStr,
		&revokedStr,
		&rec.RevokedReason,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrInstanceNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("pushrelay: get instance: %w", err)
	}

	rec.EnrolledAt, err = parseTime(enrolledStr)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: parse enrolled_at: %w", err)
	}
	rec.LastSeenAt, err = parseTime(lastSeenStr)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: parse last_seen_at: %w", err)
	}
	if revokedStr.Valid && revokedStr.String != "" {
		rt, err := parseTime(revokedStr.String)
		if err != nil {
			return nil, fmt.Errorf("pushrelay: parse revoked_at: %w", err)
		}
		rec.RevokedAt = &rt
	}
	return &rec, nil
}

// ListInstances lists all enrolled Instances for operator diagnostics.
func (s *Store) ListInstances(ctx context.Context) ([]InstanceRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT relay_instance_id, public_key_ed25519, outpost_version, admin_contact_email,
		       enrolled_at, last_seen_at, revoked_at, revoked_reason
		FROM relay_instances
		ORDER BY enrolled_at DESC, relay_instance_id DESC`)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: list instances: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []InstanceRecord
	for rows.Next() {
		var rec InstanceRecord
		var enrolledStr, lastSeenStr string
		var revokedStr sql.NullString
		if err := rows.Scan(
			&rec.RelayInstanceID,
			&rec.PublicKeyEd25519,
			&rec.OutpostVersion,
			&rec.AdminContactEmail,
			&enrolledStr,
			&lastSeenStr,
			&revokedStr,
			&rec.RevokedReason,
		); err != nil {
			return nil, fmt.Errorf("pushrelay: scan instance: %w", err)
		}
		var err error
		if rec.EnrolledAt, err = parseTime(enrolledStr); err != nil {
			return nil, err
		}
		if rec.LastSeenAt, err = parseTime(lastSeenStr); err != nil {
			return nil, err
		}
		if revokedStr.Valid && revokedStr.String != "" {
			rt, err := parseTime(revokedStr.String)
			if err != nil {
				return nil, err
			}
			rec.RevokedAt = &rt
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// UpdateHeartbeat updates last_seen_at and outpost_version for an active Instance.
func (s *Store) UpdateHeartbeat(ctx context.Context, relayInstanceID, outpostVersion string) error {
	nowStr := formatTime(s.clock.Now())
	res, err := s.db.ExecContext(ctx, `
		UPDATE relay_instances
		SET last_seen_at = ?, outpost_version = ?
		WHERE relay_instance_id = ?`,
		nowStr, outpostVersion, relayInstanceID,
	)
	if err != nil {
		return fmt.Errorf("pushrelay: update heartbeat: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrInstanceNotFound
	}
	return nil
}

// RevokeInstance marks an Instance revoked with an optional operator reason
// (at most 500 runes, no control characters).
func (s *Store) RevokeInstance(ctx context.Context, relayInstanceID, reason string) error {
	reason = strings.TrimSpace(reason)
	if utf8.RuneCountInString(reason) > maxRevokeReasonRunes {
		return fmt.Errorf("%w: reason must be <= %d chars", ErrInvalidRevokeReason, maxRevokeReasonRunes)
	}
	for _, ch := range reason {
		if ch < 0x20 && ch != '\t' {
			return fmt.Errorf("%w: control characters not permitted", ErrInvalidRevokeReason)
		}
	}
	nowStr := formatTime(s.clock.Now())
	res, err := s.db.ExecContext(ctx, `
		UPDATE relay_instances
		SET revoked_at = ?, revoked_reason = ?
		WHERE relay_instance_id = ?`,
		nowStr, reason, relayInstanceID,
	)
	if err != nil {
		return fmt.Errorf("pushrelay: revoke instance: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrInstanceNotFound
	}
	return nil
}

// UnrevokeInstance clears revocation on an Instance and refreshes last_seen_at
// so an Instance that stayed revoked past the 30-day inactivity window is not
// immediately pruned before it has a chance to resume heartbeats.
func (s *Store) UnrevokeInstance(ctx context.Context, relayInstanceID string) error {
	nowStr := formatTime(s.clock.Now())
	res, err := s.db.ExecContext(ctx, `
		UPDATE relay_instances
		SET revoked_at = NULL, revoked_reason = '', last_seen_at = ?
		WHERE relay_instance_id = ?`,
		nowStr, relayInstanceID,
	)
	if err != nil {
		return fmt.Errorf("pushrelay: unrevoke instance: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrInstanceNotFound
	}
	return nil
}

// PublishNotice inserts or updates a plain-text operator notice (<= 500 runes)
// and caps active notices to wire.MaxNotices (5), automatically retiring older
// active notices beyond the cap.
func (s *Store) PublishNotice(ctx context.Context, id, text string) error {
	_, err := s.PublishNoticeWithResult(ctx, id, text)
	return err
}

// PublishNoticeWithResult inserts or updates a plain-text operator notice and
// returns the stored notice together with any older notice IDs retired to stay
// within wire.MaxNotices (5).
func (s *Store) PublishNoticeWithResult(ctx context.Context, id, text string) (PublishNoticeResult, error) {
	id = strings.TrimSpace(id)
	text = strings.TrimSpace(text)
	if id == "" || utf8.RuneCountInString(id) > 64 {
		return PublishNoticeResult{}, fmt.Errorf("%w: id must be 1..64 chars", ErrInvalidNotice)
	}
	for _, r := range id {
		if r <= 0x20 || r >= 0x7f || r == '/' {
			return PublishNoticeResult{}, fmt.Errorf("%w: id must be printable ASCII without whitespace or '/'", ErrInvalidNotice)
		}
	}
	if text == "" || utf8.RuneCountInString(text) > wire.MaxNoticeTextLen {
		return PublishNoticeResult{}, fmt.Errorf("%w: text must be 1..%d chars", ErrInvalidNotice, wire.MaxNoticeTextLen)
	}
	for _, r := range text {
		if r < 0x20 && r != '\n' && r != '\t' {
			return PublishNoticeResult{}, fmt.Errorf("%w: control characters not permitted", ErrInvalidNotice)
		}
	}
	nowStr := formatTime(s.clock.Now())

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return PublishNoticeResult{}, fmt.Errorf("pushrelay: begin publish notice tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO relay_notices (id, text, published_at, active)
		VALUES (?, ?, ?, 1)
		ON CONFLICT(id) DO UPDATE SET
			text = excluded.text,
			published_at = excluded.published_at,
			active = 1`,
		id, text, nowStr,
	); err != nil {
		return PublishNoticeResult{}, fmt.Errorf("pushrelay: publish notice: %w", err)
	}

	overflowRows, err := tx.QueryContext(ctx, `
		SELECT id FROM relay_notices
		WHERE active = 1
		  AND id NOT IN (
			SELECT id FROM relay_notices
			WHERE active = 1
			ORDER BY published_at DESC, id DESC
			LIMIT ?
		  )
		ORDER BY published_at ASC, id ASC`,
		wire.MaxNotices,
	)
	if err != nil {
		return PublishNoticeResult{}, fmt.Errorf("pushrelay: find overflow notices: %w", err)
	}
	var retiredIDs []string
	for overflowRows.Next() {
		var rid string
		if err := overflowRows.Scan(&rid); err != nil {
			_ = overflowRows.Close()
			return PublishNoticeResult{}, fmt.Errorf("pushrelay: scan overflow notice: %w", err)
		}
		retiredIDs = append(retiredIDs, rid)
	}
	if err := overflowRows.Err(); err != nil {
		_ = overflowRows.Close()
		return PublishNoticeResult{}, err
	}
	_ = overflowRows.Close()

	if len(retiredIDs) > 0 {
		if _, err := tx.ExecContext(ctx, `
			UPDATE relay_notices
			SET active = 0
			WHERE active = 1
			  AND id NOT IN (
				SELECT id FROM relay_notices
				WHERE active = 1
				ORDER BY published_at DESC, id DESC
				LIMIT ?
			  )`,
			wire.MaxNotices,
		); err != nil {
			return PublishNoticeResult{}, fmt.Errorf("pushrelay: cap active notices: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return PublishNoticeResult{}, fmt.Errorf("pushrelay: commit publish notice: %w", err)
	}
	return PublishNoticeResult{
		Notice: NoticeRecord{
			ID:          id,
			Text:        text,
			PublishedAt: nowStr,
			Active:      true,
		},
		RetiredIDs: retiredIDs,
	}, nil
}

// RetireNotice marks an operator notice inactive so it is no longer returned on heartbeat.
func (s *Store) RetireNotice(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return ErrNoticeNotFound
	}
	res, err := s.db.ExecContext(ctx, `UPDATE relay_notices SET active = 0 WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("pushrelay: retire notice: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNoticeNotFound
	}
	return nil
}

// ListNotices lists operator notices ordered newest first. When includeRetired
// is false, only active notices (at most wire.MaxNotices) are returned.
func (s *Store) ListNotices(ctx context.Context, includeRetired bool) ([]NoticeRecord, error) {
	query := `
		SELECT id, text, published_at, active
		FROM relay_notices
		WHERE active = 1
		ORDER BY published_at DESC, id DESC
		LIMIT ?`
	var args []any
	if includeRetired {
		query = `
			SELECT id, text, published_at, active
			FROM relay_notices
			ORDER BY active DESC, published_at DESC, id DESC`
	} else {
		args = append(args, wire.MaxNotices)
	}

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: list notices: %w", err)
	}
	defer func() { _ = rows.Close() }()

	out := make([]NoticeRecord, 0)
	for rows.Next() {
		var rec NoticeRecord
		var activeInt int
		if err := rows.Scan(&rec.ID, &rec.Text, &rec.PublishedAt, &activeInt); err != nil {
			return nil, fmt.Errorf("pushrelay: scan notice record: %w", err)
		}
		rec.Active = activeInt != 0
		out = append(out, rec)
	}
	return out, rows.Err()
}

// Diagnostics returns a content-free operational summary of the Push Relay store.
func (s *Store) Diagnostics(ctx context.Context) (*StoreDiagnostics, error) {
	snap := &StoreDiagnostics{
		GeneratedAt:   s.clock.Now().UTC(),
		ActiveDevices: make(map[string]int),
		Instances:     make([]InstanceDiagnostic, 0),
	}

	devRows, err := s.db.QueryContext(ctx, `
		SELECT platform, COUNT(*)
		FROM relay_devices
		GROUP BY platform`)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: diagnostics devices by platform: %w", err)
	}
	for devRows.Next() {
		var platform string
		var count int
		if err := devRows.Scan(&platform, &count); err != nil {
			_ = devRows.Close()
			return nil, fmt.Errorf("pushrelay: scan platform devices: %w", err)
		}
		snap.ActiveDevices[platform] = count
	}
	if err := devRows.Err(); err != nil {
		_ = devRows.Close()
		return nil, err
	}
	_ = devRows.Close()

	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM relay_notices WHERE active = 1`).Scan(&snap.ActiveNotices); err != nil {
		return nil, fmt.Errorf("pushrelay: diagnostics active notices: %w", err)
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT
			i.relay_instance_id,
			i.outpost_version,
			i.admin_contact_email != '',
			i.enrolled_at,
			i.last_seen_at,
			i.revoked_at,
			i.revoked_reason,
			COALESCE(d.device_count, 0),
			COALESCE(c.pushes_sent, 0),
			COALESCE(c.pushes_rejected, 0),
			COALESCE(c.pushes_rate_limited, 0),
			COALESCE(c.takeovers_attempted, 0),
			COALESCE(c.takeovers_completed, 0),
			COALESCE(c.dead_tokens_removed, 0)
		FROM relay_instances i
		LEFT JOIN relay_counters c ON c.relay_instance_id = i.relay_instance_id
		LEFT JOIN (
			SELECT relay_instance_id, COUNT(*) AS device_count
			FROM relay_devices
			GROUP BY relay_instance_id
		) d ON d.relay_instance_id = i.relay_instance_id
		ORDER BY i.last_seen_at DESC, i.relay_instance_id ASC`)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: diagnostics instances: %w", err)
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var (
			rec         InstanceDiagnostic
			hasEmailInt int
			enrolledStr string
			lastSeenStr string
			revokedStr  sql.NullString
		)
		if err := rows.Scan(
			&rec.RelayInstanceID,
			&rec.OutpostVersion,
			&hasEmailInt,
			&enrolledStr,
			&lastSeenStr,
			&revokedStr,
			&rec.RevokedReason,
			&rec.ActiveDevices,
			&rec.PushesSent,
			&rec.PushesRejected,
			&rec.PushesRateLimited,
			&rec.TakeoversAttempted,
			&rec.TakeoversCompleted,
			&rec.DeadTokensRemoved,
		); err != nil {
			return nil, fmt.Errorf("pushrelay: scan instance diagnostic: %w", err)
		}
		rec.HasContactEmail = hasEmailInt != 0
		if rec.EnrolledAt, err = parseTime(enrolledStr); err != nil {
			return nil, fmt.Errorf("pushrelay: parse enrolled_at: %w", err)
		}
		if rec.LastSeenAt, err = parseTime(lastSeenStr); err != nil {
			return nil, fmt.Errorf("pushrelay: parse last_seen_at: %w", err)
		}
		if revokedStr.Valid && revokedStr.String != "" {
			rt, err := parseTime(revokedStr.String)
			if err != nil {
				return nil, fmt.Errorf("pushrelay: parse revoked_at: %w", err)
			}
			rec.RevokedAt = &rt
			rec.Revoked = true
			snap.RevokedInstances++
		} else {
			snap.ActiveInstances++
		}
		snap.Totals.PushesSent += rec.PushesSent
		snap.Totals.PushesRejected += rec.PushesRejected
		snap.Totals.PushesRateLimited += rec.PushesRateLimited
		snap.Totals.TakeoversAttempted += rec.TakeoversAttempted
		snap.Totals.TakeoversCompleted += rec.TakeoversCompleted
		snap.Totals.DeadTokensRemoved += rec.DeadTokensRemoved
		snap.Instances = append(snap.Instances, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return snap, nil
}

// ListActiveNotices returns at most wire.MaxNotices (5) active plain-text notices,
// ordered newest first.
func (s *Store) ListActiveNotices(ctx context.Context) ([]wire.OperatorNotice, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, text, published_at
		FROM relay_notices
		WHERE active = 1
		ORDER BY published_at DESC, id DESC
		LIMIT ?`,
		wire.MaxNotices,
	)
	if err != nil {
		return nil, fmt.Errorf("pushrelay: list active notices: %w", err)
	}
	defer func() { _ = rows.Close() }()

	notices := make([]wire.OperatorNotice, 0, wire.MaxNotices)
	for rows.Next() {
		var n wire.OperatorNotice
		if err := rows.Scan(&n.ID, &n.Text, &n.PublishedAt); err != nil {
			return nil, fmt.Errorf("pushrelay: scan notice: %w", err)
		}
		if utf8.RuneCountInString(n.Text) > wire.MaxNoticeTextLen {
			n.Text = string([]rune(n.Text)[:wire.MaxNoticeTextLen])
		}
		notices = append(notices, n)
	}
	return notices, rows.Err()
}

// BeginDeviceRegistration validates monotonic key_counter, determines whether
// the registration can stay active directly (same Instance + same ES256 key) or
// requires an Instance-bound silent challenge (first registration, key change,
// or cross-Instance takeover), enforces takeover rate limits, and records any
// pending challenge atomically.
func (s *Store) BeginDeviceRegistration(ctx context.Context, p DeviceRegistrationParams) (DeviceRegistrationResult, error) {
	if p.KeyCounter == 0 || p.KeyCounter > math.MaxInt64 {
		return DeviceRegistrationResult{}, errors.New("pushrelay: key_counter out of int64 range")
	}
	keyCounter := int64(p.KeyCounter)
	challengeTTL := p.ChallengeTTL
	if challengeTTL <= 0 {
		challengeTTL = DefaultChallengeTTL
	}
	now := s.clock.Now().UTC()
	nowStr := formatTime(now)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return DeviceRegistrationResult{}, fmt.Errorf("pushrelay: begin register tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 1. Enforce strictly increasing key_counter per (token_hash, device_public_key).
	var maxCounter int64
	err = tx.QueryRowContext(ctx, `
		SELECT max_counter
		FROM relay_device_key_counters
		WHERE token_hash = ? AND device_public_key = ?`,
		p.TokenHash, p.DevicePublicKey,
	).Scan(&maxCounter)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DeviceRegistrationResult{}, fmt.Errorf("pushrelay: query key_counter: %w", err)
	}
	if err == nil && keyCounter <= maxCounter {
		return DeviceRegistrationResult{}, ErrStaleKeyCounter
	}

	// 2. Inspect existing active binding (if any).
	var existingInstance, existingPlatform, existingKey string
	hasExisting := true
	err = tx.QueryRowContext(ctx, `
		SELECT relay_instance_id, platform, device_public_key
		FROM relay_devices
		WHERE token_hash = ?`,
		p.TokenHash,
	).Scan(&existingInstance, &existingPlatform, &existingKey)
	if errors.Is(err, sql.ErrNoRows) {
		hasExisting = false
	} else if err != nil {
		return DeviceRegistrationResult{}, fmt.Errorf("pushrelay: query existing device: %w", err)
	}

	// 3. Same Instance + same platform + same device key -> update directly, no challenge needed.
	if hasExisting &&
		existingInstance == p.RelayInstanceID &&
		existingPlatform == p.Platform &&
		existingKey == p.DevicePublicKey {
		if _, err := tx.ExecContext(ctx, `
			UPDATE relay_devices
			SET app_id = ?, apns_environment = ?, key_counter = ?, last_active_at = ?
			WHERE token_hash = ?`,
			p.AppID, p.APNsEnvironment, keyCounter, nowStr, p.TokenHash,
		); err != nil {
			return DeviceRegistrationResult{}, fmt.Errorf("pushrelay: update active device: %w", err)
		}
		if err := upsertKeyCounterTx(ctx, tx, p.TokenHash, p.DevicePublicKey, keyCounter, nowStr); err != nil {
			return DeviceRegistrationResult{}, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE relay_instances SET last_seen_at = ? WHERE relay_instance_id = ?`, nowStr, p.RelayInstanceID); err != nil {
			return DeviceRegistrationResult{}, err
		}
		if err := tx.Commit(); err != nil {
			return DeviceRegistrationResult{}, fmt.Errorf("pushrelay: commit active register: %w", err)
		}
		return DeviceRegistrationResult{Status: wire.DeviceStatusActive}, nil
	}

	// 4. First registration, key change, or cross-Instance takeover -> silent challenge required.
	isTakeover := hasExisting && existingInstance != p.RelayInstanceID
	takeoverCount24h := 0
	var takeoverEventID int64
	if isTakeover {
		count24h, evID, rlErr, err := s.checkAndRecordTakeoverTx(ctx, tx, p.RelayInstanceID, now)
		if err != nil {
			return DeviceRegistrationResult{}, err
		}
		if rlErr != nil {
			return DeviceRegistrationResult{}, rlErr
		}
		takeoverCount24h = count24h
		takeoverEventID = evID
	}

	nonce, err := wire.NewChallengeNonce()
	if err != nil {
		return DeviceRegistrationResult{}, err
	}
	expiresStr := formatTime(now.Add(challengeTTL))

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO relay_device_challenges (
			token_hash, pending_relay_instance_id, platform, app_id, apns_environment,
			device_public_key_alg, device_public_key, key_counter, challenge_nonce,
			created_at, expires_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(token_hash, pending_relay_instance_id) DO UPDATE SET
			platform = excluded.platform,
			app_id = excluded.app_id,
			apns_environment = excluded.apns_environment,
			device_public_key_alg = excluded.device_public_key_alg,
			device_public_key = excluded.device_public_key,
			key_counter = excluded.key_counter,
			challenge_nonce = excluded.challenge_nonce,
			created_at = excluded.created_at,
			expires_at = excluded.expires_at`,
		p.TokenHash, p.RelayInstanceID, p.Platform, p.AppID, p.APNsEnvironment,
		p.DevicePublicKeyAlg, p.DevicePublicKey, keyCounter, nonce,
		nowStr, expiresStr,
	); err != nil {
		return DeviceRegistrationResult{}, fmt.Errorf("pushrelay: upsert pending challenge: %w", err)
	}

	if err := upsertKeyCounterTx(ctx, tx, p.TokenHash, p.DevicePublicKey, keyCounter, nowStr); err != nil {
		return DeviceRegistrationResult{}, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE relay_instances SET last_seen_at = ? WHERE relay_instance_id = ?`, nowStr, p.RelayInstanceID); err != nil {
		return DeviceRegistrationResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return DeviceRegistrationResult{}, fmt.Errorf("pushrelay: commit challenge register: %w", err)
	}

	return DeviceRegistrationResult{
		Status:           wire.DeviceStatusPendingChallenge,
		ChallengeNonce:   nonce,
		IsTakeover:       isTakeover,
		TakeoverCount24h: takeoverCount24h,
		TakeoverEventID:  takeoverEventID,
	}, nil
}

func (s *Store) checkAndRecordTakeoverTx(ctx context.Context, tx *sql.Tx, relayInstanceID string, now time.Time) (int, int64, *RateLimitError, error) {
	cutoff24h := now.Add(-24 * time.Hour)
	cutoff1h := now.Add(-time.Hour)

	rows, err := tx.QueryContext(ctx, `
		SELECT created_at
		FROM relay_takeover_events
		WHERE relay_instance_id = ? AND created_at > ?
		ORDER BY created_at ASC`,
		relayInstanceID, formatTime(cutoff24h),
	)
	if err != nil {
		return 0, 0, nil, fmt.Errorf("pushrelay: query takeover events: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var events24h []time.Time
	var events1h []time.Time
	for rows.Next() {
		var tsStr string
		if err := rows.Scan(&tsStr); err != nil {
			return 0, 0, nil, err
		}
		ts, err := parseTime(tsStr)
		if err != nil {
			return 0, 0, nil, err
		}
		events24h = append(events24h, ts)
		if ts.After(cutoff1h) {
			events1h = append(events1h, ts)
		}
	}
	if err := rows.Err(); err != nil {
		return 0, 0, nil, err
	}

	if len(events1h) >= s.takeoverHourlyLimit {
		retryAfter := events1h[0].Add(time.Hour).Sub(now)
		if retryAfter < time.Second {
			retryAfter = time.Second
		}
		return len(events24h), 0, &RateLimitError{Scope: "takeover_hourly", RetryAfter: retryAfter}, nil
	}
	if len(events24h) >= s.takeoverDailyLimit {
		retryAfter := events24h[0].Add(24 * time.Hour).Sub(now)
		if retryAfter < time.Second {
			retryAfter = time.Second
		}
		return len(events24h), 0, &RateLimitError{Scope: "takeover_daily", RetryAfter: retryAfter}, nil
	}

	nowStr := formatTime(now)
	res, err := tx.ExecContext(ctx, `
		INSERT INTO relay_takeover_events (relay_instance_id, created_at) VALUES (?, ?)`,
		relayInstanceID, nowStr,
	)
	if err != nil {
		return 0, 0, nil, fmt.Errorf("pushrelay: insert takeover event: %w", err)
	}
	evID, _ := res.LastInsertId()
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO relay_counters (relay_instance_id, takeovers_attempted, updated_at)
		VALUES (?, 1, ?)
		ON CONFLICT(relay_instance_id) DO UPDATE SET
			takeovers_attempted = takeovers_attempted + 1,
			updated_at = excluded.updated_at`,
		relayInstanceID, nowStr,
	); err != nil {
		return 0, 0, nil, fmt.Errorf("pushrelay: increment takeovers_attempted: %w", err)
	}

	return len(events24h) + 1, evID, nil, nil
}

func upsertKeyCounterTx(ctx context.Context, tx *sql.Tx, tokenHash, devicePublicKey string, counter int64, nowStr string) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO relay_device_key_counters (token_hash, device_public_key, max_counter, updated_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(token_hash, device_public_key) DO UPDATE SET
			max_counter = MAX(max_counter, excluded.max_counter),
			updated_at = excluded.updated_at`,
		tokenHash, devicePublicKey, counter, nowStr,
	)
	if err != nil {
		return fmt.Errorf("pushrelay: upsert key_counter: %w", err)
	}
	return nil
}

// CancelPendingChallenge removes a pending challenge (and rolls back any
// recorded takeover event when takeoverEventID > 0) if upstream challenge push
// delivery fails or is rate-limited.
func (s *Store) CancelPendingChallenge(ctx context.Context, relayInstanceID, tokenHash string, takeoverEventID int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM relay_device_challenges
		WHERE token_hash = ? AND pending_relay_instance_id = ?`,
		tokenHash, relayInstanceID,
	); err != nil {
		return err
	}
	if takeoverEventID > 0 {
		res, err := tx.ExecContext(ctx, `
			DELETE FROM relay_takeover_events
			WHERE id = ? AND relay_instance_id = ?`,
			takeoverEventID, relayInstanceID,
		)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			if _, err := tx.ExecContext(ctx, `
				UPDATE relay_counters
				SET takeovers_attempted = MAX(0, takeovers_attempted - 1)
				WHERE relay_instance_id = ?`,
				relayInstanceID,
			); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

// VerifyDeviceChallenge promotes a pending challenge to an active binding when
// relayInstanceID matches the exact pending challenger and all challenge fields
// match and have not expired. On cross-Instance takeover, it records a rebound
// tombstone for the previous Instance so its next send receives 410 device_rebound.
func (s *Store) VerifyDeviceChallenge(
	ctx context.Context,
	relayInstanceID, platform, tokenHash, devicePublicKeyAlg, canonicalPublicKey, challengeNonce string,
) error {
	_, err := s.VerifyDeviceChallengeWithResult(
		ctx, relayInstanceID, platform, tokenHash, devicePublicKeyAlg, canonicalPublicKey, challengeNonce,
	)
	return err
}

// VerifyDeviceChallengeWithResult promotes a pending challenge to an active
// binding and reports whether the verification completed a cross-Instance takeover.
func (s *Store) VerifyDeviceChallengeWithResult(
	ctx context.Context,
	relayInstanceID, platform, tokenHash, devicePublicKeyAlg, canonicalPublicKey, challengeNonce string,
) (VerifyChallengeResult, error) {
	now := s.clock.Now().UTC()
	nowStr := formatTime(now)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return VerifyChallengeResult{}, fmt.Errorf("pushrelay: begin verify tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var (
		chalPlatform string
		chalAppID    string
		chalAPNsEnv  string
		chalKeyAlg   string
		chalPubKey   string
		chalCounter  uint64
		chalNonce    string
		expiresStr   string
	)
	err = tx.QueryRowContext(ctx, `
		SELECT platform, app_id, apns_environment, device_public_key_alg, device_public_key,
		       key_counter, challenge_nonce, expires_at
		FROM relay_device_challenges
		WHERE token_hash = ? AND pending_relay_instance_id = ?`,
		tokenHash, relayInstanceID,
	).Scan(
		&chalPlatform, &chalAppID, &chalAPNsEnv, &chalKeyAlg, &chalPubKey,
		&chalCounter, &chalNonce, &expiresStr,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return VerifyChallengeResult{}, ErrChallengeInvalid
	}
	if err != nil {
		return VerifyChallengeResult{}, fmt.Errorf("pushrelay: query pending challenge: %w", err)
	}

	expiresAt, err := parseTime(expiresStr)
	if err != nil {
		return VerifyChallengeResult{}, fmt.Errorf("pushrelay: parse challenge expires_at: %w", err)
	}
	if now.After(expiresAt) {
		_, _ = tx.ExecContext(ctx, `
			DELETE FROM relay_device_challenges
			WHERE token_hash = ? AND pending_relay_instance_id = ?`,
			tokenHash, relayInstanceID,
		)
		_ = tx.Commit()
		return VerifyChallengeResult{}, ErrChallengeInvalid
	}

	if chalPlatform != platform ||
		chalKeyAlg != devicePublicKeyAlg ||
		chalPubKey != canonicalPublicKey ||
		subtle.ConstantTimeCompare([]byte(chalNonce), []byte(challengeNonce)) != 1 {
		return VerifyChallengeResult{}, ErrChallengeInvalid
	}

	// Check if an existing active binding belonged to a different Instance (takeover).
	var priorInstanceID string
	wasTakeover := false
	err = tx.QueryRowContext(ctx, `
		SELECT relay_instance_id FROM relay_devices WHERE token_hash = ?`,
		tokenHash,
	).Scan(&priorInstanceID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return VerifyChallengeResult{}, fmt.Errorf("pushrelay: query prior device owner: %w", err)
	}
	if err == nil && priorInstanceID != relayInstanceID {
		wasTakeover = true
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO relay_rebound_bindings (token_hash, prior_relay_instance_id, rebound_at)
			VALUES (?, ?, ?)
			ON CONFLICT(token_hash, prior_relay_instance_id) DO UPDATE SET
				rebound_at = excluded.rebound_at`,
			tokenHash, priorInstanceID, nowStr,
		); err != nil {
			return VerifyChallengeResult{}, fmt.Errorf("pushrelay: insert rebound tombstone: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO relay_counters (relay_instance_id, takeovers_completed, updated_at)
			VALUES (?, 1, ?)
			ON CONFLICT(relay_instance_id) DO UPDATE SET
				takeovers_completed = takeovers_completed + 1,
				updated_at = excluded.updated_at`,
			relayInstanceID, nowStr,
		); err != nil {
			return VerifyChallengeResult{}, fmt.Errorf("pushrelay: increment takeovers_completed: %w", err)
		}
	}

	// Promote binding to active.
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO relay_devices (
			token_hash, platform, app_id, apns_environment, relay_instance_id,
			device_public_key_alg, device_public_key, key_counter, created_at, last_active_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(token_hash) DO UPDATE SET
			platform = excluded.platform,
			app_id = excluded.app_id,
			apns_environment = excluded.apns_environment,
			relay_instance_id = excluded.relay_instance_id,
			device_public_key_alg = excluded.device_public_key_alg,
			device_public_key = excluded.device_public_key,
			key_counter = excluded.key_counter,
			last_active_at = excluded.last_active_at`,
		tokenHash, chalPlatform, chalAppID, chalAPNsEnv, relayInstanceID,
		chalKeyAlg, chalPubKey, chalCounter, nowStr, nowStr,
	); err != nil {
		return VerifyChallengeResult{}, fmt.Errorf("pushrelay: promote active device: %w", err)
	}

	// Remove any prior rebound tombstone for the newly verified owner.
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM relay_rebound_bindings
		WHERE token_hash = ? AND prior_relay_instance_id = ?`,
		tokenHash, relayInstanceID,
	); err != nil {
		return VerifyChallengeResult{}, fmt.Errorf("pushrelay: clear self rebound tombstone: %w", err)
	}

	// Consume the challenge.
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM relay_device_challenges
		WHERE token_hash = ? AND pending_relay_instance_id = ?`,
		tokenHash, relayInstanceID,
	); err != nil {
		return VerifyChallengeResult{}, fmt.Errorf("pushrelay: delete consumed challenge: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `UPDATE relay_instances SET last_seen_at = ? WHERE relay_instance_id = ?`, nowStr, relayInstanceID); err != nil {
		return VerifyChallengeResult{}, err
	}

	if err := tx.Commit(); err != nil {
		return VerifyChallengeResult{}, fmt.Errorf("pushrelay: commit verify: %w", err)
	}
	return VerifyChallengeResult{WasTakeover: wasTakeover}, nil
}

// LookupDeviceForSend determines whether (relayInstanceID, platform, tokenHash)
// has an active binding, was rebound to another Instance, or is not registered.
func (s *Store) LookupDeviceForSend(ctx context.Context, relayInstanceID, platform, tokenHash string) (SendTargetState, *DeviceBinding, error) {
	var b DeviceBinding
	var createdStr, lastActiveStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT token_hash, platform, app_id, apns_environment, relay_instance_id,
		       device_public_key_alg, device_public_key, key_counter, created_at, last_active_at
		FROM relay_devices
		WHERE token_hash = ?`,
		tokenHash,
	).Scan(
		&b.TokenHash, &b.Platform, &b.AppID, &b.APNsEnvironment, &b.RelayInstanceID,
		&b.DevicePublicKeyAlg, &b.DevicePublicKey, &b.KeyCounter, &createdStr, &lastActiveStr,
	)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return SendTargetNotRegistered, nil, fmt.Errorf("pushrelay: lookup device: %w", err)
	}
	if err == nil && b.RelayInstanceID == relayInstanceID && b.Platform == platform {
		var perr error
		if b.CreatedAt, perr = parseTime(createdStr); perr != nil {
			return SendTargetNotRegistered, nil, perr
		}
		if b.LastActiveAt, perr = parseTime(lastActiveStr); perr != nil {
			return SendTargetNotRegistered, nil, perr
		}
		return SendTargetActive, &b, nil
	}

	// Not the active owner: check if this Instance previously owned the token and lost it to a takeover.
	var rebound int
	err = s.db.QueryRowContext(ctx, `
		SELECT 1 FROM relay_rebound_bindings
		WHERE token_hash = ? AND prior_relay_instance_id = ?`,
		tokenHash, relayInstanceID,
	).Scan(&rebound)
	if err == nil {
		return SendTargetRebound, nil, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return SendTargetNotRegistered, nil, fmt.Errorf("pushrelay: lookup rebound: %w", err)
	}
	return SendTargetNotRegistered, nil, nil
}

// TouchDeviceActivity updates last_active_at for an active device and last_seen_at
// for its Instance after a successful send.
func (s *Store) TouchDeviceActivity(ctx context.Context, relayInstanceID, tokenHash string) error {
	nowStr := formatTime(s.clock.Now())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `
		UPDATE relay_devices SET last_active_at = ?
		WHERE token_hash = ? AND relay_instance_id = ?`,
		nowStr, tokenHash, relayInstanceID,
	); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE relay_instances SET last_seen_at = ?
		WHERE relay_instance_id = ?`,
		nowStr, relayInstanceID,
	); err != nil {
		return err
	}
	return tx.Commit()
}

// UnregisterDevice deletes the device binding, pending challenge, and rebound
// tombstone owned by relayInstanceID for (platform, tokenHash). It never removes
// another Instance's binding.
func (s *Store) UnregisterDevice(ctx context.Context, relayInstanceID, platform, tokenHash string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx, `
		DELETE FROM relay_devices
		WHERE token_hash = ? AND relay_instance_id = ? AND platform = ?`,
		tokenHash, relayInstanceID, platform,
	)
	if err != nil {
		return fmt.Errorf("pushrelay: unregister device: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM relay_device_challenges
		WHERE token_hash = ? AND pending_relay_instance_id = ? AND platform = ?`,
		tokenHash, relayInstanceID, platform,
	); err != nil {
		return fmt.Errorf("pushrelay: delete unregister challenge: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM relay_rebound_bindings
		WHERE token_hash = ? AND prior_relay_instance_id = ?`,
		tokenHash, relayInstanceID,
	); err != nil {
		return fmt.Errorf("pushrelay: delete unregister rebound: %w", err)
	}
	if n, _ := res.RowsAffected(); n > 0 {
		// Active binding was removed; prune orphan counters if no challenge remains.
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM relay_device_key_counters
			WHERE token_hash = ?
			  AND NOT EXISTS (SELECT 1 FROM relay_devices WHERE token_hash = ?)
			  AND NOT EXISTS (SELECT 1 FROM relay_device_challenges WHERE token_hash = ?)`,
			tokenHash, tokenHash, tokenHash,
		); err != nil {
			return fmt.Errorf("pushrelay: cleanup unregister key counters: %w", err)
		}
	}
	return tx.Commit()
}

// DeleteDeadDevice permanently removes all bindings, challenges, rebound
// tombstones, and key counters for a token that APNs or FCM reported gone.
func (s *Store) DeleteDeadDevice(ctx context.Context, relayInstanceID, tokenHash string) error {
	nowStr := formatTime(s.clock.Now())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM relay_devices WHERE token_hash = ?`, tokenHash); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM relay_device_challenges WHERE token_hash = ?`, tokenHash); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM relay_rebound_bindings WHERE token_hash = ?`, tokenHash); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM relay_device_key_counters WHERE token_hash = ?`, tokenHash); err != nil {
		return err
	}
	if relayInstanceID != "" {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO relay_counters (relay_instance_id, dead_tokens_removed, updated_at)
			VALUES (?, 1, ?)
			ON CONFLICT(relay_instance_id) DO UPDATE SET
				dead_tokens_removed = dead_tokens_removed + 1,
				updated_at = excluded.updated_at`,
			relayInstanceID, nowStr,
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// RecordPushOutcome increments aggregate content-free counters for an Instance.
func (s *Store) RecordPushOutcome(ctx context.Context, relayInstanceID string, sent, rejected, rateLimited int64) error {
	nowStr := formatTime(s.clock.Now())
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO relay_counters (relay_instance_id, pushes_sent, pushes_rejected, pushes_rate_limited, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(relay_instance_id) DO UPDATE SET
			pushes_sent = pushes_sent + excluded.pushes_sent,
			pushes_rejected = pushes_rejected + excluded.pushes_rejected,
			pushes_rate_limited = pushes_rate_limited + excluded.pushes_rate_limited,
			updated_at = excluded.updated_at`,
		relayInstanceID, sent, rejected, rateLimited, nowStr,
	)
	return err
}

// GetInstanceCounters reads the aggregate content-free counters for an Instance.
func (s *Store) GetInstanceCounters(ctx context.Context, relayInstanceID string) (*InstanceCounters, error) {
	var c InstanceCounters
	var updatedStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT relay_instance_id, pushes_sent, pushes_rejected, pushes_rate_limited,
		       takeovers_attempted, takeovers_completed, dead_tokens_removed, updated_at
		FROM relay_counters
		WHERE relay_instance_id = ?`,
		relayInstanceID,
	).Scan(
		&c.RelayInstanceID,
		&c.PushesSent,
		&c.PushesRejected,
		&c.PushesRateLimited,
		&c.TakeoversAttempted,
		&c.TakeoversCompleted,
		&c.DeadTokensRemoved,
		&updatedStr,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrInstanceNotFound
	}
	if err != nil {
		return nil, err
	}
	c.UpdatedAt, err = parseTime(updatedStr)
	if err != nil {
		return nil, err
	}
	return &c, nil
}

// Prune removes inactive devices older than deviceMaxAge (90 days), quiet
// Instances older than instanceMaxAge (30 days, cascading their bindings),
// expired challenges, and stale takeover/rebound rows.
func (s *Store) Prune(ctx context.Context, deviceMaxAge, instanceMaxAge time.Duration) (PruneResult, error) {
	now := s.clock.Now().UTC()
	nowStr := formatTime(now)
	deviceCutoff := formatTime(now.Add(-deviceMaxAge))
	instanceCutoff := formatTime(now.Add(-instanceMaxAge))
	takeoverCutoff := formatTime(now.Add(-24 * time.Hour))

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return PruneResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var out PruneResult

	res, err := tx.ExecContext(ctx, `DELETE FROM relay_devices WHERE last_active_at < ?`, deviceCutoff)
	if err != nil {
		return PruneResult{}, fmt.Errorf("pushrelay: prune devices: %w", err)
	}
	out.DevicesPruned, _ = res.RowsAffected()

	res, err = tx.ExecContext(ctx, `DELETE FROM relay_instances WHERE last_seen_at < ? AND revoked_at IS NULL`, instanceCutoff)
	if err != nil {
		return PruneResult{}, fmt.Errorf("pushrelay: prune instances: %w", err)
	}
	out.InstancesPruned, _ = res.RowsAffected()

	res, err = tx.ExecContext(ctx, `DELETE FROM relay_device_challenges WHERE expires_at < ?`, nowStr)
	if err != nil {
		return PruneResult{}, fmt.Errorf("pushrelay: prune challenges: %w", err)
	}
	out.ChallengesPruned, _ = res.RowsAffected()

	if _, err := tx.ExecContext(ctx, `DELETE FROM relay_takeover_events WHERE created_at < ?`, takeoverCutoff); err != nil {
		return PruneResult{}, fmt.Errorf("pushrelay: prune takeover events: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM relay_rebound_bindings WHERE rebound_at < ?`, deviceCutoff); err != nil {
		return PruneResult{}, fmt.Errorf("pushrelay: prune rebound bindings: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM relay_device_key_counters
		WHERE NOT EXISTS (SELECT 1 FROM relay_devices d WHERE d.token_hash = relay_device_key_counters.token_hash)
		  AND NOT EXISTS (SELECT 1 FROM relay_device_challenges c WHERE c.token_hash = relay_device_key_counters.token_hash)`); err != nil {
		return PruneResult{}, fmt.Errorf("pushrelay: prune orphan key counters: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return PruneResult{}, fmt.Errorf("pushrelay: commit prune: %w", err)
	}
	return out, nil
}
