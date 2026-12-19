package mail

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

// imapWire sits between go-imap's client and the (already decrypted) server
// connection. go-imap cannot send QRESYNC commands (RFC 7162) or parse their
// VANISHED responses, so Exec sends such a command itself while the client is
// idle and keeps its responses away from the client. Unsolicited VANISHED
// responses, which the client would choke on, are dropped.
type imapWire struct {
	net.Conn
	br *bufio.Reader

	out []byte // bytes waiting for the go-imap client

	// A response the client gets is streamed, not held whole: a message
	// literal can be large. literal counts the bytes of a literal still to
	// pass on, and midRecord marks that the next line continues the same
	// response after its literal. Both are used only by Read.
	literal   int64
	midRecord bool

	mu      sync.Mutex
	capture *wireCapture
	readErr error

	wmu  sync.Mutex
	tags atomic.Uint64
}

type wireCapture struct {
	tag    string
	lines  []string
	status string
	err    error
	done   chan struct{}
}

// newIMAPWire wraps conn. greeting, when set, is handed to the client before
// anything from conn; manual STARTTLS uses it to replace the greeting the
// client never saw.
func newIMAPWire(conn net.Conn, br *bufio.Reader, greeting string) *imapWire {
	if br == nil {
		br = bufio.NewReader(conn)
	}
	return &imapWire{Conn: conn, br: br, out: []byte(greeting)}
}

var wireLiteral = regexp.MustCompile(`~?\{(\d+)\+?\}\r\n$`)

const (
	// maxWireLine bounds one response line, literals aside.
	maxWireLine = 8 << 20
	// maxHeldLiteral bounds a literal the wire holds in memory: in a reply
	// to its own command, or before TLS. Neither carries message content.
	maxHeldLiteral = 1 << 20
	// maxHeldRecord bounds one whole held response.
	maxHeldRecord = 8 << 20
)

var errWireTooLong = errors.New("imap: server response too long")

// readIMAPLine reads one line, refusing one longer than limit.
func readIMAPLine(r *bufio.Reader, limit int) ([]byte, error) {
	var line []byte
	for {
		frag, err := r.ReadSlice('\n')
		if len(line)+len(frag) > limit {
			return nil, errWireTooLong
		}
		line = append(line, frag...)
		if err == nil {
			return line, nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, err
		}
	}
}

// literalLen reports the size of the literal a line announces, if any.
func literalLen(line []byte) (int64, bool, error) {
	m := wireLiteral.FindSubmatch(line)
	if m == nil {
		return 0, false, nil
	}
	n, err := strconv.ParseInt(string(m[1]), 10, 64)
	if err != nil || n < 0 {
		return 0, false, fmt.Errorf("imap: bad literal size %q", m[1])
	}
	return n, true, nil
}

// finishIMAPRecord reads the rest of a response that started with line,
// holding all of it, with every literal and the whole record bounded.
func finishIMAPRecord(r *bufio.Reader, line []byte, maxLiteral, maxRecord int) ([]byte, error) {
	raw := line
	for {
		n, ok, err := literalLen(line)
		if err != nil {
			return nil, err
		}
		if !ok {
			return raw, nil
		}
		if n > int64(maxLiteral) || int64(len(raw))+n > int64(maxRecord) {
			return nil, errWireTooLong
		}
		start := len(raw)
		raw = append(raw, make([]byte, n)...)
		if _, err := io.ReadFull(r, raw[start:]); err != nil {
			return nil, err
		}
		if line, err = readIMAPLine(r, maxRecord-len(raw)); err != nil {
			return nil, err
		}
		raw = append(raw, line...)
	}
}

// readIMAPRecord reads one whole response, holding it in memory, so it is
// only for small responses.
func readIMAPRecord(r *bufio.Reader) ([]byte, error) {
	line, err := readIMAPLine(r, maxHeldRecord)
	if err != nil {
		return nil, err
	}
	return finishIMAPRecord(r, line, maxHeldLiteral, maxHeldRecord)
}

// Read is called by the go-imap client's reader goroutine and, while a FETCH
// literal is open, by the caller reading that literal.
func (w *imapWire) Read(p []byte) (int, error) {
	for len(w.out) == 0 {
		if w.literal > 0 {
			// Literal bytes go straight from the server to the client.
			n, err := w.br.Read(p[:min(int64(len(p)), w.literal)])
			w.literal -= int64(n)
			if w.literal == 0 {
				w.midRecord = true
			}
			if err != nil {
				// A clean EOF while literal bytes remain is a truncated
				// transfer, not end-of-literal. Returning io.ErrUnexpectedEOF
				// prevents io.ReadAll from silently accepting truncated bytes
				// and keeps go-imap's decoder from clearing its literal flag.
				if errors.Is(err, io.EOF) && w.literal > 0 {
					err = io.ErrUnexpectedEOF
				}
				w.fail(err)
			}
			return n, err
		}
		line, err := readIMAPLine(w.br, maxWireLine)
		if err != nil {
			w.fail(err)
			return 0, err
		}
		switch {
		case w.midRecord:
			w.midRecord = false
			err = w.pass(line)
		case w.capturing():
			// A reply to Exec's own command: small, and held whole.
			var rec []byte
			if rec, err = finishIMAPRecord(w.br, line, maxHeldLiteral, maxHeldRecord); err == nil {
				w.route(rec)
			}
		case isUntagged(line, "VANISHED"):
			// Unsolicited, and the client would choke on it. It carries
			// UID sets only, so no literal follows.
		default:
			err = w.pass(stripDualIMAP4rev2(line))
		}
		if err != nil {
			w.fail(err)
			return 0, err
		}
	}
	n := copy(p, w.out)
	w.out = w.out[n:]
	return n, nil
}

// pass hands one line to the client and notes the literal it announces.
func (w *imapWire) pass(line []byte) error {
	w.out = append(w.out, line...)
	n, ok, err := literalLen(line)
	if err != nil {
		return err
	}
	if ok {
		w.literal = n
		w.midRecord = n == 0
	}
	return nil
}

func (w *imapWire) capturing() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.capture != nil
}

func (w *imapWire) route(rec []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if c := w.capture; c != nil {
		switch {
		case bytes.HasPrefix(rec, []byte(c.tag+" ")):
			c.status = strings.TrimRight(string(rec[len(c.tag)+1:]), "\r\n")
			w.capture = nil
			close(c.done)
			return
		case bytes.HasPrefix(rec, []byte("* ")):
			c.lines = append(c.lines, strings.TrimRight(string(rec), "\r\n"))
			return
		}
	}
	if isUntagged(rec, "VANISHED") {
		return
	}
	w.out = append(w.out, rec...)
}

func (w *imapWire) fail(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.readErr = err
	if c := w.capture; c != nil {
		c.err = err
		w.capture = nil
		close(c.done)
	}
}

func isUntagged(rec []byte, name string) bool {
	if !bytes.HasPrefix(rec, []byte("* ")) {
		return false
	}
	word, _, _ := bytes.Cut(rec[2:], []byte(" "))
	return strings.EqualFold(strings.TrimRight(string(word), "\r\n"), name)
}

// Exec sends one command and returns its untagged responses. The go-imap
// client must have no command in flight. The caller's connection deadline
// bounds the wait.
func (w *imapWire) Exec(command string) ([]string, error) {
	lines, _, err := w.ExecStatus(command)
	return lines, err
}

// ExecStatus sends one command and returns its untagged responses and the
// tagged OK response text (after "OK "), so callers can inspect response codes
// such as [MODIFIED ...] that go-imap/v2 discards. The go-imap client must
// have no command in flight.
func (w *imapWire) ExecStatus(command string) ([]string, string, error) {
	c := &wireCapture{tag: fmt.Sprintf("OW%d", w.tags.Add(1)), done: make(chan struct{})}
	w.mu.Lock()
	if w.readErr != nil {
		err := w.readErr
		w.mu.Unlock()
		return nil, "", err
	}
	if w.capture != nil {
		w.mu.Unlock()
		return nil, "", errors.New("imap: a raw command is already running")
	}
	w.capture = c
	w.mu.Unlock()

	if _, err := w.Write([]byte(c.tag + " " + command + "\r\n")); err != nil {
		w.mu.Lock()
		if w.capture == c {
			w.capture = nil
		}
		w.mu.Unlock()
		return nil, "", err
	}
	<-c.done
	if c.err != nil {
		return nil, "", c.err
	}
	kind, text, _ := strings.Cut(c.status, " ")
	switch strings.ToUpper(kind) {
	case "OK":
		return c.lines, text, nil
	case "NO":
		return c.lines, text, &imap.Error{Type: imap.StatusResponseTypeNo, Text: text}
	default:
		return c.lines, text, &imap.Error{Type: imap.StatusResponseTypeBad, Text: text}
	}
}

// Write serializes writes from Exec and the go-imap client.
func (w *imapWire) Write(p []byte) (int, error) {
	w.wmu.Lock()
	defer w.wmu.Unlock()
	return w.Conn.Write(p)
}

// serverMessage is one message's state from a raw UID FETCH.
type serverMessage struct {
	UID    imap.UID
	Flags  []imap.Flag
	ModSeq uint64
}

var (
	fetchUIDRe    = regexp.MustCompile(`(?i)\bUID (\d+)`)
	fetchFlagsRe  = regexp.MustCompile(`(?i)\bFLAGS \(([^)]*)\)`)
	fetchModSeqRe = regexp.MustCompile(`(?i)\bMODSEQ \((\d+)\)`)
	vanishedRe    = regexp.MustCompile(`(?i)^\* VANISHED \(EARLIER\) ([0-9:,*]+)`)
)

// parseQResyncFetch reads the FETCH and VANISHED (EARLIER) responses to a
// UID FETCH ... (CHANGEDSINCE n VANISHED).
func parseQResyncFetch(lines []string) (changed []serverMessage, vanished []imap.UID, err error) {
	for _, l := range lines {
		if m := vanishedRe.FindStringSubmatch(l); m != nil {
			uids, err := parseUIDList(m[1])
			if err != nil {
				return nil, nil, err
			}
			vanished = append(vanished, uids...)
			continue
		}
		if !strings.Contains(strings.ToUpper(l), " FETCH (") {
			continue
		}
		// Flags may hold any keyword, "UID" and numbers included, so the
		// UID item is looked for with the flag list taken out.
		m := fetchUIDRe.FindStringSubmatch(fetchFlagsRe.ReplaceAllString(l, ""))
		if m == nil {
			continue
		}
		uid, err := strconv.ParseUint(m[1], 10, 32)
		if err != nil {
			return nil, nil, err
		}
		msg := serverMessage{UID: imap.UID(uid)}
		if f := fetchFlagsRe.FindStringSubmatch(l); f != nil {
			for _, flag := range strings.Fields(f[1]) {
				msg.Flags = append(msg.Flags, canonicalFlag(imap.Flag(flag)))
			}
		}
		if ms := fetchModSeqRe.FindStringSubmatch(l); ms != nil {
			msg.ModSeq, _ = strconv.ParseUint(ms[1], 10, 64)
		}
		changed = append(changed, msg)
	}
	return changed, vanished, nil
}

// parseUIDList expands a UID set such as "1:3,7". Open ranges are refused:
// VANISHED (EARLIER) never sends them.
func parseUIDList(set string) ([]imap.UID, error) {
	var out []imap.UID
	for _, part := range strings.Split(set, ",") {
		lo, hi, isRange := strings.Cut(part, ":")
		a, err := strconv.ParseUint(lo, 10, 32)
		if err != nil {
			return nil, fmt.Errorf("imap: bad UID set %q", set)
		}
		b := a
		if isRange {
			if b, err = strconv.ParseUint(hi, 10, 32); err != nil {
				return nil, fmt.Errorf("imap: bad UID set %q", set)
			}
		}
		if a > b {
			a, b = b, a
		}
		if b-a > 1_000_000 {
			return nil, fmt.Errorf("imap: UID range %q is too large", part)
		}
		for u := a; u <= b; u++ {
			out = append(out, imap.UID(u))
		}
	}
	return out, nil
}

// parseModifiedUID reports whether a tagged OK response's text begins with a
// [MODIFIED <uid-set>] response code (RFC 7162 §3.1.3) containing uid.
func parseModifiedUID(statusText string, uid imap.UID) bool {
	if !strings.HasPrefix(statusText, "[") || uid == 0 {
		return false
	}
	end := strings.IndexByte(statusText, ']')
	if end <= 1 {
		return false
	}
	code, rest, ok := strings.Cut(statusText[1:end], " ")
	if !ok || !strings.EqualFold(code, "MODIFIED") {
		return false
	}
	return uidSetContains(strings.TrimSpace(rest), uid)
}

func uidSetContains(set string, target imap.UID) bool {
	if set == "" || target == 0 {
		return false
	}
	for _, part := range strings.Split(set, ",") {
		loStr, hiStr, isRange := strings.Cut(part, ":")
		lo, ok := parseUIDBound(loStr)
		if !ok {
			continue
		}
		hi := lo
		if isRange {
			if hi, ok = parseUIDBound(hiStr); !ok {
				continue
			}
		}
		if lo > hi {
			lo, hi = hi, lo
		}
		if target >= lo && target <= hi {
			return true
		}
	}
	return false
}

func parseUIDBound(s string) (imap.UID, bool) {
	if s == "*" {
		return imap.UID(math.MaxUint32), true
	}
	n, err := strconv.ParseUint(s, 10, 32)
	if err != nil || n == 0 {
		return 0, false
	}
	return imap.UID(n), true
}

// parseStoreFetch extracts FLAGS and MODSEQ for uid from untagged FETCH
// responses returned during a UID STORE command.
func parseStoreFetch(lines []string, uid imap.UID) storeResult {
	var res storeResult
	for _, l := range lines {
		if !strings.Contains(strings.ToUpper(l), " FETCH (") {
			continue
		}
		stripped := fetchFlagsRe.ReplaceAllString(l, "")
		m := fetchUIDRe.FindStringSubmatch(stripped)
		if m == nil {
			continue
		}
		gotUID, err := strconv.ParseUint(m[1], 10, 32)
		if err != nil || imap.UID(gotUID) != uid {
			continue
		}
		if f := fetchFlagsRe.FindStringSubmatch(l); f != nil {
			res.hasFlags = true
			res.flags = nil
			for _, flag := range strings.Fields(f[1]) {
				res.flags = append(res.flags, canonicalFlag(imap.Flag(flag)))
			}
		}
		if ms := fetchModSeqRe.FindStringSubmatch(stripped); ms != nil {
			if modSeq, err := strconv.ParseUint(ms[1], 10, 64); err == nil {
				res.modSeq = modSeq
			}
		}
	}
	return res
}

// startTLSWire upgrades a plain connection with STARTTLS (RFC 3501 §6.2.1)
// and returns the encrypted wire. go-imap's own STARTTLS gives the caller no
// way to sit between the client and the decrypted stream, so it is done here.
// The greeting is read before STARTTLS is sent; the client is handed a fresh
// greeting once TLS is up, so it trusts nothing said in the clear.
func startTLSWire(conn net.Conn, cfg *tls.Config) (*imapWire, error) {
	br := bufio.NewReader(conn)
	greeting, err := readIMAPRecord(br)
	if err != nil {
		return nil, err
	}
	kind, _, _ := strings.Cut(strings.TrimPrefix(string(greeting), "* "), " ")
	if !bytes.HasPrefix(greeting, []byte("* ")) || !strings.EqualFold(kind, "OK") {
		return nil, fmt.Errorf("imap: unexpected greeting before STARTTLS: %q", strings.TrimSpace(string(greeting)))
	}
	if _, err := conn.Write([]byte("S0 STARTTLS\r\n")); err != nil {
		return nil, err
	}
	for {
		rec, err := readIMAPRecord(br)
		if err != nil {
			return nil, err
		}
		if !bytes.HasPrefix(rec, []byte("S0 ")) {
			continue // Untagged data sent in the clear is ignored.
		}
		status, _, _ := strings.Cut(string(rec[3:]), " ")
		if !strings.EqualFold(status, "OK") {
			return nil, fmt.Errorf("imap: STARTTLS refused: %s", strings.TrimSpace(string(rec)))
		}
		break
	}
	if br.Buffered() > 0 {
		// Bytes after the STARTTLS reply would be read as if they were
		// encrypted: a server (or attacker) injecting plaintext commands.
		return nil, errors.New("imap: server sent data after STARTTLS")
	}
	tlsConn := tls.Client(conn, cfg)
	if err := tlsConn.Handshake(); err != nil {
		return nil, err
	}
	return newIMAPWire(tlsConn, nil, "* OK STARTTLS done\r\n"), nil
}

var systemFlags = []imap.Flag{
	imap.FlagSeen, imap.FlagAnswered, imap.FlagFlagged, imap.FlagDeleted,
	imap.FlagDraft, imap.FlagForwarded, imap.FlagMDNSent, imap.FlagJunk,
	imap.FlagNotJunk, imap.FlagPhishing, imap.FlagImportant,
}

// canonicalFlag spells system flags the way go-imap does, since servers vary
// in case and Outpost compares flags as strings.
func canonicalFlag(f imap.Flag) imap.Flag {
	for _, sf := range systemFlags {
		if strings.EqualFold(string(f), string(sf)) {
			return sf
		}
	}
	return f
}

// stripDualIMAP4rev2 hides the IMAP4rev2 token from CAPABILITY lists that also
// advertise IMAP4rev1. go-imap/v2 v2.0.0-beta.9 switches mailbox encoding to
// raw UTF-8 (via utf7.Escape) and omits CHARSET UTF-8 on SEARCH whenever
// IMAP4rev2 is advertised, while always decoding incoming mailbox names as
// modified UTF-7. Dual IMAP4rev1/IMAP4rev2 servers (such as Dovecot 2.4+) stay
// in mUTF-7 mode until ENABLE UTF8=ACCEPT, and enabling UTF8=ACCEPT breaks
// folder names containing '&' because go-imap/v2's mUTF-7 decoder rejects bare
// '&'. Keeping go-imap/v2 in IMAP4rev1 mode lets mUTF-7 encode and decode both
// non-ASCII and '&' folder names cleanly and sends CHARSET UTF-8 on SEARCH.
func stripDualIMAP4rev2(line []byte) []byte {
	if !bytes.Contains(bytes.ToUpper(line), []byte("IMAP4REV2")) {
		return line
	}
	eol := ""
	body := string(line)
	if strings.HasSuffix(body, "\r\n") {
		eol = "\r\n"
		body = body[:len(body)-2]
	} else if strings.HasSuffix(body, "\n") {
		eol = "\n"
		body = body[:len(body)-1]
	}

	// Untagged "* CAPABILITY ..."
	if len(body) > len("* CAPABILITY ") && strings.EqualFold(body[:len("* CAPABILITY ")], "* CAPABILITY ") {
		if filtered, ok := dropDualIMAP4rev2(body[len("* CAPABILITY "):]); ok {
			return []byte(body[:len("* CAPABILITY ")] + filtered + eol)
		}
		return line
	}

	// Tagged or untagged status response with "[CAPABILITY ...]".
	tag, afterTag, ok := strings.Cut(body, " ")
	if !ok || tag == "" {
		return line
	}
	status, afterStatus, ok := strings.Cut(afterTag, " ")
	if !ok || (!strings.EqualFold(status, "OK") && !strings.EqualFold(status, "PREAUTH")) {
		return line
	}
	const codePrefix = "[CAPABILITY "
	if len(afterStatus) <= len(codePrefix) || !strings.EqualFold(afterStatus[:len(codePrefix)], codePrefix) {
		return line
	}
	closeIdx := strings.IndexByte(afterStatus, ']')
	if closeIdx <= len(codePrefix) {
		return line
	}
	filtered, changed := dropDualIMAP4rev2(afterStatus[len(codePrefix):closeIdx])
	if !changed {
		return line
	}
	return []byte(tag + " " + status + " " + afterStatus[:len(codePrefix)] + filtered + afterStatus[closeIdx:] + eol)
}

func dropDualIMAP4rev2(caps string) (string, bool) {
	tokens := strings.Fields(caps)
	var hasRev1, hasRev2 bool
	for _, tok := range tokens {
		switch {
		case strings.EqualFold(tok, "IMAP4rev1"):
			hasRev1 = true
		case strings.EqualFold(tok, "IMAP4rev2"):
			hasRev2 = true
		}
	}
	if !hasRev1 || !hasRev2 {
		return "", false
	}
	out := make([]string, 0, len(tokens)-1)
	for _, tok := range tokens {
		if strings.EqualFold(tok, "IMAP4rev2") {
			continue
		}
		out = append(out, tok)
	}
	return strings.Join(out, " "), true
}

// collectFetchSafe drains a FetchCommand into FetchMessageBuffers without
// triggering go-imap/v2's mid-literal discard race.
//
// In go-imap/v2 v2.0.0-beta.9, fetchLiteralReader.Read closes its done channel
// on any non-nil error (including a mid-literal EOF), waking Client.read()
// while the underlying io.LimitedReader still has unread bytes (N > 0).
// Calling msg.Next(), FetchMessageData.Collect()'s deferred discard(), or
// cmd.Close() afterwards calls FetchItemDataBodySection.discard() -> lit.Read()
// concurrently with Client.read() on go-imap's internal bufio.Reader and on
// imapWire. When a literal errors or ends short of lit.Size(), we close client
// instead of draining the command and return the error directly.
func collectFetchSafe(client *imapclient.Client, cmd *imapclient.FetchCommand) ([]*imapclient.FetchMessageBuffer, error) {
	var msgs []*imapclient.FetchMessageBuffer
	for {
		msg := cmd.Next()
		if msg == nil {
			break
		}
		buf := &imapclient.FetchMessageBuffer{SeqNum: msg.SeqNum}
		for {
			item := msg.Next()
			if item == nil {
				break
			}
			switch data := item.(type) {
			case imapclient.FetchItemDataBodySection:
				b, err := readAllFetchLiteral(data.Literal)
				if err != nil {
					if client != nil {
						_ = client.Close()
					}
					return msgs, err
				}
				buf.BodySection = append(buf.BodySection, imapclient.FetchBodySectionBuffer{
					Section: data.Section,
					Bytes:   b,
				})
			case imapclient.FetchItemDataBinarySection:
				b, err := readAllFetchLiteral(data.Literal)
				if err != nil {
					if client != nil {
						_ = client.Close()
					}
					return msgs, err
				}
				buf.BinarySection = append(buf.BinarySection, imapclient.FetchBinarySectionBuffer{
					Section: data.Section,
					Bytes:   b,
				})
			case imapclient.FetchItemDataFlags:
				buf.Flags = data.Flags
			case imapclient.FetchItemDataEnvelope:
				buf.Envelope = data.Envelope
			case imapclient.FetchItemDataInternalDate:
				buf.InternalDate = data.Time
			case imapclient.FetchItemDataRFC822Size:
				buf.RFC822Size = data.Size
			case imapclient.FetchItemDataUID:
				buf.UID = data.UID
			case imapclient.FetchItemDataBodyStructure:
				buf.BodyStructure = data.BodyStructure
			case imapclient.FetchItemDataBinarySectionSize:
				buf.BinarySectionSize = append(buf.BinarySectionSize, data)
			case imapclient.FetchItemDataModSeq:
				buf.ModSeq = data.ModSeq
			}
		}
		msgs = append(msgs, buf)
	}
	return msgs, cmd.Close()
}

func readAllFetchLiteral(lit imap.LiteralReader) ([]byte, error) {
	if lit == nil {
		return nil, nil
	}
	litSize := lit.Size()
	b, err := io.ReadAll(lit)
	if err != nil {
		return b, err
	}
	if litSize > 0 && int64(len(b)) < litSize {
		return b, io.ErrUnexpectedEOF
	}
	return b, nil
}

// readCappedFetchLiteral reads up to capBytes+1 bytes from lit and, when the
// literal exceeds capBytes, drains the remainder so the IMAP stream stays
// framed. When err != nil, go-imap/v2's fetchLiteralReader may have woken
// Client.read() while unread literal bytes remain; callers MUST close the
// client/connection instead of calling msg.Next() or cmd.Close().
func readCappedFetchLiteral(lit imap.LiteralReader, capBytes int64) (data []byte, oversized bool, err error) {
	if lit == nil {
		return nil, false, nil
	}
	litSize := lit.Size()
	b, err := io.ReadAll(io.LimitReader(lit, capBytes+1))
	if err != nil {
		return b, false, err
	}
	n := int64(len(b))
	if n > capBytes {
		drained, derr := io.Copy(io.Discard, lit)
		if derr != nil {
			return nil, true, derr
		}
		if litSize > 0 && n+drained < litSize {
			return nil, true, io.ErrUnexpectedEOF
		}
		return nil, true, nil
	}
	if litSize > 0 && n < litSize {
		return b, false, io.ErrUnexpectedEOF
	}
	return b, false, nil
}
