package drive

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

const (
	// ModifiedSourceDrive identifies a write made through the Outpost Drive OAuth client.
	ModifiedSourceDrive = "drive"
	// ModifiedSourceMobile identifies a write made through the Outpost mobile OAuth client.
	ModifiedSourceMobile = "mobile"
	// ModifiedSourceDesktop identifies a write made through the Outpost desktop OAuth client.
	ModifiedSourceDesktop = "desktop"
	// ModifiedSourceWeb identifies a write made through a browser session.
	ModifiedSourceWeb = "web"
	// ModifiedSourceMCP identifies a write made through an MCP client connection or token.
	ModifiedSourceMCP = "mcp"
	// ModifiedSourceServer identifies an internal server-initiated write (such as Note link rewrites or provisioning).
	ModifiedSourceServer = "server"
	// ModifiedSourceExternal identifies an out-of-band edit observed by a Local Disk or S3 watcher/scanner.
	ModifiedSourceExternal = "external"
)

// WriteAttribution records the source category and sanitized device/client name
// for a Drive item mutation.
type WriteAttribution struct {
	Source     string `json:"source,omitempty"`
	DeviceName string `json:"device_name,omitempty"`
}

type writeAttributionCtxKey struct{}

// WithWriteAttribution attaches an explicit WriteAttribution to ctx (used by
// background S3 jobs carrying snapshotted caller attribution and internal
// server writes).
func WithWriteAttribution(ctx context.Context, attr WriteAttribution) context.Context {
	return context.WithValue(ctx, writeAttributionCtxKey{}, normalizeWriteAttribution(attr))
}

// WithServerAttribution marks ctx as an internal server write (source="server",
// empty device name), overriding any caller Principal on ctx.
func WithServerAttribution(ctx context.Context) context.Context {
	return WithWriteAttribution(ctx, ServerWriteAttribution())
}

// ServerWriteAttribution returns the canonical internal server attribution.
func ServerWriteAttribution() WriteAttribution {
	return WriteAttribution{Source: ModifiedSourceServer}
}

// ExternalWriteAttribution returns the canonical external watcher/scanner
// attribution (source="external", NULL device name).
func ExternalWriteAttribution() WriteAttribution {
	return WriteAttribution{Source: ModifiedSourceExternal}
}

// WriteAttributionFromContext resolves the shared write attribution from ctx:
// explicit context override first, then authenticated Principal (OAuth client,
// web session User-Agent/browser label, or MCP client name), defaulting to
// internal server attribution when no Principal is present.
func WriteAttributionFromContext(ctx context.Context) WriteAttribution {
	if ctx != nil {
		if explicit, ok := ctx.Value(writeAttributionCtxKey{}).(WriteAttribution); ok && explicit.Source != "" {
			return normalizeWriteAttribution(explicit)
		}
	}
	p, ok := authctx.FromContext(ctx)
	if !ok || p == nil {
		return ServerWriteAttribution()
	}
	switch p.AuthKind {
	case authctx.AuthKindOAuthBearer:
		name := authctx.SanitizeDeviceName(p.DeviceName)
		switch p.OAuthClientID {
		case "outpost-drive":
			return WriteAttribution{Source: ModifiedSourceDrive, DeviceName: name}
		case "outpost-mobile":
			return WriteAttribution{Source: ModifiedSourceMobile, DeviceName: name}
		case "outpost-desktop":
			return WriteAttribution{Source: ModifiedSourceDesktop, DeviceName: name}
		default:
			return ServerWriteAttribution()
		}
	case authctx.AuthKindSession:
		if liveUA := strings.TrimSpace(httpx.ClientInfoFromContext(ctx).UserAgent); liveUA != "" {
			return WriteAttribution{
				Source:     ModifiedSourceWeb,
				DeviceName: authctx.SanitizeDeviceName(authctx.FormatBrowserDeviceLabel(liveUA)),
			}
		}
		name := authctx.SanitizeDeviceName(p.DeviceName)
		if name == "" {
			name = "Web browser"
		}
		return WriteAttribution{Source: ModifiedSourceWeb, DeviceName: name}
	case authctx.AuthKindMCP:
		return WriteAttribution{
			Source:     ModifiedSourceMCP,
			DeviceName: authctx.SanitizeDeviceName(p.DeviceName),
		}
	default:
		return ServerWriteAttribution()
	}
}

func normalizeWriteAttribution(attr WriteAttribution) WriteAttribution {
	switch attr.Source {
	case ModifiedSourceDrive, ModifiedSourceMobile, ModifiedSourceDesktop, ModifiedSourceWeb, ModifiedSourceMCP:
		return WriteAttribution{
			Source:     attr.Source,
			DeviceName: authctx.SanitizeDeviceName(attr.DeviceName),
		}
	case ModifiedSourceExternal:
		return WriteAttribution{Source: ModifiedSourceExternal}
	default:
		return WriteAttribution{Source: ModifiedSourceServer}
	}
}

// NormalizeContentSHA256 validates raw as an exact 64-character hex SHA-256
// digest and returns its lowercase form. S3 "etag:..." strings, 32-char MD5
// digests, multipart ETags, empty strings, and non-hex strings return NULL.
func NormalizeContentSHA256(raw string) sql.NullString {
	if len(raw) != 64 {
		return sql.NullString{}
	}
	var buf [64]byte
	for i := range 64 {
		c := raw[i]
		switch {
		case c >= '0' && c <= '9', c >= 'a' && c <= 'f':
			buf[i] = c
		case c >= 'A' && c <= 'F':
			buf[i] = c + ('a' - 'A')
		default:
			return sql.NullString{}
		}
	}
	return sql.NullString{String: string(buf[:]), Valid: true}
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// stageBytesWithSHA256 streams source into a new private stage file while
// computing its lowercase hex SHA-256 digest in a single pass.
func stageBytesWithSHA256(root *os.Root, stage string, source io.Reader) (string, error) {
	file, err := root.OpenFile(stage, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return "", err
	}
	digest := sha256.New()
	_, copyErr := io.Copy(io.MultiWriter(file, digest), source)
	var syncErr error
	if copyErr == nil {
		syncErr = file.Sync()
	}
	if err := errors.Join(copyErr, syncErr, file.Close()); err != nil {
		_ = root.Remove(stage)
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

// hashStagedFileSHA256 computes the lowercase hex SHA-256 digest of a completed
// local stage file (used on tus completion before committing to Local Disk or S3)
// while verifying the file still matches expectedSize.
func hashStagedFileSHA256(ctx context.Context, root *os.Root, stage string, expectedSize int64) (string, error) {
	file, err := root.Open(stage)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Size() != expectedSize {
		return "", ErrSourceChanged
	}
	digest := sha256.New()
	n, err := io.Copy(digest, cancelableCopy{ctx: ctx, input: file})
	if err != nil {
		return "", err
	}
	if n != expectedSize {
		return "", ErrSourceChanged
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

type resolvedDriveObservation struct {
	contentSHA256          sql.NullString
	lastModifiedDeviceName sql.NullString
	lastModifiedSource     sql.NullString
}

// resolveDriveObservation is the single shared helper computing the exact
// content_sha256, last_modified_device_name, and last_modified_source values
// to persist atomically alongside local_identity, local_version, and
// content_hash across every Drive writer, S3 job, and watcher/scanner.
func resolveDriveObservation(found foundItem, existing *sqlcgen.DriveItem, attr WriteAttribution, preserveExistingMeta bool) resolvedDriveObservation {
	var out resolvedDriveObservation

	if found.kind() == "file" {
		if sha := NormalizeContentSHA256(found.contentSHA256); sha.Valid {
			out.contentSHA256 = sha
		} else if found.info != nil {
			// Local Disk observation: only verified 64-char hex contentHash becomes content_sha256.
			out.contentSHA256 = NormalizeContentSHA256(found.contentHash)
		} else if existing != nil && existing.LocalVersion != "" && existing.LocalVersion == found.version() {
			// S3 observation where the exact object version (size, mtime, ETag) is unchanged.
			out.contentSHA256 = NormalizeContentSHA256(existing.ContentSha256.String)
		}
	}

	if preserveExistingMeta && existing != nil {
		out.lastModifiedSource = existing.LastModifiedSource
		out.lastModifiedDeviceName = existing.LastModifiedDeviceName
		return out
	}

	effective := attr
	if found.attribution != nil {
		effective = *found.attribution
	}
	effective = normalizeWriteAttribution(effective)
	out.lastModifiedSource = sql.NullString{String: effective.Source, Valid: true}
	if effective.DeviceName != "" {
		out.lastModifiedDeviceName = sql.NullString{String: effective.DeviceName, Valid: true}
	}
	return out
}

func applyDriveObservation(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, itemID string,
	found foundItem,
	existing *sqlcgen.DriveItem,
	attr WriteAttribution,
	preserveExistingMeta bool,
) (resolvedDriveObservation, error) {
	obs := resolveDriveObservation(found, existing, attr, preserveExistingMeta)
	err := q.SetDriveObservation(ctx, sqlcgen.SetDriveObservationParams{
		WorkspaceID:            workspaceID,
		ID:                     itemID,
		LocalIdentity:          found.localID,
		LocalVersion:           found.version(),
		ContentHash:            found.contentHash,
		ContentSha256:          obs.contentSHA256,
		LastModifiedDeviceName: obs.lastModifiedDeviceName,
		LastModifiedSource:     obs.lastModifiedSource,
	})
	return obs, err
}
