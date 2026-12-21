package id

import (
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
)

// Prefix identifies the canonical 3-letter resource type prefix for UUIDv7 IDs.
type Prefix string

const (
	// Phase 0 core entity prefixes.
	PrefixUser       Prefix = "usr"
	PrefixJob        Prefix = "job"
	PrefixSession    Prefix = "ses"
	PrefixAppPass    Prefix = "apw"
	PrefixInvite     Prefix = "inv"
	PrefixResetToken Prefix = "rst"
	PrefixAuditLog   Prefix = "aud"
	PrefixBackup     Prefix = "bak"

	// Reserved ADR-0013 pillar entity prefixes.
	PrefixItem             Prefix = "itm"
	PrefixMessage          Prefix = "msg"
	PrefixThread           Prefix = "thr"
	PrefixMailAccount      Prefix = "mac"
	PrefixMailFolder       Prefix = "mfl"
	PrefixSendingIdentity  Prefix = "sid"
	PrefixMailDraft        Prefix = "drf"
	PrefixMailOutbox       Prefix = "obx"
	PrefixMailAttachment   Prefix = "att"
	PrefixMailSnooze       Prefix = "snz"
	PrefixMailSenderAllow  Prefix = "msa"
	PrefixMailSignature    Prefix = "sig"
	PrefixMailRule         Prefix = "mrl"
	PrefixMailRuleRun      Prefix = "mrr"
	PrefixMailUnsubscribe  Prefix = "mun"
	PrefixMailFollowUp     Prefix = "mfu"
	PrefixMailVIP          Prefix = "mvp"
	PrefixCalendar         Prefix = "cal"
	PrefixEvent            Prefix = "evt"
	PrefixAddressBook      Prefix = "abk"
	PrefixContact          Prefix = "cnt"
	PrefixContactGroup     Prefix = "cgr"
	PrefixShareLink        Prefix = "shr"
	PrefixSyncConnection   Prefix = "syn"
	PrefixUpload           Prefix = "upl"
	PrefixSyncCollection   Prefix = "scl"
	PrefixOAuthApp         Prefix = "oap"
	PrefixOAuthGrant       Prefix = "ogr"
	PrefixSyncConflict     Prefix = "sco"
	PrefixPushSub          Prefix = "psb"
	PrefixMobilePushDevice Prefix = "mpd"
	PrefixTask             Prefix = "tsk"
	PrefixTaskColumn       Prefix = "col"
	PrefixMCPConnection    Prefix = "mcc"
	PrefixMCPToken         Prefix = "mct"
)

var (
	// ErrInvalidID is returned when an ID fails prefix, format, or UUIDv7 validation.
	ErrInvalidID = errors.New("invalid resource id")
	// ErrUnknownPrefix is returned when a prefix is not a canonical Outpost prefix.
	ErrUnknownPrefix = errors.New("unknown id prefix")
)

var canonicalPrefixes = map[Prefix]struct{}{
	PrefixUser:             {},
	PrefixJob:              {},
	PrefixSession:          {},
	PrefixAppPass:          {},
	PrefixInvite:           {},
	PrefixResetToken:       {},
	PrefixAuditLog:         {},
	PrefixBackup:           {},
	PrefixItem:             {},
	PrefixMessage:          {},
	PrefixThread:           {},
	PrefixMailAccount:      {},
	PrefixMailFolder:       {},
	PrefixSendingIdentity:  {},
	PrefixMailDraft:        {},
	PrefixMailOutbox:       {},
	PrefixMailAttachment:   {},
	PrefixMailSnooze:       {},
	PrefixMailSenderAllow:  {},
	PrefixMailSignature:    {},
	PrefixMailRule:         {},
	PrefixMailRuleRun:      {},
	PrefixMailUnsubscribe:  {},
	PrefixMailFollowUp:     {},
	PrefixMailVIP:          {},
	PrefixCalendar:         {},
	PrefixEvent:            {},
	PrefixAddressBook:      {},
	PrefixContact:          {},
	PrefixContactGroup:     {},
	PrefixShareLink:        {},
	PrefixSyncConnection:   {},
	PrefixUpload:           {},
	PrefixSyncCollection:   {},
	PrefixOAuthApp:         {},
	PrefixOAuthGrant:       {},
	PrefixSyncConflict:     {},
	PrefixPushSub:          {},
	PrefixMobilePushDevice: {},
	PrefixTask:             {},
	PrefixTaskColumn:       {},
	PrefixMCPConnection:    {},
	PrefixMCPToken:         {},
}

// KnownPrefixes returns all canonical 3-letter ID prefixes.
func KnownPrefixes() []Prefix {
	return []Prefix{
		PrefixUser,
		PrefixJob,
		PrefixSession,
		PrefixAppPass,
		PrefixInvite,
		PrefixResetToken,
		PrefixAuditLog,
		PrefixBackup,
		PrefixItem,
		PrefixMessage,
		PrefixThread,
		PrefixMailAccount,
		PrefixMailFolder,
		PrefixSendingIdentity,
		PrefixMailDraft,
		PrefixMailOutbox,
		PrefixMailAttachment,
		PrefixMailSnooze,
		PrefixMailSenderAllow,
		PrefixMailSignature,
		PrefixMailRule,
		PrefixMailRuleRun,
		PrefixMailUnsubscribe,
		PrefixMailFollowUp,
		PrefixMailVIP,
		PrefixCalendar,
		PrefixEvent,
		PrefixAddressBook,
		PrefixContact,
		PrefixContactGroup,
		PrefixShareLink,
		PrefixSyncConnection,
		PrefixUpload,
		PrefixSyncCollection,
		PrefixOAuthApp,
		PrefixOAuthGrant,
		PrefixSyncConflict,
		PrefixPushSub,
		PrefixMobilePushDevice,
		PrefixTask,
		PrefixTaskColumn,
		PrefixMCPConnection,
		PrefixMCPToken,
	}
}

// IsKnownPrefix reports whether p is a registered canonical 3-letter prefix.
func IsKnownPrefix(p Prefix) bool {
	_, ok := canonicalPrefixes[p]
	return ok
}

// New generates a new type-prefixed time-sorted UUIDv7 identifier.
func New(prefix Prefix) (string, error) {
	if !IsKnownPrefix(prefix) {
		return "", fmt.Errorf("%w: %q", ErrUnknownPrefix, prefix)
	}
	u, err := uuid.NewV7()
	if err != nil {
		return "", fmt.Errorf("generate uuidv7: %w", err)
	}
	return string(prefix) + "_" + u.String(), nil
}

// MustNew is like New but panics on error.
func MustNew(prefix Prefix) string {
	val, err := New(prefix)
	if err != nil {
		panic(err)
	}
	return val
}

// Parse validates that raw has the expected canonical prefix and contains a
// canonical lowercase RFC 9562 UUIDv7.
func Parse(expected Prefix, raw string) (uuid.UUID, error) {
	if !IsKnownPrefix(expected) {
		return uuid.Nil, fmt.Errorf("%w: %q", ErrUnknownPrefix, expected)
	}
	prefix, u, err := ParseAny(raw)
	if err != nil {
		return uuid.Nil, err
	}
	if prefix != expected {
		return uuid.Nil, fmt.Errorf("%w: expected prefix %q, got %q", ErrInvalidID, expected, prefix)
	}
	return u, nil
}

// ParseAny validates that raw has any known canonical 3-letter prefix followed
// by '_' and a canonical lowercase UUIDv7.
func ParseAny(raw string) (Prefix, uuid.UUID, error) {
	prefixStr, uuidStr, ok := strings.Cut(raw, "_")
	if !ok {
		return "", uuid.Nil, fmt.Errorf("%w: missing prefix separator", ErrInvalidID)
	}
	p := Prefix(prefixStr)
	if !IsKnownPrefix(p) {
		return "", uuid.Nil, fmt.Errorf("%w: unknown prefix %q", ErrInvalidID, prefixStr)
	}
	if len(uuidStr) != 36 {
		return "", uuid.Nil, fmt.Errorf("%w: invalid uuid length", ErrInvalidID)
	}
	u, err := uuid.Parse(uuidStr)
	if err != nil {
		return "", uuid.Nil, fmt.Errorf("%w: %v", ErrInvalidID, err)
	}
	if u.String() != uuidStr {
		return "", uuid.Nil, fmt.Errorf("%w: non-canonical uuid format", ErrInvalidID)
	}
	if u.Version() != 7 {
		return "", uuid.Nil, fmt.Errorf("%w: expected UUIDv7, got v%d", ErrInvalidID, u.Version())
	}
	return p, u, nil
}

// IsValid reports whether raw is a valid UUIDv7 with the expected prefix.
func IsValid(expected Prefix, raw string) bool {
	_, err := Parse(expected, raw)
	return err == nil
}
