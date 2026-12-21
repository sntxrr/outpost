//go:build interop

package app_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/mailinterop"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const (
	interopAliceEmail = "alice@example.test"
	interopAlicePass  = "interop-alice-secret"
	interopBobEmail   = "bob@example.test"
	interopBobPass    = "interop-bob-secret"
)

func dovecotSubjects(t *testing.T, d *mailinterop.Dovecot, user, mailbox string) []string {
	t.Helper()
	msgs := d.Messages(t, user, mailbox)
	out := make([]string, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, m.Subject)
	}
	slices.Sort(out)
	return out
}

func dovecotMessageBySubject(t *testing.T, d *mailinterop.Dovecot, user, mailbox, subject string) (mailinterop.StoredMessage, bool) {
	t.Helper()
	for _, m := range d.Messages(t, user, mailbox) {
		if m.Subject == subject {
			return m, true
		}
	}
	return mailinterop.StoredMessage{}, false
}

func assertDovecotNotSeen(t *testing.T, d *mailinterop.Dovecot, user, mailbox string, uid imap.UID) {
	t.Helper()
	for _, m := range d.Messages(t, user, mailbox) {
		if m.UID == uid {
			if slices.Contains(m.Flags, imap.FlagSeen) {
				t.Fatalf("dovecot %s uid=%d has \\Seen (%v), want unread", mailbox, uid, m.Flags)
			}
			return
		}
	}
	t.Fatalf("dovecot %s uid=%d not found", mailbox, uid)
}

// stripMailpitTraceHeaders removes Mailpit's prepended synthetic Bcc,
// Return-Path, and Received trace block so assertions check only the headers
// and body Outpost sent in SMTP DATA.
func stripMailpitTraceHeaders(raw string) string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	i := 0
	for i < len(lines) {
		line := lines[i]
		if line == "" {
			break
		}
		lower := strings.ToLower(line)
		if strings.HasPrefix(lower, "bcc:") || strings.HasPrefix(lower, "return-path:") || strings.HasPrefix(lower, "received:") {
			i++
			for i < len(lines) && (strings.HasPrefix(lines[i], " ") || strings.HasPrefix(lines[i], "\t")) {
				i++
			}
			continue
		}
		break
	}
	return strings.Join(lines[i:], "\n")
}

func createInteropIMAPAccount(t *testing.T, f isolationFixture, withSMTP bool) mail.MailAccountResource {
	t.Helper()
	payload := map[string]any{
		"name":          "Dovecot Interop",
		"email":         interopAliceEmail,
		"imap_host":     mailinterop.DefaultIMAPHost,
		"imap_port":     993,
		"imap_security": mail.SecurityTLS,
		"imap_username": interopAliceEmail,
		"imap_password": interopAlicePass,
	}
	if withSMTP {
		payload["smtp_host"] = mailinterop.DefaultSMTPHost
		payload["smtp_port"] = 587
		payload["smtp_security"] = mail.SecurityStartTLS
		payload["smtp_username"] = interopAliceEmail
		payload["smtp_password"] = interopAlicePass
	}
	return createMailAccountHTTP(t, f, f.aliceCookie, payload)
}

// TestInteropMailSyncIdleAndTriage exercises first sync, special-use folder
// detection, incremental sync (QRESYNC/CONDSTORE), live IDLE delivery, flag
// write-back, UID MOVE write-back, and permanent delete against real Dovecot.
func TestInteropMailSyncIdleAndTriage(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, false)
	d := stack.Dovecot

	// Seed initial messages before Outpost connects.
	uidKeep := d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Keep me", "First inbox message.", localCopyRecent, ""),
		localCopyRecent)
	uidInboxExpunge := d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Vanish via IDLE", "Will be expunged while IDLE watches INBOX.", localCopyRecent, ""),
		localCopyRecent)
	uidArchKeep := d.AppendMessage(t, interopAliceEmail, "Archive",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Already archived", "Archived before Outpost synced.", localCopyRecent, ""),
		localCopyRecent, imap.FlagSeen)
	uidArchExpunge := d.AppendMessage(t, interopAliceEmail, "Archive",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Remove remotely", "Will be expunged by another device.", localCopyRecent, ""),
		localCopyRecent, imap.FlagSeen)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, false)

	// 1. First sync discovers RFC 6154 SPECIAL-USE folders and imports seeded mail.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	wantRoles := map[string]string{
		"INBOX":   mail.RoleInbox,
		"Sent":    mail.RoleSent,
		"Drafts":  mail.RoleDrafts,
		"Archive": mail.RoleArchive,
		"Trash":   mail.RoleTrash,
		"Junk":    mail.RoleSpam,
	}
	for name, role := range wantRoles {
		got, ok := folders[name]
		if !ok {
			t.Fatalf("missing Dovecot folder %q in %v", name, folderIDs(folders))
		}
		if got.Role != role {
			t.Fatalf("folder %q role = %q, want %q", name, got.Role, role)
		}
	}
	inbox := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	if len(inbox) != 2 || inbox["Keep me"].ID == "" || inbox["Vanish via IDLE"].ID == "" {
		t.Fatalf("first sync INBOX = %v, want Keep me and Vanish via IDLE", inbox)
	}
	archive := subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)
	if len(archive) != 2 || archive["Already archived"].ID == "" || archive["Remove remotely"].ID == "" {
		t.Fatalf("first sync Archive = %v, want Already archived and Remove remotely", archive)
	}
	folderModSeq := func(folderID string) int64 {
		t.Helper()
		var ms int64
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
			`SELECT highest_modseq FROM mail_folders WHERE id = ?`, folderID).Scan(&ms); err != nil {
			t.Fatalf("query highest_modseq for %s: %v", folderID, err)
		}
		return ms
	}
	beforeArchiveModSeq := folderModSeq(folders["Archive"].ID)
	if beforeArchiveModSeq <= 0 {
		t.Fatalf("Archive highest_modseq after first sync = %d, want > 0 (CONDSTORE/QRESYNC)", beforeArchiveModSeq)
	}

	// 2. Incremental sync (QRESYNC/CONDSTORE): another device adds a message,
	// stars Already archived, and expunges Remove remotely in Archive (outside
	// INBOX so IDLE cannot race the manual sync).
	d.AppendMessage(t, interopAliceEmail, "Archive",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Incremental note", "Arrived for incremental sync.", localCopyRecent, ""),
		localCopyRecent, imap.FlagSeen)
	d.SetFlags(t, interopAliceEmail, "Archive", uidArchKeep, imap.StoreFlagsAdd, imap.FlagFlagged)
	d.Expunge(t, interopAliceEmail, "Archive", uidArchExpunge)

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if afterArchiveModSeq := folderModSeq(folders["Archive"].ID); afterArchiveModSeq <= beforeArchiveModSeq {
		t.Fatalf("Archive highest_modseq did not advance on incremental sync: before=%d after=%d", beforeArchiveModSeq, afterArchiveModSeq)
	}
	archive = subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)
	if len(archive) != 2 || archive["Already archived"].ID == "" || archive["Incremental note"].ID == "" {
		t.Fatalf("after incremental sync Archive = %v, want Already archived and Incremental note", archive)
	}
	if !archive["Already archived"].IsFlagged {
		t.Fatalf("Already archived should be flagged after remote \\Flagged: %+v", archive["Already archived"])
	}
	if _, ok := archive["Remove remotely"]; ok {
		t.Fatal("expunged message still present in Outpost Archive")
	}

	// Repeat sync with no changes keeps exact IDs and creates no duplicates.
	archKeepID := archive["Already archived"].ID
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	archive = subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)
	if len(archive) != 2 || archive["Already archived"].ID != archKeepID {
		t.Fatalf("repeat sync changed Archive = %v", archive)
	}

	// 3. Live IDLE delivery on INBOX (EXISTS, flag change, and EXPUNGE) without
	// any manual sync trigger or clock advance.
	d.WaitIMAPSession(t, interopAliceEmail)
	uidLive := d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Alerts <alerts@studio.example>", interopAliceEmail, "Live IDLE arrival", "Pushed by Dovecot IDLE.", localCopyRecent, ""),
		localCopyRecent)
	waitInboxCounts := func(total, unread int64) {
		t.Helper()
		stream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
			if ev.AccountID != acct.ID {
				return false
			}
			for _, fc := range ev.Folders {
				if fc.FolderID == folders["INBOX"].ID && fc.TotalCount == total && fc.UnreadCount == unread {
					return true
				}
			}
			return false
		})
	}
	waitInboxCounts(3, 3)
	inbox = subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	liveMsg, ok := inbox["Live IDLE arrival"]
	if !ok || liveMsg.UID != int64(uidLive) {
		t.Fatalf("IDLE message uid=%d not synced into INBOX: %v", uidLive, inbox)
	}

	// Remote \Seen flag change and remote expunge arrive live via IDLE too.
	d.SetFlags(t, interopAliceEmail, "INBOX", uidKeep, imap.StoreFlagsAdd, imap.FlagSeen)
	waitInboxCounts(3, 2)
	d.Expunge(t, interopAliceEmail, "INBOX", uidInboxExpunge)
	waitInboxCounts(2, 1)

	// 4. Flag write-back: mark Live IDLE arrival read and star it, then verify
	// directly on Dovecot.
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "mark_read",
		"message_ids": []string{liveMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")

	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "flag",
		"message_ids": []string{liveMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")

	storedLive, ok := dovecotMessageBySubject(t, d, interopAliceEmail, "INBOX", "Live IDLE arrival")
	if !ok {
		t.Fatal("Live IDLE arrival missing on Dovecot after flag write-back")
	}
	if !slices.Contains(storedLive.Flags, imap.FlagSeen) || !slices.Contains(storedLive.Flags, imap.FlagFlagged) {
		t.Fatalf("Dovecot flags for Live IDLE arrival = %v, want \\Seen and \\Flagged", storedLive.Flags)
	}

	// 5. Move write-back: archive Keep me (UID MOVE to Archive), move Live IDLE
	// arrival to Trash, then permanently delete it from Trash.
	keepMsg := inbox["Keep me"]
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "archive",
		"message_ids": []string{keepMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

	if got := dovecotSubjects(t, d, interopAliceEmail, "Archive"); !slices.Equal(got, []string{"Already archived", "Incremental note", "Keep me"}) {
		t.Fatalf("Dovecot Archive = %v, want [Already archived, Incremental note, Keep me]", got)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "INBOX"); !slices.Equal(got, []string{"Live IDLE arrival"}) {
		t.Fatalf("Dovecot INBOX after archive = %v, want [Live IDLE arrival]", got)
	}

	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "trash",
		"message_ids": []string{liveMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	})
	stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
	if got := dovecotSubjects(t, d, interopAliceEmail, "Trash"); !slices.Equal(got, []string{"Live IDLE arrival"}) {
		t.Fatalf("Dovecot Trash = %v, want [Live IDLE arrival]", got)
	}

	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "delete",
		"message_ids": []string{liveMsg.ID},
		"folder_id":   folders["Trash"].ID,
	})
	stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
	if got := dovecotSubjects(t, d, interopAliceEmail, "Trash"); len(got) != 0 {
		t.Fatalf("Dovecot Trash after delete = %v, want empty", got)
	}

	// Follow-up sync confirms Archived message keeps its Outpost ID without duplication.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	archive = subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)
	if len(archive) != 3 || archive["Keep me"].ID != keepMsg.ID {
		t.Fatalf("Archive after follow-up sync = %v, want Keep me under %s", archive, keepMsg.ID)
	}
}

// TestInteropMailSpamMarksRead verifies against real Dovecot that moving
// unread, flagged messages to Spam or Trash sets \Seen and clears \Flagged on
// Dovecot, keeps Junk/Trash unread counts at 0, and that Undo puts them back in
// INBOX with \Flagged restored and \Seen cleared.
func TestInteropMailSpamMarksRead(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, false)
	d := stack.Dovecot

	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Promo <promo@spam.example>", interopAliceEmail, "Free sailboat", "Claim your prize today.", localCopyRecent, ""),
		localCopyRecent, imap.FlagFlagged)
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Billing <billing@shop.example>", interopAliceEmail, "Old receipt", "Receipt archive.", localCopyRecent, ""),
		localCopyRecent, imap.FlagFlagged)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, false)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inbox := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	spamMsg, ok := inbox["Free sailboat"]
	if !ok || spamMsg.IsRead || !spamMsg.IsFlagged {
		t.Fatalf("initial INBOX Free sailboat = %+v (ok=%v), want unread and flagged", spamMsg, ok)
	}
	trashMsg, ok := inbox["Old receipt"]
	if !ok || trashMsg.IsRead || !trashMsg.IsFlagged {
		t.Fatalf("initial INBOX Old receipt = %+v (ok=%v), want unread and flagged", trashMsg, ok)
	}

	// Mark spam: moves to Junk, marks read, and clears \Flagged locally and on Dovecot.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, map[string]any{
		"action":      "spam",
		"message_ids": []string{spamMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var spamRes mail.MailMessageActionResult
	if err := json.Unmarshal(raw, &spamRes); err != nil {
		t.Fatal(err)
	}
	if len(spamRes.Moved) != 1 || !spamRes.Moved[0].WasUnread || !spamRes.Moved[0].WasFlagged || spamRes.Moved[0].FromFolderID != folders["INBOX"].ID {
		t.Fatalf("spam moved = %+v, want WasUnread=true WasFlagged=true from INBOX", spamRes.Moved)
	}
	stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

	storedJunk, ok := dovecotMessageBySubject(t, d, interopAliceEmail, "Junk", "Free sailboat")
	if !ok {
		t.Fatal("Free sailboat missing in Dovecot Junk after spam action")
	}
	if !slices.Contains(storedJunk.Flags, imap.FlagSeen) || slices.Contains(storedJunk.Flags, imap.FlagFlagged) {
		t.Fatalf("Dovecot Junk flags = %v, want \\Seen without \\Flagged", storedJunk.Flags)
	}

	// Trash: moves to Trash, marks read, and clears \Flagged locally and on Dovecot.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, map[string]any{
		"action":      "trash",
		"message_ids": []string{trashMsg.ID},
		"folder_id":   folders["INBOX"].ID,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var trashRes mail.MailMessageActionResult
	if err := json.Unmarshal(raw, &trashRes); err != nil {
		t.Fatal(err)
	}
	if len(trashRes.Moved) != 1 || !trashRes.Moved[0].WasUnread || !trashRes.Moved[0].WasFlagged || trashRes.Moved[0].FromFolderID != folders["INBOX"].ID {
		t.Fatalf("trash moved = %+v, want WasUnread=true WasFlagged=true from INBOX", trashRes.Moved)
	}
	stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")

	storedTrash, ok := dovecotMessageBySubject(t, d, interopAliceEmail, "Trash", "Old receipt")
	if !ok {
		t.Fatal("Old receipt missing in Dovecot Trash after trash action")
	}
	if !slices.Contains(storedTrash.Flags, imap.FlagSeen) || slices.Contains(storedTrash.Flags, imap.FlagFlagged) {
		t.Fatalf("Dovecot Trash flags = %v, want \\Seen without \\Flagged", storedTrash.Flags)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "INBOX"); len(got) != 0 {
		t.Fatalf("Dovecot INBOX after spam+trash = %v, want empty", got)
	}

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if folders["Junk"].TotalCount != 1 || folders["Junk"].UnreadCount != 0 {
		t.Fatalf("Junk counts after sync = %d/%d, want 1/0", folders["Junk"].TotalCount, folders["Junk"].UnreadCount)
	}
	if folders["Trash"].TotalCount != 1 || folders["Trash"].UnreadCount != 0 {
		t.Fatalf("Trash counts after sync = %d/%d, want 1/0", folders["Trash"].TotalCount, folders["Trash"].UnreadCount)
	}
	junkMsgs := subjectsInFolder(t, f, f.aliceCookie, folders["Junk"].ID)
	if !junkMsgs["Free sailboat"].IsRead || junkMsgs["Free sailboat"].IsFlagged || junkMsgs["Free sailboat"].ID != spamMsg.ID {
		t.Fatalf("Junk message after sync = %+v, want read+unflagged under %s", junkMsgs["Free sailboat"], spamMsg.ID)
	}
	trashMsgs := subjectsInFolder(t, f, f.aliceCookie, folders["Trash"].ID)
	if !trashMsgs["Old receipt"].IsRead || trashMsgs["Old receipt"].IsFlagged || trashMsgs["Old receipt"].ID != trashMsg.ID {
		t.Fatalf("Trash message after sync = %+v, want read+unflagged under %s", trashMsgs["Old receipt"], trashMsg.ID)
	}

	// Undo both: move back to INBOX and restore unread + flagged on Dovecot.
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":                "move",
		"message_ids":           []string{spamMsg.ID, trashMsg.ID},
		"destination_folder_id": folders["INBOX"].ID,
	})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "mark_unread",
		"message_ids": []string{spamMsg.ID, trashMsg.ID},
	})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
		"action":      "flag",
		"message_ids": []string{spamMsg.ID, trashMsg.ID},
	})
	// Moving from two source folders (Junk and Trash) enqueues two move jobs,
	// plus two store_flags jobs (mark_unread and flag).
	moveDone, flagDone := 0, 0
	for moveDone < 2 || flagDone < 2 {
		select {
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for undo moves=%d store_flags=%d: %v", moveDone, flagDone, t.Context().Err())
		case err := <-stream.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatalf("SSE stream closed waiting for undo moves=%d store_flags=%d", moveDone, flagDone)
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
				moveDone++
			case ev.Kind == mail.KindStoreFlags && ev.Status == "succeeded":
				flagDone++
			case ev.Status == "failed" || ev.Status == "cancelled":
				t.Fatalf("undo job %s (%s) ended with %q: %v", ev.JobID, ev.Kind, ev.Status, ev.LastError)
			}
		}
	}

	for _, subject := range []string{"Free sailboat", "Old receipt"} {
		storedInbox, ok := dovecotMessageBySubject(t, d, interopAliceEmail, "INBOX", subject)
		if !ok {
			t.Fatalf("%q missing in Dovecot INBOX after undo", subject)
		}
		if slices.Contains(storedInbox.Flags, imap.FlagSeen) || !slices.Contains(storedInbox.Flags, imap.FlagFlagged) {
			t.Fatalf("Dovecot INBOX %q flags after undo = %v, want \\Flagged without \\Seen", subject, storedInbox.Flags)
		}
	}
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if folders["INBOX"].TotalCount != 2 || folders["INBOX"].UnreadCount != 2 {
		t.Fatalf("INBOX counts after undo = %d/%d, want 2/2", folders["INBOX"].TotalCount, folders["INBOX"].UnreadCount)
	}
}

// TestInteropMailFoldersManage exercises creating, renaming (with messages and
// nested children), refusing non-empty deletes, and deleting empty folders
// against real Dovecot.
func TestInteropMailFoldersManage(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, false)
	d := stack.Dovecot
	d.CreateMailbox(t, interopAliceEmail, "R&D")
	d.AppendMessage(t, interopAliceEmail, "R&D",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Ampersand folder note", "Inside R&D.", localCopyRecent, ""),
		localCopyRecent)
	d.CreateMailbox(t, interopAliceEmail, "Projects")
	d.CreateMailbox(t, interopAliceEmail, "Projects/Outpost")
	d.AppendMessage(t, interopAliceEmail, "Projects",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Kickoff notes", "Project kickoff.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "Projects/Outpost",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Roadmap", "Phase 3 roadmap.", localCopyRecent, ""),
		localCopyRecent)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, false)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if _, ok := folders["R&D"]; !ok {
		t.Fatalf("existing R&D folder missing after sync: %v", folderIDs(folders))
	}
	if got := subjectsInFolder(t, f, f.aliceCookie, folders["R&D"].ID); len(got) != 1 || got["Ampersand folder note"].ID == "" {
		t.Fatalf("R&D messages = %v, want Ampersand folder note", got)
	}

	req := func(method, path string, body any, wantStatus int, wantCode string) []byte {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, method, path, body, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, wantStatus, wantCode)
		return raw
	}

	// 1. Create top-level folder (with both non-ASCII and '&') and nested child.
	const topName = "Reçus & Café 2026"
	var top mail.MailFolderResource
	if err := json.Unmarshal(req(http.MethodPost, mailFoldersManagePath, map[string]any{
		"account_id": acct.ID,
		"name":       topName,
	}, http.StatusCreated, ""), &top); err != nil {
		t.Fatal(err)
	}
	var child mail.MailFolderResource
	if err := json.Unmarshal(req(http.MethodPost, mailFoldersManagePath, map[string]any{
		"account_id":       acct.ID,
		"name":             "Q4",
		"parent_folder_id": folders["Projects"].ID,
	}, http.StatusCreated, ""), &child); err != nil {
		t.Fatal(err)
	}
	if child.IMAPName != "Projects/Q4" || child.ParentID != folders["Projects"].ID {
		t.Fatalf("created child = %+v, want Projects/Q4", child)
	}
	boxes := d.Mailboxes(t, interopAliceEmail)
	if !slices.Contains(boxes, topName) || !slices.Contains(boxes, "Projects/Q4") {
		t.Fatalf("Dovecot mailboxes = %v, want %q and Projects/Q4", boxes, topName)
	}

	// Follow-up sync preserves created folder IDs.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if folders[topName].ID != top.ID || folders["Projects/Q4"].ID != child.ID {
		t.Fatalf("after sync folder IDs changed: %v", folderIDs(folders))
	}

	// 2. Rename Projects -> Clients; messages and children stay intact.
	projectsID := folders["Projects"].ID
	outpostID := folders["Projects/Outpost"].ID
	kickoffID := subjectsInFolder(t, f, f.aliceCookie, projectsID)["Kickoff notes"].ID
	roadmapID := subjectsInFolder(t, f, f.aliceCookie, outpostID)["Roadmap"].ID

	req(http.MethodPatch, mailFoldersManagePath+"/"+projectsID, map[string]any{"name": "Clients"}, http.StatusOK, "")
	boxes = d.Mailboxes(t, interopAliceEmail)
	for _, want := range []string{"Clients", "Clients/Outpost", "Clients/Q4"} {
		if !slices.Contains(boxes, want) {
			t.Fatalf("Dovecot mailboxes after rename = %v, missing %q", boxes, want)
		}
	}
	if slices.Contains(boxes, "Projects") || slices.Contains(boxes, "Projects/Outpost") {
		t.Fatalf("Dovecot still has old Projects mailboxes: %v", boxes)
	}

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if folders["Clients"].ID != projectsID || folders["Clients/Outpost"].ID != outpostID || folders["Clients/Q4"].ID != child.ID {
		t.Fatalf("after rename + sync folder IDs = %v", folderIDs(folders))
	}
	if got := subjectsInFolder(t, f, f.aliceCookie, projectsID); len(got) != 1 || got["Kickoff notes"].ID != kickoffID {
		t.Fatalf("Clients messages after rename + sync = %v, want Kickoff notes (%s)", got, kickoffID)
	}
	if got := subjectsInFolder(t, f, f.aliceCookie, outpostID); len(got) != 1 || got["Roadmap"].ID != roadmapID {
		t.Fatalf("Clients/Outpost messages after rename + sync = %v, want Roadmap (%s)", got, roadmapID)
	}

	// 3. Delete refuses folders with children or messages, and removes empty ones.
	req(http.MethodDelete, mailFoldersManagePath+"/"+projectsID, nil, http.StatusConflict, "folder_has_children")
	req(http.MethodDelete, mailFoldersManagePath+"/"+outpostID, nil, http.StatusConflict, "folder_not_empty")
	req(http.MethodDelete, mailFoldersManagePath+"/"+child.ID, nil, http.StatusNoContent, "")
	req(http.MethodDelete, mailFoldersManagePath+"/"+top.ID, nil, http.StatusNoContent, "")

	boxes = d.Mailboxes(t, interopAliceEmail)
	if slices.Contains(boxes, "Clients/Q4") || slices.Contains(boxes, topName) {
		t.Fatalf("deleted folders still present on Dovecot: %v", boxes)
	}

	// 4. Remote folder create, rename, and delete made by another client on
	// Dovecot are reflected by account sync.
	d.CreateMailbox(t, interopAliceEmail, "PhoneFolder")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if _, ok := folders["PhoneFolder"]; !ok {
		t.Fatalf("remotely created PhoneFolder missing after sync: %v", folderIDs(folders))
	}

	d.RenameMailbox(t, interopAliceEmail, "PhoneFolder", "PhoneRenamed")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if _, ok := folders["PhoneRenamed"]; !ok {
		t.Fatalf("remotely renamed PhoneRenamed missing after sync: %v", folderIDs(folders))
	}
	if _, ok := folders["PhoneFolder"]; ok {
		t.Fatalf("old PhoneFolder still listed after remote rename: %v", folderIDs(folders))
	}

	d.DeleteMailbox(t, interopAliceEmail, "PhoneRenamed")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if _, ok := folders["PhoneRenamed"]; ok {
		t.Fatalf("remotely deleted PhoneRenamed still listed after sync: %v", folderIDs(folders))
	}
}

// TestInteropMailDraftsAndSend exercises drafts sync (create, update, discard,
// remote draft import) and SMTP submission with Sent append and remote draft
// cleanup against real Dovecot + Mailpit.
func TestInteropMailDraftsAndSend(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, true)
	d := stack.Dovecot
	mp := stack.Mailpit

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, true)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Set Undo Send delay to 0 so sends submit right away.
	setUndo := func(seconds int) {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		prefs := decodeIsolation[struct {
			ETag string `json:"etag"`
		}](t, raw)
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = prefs.ETag
		resp, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences",
			map[string]any{"mail_undo_send_seconds": seconds}, f.aliceCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
	}
	setUndo(0)

	headers := func(extra ...string) map[string]string {
		h := sameOriginHeaders(f.ti)
		for i := 0; i+1 < len(extra); i += 2 {
			h[extra[i]] = extra[i+1]
		}
		return h
	}
	createDraft := func(body map[string]any) mail.MailDraftResource {
		t.Helper()
		payload := map[string]any{"account_id": acct.ID}
		maps.Copy(payload, body)
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, payload, f.aliceCookie, headers())
		assertAccountStatus(t, resp, raw, http.StatusCreated, "")
		return decodeIsolation[mail.MailDraftResource](t, raw)
	}
	saveDraft := func(dr mail.MailDraftResource, body map[string]any) mail.MailDraftResource {
		t.Helper()
		payload := map[string]any{"account_id": dr.AccountID}
		maps.Copy(payload, body)
		resp, raw := doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+dr.ID, payload, f.aliceCookie, headers("If-Match", dr.ETag))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		return decodeIsolation[mail.MailDraftResource](t, raw)
	}
	syncDrafts := func() {
		t.Helper()
		f.ti.Clock.Advance(mail.DraftSyncDebounce)
		stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")
	}

	// 1. Draft create & update sync to Dovecot Drafts (replacing previous copy).
	dr := createDraft(map[string]any{
		"to":        []map[string]string{{"name": "Bob", "address": interopBobEmail}},
		"bcc":       []map[string]string{{"address": "carol@example.test"}},
		"subject":   "Harbour plan v1",
		"body_html": "<p>Bring the compass.</p>",
	})
	syncDrafts()
	remoteDrafts := d.Messages(t, interopAliceEmail, "Drafts")
	if len(remoteDrafts) != 1 {
		t.Fatalf("Dovecot Drafts count = %d, want 1", len(remoteDrafts))
	}
	if !slices.Contains(remoteDrafts[0].Flags, imap.FlagDraft) {
		t.Fatalf("Dovecot draft flags = %v, want \\Draft", remoteDrafts[0].Flags)
	}
	firstUID := remoteDrafts[0].UID
	if !strings.Contains(string(remoteDrafts[0].Raw), "Harbour plan v1") || !strings.Contains(string(remoteDrafts[0].Raw), "carol@example.test") {
		t.Fatalf("Dovecot draft missing expected subject/Bcc:\n%s", remoteDrafts[0].Raw)
	}

	dr = saveDraft(dr, map[string]any{
		"to":        []map[string]string{{"name": "Bob", "address": interopBobEmail}},
		"bcc":       []map[string]string{{"address": "carol@example.test"}},
		"subject":   "Harbour plan final",
		"body_html": "<p>Bring the compass and charts.</p>",
	})
	syncDrafts()
	remoteDrafts = d.Messages(t, interopAliceEmail, "Drafts")
	if len(remoteDrafts) != 1 || remoteDrafts[0].UID == firstUID {
		t.Fatalf("Dovecot Drafts after update = %+v (firstUID=%d), want 1 replaced draft", remoteDrafts, firstUID)
	}
	if !strings.Contains(string(remoteDrafts[0].Raw), "Harbour plan final") || !strings.Contains(string(remoteDrafts[0].Raw), "compass and charts") {
		t.Fatalf("Dovecot updated draft body mismatch:\n%s", remoteDrafts[0].Raw)
	}

	// Account sync recognises Outpost's own draft and does not duplicate it.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	assertDraftsView(t, f, f.aliceCookie, "draft", dr.ID)

	// 2. Send the draft via Mailpit SMTP (STARTTLS + AUTH) with Sent append to
	// Dovecot and remote draft removal.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+dr.ID+"/send", nil, f.aliceCookie, headers())
	assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
	outbox := decodeIsolation[mail.MailOutboxResource](t, raw)
	stream.waitJob(t, "", mail.KindSendMessage, "succeeded")

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath+"/"+outbox.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	gotOutbox := decodeIsolation[mail.MailOutboxResource](t, raw)
	if gotOutbox.Status != mail.OutboxSent || gotOutbox.SentCopy != mail.SentCopyAppended {
		t.Fatalf("outbox after send = %+v, want status=sent sent_copy=appended", gotOutbox)
	}

	// Verify Mailpit received the submitted message with To + Bcc envelope,
	// authenticated username, and no Bcc header leaked into raw RFC 5322 bytes.
	submitted := mp.Messages(t)
	if len(submitted) != 1 {
		t.Fatalf("Mailpit captured %d messages, want 1", len(submitted))
	}
	if submitted[0].From.Address != interopAliceEmail || submitted[0].Subject != "Harbour plan final" || submitted[0].Username != interopAliceEmail {
		t.Fatalf("Mailpit message = %+v", submitted[0])
	}
	if len(submitted[0].To) != 1 || submitted[0].To[0].Address != interopBobEmail {
		t.Fatalf("Mailpit To = %+v, want [%s]", submitted[0].To, interopBobEmail)
	}
	if len(submitted[0].Bcc) != 1 || submitted[0].Bcc[0].Address != "carol@example.test" {
		t.Fatalf("Mailpit Bcc = %+v, want [carol@example.test]", submitted[0].Bcc)
	}
	rawSubmitted := mp.RawMessage(t, submitted[0].ID)
	if !strings.Contains(rawSubmitted, "compass and charts") {
		t.Fatalf("Mailpit raw message missing body:\n%s", rawSubmitted)
	}
	// Mailpit prepends a synthetic Bcc header above its own Return-Path/Received
	// trace headers from the SMTP RCPT TO envelope; strip those leading trace
	// headers so we inspect the exact RFC 5322 message Outpost submitted.
	afterTrace := stripMailpitTraceHeaders(rawSubmitted)
	if strings.Contains(strings.ToLower(afterTrace), "bcc:") || strings.Contains(afterTrace, "carol@example.test") {
		t.Fatalf("submitted RFC 5322 message leaked Bcc header:\n%s", afterTrace)
	}

	// Verify Dovecot Sent has the appended copy with \Seen and no Bcc header.
	sentMsgs := d.Messages(t, interopAliceEmail, "Sent")
	if len(sentMsgs) != 1 {
		t.Fatalf("Dovecot Sent has %d messages, want 1", len(sentMsgs))
	}
	if !slices.Contains(sentMsgs[0].Flags, imap.FlagSeen) {
		t.Fatalf("Dovecot Sent flags = %v, want \\Seen", sentMsgs[0].Flags)
	}
	if sentMsgs[0].Subject != "Harbour plan final" || !strings.Contains(string(sentMsgs[0].Raw), "compass and charts") {
		t.Fatalf("Dovecot Sent copy = %+v", sentMsgs[0])
	}
	if strings.Contains(string(sentMsgs[0].Raw), "carol@example.test") {
		t.Fatalf("Dovecot Sent copy leaked Bcc:\n%s", sentMsgs[0].Raw)
	}

	// Verify Dovecot Drafts is now empty (remote draft cleaned up on send).
	if remaining := d.Messages(t, interopAliceEmail, "Drafts"); len(remaining) != 0 {
		t.Fatalf("Dovecot Drafts still holds %d message(s) after send", len(remaining))
	}

	// Follow-up sync keeps exactly 1 copy of the sent message in Outpost.
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if n := countMessagesWithSubject(t, f, wsID, "Harbour plan final"); n != 1 {
		t.Fatalf("Sent message stored %d times after sync, want 1", n)
	}

	// 3. Discard removes a synced draft from Dovecot Drafts.
	dr2 := createDraft(map[string]any{
		"subject":   "Discard me",
		"body_html": "<p>Never mind.</p>",
	})
	syncDrafts()
	if n := len(d.Messages(t, interopAliceEmail, "Drafts")); n != 1 {
		t.Fatalf("Dovecot Drafts before discard = %d, want 1", n)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailDraftsPath+"/"+dr2.ID, nil, f.aliceCookie, headers("If-Match", dr2.ETag))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")
	if n := len(d.Messages(t, interopAliceEmail, "Drafts")); n != 0 {
		t.Fatalf("Dovecot Drafts after discard = %d, want 0", n)
	}

	// 4. A remote draft created on Dovecot by another client (plus one with an
	// attachment) and a synced Outpost draft can all be bulk-discarded together.
	d.AppendMessage(t, interopAliceEmail, "Drafts",
		mailinterop.SeedMessage(interopAliceEmail, interopBobEmail, "Phone draft", "Started on phone.", localCopyRecent, ""),
		localCopyRecent, imap.FlagDraft, imap.FlagSeen)
	attDraftRaw := []byte("From: " + interopAliceEmail + "\r\nTo: " + interopBobEmail + "\r\nSubject: Phone draft with attachment\r\n" +
		"Date: " + localCopyRecent.Format(time.RFC1123Z) + "\r\nMessage-ID: <interop-att-draft@example.test>\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=interopb\r\n\r\n" +
		"--interopb\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHas file.\r\n" +
		"--interopb\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"deck.pdf\"\r\n" +
		"Content-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQ=\r\n--interopb--\r\n")
	d.AppendMessage(t, interopAliceEmail, "Drafts", attDraftRaw, localCopyRecent, imap.FlagDraft, imap.FlagSeen)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	dr3 := createDraft(map[string]any{
		"subject":   "Bulk discard local",
		"body_html": "<p>Drop me too.</p>",
	})
	syncDrafts()

	viewPage := draftsViewHTTP(t, f, f.aliceCookie)
	if viewPage.TotalCount != 3 || len(viewPage.Items) != 3 {
		t.Fatalf("Drafts view before bulk discard = %+v, want 3 items", viewPage)
	}
	var msgIDs []string
	for _, it := range viewPage.Items {
		if it.Kind == "message" {
			msgIDs = append(msgIDs, it.ID)
		}
	}
	if len(msgIDs) != 2 {
		t.Fatalf("remote draft message IDs = %v, want 2", msgIDs)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/discard", map[string]any{
		"draft_ids":   []string{dr3.ID},
		"message_ids": msgIDs,
	}, f.aliceCookie, headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	discardRes := decodeIsolation[mail.DiscardMailDraftsResult](t, raw)
	if discardRes.DeletedCount != 3 {
		t.Fatalf("bulk discard result = %+v, want deleted=3", discardRes)
	}
	stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")
	if got := dovecotSubjects(t, d, interopAliceEmail, "Drafts"); len(got) != 0 {
		t.Fatalf("Dovecot Drafts after bulk discard = %v, want empty", got)
	}
	if page := draftsViewHTTP(t, f, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after bulk discard = %+v, want empty", page)
	}
}

// TestInteropMailPOP3Retention exercises POP3 download into local folders and
// keep, days, and immediate server retention against real Dovecot POP3S.
func TestInteropMailPOP3Retention(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopBobEmail: interopBobPass}, false)
	d := stack.Dovecot

	// Seed two messages into Bob's Dovecot INBOX (which Dovecot serves over POP3).
	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopBobEmail, "Harbour schedule", "The quokka ferry leaves at noon.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopBobEmail, "Lighthouse rota", "The quokka ferry returns at dusk.", localCopyRecent, ""),
		localCopyRecent)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Dovecot POP3",
		"email":         interopBobEmail,
		"imap_host":     mailinterop.DefaultPOP3Host,
		"imap_port":     995,
		"imap_security": mail.SecurityTLS,
		"imap_username": interopBobEmail,
		"imap_password": interopBobPass,
	})
	if acct.Protocol != "pop3" || acct.POP3 == nil || acct.POP3.Retention != "keep" {
		t.Fatalf("new POP3 account = %+v, want protocol=pop3 retention=keep", acct)
	}

	// 1. Default keep retention downloads mail and leaves it on Dovecot.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	assertSearchSubjects(t, f, f.aliceCookie, "quokka", "Harbour schedule", "Lighthouse rota")
	if uidls := d.POP3UIDLs(t, interopBobEmail); len(uidls) != 2 {
		t.Fatalf("Dovecot POP3 UIDLs after keep sync = %v, want 2 left on server", uidls)
	}

	patchPOP3 := func(etag string, retention string, days int) mail.MailAccountResource {
		t.Helper()
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = etag
		resp, raw := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID+"/pop3", map[string]any{
			"retention":             retention,
			"retention_days":        days,
			"delete_on_empty_trash": false,
		}, f.aliceCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		return decodeIsolation[mail.MailAccountResource](t, raw)
	}

	// 2. Days retention keeps mail before the cutoff and deletes it after.
	acct = patchPOP3(acct.ETag, "days", 7)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if uidls := d.POP3UIDLs(t, interopBobEmail); len(uidls) != 2 {
		t.Fatalf("Dovecot POP3 UIDLs before 7-day cutoff = %v, want 2", uidls)
	}

	f.ti.Clock.Advance(8 * 24 * time.Hour)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if uidls := d.POP3UIDLs(t, interopBobEmail); len(uidls) != 0 {
		t.Fatalf("Dovecot POP3 UIDLs after 8 days = %v, want 0", uidls)
	}
	// Local copies remain searchable in Outpost.
	assertSearchSubjects(t, f, f.aliceCookie, "quokka", "Harbour schedule", "Lighthouse rota")

	// 3. Immediate retention downloads a new message and deletes it in the same session.
	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopBobEmail, "Tide chart", "The quokka pier is clear.", localCopyRecent, ""),
		localCopyRecent)
	acct = patchPOP3(acct.ETag, "immediate", 30)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if uidls := d.POP3UIDLs(t, interopBobEmail); len(uidls) != 0 {
		t.Fatalf("Dovecot POP3 UIDLs after immediate sync = %v, want 0", uidls)
	}
	assertSearchSubjects(t, f, f.aliceCookie, "quokka", "Harbour schedule", "Lighthouse rota", "Tide chart")
}

// TestInteropMailRemoteSearch exercises IMAP SEARCH against real Dovecot:
// hydrating unprefetched old mail and newly arrived mail without setting \Seen,
// scoping Trash with in:trash, and avoiding duplicates on subsequent syncs.
func TestInteropMailRemoteSearch(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, false)
	d := stack.Dovecot

	uidOld := d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Spring trip", "We meet at basecamp before dawn.", localCopyOld, ""),
		localCopyOld)
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Recent plan", "Basecamp again this week.", localCopyRecent, ""),
		localCopyRecent)
	uidTrash := d.AppendMessage(t, interopAliceEmail, "Trash",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Discarded trip", "The old basecamp idea.", localCopyOld, ""),
		localCopyOld)
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Unrelated note", "Nothing to see here.", localCopyOld, ""),
		localCopyOld)
	uidUTF8 := d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Paris itinerary", "Meet at the harbour café at nine.", localCopyOld, ""),
		localCopyOld)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, false)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)

	// Arrives in Archive after the sync, so Outpost has no local row yet.
	uidLate := d.AppendMessage(t, interopAliceEmail, "Archive",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Late arrival", "Filed straight to basecamp archive.", localCopyOld, ""),
		localCopyOld)

	// Local search only sees the prefetched recent message.
	assertSearchSubjects(t, f, f.aliceCookie, "basecamp", "Recent plan")

	// Remote IMAP SEARCH finds all 3 non-Trash matches and hydrates the 2 missing bodies.
	got := searchMailRemoteHTTP(t, f, f.aliceCookie, "basecamp")
	assertRemoteSearch(t, got, 3, 2, 1, false)
	assertSearchSubjects(t, f, f.aliceCookie, "basecamp", "Recent plan", "Spring trip", "Late arrival")

	// Remote search must never mark matched messages \Seen on Dovecot.
	assertDovecotNotSeen(t, d, interopAliceEmail, "INBOX", uidOld)
	assertDovecotNotSeen(t, d, interopAliceEmail, "Archive", uidLate)
	assertDovecotNotSeen(t, d, interopAliceEmail, "Trash", uidTrash)

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	for subject, box := range map[string]string{"Spring trip": "INBOX", "Late arrival": "Archive"} {
		msg := subjectsInFolder(t, f, f.aliceCookie, folders[box].ID)[subject]
		if msg.ID == "" {
			t.Fatalf("%q missing from %s after remote search", subject, box)
		}
		if row := localCopyMessageRow(t, f, msg.ID); !row.bodyFetched || row.sha == "" {
			t.Fatalf("%q = %+v, want hydrated body", subject, row)
		}
	}

	// Repeating the search hydrates nothing more.
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "basecamp"), 3, 0, 3, false)

	// Trash is searched only when the query asks for in:trash.
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "basecamp in:trash"), 1, 1, 0, false)
	assertSearchSubjects(t, f, f.aliceCookie, "basecamp in:trash", "Discarded trip")

	// Non-ASCII IMAP SEARCH (CHARSET UTF-8) hydrates matching old mail without
	// marking it \Seen on Dovecot.
	assertSearchSubjects(t, f, f.aliceCookie, "café")
	assertRemoteSearch(t, searchMailRemoteHTTP(t, f, f.aliceCookie, "café"), 1, 1, 0, false)
	assertSearchSubjects(t, f, f.aliceCookie, "café", "Paris itinerary")
	assertDovecotNotSeen(t, d, interopAliceEmail, "INBOX", uidUTF8)

	// Follow-up sync keeps every hydrated message stored exactly once.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	for _, subject := range []string{"Spring trip", "Late arrival", "Discarded trip", "Recent plan", "Paris itinerary"} {
		if n := countMessagesWithSubject(t, f, wsID, subject); n != 1 {
			t.Fatalf("%q stored %d times after sync, want 1", subject, n)
		}
	}
}

// TestInteropMailAuthResults verifies trusted vs spoofed Authentication-Results
// ingestion over both IMAP and POP3 against a real Dovecot container.
func TestInteropMailAuthResults(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{
		interopAliceEmail: interopAlicePass,
		interopBobEmail:   interopBobPass,
	}, false)
	d := stack.Dovecot

	// IMAP mailbox (alice@example.test on imap.example.test).
	d.AppendMessage(t, interopAliceEmail, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", interopAliceEmail, "Dovecot IMAP trusted", "Trusted IMAP body.", localCopyRecent,
		"Authentication-Results: mx.example.test; dmarc=pass (p=REJECT) header.from=brand.example; bimi=pass header.d=brand.example header.selector=dovecotsel",
	), localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", interopAliceEmail, "Dovecot IMAP spoofed", "Spoofed IMAP body.", localCopyRecent,
		"Authentication-Results: evil.example; dmarc=pass header.from=brand.example; bimi=pass header.d=brand.example header.selector=evil",
	), localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", interopAliceEmail, "Dovecot IMAP fail above spoof", "Spoofed lower header.", localCopyRecent,
		"Authentication-Results: imap.example.test; dmarc=fail header.from=brand.example",
		"Authentication-Results: imap.example.test; dmarc=pass header.from=brand.example; bimi=pass header.selector=forged",
	), localCopyRecent)

	// POP3 mailbox (bob@example.test on pop.example.test).
	d.AppendMessage(t, interopBobEmail, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", interopBobEmail, "Dovecot POP3 trusted", "Trusted POP3 body.", localCopyRecent,
		"Authentication-Results: pop.example.test; dmarc=pass header.from=brand.example",
		"BIMI-Selector: v=BIMI1; s=popdovecot;",
	), localCopyRecent)
	d.AppendMessage(t, interopBobEmail, "INBOX", rawAuthMessageHTTP(
		"Brand <hello@brand.example>", interopBobEmail, "Dovecot POP3 spoofed", "Spoofed POP3 body.", localCopyRecent,
		"Authentication-Results: mx.google.com; dmarc=pass header.from=brand.example; bimi=pass header.selector=evil",
	), localCopyRecent)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)

	imapAcct := createInteropIMAPAccount(t, f, false)
	pop3Acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Dovecot POP3 Auth",
		"email":         interopBobEmail,
		"imap_host":     mailinterop.DefaultPOP3Host,
		"imap_port":     995,
		"imap_security": mail.SecurityTLS,
		"imap_username": interopBobEmail,
		"imap_password": interopBobPass,
	})

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, pop3Acct.ID, "succeeded")

	gotIMAP := storedAuthResultsBySubject(t, f, imapAcct.ID)
	wantIMAP := map[string]storedAuthResult{
		"Dovecot IMAP trusted":          {1, "dovecotsel"},
		"Dovecot IMAP spoofed":          {0, ""},
		"Dovecot IMAP fail above spoof": {0, ""},
	}
	for subj, w := range wantIMAP {
		if g, ok := gotIMAP[subj]; !ok || g != w {
			t.Errorf("Dovecot IMAP %q = (%+v, ok=%v), want %+v", subj, g, ok, w)
		}
	}

	gotPOP3 := storedAuthResultsBySubject(t, f, pop3Acct.ID)
	wantPOP3 := map[string]storedAuthResult{
		"Dovecot POP3 trusted": {1, "popdovecot"},
		"Dovecot POP3 spoofed": {0, ""},
	}
	for subj, w := range wantPOP3 {
		if g, ok := gotPOP3[subj]; !ok || g != w {
			t.Errorf("Dovecot POP3 %q = (%+v, ok=%v), want %+v", subj, g, ok, w)
		}
	}
}

// TestInteropMailEmptyTrashAndSpam exercises Empty Trash and Empty Spam against
// real Dovecot IMAP (including Empty Spam never moving to Trash and mail
// arriving after the snapshot surviving) and real Dovecot POP3S (honoring
// delete_on_empty_trash for both Trash and Spam and never re-downloading).
func TestInteropMailEmptyTrashAndSpam(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{
		interopAliceEmail: interopAlicePass,
		interopBobEmail:   interopBobPass,
	}, false)
	d := stack.Dovecot

	// 1. Seed Dovecot IMAP Trash, Junk, and INBOX.
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Keep inbox", "Inbox stays.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "Trash",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Old trash 1", "Delete me 1.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "Trash",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Old trash 2", "Delete me 2.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "Junk",
		mailinterop.SeedMessage("Promo <promo@spam.example>", interopAliceEmail, "Junk offer 1", "Spam 1.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "Junk",
		mailinterop.SeedMessage("Promo <promo@spam.example>", interopAliceEmail, "Junk offer 2", "Spam 2.", localCopyRecent, ""),
		localCopyRecent)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	imapAcct := createInteropIMAPAccount(t, f, false)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, imapAcct.ID)

	emptyFolder := func(folderID string) mail.EmptyMailFolderResult {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFoldersManagePath+"/"+folderID+"/empty", nil,
			f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		return decodeIsolation[mail.EmptyMailFolderResult](t, raw)
	}

	// Empty Spam deletes permanently on Dovecot and never moves mail to Trash.
	spamRes := emptyFolder(folders["Junk"].ID)
	if spamRes.DeletedCount != 2 || spamRes.Folder.TotalCount != 0 {
		t.Fatalf("Dovecot empty Junk = %+v, want deleted=2 total=0", spamRes)
	}
	stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
	if got := dovecotSubjects(t, d, interopAliceEmail, "Junk"); len(got) != 0 {
		t.Fatalf("Dovecot Junk after empty = %v, want empty", got)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "Trash"); !slices.Equal(got, []string{"Old trash 1", "Old trash 2"}) {
		t.Fatalf("Dovecot Trash after empty Junk = %v, want untouched", got)
	}

	// Deliver a new message to Dovecot Trash that is outside Outpost's snapshot;
	// emptying Trash must expunge only the snapshot UIDs and leave it intact.
	d.AppendMessage(t, interopAliceEmail, "Trash",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Arrived after snapshot", "Must survive.", localCopyRecent, ""),
		localCopyRecent)

	trashRes := emptyFolder(folders["Trash"].ID)
	if trashRes.DeletedCount != 2 || trashRes.Folder.TotalCount != 0 {
		t.Fatalf("Dovecot empty Trash = %+v, want deleted=2 total=0", trashRes)
	}
	stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
	if got := dovecotSubjects(t, d, interopAliceEmail, "Trash"); !slices.Equal(got, []string{"Arrived after snapshot"}) {
		t.Fatalf("Dovecot Trash after snapshot empty = %v, want [Arrived after snapshot]", got)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "INBOX"); !slices.Equal(got, []string{"Keep inbox"}) {
		t.Fatalf("Dovecot INBOX after empties = %v, want [Keep inbox]", got)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, imapAcct.ID)
	if folders["Trash"].TotalCount != 1 || folders["Junk"].TotalCount != 0 {
		t.Fatalf("IMAP folder counts after sync = Trash %d Junk %d, want 1 and 0",
			folders["Trash"].TotalCount, folders["Junk"].TotalCount)
	}

	// Empty Drafts removes both a synced local Outpost draft and an unowned
	// remote draft on Dovecot while leaving a draft arriving after the snapshot.
	d.AppendMessage(t, interopAliceEmail, "Drafts",
		mailinterop.SeedMessage(interopAliceEmail, interopBobEmail, "Remote draft to empty", "Remote body.", localCopyRecent, ""),
		localCopyRecent, imap.FlagDraft, imap.FlagSeen)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
		"account_id": imapAcct.ID,
		"subject":    "Local draft to empty",
		"body_html":  "<p>Local body.</p>",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	localDraft := decodeIsolation[mail.MailDraftResource](t, raw)
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")

	d.AppendMessage(t, interopAliceEmail, "Drafts",
		mailinterop.SeedMessage(interopAliceEmail, interopBobEmail, "Draft after snapshot", "Keep me.", localCopyRecent, ""),
		localCopyRecent, imap.FlagDraft, imap.FlagSeen)

	draftsRes := emptyFolder(folders["Drafts"].ID)
	if draftsRes.DeletedCount != 2 || !slices.Equal(draftsRes.DiscardedDraftIDs, []string{localDraft.ID}) || len(draftsRes.DiscardedMessageIDs) != 1 {
		t.Fatalf("Dovecot empty Drafts = %+v, want deleted=2 (1 local, 1 remote)", draftsRes)
	}
	stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")
	if got := dovecotSubjects(t, d, interopAliceEmail, "Drafts"); !slices.Equal(got, []string{"Draft after snapshot"}) {
		t.Fatalf("Dovecot Drafts after snapshot empty = %v, want [Draft after snapshot]", got)
	}

	// 2. Real Dovecot POP3S: Empty Trash and Empty Spam honor delete_on_empty_trash
	// and never re-download deleted mail.
	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopBobEmail, "POP3 keep trash", "Stays on server.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopBobEmail, "POP3 keep spam", "Stays on server too.", localCopyRecent, ""),
		localCopyRecent)

	pop3Acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Dovecot POP3 Empty",
		"email":         interopBobEmail,
		"imap_host":     mailinterop.DefaultPOP3Host,
		"imap_port":     995,
		"imap_security": mail.SecurityTLS,
		"imap_username": interopBobEmail,
		"imap_password": interopBobPass,
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, pop3Acct.ID, "succeeded")

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFoldersManagePath,
		map[string]any{"account_id": pop3Acct.ID, "name": "Spam"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	popSpam := decodeIsolation[mail.MailFolderResource](t, raw)
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, mailAccountsPath+"/"+pop3Acct.ID+"/folder-roles",
		map[string]any{"overrides": []map[string]string{{"role": mail.RoleSpam, "folder_id": popSpam.ID}}},
		f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	popFolders := listMailFoldersHTTP(t, f, f.aliceCookie, pop3Acct.ID)
	popInbox := subjectsInFolder(t, f, f.aliceCookie, popFolders["INBOX"].ID)
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "trash", "message_ids": []string{popInbox["POP3 keep trash"].ID}})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "spam", "message_ids": []string{popInbox["POP3 keep spam"].ID}})

	// delete_on_empty_trash = false keeps both on Dovecot POP3S and never re-downloads them.
	emptyFolder(popFolders["Trash"].ID)
	emptyFolder(popFolders["Spam"].ID)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, pop3Acct.ID, "succeeded")
	if got := subjectsInFolder(t, f, f.aliceCookie, popFolders["INBOX"].ID); len(got) != 0 {
		t.Fatalf("POP3 INBOX re-downloaded emptied messages: %v", got)
	}
	if uidls := d.POP3UIDLs(t, interopBobEmail); len(uidls) != 2 {
		t.Fatalf("Dovecot POP3 UIDLs with delete_on_empty_trash=false = %v, want 2 kept", uidls)
	}

	// Enable delete_on_empty_trash = true: emptying Trash and Spam deletes both on Dovecot POP3S.
	h := sameOriginHeaders(f.ti)
	h["If-Match"] = pop3Acct.ETag
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+pop3Acct.ID+"/pop3", map[string]any{
		"retention":             "keep",
		"retention_days":        14,
		"delete_on_empty_trash": true,
	}, f.aliceCookie, h)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopBobEmail, "POP3 delete trash", "Delete from server.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopBobEmail, "POP3 delete spam", "Delete from server too.", localCopyRecent, ""),
		localCopyRecent)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, pop3Acct.ID, "succeeded")
	popInbox = subjectsInFolder(t, f, f.aliceCookie, popFolders["INBOX"].ID)
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "trash", "message_ids": []string{popInbox["POP3 delete trash"].ID}})
	actOnMailHTTP(t, f, f.aliceCookie, map[string]any{"action": "spam", "message_ids": []string{popInbox["POP3 delete spam"].ID}})

	emptyFolder(popFolders["Trash"].ID)
	emptyFolder(popFolders["Spam"].ID)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, pop3Acct.ID, "succeeded")
	if got := subjectsInFolder(t, f, f.aliceCookie, popFolders["INBOX"].ID); len(got) != 0 {
		t.Fatalf("POP3 INBOX re-downloaded deleted messages: %v", got)
	}
	if uidls := d.POP3UIDLs(t, interopBobEmail); len(uidls) != 2 {
		t.Fatalf("Dovecot POP3 UIDLs after delete_on_empty_trash=true empties = %v, want 2 (only the earlier kept pair)", uidls)
	}
}

// TestInteropMailNewMailPushDovecot verifies new-mail Web Push delivery against
// real Dovecot IMAP (initial sync suppression, live IDLE arrival push with zero
// content, and non-pushing flag toggles and self-sent messages).
func TestInteropMailNewMailPushDovecot(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, false)
	d := stack.Dovecot

	initUID := d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Dovecot initial", "Initial inbox mail.", localCopyRecent, ""),
		localCopyRecent)

	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	mergedNet := fakePush.mergeNetwork(stack.ProviderNetwork(true), pushHosts)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(mergedNet))
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, true)
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/dovecot-imap", "Dovecot IMAP Chrome")

	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, false)

	// Initial sync must not send a push.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	d.WaitIMAPSession(t, interopAliceEmail)

	// Remote \Seen toggle and self-sent mail must not send a push.
	d.SetFlags(t, interopAliceEmail, "INBOX", initUID, imap.StoreFlagsAdd, imap.FlagSeen)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	d.SetFlags(t, interopAliceEmail, "INBOX", initUID, imap.StoreFlagsDel, imap.FlagSeen)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Alice <"+interopAliceEmail+">", interopAliceEmail, "Dovecot self sent", "Sent by Alice.", localCopyRecent, ""),
		localCopyRecent)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Real live arrival delivered via Dovecot IDLE sends one zero-content push.
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Alerts <alerts@studio.example>", interopAliceEmail, "Dovecot live push", "Real new mail.", localCopyRecent, ""),
		localCopyRecent)

	reqs := fakePush.waitForPath(t, "/fcm/send/dovecot-imap", 1)
	if len(reqs) != 1 || fakePush.count() != 1 {
		t.Fatalf("expected 1 Dovecot IMAP push, got path=%d total=%d", len(reqs), fakePush.count())
	}
	var imapPushJobs int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush).Scan(&imapPushJobs); err != nil {
		t.Fatalf("count Dovecot IMAP webpush jobs: %v", err)
	}
	if imapPushJobs != 1 {
		t.Fatalf("Dovecot IMAP webpush.deliver jobs = %d, want 1", imapPushJobs)
	}
	payload := decodeMailPushPayload(t, alicePriv, aliceAuth, reqs[0], "Alerts", "Dovecot live push")
	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+payload.Reference+"?type=mail", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail.Type != webpush.EventTypeMail || detail.Title != "Alerts" || detail.Body != "Dovecot live push" || !strings.HasPrefix(detail.URL, "/mail?message=") {
		t.Fatalf("unexpected Dovecot IMAP push detail: %+v", detail)
	}
}

// TestInteropMailNewMailPushPOP3 verifies new-mail Web Push delivery against
// real Dovecot POP3S (initial sync suppression followed by a real new arrival).
func TestInteropMailNewMailPushPOP3(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopBobEmail: interopBobPass}, false)
	d := stack.Dovecot

	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopBobEmail, "Dovecot POP3 initial", "Already on server.", localCopyRecent, ""),
		localCopyRecent)

	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	mergedNet := fakePush.mergeNetwork(stack.ProviderNetwork(true), pushHosts)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(mergedNet))
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, true)
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/dovecot-pop3", "Dovecot POP3 Chrome")

	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Dovecot POP3 Push",
		"email":         interopBobEmail,
		"imap_host":     mailinterop.DefaultPOP3Host,
		"imap_port":     995,
		"imap_security": mail.SecurityTLS,
		"imap_username": interopBobEmail,
		"imap_password": interopBobPass,
	})

	// Initial POP3 sync and repeat sync must not send a push.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Genuine new arrival on Dovecot POP3S triggers one zero-content push.
	d.AppendMessage(t, interopBobEmail, "INBOX",
		mailinterop.SeedMessage("Ada <ada@external.example>", interopBobEmail, "Dovecot POP3 arrival", "Fresh POP3 mail.", localCopyRecent, ""),
		localCopyRecent)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	reqs := fakePush.waitForPath(t, "/fcm/send/dovecot-pop3", 1)
	if len(reqs) != 1 || fakePush.count() != 1 {
		t.Fatalf("expected 1 Dovecot POP3 push, got path=%d total=%d", len(reqs), fakePush.count())
	}
	var pop3PushJobs int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush).Scan(&pop3PushJobs); err != nil {
		t.Fatalf("count Dovecot POP3 webpush jobs: %v", err)
	}
	if pop3PushJobs != 1 {
		t.Fatalf("Dovecot POP3 webpush.deliver jobs = %d, want 1", pop3PushJobs)
	}
	payload := decodeMailPushPayload(t, alicePriv, aliceAuth, reqs[0], "Ada", "Dovecot POP3 arrival")
	resp, body := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+payload.Reference+"?type=mail", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail := decodeIsolation[httpapi.PushNotificationDetail](t, body)
	if detail.Type != webpush.EventTypeMail || detail.Title != "Ada" || detail.Body != "Dovecot POP3 arrival" || !strings.HasPrefix(detail.URL, "/mail?message=") {
		t.Fatalf("unexpected Dovecot POP3 push detail: %+v", detail)
	}
}

// TestInteropMailMoveToInbox verifies move_to_inbox against real Dovecot IMAP:
// unread flagged mail from Archive, Trash, and a custom folder moves to INBOX
// via UID MOVE without setting \Seen or clearing \Flagged, INBOX and Junk stay
// untouched, and Undo restores every message to its original folder.
func TestInteropMailMoveToInbox(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, false)
	d := stack.Dovecot
	d.CreateMailbox(t, interopAliceEmail, "Projects")

	d.AppendMessage(t, interopAliceEmail, "Archive",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Archived draft plan", "From Archive.", localCopyRecent, ""),
		localCopyRecent, imap.FlagFlagged)
	d.AppendMessage(t, interopAliceEmail, "Trash",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Trashed invoice", "From Trash.", localCopyRecent, ""),
		localCopyRecent, imap.FlagFlagged)
	d.AppendMessage(t, interopAliceEmail, "Projects",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Project brief", "From Projects.", localCopyRecent, ""),
		localCopyRecent, imap.FlagFlagged)
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Samira <samira@studio.example>", interopAliceEmail, "Already in inbox", "Stays in INBOX.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "Junk",
		mailinterop.SeedMessage("Promo <promo@spam.example>", interopAliceEmail, "Spam stays put", "Excluded from move_to_inbox.", localCopyRecent, ""),
		localCopyRecent)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, false)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	archMsg := subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)["Archived draft plan"]
	trashMsg := subjectsInFolder(t, f, f.aliceCookie, folders["Trash"].ID)["Trashed invoice"]
	projMsg := subjectsInFolder(t, f, f.aliceCookie, folders["Projects"].ID)["Project brief"]
	inboxMsg := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)["Already in inbox"]
	spamMsg := subjectsInFolder(t, f, f.aliceCookie, folders["Junk"].ID)["Spam stays put"]
	if archMsg.ID == "" || trashMsg.ID == "" || projMsg.ID == "" || inboxMsg.ID == "" || spamMsg.ID == "" {
		t.Fatalf("missing synced messages: arch=%q trash=%q proj=%q inbox=%q spam=%q", archMsg.ID, trashMsg.ID, projMsg.ID, inboxMsg.ID, spamMsg.ID)
	}

	// Run move_to_inbox across all five messages: Archive, Trash, and Projects move; INBOX and Junk are skipped.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailActionsPath, map[string]any{
		"action":      "move_to_inbox",
		"message_ids": []string{archMsg.ID, trashMsg.ID, projMsg.ID, inboxMsg.ID, spamMsg.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var moveRes mail.MailMessageActionResult
	if err := json.Unmarshal(raw, &moveRes); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(moveRes.MessageIDs, []string{archMsg.ID, trashMsg.ID, projMsg.ID}) {
		t.Fatalf("move_to_inbox message_ids = %v, want [%s %s %s]", moveRes.MessageIDs, archMsg.ID, trashMsg.ID, projMsg.ID)
	}
	if len(moveRes.Moved) != 3 {
		t.Fatalf("move_to_inbox moved = %+v, want 3 entries", moveRes.Moved)
	}

	// Three distinct source folders enqueue three move jobs.
	for i := 0; i < 3; i++ {
		stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
	}

	// Verify directly on Dovecot: all three arrived in INBOX unread and flagged; sources emptied; Junk untouched.
	wantInbox := []string{"Already in inbox", "Archived draft plan", "Project brief", "Trashed invoice"}
	if got := dovecotSubjects(t, d, interopAliceEmail, "INBOX"); !slices.Equal(got, wantInbox) {
		t.Fatalf("Dovecot INBOX after move_to_inbox = %v, want %v", got, wantInbox)
	}
	for _, subject := range []string{"Archived draft plan", "Trashed invoice", "Project brief"} {
		stored, ok := dovecotMessageBySubject(t, d, interopAliceEmail, "INBOX", subject)
		if !ok {
			t.Fatalf("%q missing in Dovecot INBOX", subject)
		}
		if slices.Contains(stored.Flags, imap.FlagSeen) || !slices.Contains(stored.Flags, imap.FlagFlagged) {
			t.Fatalf("Dovecot INBOX %q flags = %v, want \\Flagged without \\Seen", subject, stored.Flags)
		}
	}
	for _, src := range []string{"Archive", "Trash", "Projects"} {
		if got := dovecotSubjects(t, d, interopAliceEmail, src); len(got) != 0 {
			t.Fatalf("Dovecot %s after move_to_inbox = %v, want empty", src, got)
		}
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "Junk"); !slices.Equal(got, []string{"Spam stays put"}) {
		t.Fatalf("Dovecot Junk after move_to_inbox = %v, want [Spam stays put]", got)
	}

	// Undo: move each message back to its recorded from_folder_id.
	for _, moved := range moveRes.Moved {
		actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
			"action":                "move",
			"message_ids":           []string{moved.MessageID},
			"destination_folder_id": moved.FromFolderID,
		})
		stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
	}

	if got := dovecotSubjects(t, d, interopAliceEmail, "Archive"); !slices.Equal(got, []string{"Archived draft plan"}) {
		t.Fatalf("Dovecot Archive after undo = %v, want [Archived draft plan]", got)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "Trash"); !slices.Equal(got, []string{"Trashed invoice"}) {
		t.Fatalf("Dovecot Trash after undo = %v, want [Trashed invoice]", got)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "Projects"); !slices.Equal(got, []string{"Project brief"}) {
		t.Fatalf("Dovecot Projects after undo = %v, want [Project brief]", got)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "INBOX"); !slices.Equal(got, []string{"Already in inbox"}) {
		t.Fatalf("Dovecot INBOX after undo = %v, want [Already in inbox]", got)
	}

	// Follow-up sync confirms Outpost IDs stay stable with no duplicates.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if got := subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID); len(got) != 1 || got["Archived draft plan"].ID != archMsg.ID {
		t.Fatalf("Archive after follow-up sync = %v, want %s", got, archMsg.ID)
	}
	if got := subjectsInFolder(t, f, f.aliceCookie, folders["Trash"].ID); len(got) != 1 || got["Trashed invoice"].ID != trashMsg.ID {
		t.Fatalf("Trash after follow-up sync = %v, want %s", got, trashMsg.ID)
	}
	if got := subjectsInFolder(t, f, f.aliceCookie, folders["Projects"].ID); len(got) != 1 || got["Project brief"].ID != projMsg.ID {
		t.Fatalf("Projects after follow-up sync = %v, want %s", got, projMsg.ID)
	}
}

// TestInteropMailRulesAutoExecAndPushSuppressionDovecot verifies automatic
// Mail Rules execution and Web Push suppression against a real Dovecot IMAP
// server (CONDSTORE/QRESYNC + IDLE): initial sync is untouched, live IDLE
// arrivals execute rules with durable UID MOVE and CONDSTORE flag write-back
// directly on Dovecot, and notifications are suppressed for archive+mark_read
// while star and custom move_to_folder still push.
func TestInteropMailRulesAutoExecAndPushSuppressionDovecot(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, false)
	d := stack.Dovecot
	d.CreateMailbox(t, interopAliceEmail, "Receipts")

	// Seed an initial matching message before Outpost connects: initial sync must NOT trigger rules.
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Alerts <alerts@studio.example>", interopAliceEmail, "Initial Dovecot alert", "Already in inbox before initial sync.", localCopyRecent, ""),
		localCopyRecent)

	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	mergedNet := fakePush.mergeNetwork(stack.ProviderNetwork(true), pushHosts)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(mergedNet))
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, true)
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/dovecot-rules", "Dovecot Rules Chrome")

	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, false)

	archiveRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Dovecot archive alerts",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "from", "operator": "contains", "value": "alerts@studio.example"},
		},
		"actions": []map[string]any{
			{"type": "archive"},
			{"type": "mark_read"},
		},
	}, http.StatusCreated, "")

	// 1. Initial sync imports the seeded alert without running rules or pushing.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if _, ok := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)["Initial Dovecot alert"]; !ok {
		t.Fatal("initial Dovecot message should stay in INBOX")
	}

	starRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Dovecot star urgent",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "subject", "operator": "contains", "value": "Urgent"},
		},
		"actions": []map[string]any{
			{"type": "star"},
		},
	}, http.StatusCreated, "")
	receiptsRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":            "Dovecot file receipts",
		"mail_account_id": acct.ID,
		"match_mode":      "all",
		"conditions": []map[string]any{
			{"field": "subject", "operator": "contains", "value": "Invoice"},
		},
		"actions": []map[string]any{
			{"type": "move_to_folder", "folder_id": folders["Receipts"].ID},
		},
	}, http.StatusCreated, "")

	// 2. Wait for live IDLE session on Dovecot INBOX, then deliver three messages.
	d.WaitIMAPSession(t, interopAliceEmail)
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Alerts <alerts@studio.example>", interopAliceEmail, "Automated Dovecot alert", "Should archive, mark read, and suppress push.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Lead <lead@studio.example>", interopAliceEmail, "Urgent Dovecot review", "Should star on Dovecot and still push.", localCopyRecent, ""),
		localCopyRecent)
	d.AppendMessage(t, interopAliceEmail, "INBOX",
		mailinterop.SeedMessage("Vendor <billing@vendor.example>", interopAliceEmail, "Q4 Invoice #900", "Should move to Receipts on Dovecot and still push.", localCopyRecent, ""),
		localCopyRecent)

	// Wait for the durable move jobs (Archive + Receipts) and flag write-back job (Star)
	// to settle on Dovecot in any completion order.
	waitMailJobsSucceeded(t, f, stream, map[string]int{
		mail.KindMoveMessages: 2,
		mail.KindStoreFlags:   1,
	})

	// Wait for the exact 2 expected pushes (Urgent + Invoice); Automated alert must be suppressed.
	reqs := fakePush.waitForPath(t, "/fcm/send/dovecot-rules", 2)
	if len(reqs) != 2 || fakePush.count() != 2 {
		t.Fatalf("expected 2 Dovecot pushes, got path=%d total=%d", len(reqs), fakePush.count())
	}
	var pushJobCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush).Scan(&pushJobCount); err != nil {
		t.Fatalf("count Dovecot webpush jobs: %v", err)
	}
	if pushJobCount != 2 {
		t.Fatalf("Dovecot webpush.deliver jobs = %d, want 2", pushJobCount)
	}
	pushedSubjects := make([]string, 0, len(reqs))
	for _, req := range reqs {
		p := decodeMailPushPayload(t, alicePriv, aliceAuth, req, "Automated Dovecot alert")
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p.Reference+"?type=mail", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		detail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
		pushedSubjects = append(pushedSubjects, detail.Body)
	}
	slices.Sort(pushedSubjects)
	wantPushed := []string{"Q4 Invoice #900", "Urgent Dovecot review"}
	if !slices.Equal(pushedSubjects, wantPushed) {
		t.Fatalf("Dovecot pushed subjects = %v, want %v", pushedSubjects, wantPushed)
	}

	// 3. Verify directly on Dovecot that moves and CONDSTORE flag writes succeeded without reverting.
	if got := dovecotSubjects(t, d, interopAliceEmail, "Archive"); !slices.Equal(got, []string{"Automated Dovecot alert"}) {
		t.Fatalf("Dovecot Archive = %v, want [Automated Dovecot alert]", got)
	}
	archivedMsg, ok := dovecotMessageBySubject(t, d, interopAliceEmail, "Archive", "Automated Dovecot alert")
	if !ok || !slices.Contains(archivedMsg.Flags, imap.FlagSeen) {
		t.Fatalf("Dovecot Archive alert flags = %v (ok=%v), want \\Seen", archivedMsg.Flags, ok)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "Receipts"); !slices.Equal(got, []string{"Q4 Invoice #900"}) {
		t.Fatalf("Dovecot Receipts = %v, want [Q4 Invoice #900]", got)
	}
	receiptMsg, ok := dovecotMessageBySubject(t, d, interopAliceEmail, "Receipts", "Q4 Invoice #900")
	if !ok || slices.Contains(receiptMsg.Flags, imap.FlagSeen) {
		t.Fatalf("Dovecot Receipts invoice flags = %v (ok=%v), want unread", receiptMsg.Flags, ok)
	}
	urgentMsg, ok := dovecotMessageBySubject(t, d, interopAliceEmail, "INBOX", "Urgent Dovecot review")
	if !ok || !slices.Contains(urgentMsg.Flags, imap.FlagFlagged) || slices.Contains(urgentMsg.Flags, imap.FlagSeen) {
		t.Fatalf("Dovecot INBOX urgent flags = %v (ok=%v), want \\Flagged without \\Seen", urgentMsg.Flags, ok)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "INBOX"); !slices.Equal(got, []string{"Initial Dovecot alert", "Urgent Dovecot review"}) {
		t.Fatalf("Dovecot INBOX = %v, want [Initial Dovecot alert, Urgent Dovecot review]", got)
	}

	// Verify match_count incremented once for each rule.
	rulesByID := map[string]mail.MailRuleResource{}
	for _, r := range listMailRulesHTTP(t, f, f.aliceCookie) {
		rulesByID[r.ID] = r
	}
	for _, tc := range []struct {
		name string
		id   string
	}{
		{"archive", archiveRule.ID},
		{"star", starRule.ID},
		{"receipts", receiptsRule.ID},
	} {
		if rulesByID[tc.id].MatchCount != 1 || rulesByID[tc.id].LastMatchedAt == nil {
			t.Fatalf("Dovecot rule %s stats = %+v, want match_count=1", tc.name, rulesByID[tc.id])
		}
	}
}

type storedAuthResult struct {
	dmarcPass    int64
	bimiSelector string
}

func storedAuthResultsBySubject(t *testing.T, f isolationFixture, accountID string) map[string]storedAuthResult {
	t.Helper()
	rows, err := f.ti.DB.Reader().QueryContext(t.Context(),
		`SELECT subject, auth_dmarc_pass, auth_bimi_selector FROM mail_messages WHERE mail_account_id = ?`,
		accountID)
	if err != nil {
		t.Fatalf("query stored auth results: %v", err)
	}
	defer func() { _ = rows.Close() }()

	out := map[string]storedAuthResult{}
	for rows.Next() {
		var (
			subj string
			res  storedAuthResult
		)
		if err := rows.Scan(&subj, &res.dmarcPass, &res.bimiSelector); err != nil {
			t.Fatalf("scan stored auth result: %v", err)
		}
		out[subj] = res
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows stored auth results: %v", err)
	}
	return out
}

// TestInteropMailDraftInlineImagesAndAttachmentsRoundTrip exercises full
// bidirectional IMAP \Drafts round-tripping against real Dovecot and Mailpit:
//  1. Outpost draft with a resized high-res JPEG inline image + PDF attachment
//     syncs to Dovecot \Drafts with Outlook-safe width attributes/CSS and
//     untouched full-resolution bytes.
//  2. An external client's draft appended to Dovecot \Drafts with bundled cid:
//     raster image (custom pixel width in inline style + alt), external tracker
//     URL, data: SVG, non-raster cid: SVG, unknown cid:, and a PDF attachment
//     imports cleanly into Outpost via POST /api/v1/mail/messages/{id}/draft.
//  3. Sending the imported draft downscales the inline image to 2x HiDPI in
//     mail.send, submits via Mailpit SMTP, appends the finalized copy to
//     Dovecot Sent, and removes the remote draft from Dovecot Drafts.
func TestInteropMailDraftInlineImagesAndAttachmentsRoundTrip(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, true)
	d := stack.Dovecot
	mp := stack.Mailpit

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, true)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Set Undo Send delay to 0 so sends submit immediately.
	{
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		prefs := decodeIsolation[struct {
			ETag string `json:"etag"`
		}](t, raw)
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = prefs.ETag
		resp, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences",
			map[string]any{"mail_undo_send_seconds": 0}, f.aliceCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
	}

	headers := func(extra ...string) map[string]string {
		h := sameOriginHeaders(f.ti)
		for i := 0; i+1 < len(extra); i += 2 {
			h[extra[i]] = extra[i+1]
		}
		return h
	}

	// Build a noisy 1200x800 JPEG so 2x downscaling to 640x427 shrinks bytes reliably.
	img := image.NewNRGBA(image.Rect(0, 0, 1200, 800))
	var state uint32 = 0x55aa33cc
	for y := range 800 {
		for x := range 1200 {
			state = state*1664525 + 1013904223
			img.SetNRGBA(x, y, color.NRGBA{
				R: uint8(state >> 24),
				G: uint8(state >> 16),
				B: uint8(state >> 8),
				A: 255,
			})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	fullJPEG := jpgBuf.Bytes()
	pdfBytes := []byte("%PDF-1.4\ninterop-spec\n")

	// 1. Outpost draft -> Dovecot \Drafts: keeps untouched full-resolution bytes + Outlook CSS widths.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
		"account_id": acct.ID,
		"to":         []map[string]string{{"address": interopBobEmail}},
		"subject":    "Outpost synced inline draft",
		"body_html":  "<p>Drafting</p>",
	}, f.aliceCookie, headers())
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	dr := decodeIsolation[mail.MailDraftResource](t, raw)

	upload := func(draftID, name, ct string, data []byte, inline bool) mail.MailDraftAttachment {
		t.Helper()
		q := url.Values{"name": {name}}
		if inline {
			q.Set("inline", "true")
		}
		r, b := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draftID+"/attachments?"+q.Encode(),
			rawRequestBody{contentType: ct, bytes: data}, f.aliceCookie, headers())
		assertAccountStatus(t, r, b, http.StatusCreated, "")
		return decodeIsolation[mail.MailDraftAttachment](t, b)
	}
	attImg := upload(dr.ID, "arch.jpg", "image/jpeg", fullJPEG, true)
	attPDF := upload(dr.ID, "spec.pdf", "application/pdf", pdfBytes, false)
	if attImg.Width != 1200 || attImg.Height != 800 || attImg.Animated {
		t.Fatalf("uploaded inline image metadata = %+v, want 1200x800 static", attImg)
	}

	resp, raw = doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+dr.ID, map[string]any{
		"account_id":  acct.ID,
		"to":          []map[string]string{{"address": interopBobEmail}},
		"subject":     "Outpost synced inline draft",
		"body_html":   `<p>Review:</p><img src="` + attImg.ContentURL + `" alt="Architecture" width="375">`,
		"attachments": []map[string]string{{"id": attPDF.ID}},
	}, f.aliceCookie, headers("If-Match", dr.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	dr = decodeIsolation[mail.MailDraftResource](t, raw)

	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")

	remoteDrafts := d.Messages(t, interopAliceEmail, "Drafts")
	if len(remoteDrafts) != 1 {
		t.Fatalf("Dovecot Drafts count = %d, want 1", len(remoteDrafts))
	}
	_, syncedParts := sentMessage(t, remoteDrafts[0].Raw)
	var syncedHTML string
	var syncedJPG, syncedPDF []byte
	for _, p := range syncedParts {
		switch p.contentType {
		case "text/html":
			syncedHTML = string(p.body)
		case "image/jpeg":
			syncedJPG = p.body
		case "application/pdf":
			syncedPDF = p.body
		}
	}
	if !bytes.Equal(syncedJPG, fullJPEG) {
		t.Fatalf("Dovecot \\Drafts JPEG len=%d, want exact untouched full-resolution len=%d", len(syncedJPG), len(fullJPEG))
	}
	if !bytes.Equal(syncedPDF, pdfBytes) {
		t.Fatalf("Dovecot \\Drafts PDF = %q, want %q", syncedPDF, pdfBytes)
	}
	if !strings.Contains(syncedHTML, `width="375"`) ||
		!strings.Contains(syncedHTML, `display:block;width:375px;max-width:100%;height:auto;margin:0 0 12px`) ||
		!strings.Contains(syncedHTML, `alt="Architecture"`) {
		t.Fatalf("Dovecot \\Drafts HTML missing Outlook-safe width attributes/CSS:\n%s", syncedHTML)
	}

	// Discard Outpost draft so Drafts is clean before the external-client import check.
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailDraftsPath+"/"+dr.ID, nil, f.aliceCookie, headers("If-Match", dr.ETag))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")

	// 2. External client draft in Dovecot \Drafts -> Outpost OpenRemoteDraft -> Send via Mailpit -> Dovecot Sent.
	extHTML := `<p>From external mail app:</p>` +
		`<img src="cid:sitephoto@ext.test" alt="Site photo" style="display:block; width: 320px; max-width: 100%">` +
		`<img src="https://tracker.example.test/beacon.gif" alt="beacon">` +
		`<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">` +
		`<img src="cid:vec@ext.test">` +
		`<img src="cid:unknown@ext.test">`

	extRaw := []byte("From: " + interopAliceEmail + "\r\nTo: " + interopBobEmail + "\r\n" +
		"Subject: External inline draft\r\n" +
		"Date: " + localCopyRecent.Format(time.RFC1123Z) + "\r\n" +
		"Message-ID: <ext-inline-draft@example.test>\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=extmix\r\n\r\n" +
		"--extmix\r\nContent-Type: multipart/related; boundary=extrel; type=\"text/html\"\r\n\r\n" +
		"--extrel\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" + extHTML + "\r\n" +
		"--extrel\r\nContent-Type: image/jpeg; name=\"site.jpg\"\r\nContent-Disposition: inline; filename=\"site.jpg\"\r\n" +
		"Content-ID: <sitephoto@ext.test>\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
		base64.StdEncoding.EncodeToString(fullJPEG) + "\r\n" +
		"--extrel\r\nContent-Type: image/svg+xml; name=\"vec.svg\"\r\nContent-Disposition: inline; filename=\"vec.svg\"\r\n" +
		"Content-ID: <vec@ext.test>\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
		base64.StdEncoding.EncodeToString([]byte("<svg></svg>")) + "\r\n" +
		"--extrel--\r\n" +
		"--extmix\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"notes.pdf\"\r\n" +
		"Content-Transfer-Encoding: base64\r\n\r\n" +
		base64.StdEncoding.EncodeToString(pdfBytes) + "\r\n--extmix--\r\n")

	d.AppendMessage(t, interopAliceEmail, "Drafts", extRaw, localCopyRecent, imap.FlagDraft, imap.FlagSeen)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	item := assertDraftsView(t, f, f.aliceCookie, "message", "")

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+item.ID+"/draft", nil, f.aliceCookie, headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	imported := decodeIsolation[mail.MailDraftResource](t, raw)

	if len(imported.Attachments) != 2 {
		t.Fatalf("imported attachments = %+v, want 2 (site.jpg + notes.pdf)", imported.Attachments)
	}
	var impImg, impPDF mail.MailDraftAttachment
	for _, a := range imported.Attachments {
		if a.Inline {
			impImg = a
		} else {
			impPDF = a
		}
	}
	if impImg.Width != 1200 || impImg.Height != 800 || impImg.ContentType != "image/jpeg" || impPDF.Filename != "notes.pdf" {
		t.Fatalf("imported attachments mismatch: img=%+v pdf=%+v", impImg, impPDF)
	}
	if !strings.Contains(imported.BodyHTML, `src="`+impImg.ContentURL+`" alt="Site photo" width="320"`) {
		t.Fatalf("imported body_html did not rewrite cid/alt/width:\n%s", imported.BodyHTML)
	}
	for _, forbid := range []string{"tracker.example.test", "data:image/svg", "vec@ext.test", "unknown@ext.test"} {
		if strings.Contains(imported.BodyHTML, forbid) {
			t.Fatalf("imported body_html leaked %q:\n%s", forbid, imported.BodyHTML)
		}
	}

	// Send the imported draft -> downscales 1200x800 JPEG to 2x320 = 640x427, sends via Mailpit, appends to Dovecot Sent.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+imported.ID+"/send", nil, f.aliceCookie, headers())
	assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
	stream.waitJob(t, "", mail.KindSendMessage, "succeeded")

	submitted := mp.Messages(t)
	if len(submitted) != 1 {
		t.Fatalf("Mailpit captured %d messages, want 1", len(submitted))
	}
	sentRaw := []byte(stripMailpitTraceHeaders(mp.RawMessage(t, submitted[0].ID)))
	_, deliveredParts := sentMessage(t, sentRaw)
	var deliveredHTML string
	var deliveredJPG, deliveredPDF []byte
	for _, p := range deliveredParts {
		switch p.contentType {
		case "text/html":
			deliveredHTML = string(p.body)
		case "image/jpeg":
			deliveredJPG = p.body
		case "application/pdf":
			deliveredPDF = p.body
		}
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(deliveredJPG))
	if err != nil {
		t.Fatalf("decode delivered JPEG: %v", err)
	}
	if cfg.Width != 640 || cfg.Height != 427 {
		t.Fatalf("delivered JPEG dims = %dx%d, want 640x427 (2x 320px)", cfg.Width, cfg.Height)
	}
	if len(deliveredJPG) >= len(fullJPEG) {
		t.Fatalf("delivered JPEG len=%d not smaller than original len=%d", len(deliveredJPG), len(fullJPEG))
	}
	if !bytes.Equal(deliveredPDF, pdfBytes) {
		t.Fatalf("delivered PDF = %q, want %q", deliveredPDF, pdfBytes)
	}
	if !strings.Contains(deliveredHTML, `width="320"`) ||
		!strings.Contains(deliveredHTML, `display:block;width:320px;max-width:100%;height:auto;margin:0 0 12px`) {
		t.Fatalf("delivered HTML missing Outlook-safe width:\n%s", deliveredHTML)
	}

	// Verify Dovecot Sent holds the finalized copy and Dovecot Drafts is empty.
	sentMsgs := d.Messages(t, interopAliceEmail, "Sent")
	if len(sentMsgs) != 1 {
		t.Fatalf("Dovecot Sent count = %d, want 1", len(sentMsgs))
	}
	if remaining := d.Messages(t, interopAliceEmail, "Drafts"); len(remaining) != 0 {
		t.Fatalf("Dovecot Drafts still holds %d message(s) after send", len(remaining))
	}
}

// TestInteropMailFollowUpsDovecotAndPOP3 exercises Follow-up Reminders end to
// end against real Dovecot (IMAP + POP3) and Mailpit (SMTP): sent mail stays
// untouched in Sent on both protocols, Sent copies resolve thread_id and
// sent_message_id, RFC 3834 auto-replied out-of-office messages are ignored,
// and real non-self replies cancel active follow-ups automatically.
func TestInteropMailFollowUpsDovecotAndPOP3(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{
		interopAliceEmail: interopAlicePass,
		interopBobEmail:   interopBobPass,
	}, true)
	d := stack.Dovecot
	mp := stack.Mailpit

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)

	// Zero Undo Send delay so SMTP delivery runs immediately.
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"mail_undo_send_seconds": 0,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	// --- Part 1: Real Dovecot IMAP + Mailpit SMTP ---
	imapAcct := createInteropIMAPAccount(t, f, true)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
		"account_id": imapAcct.ID,
		"to":         []map[string]any{{"address": "carol@external.test"}},
		"subject":    "Dovecot IMAP Follow-up",
		"body_html":  "<p>Please review the contract by Friday.</p>",
		"follow_up":  map[string]any{"preset": mail.FollowUpPreset2Days},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	imapDraft := decodeIsolation[mail.MailDraftResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+imapDraft.ID+"/send", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
	imapOutbox := decodeIsolation[mail.MailOutboxResource](t, raw)
	stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	// Mail send enqueues an account sync after IMAP APPEND; trigger one explicitly to be certain Sent is ingested.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")

	if got := mp.Messages(t); len(got) != 1 {
		t.Fatalf("Mailpit captured %d messages after IMAP send, want 1", len(got))
	}
	if sentMsgs := d.Messages(t, interopAliceEmail, "Sent"); len(sentMsgs) != 1 {
		t.Fatalf("Dovecot Sent count = %d, want 1 untouched", len(sentMsgs))
	}

	imapList := listMailFollowUpsHTTP(t, f, f.aliceCookie, "?account_id="+imapAcct.ID)
	if imapList.WaitingCount != 1 || imapList.DueCount != 0 || len(imapList.Waiting) != 1 {
		t.Fatalf("IMAP follow-ups after Sent sync = %+v, want 0/1", imapList)
	}
	imapFU := imapList.Waiting[0]
	if imapFU.ThreadID == "" || imapFU.SentMessageID == "" {
		t.Fatalf("IMAP follow-up missing resolved thread_id/sent_message_id: %+v", imapFU)
	}

	// RFC 3834 Auto-Submitted: auto-replied reply must NOT cancel the follow-up.
	replyTS := f.ti.Clock.Now().UTC().Add(5 * time.Minute)
	f.ti.Clock.Set(replyTS)
	oooRaw := strings.Join([]string{
		"From: Carol <carol@external.test>",
		"To: " + interopAliceEmail,
		"Subject: Automatic reply: Dovecot IMAP Follow-up",
		"Date: " + replyTS.Format(time.RFC1123Z),
		"Message-ID: <imap-ooo-reply@external.test>",
		"In-Reply-To: <" + imapOutbox.MessageID + ">",
		"Auto-Submitted: auto-replied",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"I am out of office until Monday.",
		"",
	}, "\r\n")
	d.AppendMessage(t, interopAliceEmail, "INBOX", []byte(oooRaw), replyTS)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")

	imapList = listMailFollowUpsHTTP(t, f, f.aliceCookie, "?account_id="+imapAcct.ID)
	if imapList.WaitingCount != 1 {
		t.Fatalf("RFC 3834 auto-replied message cancelled IMAP follow-up: %+v", imapList)
	}

	// Real non-self reply cancels the IMAP follow-up while leaving Sent untouched.
	realReplyTS := replyTS.Add(time.Minute)
	f.ti.Clock.Set(realReplyTS)
	realIMAPReply := strings.Join([]string{
		"From: Carol <carol@external.test>",
		"To: " + interopAliceEmail,
		"Subject: Re: Dovecot IMAP Follow-up",
		"Date: " + realReplyTS.Format(time.RFC1123Z),
		"Message-ID: <imap-real-reply@external.test>",
		"In-Reply-To: <" + imapOutbox.MessageID + ">",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Looks great, signed and attached!",
		"",
	}, "\r\n")
	d.AppendMessage(t, interopAliceEmail, "INBOX", []byte(realIMAPReply), realReplyTS)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, imapAcct.ID, "succeeded")

	imapList = listMailFollowUpsHTTP(t, f, f.aliceCookie, "?account_id="+imapAcct.ID)
	if imapList.WaitingCount != 0 || imapList.DueCount != 0 {
		t.Fatalf("real IMAP reply did not cancel follow-up: %+v", imapList)
	}
	if sentMsgs := d.Messages(t, interopAliceEmail, "Sent"); len(sentMsgs) != 1 {
		t.Fatalf("Dovecot Sent count after cancel = %d, want 1 untouched", len(sentMsgs))
	}

	// --- Part 2: Real Dovecot POP3 + Mailpit SMTP ---
	popAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Dovecot POP3 Follow-up",
		"email":         interopBobEmail,
		"imap_host":     mailinterop.DefaultPOP3Host,
		"imap_port":     995,
		"imap_security": mail.SecurityTLS,
		"imap_username": interopBobEmail,
		"imap_password": interopBobPass,
		"smtp_host":     mailinterop.DefaultSMTPHost,
		"smtp_port":     587,
		"smtp_security": mail.SecurityStartTLS,
		"smtp_username": interopBobEmail,
		"smtp_password": interopBobPass,
	})

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
		"account_id": popAcct.ID,
		"to":         []map[string]any{{"address": "carol@external.test"}},
		"subject":    "Dovecot POP3 Follow-up",
		"body_html":  "<p>Checking in over POP3 + SMTP.</p>",
		"follow_up":  map[string]any{"preset": mail.FollowUpPreset3Days},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	popDraft := decodeIsolation[mail.MailDraftResource](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+popDraft.ID+"/send", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
	popOutbox := decodeIsolation[mail.MailOutboxResource](t, raw)
	stream.waitJob(t, "", mail.KindSendMessage, "succeeded")

	popList := listMailFollowUpsHTTP(t, f, f.aliceCookie, "?account_id="+popAcct.ID)
	if popList.WaitingCount != 1 || popList.DueCount != 0 || len(popList.Waiting) != 1 {
		t.Fatalf("POP3 follow-ups after send = %+v, want 0/1", popList)
	}
	popFU := popList.Waiting[0]
	if popFU.ThreadID == "" || popFU.SentMessageID == "" {
		t.Fatalf("POP3 local Sent save must populate thread_id/sent_message_id immediately: %+v", popFU)
	}
	popFolders := listMailFoldersHTTP(t, f, f.aliceCookie, popAcct.ID)
	popSentBefore := subjectsInFolder(t, f, f.aliceCookie, popFolders["Sent"].ID)
	if len(popSentBefore) != 1 || popSentBefore["Dovecot POP3 Follow-up"].ID != popFU.SentMessageID {
		t.Fatalf("POP3 local Sent = %+v, want untouched sent message %s", popSentBefore, popFU.SentMessageID)
	}

	// RFC 3834 Auto-Submitted: auto-replied reply delivered to Bob's Dovecot POP3 INBOX is ignored.
	popReplyTS := f.ti.Clock.Now().UTC().Add(5 * time.Minute)
	f.ti.Clock.Set(popReplyTS)
	popOOORaw := strings.Join([]string{
		"From: Carol <carol@external.test>",
		"To: " + interopBobEmail,
		"Subject: Automatic reply: Dovecot POP3 Follow-up",
		"Date: " + popReplyTS.Format(time.RFC1123Z),
		"Message-ID: <pop3-ooo-reply@external.test>",
		"In-Reply-To: <" + popOutbox.MessageID + ">",
		"Auto-Submitted: auto-replied",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Auto-reply: away from desk.",
		"",
	}, "\r\n")
	d.AppendMessage(t, interopBobEmail, "INBOX", []byte(popOOORaw), popReplyTS)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, popAcct.ID, "succeeded")

	popList = listMailFollowUpsHTTP(t, f, f.aliceCookie, "?account_id="+popAcct.ID)
	if popList.WaitingCount != 1 {
		t.Fatalf("RFC 3834 auto-replied message cancelled POP3 follow-up: %+v", popList)
	}

	// Real non-self reply delivered to Bob's Dovecot POP3 INBOX cancels the follow-up.
	popRealTS := popReplyTS.Add(time.Minute)
	f.ti.Clock.Set(popRealTS)
	popRealRaw := strings.Join([]string{
		"From: Carol <carol@external.test>",
		"To: " + interopBobEmail,
		"Subject: Re: Dovecot POP3 Follow-up",
		"Date: " + popRealTS.Format(time.RFC1123Z),
		"Message-ID: <pop3-real-reply@external.test>",
		"In-Reply-To: <" + popOutbox.MessageID + ">",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Got your POP3 message, thanks!",
		"",
	}, "\r\n")
	d.AppendMessage(t, interopBobEmail, "INBOX", []byte(popRealRaw), popRealTS)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, popAcct.ID, "succeeded")

	popList = listMailFollowUpsHTTP(t, f, f.aliceCookie, "?account_id="+popAcct.ID)
	if popList.WaitingCount != 0 || popList.DueCount != 0 {
		t.Fatalf("real POP3 reply did not cancel follow-up: %+v", popList)
	}
	popSentAfter := subjectsInFolder(t, f, f.aliceCookie, popFolders["Sent"].ID)
	if len(popSentAfter) != 1 || popSentAfter["Dovecot POP3 Follow-up"].ID != popFU.SentMessageID {
		t.Fatalf("POP3 local Sent altered after cancel: %+v", popSentAfter)
	}
}

// TestInteropMailViewsExternalMovePreservesOverrides verifies against real
// Dovecot that when an external IMAP client runs UID MOVE (producing new UIDs
// and expunges in the source folder), Outpost preserves manual_remove and
// manual_add Mail View overrides across both normal Message-ID and blank
// Message-ID messages (leaving message_id_header pure), re-classifies auto
// views on move-inserts, and supports Undo using pre-move override keys.
func TestInteropMailViewsExternalMovePreservesOverrides(t *testing.T) {
	t.Parallel()

	stack := mailinterop.StartStack(t, map[string]string{interopAliceEmail: interopAlicePass}, false)
	d := stack.Dovecot
	d.CreateMailbox(t, interopAliceEmail, "Projects")

	newsRaw := strings.Join([]string{
		"From: Digest <editor@digest.example>",
		"To: " + interopAliceEmail,
		"Subject: Dovecot External Move Newsletter",
		"Date: " + localCopyRecent.Format(time.RFC1123Z),
		"Message-ID: <interop-views-news-1@digest.example>",
		"List-Unsubscribe: <https://digest.example/unsub/1>",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Weekly digest body.",
		"",
	}, "\r\n")
	blankRaw := strings.Join([]string{
		"From: Friend <friend@external.example>",
		"To: " + interopAliceEmail,
		"Subject: Dovecot Blank MessageID Invite",
		"Date: " + localCopyRecent.Add(time.Minute).Format(time.RFC1123Z),
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Let us grab dinner at 7pm.",
		"",
	}, "\r\n")
	notifRaw := strings.Join([]string{
		"From: Alerts <no-reply@alerts.example>",
		"To: " + interopAliceEmail,
		"Subject: Dovecot External Move Alert",
		"Date: " + localCopyRecent.Add(2*time.Minute).Format(time.RFC1123Z),
		"Message-ID: <interop-views-alert-1@alerts.example>",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Security alert body.",
		"",
	}, "\r\n")

	uidNews := d.AppendMessage(t, interopAliceEmail, "INBOX", []byte(newsRaw), localCopyRecent)
	uidBlank := d.AppendMessage(t, interopAliceEmail, "INBOX", []byte(blankRaw), localCopyRecent.Add(time.Minute))
	uidNotif := d.AppendMessage(t, interopAliceEmail, "INBOX", []byte(notifRaw), localCopyRecent.Add(2*time.Minute))

	f := newIsolationFixture(t, testutil.WithProviderNetwork(stack.ProviderNetwork(true)))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createInteropIMAPAccount(t, f, false)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inbox := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	newsMsg := inbox["Dovecot External Move Newsletter"]
	blankMsg := inbox["Dovecot Blank MessageID Invite"]
	notifMsg := inbox["Dovecot External Move Alert"]
	if newsMsg.ID == "" || blankMsg.ID == "" || notifMsg.ID == "" {
		t.Fatalf("missing synced messages in INBOX: %+v", inbox)
	}

	viewSubjects := func(viewID string) []string {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailViewsAPIPath+"/"+viewID+"/messages?limit=50", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		page := decodeIsolation[pagination.Page[mail.MailMessageSummary]](t, raw)
		out := make([]string, 0, len(page.Items))
		for _, it := range page.Items {
			out = append(out, it.Subject)
		}
		return out
	}

	// Verify initial automatic classification.
	if got := viewSubjects(mail.MailViewNewsletters); !slices.Equal(got, []string{"Dovecot External Move Newsletter"}) {
		t.Fatalf("initial newsletters = %v, want [Dovecot External Move Newsletter]", got)
	}
	if got := viewSubjects(mail.MailViewNotifications); !slices.Equal(got, []string{"Dovecot External Move Alert"}) {
		t.Fatalf("initial notifications = %v, want [Dovecot External Move Alert]", got)
	}
	if got := viewSubjects(mail.MailViewInvites); len(got) != 0 {
		t.Fatalf("initial invites = %v, want empty", got)
	}

	// Apply manual_remove on Newsletter and manual_add on blank-Message-ID message.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+mail.MailViewNewsletters+"/overrides", map[string]any{
		"action":      mail.MailViewOverrideRemove,
		"message_ids": []string{newsMsg.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	newsRemoved := decodeIsolation[mail.MailViewOverrideResult](t, raw)

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+mail.MailViewInvites+"/overrides", map[string]any{
		"action":      mail.MailViewOverrideAdd,
		"message_ids": []string{blankMsg.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	if got := viewSubjects(mail.MailViewNewsletters); len(got) != 0 {
		t.Fatalf("newsletters after manual_remove = %v, want empty", got)
	}
	if got := viewSubjects(mail.MailViewInvites); !slices.Equal(got, []string{"Dovecot Blank MessageID Invite"}) {
		t.Fatalf("invites after manual_add = %v, want [Dovecot Blank MessageID Invite]", got)
	}

	// External IMAP client moves all three messages out of INBOX into Projects on Dovecot.
	extClient := d.DialIMAP(t, interopAliceEmail)
	defer func() { _ = extClient.Close() }()
	if _, err := extClient.Select("INBOX", nil).Wait(); err != nil {
		t.Fatalf("external IMAP SELECT INBOX: %v", err)
	}
	if _, err := extClient.Move(imap.UIDSetNum(uidNews, uidBlank, uidNotif), "Projects").Wait(); err != nil {
		t.Fatalf("external IMAP UID MOVE to Projects: %v", err)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "INBOX"); len(got) != 0 {
		t.Fatalf("Dovecot INBOX after external move = %v, want empty", got)
	}
	if got := dovecotSubjects(t, d, interopAliceEmail, "Projects"); len(got) != 3 {
		t.Fatalf("Dovecot Projects after external move = %v, want 3 messages", got)
	}

	// Sync Outpost. Mail Views show Inbox mail only, so mail moved into Projects leaves every view.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	for _, viewID := range []string{mail.MailViewNewsletters, mail.MailViewInvites, mail.MailViewNotifications} {
		if got := viewSubjects(viewID); len(got) != 0 {
			t.Fatalf("%s after external Dovecot move to Projects = %v, want empty", viewID, got)
		}
	}

	// Verify the moved blank-Message-ID message is a fresh row with synthetic view_override_key
	// and completely untouched blank message_id_header.
	var movedBlankID, blankMsgIDHdr, blankOverrideKey string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `
		SELECT id, message_id_header, view_override_key
		FROM mail_messages
		WHERE workspace_id = ? AND subject = 'Dovecot Blank MessageID Invite'
	`, f.alice.WorkspaceID).Scan(&movedBlankID, &blankMsgIDHdr, &blankOverrideKey); err != nil {
		t.Fatalf("query moved blank-Message-ID row: %v", err)
	}
	if movedBlankID == blankMsg.ID {
		t.Fatalf("expected external move to create a new message row, still got %s", movedBlankID)
	}
	if blankMsgIDHdr != "" {
		t.Fatalf("message_id_header polluted to %q, must remain blank", blankMsgIDHdr)
	}
	if !strings.HasPrefix(blankOverrideKey, "outpost-local-") || !strings.HasSuffix(blankOverrideKey, "@local.invalid") {
		t.Fatalf("view_override_key = %q, want synthetic outpost-local-*@local.invalid", blankOverrideKey)
	}

	// The external client moves all three back into INBOX. Every override and auto-classification
	// survived both moves.
	if _, err := extClient.Select("Projects", nil).Wait(); err != nil {
		t.Fatalf("external IMAP SELECT Projects: %v", err)
	}
	if _, err := extClient.Move(imap.SeqSetNum(1, 2, 3), "INBOX").Wait(); err != nil {
		t.Fatalf("external IMAP MOVE back to INBOX: %v", err)
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	if got := viewSubjects(mail.MailViewNewsletters); len(got) != 0 {
		t.Fatalf("newsletters after move back to INBOX = %v, want empty (manual_remove preserved)", got)
	}
	if got := viewSubjects(mail.MailViewInvites); !slices.Equal(got, []string{"Dovecot Blank MessageID Invite"}) {
		t.Fatalf("invites after move back to INBOX = %v, want [Dovecot Blank MessageID Invite] (manual_add preserved)", got)
	}
	if got := viewSubjects(mail.MailViewNotifications); !slices.Equal(got, []string{"Dovecot External Move Alert"}) {
		t.Fatalf("notifications after move back to INBOX = %v, want [Dovecot External Move Alert]", got)
	}

	// Undo the pre-move manual_remove on the Newsletter (stale message_id falls back to account_id + view_override_key).
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailViewsAPIPath+"/"+mail.MailViewNewsletters+"/overrides/undo", map[string]any{
		"items": []map[string]any{{
			"account_id":        newsRemoved.Previous[0].AccountID,
			"message_id":        newsRemoved.Previous[0].MessageID,
			"view_override_key": newsRemoved.Previous[0].ViewOverrideKey,
			"previous_override": newsRemoved.Previous[0].PreviousOverride,
		}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	if got := viewSubjects(mail.MailViewNewsletters); !slices.Equal(got, []string{"Dovecot External Move Newsletter"}) {
		t.Fatalf("newsletters after post-move undo = %v, want [Dovecot External Move Newsletter]", got)
	}
}
