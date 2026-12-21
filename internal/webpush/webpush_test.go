package webpush

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/hkdf"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func TestValidateEndpointAllowlist(t *testing.T) {
	t.Parallel()

	allowed := []string{
		"https://fcm.googleapis.com/fcm/send/abc123",
		"https://FCM.GOOGLEAPIS.COM:443/wp/abc123?foo=1",
		"https://android.googleapis.com/gcm/send/xyz",
		"https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB",
		"https://push.services.mozilla.com/wpush/v1/abc",
		"https://wns2-bl2p.notify.windows.com/w/?token=abc",
		"https://web.push.apple.com/Q-1234",
		"https://api.push.apple.com/3/device/abc",
	}
	for _, raw := range allowed {
		u, err := ValidateEndpoint(raw)
		if err != nil {
			t.Errorf("ValidateEndpoint(%q) unexpected error: %v", raw, err)
			continue
		}
		if u.Scheme != "https" || u.Port() != "" {
			t.Errorf("ValidateEndpoint(%q) = %q, expected normalized https without explicit port", raw, u.String())
		}
	}

	disallowed := []struct {
		raw  string
		want error
	}{
		{"", ErrInvalidEndpoint},
		{"http://fcm.googleapis.com/fcm/send/abc", ErrInvalidEndpoint},
		{"https://fcm.googleapis.com:8443/fcm/send/abc", ErrInvalidEndpoint},
		{"https://user:pass@fcm.googleapis.com/fcm/send/abc", ErrInvalidEndpoint},
		{"https://fcm.googleapis.com/fcm/send/abc#frag", ErrInvalidEndpoint},
		{"https://fcm.googleapis.com/", ErrInvalidEndpoint},
		{"https://fcm.googleapis.com", ErrInvalidEndpoint},
		{"https://evil.example/push/abc", ErrDisallowedEndpoint},
		{"https://fcm.googleapis.com.evil.example/fcm/send/abc", ErrDisallowedEndpoint},
		{"https://fakefcm.googleapis.com/fcm/send/abc", ErrDisallowedEndpoint},
		{"https://notify.windows.com/w/?token=abc", ErrDisallowedEndpoint},
		{"https://127.0.0.1/fcm/send/abc", ErrDisallowedEndpoint},
		{"https://[::1]/fcm/send/abc", ErrDisallowedEndpoint},
		{"https://169.254.169.254/latest/meta-data", ErrDisallowedEndpoint},
		{"https://localhost/push/abc", ErrInvalidEndpoint},
	}
	for _, tc := range disallowed {
		_, err := ValidateEndpoint(tc.raw)
		if !errors.Is(err, tc.want) {
			t.Errorf("ValidateEndpoint(%q) error = %v, want %v", tc.raw, err, tc.want)
		}
	}
}

func TestVAPIDKeyPairAndJWTVerification(t *testing.T) {
	t.Parallel()

	kp, err := GenerateVAPIDKeyPair()
	if err != nil {
		t.Fatalf("GenerateVAPIDKeyPair: %v", err)
	}
	defer kp.Zeroize()

	if len(kp.PublicKeyRaw) != 65 || kp.PublicKeyRaw[0] != 0x04 {
		t.Fatalf("unexpected public key length %d", len(kp.PublicKeyRaw))
	}

	// Reload from raw private scalar and confirm identical public key.
	reloaded, err := ParseVAPIDKeyPair(kp.PrivateKeyRaw)
	if err != nil {
		t.Fatalf("ParseVAPIDKeyPair: %v", err)
	}
	defer reloaded.Zeroize()
	if reloaded.PublicKeyBase64 != kp.PublicKeyBase64 {
		t.Fatalf("reloaded public key mismatch: got %q want %q", reloaded.PublicKeyBase64, kp.PublicKeyBase64)
	}

	now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
	header, err := SignVAPIDHeader(kp, "https://fcm.googleapis.com", "https://outpost.example", now)
	if err != nil {
		t.Fatalf("SignVAPIDHeader: %v", err)
	}
	if !strings.HasPrefix(header, "vapid t=") {
		t.Fatalf("unexpected Authorization header: %q", header)
	}
	parts := strings.Split(strings.TrimPrefix(header, "vapid "), ", ")
	if len(parts) != 2 || !strings.HasPrefix(parts[0], "t=") || !strings.HasPrefix(parts[1], "k=") {
		t.Fatalf("unexpected vapid parts: %q", header)
	}
	jwt := strings.TrimPrefix(parts[0], "t=")
	pubKey := strings.TrimPrefix(parts[1], "k=")
	if pubKey != kp.PublicKeyBase64 {
		t.Fatalf("k parameter = %q, want %q", pubKey, kp.PublicKeyBase64)
	}

	jwtParts := strings.Split(jwt, ".")
	if len(jwtParts) != 3 {
		t.Fatalf("JWT has %d parts, want 3", len(jwtParts))
	}
	claimsBytes, err := base64.RawURLEncoding.DecodeString(jwtParts[1])
	if err != nil {
		t.Fatalf("decode claims: %v", err)
	}
	var claims vapidClaims
	if err := json.Unmarshal(claimsBytes, &claims); err != nil {
		t.Fatalf("unmarshal claims: %v", err)
	}
	if claims.Aud != "https://fcm.googleapis.com" || claims.Sub != "https://outpost.example" {
		t.Fatalf("unexpected claims: %+v", claims)
	}
	if claims.Exp != now.Add(vapidTokenTTL).Unix() {
		t.Fatalf("exp = %d, want %d", claims.Exp, now.Add(vapidTokenTTL).Unix())
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(jwtParts[2])
	if err != nil || len(sigBytes) != 64 {
		t.Fatalf("decode signature: len=%d err=%v", len(sigBytes), err)
	}
	r := new(big.Int).SetBytes(sigBytes[:32])
	s := new(big.Int).SetBytes(sigBytes[32:])
	digest := sha256.Sum256([]byte(jwtParts[0] + "." + jwtParts[1]))
	if !ecdsa.Verify(&kp.PrivateKey.PublicKey, digest[:], r, s) {
		t.Fatal("VAPID JWT signature failed ECDSA verification")
	}
}

func TestRFC8291AppendixATestVector(t *testing.T) {
	t.Parallel()

	// RFC 8291 Section 5 (Appendix A) test vector.
	uaPubRaw, err := base64.RawURLEncoding.DecodeString("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
	if err != nil {
		t.Fatal(err)
	}
	asPrivRaw, err := base64.RawURLEncoding.DecodeString("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")
	if err != nil {
		t.Fatal(err)
	}
	authSecret, err := base64.RawURLEncoding.DecodeString("BTBZMqHH6r4Tts7J_aSIgg")
	if err != nil {
		t.Fatal(err)
	}
	salt, err := base64.RawURLEncoding.DecodeString("DGv6ra1nlYgDCS1FRnbzlw")
	if err != nil {
		t.Fatal(err)
	}
	wantEncoded, err := base64.RawURLEncoding.DecodeString(
		"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
	)
	if err != nil {
		t.Fatal(err)
	}

	uaPub, err := ecdh.P256().NewPublicKey(uaPubRaw)
	if err != nil {
		t.Fatal(err)
	}
	asPriv, err := ecdh.P256().NewPrivateKey(asPrivRaw)
	if err != nil {
		t.Fatal(err)
	}

	got, err := encryptPayloadWithParams(uaPub, authSecret, []byte("When I grow up, I want to be a watermelon"), asPriv, salt, 4096)
	if err != nil {
		t.Fatalf("encryptPayloadWithParams: %v", err)
	}
	if !bytes.Equal(got, wantEncoded) {
		t.Fatalf("RFC 8291 output mismatch:\n got: %x\nwant: %x", got, wantEncoded)
	}
}

func TestEncryptPayloadRoundTrip(t *testing.T) {
	t.Parallel()

	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	authSecret := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, authSecret); err != nil {
		t.Fatal(err)
	}

	plaintext := []byte(`{"type":"mail","reference":"` + wire.MustNewReference() + `","collapse_id":"` + wire.MustNewCollapseID() + `"}`)
	ciphertext, err := EncryptPayload(uaPriv.PublicKey(), authSecret, plaintext)
	if err != nil {
		t.Fatalf("EncryptPayload: %v", err)
	}

	decrypted, err := decryptRFC8291ForTest(uaPriv, authSecret, ciphertext)
	if err != nil {
		t.Fatalf("decryptRFC8291ForTest: %v", err)
	}
	if !bytes.Equal(decrypted, plaintext) {
		t.Fatalf("decrypted = %q, want %q", decrypted, plaintext)
	}
}

func decryptRFC8291ForTest(uaPriv *ecdh.PrivateKey, authSecret, body []byte) ([]byte, error) {
	if len(body) < 16+4+1+65+17 {
		return nil, errors.New("ciphertext too short")
	}
	salt := body[0:16]
	_ = binary.BigEndian.Uint32(body[16:20])
	idLen := int(body[20])
	asPubBytes := body[21 : 21+idLen]
	enc := body[21+idLen:]

	asPub, err := ecdh.P256().NewPublicKey(asPubBytes)
	if err != nil {
		return nil, err
	}
	ecdhSecret, err := uaPriv.ECDH(asPub)
	if err != nil {
		return nil, err
	}
	keyInfo := append([]byte("WebPush: info\x00"), uaPriv.PublicKey().Bytes()...)
	keyInfo = append(keyInfo, asPubBytes...)
	ikm := make([]byte, 32)
	if _, err := io.ReadFull(hkdf.New(sha256.New, ecdhSecret, authSecret, keyInfo), ikm); err != nil {
		return nil, err
	}
	prk := hkdf.Extract(sha256.New, ikm, salt)
	cek := make([]byte, 16)
	if _, err := io.ReadFull(hkdf.Expand(sha256.New, prk, []byte("Content-Encoding: aes128gcm\x00")), cek); err != nil {
		return nil, err
	}
	nonce := make([]byte, 12)
	if _, err := io.ReadFull(hkdf.Expand(sha256.New, prk, []byte("Content-Encoding: nonce\x00")), nonce); err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	padded, err := gcm.Open(nil, nonce, enc, nil)
	if err != nil {
		return nil, err
	}
	// Strip trailing 0x00 padding then 0x02 delimiter.
	end := len(padded)
	for end > 0 && padded[end-1] == 0 {
		end--
	}
	if end == 0 || padded[end-1] != 0x02 {
		return nil, errors.New("missing RFC 8188 final delimiter")
	}
	return padded[:end-1], nil
}

func TestPayloadValidation(t *testing.T) {
	t.Parallel()

	ref := wire.MustNewReference()
	cid := wire.MustNewCollapseID()
	msgID := id.MustNew(id.PrefixMessage)
	mfuID := id.MustNew(id.PrefixMailFollowUp)
	evtID := id.MustNew(id.PrefixEvent)
	tskID := id.MustNew(id.PrefixTask)

	for _, eventType := range []string{
		EventTypeMail,
		EventTypeMailFollowUp,
		EventTypeCalendarReminder,
		EventTypeTaskReminder,
	} {
		if err := (Payload{Type: eventType, Reference: ref, CollapseID: cid}).Validate(); err != nil {
			t.Fatalf("valid %s payload failed: %v", eventType, err)
		}
	}
	for _, bad := range []Payload{
		{Type: EventTypeMail, Reference: msgID, CollapseID: cid},
		{Type: EventTypeMailFollowUp, Reference: mfuID, CollapseID: cid},
		{Type: EventTypeCalendarReminder, Reference: evtID, CollapseID: cid},
		{Type: EventTypeTaskReminder, Reference: tskID, CollapseID: cid},
		{Type: EventTypeMail, Reference: "", CollapseID: cid},
		{Type: EventTypeMail, Reference: "prf_short", CollapseID: cid},
		{Type: EventTypeMail, Reference: ref, CollapseID: ""},
		{Type: EventTypeMail, Reference: ref, CollapseID: "op_short"},
		{Type: EventTypeMail, Reference: ref, CollapseID: "outpost-mail-" + msgID},
		{Type: "other", Reference: ref, CollapseID: cid},
	} {
		if err := bad.Validate(); !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("Payload(%+v).Validate() = %v, want ErrInvalidPayload", bad, err)
		}
	}

	// Internal target validation covers all four event types cleanly.
	if err := (NotificationTarget{EventType: EventTypeMail, ResourceID: msgID}).Validate(); err != nil {
		t.Fatalf("valid mail target failed: %v", err)
	}
	if err := (NotificationTarget{EventType: EventTypeMailFollowUp, ResourceID: mfuID}).Validate(); err != nil {
		t.Fatalf("valid mail_followup target failed: %v", err)
	}
	if err := (NotificationTarget{EventType: EventTypeCalendarReminder, ResourceID: evtID, Occurrence: "20270310T100000Z"}).Validate(); err != nil {
		t.Fatalf("valid calendar target failed: %v", err)
	}
	if err := (NotificationTarget{EventType: EventTypeTaskReminder, ResourceID: tskID}).Validate(); err != nil {
		t.Fatalf("valid task target failed: %v", err)
	}
	for _, bad := range []NotificationTarget{
		{EventType: EventTypeMail, ResourceID: evtID},
		{EventType: EventTypeMail, ResourceID: msgID, Occurrence: "x"},
		{EventType: EventTypeMailFollowUp, ResourceID: mfuID, Occurrence: "x"},
		{EventType: EventTypeCalendarReminder, ResourceID: msgID},
		{EventType: EventTypeTaskReminder, ResourceID: evtID},
		{EventType: EventTypeTaskReminder, ResourceID: tskID, Occurrence: "x"},
		{EventType: "other", ResourceID: msgID},
		{EventType: EventTypeMail, ResourceID: "not-a-valid-id"},
	} {
		if err := bad.Validate(); !errors.Is(err, ErrInvalidPayload) {
			t.Errorf("NotificationTarget(%+v).Validate() = %v, want ErrInvalidPayload", bad, err)
		}
	}
}

func TestDeviceLabel(t *testing.T) {
	t.Parallel()

	if got := DeviceLabel("  My Laptop  ", "Mozilla/5.0"); got != "My Laptop" {
		t.Errorf("explicit label = %q, want %q", got, "My Laptop")
	}
	if got := DeviceLabel("", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"); got != "Chrome on Mac" {
		t.Errorf("Chrome UA = %q, want %q", got, "Chrome on Mac")
	}
	if got := DeviceLabel("", "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0"); got != "Firefox on Linux" {
		t.Errorf("Firefox UA = %q, want %q", got, "Firefox on Linux")
	}
	if got := DeviceLabel("", ""); got != "Web browser" {
		t.Errorf("empty UA = %q, want %q", got, "Web browser")
	}
}

func TestNotifyNewMailValidationAndGuards(t *testing.T) {
	t.Parallel()

	// Disabled service returns (0, nil) without touching store or jobs.
	disabled := &Service{
		cfgFn: func() *config.Config { return &config.Config{WebPushEnabled: false} },
		jobs:  &jobs.Manager{},
	}
	if n, err := disabled.NotifyNewMail(t.Context(), "wks_1", []string{id.MustNew(id.PrefixMessage)}); err != nil || n != 0 {
		t.Fatalf("disabled NotifyNewMail = (%d, %v), want (0, nil)", n, err)
	}

	// Enabled service with empty slice returns (0, nil).
	enabled := &Service{
		cfgFn: func() *config.Config { return &config.Config{WebPushEnabled: true} },
		jobs:  &jobs.Manager{},
	}
	if n, err := enabled.NotifyNewMail(t.Context(), "wks_1", nil); err != nil || n != 0 {
		t.Fatalf("empty NotifyNewMail = (%d, %v), want (0, nil)", n, err)
	}

	// Non-message IDs are rejected before hitting the DB.
	if _, err := enabled.NotifyNewMail(t.Context(), "wks_1", []string{id.MustNew(id.PrefixEvent)}); !errors.Is(err, ErrInvalidPayload) {
		t.Fatalf("invalid ID NotifyNewMail err = %v, want ErrInvalidPayload", err)
	}
}

func TestNotifyMailFollowUpValidationAndGuards(t *testing.T) {
	t.Parallel()

	mfuID := id.MustNew(id.PrefixMailFollowUp)
	if err := (NotificationTarget{EventType: EventTypeMailFollowUp, ResourceID: mfuID}).Validate(); err != nil {
		t.Fatalf("valid mail_followup target rejected: %v", err)
	}
	if err := (NotificationTarget{EventType: EventTypeMailFollowUp, ResourceID: mfuID, Occurrence: "2026-12-20"}).Validate(); !errors.Is(err, ErrInvalidPayload) {
		t.Fatalf("mail_followup with occurrence err = %v, want ErrInvalidPayload", err)
	}

	disabled := &Service{
		cfgFn: func() *config.Config { return &config.Config{WebPushEnabled: false} },
		jobs:  &jobs.Manager{},
	}
	if n, err := disabled.NotifyMailFollowUp(t.Context(), "wks_1", mfuID, "2026-12-20T09:00:00Z"); err != nil || n != 0 {
		t.Fatalf("disabled NotifyMailFollowUp = (%d, %v), want (0, nil)", n, err)
	}

	enabled := &Service{
		cfgFn: func() *config.Config { return &config.Config{WebPushEnabled: true} },
		jobs:  &jobs.Manager{},
	}
	for _, badID := range []string{"", id.MustNew(id.PrefixMessage), id.MustNew(id.PrefixEvent), "not-an-id"} {
		if _, err := enabled.NotifyMailFollowUp(t.Context(), "wks_1", badID, "2026-12-20T09:00:00Z"); !errors.Is(err, ErrInvalidPayload) {
			t.Fatalf("NotifyMailFollowUp(%q) err = %v, want ErrInvalidPayload", badID, err)
		}
	}
}

func TestPollCalendarRemindersGuards(t *testing.T) {
	t.Parallel()

	// Disabled service returns (0, nil) without touching store.
	disabled := &Service{
		cfgFn: func() *config.Config { return &config.Config{WebPushEnabled: false} },
		jobs:  &jobs.Manager{},
		calendarPrefsFn: func(_ context.Context, _ string) (CalendarReminderPreferences, error) {
			t.Fatal("calendarPrefsFn should not be called when disabled")
			return CalendarReminderPreferences{}, nil
		},
	}
	if n, err := disabled.PollCalendarReminders(t.Context()); err != nil || n != 0 {
		t.Fatalf("disabled PollCalendarReminders = (%d, %v), want (0, nil)", n, err)
	}

	// Nil calendarPrefsFn returns (0, nil) without touching store.
	noPrefs := &Service{
		cfgFn: func() *config.Config { return &config.Config{WebPushEnabled: true} },
		jobs:  &jobs.Manager{},
	}
	if n, err := noPrefs.PollCalendarReminders(t.Context()); err != nil || n != 0 {
		t.Fatalf("nil prefs PollCalendarReminders = (%d, %v), want (0, nil)", n, err)
	}
}

func TestPollTaskRemindersGuards(t *testing.T) {
	t.Parallel()

	// Disabled service returns (0, nil) without touching store.
	disabled := &Service{
		cfgFn: func() *config.Config { return &config.Config{WebPushEnabled: false} },
		jobs:  &jobs.Manager{},
		tasksPrefsFn: func(_ context.Context, _ string) (TaskReminderPreferences, error) {
			t.Fatal("tasksPrefsFn should not be called when disabled")
			return TaskReminderPreferences{}, nil
		},
		taskReminderPushesEnabled: true,
	}
	if n, err := disabled.PollTaskReminders(t.Context()); err != nil || n != 0 {
		t.Fatalf("disabled PollTaskReminders = (%d, %v), want (0, nil)", n, err)
	}

	// Nil tasksPrefsFn returns (0, nil) without touching store.
	noPrefs := &Service{
		cfgFn:                     func() *config.Config { return &config.Config{WebPushEnabled: true} },
		jobs:                      &jobs.Manager{},
		taskReminderPushesEnabled: true,
	}
	if n, err := noPrefs.PollTaskReminders(t.Context()); err != nil || n != 0 {
		t.Fatalf("nil prefs PollTaskReminders = (%d, %v), want (0, nil)", n, err)
	}

	// Pre-migration schema without task_reminder_pushes returns (0, nil) safely.
	noTable := &Service{
		cfgFn: func() *config.Config { return &config.Config{WebPushEnabled: true} },
		jobs:  &jobs.Manager{},
		tasksPrefsFn: func(_ context.Context, _ string) (TaskReminderPreferences, error) {
			t.Fatal("tasksPrefsFn should not be called when task_reminder_pushes table is absent")
			return TaskReminderPreferences{}, nil
		},
		taskReminderPushesEnabled: false,
	}
	if n, err := noTable.PollTaskReminders(t.Context()); err != nil || n != 0 {
		t.Fatalf("missing table PollTaskReminders = (%d, %v), want (0, nil)", n, err)
	}
}
