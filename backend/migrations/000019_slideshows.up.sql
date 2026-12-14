-- Saved slideshows (#103, docs/slideshow.md "Step 2"): an album member arranges album items to
-- play one after another. Every member of the album watches it; only its author changes it, and
-- the album's owner may delete it. It grants no access: its entries are the album's items, which
-- every member already reads, and the foreign keys below keep it that way.
CREATE TABLE slideshows (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    album_id    UUID NOT NULL,
    owner_id    UUID NOT NULL,     -- the author
    name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    photo_s     REAL NOT NULL DEFAULT 5 CHECK (photo_s BETWEEN 0.5 AND 600),
    transition  TEXT NOT NULL DEFAULT 'fade' CHECK (transition IN ('cut', 'fade')),
    auto_motion BOOLEAN NOT NULL DEFAULT true,
    video_sound BOOLEAN NOT NULL DEFAULT true,
    trail       BOOLEAN NOT NULL DEFAULT true,   -- the corner map's line
    -- Raised by every save, so a save from a stale copy (another tab) is refused.
    version     INTEGER NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Lets an entry name (slideshow, album), so an entry's album is its slideshow's.
    UNIQUE (id, album_id),
    -- Only a member makes one, and it leaves the album with them, as their items do.
    FOREIGN KEY (album_id, owner_id) REFERENCES album_members (album_id, user_id) ON DELETE CASCADE
);
CREATE INDEX slideshows_album_owner_idx ON slideshows (album_id, owner_id);

-- One appearance of an album item in a slideshow. An item may appear more than once (two clips of
-- one video), so nothing is unique on the item. A cascade leaves gaps in position; entries are
-- read by position, and each save numbers them again from 0.
CREATE TABLE slideshow_entries (
    slideshow_id UUID NOT NULL,
    position     SMALLINT NOT NULL CHECK (position BETWEEN 0 AND 999),
    album_id     UUID NOT NULL,
    media_id     UUID NOT NULL,
    duration_s   REAL CHECK (duration_s BETWEEN 0.5 AND 600),    -- photos; NULL: photo_s
    clip_start_s DOUBLE PRECISION CHECK (clip_start_s >= 0),     -- videos; NULL: from the start
    clip_end_s   DOUBLE PRECISION CHECK (clip_end_s > 0),        -- videos; NULL: to the end
    sound        BOOLEAN,                                        -- videos; NULL: video_sound
    motion       JSONB CHECK (jsonb_typeof(motion) = 'array'),   -- the camera path; NULL: the default
    PRIMARY KEY (slideshow_id, position),
    CHECK (clip_end_s - clip_start_s >= 0.5),
    FOREIGN KEY (slideshow_id, album_id) REFERENCES slideshows (id, album_id) ON DELETE CASCADE,
    -- Only the album's items: an item that leaves the album leaves every slideshow in it.
    FOREIGN KEY (album_id, media_id) REFERENCES album_media (album_id, media_id) ON DELETE CASCADE
);
CREATE INDEX slideshow_entries_media_idx ON slideshow_entries (album_id, media_id);
