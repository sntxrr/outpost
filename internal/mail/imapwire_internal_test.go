package mail

import (
	"bufio"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestParseUIDList(t *testing.T) {
	got, err := parseUIDList("1:3,7,10:9")
	if err != nil {
		t.Fatal(err)
	}
	want := []imap.UID{1, 2, 3, 7, 9, 10}
	if !slices.Equal(got, want) {
		t.Fatalf("parseUIDList = %v, want %v", got, want)
	}
	for _, bad := range []string{"", "a", "1:*", "1:9999999"} {
		if _, err := parseUIDList(bad); err == nil {
			t.Errorf("parseUIDList(%q) = nil error, want one", bad)
		}
	}
}

func TestParseQResyncFetch(t *testing.T) {
	changed, vanished, err := parseQResyncFetch([]string{
		`* VANISHED (EARLIER) 1:2,5`,
		`* 3 FETCH (UID 8 FLAGS (\Seen \Flagged) MODSEQ (41))`,
		`* 4 FETCH (FLAGS () UID 9 MODSEQ (42))`,
		`* 5 FETCH (FLAGS (UID 3) UID 10 MODSEQ (43))`,
		`* OK [HIGHESTMODSEQ 42] Highest`,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(vanished, []imap.UID{1, 2, 5}) {
		t.Fatalf("vanished = %v", vanished)
	}
	if len(changed) != 3 || changed[0].UID != 8 || changed[0].ModSeq != 41 ||
		!slices.Equal(changed[0].Flags, []imap.Flag{imap.FlagSeen, imap.FlagFlagged}) ||
		changed[1].UID != 9 || len(changed[1].Flags) != 0 ||
		changed[2].UID != 10 || !slices.Equal(changed[2].Flags, []imap.Flag{"UID", "3"}) {
		t.Fatalf("changed = %+v", changed)
	}
}

func startWireFake(t *testing.T) (*fakemail.Server, *fakemail.Account) {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	acct, err := fake.AddAccount("dave@example.test", "pw")
	if err != nil {
		t.Fatal(err)
	}
	return fake, acct
}

func deliverN(t *testing.T, acct *fakemail.Account, n int) []imap.UID {
	t.Helper()
	var uids []imap.UID
	for i := 0; i < n; i++ {
		uid, err := acct.Deliver("INBOX", []byte("Subject: hi\r\nMessage-ID: <w"+string(rune('a'+i))+"@x>\r\n\r\nbody\r\n"))
		if err != nil {
			t.Fatal(err)
		}
		uids = append(uids, uid)
	}
	return uids
}

// TestIMAPWireQResyncOverStartTLS runs a QRESYNC fetch through the wire on a
// STARTTLS connection, with go-imap's client working on the same connection
// before and after.
func TestIMAPWireQResyncOverStartTLS(t *testing.T) {
	fake, acct := startWireFake(t)
	uids := deliverN(t, acct, 3)

	raw, err := net.Dial("tcp", fake.StartTLSAddr())
	if err != nil {
		t.Fatal(err)
	}
	_ = raw.SetDeadline(time.Now().Add(30 * time.Second))
	wire, err := startTLSWire(raw, &tls.Config{RootCAs: fake.RootCAs(), ServerName: "imap.example.test"})
	if err != nil {
		t.Fatalf("startTLSWire: %v", err)
	}
	client := imapclient.New(wire, nil)
	defer func() { _ = client.Close() }()
	if err := client.Login("dave@example.test", "pw").Wait(); err != nil {
		t.Fatalf("login: %v", err)
	}
	if !client.Caps().Has(imap.CapQResync) {
		t.Fatalf("caps = %v, want QRESYNC", client.Caps())
	}
	if _, err := wire.Exec("ENABLE QRESYNC"); err != nil {
		t.Fatalf("ENABLE: %v", err)
	}
	sel, err := client.Select("INBOX", &imap.SelectOptions{CondStore: true}).Wait()
	if err != nil {
		t.Fatalf("select: %v", err)
	}
	if sel.HighestModSeq == 0 {
		t.Fatal("no HIGHESTMODSEQ on select")
	}
	since := sel.HighestModSeq

	// Another device reads one message and deletes another.
	if err := acct.SetFlags("INBOX", uids[1:2], imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
		t.Fatal(err)
	}
	if err := acct.SetFlags("INBOX", uids[:1], imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
		t.Fatal(err)
	}
	if err := acct.Expunge("INBOX", uids[0]); err != nil {
		t.Fatal(err)
	}

	lines, err := wire.Exec("UID FETCH 1:* (UID FLAGS) (CHANGEDSINCE " + strconv.FormatUint(since, 10) + " VANISHED)")
	if err != nil {
		t.Fatalf("fetch: %v (lines %q)", err, lines)
	}
	changed, vanished, err := parseQResyncFetch(lines)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(vanished, uids[0]) {
		t.Errorf("vanished = %v, want %d in it (lines %q)", vanished, uids[0], lines)
	}
	var seen bool
	for _, m := range changed {
		if m.UID == uids[1] && slices.Contains(m.Flags, imap.FlagSeen) {
			seen = true
		}
		if m.UID == uids[2] {
			t.Errorf("unchanged UID %d reported as changed", uids[2])
		}
	}
	if !seen {
		t.Errorf("changed = %+v, want UID %d marked seen", changed, uids[1])
	}

	// The go-imap client still works after the raw command.
	if err := client.Noop().Wait(); err != nil {
		t.Fatal(err)
	}
	status, err := client.Status("INBOX", &imap.StatusOptions{NumMessages: true}).Wait()
	if err != nil {
		t.Fatalf("status after Exec: %v", err)
	}
	if status.NumMessages == nil || *status.NumMessages != 2 {
		t.Fatalf("messages = %v, want 2", *status.NumMessages)
	}
}

func TestStartTLSWireRefusesPlaintextInjection(t *testing.T) {
	server, clientEnd := net.Pipe()
	defer func() { _ = server.Close() }()
	go func() {
		_, _ = server.Write([]byte("* OK ready\r\n"))
		buf := make([]byte, 64)
		_, _ = server.Read(buf)
		// The OK and an injected response arrive together.
		_, _ = server.Write([]byte("S0 OK go\r\n* 1 EXISTS\r\n"))
	}()
	_ = clientEnd.SetDeadline(time.Now().Add(10 * time.Second))
	_, err := startTLSWire(clientEnd, &tls.Config{ServerName: "x"})
	if err == nil || !strings.Contains(err.Error(), "data after STARTTLS") {
		t.Fatalf("startTLSWire error = %v, want the plaintext-after-STARTTLS refusal", err)
	}
}

// TestIMAPWireStreamsLargeLiterals checks that a message literal larger than
// anything the wire may hold reaches the client intact, while a reply to the
// wire's own command with such a literal is refused.
func TestIMAPWireStreamsLargeLiterals(t *testing.T) {
	server, clientEnd := net.Pipe()
	defer func() { _ = server.Close() }()
	body := strings.Repeat("x", maxHeldLiteral*3)
	resp := "* 1 FETCH (UID 7 BODY[] {" + strconv.Itoa(len(body)) + "}\r\n" + body + " FLAGS (\\Seen))\r\n* 2 EXISTS\r\n"
	go func() { _, _ = server.Write([]byte(resp)) }()

	wire := newIMAPWire(clientEnd, nil, "")
	got := make([]byte, len(resp))
	if _, err := io.ReadFull(wire, got); err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(got) != resp {
		t.Fatal("streamed response differs from what the server sent")
	}

	go func() {
		buf := make([]byte, 128)
		n, _ := server.Read(buf)
		tag, _, _ := strings.Cut(string(buf[:n]), " ")
		_, _ = server.Write([]byte("* 1 FETCH (UID 7 BODY[] {" + strconv.Itoa(len(body)) + "}\r\n"))
		_, _ = server.Write([]byte(body + ")\r\n" + tag + " OK done\r\n"))
	}()
	// The client's reader goroutine is what moves bytes; stand in for it.
	go func() { _, _ = io.Copy(io.Discard, wire) }()
	if _, err := wire.Exec("UID FETCH 7 (BODY[])"); !errors.Is(err, errWireTooLong) {
		t.Fatalf("Exec error = %v, want errWireTooLong", err)
	}
}

func TestStripDualIMAP4rev2(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "untagged capability with both rev1 and rev2",
			in:   "* CAPABILITY IMAP4rev1 IMAP4rev2 IDLE MOVE UIDPLUS\r\n",
			want: "* CAPABILITY IMAP4rev1 IDLE MOVE UIDPLUS\r\n",
		},
		{
			name: "greeting response code with both",
			in:   "* OK [CAPABILITY IMAP4rev1 IMAP4rev2 LOGIN-REFERRALS] Dovecot ready.\r\n",
			want: "* OK [CAPABILITY IMAP4rev1 LOGIN-REFERRALS] Dovecot ready.\r\n",
		},
		{
			name: "tagged login response code with both",
			in:   "T1 OK [CAPABILITY IMAP4rev1 IMAP4rev2 UIDPLUS SPECIAL-USE] Logged in\r\n",
			want: "T1 OK [CAPABILITY IMAP4rev1 UIDPLUS SPECIAL-USE] Logged in\r\n",
		},
		{
			name: "preauth response code with both",
			in:   "* PREAUTH [CAPABILITY IMAP4rev1 IMAP4rev2 IDLE] ready\r\n",
			want: "* PREAUTH [CAPABILITY IMAP4rev1 IDLE] ready\r\n",
		},
		{
			name: "rev2-only server stays untouched",
			in:   "* CAPABILITY IMAP4rev2 IDLE MOVE\r\n",
			want: "* CAPABILITY IMAP4rev2 IDLE MOVE\r\n",
		},
		{
			name: "rev1-only server stays untouched",
			in:   "* CAPABILITY IMAP4rev1 IDLE MOVE\r\n",
			want: "* CAPABILITY IMAP4rev1 IDLE MOVE\r\n",
		},
		{
			name: "non-capability line mentioning IMAP4rev2 stays untouched",
			in:   "* 1 FETCH (ENVELOPE (\"IMAP4rev2 notes\"))\r\n",
			want: "* 1 FETCH (ENVELOPE (\"IMAP4rev2 notes\"))\r\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := string(stripDualIMAP4rev2([]byte(tc.in))); got != tc.want {
				t.Fatalf("stripDualIMAP4rev2(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestParseModifiedUIDAndStoreFetch(t *testing.T) {
	t.Parallel()
	if !parseModifiedUID("[MODIFIED 7] Conditional STORE failed", 7) {
		t.Fatal("want match for exact UID")
	}
	if !parseModifiedUID("[modified 1:5,7,10:8] Conditional STORE failed", 9) {
		t.Fatal("want match for reversed range")
	}
	if !parseModifiedUID("[MODIFIED 5:*] Conditional STORE failed", 42) {
		t.Fatal("want match for open range")
	}
	if parseModifiedUID("[MODIFIED 1:6,8:10] Conditional STORE failed", 7) {
		t.Fatal("unexpected match for absent UID")
	}
	if parseModifiedUID("STORE completed", 7) || parseModifiedUID("[HIGHESTMODSEQ 7] ok", 7) {
		t.Fatal("unexpected match without MODIFIED code")
	}

	res := parseStoreFetch([]string{
		`* 1 FETCH (UID 99 FLAGS (\Seen) MODSEQ (99))`,
		`* 2 FETCH (UID 7 FLAGS () MODSEQ (12))`,
	}, 7)
	if !res.hasFlags || len(res.flags) != 0 || res.modSeq != 12 {
		t.Fatalf("parseStoreFetch empty flags = %+v, want hasFlags=true flags=[] modSeq=12", res)
	}

	split := parseStoreFetch([]string{
		`* 2 FETCH (UID 7 FLAGS (\seen MODSEQ 999 UID 99))`,
		`* 2 FETCH (UID 7 MODSEQ (15))`,
	}, 7)
	if !split.hasFlags || split.modSeq != 15 || !slices.Contains(split.flags, imap.FlagSeen) {
		t.Fatalf("parseStoreFetch split = %+v, want hasFlags=true modSeq=15 with \\Seen", split)
	}
}

// TestIMAPWireMidLiteralDropNoRace verifies that a server dropping TCP mid-literal:
//   - causes imapWire.Read to return io.ErrUnexpectedEOF rather than a clean io.EOF,
//   - never races between go-imap's Client.read() and collectFetchSafe /
//     readCappedFetchLiteral on go-imap's internal bufio.Reader or imapWire.
func TestIMAPWireMidLiteralDropNoRace(t *testing.T) {
	t.Parallel()

	t.Run("imapWire returns ErrUnexpectedEOF on truncated literal", func(t *testing.T) {
		t.Parallel()
		server, clientEnd := net.Pipe()
		defer func() { _ = clientEnd.Close() }()
		go func() {
			_, _ = server.Write([]byte("* 1 FETCH (UID 20 BODY[1] {600}\r\n" + strings.Repeat("x", 350)))
			_ = server.Close()
		}()
		wire := newIMAPWire(clientEnd, nil, "")
		_, err := io.ReadAll(wire)
		if !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("io.ReadAll(wire) err = %v, want io.ErrUnexpectedEOF", err)
		}
	})

	startDropServer := func(t *testing.T, payload string) string {
		t.Helper()
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("net.Listen: %v", err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				go func(conn net.Conn) {
					defer func() { _ = conn.Close() }()
					_, _ = io.WriteString(conn, "* OK [CAPABILITY IMAP4rev1] Ready\r\n")
					sc := bufio.NewScanner(conn)
					for sc.Scan() {
						parts := strings.SplitN(sc.Text(), " ", 3)
						if len(parts) < 2 {
							continue
						}
						tag := parts[0]
						if strings.EqualFold(parts[1], "UID") {
							_, _ = io.WriteString(conn, payload)
							return
						}
						_, _ = io.WriteString(conn, tag+" OK\r\n")
					}
				}(c)
			}
		}()
		return ln.Addr().String()
	}

	t.Run("collectFetchSafe handles truncated literal without race", func(t *testing.T) {
		t.Parallel()
		addr := startDropServer(t, "* 1 FETCH (UID 20 BODY[1] {600}\r\n"+strings.Repeat("x", 350))
		for i := 0; i < 25; i++ {
			raw, err := net.Dial("tcp", addr)
			if err != nil {
				t.Fatalf("dial %d: %v", i, err)
			}
			_ = raw.SetDeadline(time.Now().Add(5 * time.Second))
			wire := newIMAPWire(raw, nil, "")
			client := imapclient.New(wire, nil)
			if err := client.WaitGreeting(); err != nil {
				_ = client.Close()
				t.Fatalf("greeting %d: %v", i, err)
			}
			_, err = collectFetchSafe(client, client.Fetch(allUIDSet(), &imap.FetchOptions{UID: true, Flags: true}))
			_ = client.Close()
			if !errors.Is(err, io.ErrUnexpectedEOF) {
				t.Fatalf("iter %d: collectFetchSafe err = %v, want io.ErrUnexpectedEOF", i, err)
			}
		}
	})

	t.Run("readCappedFetchLiteral handles truncated under-cap and oversized drain without race", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name    string
			capSize int64
			payload string
		}{
			{
				name:    "under_cap_truncated",
				capSize: 1024,
				payload: "* 1 FETCH (UID 20 BODY[1] {600}\r\n" + strings.Repeat("x", 350),
			},
			{
				name:    "oversized_drain_truncated",
				capSize: 100,
				payload: "* 1 FETCH (UID 20 BODY[1] {600}\r\n" + strings.Repeat("x", 350),
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				addr := startDropServer(t, tc.payload)
				for i := 0; i < 15; i++ {
					raw, err := net.Dial("tcp", addr)
					if err != nil {
						t.Fatalf("dial %d: %v", i, err)
					}
					_ = raw.SetDeadline(time.Now().Add(5 * time.Second))
					wire := newIMAPWire(raw, nil, "")
					client := imapclient.New(wire, nil)
					if err := client.WaitGreeting(); err != nil {
						_ = client.Close()
						t.Fatalf("greeting %d: %v", i, err)
					}
					cmd := client.Fetch(allUIDSet(), &imap.FetchOptions{
						UID:         true,
						BodySection: []*imap.FetchItemBodySection{{Part: []int{1}, Peek: true}},
					})
					msg := cmd.Next()
					if msg == nil {
						_ = client.Close()
						t.Fatalf("iter %d: expected message", i)
					}
					var gotErr error
					for {
						item := msg.Next()
						if item == nil {
							break
						}
						if body, ok := item.(imapclient.FetchItemDataBodySection); ok {
							_, _, gotErr = readCappedFetchLiteral(body.Literal, tc.capSize)
							if gotErr != nil {
								_ = client.Close()
								break
							}
						}
					}
					_ = client.Close()
					if !errors.Is(gotErr, io.ErrUnexpectedEOF) {
						t.Fatalf("iter %d: readCappedFetchLiteral err = %v, want io.ErrUnexpectedEOF", i, gotErr)
					}
				}
			})
		}
	})
}
