package crypto_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func randomKeyBase64(t *testing.T) string {
	t.Helper()
	b := make([]byte, crypto.KeySize)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return base64.StdEncoding.EncodeToString(b)
}

func openTestDB(t *testing.T) *db.Store {
	t.Helper()
	return dbtest.Open(t, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)),
	})
}

func TestEnvelopeAEADPerUserAndInstanceDEKWithAADBinding(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	store := openTestDB(t)
	ring, err := crypto.ParseKeyRing("k1:" + randomKeyBase64(t))
	if err != nil {
		t.Fatalf("ParseKeyRing: %v", err)
	}
	svc, err := crypto.NewService(store, ring, clock.NewFake(time.Time{}))
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Instance DEK round-trip.
	oidcSecret := []byte("super-secret-oidc-client-secret")
	instEnc, err := svc.EncryptForInstance(ctx, "oidc_primary", "oidc_client_secret", oidcSecret)
	if err != nil {
		t.Fatalf("EncryptForInstance: %v", err)
	}
	env, err := crypto.DecodeEnvelope(instEnc)
	if err != nil {
		t.Fatalf("DecodeEnvelope: %v", err)
	}
	if env.Version != crypto.EnvelopeVersion1 || env.Alg != crypto.AlgXChaCha20Poly1305 {
		t.Fatalf("unexpected envelope metadata: %+v", env)
	}
	instPlain, err := svc.DecryptForInstance(ctx, "oidc_primary", "oidc_client_secret", instEnc)
	if err != nil {
		t.Fatalf("DecryptForInstance: %v", err)
	}
	if !bytes.Equal(instPlain, oidcSecret) {
		t.Fatalf("DecryptForInstance = %q, want %q", instPlain, oidcSecret)
	}

	// Per-User DEK round-trip + fresh nonces on identical plaintexts.
	userA := "usr_0195a7e2-0000-7000-8000-000000000001"
	userB := "usr_0195a7e2-0000-7000-8000-000000000002"
	secret := []byte("imap-app-specific-password")

	enc1, err := svc.EncryptForUser(ctx, userA, "mac_1", "mail_imap_password", secret)
	if err != nil {
		t.Fatalf("EncryptForUser(1): %v", err)
	}
	enc2, err := svc.EncryptForUser(ctx, userA, "mac_1", "mail_imap_password", secret)
	if err != nil {
		t.Fatalf("EncryptForUser(2): %v", err)
	}
	if enc1 == enc2 {
		t.Fatal("expected distinct 192-bit random nonces to produce distinct ciphertexts")
	}

	plain, err := svc.DecryptForUser(ctx, userA, "mac_1", "mail_imap_password", enc1)
	if err != nil {
		t.Fatalf("DecryptForUser: %v", err)
	}
	if !bytes.Equal(plain, secret) {
		t.Fatalf("DecryptForUser = %q, want %q", plain, secret)
	}

	// Associated Data binding MUST reject swapped ciphertexts across record_id, purpose, or User.
	if _, err := svc.DecryptForUser(ctx, userA, "mac_2", "mail_imap_password", enc1); !errors.Is(err, crypto.ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed for swapped record_id, got %v", err)
	}
	if _, err := svc.DecryptForUser(ctx, userA, "mac_1", "mail_smtp_password", enc1); !errors.Is(err, crypto.ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed for swapped purpose, got %v", err)
	}
	if err := svc.EnsureUserDEK(ctx, userB); err != nil {
		t.Fatalf("EnsureUserDEK(userB): %v", err)
	}
	if _, err := svc.DecryptForUser(ctx, userB, "mac_1", "mail_imap_password", enc1); !errors.Is(err, crypto.ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed for swapped User, got %v", err)
	}
	if _, err := svc.DecryptForInstance(ctx, "mac_1", "mail_imap_password", enc1); !errors.Is(err, crypto.ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed for User ciphertext decrypted as Instance, got %v", err)
	}
}

func TestMultiKeyRingRotationAndStartupVerification(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	store := openTestDB(t)
	k1 := randomKeyBase64(t)
	k2 := randomKeyBase64(t)
	kWrong := randomKeyBase64(t)

	// Boot 1: single key k1 wraps User A's DEK and Instance DEK.
	ring1, err := crypto.ParseKeyRing("k1:" + k1)
	if err != nil {
		t.Fatalf("ParseKeyRing(k1): %v", err)
	}
	svc1, err := crypto.NewService(store, ring1, clock.NewFake(time.Time{}))
	if err != nil {
		t.Fatalf("NewService(1): %v", err)
	}
	userA := "usr_0195a7e2-0000-7000-8000-000000000010"
	userB := "usr_0195a7e2-0000-7000-8000-000000000020"
	if err := svc1.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}
	encA, err := svc1.EncryptForUser(ctx, userA, "syn_1", "dav_password", []byte("secret-a"))
	if err != nil {
		t.Fatalf("EncryptForUser(A): %v", err)
	}
	svc1.Close()

	// Boot 2: multi-key ring with k2 primary and k1 secondary.
	// Must unwrap k1-wrapped DEK for User A AND wrap new DEK for User B under k2.
	ring2, err := crypto.ParseKeyRing("k2:" + k2 + ",k1:" + k1)
	if err != nil {
		t.Fatalf("ParseKeyRing(k2,k1): %v", err)
	}
	svc2, err := crypto.NewService(store, ring2, clock.NewFake(time.Time{}))
	if err != nil {
		t.Fatalf("NewService(2): %v", err)
	}
	if err := svc2.VerifyStoredDEKs(ctx); err != nil {
		t.Fatalf("VerifyStoredDEKs(ring2) error = %v", err)
	}
	plainA, err := svc2.DecryptForUser(ctx, userA, "syn_1", "dav_password", encA)
	if err != nil {
		t.Fatalf("DecryptForUser(A) across ring2: %v", err)
	}
	if string(plainA) != "secret-a" {
		t.Fatalf("plainA = %q, want secret-a", plainA)
	}
	encB, err := svc2.EncryptForUser(ctx, userB, "syn_2", "dav_password", []byte("secret-b"))
	if err != nil {
		t.Fatalf("EncryptForUser(B): %v", err)
	}

	rowA, err := store.Queries().GetEncryptionKey(ctx, userA)
	if err != nil {
		t.Fatalf("GetEncryptionKey(A): %v", err)
	}
	rowB, err := store.Queries().GetEncryptionKey(ctx, userB)
	if err != nil {
		t.Fatalf("GetEncryptionKey(B): %v", err)
	}
	if rowA.KeyID != "k1" || rowB.KeyID != "k2" {
		t.Fatalf("expected rowA.KeyID=k1 and rowB.KeyID=k2, got %q and %q", rowA.KeyID, rowB.KeyID)
	}

	// Rewrap moves remaining k1 DEKs to primary k2; afterward k2-only ring decrypts both.
	n, err := svc2.RewrapAllDEKs(ctx)
	if err != nil {
		t.Fatalf("RewrapAllDEKs: %v", err)
	}
	if n != 2 { // instance + userA
		t.Fatalf("RewrapAllDEKs count = %d, want 2", n)
	}
	svc2.Close()

	ringK2Only, err := crypto.ParseKeyRing("k2:" + k2)
	if err != nil {
		t.Fatalf("ParseKeyRing(k2 only): %v", err)
	}
	svc3, err := crypto.NewService(store, ringK2Only, clock.NewFake(time.Time{}))
	if err != nil {
		t.Fatalf("NewService(3): %v", err)
	}
	if err := svc3.VerifyStoredDEKs(ctx); err != nil {
		t.Fatalf("VerifyStoredDEKs(k2 only) error = %v", err)
	}
	if got, err := svc3.DecryptForUser(ctx, userA, "syn_1", "dav_password", encA); err != nil || string(got) != "secret-a" {
		t.Fatalf("DecryptForUser(A) after rewrap = (%q, %v)", got, err)
	}
	if got, err := svc3.DecryptForUser(ctx, userB, "syn_2", "dav_password", encB); err != nil || string(got) != "secret-b" {
		t.Fatalf("DecryptForUser(B) after rewrap = (%q, %v)", got, err)
	}
	svc3.Close()

	// Boot 4: mismatched Master Key fails fast with actionable guidance.
	ringWrong, err := crypto.ParseKeyRing("k2:" + kWrong)
	if err != nil {
		t.Fatalf("ParseKeyRing(wrong): %v", err)
	}
	svcWrong, err := crypto.NewService(store, ringWrong, clock.NewFake(time.Time{}))
	if err != nil {
		t.Fatalf("NewService(wrong): %v", err)
	}
	defer svcWrong.Close()
	err = svcWrong.VerifyStoredDEKs(ctx)
	if !errors.Is(err, crypto.ErrMasterKeyMismatch) {
		t.Fatalf("VerifyStoredDEKs(wrong) = %v, want ErrMasterKeyMismatch", err)
	}
	if !strings.Contains(err.Error(), "OUTPOST_MASTER_KEY") || !strings.Contains(err.Error(), "master.key") {
		t.Fatalf("expected actionable recovery guidance in error, got: %v", err)
	}
	if !strings.Contains(err.Error(), "outpost keys reset-unreadable") {
		t.Fatalf("mismatch error must mention the recovery command, got: %v", err)
	}
}

func TestCryptographicShreddingOnDestroyUserDEK(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	store := openTestDB(t)
	ring, err := crypto.ParseKeyRing(randomKeyBase64(t)) // bare 32-byte key
	if err != nil {
		t.Fatalf("ParseKeyRing(bare): %v", err)
	}
	if ring.PrimaryKeyID() != crypto.DefaultBareKeyID {
		t.Fatalf("bare key id = %q, want %q", ring.PrimaryKeyID(), crypto.DefaultBareKeyID)
	}

	svc, err := crypto.NewService(store, ring, clock.NewFake(time.Time{}))
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	userID := "usr_0195a7e2-0000-7000-8000-000000000099"
	enc, err := svc.EncryptForUser(ctx, userID, "mac_99", "mail_password", []byte("top-secret"))
	if err != nil {
		t.Fatalf("EncryptForUser: %v", err)
	}

	// Cryptographically shred the User's DEK.
	if err := svc.DestroyUserDEK(ctx, userID); err != nil {
		t.Fatalf("DestroyUserDEK: %v", err)
	}

	// Existing ciphertext is now permanently undecryptable (even from cache or fresh Service).
	if _, err := svc.DecryptForUser(ctx, userID, "mac_99", "mail_password", enc); !errors.Is(err, crypto.ErrDEKNotFound) {
		t.Fatalf("DecryptForUser after DestroyUserDEK = %v, want ErrDEKNotFound", err)
	}

	// Even creating a brand new DEK for the same userID cannot decrypt the shredded ciphertext.
	if err := svc.EnsureUserDEK(ctx, userID); err != nil {
		t.Fatalf("EnsureUserDEK after shred: %v", err)
	}
	if _, err := svc.DecryptForUser(ctx, userID, "mac_99", "mail_password", enc); !errors.Is(err, crypto.ErrDecryptFailed) {
		t.Fatalf("DecryptForUser with new DEK after shred = %v, want ErrDecryptFailed", err)
	}
}

func TestAutoGeneratedMasterKeyFilePermissionsAndHKDF(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	ring1, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing(auto): %v", err)
	}
	defer ring1.Zeroize()

	if !ring1.AutoGenerated() {
		t.Fatal("expected AutoGenerated() = true")
	}
	expectedPath := filepath.Join(dataDir, crypto.AutoGeneratedKeyFileName)
	if ring1.FilePath() != expectedPath {
		t.Fatalf("FilePath() = %q, want %q", ring1.FilePath(), expectedPath)
	}
	info, err := os.Stat(expectedPath)
	if err != nil {
		t.Fatalf("stat master.key: %v", err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("master.key permissions = %#o, want 0600", mode)
	}

	// Reloading from the same dataDir loads the identical key and keeps AutoGenerated() = true.
	ring2, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing(reload): %v", err)
	}
	defer ring2.Zeroize()
	if !ring2.AutoGenerated() {
		t.Fatal("expected reloaded auto-generated key to keep AutoGenerated() = true")
	}

	// App Password HKDF-SHA256 + constant-time HMAC-SHA256 verification matches across reload.
	keyID, mac, err := ring1.AppPasswordHMAC([]byte("op_dav_abc123_supersecret"))
	if err != nil {
		t.Fatalf("AppPasswordHMAC: %v", err)
	}
	ok, err := ring2.VerifyAppPasswordHMAC([]byte("op_dav_abc123_supersecret"), mac, keyID)
	if err != nil || !ok {
		t.Fatalf("VerifyAppPasswordHMAC(valid) = (%v, %v), want (true, nil)", ok, err)
	}
	okWrong, err := ring2.VerifyAppPasswordHMAC([]byte("op_dav_abc123_wrongsecret"), mac, keyID)
	if err != nil || okWrong {
		t.Fatalf("VerifyAppPasswordHMAC(wrong) = (%v, %v), want (false, nil)", okWrong, err)
	}
}

func TestMCPTokenHMACAndDomainSeparationFromAppPasswords(t *testing.T) {
	t.Parallel()

	k1 := randomKeyBase64(t)
	k2 := randomKeyBase64(t)
	ring1, err := crypto.ParseKeyRing("k1:" + k1)
	if err != nil {
		t.Fatalf("ParseKeyRing(k1): %v", err)
	}
	defer ring1.Zeroize()

	ring2, err := crypto.ParseKeyRing("k2:" + k2 + ",k1:" + k1)
	if err != nil {
		t.Fatalf("ParseKeyRing(k2,k1): %v", err)
	}
	defer ring2.Zeroize()

	secret := []byte("op_mcp_0123456789abcdef01234567_sharedsecretbytes")

	mcpKeyID, mcpMAC, err := ring1.MCPTokenHMAC(secret)
	if err != nil {
		t.Fatalf("MCPTokenHMAC: %v", err)
	}
	if mcpKeyID != "k1" {
		t.Fatalf("MCPTokenHMAC keyID = %q, want k1", mcpKeyID)
	}

	// Valid verification on the signing ring and across a rotated multi-key ring.
	if ok, err := ring1.VerifyMCPTokenHMAC(secret, mcpMAC, mcpKeyID); err != nil || !ok {
		t.Fatalf("VerifyMCPTokenHMAC(same ring) = (%v, %v), want (true, nil)", ok, err)
	}
	if ok, err := ring1.VerifyMCPTokenHMAC(secret, mcpMAC, ""); err != nil || !ok {
		t.Fatalf("VerifyMCPTokenHMAC(empty keyID defaults to primary) = (%v, %v), want (true, nil)", ok, err)
	}
	if ok, err := ring2.VerifyMCPTokenHMAC(secret, mcpMAC, mcpKeyID); err != nil || !ok {
		t.Fatalf("VerifyMCPTokenHMAC(secondary key in multi-key ring) = (%v, %v), want (true, nil)", ok, err)
	}

	// Wrong secret, wrong key ID, and unknown key ID all fail cleanly.
	if ok, err := ring1.VerifyMCPTokenHMAC([]byte("op_mcp_0123456789abcdef01234567_wrongsecretbytes"), mcpMAC, mcpKeyID); err != nil || ok {
		t.Fatalf("VerifyMCPTokenHMAC(wrong secret) = (%v, %v), want (false, nil)", ok, err)
	}
	if ok, err := ring2.VerifyMCPTokenHMAC(secret, mcpMAC, "k2"); err != nil || ok {
		t.Fatalf("VerifyMCPTokenHMAC(wrong keyID k2) = (%v, %v), want (false, nil)", ok, err)
	}
	if ok, err := ring1.VerifyMCPTokenHMAC(secret, mcpMAC, "k99"); ok || !errors.Is(err, crypto.ErrUnknownKeyID) {
		t.Fatalf("VerifyMCPTokenHMAC(unknown keyID) = (%v, %v), want (false, ErrUnknownKeyID)", ok, err)
	}

	// Verify exact HKDF info label ("outpost.mcp_token.v1").
	derivedSubkey, err := ring1.DeriveSubkey("k1", "outpost.mcp_token.v1", 32)
	if err != nil {
		t.Fatalf("DeriveSubkey(outpost.mcp_token.v1): %v", err)
	}
	defer clear(derivedSubkey)
	wantMac := hmac.New(sha256.New, derivedSubkey)
	wantMac.Write(secret)
	if !hmac.Equal(mcpMAC, wantMac.Sum(nil)) {
		t.Fatal("MCPTokenHMAC digest does not match HKDF-SHA256 subkey with info outpost.mcp_token.v1")
	}

	// Domain separation from App Passwords under the exact same Master Key and secret bytes.
	appKeyID, appMAC, err := ring1.AppPasswordHMAC(secret)
	if err != nil {
		t.Fatalf("AppPasswordHMAC: %v", err)
	}
	if appKeyID != mcpKeyID {
		t.Fatalf("keyIDs diverged: app=%q mcp=%q", appKeyID, mcpKeyID)
	}
	if bytes.Equal(appMAC, mcpMAC) {
		t.Fatal("MCPTokenHMAC and AppPasswordHMAC produced identical MACs for the same secret")
	}
	if ok, err := ring1.VerifyAppPasswordHMAC(secret, mcpMAC, mcpKeyID); err != nil || ok {
		t.Fatalf("VerifyAppPasswordHMAC accepted MCP token MAC: (%v, %v)", ok, err)
	}
	if ok, err := ring1.VerifyMCPTokenHMAC(secret, appMAC, appKeyID); err != nil || ok {
		t.Fatalf("VerifyMCPTokenHMAC accepted App Password MAC: (%v, %v)", ok, err)
	}
}

func TestMasterKeyBackupNoticeConfirmationLifecycle(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))

	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir, Clock: fc})

	ring, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	svc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Before confirmation: warning is active.
	notice, err := svc.MasterKeyBackupNotice(ctx)
	if err != nil {
		t.Fatalf("MasterKeyBackupNotice(before): %v", err)
	}
	if !notice.AutoGenerated || notice.Confirmed || !notice.ShowWarning || notice.KeyFilePath == "" {
		t.Fatalf("unexpected initial notice: %+v", notice)
	}

	// Confirming dismisses warning and persists across a fresh Service on the same DB/key.
	confirmed, err := svc.ConfirmMasterKeyBackup(ctx)
	if err != nil {
		t.Fatalf("ConfirmMasterKeyBackup: %v", err)
	}
	if !confirmed.AutoGenerated || !confirmed.Confirmed || confirmed.ShowWarning || confirmed.ConfirmedAt == nil {
		t.Fatalf("unexpected confirmed notice: %+v", confirmed)
	}

	ringReload, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing(reload): %v", err)
	}
	svcReload, err := crypto.NewService(store, ringReload, fc)
	if err != nil {
		t.Fatalf("NewService(reload): %v", err)
	}
	defer svcReload.Close()

	reloadedNotice, err := svcReload.MasterKeyBackupNotice(ctx)
	if err != nil {
		t.Fatalf("MasterKeyBackupNotice(reloaded): %v", err)
	}
	if !reloadedNotice.Confirmed || reloadedNotice.ShowWarning {
		t.Fatalf("expected confirmation to persist across restart, got %+v", reloadedNotice)
	}

	// Explicit Master Key configuration clears the notice completely.
	explicitRing, err := crypto.ParseKeyRing("k1:" + randomKeyBase64(t))
	if err != nil {
		t.Fatalf("ParseKeyRing(explicit): %v", err)
	}
	svcExplicit, err := crypto.NewService(store, explicitRing, fc)
	if err != nil {
		t.Fatalf("NewService(explicit): %v", err)
	}
	defer svcExplicit.Close()

	explicitNotice, err := svcExplicit.MasterKeyBackupNotice(ctx)
	if err != nil {
		t.Fatalf("MasterKeyBackupNotice(explicit): %v", err)
	}
	if explicitNotice.AutoGenerated || explicitNotice.ShowWarning {
		t.Fatalf("expected explicit key to suppress auto-generated warning, got %+v", explicitNotice)
	}
}

func TestEnvelopeHeaderBoundInAADAndMissingMasterKeyRefusesAutoGenerate(t *testing.T) {
	t.Parallel()

	// N2: Tampering with envelope header key_id fails AEAD authentication even under the same key.
	key := make([]byte, crypto.KeySize)
	if _, err := rand.Read(key); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	aad := crypto.BuildAAD("usr_1", "rec_1", "test")
	env, err := crypto.SealEnvelope(key, "k1", []byte("secret"), aad)
	if err != nil {
		t.Fatalf("SealEnvelope: %v", err)
	}
	tampered := env
	tampered.KeyID = "k2"
	if _, err := crypto.OpenEnvelope(key, tampered, aad); !errors.Is(err, crypto.ErrDecryptFailed) {
		t.Fatalf("OpenEnvelope(tampered key_id) = %v, want ErrDecryptFailed", err)
	}

	// M2: Refusing auto-generation on an existing DB does NOT create master.key on disk.
	dataDir := t.TempDir()
	_, err = crypto.LoadKeyRingWithAutoGenerate("", "", dataDir, false)
	if !errors.Is(err, crypto.ErrMissingMasterKey) {
		t.Fatalf("LoadKeyRingWithAutoGenerate(allow=false) = %v, want ErrMissingMasterKey", err)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, crypto.AutoGeneratedKeyFileName)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected master.key NOT to be created when allowAutoGenerate=false, stat err=%v", statErr)
	}
}

func TestEncryptWithUserDEKTx(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := openTestDB(t)
	ring, err := crypto.ParseKeyRing("k1:" + randomKeyBase64(t))
	if err != nil {
		t.Fatalf("ParseKeyRing: %v", err)
	}
	svc, err := crypto.NewService(store, ring, clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)))
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	committedUserID, err := id.New(id.PrefixUser)
	if err != nil {
		t.Fatalf("id.New: %v", err)
	}
	var sealed string
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// Before EnsureUserDEKTx, EncryptWithUserDEKTx must report ErrDEKNotFound.
		if _, err := svc.EncryptWithUserDEKTx(ctx, q, committedUserID, "wsp_1", "workspace_s3_access_key_id", []byte("ak")); !errors.Is(err, crypto.ErrDEKNotFound) {
			return errors.New("expected ErrDEKNotFound before EnsureUserDEKTx")
		}
		if err := svc.EnsureUserDEKTx(ctx, q, committedUserID); err != nil {
			return err
		}
		var encErr error
		sealed, encErr = svc.EncryptWithUserDEKTx(ctx, q, committedUserID, "wsp_1", "workspace_s3_access_key_id", []byte("AKIA-NEW-USER"))
		return encErr
	}); err != nil {
		t.Fatalf("WriteTx(committed): %v", err)
	}
	plain, err := svc.DecryptForUser(ctx, committedUserID, "wsp_1", "workspace_s3_access_key_id", sealed)
	if err != nil {
		t.Fatalf("DecryptForUser: %v", err)
	}
	if !bytes.Equal(plain, []byte("AKIA-NEW-USER")) {
		t.Fatalf("decrypted = %q, want AKIA-NEW-USER", plain)
	}

	// Rolled-back WriteTx must NOT pollute the in-memory DEK cache.
	rolledBackUserID, err := id.New(id.PrefixUser)
	if err != nil {
		t.Fatalf("id.New: %v", err)
	}
	rollbackSentinel := errors.New("rollback")
	var rolledBackSealed string
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := svc.EnsureUserDEKTx(ctx, q, rolledBackUserID); err != nil {
			return err
		}
		var encErr error
		rolledBackSealed, encErr = svc.EncryptWithUserDEKTx(ctx, q, rolledBackUserID, "wsp_2", "workspace_s3_access_key_id", []byte("AKIA-ROLLBACK"))
		if encErr != nil {
			return encErr
		}
		return rollbackSentinel
	})
	if !errors.Is(err, rollbackSentinel) {
		t.Fatalf("WriteTx(rollback) = %v, want rollback sentinel", err)
	}
	if _, err := svc.DecryptForUser(ctx, rolledBackUserID, "wsp_2", "workspace_s3_access_key_id", rolledBackSealed); !errors.Is(err, crypto.ErrDEKNotFound) {
		t.Fatalf("DecryptForUser(rolled back) = %v, want ErrDEKNotFound", err)
	}
}
