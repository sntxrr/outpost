package auth_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

func TestMobilePairingInvalidatedByAuthGenerationAndSessionExpiry(t *testing.T) {
	t.Parallel()

	f := newTeardownFixture(t)
	ctx := context.Background()

	// 1. Advancing auth_generation (e.g. TOTP toggle or break-glass) invalidates unused code.
	code1, err := f.svc.CreateMobilePairingCode(ctx, f.adminPrincip, "127.0.0.1")
	if err != nil {
		t.Fatalf("CreateMobilePairingCode(1): %v", err)
	}
	if _, err := f.store.Writer().ExecContext(ctx, `UPDATE users SET auth_generation = auth_generation + 1 WHERE id = ?`, f.admin.ID); err != nil {
		t.Fatalf("bump auth_generation: %v", err)
	}
	_, err = f.svc.ExchangeMobilePairingCode(ctx, auth.ExchangeMobilePairingInput{
		Code:     code1.Code,
		ClientIP: "127.0.0.1",
	})
	if !errors.Is(err, auth.ErrInvalidMobilePairingCode) {
		t.Fatalf("exchange after auth_generation bump = %v, want ErrInvalidMobilePairingCode", err)
	}

	// 2. Natural expiry of creator session (idle_expires_at <= now) invalidates unused code
	// even if the pairing code's own 2-minute TTL has not elapsed yet.
	code2, err := f.svc.CreateMobilePairingCode(ctx, f.adminPrincip, "127.0.0.1")
	if err != nil {
		t.Fatalf("CreateMobilePairingCode(2): %v", err)
	}
	pastStr := db.FormatTime(f.clk.Now().UTC().Add(-time.Second))
	if _, err := f.store.Writer().ExecContext(ctx, `UPDATE sessions SET idle_expires_at = ? WHERE id = ?`, pastStr, f.adminSess.ID); err != nil {
		t.Fatalf("expire creator session: %v", err)
	}
	_, err = f.svc.ExchangeMobilePairingCode(ctx, auth.ExchangeMobilePairingInput{
		Code:     code2.Code,
		ClientIP: "127.0.0.1",
	})
	if !errors.Is(err, auth.ErrInvalidMobilePairingCode) {
		t.Fatalf("exchange after creator session expiry = %v, want ErrInvalidMobilePairingCode", err)
	}
}
