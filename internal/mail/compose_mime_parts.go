package mail

import (
	"bytes"
	"fmt"
	"io"
	"mime"
	"path"
	"strings"
	"unicode/utf8"

	"github.com/emersion/go-message"
	gomail "github.com/emersion/go-message/mail"
)

// OutgoingPart is a file sent with a message: an attachment, or an image
// shown inside the HTML body.
type OutgoingPart struct {
	// Source is the src an inline image has in the editor's HTML. It is
	// swapped for a cid: reference, so the address never leaves the Instance.
	Source      string
	Filename    string
	ContentType string
	Data        []byte
	Animated    bool
}

const maxAttachmentFilenameBytes = 255

// cleanAttachmentFilename keeps a filename safe to write in a header and to
// save on the recipient's computer: no control characters (CR and LF
// included), no folders, and at most 255 bytes.
func cleanAttachmentFilename(name string) string {
	name = cleanHeaderText(strings.ToValidUTF8(name, ""))
	name = path.Base(strings.ReplaceAll(name, `\`, "/"))
	if name == "." || name == "/" || name == ".." {
		name = ""
	}
	if len(name) > maxAttachmentFilenameBytes {
		ext := path.Ext(name)
		if len(ext) > 16 {
			ext = ""
		}
		name = truncateUTF8(name[:len(name)-len(ext)], maxAttachmentFilenameBytes-len(ext)) + ext
	}
	if name == "" {
		name = "attachment"
	}
	return name
}

// cleanAttachmentType returns the media type alone (type/subtype, no
// parameters), or application/octet-stream when it is not a valid one.
func cleanAttachmentType(contentType string) string {
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil || strings.ContainsFunc(contentType, func(r rune) bool { return r < ' ' || r == 0x7f }) {
		return "application/octet-stream"
	}
	slash := strings.IndexByte(mediaType, '/')
	if slash <= 0 || slash == len(mediaType)-1 || strings.HasPrefix(mediaType, "multipart/") || strings.HasPrefix(mediaType, "message/") {
		return "application/octet-stream"
	}
	return mediaType
}

// mimeNode is one entity of the message being built: a leaf with a body, or
// a multipart with children.
type mimeNode struct {
	header   message.Header
	body     []byte
	children []mimeNode
}

func multipartNode(subtype string, children ...mimeNode) mimeNode {
	if len(children) == 1 {
		return children[0]
	}
	var h message.Header
	h.SetContentType("multipart/"+subtype, nil)
	return mimeNode{header: h, children: children}
}

func textNode(contentType, text string, params map[string]string) mimeNode {
	var h message.Header
	if params == nil {
		params = map[string]string{}
	}
	params["charset"] = "utf-8"
	h.SetContentType(contentType, params)
	h.Set("Content-Transfer-Encoding", "quoted-printable")
	return mimeNode{header: h, body: []byte(strings.ReplaceAll(text, "\n", "\r\n"))}
}

func fileNode(p OutgoingPart, disposition, contentID string) mimeNode {
	var h message.Header
	filename := cleanAttachmentFilename(p.Filename)
	h.SetContentType(cleanAttachmentType(p.ContentType), map[string]string{"name": filename})
	h.SetContentDisposition(disposition, map[string]string{"filename": filename})
	h.Set("Content-Transfer-Encoding", "base64")
	if contentID != "" {
		h.Set("Content-Id", "<"+contentID+">")
	}
	return mimeNode{header: h, body: p.Data}
}

// composeMIMEBody builds the body of an outgoing message and its plain text:
//
//	plain text:  text/plain
//	HTML:        multipart/alternative(text/plain, text/html)
//	images:      the text/html becomes multipart/related(text/html, image...)
//	calendar:    text/calendar joins the alternative AND a companion invite.ics
//	             (application/ics) joins multipart/mixed
//	files:       all of it inside multipart/mixed(body, [invite.ics,] file...)
//
// Inline images the HTML does not show are left out; in plain text there are
// none.
func composeMIMEBody(m OutgoingMessage, from string) (mimeNode, string, error) {
	var body mimeNode
	var text string
	if m.PlainText {
		text = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(m.Text, "\r\n", "\n"), "\r", "\n"))
		if !utf8.ValidString(text) {
			return mimeNode{}, "", fmt.Errorf("%w: the text is not valid UTF-8", ErrInvalidCompose)
		}
		body = textNode("text/plain", text+"\n", nil)
		if len(m.Calendar) > 0 {
			calendar, err := calendarNode(m.Calendar, m.CalendarMethod)
			if err != nil {
				return mimeNode{}, "", err
			}
			body = multipartNode("alternative", body, calendar)
		}
	} else {
		cids := map[string]string{}
		var images []mimeNode
		htmlDoc, derived := composeBodyWithImages(m.HTML, func(src string) (string, bool) {
			if cid, ok := cids[src]; ok {
				return cid, true
			}
			for _, p := range m.Inline {
				if p.Source == "" || p.Source != src {
					continue
				}
				cid := newMessageID(from)
				cids[src] = cid
				images = append(images, fileNode(p, "inline", cid))
				return cid, true
			}
			return "", false
		})
		text = derived
		htmlPart := textNode("text/html", htmlDoc+"\n", nil)
		if len(images) > 0 {
			var h message.Header
			h.SetContentType("multipart/related", map[string]string{"type": "text/html"})
			htmlPart = mimeNode{header: h, children: append([]mimeNode{htmlPart}, images...)}
		}
		alternatives := []mimeNode{textNode("text/plain", text+"\n", nil), htmlPart}
		if len(m.Calendar) > 0 {
			calendar, err := calendarNode(m.Calendar, m.CalendarMethod)
			if err != nil {
				return mimeNode{}, "", err
			}
			alternatives = append(alternatives, calendar)
		}
		body = multipartNode("alternative", alternatives...)
	}
	if len(m.Attachments) == 0 && len(m.Calendar) == 0 {
		return body, text, nil
	}
	parts := []mimeNode{body}
	if len(m.Calendar) > 0 {
		parts = append(parts, fileNode(OutgoingPart{
			Filename:    "invite.ics",
			ContentType: "application/ics",
			Data:        m.Calendar,
		}, "attachment", ""))
	}
	for _, p := range m.Attachments {
		parts = append(parts, fileNode(p, "attachment", ""))
	}
	return multipartNode("mixed", parts...), text, nil
}

func calendarNode(calendar []byte, method string) (mimeNode, error) {
	method = strings.ToUpper(strings.TrimSpace(method))
	if method == "" || strings.ContainsFunc(method, func(r rune) bool { return r < 'A' || r > 'Z' }) {
		return mimeNode{}, fmt.Errorf("%w: invalid calendar method", ErrInvalidCompose)
	}
	var h message.Header
	h.SetContentType("text/calendar", map[string]string{"charset": "utf-8", "method": method})
	h.Set("Content-Transfer-Encoding", "quoted-printable")
	// The iCalendar bytes already use CRLF line ends.
	return mimeNode{header: h, body: calendar}, nil
}

// writeComposedMessage writes the top-level header h with body as the
// message's entity.
func writeComposedMessage(h gomail.Header, body mimeNode) ([]byte, error) {
	for _, key := range []string{"Content-Type", "Content-Transfer-Encoding", "Content-Disposition", "Content-Id"} {
		if v := body.header.Get(key); v != "" {
			h.Set(key, v)
		}
	}
	var buf bytes.Buffer
	w, err := message.CreateWriter(&buf, h.Header)
	if err != nil {
		return nil, err
	}
	if err := writeMIMENode(w, body); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeMIMENode(w *message.Writer, n mimeNode) error {
	if n.children == nil {
		if _, err := io.Copy(w, bytes.NewReader(n.body)); err != nil {
			return err
		}
		return w.Close()
	}
	for _, child := range n.children {
		cw, err := w.CreatePart(child.header)
		if err != nil {
			return err
		}
		if err := writeMIMENode(cw, child); err != nil {
			return err
		}
	}
	return w.Close()
}
