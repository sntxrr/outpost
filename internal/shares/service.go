package shares

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	tokenByteLength      = 16
	tokenCharLength      = 22 // base64.RawURLEncoding length of 16 bytes
	shareTokenPurpose    = "share_token"
	sharePasswordPurpose = "share_password"
	maxLabelLength       = 128
)

var (
	ErrNotFound                = errors.New("shares: share link not found")
	ErrUnavailable             = errors.New("shares: share link unavailable")
	ErrLocked                  = errors.New("shares: share link is locked")
	ErrSharingPaused           = errors.New("shares: sharing is paused by an Instance Admin")
	ErrUnsupportedTarget       = errors.New("shares: only Drive files and folders can be shared")
	ErrPasswordCopyUnavailable = errors.New("shares: saved password unavailable")
	ErrShareExpired            = errors.New("shares: expired share link cannot be edited")
	ErrShareRevoked            = errors.New("shares: revoked share link cannot be edited")
	ErrValidation              = errors.New("shares: validation failed")
)

const (
	StatusActive        = "active"
	StatusExpired       = "expired"
	StatusRevoked       = "revoked"
	StatusTargetMissing = "target_missing"
	StatusPaused        = "paused"
)

// ShareLink is the owner-facing representation of a Share Link.
type ShareLink struct {
	ID                string     `json:"id" doc:"Type-prefixed UUIDv7 Share Link identifier (shr_...)."`
	ItemID            string     `json:"item_id" doc:"Type-prefixed Drive item identifier (itm_...)."`
	ItemName          string     `json:"item_name,omitempty" doc:"Current filename if the target item still exists."`
	ItemKind          string     `json:"item_kind,omitempty" enum:"file,folder" doc:"Target item kind if still indexed."`
	ItemPath          string     `json:"item_path,omitempty" doc:"Current Workspace-relative path if still indexed."`
	Label             string     `json:"label" doc:"Optional human-readable label for this Share Link."`
	Permission        string     `json:"permission" enum:"read" doc:"Access level granted by this Share Link."`
	Status            string     `json:"status" enum:"active,expired,revoked,target_missing,paused" doc:"Current owner-visible status of this Share Link."`
	URL               string     `json:"url,omitempty" doc:"Full share URL when an encrypted copy is available and the link has neither expired nor been revoked."`
	CanCopy           bool       `json:"can_copy" doc:"True when the full share URL can be re-copied from the Workspace."`
	PasswordProtected bool       `json:"password_protected" doc:"True when recipients must unlock this Share Link with a password."`
	CanRevealPassword bool       `json:"can_reveal_password,omitempty" doc:"True when the owner can reveal an unexpired Share Link password after Step-up Re-authentication."`
	ViewCount         int64      `json:"view_count" doc:"Successful recipient metadata requests, updated in batches."`
	DownloadCount     int64      `json:"download_count" doc:"Successful full or partial recipient download requests, updated in batches."`
	LastAccessedAt    *time.Time `json:"last_accessed_at,omitempty" doc:"Most recent counted recipient access (UTC RFC 3339)."`
	ExpiresAt         *time.Time `json:"expires_at,omitempty" doc:"Optional UTC expiration timestamp."`
	RevokedAt         *time.Time `json:"revoked_at,omitempty" doc:"UTC timestamp when the link was permanently revoked."`
	RevokedReason     string     `json:"revoked_reason,omitempty" doc:"Reason the link was revoked."`
	CreatedAt         time.Time  `json:"created_at" doc:"Creation timestamp (UTC RFC 3339)."`
	UpdatedAt         time.Time  `json:"updated_at" doc:"Last update timestamp (UTC RFC 3339)."`
}

// PublicShare is the unauthenticated recipient-facing metadata for a Share Link.
type PublicShare struct {
	InstanceName string     `json:"instance_name" doc:"Display name of the Outpost Instance."`
	Kind         string     `json:"kind" enum:"file,folder" doc:"Kind of the shared item."`
	Name         string     `json:"name" doc:"Name of the shared item."`
	SizeBytes    int64      `json:"size_bytes" doc:"Live file size in bytes."`
	ContentType  string     `json:"content_type" doc:"Detected or extension-derived MIME type."`
	ModifiedAt   time.Time  `json:"modified_at" doc:"Live file modification timestamp (UTC RFC 3339)."`
	ExpiresAt    *time.Time `json:"expires_at,omitempty" doc:"Optional UTC expiration timestamp."`
	DownloadURL  string     `json:"download_url" doc:"Relative public download URL for this Share Link."`
}

// ResolvedPublic holds the validated live state of an anonymous Share Link lookup.
type ResolvedPublic struct {
	ShareID           string
	WorkspaceID       string
	ItemID            string
	PasswordProtected bool
	Share             PublicShare
	passwordHash      sql.NullString
	passwordVersion   int64
	unlockEpoch       uint64
}

// CreateInput holds parameters for creating a read-only Share Link.
type CreateInput struct {
	ItemID    string
	Label     string
	Password  *string
	ExpiresAt *time.Time
}

// UpdateInput holds in-place updates for an existing Share Link.
type UpdateInput struct {
	Label           *string
	ExpiresAt       *time.Time
	ClearExpiration bool
	Password        *string
	ClearPassword   bool
}

// ListOptions filters owner Share Link listings.
type ListOptions struct {
	ItemID         string
	IncludeRevoked bool
	Lifecycle      string
	Cursor         string
	Limit          int
}

// TrashImpact reports how many active Share Links would be revoked by trashing a selection.
type TrashImpact struct {
	ActiveShareCount  int `json:"active_share_count" doc:"Number of active Share Links that will be permanently revoked."`
	AffectedItemCount int `json:"affected_item_count" doc:"Number of items (including descendants) with active Share Links."`
}

// Options wires runtime collaborators for the Share Links service.
type Options struct {
	Store        *db.Store
	Crypto       *crypto.Service
	Drive        *drive.Service
	Sync         *wsync.Service
	Config       func() *config.Config
	Clock        clock.Clock
	Logger       *slog.Logger
	RateLimit    RateLimitConfig
	Argon2Params auth.Argon2Params
}

// Service manages Share Link creation, management, lifecycle revocation, and
// anonymous public resolution.
type Service struct {
	store    *db.Store
	crypto   *crypto.Service
	drive    *drive.Service
	sync     *wsync.Service
	cfgFn    func() *config.Config
	clock    clock.Clock
	logger   *slog.Logger
	limiter  *TokenRateLimiter
	unlocks  unlockState
	argon2   auth.Argon2Params
	activity activityBuffer
}

func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("shares: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("shares: crypto service is required")
	}
	if opts.Drive == nil {
		return nil, errors.New("shares: drive service is required")
	}
	if opts.Config == nil {
		return nil, errors.New("shares: config provider is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	svc := &Service{
		store:   opts.Store,
		crypto:  opts.Crypto,
		drive:   opts.Drive,
		sync:    opts.Sync,
		cfgFn:   opts.Config,
		clock:   clk,
		logger:  opts.Logger,
		limiter: NewTokenRateLimiter(clk, opts.RateLimit),
		unlocks: unlockState{key: rand.Text(), verifying: make(chan struct{}, 2)},
		argon2:  opts.Argon2Params,
	}
	svc.startActivityFlusher()
	return svc, nil
}

type shareCreationKey struct{}

type shareCreation struct {
	change wsync.Change
}

// WriteCreation runs a Share Link creation inside a SQLite writer transaction
// (shared with Idempotency-Key storage) and publishes its SSE change only once
// the transaction commits.
func (s *Service) WriteCreation(ctx context.Context, write func(context.Context, *sqlcgen.Queries) error) error {
	creation := &shareCreation{}
	err := s.store.WriteTx(context.WithValue(ctx, shareCreationKey{}, creation), write)
	if err == nil {
		s.NotifyChange(creation.change)
	}
	return err
}

// CreateTx creates a new Share Link within an existing writer transaction (such
// as the Idempotency-Key creation middleware).
func (s *Service) CreateTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, input CreateInput, clientIP string) (ShareLink, error) {
	var zero ShareLink

	cfg := s.cfgFn()
	if cfg != nil && !cfg.SharesEnabled {
		return zero, ErrSharingPaused
	}

	label, err := validateLabel(input.Label)
	if err != nil {
		return zero, err
	}
	now := s.clock.Now().UTC()
	var expiresAt sql.NullString
	if input.ExpiresAt != nil {
		exp := input.ExpiresAt.UTC()
		if !exp.After(now) {
			return zero, fmt.Errorf("%w: expiration must be in the future", ErrValidation)
		}
		expiresAt = sql.NullString{String: db.FormatTime(exp), Valid: true}
	}
	expiresAt, err = capExpiryTx(ctx, q, cfg, now, expiresAt)
	if err != nil {
		return zero, err
	}

	if _, err := id.Parse(id.PrefixItem, input.ItemID); err != nil {
		return zero, ErrNotFound
	}
	item, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{
		WorkspaceID: p.WorkspaceID,
		ID:          input.ItemID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return zero, ErrNotFound
	}
	if err != nil {
		return zero, err
	}
	if item.Kind != "file" && item.Kind != "folder" {
		return zero, ErrUnsupportedTarget
	}

	shareID, err := id.New(id.PrefixShareLink)
	if err != nil {
		return zero, err
	}
	token, tokenHash, err := generateOpaqueToken()
	if err != nil {
		return zero, err
	}
	ciphertext, err := s.crypto.EncryptWithExistingUserDEK(ctx, p.UserID, shareID, shareTokenPurpose, []byte(token))
	if err != nil {
		return zero, fmt.Errorf("shares: encrypt token copy: %w", err)
	}

	passwordHash, err := s.hashOptionalPassword(input.Password)
	if err != nil {
		return zero, err
	}
	passwordCopy, err := s.encryptPasswordCopy(ctx, p.UserID, shareID, input.Password)
	if err != nil {
		return zero, err
	}

	nowStr := db.FormatTime(now)
	row, err := q.InsertShareLink(ctx, sqlcgen.InsertShareLinkParams{
		ID:                 shareID,
		WorkspaceID:        p.WorkspaceID,
		UserID:             p.UserID,
		ItemID:             item.ID,
		TokenHash:          tokenHash,
		TokenCiphertext:    sql.NullString{String: ciphertext, Valid: true},
		Label:              label,
		PasswordHash:       passwordHash,
		PasswordCiphertext: passwordCopy,
		ExpiresAt:          expiresAt,
		CreatedAt:          nowStr,
		UpdatedAt:          nowStr,
	})
	if err != nil {
		return zero, err
	}

	change, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  p.WorkspaceID,
		Pillar:       "shares",
		ResourceType: "share_link",
		ResourceID:   row.ID,
		ParentID:     item.ID,
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		return zero, err
	}

	if err := insertShareAuditTx(ctx, q, nowStr, p.WorkspaceID, "user", p.UserID, "share.created", row.ID, clientIP, map[string]any{
		"permission":         row.Permission,
		"has_expiration":     row.ExpiresAt.Valid,
		"password_protected": row.PasswordHash.Valid,
	}); err != nil {
		return zero, err
	}

	if creation, ok := ctx.Value(shareCreationKey{}).(*shareCreation); ok && creation != nil {
		creation.change = change
	}

	link := ShareLink{
		ID:                row.ID,
		ItemID:            row.ItemID,
		ItemName:          item.Name,
		ItemKind:          item.Kind,
		ItemPath:          item.RelPath,
		Label:             row.Label,
		Permission:        row.Permission,
		Status:            StatusActive,
		PasswordProtected: row.PasswordHash.Valid,
		CanRevealPassword: row.PasswordCiphertext.Valid,
		URL:               buildShareURL(cfg, token),
		CanCopy:           true,
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	if row.ExpiresAt.Valid {
		exp, err := parseTimestamp(row.ExpiresAt.String)
		if err != nil {
			return zero, err
		}
		link.ExpiresAt = &exp
	}
	return link, nil
}

// NotifyChange forwards a committed share change to the SSE hub if wired.
func (s *Service) NotifyChange(change wsync.Change) {
	if s.sync != nil && change.Seq > 0 {
		s.sync.NotifyChange(change)
	}
}

// List returns paginated Share Links owned by workspaceID, optionally scoped to one item_id.
func (s *Service) List(ctx context.Context, workspaceID, userID string, opts ListOptions) (pagination.Page[ShareLink], error) {
	var page pagination.Page[ShareLink]
	limit, err := pagination.NormalizeLimit(opts.Limit)
	if err != nil {
		return page, err
	}
	position := pagination.Cursor{Timestamp: "~", ID: "~"}
	if opts.Cursor != "" {
		cursor, err := pagination.DecodeCursor(opts.Cursor)
		if err != nil {
			return page, err
		}
		if _, err := parseTimestamp(cursor.Timestamp); err != nil || !id.IsValid(id.PrefixShareLink, cursor.ID) {
			return page, pagination.ErrInvalidCursor
		}
		position = cursor
	}

	q := s.store.Queries()
	if opts.ItemID != "" {
		if _, err := id.Parse(id.PrefixItem, opts.ItemID); err != nil {
			return page, ErrNotFound
		}
		_, itemErr := q.GetDriveItemByIDForWorkspace(ctx, sqlcgen.GetDriveItemByIDForWorkspaceParams{
			WorkspaceID: workspaceID,
			ID:          opts.ItemID,
		})
		if errors.Is(itemErr, sql.ErrNoRows) {
			hasLinks, err := q.WorkspaceHasShareLinkForItem(ctx, sqlcgen.WorkspaceHasShareLinkForItemParams{
				WorkspaceID: workspaceID,
				ItemID:      opts.ItemID,
			})
			if err != nil {
				return page, err
			}
			if !hasLinks {
				return page, ErrNotFound
			}
		} else if itemErr != nil {
			return page, itemErr
		}
	}

	includeRevoked := int64(0)
	if opts.IncludeRevoked {
		includeRevoked = 1
	}
	now := s.clock.Now().UTC()
	rows, err := q.ListShareLinksForWorkspace(ctx, sqlcgen.ListShareLinksForWorkspaceParams{
		WorkspaceID:    workspaceID,
		ItemID:         opts.ItemID,
		IncludeRevoked: includeRevoked,
		Lifecycle:      opts.Lifecycle,
		Now:            sql.NullString{String: db.FormatTime(now), Valid: true},
		BeforeTime:     position.Timestamp,
		BeforeID:       position.ID,
		PageSize:       int64(limit + 1),
	})
	if err != nil {
		return page, err
	}

	built, err := pagination.BuildPage(rows, limit, func(row sqlcgen.ListShareLinksForWorkspaceRow) pagination.Cursor {
		return pagination.Cursor{Timestamp: row.CreatedAt, ID: row.ID}
	})
	if err != nil {
		return page, err
	}

	cfg := s.cfgFn()
	items := make([]ShareLink, 0, len(built.Items))
	for _, row := range built.Items {
		items = append(items, s.toOwnerView(ctx, cfg, now, userID, ownerRowFromList(row)))
	}
	return pagination.Page[ShareLink]{
		Items:      items,
		NextCursor: built.NextCursor,
		HasMore:    built.HasMore,
	}, nil
}

// Get returns one Share Link owned by workspaceID.
func (s *Service) Get(ctx context.Context, workspaceID, userID, shareID string) (ShareLink, error) {
	if _, err := id.Parse(id.PrefixShareLink, shareID); err != nil {
		return ShareLink{}, ErrNotFound
	}
	row, err := s.store.Queries().GetShareLinkForWorkspace(ctx, sqlcgen.GetShareLinkForWorkspaceParams{
		WorkspaceID: workspaceID,
		ID:          shareID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return ShareLink{}, ErrNotFound
	}
	if err != nil {
		return ShareLink{}, err
	}
	return s.toOwnerView(ctx, s.cfgFn(), s.clock.Now().UTC(), userID, ownerRowFromGet(row)), nil
}

// Update edits a Share Link in place without rotating its token.
func (s *Service) Update(ctx context.Context, p *authctx.Principal, shareID string, input UpdateInput, clientIP string) (ShareLink, error) {
	if _, err := id.Parse(id.PrefixShareLink, shareID); err != nil {
		return ShareLink{}, ErrNotFound
	}
	if input.ClearExpiration && input.ExpiresAt != nil {
		return ShareLink{}, fmt.Errorf("%w: cannot both set and clear expiration", ErrValidation)
	}
	var nextLabel *string
	if input.Label != nil {
		trimmed, err := validateLabel(*input.Label)
		if err != nil {
			return ShareLink{}, err
		}
		nextLabel = &trimmed
	}

	if input.ClearPassword && input.Password != nil {
		return ShareLink{}, fmt.Errorf("%w: cannot both set and clear password", ErrValidation)
	}
	passwordHash, err := s.hashOptionalPassword(input.Password)
	if err != nil {
		return ShareLink{}, err
	}
	var updatedRow sqlcgen.GetShareLinkForWorkspaceRow
	var change wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetShareLinkForWorkspace(ctx, sqlcgen.GetShareLinkForWorkspaceParams{
			WorkspaceID: p.WorkspaceID,
			ID:          shareID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if row.UserID != p.UserID {
			return ErrNotFound
		}
		if row.RevokedAt.Valid {
			return ErrShareRevoked
		}

		now := s.clock.Now().UTC()
		// Final expiry also prevents old unlock cookies from becoming usable again.
		if shareHasExpired(row.ExpiresAt, now) {
			return ErrShareExpired
		}
		label := row.Label
		if nextLabel != nil {
			label = *nextLabel
		}
		expiresAt := row.ExpiresAt
		switch {
		case input.ClearExpiration:
			expiresAt = sql.NullString{}
		case input.ExpiresAt != nil:
			exp := input.ExpiresAt.UTC()
			if !exp.After(now) {
				return fmt.Errorf("%w: expiration must be in the future", ErrValidation)
			}
			expiresAt = sql.NullString{String: db.FormatTime(exp), Valid: true}
		}
		expiresAt, err = capExpiryTx(ctx, q, s.cfgFn(), now, expiresAt)
		if err != nil {
			return err
		}

		passwordChanged := input.Password != nil || (input.ClearPassword && row.PasswordHash.Valid)
		if passwordChanged {
			row.PasswordCiphertext, err = s.encryptPasswordCopy(ctx, p.UserID, shareID, input.Password)
			if err != nil {
				return err
			}
			row.PasswordHash = passwordHash
			row.PasswordVersion++
		}

		nowStr := db.FormatTime(now)
		affected, err := q.UpdateShareLinkForWorkspace(ctx, sqlcgen.UpdateShareLinkForWorkspaceParams{
			Label:              label,
			ExpiresAt:          expiresAt,
			PasswordHash:       row.PasswordHash,
			PasswordCiphertext: row.PasswordCiphertext,
			PasswordVersion:    row.PasswordVersion,
			UpdatedAt:          nowStr,
			WorkspaceID:        p.WorkspaceID,
			ID:                 shareID,
		})
		if err != nil {
			return err
		}
		if affected == 0 {
			return ErrShareRevoked
		}

		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  p.WorkspaceID,
			Pillar:       "shares",
			ResourceType: "share_link",
			ResourceID:   shareID,
			ParentID:     row.ItemID,
			Op:           wsync.OpUpsert,
		})
		if err != nil {
			return err
		}
		if err := insertShareAuditTx(ctx, q, nowStr, p.WorkspaceID, "user", p.UserID, "share.updated", shareID, clientIP, map[string]any{
			"has_expiration":   expiresAt.Valid,
			"password_changed": passwordChanged,
		}); err != nil {
			return err
		}

		updatedRow, err = q.GetShareLinkForWorkspace(ctx, sqlcgen.GetShareLinkForWorkspaceParams{
			WorkspaceID: p.WorkspaceID,
			ID:          shareID,
		})
		return err
	})
	if err != nil {
		return ShareLink{}, err
	}
	s.NotifyChange(change)
	return s.toOwnerView(ctx, s.cfgFn(), s.clock.Now().UTC(), p.UserID, ownerRowFromGet(updatedRow)), nil
}

func capExpiryTx(ctx context.Context, q *sqlcgen.Queries, cfg *config.Config, now time.Time, expiry sql.NullString) (sql.NullString, error) {
	if cfg == nil {
		return expiry, nil
	}
	hours := cfg.SharesMaxLifetimeHours
	setting, _ := cfg.Setting(config.SharesMaxLifetimeHoursKey)
	if !setting.Locked {
		// Read the committed cap inside the Share Link write transaction. The
		// settings transaction can commit just before the runtime snapshot refreshes.
		row, err := q.GetSetting(ctx, config.SharesMaxLifetimeHoursKey)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return sql.NullString{}, err
		}
		if err == nil {
			hours, err = strconv.Atoi(strings.TrimSpace(row.Value))
			if err != nil || hours < 0 || hours > config.MaxShareLifetimeHours {
				return sql.NullString{}, errors.New("shares: invalid stored maximum lifetime")
			}
		}
	}
	if hours == 0 {
		return expiry, nil
	}
	maxExpiry := db.FormatTime(now.Add(time.Duration(hours) * time.Hour))
	if !expiry.Valid || expiry.String > maxExpiry {
		return sql.NullString{String: maxExpiry, Valid: true}, nil
	}
	return expiry, nil
}

// Revoke permanently revokes one Share Link owned by p.WorkspaceID.
func (s *Service) Revoke(ctx context.Context, p *authctx.Principal, shareID, clientIP string) error {
	if _, err := id.Parse(id.PrefixShareLink, shareID); err != nil {
		return ErrNotFound
	}
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetShareLinkForWorkspace(ctx, sqlcgen.GetShareLinkForWorkspaceParams{
			WorkspaceID: p.WorkspaceID,
			ID:          shareID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if row.RevokedAt.Valid {
			return nil
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		affected, err := q.RevokeShareLinkForWorkspace(ctx, sqlcgen.RevokeShareLinkForWorkspaceParams{
			RevokedAt:     sql.NullString{String: nowStr, Valid: true},
			RevokedReason: "owner_revoked",
			UpdatedAt:     nowStr,
			WorkspaceID:   p.WorkspaceID,
			ID:            shareID,
		})
		if err != nil {
			return err
		}
		if affected == 0 {
			return nil
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  p.WorkspaceID,
			Pillar:       "shares",
			ResourceType: "share_link",
			ResourceID:   shareID,
			ParentID:     row.ItemID,
			Op:           wsync.OpDelete,
		})
		if err != nil {
			return err
		}
		return insertShareAuditTx(ctx, q, nowStr, p.WorkspaceID, "user", p.UserID, "share.revoked", shareID, clientIP, map[string]any{
			"reason": "owner_revoked",
		})
	})
	if err != nil {
		return err
	}
	s.NotifyChange(change)
	return nil
}

// RevokeForItemsTx permanently revokes all active Share Links targeting itemIDs
// inside an existing Drive writer transaction (such as Trash or final deletion).
func (s *Service) RevokeForItemsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, itemIDs []string, reason string) ([]wsync.Change, error) {
	if len(itemIDs) == 0 {
		return nil, nil
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var changes []wsync.Change
	for _, itemID := range itemIDs {
		shareIDs, err := q.ListActiveShareLinkIDsForItem(ctx, sqlcgen.ListActiveShareLinkIDsForItemParams{
			WorkspaceID: workspaceID,
			ItemID:      itemID,
		})
		if err != nil {
			return nil, err
		}
		if len(shareIDs) == 0 {
			continue
		}
		if _, err := q.RevokeActiveShareLinksForItem(ctx, sqlcgen.RevokeActiveShareLinksForItemParams{
			RevokedAt:     sql.NullString{String: nowStr, Valid: true},
			RevokedReason: reason,
			UpdatedAt:     nowStr,
			WorkspaceID:   workspaceID,
			ItemID:        itemID,
		}); err != nil {
			return nil, err
		}
		for _, shareID := range shareIDs {
			change, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "shares",
				ResourceType: "share_link",
				ResourceID:   shareID,
				ParentID:     itemID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return nil, err
			}
			changes = append(changes, change)
			if err := insertShareAuditTx(ctx, q, nowStr, workspaceID, "system", "drive", "share.revoked", shareID, "", map[string]any{
				"reason": reason,
			}); err != nil {
				return nil, err
			}
		}
	}
	return changes, nil
}

// TrashImpact reports how many active (unrevoked, unexpired) Share Links exist
// on the selected items and their descendants before trashing.
func (s *Service) TrashImpact(ctx context.Context, workspaceID string, itemIDs []string) (TrashImpact, error) {
	if len(itemIDs) == 0 || len(itemIDs) > drive.MaxTransferItems {
		return TrashImpact{}, drive.ErrInvalidSelection
	}
	now := sql.NullString{String: db.FormatTime(s.clock.Now().UTC()), Valid: true}
	var impact TrashImpact
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		seenPaths := make(map[string]struct{}, len(itemIDs))
		shareIDs := make(map[string]struct{})
		affectedItems := make(map[string]struct{})
		for _, itemID := range itemIDs {
			if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
				return ErrNotFound
			}
			row, err := q.GetActiveDriveItem(ctx, sqlcgen.GetActiveDriveItemParams{
				WorkspaceID: workspaceID,
				ID:          itemID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return err
			}
			if _, dup := seenPaths[row.RelPath]; dup {
				return drive.ErrInvalidSelection
			}
			seenPaths[row.RelPath] = struct{}{}
			links, err := q.ListActiveShareLinkIDsInSubtree(ctx, sqlcgen.ListActiveShareLinkIDsInSubtreeParams{
				WorkspaceID: workspaceID,
				RootPath:    row.RelPath,
				ChildStart:  row.RelPath + "/",
				ChildEnd:    row.RelPath + "0",
				Now:         now,
			})
			if err != nil {
				return err
			}
			for _, link := range links {
				shareIDs[link.ID] = struct{}{}
				affectedItems[link.ItemID] = struct{}{}
			}
		}
		impact.ActiveShareCount = len(shareIDs)
		impact.AffectedItemCount = len(affectedItems)
		return nil
	})
	return impact, err
}

// ResolvePublic validates an anonymous token against policy, owner status,
// expiry, revocation, index state, and live Storage Backend presence.
// Password-protected links return ErrLocked without a valid unlock cookie.
func (s *Service) ResolvePublic(ctx context.Context, rawToken, clientIP, unlockCookie string) (ResolvedPublic, error) {
	resolved, err := s.resolveLivePublic(ctx, rawToken, clientIP)
	if err != nil {
		return ResolvedPublic{}, err
	}
	if resolved.PasswordProtected && !s.validUnlock(resolved, unlockCookie) {
		return ResolvedPublic{}, ErrLocked
	}
	return resolved, nil
}

// ResolvePublicPage resolves the HTML shell. Its handler emits generic
// metadata for protected links regardless of unlock state.
func (s *Service) ResolvePublicPage(ctx context.Context, rawToken, clientIP string) (ResolvedPublic, error) {
	return s.resolveLivePublic(ctx, rawToken, clientIP)
}

func (s *Service) resolveLivePublic(ctx context.Context, rawToken, clientIP string) (ResolvedPublic, error) {
	resolved, err := s.lookupLimited(ctx, rawToken, clientIP, shareRequest)
	if err != nil {
		return ResolvedPublic{}, err
	}
	if err := s.inspectLiveTarget(ctx, &resolved); err != nil {
		return ResolvedPublic{}, s.publicFileError(clientIP, err)
	}
	return resolved, nil
}

func (s *Service) inspectLiveTarget(ctx context.Context, resolved *ResolvedPublic) error {
	if resolved.Share.Kind == "folder" {
		name, modified, err := s.drive.InspectSharedFolder(ctx, resolved.location(""))
		if err != nil {
			return err
		}
		resolved.Share.Name = name
		resolved.Share.ModifiedAt = modified
		resolved.Share.ContentType = "application/zip"
		resolved.Share.SizeBytes = 0
		return nil
	}
	live, err := s.drive.InspectLiveFile(ctx, resolved.WorkspaceID, resolved.ItemID)
	if err != nil {
		return err
	}
	resolved.Share.Name = live.Name
	resolved.Share.SizeBytes = live.Size
	resolved.Share.ModifiedAt = live.ModifiedAt
	resolved.Share.ContentType = detectContentType(live.Name)
	return nil
}

// OpenPublicDownload validates an anonymous token and opens the live file
// stream on the Storage Backend.
func (s *Service) OpenPublicDownload(ctx context.Context, rawToken, clientIP, unlockCookie, relative string, headersOnly bool) (ResolvedPublic, *drive.Content, error) {
	kind := shareRequest
	if headersOnly && relative != "" {
		kind = previewStreamRequest // Shared Markdown checks links without reading file bytes.
	}
	resolved, err := s.authorizePublic(ctx, rawToken, clientIP, unlockCookie, kind)
	if err != nil {
		return ResolvedPublic{}, nil, err
	}
	content, err := s.openPublicFile(ctx, resolved, relative)
	if err != nil {
		return ResolvedPublic{}, nil, s.publicItemError(resolved, clientIP, err)
	}
	resolved.Share.Name = content.Name
	resolved.Share.SizeBytes = content.Size
	resolved.Share.ContentType = detectContentType(content.Name)
	return resolved, content, nil
}

// authorizePublic checks the Share Link and unlock grant. The caller must
// use a Drive operation that validates live storage before returning data.
func (s *Service) authorizePublic(ctx context.Context, token, clientIP, unlock string, kind publicRequestKind) (ResolvedPublic, error) {
	resolved, err := s.lookupLimited(ctx, token, clientIP, kind)
	if err != nil {
		return ResolvedPublic{}, err
	}
	if resolved.PasswordProtected && !s.validUnlock(resolved, unlock) {
		// Missing targets are unavailable even without a cookie.
		if err := s.inspectLiveTarget(ctx, &resolved); err != nil {
			return ResolvedPublic{}, s.publicFileError(clientIP, err)
		}
		if kind == previewStreamRequest {
			s.limiter.RecordFailure(clientIP)
		}
		return ResolvedPublic{}, ErrLocked
	}
	return resolved, nil
}

func (s *Service) publicFileError(clientIP string, err error) error {
	if isLiveMissingError(err) {
		s.limiter.RecordFailure(clientIP)
		return ErrUnavailable
	}
	return err
}

func (s *Service) lookupLimited(ctx context.Context, rawToken, clientIP string, kind publicRequestKind) (ResolvedPublic, error) {
	if err := s.limiter.Allow(clientIP, kind); err != nil {
		return ResolvedPublic{}, err
	}
	resolved, err := s.lookupPublic(ctx, rawToken)
	if errors.Is(err, ErrUnavailable) {
		s.limiter.RecordFailure(clientIP)
	}
	return resolved, err
}

func (s *Service) lookupPublic(ctx context.Context, rawToken string) (ResolvedPublic, error) {
	s.unlocks.mu.RLock()
	cfg, epoch := s.cfgFn(), s.unlocks.epoch
	s.unlocks.mu.RUnlock()
	if cfg != nil && !cfg.SharesEnabled {
		return ResolvedPublic{}, ErrUnavailable
	}
	tokenHash, ok := hashPublicToken(rawToken)
	if !ok {
		return ResolvedPublic{}, ErrUnavailable
	}
	row, err := s.store.Queries().ResolvePublicShareLinkByTokenHash(ctx, tokenHash)
	if errors.Is(err, sql.ErrNoRows) {
		return ResolvedPublic{}, ErrUnavailable
	}
	if err != nil {
		return ResolvedPublic{}, err
	}
	now := s.clock.Now().UTC()
	if row.RevokedAt.Valid || row.OwnerStatus != "active" {
		return ResolvedPublic{}, ErrUnavailable
	}
	var expiresAt *time.Time
	if row.ExpiresAt.Valid {
		exp, err := parseTimestamp(row.ExpiresAt.String)
		if err != nil || !exp.After(now) {
			return ResolvedPublic{}, ErrUnavailable
		}
		expiresAt = &exp
	}
	if !row.DriveItemID.Valid ||
		(row.DriveItemKind.String != "file" && row.DriveItemKind.String != "folder") ||
		row.DriveItemClassification.String != "visible" ||
		row.DriveItemMissingSince.Int64 != 0 ||
		isTrashedPath(row.DriveItemPath.String) {
		return ResolvedPublic{}, ErrUnavailable
	}
	instanceName := "Outpost"
	if cfg != nil && strings.TrimSpace(cfg.InstanceName) != "" {
		instanceName = cfg.InstanceName
	}
	download := "/api/v1/public/shares/" + rawToken + "/download"
	if row.DriveItemKind.String == "folder" {
		download = "/api/v1/public/shares/" + rawToken + "/archive"
	}
	return ResolvedPublic{
		ShareID:           row.ID,
		WorkspaceID:       row.WorkspaceID,
		ItemID:            row.ItemID,
		PasswordProtected: row.PasswordHash.Valid,
		passwordHash:      row.PasswordHash,
		passwordVersion:   row.PasswordVersion,
		unlockEpoch:       epoch,
		Share: PublicShare{
			InstanceName: instanceName,
			Kind:         row.DriveItemKind.String,
			Name:         row.DriveItemName.String,
			SizeBytes:    row.DriveItemSizeBytes.Int64,
			ContentType:  detectContentType(row.DriveItemName.String),
			ModifiedAt:   time.Unix(0, row.DriveItemModifiedNs.Int64).UTC(),
			ExpiresAt:    expiresAt,
			DownloadURL:  download,
		},
	}, nil
}

type ownerShareRow struct {
	ID                      string
	WorkspaceID             string
	UserID                  string
	ItemID                  string
	TokenCiphertext         sql.NullString
	Label                   string
	Permission              string
	ExpiresAt               sql.NullString
	RevokedAt               sql.NullString
	RevokedReason           string
	CreatedAt               string
	UpdatedAt               string
	OwnerStatus             string
	PasswordProtected       bool
	HasPasswordCopy         bool
	ViewCount               int64
	DownloadCount           int64
	LastAccessedAt          sql.NullString
	DriveItemID             sql.NullString
	DriveItemName           sql.NullString
	DriveItemKind           sql.NullString
	DriveItemPath           sql.NullString
	DriveItemClassification sql.NullString
	DriveItemMissingSince   sql.NullInt64
}

func ownerRowFromGet(r sqlcgen.GetShareLinkForWorkspaceRow) ownerShareRow {
	return ownerShareRow{
		ID: r.ID, WorkspaceID: r.WorkspaceID, UserID: r.UserID, ItemID: r.ItemID,
		TokenCiphertext: r.TokenCiphertext, Label: r.Label, Permission: r.Permission,
		ExpiresAt: r.ExpiresAt, RevokedAt: r.RevokedAt, RevokedReason: r.RevokedReason,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, OwnerStatus: r.OwnerStatus, PasswordProtected: r.PasswordHash.Valid,
		HasPasswordCopy: r.PasswordCiphertext.Valid,
		ViewCount:       r.ViewCount, DownloadCount: r.DownloadCount, LastAccessedAt: r.LastAccessedAt,
		DriveItemID: r.DriveItemID, DriveItemName: r.DriveItemName, DriveItemKind: r.DriveItemKind,
		DriveItemPath: r.DriveItemPath, DriveItemClassification: r.DriveItemClassification,
		DriveItemMissingSince: r.DriveItemMissingSince,
	}
}

func ownerRowFromList(r sqlcgen.ListShareLinksForWorkspaceRow) ownerShareRow {
	return ownerShareRow{
		ID: r.ID, WorkspaceID: r.WorkspaceID, UserID: r.UserID, ItemID: r.ItemID,
		TokenCiphertext: r.TokenCiphertext, Label: r.Label, Permission: r.Permission,
		ExpiresAt: r.ExpiresAt, RevokedAt: r.RevokedAt, RevokedReason: r.RevokedReason,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, OwnerStatus: r.OwnerStatus, PasswordProtected: r.PasswordHash.Valid,
		HasPasswordCopy: r.HasPasswordCopy != 0,
		ViewCount:       r.ViewCount, DownloadCount: r.DownloadCount, LastAccessedAt: r.LastAccessedAt,
		DriveItemID: r.DriveItemID, DriveItemName: r.DriveItemName, DriveItemKind: r.DriveItemKind,
		DriveItemPath: r.DriveItemPath, DriveItemClassification: r.DriveItemClassification,
		DriveItemMissingSince: r.DriveItemMissingSince,
	}
}

func (s *Service) toOwnerView(ctx context.Context, cfg *config.Config, now time.Time, userID string, row ownerShareRow) ShareLink {
	created, _ := parseTimestamp(row.CreatedAt)
	updated, _ := parseTimestamp(row.UpdatedAt)
	view := ShareLink{
		ID:                row.ID,
		ItemID:            row.ItemID,
		Label:             row.Label,
		Permission:        row.Permission,
		RevokedReason:     row.RevokedReason,
		PasswordProtected: row.PasswordProtected,
		ViewCount:         row.ViewCount, DownloadCount: row.DownloadCount,
		CreatedAt: created,
		UpdatedAt: updated,
	}
	if row.DriveItemID.Valid && !isTrashedPath(row.DriveItemPath.String) {
		view.ItemName = row.DriveItemName.String
		view.ItemKind = row.DriveItemKind.String
		view.ItemPath = row.DriveItemPath.String
	}
	if row.ExpiresAt.Valid {
		if exp, err := parseTimestamp(row.ExpiresAt.String); err == nil {
			view.ExpiresAt = &exp
		}
	}
	if row.RevokedAt.Valid {
		if rev, err := parseTimestamp(row.RevokedAt.String); err == nil {
			view.RevokedAt = &rev
		}
	}
	if row.LastAccessedAt.Valid {
		if accessed, err := parseTimestamp(row.LastAccessedAt.String); err == nil {
			view.LastAccessedAt = &accessed
		}
	}

	view.Status = computeStatus(cfg, now, row, view.ExpiresAt)
	if view.Status == StatusRevoked || view.Status == StatusExpired {
		return view
	}
	view.CanRevealPassword = row.UserID == userID && row.PasswordProtected && row.HasPasswordCopy
	if row.TokenCiphertext.Valid && row.TokenCiphertext.String != "" {
		plain, err := s.crypto.DecryptForUser(ctx, userID, row.ID, shareTokenPurpose, row.TokenCiphertext.String)
		if err == nil && len(plain) > 0 {
			view.URL = buildShareURL(cfg, string(plain))
			view.CanCopy = true
		} else if err != nil && s.logger != nil {
			s.logger.WarnContext(ctx, "could not decrypt share link token copy", "share_id", row.ID, "error", err)
		}
	}
	return view
}

func shareHasExpired(expiresAt sql.NullString, now time.Time) bool {
	if !expiresAt.Valid {
		return false
	}
	expires, err := parseTimestamp(expiresAt.String)
	return err != nil || !expires.After(now)
}

func computeStatus(cfg *config.Config, now time.Time, row ownerShareRow, expiresAt *time.Time) string {
	if row.RevokedAt.Valid {
		return StatusRevoked
	}
	if expiresAt != nil && !expiresAt.After(now) {
		return StatusExpired
	}
	if !row.DriveItemID.Valid ||
		row.DriveItemMissingSince.Int64 != 0 ||
		row.DriveItemClassification.String != "visible" ||
		isTrashedPath(row.DriveItemPath.String) {
		return StatusTargetMissing
	}
	if (cfg != nil && !cfg.SharesEnabled) || row.OwnerStatus != "active" {
		return StatusPaused
	}
	return StatusActive
}

func generateOpaqueToken() (string, string, error) {
	raw := make([]byte, tokenByteLength)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		return "", "", fmt.Errorf("shares: generate token: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	digest := sha256.Sum256([]byte(token))
	return token, hex.EncodeToString(digest[:]), nil
}

func hashPublicToken(token string) (string, bool) {
	if len(token) != tokenCharLength {
		return "", false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(token)
	if err != nil || len(decoded) != tokenByteLength {
		return "", false
	}
	digest := sha256.Sum256([]byte(token))
	return hex.EncodeToString(digest[:]), true
}

func buildShareURL(cfg *config.Config, token string) string {
	base := ""
	if cfg != nil {
		base = strings.TrimRight(cfg.PublicURL, "/")
	}
	return base + "/s/" + token
}

func validateLabel(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if utf8.RuneCountInString(trimmed) > maxLabelLength {
		return "", fmt.Errorf("%w: label must be at most %d characters", ErrValidation, maxLabelLength)
	}
	return trimmed, nil
}

func isTrashedPath(rel string) bool {
	return rel == ".trash" || strings.HasPrefix(rel, ".trash/")
}

func isLiveMissingError(err error) bool {
	return errors.Is(err, drive.ErrNotFound) ||
		errors.Is(err, drive.ErrUnsafePath) ||
		errors.Is(err, drive.ErrUnavailable) ||
		errors.Is(err, drive.ErrIndexing)
}

func detectContentType(filename string) string {
	ext := strings.ToLower(path.Ext(filename))
	switch ext {
	case ".md", ".markdown":
		return "text/markdown"
	case ".txt":
		return "text/plain"
	case ".csv":
		return "text/csv"
	case ".tsv":
		return "text/tab-separated-values"
	case ".json":
		return "application/json"
	case ".pdf":
		return "application/pdf"
	}
	if ct := mime.TypeByExtension(ext); ct != "" {
		if media, _, err := mime.ParseMediaType(ct); err == nil && media != "" {
			return media
		}
	}
	return "application/octet-stream"
}

func parseTimestamp(raw string) (time.Time, error) {
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, err
	}
	return t.UTC(), nil
}

func insertShareAuditTx(ctx context.Context, q *sqlcgen.Queries, nowStr, workspaceID, actorType, actorID, action, shareID, clientIP string, meta map[string]any) error {
	auditID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	metaJSON := "{}"
	if len(meta) > 0 {
		raw, err := json.Marshal(meta)
		if err != nil {
			return err
		}
		metaJSON = string(raw)
	}
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           auditID,
		WorkspaceID:  sql.NullString{String: workspaceID, Valid: workspaceID != ""},
		ActorType:    actorType,
		ActorID:      actorID,
		Action:       action,
		TargetType:   sql.NullString{String: "share_link", Valid: true},
		TargetID:     sql.NullString{String: shareID, Valid: shareID != ""},
		ClientIp:     sql.NullString{String: clientIP, Valid: clientIP != ""},
		MetadataJson: metaJSON,
		CreatedAt:    nowStr,
	})
}
