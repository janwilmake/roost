-- The first chunk of a transcript that starts again (after a take-over), so an open Watch page clears what it shows.
ALTER TABLE transcripts ADD COLUMN reset INTEGER NOT NULL DEFAULT 0;
