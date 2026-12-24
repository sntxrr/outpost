package auth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func EnableHybridOffline(ctx context.Context, store *db.Store, cfg *config.Config, clk clock.Clock) error {
	mode, _ := cfg.Setting("auth.login_mode")
	if cfg.AuthLoginMode != "oidc_only" {
		return errors.New("break-glass enable-hybrid requires OIDC-only login mode")
	}
	if mode.Locked {
		return fmt.Errorf("auth.login_mode is managed by %s; change the configured value to hybrid", mode.Source)
	}
	return store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := db.FormatTime(clk.Now())
		if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: "auth.login_mode", Value: "hybrid", UpdatedAt: now}); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			ActorType: "cli", ActorID: "cli", Action: "cli.break_glass_enable_hybrid", TargetType: "instance",
		})
	})
}

func ResetAdminPasswordOffline(ctx context.Context, store *db.Store, clk clock.Clock, identifier, password string) error {
	if err := ValidatePassword(password); err != nil {
		return err
	}
	hash, err := HashPassword(password, Argon2Params{})
	if err != nil {
		return err
	}
	return recoverAdminOffline(ctx, store, clk, identifier, ResetPassword, hash)
}

func DisableAdminTOTPOffline(ctx context.Context, store *db.Store, clk clock.Clock, identifier string) error {
	return recoverAdminOffline(ctx, store, clk, identifier, ResetTOTP, "")
}

func recoverAdminOffline(ctx context.Context, store *db.Store, clk clock.Clock, identifier string, kind ResetKind, hash string) error {
	identifier = strings.ToLower(strings.TrimSpace(identifier))
	return store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
			Email: identifier, Username: identifier,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (row.IsAdmin == 0 || row.Status != "active")) {
			return errors.New("active Admin not found")
		}
		if err != nil {
			return err
		}
		now := db.FormatTime(clk.Now())
		reason := OAuthTeardownReasonBreakGlassPasswordReset
		action := "cli.break_glass_reset_password"
		if kind == ResetTOTP {
			reason = OAuthTeardownReasonBreakGlassTOTPDisable
			action = "cli.break_glass_disable_totp"
		}
		// Offline CLI recovery executes without a live auth.Service, so runtime
		// post-commit SSE/Push Relay hooks are not invoked here (see
		// OAuthPushRelayHook for Wave 2 cascade/startup reconciliation).
		if _, _, err := applyAccountRecovery(ctx, q, userRecordFromByIdentifierRow(row), kind, hash, now, oauthTeardownParams{
			WorkspaceID: row.WorkspaceID,
			ActorType:   "cli",
			ActorID:     "cli",
			Reason:      reason,
			NowStr:      now,
			Clock:       clk,
		}); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			WorkspaceID: row.WorkspaceID, ActorType: "cli", ActorID: "cli", Action: action,
			TargetType: "user", TargetID: row.ID,
		})
	})
}
