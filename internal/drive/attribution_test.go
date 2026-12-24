package drive

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

func TestWriteAttributionFromContextCoversAllSources(t *testing.T) {
	t.Parallel()

	// Empty context defaults to internal server write.
	if got := WriteAttributionFromContext(context.Background()); got != (WriteAttribution{Source: ModifiedSourceServer}) {
		t.Fatalf("empty ctx = %+v, want server", got)
	}

	// Drive OAuth bearer.
	driveCtx := authctx.WithPrincipal(context.Background(), &authctx.Principal{
		AuthKind:      authctx.AuthKindOAuthBearer,
		OAuthClientID: "outpost-drive",
		DeviceName:    "  Work\u202E Laptop \n",
	})
	if got := WriteAttributionFromContext(driveCtx); got != (WriteAttribution{Source: ModifiedSourceDrive, DeviceName: "Work Laptop"}) {
		t.Fatalf("drive ctx = %+v", got)
	}

	// Mobile OAuth bearer.
	mobileCtx := authctx.WithPrincipal(context.Background(), &authctx.Principal{
		AuthKind:      authctx.AuthKindOAuthBearer,
		OAuthClientID: "outpost-mobile",
		DeviceName:    "Andrew's iPhone",
	})
	if got := WriteAttributionFromContext(mobileCtx); got != (WriteAttribution{Source: ModifiedSourceMobile, DeviceName: "Andrew's iPhone"}) {
		t.Fatalf("mobile ctx = %+v", got)
	}

	// Desktop OAuth bearer.
	desktopCtx := authctx.WithPrincipal(context.Background(), &authctx.Principal{
		AuthKind:      authctx.AuthKindOAuthBearer,
		OAuthClientID: "outpost-desktop",
		DeviceName:    "Studio Mac",
	})
	if got := WriteAttributionFromContext(desktopCtx); got != (WriteAttribution{Source: ModifiedSourceDesktop, DeviceName: "Studio Mac"}) {
		t.Fatalf("desktop ctx = %+v", got)
	}

	// Unknown OAuth client falls back to server rather than mislabeling as desktop.
	unknownOAuthCtx := authctx.WithPrincipal(context.Background(), &authctx.Principal{
		AuthKind:      authctx.AuthKindOAuthBearer,
		OAuthClientID: "outpost-future-client",
		DeviceName:    "Future Box",
	})
	if got := WriteAttributionFromContext(unknownOAuthCtx); got != (WriteAttribution{Source: ModifiedSourceServer}) {
		t.Fatalf("unknown oauth client ctx = %+v, want server", got)
	}

	// Web session prefers live request User-Agent formatted as browser/OS label,
	// falling back to Principal.DeviceName when request UA is absent.
	webCtx := authctx.WithPrincipal(context.Background(), &authctx.Principal{
		AuthKind:   authctx.AuthKindSession,
		DeviceName: "Safari on Mac",
	})
	if got := WriteAttributionFromContext(webCtx); got != (WriteAttribution{Source: ModifiedSourceWeb, DeviceName: "Safari on Mac"}) {
		t.Fatalf("web ctx (session fallback) = %+v", got)
	}
	webLiveCtx := httpx.WithClientInfo(webCtx, httpx.ClientInfo{
		UserAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	})
	if got := WriteAttributionFromContext(webLiveCtx); got != (WriteAttribution{Source: ModifiedSourceWeb, DeviceName: "Chrome on Linux"}) {
		t.Fatalf("web ctx (live UA) = %+v", got)
	}

	// MCP client name.
	mcpCtx := authctx.WithPrincipal(context.Background(), &authctx.Principal{
		AuthKind:   authctx.AuthKindMCP,
		DeviceName: "Claude Desktop",
	})
	if got := WriteAttributionFromContext(mcpCtx); got != (WriteAttribution{Source: ModifiedSourceMCP, DeviceName: "Claude Desktop"}) {
		t.Fatalf("mcp ctx = %+v", got)
	}

	// WithServerAttribution overrides any caller principal (e.g. automatic Note link rewrites).
	if got := WriteAttributionFromContext(WithServerAttribution(driveCtx)); got != (WriteAttribution{Source: ModifiedSourceServer}) {
		t.Fatalf("WithServerAttribution(driveCtx) = %+v, want server", got)
	}

	// WithWriteAttribution overrides for background S3 jobs carrying snapshotted caller attribution.
	snap := WriteAttribution{Source: ModifiedSourceDrive, DeviceName: "Linux Desktop"}
	if got := WriteAttributionFromContext(WithWriteAttribution(context.Background(), snap)); got != snap {
		t.Fatalf("WithWriteAttribution = %+v, want %+v", got, snap)
	}
}

func TestNormalizeContentSHA256RejectsS3ETagsAndInvalidHex(t *testing.T) {
	t.Parallel()

	validLower := strings.Repeat("a1", 32)
	validUpper := strings.ToUpper(validLower)

	if got := NormalizeContentSHA256(validLower); !got.Valid || got.String != validLower {
		t.Fatalf("validLower = %+v", got)
	}
	if got := NormalizeContentSHA256(validUpper); !got.Valid || got.String != validLower {
		t.Fatalf("validUpper = %+v, want lowercased", got)
	}
	for _, bad := range []string{
		"",
		"etag:d41d8cd98f00b204e9800998ecf8427e",
		"d41d8cd98f00b204e9800998ecf8427e",   // 32-char MD5
		"d41d8cd98f00b204e9800998ecf8427e-4", // S3 multipart ETag
		strings.Repeat("g", 64),              // non-hex 64 chars
		validLower + "0",                     // 65 chars
		"etag:" + strings.Repeat("a", 59),    // 64 chars starting with etag:
	} {
		if got := NormalizeContentSHA256(bad); got.Valid {
			t.Fatalf("NormalizeContentSHA256(%q) = %+v, want NULL", bad, got)
		}
	}
}

func TestResolveDriveObservationClearsStaleHashOnS3ExternalEdit(t *testing.T) {
	t.Parallel()

	oldSHA := strings.Repeat("ab", 32)
	existing := sqlcgen.DriveItem{
		Kind:                   "file",
		ContentHash:            "etag:old-etag",
		ContentSha256:          sql.NullString{String: oldSHA, Valid: true},
		LastModifiedSource:     sql.NullString{String: ModifiedSourceDrive, Valid: true},
		LastModifiedDeviceName: sql.NullString{String: "Laptop", Valid: true},
	}

	// External S3 overwrite: content_sha256 MUST be cleared to NULL and source reset to external.
	s3External := foundItem{
		relPath:       "Files/doc.txt",
		sizeBytes:     42,
		etag:          "new-etag",
		contentHash:   "etag:new-etag",
		remoteVersion: "s3:42:200:new-etag",
	}
	obs := resolveDriveObservation(s3External, &existing, ExternalWriteAttribution(), false)
	if obs.contentSHA256.Valid {
		t.Fatalf("S3 external edit kept stale content_sha256: %+v", obs.contentSHA256)
	}
	if !obs.lastModifiedSource.Valid || obs.lastModifiedSource.String != ModifiedSourceExternal {
		t.Fatalf("S3 external edit source = %+v, want external", obs.lastModifiedSource)
	}
	if obs.lastModifiedDeviceName.Valid {
		t.Fatalf("S3 external edit device name = %+v, want NULL", obs.lastModifiedDeviceName)
	}

	// Unchanged S3 item returning with identical version preserves its verified SHA-256 and attribution.
	s3Existing := sqlcgen.DriveItem{
		Kind:                   "file",
		LocalVersion:           "s3:42:100:old-etag",
		ContentHash:            "etag:old-etag",
		ContentSha256:          sql.NullString{String: oldSHA, Valid: true},
		LastModifiedSource:     sql.NullString{String: ModifiedSourceDrive, Valid: true},
		LastModifiedDeviceName: sql.NullString{String: "Laptop", Valid: true},
	}
	s3Unchanged := foundItem{
		relPath:       "Files/doc.txt",
		sizeBytes:     42,
		etag:          "old-etag",
		contentHash:   "etag:old-etag",
		remoteVersion: "s3:42:100:old-etag",
	}
	returnedObs := resolveDriveObservation(s3Unchanged, &s3Existing, ExternalWriteAttribution(), true)
	if !returnedObs.contentSHA256.Valid || returnedObs.contentSHA256.String != oldSHA {
		t.Fatalf("unchanged S3 return dropped content_sha256: %+v", returnedObs.contentSHA256)
	}
	if returnedObs.lastModifiedSource.String != ModifiedSourceDrive || returnedObs.lastModifiedDeviceName.String != "Laptop" {
		t.Fatalf("unchanged S3 return dropped attribution: %+v", returnedObs)
	}

	// Folder NEVER stores content_sha256.
	folder := foundItem{relPath: "Projects", isDir: true, contentSHA256: oldSHA}
	folderObs := resolveDriveObservation(folder, nil, WriteAttribution{Source: ModifiedSourceDrive, DeviceName: "Laptop"}, false)
	if folderObs.contentSHA256.Valid {
		t.Fatalf("folder got content_sha256 = %+v, want NULL", folderObs.contentSHA256)
	}
	if folderObs.lastModifiedSource.String != ModifiedSourceDrive || folderObs.lastModifiedDeviceName.String != "Laptop" {
		t.Fatalf("folder attribution = %+v", folderObs)
	}
}
