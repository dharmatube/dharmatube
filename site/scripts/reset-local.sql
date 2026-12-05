-- local dev only: empty every table before re-seeding
DELETE FROM video_i18n;
DELETE FROM playlist_videos;
DELETE FROM playlists;
DELETE FROM series;
DELETE FROM entity_traditions;
DELETE FROM video_entities;
DELETE FROM entities;
INSERT INTO video_fts(video_fts) VALUES('delete-all'); -- contentless FTS (migration 0008)
DELETE FROM videos;
DELETE FROM channels;
DELETE FROM meta;
