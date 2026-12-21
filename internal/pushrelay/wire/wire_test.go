package wire_test

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func TestReferenceAndCollapseIDGeneratorsAndValidators(t *testing.T) {
	t.Parallel()

	seenRefs := make(map[string]struct{}, 64)
	seenCollapse := make(map[string]struct{}, 64)
	for range 64 {
		ref, err := wire.NewReference()
		if err != nil {
			t.Fatalf("NewReference() error = %v", err)
		}
		if !strings.HasPrefix(ref, "prf_") || len(ref) != len("prf_")+24 {
			t.Fatalf("NewReference() = %q, want prf_<24 base64url chars>", ref)
		}
		if err := wire.ValidateReference(ref); err != nil {
			t.Fatalf("ValidateReference(%q) error = %v", ref, err)
		}
		if _, dup := seenRefs[ref]; dup {
			t.Fatalf("duplicate reference generated: %q", ref)
		}
		seenRefs[ref] = struct{}{}

		cid, err := wire.NewCollapseID()
		if err != nil {
			t.Fatalf("NewCollapseID() error = %v", err)
		}
		if !strings.HasPrefix(cid, "op_") || len(cid) != len("op_")+24 {
			t.Fatalf("NewCollapseID() = %q, want op_<24 base64url chars>", cid)
		}
		if err := wire.ValidateCollapseID(cid); err != nil {
			t.Fatalf("ValidateCollapseID(%q) error = %v", cid, err)
		}
		if _, dup := seenCollapse[cid]; dup {
			t.Fatalf("duplicate collapse ID generated: %q", cid)
		}
		seenCollapse[cid] = struct{}{}
	}

	// 43-char base64url reference (256-bit) is accepted per spec.
	longRef := "prf_" + strings.Repeat("A", 43)
	if err := wire.ValidateReference(longRef); err != nil {
		t.Fatalf("ValidateReference(43-char) error = %v", err)
	}

	invalidRefs := []struct {
		name string
		val  string
	}{
		{"empty", ""},
		{"legacy mail msg", "msg_0195a000-0000-7000-8000-000000000001"},
		{"legacy followup mfu", "mfu_0195a000-0000-7000-8000-000000000001"},
		{"legacy calendar evt", "evt_0195a000-0000-7000-8000-000000000001"},
		{"legacy task tsk", "tsk_0195a000-0000-7000-8000-000000000001"},
		{"wrong prefix", "op_" + strings.Repeat("a", 24)},
		{"too short", "prf_" + strings.Repeat("a", 23)},
		{"too long", "prf_" + strings.Repeat("a", 44)},
		{"invalid base64url mod-4 len 25", "prf_" + strings.Repeat("a", 25)},
		{"invalid base64url mod-4 len 29", "prf_" + strings.Repeat("a", 29)},
		{"non-canonical trailing bits", "prf_" + strings.Repeat("A", 42) + "B"},
		{"padding char", "prf_" + strings.Repeat("a", 23) + "="},
		{"non-url base64 plus", "prf_" + strings.Repeat("a", 23) + "+"},
		{"non-url base64 slash", "prf_" + strings.Repeat("a", 23) + "/"},
		{"whitespace", "prf_" + strings.Repeat("a", 23) + " "},
	}
	for _, tc := range invalidRefs {
		t.Run("invalid_ref_"+tc.name, func(t *testing.T) {
			t.Parallel()
			if err := wire.ValidateReference(tc.val); err == nil {
				t.Fatalf("ValidateReference(%q) = nil, want error", tc.val)
			}
		})
	}

	invalidCollapse := []struct {
		name string
		val  string
	}{
		{"empty", ""},
		{"wrong prefix", "prf_" + strings.Repeat("a", 24)},
		{"too short", "op_" + strings.Repeat("a", 23)},
		{"too long", "op_" + strings.Repeat("a", 25)},
		{"legacy tag", "outpost-mail-msg_123"},
		{"invalid char", "op_" + strings.Repeat("a", 23) + "+"},
	}
	for _, tc := range invalidCollapse {
		t.Run("invalid_collapse_"+tc.name, func(t *testing.T) {
			t.Parallel()
			if err := wire.ValidateCollapseID(tc.val); err == nil {
				t.Fatalf("ValidateCollapseID(%q) = nil, want error", tc.val)
			}
		})
	}
}

func TestStrictJSONDecodingRejectsUnknownFieldsAndTrailingTokens(t *testing.T) {
	t.Parallel()

	var req wire.SendPushRequest
	unknownField := []byte(`{"relay_instance_id":"rli_123","op":"sweep","platform":"ios","device_token":"tok","app_id":"com.example.app","subject":"secret email subject"}`)
	if err := wire.DecodeStrictJSON(bytes.NewReader(unknownField), wire.MaxRequestBodyBytes, &req); err == nil {
		t.Fatal("expected unknown field 'subject' to be rejected")
	}

	trailing := []byte(`{"relay_instance_id":"rli_123","outpost_version":"1.0.4"}{"extra":1}`)
	var hb wire.HeartbeatRequest
	if err := wire.DecodeStrictJSON(bytes.NewReader(trailing), wire.MaxRequestBodyBytes, &hb); err == nil {
		t.Fatal("expected trailing JSON token to be rejected")
	}

	empty := []byte(`   `)
	if err := wire.DecodeStrictJSON(bytes.NewReader(empty), wire.MaxRequestBodyBytes, &hb); err == nil {
		t.Fatal("expected empty JSON body to be rejected")
	}

	oversized := append([]byte(`{"relay_instance_id":"`), bytes.Repeat([]byte("a"), wire.MaxRequestBodyBytes+10)...)
	oversized = append(oversized, []byte(`"}`)...)
	if err := wire.DecodeStrictJSON(bytes.NewReader(oversized), wire.MaxRequestBodyBytes, &hb); err == nil {
		t.Fatal("expected oversized JSON body to be rejected")
	}

	mixedCase := []byte(`{"RELAY_INSTANCE_ID":"rli_123","outpost_version":"1.0.4"}`)
	if err := wire.DecodeStrictJSON(bytes.NewReader(mixedCase), wire.MaxRequestBodyBytes, &hb); err == nil {
		t.Fatal("expected uppercase JSON key to be rejected")
	}

	dupKeys := []byte(`{"relay_instance_id":"rli_123","outpost_version":"1.0.4","outpost_version":"1.0.5"}`)
	if err := wire.DecodeStrictJSON(bytes.NewReader(dupKeys), wire.MaxRequestBodyBytes, &hb); err == nil {
		t.Fatal("expected duplicate JSON key to be rejected")
	}

	// key_counter above math.MaxInt64 must fail Validate().
	ecPriv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ecPubEnc, _ := wire.EncodeES256PublicKey(&ecPriv.PublicKey)
	highBitReq := wire.RegisterDeviceRequest{
		RelayInstanceID:    "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
		Platform:           wire.PlatformIOS,
		DeviceToken:        "tok",
		AppID:              "com.tumbleweedlabs.outpost",
		DevicePublicKeyAlg: wire.DeviceKeyAlgES256,
		DevicePublicKey:    ecPubEnc,
		KeyCounter:         1 << 63,
		DeviceSignature:    "sig",
	}
	if err := highBitReq.Validate(); err == nil {
		t.Fatal("expected key_counter >= 2^63 to fail validation")
	}
}

func TestSendPushRequestValidation(t *testing.T) {
	t.Parallel()

	validRef := wire.MustNewReference()
	validCollapse := wire.MustNewCollapseID()
	badgeZero := 0
	badgeThree := 3
	badgeNeg := -1
	ttlOneHour := 3600
	ttlZero := 0
	ttlTooBig := wire.MaxTTLSeconds + 1

	cases := []struct {
		name    string
		req     wire.SendPushRequest
		wantErr bool
	}{
		{
			name: "valid ios notify",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpNotify,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				APNsEnvironment: wire.APNsEnvProduction,
				EventType:       wire.EventTypeMail,
				Reference:       validRef,
				CollapseID:      validCollapse,
				Badge:           &badgeThree,
				TTLSeconds:      &ttlOneHour,
			},
		},
		{
			name: "valid ios notify badge zero",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpNotify,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				EventType:       wire.EventTypeTaskReminder,
				Reference:       validRef,
				CollapseID:      validCollapse,
				Badge:           &badgeZero,
			},
		},
		{
			name: "valid android notify",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpNotify,
				Platform:        wire.PlatformAndroid,
				DeviceToken:     "fcm-token-123",
				AppID:           "com.tumbleweedlabs.outpost",
				EventType:       wire.EventTypeCalendarReminder,
				Reference:       validRef,
				CollapseID:      validCollapse,
			},
		},
		{
			name: "reject legacy item id prefix on notify",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpNotify,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				EventType:       wire.EventTypeMail,
				Reference:       "msg_0195a000-0000-7000-8000-000000000001",
				CollapseID:      validCollapse,
			},
			wantErr: true,
		},
		{
			name: "reject android badge on notify",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpNotify,
				Platform:        wire.PlatformAndroid,
				DeviceToken:     "fcm-token-123",
				AppID:           "com.tumbleweedlabs.outpost",
				EventType:       wire.EventTypeMail,
				Reference:       validRef,
				CollapseID:      validCollapse,
				Badge:           &badgeThree,
			},
			wantErr: true,
		},
		{
			name: "reject negative badge",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpNotify,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				EventType:       wire.EventTypeMail,
				Reference:       validRef,
				CollapseID:      validCollapse,
				Badge:           &badgeNeg,
			},
			wantErr: true,
		},
		{
			name: "reject zero ttl",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpNotify,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				EventType:       wire.EventTypeMail,
				Reference:       validRef,
				CollapseID:      validCollapse,
				TTLSeconds:      &ttlZero,
			},
			wantErr: true,
		},
		{
			name: "reject excessive ttl",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpNotify,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				EventType:       wire.EventTypeMail,
				Reference:       validRef,
				CollapseID:      validCollapse,
				TTLSeconds:      &ttlTooBig,
			},
			wantErr: true,
		},
		{
			name: "reject apns_environment on android",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpSweep,
				Platform:        wire.PlatformAndroid,
				DeviceToken:     "fcm-token-123",
				AppID:           "com.tumbleweedlabs.outpost",
				APNsEnvironment: wire.APNsEnvProduction,
			},
			wantErr: true,
		},
		{
			name: "valid ios sweep",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpSweep,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
			},
		},
		{
			name: "valid android sweep",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpSweep,
				Platform:        wire.PlatformAndroid,
				DeviceToken:     "fcm-token-123",
				AppID:           "com.tumbleweedlabs.outpost",
			},
		},
		{
			name: "reject sweep with reference",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpSweep,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				Reference:       validRef,
			},
			wantErr: true,
		},
		{
			name: "reject sweep with collapse_id",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpSweep,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				CollapseID:      validCollapse,
			},
			wantErr: true,
		},
		{
			name: "reject sweep with badge",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpSweep,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				Badge:           &badgeThree,
			},
			wantErr: true,
		},
		{
			name: "valid android dismiss",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpDismiss,
				Platform:        wire.PlatformAndroid,
				DeviceToken:     "fcm-token-123",
				AppID:           "com.tumbleweedlabs.outpost",
				CollapseID:      validCollapse,
			},
		},
		{
			name: "reject ios dismiss",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpDismiss,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
				CollapseID:      validCollapse,
			},
			wantErr: true,
		},
		{
			name: "reject dismiss without collapse_id",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpDismiss,
				Platform:        wire.PlatformAndroid,
				DeviceToken:     "fcm-token-123",
				AppID:           "com.tumbleweedlabs.outpost",
			},
			wantErr: true,
		},
		{
			name: "reject challenge op on send",
			req: wire.SendPushRequest{
				RelayInstanceID: "rli_aaaaaaaaaaaaaaaaaaaaaaaa",
				Op:              wire.OpChallenge,
				Platform:        wire.PlatformIOS,
				DeviceToken:     "apns-token-hex",
				AppID:           "com.tumbleweedlabs.outpost",
			},
			wantErr: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := tc.req.Validate()
			if tc.wantErr && err == nil {
				t.Fatalf("Validate() = nil, want error")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("Validate() unexpected error = %v", err)
			}
		})
	}
}

func TestCanonicalRequestSigningAndES256DeviceSigning(t *testing.T) {
	t.Parallel()

	// Verify canonical Ed25519 request payload matches spec literally:
	// METHOD + "\n" + PATH + "\n" + TIMESTAMP + "\n" + NONCE + "\n" + SHA256_HEX(BODY)
	body := []byte(`{"ok":true}`)
	bodySum := sha256.Sum256(body)
	wantPayload := "POST\n/v1/instances/enroll\n1795608000\nnonce-1234567890abcdef\n" + hex.EncodeToString(bodySum[:])
	gotPayload := string(wire.RequestSigningPayload("POST", "/v1/instances/enroll", "1795608000", "nonce-1234567890abcdef", body))
	if gotPayload != wantPayload {
		t.Fatalf("RequestSigningPayload() = %q, want %q", gotPayload, wantPayload)
	}

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey() error = %v", err)
	}
	sig := wire.SignRequest(priv, "POST", "/v1/instances/enroll", "1795608000", "nonce-1234567890abcdef", body)
	if !wire.VerifyRequestSignature(pub, "POST", "/v1/instances/enroll", "1795608000", "nonce-1234567890abcdef", body, sig) {
		t.Fatal("VerifyRequestSignature() = false for valid signature")
	}
	if wire.VerifyRequestSignature(pub, "POST", "/v1/instances/heartbeat", "1795608000", "nonce-1234567890abcdef", body, sig) {
		t.Fatal("VerifyRequestSignature() = true for altered path")
	}

	// Verify ECDSA P-256 (ES256) uncompressed and SPKI DER key parsing + canonicalization + ASN.1 & raw r||s signatures.
	ecPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ecdsa.GenerateKey() error = %v", err)
	}
	uncompressedEnc, err := wire.EncodeES256PublicKey(&ecPriv.PublicKey)
	if err != nil {
		t.Fatalf("EncodeES256PublicKey() error = %v", err)
	}
	spkiDER, err := x509.MarshalPKIXPublicKey(&ecPriv.PublicKey)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey() error = %v", err)
	}
	derEnc := base64.RawURLEncoding.EncodeToString(spkiDER)

	canon1, err := wire.CanonicalES256PublicKey(uncompressedEnc)
	if err != nil {
		t.Fatalf("CanonicalES256PublicKey(uncompressed) error = %v", err)
	}
	canon2, err := wire.CanonicalES256PublicKey(derEnc)
	if err != nil {
		t.Fatalf("CanonicalES256PublicKey(der) error = %v", err)
	}
	if canon1 != canon2 {
		t.Fatalf("canonical keys differ: uncompressed=%q der=%q", canon1, canon2)
	}

	regPayload := wire.DeviceRegisterSigningPayload(wire.PlatformIOS, wire.SHA256Hex("tok-1"), "com.tumbleweedlabs.outpost", 1)
	regSig, err := wire.SignES256(ecPriv, regPayload)
	if err != nil {
		t.Fatalf("SignES256() error = %v", err)
	}
	parsedPub, err := wire.ParseES256PublicKey(derEnc)
	if err != nil {
		t.Fatalf("ParseES256PublicKey() error = %v", err)
	}
	if !wire.VerifyES256(parsedPub, regPayload, regSig) {
		t.Fatal("VerifyES256(ASN.1) = false for valid signature")
	}

	// Also verify raw 64-byte IEEE P1363 r||s signature works.
	digest := sha256.Sum256(regPayload)
	r, s, err := ecdsa.Sign(rand.Reader, ecPriv, digest[:])
	if err != nil {
		t.Fatalf("ecdsa.Sign() error = %v", err)
	}
	rawRS := make([]byte, 64)
	r.FillBytes(rawRS[:32])
	s.FillBytes(rawRS[32:])
	rawSig := base64.RawURLEncoding.EncodeToString(rawRS)
	if !wire.VerifyES256(parsedPub, regPayload, rawSig) {
		t.Fatal("VerifyES256(raw P1363) = false for valid signature")
	}

	// Challenge payload is domain-separated from register payload.
	chalPayload := wire.DeviceChallengeSigningPayload("chal-nonce", wire.SHA256Hex("tok-1"), wire.SHA256Hex("rli_123"))
	if bytes.Equal(regPayload, chalPayload) {
		t.Fatal("register and challenge payloads must not collide")
	}
	if wire.VerifyES256(parsedPub, chalPayload, regSig) {
		t.Fatal("register signature must not verify against challenge payload")
	}
}
