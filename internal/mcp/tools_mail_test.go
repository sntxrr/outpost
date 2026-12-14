package mcp

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

func TestMailToolsRegistrationAnnotationsAndTierFiltering(t *testing.T) {
	t.Parallel()

	h := NewHandler(Dependencies{
		Clock: clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)),
	})

	principal := &authctx.Principal{
		UserID:            "usr_mail_unit",
		WorkspaceID:       "ws_mail_unit",
		AuthKind:          authctx.AuthKindMCP,
		MCPCredentialKind: authctx.MCPCredentialToken,
		MCPCredentialID:   "mkt_mail_unit",
	}

	listToolsFor := func(t *testing.T, mailPerms auth.MCPMailPermissions) map[string]map[string]any {
		t.Helper()
		raw := []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`)
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mcp", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("MCP-Protocol-Version", "2025-11-25")
		ctx := authctx.WithPrincipal(req.Context(), principal)
		ctx = WithGrant(ctx, auth.MCPGrant{
			Effective: auth.MCPPermissions{Mail: mailPerms},
		})
		rec := httptest.NewRecorder()
		h.streamable.ServeHTTP(rec, req.WithContext(ctx))
		if rec.Code != http.StatusOK {
			t.Fatalf("tools/list HTTP status = %d, want 200: %s", rec.Code, rec.Body.String())
		}
		var resp map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode tools/list: %v", err)
		}
		toolsRaw := resp["result"].(map[string]any)["tools"].([]any)
		out := make(map[string]map[string]any, len(toolsRaw))
		for _, item := range toolsRaw {
			tm := item.(map[string]any)
			out[tm["name"].(string)] = tm
		}
		return out
	}

	mailToolNames := func(m map[string]map[string]any) []string {
		var names []string
		for name := range m {
			if name == "search" {
				continue
			}
			names = append(names, name)
		}
		slices.Sort(names)
		return names
	}

	wantRead := []string{
		"get_mail_conversation",
		"get_mail_message",
		"list_mail_accounts",
		"list_mail_conversations",
		"list_mail_drafts",
		"list_mail_outbox",
	}
	wantWrite := []string{
		"create_mail_draft",
		"triage_mail",
		"update_mail_draft",
	}
	wantDelete := []string{
		"mark_mail_spam",
		"trash_mail",
	}
	wantSend := []string{
		"reply_email",
		"send_email",
	}

	if got := mailToolNames(listToolsFor(t, auth.MCPMailPermissions{Read: true})); !slices.Equal(got, wantRead) {
		t.Fatalf("mail:read tools = %v, want %v", got, wantRead)
	}
	if got := mailToolNames(listToolsFor(t, auth.MCPMailPermissions{Write: true})); !slices.Equal(got, wantWrite) {
		t.Fatalf("mail:write tools = %v, want %v", got, wantWrite)
	}
	if got := mailToolNames(listToolsFor(t, auth.MCPMailPermissions{Delete: true})); !slices.Equal(got, wantDelete) {
		t.Fatalf("mail:delete tools = %v, want %v", got, wantDelete)
	}
	if got := mailToolNames(listToolsFor(t, auth.MCPMailPermissions{Send: true})); !slices.Equal(got, wantSend) {
		t.Fatalf("mail:send tools = %v, want %v", got, wantSend)
	}

	all := listToolsFor(t, auth.MCPMailPermissions{Read: true, Write: true, Delete: true, Send: true})
	allNames := mailToolNames(all)
	if len(allNames) != 13 {
		t.Fatalf("total mail tools = %d (%v), want 13", len(allNames), allNames)
	}

	for _, name := range allNames {
		tool := all[name]
		if tool["outputSchema"] == nil {
			t.Errorf("tool %s missing outputSchema", name)
		}
		ann, _ := tool["annotations"].(map[string]any)
		if ann == nil {
			t.Fatalf("tool %s missing annotations", name)
		}
		isRead := slices.Contains(wantRead, name)
		isDelete := slices.Contains(wantDelete, name)
		isSend := slices.Contains(wantSend, name)

		if gotRead, _ := ann["readOnlyHint"].(bool); gotRead != isRead {
			t.Errorf("tool %s readOnlyHint = %v, want %v", name, gotRead, isRead)
		}
		if gotDestr, _ := ann["destructiveHint"].(bool); gotDestr != isDelete {
			t.Errorf("tool %s destructiveHint = %v, want %v", name, gotDestr, isDelete)
		}
		if gotOpen, _ := ann["openWorldHint"].(bool); gotOpen != isSend {
			t.Errorf("tool %s openWorldHint = %v, want %v", name, gotOpen, isSend)
		}
		if isSend {
			desc, _ := tool["description"].(string)
			lower := strings.ToLower(desc)
			if !strings.Contains(lower, "do not poll") || !strings.Contains(lower, "pending_approval") {
				t.Errorf("tool %s description must include explicit non-polling and pending_approval guidance, got: %q", name, desc)
			}
		}
	}
}

func TestStripHTMLToTextAndForbiddenTriageRoles(t *testing.T) {
	t.Parallel()

	raw := `<html><head><title>SecretTitle</title><style>.x{color:red}</style></head>` +
		`<body><script>alert("xss")</script><p>Hello <b>World</b></p>` +
		`<table><tr><td>Cell A</td><td>Cell B</td></tr></table>` +
		`<div>Line 1<br>Line 2</div><svg><text>Ignored</text></svg></body></html>`
	got := stripHTMLToText(raw)
	for _, forbidden := range []string{"SecretTitle", "color:red", "alert", "Ignored", "<p>", "<b>"} {
		if strings.Contains(got, forbidden) {
			t.Errorf("stripHTMLToText leaked %q in %q", forbidden, got)
		}
	}
	for _, want := range []string{"Hello World", "Cell A Cell B", "Line 1", "Line 2"} {
		if !strings.Contains(got, want) {
			t.Errorf("stripHTMLToText missing %q in %q", want, got)
		}
	}

	for _, role := range []string{mail.RoleTrash, mail.RoleSnoozed, mail.RoleDrafts, mail.RoleSent, mail.RoleSpam, "TRASH", " Spam "} {
		if !isForbiddenTriageMoveRole(role) {
			t.Errorf("isForbiddenTriageMoveRole(%q) = false, want true", role)
		}
	}
	for _, role := range []string{"", mail.RoleInbox, mail.RoleArchive, "custom"} {
		if isForbiddenTriageMoveRole(role) {
			t.Errorf("isForbiddenTriageMoveRole(%q) = true, want false", role)
		}
	}
}

func TestMailOutputsTrimToBudget(t *testing.T) {
	t.Parallel()

	bigSnippet := WrapUntrustedText("email_excerpt", strings.Repeat("x", 600))

	convs := ListMailConversationsOutput{
		Conversations: make([]MailConversationSummaryItem, 10),
		PageMeta:      PageMeta{NextCursor: "opaque-cursor", HasMore: false},
	}
	for i := range convs.Conversations {
		convs.Conversations[i] = MailConversationSummaryItem{
			ID:           "thr_test",
			Subject:      WrapUntrustedText("email_subject", "Subject"),
			Snippet:      &bigSnippet,
			Participants: []UntrustedText{},
		}
	}
	if _, err := EnforceResponseBudget(&convs, 4000); err != nil {
		t.Fatalf("EnforceResponseBudget(ListMailConversationsOutput) err = %v", err)
	}
	if !convs.Truncated || !convs.HasMore || convs.NextCursor != "" || len(convs.Conversations) >= 10 {
		t.Fatalf("trimmed conversations = truncated:%v hasMore:%v cursor:%q len:%d", convs.Truncated, convs.HasMore, convs.NextCursor, len(convs.Conversations))
	}

	convDetail := GetMailConversationOutput{
		ID:       "thr_detail",
		Subject:  WrapUntrustedText("email_subject", "Thread"),
		Messages: make([]MailConversationMessageItem, 10),
		Drafts:   []MailThreadDraftItem{},
	}
	for i := range convDetail.Messages {
		convDetail.Messages[i] = MailConversationMessageItem{
			ID:      "msg_test",
			CopyIDs: []string{"msg_test"},
			Subject: WrapUntrustedText("email_subject", "Subj"),
			To:      []UntrustedText{},
			Snippet: &bigSnippet,
		}
	}
	if _, err := EnforceResponseBudget(&convDetail, 4000); err != nil {
		t.Fatalf("EnforceResponseBudget(GetMailConversationOutput) err = %v", err)
	}
	if !convDetail.Truncated || len(convDetail.Messages) >= 10 {
		t.Fatalf("trimmed conversation detail = truncated:%v len:%d", convDetail.Truncated, len(convDetail.Messages))
	}

	drafts := ListMailDraftsOutput{Drafts: make([]MailDraftItem, 10)}
	for i := range drafts.Drafts {
		drafts.Drafts[i] = MailDraftItem{
			ID:          "drf_test",
			Subject:     WrapUntrustedText("email_subject", "Draft"),
			To:          []UntrustedText{},
			Cc:          []UntrustedText{},
			Bcc:         []UntrustedText{},
			BodyPreview: &bigSnippet,
			Attachments: []MailAttachmentItem{},
		}
	}
	if _, err := EnforceResponseBudget(&drafts, 4000); err != nil {
		t.Fatalf("EnforceResponseBudget(ListMailDraftsOutput) err = %v", err)
	}
	if !drafts.Truncated || !drafts.HasMore || len(drafts.Drafts) >= 10 {
		t.Fatalf("trimmed drafts = truncated:%v hasMore:%v len:%d", drafts.Truncated, drafts.HasMore, len(drafts.Drafts))
	}

	outbox := ListMailOutboxOutput{Items: make([]MailOutboxItem, 10)}
	for i := range outbox.Items {
		outbox.Items[i] = MailOutboxItem{
			ID:                  "obx_test",
			Status:              mail.OutboxPendingApproval,
			Subject:             WrapUntrustedText("email_subject", "Outbox"),
			To:                  []UntrustedText{},
			Cc:                  []UntrustedText{},
			Bcc:                 []UntrustedText{},
			Recipients:          []string{},
			BodyPreview:         &bigSnippet,
			Attachments:         []MailAttachmentItem{},
			FirstTimeRecipients: []string{},
		}
	}
	if _, err := EnforceResponseBudget(&outbox, 4000); err != nil {
		t.Fatalf("EnforceResponseBudget(ListMailOutboxOutput) err = %v", err)
	}
	if !outbox.Truncated || !outbox.HasMore || len(outbox.Items) >= 10 {
		t.Fatalf("trimmed outbox = truncated:%v hasMore:%v len:%d", outbox.Truncated, outbox.HasMore, len(outbox.Items))
	}
}

func TestMapMailToolErrorPreservesDomainErrorsAndHidesInternals(t *testing.T) {
	t.Parallel()

	var inputErr ToolInputError
	for _, domainErr := range []error{
		mail.ErrIdentityNotAllowed,
		mail.ErrOutboxApprovalLimitReached,
		mail.ErrDraftNotFound,
		mail.ErrActionNotAllowed,
		&mail.VersionConflictError{CurrentETag: `"drf_1-2"`},
		&mail.FolderRoleMissingError{Role: mail.RoleArchive},
	} {
		mapped := mapMailToolError(domainErr)
		if !errors.As(mapped, &inputErr) {
			t.Errorf("mapMailToolError(%v) did not produce ToolInputError: %T", domainErr, mapped)
		}
	}

	internalErr := errors.New("sqlite3: database disk image is malformed")
	mappedInternal := mapMailToolError(internalErr)
	if errors.As(mappedInternal, &inputErr) {
		t.Fatalf("unexpected internal error must not be wrapped as ToolInputError")
	}
}
