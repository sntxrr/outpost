package app_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailActionsPath = "/api/v1/mail/messages/actions"

// actOnMailHTTP posts a triage action and returns the IDs it changed.
func actOnMailHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, body map[string]any) []string {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, body, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.MailMessageActionResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out.MessageIDs
}

// serverSubjects lists the subjects the fake server holds in a mailbox.
func serverSubjects(t *testing.T, acct *fakemail.Account, mailbox string) []string {
	t.Helper()
	msgs, err := acct.Messages(mailbox)
	if err != nil {
		t.Fatalf("server messages in %s: %v", mailbox, err)
	}
	out := make([]string, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, m.Subject)
	}
	slices.Sort(out)
	return out
}

// serverMessage finds one message on the fake server by subject.
func serverMessage(t *testing.T, acct *fakemail.Account, mailbox, subject string) (fakemail.StoredMessage, bool) {
	t.Helper()
	msgs, err := acct.Messages(mailbox)
	if err != nil {
		t.Fatalf("server messages in %s: %v", mailbox, err)
	}
	for _, m := range msgs {
		if m.Subject == subject {
			return m, true
		}
	}
	return fakemail.StoredMessage{}, false
}

// triageAccount is a synced Mail Account on a fake server, ready for actions.
type triageAccount struct {
	f       isolationFixture
	stream  *mailSSEStream
	fake    *fakemail.Server
	server  *fakemail.Account
	acct    mail.MailAccountResource
	folders map[string]mail.MailFolderResource
}

func newTriageAccount(t *testing.T, opts fakemail.Options, seed func(*fakemail.Account), extra ...testutil.Option) triageAccount {
	t.Helper()
	return newTriageAccountWith(t, newSingleUserFixture, opts, seed, extra...)
}

func newTriageIsolationAccount(t *testing.T, opts fakemail.Options, seed func(*fakemail.Account), extra ...testutil.Option) triageAccount {
	t.Helper()
	return newTriageAccountWith(t, newIsolationFixture, opts, seed, extra...)
}

func newTriageAccountWith(t *testing.T, newFixture func(*testing.T, ...testutil.Option) isolationFixture, opts fakemail.Options, seed func(*fakemail.Account), extra ...testutil.Option) triageAccount {
	t.Helper()
	fake, server := seedFolderAccount(t, opts)
	if seed != nil {
		seed(server)
	}
	f := newFixture(t, append([]testutil.Option{testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test"))}, extra...)...)
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Triage",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "folders-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	return triageAccount{
		f: f, stream: stream, fake: fake, server: server, acct: acct,
		folders: listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID),
	}
}

func (a triageAccount) local(t *testing.T, folder string) map[string]mail.MailMessageSummary {
	t.Helper()
	return subjectsInFolder(t, a.f, a.f.aliceCookie, a.folders[folder].ID)
}

func (a triageAccount) act(t *testing.T, body map[string]any) []string {
	t.Helper()
	return actOnMailHTTP(t, a.f, a.f.aliceCookie, body)
}

// TestMailTriageActionsHTTP runs each action through the API and checks it
// takes effect in Outpost at once and on the server once its job runs.
func TestMailTriageActionsHTTP(t *testing.T) {
	t.Parallel()

	t.Run("archive", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Archive me")
			deliverSubject(t, s, "INBOX", "Keep me")
		})
		msg := a.local(t, "INBOX")["Archive me"]
		got := a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}, "folder_id": a.folders["INBOX"].ID})
		if !slices.Equal(got, []string{msg.ID}) {
			t.Fatalf("changed = %v, want [%s]", got, msg.ID)
		}
		// Outpost shows the move before the server has it.
		if _, ok := a.local(t, "INBOX")["Archive me"]; ok {
			t.Fatal("archived message still in the local Inbox")
		}
		if moved, ok := a.local(t, "Archive")["Archive me"]; !ok || moved.ID != msg.ID {
			t.Fatalf("local Archive = %v, want %s under the same ID", a.local(t, "Archive"), msg.ID)
		}

		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Keep me"}) {
			t.Fatalf("server INBOX = %v, want [Keep me]", got)
		}
		if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Archive me"}) {
			t.Fatalf("server Archive = %v, want [Archive me]", got)
		}
		// A sync afterwards keeps one copy under the same ID.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
		archived := a.local(t, "Archive")
		if len(archived) != 1 || archived["Archive me"].ID != msg.ID {
			t.Fatalf("local Archive after sync = %v, want one copy with ID %s", archived, msg.ID)
		}
		if folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID); folders["Archive"].TotalCount != 1 || folders["INBOX"].TotalCount != 1 {
			t.Fatalf("counts Archive=%d INBOX=%d, want 1 and 1", folders["Archive"].TotalCount, folders["INBOX"].TotalCount)
		}
	})

	t.Run("spam, not spam, trash and delete for good", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Odd offer")
		})
		msg := a.local(t, "INBOX")["Odd offer"]

		// Deleting for good is only for Trash and Spam.
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailActionsPath, map[string]any{
			"action": "delete", "message_ids": []string{msg.ID},
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_action_not_allowed")

		steps := []struct {
			action, from, to string
		}{
			{"spam", "INBOX", "Junk"},
			{"not_spam", "Junk", "INBOX"},
			{"trash", "INBOX", "Trash"},
		}
		for _, step := range steps {
			a.act(t, map[string]any{"action": step.action, "message_ids": []string{msg.ID}})
			if got, ok := a.local(t, step.to)["Odd offer"]; !ok || got.ID != msg.ID {
				t.Fatalf("%s: local %s = %v, want the message under ID %s", step.action, step.to, a.local(t, step.to), msg.ID)
			}
			a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
			if got := serverSubjects(t, a.server, step.from); len(got) != 0 {
				t.Fatalf("%s: server %s = %v, want empty", step.action, step.from, got)
			}
			if got := serverSubjects(t, a.server, step.to); !slices.Equal(got, []string{"Odd offer"}) {
				t.Fatalf("%s: server %s = %v, want [Odd offer]", step.action, step.to, got)
			}
		}

		a.act(t, map[string]any{"action": "delete", "message_ids": []string{msg.ID}, "folder_id": a.folders["Trash"].ID})
		if got := a.local(t, "Trash"); len(got) != 0 {
			t.Fatalf("local Trash after delete = %v, want empty", got)
		}
		a.stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
		if got := serverSubjects(t, a.server, "Trash"); len(got) != 0 {
			t.Fatalf("server Trash after delete = %v, want empty", got)
		}
	})

	t.Run("mark and flag", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Mark me")
		})
		msg := a.local(t, "INBOX")["Mark me"]
		steps := []struct {
			action          string
			read, flagged   bool
			wantServerFlags []imap.Flag
		}{
			{"mark_read", true, false, []imap.Flag{imap.FlagSeen}},
			{"flag", true, true, []imap.Flag{imap.FlagFlagged, imap.FlagSeen}},
			{"mark_unread", false, true, []imap.Flag{imap.FlagFlagged}},
			{"unflag", false, false, nil},
		}
		for _, step := range steps {
			a.act(t, map[string]any{"action": step.action, "message_ids": []string{msg.ID}})
			got := a.local(t, "INBOX")["Mark me"]
			if got.IsRead != step.read || got.IsFlagged != step.flagged {
				t.Fatalf("%s: local read=%v flagged=%v, want %v %v", step.action, got.IsRead, got.IsFlagged, step.read, step.flagged)
			}
			a.stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")
			stored, _ := serverMessage(t, a.server, "INBOX", "Mark me")
			if flags := sortedFlags(stored.Flags); !slices.Equal(flags, step.wantServerFlags) {
				t.Fatalf("%s: server flags = %v, want %v", step.action, flags, step.wantServerFlags)
			}
		}
	})

	t.Run("a conversation moves only the copies in the folder shown", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Ridge trip")
			deliverReply(t, s, "INBOX", "Re: Ridge trip", "Ridge trip")
			deliverReply(t, s, "Sent", "Re: Re: Ridge trip", "Ridge trip")
			deliverSubject(t, s, "INBOX", "Unrelated")
		})
		thread := a.local(t, "INBOX")["Ridge trip"].ThreadID
		got := a.act(t, map[string]any{"action": "archive", "conversation_ids": []string{thread}, "folder_id": a.folders["INBOX"].ID})
		if len(got) != 2 {
			t.Fatalf("changed %d messages, want the 2 in the Inbox", len(got))
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Unrelated"}) {
			t.Fatalf("server INBOX = %v, want [Unrelated]", got)
		}
		if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Re: Ridge trip", "Ridge trip"}) {
			t.Fatalf("server Archive = %v, want both Inbox messages", got)
		}
		if got := serverSubjects(t, a.server, "Sent"); !slices.Equal(got, []string{"Re: Re: Ridge trip"}) {
			t.Fatalf("server Sent = %v, want the sent reply left alone", got)
		}
	})

	t.Run("move to a chosen folder and reject cross-account move", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Project brief")
		})
		// Second Mail Account on the same fake server.
		otherServer, err := a.fake.AddAccount("other@example.test", "other-pw")
		if err != nil {
			t.Fatal(err)
		}
		if err := otherServer.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
			t.Fatal(err)
		}
		otherAcct := createMailAccountHTTP(t, a.f, a.f.aliceCookie, map[string]any{
			"name":          "Work",
			"email":         "other@example.test",
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": "other@example.test",
			"imap_password": "other-pw",
		})
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, otherAcct.ID, "succeeded")
		otherFolders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, otherAcct.ID)

		msg := a.local(t, "INBOX")["Project brief"]
		// Moving into another Mail Account's folder is refused.
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailActionsPath, map[string]any{
			"action":                "move",
			"message_ids":           []string{msg.ID},
			"destination_folder_id": otherFolders["Archive"].ID,
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_action_not_allowed")

		// Moving into a folder in the same Mail Account works locally and on the server.
		a.act(t, map[string]any{
			"action":                "move",
			"message_ids":           []string{msg.ID},
			"destination_folder_id": a.folders["Projects"].ID,
		})
		if _, ok := a.local(t, "Projects")["Project brief"]; !ok {
			t.Fatalf("local Projects = %v, want Project brief", a.local(t, "Projects"))
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if got := serverSubjects(t, a.server, "Projects"); !slices.Equal(got, []string{"Project brief"}) {
			t.Fatalf("server Projects = %v, want [Project brief]", got)
		}
	})

	t.Run("bulk archive across accounts in All Inboxes", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Personal note")
		})
		workServer, err := a.fake.AddAccount("work@example.test", "work-pw")
		if err != nil {
			t.Fatal(err)
		}
		if err := workServer.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
			t.Fatal(err)
		}
		deliverSubject(t, workServer, "INBOX", "Work memo")
		workAcct := createMailAccountHTTP(t, a.f, a.f.aliceCookie, map[string]any{
			"name":          "Work",
			"email":         "work@example.test",
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": "work@example.test",
			"imap_password": "work-pw",
		})
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, workAcct.ID, "succeeded")
		workFolders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, workAcct.ID)

		m1 := a.local(t, "INBOX")["Personal note"]
		m2 := subjectsInFolder(t, a.f, a.f.aliceCookie, workFolders["INBOX"].ID)["Work memo"]
		got := a.act(t, map[string]any{
			"action":           "archive",
			"conversation_ids": []string{m1.ThreadID, m2.ThreadID},
			"view":             "all_inboxes",
		})
		if len(got) != 2 {
			t.Fatalf("changed %d messages, want 2", len(got))
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		if s := serverSubjects(t, a.server, "Archive"); !slices.Equal(s, []string{"Personal note"}) {
			t.Fatalf("personal server Archive = %v, want [Personal note]", s)
		}
		if s := serverSubjects(t, workServer, "Archive"); !slices.Equal(s, []string{"Work memo"}) {
			t.Fatalf("work server Archive = %v, want [Work memo]", s)
		}
	})
}

// TestMailTriageMoveFallbackHTTP moves mail on servers without MOVE, and
// without UIDPLUS too, and checks no mail is lost or removed by mistake.
func TestMailTriageMoveFallbackHTTP(t *testing.T) {
	t.Parallel()
	for name, opts := range map[string]fakemail.Options{
		"without MOVE":            {DisableMove: true},
		"without MOVE or UIDPLUS": {DisableMove: true, DisableUIDPlus: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			a := newTriageAccount(t, opts, func(s *fakemail.Account) {
				deliverSubject(t, s, "INBOX", "Archive me")
				deliverSubject(t, s, "INBOX", "Keep me")
				// Another client marked this one \Deleted and has not expunged it.
				deliverSubject(t, s, "INBOX", "Pending delete", imap.FlagDeleted)
			})
			msg := a.local(t, "INBOX")["Archive me"]
			a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
			a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

			if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Keep me", "Pending delete"}) {
				t.Fatalf("server INBOX = %v, want [Keep me Pending delete]", got)
			}
			pending, _ := serverMessage(t, a.server, "INBOX", "Pending delete")
			if !slices.Contains(pending.Flags, imap.FlagDeleted) {
				t.Fatalf("other client's message lost its \\Deleted mark: %v", pending.Flags)
			}
			if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Archive me"}) {
				t.Fatalf("server Archive = %v, want [Archive me]", got)
			}
			triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
			if got := a.local(t, "Archive"); len(got) != 1 || got["Archive me"].ID != msg.ID {
				t.Fatalf("local Archive after sync = %v, want one copy with ID %s", got, msg.ID)
			}
			if _, ok := a.local(t, "INBOX")["Archive me"]; ok {
				t.Fatal("archived message came back to the local Inbox")
			}
		})
	}
}

// TestMailTriageMoveRetryKeepsOriginal retries a move on a server without
// MOVE after the destination gained a different message with the same
// Message-ID. The retry must copy the original, not take that message for
// its own earlier copy and expunge the only one.
func TestMailTriageMoveRetryKeepsOriginal(t *testing.T) {
	t.Parallel()
	// No IDLE: with it the server reports the deleted folder at once, and a
	// sync could drop the folder locally before the move is tried.
	a := newTriageAccount(t, fakemail.Options{DisableMove: true, DisableIdle: true}, func(s *fakemail.Account) {
		deliverSubject(t, s, "INBOX", "Keep safe")
	}, testutil.WithJobBaseBackoff(time.Hour))
	msg := a.local(t, "INBOX")["Keep safe"]
	waitForNoPendingJobs(t, a.f, mail.KindSyncAccount)

	// The destination is gone on the server, so the first attempt fails.
	if err := a.server.DeleteMailbox("Archive"); err != nil {
		t.Fatal(err)
	}
	a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
	jobID := a.stream.waitJobRetry(t, mail.KindMoveMessages).JobID

	// It comes back holding other mail that shares the Message-ID.
	if err := a.server.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
		t.Fatal(err)
	}
	if _, err := a.server.DeliverMessage("Archive", fakemail.SeedMessage{
		From:    "Mallory <mallory@elsewhere.example>",
		To:      []string{"alice@example.test"},
		Subject: "Impostor",
		Body:    "Not the original",
		Date:    time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC),
		Headers: map[string]string{"Message-ID": "<keep-safe@studio.example>"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE jobs SET run_at = ? WHERE id = ? AND status = 'queued'`,
		db.FormatTime(a.f.ti.Clock.Now().UTC()), jobID); err != nil {
		t.Fatal(err)
	}
	a.f.ti.Jobs.Wake()
	a.stream.waitJob(t, jobID, mail.KindMoveMessages, "succeeded")

	if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Impostor", "Keep safe"}) {
		t.Fatalf("server Archive = %v, want [Impostor Keep safe]", got)
	}
	if got := serverSubjects(t, a.server, "INBOX"); len(got) != 0 {
		t.Fatalf("server INBOX = %v, want it empty", got)
	}
}

// TestMailTriageServerWinsHTTP changes mail on the server, as another device
// would, before Outpost's queued change reaches it.
//
// The fake server offers no IDLE here, so Outpost learns of the other
// device's change only from the write-back job or a sync the test asks for:
// the poll waits on the fake clock, which these tests never move. With IDLE,
// the server would report the change at once and Outpost could sync it before
// the User acts. The User would then be acting on the server's newest state,
// and their change would rightly win.
func TestMailTriageServerWinsHTTP(t *testing.T) {
	t.Parallel()

	t.Run("another device moved the message first", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Filed elsewhere")
		})
		stored, _ := serverMessage(t, a.server, "INBOX", "Filed elsewhere")
		if _, err := a.server.Move("INBOX", "Projects", stored.UID); err != nil {
			t.Fatal(err)
		}
		msg := a.local(t, "INBOX")["Filed elsewhere"]
		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		if got := serverSubjects(t, a.server, "Archive"); len(got) != 0 {
			t.Fatalf("server Archive = %v, want empty", got)
		}
		if _, ok := a.local(t, "Projects")["Filed elsewhere"]; !ok {
			t.Fatalf("local Projects = %v, want the message where the server has it", a.local(t, "Projects"))
		}
		if got := a.local(t, "Archive"); len(got) != 0 {
			t.Fatalf("local Archive = %v, want empty", got)
		}
	})

	t.Run("the folder's UIDs were reset", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Before the reset")
			deliverSubject(t, s, "INBOX", "Also before")
		})
		if err := a.server.ResetUIDValidity("INBOX"); err != nil {
			t.Fatal(err)
		}
		msg := a.local(t, "INBOX")["Before the reset"]
		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		// The old UIDs no longer name these messages, so nothing moved.
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Also before", "Before the reset"}) {
			t.Fatalf("server INBOX = %v, want both messages untouched", got)
		}
		if got := serverSubjects(t, a.server, "Archive"); len(got) != 0 {
			t.Fatalf("server Archive = %v, want empty", got)
		}
		if got := a.local(t, "INBOX"); len(got) != 2 {
			t.Fatalf("local INBOX = %v, want both messages back", got)
		}
		if got := a.local(t, "Archive"); len(got) != 0 {
			t.Fatalf("local Archive = %v, want empty", got)
		}
	})

	for name, opts := range map[string]fakemail.Options{
		"a newer flag change on another device wins":                   {DisableIdle: true},
		"a newer flag change on another device wins without CONDSTORE": {DisableIdle: true, DisableCondStore: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			a := newTriageAccount(t, opts, func(s *fakemail.Account) {
				deliverSubject(t, s, "INBOX", "Busy thread")
			})
			stored, _ := serverMessage(t, a.server, "INBOX", "Busy thread")
			// Another device flags it after Outpost's last sync.
			if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
				t.Fatal(err)
			}
			msg := a.local(t, "INBOX")["Busy thread"]
			a.act(t, map[string]any{"action": "mark_read", "message_ids": []string{msg.ID}})
			a.stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")

			// With CONDSTORE the store was based on an older mod-sequence, so
			// the server refused it; without, Outpost saw the change before
			// storing. Either way Outpost took the server's state.
			stored, _ = serverMessage(t, a.server, "INBOX", "Busy thread")
			if flags := sortedFlags(stored.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagFlagged}) {
				t.Fatalf("server flags = %v, want [\\Flagged]", flags)
			}
			got := a.local(t, "INBOX")["Busy thread"]
			if got.IsRead || !got.IsFlagged {
				t.Fatalf("local read=%v flagged=%v, want the server's: unread and flagged", got.IsRead, got.IsFlagged)
			}
		})
	}

	t.Run("a phone marking unread beats a delayed mark read under CONDSTORE", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Read race")
		})
		stored, _ := serverMessage(t, a.server, "INBOX", "Read race")
		// Another device reads it, then marks it unread again: the flags return
		// to empty, while the server mod-sequence advances past Outpost's sync.
		if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
			t.Fatal(err)
		}
		if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsDel, imap.FlagSeen); err != nil {
			t.Fatal(err)
		}
		msg := a.local(t, "INBOX")["Read race"]
		// Test via PATCH /api/v1/mail/messages/{id} (the read-toggle endpoint).
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPatch, "/api/v1/mail/messages/"+msg.ID, map[string]any{
			"is_read": true,
		}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		a.stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")

		stored, _ = serverMessage(t, a.server, "INBOX", "Read race")
		if flags := sortedFlags(stored.Flags); len(flags) != 0 {
			t.Fatalf("server flags = %v, want empty (server's unread state must win)", flags)
		}
		got := a.local(t, "INBOX")["Read race"]
		if got.IsRead {
			t.Fatal("local message stayed read; want server's unread state after UNCHANGEDSINCE refusal")
		}
	})
}

// TestMailTriageFlagWriteBackGuardsHTTP covers the narrow flag write-back and
// sync checkpoint guards from #340: resumed full sync hold-back, flag writes
// queued behind a move, and two-step add/delete conditional stores.
func TestMailTriageFlagWriteBackGuardsHTTP(t *testing.T) {
	t.Parallel()

	setAccountState := func(t *testing.T, a triageAccount, state string) {
		t.Helper()
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_accounts SET state = ? WHERE id = ?`, state, a.acct.ID); err != nil {
			t.Fatalf("set account state %s: %v", state, err)
		}
	}

	wakeJob := func(t *testing.T, a triageAccount, jobID string) {
		t.Helper()
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE jobs SET run_at = ? WHERE id = ? AND status = 'queued'`,
			db.FormatTime(a.f.ti.Clock.Now().UTC()), jobID); err != nil {
			t.Fatalf("wake job %s: %v", jobID, err)
		}
		a.f.ti.Jobs.Wake()
	}

	// triggerSyncAndActOnSelect triggers an account sync, waits until the sync
	// selects targetFolder (holding the account's one IMAP command slot), runs
	// act on the test goroutine, unblocks the sync, and waits for both the sync
	// job and one mail.store_flags job to succeed in either order.
	triggerSyncAndActOnSelect := func(t *testing.T, a triageAccount, targetFolder string, act func()) {
		t.Helper()
		entered := make(chan struct{})
		release := make(chan struct{})
		var once sync.Once
		a.fake.SetBeforeCommand(func(cmd, _ string, args string) {
			if cmd == "SELECT" && strings.Contains(args, targetFolder) {
				once.Do(func() {
					close(entered)
					<-release
				})
			}
		})
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailAccountsPath+"/"+a.acct.ID+"/sync", nil, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
		var accepted struct {
			JobID string `json:"job_id"`
		}
		if err := json.Unmarshal(raw, &accepted); err != nil {
			t.Fatal(err)
		}
		<-entered
		act()
		a.fake.SetBeforeCommand(nil)
		close(release)

		syncDone, flagDone := false, false
		for !syncDone || !flagDone {
			select {
			case <-t.Context().Done():
				t.Fatalf("test context ended waiting for sync=%v store_flags=%v: %v", syncDone, flagDone, t.Context().Err())
			case err := <-a.stream.errCh:
				t.Fatalf("SSE stream error: %v", err)
			case frame, ok := <-a.stream.events:
				if !ok {
					t.Fatalf("SSE stream closed before sync=%v store_flags=%v", syncDone, flagDone)
				}
				if frame.Event != sse.EventJobUpdated {
					continue
				}
				var ev sse.JobUpdatedEvent
				if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
					continue
				}
				switch {
				case ev.JobID == accepted.JobID && ev.Kind == mail.KindSyncAccount:
					switch ev.Status {
					case "succeeded":
						syncDone = true
					case "failed", "cancelled":
						t.Fatalf("sync job %s finished with status %q (err=%v)", ev.JobID, ev.Status, ev.LastError)
					}
				case ev.Kind == mail.KindStoreFlags:
					switch ev.Status {
					case "succeeded":
						flagDone = true
					case "failed", "cancelled":
						t.Fatalf("store_flags job %s finished with status %q (err=%v)", ev.JobID, ev.Status, ev.LastError)
					}
				}
			}
		}
	}

	t.Run("resumed full sync keeps checkpoint when a write-back is pending", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Projects", "Already stored")
		})
		msg := a.local(t, "Projects")["Already stored"]
		stored, ok := serverMessage(t, a.server, "Projects", "Already stored")
		if !ok {
			t.Fatal("missing message on server")
		}

		// Simulate an interrupted initial sync: Projects already has batch 1
		// stored locally, a second message is waiting to download, and the
		// folder row has not recorded its UIDVALIDITY or checkpoint yet.
		deliverSubject(t, a.server, "Projects", "Second batch")
		if err := a.server.SetFlags("Projects", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagSeen, imap.FlagAnswered); err != nil {
			t.Fatal(err)
		}
		projectsID := a.folders["Projects"].ID
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_folders SET uidvalidity = 0, highest_modseq = 0, last_synced_uid = 0, status_fingerprint = '' WHERE id = ?`,
			projectsID); err != nil {
			t.Fatal(err)
		}

		// While the resumed full sync holds the IMAP command slot and selects
		// Projects, the User marks "Already stored" read, queueing a pending
		// write-back before reconcileStoredMessages runs. The write-back runs
		// once sync releases the slot; the server already had \Seen (plus
		// \Answered), so the write-back settles without bumping the server's
		// mod-sequence or copying \Answered locally.
		triggerSyncAndActOnSelect(t, a, "Projects", func() {
			a.act(t, map[string]any{"action": "mark_read", "message_ids": []string{msg.ID}})
		})

		var modseq int64
		var fingerprint string
		if err := a.f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT highest_modseq, status_fingerprint FROM mail_folders WHERE id = ?`,
			projectsID).Scan(&modseq, &fingerprint); err != nil {
			t.Fatal(err)
		}
		if modseq != 0 {
			t.Fatalf("Projects highest_modseq after held-back resumed sync = %d, want 0", modseq)
		}
		if fingerprint != "" {
			t.Fatalf("Projects status_fingerprint after held-back resumed sync = %q, want empty", fingerprint)
		}

		// The next sync has no pending write-back, so it must catch up the
		// held-back \Answered flag and then advance the checkpoint.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		var isAnswered int64
		if err := a.f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT is_answered FROM mail_messages WHERE id = ?`,
			msg.ID).Scan(&isAnswered); err != nil {
			t.Fatal(err)
		}
		if isAnswered != 1 {
			t.Fatalf("local is_answered after catch-up sync = %d, want 1", isAnswered)
		}
		if err := a.f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT highest_modseq, status_fingerprint FROM mail_folders WHERE id = ?`,
			projectsID).Scan(&modseq, &fingerprint); err != nil {
			t.Fatal(err)
		}
		if modseq == 0 || fingerprint == "" {
			t.Fatalf("Projects checkpoint did not advance after catch-up: modseq=%d fingerprint=%q", modseq, fingerprint)
		}
	})

	t.Run("incremental sync on non-INBOX folder keeps checkpoint and status fingerprint when a write-back is pending", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Projects", "Held in Projects")
		})
		msg := a.local(t, "Projects")["Held in Projects"]
		stored, ok := serverMessage(t, a.server, "Projects", "Held in Projects")
		if !ok {
			t.Fatal("missing message on server")
		}
		projectsID := a.folders["Projects"].ID
		var beforeModseq int64
		var beforeFingerprint string
		if err := a.f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT highest_modseq, status_fingerprint FROM mail_folders WHERE id = ?`,
			projectsID).Scan(&beforeModseq, &beforeFingerprint); err != nil {
			t.Fatal(err)
		}
		if beforeModseq == 0 || beforeFingerprint == "" {
			t.Fatalf("initial Projects checkpoint = (%d, %q), want non-zero", beforeModseq, beforeFingerprint)
		}

		// Another device marks the message read and answered in Projects.
		if err := a.server.SetFlags("Projects", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagSeen, imap.FlagAnswered); err != nil {
			t.Fatal(err)
		}

		// While incremental sync holds the command slot and selects Projects,
		// the User marks the message read so sync holds the change back and the
		// subsequent write-back settles without modifying the server.
		triggerSyncAndActOnSelect(t, a, "Projects", func() {
			a.act(t, map[string]any{"action": "mark_read", "message_ids": []string{msg.ID}})
		})

		var afterModseq int64
		var afterFingerprint string
		if err := a.f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT highest_modseq, status_fingerprint FROM mail_folders WHERE id = ?`,
			projectsID).Scan(&afterModseq, &afterFingerprint); err != nil {
			t.Fatal(err)
		}
		if afterModseq != beforeModseq {
			t.Fatalf("Projects highest_modseq after held-back incremental sync = %d, want %d", afterModseq, beforeModseq)
		}
		if afterFingerprint != beforeFingerprint {
			t.Fatalf("Projects status_fingerprint after held-back incremental sync = %q, want %q", afterFingerprint, beforeFingerprint)
		}

		// The next sync must still open Projects (via the held fingerprint),
		// pick up \Answered, and then advance both checkpoint and fingerprint.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		var isAnswered int64
		if err := a.f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT is_answered FROM mail_messages WHERE id = ?`,
			msg.ID).Scan(&isAnswered); err != nil {
			t.Fatal(err)
		}
		if isAnswered != 1 {
			t.Fatalf("local is_answered after catch-up sync = %d, want 1", isAnswered)
		}
		if err := a.f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT highest_modseq, status_fingerprint FROM mail_folders WHERE id = ?`,
			projectsID).Scan(&afterModseq, &afterFingerprint); err != nil {
			t.Fatal(err)
		}
		if afterModseq <= beforeModseq || afterFingerprint == beforeFingerprint {
			t.Fatalf("Projects checkpoint did not advance after catch-up: modseq=%d (before %d), fingerprint=%q (before %q)",
				afterModseq, beforeModseq, afterFingerprint, beforeFingerprint)
		}
	})

	t.Run("flag change queued behind a move uses row mod-sequence in destination", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Moved flag race")
		}, testutil.WithJobBaseBackoff(time.Hour))
		// Keep archived mail unread so this test exercises the post-move mark_read flag write.
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPatch, "/api/v1/me/preferences",
			map[string]any{"mail_mark_read_on_archive": false}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		msg := a.local(t, "INBOX")["Moved flag race"]

		// Pause the account so the INBOX flag job backs off instead of running
		// before the move finishes.
		setAccountState(t, a, "reauthorization_required")
		a.act(t, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})
		job1ID := a.stream.waitJobRetry(t, mail.KindStoreFlags).JobID
		setAccountState(t, a, "ready")

		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// Another device flags the message in Archive, then the User marks it
		// read in Archive. Because Archive's folder checkpoint predates the
		// move, that write-back sees the newer server mod-sequence, adopts
		// [\Flagged], and records that mod-sequence on the row under Archive's
		// UIDVALIDITY.
		stored, ok := serverMessage(t, a.server, "Archive", "Moved flag race")
		if !ok {
			t.Fatal("moved message missing from server Archive")
		}
		if err := a.server.SetFlags("Archive", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}
		a.act(t, map[string]any{"action": "mark_read", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")

		// Another device now unflags the message in Archive (returning flags
		// to empty with a higher mod-sequence).
		if err := a.server.SetFlags("Archive", []imap.UID{stored.UID}, imap.StoreFlagsDel, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}

		// The older flag job queued while the message was still in INBOX now
		// runs against Archive; it must use the row's Archive mod-sequence as
		// its base so the other device's newer unflag wins.
		wakeJob(t, a, job1ID)
		a.stream.waitJob(t, job1ID, mail.KindStoreFlags, "succeeded")

		stored, _ = serverMessage(t, a.server, "Archive", "Moved flag race")
		if flags := sortedFlags(stored.Flags); len(flags) != 0 {
			t.Fatalf("server Archive flags = %v, want empty (other device's unflag must win)", flags)
		}
		got := a.local(t, "Archive")["Moved flag race"]
		if got.IsRead || got.IsFlagged {
			t.Fatalf("local Archive read=%v flagged=%v, want unread and unflagged", got.IsRead, got.IsFlagged)
		}
	})

	t.Run("flag change queued behind a move stays conditional when row has no mod-sequence", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Moved gap race")
		}, testutil.WithJobBaseBackoff(time.Hour))
		// Keep archived mail unread so job1's mark_read still needs to STORE \Seen in Archive.
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPatch, "/api/v1/me/preferences",
			map[string]any{"mail_mark_read_on_archive": false}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		msg := a.local(t, "INBOX")["Moved gap race"]

		setAccountState(t, a, "reauthorization_required")
		a.act(t, map[string]any{"action": "mark_read", "message_ids": []string{msg.ID}})
		job1ID := a.stream.waitJobRetry(t, mail.KindStoreFlags).JobID
		setAccountState(t, a, "ready")

		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		stored, ok := serverMessage(t, a.server, "Archive", "Moved gap race")
		if !ok {
			t.Fatal("moved message missing from server Archive")
		}

		// Right between the job's pre-store FETCH and its STORE in Archive,
		// another device flags the message.
		var once sync.Once
		a.fake.SetBeforeCommand(func(cmd, mailbox, _ string) {
			if cmd == "STORE" && mailbox == "Archive" {
				once.Do(func() {
					if err := a.server.SetFlags("Archive", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
						t.Errorf("SetFlags in hook: %v", err)
					}
				})
			}
		})
		wakeJob(t, a, job1ID)
		a.stream.waitJob(t, job1ID, mail.KindStoreFlags, "succeeded")
		a.fake.SetBeforeCommand(nil)

		stored, _ = serverMessage(t, a.server, "Archive", "Moved gap race")
		if flags := sortedFlags(stored.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagFlagged}) {
			t.Fatalf("server Archive flags = %v, want [\\Flagged] (other device's change must win)", flags)
		}
		got := a.local(t, "Archive")["Moved gap race"]
		if got.IsRead || !got.IsFlagged {
			t.Fatalf("local Archive read=%v flagged=%v, want unread and flagged", got.IsRead, got.IsFlagged)
		}
	})

	t.Run("two-step add and delete write-back does not adopt another device's mod-sequence", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Add del race", imap.FlagSeen)
		}, testutil.WithJobBaseBackoff(time.Hour))
		msg := a.local(t, "INBOX")["Add del race"]
		stored, ok := serverMessage(t, a.server, "INBOX", "Add del race")
		if !ok {
			t.Fatal("missing message on server")
		}

		// Queue mark_unread then flag while paused so job1 sees desired={unread,
		// flagged} against PriorFlags=[\Seen] (both add \Flagged and del \Seen).
		setAccountState(t, a, "reauthorization_required")
		a.act(t, map[string]any{"action": "mark_unread", "message_ids": []string{msg.ID}})
		job1ID := a.stream.waitJobRetry(t, mail.KindStoreFlags).JobID
		a.act(t, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})
		_ = a.stream.waitJobRetry(t, mail.KindStoreFlags).JobID
		setAccountState(t, a, "ready")

		// Right after STORE +FLAGS (\Flagged) completes and before the next
		// command on INBOX (either the post-STORE FETCH or STORE -FLAGS \Seen),
		// another device toggles \Seen off then back on: flags end on the same
		// [\Flagged \Seen] with a higher mod-sequence, representing a newer
		// read on that device.
		var mu sync.Mutex
		sawAdd := false
		injected := false
		a.fake.SetBeforeCommand(func(cmd, mailbox, args string) {
			if mailbox != "INBOX" {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if cmd == "STORE" && strings.Contains(strings.ToUpper(args), "+FLAGS") {
				sawAdd = true
				return
			}
			if sawAdd && !injected && (cmd == "FETCH" || cmd == "STORE") {
				injected = true
				if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsDel, imap.FlagSeen); err != nil {
					t.Errorf("SetFlags del in hook: %v", err)
				}
				if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
					t.Errorf("SetFlags add in hook: %v", err)
				}
			}
		})
		wakeJob(t, a, job1ID)
		a.stream.waitJob(t, job1ID, mail.KindStoreFlags, "succeeded")
		a.fake.SetBeforeCommand(nil)

		stored, _ = serverMessage(t, a.server, "INBOX", "Add del race")
		if flags := sortedFlags(stored.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagFlagged, imap.FlagSeen}) {
			t.Fatalf("server INBOX flags = %v, want [\\Flagged \\Seen] (other device's newer read must win)", flags)
		}
		got := a.local(t, "INBOX")["Add del race"]
		if !got.IsRead || !got.IsFlagged {
			t.Fatalf("local INBOX read=%v flagged=%v, want read and flagged", got.IsRead, got.IsFlagged)
		}
	})
}

// TestMailTriageMovedAndPlainGuardsHTTP reproduces the flag write-back and
// plain-IMAP catch-up cases from #343:
//   - Case 1: flag changes queued before a move stay guarded against another
//     device toggling the same flag on and back off before or after the move
//     (and across multiple moves).
//   - Plain non-INBOX: a held-back flag-only change on a non-INBOX folder of a
//     server without CONDSTORE catches up on the very next sync instead of
//     waiting for the slow recheck timer.
func TestMailTriageMovedAndPlainGuardsHTTP(t *testing.T) {
	t.Parallel()

	setAccountState := func(t *testing.T, a triageAccount, state string) {
		t.Helper()
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_accounts SET state = ? WHERE id = ?`, state, a.acct.ID); err != nil {
			t.Fatalf("set account state %s: %v", state, err)
		}
	}

	wakeJob := func(t *testing.T, a triageAccount, jobID string) {
		t.Helper()
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE jobs SET run_at = ? WHERE id = ? AND status = 'queued'`,
			db.FormatTime(a.f.ti.Clock.Now().UTC()), jobID); err != nil {
			t.Fatalf("wake job %s: %v", jobID, err)
		}
		a.f.ti.Jobs.Wake()
	}

	t.Run("flag change queued before a move loses to same-flag toggle before the move", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Pre-move toggle")
		}, testutil.WithJobBaseBackoff(time.Hour))
		msg := a.local(t, "INBOX")["Pre-move toggle"]
		stored, ok := serverMessage(t, a.server, "INBOX", "Pre-move toggle")
		if !ok {
			t.Fatal("missing message on server INBOX")
		}

		// Queue a flag change while the message is in INBOX, with the account
		// paused so the write-back backs off.
		setAccountState(t, a, "reauthorization_required")
		a.act(t, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})
		job1ID := a.stream.waitJobRetry(t, mail.KindStoreFlags).JobID

		// Before the move runs on the server, another device flags and unflags
		// the message in INBOX (flags return to empty, modseq advances).
		if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}
		if err := a.server.SetFlags("INBOX", []imap.UID{stored.UID}, imap.StoreFlagsDel, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}
		setAccountState(t, a, "ready")

		// Now the User archives the message; the move settles it in Archive.
		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// The older INBOX flag job wakes up and runs against Archive; the other
		// device's newer unflag in INBOX must win.
		wakeJob(t, a, job1ID)
		a.stream.waitJob(t, job1ID, mail.KindStoreFlags, "succeeded")

		moved, ok := serverMessage(t, a.server, "Archive", "Pre-move toggle")
		if !ok {
			t.Fatal("moved message missing from server Archive")
		}
		if flags := sortedFlags(moved.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server Archive flags = %v, want [\\Seen] (other device's pre-move unflag must win)", flags)
		}
		got := a.local(t, "Archive")["Pre-move toggle"]
		if got.IsFlagged {
			t.Fatal("local Archive message stayed flagged; want server's unflagged state")
		}
	})

	t.Run("flag change queued before a move loses to same-flag toggle after the move", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Post-move toggle")
		}, testutil.WithJobBaseBackoff(time.Hour))
		msg := a.local(t, "INBOX")["Post-move toggle"]

		setAccountState(t, a, "reauthorization_required")
		a.act(t, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})
		job1ID := a.stream.waitJobRetry(t, mail.KindStoreFlags).JobID
		setAccountState(t, a, "ready")

		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// After the move settles in Archive and before job1 wakes up, another
		// device flags and unflags the message in Archive (flags return to
		// empty, Archive modseq advances).
		moved, ok := serverMessage(t, a.server, "Archive", "Post-move toggle")
		if !ok {
			t.Fatal("moved message missing from server Archive")
		}
		if err := a.server.SetFlags("Archive", []imap.UID{moved.UID}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}
		if err := a.server.SetFlags("Archive", []imap.UID{moved.UID}, imap.StoreFlagsDel, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}

		wakeJob(t, a, job1ID)
		a.stream.waitJob(t, job1ID, mail.KindStoreFlags, "succeeded")

		moved, _ = serverMessage(t, a.server, "Archive", "Post-move toggle")
		if flags := sortedFlags(moved.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server Archive flags = %v, want [\\Seen] (other device's post-move unflag must win)", flags)
		}
		got := a.local(t, "Archive")["Post-move toggle"]
		if got.IsFlagged {
			t.Fatal("local Archive message stayed flagged; want server's unflagged state")
		}
	})

	t.Run("flag change queued before two moves loses to toggle between moves", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Two-hop toggle")
		}, testutil.WithJobBaseBackoff(time.Hour))
		msg := a.local(t, "INBOX")["Two-hop toggle"]

		setAccountState(t, a, "reauthorization_required")
		a.act(t, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})
		job1ID := a.stream.waitJobRetry(t, mail.KindStoreFlags).JobID
		setAccountState(t, a, "ready")

		// First move: INBOX -> Archive.
		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// Another device flags then unflags the message in Archive before the
		// second move.
		inArchive, ok := serverMessage(t, a.server, "Archive", "Two-hop toggle")
		if !ok {
			t.Fatal("message missing from Archive")
		}
		if err := a.server.SetFlags("Archive", []imap.UID{inArchive.UID}, imap.StoreFlagsAdd, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}
		if err := a.server.SetFlags("Archive", []imap.UID{inArchive.UID}, imap.StoreFlagsDel, imap.FlagFlagged); err != nil {
			t.Fatal(err)
		}

		// Second move: Archive -> Projects.
		a.act(t, map[string]any{
			"action":                "move",
			"message_ids":           []string{msg.ID},
			"destination_folder_id": a.folders["Projects"].ID,
		})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		// Now the original INBOX flag job wakes up and runs against Projects.
		wakeJob(t, a, job1ID)
		a.stream.waitJob(t, job1ID, mail.KindStoreFlags, "succeeded")

		inProjects, ok := serverMessage(t, a.server, "Projects", "Two-hop toggle")
		if !ok {
			t.Fatal("message missing from Projects")
		}
		if flags := sortedFlags(inProjects.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server Projects flags = %v, want [\\Seen] (other device's toggle in Archive must win)", flags)
		}
		got := a.local(t, "Projects")["Two-hop toggle"]
		if got.IsFlagged {
			t.Fatal("local Projects message stayed flagged; want server's unflagged state")
		}
	})

	t.Run("flag change queued before a move succeeds when unchanged on server", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Clean move flag")
		}, testutil.WithJobBaseBackoff(time.Hour))
		msg := a.local(t, "INBOX")["Clean move flag"]

		setAccountState(t, a, "reauthorization_required")
		a.act(t, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})
		job1ID := a.stream.waitJobRetry(t, mail.KindStoreFlags).JobID
		setAccountState(t, a, "ready")

		a.act(t, map[string]any{"action": "archive", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		wakeJob(t, a, job1ID)
		a.stream.waitJob(t, job1ID, mail.KindStoreFlags, "succeeded")

		moved, ok := serverMessage(t, a.server, "Archive", "Clean move flag")
		if !ok {
			t.Fatal("moved message missing from server Archive")
		}
		if flags := sortedFlags(moved.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagFlagged, imap.FlagSeen}) {
			t.Fatalf("server Archive flags = %v, want [\\Flagged \\Seen]", flags)
		}
		got := a.local(t, "Archive")["Clean move flag"]
		if !got.IsFlagged {
			t.Fatal("local Archive message lost its flag after clean move")
		}
	})

	t.Run("held-back flag-only change on non-INBOX plain folder catches up on next sync", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableCondStore: true, DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Projects", "Plain held-back", imap.FlagSeen)
		})
		msg := a.local(t, "Projects")["Plain held-back"]
		stored, ok := serverMessage(t, a.server, "Projects", "Plain held-back")
		if !ok {
			t.Fatal("missing message on server Projects")
		}

		// Another device adds \Answered (a flag-only change that does not alter
		// NumMessages, UIDNext, or NumUnseen in STATUS).
		if err := a.server.SetFlags("Projects", []imap.UID{stored.UID}, imap.StoreFlagsAdd, imap.FlagAnswered); err != nil {
			t.Fatal(err)
		}

		// Advance the fake clock past plainRecheckInterval so the sync opens
		// Projects despite its unchanged STATUS fingerprint.
		a.f.ti.Clock.Advance(20 * time.Minute)

		// While sync holds the IMAP command slot and selects Projects, the User
		// flags the message (also leaving NumUnseen unchanged). Sync holds back
		// \Answered, and store_flags writes \Flagged afterwards.
		entered := make(chan struct{})
		release := make(chan struct{})
		var once sync.Once
		a.fake.SetBeforeCommand(func(cmd, _ string, args string) {
			if cmd == "SELECT" && strings.Contains(args, "Projects") {
				once.Do(func() {
					close(entered)
					<-release
				})
			}
		})
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailAccountsPath+"/"+a.acct.ID+"/sync", nil, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
		assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
		var accepted struct {
			JobID string `json:"job_id"`
		}
		if err := json.Unmarshal(raw, &accepted); err != nil {
			t.Fatal(err)
		}
		<-entered
		a.act(t, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})
		a.fake.SetBeforeCommand(nil)
		close(release)

		syncDone, flagDone := false, false
		for !syncDone || !flagDone {
			select {
			case <-t.Context().Done():
				t.Fatalf("context ended waiting for sync=%v store_flags=%v: %v", syncDone, flagDone, t.Context().Err())
			case err := <-a.stream.errCh:
				t.Fatalf("SSE stream error: %v", err)
			case frame, ok := <-a.stream.events:
				if !ok {
					t.Fatalf("SSE stream closed before sync=%v store_flags=%v", syncDone, flagDone)
				}
				if frame.Event != sse.EventJobUpdated {
					continue
				}
				var ev sse.JobUpdatedEvent
				if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
					continue
				}
				switch {
				case ev.JobID == accepted.JobID && ev.Kind == mail.KindSyncAccount && ev.Status == "succeeded":
					syncDone = true
				case ev.Kind == mail.KindStoreFlags && ev.Status == "succeeded":
					flagDone = true
				case ev.Status == "failed" || ev.Status == "cancelled":
					t.Fatalf("job %s (%s) ended with %q: %v", ev.JobID, ev.Kind, ev.Status, ev.LastError)
				}
			}
		}

		// Immediately run the next sync WITHOUT advancing the clock past
		// plainRecheckInterval. Projects must reopen and pick up \Answered.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		var isAnswered int64
		if err := a.f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT is_answered FROM mail_messages WHERE id = ?`,
			msg.ID).Scan(&isAnswered); err != nil {
			t.Fatal(err)
		}
		if isAnswered != 1 {
			t.Fatalf("local is_answered after immediate next sync = %d, want 1", isAnswered)
		}
	})
}

// sortedFlags drops \Recent and sorts, for comparing flag lists.
func sortedFlags(flags []imap.Flag) []imap.Flag {
	var out []imap.Flag
	for _, f := range flags {
		if f != "\\Recent" {
			out = append(out, f)
		}
	}
	slices.Sort(out)
	return out
}

// deliverReply delivers a reply in the conversation started by subject.
func deliverReply(t *testing.T, acct *fakemail.Account, mailbox, subject, parentSubject string) {
	t.Helper()
	parent := "<" + strings.ReplaceAll(strings.ToLower(parentSubject), " ", "-") + "@studio.example>"
	if _, err := acct.DeliverMessage(mailbox, fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: subject,
		Body:    "Body of " + subject,
		Date:    time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC),
		Headers: map[string]string{
			"Message-ID":  "<" + strings.ReplaceAll(strings.ToLower(subject), " ", "-") + "@studio.example>",
			"In-Reply-To": parent,
			"References":  parent,
		},
	}); err != nil {
		t.Fatalf("deliver %q to %s: %v", subject, mailbox, err)
	}
}

// actOnMailResultHTTP posts a triage action and returns the whole result.
func actOnMailResultHTTP(t *testing.T, a triageAccount, body map[string]any) mail.MailMessageActionResult {
	t.Helper()
	resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailActionsPath, body, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.MailMessageActionResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// TestMailTriageUndoHTTP checks that an action reports where each message it
// moved came from and whether it was unread, and that moving it back there
// undoes the action under the same ID.
func TestMailTriageUndoHTTP(t *testing.T) {
	t.Parallel()
	a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
		deliverSubject(t, s, "INBOX", "Unread one")
		deliverSubject(t, s, "INBOX", "Read one", imap.FlagSeen)
		deliverSubject(t, s, "Archive", "Already archived")
	})
	inbox := a.local(t, "INBOX")
	unread, read := inbox["Unread one"], inbox["Read one"]
	archived := a.local(t, "Archive")["Already archived"]

	// Archive the two Inbox messages, naming the archived one too: it does
	// not move, so it is not in the list.
	got := actOnMailResultHTTP(t, a, map[string]any{
		"action":      "archive",
		"message_ids": []string{unread.ID, read.ID, archived.ID},
	})
	want := map[string]mail.MovedMessage{
		unread.ID: {MessageID: unread.ID, FromFolderID: a.folders["INBOX"].ID, WasUnread: true},
		read.ID:   {MessageID: read.ID, FromFolderID: a.folders["INBOX"].ID, WasUnread: false},
	}
	if len(got.Moved) != len(want) {
		t.Fatalf("moved = %+v, want %+v", got.Moved, want)
	}
	for _, m := range got.Moved {
		if want[m.MessageID] != m {
			t.Fatalf("moved = %+v, want %+v", got.Moved, want)
		}
	}
	a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

	// Undo: move each back to the folder it came from.
	back := actOnMailResultHTTP(t, a, map[string]any{
		"action":                "move",
		"message_ids":           []string{unread.ID, read.ID},
		"destination_folder_id": a.folders["INBOX"].ID,
	})
	if len(back.Moved) != 2 {
		t.Fatalf("moved back = %+v, want both", back.Moved)
	}
	inbox = a.local(t, "INBOX")
	if inbox["Unread one"].ID != unread.ID || inbox["Read one"].ID != read.ID {
		t.Fatalf("local Inbox after undo = %v, want both under their IDs", inbox)
	}
	a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
	if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Read one", "Unread one"}) {
		t.Fatalf("server INBOX = %v, want both back", got)
	}

	// Actions that move nothing list nothing, never null.
	flag := actOnMailResultHTTP(t, a, map[string]any{"action": "flag", "message_ids": []string{read.ID}})
	if flag.Moved == nil || len(flag.Moved) != 0 {
		t.Fatalf("flag moved = %#v, want an empty list", flag.Moved)
	}
}

// TestMailTriageSpamMarksReadHTTP checks that marking a message or
// conversation as spam marks it read (\Seen) and clears flags (-\Flagged)
// locally and on the IMAP server, updates folder unread counts, and restores
// previous read and flagged state on Undo.
func TestMailTriageSpamMarksReadHTTP(t *testing.T) {
	t.Parallel()

	t.Run("unread flagged message marked spam sets Seen, clears Flagged, updates counts, and Undo restores both", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Prize offer", imap.FlagFlagged)
			deliverSubject(t, s, "INBOX", "Keep unread")
		})
		offer := a.local(t, "INBOX")["Prize offer"]
		if offer.IsRead || !offer.IsFlagged {
			t.Fatalf("initial offer = (read=%v flagged=%v), want unread and flagged", offer.IsRead, offer.IsFlagged)
		}

		res := actOnMailResultHTTP(t, a, map[string]any{
			"action":      "spam",
			"message_ids": []string{offer.ID},
			"folder_id":   a.folders["INBOX"].ID,
		})
		if !slices.Equal(res.MessageIDs, []string{offer.ID}) {
			t.Fatalf("message_ids = %v, want [%s]", res.MessageIDs, offer.ID)
		}
		wantMoved := []mail.MovedMessage{{MessageID: offer.ID, FromFolderID: a.folders["INBOX"].ID, WasUnread: true, WasFlagged: true}}
		if !slices.Equal(res.Moved, wantMoved) {
			t.Fatalf("moved = %+v, want %+v", res.Moved, wantMoved)
		}

		// Immediately in Outpost: moved to Junk, marked read and unflagged,
		// and folder unread counts reflect the read state.
		inJunk, ok := a.local(t, "Junk")["Prize offer"]
		if !ok || inJunk.ID != offer.ID || !inJunk.IsRead || inJunk.IsFlagged {
			t.Fatalf("local Junk offer = %+v (ok=%v), want ID=%s read=true flagged=false", inJunk, ok, offer.ID)
		}
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if folders["INBOX"].TotalCount != 1 || folders["INBOX"].UnreadCount != 1 {
			t.Fatalf("INBOX counts after spam = total:%d unread:%d, want 1/1", folders["INBOX"].TotalCount, folders["INBOX"].UnreadCount)
		}
		if folders["Junk"].TotalCount != 1 || folders["Junk"].UnreadCount != 0 {
			t.Fatalf("Junk counts after spam = total:%d unread:%d, want 1/0", folders["Junk"].TotalCount, folders["Junk"].UnreadCount)
		}

		// After the move job runs: server Junk holds the message with \Seen only (\Flagged cleared).
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		stored, ok := serverMessage(t, a.server, "Junk", "Prize offer")
		if !ok {
			t.Fatal("Prize offer missing in server Junk")
		}
		if flags := sortedFlags(stored.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server Junk flags = %v, want [\\Seen]", flags)
		}

		// A follow-up sync keeps it read and unflagged in Junk under the same ID with 0 unread.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
		inJunk = a.local(t, "Junk")["Prize offer"]
		if inJunk.ID != offer.ID || !inJunk.IsRead || inJunk.IsFlagged {
			t.Fatalf("local Junk offer after sync = %+v, want ID=%s read=true flagged=false", inJunk, offer.ID)
		}
		if folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID); folders["Junk"].UnreadCount != 0 {
			t.Fatalf("Junk unread after sync = %d, want 0", folders["Junk"].UnreadCount)
		}

		// Undo: move back to INBOX and immediately call mark_unread + flag (the
		// exact sequence web/src/mail/undo.ts runs, even while the move job is in flight).
		actOnMailResultHTTP(t, a, map[string]any{
			"action":                "move",
			"message_ids":           []string{offer.ID},
			"destination_folder_id": a.folders["INBOX"].ID,
		})
		actOnMailResultHTTP(t, a, map[string]any{
			"action":      "mark_unread",
			"message_ids": []string{offer.ID},
		})
		actOnMailResultHTTP(t, a, map[string]any{
			"action":      "flag",
			"message_ids": []string{offer.ID},
		})

		restored := a.local(t, "INBOX")["Prize offer"]
		if restored.ID != offer.ID || restored.IsRead || !restored.IsFlagged {
			t.Fatalf("local INBOX after undo = %+v, want ID=%s read=false flagged=true", restored, offer.ID)
		}
		folders = listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if folders["INBOX"].TotalCount != 2 || folders["INBOX"].UnreadCount != 2 {
			t.Fatalf("INBOX counts after undo = total:%d unread:%d, want 2/2", folders["INBOX"].TotalCount, folders["INBOX"].UnreadCount)
		}
		if folders["Junk"].TotalCount != 0 || folders["Junk"].UnreadCount != 0 {
			t.Fatalf("Junk counts after undo = total:%d unread:%d, want 0/0", folders["Junk"].TotalCount, folders["Junk"].UnreadCount)
		}

		// Move-back and both flag write-backs succeed without waiting for a retry backoff.
		moveDone, flagDone := false, 0
		for !moveDone || flagDone < 2 {
			select {
			case <-t.Context().Done():
				t.Fatalf("context ended waiting for undo move=%v store_flags=%d: %v", moveDone, flagDone, t.Context().Err())
			case err := <-a.stream.errCh:
				t.Fatalf("SSE stream error: %v", err)
			case frame, ok := <-a.stream.events:
				if !ok {
					t.Fatalf("SSE stream closed before undo move=%v store_flags=%d", moveDone, flagDone)
				}
				if frame.Event != sse.EventJobUpdated {
					continue
				}
				var ev sse.JobUpdatedEvent
				if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
					continue
				}
				switch {
				case ev.Kind == mail.KindMoveMessages && ev.Status == "succeeded":
					moveDone = true
				case ev.Kind == mail.KindStoreFlags && ev.Status == "succeeded":
					flagDone++
				case ev.Status == "failed" || ev.Status == "cancelled":
					t.Fatalf("undo job %s (%s) ended with %q: %v", ev.JobID, ev.Kind, ev.Status, ev.LastError)
				}
			}
		}

		stored, ok = serverMessage(t, a.server, "INBOX", "Prize offer")
		if !ok {
			t.Fatal("Prize offer missing in server INBOX after undo")
		}
		if flags := sortedFlags(stored.Flags); !slices.Equal(flags, []imap.Flag{imap.FlagFlagged}) {
			t.Fatalf("server INBOX flags after undo = %v, want [\\Flagged] (\\Seen cleared, \\Flagged restored)", flags)
		}
		restored = a.local(t, "INBOX")["Prize offer"]
		if restored.IsRead || !restored.IsFlagged {
			t.Fatalf("local INBOX after undo jobs = %+v, want read=false flagged=true", restored)
		}
	})

	t.Run("conversation with mixed read and flagged restores per-message state on Undo", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Promo thread", imap.FlagSeen, imap.FlagFlagged)
			deliverReply(t, s, "INBOX", "Re: Promo thread", "Promo thread")
			deliverReply(t, s, "Sent", "Re: Re: Promo thread", "Promo thread")
		})
		inbox := a.local(t, "INBOX")
		orig := inbox["Promo thread"]
		reply := inbox["Re: Promo thread"]
		if !orig.IsRead || !orig.IsFlagged || reply.IsRead || reply.IsFlagged {
			t.Fatalf("initial thread states: orig=(read=%v flagged=%v) reply=(read=%v flagged=%v), want true/true and false/false",
				orig.IsRead, orig.IsFlagged, reply.IsRead, reply.IsFlagged)
		}

		res := actOnMailResultHTTP(t, a, map[string]any{
			"action":           "spam",
			"conversation_ids": []string{orig.ThreadID},
			"folder_id":        a.folders["INBOX"].ID,
		})
		byID := map[string]mail.MovedMessage{}
		for _, mv := range res.Moved {
			byID[mv.MessageID] = mv
		}
		if len(byID) != 2 || byID[orig.ID].WasUnread || !byID[orig.ID].WasFlagged || !byID[reply.ID].WasUnread || byID[reply.ID].WasFlagged {
			t.Fatalf("conversation spam moved = %+v, want orig(unread=false,flagged=true) and reply(unread=true,flagged=false)", res.Moved)
		}
		if got := a.local(t, "Junk"); len(got) != 2 || !got["Promo thread"].IsRead || got["Promo thread"].IsFlagged || !got["Re: Promo thread"].IsRead || got["Re: Promo thread"].IsFlagged {
			t.Fatalf("local Junk after conversation spam = %+v, want both read and unflagged", got)
		}
		if folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID); folders["INBOX"].UnreadCount != 0 || folders["Junk"].UnreadCount != 0 {
			t.Fatalf("counts after conversation spam: INBOX unread=%d Junk unread=%d, want 0/0", folders["INBOX"].UnreadCount, folders["Junk"].UnreadCount)
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		for _, subj := range []string{"Promo thread", "Re: Promo thread"} {
			stored, ok := serverMessage(t, a.server, "Junk", subj)
			if !ok || !slices.Equal(sortedFlags(stored.Flags), []imap.Flag{imap.FlagSeen}) {
				t.Fatalf("server Junk %q = (ok=%v flags=%v), want [\\Seen]", subj, ok, stored.Flags)
			}
		}
		// Sent copy stays untouched.
		if got := serverSubjects(t, a.server, "Sent"); !slices.Equal(got, []string{"Re: Re: Promo thread"}) {
			t.Fatalf("server Sent = %v, want Sent copy untouched", got)
		}

		// Undo moves both back, marks only the previously-unread reply unread,
		// and re-flags only the previously-flagged original.
		actOnMailResultHTTP(t, a, map[string]any{
			"action":                "move",
			"message_ids":           []string{orig.ID, reply.ID},
			"destination_folder_id": a.folders["INBOX"].ID,
		})
		actOnMailResultHTTP(t, a, map[string]any{
			"action":      "mark_unread",
			"message_ids": []string{reply.ID},
		})
		actOnMailResultHTTP(t, a, map[string]any{
			"action":      "flag",
			"message_ids": []string{orig.ID},
		})
		moveDone, flagDone := false, 0
		for !moveDone || flagDone < 2 {
			select {
			case <-t.Context().Done():
				t.Fatalf("context ended waiting for conversation undo jobs: %v", t.Context().Err())
			case err := <-a.stream.errCh:
				t.Fatalf("SSE stream error: %v", err)
			case frame, ok := <-a.stream.events:
				if !ok {
					t.Fatal("SSE stream closed waiting for conversation undo jobs")
				}
				if frame.Event != sse.EventJobUpdated {
					continue
				}
				var ev sse.JobUpdatedEvent
				if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
					continue
				}
				switch {
				case ev.Kind == mail.KindMoveMessages && ev.Status == "succeeded":
					moveDone = true
				case ev.Kind == mail.KindStoreFlags && ev.Status == "succeeded":
					flagDone++
				case ev.Status == "failed" || ev.Status == "cancelled":
					t.Fatalf("undo job %s (%s) ended with %q: %v", ev.JobID, ev.Kind, ev.Status, ev.LastError)
				}
			}
		}
		inbox = a.local(t, "INBOX")
		if !inbox["Promo thread"].IsRead || !inbox["Promo thread"].IsFlagged || inbox["Re: Promo thread"].IsRead || inbox["Re: Promo thread"].IsFlagged {
			t.Fatalf("local INBOX after undo: orig=(%v,%v) reply=(%v,%v), want (true,true) and (false,false)",
				inbox["Promo thread"].IsRead, inbox["Promo thread"].IsFlagged, inbox["Re: Promo thread"].IsRead, inbox["Re: Promo thread"].IsFlagged)
		}
		if sOrig, ok := serverMessage(t, a.server, "INBOX", "Promo thread"); !ok || !slices.Equal(sortedFlags(sOrig.Flags), []imap.Flag{imap.FlagFlagged, imap.FlagSeen}) {
			t.Fatalf("server INBOX orig after undo = (ok=%v flags=%v), want [\\Flagged \\Seen]", ok, sOrig.Flags)
		}
		if sReply, ok := serverMessage(t, a.server, "INBOX", "Re: Promo thread"); !ok || len(sReply.Flags) != 0 {
			t.Fatalf("server INBOX reply after undo = (ok=%v flags=%v), want empty flags", ok, sReply.Flags)
		}
	})

	t.Run("server without MOVE still sets Seen and clears Flagged in Junk", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableMove: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Copy spam", imap.FlagFlagged)
		})
		msg := a.local(t, "INBOX")["Copy spam"]
		actOnMailResultHTTP(t, a, map[string]any{"action": "spam", "message_ids": []string{msg.ID}})
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		stored, ok := serverMessage(t, a.server, "Junk", "Copy spam")
		if !ok || !slices.Equal(sortedFlags(stored.Flags), []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server Junk without MOVE = (ok=%v flags=%v), want [\\Seen]", ok, stored.Flags)
		}
	})

	t.Run("failed spam move restores local unread and flagged state and Inbox unread count", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Unreachable spam", imap.FlagFlagged)
		})
		msg := a.local(t, "INBOX")["Unreachable spam"]
		// Stop the fake IMAP server so every attempt of the spam move fails.
		_ = a.fake.Close()
		actOnMailResultHTTP(t, a, map[string]any{"action": "spam", "message_ids": []string{msg.ID}})

		// Drive the move job through its final attempt without sleeping by
		// advancing the job's run_at on each queued retry until it fails.
		for {
			select {
			case <-t.Context().Done():
				t.Fatalf("context ended waiting for failed spam move: %v", t.Context().Err())
			case err := <-a.stream.errCh:
				t.Fatalf("SSE stream error: %v", err)
			case frame, ok := <-a.stream.events:
				if !ok {
					t.Fatal("SSE stream closed waiting for failed spam move")
				}
				if frame.Event != sse.EventJobUpdated {
					continue
				}
				var ev sse.JobUpdatedEvent
				if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil || ev.Kind != mail.KindMoveMessages {
					continue
				}
				if ev.Status == "queued" && ev.LastError != nil {
					if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
						`UPDATE jobs SET run_at = ? WHERE id = ? AND status = 'queued'`,
						db.FormatTime(a.f.ti.Clock.Now().UTC()), ev.JobID); err != nil {
						t.Fatal(err)
					}
					a.f.ti.Jobs.Wake()
				}
				if ev.Status == "failed" {
					goto failed
				}
			}
		}
	failed:
		restored, ok := a.local(t, "INBOX")["Unreachable spam"]
		if !ok || restored.ID != msg.ID || restored.IsRead || !restored.IsFlagged {
			t.Fatalf("restored INBOX message = %+v (ok=%v), want ID=%s read=false flagged=true", restored, ok, msg.ID)
		}
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if folders["INBOX"].TotalCount != 1 || folders["INBOX"].UnreadCount != 1 {
			t.Fatalf("INBOX counts after failed spam move = total:%d unread:%d, want 1/1", folders["INBOX"].TotalCount, folders["INBOX"].UnreadCount)
		}
		if folders["Junk"].TotalCount != 0 || folders["Junk"].UnreadCount != 0 {
			t.Fatalf("Junk counts after failed spam move = total:%d unread:%d, want 0/0", folders["Junk"].TotalCount, folders["Junk"].UnreadCount)
		}
	})
}

// TestMailTriageTrashAndMoveHiddenClearsFlagsHTTP checks that moving mail to
// Trash or Spam via Trash or explicit Move marks it read, clears flags and
// pin, restores unread and flagged (without re-pinning) on Undo; moving to
// Archive marks it read by default while preserving flags; and moving to a
// custom folder preserves both unread and flagged by default.
func TestMailTriageTrashAndMoveHiddenClearsFlagsHTTP(t *testing.T) {
	t.Parallel()

	t.Run("trash clears flag, marks read, unpins, and Undo restores read and flag without re-pinning", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Flagged draft note", imap.FlagFlagged)
		})
		msg := a.local(t, "INBOX")["Flagged draft note"]
		actOnMailResultHTTP(t, a, map[string]any{"action": "pin", "message_ids": []string{msg.ID}})
		if pinned := a.local(t, "INBOX")["Flagged draft note"]; pinned.PinnedAt == "" {
			t.Fatalf("expected pinned message before trash, got %+v", pinned)
		}

		res := actOnMailResultHTTP(t, a, map[string]any{
			"action":      "trash",
			"message_ids": []string{msg.ID},
			"folder_id":   a.folders["INBOX"].ID,
		})
		wantMoved := []mail.MovedMessage{{MessageID: msg.ID, FromFolderID: a.folders["INBOX"].ID, WasUnread: true, WasFlagged: true}}
		if !slices.Equal(res.Moved, wantMoved) {
			t.Fatalf("trash moved = %+v, want %+v", res.Moved, wantMoved)
		}

		inTrash, ok := a.local(t, "Trash")["Flagged draft note"]
		if !ok || inTrash.ID != msg.ID || !inTrash.IsRead || inTrash.IsFlagged || inTrash.PinnedAt != "" {
			t.Fatalf("local Trash = %+v (ok=%v), want read=true flagged=false pinned=\"\"", inTrash, ok)
		}
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if folders["INBOX"].UnreadCount != 0 || folders["Trash"].TotalCount != 1 || folders["Trash"].UnreadCount != 0 {
			t.Fatalf("counts after trash: INBOX unread=%d Trash=%d/%d, want 0 and 1/0",
				folders["INBOX"].UnreadCount, folders["Trash"].TotalCount, folders["Trash"].UnreadCount)
		}

		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
		stored, ok := serverMessage(t, a.server, "Trash", "Flagged draft note")
		if !ok || !slices.Equal(sortedFlags(stored.Flags), []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server Trash = (ok=%v flags=%v), want [\\Seen]", ok, stored.Flags)
		}

		// Undo: move back to INBOX, mark_unread, flag.
		actOnMailResultHTTP(t, a, map[string]any{
			"action":                "move",
			"message_ids":           []string{msg.ID},
			"destination_folder_id": a.folders["INBOX"].ID,
		})
		actOnMailResultHTTP(t, a, map[string]any{"action": "mark_unread", "message_ids": []string{msg.ID}})
		actOnMailResultHTTP(t, a, map[string]any{"action": "flag", "message_ids": []string{msg.ID}})
		moveDone, flagDone := false, 0
		for !moveDone || flagDone < 2 {
			select {
			case <-t.Context().Done():
				t.Fatalf("context ended waiting for trash undo move=%v flags=%d: %v", moveDone, flagDone, t.Context().Err())
			case err := <-a.stream.errCh:
				t.Fatalf("SSE stream error: %v", err)
			case frame, ok := <-a.stream.events:
				if !ok {
					t.Fatalf("SSE stream closed waiting for trash undo")
				}
				if frame.Event != sse.EventJobUpdated {
					continue
				}
				var ev sse.JobUpdatedEvent
				if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
					continue
				}
				switch {
				case ev.Kind == mail.KindMoveMessages && ev.Status == "succeeded":
					moveDone = true
				case ev.Kind == mail.KindStoreFlags && ev.Status == "succeeded":
					flagDone++
				case ev.Status == "failed" || ev.Status == "cancelled":
					t.Fatalf("undo job %s (%s) ended with %q: %v", ev.JobID, ev.Kind, ev.Status, ev.LastError)
				}
			}
		}

		restored := a.local(t, "INBOX")["Flagged draft note"]
		if restored.IsRead || !restored.IsFlagged || restored.PinnedAt != "" {
			t.Fatalf("local INBOX after trash undo = %+v, want read=false flagged=true pinned=\"\"", restored)
		}
		stored, ok = serverMessage(t, a.server, "INBOX", "Flagged draft note")
		if !ok || !slices.Equal(sortedFlags(stored.Flags), []imap.Flag{imap.FlagFlagged}) {
			t.Fatalf("server INBOX after trash undo = (ok=%v flags=%v), want [\\Flagged]", ok, stored.Flags)
		}
	})

	t.Run("explicit move to Trash or Spam clears flags and marks read; Archive marks read keeping flag; custom folder preserves both", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Move to Trash", imap.FlagFlagged)
			deliverSubject(t, s, "INBOX", "Move to Junk", imap.FlagSeen, imap.FlagFlagged)
			deliverSubject(t, s, "INBOX", "Move to Archive", imap.FlagFlagged)
			deliverSubject(t, s, "INBOX", "Move to Projects", imap.FlagFlagged)
		})
		inbox := a.local(t, "INBOX")
		toTrash := inbox["Move to Trash"]
		toJunk := inbox["Move to Junk"]
		toArchive := inbox["Move to Archive"]
		toProjects := inbox["Move to Projects"]

		resTrash := actOnMailResultHTTP(t, a, map[string]any{
			"action":                "move",
			"message_ids":           []string{toTrash.ID},
			"destination_folder_id": a.folders["Trash"].ID,
		})
		if want := []mail.MovedMessage{{MessageID: toTrash.ID, FromFolderID: a.folders["INBOX"].ID, WasUnread: true, WasFlagged: true}}; !slices.Equal(resTrash.Moved, want) {
			t.Fatalf("move to Trash moved = %+v, want %+v", resTrash.Moved, want)
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		resJunk := actOnMailResultHTTP(t, a, map[string]any{
			"action":                "move",
			"message_ids":           []string{toJunk.ID},
			"destination_folder_id": a.folders["Junk"].ID,
		})
		if want := []mail.MovedMessage{{MessageID: toJunk.ID, FromFolderID: a.folders["INBOX"].ID, WasUnread: false, WasFlagged: true}}; !slices.Equal(resJunk.Moved, want) {
			t.Fatalf("move to Junk moved = %+v, want %+v", resJunk.Moved, want)
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		resArch := actOnMailResultHTTP(t, a, map[string]any{
			"action":                "move",
			"message_ids":           []string{toArchive.ID},
			"destination_folder_id": a.folders["Archive"].ID,
		})
		if len(resArch.Moved) != 1 || resArch.Moved[0].MessageID != toArchive.ID || resArch.Moved[0].FromFolderID != a.folders["INBOX"].ID || !resArch.Moved[0].WasUnread || !resArch.Moved[0].WasFlagged || resArch.Moved[0].MoveHistoryID <= 0 {
			t.Fatalf("move to Archive moved = %+v, want [{MessageID:%s FromFolderID:%s WasUnread:true WasFlagged:true MoveHistoryID:>0}]", resArch.Moved, toArchive.ID, a.folders["INBOX"].ID)
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		resProj := actOnMailResultHTTP(t, a, map[string]any{
			"action":                "move",
			"message_ids":           []string{toProjects.ID},
			"destination_folder_id": a.folders["Projects"].ID,
		})
		if len(resProj.Moved) != 1 || resProj.Moved[0].MessageID != toProjects.ID || resProj.Moved[0].FromFolderID != a.folders["INBOX"].ID || !resProj.Moved[0].WasUnread || !resProj.Moved[0].WasFlagged || resProj.Moved[0].MoveHistoryID <= 0 {
			t.Fatalf("move to Projects moved = %+v, want [{MessageID:%s FromFolderID:%s WasUnread:true WasFlagged:true MoveHistoryID:>0}]", resProj.Moved, toProjects.ID, a.folders["INBOX"].ID)
		}
		a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

		if m := a.local(t, "Trash")["Move to Trash"]; !m.IsRead || m.IsFlagged {
			t.Fatalf("local Trash = %+v, want read=true flagged=false", m)
		}
		if s, ok := serverMessage(t, a.server, "Trash", "Move to Trash"); !ok || !slices.Equal(sortedFlags(s.Flags), []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server Trash = (ok=%v flags=%v), want [\\Seen]", ok, s.Flags)
		}
		if m := a.local(t, "Junk")["Move to Junk"]; !m.IsRead || m.IsFlagged {
			t.Fatalf("local Junk = %+v, want read=true flagged=false", m)
		}
		if s, ok := serverMessage(t, a.server, "Junk", "Move to Junk"); !ok || !slices.Equal(sortedFlags(s.Flags), []imap.Flag{imap.FlagSeen}) {
			t.Fatalf("server Junk = (ok=%v flags=%v), want [\\Seen]", ok, s.Flags)
		}
		if m := a.local(t, "Archive")["Move to Archive"]; !m.IsRead || !m.IsFlagged {
			t.Fatalf("local Archive = %+v, want read=true flagged=true", m)
		}
		if s, ok := serverMessage(t, a.server, "Archive", "Move to Archive"); !ok || !slices.Equal(sortedFlags(s.Flags), []imap.Flag{imap.FlagFlagged, imap.FlagSeen}) {
			t.Fatalf("server Archive = (ok=%v flags=%v), want [\\Flagged \\Seen]", ok, s.Flags)
		}
		if m := a.local(t, "Projects")["Move to Projects"]; m.IsRead || !m.IsFlagged {
			t.Fatalf("local Projects = %+v, want read=false flagged=true preserved", m)
		}
		if s, ok := serverMessage(t, a.server, "Projects", "Move to Projects"); !ok || !slices.Equal(sortedFlags(s.Flags), []imap.Flag{imap.FlagFlagged}) {
			t.Fatalf("server Projects = (ok=%v flags=%v), want [\\Flagged]", ok, s.Flags)
		}
	})
}
