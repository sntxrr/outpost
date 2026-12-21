package mobilepush

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	// SigningKeySettingKey is the instance_settings key storing the Instance's
	// EncryptForInstance-wrapped Ed25519 signing seed.
	SigningKeySettingKey = "internal.mobile_push.signing_key"
	// StateSettingKey is the instance_settings key storing non-secret
	// enrollment, heartbeat, revocation, and operator notice metadata.
	StateSettingKey = "internal.mobile_push.state"

	signingKeyRecordID      = "mobile_push_signing_key"
	signingKeyCryptoPurpose = "mobile_push_ed25519_key"

	maxRevokedReasonRunes = 500
)

type storedSigningKey struct {
	Seed string `json:"seed"`
}

type storedState struct {
	RelayInstanceID string     `json:"relay_instance_id,omitempty"`
	EnrolledAt      *time.Time `json:"enrolled_at,omitempty"`
	LastHeartbeatAt *time.Time `json:"last_heartbeat_at,omitempty"`
	RevokedAt       *time.Time `json:"revoked_at,omitempty"`
	RevokedReason   string     `json:"revoked_reason,omitempty"`
	Notices         []Notice   `json:"notices,omitempty"`
}

func (s *Service) loadOrCreateSigningKey(ctx context.Context) (ed25519.PrivateKey, error) {
	s.keyMu.Lock()
	if len(s.signingKey) == ed25519.PrivateKeySize {
		cp := make(ed25519.PrivateKey, len(s.signingKey))
		copy(cp, s.signingKey)
		s.keyMu.Unlock()
		return cp, nil
	}
	s.keyMu.Unlock()

	if key, ok, err := s.loadSigningKey(ctx, s.store.Queries()); err != nil {
		return nil, err
	} else if ok {
		s.cacheSigningKey(key)
		return key, nil
	}

	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		return nil, fmt.Errorf("mobilepush: generate Ed25519 seed: %w", err)
	}
	defer clear(seed)

	raw, err := json.Marshal(storedSigningKey{
		Seed: base64.RawURLEncoding.EncodeToString(seed),
	})
	if err != nil {
		return nil, fmt.Errorf("mobilepush: marshal signing key: %w", err)
	}
	defer clear(raw)

	envelope, err := s.crypto.EncryptForInstance(ctx, signingKeyRecordID, signingKeyCryptoPurpose, raw)
	if err != nil {
		return nil, fmt.Errorf("mobilepush: encrypt signing key: %w", err)
	}

	var resolved ed25519.PrivateKey
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// Re-check inside WriteTx so concurrent callers converge on one key.
		if existing, ok, lerr := s.loadSigningKey(ctx, q); lerr != nil {
			return lerr
		} else if ok {
			resolved = existing
			return nil
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
			Key:       SigningKeySettingKey,
			Value:     envelope,
			UpdatedAt: nowStr,
		}); err != nil {
			return fmt.Errorf("mobilepush: persist signing key: %w", err)
		}
		resolved = ed25519.NewKeyFromSeed(seed)
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.cacheSigningKey(resolved)
	return resolved, nil
}

func (s *Service) loadSigningKey(ctx context.Context, q *sqlcgen.Queries) (ed25519.PrivateKey, bool, error) {
	row, err := q.GetSetting(ctx, SigningKeySettingKey)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("mobilepush: read signing key: %w", err)
	}
	plain, err := s.crypto.DecryptForInstance(ctx, signingKeyRecordID, signingKeyCryptoPurpose, row.Value)
	if err != nil {
		return nil, false, fmt.Errorf("mobilepush: decrypt signing key: %w", err)
	}
	defer clear(plain)

	var stored storedSigningKey
	if err := json.Unmarshal(plain, &stored); err != nil {
		return nil, false, fmt.Errorf("mobilepush: decode signing key: %w", err)
	}
	seed, err := base64.RawURLEncoding.DecodeString(stored.Seed)
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, false, errors.New("mobilepush: stored Ed25519 seed is invalid")
	}
	defer clear(seed)

	return ed25519.NewKeyFromSeed(seed), true, nil
}

func (s *Service) hasSigningKeyTx(ctx context.Context, q *sqlcgen.Queries) (bool, error) {
	row, err := q.GetSetting(ctx, SigningKeySettingKey)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("mobilepush: check signing key: %w", err)
	}
	return strings.TrimSpace(row.Value) != "", nil
}

func (s *Service) cacheSigningKey(key ed25519.PrivateKey) {
	s.keyMu.Lock()
	defer s.keyMu.Unlock()
	if len(s.signingKey) > 0 {
		clear(s.signingKey)
	}
	s.signingKey = make(ed25519.PrivateKey, len(key))
	copy(s.signingKey, key)
}

func (s *Service) loadState(ctx context.Context) (storedState, error) {
	return loadStateTx(ctx, s.store.Queries())
}

func loadStateTx(ctx context.Context, q *sqlcgen.Queries) (storedState, error) {
	row, err := q.GetSetting(ctx, StateSettingKey)
	if errors.Is(err, sql.ErrNoRows) {
		return storedState{}, nil
	}
	if err != nil {
		return storedState{}, fmt.Errorf("mobilepush: read state: %w", err)
	}
	var st storedState
	if strings.TrimSpace(row.Value) == "" {
		return storedState{}, nil
	}
	if err := json.Unmarshal([]byte(row.Value), &st); err != nil {
		return storedState{}, fmt.Errorf("mobilepush: decode state: %w", err)
	}
	return st, nil
}

func saveStateTx(ctx context.Context, q *sqlcgen.Queries, st storedState, nowStr string) error {
	raw, err := json.Marshal(st)
	if err != nil {
		return fmt.Errorf("mobilepush: encode state: %w", err)
	}
	if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
		Key:       StateSettingKey,
		Value:     string(raw),
		UpdatedAt: nowStr,
	}); err != nil {
		return fmt.Errorf("mobilepush: save state: %w", err)
	}
	return nil
}

// sanitizeNotices enforces plain-text safety and caps to at most wire.MaxNotices
// (5) items and wire.MaxNoticeTextLen (500) characters per notice.
func sanitizeNotices(in []wire.OperatorNotice) []Notice {
	out := make([]Notice, 0, min(len(in), wire.MaxNotices))
	seen := make(map[string]struct{}, wire.MaxNotices)
	for _, n := range in {
		if len(out) >= wire.MaxNotices {
			break
		}
		id := sanitizePlainText(n.ID, 128)
		text := sanitizePlainText(n.Text, wire.MaxNoticeTextLen)
		publishedAt := sanitizeNoticeTimestamp(n.PublishedAt)
		if id == "" || text == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, Notice{
			ID:          id,
			Text:        text,
			PublishedAt: publishedAt,
		})
	}
	return out
}

func sanitizeNoticeTimestamp(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	ts, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return ""
	}
	return ts.UTC().Format(time.RFC3339)
}

func sanitizePlainText(raw string, maxRunes int) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(trimmed))
	count := 0
	for _, r := range trimmed {
		if maxRunes > 0 && count >= maxRunes {
			break
		}
		switch {
		case r == '\r' || r == '\n' || r == '\t':
			b.WriteByte(' ')
			count++
		case unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
			count++
		}
	}
	return strings.TrimSpace(b.String())
}

func noticesEqual(a, b []Notice) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
