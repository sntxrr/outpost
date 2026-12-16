package mail

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func createStandardMailboxes(t *testing.T, box *fakemail.Account) {
	t.Helper()
	for _, spec := range []struct {
		name string
		attr imap.MailboxAttr
	}{
		{"Archive", imap.MailboxAttrArchive},
		{"Sent", imap.MailboxAttrSent},
		{"Trash", imap.MailboxAttrTrash},
		{"Junk", imap.MailboxAttrJunk},
		{"Drafts", imap.MailboxAttrDrafts},
	} {
		if err := box.CreateMailbox(spec.name, spec.attr); err != nil {
			t.Fatalf("CreateMailbox(%s): %v", spec.name, err)
		}
	}
}

func TestRuleBackedViewsValidationBackfillAndOverrides(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)

	var dialCount atomic.Int64
	h := newViewsTestHarness(t, now, nil)

	box1, err := h.fake.AddAccount("alice1@example.test", "pw1")
	if err != nil {
		t.Fatalf("AddAccount(1): %v", err)
	}
	createStandardMailboxes(t, box1)
	box2, err := h.fake.AddAccount("alice2@example.test", "pw2")
	if err != nil {
		t.Fatalf("AddAccount(2): %v", err)
	}
	createStandardMailboxes(t, box2)

	acct1, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Provider: ProviderGeneric, Name: "Work", Email: "alice1@example.test",
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice1@example.test", IMAPPassword: "pw1",
	})
	if err != nil {
		t.Fatalf("CreateAccount(1): %v", err)
	}
	acct2, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Provider: ProviderGeneric, Name: "Personal", Email: "alice2@example.test",
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice2@example.test", IMAPPassword: "pw2",
	})
	if err != nil {
		t.Fatalf("CreateAccount(2): %v", err)
	}

	deliver := func(box *fakemail.Account, mailbox, from, to, subj, msgID string, flags ...imap.Flag) {
		t.Helper()
		raw := rawBlankMessageIDEmail(from, to, subj, "Body for "+subj, []string{"Message-ID: " + msgID}, now.Add(-1*time.Hour))
		opts := []fakemail.DeliverOption{fakemail.WithInternalDate(now.Add(-1 * time.Hour))}
		if len(flags) > 0 {
			opts = append(opts, fakemail.WithFlags(flags...))
		}
		if _, err := box.Deliver(mailbox, raw, opts...); err != nil {
			t.Fatalf("Deliver(%s, %s): %v", mailbox, subj, err)
		}
	}
	deliver(box1, "INBOX", "billing@acme.test", "alice1@example.test", "Acme Invoice #1", "<inv1@acme.test>")
	deliver(box1, "INBOX", "friend@other.test", "alice1@example.test", "Weekend Coffee", "<coffee@other.test>")
	deliver(box1, "Archive", "billing@acme.test", "alice1@example.test", "Acme Invoice #2 Archived", "<inv2@acme.test>")
	deliver(box1, "Sent", "alice1@example.test", "billing@acme.test", "Re: Acme Invoice #1", "<inv-sent@acme.test>", imap.FlagSeen)
	deliver(box1, "Trash", "billing@acme.test", "alice1@example.test", "Acme Invoice Trashed", "<inv-trash@acme.test>")
	deliver(box1, "Junk", "billing@acme.test", "alice1@example.test", "Acme Invoice Spam", "<inv-spam@acme.test>")
	deliver(box1, "Drafts", "alice1@example.test", "billing@acme.test", "Acme Invoice Draft", "<inv-draft@acme.test>", imap.FlagDraft)
	deliver(box2, "INBOX", "billing@acme.test", "alice2@example.test", "Acme Invoice Acct2", "<inv-a2@acme.test>")

	h.syncAccount(t, acct1.ID)
	h.syncAccount(t, acct2.ID)

	// Swap ProviderNetwork to a dial-counting wrapper so we prove backfill performs ZERO IMAP dials.
	h.svc.providerNetwork = outbound.Network{
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			dialCount.Add(1)
			return nil, errors.New("unexpected network dial during local rule view backfill")
		},
	}

	// 1. Validation: 0 actions rejected when show_as_view=false; >100-char view_name rejected.
	if _, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
		Name:       "No Actions",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Invoice"}},
		Actions:    []MailRuleAction{},
		ShowAsView: false,
	}); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("CreateRule(0 actions, show_as_view=false) = %v, want ErrInvalidRule", err)
	}
	if _, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
		Name:       "Too Long View",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Invoice"}},
		Actions:    []MailRuleAction{},
		ShowAsView: true,
		ViewName:   strings.Repeat("v", maxRuleName+1),
	}); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("CreateRule(view_name > 100 chars) = %v, want ErrInvalidRule", err)
	}

	var acct1VersionBefore, acct2VersionBefore int64
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct1.ID).Scan(&acct1VersionBefore); err != nil {
		t.Fatal(err)
	}
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct2.ID).Scan(&acct2VersionBefore); err != nil {
		t.Fatal(err)
	}

	if err := h.mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	defer func() { _ = h.mgr.Shutdown(context.Background()) }()

	// 2. Create a view-only rule (0 actions, blank view_name defaults to rule name).
	rule, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
		Name:       "Acme Invoices",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Acme Invoice"}},
		Actions:    []MailRuleAction{},
		ShowAsView: true,
		ViewName:   "",
	})
	if err != nil {
		t.Fatalf("CreateRule(view-only): %v", err)
	}
	if !rule.ShowAsView || rule.ViewName != "" || len(rule.Actions) != 0 {
		t.Fatalf("created rule = %+v, want ShowAsView=true ViewName='' Actions=[]", rule)
	}

	// RunRule on a view-only rule is rejected with ErrInvalidRule.
	if _, err := h.svc.RunRule(t.Context(), h.wsID, h.userID, rule.ID, true); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("RunRule on 0-action view rule = %v, want ErrInvalidRule", err)
	}

	// Wait deterministically for maintenance.mail_rule_view_backfill to complete.
	job := h.waitJobTerminal(t, KindRuleViewBackfill)
	if job.Status != jobs.StatusSucceeded {
		t.Fatalf("rule view backfill status = %s (err=%v), want succeeded", job.Status, job.LastError)
	}
	if dialCount.Load() != 0 {
		t.Fatalf("rule view backfill made %d network dials, want 0", dialCount.Load())
	}

	// Final progress_json contains strictly opaque integers + done=true (zero strings/timestamps/IDs).
	var progMap map[string]any
	if err := json.Unmarshal(job.Progress, &progMap); err != nil {
		t.Fatalf("unmarshal progress %q: %v", string(job.Progress), err)
	}
	for k, v := range progMap {
		if k == "done" {
			if v != true {
				t.Fatalf("completed progress_json done = %v, want true", v)
			}
			continue
		}
		if _, isNum := v.(float64); !isNum {
			t.Fatalf("progress_json[%q] = %T (%v), want strictly opaque integer", k, v, v)
		}
	}
	if progMap["done"] != true {
		t.Fatalf("completed progress_json = %s, want done=true", string(job.Progress))
	}

	// Verify ListViews includes the rule-backed view beneath built-in views using rule.Name.
	views, err := h.svc.ListViews(t.Context(), h.wsID, false)
	if err != nil {
		t.Fatalf("ListViews: %v", err)
	}
	lastView := views.Items[len(views.Items)-1]
	if lastView.ID != rule.ID || lastView.Kind != MailViewKindRule || lastView.Name != "Acme Invoices" || !lastView.SupportsOverrides {
		t.Fatalf("rule view = %+v, want id=%s kind=rule name='Acme Invoices' supports_overrides=true", lastView, rule.ID)
	}
	// Unread matching messages: inv1 (acct1 Inbox) + inv-a2 (acct2 Inbox) = 2. A view-only rule
	// files mail nowhere, so its view shows Inbox mail only: the unread inv2 (Archive) is left out,
	// as are inv-sent (Sent) and Trash/Junk/Drafts.
	if lastView.UnreadMessages != 2 {
		t.Fatalf("rule view unread_messages = %d, want 2", lastView.UnreadMessages)
	}

	// ListViewMessages lists the acct1 and acct2 Inbox invoices only.
	page, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: rule.ID, Limit: 50})
	if err != nil {
		t.Fatalf("ListViewMessages: %v", err)
	}
	subjects := make([]string, len(page.Items))
	var inv1ID, coffeeID string
	for i, it := range page.Items {
		subjects[i] = it.Subject
		if it.Subject == "Acme Invoice #1" {
			inv1ID = it.ID
		}
	}
	for _, want := range []string{"Acme Invoice #1", "Acme Invoice Acct2"} {
		if !slices.Contains(subjects, want) {
			t.Fatalf("rule view subjects = %v, missing %q", subjects, want)
		}
	}
	if len(subjects) != 2 {
		t.Fatalf("rule view message count = %d (%v), want 2 (Inbox only)", len(subjects), subjects)
	}

	// Locate "Weekend Coffee" message ID for manual_add override check.
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = 'Weekend Coffee'`, h.wsID,
	).Scan(&coffeeID); err != nil {
		t.Fatalf("lookup coffeeID: %v", err)
	}

	// Apply manual_remove to inv1ID and manual_add to coffeeID.
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: rule.ID, Action: MailViewOverrideRemove, MessageIDs: []string{inv1ID},
	}); err != nil {
		t.Fatalf("ApplyViewOverride(remove): %v", err)
	}
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: rule.ID, Action: MailViewOverrideAdd, MessageIDs: []string{coffeeID},
	}); err != nil {
		t.Fatalf("ApplyViewOverride(add): %v", err)
	}

	// 3. Edit rule: narrow mail_account_id to acct1 and set custom view_name "Work Invoices".
	// Backfill must remove stale auto row from acct2 while preserving BOTH manual_remove (inv1) and manual_add (coffee).
	customViewName := "Work Invoices"
	acct1Scope := acct1.ID
	rule, err = h.svc.UpdateRule(t.Context(), h.wsID, h.userID, rule.ID, rule.ETag, UpdateMailRulePatch{
		MailAccountID: &acct1Scope,
		ViewName:      &customViewName,
	})
	if err != nil {
		t.Fatalf("UpdateRule: %v", err)
	}
	job2 := h.waitJobTerminal(t, KindRuleViewBackfill)
	if job2.Status != jobs.StatusSucceeded {
		t.Fatalf("second rule view backfill status = %s, want succeeded", job2.Status)
	}

	views, err = h.svc.ListViews(t.Context(), h.wsID, false)
	if err != nil {
		t.Fatalf("ListViews after edit: %v", err)
	}
	lastView = views.Items[len(views.Items)-1]
	if lastView.Name != "Work Invoices" {
		t.Fatalf("edited rule view name = %q, want 'Work Invoices'", lastView.Name)
	}

	page, err = h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: rule.ID, Limit: 50})
	if err != nil {
		t.Fatalf("ListViewMessages after edit: %v", err)
	}
	subjects = make([]string, len(page.Items))
	for i, it := range page.Items {
		subjects[i] = it.Subject
	}
	// Expected: Weekend Coffee (manual_add). inv2 Archived and inv-sent keep their acct1 auto rows
	// but sit outside Inbox, so they stay hidden.
	// Excluded: inv1 (manual_remove preserved!), inv-a2 (acct2 stale auto row removed!).
	if slices.Contains(subjects, "Acme Invoice #1") {
		t.Fatalf("manual_remove override was overwritten by backfill: %v", subjects)
	}
	if slices.Contains(subjects, "Acme Invoice Acct2") {
		t.Fatalf("stale auto row from acct2 was not removed after narrowing mail_account_id: %v", subjects)
	}
	if !slices.Contains(subjects, "Weekend Coffee") {
		t.Fatalf("manual_add override was not preserved by backfill: %v", subjects)
	}
	if len(subjects) != 1 {
		t.Fatalf("subjects after edit = %v, want 1 item", subjects)
	}

	// Zero mail_accounts.version bumps across the entire lifecycle.
	var acct1VersionAfter, acct2VersionAfter int64
	_ = h.store.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct1.ID).Scan(&acct1VersionAfter)
	_ = h.store.Reader().QueryRowContext(t.Context(), `SELECT version FROM mail_accounts WHERE id = ?`, acct2.ID).Scan(&acct2VersionAfter)
	if acct1VersionAfter != acct1VersionBefore || acct2VersionAfter != acct2VersionBefore {
		t.Fatalf("mail_accounts.version bumped: acct1 %d->%d, acct2 %d->%d",
			acct1VersionBefore, acct1VersionAfter, acct2VersionBefore, acct2VersionAfter)
	}
}

func TestRuleBackedViewsDisableReenableUncheckDeleteAndTrigger(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 11, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)

	box, err := h.fake.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatal(err)
	}
	acct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Provider: ProviderGeneric, Name: "Primary", Email: "alice@example.test",
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test", IMAPPassword: "pw",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	raw := rawBlankMessageIDEmail("boss@acme.test", "alice@example.test", "Board Deck", "Quarterly notes", []string{"Message-ID: <deck@acme.test>"}, now)
	if _, err := box.Deliver("INBOX", raw, fakemail.WithInternalDate(now)); err != nil {
		t.Fatalf("Deliver: %v", err)
	}
	h.syncAccount(t, acct.ID)

	if err := h.mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	defer func() { _ = h.mgr.Shutdown(context.Background()) }()

	var msgID string
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT id FROM mail_messages WHERE workspace_id = ? LIMIT 1`, h.wsID).Scan(&msgID); err != nil {
		t.Fatal(err)
	}

	rule, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
		Name:       "Board",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Board"}},
		Actions:    []MailRuleAction{{Type: RuleActionStar}},
		ShowAsView: true,
	})
	if err != nil {
		t.Fatalf("CreateRule: %v", err)
	}
	_ = h.waitJobTerminal(t, KindRuleViewBackfill)

	// Add an explicit override so we can verify preservation on disable and cleanup on uncheck/delete.
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: rule.ID, Action: MailViewOverrideAdd, MessageIDs: []string{msgID},
	}); err != nil {
		t.Fatalf("ApplyViewOverride: %v", err)
	}

	countRows := func(viewID string) (memberships, overrides int) {
		t.Helper()
		_ = h.store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mail_view_memberships WHERE workspace_id = ? AND view_id = ?`, h.wsID, viewID).Scan(&memberships)
		_ = h.store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mail_view_overrides WHERE workspace_id = ? AND view_id = ?`, h.wsID, viewID).Scan(&overrides)
		return memberships, overrides
	}

	// 1. Disable rule: hides view from ListViews & ListViewMessages, preserves memberships & overrides.
	disabled := false
	rule, err = h.svc.UpdateRule(t.Context(), h.wsID, h.userID, rule.ID, rule.ETag, UpdateMailRulePatch{Enabled: &disabled})
	if err != nil {
		t.Fatalf("UpdateRule(disable): %v", err)
	}
	views, err := h.svc.ListViews(t.Context(), h.wsID, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range views.Items {
		if v.ID == rule.ID {
			t.Fatalf("disabled rule view still present in ListViews: %+v", v)
		}
	}
	if _, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: rule.ID}); !errors.Is(err, ErrMailViewNotFound) {
		t.Fatalf("ListViewMessages(disabled rule) = %v, want ErrMailViewNotFound", err)
	}
	if m, o := countRows(rule.ID); m != 1 || o != 1 {
		t.Fatalf("after disable: memberships=%d overrides=%d, want 1 and 1 preserved", m, o)
	}

	// 2. While disabled, a new matching message arrives. Re-enabling the rule
	//    restores preserved overrides AND enqueues backfill to catch up the message
	//    that arrived while the rule was disabled.
	rawWhileDisabled := rawBlankMessageIDEmail("boss@acme.test", "alice@example.test", "Board Addendum", "Arrived while off", []string{"Message-ID: <deck2@acme.test>"}, now.Add(time.Minute))
	if _, err := box.Deliver("INBOX", rawWhileDisabled, fakemail.WithInternalDate(now.Add(time.Minute))); err != nil {
		t.Fatalf("Deliver while disabled: %v", err)
	}
	h.syncAccount(t, acct.ID)

	enabled := true
	rule, err = h.svc.UpdateRule(t.Context(), h.wsID, h.userID, rule.ID, rule.ETag, UpdateMailRulePatch{Enabled: &enabled})
	if err != nil {
		t.Fatalf("UpdateRule(re-enable): %v", err)
	}
	reenableJob := h.waitJobTerminal(t, KindRuleViewBackfill)
	if reenableJob.Status != jobs.StatusSucceeded {
		t.Fatalf("re-enable backfill status = %s, want succeeded", reenableJob.Status)
	}
	page, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: rule.ID})
	if err != nil || len(page.Items) != 2 {
		t.Fatalf("ListViewMessages(re-enabled) = %d (err=%v), want 2 (preserved + arrived while disabled)", len(page.Items), err)
	}
	if m, o := countRows(rule.ID); m != 2 || o != 1 {
		t.Fatalf("after re-enable backfill: memberships=%d overrides=%d, want 2 and 1", m, o)
	}

	// 3. Uncheck show_as_view: atomically removes memberships and overrides.
	showFalse := false
	rule, err = h.svc.UpdateRule(t.Context(), h.wsID, h.userID, rule.ID, rule.ETag, UpdateMailRulePatch{ShowAsView: &showFalse})
	if err != nil {
		t.Fatalf("UpdateRule(uncheck show_as_view): %v", err)
	}
	if m, o := countRows(rule.ID); m != 0 || o != 0 {
		t.Fatalf("after uncheck show_as_view: memberships=%d overrides=%d, want 0 and 0", m, o)
	}

	// 4. DeleteRule removes memberships & overrides atomically.
	rule2, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
		Name:       "Board 2",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Board"}},
		Actions:    []MailRuleAction{},
		ShowAsView: true,
	})
	if err != nil {
		t.Fatalf("CreateRule(rule2): %v", err)
	}
	_ = h.waitJobTerminal(t, KindRuleViewBackfill)
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: rule2.ID, Action: MailViewOverrideAdd, MessageIDs: []string{msgID},
	}); err != nil {
		t.Fatalf("ApplyViewOverride(rule2): %v", err)
	}
	if err := h.svc.DeleteRule(t.Context(), h.wsID, h.userID, rule2.ID, rule2.ETag); err != nil {
		t.Fatalf("DeleteRule(rule2): %v", err)
	}
	if m, o := countRows(rule2.ID); m != 0 || o != 0 {
		t.Fatalf("after DeleteRule: memberships=%d overrides=%d, want 0 and 0", m, o)
	}

	// 5. Direct SQL DELETE on mail_rules proves AFTER DELETE trigger safety net cleans up both tables.
	rule3, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
		Name:       "Board 3 Trigger",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Board"}},
		Actions:    []MailRuleAction{},
		ShowAsView: true,
	})
	if err != nil {
		t.Fatalf("CreateRule(rule3): %v", err)
	}
	_ = h.waitJobTerminal(t, KindRuleViewBackfill)
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: rule3.ID, Action: MailViewOverrideAdd, MessageIDs: []string{msgID},
	}); err != nil {
		t.Fatalf("ApplyViewOverride(rule3): %v", err)
	}
	if m, o := countRows(rule3.ID); m != 2 || o != 1 {
		t.Fatalf("before direct SQL delete: memberships=%d overrides=%d, want 2 and 1", m, o)
	}
	if _, err := h.store.Writer().ExecContext(t.Context(), `DELETE FROM mail_rules WHERE id = ?`, rule3.ID); err != nil {
		t.Fatalf("direct DELETE FROM mail_rules: %v", err)
	}
	if m, o := countRows(rule3.ID); m != 0 || o != 0 {
		t.Fatalf("AFTER DELETE trigger failed to clean up: memberships=%d overrides=%d, want 0 and 0", m, o)
	}
}

func TestRuleBackedViewsPositionOrderStopProcessingAndExternalMove(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)

	box, err := h.fake.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatal(err)
	}
	acct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Provider: ProviderGeneric, Name: "Primary", Email: "alice@example.test",
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test", IMAPPassword: "pw",
	})
	if err != nil {
		t.Fatal(err)
	}
	// Initial sync so subsequent INBOX arrivals are genuine incremental arrivals.
	h.syncAccount(t, acct.ID)

	// Rule 0 (pos 0): view-only rule with stop_processing=true matching "VIP Alert".
	r0, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
		Name:           "First View",
		MatchMode:      RuleMatchAll,
		Conditions:     []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "VIP Alert"}},
		Actions:        []MailRuleAction{},
		StopProcessing: true,
		ShowAsView:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Rule 1 (pos 1): combined rule (star + view) matching "Alert".
	r1, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
		Name:       "Second View",
		MatchMode:  RuleMatchAll,
		Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Alert"}},
		Actions:    []MailRuleAction{{Type: RuleActionStar}},
		ShowAsView: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Verify position ASC order beneath built-in views.
	views, err := h.svc.ListViews(t.Context(), h.wsID, false)
	if err != nil {
		t.Fatal(err)
	}
	n := len(views.Items)
	if views.Items[n-2].ID != r0.ID || views.Items[n-1].ID != r1.ID {
		t.Fatalf("rule views order = [%s, %s], want [%s, %s]", views.Items[n-2].ID, views.Items[n-1].ID, r0.ID, r1.ID)
	}

	// Arrival 1: "VIP Alert" matches r0 (stop_processing=true), so r1 must NOT match view OR star the message!
	var arrived []NewMailArrival
	h.svc.onNewMail = func(_ context.Context, a []NewMailArrival) {
		arrived = append(arrived, a...)
	}
	raw1 := rawBlankMessageIDEmail("ops@acme.test", "alice@example.test", "VIP Alert: Outage", "Check now", []string{"Message-ID: <vip-alert@acme.test>"}, now.Add(time.Minute))
	if _, err := box.Deliver("INBOX", raw1, fakemail.WithInternalDate(now.Add(time.Minute))); err != nil {
		t.Fatal(err)
	}
	// Arrival 2: "General Alert" skips r0 and matches r1 (view + star).
	raw2 := rawBlankMessageIDEmail("ops@acme.test", "alice@example.test", "General Alert", "Routine", []string{"Message-ID: <gen-alert@acme.test>"}, now.Add(2*time.Minute))
	if _, err := box.Deliver("INBOX", raw2, fakemail.WithInternalDate(now.Add(2*time.Minute))); err != nil {
		t.Fatal(err)
	}
	h.syncAccount(t, acct.ID)

	// View-only r0 must NOT suppress new-mail notifications.
	if len(arrived) != 2 {
		t.Fatalf("new-mail arrivals = %d, want 2 (view-only rule must not suppress notifications)", len(arrived))
	}

	p0, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: r0.ID})
	if err != nil || len(p0.Items) != 1 || p0.Items[0].Subject != "VIP Alert: Outage" {
		t.Fatalf("r0 messages = %+v (err=%v), want only VIP Alert", p0.Items, err)
	}
	if p0.Items[0].IsFlagged {
		t.Fatalf("VIP Alert was starred by r1 despite r0 stop_processing=true")
	}
	p1, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: r1.ID})
	if err != nil || len(p1.Items) != 1 || p1.Items[0].Subject != "General Alert" {
		t.Fatalf("r1 messages = %+v (err=%v), want only General Alert (stop_processing blocks VIP Alert)", p1.Items, err)
	}
	if !p1.Items[0].IsFlagged {
		t.Fatalf("General Alert was not starred by r1")
	}

	// External IMAP move: another client moves a copy of "VIP Alert: Outage" into Archive.
	// Non-mutating rule-view evaluation on the new Archive copy must still respect stop_processing
	// (an r0 membership only, not r1), even though neither view shows Archive mail.
	if _, err := box.Deliver("Archive", raw1, fakemail.WithInternalDate(now.Add(3*time.Minute))); err != nil {
		t.Fatal(err)
	}
	h.syncAccount(t, acct.ID)

	var archiveViews []string
	rows, err := h.store.Reader().QueryContext(t.Context(), `
		SELECT v.view_id FROM mail_view_memberships v
		JOIN mail_messages m ON m.id = v.message_id
		JOIN mail_folders f ON f.id = m.folder_id
		WHERE v.workspace_id = ? AND f.role = 'archive' AND v.source != 'manual_remove'
		  AND v.view_id IN (?, ?)`, h.wsID, r0.ID, r1.ID)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var vid string
		if err := rows.Scan(&vid); err != nil {
			t.Fatal(err)
		}
		archiveViews = append(archiveViews, vid)
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(archiveViews, []string{r0.ID}) {
		t.Fatalf("Archive copy memberships = %v, want [%s] (stop_processing honored on external move)", archiveViews, r0.ID)
	}
	p0AfterMove, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: r0.ID})
	if err != nil || len(p0AfterMove.Items) != 1 {
		t.Fatalf("r0 after external Archive copy = %d items (err=%v), want 1 (Archive copy hidden)", len(p0AfterMove.Items), err)
	}
	p1AfterMove, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: r1.ID})
	if err != nil || len(p1AfterMove.Items) != 1 {
		t.Fatalf("r1 after external Archive copy = %d items (err=%v), want 1", len(p1AfterMove.Items), err)
	}

	// Reordering rules flips their order in ListViews.
	if _, err := h.svc.ReorderRules(t.Context(), h.wsID, h.userID, []string{r1.ID, r0.ID}); err != nil {
		t.Fatalf("ReorderRules: %v", err)
	}
	views, err = h.svc.ListViews(t.Context(), h.wsID, false)
	if err != nil {
		t.Fatal(err)
	}
	n = len(views.Items)
	if views.Items[n-2].ID != r1.ID || views.Items[n-1].ID != r0.ID {
		t.Fatalf("reordered rule views = [%s, %s], want [%s, %s]", views.Items[n-2].ID, views.Items[n-1].ID, r1.ID, r0.ID)
	}
}

func TestRuleViewBackfillAccountRemovalCancellationAndMidRunQuietExit(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 13, 0, 0, 0, time.UTC)

	// Subtest 1: queued maintenance.mail_rule_view_backfill is cancelled when its account is removed.
	t.Run("queued_cancelled_on_account_removal", func(t *testing.T) {
		t.Parallel()
		h := newViewsTestHarness(t, now, nil)
		if _, err := h.fake.AddAccount("queued@example.test", "pw"); err != nil {
			t.Fatal(err)
		}
		acct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
			Provider: ProviderGeneric, Name: "QueuedAcct", Email: "queued@example.test",
			IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
			IMAPUsername: "queued@example.test", IMAPPassword: "pw",
		})
		if err != nil {
			t.Fatal(err)
		}
		// Do NOT start mgr so the enqueued job stays queued.
		rule, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
			MailAccountID: acct.ID,
			Name:          "Acct View",
			MatchMode:     RuleMatchAll,
			Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Hello"}},
			Actions:       []MailRuleAction{},
			ShowAsView:    true,
		})
		if err != nil {
			t.Fatal(err)
		}
		// Duplicate enqueue with same rule_id dedupes onto the single queued job.
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			return h.svc.enqueueRuleViewBackfillTx(ctx, q, h.wsID, rule.ID, acct.ID)
		}); err != nil {
			t.Fatal(err)
		}
		var queuedCount int
		if err := h.store.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued'`,
			h.wsID, KindRuleViewBackfill,
		).Scan(&queuedCount); err != nil || queuedCount != 1 {
			t.Fatalf("queued count = %d (err=%v), want 1 (deduped per rule_id)", queuedCount, err)
		}

		if err := h.svc.DeleteAccount(t.Context(), h.wsID, h.userID, acct.ID, ""); err != nil {
			t.Fatalf("DeleteAccount: %v", err)
		}
		var status string
		if err := h.store.Reader().QueryRowContext(t.Context(),
			`SELECT status FROM jobs WHERE workspace_id = ? AND kind = ? LIMIT 1`,
			h.wsID, KindRuleViewBackfill,
		).Scan(&status); err != nil || status != string(jobs.StatusCancelled) {
			t.Fatalf("job status after DeleteAccount = %q (err=%v), want cancelled", status, err)
		}
	})

	// Subtest 2: in-flight maintenance.mail_rule_view_backfill exits quietly when account is removed mid-run.
	t.Run("mid_run_exits_quietly_on_account_removal", func(t *testing.T) {
		t.Parallel()
		h := newViewsTestHarness(t, now, nil)
		box, err := h.fake.AddAccount("midrun@example.test", "pw")
		if err != nil {
			t.Fatal(err)
		}
		acct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
			Provider: ProviderGeneric, Name: "MidRunAcct", Email: "midrun@example.test",
			IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
			IMAPUsername: "midrun@example.test", IMAPPassword: "pw",
		})
		if err != nil {
			t.Fatal(err)
		}
		for i := range 3 {
			raw := rawBlankMessageIDEmail("news@acme.test", "midrun@example.test", "Batch Item", "Body", []string{"Message-ID: <b" + string(rune('1'+i)) + "@acme.test>"}, now.Add(time.Duration(i)*time.Minute))
			if _, err := box.Deliver("INBOX", raw, fakemail.WithInternalDate(now.Add(time.Duration(i)*time.Minute))); err != nil {
				t.Fatal(err)
			}
		}
		h.syncAccount(t, acct.ID)

		entered := make(chan struct{})
		release := make(chan struct{})
		h.svc.mu.Lock()
		h.svc.ruleViewBackfillBatchSize = 1
		h.svc.beforeRuleViewBackfillBatch = func(ctx context.Context, _ string, _ string, batchIdx int) error {
			if batchIdx == 1 {
				close(entered)
				select {
				case <-release:
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}
		h.svc.mu.Unlock()

		if err := h.mgr.Start(t.Context()); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = h.mgr.Shutdown(context.Background()) }()

		rule, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
			MailAccountID: acct.ID,
			Name:          "MidRun View",
			MatchMode:     RuleMatchAll,
			Conditions:    []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Batch"}},
			Actions:       []MailRuleAction{},
			ShowAsView:    true,
		})
		if err != nil {
			t.Fatal(err)
		}

		// Wait deterministically until batch 1 is paused mid-run.
		select {
		case <-entered:
		case <-t.Context().Done():
			t.Fatal("timed out waiting for backfill batch 1")
		}

		// DeleteAccount cancels tracked ops (unblocking beforeRuleViewBackfillBatch via opCtx.Done())
		// and endsQuietlyOnRemoval lets the job complete cleanly once account removal commits.
		defer close(release)
		if err := h.svc.DeleteAccount(t.Context(), h.wsID, h.userID, acct.ID, ""); err != nil {
			t.Fatalf("DeleteAccount mid-run: %v", err)
		}

		j := h.waitJobTerminal(t, KindRuleViewBackfill)
		if j.Status != jobs.StatusSucceeded {
			t.Fatalf("mid-run backfill job status = %s (err=%v), want succeeded (quiet exit)", j.Status, j.LastError)
		}
		var leftover int
		_ = h.store.Reader().QueryRowContext(t.Context(),
			`SELECT COUNT(*) FROM mail_view_memberships WHERE workspace_id = ? AND view_id = ?`,
			h.wsID, rule.ID,
		).Scan(&leftover)
		if leftover != 0 {
			t.Fatalf("leftover memberships after mid-run account removal = %d, want 0", leftover)
		}
	})

	// Subtest 3: higher-priority stop_processing rule changed mid-backfill triggers
	// RulesHash restart so already-scanned messages converge cleanly without stale rows.
	t.Run("mid_run_higher_rule_change_restarts_and_converges", func(t *testing.T) {
		t.Parallel()
		h := newViewsTestHarness(t, now, nil)
		box, err := h.fake.AddAccount("restart@example.test", "pw")
		if err != nil {
			t.Fatal(err)
		}
		acct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
			Provider: ProviderGeneric, Name: "RestartAcct", Email: "restart@example.test",
			IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
			IMAPUsername: "restart@example.test", IMAPPassword: "pw",
		})
		if err != nil {
			t.Fatal(err)
		}
		for i, subj := range []string{"Alert Alpha", "Alert Beta", "Alert Gamma"} {
			raw := rawBlankMessageIDEmail("ops@acme.test", "restart@example.test", subj, "Body", []string{"Message-ID: <r" + string(rune('1'+i)) + "@acme.test>"}, now.Add(time.Duration(i)*time.Minute))
			if _, err := box.Deliver("INBOX", raw, fakemail.WithInternalDate(now.Add(time.Duration(i)*time.Minute))); err != nil {
				t.Fatal(err)
			}
		}
		h.syncAccount(t, acct.ID)

		// Higher-priority rule starts with stop_processing=false.
		higher, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
			Name:           "Higher Filter",
			MatchMode:      RuleMatchAll,
			Conditions:     []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Alert"}},
			Actions:        []MailRuleAction{{Type: RuleActionStar}},
			StopProcessing: false,
		})
		if err != nil {
			t.Fatal(err)
		}

		paused := make(chan struct{})
		proceed := make(chan struct{})
		var flipped atomic.Bool
		h.svc.mu.Lock()
		h.svc.ruleViewBackfillBatchSize = 1
		h.svc.beforeRuleViewBackfillBatch = func(ctx context.Context, _ string, _ string, batchIdx int) error {
			if batchIdx == 1 && flipped.CompareAndSwap(false, true) {
				close(paused)
				select {
				case <-proceed:
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}
		h.svc.mu.Unlock()

		if err := h.mgr.Start(t.Context()); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = h.mgr.Shutdown(context.Background()) }()

		lower, err := h.svc.CreateRule(t.Context(), h.wsID, h.userID, CreateMailRuleParams{
			Name:       "Lower View",
			MatchMode:  RuleMatchAll,
			Conditions: []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Alert"}},
			Actions:    []MailRuleAction{},
			ShowAsView: true,
		})
		if err != nil {
			t.Fatal(err)
		}

		// Wait until batch 0 matched 1 message and batch 1 paused.
		select {
		case <-paused:
		case <-t.Context().Done():
			t.Fatal("timed out waiting for lower backfill pause")
		}

		// Flip higher rule to stop_processing=true while lower backfill is active.
		stopTrue := true
		if _, err := h.svc.UpdateRule(t.Context(), h.wsID, h.userID, higher.ID, higher.ETag, UpdateMailRulePatch{
			StopProcessing: &stopTrue,
		}); err != nil {
			t.Fatalf("UpdateRule(higher stop_processing=true): %v", err)
		}
		close(proceed)

		j := h.waitJobTerminal(t, KindRuleViewBackfill)
		if j.Status != jobs.StatusSucceeded {
			t.Fatalf("restarted backfill status = %s (err=%v), want succeeded", j.Status, j.LastError)
		}
		page, err := h.svc.ListViewMessages(t.Context(), h.wsID, ListViewMessagesParams{ViewID: lower.ID})
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Items) != 0 {
			t.Fatalf("lower view messages after mid-run higher stop_processing=true = %d, want 0", len(page.Items))
		}
	})
}
