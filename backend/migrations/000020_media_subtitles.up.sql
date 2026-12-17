-- Subtitles of a video, flat or 360°: one track per language, which the item's owner uploads as a
-- SubRip (.srt) or WebVTT (.vtt) file. webvtt is what the server wrote from the cues it read
-- (internal/subtitle), never the file's own bytes. It is kept here and not in the bucket: a track is
-- a few KB of text, and here it comes and goes with its item.
CREATE TABLE media_subtitle (
    media_id   UUID NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    -- A canonical BCP 47 tag of a language with an optional script and region: en, pt-BR, zh-Hant.
    language   TEXT NOT NULL CHECK (language ~ '^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$'),
    webvtt     TEXT NOT NULL,
    cues       INT NOT NULL CHECK (cues > 0),
    -- Also the version the players put in the track's URL, so a replaced track is read again.
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (media_id, language)
);
