package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"slices"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func setWorkspacePurchasesIncludeShipping(t *testing.T, store *db.Store, wsID string, include bool, rev int64) {
	t.Helper()
	doc, err := json.Marshal(map[string]any{
		"mail_purchases_include_shipping": include,
	})
	if err != nil {
		t.Fatal(err)
	}
	nowStr := db.FormatTime(time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: wsID,
			Document:    string(doc),
			Revision:    rev,
			UpdatedAt:   nowStr,
		})
	}); err != nil {
		t.Fatalf("SavePreferences(includeShipping=%v): %v", include, err)
	}
}

func listViewSubjects(t *testing.T, svc *Service, wsID, viewID string) []string {
	t.Helper()
	page, err := svc.ListViewMessages(t.Context(), wsID, ListViewMessagesParams{
		ViewID: viewID,
		Limit:  50,
	})
	if err != nil {
		t.Fatalf("ListViewMessages(%s): %v", viewID, err)
	}
	out := make([]string, 0, len(page.Items))
	for _, it := range page.Items {
		out = append(out, it.Subject)
	}
	slices.Sort(out)
	return out
}

func waitForJobTerminal(t *testing.T, ch <-chan jobs.Job, kind string) jobs.Job {
	t.Helper()
	for {
		select {
		case j := <-ch:
			if j.Kind != kind {
				continue
			}
			if j.Status == jobs.StatusSucceeded || j.Status == jobs.StatusFailed || j.Status == jobs.StatusCancelled {
				return j
			}
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for job %s to finish", kind)
		}
	}
}

func TestPurchasesIngestNotificationsSuppressionAndHydration(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)

	imapBox, err := h.fake.AddAccount("alice@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount imap: %v", err)
	}

	// 1. Recent receipt with schema.org Order from noreply@ + Auto-Submitted: auto-generated.
	// Must land in Purchases and suppress auto Notifications.
	orderRaw := "From: Shop <noreply@shop.example>\r\n" +
		"To: Alice <alice@example.test>\r\n" +
		"Subject: Your order #1001\r\n" +
		"Message-ID: <p-order-1@shop.example>\r\n" +
		"Auto-Submitted: auto-generated\r\n" +
		"Date: " + now.Add(-1*time.Hour).Format(time.RFC1123Z) + "\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/html; charset=utf-8\r\n\r\n" +
		`<html><head><script type="application/ld+json">{"@context":"http://schema.org","@type":"Order","orderNumber":"1001","price":"42.50","priceCurrency":"USD"}</script></head><body>Thanks for shopping!</body></html>`
	if _, err := imapBox.Deliver("INBOX", []byte(orderRaw), fakemail.WithInternalDate(now.Add(-1*time.Hour))); err != nil {
		t.Fatal(err)
	}

	// 2. Recent shipping update with ParcelDelivery.
	shippingRaw := "From: UPS <shipping@ups.com>\r\n" +
		"To: Alice <alice@example.test>\r\n" +
		"Subject: Package out for delivery\r\n" +
		"Message-ID: <p-ship-1@ups.com>\r\n" +
		"Date: " + now.Add(-2*time.Hour).Format(time.RFC1123Z) + "\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/html; charset=utf-8\r\n\r\n" +
		`<html><head><script type="application/ld+json">{"@context":"http://schema.org","@type":"ParcelDelivery","partOfOrder":{"@type":"Order","orderNumber":"1001"}}</script></head><body>Track your package today.</body></html>`
	if _, err := imapBox.Deliver("INBOX", []byte(shippingRaw), fakemail.WithInternalDate(now.Add(-2*time.Hour))); err != nil {
		t.Fatal(err)
	}

	// 3. Gmail PromotionCard promo email (must stay OUT of Purchases).
	promoRaw := "From: Deals <deals@shop.example>\r\n" +
		"To: Alice <alice@example.test>\r\n" +
		"Subject: Flash sale 50% off!\r\n" +
		"Message-ID: <p-promo-1@shop.example>\r\n" +
		"List-Unsubscribe: <https://shop.example/unsub>\r\n" +
		"Date: " + now.Add(-3*time.Hour).Format(time.RFC1123Z) + "\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/html; charset=utf-8\r\n\r\n" +
		`<html><head><script type="application/ld+json">{"@type":"PromotionCard","price":"19.99","priceCurrency":"USD"}</script></head><body>Shop now!</body></html>`
	if _, err := imapBox.Deliver("INBOX", []byte(promoRaw), fakemail.WithInternalDate(now.Add(-3*time.Hour))); err != nil {
		t.Fatal(err)
	}

	// 4. Older message outside 90-day Local-Copy Window with unfetched receipt PDF
	// in Content-Disposition filename (no Content-Type name param). Must score in Phase A!
	oldPDFDate := now.AddDate(0, 0, -180)
	oldPDFRaw := "From: Billing <billing@eu-vendor.de>\r\n" +
		"To: Alice <alice@example.test>\r\n" +
		"Subject: Monthly statement\r\n" +
		"Message-ID: <p-old-pdf@eu-vendor.de>\r\n" +
		"Date: " + oldPDFDate.Format(time.RFC1123Z) + "\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: multipart/mixed; boundary=\"bnd-pdf\"\r\n\r\n" +
		"--bnd-pdf\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nAttached.\r\n" +
		"--bnd-pdf\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"Rechnung_2026_10.pdf\"\r\n\r\n%PDF-1.4\r\n" +
		"--bnd-pdf--\r\n"
	if _, err := imapBox.Deliver("INBOX", []byte(oldPDFRaw), fakemail.WithInternalDate(oldPDFDate)); err != nil {
		t.Fatal(err)
	}

	// 5. Older message outside 90-day Local-Copy Window whose headers look generic
	// ("Account notice" from noreply@), but whose HTML body carries schema.org Invoice.
	// Starts in Notifications (unfetched), then EnsureMessageBody hydrates and upgrades to Purchases!
	oldHydrateDate := now.AddDate(0, 0, -181)
	oldHydrateRaw := "From: Cloud <noreply@cloud.example>\r\n" +
		"To: Alice <alice@example.test>\r\n" +
		"Subject: Account notice\r\n" +
		"Message-ID: <p-old-hydrate@cloud.example>\r\n" +
		"Auto-Submitted: auto-generated\r\n" +
		"Date: " + oldHydrateDate.Format(time.RFC1123Z) + "\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/html; charset=utf-8\r\n\r\n" +
		`<html><head><script type="application/ld+json">{"@type":"Invoice","totalPaymentDue":{"@type":"PriceSpecification","price":"19.00","priceCurrency":"USD"}}</script></head><body>Total: $19.00</body></html>`
	if _, err := imapBox.Deliver("INBOX", []byte(oldHydrateRaw), fakemail.WithInternalDate(oldHydrateDate)); err != nil {
		t.Fatal(err)
	}

	acct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Provider:     ProviderGeneric,
		Name:         "Alice IMAP",
		Email:        "alice@example.test",
		IMAPHost:     "imap.example.test",
		IMAPPort:     993,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test",
		IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount(IMAP): %v", err)
	}
	h.syncAccount(t, acct.ID)

	// Verify 5 built-in views in fixed canonical order: VIP -> Invites -> Notifications -> Newsletters -> Purchases.
	viewsResp, err := h.svc.ListViews(t.Context(), h.wsID, true)
	if err != nil {
		t.Fatalf("ListViews: %v", err)
	}
	gotOrder := make([]string, 0, len(viewsResp.Items))
	for _, v := range viewsResp.Items {
		gotOrder = append(gotOrder, v.ID)
	}
	wantOrder := []string{MailViewVIP, MailViewInvites, MailViewNotifications, MailViewNewsletters, MailViewPurchases}
	if !slices.Equal(gotOrder, wantOrder) {
		t.Fatalf("ListViews order = %v, want %v", gotOrder, wantOrder)
	}

	// Verify initial Purchases and Notifications memberships.
	wantPurchases := []string{"Monthly statement", "Package out for delivery", "Your order #1001"}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Equal(got, wantPurchases) {
		t.Fatalf("initial Purchases = %v, want %v", got, wantPurchases)
	}
	// noreply@shop.example ("Your order #1001") was auto-suppressed from Notifications;
	// unfetched "Account notice" starts in Notifications until hydrated.
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewNotifications); !slices.Equal(got, []string{"Account notice"}) {
		t.Fatalf("initial Notifications = %v, want [Account notice]", got)
	}

	// Verify manual_add on Notifications is preserved even when a message is auto-matched to Purchases.
	var orderMsgID, hydrateMsgID string
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = 'Your order #1001'`, h.wsID,
	).Scan(&orderMsgID); err != nil {
		t.Fatalf("lookup orderMsgID: %v", err)
	}
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID:     MailViewNotifications,
		Action:     MailViewOverrideAdd,
		MessageIDs: []string{orderMsgID},
	}); err != nil {
		t.Fatalf("manual_add Notifications on order: %v", err)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewNotifications); !slices.Equal(got, []string{"Account notice", "Your order #1001"}) {
		t.Fatalf("Notifications after manual_add = %v", got)
	}

	// Hydrate the unfetched older message via EnsureMessageBody -> upgrades to Purchases and removes auto Notifications!
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = 'Account notice'`, h.wsID,
	).Scan(&hydrateMsgID); err != nil {
		t.Fatalf("lookup hydrateMsgID: %v", err)
	}
	if _, err := h.svc.EnsureMessageBody(t.Context(), h.wsID, hydrateMsgID); err != nil {
		t.Fatalf("EnsureMessageBody: %v", err)
	}
	var score int64
	var kind string
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT purchase_base_score, purchase_kind FROM mail_messages WHERE id = ?`, hydrateMsgID,
	).Scan(&score, &kind); err != nil {
		t.Fatalf("query hydrated purchase columns: %v", err)
	}
	if score < PurchasesScoreThreshold || kind != PurchaseKindReceipt {
		t.Fatalf("hydrated score/kind = (%d, %q), want >=60 / receipt", score, kind)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Equal(got, []string{"Account notice", "Monthly statement", "Package out for delivery", "Your order #1001"}) {
		t.Fatalf("Purchases after hydration = %v", got)
	}
	// "Account notice" lost auto Notifications; "Your order #1001" kept manual_add on Notifications!
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewNotifications); !slices.Equal(got, []string{"Your order #1001"}) {
		t.Fatalf("Notifications after hydration = %v, want [Your order #1001]", got)
	}

	// Also verify POP3 ingest scores Purchases cleanly.
	popBox, err := h.fake.AddAccount("pop@example.test", "secret")
	if err != nil {
		t.Fatalf("AddAccount pop: %v", err)
	}
	popReceipt := "From: Receipts <receipts@popvendor.example>\r\n" +
		"To: Alice <pop@example.test>\r\n" +
		"Subject: Your receipt #44\r\n" +
		"Message-ID: <pop-receipt-44@popvendor.example>\r\n" +
		"Date: " + now.Format(time.RFC1123Z) + "\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\n" +
		"Total: $18.00\r\n"
	popBox.DeliverPOP3([]byte(popReceipt))
	popAcct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Provider:     ProviderPOP3,
		Name:         "Alice POP3",
		Email:        "pop@example.test",
		IMAPHost:     "pop.example.test",
		IMAPPort:     995,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "pop@example.test",
		IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount(POP3): %v", err)
	}
	h.syncAccount(t, popAcct.ID)
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Contains(got, "Your receipt #44") {
		t.Fatalf("POP3 receipt missing from Purchases: %v", got)
	}
}

func TestPurchasesExactSenderLearningUndoAndReset(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)

	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	h.mgr.Start(ctx)
	t.Cleanup(func() {
		cancel()
		_ = h.mgr.Shutdown(context.Background())
	})

	if _, err := h.fake.AddAccount("alice@example.test", "secret"); err != nil {
		t.Fatal(err)
	}
	acct, err := h.svc.CreateAccount(t.Context(), h.wsID, h.userID, CreateAccountParams{
		Provider:     ProviderPOP3,
		Name:         "Learning Account",
		Email:        "alice@example.test",
		IMAPHost:     "pop.example.test",
		IMAPPort:     995,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test",
		IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	var inboxID string
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND role = 'inbox'`,
		h.wsID, acct.ID,
	).Scan(&inboxID); err != nil {
		t.Fatalf("lookup inbox: %v", err)
	}

	seedMsg := func(uid int64, from, subject string, purchaseScore, shippingScore int64, kind string) string {
		t.Helper()
		msgID := id.MustNew(id.PrefixMessage)
		thrID := id.MustNew(id.PrefixThread)
		nowStr := db.FormatTime(now.Add(time.Duration(uid) * time.Minute))
		if _, err := h.store.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, view_override_key, subject, from_name, from_address,
				from_json, to_json, sent_at, received_at, sort_at, is_read, body_fetched,
				purchase_base_score, shipping_base_score, purchase_kind, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'Vendor', ?, '[]', '[]', ?, ?, ?, 0, 1, ?, ?, ?, ?, ?)`,
			msgID, h.wsID, acct.ID, inboxID, uid, thrID,
			"mid-"+msgID+"@example.test", "mid-"+msgID+"@example.test", subject, from,
			nowStr, nowStr, nowStr, purchaseScore, shippingScore, kind, nowStr, nowStr,
		); err != nil {
			t.Fatalf("seedMsg(%s): %v", subject, err)
		}
		return msgID
	}

	// 3 borderline messages (score 40) from exact sender orders@roaster.example,
	// 1 borderline message from sibling sender promo@roaster.example (same domain!),
	// and 2 borderline messages (score 40) from capped shared processor service@paypal.com.
	r1 := seedMsg(1, "orders@roaster.example", "Roaster 1", 40, 0, PurchaseKindNone)
	r2 := seedMsg(2, "orders@roaster.example", "Roaster 2", 40, 0, PurchaseKindNone)
	_ = seedMsg(3, "orders@roaster.example", "Roaster 3", 40, 0, PurchaseKindNone)
	_ = seedMsg(4, "promo@roaster.example", "Roaster Promo", 40, 0, PurchaseKindNone)
	p1 := seedMsg(5, "service@paypal.com", "PayPal Note 1", 40, 0, PurchaseKindNone)
	p2 := seedMsg(6, "service@paypal.com", "PayPal Note 2", 40, 0, PurchaseKindNone)

	// 1. Bulk manual_add on r1 + r2 counts as 1 step (0 -> +1 = +25).
	// Immediately re-scores r3 (40 + 25 = 65 >= 60) into Purchases as auto,
	// while promo@roaster.example stays out (exact-sender only!).
	bulkRes, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID:     MailViewPurchases,
		Action:     MailViewOverrideAdd,
		MessageIDs: []string{r1, r2},
	})
	if err != nil {
		t.Fatalf("bulk ApplyViewOverride: %v", err)
	}
	var bias int64
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT bias_level FROM mail_purchase_sender_feedback WHERE workspace_id = ? AND sender_address = 'orders@roaster.example'`,
		h.wsID,
	).Scan(&bias); err != nil || bias != 1 {
		t.Fatalf("bulk bias_level = (%d, %v), want 1 (1 step per bulk action)", bias, err)
	}
	if len(bulkRes.SenderFeedbackPrevious) != 1 || bulkRes.SenderFeedbackPrevious[0].PreviousBiasLevel != 0 {
		t.Fatalf("SenderFeedbackPrevious = %+v, want [{orders@roaster.example 0}]", bulkRes.SenderFeedbackPrevious)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Equal(got, []string{"Roaster 1", "Roaster 2", "Roaster 3"}) {
		t.Fatalf("Purchases after bulk add = %v, want [Roaster 1, Roaster 2, Roaster 3]", got)
	}

	// 2. Undo restores BOTH prior bias_level (deleted/0) AND memberships (including r3 auto!).
	undoItems := make([]UndoViewOverrideItem, 0, len(bulkRes.Previous))
	for _, p := range bulkRes.Previous {
		undoItems = append(undoItems, UndoViewOverrideItem{
			AccountID:        p.AccountID,
			MessageID:        p.MessageID,
			ViewOverrideKey:  p.ViewOverrideKey,
			PreviousOverride: p.PreviousOverride,
		})
	}
	if _, err := h.svc.UndoViewOverride(t.Context(), h.wsID, h.userID, UndoViewOverrideParams{
		ViewID:         MailViewPurchases,
		Items:          undoItems,
		SenderFeedback: bulkRes.SenderFeedbackPrevious,
	}); err != nil {
		t.Fatalf("UndoViewOverride: %v", err)
	}
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT bias_level FROM mail_purchase_sender_feedback WHERE workspace_id = ? AND sender_address = 'orders@roaster.example'`,
		h.wsID,
	).Scan(&bias); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("after Undo expected no feedback row, got (%d, %v)", bias, err)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); len(got) != 0 {
		t.Fatalf("Purchases after Undo = %v, want empty", got)
	}

	// 3. Two separate manual_adds reach +2 (+65); then opposite-direction manual_remove
	// immediately neutralizes bias_level to 0 and drops r3 back out!
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: MailViewPurchases, Action: MailViewOverrideAdd, MessageIDs: []string{r1},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: MailViewPurchases, Action: MailViewOverrideAdd, MessageIDs: []string{r2},
	}); err != nil {
		t.Fatal(err)
	}
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT bias_level FROM mail_purchase_sender_feedback WHERE workspace_id = ? AND sender_address = 'orders@roaster.example'`,
		h.wsID,
	).Scan(&bias); err != nil || bias != 2 {
		t.Fatalf("bias after 2 adds = (%d, %v), want 2", bias, err)
	}
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: MailViewPurchases, Action: MailViewOverrideRemove, MessageIDs: []string{r2},
	}); err != nil {
		t.Fatal(err)
	}
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT bias_level FROM mail_purchase_sender_feedback WHERE workspace_id = ? AND sender_address = 'orders@roaster.example'`,
		h.wsID,
	).Scan(&bias); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("opposite-direction move should neutralize to 0 (no row), got (%d, %v)", bias, err)
	}
	// r1 keeps manual_add, r2 has manual_remove, r3 dropped back out (auto score 40 < 60).
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Equal(got, []string{"Roaster 1"}) {
		t.Fatalf("Purchases after opposite-direction neutralize = %v, want [Roaster 1]", got)
	}

	// 4. Shared payment processor service@paypal.com caps at bias_level +1 (+15) so 40+15=55 < 60 never pulls p2!
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: MailViewPurchases, Action: MailViewOverrideAdd, MessageIDs: []string{p1},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: MailViewPurchases, Action: MailViewOverrideAdd, MessageIDs: []string{p1},
	}); err != nil {
		t.Fatal(err)
	}
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT bias_level FROM mail_purchase_sender_feedback WHERE workspace_id = ? AND sender_address = 'service@paypal.com'`,
		h.wsID,
	).Scan(&bias); err != nil || bias != 1 {
		t.Fatalf("shared processor bias_level = (%d, %v), want 1 (capped)", bias, err)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); slices.Contains(got, "PayPal Note 2") {
		t.Fatalf("capped +/-15 should not pull PayPal Note 2 (40+15=55<60), got %v", got)
	}

	// 5. Re-learn +1 on orders@roaster.example (so r3 enters as auto), then ResetPurchasesLearning:
	// clears feedback, removes auto r3, preserves manual_add r1 and p1 (and manual_remove r2).
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: MailViewPurchases, Action: MailViewOverrideAdd, MessageIDs: []string{r1},
	}); err != nil {
		t.Fatal(err)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Contains(got, "Roaster 3") {
		t.Fatalf("expected Roaster 3 auto-added before reset, got %v", got)
	}
	_ = p2
	resetRes, err := h.svc.ResetPurchasesLearning(t.Context(), h.wsID, h.userID)
	if err != nil {
		t.Fatalf("ResetPurchasesLearning: %v", err)
	}
	if resetRes.ClearedSenders != 2 || !resetRes.Queued {
		t.Fatalf("ResetPurchasesLearning = %+v, want ClearedSenders=2 Queued=true", resetRes)
	}
	h.mgr.Wake()
	job := waitForJobTerminal(t, h.jobUpdates, KindReconcilePurchases)
	if job.Status != jobs.StatusSucceeded {
		t.Fatalf("reconcile job status = %s, want succeeded", job.Status)
	}
	// Roaster 3 (auto) dropped; PayPal Note 1 and Roaster 1 (manual_add) preserved!
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Equal(got, []string{"PayPal Note 1", "Roaster 1"}) {
		t.Fatalf("Purchases after ResetPurchasesLearning = %v, want [PayPal Note 1, Roaster 1]", got)
	}
	var feedbackCount int
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM mail_purchase_sender_feedback WHERE workspace_id = ?`, h.wsID,
	).Scan(&feedbackCount); err != nil || feedbackCount != 0 {
		t.Fatalf("feedback count after reset = (%d, %v), want 0", feedbackCount, err)
	}

	// 6. Critic regression checks:
	// (a) manual_remove of a high-score automated noreply@ receipt from Purchases restores it
	//     to Notifications instead of vanishing from both views.
	// (b) SkipLearningSenders keeps multi-batch bulk overrides to 1 bias step per unique sender.
	// (c) Undo ignores sender_feedback entries for unrelated senders not in the undone messages.
	autoNotifReceiptID := seedMsg(10, "noreply@megastore.example", "Order #500 Confirmed", 100, 0, PurchaseKindReceipt)
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		msg, gerr := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: h.wsID, ID: autoNotifReceiptID})
		if gerr != nil {
			return gerr
		}
		_, serr := h.svc.classifyAndSyncMessageViewsWithRulesTx(ctx, q, h.wsID, msg, "inbox", nil, db.FormatTime(now))
		return serr
	}); err != nil {
		t.Fatal(err)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewNotifications); slices.Contains(got, "Order #500 Confirmed") {
		t.Fatalf("auto-matched Purchase should initially suppress Notifications, got %v", got)
	}
	ovRemAuto, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: MailViewPurchases, Action: MailViewOverrideRemove, MessageIDs: []string{autoNotifReceiptID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); slices.Contains(got, "Order #500 Confirmed") {
		t.Fatalf("manual_remove should remove Order #500 Confirmed from Purchases, got %v", got)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewNotifications); !slices.Contains(got, "Order #500 Confirmed") {
		t.Fatalf("manual_remove of automated noreply@ message from Purchases should restore Notifications, got %v", got)
	}

	// SkipLearningSenders prevents a second batch of the same bulk action from stepping bias again.
	autoNotifReceipt2ID := seedMsg(11, "noreply@megastore.example", "Order #501 Confirmed", 100, 0, PurchaseKindReceipt)
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID:              MailViewPurchases,
		Action:              MailViewOverrideRemove,
		MessageIDs:          []string{autoNotifReceipt2ID},
		SkipLearningSenders: []string{"noreply@megastore.example"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT bias_level FROM mail_purchase_sender_feedback WHERE workspace_id = ? AND sender_address = 'noreply@megastore.example'`,
		h.wsID,
	).Scan(&bias); err != nil || bias != -1 {
		t.Fatalf("bias_level after skipped second batch = (%d, %v), want -1 (not -2)", bias, err)
	}

	// Undo with an unrelated sender in SenderFeedback must NOT mutate the unrelated sender's bias.
	if _, err := h.svc.UndoViewOverride(t.Context(), h.wsID, h.userID, UndoViewOverrideParams{
		ViewID: MailViewPurchases,
		Items: []UndoViewOverrideItem{{
			AccountID:        ovRemAuto.Previous[0].AccountID,
			MessageID:        ovRemAuto.Previous[0].MessageID,
			ViewOverrideKey:  ovRemAuto.Previous[0].ViewOverrideKey,
			PreviousOverride: ovRemAuto.Previous[0].PreviousOverride,
		}},
		SenderFeedback: []MailPurchaseSenderFeedbackPreviousState{
			{SenderAddress: "noreply@megastore.example", PreviousBiasLevel: 0},
			{SenderAddress: "unrelated@victim.example", PreviousBiasLevel: 2},
		},
	}); err != nil {
		t.Fatal(err)
	}
	var unrelatedCount int
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM mail_purchase_sender_feedback WHERE workspace_id = ? AND sender_address = 'unrelated@victim.example'`,
		h.wsID,
	).Scan(&unrelatedCount); err != nil || unrelatedCount != 0 {
		t.Fatalf("Undo should ignore unrelated sender_feedback entries, got count=%d err=%v", unrelatedCount, err)
	}
}

func TestPurchasesShippingToggleRapidConvergenceAndReconcile(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	// Fail immediately if reconcile ever attempts a network/IMAP dial.
	noDialNet := outbound.Network{
		Dial: func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("unexpected network dial during local Purchases reconciliation")
		},
	}
	h := newViewsTestHarness(t, now, &noDialNet)

	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	h.mgr.Start(ctx)
	t.Cleanup(func() {
		cancel()
		_ = h.mgr.Shutdown(context.Background())
	})

	// Seed a POP3 account directly in SQLite (zero network needed) + INBOX folder + messages.
	acctID := id.MustNew(id.PrefixMailAccount)
	inboxID := id.MustNew(id.PrefixMailFolder)
	nowStr := db.FormatTime(now)
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_accounts (
			id, workspace_id, provider, protocol, name, email,
			imap_host, imap_port, imap_security, imap_username,
			created_at, updated_at
		) VALUES (?, ?, 'pop3', 'pop3', 'Local', 'alice@example.test',
			'pop.example.test', 995, 'tls', 'alice@example.test', ?, ?)`,
		acctID, h.wsID, nowStr, nowStr,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, created_at, updated_at)
		VALUES (?, ?, ?, 'INBOX', 'Inbox', '/', 'inbox', 1, ?, ?)`,
		inboxID, h.wsID, acctID, nowStr, nowStr,
	); err != nil {
		t.Fatal(err)
	}

	seed := func(uid int64, from, subject string, pScore, sScore int64, kind string) string {
		msgID := id.MustNew(id.PrefixMessage)
		thrID := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(now.Add(time.Duration(uid) * time.Minute))
		if _, err := h.store.Writer().ExecContext(t.Context(), `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, view_override_key, subject, from_name, from_address,
				from_json, to_json, sent_at, received_at, sort_at, is_read, body_fetched,
				purchase_base_score, shipping_base_score, purchase_kind, created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'Carrier', ?, '[]', '[]', ?, ?, ?, 0, 1, ?, ?, ?, ?, ?)`,
			msgID, h.wsID, acctID, inboxID, uid, thrID,
			"rc-"+msgID+"@example.test", "rc-"+msgID+"@example.test", subject, from,
			ts, ts, ts, pScore, sScore, kind, ts, ts,
		); err != nil {
			t.Fatal(err)
		}
		return msgID
	}

	_ = seed(1, "billing@shop.example", "Order Receipt", 80, 0, PurchaseKindReceipt)
	_ = seed(2, "shipping@ups.com", "Auto Shipping", 0, 75, PurchaseKindShipping)
	manualShipID := seed(3, "shipping@fedex.com", "Manual Shipping", 0, 75, PurchaseKindShipping)

	// Initial manual_add on Manual Shipping (must survive shipping toggle!).
	if _, err := h.svc.ApplyViewOverride(t.Context(), h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID: MailViewPurchases, Action: MailViewOverrideAdd, MessageIDs: []string{manualShipID},
	}); err != nil {
		t.Fatal(err)
	}

	// Force small batch size (1) and deterministically flip preference mid-run
	// (false -> true) using channels (zero time.Sleep!) to prove rapid-toggle convergence!
	enteredBatch1 := make(chan struct{})
	releaseBatch1 := make(chan struct{})
	h.svc.mu.Lock()
	h.svc.reconcilePurchasesBatch = 1
	h.svc.beforeReconcilePurchasesBatch = func(_ context.Context, _ string, batchIdx int) error {
		if batchIdx == 1 {
			close(enteredBatch1)
			<-releaseBatch1
		}
		return nil
	}
	h.svc.mu.Unlock()

	// Start reconcile with includeShipping = false.
	setWorkspacePurchasesIncludeShipping(t, h.store, h.wsID, false, 1)
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.EnqueueReconcilePurchasesTx(ctx, q, h.wsID)
	}); err != nil {
		t.Fatal(err)
	}
	h.mgr.Wake()

	// Wait until the running job is mid-pass, then rapidly flip preference back to true
	// and call deduped EnqueueReconcilePurchasesTx!
	<-enteredBatch1
	setWorkspacePurchasesIncludeShipping(t, h.store, h.wsID, true, 2)
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.EnqueueReconcilePurchasesTx(ctx, q, h.wsID)
	}); err != nil {
		t.Fatal(err)
	}
	close(releaseBatch1)

	job := waitForJobTerminal(t, h.jobUpdates, KindReconcilePurchases)
	if job.Status != jobs.StatusSucceeded {
		t.Fatalf("rapid-toggle reconcile status = %s, want succeeded", job.Status)
	}
	// Converged to includeShipping = true: all 3 in Purchases, none in Notifications!
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Equal(got, []string{"Auto Shipping", "Manual Shipping", "Order Receipt"}) {
		t.Fatalf("Purchases after rapid false->true convergence = %v", got)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewNotifications); len(got) != 0 {
		t.Fatalf("Notifications after rapid false->true convergence = %v, want empty", got)
	}

	// Now clear hook and flip cleanly to includeShipping = false.
	h.svc.mu.Lock()
	h.svc.beforeReconcilePurchasesBatch = nil
	h.svc.reconcilePurchasesBatch = 200
	h.svc.mu.Unlock()

	setWorkspacePurchasesIncludeShipping(t, h.store, h.wsID, false, 3)
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.EnqueueReconcilePurchasesTx(ctx, q, h.wsID)
	}); err != nil {
		t.Fatal(err)
	}
	h.mgr.Wake()
	job2 := waitForJobTerminal(t, h.jobUpdates, KindReconcilePurchases)
	if job2.Status != jobs.StatusSucceeded {
		t.Fatalf("off-toggle reconcile status = %s, want succeeded", job2.Status)
	}
	// Auto Shipping moved to Notifications; Order Receipt and Manual Shipping stayed in Purchases!
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Equal(got, []string{"Manual Shipping", "Order Receipt"}) {
		t.Fatalf("Purchases with includeShipping=false = %v, want [Manual Shipping, Order Receipt]", got)
	}
	if got := listViewSubjects(t, h.svc, h.wsID, MailViewNotifications); !slices.Equal(got, []string{"Auto Shipping"}) {
		t.Fatalf("Notifications with includeShipping=false = %v, want [Auto Shipping]", got)
	}
	// Removing the account cleanly deletes messages and a follow-up reconcile exits quietly with zero errors.
	if _, err := h.store.Writer().ExecContext(t.Context(), `DELETE FROM mail_accounts WHERE id = ?`, acctID); err != nil {
		t.Fatal(err)
	}
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.EnqueueReconcilePurchasesTx(ctx, q, h.wsID)
	}); err != nil {
		t.Fatal(err)
	}
	h.mgr.Wake()
	job3 := waitForJobTerminal(t, h.jobUpdates, KindReconcilePurchases)
	if job3.Status != jobs.StatusSucceeded {
		t.Fatalf("post-account-removal reconcile status = %s, want succeeded", job3.Status)
	}
}

func TestPurchasesBackfillZeroIMAPFetches(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

	noDialNet := outbound.Network{
		Dial: func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("unexpected IMAP dial during maintenance.mail_views_backfill")
		},
	}
	h := newViewsTestHarness(t, now, &noDialNet)

	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	h.mgr.Start(ctx)
	t.Cleanup(func() {
		cancel()
		_ = h.mgr.Shutdown(context.Background())
	})

	acctID := id.MustNew(id.PrefixMailAccount)
	inboxID := id.MustNew(id.PrefixMailFolder)
	nowStr := db.FormatTime(now)
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_accounts (
			id, workspace_id, provider, protocol, name, email,
			imap_host, imap_port, imap_security, imap_username,
			created_at, updated_at
		) VALUES (?, ?, 'generic', 'imap', 'Legacy', 'legacy@example.test',
			'imap.example.test', 993, 'tls', 'legacy@example.test', ?, ?)`,
		acctID, h.wsID, nowStr, nowStr,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, created_at, updated_at)
		VALUES (?, ?, ?, 'INBOX', 'Inbox', '/', 'inbox', 1, ?, ?)`,
		inboxID, h.wsID, acctID, nowStr, nowStr,
	); err != nil {
		t.Fatal(err)
	}

	// 1) Cached blob on disk with raw-HTML schema.org Order (pre-#959 purchase_base_score=0).
	bs, err := h.svc.BlobStore()
	if err != nil {
		t.Fatal(err)
	}
	rawHTMLMsg := []byte("From: Store <hello@store.example>\r\nTo: legacy@example.test\r\nSubject: Thank you\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" +
		`<html><head><script type="application/ld+json">{"@type":"Order","price":"99.00","priceCurrency":"USD"}</script></head><body>See you soon!</body></html>`)
	blobMeta, err := bs.Put(h.wsID, rawHTMLMsg)
	if err != nil {
		t.Fatal(err)
	}
	cachedMsgID := id.MustNew(id.PrefixMessage)
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, view_override_key, subject, from_name, from_address,
			from_json, to_json, sent_at, received_at, sort_at, is_read, body_fetched, has_html,
			raw_blob_sha256, body_structure_json, attachments_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 1, ?, '<bf-html@store.example>', 'bf-html@store.example', 'Thank you', 'Store', 'hello@store.example',
			'[]', '[]', ?, ?, ?, 0, 1, 1, ?, '{}', '[]', ?, ?)`,
		cachedMsgID, h.wsID, acctID, inboxID, id.MustNew(id.PrefixThread), nowStr, nowStr, nowStr, blobMeta.SHA256, nowStr, nowStr,
	); err != nil {
		t.Fatal(err)
	}

	// 2) Unfetched headers-only row with BODYSTRUCTURE Content-Disposition filename="Invoice_77.pdf".
	bsPDF := encodeBodyStructure(&imap.BodyStructureMultiPart{
		Subtype: "mixed",
		Children: []imap.BodyStructure{
			&imap.BodyStructureSinglePart{Type: "text", Subtype: "plain"},
			&imap.BodyStructureSinglePart{
				Type:    "application",
				Subtype: "pdf",
				Extended: &imap.BodyStructureSinglePartExt{
					Disposition: &imap.BodyStructureDisposition{
						Value:  "attachment",
						Params: map[string]string{"filename": "Invoice_77.pdf"},
					},
				},
			},
		},
	})
	pdfMsgID := id.MustNew(id.PrefixMessage)
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, view_override_key, subject, from_name, from_address,
			from_json, to_json, sent_at, received_at, sort_at, is_read, body_fetched,
			body_structure_json, attachments_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 2, ?, '<bf-pdf@vendor.example>', 'bf-pdf@vendor.example', 'Billing update', 'Vendor', 'billing@vendor.example',
			'[]', '[]', ?, ?, ?, 0, 0, ?, '[]', ?, ?)`,
		pdfMsgID, h.wsID, acctID, inboxID, id.MustNew(id.PrefixThread), nowStr, nowStr, nowStr, bsPDF, nowStr, nowStr,
	); err != nil {
		t.Fatal(err)
	}

	// 3) Archived-text row (archived_text=1, no raw HTML blob on disk) already scored 65
	//    via search_all_mail schema.org extraction must NOT be downgraded by backfill!
	archivedMsgID := id.MustNew(id.PrefixMessage)
	if _, err := h.store.Writer().ExecContext(t.Context(), `
		INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, view_override_key, subject, from_name, from_address,
			from_json, to_json, sent_at, received_at, sort_at, is_read, body_fetched, has_html,
			archived_text, purchase_base_score, shipping_base_score, purchase_kind,
			body_structure_json, attachments_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 3, ?, '<bf-arch@shop.example>', 'bf-arch@shop.example', 'Thanks!', 'Shop', 'hi@shop.example',
			'[]', '[]', ?, ?, ?, 0, 1, 1, 1, 65, 0, 'receipt', '{}', '[]', ?, ?)`,
		archivedMsgID, h.wsID, acctID, inboxID, id.MustNew(id.PrefixThread), nowStr, nowStr, nowStr, nowStr, nowStr,
	); err != nil {
		t.Fatal(err)
	}

	if err := h.svc.enqueuePendingViewsBackfills(t.Context()); err != nil {
		t.Fatalf("enqueuePendingViewsBackfills: %v", err)
	}
	h.mgr.Wake()
	job := waitForJobTerminal(t, h.jobUpdates, KindViewsBackfill)
	if job.Status != jobs.StatusSucceeded {
		t.Fatalf("backfill job status = %s, want succeeded", job.Status)
	}

	if got := listViewSubjects(t, h.svc, h.wsID, MailViewPurchases); !slices.Equal(got, []string{"Billing update", "Thank you", "Thanks!"}) {
		t.Fatalf("Purchases after zero-IMAP backfill = %v, want [Billing update, Thank you, Thanks!]", got)
	}
	var archivedScore int64
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT purchase_base_score FROM mail_messages WHERE id = ?`, archivedMsgID,
	).Scan(&archivedScore); err != nil || archivedScore != 65 {
		t.Fatalf("archived_text purchase_base_score after backfill = (%d, %v), want 65 preserved", archivedScore, err)
	}
}
