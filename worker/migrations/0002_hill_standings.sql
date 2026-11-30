-- Existing hills populate their summary on the next read or submission.
ALTER TABLE discord_hills ADD COLUMN standings TEXT;
