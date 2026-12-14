package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation cases for the draft and Outbox endpoints taking an ID.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailDraftsPath}: {
			// The account and target calendar a new draft uses: Bob and Admin
			// cannot start a draft on Alice's account or Calendar.
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target, accountID := newMailDraftIsolationTarget(t, f)
				aliceCal := createCalendarHTTP(t, f)
				return isolationTarget{
					id: accountID,
					payload: map[string]any{
						"account_id": accountID,
						"subject":    "Bob's draft",
						"calendar_invite": map[string]any{
							"calendar_id": aliceCal.ID,
							"start":       "2026-12-20T10:00:00",
							"end":         "2026-12-20T11:00:00",
							"timezone":    "UTC",
						},
					},
					assertUnchanged: target.assertUnchanged,
				}
			},
			allowed: http.StatusCreated,
		},
		{http.MethodGet, mailDraftsPath + "/{id}"}: {
			target:  mailDraftIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPut, mailDraftsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target, accountID := newMailDraftIsolationTarget(t, f)
				aliceCal := createCalendarHTTP(t, f)
				target.payload = map[string]any{
					"account_id": accountID,
					"subject":    "Overwritten",
					"body_html":  "<p>Overwritten</p>",
					"calendar_invite": map[string]any{
						"calendar_id": aliceCal.ID,
						"start":       "2026-12-20T10:00:00",
						"end":         "2026-12-20T11:00:00",
						"timezone":    "UTC",
					},
				}
				return target
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailDraftsPath + "/{id}"}: {
			target:  mailDraftIsolationTarget,
			allowed: http.StatusNoContent,
		},
		{http.MethodPost, mailDraftsPath + "/{id}/send"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailDraftIsolationTarget(t, f)
				target.headers = map[string]string{"Idempotency-Key": "6f1d2c1e-8a0b-4c55-9d0e-2f6b1b7a3c11"}
				return target
			},
			allowed: http.StatusAccepted,
		},
		{http.MethodGet, mailOutboxPath + "/{id}"}: {
			target:  mailOutboxIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailOutboxPath + "/{id}/approve"}: {
			target:  mailPendingApprovalOutboxIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailOutboxPath + "/{id}/send-now"}: {
			target:  mailOutboxIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailOutboxPath + "/{id}/undo"}: {
			target:  mailOutboxIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailOutboxPath + "/{id}"}: {
			target:  mailOutboxIsolationTarget,
			allowed: http.StatusNoContent,
		},
	})
}

func mailDraftIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	target, _ := newMailDraftIsolationTarget(t, f)
	return target
}

// newMailDraftIsolationTarget saves one of Alice's drafts, addressed so it can
// be sent, and returns it with the Mail Account it sends from.
func newMailDraftIsolationTarget(t *testing.T, f isolationFixture) (isolationTarget, string) {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})
	d := createMailDraftHTTP(t, f, map[string]any{
		"account_id": acct.ID,
		"to":         []map[string]string{{"address": "carol@example.test"}},
		"subject":    "Alice's draft",
		"body_html":  "<p>Private</p>",
	})
	return isolationTarget{
		id:      d.ID,
		headers: map[string]string{"If-Match": d.ETag},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailDraftsPath+"/"+d.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			got := decodeIsolation[mail.MailDraftResource](t, body)
			if got.ETag != d.ETag || got.Subject != "Alice's draft" {
				t.Fatalf("cross-Workspace call changed Alice's draft: %+v", got)
			}
			resp, body = doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			outbox := decodeIsolation[struct {
				Items []mail.MailOutboxResource `json:"items"`
			}](t, body)
			for _, o := range outbox.Items {
				if o.DraftID == d.ID {
					t.Fatalf("cross-Workspace call sent Alice's draft: %+v", o)
				}
			}
		},
	}, acct.ID
}

func mailOutboxIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	draft := mailDraftIsolationTarget(t, f)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draft.id+"/send", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	o := decodeIsolation[mail.MailOutboxResource](t, body)
	return isolationTarget{
		id: o.ID,
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath+"/"+o.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			// The default Undo delay holds the entry, and the test clock
			// never runs it out, so any change came from the call.
			if got := decodeIsolation[mail.MailOutboxResource](t, body); got.DraftID != draft.id ||
				got.Status != o.Status || got.DeliverAt != o.DeliverAt || got.ETag != o.ETag {
				t.Fatalf("Alice's Outbox entry changed: %+v, was %+v", got, o)
			}
		},
	}
}

func mailPendingApprovalOutboxIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice MCP Mail",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-secret-password",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
	})
	o, created, err := f.ti.Instance.Mail().StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: f.alice.WorkspaceID,
		UserID:      f.alice.ID,
		AccountID:   acct.ID,
		To:          []mail.MailAddress{{Address: "carol@example.test"}},
		Subject:     "Alice's staged email",
		BodyText:    "Pending approval body",
		SourceKind:  mail.MCPSourceKindConnection,
		SourceID:    "mcc_isolation_test",
		SourceLabel: "Test Assistant",
	})
	if err != nil || !created {
		t.Fatalf("StageMCPOutbox = (%+v, %v, %v)", o, created, err)
	}
	return isolationTarget{
		id:      o.ID,
		headers: map[string]string{"If-Match": o.ETag},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath+"/"+o.ID, nil, f.aliceCookie, nil)
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if got := decodeIsolation[mail.MailOutboxResource](t, body); got.Status != mail.OutboxPendingApproval || got.ETag != o.ETag {
				t.Fatalf("Alice's pending_approval Outbox entry changed: %+v, was %+v", got, o)
			}
		},
	}
}

func createMailDraftHTTP(t *testing.T, f isolationFixture, payload map[string]any) mail.MailDraftResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, payload, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[mail.MailDraftResource](t, body)
}
