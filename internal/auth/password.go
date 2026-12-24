package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	MinPasswordLength    = 8
	MaxPasswordByteCount = 1024
)

// Argon2Params configures Argon2id password hashing cost parameters.
type Argon2Params struct {
	Memory      uint32
	Iterations  uint32
	Parallelism uint8
	SaltLength  uint32
	KeyLength   uint32
}

// DefaultArgon2Params returns production-strength Argon2id parameters.
func DefaultArgon2Params() Argon2Params {
	return Argon2Params{
		Memory:      64 * 1024,
		Iterations:  3,
		Parallelism: 2,
		SaltLength:  16,
		KeyLength:   32,
	}
}

func (p Argon2Params) withDefaults() Argon2Params {
	def := DefaultArgon2Params()
	if p.Memory == 0 {
		p.Memory = def.Memory
	}
	if p.Iterations == 0 {
		p.Iterations = def.Iterations
	}
	if p.Parallelism == 0 {
		p.Parallelism = def.Parallelism
	}
	if p.SaltLength == 0 {
		p.SaltLength = def.SaltLength
	}
	if p.KeyLength == 0 {
		p.KeyLength = def.KeyLength
	}
	return p
}

// ValidatePassword checks Outpost's built-in password policy.
func ValidatePassword(password string) error {
	if utf8.RuneCountInString(password) < MinPasswordLength {
		return fmt.Errorf("%w: password must be at least %d characters", ErrValidation, MinPasswordLength)
	}
	if len(password) > MaxPasswordByteCount {
		return fmt.Errorf("%w: password exceeds maximum length", ErrValidation)
	}
	return nil
}

// HashPassword hashes password with Argon2id and encodes it in standard PHC format:
// $argon2id$v=19$m=<memory>,t=<iterations>,p=<parallelism>$<b64_salt>$<b64_hash>
func HashPassword(password string, params Argon2Params) (string, error) {
	params = params.withDefaults()
	salt := make([]byte, params.SaltLength)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return "", fmt.Errorf("auth: generate password salt: %w", err)
	}

	hash := argon2.IDKey([]byte(password), salt, params.Iterations, params.Memory, params.Parallelism, params.KeyLength)
	defer clear(hash)

	b64Salt := base64.RawStdEncoding.EncodeToString(salt)
	b64Hash := base64.RawStdEncoding.EncodeToString(hash)

	return fmt.Sprintf(
		"$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version,
		params.Memory,
		params.Iterations,
		params.Parallelism,
		b64Salt,
		b64Hash,
	), nil
}

// VerifyPassword verifies password against a PHC-encoded Argon2id hash in constant time.
func VerifyPassword(password, encoded string) (bool, error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return false, errors.New("auth: invalid argon2id hash format")
	}

	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false, errors.New("auth: unsupported argon2id version")
	}

	var memory, iterations uint32
	var parallelism uint8
	for _, kv := range strings.Split(parts[3], ",") {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			return false, errors.New("auth: malformed argon2id parameters")
		}
		n, err := strconv.ParseUint(v, 10, 32)
		if err != nil {
			return false, errors.New("auth: malformed argon2id parameter value")
		}
		switch k {
		case "m":
			memory = uint32(n)
		case "t":
			iterations = uint32(n)
		case "p":
			if n == 0 || n > 255 {
				return false, errors.New("auth: invalid argon2id parallelism")
			}
			parallelism = uint8(n)
		default:
			return false, errors.New("auth: unknown argon2id parameter")
		}
	}
	if memory == 0 || iterations == 0 || parallelism == 0 {
		return false, errors.New("auth: incomplete argon2id parameters")
	}

	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) == 0 {
		return false, errors.New("auth: invalid argon2id salt")
	}
	expectedHash, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(expectedHash) == 0 {
		return false, errors.New("auth: invalid argon2id digest")
	}

	computed := argon2.IDKey([]byte(password), salt, iterations, memory, parallelism, uint32(len(expectedHash)))
	defer clear(computed)

	return subtle.ConstantTimeCompare(computed, expectedHash) == 1, nil
}

// ChangePasswordInput holds inputs for changing an authenticated User's password.
type ChangePasswordInput struct {
	UserID               string
	WorkspaceID          string
	SessionID            string
	CurrentPassword      string
	NewPassword          string
	RevokeOtherSessions  bool
	RevokeMCPConnections bool
	ClientIP             string
}

func (s *Service) getDummyHash() string {
	s.dummyHashOnce.Do(func() {
		h, err := HashPassword("outpost-dummy-timing-equalizer-password", s.argon2)
		if err == nil {
			s.dummyHash = h
		}
	})
	return s.dummyHash
}

// ChangePassword updates the authenticated User's Argon2id password hash.
// Callers must enforce step-up re-authentication before invoking ChangePassword.
func (s *Service) ChangePassword(ctx context.Context, in ChangePasswordInput) error {
	if err := ValidatePassword(in.NewPassword); err != nil {
		return err
	}
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, in.UserID)
	if err != nil {
		return ErrNotFound
	}
	if uRow.PasswordHash.Valid && uRow.PasswordHash.String != "" {
		ok, verr := VerifyPassword(in.CurrentPassword, uRow.PasswordHash.String)
		if verr != nil || !ok {
			return ErrInvalidCredentials
		}
	}

	newHash, err := HashPassword(in.NewPassword, s.argon2)
	if err != nil {
		return err
	}

	nowStr := db.FormatTime(s.clock.Now())
	var revokedIDs, revokedMCPFamilies []string
	var revokedFamilies []RevokedOAuthFamily
	var pushChanges []wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if err := requireCurrentCredentials(ctx, q, in.UserID, uRow.AuthGeneration); err != nil {
			return err
		}
		if in.SessionID != "" {
			_, err := q.GetUsableSession(ctx, sqlcgen.GetUsableSessionParams{
				ID: in.SessionID, UserID: in.UserID, WorkspaceID: in.WorkspaceID, Now: db.FormatTime(s.clock.Now()),
			})
			if errors.Is(err, sql.ErrNoRows) {
				return authctx.ErrUnauthenticated
			}
			if err != nil {
				return err
			}
		}
		if err := q.UpdateUserPasswordHash(ctx, sqlcgen.UpdateUserPasswordHashParams{
			PasswordHash: sql.NullString{String: newHash, Valid: true},
			UpdatedAt:    nowStr,
			ID:           in.UserID,
		}); err != nil {
			return err
		}

		if err := q.DeleteUserMFAChallenges(ctx, in.UserID); err != nil {
			return err
		}
		if err := q.DeleteUserMobilePairingCodes(ctx, in.UserID); err != nil {
			return err
		}

		if in.RevokeOtherSessions && in.SessionID != "" {
			ids, lerr := q.ListOtherActiveSessionIDsForUser(ctx, sqlcgen.ListOtherActiveSessionIDsForUserParams{
				UserID: in.UserID,
				ID:     in.SessionID,
			})
			if lerr != nil {
				return lerr
			}
			revokedIDs = ids
			revokedFamilies, lerr = teardownOtherAPIOAuthFamiliesForUserTx(ctx, q, in.UserID, in.SessionID, oauthTeardownParams{
				WorkspaceID: in.WorkspaceID,
				ActorType:   "user",
				ActorID:     in.UserID,
				Reason:      OAuthTeardownReasonPasswordChanged,
				ClientIP:    in.ClientIP,
				NowStr:      nowStr,
				Clock:       s.clock,
				PushChanges: &pushChanges,
				TxHook:      s.pushRelayTxHook(),
			})
			if lerr != nil {
				return lerr
			}
			if _, rerr := q.RevokeOtherSessionsForUser(ctx, sqlcgen.RevokeOtherSessionsForUserParams{
				RevokedAt: sql.NullString{String: nowStr, Valid: true},
				UserID:    in.UserID,
				ID:        in.SessionID,
			}); rerr != nil {
				return rerr
			}
			if perr := deleteOtherPushSubscriptionsTx(ctx, q, s.clock, in.UserID, in.SessionID, &pushChanges); perr != nil {
				return perr
			}
		}

		if in.RevokeMCPConnections {
			var merr error
			revokedMCPFamilies, merr = q.DeleteUserMCPOAuthFamilies(ctx, in.UserID)
			if merr != nil {
				return merr
			}
			if _, merr = q.DeleteUserPendingMCPApprovals(ctx, in.UserID); merr != nil {
				return merr
			}
			if _, merr = q.DeleteUserPendingMCPCodes(ctx, in.UserID); merr != nil {
				return merr
			}
		}

		meta := map[string]any{"revoked_other_sessions": len(revokedIDs)}
		if in.RevokeMCPConnections {
			meta["revoked_mcp_connections"] = len(revokedMCPFamilies)
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: in.WorkspaceID,
			ActorType:   "user",
			ActorID:     in.UserID,
			Action:      "auth.password_changed",
			TargetType:  "user",
			TargetID:    in.UserID,
			ClientIP:    in.ClientIP,
			Metadata:    meta,
		})
	})
	if err != nil {
		return err
	}

	for _, sid := range revokedIDs {
		s.disconnectCredential(sid, OAuthTeardownReasonPasswordChanged)
	}
	s.finishOAuthFamilyTeardown(revokedFamilies)
	for _, family := range revokedMCPFamilies {
		s.disconnectCredential(family, OAuthTeardownReasonPasswordChanged)
	}
	s.notifyWorkspaceChanges(pushChanges)
	return nil
}
