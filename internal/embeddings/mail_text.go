package embeddings

import (
	"strings"
	"unicode/utf8"
)

// MaxMailEmbeddingBodyBytes matches mail_fts's 256 KiB plain-text body cap so
// unusually large plain-text dumps do not explode embedding chunk counts.
const MaxMailEmbeddingBodyBytes = 256 * 1024

// FormatMailEmbeddingText formats canonical Mail embedding text from subject,
// text_body, and snippet (falling back to snippet when text_body is blank),
// sanitizing invalid UTF-8 and capping the body at 256 KiB on a valid UTF-8
// rune boundary. Shared by internal/mail.FetchText and
// internal/embeddings.Store's transactional eligibility/content-hash check.
func FormatMailEmbeddingText(subject, textBody, snippet string) (string, bool) {
	cleanSubject := strings.TrimSpace(SanitizeUTF8(subject))
	body := strings.TrimSpace(SanitizeUTF8(textBody))
	if body == "" {
		body = strings.TrimSpace(SanitizeUTF8(snippet))
	}
	if len(body) > MaxMailEmbeddingBodyBytes {
		body = strings.TrimSpace(truncateUTF8Bytes(body, MaxMailEmbeddingBodyBytes))
	}
	switch {
	case cleanSubject != "" && body != "":
		return cleanSubject + "\n\n" + body, true
	case cleanSubject != "":
		return cleanSubject, true
	case body != "":
		return body, true
	default:
		return "", false
	}
}

// MailContentHash computes the exact normalized ContentHash that the embedding
// worker writes for a Mail message's canonical embedding text under the default
// (EmbeddingGemma/generic) profile.
func MailContentHash(subject, textBody, snippet string) (string, bool) {
	return MailContentHashForProfile(GenericModelProfile(), subject, textBody, snippet)
}

// MailContentHashForModel computes the profile-tagged ContentHash for a Mail
// message under the resolved profile for model.
func MailContentHashForModel(model, subject, textBody, snippet string) (string, bool) {
	return MailContentHashForProfile(ResolveModelProfile(model), subject, textBody, snippet)
}

// MailContentHashForProfile computes the profile-tagged ContentHash that the
// embedding worker writes for a Mail message's canonical embedding text.
func MailContentHashForProfile(profile ModelProfile, subject, textBody, snippet string) (string, bool) {
	text, ok := FormatMailEmbeddingText(subject, textBody, snippet)
	if !ok {
		return "", false
	}
	normalized := normalizeDocumentText(text)
	if normalized == "" {
		return "", false
	}
	return ContentHashForProfile(profile, normalized), true
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
