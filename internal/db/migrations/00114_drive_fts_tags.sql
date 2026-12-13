-- +goose Up
-- Copy-forward rebuild of drive_fts appending tags as the final column so
-- existing body_text, rowids, embeddings references, highlight(), and snippet()
-- column indices stay intact without re-extracting PDFs or text files at startup.
CREATE VIRTUAL TABLE drive_fts_new USING fts5(
    ws_token,
    item_id UNINDEXED,
    name,
    rel_path,
    extension,
    media_category,
    body_text,
    tags,
    tokenize = 'unicode61 remove_diacritics 2'
);

INSERT INTO drive_fts_new (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text, tags)
SELECT rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text, '' AS tags
FROM drive_fts;

DROP TABLE drive_fts;
ALTER TABLE drive_fts_new RENAME TO drive_fts;

-- +goose Down
CREATE VIRTUAL TABLE drive_fts_old USING fts5(
    ws_token,
    item_id UNINDEXED,
    name,
    rel_path,
    extension,
    media_category,
    body_text,
    tokenize = 'unicode61 remove_diacritics 2'
);

INSERT INTO drive_fts_old (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text)
SELECT rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text
FROM drive_fts;

DROP TABLE drive_fts;
ALTER TABLE drive_fts_old RENAME TO drive_fts;
