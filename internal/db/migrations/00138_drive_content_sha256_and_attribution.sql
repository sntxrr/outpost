-- +goose Up
ALTER TABLE drive_items ADD COLUMN content_sha256 TEXT;
ALTER TABLE drive_items ADD COLUMN last_modified_device_name TEXT;
ALTER TABLE drive_items ADD COLUMN last_modified_source TEXT
    CHECK (last_modified_source IS NULL OR last_modified_source IN ('drive', 'mobile', 'desktop', 'web', 'mcp', 'server', 'external'));

UPDATE drive_items
SET content_sha256 = lower(content_hash)
WHERE kind = 'file'
  AND length(content_hash) = 64
  AND content_hash NOT LIKE 'etag:%'
  AND lower(content_hash) NOT GLOB '*[^0-9a-f]*';

-- +goose Down
ALTER TABLE drive_items DROP COLUMN last_modified_source;
ALTER TABLE drive_items DROP COLUMN last_modified_device_name;
ALTER TABLE drive_items DROP COLUMN content_sha256;
