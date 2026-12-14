package mail

import (
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestStrictETagMatchesRejectsWildcardAndStale(t *testing.T) {
	t.Parallel()
	const current = `"obx_0195a7e2-1234-7000-8000-000000000001-1"`
	cases := []struct {
		name     string
		supplied string
		want     bool
	}{
		{"exact", current, true},
		{"weak_prefix", "W/" + current, true},
		{"list_match", `"other", ` + current, true},
		{"wildcard_only", "*", false},
		{"wildcard_in_list", "*, " + current, false},
		{"empty", "", false},
		{"whitespace", "   ", false},
		{"stale_version", `"obx_0195a7e2-1234-7000-8000-000000000001-2"`, false},
		{"unquoted", `obx_0195a7e2-1234-7000-8000-000000000001-1`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := strictETagMatches(tc.supplied, current); got != tc.want {
				t.Fatalf("strictETagMatches(%q, %q) = %v, want %v", tc.supplied, current, got, tc.want)
			}
		})
	}
}

func TestParseMCPIdempotencyKey(t *testing.T) {
	t.Parallel()
	if k, ok := parseMCPIdempotencyKey(""); !ok || k != "" {
		t.Fatalf("empty key = (%q, %v), want (\"\", true)", k, ok)
	}
	if k, ok := parseMCPIdempotencyKey("  retry-42  "); !ok || k != "mcp:retry-42" {
		t.Fatalf("trimmed key = (%q, %v), want (\"mcp:retry-42\", true)", k, ok)
	}
	if _, ok := parseMCPIdempotencyKey("bad\nkey"); ok {
		t.Fatal("expected control character key to be rejected")
	}
	if _, ok := parseMCPIdempotencyKey(string(make([]byte, maxMCPIdempotencyKeyLen+1))); ok {
		t.Fatal("expected oversized key to be rejected")
	}
}

func TestPopulateOutboxPreviewExtractsHeadersBodyAndAttachmentsFromRawMessage(t *testing.T) {
	t.Parallel()
	built, err := BuildMessage(OutgoingMessage{
		From:    MailAddress{Name: "Alice", Address: "alice@example.test"},
		ReplyTo: []MailAddress{{Address: "reply@example.test"}},
		To:      []MailAddress{{Name: "Bob", Address: "bob@example.test"}},
		Cc:      []MailAddress{{Address: "cc@example.test"}},
		Bcc:     []MailAddress{{Address: "bcc@example.test"}},
		Subject: "Report",
		HTML:    `<p>Attached report</p><script>bad()</script>`,
		Date:    time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC),
		Attachments: []OutgoingPart{
			{
				Filename:    "q4.pdf",
				ContentType: "application/pdf",
				Data:        []byte("%PDF-1.7 test bytes"),
			},
		},
	})
	if err != nil {
		t.Fatalf("BuildMessage: %v", err)
	}

	row := sqlcgen.MailOutbox{
		ID:             "obx_0195a7e2-1234-7000-8000-000000000001",
		EnvelopeFrom:   "alice@example.test",
		RecipientsJson: `["bob@example.test","cc@example.test","bcc@example.test"]`,
		RawMessage:     built.Raw,
		DraftJson:      `{}`,
		Status:         OutboxPendingApproval,
		McpSourceKind:  MCPSourceKindConnection,
		McpSourceID:    "mcc_1",
		McpSourceLabel: "Assistant",
		Version:        1,
	}
	res := outboxFromRow(row)
	if res.From != nil || res.BodyHTML != "" || len(res.Attachments) != 0 {
		t.Fatalf("outboxFromRow should not eagerly parse raw_message: %+v", res)
	}
	populateOutboxPreview(row, &res)
	if res.From == nil || res.From.Name != "Alice" || res.From.Address != "alice@example.test" {
		t.Fatalf("From = %+v", res.From)
	}
	if len(res.ReplyTo) != 1 || res.ReplyTo[0].Address != "reply@example.test" {
		t.Fatalf("ReplyTo = %+v", res.ReplyTo)
	}
	if len(res.To) != 1 || res.To[0].Address != "bob@example.test" || len(res.Cc) != 1 || res.Cc[0].Address != "cc@example.test" {
		t.Fatalf("To=%+v Cc=%+v", res.To, res.Cc)
	}
	if len(res.Attachments) != 1 || res.Attachments[0].Filename != "q4.pdf" || res.Attachments[0].ContentType != "application/pdf" || res.Attachments[0].SizeBytes != int64(len("%PDF-1.7 test bytes")) {
		t.Fatalf("Attachments = %+v", res.Attachments)
	}
	if res.BodyText == "" || res.BodyHTML == "" {
		t.Fatalf("BodyText=%q BodyHTML=%q, want populated", res.BodyText, res.BodyHTML)
	}
}
