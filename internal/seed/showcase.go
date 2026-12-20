package seed

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/textproto"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

const (
	ShowcaseUserEmail     = "maya@linhome.example"
	ShowcaseUsername      = "maya"
	ShowcaseDisplayName   = "Maya Lin"
	ShowcasePassword      = "outpost-showcase-password-123"
	ShowcaseInstanceName  = "Outpost"
	ShowcaseSharePassword = "kyoto-autumn-2026"
)

// ShowcaseOptions configures one Showcase Workspace seeding run.
type ShowcaseOptions struct {
	// Env holds explicit environment overrides (never reads os.Environ directly).
	Env      map[string]string
	TOMLPath string
	// DataDir overrides OUTPOST_DATA_DIR when non-empty.
	DataDir string

	// Target User credentials (bootstrapped if the Instance is uninitialized).
	Email        string
	Username     string
	DisplayName  string
	Password     string
	InstanceName string

	// Anchor is the reference date/time all Showcase dates hang off.
	// Zero uses DefaultShowcaseAnchor(time.Local) (2026-12-08T09:00:00 local).
	Anchor time.Time

	// Optional test/diagnostic hooks.
	Argon2Params *app.Argon2Params
	Progress     io.Writer
	LogSink      io.Writer
}

// DefaultShowcaseAnchor returns the default Showcase Workspace anchor time:
// Tuesday, December 8, 2026 at 09:00 in loc (defaulting to time.Local).
func DefaultShowcaseAnchor(loc *time.Location) time.Time {
	if loc == nil {
		loc = time.Local
	}
	return time.Date(2026, 12, 8, 9, 0, 0, 0, loc)
}

// DefaultShowcaseOptions returns ShowcaseOptions populated with the Maya Lin
// Showcase Workspace defaults and the canonical Dec 8, 2026 anchor time.
func DefaultShowcaseOptions() ShowcaseOptions {
	return ShowcaseOptions{
		Email:        ShowcaseUserEmail,
		Username:     ShowcaseUsername,
		DisplayName:  ShowcaseDisplayName,
		Password:     ShowcasePassword,
		InstanceName: ShowcaseInstanceName,
		Anchor:       DefaultShowcaseAnchor(time.Local),
	}
}

// ParseAnchorTime parses a CLI anchor string into a time.Time. An empty value
// returns DefaultShowcaseAnchor(loc). Supported formats: RFC3339 (preserving
// its timezone offset), local wall time ("2006-01-02T15:04:05" or
// "2006-01-02 15:04:05"), or date-only ("2006-01-02", anchored at 09:00 in loc).
func ParseAnchorTime(raw string, loc *time.Location) (time.Time, error) {
	if loc == nil {
		loc = time.Local
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return DefaultShowcaseAnchor(loc), nil
	}
	if t, err := time.Parse(time.RFC3339, trimmed); err == nil {
		return t, nil
	}
	for _, layout := range []string{"2006-01-02T15:04:05", "2006-01-02 15:04:05"} {
		if t, err := time.ParseInLocation(layout, trimmed, loc); err == nil {
			return t, nil
		}
	}
	if d, err := time.ParseInLocation(time.DateOnly, trimmed, loc); err == nil {
		return time.Date(d.Year(), d.Month(), d.Day(), 9, 0, 0, 0, loc), nil
	}
	return time.Time{}, fmt.Errorf("seed: invalid anchor %q (use RFC3339, YYYY-MM-DDTHH:MM:SS, or YYYY-MM-DD)", raw)
}

// RunShowcase builds the deterministic Showcase Workspace (Maya Lin) in
// opts.DataDir using Outpost's own services, waits for all background indexing
// and mail sync jobs to finish, and returns verified counts, login credentials,
// and the anchor timestamp.
func RunShowcase(ctx context.Context, opts ShowcaseOptions) (Result, error) {
	normalizeShowcaseOptions(&opts)

	var busyCount atomic.Int64
	started := time.Now()
	durations := make(map[string]int64, 10)
	var peakHeap, peakSys uint64
	sampleMem := func() {
		sampleRuntimeMem(&peakHeap, &peakSys)
	}
	sampleMem()

	inst, lock, err := openSeedInstance("seed showcase", opts.Env, opts.DataDir, opts.TOMLPath, opts.LogSink, opts.Argon2Params, &busyCount)
	if err != nil {
		return Result{}, err
	}
	dataDir := inst.Config().DataDir
	defer lock.Close()

	var mailCleanup func()
	defer func() {
		if mailCleanup != nil {
			mailCleanup()
		}
	}()
	defer inst.Close()

	if err := inst.Start(ctx); err != nil {
		return Result{}, fmt.Errorf("seed showcase: start instance: %w", err)
	}
	sampleMem()

	user, bootstrapped, err := ensureSeedUser(ctx, inst, Options{
		Email:        opts.Email,
		Username:     opts.Username,
		DisplayName:  opts.DisplayName,
		Password:     opts.Password,
		InstanceName: opts.InstanceName,
	})
	if err != nil {
		return Result{}, err
	}
	// Wait for any startup Drive sweep to finish before checking whether the
	// Workspace is empty, so pre-existing Drive files on disk are already indexed.
	if err := waitForWorkspaceDriveReady(ctx, inst, user.WorkspaceID); err != nil {
		return Result{}, fmt.Errorf("seed showcase: wait for drive ready: %w", err)
	}
	if err := ensureWorkspaceEmpty(ctx, inst.DB(), user.WorkspaceID); err != nil {
		return Result{}, err
	}

	storageSlug, err := inst.DB().Queries().GetDriveStorageSlug(ctx, user.WorkspaceID)
	if err != nil {
		return Result{}, fmt.Errorf("seed showcase: lookup workspace storage slug: %w", err)
	}
	workspaceRoot := filepath.Join(inst.Config().LocalStorageRoot(), "users", storageSlug)
	progressf(opts.Progress, "seeding Showcase Workspace %s (%s) in %s (anchor %s)\n",
		user.WorkspaceID, user.Email, dataDir, opts.Anchor.Format(time.RFC3339))

	// Ensure the default Notes folder is indexed before calling Drive/Notes services.
	if err := inst.Drive().ScanExisting(ctx); err != nil {
		return Result{}, fmt.Errorf("seed showcase: initial drive scan: %w", err)
	}

	// 1. Drive files, Notes, Pinned Note, Scratchpad, and Share Link.
	t0 := time.Now()
	driveRefs, err := seedShowcaseDriveAndNotes(ctx, inst, user, workspaceRoot, opts.Anchor)
	if err != nil {
		return Result{}, fmt.Errorf("seed showcase: drive & notes: %w", err)
	}
	durations["drive_notes"] = time.Since(t0).Milliseconds()
	progressf(opts.Progress, "seeded Drive files, Notes, Scratchpad, and Share Link (%dms)\n", durations["drive_notes"])
	sampleMem()

	// 2. Calendar (Calendar, Work, Family, read-only Studio Holidays + single/all-day/multi-day/recurring events).
	t0 = time.Now()
	calRefs, err := seedShowcaseCalendar(ctx, inst, user, opts.Anchor)
	if err != nil {
		return Result{}, fmt.Errorf("seed showcase: calendar: %w", err)
	}
	durations["calendar"] = time.Since(t0).Milliseconds()
	progressf(opts.Progress, "seeded Calendar events (%dms)\n", durations["calendar"])
	sampleMem()

	// 3. Contacts (3 Address Books with distinct colors incl. a read-only directory book,
	// 5 Contact Groups, 34 contacts spanning A–Z and #, and Elena's birthday).
	t0 = time.Now()
	contactRefs, err := seedShowcaseContacts(ctx, inst, user, opts.Anchor)
	if err != nil {
		return Result{}, fmt.Errorf("seed showcase: contacts: %w", err)
	}
	durations["contacts"] = time.Since(t0).Milliseconds()
	progressf(opts.Progress, "seeded multi-book Contacts and Contact Groups (%dms)\n", durations["contacts"])
	sampleMem()

	// 4. Mail (ephemeral fakemail -> Personal account -> sync -> pin Kyoto thread).
	t0 = time.Now()
	mailRefs, cleanup, err := seedShowcaseMail(ctx, inst, user, opts.DisplayName, opts.Anchor, db.FormatTime(started.UTC()))
	if err != nil {
		return Result{}, fmt.Errorf("seed showcase: mail: %w", err)
	}
	mailCleanup = cleanup
	durations["mail"] = time.Since(t0).Milliseconds()
	progressf(opts.Progress, "seeded Personal Mail Account and pinned Kyoto thread (%dms)\n", durations["mail"])
	sampleMem()

	// 4b. Seed one incoming Calendar invitation saved on Work so Calendar event
	// detail shows pinned Yes / Maybe / No and "Propose new time" immediately.
	if err := seedShowcaseCalendarInvitation(ctx, inst, user, opts.DisplayName, opts.Anchor, calRefs.workCalID, mailRefs.accountID); err != nil {
		return Result{}, fmt.Errorf("seed showcase: calendar invitation: %w", err)
	}

	// 5. Tasks (Board columns, T-01..T-17, subtasks, tags, Waiting On, overdue/recurring/upcoming/event-following, Workspace links).
	t0 = time.Now()
	if err := seedShowcaseTasks(ctx, inst, user, opts.Anchor, showcaseTaskRefs{
		samContactID:        contactRefs["sam"],
		marcusContactID:     contactRefs["marcus"],
		kyotoEmailID:        mailRefs.kyotoLatestMsgID,
		gardenShedNote:      driveRefs.gardenShedNoteID,
		kyotoCSVFileID:      driveRefs.kyotoCSVItemID,
		q4BudgetFileID:      driveRefs.q4BudgetItemID,
		kyotoPackingEventID: calRefs.kyotoPackingEventID,
		architectureEventID: calRefs.architectureEventID,
	}); err != nil {
		return Result{}, fmt.Errorf("seed showcase: tasks: %w", err)
	}
	durations["tasks"] = time.Since(t0).Milliseconds()
	progressf(opts.Progress, "seeded Tasks Board (%dms)\n", durations["tasks"])
	sampleMem()

	// 6. Wait event-driven for any remaining workspace background jobs (e.g. Drive
	// body extraction or mail sync follow-ups) to settle.
	tWait := time.Now()
	if err := waitForWorkspaceJobsIdle(ctx, inst, user.WorkspaceID, db.FormatTime(started.UTC())); err != nil {
		return Result{}, fmt.Errorf("seed showcase: wait for background jobs: %w", err)
	}
	durations["jobs_drain"] = time.Since(tWait).Milliseconds()
	progressf(opts.Progress, "all background jobs idle (%dms)\n", durations["jobs_drain"])
	sampleMem()

	if _, err := inst.DB().Writer().ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE);"); err != nil {
		return Result{}, fmt.Errorf("seed showcase: wal checkpoint: %w", err)
	}

	counts, err := collectCounts(ctx, inst.DB(), user.WorkspaceID)
	if err != nil {
		return Result{}, fmt.Errorf("seed showcase: collect counts: %w", err)
	}
	durations["total"] = time.Since(started).Milliseconds()
	sampleMem()

	// Only report the password when this run bootstrapped the User; an
	// existing Instance keeps its existing password untouched.
	reportedPassword := ""
	if bootstrapped {
		reportedPassword = opts.Password
	}

	return Result{
		Mode:              "showcase",
		DataDir:           dataDir,
		UserID:            user.ID,
		WorkspaceID:       user.WorkspaceID,
		Email:             user.Email,
		Username:          user.Username,
		Password:          reportedPassword,
		ShareLinkPassword: ShowcaseSharePassword,
		Anchor:            opts.Anchor.Format(time.RFC3339),
		MailAccountID:     mailRefs.accountID,
		Counts:            counts,
		SQLiteBusyLogs:    busyCount.Load(),
		PeakHeapBytes:     peakHeap,
		PeakSysBytes:      peakSys,
		DurationsMS:       durations,
	}, nil
}

func normalizeShowcaseOptions(opts *ShowcaseOptions) {
	if strings.TrimSpace(opts.Email) == "" {
		opts.Email = ShowcaseUserEmail
	}
	if strings.TrimSpace(opts.Username) == "" {
		opts.Username = ShowcaseUsername
	}
	if strings.TrimSpace(opts.DisplayName) == "" {
		opts.DisplayName = ShowcaseDisplayName
	}
	if opts.Password == "" {
		opts.Password = ShowcasePassword
	}
	if strings.TrimSpace(opts.InstanceName) == "" {
		opts.InstanceName = ShowcaseInstanceName
	}
	if opts.Anchor.IsZero() {
		opts.Anchor = DefaultShowcaseAnchor(time.Local)
	}
}

type showcaseDriveRefs struct {
	kyotoCSVItemID   string
	q4BudgetItemID   string
	gardenShedNoteID string
}

func seedShowcaseDriveAndNotes(
	ctx context.Context,
	inst *app.Instance,
	user seedUser,
	workspaceRoot string,
	anchor time.Time,
) (showcaseDriveRefs, error) {
	driveSvc := inst.Drive()
	wsID := user.WorkspaceID
	allowAll := func(context.Context, *sqlcgen.Queries) error { return nil }

	createFolder := func(parentID, name string) (drive.Item, error) {
		var folder drive.Item
		err := driveSvc.WriteFolderCreation(ctx, wsID, func(ctx context.Context, q *sqlcgen.Queries) error {
			item, _, err := driveSvc.CreateFolderTx(ctx, q, wsID, parentID, name, true)
			folder = item
			return err
		})
		return folder, err
	}

	// Top-level Drive folders (Notes already exists as the Workspace's protected Note Folder).
	topFolders := make(map[string]drive.Item, 6)
	for _, name := range []string{"Family", "Finance", "Photos", "Projects", "Travel"} {
		folder, err := createFolder("", name)
		if err != nil {
			return showcaseDriveRefs{}, fmt.Errorf("create Drive folder %q: %w", name, err)
		}
		topFolders[name] = folder
	}

	if err := loadShowcaseMedia(); err != nil {
		return showcaseDriveRefs{}, err
	}

	type driveFileSpec struct {
		folder  string
		name    string
		content []byte
		mtime   time.Time
		key     string
		starred bool
		tags    []string
	}
	sunsetTime := time.Date(anchor.Year(), anchor.Month(), anchor.Day()-2, 20, 20, 0, 0, anchor.Location())
	kyotoCSV := []byte(showcaseKyotoCSV(anchor))
	driveFiles := []driveFileSpec{
		{folder: "Travel", name: "Flight-Confirmation-KA418.txt", content: []byte(showcaseFlightConfirmation), mtime: anchor},
		{folder: "Travel", name: "Kyoto-Walking-Plan.csv", content: kyotoCSV, mtime: anchor, key: "kyoto_csv", starred: true, tags: []string{"travel/kyoto"}},
		{folder: "Travel", name: "Transit-Notes.md", content: []byte(showcaseTransitNotes), mtime: anchor},
		{folder: "Travel", name: "Kyoto-Guesthouse-Booking.pdf", content: showcasePDFData, mtime: anchor.Add(-15 * time.Minute), starred: true, tags: []string{"travel/kyoto", "receipts"}},
		{folder: "Travel", name: "Kyoto-Temple-Chime.wav", content: showcaseWAVData, mtime: anchor.Add(-30 * time.Minute), tags: []string{"travel/kyoto"}},
		{folder: "Travel", name: "Kyoto-Walking-Note.mp3", content: showcaseMP3Data, mtime: anchor.Add(-45 * time.Minute), tags: []string{"travel/kyoto"}},
		{folder: "Photos", name: "Higashiyama-Sunset.svg", content: []byte(showcaseHigashiyamaSVG), mtime: sunsetTime},
		{folder: "Photos", name: "Arashiyama-Bamboo-Grove.jpg", content: showcaseJPEGData, mtime: sunsetTime.Add(-2 * time.Hour), starred: true, tags: []string{"travel/kyoto", "photos"}},
		{folder: "Photos", name: "Philosophers-Path-Canal.png", content: showcasePNGData, mtime: sunsetTime.Add(-3 * time.Hour), tags: []string{"travel/kyoto", "photos"}},
		{folder: "Photos", name: "Arashiyama-River-Clip.mp4", content: showcaseMP4Data, mtime: sunsetTime.Add(-4 * time.Hour), tags: []string{"travel/kyoto", "photos"}},
		{folder: "Finance", name: "Q4-Family-Budget.csv", content: []byte(showcaseQ4BudgetCSV), mtime: anchor.AddDate(0, 0, -5), key: "q4_budget", tags: []string{"finance", "home"}},
		{folder: "Projects", name: "Cedar-Shed-Dimensions.md", content: []byte(showcaseCedarDimensions), mtime: anchor.AddDate(0, 0, -1)},
		{folder: "Family", name: "Emergency-Contacts-Card.txt", content: []byte(showcaseEmergencyContactsCard), mtime: anchor.AddDate(0, 0, -3)},
	}

	var refs showcaseDriveRefs
	var starredIDs []string
	var mtimes []struct {
		relPath string
		ts      time.Time
	}

	for _, f := range driveFiles {
		item, err := driveSvc.CreateFile(ctx, wsID, topFolders[f.folder].ID, f.name, bytes.NewReader(f.content))
		if err != nil {
			return showcaseDriveRefs{}, fmt.Errorf("create Drive file %s/%s: %w", f.folder, f.name, err)
		}
		if f.key == "kyoto_csv" {
			refs.kyotoCSVItemID = item.ID
		}
		if f.key == "q4_budget" {
			refs.q4BudgetItemID = item.ID
		}
		if f.starred {
			starredIDs = append(starredIDs, item.ID)
		}
		if len(f.tags) > 0 {
			if _, err := driveSvc.SetItemTags(ctx, wsID, item.ID, f.tags, false, allowAll); err != nil {
				return showcaseDriveRefs{}, fmt.Errorf("tag Drive file %s/%s: %w", f.folder, f.name, err)
			}
		}
		mtimes = append(mtimes, struct {
			relPath string
			ts      time.Time
		}{filepath.Join(f.folder, f.name), f.mtime})
	}
	if len(starredIDs) > 0 {
		if err := driveSvc.SetStars(ctx, wsID, starredIDs, true, false, allowAll); err != nil {
			return showcaseDriveRefs{}, fmt.Errorf("star Showcase Drive items: %w", err)
		}
	}

	// Notes folder and its 6 subfolders (including Templates).
	noteFoldersList, err := driveSvc.ListNoteFolders(ctx, wsID)
	if err != nil {
		return showcaseDriveRefs{}, fmt.Errorf("list note folders: %w", err)
	}
	var notesRootID string
	for _, nf := range noteFoldersList.Items {
		if nf.Path == "Notes" {
			notesRootID = nf.ID
			break
		}
	}
	if notesRootID == "" {
		nf, err := createFolder("", "Notes")
		if err != nil {
			return showcaseDriveRefs{}, fmt.Errorf("create Notes folder: %w", err)
		}
		notesRootID = nf.ID
	}

	noteSubfolders := make(map[string]string, 6)
	for _, sub := range []string{"Daily", "Home", "Projects", "Recipes", "Templates", "Travel"} {
		folder, err := createFolder(notesRootID, sub)
		if err != nil {
			return showcaseDriveRefs{}, fmt.Errorf("create Notes/%s folder: %w", sub, err)
		}
		noteSubfolders[sub] = folder.ID
	}

	notes := showcaseNotes(anchor)
	for i, n := range notes {
		doc, err := driveSvc.CreateNote(ctx, wsID, noteSubfolders[n.folder], n.filename, []byte(n.content), drive.NoteCreateOptions{})
		if err != nil {
			return showcaseDriveRefs{}, fmt.Errorf("create note %s/%s: %w", n.folder, n.filename, err)
		}
		if n.pinned {
			if err := driveSvc.SetNotePinned(ctx, wsID, doc.ID, true, allowAll); err != nil {
				return showcaseDriveRefs{}, fmt.Errorf("pin note %s: %w", n.filename, err)
			}
		}
		if n.key == "garden_shed" {
			refs.gardenShedNoteID = doc.ID
		}
		// Stagger note mtimes descending by 1s from anchor so every note reads
		// "Just now" at anchor time and sorts in the exact Showcase list order.
		mtimes = append(mtimes, struct {
			relPath string
			ts      time.Time
		}{filepath.Join("Notes", n.folder, n.filename), anchor.Add(-time.Duration(i) * time.Second)})
	}

	// Seed one Drive Trash item and one Notes Recently deleted item.
	trashedDriveItem, err := driveSvc.CreateFile(ctx, wsID, topFolders["Projects"].ID, "Old-Shed-Sketch-v1.txt", strings.NewReader(showcaseTrashedShedSketch))
	if err != nil {
		return showcaseDriveRefs{}, fmt.Errorf("create trashed Drive file: %w", err)
	}
	trashedNoteDoc, err := driveSvc.CreateNote(ctx, wsID, noteSubfolders["Projects"], "Old Shed Notes.md", []byte(showcaseTrashedOldShedNote), drive.NoteCreateOptions{})
	if err != nil {
		return showcaseDriveRefs{}, fmt.Errorf("create trashed Note: %w", err)
	}
	if _, err := driveSvc.Trash(ctx, wsID, []string{trashedDriveItem.ID, trashedNoteDoc.ID}); err != nil {
		return showcaseDriveRefs{}, fmt.Errorf("move Showcase Trash items to Trash: %w", err)
	}

	// Configure Notes Templates folder preference (notes_templates_folder_id)
	// in the same write transaction format as settings.UpdatePreferences,
	// advancing revision/ETag and recording a settings sync change.
	anchorUTC := anchor.UTC()
	var prefChange wsync.Change
	if err := inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		prefs, err := inst.Settings().PreferencesTx(ctx, q, wsID)
		if err != nil {
			return fmt.Errorf("load Workspace preferences: %w", err)
		}
		var nextRev int64 = 1
		if existing, err := q.GetPreferences(ctx, wsID); err == nil {
			nextRev = existing.Revision + 1
		} else if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("read current preference revision: %w", err)
		}
		prefs.NotesTemplatesFolderID = noteSubfolders["Templates"]
		prefs.UpdatedAt = &anchorUTC
		prefs.ETag = fmt.Sprintf(`"preferences-%d"`, nextRev)
		prefsJSON, err := json.Marshal(prefs)
		if err != nil {
			return fmt.Errorf("marshal Workspace preferences: %w", err)
		}
		if err := q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: wsID,
			Document:    string(prefsJSON),
			Revision:    nextRev,
			UpdatedAt:   db.FormatTime(anchorUTC),
		}); err != nil {
			return err
		}
		prefChange, err = wsync.AppendChangeTx(ctx, q, clock.NewFake(anchorUTC), wsync.AppendInput{
			WorkspaceID:  wsID,
			Pillar:       "settings",
			ResourceType: "preferences",
			ResourceID:   user.ID,
			Op:           wsync.OpUpsert,
			ETag:         prefs.ETag,
		})
		return err
	}); err != nil {
		return showcaseDriveRefs{}, fmt.Errorf("save notes_templates_folder_id preference: %w", err)
	}
	inst.Sync().NotifyChange(prefChange)

	// Anchor file mtimes on disk and rescan so drive_items.modified_at is
	// deterministic while preserving every created item ID.
	for _, mt := range mtimes {
		fullPath := filepath.Join(workspaceRoot, mt.relPath)
		if err := os.Chtimes(fullPath, mt.ts, mt.ts); err != nil {
			return showcaseDriveRefs{}, fmt.Errorf("chtimes %s: %w", mt.relPath, err)
		}
	}
	if err := driveSvc.ScanExisting(ctx); err != nil {
		return showcaseDriveRefs{}, fmt.Errorf("rescan anchored Drive mtimes: %w", err)
	}

	// Scratchpad via Drive's Scratchpad service.
	pad, err := driveSvc.GetScratchpad(ctx, wsID)
	if err != nil {
		return showcaseDriveRefs{}, fmt.Errorf("get scratchpad: %w", err)
	}
	if _, err := driveSvc.SaveScratchpad(ctx, wsID, pad.ETag, []byte(showcaseScratchpadContent), allowAll); err != nil {
		return showcaseDriveRefs{}, fmt.Errorf("save scratchpad: %w", err)
	}

	// Active Share Links: unpassworded on Travel/Kyoto-Walking-Plan.csv and
	// password-protected on Finance/Q4-Family-Budget.csv via Shares service.
	principal := &authctx.Principal{
		UserID:      user.ID,
		WorkspaceID: wsID,
	}
	sharePass := ShowcaseSharePassword
	if err := inst.Shares().WriteCreation(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := inst.Shares().CreateTx(ctx, q, principal, shares.CreateInput{
			ItemID: refs.kyotoCSVItemID,
			Label:  "Kyoto walking itinerary (Sam & Elena)",
		}, "127.0.0.1"); err != nil {
			return fmt.Errorf("create Kyoto Share Link: %w", err)
		}
		if _, err := inst.Shares().CreateTx(ctx, q, principal, shares.CreateInput{
			ItemID:   refs.q4BudgetItemID,
			Label:    "Q4 family budget (Hannah)",
			Password: &sharePass,
		}, "127.0.0.1"); err != nil {
			return fmt.Errorf("create Q4 budget password-protected Share Link: %w", err)
		}
		return nil
	}); err != nil {
		return showcaseDriveRefs{}, err
	}

	return refs, nil
}

type showcaseCalendarRefs struct {
	workCalID           string
	kyotoPackingEventID string
	architectureEventID string
}

func seedShowcaseCalendar(ctx context.Context, inst *app.Instance, user seedUser, anchor time.Time) (showcaseCalendarRefs, error) {
	calSvc := inst.Calendar()
	wsID := user.WorkspaceID

	// Find default Calendar ("calendar") and create Work (green), Family (orange),
	// and a local read-only/subscribed-style Studio Holidays calendar (violet).
	existing, err := calSvc.ListCalendars(ctx, wsID, "", 50)
	if err != nil {
		return showcaseCalendarRefs{}, fmt.Errorf("list calendars: %w", err)
	}
	calIDs := make(map[string]string, 4)
	for _, c := range existing.Items {
		calIDs[c.Slug] = c.ID
	}
	if calIDs["calendar"] == "" {
		return showcaseCalendarRefs{}, errors.New("default workspace Calendar not found")
	}

	if err := inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		work, err := calSvc.CreateCalendarTx(ctx, q, wsID, "Work", "#16a34a")
		if err != nil {
			return fmt.Errorf("create Work calendar: %w", err)
		}
		calIDs["work"] = work.ID

		family, err := calSvc.CreateCalendarTx(ctx, q, wsID, "Family", "#ea580c")
		if err != nil {
			return fmt.Errorf("create Family calendar: %w", err)
		}
		calIDs["family"] = family.ID

		holidays, err := calSvc.CreateCalendarTx(ctx, q, wsID, "Studio Holidays", "#8b5cf6")
		if err != nil {
			return fmt.Errorf("create Studio Holidays calendar: %w", err)
		}
		calIDs["holidays"] = holidays.ID
		return nil
	}); err != nil {
		return showcaseCalendarRefs{}, err
	}

	// Compute Sunday of anchor's week (for Tue Dec 8, 2026 -> Sun Dec 6, 2026).
	anchorDay := time.Date(anchor.Year(), anchor.Month(), anchor.Day(), 0, 0, 0, 0, anchor.Location())
	weekSunday := anchorDay.AddDate(0, 0, -int(anchorDay.Weekday()))
	dayStr := func(offset int) string {
		return weekSunday.AddDate(0, 0, offset).Format(time.DateOnly)
	}

	type eventSpec struct {
		key         string
		calSlug     string
		dayOffset   int // 1=Mon .. 6=Sat, 8=next Mon ..
		endOffset   int // >0 for all-day exclusive end day offset
		allDay      bool
		startHHMM   string
		endHHMM     string
		summary     string
		location    string
		description string
		recurrence  *calendar.RecurrenceRule
	}
	events := []eventSpec{
		{calSlug: "work", dayOffset: 1, startHHMM: "09:30", endHHMM: "10:30", summary: "Weekly Planning & Design Sync", location: "Studio B", description: "Weekly sprint check-in and design priorities.", recurrence: &calendar.RecurrenceRule{Frequency: "weekly", Interval: 1, Weekdays: []string{"MO"}}},
		{calSlug: "work", dayOffset: 1, startHHMM: "14:00", endHHMM: "15:00", summary: "Vendor Review with Marcus", location: "Oak Studio Timber", description: "Walk through cedar siding grades and shed delivery schedule."},
		{calSlug: "calendar", dayOffset: 2, startHHMM: "10:00", endHHMM: "11:00", summary: "Dental Cleaning — Dr. Nair", location: "Pine Creek Dental", description: "Six-month routine cleaning with Dr. Priya Nair."},
		{calSlug: "work", dayOffset: 2, startHHMM: "13:00", endHHMM: "14:30", summary: "Design Critique", location: "Studio A", description: "Review navigation and typography polish."},
		{calSlug: "family", dayOffset: 2, startHHMM: "16:30", endHHMM: "17:45", summary: "Leo Soccer Practice", location: "Laurelhurst Park", description: "Field 2; pack rain shell and water bottle.", recurrence: &calendar.RecurrenceRule{Frequency: "weekly", Interval: 1, Weekdays: []string{"TU"}}},
		{calSlug: "work", dayOffset: 3, startHHMM: "09:00", endHHMM: "10:30", summary: "Delivery Window", location: "Home Driveway", description: "Confirm timber and hardware arrival slot."},
		{calSlug: "calendar", dayOffset: 3, startHHMM: "12:00", endHHMM: "13:00", summary: "Lunch with Elena", location: "Nong's Khao Man Gai", description: "Catch up and trade Kyoto neighborhood tips."},
		{calSlug: "work", dayOffset: 4, startHHMM: "10:00", endHHMM: "11:30", summary: "Q4 Budget Wrap-up", location: "Video Call", description: "Review Q4 family and studio spreadsheet with Hannah."},
		{key: "kyoto_packing", calSlug: "family", dayOffset: 4, startHHMM: "18:00", endHHMM: "19:30", summary: "Kyoto Packing & Gear Check", location: "Home", description: "Test carry-on bags, chargers, ICOCA balances, and Kyoto walking plan."},
		{key: "architecture", calSlug: "work", dayOffset: 5, startHHMM: "11:00", endHHMM: "12:00", summary: "Architecture Walkthrough", location: "Harbor Architecture", description: "Review studio layout drawings with David Park."},
		{calSlug: "calendar", dayOffset: 5, startHHMM: "15:30", endHHMM: "16:15", summary: "Pick up Coffee Beans", location: "Cedar Roasters", description: "Grab Ethiopian Guji subscription bags from Clara."},
		{calSlug: "family", dayOffset: 6, startHHMM: "09:30", endHHMM: "11:00", summary: "Farmers Market & Bakery", location: "PSU Park Blocks", description: "Apples, sourdough, and winter squash for miso soup."},
		{calSlug: "calendar", dayOffset: 6, startHHMM: "18:00", endHHMM: "20:00", summary: "Dinner with Sam & Elena", location: "Home", description: "Finalize Kyoto itinerary over dinner."},
		// All-day single-day events on the read-only Studio Holidays calendar.
		{calSlug: "holidays", dayOffset: 5, endOffset: 6, allDay: true, summary: "Winter Studio Open House", location: "Oak Studio", description: "Annual studio open house and winter portfolio showcase."},
		{calSlug: "holidays", dayOffset: 15, endOffset: 16, allDay: true, summary: "Winter Solstice — Studio Half Day", location: "Oak Studio", description: "Studio closes at 1:00 PM for winter solstice."},
		// Multi-day all-day event spanning Mon–Thu of the week following anchor week.
		{calSlug: "family", dayOffset: 8, endOffset: 12, allDay: true, summary: "Kyoto Autumn Trip", location: "Kyoto & Nara, Japan", description: "Four-day walking itinerary in Higashiyama, Arashiyama, Nara, and Philosopher's Path."},
	}
	refs := showcaseCalendarRefs{workCalID: calIDs["work"]}
	origin := calendar.OriginUser(user.ID, calendar.InvitationOptions{})
	if err := inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, ev := range events {
			var start, end string
			if ev.allDay {
				start = dayStr(ev.dayOffset)
				end = dayStr(ev.endOffset)
			} else {
				d := dayStr(ev.dayOffset)
				start = d + "T" + ev.startHHMM + ":00"
				end = d + "T" + ev.endHHMM + ":00"
			}
			summary := ev.summary
			loc := ev.location
			desc := ev.description
			// Floating local wall time (Timezone == nil) keeps events at their
			// exact wall-clock hours in Week view regardless of host timezone.
			row, err := calSvc.CreateEventTx(ctx, q, origin, wsID, calIDs[ev.calSlug], "", calendar.Fields{
				Summary:     &summary,
				Start:       &start,
				End:         &end,
				Location:    &loc,
				Description: &desc,
				Recurrence:  ev.recurrence,
			})
			if err != nil {
				return fmt.Errorf("create event %q: %w", ev.summary, err)
			}
			switch ev.key {
			case "kyoto_packing":
				refs.kyotoPackingEventID = row.ID
			case "architecture":
				refs.architectureEventID = row.ID
			}
		}
		// Mark Studio Holidays read-only to exercise read-only/subscribed-style
		// Calendar lock states offline without external network calls.
		if _, err := q.SetCalendarReadOnly(ctx, sqlcgen.SetCalendarReadOnlyParams{
			ReadOnly:    true,
			WorkspaceID: wsID,
			ID:          calIDs["holidays"],
		}); err != nil {
			return fmt.Errorf("mark Studio Holidays read-only: %w", err)
		}
		return nil
	}); err != nil {
		return showcaseCalendarRefs{}, err
	}
	return refs, nil
}

func seedShowcaseCalendarInvitation(
	ctx context.Context,
	inst *app.Instance,
	user seedUser,
	displayName string,
	anchor time.Time,
	workCalID, mailAccountID string,
) error {
	anchorDay := time.Date(anchor.Year(), anchor.Month(), anchor.Day(), 0, 0, 0, 0, anchor.Location())
	weekSunday := anchorDay.AddDate(0, 0, -int(anchorDay.Weekday()))
	thu := weekSunday.AddDate(0, 0, 4)
	dateCompact := thu.Format("20060102")
	rawICS := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Oak Studio//Calendar//EN",
		"BEGIN:VEVENT",
		"UID:oak-studio-q1-materials@oakstudio.example",
		"SEQUENCE:0",
		"DTSTAMP:" + anchor.UTC().Format("20060102T150405Z"),
		"DTSTART:" + dateCompact + "T140000",
		"DTEND:" + dateCompact + "T150000",
		"SUMMARY:Oak Studio Q1 Materials Review",
		"LOCATION:Oak Studio\\, Conference Room",
		"DESCRIPTION:Review Q1 cedar\\, stone\\, and lighting sample boards with Hannah.",
		"ORGANIZER;CN=Hannah Morales:mailto:hannah@oakstudio.example",
		"ATTENDEE;CN=Hannah Morales;PARTSTAT=ACCEPTED:mailto:hannah@oakstudio.example",
		fmt.Sprintf("ATTENDEE;CN=%s;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:%s", displayName, user.Email),
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	payload, err := calendar.Inspect(rawICS)
	if err != nil {
		return fmt.Errorf("inspect showcase calendar invitation: %w", err)
	}
	eventID, err := id.New(id.PrefixEvent)
	if err != nil {
		return err
	}
	return inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := inst.Calendar().InsertEventTx(ctx, q, calendar.OriginInvitation(), user.WorkspaceID, workCalID, eventID, "", payload)
		if err != nil {
			return fmt.Errorf("insert showcase calendar invitation: %w", err)
		}
		return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
			EventID:         row.ID,
			WorkspaceID:     user.WorkspaceID,
			MailAccountID:   mailAccountID,
			AttendeeAddress: user.Email,
			MessageIDHeader: "<oak-studio-q1-materials@oakstudio.example>",
			ReferencesJson:  "[]",
			Now:             db.FormatTime(anchor.UTC()),
		})
	})
}

func seedShowcaseContacts(ctx context.Context, inst *app.Instance, user seedUser, anchor time.Time) (map[string]string, error) {
	contactsSvc := inst.Contacts()
	wsID := user.WorkspaceID
	origin := contacts.OriginUser(user.ID)

	// Find default Contacts address book through Contacts service.
	books, err := contactsSvc.ListAddressBooks(ctx, wsID, "", 20)
	if err != nil {
		return nil, fmt.Errorf("list address books: %w", err)
	}
	var bookID string
	for _, b := range books.Items {
		if b.Slug == "contacts" {
			bookID = b.ID
			break
		}
	}
	if bookID == "" {
		return nil, errors.New("default Contacts address book not found")
	}

	// Elena's birthday lands on Thursday of the anchor week (Dec 10 for default anchor).
	// Use a leap year (1992) so even a Feb 29 anchor week produces a valid BDAY.
	anchorDay := time.Date(anchor.Year(), anchor.Month(), anchor.Day(), 0, 0, 0, 0, anchor.Location())
	weekSunday := anchorDay.AddDate(0, 0, -int(anchorDay.Weekday()))
	thu := weekSunday.AddDate(0, 0, 4)
	elenaBirthday := fmt.Sprintf("1992-%02d-%02d", thu.Month(), thu.Day())

	strPtr := func(s string) *string { return &s }

	type contactSpec struct {
		key   string
		book  string // "contacts", "studio", or "directory"
		group string
		edit  contacts.Edit
	}
	specs := []contactSpec{
		// Primary local Address Book ("Contacts", #3b82f6): 9 core Showcase contacts.
		{
			key:   "clara",
			book:  "contacts",
			group: "Friends",
			edit: contacts.Edit{
				FirstName:    strPtr("Clara"),
				LastName:     strPtr("Bennett"),
				Organization: strPtr("Cedar Roasters"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "clara@cedarroasters.example"},
					{Line: -1, Kind: "TEL", Label: "mobile", Value: "(503) 555-0194"},
					{Line: -1, Kind: "NOTE", Value: "Head roaster at Cedar Roasters; Ethiopian Guji recommendations."},
				},
			},
		},
		{
			key:   "david",
			book:  "contacts",
			group: "Friends",
			edit: contacts.Edit{
				FirstName:    strPtr("David"),
				LastName:     strPtr("Park"),
				Organization: strPtr("Harbor Architecture"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "david@harborarch.example"},
					{Line: -1, Kind: "TEL", Label: "mobile", Value: "(503) 555-0167"},
					{Line: -1, Kind: "NOTE", Value: "Helped sketch roof pitch and framing details for the cedar shed."},
				},
			},
		},
		{
			key:  "priya",
			book: "contacts",
			edit: contacts.Edit{
				FirstName:    strPtr("Dr. Priya"),
				LastName:     strPtr("Nair"),
				Organization: strPtr("Pine Creek Dental"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "priya@pinecreekdental.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0183"},
					{Line: -1, Kind: "NOTE", Value: "Family dentist at Pine Creek Dental."},
				},
			},
		},
		{
			key:   "elena",
			book:  "contacts",
			group: "Friends",
			edit: contacts.Edit{
				FirstName:    strPtr("Elena"),
				LastName:     strPtr("Rostova"),
				Organization: strPtr("Northwind Design"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "elena@northwind.example"},
					{Line: -1, Kind: "TEL", Label: "mobile", Value: "(503) 555-0129"},
					{Line: -1, Kind: "BDAY", Value: elenaBirthday},
					{Line: -1, Kind: "NOTE", Value: "Saturday coffee and bike loop partner; shared Kyoto dining tips."},
				},
			},
		},
		{
			key:   "grace",
			book:  "contacts",
			group: "Family",
			edit: contacts.Edit{
				FirstName:    strPtr("Grace"),
				LastName:     strPtr("Lin"),
				Organization: strPtr("Lin Household"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "home", Value: "grace@linhome.example"},
					{Line: -1, Kind: "TEL", Label: "mobile", Value: "(503) 555-0151"},
					{Line: -1, Kind: "NOTE", Value: "Watching the house and watering plants during the Kyoto trip."},
				},
			},
		},
		{
			key:   "hannah",
			book:  "contacts",
			group: "Work",
			edit: contacts.Edit{
				FirstName:    strPtr("Hannah"),
				LastName:     strPtr("Morales"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "hannah@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0175"},
					{Line: -1, Kind: "NOTE", Value: "Studio operations and Q4 budget collaborator."},
				},
			},
		},
		{
			key:   "marcus",
			book:  "contacts",
			group: "Work",
			edit: contacts.Edit{
				FirstName:    strPtr("Marcus"),
				LastName:     strPtr("Chen"),
				Organization: strPtr("Oak Studio Timber"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "marcus@oakstudiotimber.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0138"},
					{Line: -1, Kind: "NOTE", Value: "Supplying western red cedar lumber for the backyard shed build."},
				},
			},
		},
		{
			key:  "owen",
			book: "contacts",
			edit: contacts.Edit{
				FirstName:    strPtr("Owen"),
				LastName:     strPtr("Murphy"),
				Organization: strPtr("Cascadia Plumbing"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "owen@cascadiaplumbing.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0162"},
					{Line: -1, Kind: "NOTE", Value: "Go-to plumber for winterization and shut-off valve checks."},
				},
			},
		},
		{
			key:   "sam",
			book:  "contacts",
			group: "Family",
			edit: contacts.Edit{
				FirstName:    strPtr("Sam"),
				LastName:     strPtr("Lin"),
				Organization: strPtr("Lin Household"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "home", Value: "sam@linhome.example"},
					{Line: -1, Kind: "TEL", Label: "mobile", Value: "(503) 555-0142"},
					{
						Line:  -1,
						Kind:  "ADR",
						Label: "home",
						Address: &contacts.Address{
							Street:     "418 Alder Grove Ln",
							Locality:   "Portland",
							Region:     "OR",
							PostalCode: "97205",
							Country:    "United States",
						},
					},
					{Line: -1, Kind: "BDAY", Value: "1989-07-14"},
					{Line: -1, Kind: "NOTE", Value: "Co-planning the Kyoto autumn trip and backyard cedar shed build."},
				},
			},
		},

		// Second local writable Address Book ("Studio", #10b981): 13 studio & vendor contacts.
		{
			key:   "amara",
			book:  "studio",
			group: "Vendors",
			edit: contacts.Edit{
				FirstName:    strPtr("Amara"),
				LastName:     strPtr("Okafor"),
				Organization: strPtr("Laurelhurst Lighting"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "amara@laurelhurstlighting.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0201"},
					{Line: -1, Kind: "NOTE", Value: "Custom brass sconces and outdoor cedar shed fixtures."},
				},
			},
		},
		{
			key:   "ben",
			book:  "studio",
			group: "Vendors",
			edit: contacts.Edit{
				FirstName:    strPtr("Ben"),
				LastName:     strPtr("Alvarez"),
				Organization: strPtr("Burnside Metalworks"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "ben@burnsidemetal.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0202"},
					{Line: -1, Kind: "NOTE", Value: "Fabricates powder-coated shelving brackets and door pulls."},
				},
			},
		},
		{
			key:   "fiona",
			book:  "studio",
			group: "Vendors",
			edit: contacts.Edit{
				FirstName:    strPtr("Fiona"),
				LastName:     strPtr("Gallagher"),
				Organization: strPtr("Burnside Books & Paper"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "fiona@burnsidepaper.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0203"},
					{Line: -1, Kind: "NOTE", Value: "Archival cotton paper stock and sketchbook supplier."},
				},
			},
		},
		{
			key:  "iris",
			book: "studio",
			edit: contacts.Edit{
				FirstName:    strPtr("Iris"),
				LastName:     strPtr("Takahashi"),
				Organization: strPtr("Kyoto Ceramics Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "iris@kyotoceramics.example"},
					{Line: -1, Kind: "TEL", Label: "mobile", Value: "+81-75-555-0148"},
					{Line: -1, Kind: "NOTE", Value: "Recommended Higashiyama pottery shops to visit in Kyoto."},
				},
			},
		},
		{
			key:  "julian",
			book: "studio",
			edit: contacts.Edit{
				FirstName:    strPtr("Julian"),
				LastName:     strPtr("Scott"),
				Organization: strPtr("Willamette Bikes"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "julian@willamettebikes.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0205"},
					{Line: -1, Kind: "NOTE", Value: "Gravel bike tune-ups and fender installation."},
				},
			},
		},
		{
			key:   "kenji",
			book:  "studio",
			group: "Vendors",
			edit: contacts.Edit{
				FirstName:    strPtr("Kenji"),
				LastName:     strPtr("Watanabe"),
				Organization: strPtr("Machiya Guesthouse Kyoto"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "kenji@machiyakyoto.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "+81-75-555-0192"},
					{Line: -1, Kind: "NOTE", Value: "Host for the Kyoto guesthouse; confirmed early luggage drop-off."},
				},
			},
		},
		{
			key:   "liam",
			book:  "studio",
			group: "Vendors",
			edit: contacts.Edit{
				FirstName:    strPtr("Liam"),
				LastName:     strPtr("O'Connor"),
				Organization: strPtr("Pacific Millwork"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "liam@pacificmillwork.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0207"},
					{Line: -1, Kind: "NOTE", Value: "Douglas fir window trim and custom studio cabinetry."},
				},
			},
		},
		{
			key:  "nadia",
			book: "studio",
			edit: contacts.Edit{
				FirstName:    strPtr("Nadia"),
				LastName:     strPtr("Benali"),
				Organization: strPtr("Portland Art Museum"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "nadia@pam-exhibits.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0208"},
					{Line: -1, Kind: "NOTE", Value: "Curatorial partner for the spring industrial design exhibition."},
				},
			},
		},
		{
			key:   "quinn",
			book:  "studio",
			group: "Vendors",
			edit: contacts.Edit{
				FirstName:    strPtr("Quinn"),
				LastName:     strPtr("Harper"),
				Organization: strPtr("Columbia Print Shop"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "quinn@columbiaprint.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0209"},
					{Line: -1, Kind: "NOTE", Value: "Large-format architectural plots and risograph proofs."},
				},
			},
		},
		{
			key:   "rachel",
			book:  "studio",
			group: "Vendors",
			edit: contacts.Edit{
				FirstName:    strPtr("Rachel"),
				LastName:     strPtr("Novak"),
				Organization: strPtr("Riverbend Framing"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "rachel@riverbendframing.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0210"},
					{Line: -1, Kind: "NOTE", Value: "White oak gallery frames and UV museum glass."},
				},
			},
		},
		{
			key:  "tessa",
			book: "studio",
			edit: contacts.Edit{
				FirstName:    strPtr("Tessa"),
				LastName:     strPtr("Lindqvist"),
				Organization: strPtr("Laurelhurst Ceramics"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "tessa@laurelhurstceramics.example"},
					{Line: -1, Kind: "TEL", Label: "mobile", Value: "(503) 555-0211"},
					{Line: -1, Kind: "NOTE", Value: "Shared kiln studio down on SE 28th Ave."},
				},
			},
		},
		{
			key:   "uma",
			book:  "studio",
			group: "Vendors",
			edit: contacts.Edit{
				FirstName:    strPtr("Uma"),
				LastName:     strPtr("Patel"),
				Organization: strPtr("Cascade Acoustics"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "uma@cascadeacoustics.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0212"},
					{Line: -1, Kind: "NOTE", Value: "Felt baffle panels for Studio A and Studio B."},
				},
			},
		},
		{
			key:  "studio_security",
			book: "studio",
			edit: contacts.Edit{
				Organization: strPtr("24/7 Studio Security"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "security@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0199"},
					{Line: -1, Kind: "NOTE", Value: "After-hours badge access and loading dock desk."},
				},
			},
		},

		// Read-only synced-style fixture Address Book ("Oak Studio Directory", #8b5cf6): 12 directory contacts.
		{
			key:   "aaron",
			book:  "directory",
			group: "Team",
			edit: contacts.Edit{
				FirstName:    strPtr("Aaron"),
				LastName:     strPtr("Kim"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "aaron@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0301"},
					{Line: -1, Kind: "TITLE", Value: "Staff Architect"},
				},
			},
		},
		{
			key:   "caleb",
			book:  "directory",
			group: "Team",
			edit: contacts.Edit{
				FirstName:    strPtr("Caleb"),
				LastName:     strPtr("Nguyen"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "caleb@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0302"},
					{Line: -1, Kind: "TITLE", Value: "IT & Operations"},
				},
			},
		},
		{
			key:   "mateo",
			book:  "directory",
			group: "Team",
			edit: contacts.Edit{
				FirstName:    strPtr("Mateo"),
				LastName:     strPtr("Vargas"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "mateo@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0303"},
					{Line: -1, Kind: "TITLE", Value: "Project Engineer"},
				},
			},
		},
		{
			key:   "noah",
			book:  "directory",
			group: "Team",
			edit: contacts.Edit{
				FirstName:    strPtr("Noah"),
				LastName:     strPtr("Weber"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "noah@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0304"},
					{Line: -1, Kind: "TITLE", Value: "CAD Lead"},
				},
			},
		},
		{
			key:   "paula",
			book:  "directory",
			group: "Team",
			edit: contacts.Edit{
				FirstName:    strPtr("Paula"),
				LastName:     strPtr("Silva"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "paula@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0305"},
					{Line: -1, Kind: "TITLE", Value: "Finance Manager"},
				},
			},
		},
		{
			key:   "victor",
			book:  "directory",
			group: "Team",
			edit: contacts.Edit{
				FirstName:    strPtr("Victor"),
				LastName:     strPtr("Haddad"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "victor@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0306"},
					{Line: -1, Kind: "TITLE", Value: "Workshop Manager"},
				},
			},
		},
		{
			key:   "wendy",
			book:  "directory",
			group: "Team",
			edit: contacts.Edit{
				FirstName:    strPtr("Wendy"),
				LastName:     strPtr("Brooks"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "wendy@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0307"},
					{Line: -1, Kind: "TITLE", Value: "Textiles Lead"},
				},
			},
		},
		{
			key:   "xavier",
			book:  "directory",
			group: "Team",
			edit: contacts.Edit{
				FirstName:    strPtr("Xavier"),
				LastName:     strPtr("Laurent"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "xavier@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0308"},
					{Line: -1, Kind: "TITLE", Value: "Industrial Designer"},
				},
			},
		},
		{
			key:  "yuna",
			book: "directory",
			edit: contacts.Edit{
				FirstName:    strPtr("Yuna"),
				LastName:     strPtr("Sato"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "yuna@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0309"},
					{Line: -1, Kind: "TITLE", Value: "Materials Researcher"},
				},
			},
		},
		{
			key:  "zoe",
			book: "directory",
			edit: contacts.Edit{
				FirstName:    strPtr("Zoe"),
				LastName:     strPtr("Rivera"),
				Organization: strPtr("Oak Studio"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "zoe@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 555-0310"},
					{Line: -1, Kind: "TITLE", Value: "Client Coordinator"},
				},
			},
		},
		{
			key:  "portland_311",
			book: "directory",
			edit: contacts.Edit{
				Organization: strPtr("311 Portland City Info"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "311@portland.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "(503) 823-4000"},
					{Line: -1, Kind: "NOTE", Value: "City of Portland permitting and non-emergency information line."},
				},
			},
		},
		{
			key:  "kenta_sato",
			book: "directory",
			edit: contacts.Edit{
				FirstName:    strPtr("佐藤"),
				LastName:     strPtr("健太"),
				Organization: strPtr("Oak Studio Tokyo"),
				Details: []contacts.Detail{
					{Line: -1, Kind: "EMAIL", Label: "work", Value: "kenta.sato@oakstudio.example"},
					{Line: -1, Kind: "TEL", Label: "work", Value: "+81-3-5555-0180"},
					{Line: -1, Kind: "NOTE", Value: "Tokyo studio liaison; coordinating Kyoto material samples."},
				},
			},
		},
	}

	type groupKey struct {
		book string
		name string
	}
	contactIDs := make(map[string]string, len(specs))
	groupMemberUIDs := make(map[groupKey][]string, 5)

	if err := inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		studioBook, err := contactsSvc.CreateAddressBookWithColorTx(ctx, q, origin, wsID, "", "Studio", "#10b981")
		if err != nil {
			return fmt.Errorf("create Studio address book: %w", err)
		}
		dirBook, err := contactsSvc.CreateAddressBookWithColorTx(ctx, q, origin, wsID, "", "Oak Studio Directory", "#8b5cf6")
		if err != nil {
			return fmt.Errorf("create Oak Studio Directory address book: %w", err)
		}

		bookIDs := map[string]string{
			"contacts":  bookID,
			"studio":    studioBook.ID,
			"directory": dirBook.ID,
		}

		for _, spec := range specs {
			targetBookID := bookIDs[spec.book]
			row, err := contactsSvc.CreateContactTx(ctx, q, origin, wsID, targetBookID, spec.edit)
			if err != nil {
				return fmt.Errorf("create contact %q: %w", spec.key, err)
			}
			contactIDs[spec.key] = row.ID
			if spec.group != "" {
				gk := groupKey{book: spec.book, name: spec.group}
				groupMemberUIDs[gk] = append(groupMemberUIDs[gk], row.Uid)
			}
		}

		groupOrder := []groupKey{
			{book: "contacts", name: "Family"},
			{book: "contacts", name: "Friends"},
			{book: "contacts", name: "Work"},
			{book: "studio", name: "Vendors"},
			{book: "directory", name: "Team"},
		}
		for _, gk := range groupOrder {
			targetBookID := bookIDs[gk.book]
			group, err := contactsSvc.CreateContactGroupTx(ctx, q, origin, wsID, targetBookID, contacts.GroupCreate{
				Name: gk.name,
			})
			if err != nil {
				return fmt.Errorf("create contact group %q (%s): %w", gk.name, gk.book, err)
			}
			members := groupMemberUIDs[gk]
			updatedCard := contacts.EditGroupCard(group.Card, nil, members, nil)
			if _, err := contactsSvc.UpdateContactGroupTx(ctx, q, origin, group, group.Name, updatedCard, members, nil); err != nil {
				return fmt.Errorf("populate contact group %q (%s): %w", gk.name, gk.book, err)
			}
		}

		// Mark the directory book read-only to exercise synced-style read-only locks in review.
		if err := contactsSvc.SetAddressBookReadOnlyTx(ctx, q, contacts.OriginProviderMirror(), wsID, dirBook.ID, true); err != nil {
			return fmt.Errorf("mark Oak Studio Directory read-only: %w", err)
		}
		return nil
	}); err != nil {
		return nil, err
	}

	return contactIDs, nil
}

type showcaseMailRefs struct {
	accountID        string
	kyotoLatestMsgID string
}

func seedShowcaseMail(
	ctx context.Context,
	inst *app.Instance,
	user seedUser,
	displayName string,
	anchor time.Time,
	startedAt string,
) (showcaseMailRefs, func(), error) {
	srv, err := fakemail.Start(fakemail.Options{
		EnablePlain: true,
		DisablePOP3: true,
	})
	if err != nil {
		return showcaseMailRefs{}, nil, fmt.Errorf("start ephemeral fakemail: %w", err)
	}
	cleanup := func() { _ = srv.Close() }

	acct, err := srv.AddAccount(user.Email, DefaultMailPassword)
	if err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("add fakemail account: %w", err)
	}

	// Standard special-use folders plus Showcase custom folders (Receipts, Travel).
	for _, box := range []struct {
		name string
		attr []imap.MailboxAttr
	}{
		{"Drafts", []imap.MailboxAttr{imap.MailboxAttrDrafts}},
		{"Sent", []imap.MailboxAttr{imap.MailboxAttrSent}},
		{"Archive", []imap.MailboxAttr{imap.MailboxAttrArchive}},
		{"Trash", []imap.MailboxAttr{imap.MailboxAttrTrash}},
		{"Receipts", nil},
		{"Travel", nil},
	} {
		if err := acct.CreateMailbox(box.name, box.attr...); err != nil {
			cleanup()
			return showcaseMailRefs{}, nil, fmt.Errorf("create mailbox %q: %w", box.name, err)
		}
	}

	// Deliver the 7 Inbox conversations (8 messages total), ordered oldest-to-newest.
	hannahDate := anchor.AddDate(0, 0, -5)
	cedarDate := anchor.AddDate(0, 0, -4)
	priyaDate := anchor.AddDate(0, 0, -3)
	marcusDate := anchor.AddDate(0, 0, -1)
	mayaKyotoDate := anchor.Add(-4 * time.Hour)
	elenaDate := anchor.Add(-3 * time.Hour)
	samKyotoDate := anchor.Add(-1 * time.Hour)
	davidInviteDate := anchor.Add(-30 * time.Minute)

	userHeader := fmt.Sprintf("%s <%s>", displayName, user.Email)
	plainMessages := []fakemail.SeedMessage{
		{
			From:    "Hannah Morales <hannah@oakstudio.example>",
			To:      []string{userHeader},
			Subject: "Q4 family budget spreadsheet ready",
			Date:    hannahDate,
			Flags:   []imap.Flag{imap.FlagSeen},
			Headers: map[string]string{"Message-ID": "<hannah-q4-budget@oakstudio.example>"},
			Body:    "Hi Maya,\n\nI cleaned up the utilities and travel categories in the Q4 family budget CSV so we can breeze through Thursday's wrap-up. Let me know if anything looks off before then.\n\nBest,\nHannah\n",
		},
		{
			From:    "Cedar Roasters <orders@cedarroasters.example>",
			To:      []string{userHeader},
			Subject: "Your monthly bean subscription has shipped",
			Date:    cedarDate,
			Flags:   []imap.Flag{imap.FlagSeen},
			Headers: map[string]string{
				"Message-ID":             "<cedar-beans-shipped@cedarroasters.example>",
				"Authentication-Results": fmt.Sprintf("mx.linhome.example; dmarc=pass header.from=%s; bimi=pass header.d=%s header.selector=%s", ShowcaseBIMIDomain, ShowcaseBIMIDomain, ShowcaseBIMISelector),
				"BIMI-Selector":          fmt.Sprintf("v=BIMI1; s=%s;", ShowcaseBIMISelector),
			},
			Body: "Two bags of washed Ethiopian Guji just left the roastery and will be ready for pickup at the shop Friday afternoon. Enjoy the fresh roast!\n\n— Clara & the Cedar Roasters team\n",
		},
		{
			From:    "Dr. Priya Nair <priya@pinecreekdental.example>",
			To:      []string{userHeader},
			Subject: "Reminder: Dental cleaning on Tuesday",
			Date:    priyaDate,
			Flags:   []imap.Flag{imap.FlagSeen},
			Headers: map[string]string{"Message-ID": "<priya-dental-reminder@pinecreekdental.example>"},
			Body:    "Hello Maya,\n\nThis is a friendly reminder about your routine dental cleaning at Pine Creek Dental on Tuesday at 10:00 AM. Reply here if you need to reschedule.\n\nWarmly,\nDr. Priya Nair\n",
		},
		{
			From:    "Marcus Chen <marcus@oakstudiotimber.example>",
			To:      []string{userHeader},
			Subject: "Cedar shed timber quote — updated delivery",
			Date:    marcusDate,
			Flags:   []imap.Flag{imap.FlagSeen, imap.FlagFlagged},
			Headers: map[string]string{"Message-ID": "<marcus-cedar-quote@oakstudiotimber.example>"},
			Body:    "Hi Maya,\n\nGood news: the western red cedar boards for your 8×10 shed arrived at the yard this morning. Send over the revised lumber count whenever you're ready and I'll lock in Wednesday morning's delivery window.\n\nThanks,\nMarcus\n",
		},
		{
			From:    userHeader,
			To:      []string{"Sam Lin <sam@linhome.example>"},
			Subject: "Kyoto guesthouse confirmation & walking map",
			Date:    mayaKyotoDate,
			Flags:   []imap.Flag{imap.FlagSeen},
			Headers: map[string]string{"Message-ID": "<kyoto-guesthouse-1@linhome.example>"},
			Body:    "Hey Sam,\n\nThe guesthouse near Philosopher's Path sent over our check-in code. Can you ask them about early luggage drop-off before 11 AM so we don't have to haul bags up to Kiyomizu-dera?\n\nAlso send over the updated four-day walking CSV whenever you finish tweaking Nara.\n\n— Maya\n",
		},
		{
			From:    "Elena Rostova <elena@northwind.example>",
			To:      []string{userHeader},
			Subject: "Saturday morning coffee & bike loop?",
			Date:    elenaDate,
			Headers: map[string]string{"Message-ID": "<elena-coffee-bike@northwind.example>"},
			Body:    "Hi Maya!\n\nWeather looks clear around 8:30 AM on Saturday. Want to grab coffee at Cedar Roasters before the farmers market and do a quick riverfront loop?\n\n— Elena\n",
		},
	}

	for _, msg := range plainMessages {
		if _, err := acct.DeliverMessage("INBOX", msg); err != nil {
			cleanup()
			return showcaseMailRefs{}, nil, fmt.Errorf("deliver %q: %w", msg.Subject, err)
		}
	}

	// Deliver Sam Lin's reply with Kyoto-Walking-Plan.csv attached, starred & unread.
	samRaw, err := buildShowcaseAttachmentEmail(
		"Sam Lin <sam@linhome.example>",
		userHeader,
		"Re: Kyoto guesthouse confirmation & walking map",
		"<kyoto-guesthouse-2@linhome.example>",
		"<kyoto-guesthouse-1@linhome.example>",
		samKyotoDate,
		"Just confirmed with the host — early luggage drop-off at 10:30 AM is all set!\n\n"+
			"I also attached the updated four-day walking schedule as a CSV so we can drop it into Drive "+
			"and tweak it over dinner tonight. Let me know if you want to swap Nara to Thursday "+
			"depending on the rain forecast.\n\n"+
			"Best,\nSam\n",
		"Kyoto-Walking-Plan.csv",
		"text/csv",
		[]byte(showcaseKyotoCSV(anchor)),
	)
	if err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("build Kyoto reply MIME: %w", err)
	}
	if _, err := acct.Deliver("INBOX", samRaw, fakemail.WithInternalDate(samKyotoDate), fakemail.WithFlags(imap.FlagFlagged)); err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("deliver Kyoto reply: %w", err)
	}

	// Deliver David Park's unread meeting invitation (text/calendar METHOD:REQUEST
	// plus an invite.ics attachment) so Mail shows its inline Invitation card.
	inviteRaw, err := buildShowcaseInviteEmail(user.Email, displayName, userHeader, anchor, davidInviteDate)
	if err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("build studio layout invite MIME: %w", err)
	}
	if _, err := acct.Deliver("INBOX", inviteRaw, fakemail.WithInternalDate(davidInviteDate)); err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("deliver studio layout invite: %w", err)
	}

	imapHost, imapPort, err := splitHostPortInt(srv.PlainAddr())
	if err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("parse ephemeral imap addr: %w", err)
	}
	smtpHost, smtpPort, err := splitHostPortInt(srv.SMTPPlainAddr())
	if err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("parse ephemeral smtp addr: %w", err)
	}

	mailAcct, err := inst.Mail().CreateAccount(ctx, user.WorkspaceID, user.ID, mail.CreateAccountParams{
		Name:         "Personal",
		Email:        user.Email,
		Provider:     mail.ProviderGeneric,
		IMAPHost:     imapHost,
		IMAPPort:     imapPort,
		IMAPSecurity: mail.SecurityLocalBridge,
		IMAPUsername: user.Email,
		IMAPPassword: DefaultMailPassword,
		SMTPHost:     smtpHost,
		SMTPPort:     smtpPort,
		SMTPSecurity: mail.SecurityLocalBridge,
		SMTPUsername: user.Email,
		SMTPPassword: DefaultMailPassword,
	})
	if err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("create Personal mail account: %w", err)
	}

	allWindow := "all"
	if mailAcct.LocalCopyWindow != allWindow {
		if _, err := inst.Mail().UpdateAccount(ctx, user.WorkspaceID, user.ID, mailAcct.ID, mail.UpdateAccountParams{
			LocalCopyWindow: &allWindow,
			IfMatch:         mailAcct.ETag,
		}); err != nil {
			cleanup()
			return showcaseMailRefs{}, nil, fmt.Errorf("set Personal mail local_copy_window=all: %w", err)
		}
	}

	if _, err := inst.Mail().EnqueueAccountSync(ctx, user.WorkspaceID, user.ID, mailAcct.ID); err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("enqueue Personal mail sync: %w", err)
	}

	// Wait event-driven for mail sync + blob caching + FTS indexing before pinning.
	if err := waitForWorkspaceJobsIdle(ctx, inst, user.WorkspaceID, startedAt); err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("wait for Personal mail sync: %w", err)
	}

	// Find the Kyoto conversation and pin it through Outpost's Mail service.
	convs, err := inst.Mail().ListConversations(ctx, user.WorkspaceID, mail.ListConversationsParams{
		AccountID: mailAcct.ID,
		View:      mail.ViewAllInboxes,
		Limit:     20,
	})
	if err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("list Inbox conversations: %w", err)
	}
	var kyotoConv, cedarConv *mail.MailConversationSummary
	for i := range convs.Items {
		switch convs.Items[i].Subject {
		case "Kyoto guesthouse confirmation & walking map":
			kyotoConv = &convs.Items[i]
		case "Your monthly bean subscription has shipped":
			cedarConv = &convs.Items[i]
		}
	}
	if kyotoConv == nil {
		cleanup()
		return showcaseMailRefs{}, nil, errors.New("synced Kyoto conversation not found in Inbox")
	}
	if cedarConv == nil {
		cleanup()
		return showcaseMailRefs{}, nil, errors.New("synced Cedar Roasters BIMI fixture conversation not found in Inbox")
	}

	// Mark Cedar Roasters as a verified BIMI sender fixture (DMARC pass, BIMI
	// selector, and Workspace remote-image allowlist) so BIMI avatars resolve
	// cleanly against the Showcase BIMI fixture resolver.
	if err := inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.UpdateMailMessageAuthResults(ctx, sqlcgen.UpdateMailMessageAuthResultsParams{
			AuthDmarcPass:         1,
			AuthBimiSelector:      ShowcaseBIMISelector,
			AuthSenderVerified:    1,
			ListUnsubscribeDkimOk: 0,
			WorkspaceID:           user.WorkspaceID,
			ID:                    cedarConv.LatestID,
		})
	}); err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("mark Cedar Roasters BIMI auth results: %w", err)
	}
	if _, _, err := inst.Mail().AllowRemoteImageSender(ctx, user.WorkspaceID, ShowcaseBIMISenderAddress); err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("allow Cedar Roasters remote images for BIMI fixture: %w", err)
	}

	if _, err := inst.Mail().ActOnMessages(ctx, user.WorkspaceID, user.ID, mail.MessageActionParams{
		Action:          mail.ActionPin,
		ConversationIDs: []string{kyotoConv.ID},
		View:            mail.ViewAllInboxes,
	}); err != nil {
		cleanup()
		return showcaseMailRefs{}, nil, fmt.Errorf("pin Kyoto conversation: %w", err)
	}

	return showcaseMailRefs{
		accountID:        mailAcct.ID,
		kyotoLatestMsgID: kyotoConv.LatestID,
	}, cleanup, nil
}

func buildShowcaseAttachmentEmail(
	from, to, subject, messageID, inReplyTo string,
	date time.Time,
	bodyText, attachmentName, attachmentContentType string,
	attachmentBytes []byte,
) ([]byte, error) {
	const boundary = "outpost-showcase-kyoto-walking-plan"
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "From: %s\r\n", from)
	fmt.Fprintf(&buf, "To: %s\r\n", to)
	fmt.Fprintf(&buf, "Subject: %s\r\n", subject)
	fmt.Fprintf(&buf, "Date: %s\r\n", date.UTC().Format(time.RFC1123Z))
	fmt.Fprintf(&buf, "Message-ID: %s\r\n", messageID)
	if inReplyTo != "" {
		fmt.Fprintf(&buf, "In-Reply-To: %s\r\n", inReplyTo)
		fmt.Fprintf(&buf, "References: %s\r\n", inReplyTo)
	}
	fmt.Fprintf(&buf, "MIME-Version: 1.0\r\n")
	fmt.Fprintf(&buf, "Content-Type: multipart/mixed; boundary=%q\r\n\r\n", boundary)

	mw := multipart.NewWriter(&buf)
	if err := mw.SetBoundary(boundary); err != nil {
		return nil, err
	}

	textPart, err := mw.CreatePart(textproto.MIMEHeader{
		"Content-Type": {"text/plain; charset=utf-8"},
	})
	if err != nil {
		return nil, err
	}
	normalizedBody := strings.ReplaceAll(strings.ReplaceAll(bodyText, "\r\n", "\n"), "\n", "\r\n")
	if _, err := textPart.Write([]byte(normalizedBody)); err != nil {
		return nil, err
	}

	attPart, err := mw.CreatePart(textproto.MIMEHeader{
		"Content-Type":              {fmt.Sprintf("%s; name=%q", attachmentContentType, attachmentName)},
		"Content-Disposition":       {fmt.Sprintf("attachment; filename=%q", attachmentName)},
		"Content-Transfer-Encoding": {"base64"},
	})
	if err != nil {
		return nil, err
	}
	encoded := base64.StdEncoding.EncodeToString(attachmentBytes)
	for len(encoded) > 0 {
		chunk := encoded
		if len(chunk) > 76 {
			chunk = encoded[:76]
		}
		if _, err := io.WriteString(attPart, chunk+"\r\n"); err != nil {
			return nil, err
		}
		encoded = encoded[len(chunk):]
	}

	if err := mw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ShowcaseInviteSubject is the subject of the Showcase meeting invitation that
// Mail docs screenshots open to show the inline Invitation card.
const ShowcaseInviteSubject = "Invitation: Studio layout review"

// buildShowcaseInviteEmail returns David Park's iMIP meeting invitation for the
// Monday after the anchor week, shaped like Outpost's own outgoing invites:
// multipart/mixed(multipart/alternative(text/plain, text/calendar), invite.ics).
func buildShowcaseInviteEmail(userEmail, displayName, userHeader string, anchor, date time.Time) ([]byte, error) {
	anchorDay := time.Date(anchor.Year(), anchor.Month(), anchor.Day(), 0, 0, 0, 0, anchor.Location())
	nextMonday := anchorDay.AddDate(0, 0, 8-int(anchorDay.Weekday()))
	start := nextMonday.Add(10 * time.Hour)
	end := start.Add(time.Hour)
	const icalUTC = "20060102T150405Z"
	ics := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Harbor Architecture//Studio Calendar//EN",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:studio-layout-review@harborarch.example",
		"SEQUENCE:0",
		"DTSTAMP:" + date.UTC().Format(icalUTC),
		"DTSTART:" + start.UTC().Format(icalUTC),
		"DTEND:" + end.UTC().Format(icalUTC),
		"SUMMARY:Studio layout review",
		"LOCATION:Harbor Architecture\\, Studio 3",
		"DESCRIPTION:Walk through the revised studio layout drawings and skylight options.",
		"ORGANIZER;CN=David Park:mailto:david@harborarch.example",
		"ATTENDEE;CN=David Park;PARTSTAT=ACCEPTED:mailto:david@harborarch.example",
		fmt.Sprintf("ATTENDEE;CN=%s;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:%s", displayName, userEmail),
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	body := "Hi Maya,\r\n\r\nThe revised studio layout drawings are ready. Let's walk through them together, " +
		"including the two skylight options. Accept below if Monday morning works for you.\r\n\r\nDavid\r\n"

	const mixed = "outpost-showcase-invite-mixed"
	const alt = "outpost-showcase-invite-alt"
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "From: David Park <david@harborarch.example>\r\n")
	fmt.Fprintf(&buf, "To: %s\r\n", userHeader)
	fmt.Fprintf(&buf, "Subject: %s\r\n", ShowcaseInviteSubject)
	fmt.Fprintf(&buf, "Date: %s\r\n", date.UTC().Format(time.RFC1123Z))
	fmt.Fprintf(&buf, "Message-ID: <studio-layout-review-invite@harborarch.example>\r\n")
	fmt.Fprintf(&buf, "MIME-Version: 1.0\r\n")
	fmt.Fprintf(&buf, "Content-Type: multipart/mixed; boundary=%q\r\n\r\n", mixed)
	fmt.Fprintf(&buf, "--%s\r\n", mixed)
	fmt.Fprintf(&buf, "Content-Type: multipart/alternative; boundary=%q\r\n\r\n", alt)
	fmt.Fprintf(&buf, "--%s\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s", alt, body)
	fmt.Fprintf(&buf, "--%s\r\nContent-Type: text/calendar; charset=utf-8; method=REQUEST\r\n\r\n%s", alt, ics)
	fmt.Fprintf(&buf, "--%s--\r\n", alt)
	fmt.Fprintf(&buf, "--%s\r\n", mixed)
	fmt.Fprintf(&buf, "Content-Type: application/ics; name=\"invite.ics\"\r\n")
	fmt.Fprintf(&buf, "Content-Disposition: attachment; filename=\"invite.ics\"\r\n")
	fmt.Fprintf(&buf, "Content-Transfer-Encoding: base64\r\n\r\n")
	encoded := base64.StdEncoding.EncodeToString([]byte(ics))
	for len(encoded) > 76 {
		fmt.Fprintf(&buf, "%s\r\n", encoded[:76])
		encoded = encoded[76:]
	}
	fmt.Fprintf(&buf, "%s\r\n", encoded)
	fmt.Fprintf(&buf, "--%s--\r\n", mixed)
	return buf.Bytes(), nil
}

type showcaseTaskRefs struct {
	samContactID        string
	marcusContactID     string
	kyotoEmailID        string
	gardenShedNote      string
	kyotoCSVFileID      string
	q4BudgetFileID      string
	kyotoPackingEventID string
	architectureEventID string
}

func seedShowcaseTasks(
	ctx context.Context,
	inst *app.Instance,
	user seedUser,
	anchor time.Time,
	refs showcaseTaskRefs,
) error {
	tasksSvc := inst.Tasks()
	wsID := user.WorkspaceID

	cols, err := tasksSvc.ListColumns(ctx, wsID, "UTC")
	if err != nil {
		return fmt.Errorf("list task columns: %w", err)
	}
	colByName := make(map[string]string, len(cols))
	for _, c := range cols {
		colByName[c.Name] = c.ID
	}
	for _, required := range []string{"Inbox", "To Do", "In Progress", "Done"} {
		if colByName[required] == "" {
			return fmt.Errorf("missing default task column %q", required)
		}
	}

	anchorDay := time.Date(anchor.Year(), anchor.Month(), anchor.Day(), 0, 0, 0, 0, anchor.Location())
	yesterday := anchorDay.AddDate(0, 0, -1).Format(time.DateOnly)
	today := anchorDay.Format(time.DateOnly)
	tomorrow := anchorDay.AddDate(0, 0, 1).Format(time.DateOnly)
	inTwoDays := anchorDay.AddDate(0, 0, 2).Format(time.DateOnly)
	upcomingStart := anchorDay.AddDate(0, 0, 21).Format(time.DateOnly)
	upcomingDue := anchorDay.AddDate(0, 0, 25).Format(time.DateOnly)
	strPtr := func(s string) *string { return &s }
	intPtr := func(n int) *int { return &n }

	// Tasks are created in exact order T-01..T-17 using default "top" placement
	// so every T- number and card position is deterministic.
	return inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// T-01 (Inbox)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Order pocket Wi-Fi for Terminal 1 pickup",
			ColumnID: colByName["Inbox"],
			Priority: "medium",
			DueDate:  strPtr(tomorrow),
			Tags:     []string{"travel/kyoto"},
		}); err != nil {
			return fmt.Errorf("create T-01: %w", err)
		}

		// T-02 (Inbox)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Confirm airport shuttle timing with Sam",
			ColumnID: colByName["Inbox"],
			DueDate:  strPtr(inTwoDays),
			Tags:     []string{"travel/kyoto"},
			Links: []tasks.TaskLinkInput{
				{Kind: tasks.LinkKindContact, TargetID: refs.samContactID},
			},
		}); err != nil {
			return fmt.Errorf("create T-02: %w", err)
		}

		// T-03 (To Do) + T-04 (completed subtask) + T-05 (open subtask)
		t03, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:       "Confirm Kyoto guesthouse luggage drop-off",
			Description: showcaseTaskKyotoBagDescription,
			ColumnID:    colByName["To Do"],
			Priority:    "high",
			DueDate:     strPtr(today),
			DueTime:     strPtr("15:00"),
			Tags:        []string{"travel/kyoto"},
			Links: []tasks.TaskLinkInput{
				{Kind: tasks.LinkKindContact, TargetID: refs.samContactID},
				{Kind: tasks.LinkKindEmail, TargetID: refs.kyotoEmailID},
				{Kind: tasks.LinkKindEvent, TargetID: refs.kyotoPackingEventID},
			},
		})
		if err != nil {
			return fmt.Errorf("create T-03: %w", err)
		}
		t04, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Message host about 10:30 AM bag drop-off",
			ParentID: t03.ID,
		})
		if err != nil {
			return fmt.Errorf("create T-04: %w", err)
		}
		if _, err := tasksSvc.CompleteTaskTx(ctx, q, wsID, t04.ID, t04.ETag, "UTC"); err != nil {
			return fmt.Errorf("complete T-04: %w", err)
		}
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Save door code to offline travel note",
			ParentID: t03.ID,
		}); err != nil {
			return fmt.Errorf("create T-05: %w", err)
		}

		// T-06 (To Do)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Send revised cedar shed lumber list",
			ColumnID: colByName["To Do"],
			Priority: "medium",
			DueDate:  strPtr(inTwoDays),
			Tags:     []string{"home", "projects"},
			Links: []tasks.TaskLinkInput{
				{Kind: tasks.LinkKindContact, TargetID: refs.marcusContactID},
				{Kind: tasks.LinkKindNote, TargetID: refs.gardenShedNote},
			},
		}); err != nil {
			return fmt.Errorf("create T-06: %w", err)
		}

		// T-07 (To Do)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Review four-day walking itinerary CSV",
			ColumnID: colByName["To Do"],
			DueDate:  strPtr(tomorrow),
			Tags:     []string{"travel/kyoto"},
			Links: []tasks.TaskLinkInput{
				{Kind: tasks.LinkKindFile, TargetID: refs.kyotoCSVFileID},
			},
		}); err != nil {
			return fmt.Errorf("create T-07: %w", err)
		}

		// T-08 (In Progress) + T-09 (completed subtask) + T-10 (open subtask)
		t08, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Book Shinkansen tickets for Kyoto–Nara",
			ColumnID: colByName["In Progress"],
			Priority: "high",
			DueDate:  strPtr(tomorrow),
			DueTime:  strPtr("11:30"),
			Tags:     []string{"travel/kyoto"},
		})
		if err != nil {
			return fmt.Errorf("create T-08: %w", err)
		}
		t09, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Compare morning express departures from Kyoto Station",
			ParentID: t08.ID,
		})
		if err != nil {
			return fmt.Errorf("create T-09: %w", err)
		}
		if _, err := tasksSvc.CompleteTaskTx(ctx, q, wsID, t09.ID, t09.ETag, "UTC"); err != nil {
			return fmt.Errorf("complete T-09: %w", err)
		}
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Reserve seats with luggage space",
			ParentID: t08.ID,
		}); err != nil {
			return fmt.Errorf("create T-10: %w", err)
		}

		// T-11 (In Progress, Waiting On Marcus Chen contact)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Finalize cedar delivery window",
			ColumnID: colByName["In Progress"],
			Priority: "medium",
			Tags:     []string{"projects"},
			WaitingOn: []tasks.TaskWaitingOnInput{
				{Kind: tasks.WaitingKindContact, TargetID: refs.marcusContactID},
			},
		}); err != nil {
			return fmt.Errorf("create T-11: %w", err)
		}

		// T-12 (Done)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Book direct flights into Kansai (KIX)",
			ColumnID: colByName["Done"],
			Tags:     []string{"travel/kyoto"},
		}); err != nil {
			return fmt.Errorf("create T-12: %w", err)
		}

		// T-13 (Done)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Download offline Kyoto maps",
			ColumnID: colByName["Done"],
			Tags:     []string{"travel/kyoto"},
		}); err != nil {
			return fmt.Errorf("create T-13: %w", err)
		}

		// T-14 (To Do — overdue relative to anchor)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Submit timber deposit receipt to Q4 budget",
			ColumnID: colByName["To Do"],
			Priority: "high",
			DueDate:  strPtr(yesterday),
			Tags:     []string{"home", "projects"},
			Links: []tasks.TaskLinkInput{
				{Kind: tasks.LinkKindFile, TargetID: refs.q4BudgetFileID},
				{Kind: tasks.LinkKindNote, TargetID: refs.gardenShedNote},
			},
		}); err != nil {
			return fmt.Errorf("create T-14: %w", err)
		}

		// T-15 (To Do — recurring weekly task)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:    "Water houseplants & check compost moisture",
			ColumnID: colByName["To Do"],
			Priority: "low",
			DueDate:  strPtr(today),
			Recurrence: &tasks.TaskRecurrenceInput{
				Frequency: tasks.RecurrenceWeekly,
				Interval:  1,
				Weekdays:  []string{"TU"},
			},
			Tags: []string{"home"},
		}); err != nil {
			return fmt.Errorf("create T-15: %w", err)
		}

		// T-16 (To Do — upcoming future StartDate with [[ wikilinks in description)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:       "Confirm Kyoto return shuttle to Kansai Airport",
			Description: showcaseTaskReturnShuttleDescription,
			ColumnID:    colByName["To Do"],
			Priority:    "medium",
			StartDate:   strPtr(upcomingStart),
			DueDate:     strPtr(upcomingDue),
			Tags:        []string{"travel/kyoto"},
		}); err != nil {
			return fmt.Errorf("create T-16: %w", err)
		}

		// T-17 (To Do — event-following task anchored to Architecture Walkthrough)
		if _, err := tasksSvc.CreateTaskTx(ctx, q, wsID, tasks.CreateTaskParams{
			Title:       "Print revised layout drawings for walkthrough",
			Description: showcaseTaskWalkthroughDescription,
			ColumnID:    colByName["To Do"],
			Priority:    "medium",
			Follow: &tasks.TaskFollowInput{
				Kind:           tasks.FollowKindEvent,
				EventID:        strPtr(refs.architectureEventID),
				ShowDaysBefore: intPtr(3),
			},
			Tags: []string{"projects"},
		}); err != nil {
			return fmt.Errorf("create T-17: %w", err)
		}

		return nil
	})
}
