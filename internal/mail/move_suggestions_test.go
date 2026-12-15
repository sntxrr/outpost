package mail

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func insertSuggestionSeedMsg(f *threadFixture, acctID, folderID, subject, fromAddr, listID string, at time.Time) (msgID, threadID string) {
	f.t.Helper()
	var maxUID int64
	_ = f.store.Reader().QueryRowContext(f.t.Context(), `SELECT COALESCE(MAX(uid), 0) FROM mail_messages WHERE folder_id = ?`, folderID).Scan(&maxUID)
	if f.uid <= maxUID {
		f.uid = maxUID + 1
	}
	msgID = f.insert(f.ws, acctID, folderID, seedMsg{subject: subject})[0]
	threadID = id.MustNew(id.PrefixThread)
	if at.IsZero() {
		at = f.svc.clock.Now().UTC()
	}
	ts := db.FormatTime(at.UTC())
	f.exec(`UPDATE mail_messages SET thread_id = ?, from_address = ?, list_id = ?, received_at = ?, sort_at = ? WHERE id = ?`,
		threadID, fromAddr, listID, ts, ts, msgID)
	return msgID, threadID
}

func TestNormalizeMoveSubject(t *testing.T) {
	t.Parallel()

	cases := []struct {
		in   string
		want string
	}{
		{"Q4 Budget Review", "q4 budget review"},
		{"Re: Q4 Budget Review", "q4 budget review"},
		{"RE: Fwd: Fw:   Q4   Budget\tReview  ", "q4 budget review"},
		{"Re[2]: Fwd (3): Project Kickoff", "project kickoff"},
		{"Re:", ""},
		{"   Fwd:  Re:   ", ""},
		{"", ""},
		{"Reimbursement request", "reimbursement request"},
		{"FWIW: notes", "fwiw: notes"},
	}
	for _, tc := range cases {
		if got := normalizeMoveSubject(tc.in); got != tc.want {
			t.Errorf("normalizeMoveSubject(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestNormalizeMoveSenderAndListID(t *testing.T) {
	t.Parallel()

	addr, dom := normalizeMoveSender("  Alice@Acme.Example. ")
	if addr != "alice@acme.example." || dom != "acme.example" {
		t.Fatalf("normalizeMoveSender = (%q, %q), want (alice@acme.example., acme.example)", addr, dom)
	}
	addr, dom = normalizeMoveSender("Bob@Gmail.COM")
	if addr != "bob@gmail.com" || dom != "gmail.com" {
		t.Fatalf("normalizeMoveSender = (%q, %q), want (bob@gmail.com, gmail.com)", addr, dom)
	}
	for _, webmail := range []string{
		"gmail.com", "outlook.com", "hotmail.com", "live.com", "icloud.com", "me.com",
		"yahoo.com", "yahoo.co.uk", "yahoo.co.jp", "hotmail.co.uk", "outlook.de",
		"gmx.de", "web.de", "orange.fr", "btinternet.com", "mail.ru",
		"proton.me", "protonmail.com", "fastmail.com",
	} {
		if !isConsumerWebmailDomain(webmail) {
			t.Errorf("isConsumerWebmailDomain(%q) = false, want true", webmail)
		}
	}
	if isConsumerWebmailDomain("acme.example") {
		t.Error("isConsumerWebmailDomain(acme.example) = true, want false")
	}

	if got := normalizeMoveListID("Engineering Digest <Eng.Lists.Acme.Example>"); got != "eng.lists.acme.example" {
		t.Errorf("normalizeMoveListID with display name = %q", got)
	}
	if got := normalizeMoveListID(" <dev.lists.acme.example> "); got != "dev.lists.acme.example" {
		t.Errorf("normalizeMoveListID angle only = %q", got)
	}
	if got := normalizeMoveListID("plain.list.id"); got != "plain.list.id" {
		t.Errorf("normalizeMoveListID plain = %q", got)
	}
}

func TestMoveSuggestionsHybridRankingAndSpecificity(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acctID := f.account(f.ws)
	inboxID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	archiveID := f.folder(f.ws, acctID, "Archive", RoleArchive)
	trashID := f.folder(f.ws, acctID, "Trash", RoleTrash)
	spamID := f.folder(f.ws, acctID, "Spam", RoleSpam)
	sentID := f.folder(f.ws, acctID, "Sent", RoleSent)
	draftsID := f.folder(f.ws, acctID, "Drafts", RoleDrafts)
	snoozedID := f.folder(f.ws, acctID, "Snoozed", RoleSnoozed)

	subjFolder := f.folder(f.ws, acctID, "SubjectFolder", "")
	listFolder := f.folder(f.ws, acctID, "ListFolder", "")
	senderFolder := f.folder(f.ws, acctID, "SenderFolder", "")
	domainFolder := f.folder(f.ws, acctID, "DomainFolder", "")
	webmailFolder := f.folder(f.ws, acctID, "WebmailFolder", "")
	nonSelectable := f.folder(f.ws, acctID, "ContainerOnly", "")
	f.exec(`UPDATE mail_folders SET selectable = 0 WHERE id = ?`, nonSelectable)

	nowStr := db.FormatTime(f.svc.clock.Now().UTC())
	seedHist := func(folderID, sender, domain, listID, subj string) {
		t.Helper()
		if _, err := f.store.WriteQueries().InsertMailMoveHistory(t.Context(), sqlcgen.InsertMailMoveHistoryParams{
			WorkspaceID:       f.ws,
			MailAccountID:     acctID,
			FolderID:          folderID,
			MessageID:         "msg_seed",
			SenderAddress:     sender,
			SenderDomain:      domain,
			ListID:            listID,
			NormalizedSubject: subj,
			MovedAt:           nowStr,
		}); err != nil {
			t.Fatalf("InsertMailMoveHistory: %v", err)
		}
	}

	// System folders and non-selectable folders with matching history must never be Suggested.
	for _, sysID := range []string{inboxID, archiveID, trashID, spamID, sentID, draftsID, snoozedID, nonSelectable} {
		seedHist(sysID, "alice@acme.example", "acme.example", "eng.acme.example", "q4 roadmap")
	}

	// Custom folders matching each distinct signal tier.
	seedHist(domainFolder, "colleague@acme.example", "acme.example", "", "unrelated")
	seedHist(senderFolder, "alice@acme.example", "acme.example", "", "something else")
	seedHist(listFolder, "other@other.example", "other.example", "eng.acme.example", "another topic")
	seedHist(subjFolder, "bob@vendor.example", "vendor.example", "", "q4 roadmap")
	seedHist(webmailFolder, "friend@gmail.com", "gmail.com", "", "weekend hike")

	// Target 1: matches all 4 tiers -> top 3 must be same_subject > mailing_list > sender (capped at 3).
	targetAll, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Re: Fwd: Q4   Roadmap", "alice@acme.example", "Eng List <eng.acme.example>", time.Time{})

	got, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		MessageIDs:     []string{targetAll},
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(all): %v", err)
	}
	wantAll := []MailFolderSuggestion{
		{FolderID: subjFolder, Reason: FolderSuggestionReasonSameSubject},
		{FolderID: listFolder, Reason: FolderSuggestionReasonMailingList},
		{FolderID: senderFolder, Reason: FolderSuggestionReasonSender},
	}
	if !slices.Equal(got.Suggested, wantAll) {
		t.Fatalf("Suggested(all) = %+v, want %+v", got.Suggested, wantAll)
	}
	if len(got.Recent) != 4 {
		t.Fatalf("Recent length = %d (%v), want 4", len(got.Recent), got.Recent)
	}

	// Target 2: different sender at same non-webmail domain -> matches domainFolder with reason "domain".
	targetDomain, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Brand new topic", "newperson@acme.example", "", time.Time{})
	gotDomain, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		MessageIDs:     []string{targetDomain},
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(domain): %v", err)
	}
	if len(gotDomain.Suggested) == 0 || gotDomain.Suggested[0].Reason != FolderSuggestionReasonDomain {
		t.Fatalf("Suggested(domain) = %+v, want domain suggestion", gotDomain.Suggested)
	}

	// Target 3: different sender at gmail.com -> consumer webmail domain must NOT trigger domain suggestion.
	targetWebmailOther, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Unrelated gmail", "stranger@gmail.com", "", time.Time{})
	gotWebmailOther, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		MessageIDs:     []string{targetWebmailOther},
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(webmail other): %v", err)
	}
	if len(gotWebmailOther.Suggested) != 0 {
		t.Fatalf("Suggested(webmail stranger) = %+v, want empty (consumer webmail domain ignored)", gotWebmailOther.Suggested)
	}

	// Target 4: exact sender at gmail.com -> exact sender STILL works even on consumer webmail!
	targetWebmailExact, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Another note from friend", "friend@gmail.com", "", time.Time{})
	gotWebmailExact, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		MessageIDs:     []string{targetWebmailExact},
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(webmail exact): %v", err)
	}
	wantWebmailExact := []MailFolderSuggestion{{FolderID: webmailFolder, Reason: FolderSuggestionReasonSender}}
	if !slices.Equal(gotWebmailExact.Suggested, wantWebmailExact) {
		t.Fatalf("Suggested(webmail exact) = %+v, want %+v", gotWebmailExact.Suggested, wantWebmailExact)
	}

	// Source folder exclusion: when already inside subjFolder, subjFolder must not be suggested or in Recent.
	msgInSubj, _ := insertSuggestionSeedMsg(f, acctID, subjFolder, "Re: Q4 Roadmap", "bob@vendor.example", "", time.Time{})
	gotFromSubj, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: subjFolder,
		MessageIDs:     []string{msgInSubj},
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(from source): %v", err)
	}
	for _, s := range gotFromSubj.Suggested {
		if s.FolderID == subjFolder {
			t.Fatalf("source folder %s appeared in Suggested: %+v", subjFolder, gotFromSubj.Suggested)
		}
	}
	if slices.Contains(gotFromSubj.Recent, subjFolder) {
		t.Fatalf("source folder %s appeared in Recent: %+v", subjFolder, gotFromSubj.Recent)
	}
}

func TestMoveSuggestionsZeroColdStartAndRecencyDecay(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acctID := f.account(f.ws)
	inboxID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	oldFolder := f.folder(f.ws, acctID, "OldReceipts", "")
	newFolder := f.folder(f.ws, acctID, "Receipts2026", "")

	// Zero cold-start: mail_move_history is completely empty, but OldReceipts already holds synced mail.
	insertSuggestionSeedMsg(f, acctID, oldFolder, "Monthly Receipt", "billing@utility.example", "", time.Time{})
	target, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "New bill", "billing@utility.example", "", time.Time{})

	coldGot, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		MessageIDs:     []string{target},
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(cold-start): %v", err)
	}
	if len(coldGot.Suggested) != 1 || coldGot.Suggested[0].FolderID != oldFolder || coldGot.Suggested[0].Reason != FolderSuggestionReasonSender {
		t.Fatalf("cold-start Suggested = %+v, want [%s/sender]", coldGot.Suggested, oldFolder)
	}

	// Recency decay: a stale manual move to oldFolder (120 days ago) loses to a fresh manual move to newFolder today.
	staleTime := db.FormatTime(f.svc.clock.Now().UTC().Add(-120 * 24 * time.Hour))
	freshTime := db.FormatTime(f.svc.clock.Now().UTC())
	if _, err := f.store.WriteQueries().InsertMailMoveHistory(t.Context(), sqlcgen.InsertMailMoveHistoryParams{
		WorkspaceID:       f.ws,
		MailAccountID:     acctID,
		FolderID:          oldFolder,
		MessageID:         "msg_stale",
		SenderAddress:     "vendor@supply.example",
		SenderDomain:      "supply.example",
		NormalizedSubject: "old order",
		MovedAt:           staleTime,
	}); err != nil {
		t.Fatalf("insert stale history: %v", err)
	}
	if _, err := f.store.WriteQueries().InsertMailMoveHistory(t.Context(), sqlcgen.InsertMailMoveHistoryParams{
		WorkspaceID:       f.ws,
		MailAccountID:     acctID,
		FolderID:          newFolder,
		MessageID:         "msg_fresh",
		SenderAddress:     "vendor@supply.example",
		SenderDomain:      "supply.example",
		NormalizedSubject: "new order",
		MovedAt:           freshTime,
	}); err != nil {
		t.Fatalf("insert fresh history: %v", err)
	}

	decayTarget, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Order 99", "vendor@supply.example", "", time.Time{})
	decayGot, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		MessageIDs:     []string{decayTarget},
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(decay): %v", err)
	}
	if len(decayGot.Suggested) < 2 || decayGot.Suggested[0].FolderID != newFolder || decayGot.Suggested[1].FolderID != oldFolder {
		t.Fatalf("recency decay Suggested = %+v, want %s before %s", decayGot.Suggested, newFolder, oldFolder)
	}
}

func TestMoveSuggestionsBulkVotingAnd50RowCap(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acctID := f.account(f.ws)
	inboxID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	sentID := f.folder(f.ws, acctID, "Sent", RoleSent)
	folderA := f.folder(f.ws, acctID, "Alpha", "")
	folderB := f.folder(f.ws, acctID, "Beta", "")

	nowStr := db.FormatTime(f.svc.clock.Now().UTC())
	for _, entry := range []struct {
		folderID, sender, domain string
	}{
		{folderA, "alpha@one.example", "one.example"},
		{folderB, "beta@two.example", "two.example"},
	} {
		if _, err := f.store.WriteQueries().InsertMailMoveHistory(t.Context(), sqlcgen.InsertMailMoveHistoryParams{
			WorkspaceID:   f.ws,
			MailAccountID: acctID,
			FolderID:      entry.folderID,
			MessageID:     "msg_seed",
			SenderAddress: entry.sender,
			SenderDomain:  entry.domain,
			MovedAt:       nowStr,
		}); err != nil {
			t.Fatalf("seed history: %v", err)
		}
	}

	// Bulk voting: 3 messages matching Beta vs 1 matching Alpha -> Beta wins.
	var bulkIDs []string
	mA, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "A1", "alpha@one.example", "", time.Time{})
	bulkIDs = append(bulkIDs, mA)
	for i := range 3 {
		mB, _ := insertSuggestionSeedMsg(f, acctID, inboxID, fmt.Sprintf("B%d", i), "beta@two.example", "", time.Time{})
		bulkIDs = append(bulkIDs, mB)
	}
	gotBulk, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		MessageIDs:     bulkIDs,
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(bulk): %v", err)
	}
	if len(gotBulk.Suggested) < 2 || gotBulk.Suggested[0].FolderID != folderB || gotBulk.Suggested[1].FolderID != folderA {
		t.Fatalf("bulk Suggested = %+v, want %s before %s", gotBulk.Suggested, folderB, folderA)
	}

	// 50-row cap: first 50 rows match Alpha; rows 51..110 (60 rows) match Beta -> Alpha must still win!
	var cappedIDs []string
	for i := range 50 {
		m, _ := insertSuggestionSeedMsg(f, acctID, inboxID, fmt.Sprintf("CapA-%d", i), "alpha@one.example", "", time.Time{})
		cappedIDs = append(cappedIDs, m)
	}
	for i := range 60 {
		m, _ := insertSuggestionSeedMsg(f, acctID, inboxID, fmt.Sprintf("CapB-%d", i), "beta@two.example", "", time.Time{})
		cappedIDs = append(cappedIDs, m)
	}
	gotCapped, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID:      acctID,
		SourceFolderID: inboxID,
		MessageIDs:     cappedIDs,
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(capped): %v", err)
	}
	if len(gotCapped.Suggested) != 1 || gotCapped.Suggested[0].FolderID != folderA {
		t.Fatalf("50-row cap Suggested = %+v, want only %s (rows beyond 50 ignored)", gotCapped.Suggested, folderA)
	}

	// Thread voting: a thread whose newest message is own reply in Sent still resolves the incoming Inbox message.
	_, threadID := insertSuggestionSeedMsg(f, acctID, inboxID, "Project sync", "alpha@one.example", "", f.svc.clock.Now().UTC().Add(-2*time.Hour))
	sentReply, _ := insertSuggestionSeedMsg(f, acctID, sentID, "Re: Project sync", "me@personal.example", "", f.svc.clock.Now().UTC().Add(-1*time.Hour))
	f.exec(`UPDATE mail_messages SET thread_id = ? WHERE id = ?`, threadID, sentReply)

	gotThread, err := f.svc.SuggestMoveFolders(t.Context(), f.ws, MailFolderSuggestionsParams{
		AccountID: acctID,
		ThreadIDs: []string{threadID},
	})
	if err != nil {
		t.Fatalf("SuggestMoveFolders(thread): %v", err)
	}
	if len(gotThread.Suggested) != 1 || gotThread.Suggested[0].FolderID != folderA {
		t.Fatalf("thread Suggested = %+v, want [%s/sender]", gotThread.Suggested, folderA)
	}
}

func TestMoveHistoryRecordingExclusionsUndoPruningAndCascades(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	var userID string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	acctID := f.account(f.ws)
	// Use a local POP3 account so moves settle immediately without needing a live IMAP server,
	// allowing immediate back-to-back Undo moves in this unit test.
	f.exec(`UPDATE mail_accounts SET protocol = 'pop3', provider = 'pop3' WHERE id = ?`, acctID)

	inboxID := f.folder(f.ws, acctID, "INBOX", RoleInbox)
	archiveID := f.folder(f.ws, acctID, "Archive", RoleArchive)
	trashID := f.folder(f.ws, acctID, "Trash", RoleTrash)
	spamID := f.folder(f.ws, acctID, "Spam", RoleSpam)
	projectsID := f.folder(f.ws, acctID, "Projects", "")
	clientsID := f.folder(f.ws, acctID, "Clients", "")

	countHistory := func() int {
		t.Helper()
		var n int
		if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mail_move_history WHERE workspace_id = ? AND mail_account_id = ?`, f.ws, acctID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	// Non-manual actions (Archive shortcut, Trash, Spam, Move to Inbox, manual move to Trash/Spam/Inbox) must NOT record history.
	mArch, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Arch", "a@ex.test", "", time.Time{})
	mTrash, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Trash", "b@ex.test", "", time.Time{})
	mSpam, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Spam", "c@ex.test", "", time.Time{})
	mDirectTrash, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "DirectTrash", "d@ex.test", "", time.Time{})
	mDirectSpam, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "DirectSpam", "ds@ex.test", "", time.Time{})
	mDirectInbox, _ := insertSuggestionSeedMsg(f, acctID, archiveID, "DirectInbox", "e@ex.test", "", time.Time{})

	for _, params := range []MessageActionParams{
		{Action: ActionArchive, MessageIDs: []string{mArch}, FolderID: inboxID},
		{Action: ActionTrash, MessageIDs: []string{mTrash}, FolderID: inboxID},
		{Action: ActionSpam, MessageIDs: []string{mSpam}, FolderID: inboxID},
		{Action: ActionMoveToInbox, MessageIDs: []string{mArch}, FolderID: archiveID},
		{Action: ActionMove, MessageIDs: []string{mDirectTrash}, FolderID: inboxID, DestinationFolderID: trashID},
		{Action: ActionMove, MessageIDs: []string{mDirectSpam}, FolderID: inboxID, DestinationFolderID: spamID},
		{Action: ActionMove, MessageIDs: []string{mDirectInbox}, FolderID: archiveID, DestinationFolderID: inboxID},
	} {
		res, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, params)
		if err != nil {
			t.Fatalf("ActOnMessages(%s): %v", params.Action, err)
		}
		for _, mv := range res.Moved {
			if mv.MoveHistoryID != 0 {
				t.Fatalf("action %s unexpectedly returned MoveHistoryID = %d", params.Action, mv.MoveHistoryID)
			}
		}
	}
	if n := countHistory(); n != 0 {
		t.Fatalf("history count after non-recorded actions = %d, want 0", n)
	}

	// Automated Mail Rule move (applyRuleActions) must NOT record history.
	mRule, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Auto rule", "bot@rules.example", "", time.Time{})
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: f.ws, ID: mRule})
		if err != nil {
			return err
		}
		dest, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: f.ws, ID: projectsID})
		if err != nil {
			return err
		}
		run := f.svc.newTriageRun(q, f.ws)
		_, err = run.applyRuleActions(ctx, []ruleMessageActionSpec{{Message: row, MoveDest: &dest}})
		return err
	}); err != nil {
		t.Fatalf("applyRuleActions: %v", err)
	}
	if n := countHistory(); n != 0 {
		t.Fatalf("history count after automated rule move = %d, want 0", n)
	}

	// Manual ActionMove to custom folder records history and returns MoveHistoryID.
	mManual, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Re: Proposal", "lead@client.example", "", time.Time{})
	moveRes, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action:              ActionMove,
		MessageIDs:          []string{mManual},
		FolderID:            inboxID,
		DestinationFolderID: projectsID,
	})
	if err != nil {
		t.Fatalf("manual ActionMove: %v", err)
	}
	if len(moveRes.Moved) != 1 || moveRes.Moved[0].MoveHistoryID <= 0 {
		t.Fatalf("manual ActionMove moved = %+v, want positive MoveHistoryID", moveRes.Moved)
	}
	if n := countHistory(); n != 1 {
		t.Fatalf("history count after manual move = %d, want 1", n)
	}

	// Clicking Undo (IsUndo + RevertMoveHistoryIDs) deletes the recorded history entry cleanly and records no new entry.
	undoRes, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action:               ActionMove,
		MessageIDs:           []string{mManual},
		DestinationFolderID:  inboxID,
		IsUndo:               true,
		RevertMoveHistoryIDs: []int64{moveRes.Moved[0].MoveHistoryID},
	})
	if err != nil {
		t.Fatalf("Undo ActionMove: %v", err)
	}
	if len(undoRes.Moved) != 1 || undoRes.Moved[0].MoveHistoryID != 0 {
		t.Fatalf("Undo moved = %+v, want MoveHistoryID=0", undoRes.Moved)
	}
	if n := countHistory(); n != 0 {
		t.Fatalf("history count after Undo = %d, want 0", n)
	}

	// Undo from custom folder A -> custom folder B with explicit RevertMoveHistoryIDs deletes only B's history and never records A!
	mMove1, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{mManual}, DestinationFolderID: clientsID,
	})
	if err != nil || len(mMove1.Moved) != 1 || mMove1.Moved[0].MoveHistoryID <= 0 {
		t.Fatalf("move to Clients: %v", err)
	}
	mMove2, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{mManual}, DestinationFolderID: projectsID,
	})
	if err != nil || len(mMove2.Moved) != 1 || mMove2.Moved[0].MoveHistoryID <= 0 {
		t.Fatalf("move Clients -> Projects: %v", err)
	}
	if n := countHistory(); n != 2 {
		t.Fatalf("history count before Undo = %d, want 2", n)
	}
	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action:               ActionMove,
		MessageIDs:           []string{mManual},
		DestinationFolderID:  clientsID,
		IsUndo:               true,
		RevertMoveHistoryIDs: []int64{mMove2.Moved[0].MoveHistoryID},
	}); err != nil {
		t.Fatalf("Undo Projects -> Clients: %v", err)
	}
	if n := countHistory(); n != 1 {
		t.Fatalf("history count after Undo = %d, want 1 (only original Clients move kept)", n)
	}

	// Undo of an unrecorded action (IsUndo: true with no RevertMoveHistoryIDs, e.g. Archive shortcut)
	// must NOT delete an earlier unrelated manual move into Archive.
	mManualArch, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{mManual}, DestinationFolderID: archiveID,
	})
	if err != nil || len(mManualArch.Moved) != 1 || mManualArch.Moved[0].MoveHistoryID <= 0 {
		t.Fatalf("manual move to Archive: %v", err)
	}
	if n := countHistory(); n != 2 {
		t.Fatalf("history count after manual Archive move = %d, want 2", n)
	}
	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{mManual}, DestinationFolderID: inboxID, IsUndo: true,
	}); err != nil {
		t.Fatalf("unrecorded Archive Undo: %v", err)
	}
	if n := countHistory(); n != 2 {
		t.Fatalf("history count after unrecorded Undo = %d, want 2 (earlier manual Archive move preserved)", n)
	}
	// Clean up the manual Archive row so the Clients cascade check below expects 0.
	if err := f.store.WriteQueries().DeleteMailMoveHistoryByIDs(t.Context(), sqlcgen.DeleteMailMoveHistoryByIDsParams{
		WorkspaceID: f.ws, Ids: []int64{mManualArch.Moved[0].MoveHistoryID},
	}); err != nil {
		t.Fatal(err)
	}

	// Cascade on folder deletion: deleting Clients removes its history rows.
	f.exec(`DELETE FROM mail_folders WHERE id = ?`, clientsID)
	if n := countHistory(); n != 0 {
		t.Fatalf("history count after folder delete cascade = %d, want 0", n)
	}

	// Age & count pruning bounds: insert 505 fresh rows + 2 expired rows (>180 days), then trigger prune via a manual move.
	expiredAt := db.FormatTime(f.svc.clock.Now().UTC().Add(-(maxMoveHistoryAge + 24*time.Hour)))
	freshAt := db.FormatTime(f.svc.clock.Now().UTC().Add(-time.Hour))
	for range 2 {
		if _, err := f.store.WriteQueries().InsertMailMoveHistory(t.Context(), sqlcgen.InsertMailMoveHistoryParams{
			WorkspaceID: f.ws, MailAccountID: acctID, FolderID: projectsID, MessageID: "msg_old", MovedAt: expiredAt,
		}); err != nil {
			t.Fatal(err)
		}
	}
	for range maxMoveHistoryPerAccount + 5 {
		if _, err := f.store.WriteQueries().InsertMailMoveHistory(t.Context(), sqlcgen.InsertMailMoveHistoryParams{
			WorkspaceID: f.ws, MailAccountID: acctID, FolderID: projectsID, MessageID: "msg_bulk", MovedAt: freshAt,
		}); err != nil {
			t.Fatal(err)
		}
	}
	mTrigger, _ := insertSuggestionSeedMsg(f, acctID, inboxID, "Trigger prune", "p@ex.test", "", time.Time{})
	if _, err := f.svc.ActOnMessages(t.Context(), f.ws, userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{mTrigger}, DestinationFolderID: projectsID,
	}); err != nil {
		t.Fatalf("prune trigger move: %v", err)
	}
	if n := countHistory(); n != maxMoveHistoryPerAccount {
		t.Fatalf("history count after prune = %d, want %d", n, maxMoveHistoryPerAccount)
	}
	var expiredRemaining int
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM mail_move_history WHERE workspace_id = ? AND moved_at = ?`, f.ws, expiredAt).Scan(&expiredRemaining); err != nil {
		t.Fatal(err)
	}
	if expiredRemaining != 0 {
		t.Fatalf("expired rows remaining = %d, want 0", expiredRemaining)
	}
}
