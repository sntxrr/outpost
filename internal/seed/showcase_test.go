package seed_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/seed"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

func TestParseAnchorTime(t *testing.T) {
	t.Parallel()

	pst := time.FixedZone("PST", -8*3600)

	def, err := seed.ParseAnchorTime("", pst)
	if err != nil {
		t.Fatalf("ParseAnchorTime empty: %v", err)
	}
	wantDef := time.Date(2026, 12, 8, 9, 0, 0, 0, pst)
	if !def.Equal(wantDef) || def.Location() != pst {
		t.Fatalf("empty anchor = %v, want %v", def, wantDef)
	}

	rfc, err := seed.ParseAnchorTime("2026-12-08T09:00:00-05:00", pst)
	if err != nil {
		t.Fatalf("ParseAnchorTime RFC3339: %v", err)
	}
	if got := rfc.Format(time.RFC3339); got != "2026-12-08T09:00:00-05:00" {
		t.Fatalf("RFC3339 anchor = %q, want 2026-12-08T09:00:00-05:00", got)
	}

	localDT, err := seed.ParseAnchorTime("2026-12-08T10:30:00", pst)
	if err != nil {
		t.Fatalf("ParseAnchorTime local datetime: %v", err)
	}
	wantLocalDT := time.Date(2026, 12, 8, 10, 30, 0, 0, pst)
	if !localDT.Equal(wantLocalDT) {
		t.Fatalf("local datetime anchor = %v, want %v", localDT, wantLocalDT)
	}

	dateOnly, err := seed.ParseAnchorTime("2026-11-17", pst)
	if err != nil {
		t.Fatalf("ParseAnchorTime date only: %v", err)
	}
	wantDateOnly := time.Date(2026, 11, 17, 9, 0, 0, 0, pst)
	if !dateOnly.Equal(wantDateOnly) {
		t.Fatalf("date-only anchor = %v, want %v", dateOnly, wantDateOnly)
	}

	if _, err := seed.ParseAnchorTime("not-a-date", pst); err == nil {
		t.Fatal("expected error for invalid anchor timestamp")
	}
}

func TestRunShowcaseWorkspace(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	dbtest.SeedMigratedDB(t, dataDir)
	fastArgon := app.TestArgon2Params()
	anchor := time.Date(2026, 12, 8, 9, 0, 0, 0, time.FixedZone("PST", -8*3600))

	opts := seed.DefaultShowcaseOptions()
	opts.DataDir = dataDir
	opts.Anchor = anchor
	opts.Argon2Params = &fastArgon

	res, err := seed.RunShowcase(t.Context(), opts)
	if err != nil {
		t.Fatalf("seed.RunShowcase: %v", err)
	}

	if res.Mode != "showcase" {
		t.Errorf("Mode = %q, want showcase", res.Mode)
	}
	if res.Email != seed.ShowcaseUserEmail || res.Username != seed.ShowcaseUsername {
		t.Errorf("user = (%q, %q), want (%q, %q)", res.Email, res.Username, seed.ShowcaseUserEmail, seed.ShowcaseUsername)
	}
	if res.Password != seed.ShowcasePassword {
		t.Errorf("Password = %q, want %q", res.Password, seed.ShowcasePassword)
	}
	if res.Anchor != anchor.Format(time.RFC3339) {
		t.Errorf("Anchor = %q, want %q", res.Anchor, anchor.Format(time.RFC3339))
	}
	if res.SQLiteBusyLogs != 0 {
		t.Fatalf("SQLiteBusyLogs = %d, want 0", res.SQLiteBusyLogs)
	}
	if res.UserID == "" || res.WorkspaceID == "" || res.MailAccountID == "" {
		t.Fatalf("missing IDs in result: %+v", res)
	}

	// Verify counts across every App.
	c := res.Counts
	if c.MailAccounts != 1 || c.MailMessages != 8 || c.MailThreads != 7 || c.MailFTSRows != 8 {
		t.Errorf("unexpected mail counts: accounts=%d messages=%d threads=%d fts=%d", c.MailAccounts, c.MailMessages, c.MailThreads, c.MailFTSRows)
	}
	if c.Calendars != 4 || c.CalendarEvents != 17 || c.CalendarFTS < 17 {
		t.Errorf("unexpected calendar counts: calendars=%d events=%d fts=%d", c.Calendars, c.CalendarEvents, c.CalendarFTS)
	}
	if c.AddressBooks != 3 || c.Contacts != 34 || c.ContactGroups != 5 || c.ContactsFTS != 34 {
		t.Errorf("unexpected contact counts: books=%d contacts=%d groups=%d fts=%d", c.AddressBooks, c.Contacts, c.ContactGroups, c.ContactsFTS)
	}
	if c.Tasks != 17 || c.TasksFTSRows != 17 {
		t.Errorf("unexpected task counts: tasks=%d fts=%d", c.Tasks, c.TasksFTSRows)
	}
	if c.Notes != 10 || c.NotesFTSRows != 10 {
		t.Errorf("unexpected note counts: notes=%d fts=%d", c.Notes, c.NotesFTSRows)
	}
	if c.DriveFiles != 7 || c.DriveFTSRows == 0 {
		t.Errorf("unexpected drive counts: files=%d fts=%d", c.DriveFiles, c.DriveFTSRows)
	}
	if c.ShareLinks != 1 {
		t.Errorf("ShareLinks = %d, want 1", c.ShareLinks)
	}

	// Boot a real Instance over the seeded data directory to inspect through Outpost's own services.
	inst := openSeededInstance(t, dataDir, res.WorkspaceID, &fastArgon)

	// 1. Mail: Personal account, custom folders, Kyoto thread (2 msgs, attachment, pinned, starred, unread), unread count 2.
	folders, err := inst.Mail().ListFolders(t.Context(), res.WorkspaceID, res.MailAccountID)
	if err != nil {
		t.Fatalf("ListFolders: %v", err)
	}
	var inboxFolder mail.MailFolderResource
	folderNames := make([]string, 0, len(folders))
	for _, f := range folders {
		folderNames = append(folderNames, f.IMAPName)
		if f.Role == mail.RoleInbox {
			inboxFolder = f
		}
	}
	for _, wantFolder := range []string{"INBOX", "Drafts", "Sent", "Archive", "Trash", "Receipts", "Travel"} {
		if !slices.Contains(folderNames, wantFolder) {
			t.Errorf("missing mail folder %q in %v", wantFolder, folderNames)
		}
	}
	if inboxFolder.UnreadCount != 3 {
		t.Errorf("Inbox unread count = %d, want 3", inboxFolder.UnreadCount)
	}

	convs, err := inst.Mail().ListConversations(t.Context(), res.WorkspaceID, mail.ListConversationsParams{
		AccountID: res.MailAccountID,
		FolderID:  inboxFolder.ID,
		Limit:     20,
	})
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	if len(convs.Items) != 7 {
		t.Fatalf("Inbox conversations = %d, want 7", len(convs.Items))
	}
	kyotoConv := convs.Items[0]
	if kyotoConv.Subject != "Kyoto guesthouse confirmation & walking map" {
		t.Errorf("first conversation subject = %q, want Kyoto thread pinned first", kyotoConv.Subject)
	}
	if !kyotoConv.IsPinned || !kyotoConv.IsFlagged || kyotoConv.IsRead || !kyotoConv.HasAttachments || kyotoConv.MessageCount != 2 {
		t.Errorf("Kyoto thread state = pinned:%v flagged:%v read:%v attach:%v msgs:%d, want true/true/false/true/2",
			kyotoConv.IsPinned, kyotoConv.IsFlagged, kyotoConv.IsRead, kyotoConv.HasAttachments, kyotoConv.MessageCount)
	}
	kyotoDetail, err := inst.Mail().GetConversation(t.Context(), res.WorkspaceID, kyotoConv.ID, false)
	if err != nil {
		t.Fatalf("GetConversation(kyoto): %v", err)
	}
	if len(kyotoDetail.Messages) != 2 {
		t.Fatalf("Kyoto conversation message count = %d, want 2", len(kyotoDetail.Messages))
	}
	samMsg, err := inst.Mail().GetMessage(t.Context(), res.WorkspaceID, kyotoDetail.Messages[0].ID)
	if err != nil {
		t.Fatalf("GetMessage(sam): %v", err)
	}
	if len(samMsg.Attachments) != 1 || samMsg.Attachments[0].Filename != "Kyoto-Walking-Plan.csv" {
		t.Fatalf("Sam reply attachments = %+v, want 1 Kyoto-Walking-Plan.csv", samMsg.Attachments)
	}
	storageSlug, err := inst.DB().Queries().GetDriveStorageSlug(t.Context(), res.WorkspaceID)
	if err != nil {
		t.Fatalf("GetDriveStorageSlug: %v", err)
	}
	wsRoot := filepath.Join(inst.Config().LocalStorageRoot(), "users", storageSlug)
	csvBytes, err := os.ReadFile(filepath.Join(wsRoot, "Travel", "Kyoto-Walking-Plan.csv"))
	if err != nil {
		t.Fatalf("read Travel/Kyoto-Walking-Plan.csv: %v", err)
	}
	if samMsg.Attachments[0].SizeBytes != int64(len(csvBytes)) {
		t.Errorf("Kyoto CSV attachment size = %d, Drive file size = %d", samMsg.Attachments[0].SizeBytes, len(csvBytes))
	}
	if !strings.Contains(string(csvBytes), "Mon,2026-12-14,") || !strings.Contains(string(csvBytes), "Thu,2026-12-17,") {
		t.Errorf("expected anchor-derived 4-day Kyoto CSV (2026-12-14..2026-12-17), got:\n%s", string(csvBytes))
	}

	// Verify Calendars (4 distinct colors, 3 writable + 1 read-only) and events
	// spanning single, all-day, multi-day, recurring, and an incoming invitation.
	calsPage, err := inst.Calendar().ListCalendars(t.Context(), res.WorkspaceID, "", 20)
	if err != nil {
		t.Fatalf("ListCalendars: %v", err)
	}
	if len(calsPage.Items) != 4 {
		t.Fatalf("ListCalendars count = %d, want 4", len(calsPage.Items))
	}
	seenCalColors := make(map[string]string, len(calsPage.Items))
	var writableCals, readOnlyCals int
	var readOnlyCalID string
	for _, cal := range calsPage.Items {
		if prev, dup := seenCalColors[strings.ToLower(cal.Color)]; dup {
			t.Errorf("Calendar %q reuses color %s already used by %q", cal.Name, cal.Color, prev)
		}
		seenCalColors[strings.ToLower(cal.Color)] = cal.Name
		if cal.ReadOnly {
			readOnlyCals++
			readOnlyCalID = cal.ID
		} else {
			writableCals++
		}
	}
	if writableCals != 3 || readOnlyCals != 1 || readOnlyCalID == "" {
		t.Errorf("Calendar writability = writable:%d readOnly:%d, want 3/1", writableCals, readOnlyCals)
	}
	// Verify the read-only Studio Holidays calendar refuses user-origin mutations.
	allEvents, err := inst.Calendar().ListEvents(t.Context(), res.WorkspaceID, "", 50)
	if err != nil {
		t.Fatalf("ListEvents: %v", err)
	}
	var readOnlyEvent calendar.EventSummary
	for _, ev := range allEvents.Items {
		if ev.CalendarID == readOnlyCalID {
			readOnlyEvent = ev
			break
		}
	}
	if readOnlyEvent.ID == "" {
		t.Fatalf("read-only calendar %s has 0 events", readOnlyCalID)
	}
	blockedSummary := "Blocked Edit"
	if _, err := inst.Calendar().EditEvent(t.Context(), &authctx.Principal{
		UserID:      res.UserID,
		WorkspaceID: res.WorkspaceID,
	}, calendar.OriginUser(res.UserID, calendar.InvitationOptions{}), readOnlyEvent.ID, readOnlyEvent.ETag, calendar.EventScope{}, calendar.Fields{
		Summary: &blockedSummary,
	}, nil); err == nil {
		t.Errorf("EditEvent on read-only calendar %s succeeded, want error", readOnlyCalID)
	}

	// Verify Calendar occurrences across the anchor week (Sun Dec 6 – Sat Dec 12):
	// 13 base week events + 1 all-day event (Winter Studio Open House) + 1 incoming invitation = 15.
	occ, err := inst.Calendar().ListOccurrences(t.Context(), res.WorkspaceID, "2026-12-06", "2026-12-13", "America/Los_Angeles", "", 50)
	if err != nil {
		t.Fatalf("ListOccurrences: %v", err)
	}
	if len(occ.Items) != 15 {
		t.Errorf("anchor week occurrences = %d, want 15", len(occ.Items))
	}

	var sawAllDay, sawMultiDay, sawRecurring, sawInvitation bool
	for _, ev := range allEvents.Items {
		if ev.Recurring {
			sawRecurring = true
		}
		if len(ev.Start) == len(time.DateOnly) && len(ev.End) == len(time.DateOnly) {
			sawAllDay = true
			sDate, sErr := time.Parse(time.DateOnly, ev.Start)
			eDate, eErr := time.Parse(time.DateOnly, ev.End)
			if sErr == nil && eErr == nil && eDate.Sub(sDate) > 24*time.Hour {
				sawMultiDay = true
			}
		}
		if ev.Summary == "Oak Studio Q1 Materials Review" {
			detail, derr := inst.Calendar().GetEvent(t.Context(), res.WorkspaceID, ev.ID, "")
			if derr != nil {
				t.Fatalf("GetEvent(incoming invite): %v", derr)
			}
			if detail.Participation == calendar.ParticipationNeedsAction && detail.CanCounter {
				sawInvitation = true
			}
		}
	}
	if !sawAllDay || !sawMultiDay || !sawRecurring || !sawInvitation {
		t.Errorf("calendar variety flags = allDay:%v multiDay:%v recurring:%v invitation:%v, want all true",
			sawAllDay, sawMultiDay, sawRecurring, sawInvitation)
	}

	// Verify multi-book Contacts: 3 Address Books with distinct colors (2 writable + 1 read-only),
	// Contact Groups, >=30 contacts spanning A–Z and #, Elena Rostova's Dec 10 birthday, and Sam Lin linked tasks.
	booksPage, err := inst.Contacts().ListAddressBooks(t.Context(), res.WorkspaceID, "", 10)
	if err != nil {
		t.Fatalf("ListAddressBooks: %v", err)
	}
	if len(booksPage.Items) != 3 {
		t.Fatalf("ListAddressBooks count = %d, want 3", len(booksPage.Items))
	}
	bookBySlug := make(map[string]contacts.AddressBookView, len(booksPage.Items))
	seenColors := make(map[string]string, len(booksPage.Items))
	var writableBooks, readOnlyBooks int
	for _, b := range booksPage.Items {
		bookBySlug[b.Slug] = b
		if b.Color == "" {
			t.Errorf("Address Book %q (%s) has empty color", b.Name, b.Slug)
		}
		if prev, dup := seenColors[strings.ToLower(b.Color)]; dup {
			t.Errorf("Address Book %q reuses color %s already used by %q", b.Name, b.Color, prev)
		}
		seenColors[strings.ToLower(b.Color)] = b.Name
		if b.Writable {
			writableBooks++
		} else {
			readOnlyBooks++
		}
	}
	if writableBooks < 2 || readOnlyBooks < 1 {
		t.Errorf("Address Book writability = writable:%d readOnly:%d, want >=2 writable and >=1 read-only (%+v)", writableBooks, readOnlyBooks, booksPage.Items)
	}
	primaryBook, ok := bookBySlug["contacts"]
	if !ok || !primaryBook.Writable {
		t.Fatalf("primary Contacts book missing or read-only: %+v", primaryBook)
	}
	studioBook, ok := bookBySlug["studio"]
	if !ok || !studioBook.Writable {
		t.Fatalf("Studio book missing or read-only: %+v", studioBook)
	}
	dirBook, ok := bookBySlug["oak-studio-directory"]
	if !ok || dirBook.Writable {
		t.Fatalf("Oak Studio Directory book missing or writable: %+v", dirBook)
	}
	if primaryBook.ContactCount != 9 || studioBook.ContactCount != 13 || dirBook.ContactCount != 12 {
		t.Errorf("per-book contact counts = contacts:%d studio:%d dir:%d, want 9/13/12",
			primaryBook.ContactCount, studioBook.ContactCount, dirBook.ContactCount)
	}

	// Verify the read-only fixture book refuses user-origin mutations at the service boundary.
	dirContactsPage, err := inst.Contacts().ListContacts(t.Context(), res.WorkspaceID, contacts.ListContactsParams{
		AddressBookID: dirBook.ID,
		Limit:         1,
	})
	if err != nil {
		t.Fatalf("ListContacts(dirBook): %v", err)
	}
	if len(dirContactsPage.Items) == 0 {
		t.Fatalf("read-only book %q has 0 contacts", dirBook.Name)
	}
	firstName := "Blocked"
	if _, err := inst.Contacts().EditContact(t.Context(), &authctx.Principal{
		UserID:      res.UserID,
		WorkspaceID: res.WorkspaceID,
	}, contacts.OriginUser(res.UserID), dirContactsPage.Items[0].ID, dirContactsPage.Items[0].ETag, contacts.Edit{FirstName: &firstName}); err == nil {
		t.Errorf("EditContact on read-only book %q succeeded, want error", dirBook.Name)
	}

	// Verify Contact Groups across the seeded Address Books.
	wantBookGroups := map[string]map[string]int64{
		primaryBook.ID: {"Family": 2, "Friends": 3, "Work": 2},
		studioBook.ID:  {"Vendors": 8},
		dirBook.ID:     {"Team": 8},
	}
	for bID, wantGroups := range wantBookGroups {
		groupsPage, err := inst.Contacts().ListContactGroups(t.Context(), res.WorkspaceID, bID, "", 20)
		if err != nil {
			t.Fatalf("ListContactGroups(%s): %v", bID, err)
		}
		groupCounts := make(map[string]int64, len(groupsPage.Items))
		for _, g := range groupsPage.Items {
			if g.MemberCount != nil {
				groupCounts[g.Name] = *g.MemberCount
			}
		}
		for name, want := range wantGroups {
			if groupCounts[name] != want {
				t.Errorf("Address Book %s Contact Group %q member count = %d, want %d (all: %+v)", bID, name, groupCounts[name], want, groupCounts)
			}
		}
	}

	// Verify unified "All Contacts" list and A–Z / # index across all Address Books.
	allContactsPage, err := inst.Contacts().ListContacts(t.Context(), res.WorkspaceID, contacts.ListContactsParams{
		Limit: 50,
	})
	if err != nil {
		t.Fatalf("ListContacts(unified): %v", err)
	}
	if len(allContactsPage.Items) != 34 {
		t.Fatalf("ListContacts(unified) count = %d, want 34", len(allContactsPage.Items))
	}
	seenBooksInUnified := make(map[string]int, 3)
	for _, ct := range allContactsPage.Items {
		if ct.AddressBookID == "" {
			t.Errorf("unified Contact %q missing AddressBookID", ct.DisplayName)
		}
		seenBooksInUnified[ct.AddressBookID]++
	}
	if len(seenBooksInUnified) != 3 {
		t.Errorf("unified Contact list spanned %d books, want 3: %+v", len(seenBooksInUnified), seenBooksInUnified)
	}
	unifiedIndex, err := inst.Contacts().GetContactsIndex(t.Context(), res.WorkspaceID, contacts.ContactsIndexParams{})
	if err != nil {
		t.Fatalf("GetContactsIndex(unified): %v", err)
	}
	if unifiedIndex.TotalCount != 34 {
		t.Errorf("GetContactsIndex(unified) TotalCount = %d, want 34", unifiedIndex.TotalCount)
	}
	indexLetters := make(map[string]bool, len(unifiedIndex.Sections))
	for _, sec := range unifiedIndex.Sections {
		indexLetters[sec.Letter] = true
	}
	if !indexLetters["#"] {
		t.Errorf("GetContactsIndex(unified) missing '#' section; sections=%+v", unifiedIndex.Sections)
	}
	for ch := 'A'; ch <= 'Z'; ch++ {
		if !indexLetters[string(ch)] {
			t.Errorf("GetContactsIndex(unified) missing %q section; sections=%+v", string(ch), unifiedIndex.Sections)
		}
	}

	contactsPage, err := inst.Contacts().ListContacts(t.Context(), res.WorkspaceID, contacts.ListContactsParams{
		AddressBookID: primaryBook.ID,
		Limit:         20,
	})
	if err != nil {
		t.Fatalf("ListContacts(primary): %v", err)
	}
	if len(contactsPage.Items) != 9 {
		t.Fatalf("ListContacts(primary) count = %d, want 9", len(contactsPage.Items))
	}
	var samID, elenaID string
	for _, ct := range contactsPage.Items {
		switch ct.DisplayName {
		case "Sam Lin":
			samID = ct.ID
		case "Elena Rostova":
			elenaID = ct.ID
		}
	}
	if samID == "" || elenaID == "" {
		t.Fatalf("missing expected contacts: sam=%q elena=%q", samID, elenaID)
	}
	elenaDetail, err := inst.Contacts().GetContactDetail(t.Context(), res.WorkspaceID, elenaID)
	if err != nil {
		t.Fatalf("GetContactDetail(Elena): %v", err)
	}
	_, elenaDetails := contacts.Project(elenaDetail.Row.Card)
	var sawElenaBday bool
	for _, d := range elenaDetails {
		if d.Kind == "BDAY" && d.Value == "19921210" {
			sawElenaBday = true
		}
	}
	if !sawElenaBday {
		t.Errorf("Elena Rostova missing BDAY 19921210: %+v", elenaDetails)
	}
	samLinked, err := inst.Tasks().ListLinkedTasks(t.Context(), res.WorkspaceID, tasks.LinkKindContact, samID)
	if err != nil {
		t.Fatalf("ListLinkedTasks(Sam): %v", err)
	}
	if len(samLinked.Items) != 2 {
		t.Errorf("Sam Lin linked tasks = %d, want 2 (T-02, T-03)", len(samLinked.Items))
	}
	mailLinked, err := inst.Tasks().ListLinkedTasks(t.Context(), res.WorkspaceID, tasks.LinkKindEmail, samMsg.ID)
	if err != nil {
		t.Fatalf("ListLinkedTasks(Kyoto email): %v", err)
	}
	if len(mailLinked.Items) != 1 || mailLinked.Items[0].Ref != "T-03" {
		t.Errorf("Kyoto email linked tasks = %+v, want [T-03]", mailLinked.Items)
	}

	// Verify Marcus Chen's starred read message and Elena's unread message.
	var sawElena, sawMarcus bool
	for _, conv := range convs.Items {
		switch conv.Subject {
		case "Saturday morning coffee & bike loop?":
			sawElena = true
			if conv.IsRead || conv.IsFlagged || conv.IsPinned {
				t.Errorf("Elena email flags = read:%v flagged:%v pinned:%v, want false/false/false", conv.IsRead, conv.IsFlagged, conv.IsPinned)
			}
		case "Cedar shed timber quote — updated delivery":
			sawMarcus = true
			if !conv.IsRead || !conv.IsFlagged || conv.IsPinned {
				t.Errorf("Marcus email flags = read:%v flagged:%v pinned:%v, want true/true/false", conv.IsRead, conv.IsFlagged, conv.IsPinned)
			}
		}
	}
	if !sawElena || !sawMarcus {
		t.Errorf("missing expected Inbox threads: elena=%v marcus=%v", sawElena, sawMarcus)
	}

	// Verify David Park's unread meeting invitation parses as an iMIP REQUEST.
	var inviteConv *mail.MailConversationSummary
	for i := range convs.Items {
		if convs.Items[i].Subject == seed.ShowcaseInviteSubject {
			inviteConv = &convs.Items[i]
		}
	}
	if inviteConv == nil {
		t.Fatalf("missing Inbox thread %q", seed.ShowcaseInviteSubject)
	}
	if inviteConv.IsRead || !inviteConv.HasAttachments {
		t.Errorf("invite thread state = read:%v attach:%v, want false/true", inviteConv.IsRead, inviteConv.HasAttachments)
	}
	inviteMsg, err := inst.Mail().MessageInvitation(t.Context(), res.WorkspaceID, inviteConv.LatestID)
	if err != nil {
		t.Fatalf("MessageInvitation(invite): %v", err)
	}
	inv, err := calendar.ParseInvitation(inviteMsg.Calendar)
	if err != nil {
		t.Fatalf("ParseInvitation(invite): %v", err)
	}
	if inv.Method != calendar.MethodRequest || inv.Event.Summary != "Studio layout review" ||
		inv.Organizer.Address != "david@harborarch.example" || inv.Event.Location != "Harbor Architecture, Studio 3" {
		t.Errorf("invite = method:%q summary:%q organizer:%q location:%q", inv.Method, inv.Event.Summary, inv.Organizer.Address, inv.Event.Location)
	}

	// 2. Tasks: 4 Board columns, subtasks, tags, Waiting On, links, overdue, recurring,
	// upcoming, event-following, and Markdown descriptions with [[ links.
	cols, err := inst.Tasks().ListColumns(t.Context(), res.WorkspaceID, "UTC")
	if err != nil {
		t.Fatalf("ListColumns: %v", err)
	}
	colCounts := make(map[string]int64, len(cols))
	for _, col := range cols {
		colCounts[col.Name] = col.TaskCount
	}
	for name, want := range map[string]int64{"Inbox": 2, "In Progress": 2, "Done": 2} {
		if colCounts[name] != want {
			t.Errorf("column %q count = %d, want %d (all: %+v)", name, colCounts[name], want, colCounts)
		}
	}
	// T-16 sits in To Do with StartDate=2026-12-29 (Upcoming before that date, active on Board after).
	if colCounts["To Do"] != 6 && colCounts["To Do"] != 7 {
		t.Errorf("column \"To Do\" count = %d, want 6 (with T-16 upcoming) or 7 (all: %+v)", colCounts["To Do"], colCounts)
	}
	t03, err := inst.Tasks().GetTask(t.Context(), res.WorkspaceID, "T-03")
	if err != nil {
		t.Fatalf("GetTask(T-03): %v", err)
	}
	if t03.Title != "Confirm Kyoto guesthouse luggage drop-off" || t03.Priority != "high" {
		t.Errorf("T-03 = (%q, %q)", t03.Title, t03.Priority)
	}
	if !strings.Contains(t03.Description, "[[Kyoto Autumn Trip]]") || !strings.Contains(t03.Description, "[[T-01]]") {
		t.Errorf("T-03 description missing [[ wikilinks: %q", t03.Description)
	}
	if len(t03.Links) != 3 {
		t.Errorf("T-03 links = %d, want 3 (Sam Lin contact + Kyoto email + Kyoto calendar event): %+v", len(t03.Links), t03.Links)
	}
	countDoneSubtasks := func(subtasks []tasks.TaskResource) int {
		n := 0
		for _, st := range subtasks {
			if st.CompletedAt != nil {
				n++
			}
		}
		return n
	}
	if len(t03.Subtasks) != 2 || countDoneSubtasks(t03.Subtasks) != 1 {
		t.Errorf("T-03 subtasks = %d/%d done, want 1/2", countDoneSubtasks(t03.Subtasks), len(t03.Subtasks))
	}
	t08, err := inst.Tasks().GetTask(t.Context(), res.WorkspaceID, "T-08")
	if err != nil {
		t.Fatalf("GetTask(T-08): %v", err)
	}
	if len(t08.Subtasks) != 2 || countDoneSubtasks(t08.Subtasks) != 1 {
		t.Errorf("T-08 subtasks = %d/%d done, want 1/2", countDoneSubtasks(t08.Subtasks), len(t08.Subtasks))
	}
	t11, err := inst.Tasks().GetTask(t.Context(), res.WorkspaceID, "T-11")
	if err != nil {
		t.Fatalf("GetTask(T-11): %v", err)
	}
	if len(t11.WaitingOn) != 1 || t11.WaitingOn[0].Kind != tasks.WaitingKindContact || t11.WaitingOn[0].Label != "Marcus Chen" {
		t.Errorf("T-11 WaitingOn = %+v, want Marcus Chen contact", t11.WaitingOn)
	}
	t14, err := inst.Tasks().GetTask(t.Context(), res.WorkspaceID, "T-14")
	if err != nil {
		t.Fatalf("GetTask(T-14): %v", err)
	}
	if t14.DueDate == nil || *t14.DueDate >= "2026-12-08" {
		t.Errorf("T-14 DueDate = %v, want overdue (< 2026-12-08)", t14.DueDate)
	}
	t15, err := inst.Tasks().GetTask(t.Context(), res.WorkspaceID, "T-15")
	if err != nil {
		t.Fatalf("GetTask(T-15): %v", err)
	}
	if !t15.HasRecurrence || t15.Recurrence == nil || t15.Recurrence.Frequency != tasks.RecurrenceWeekly {
		t.Errorf("T-15 recurrence = (%v, %+v), want weekly recurrence", t15.HasRecurrence, t15.Recurrence)
	}
	t16, err := inst.Tasks().GetTask(t.Context(), res.WorkspaceID, "T-16")
	if err != nil {
		t.Fatalf("GetTask(T-16): %v", err)
	}
	if t16.StartDate == nil || *t16.StartDate <= "2026-12-08" {
		t.Errorf("T-16 StartDate = %v, want upcoming (> 2026-12-08)", t16.StartDate)
	}
	t17, err := inst.Tasks().GetTask(t.Context(), res.WorkspaceID, "T-17")
	if err != nil {
		t.Fatalf("GetTask(T-17): %v", err)
	}
	if t17.Follow == nil || t17.Follow.Kind != tasks.FollowKindEvent || t17.Follow.EventID == nil || *t17.Follow.EventID == "" {
		t.Errorf("T-17 Follow = %+v, want event-following task", t17.Follow)
	}

	// 3. Notes: Kyoto Autumn Trip pinned + wikilink + Scratchpad content.
	notesPage, err := inst.Drive().ListNotes(t.Context(), res.WorkspaceID, drive.NoteListOptions{Limit: 20})
	if err != nil {
		t.Fatalf("ListNotes: %v", err)
	}
	if len(notesPage.Items) != 10 {
		t.Fatalf("ListNotes count = %d, want 10", len(notesPage.Items))
	}
	if !notesPage.Items[0].Pinned || notesPage.Items[0].Title != "Kyoto Autumn Trip" {
		t.Errorf("first note = (%q, pinned=%v), want Kyoto Autumn Trip pinned", notesPage.Items[0].Title, notesPage.Items[0].Pinned)
	}
	var noteLinksCount int
	if err := inst.DB().Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM note_links WHERE workspace_id = ?`, res.WorkspaceID).Scan(&noteLinksCount); err != nil {
		t.Fatalf("count note_links: %v", err)
	}
	if noteLinksCount == 0 {
		t.Errorf("note_links = 0, want > 0 for [[Packing Checklist]] wikilink")
	}
	scratch, err := inst.Drive().GetScratchpad(t.Context(), res.WorkspaceID)
	if err != nil {
		t.Fatalf("GetScratchpad: %v", err)
	}
	for _, want := range []string{"# Quick notes", "Philosopher's Path", "ICOCA", "Higashiyama", "Marcus"} {
		if !strings.Contains(scratch.Content, want) {
			t.Errorf("Scratchpad missing %q:\n%s", want, scratch.Content)
		}
	}

	// 4. Drive + Share Link + SVG.
	sharePage, err := inst.Shares().List(t.Context(), res.WorkspaceID, res.UserID, shares.ListOptions{Limit: 10})
	if err != nil {
		t.Fatalf("Shares.List: %v", err)
	}
	if len(sharePage.Items) != 1 || sharePage.Items[0].Label != "Kyoto walking itinerary (Sam & Elena)" || sharePage.Items[0].Status != shares.StatusActive {
		t.Fatalf("ShareLinks = %+v", sharePage.Items)
	}
	svgBytes, err := os.ReadFile(filepath.Join(wsRoot, "Photos", "Higashiyama-Sunset.svg"))
	if err != nil {
		t.Fatalf("read Higashiyama-Sunset.svg: %v", err)
	}
	if !strings.Contains(string(svgBytes), `viewBox="0 0 1200 800"`) || !strings.Contains(string(svgBytes), "Higashiyama Sunset") {
		t.Errorf("unexpected SVG content: %q", string(svgBytes[:min(len(svgBytes), 200)]))
	}

	// 5. FTS5 search hits for "Kyoto" across every searchable App and zero unfinished jobs.
	wsTok := fts.WorkspaceToken(res.WorkspaceID)
	for _, tc := range []struct {
		name  string
		query string
	}{
		{"drive_fts", `SELECT COUNT(*) FROM drive_fts WHERE drive_fts MATCH ?`},
		{"notes_fts", `SELECT COUNT(*) FROM notes_fts WHERE notes_fts MATCH ?`},
		{"calendar_fts", `SELECT COUNT(*) FROM calendar_fts WHERE calendar_fts MATCH ?`},
		{"contacts_fts", `SELECT COUNT(*) FROM contacts_fts WHERE contacts_fts MATCH ?`},
		{"mail_fts", `SELECT COUNT(*) FROM mail_fts WHERE mail_fts MATCH ?`},
		{"tasks_fts", `SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH ?`},
	} {
		var n int
		if err := inst.DB().Reader().QueryRowContext(t.Context(), tc.query, `ws_token:`+wsTok+` AND "Kyoto"`).Scan(&n); err != nil {
			t.Fatalf("%s query failed: %v", tc.name, err)
		}
		if n == 0 {
			t.Errorf("%s returned 0 hits for Kyoto", tc.name)
		}
	}

	var unfinishedJobs int
	if err := inst.DB().Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND status IN ('queued', 'running', 'failed')`,
		res.WorkspaceID,
	).Scan(&unfinishedJobs); err != nil {
		t.Fatalf("count unfinished jobs: %v", err)
	}
	if unfinishedJobs != 0 {
		t.Errorf("unfinished jobs = %d, want 0", unfinishedJobs)
	}

	// 6. Re-running against a populated Showcase Workspace must fail cleanly.
	_ = inst.Close()
	if _, err := seed.RunShowcase(t.Context(), opts); err == nil {
		t.Fatal("expected second seed.RunShowcase on populated data dir to fail")
	}
}

func TestRunShowcaseDeterministic(t *testing.T) {
	t.Parallel()

	fastArgon := app.TestArgon2Params()
	anchor := time.Date(2026, 12, 8, 9, 0, 0, 0, time.FixedZone("PST", -8*3600))

	runOnce := func() (seed.Result, showcaseSnapshot) {
		dir := t.TempDir()
		dbtest.SeedMigratedDB(t, dir)
		opts := seed.DefaultShowcaseOptions()
		opts.DataDir = dir
		opts.Anchor = anchor
		opts.Argon2Params = &fastArgon

		res, err := seed.RunShowcase(t.Context(), opts)
		if err != nil {
			t.Fatalf("seed.RunShowcase: %v", err)
		}
		inst := openSeededInstance(t, dir, res.WorkspaceID, &fastArgon)
		defer func() { _ = inst.Close() }()
		return res, captureShowcaseSnapshot(t, inst, res)
	}

	resA, snapA := runOnce()
	resB, snapB := runOnce()

	if resA.Counts != resB.Counts {
		t.Fatalf("counts differ:\nA: %+v\nB: %+v", resA.Counts, resB.Counts)
	}
	if resA.Anchor != resB.Anchor || resA.Email != resB.Email || resA.Username != resB.Username || resA.Password != resB.Password {
		t.Fatalf("metadata differs:\nA: %+v\nB: %+v", resA, resB)
	}
	if !snapA.equal(snapB) {
		t.Fatalf("showcase snapshots differ between two fresh runs:\nA: %+v\nB: %+v", snapA, snapB)
	}
}

type showcaseSnapshot struct {
	mailThreads    []string
	calendarEvents []string
	addressBooks   []string
	contactNames   []string
	contactGroups  []string
	taskSummaries  []string
	noteSummaries  []string
	driveFiles     map[string][]byte
	shareLabels    []string
	scratchpad     string
}

func (a showcaseSnapshot) equal(b showcaseSnapshot) bool {
	if !slices.Equal(a.mailThreads, b.mailThreads) ||
		!slices.Equal(a.calendarEvents, b.calendarEvents) ||
		!slices.Equal(a.addressBooks, b.addressBooks) ||
		!slices.Equal(a.contactNames, b.contactNames) ||
		!slices.Equal(a.contactGroups, b.contactGroups) ||
		!slices.Equal(a.taskSummaries, b.taskSummaries) ||
		!slices.Equal(a.noteSummaries, b.noteSummaries) ||
		!slices.Equal(a.shareLabels, b.shareLabels) ||
		a.scratchpad != b.scratchpad ||
		len(a.driveFiles) != len(b.driveFiles) {
		return false
	}
	for k, va := range a.driveFiles {
		if vb, ok := b.driveFiles[k]; !ok || !bytes.Equal(va, vb) {
			return false
		}
	}
	return true
}

func captureShowcaseSnapshot(t *testing.T, inst *app.Instance, res seed.Result) showcaseSnapshot {
	t.Helper()
	ctx := t.Context()

	var snap showcaseSnapshot
	snap.driveFiles = make(map[string][]byte)

	convs, err := inst.Mail().ListConversations(ctx, res.WorkspaceID, mail.ListConversationsParams{
		AccountID: res.MailAccountID,
		View:      mail.ViewAllMail,
		Limit:     50,
	})
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	for _, c := range convs.Items {
		snap.mailThreads = append(snap.mailThreads, fmt.Sprintf("%s|%s|pin=%v|flag=%v|read=%v|att=%v|msgs=%d",
			c.Subject, c.LatestAt, c.IsPinned, c.IsFlagged, c.IsRead, c.HasAttachments, c.MessageCount))
	}
	slices.Sort(snap.mailThreads)

	calsPage, err := inst.Calendar().ListCalendars(ctx, res.WorkspaceID, "", 50)
	if err != nil {
		t.Fatalf("ListCalendars: %v", err)
	}
	calNameByID := make(map[string]string, len(calsPage.Items))
	for _, cal := range calsPage.Items {
		calNameByID[cal.ID] = cal.Name + ":" + cal.Color
	}
	events, err := inst.Calendar().ListEvents(ctx, res.WorkspaceID, "", 50)
	if err != nil {
		t.Fatalf("ListEvents: %v", err)
	}
	for _, ev := range events.Items {
		snap.calendarEvents = append(snap.calendarEvents, calNameByID[ev.CalendarID]+"|"+ev.Summary+"|"+ev.Start+"|"+ev.End)
	}
	slices.Sort(snap.calendarEvents)

	booksPage, err := inst.Contacts().ListAddressBooks(ctx, res.WorkspaceID, "", 50)
	if err != nil {
		t.Fatalf("ListAddressBooks: %v", err)
	}
	for _, b := range booksPage.Items {
		snap.addressBooks = append(snap.addressBooks, fmt.Sprintf("%s|%s|%s|writable=%v|count=%d",
			b.Slug, b.Name, b.Color, b.Writable, b.ContactCount))
	}
	slices.Sort(snap.addressBooks)

	rows, err := inst.DB().Reader().QueryContext(ctx, `
		SELECT b.slug || '|' || c.first_name || ' ' || c.last_name || '|' || c.organization
		FROM contacts c
		JOIN address_books b ON b.id = c.address_book_id
		WHERE c.workspace_id = ?
		ORDER BY b.slug, c.first_name, c.last_name, c.organization`, res.WorkspaceID)
	if err != nil {
		t.Fatalf("query contacts: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatalf("scan contact: %v", err)
		}
		snap.contactNames = append(snap.contactNames, s)
	}

	gRows, err := inst.DB().Reader().QueryContext(ctx, `
		SELECT b.slug || '|' || g.name || '|' || c.first_name || ' ' || c.last_name
		FROM contact_groups g
		JOIN address_books b ON b.id = g.address_book_id
		JOIN contact_group_members m ON m.group_id = g.id
		JOIN contacts c ON c.workspace_id = g.workspace_id AND c.address_book_id = g.address_book_id AND c.uid = m.member_uid
		WHERE g.workspace_id = ?
		ORDER BY b.slug, g.name, c.first_name, c.last_name`, res.WorkspaceID)
	if err != nil {
		t.Fatalf("query contact group members: %v", err)
	}
	defer gRows.Close()
	for gRows.Next() {
		var s string
		if err := gRows.Scan(&s); err != nil {
			t.Fatalf("scan contact group member: %v", err)
		}
		snap.contactGroups = append(snap.contactGroups, s)
	}

	cols, err := inst.Tasks().ListColumns(ctx, res.WorkspaceID, "UTC")
	if err != nil {
		t.Fatalf("ListColumns: %v", err)
	}
	colNameByID := make(map[string]string, len(cols))
	for _, col := range cols {
		colNameByID[col.ID] = col.Name
	}
	for n := 1; n <= int(res.Counts.Tasks); n++ {
		ref := fmt.Sprintf("T-%02d", n)
		tk, err := inst.Tasks().GetTask(ctx, res.WorkspaceID, ref)
		if err != nil {
			t.Fatalf("GetTask(%s): %v", ref, err)
		}
		due := ""
		if tk.DueDate != nil {
			due = *tk.DueDate
		}
		dueTime := ""
		if tk.DueTime != nil {
			dueTime = *tk.DueTime
		}
		tags := slices.Clone(tk.Tags)
		slices.Sort(tags)
		links := make([]string, 0, len(tk.Links))
		for _, l := range tk.Links {
			links = append(links, l.Kind+":"+l.Title)
		}
		slices.Sort(links)
		waits := make([]string, 0, len(tk.WaitingOn))
		for _, w := range tk.WaitingOn {
			waits = append(waits, w.Kind+":"+w.Label)
		}
		slices.Sort(waits)
		snap.taskSummaries = append(snap.taskSummaries, fmt.Sprintf("%s|col=%s|title=%s|prio=%s|due=%sT%s|done=%v|tags=%s|links=%s|wait=%s",
			tk.Ref, colNameByID[tk.ColumnID], tk.Title, tk.Priority, due, dueTime, tk.CompletedAt != nil,
			strings.Join(tags, ","), strings.Join(links, ","), strings.Join(waits, ",")))
	}

	notes, err := inst.Drive().ListNotes(ctx, res.WorkspaceID, drive.NoteListOptions{Limit: 50})
	if err != nil {
		t.Fatalf("ListNotes: %v", err)
	}
	for _, n := range notes.Items {
		snap.noteSummaries = append(snap.noteSummaries, fmt.Sprintf("%s|pin=%v|%s", n.Path, n.Pinned, n.ModifiedAt.UTC().Format(time.RFC3339)))
	}

	slug, err := inst.DB().Queries().GetDriveStorageSlug(ctx, res.WorkspaceID)
	if err != nil {
		t.Fatalf("GetDriveStorageSlug: %v", err)
	}
	wsRoot := filepath.Join(inst.Config().LocalStorageRoot(), "users", slug)
	if err := filepath.WalkDir(wsRoot, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		rel, err := filepath.Rel(wsRoot, p)
		if err != nil {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		snap.driveFiles[filepath.ToSlash(rel)] = b
		return nil
	}); err != nil {
		t.Fatalf("walk workspace files: %v", err)
	}

	sharePage, err := inst.Shares().List(ctx, res.WorkspaceID, res.UserID, shares.ListOptions{Limit: 20})
	if err != nil {
		t.Fatalf("Shares.List: %v", err)
	}
	for _, sh := range sharePage.Items {
		snap.shareLabels = append(snap.shareLabels, sh.Label+"|"+sh.ItemPath+"|"+sh.Status)
	}
	slices.Sort(snap.shareLabels)

	scratch, err := inst.Drive().GetScratchpad(ctx, res.WorkspaceID)
	if err != nil {
		t.Fatalf("GetScratchpad: %v", err)
	}
	snap.scratchpad = scratch.Content

	return snap
}

func openSeededInstance(t *testing.T, dataDir, workspaceID string, fastArgon *app.Argon2Params) *app.Instance {
	t.Helper()
	inst, err := app.New(app.Options{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":   dataDir,
			"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080",
		},
		LogSink:          io.Discard,
		SkipEnvBootstrap: true,
		Argon2Params:     fastArgon,
		Authenticator:    authctx.DenyAllAuthenticator{},
		SSEBufferSize:    256,
	})
	if err != nil {
		t.Fatalf("app.New: %v", err)
	}
	if err := inst.Start(context.Background()); err != nil {
		_ = inst.Close()
		t.Fatalf("inst.Start: %v", err)
	}
	t.Cleanup(func() { _ = inst.Close() })
	waitDriveReadyForTest(t, inst, workspaceID)
	return inst
}

func waitDriveReadyForTest(t *testing.T, inst *app.Instance, workspaceID string) {
	t.Helper()
	ctx := t.Context()
	for {
		subCtx, cancel := context.WithCancel(ctx)
		notify := make(chan struct{}, 1)
		ready := make(chan struct{})
		done := make(chan struct{})

		w := &testSSESyncWriter{header: make(http.Header), ready: ready, notify: notify}
		req := &http.Request{
			Method: http.MethodGet,
			URL:    &url.URL{Path: "/api/v1/events", RawQuery: "pillars=drive"},
		}
		req = req.WithContext(authctx.WithPrincipal(subCtx, &authctx.Principal{
			WorkspaceID: workspaceID,
			TokenID:     "test-drive-ready",
		}))

		go func() {
			defer close(done)
			inst.SSE().ServeHTTP(w, req)
		}()

		select {
		case <-ready:
		case <-done:
		case <-ctx.Done():
			cancel()
			<-done
			t.Fatalf("context canceled waiting for SSE drive waiter: %v", ctx.Err())
		}

		for {
			_, err := inst.Drive().ListNoteFolders(ctx, workspaceID)
			if !errors.Is(err, drive.ErrIndexing) {
				cancel()
				<-done
				if err != nil {
					t.Fatalf("ListNoteFolders while waiting for Drive ready: %v", err)
				}
				return
			}
			select {
			case <-notify:
			case <-done:
				cancel()
				if ctx.Err() != nil {
					t.Fatalf("context canceled waiting for Drive initial scan: %v", ctx.Err())
				}
				goto reconnect
			case <-ctx.Done():
				cancel()
				<-done
				t.Fatalf("context canceled waiting for Drive initial scan: %v", ctx.Err())
			}
		}
	reconnect:
	}
}

type testSSESyncWriter struct {
	header    http.Header
	ready     chan struct{}
	readyOnce sync.Once
	notify    chan struct{}
}

func (w *testSSESyncWriter) Header() http.Header { return w.header }
func (w *testSSESyncWriter) WriteHeader(int)     { w.readyOnce.Do(func() { close(w.ready) }) }
func (w *testSSESyncWriter) Flush()              { w.readyOnce.Do(func() { close(w.ready) }) }
func (w *testSSESyncWriter) Write(p []byte) (int, error) {
	w.readyOnce.Do(func() { close(w.ready) })
	if bytes.Contains(p, []byte("event: sync.status")) {
		select {
		case w.notify <- struct{}{}:
		default:
		}
	}
	return len(p), nil
}
