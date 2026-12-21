package id_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/id"
)

func TestAllCanonicalPrefixesGenerateAndParse(t *testing.T) {
	t.Parallel()

	prefixes := id.KnownPrefixes()
	if len(prefixes) != 43 {
		t.Fatalf("expected 43 canonical prefixes, got %d", len(prefixes))
	}

	for _, p := range []id.Prefix{id.PrefixTask, id.PrefixTaskColumn, id.PrefixMCPConnection, id.PrefixMCPToken, id.PrefixMobilePushDevice} {
		if !id.IsKnownPrefix(p) {
			t.Fatalf("expected prefix %q to be known", p)
		}
	}

	mailPrefixes := []id.Prefix{
		id.PrefixMailAccount,
		id.PrefixMessage,
		id.PrefixThread,
		id.PrefixMailFolder,
		id.PrefixSendingIdentity,
		id.PrefixMailDraft,
		id.PrefixMailOutbox,
		id.PrefixMailAttachment,
		id.PrefixMailSnooze,
		id.PrefixMailSenderAllow,
		id.PrefixMailSignature,
		id.PrefixMailRule,
		id.PrefixMailRuleRun,
		id.PrefixMailUnsubscribe,
		id.PrefixMailFollowUp,
		id.PrefixMailVIP,
	}
	for _, p := range mailPrefixes {
		if !id.IsKnownPrefix(p) {
			t.Fatalf("expected Mail prefix %q to be known", p)
		}
	}

	for _, p := range prefixes {
		if len(p) != 3 {
			t.Fatalf("prefix %q must be 3 letters", p)
		}
		got, err := id.New(p)
		if err != nil {
			t.Fatalf("New(%q) error = %v", p, err)
		}
		if !strings.HasPrefix(got, string(p)+"_") {
			t.Fatalf("New(%q) = %q, missing prefix", p, got)
		}
		u, err := id.Parse(p, got)
		if err != nil {
			t.Fatalf("Parse(%q, %q) error = %v", p, got, err)
		}
		if u.Version() != 7 {
			t.Fatalf("parsed UUID version = %d, want 7", u.Version())
		}
	}
}

func TestParseFailFastValidation(t *testing.T) {
	t.Parallel()

	userID := id.MustNew(id.PrefixUser)
	v4 := uuid.New()

	cases := []struct {
		name     string
		expected id.Prefix
		raw      string
	}{
		{name: "empty", expected: id.PrefixUser, raw: ""},
		{name: "missing separator", expected: id.PrefixUser, raw: "usr" + v4.String()},
		{name: "wrong prefix", expected: id.PrefixJob, raw: userID},
		{name: "unknown prefix", expected: id.PrefixUser, raw: "foo_" + strings.TrimPrefix(userID, "usr_")},
		{name: "uuid v4 rejected", expected: id.PrefixUser, raw: "usr_" + v4.String()},
		{name: "uppercase rejected", expected: id.PrefixUser, raw: "usr_" + strings.ToUpper(strings.TrimPrefix(userID, "usr_"))},
		{name: "malformed uuid", expected: id.PrefixUser, raw: "usr_not-a-uuid"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := id.Parse(tc.expected, tc.raw); !errors.Is(err, id.ErrInvalidID) {
				t.Fatalf("Parse(%q, %q) err = %v, want ErrInvalidID", tc.expected, tc.raw, err)
			}
			if id.IsValid(tc.expected, tc.raw) {
				t.Fatalf("IsValid(%q, %q) = true, want false", tc.expected, tc.raw)
			}
		})
	}

	if _, err := id.New(id.Prefix("bad")); !errors.Is(err, id.ErrUnknownPrefix) {
		t.Fatalf("New(bad) err = %v, want ErrUnknownPrefix", err)
	}
}

func TestUUIDv7MonotonicSorting(t *testing.T) {
	t.Parallel()

	const count = 200
	prev := ""
	for i := 0; i < count; i++ {
		cur := id.MustNew(id.PrefixItem)
		if prev != "" && !(prev < cur) {
			t.Fatalf("expected strictly monotonic lexicographic ordering at index %d: prev=%s cur=%s", i, prev, cur)
		}
		prev = cur
	}
}
