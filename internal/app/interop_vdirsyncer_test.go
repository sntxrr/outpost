//go:build interop

package app_test

import (
	"encoding/pem"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/testutil/davinterop"
)

// vdirsyncer syncs one Outpost pillar with a folder of .ics or .vcf files
// through Outpost's embedded DAV server, as a real third-party client.
type vdirsyncer struct {
	config, files string
}

func newVdirsyncer(t *testing.T, f isolationFixture, storage, ext string) vdirsyncer {
	t.Helper()
	setup := readDAVSetup(t, f.ti, f.aliceCookie)
	server, err := url.Parse(setup.ServerURL)
	if err != nil {
		t.Fatal(err)
	}
	password, _ := f.createAppPassword(t, f.aliceCookie, "vdirsyncer", "")
	dir := t.TempDir()
	v := vdirsyncer{config: filepath.Join(dir, "config"), files: filepath.Join(dir, "files")}
	verifyLine := ""
	if cert := f.ti.Server.Certificate(); cert != nil {
		certPath := filepath.Join(dir, "server.pem")
		certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})
		if err := os.WriteFile(certPath, certPEM, 0o600); err != nil {
			t.Fatal(err)
		}
		verifyLine = fmt.Sprintf("verify = %q\n", certPath)
	}
	config := fmt.Sprintf(`[general]
status_path = %q

[pair outpost]
a = "server"
b = "files"
collections = ["from a"]
conflict_resolution = "a wins"
implicit = "create"

[storage server]
type = %q
url = %q
username = %q
password = %q
%s
[storage files]
type = "filesystem"
path = %q
fileext = %q
`, filepath.Join(dir, "status")+"/", storage, f.ti.URL+server.Path, setup.Username, password.Password, verifyLine, v.files+"/", ext)
	if err := os.WriteFile(v.config, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	v.run(t, "discover")
	return v
}

func (v vdirsyncer) run(t *testing.T, args ...string) string {
	t.Helper()
	cmd := davinterop.Command(t, t.Context(), "vdirsyncer", append([]string{"--config", v.config}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("vdirsyncer %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

// sync runs one sync and returns what vdirsyncer reported.
func (v vdirsyncer) sync(t *testing.T) string {
	t.Helper()
	return v.run(t, "sync")
}

// file finds the one local file containing text and returns its path and
// content. It fails unless exactly one file matches.
func (v vdirsyncer) file(t *testing.T, text string) (string, string) {
	t.Helper()
	var path, content string
	for _, name := range v.names(t) {
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), text) {
			if path != "" {
				t.Fatalf("both %s and %s contain %q", path, name, text)
			}
			path, content = name, string(raw)
		}
	}
	if path == "" {
		t.Fatalf("no synced file contains %q", text)
	}
	return path, content
}

func (v vdirsyncer) names(t *testing.T) []string {
	t.Helper()
	names, err := filepath.Glob(filepath.Join(v.files, "*", "*"))
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(names)
	return names
}

// collection is the one local folder vdirsyncer created for the server
// collection.
func (v vdirsyncer) collection(t *testing.T) string {
	t.Helper()
	dirs, err := filepath.Glob(filepath.Join(v.files, "*"))
	if err != nil || len(dirs) != 1 {
		t.Fatalf("expected one synced collection folder: %v %v", dirs, err)
	}
	return dirs[0]
}

// collectionNamed returns the synced local folder for one named collection.
func (v vdirsyncer) collectionNamed(t *testing.T, name string) string {
	t.Helper()
	dir := filepath.Join(v.files, name)
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		dirs, _ := filepath.Glob(filepath.Join(v.files, "*"))
		t.Fatalf("expected synced collection %q (found %v): %v", name, dirs, err)
	}
	return dir
}

// writeFile replaces a file through a rename, so vdirsyncer sees a new version
// however coarse the file system's timestamps are.
func writeFile(t *testing.T, path, content string) {
	t.Helper()
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, path); err != nil {
		t.Fatal(err)
	}
}

func assertQuietSync(t *testing.T, out string) {
	t.Helper()
	for _, action := range []string{"Copying", "Updating", "Deleting"} {
		if strings.Contains(out, action) {
			t.Fatalf("a sync with nothing to do changed something:\n%s", out)
		}
	}
}

// TestInteropVdirsyncerCalDAV checks Outpost's CalDAV server with vdirsyncer:
// discovery (the starting writable Calendar plus the built-in read-only
// _birthdays and _tasks collections), the first download, changes in both
// directions, Birthdays and Tasks projection/tombstone sync, and a quiet
// repeat sync.
func TestInteropVdirsyncerCalDAV(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	api := twoWayFixture{davConnectFixture: davConnectFixture{isolationFixture: f}}
	cal, book := requireStartingCollections(t, f.ti, f.aliceCookie)
	made := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": scopedCalendarFixture(
		"UID:outpost-made@example.test", "DTSTART;VALUE=DATE:20270401", "SUMMARY:Made in Outpost",
	)}, "")
	v := newVdirsyncer(t, f, "caldav", ".ics")
	v.sync(t)
	calDir := v.collectionNamed(t, cal.Slug)
	_ = v.collectionNamed(t, "_birthdays")
	_ = v.collectionNamed(t, "_tasks")
	path, content := v.file(t, "UID:outpost-made@example.test")
	assertContains(t, content, "SUMMARY:Made in Outpost")

	// Local files reach Outpost.
	writeFile(t, path, strings.Replace(content, "SUMMARY:Made in Outpost", "SUMMARY:Edited in vdirsyncer", 1))
	writeFile(t, filepath.Join(calDir, "local-made.ics"), providerEvent("local-made@example.test", "Made in vdirsyncer", "20270402"))
	v.sync(t)
	events := subscriptionEvents(t, f)
	local := events["Made in vdirsyncer"]
	if len(events) != 2 || events["Edited in vdirsyncer"].ID != made.ID || local.ID == "" {
		t.Fatalf("Outpost did not take the local changes: %+v", events)
	}
	assertContains(t, api.event(t, local.ID).ICalendar, "X-PROVIDER-NOTE:keep me")

	// Outpost changes reach the files.
	createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": scopedCalendarFixture(
		"UID:outpost-second@example.test", "DTSTART;VALUE=DATE:20270403", "SUMMARY:Second from Outpost",
	)}, "")
	api.edit(t, local, map[string]string{"summary": "Edited in Outpost"})
	api.change(t, http.MethodDelete, calendarEventsPath+"/"+made.ID, events["Edited in vdirsyncer"].ETag, nil, 204, "")
	v.sync(t)
	if names := v.names(t); len(names) != 2 {
		t.Fatalf("expected two files after the Outpost changes: %v", names)
	}
	v.file(t, "SUMMARY:Second from Outpost")
	path, content = v.file(t, "UID:local-made@example.test")
	assertContains(t, content, "SUMMARY:Edited in Outpost", "X-PROVIDER-NOTE:keep me")

	// Deleting a file deletes its event, then a repeat sync does nothing.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	v.sync(t)
	if events := subscriptionEvents(t, f); len(events) != 1 || events["Second from Outpost"].ID == "" {
		t.Fatalf("Outpost should keep only the event whose file is left: %+v", events)
	}
	assertQuietSync(t, v.sync(t))

	// Contact birthdays flow into the read-only _birthdays collection and
	// disappear when a Contact is deleted. Keep a second birthday Contact so
	// deleting Ada (2 -> 1) does not trip vdirsyncer's empty-storage guard.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+book.ID+"/contacts", map[string]any{
		"first_name": "Ada",
		"details":    []contacts.Detail{{Kind: "BDAY", Line: -1, Value: "1996-03-14"}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	ada := decodeIsolation[struct{ ID string }](t, body)
	adaETag := resp.Header.Get("ETag")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, addressBooksPath+"/"+book.ID+"/contacts", map[string]any{
		"first_name": "Grace",
		"details":    []contacts.Detail{{Kind: "BDAY", Line: -1, Value: "--1209"}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	grace := decodeIsolation[struct{ ID string }](t, body)
	v.sync(t)
	bdayPath, bdayContent := v.file(t, "UID:outpost-birthday-"+ada.ID+"@outpost.local")
	if filepath.Dir(bdayPath) != v.collectionNamed(t, "_birthdays") {
		t.Fatalf("birthday synced into unexpected folder: %s", bdayPath)
	}
	assertContains(t, bdayContent, "DTSTART;VALUE=DATE:19960314", "DTEND;VALUE=DATE:19960315", "RRULE:FREQ=YEARLY", "SUMMARY:Ada’s birthday")
	_, graceContent := v.file(t, "UID:outpost-birthday-"+grace.ID+"@outpost.local")
	assertContains(t, graceContent, "DTSTART;VALUE=DATE:20001209", "DTEND;VALUE=DATE:20001210", "RRULE:FREQ=YEARLY", "SUMMARY:Grace’s birthday")
	assertQuietSync(t, v.sync(t))

	api.change(t, http.MethodDelete, contactsPath+"/"+ada.ID, adaETag, nil, 204, "")
	v.sync(t)
	if _, err := os.Stat(bdayPath); !os.IsNotExist(err) {
		t.Fatalf("deleted Contact birthday still present locally: %s (%v)", bdayPath, err)
	}
	v.file(t, "UID:outpost-birthday-"+grace.ID+"@outpost.local")
	assertQuietSync(t, v.sync(t))

	// Dated Tasks flow into the read-only _tasks collection (date-only + floating
	// timed), update on completion, and disappear when trashed. Keep a second
	// dated task so deleting the first (2 -> 1) never trips vdirsyncer's
	// empty-storage guard.
	allDayTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":       "Renew passport",
		"description": "Check **photo** size",
		"due_date":    "2027-04-10",
	})
	timedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Call dentist",
		"due_date": "2027-04-11",
		"due_time": "14:30",
	})
	v.sync(t)
	taskPath, taskContent := v.file(t, "UID:outpost-task-"+allDayTask.ID+"@outpost.local")
	if filepath.Dir(taskPath) != v.collectionNamed(t, "_tasks") {
		t.Fatalf("task synced into unexpected folder: %s", taskPath)
	}
	assertContains(t, taskContent, "DTSTART;VALUE=DATE:20270410", "DTEND;VALUE=DATE:20270411", "SUMMARY:Renew passport", "TRANSP:TRANSPARENT")
	_, timedContent := v.file(t, "UID:outpost-task-"+timedTask.ID+"@outpost.local")
	assertContains(t, timedContent, "DTSTART:20270411T143000", "DTEND:20270411T150000", "SUMMARY:Call dentist")
	assertQuietSync(t, v.sync(t))

	// Completing timedTask today updates its summary with a checkmark.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+timedTask.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	v.sync(t)
	_, timedDoneContent := v.file(t, "UID:outpost-task-"+timedTask.ID+"@outpost.local")
	assertContains(t, timedDoneContent, "SUMMARY:✓ Call dentist")
	assertQuietSync(t, v.sync(t))

	// Trashing allDayTask removes its local .ics file via tombstone sync.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+allDayTask.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	v.sync(t)
	if _, err := os.Stat(taskPath); !os.IsNotExist(err) {
		t.Fatalf("trashed Task still present locally: %s (%v)", taskPath, err)
	}
	v.file(t, "UID:outpost-task-"+timedTask.ID+"@outpost.local")
	assertQuietSync(t, v.sync(t))
}

// TestInteropVdirsyncerCardDAV checks Outpost's CardDAV server with
// vdirsyncer in both directions, on the Address Book a new Workspace starts
// with.
func TestInteropVdirsyncerCardDAV(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	api := cardTwoWayFixture{twoWayFixture: twoWayFixture{davConnectFixture: davConnectFixture{isolationFixture: f}}}
	_, book := requireStartingCollections(t, f.ti, f.aliceCookie)
	ada := api.create(t, book.ID, "Ada")
	v := newVdirsyncer(t, f, "carddav", ".vcf")
	v.sync(t)
	path, content := v.file(t, "FN:Ada")

	// Local files reach Outpost.
	writeFile(t, path, strings.Replace(content, "FN:Ada", "FN:Ada Lovelace", 1))
	writeFile(t, filepath.Join(v.collection(t), "bob.vcf"), appleCard(bobUID, "Bob", "X-PROVIDER-NOTE:keep me\r\n"))
	v.sync(t)
	listed := api.contacts(t, book.ID)
	bob := listed["Bob"]
	if len(listed) != 2 || listed["Ada Lovelace"].ID != ada.ID || bob.ID == "" {
		t.Fatalf("Outpost did not take the local changes: %+v", listed)
	}
	assertContains(t, api.cardOf(t, bob.ID), "X-PROVIDER-NOTE:keep me")

	// Outpost changes reach the files.
	api.create(t, book.ID, "Carol")
	api.editContact(t, bob, map[string]string{"first_name": "Robert"})
	ada = api.contacts(t, book.ID)["Ada Lovelace"]
	api.change(t, http.MethodDelete, contactsPath+"/"+ada.ID, ada.ETag, nil, 204, "")
	v.sync(t)
	if names := v.names(t); len(names) != 2 {
		t.Fatalf("expected two files after the Outpost changes: %v", names)
	}
	v.file(t, "FN:Carol")
	path, content = v.file(t, "UID:"+bobUID)
	// Outpost read the bare "Bob" as a family name, so the new given name
	// comes first.
	assertContains(t, content, "FN:Robert Bob", "N:Bob;Robert;;;", "X-PROVIDER-NOTE:keep me")

	// Deleting a file deletes its Contact, then a repeat sync does nothing.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	v.sync(t)
	if listed := api.contacts(t, book.ID); len(listed) != 1 || listed["Carol"].ID == "" {
		t.Fatalf("Outpost should keep only the Contact whose file is left: %+v", listed)
	}
	assertQuietSync(t, v.sync(t))
}
