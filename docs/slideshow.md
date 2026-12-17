# Slideshows — design

Status: designed on 2026-11-22; its questions were settled on 2026-11-30. Steps 1 (#102), 2 (#103) and 3 (#104) are built, and "Implementation notes" at the end lists where their code differs from this plan. Step 4 is designed and not built. It designs #55 ("Trip video"), whose issue asks what that should be: an automatic slideshow of a trip, an exported MP4, or something to edit and share. The answer here is a slideshow that plays in the browser, is kept in an album, is edited by one member and is watched by every member. An exported video file is left for later ("Later"). "Decisions" holds what was decided, and no question is left open.

## Goal and terms

### Goal

Play a trip or an album full screen, one item after another, with the corner map following along. Save a slideshow in an album so that every member can watch it. Its author picks and orders the items, and sets how long each photo stays, which part of each video plays and how the view moves over each photo or 360° item. Music under it comes in Step 4.

### Terms

- **Slideshow:** a named, ordered list of entries in one album, with settings for the whole show. It is stored, made by one member (its **author**) and watched by every member.
- **Entry:** one appearance of an album item in a slideshow. An item can have several entries, such as two clips of one video.
- **Clip:** the part of a video that an entry plays, from a start time to an end time.
- **Camera path:** keyframes that move the view during an entry. On a flat photo or video a keyframe is a centre and a zoom (pan and zoom, the "Ken Burns" effect). On a 360° item it is a direction and a field of view, as in `video_keyframes`.
- **Gallery play:** playing a trip's or album's gallery in its own order with the default settings. Nothing is stored.

### What was asked, and where it is

| Asked for | Where |
|---|---|
| Made from an album, with the album's permissions | Decisions; Invariants 1–4 |
| Reorder and remove; time order by default | Step 2, editor |
| A clip of a video (start, end) | Step 2, schema and editor |
| The same item more than once (another clip of a video) | Step 2: no unique key on the item; Duplicate |
| Plays by itself, Space pauses | Step 1, player |
| Each photo's own duration | Step 2, schema and editor |
| Keyframes for pan and zoom | Step 1, camera paths (format); Step 3 (editing) |
| Background music | Step 4 |
| The small map in the corner | Step 1, player |

## Decisions

| Topic | Decision |
|---|---|
| What #55 builds | **A slideshow that plays in the browser**, not a video file. Playing needs no server work beyond the presigned URLs it uses today. The stored format holds everything an exporter would need, so an MP4 can follow (Later). |
| Where it lives | **In an album, and only there** (decided 2026-11-30). There are no personal slideshows outside an album. Every member of the album sees its slideshows, and every member may make one. Nothing about who sees what is new: a slideshow's viewers are the album's members, and its entries are the album's items. |
| Who edits | **Its author only** (decided 2026-11-30). Other members, the album owner included, watch it. The album owner may also delete it, as they may remove other members' items. |
| What an entry may show | **Only an item of its album.** A composite foreign key to `album_media` enforces it, so an item that leaves the album leaves every slideshow in it. |
| Trips | **Gallery play** for any trip (Step 1). A saved slideshow of a trip goes through an album: "Make a slideshow…" adds the trip to a new or chosen album, then makes the slideshow there (Step 2). Trips are personal, and an auto trip gets a new ID on every upload, scan or capture time change, so a slideshow tied to one would vanish with it. |
| Videos | **Whole, unless the entry says otherwise** (decided 2026-11-30). In gallery play every video plays whole. In a saved slideshow an entry plays its video whole until its author sets a clip on it, and that clip is the entry's alone: another entry of the same video keeps its own. |
| Order | **By capture time when it is made** (oldest first, undated last, as the gallery shows them), then the author's. "Sort by time" restores it. |
| Live items | **Entries point to items; they copy nothing.** A location or a time its owner corrects shows at once. Only the order, durations, clips, sound and camera paths belong to the slideshow. A challenge copies its answers; a slideshow has no answer to keep fixed. |
| Saving | **Autosave** (decided 2026-11-30). The editor sends the whole slideshow 1 s after the last change, with the version it started from; a stale version gets a 409. |
| Camera paths | **In the picture's own terms**: a centre as fractions of the picture's width and height, and a zoom relative to the whole picture fitting the screen. One path then works on a phone held upright and on a TV. |
| An item's own view | A 360° video entry follows the item's own keyframes unless the entry has its own path. **An entry's path belongs to the slideshow, never to the item.** A member can give a friend's 360° video a path in their own slideshow. The item's view settings and keyframes stay its owner's to change. |
| Corner map | **`MiniMapOverlay`, as in the gallery**: the positions of the entries' items, and a line through them in show order. **Never track points**: they are location history, which only their owner reads, and only with a session. |
| Keys | **Space pauses and resumes everything** through `src/lib/videoKeys.ts`, so there is still only one Space handler. M mutes, ← and → step. |
| Music | **Step 4, kept in the plan** (decided 2026-11-30). An audio file belongs to the user who uploaded it, as a media item does, and slideshows refer to it. Deleting a slideshow, including through a cascade, never leaves an object in the bucket without a row. |

## Invariants

These are the rules the tests pin down.

1. **A slideshow grants no access.** Its viewers are its album's members and its entries are its album's items, which every member already reads. The routes check membership. The player still loads each item through `GET /api/media/{id}/url`, which applies `readableMediaCond`.
2. **An entry shows only an item of its own album.** Two composite foreign keys tie each entry to its slideshow's album and to that album's `album_media` row. When an item leaves the album (removed, its owner left, the media deleted), its entries go too, and the database does it.
3. **A slideshow leaves the album with its author**, as the author's items do (a composite foreign key to `album_members`).
4. **Only the author changes a slideshow.** The album owner may delete it. Status codes follow the album routes: someone who is not a member gets 404, and a member attempting the author's action gets 403.
5. **Media writes stay owner-only.** Nothing a slideshow stores writes to `media` or `video_keyframes`.
6. **No location history.** The player and the editor read no track points. The corner map shows only the positions of the entries' items, which every member reads anyway.
7. **Audio is its uploader's** (Step 4). A slideshow uses only its author's own files, and another user hears a file only through a slideshow of an album they are in.

## Step 1: Gallery play and the player

There is no backend change. A trip's or album's gallery gets **Play slideshow**, under the title beside "Shift times…" (a gallery-wide action, so not in the item's toolbar, which has no room for it on a phone). The show plays from the item on screen to the end of the gallery, in the gallery's order, with the defaults: photos stay 5 s with automatic motion, 360° photos turn slowly from their default view, videos play whole, and 360° videos follow their own keyframes. The gallery unmounts its own viewer while the show is open, as it does for the view editor, so only one video plays and only one WebGL context exists. Closing the show, or going back, returns to the gallery on the item the show was showing. Gallery play has no URL of its own, so the URL stays the gallery's.

This step builds the player that saved slideshows (Step 2) play in, and it is useful by itself: trips get a slideshow without an album.

### The player

`SlideshowPlayer` (`frontend/src/components/slideshow/`) is a fullscreen view at `z-[1000]` with `useCloseOnBack`. Like `ChallengeView`, it checks `keyBelongsToDialog` first and keeps Tab inside with `keepTabInside`. The focus moves in when it opens and back when it closes.

- **Stage.** One slide at a time, on black.
  - A flat photo is an `<img>` moved by a CSS transform that the camera path sets.
  - A flat video is a `<video>` without native controls; the show's bar replaces them.
  - A 360° slide renders on `createSphereView` directly, as `Panorama360` and `Video360` do, but without their bars, keys and taps, so the show alone drives it.
  - Dragging a 360° slide looks around. The path takes over again 5 s later, blending as `Video360` does.
- **Clock.** A photo's slide runs on a timer driven by `requestAnimationFrame`. A video's runs on its own `currentTime`, so a video that stops to buffer stops the show too. A clip ends on the first frame at or past its end (`requestVideoFrameCallback`, or `timeupdate` where that is missing).
- **Pause.** Space, the bar's button or a tap on the picture pauses the timer, the camera path, the video and the music together, and resumes them where they stopped. The view is computed from the clock on every frame, never by a CSS transition, so a pause stops it exactly.
- **Keys.** Space and M go through `listenVideoKeys`, whose two actions become the show's: pause everything, mute everything. ← and → step to the previous and next entry, F toggles the browser's full screen, and Escape closes. On touch, a tap pauses or resumes (with `Video360`'s play/pause flash) and a swipe steps (the swipe rule of `src/lib/zoom.ts`).
- **Bar.** Play/pause, previous, next, "12 / 85", a progress bar with one segment per entry (a click jumps there), mute, full screen and close. While playing it hides after 3 s without pointer movement. While paused it stays. Controls are 44 px on touch.
- **Info.** The item's date in the browser's zone, as the gallery shows it, and the owner's name on another member's item. One button hides the line.
- **Corner map.**
  - `MiniMapOverlay`, small by default and hidden or enlarged with its buttons, with the gallery's markers: a dot for each located entry, and the current one green and on top (`TOP_MARKER_Z_INDEX_OFFSET`).
  - A line runs through the entries shown so far, in show order.
  - The map flies to each located entry, as `GalleryMapController` does.
  - An entry without a position leaves the map where it was, with the marker dimmed.
- **Preloading.**
  - The player prepares the next two entries.
  - It fetches each entry's URL through `GET /api/media/{id}/url` and fetches it again after 10 of its 15 minutes, as `FRESH_URLS_MS` does for challenges.
  - It decodes a photo with `img.decode()`. It makes a video's element with `preload="auto"` and seeks it to the start of its clip. For a 360° video it also loads the item's own keyframes (`GET /api/media/{id}/keyframes`), as the gallery does.
  - If a slide is not ready when its turn comes, the show waits on it with a spinner; it never skips silently.
  - If a slide cannot load (a 404, or a decode failure that `videoDecodeFailed` reports and `VideoDecodeNotice` explains), the player says so for 3 s, then moves on.
- **Transitions.** With Fade, two flat slides crossfade over 0.5 s. When a 360° slide is on either side, the fade goes through black, so only one WebGL context exists at a time. With Cut, there is no transition.
- **Sound.** The show starts muted or with sound as the user's Video sound setting says (`useVideosStartMuted`), and M mutes and unmutes all of it. Opened from a link after a reload, the show waits on a Play button, because a browser allows sound only after a click.
- **Screen.** A screen wake lock is held while the show plays (`navigator.wakeLock`), and released on pause and on close. Under `prefers-reduced-motion` there is no automatic motion, fades become cuts and the map jumps instead of flying. An author's own camera paths still play, since they are part of the content.
- **End.** The last slide stays on screen, with Play again and Close.
- **Assistive technology.** The WAI-ARIA carousel pattern: the pause button comes first, and a slide is announced only when the user steps or pauses.

### Camera paths

The interpolation moves into `src/lib/cameraPath.ts`, which is pure. The player, the editor and `Video360` all use it: `Video360`'s `interpolateKeyframes` and `lerpAngle` move there, so the three cannot drift apart.

- **Flat keyframes** (photo, video) are `{t, x, y, zoom}`.
  - `x` and `y` give the point of the picture at the centre of the screen, as fractions of the picture's width and height (0–1).
  - `zoom` 1 shows the whole picture as large as fits (`object-fit: contain`, the `fitRect` of `src/lib/zoom.ts`), 2 shows half of it, and so on up to 16.
  - On an axis where the zoomed picture is larger than the screen, the centre is clamped so that no empty edge shows. On an axis where it is smaller, the picture stays centred.
  - The centre interpolates linearly. The zoom interpolates geometrically (linearly in its logarithm), so a zoom from 1 to 2 looks steady.
- **360° keyframes** (photo_360, video_360) are `{t, yaw, pitch, fov}`, as `OrientationKeyframe`, interpolated as `Video360` does today. `fov` stays within `MIN_FOV`–`MAX_FOV` of `sphereMath.ts` (30–110°).
- **Time.** On a photo, `t` is a fraction of the entry (0 at its start, 1 at its end), so a longer slide slows the motion down instead of cutting it short. On a video, `t` is the video's own time in seconds, so trimming the clip keeps each keyframe on its frame.
- One keyframe holds a still view, and two or more make a path. The view holds before the first keyframe and after the last.
- **Automatic motion** applies to a photo without a path: a zoom between 1 and 1.12, towards a point near the centre, zooming in and out on alternate slides. It is derived from the entry's position, so a slide moves the same way on every play. A 360° photo without a path turns 10° per second from its default view.

### Pictures and formats

- Photos load as originals, as the gallery loads them today. Once #98 makes previews, a flat photo loads its 2048-px preview whenever that is enough for the screen: when the screen's width × `devicePixelRatio` × the slide's largest zoom fits in it. A 72-megapixel original decodes to about 290 MB, and a crossfade holds two photos at once.
- A browser shows HEIC originals only in Safari. Elsewhere such a slide says so and moves on, until #98's preview exists.
- HEVC videos, which include every 360° video, show `VideoDecodeNotice` in browsers that cannot decode them, as the gallery does.

## Step 2: Saved slideshows

### Schema — `000019_slideshows.up.sql`

```sql
-- Slideshows (#55): an album member arranges album items to play one after another. Every member
-- of the album watches it; only its author changes it. It grants no access: its entries are the
-- album's items, which every member already reads.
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
    version     INTEGER NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Lets an entry name (slideshow, album), so an entry's album is its slideshow's.
    UNIQUE (id, album_id),
    -- Only a member makes one, and it leaves the album with them, as their items do.
    FOREIGN KEY (album_id, owner_id) REFERENCES album_members (album_id, user_id) ON DELETE CASCADE
);
CREATE INDEX slideshows_album_owner_idx ON slideshows (album_id, owner_id);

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
```

- There is no unique key on `(slideshow_id, media_id)`, because an item may appear more than once.
- After a cascade, `position` has gaps. Entries are ordered by position, and each save numbers them again from 0.
- The settings are columns, not a JSON object, so the database checks them, as it does `users.camera_timezone` and `users.videos_start_muted`.
- Deleting an album removes its slideshows twice over: through `album_members` (the slideshows) and through `album_media` (the entries). Users are never deleted.
- The down migration drops both tables.

### Routes

| Method | Path | Auth | Who | Behaviour |
|---|---|---|---|---|
| `GET` | `/api/albums/{id}/slideshows` | user | member | The album's slideshows, newest first: `[{id, name, owner_id, owner_name, is_author, can_delete, entries, length_s, updated_at}]`. `length_s` adds up the photos and the clips whose length is known |
| `POST` | `/api/albums/{id}/slideshows` | user | member | `{"name", "trip_id"?}`, with the Map's filters in the query string (dates, media types, `owner`) as `POST /api/challenges` takes them. The entries are the album's items that the filters select, by capture time, undated last. With `trip_id`, only items in that trip of the caller's count; a foreign trip is 404. None, or more than 1,000, is 409 with the count in a plain-text reason ("This selection has 1,450 items. A slideshow holds at most 1,000."). → 201 with the slideshow |
| `GET` | `/api/slideshows/{id}` | user | member of its album | The slideshow as the list returns it, with `album_id`, `version` and its settings, and its entries in order. Each entry carries the item's fields the player needs: `media_type`, `taken_at`, `lat`, `lng`, `owner_id`, `owner_name`, `initial_yaw`, `initial_pitch`, `initial_fov`, `duration_sec`, `width_px`, `height_px`, `filename`. There are no presigned URLs: a show can outlast 15 minutes, so the player asks for each entry's URL as it needs it |
| `PUT` | `/api/slideshows/{id}` | user | author | The whole slideshow: `{"version", "name", "photo_s", "transition", "auto_motion", "video_sound", "trail", "entries": [{"media_id", "duration_s"?, "clip_start_s"?, "clip_end_s"?, "sound"?, "motion"?}]}`, entries in show order. See below. → 200 with the slideshow as `GET` returns it, its `version` raised by one, and `dropped` |
| `DELETE` | `/api/slideshows/{id}` | session-only | author or album owner | → 204. It needs a session, as deleting an album does |

- Every path ID goes through `auth.CanonicalUUID`, so a malformed one is 404. A malformed `media_id` or `trip_id` in a body is 400. Body checks run before the membership check, as on the album routes.
- Making and editing slideshows accept API tokens, as adding items to an album does: a slideshow shows the members nothing they could not read already.
- **The PUT body.**
  - Strict JSON (`decodeStrictJSON`): an unknown key, trailing data or a wrong type is 400, and a body over 4 MiB is 413.
  - At most 1,000 entries and 32 keyframes per entry.
  - `duration_s` only on photos. A clip and `sound` only on videos. Flat keyframes only on flat items, 360° keyframes only on 360° ones. At least one keyframe when `motion` is given. Each value within its bounds. Any other body is 400, with a short plain-text reason.
  - The server cannot check a clip's end against the video's length, because `duration_sec` is unknown for most stored videos (548 of 610 on one real library). The player clamps a clip to the video's real length.
- **The PUT transaction.**
  - The PUT locks the slideshow row (`FOR UPDATE`) and compares `version`. A different version is 409 and writes nothing.
  - It reads the media types of the listed items that are still in the album, checks the entries against them, deletes the old entries and inserts the new ones in one `INSERT … SELECT` joined to `album_media`.
  - An entry whose item has left the album is dropped and counted in `dropped`. An item that leaves during the save (a foreign key violation) runs the save again, and after the third attempt it is 409 and the editor saves again.
  - Removing an item from the album cascades into the entries while the PUT replaces them, so the two can deadlock. Whichever side Postgres aborts runs again, 3 attempts in all: the PUT on a deadlock or a foreign key violation (`retrySlideshowTx`), the removal on a deadlock (`retryOnDeadlock`, as the capture time routes do).

### Albums and Trips pages

- An album card gets **Slideshows (N)**, which opens a list: name, author, length and Play. The author also gets Edit, and the author and the album owner get Delete, with a confirmation. **New slideshow…** asks for a name (the album's by default) and which items: all of them, one of my trips, or a date range. It then opens the editor.
- A trip card gets **Make a slideshow…**, which opens the album picker (`AlbumPickerDialog`, with "New album" named after the trip). It then adds the trip to the album (`POST /api/albums/{id}/media` with `trip_id`), makes the slideshow with `trip_id`, and opens the editor.
- **URLs.** `/albums/<album id>/slideshows/<slideshow id>` plays a slideshow, and `…/edit` opens the editor. `routes.ts` gains both. A link opens the view above the Albums tab's page entry, as a gallery link does, so back returns to the albums.
- When a member leaves or is removed, the confirmation counts their slideshows as well as their items ("Bob's 23 items and 2 slideshows leave the album").

### The editor

`SlideshowEditor` is a fullscreen view at `z-[1000]` with the player's stage on top, the selected entry's settings beside it (below it on a phone held upright), and the entries as a strip of tiles underneath.

- **Strip.** One tile per entry (from #98), marked with its length, a clip mark on a video and a path mark, and numbered. The strip is virtualised. A click selects an entry, and Shift-click and Ctrl-click select several.
- **Order.** Drag and drop, with a mouse or with a finger after a long press. Alt+← and Alt+→ move the selection from the keyboard. **Sort by time** puts every entry back in capture-time order.
- **Remove and duplicate.** Delete removes the selection. **Duplicate** puts a copy of the entry right after it; that is how a video gets two clips.
- **Add items.** A grid of the album's items (tiles from #98), filtered by date and media type. Items already in the show are marked ("×2"). Added items go after the selection, or each where its capture time fits.
- **Photo duration.** A number field per photo, with the slideshow's default as its placeholder. With several photos selected, it sets them all.
- **Video clip.** Without a clip, the entry plays the whole video. The stage plays the whole video with a timeline under it. The clip is a range with two handles. Set start and Set end take the current time (keys I and O), and number fields and Play clip complete it. The video's length comes from the video itself.
- **Sound.** For each video: the slideshow's default, with sound, or muted.
- **Settings.** Name, default photo duration, transition, automatic motion, default video sound, and the map's line.
- **Play from here** opens the player on the selected entry.
- **Undo and redo** (Ctrl+Z, Ctrl+Shift+Z) for the editing session.
- **Saving.**
  - The editor saves 1 s after the last change, and its bar says Saving…, Saved, or why the save failed.
  - A 409 for a stale version stops autosave and offers to reload ("This slideshow was changed in another tab").
  - When `dropped` is more than 0, the editor says so ("2 entries were removed: their items left the album").
  - After a failure the changes stay on screen and are sent again with the next change or with Retry. Closing with unsaved changes asks first.
  - Keeping a draft in the browser instead would need `privacy.html` to say so.

## Step 3: Camera paths in the editor

The format comes from Step 1 and the `motion` column from Step 2. This step adds the editing. It is built (#104), and "Step 3 (#104)" under "Implementation notes" lists where the code differs from this section.

- **A flat photo or video.** The stage shows the entry at the shape of the author's screen. Dragging pans, and the mouse wheel or a pinch zooms, with `ZoomableImage`'s gestures. **Set start** and **Set end** store the view as the first and last keyframe, the usual pan and zoom. **Add keyframe** stores one at the time under the playhead. A switch previews the path on a 16:9, a 4:3 or an upright 9:16 screen, since the path keeps its centre and zoom on every shape.
  - The code differs in two points. `ZoomableImage` moves an `<img>` of its own, while the stage's picture is the player's slide, so the stage takes the drag, the wheel and the pinch itself (`StageFrame`), with the arithmetic of `src/lib/zoom.ts`. The buttons are **Set start view** and **Set end view**: they store the view at the start and the end of the entry (a photo's slide, a video's clip) and replace a keyframe already there, so a video's keyframe outside its clip can come before or after them.
- **A 360° photo or video**, as in `EditViewModal`: look around, then Set start, Set end or Add keyframe. A 360° video entry starts on the item's own keyframes, shown read-only. **Own path for this entry** copies the ones within the clip into the entry, to change them there.
- **The keyframe list**: each keyframe's time, a jump to it, Update to the current view, and Delete. **Clear path** returns the entry to the default motion.

## Step 4: Music

### Files

A slideshow's music is audio its author uploaded. An audio file belongs to its uploader, as a media item does, and slideshows refer to it. When a member leaves an album, their slideshows go in a database cascade, where no code could delete objects in the bucket. Because the files stay with their owner, that cascade never leaves an object without a row.

```sql
CREATE TABLE audio_files (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    filename    TEXT NOT NULL,
    storage_key TEXT NOT NULL UNIQUE,   -- audio/{owner_id}/{32 random hex}{.ext}, never the name
    size_bytes  BIGINT NOT NULL CHECK (size_bytes >= 0),
    duration_s  DOUBLE PRECISION NOT NULL CHECK (duration_s > 0),
    file_hash   TEXT NOT NULL,          -- sha256 of the whole file
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (owner_id, file_hash),
    UNIQUE (id, owner_id)
);

ALTER TABLE slideshows ADD CONSTRAINT slideshows_id_owner_key UNIQUE (id, owner_id);

CREATE TABLE slideshow_tracks (
    slideshow_id UUID NOT NULL,
    position     SMALLINT NOT NULL CHECK (position BETWEEN 0 AND 19),
    owner_id     UUID NOT NULL,
    audio_id     UUID NOT NULL,
    PRIMARY KEY (slideshow_id, position),
    -- The author's own files only.
    FOREIGN KEY (slideshow_id, owner_id) REFERENCES slideshows (id, owner_id) ON DELETE CASCADE,
    FOREIGN KEY (audio_id, owner_id) REFERENCES audio_files (id, owner_id) ON DELETE CASCADE
);
```

### Routes

| Method | Path | Auth | Behaviour |
|---|---|---|---|
| `GET` | `/api/audio` | user | The caller's own audio files |
| `POST` | `/api/audio` | user | One file (multipart), at most 100 MB. Only MP3 and AAC (`.mp3`, `.m4a`) are accepted, the formats every browser plays. ffprobe reads the file with a whitelist of audio demuxers, as it reads videos with `-format_whitelist`, and a file with a video stream other than cover art is refused. A file the caller uploaded before (same hash) returns its existing row |
| `DELETE` | `/api/audio/{id}` | session-only | The file leaves every slideshow (cascade), then its object is deleted (best-effort, logged) |
| `GET` | `/api/slideshows/{id}/tracks/{position}/url` | user | A presigned GET for a track (15 minutes), to a member of the slideshow's album. It is the only way to hear another user's audio |

The PUT of Step 2 gains `"tracks": [audio_id, …]`. A file that is not the author's own is 400.

### Playback

- The tracks play in order while the show plays, and start again after the last one. Space pauses them and M mutes them. At the end of the show they fade out over 2 s.
- Under a video entry with sound, the music drops to 20% over 0.5 s and comes back afterwards.
- **Fit photos to the music** sets the default photo duration so that the show ends with the last track.

### What else changes

- The storage counts (`GET /api/me/storage`, `GET /api/admin/storage`) gain each user's audio files and their bytes.
- `privacy.html` has to say that uploaded audio is stored and that members of an album whose slideshow uses a file can play it. `terms.html` has to say to upload only music the user may share with those members.

## Later

- **A video file (MP4).** It could be rendered in the browser with WebCodecs, at no server cost, if the browser can decode the sources (HEVC). Or it could be a render task on the worker queue of #99. It should not run on the app server, whose shared CPUs would spend their credits re-encoding 8K video.
- **Share links (#43)**, so people without an account can watch.
- **Title and caption slides**, and a **map slide** that flies from one day's place to the next.
- **A copy** of another member's slideshow, to edit as one's own, and **several authors** on one slideshow.
- **The trip's track on the corner map (#32).** Only the viewer's own track points could ever appear there, so a member watching someone else's slideshow would see none.

## Tests

Tests are required by `CLAUDE.md`. SQL behaviour runs against `testdb`, not mocks.

**Backend integration**
- The schema: an entry of an item that is not in its album is refused, and so is an entry whose album is not its slideshow's. Each cascade: an item removed from the album, the media deleted, a member leaving (their slideshows go, and their items leave other members' slideshows), the album deleted. Migration 19 up, down and up again.
- The routes:
  - Someone who is not a member gets 404 on every route; a member gets 403 on PUT and DELETE; the album owner deletes another member's slideshow.
  - Create with filters and with `trip_id` (a foreign trip is 404); 1,000 entries are accepted, and more, or none, is 409.
  - PUT: a stale version writes nothing; entries of items that left the album are dropped and counted; fields that do not fit the item's type, and values out of bounds, are refused; strict JSON; 413; a deadlock runs again.
- `TestRouter_AuthWiring`: an API token gets 403 on `DELETE /api/slideshows/{id}` and `DELETE /api/audio/{id}`, and reaches the other routes.
- No track data: the SQL behind the slideshow routes never reads `gps_tracks`, which a unit test pins as `admin_storage_test.go` does for its own.
- Music: another user's file is refused in a PUT, a file is readable only through a slideshow of the caller's album, deleting a file takes it out of every slideshow, and the storage counts include audio.

**Frontend (Vitest)**
- `cameraPath.test.ts`: both kinds of interpolation, the clamping of the centre, geometric zoom, photo fractions against video seconds, a single keyframe, automatic motion the same on every play. `Video360`'s tests stay green on the shared code.
- `SlideshowPlayer.test.tsx`:
  - Moving on when a photo's time runs out and when a clip ends.
  - Space through `listenVideoKeys`, with no second handler; a pause stops the timer, the path, the video and the music.
  - Stepping; a slide that is not ready holds the show; a slide that fails moves on.
  - Reduced motion; the map's markers and line.
  - Focus in and back, Tab kept inside, the back gesture.
- `SlideshowEditor.test.tsx`: reordering by dragging and by keys, remove, duplicate, add, sort by time, single and bulk durations, clips, the autosave delay, a 409, `dropped`, undo.
- Camera paths in the editor (Step 3):
  - `pathEdit.test.ts`: where a store puts its keyframe, a store within 0.05 s of a keyframe replacing it and keeping its time, the 32-keyframe cap, Update and Delete, a 360° video's keyframes copied within the clip, and the arithmetic of the flat gestures.
  - `StageFrame.test.tsx` and `pathStage.test.ts`: the frame's size on each preview shape, the drag, the wheel, the pinch and the keys of both kinds, and Escape during a drag.
  - `useStageSlide.test.tsx` and the "edit (the editor)" part of `slides.test.ts`: the view a keyframe stores, a look held and ended (a play, a seek, a store, a new path), and a new path on the same slide.
  - `pathActions.test.ts`, `PathControls.test.tsx` and `CameraPathSection.test.tsx`: each action, why a store is refused and in what order, what the status line says, and where the focus goes.
  - `useItemKeyframes.test.tsx`: a 360° video's keyframes asked for once per item and kept while the editor is open, a failure until Try again.
  - `CameraPath.editor.test.tsx`: the real editor through each of #104's requirements. The start and end views of all four kinds are saved as exact PUT bodies; the preview's shape is never stored; a 360° video's keyframes are copied within the clip, and the item's own keyframes and view settings are never written; a 33rd keyframe is refused.
  - `ClipEditor.test.tsx`: the Playhead slider's keys, Space and spoken value. `cameraPath.test.ts`: a pitch from one pole to the other passes the horizon.

**E2E**
- Alice makes a slideshow in the album she shares with Bob and reorders two entries.
- She gives the photo entry on the stage a camera path: Set start view, four turns of the mouse wheel over a point of the frame, then Set end view. The saved slideshow holds exactly those two keyframes, the second zoomed in about the point under the cursor, and the entry's tile says "own camera path". Choosing the 9:16 preview changes the frame's shape and stores nothing.
- Bob plays it from its link, and Space pauses it; he has no Edit button.
- The slideshow is removed in a `finally`.

## Phases (one PR each)

1. **Step 1, gallery play and the player** (#102, M). No backend change. Built.
2. **Step 2, saved slideshows** (#103, L): the migration, the routes, the Albums and Trips pages, and the editor without camera paths. It needs #98's tiles for the strip and the item picker: without them, the strip would load originals. Built.
3. **Step 3, camera paths in the editor** (#104, M). Built.
4. **Step 4, music** (#105, M).

## Known effects and risks

- An item that leaves the album takes its entries with it, and the author's edits on them go too. Nothing tells the author, and adding the item to the album again does not bring them back.
- A member who leaves, or is removed, takes their slideshows away from everyone.
- A 360° video seeks slowly: an 8K HEVC clip that starts mid-file can take a second or two. Preloading hides that only when the slide before it lasts long enough.
- A phone may not manage two 8K decoders at once, the playing video and the next one being sought. The player therefore only seeks the next video and never plays it ahead of time.
- The map's line joins entries in show order, so two members' photos taken at the same time in different places draw jumps. The `trail` setting turns the line off.
- An autosave sends the whole slideshow: about 20 KB for 100 entries without paths, and up to about 3.4 MB at the caps (1,000 entries of 32 keyframes each).

## Issues

#55 ("Trip video") is the parent, and the four steps are its sub-issues:

- #102: Step 1, play a trip or album gallery as a slideshow. Built.
- #103: Step 2, saved slideshows in albums, with an editor. Built.
- #104: Step 3, pan and zoom keyframes in the editor. Built.
- #105: Step 4, background music.

## Implementation notes

Where the code of Steps 1, 2 and 3 differs from or adds to the plan above. `CLAUDE.md` documents the current behaviour.

### Step 1 (#102)

**Preloading**
- Only the next entry is prepared in full. The one after it is warmed: its URL and a 360° video's keyframes are fetched and a photo's bytes download, but nothing is decoded and no video element is made. Two entries in full would mean three video decoders and four decoded photos at a crossfade; a 72-megapixel photo is about 290 MB decoded.
- A show uses two `<video>` elements for its whole length, one playing and one sought ahead. They are made and `load()`-ed inside the click that opens the show, and `load()`-ed again while idle in every later click, tap or key of the viewer, which is what should let Safari play the later videos with sound.
- A 360° photo is loaded ahead but not decoded with `img.decode()`: the texture upload decodes it anyway, and that happens under black.
- A flat photo that loaded but whose `decode()` was refused is shown all the same, decoded as it is painted, as the gallery shows it. Only a photo that does not load at all fails.
- A video counts as prepared when it has a frame at its clip's start, or when the browser says it will load no more by itself (`suspend`), as an iPhone does before `play()`. Such a slide is black until it plays.
- A whole video is never sought to 0.
- Flat photos and videos load without CORS and 360° ones with it, as the gallery's viewers load them. Two URLs signed in the same second are the same string, so a show that asked for a flat photo in CORS mode would be answered from the copy the gallery cached without the header.
- A slide that failed while it was prepared ahead is tried once more at its turn, on a new URL, after the slide before it has gone. Three items in a row that cannot be loaded pause the show.
- A URL's age counts from when it was asked for. A playing video whose URL expires gets a new one at the same time: when it errors, when it waits 8 s for data on a URL older than 10 minutes, or when the show resumes on such a URL.

**Clock and transitions**
- A clip ends in the engine's own frame: it reads `currentTime` on every animation frame and pauses the video in the frame that reaches the end. `requestVideoFrameCallback` and `timeupdate` are not used. One reader of the clock cannot advance twice, and a display frame is as fine as a video frame callback.
- A hidden tab pauses the show, because animation frames stop there while a video would play on. Shown again, the show resumes by itself, unless the user had paused it.
- The user's steps (keys, buttons, swipe, a click on the progress bar) are cuts. Only an advance by the clock fades.
- A pause or a step during a fade finishes the fade at once. The clock, the camera path and the video stop exactly; a half-second dissolve does not stay on screen half done.
- When the next slide is not ready, the slide before it fades to black and the show waits there with the spinner. The picture on screen is never one entry's under another's counter and date.
- A crossfade is part of the incoming slide's time. A fade through black adds a quarter of a second after the outgoing slide. The first slide of a show fades in from black.
- A video that is paused or played from outside the page (a headset key, a phone call) pauses or resumes the show.

**The player**
- A swipe steps on flat slides only. On a 360° slide a drag looks around, so stepping there is the arrow keys and the bar.
- After a drag on a 360° photo the automatic turn goes on from where the viewer looked. A path or a 360° video's keyframes blend back, as in the gallery.
- A resume ends the 5 s hold after a drag at once. While the show is paused the hold does not run, so a paused viewer looks around for as long as they like.
- A browser that refuses to play a video with sound leaves the show paused on a Play button. Gallery play is always opened by a click, so this is rare; the show is never muted by itself.
- A lost WebGL context is a failed slide: the notice for 3 s, then the next entry.
- The info line is at the top left, apart from the bar, and stays when the bar hides. The button that hides it is in the bar.
- The bar also comes back for its 3 s on the viewer's own keys (a step, Space, M, C) and on Tab, not only on pointer movement: where a step led and whether the sound is on are shown there.
- A video's subtitles, which came after Steps 1 to 3, are shown in the show too: above the bar, clear of the map, and changed with C or with a captions button that the bar gets with the first video that has any.
- The progress bar is one bar with separators between the entries up to 100 entries; beyond that it is plain, and a click still lands on the entry under it. Home and End on it go to the first and last entry.
- "Play again" starts at the entry the show was opened on. The map's line starts at the lowest entry shown.
- Arrow keys do not repeat while held.
- The wake lock is given up after a minute on one slide that does not load, and asked for again when the tab is shown again.
- The field of view of a 360° keyframe is limited where the view is set (`SphereView.setFov`), not in `cameraPath.ts`.

**The corner map**
- The entries' dots are circles on one canvas, in the gallery's colours, and only the current entry is the gallery's green marker. A fly then moves one canvas instead of one element per item. The dots take no click and no focus.
- Leaflet's own keyboard handling is off on this map and the map is no stop for Tab, so the arrow keys step the show after a click on the map.

**A moving photo**

This part was changed during Step 2's testing and again after Step 3; it is the player's, so it is noted here.
- A flat photo never gets `will-change: transform` now, however it moves (`flatSlide` in `slides.ts`). Before, every flat slide that moved along a path got it, the automatic zoom's photos among them. A flat video that moves along a path keeps it. `slides.test.ts` checks that no photo gets it, moving or still, and that one left on its `<img>` is dropped.
- **The lines.** Straight dark lines, one screen pixel thin, crossed some photos in Chromium-based browsers, and never in Firefox. During Step 2's testing they crossed photos the automatic zoom moved: two vertical ones at about a quarter and three quarters of the width, sometimes a horizontal one. Without `will-change` they were gone there. After Step 3 they were back, without any `will-change`, on photos a camera path zooms in on, moving or still.
- **The cause** is the photo's HDR gain map (Ultra HDR): a small second picture in the JPEG, from which an HDR screen brightens the highlights. Many phones write one. With GPU rasterization, Chromium draws such a photo in pieces (`skia/ext/draw_gainmap_image.cc` and `geometry.cc`): in each tile it rasters, it cuts the photo at a whole pixel of the `<img>`'s own layout, up to one such pixel short of the tile's edge. Neighbouring tiles overlap by one screen pixel, which hides a cut that close to the edge. Where the transform enlarges the layout's pixels, the cut can lie further in. It then falls between two screen pixels, both pieces are antialiased there, and the black behind the photo shows through.
- The same picture without its gain map never showed a line, with `will-change` or without. Step 2 took the lines for the joins between the tiles of the photo's own compositor layer. That was wrong, and taking `will-change` away only made them rare at the automatic zoom's 1 to 1.12.
- **The larger layout.** A zoomed photo is now laid out larger than the stage, and its transform scales it back down (`layoutFactor` and `placement` in `zoom.ts`). Its width and height are the stage's times the smallest power of two that is no less than the zoom: a zoom of 1.4 is a layout of 200 % scaled by 0.7. The transform then never enlarges the layout's pixels, so every cut stays hidden, and a moving photo gets a new layout only as it passes a power of two. Its place and size on screen do not change.
  - Tailwind's base styles give every `<img>` a `max-width` of 100 %, which would undo the larger width without any error, so the `<img>` has `max-w-none`. jsdom has no layout to show that; `saved-slideshow.e2e.ts` measures it in a browser.
  - It is only for a photo without a compositor layer of its own: by its source, Safari rasters such a layer at its whole layout size. That is also why the layout is no larger than it has to be.
  - A video is drawn as one picture and stays as large as the stage.
- **The gallery** (`ZoomableImage`) had the lines too, on a photo zoomed in, and follows the same rule. A mouse drag and the wheel now move the photo without `will-change`, in the larger layout. While a finger, a pen or the quarter-second animation of a double click moves it, the photo keeps `will-change` and its box's size, so a line can still flash until it rests.
- **What is left.** The window's last row and column of pixels have no neighbouring tile over them, so the photo can be up to a third darker in that one pixel.
- **How it was checked.** A plain grey picture with a gain map at 30 random zooms from 1 to 16 showed lines in 25 to 29 of them before and in none after, in Chromium 148 at display scales of 1, 1.25, 1.5, 1.75, 2 and 3 and in Chrome 158 and Brave 159 at 1.5. Two photos of one real library that had shown the lines, drawn headless at the same window size and display scale, had the same lines in Chromium before, other ones in Brave, and none in either after. The picture is as sharp as before and up to a pixel closer to its exact place; Firefox 150 draws the same pixels with both layouts. All of it ran headless, where the lines need three things: GPU rasterization (`--enable-gpu --use-angle=gl-egl --ignore-gpu-blocklist --enable-gpu-rasterization` on the Linux machine used), a photo with a gain map, and a display scale set with `--force-device-scale-factor`, since Playwright's `deviceScaleFactor` is emulated and lays the page out differently.
- **What the larger layout costs:** nothing that showed. The numbers are frames a second, before and after, with a 12-megapixel photo.
  - On the GPU the show and the gallery ran at 60 both times, with every frame presented. A 50-megapixel photo did too, but for a rare late frame, before as after.
  - On Chromium's software rasteriser (SwiftShader), in a window of about 2500 × 1400 at a scale of 1.5, the show ran at 43.6 both times for a zoom from 1 to 1.12 (averages of six runs each), and at 28.5 and 29.3 for one from 1 to 4. The gallery's drag went from 35–37 to 38–50, and its wheel from 42 to 49.5. In a laptop's window at a scale of 1, all of it ran at 60.
  - Firefox played the show at 60 in a window of 1440 × 900. In the large one it ran at 54.3 and 54.5 for a zoom from 1 to 1.12, and at 48.5 and 48.6 for one from 1 to 4 (30 and 32 with the 50-megapixel photo).
- **Five variants** had been tried in Step 2, in the real player on the device that showed the lines. The `<img>` with `will-change` as it was, the same with the corner map and the bar hidden, and the same without the slide layer's inline opacity all showed them. The `<img>` without `will-change`, and the photo drawn once into a `<canvas>` that moved instead, did not. All five looked equally smooth.
- **Not the canvas.** A canvas version was built and measured, then dropped. In Chromium the first draw of a JPEG into a canvas decodes it again on the main thread, even after `img.decode()`, in the frame that makes the slide, which is the first frame of a crossfade. On an integrated Intel GPU that held up 1 to 3 frames for a 12-megapixel photo and 9 to 12 for a 48-megapixel one, while the outgoing photo stood still. The moving canvas was also 10 to 15 % softer in the part of the photo on screen; Firefox, which has no `imageSmoothingQuality`, drew it aliased; an animated PNG or WebP froze on its first frame; and a long zoom needed several canvases per photo.
- **What going without `will-change` costs.** Measured headless in Step 2, in Chromium 148 on an integrated Intel GPU and on its software rasteriser (SwiftShader) and in Firefox 150, with JPEGs of 12 and 48 megapixels, pixel ratios of 1, 1.5 and 3, and stages of 1600 × 900 and 390 × 844, the photo without `will-change` against with it:
  - A steady 5 s zoom on the GPU dropped no frame in any of them. It took about 55 to 60 ms a second more of the GPU process's time, and about 11 ms a second of raster work.
  - On SwiftShader with 8 cores it dropped no frame either, with the raster workers busy 0.8 to 1.5 cores at 1600 × 900 (about 0.15 at 390 × 844). Held to 2 cores with the main thread slowed 4×, it dropped one frame once, on the 48-megapixel photo.
  - The frame that makes the slide cost the same as with `will-change`: on the GPU no frame dropped for 12 megapixels and 1 to 2 for 48. Software raster decodes a 48-megapixel photo at its first paint either way, which takes 5 to 15 frames.
  - Every frame was as sharp as a still `<img>`. With `will-change`, Chromium's raster was erratic: from 0.62 to 1.76 times a still's mean squared gradient, as the raster scale jumped.
  - Firefox behaved the same with and without `will-change`. Either way it stalls when a new photo first scales up, for about 100 ms at 12 megapixels and 300 ms at 48, as it did before.
- Safari, phones and a real browser window were not measured. WebKit paints on the CPU, so there a photo without `will-change` is most likely painted again on every frame of the zoom; that is an inference, not a measurement ("Not yet tried on real devices" below).

**Outside the player**
- `listenVideoKeys` also prevents the default of the Space keyup after a keydown it handled: Firefox clicks a focused button on that keyup, which would toggle twice. This reaches every full-size player.
- `keepTabInside` leaves out controls inside a `[hidden]` box. The mini map keeps its corner buttons in one while it is hidden, and they were counted as the last control.
- When a show closes, the gallery drops the URLs it had cached: they have no age, and a long show outlives their 15 minutes.
- The types of an entry and of the settings are in `types/index.ts` under the stored names of Step 2 (`duration_s`, `clip_start_s`, `clip_end_s`, `sound`, `motion`; `photo_s`, `transition`, `auto_motion`, `video_sound`, `trail`). The player already honours them, though gallery play sets none.
- An E2E spec (`slideshow.e2e.ts`) plays a served trip in Chromium: the automatic zoom, Space, the advance by the clock, a video without controls to its end, and the return to the gallery by Escape and by back.

**Not yet tried on real devices**

Vitest runs the show on stubbed media and the E2E spec in desktop Chromium. These were not tried:
- Safari on an iPhone and a Mac: whether the second and third video of a show play with sound, whether a video sought ahead has a frame before `play()`, full screen and Escape there, and the wake lock in Low Power Mode.
- Firefox: Space with the focus on a bar button toggles once.
- Two 8K HEVC 360° videos in a row on a phone.
- A video longer than 15 minutes, and a show paused for longer than that on a video.
- The automatic zoom's look on a 72-megapixel photo, and how long black lasts before a 72-megapixel 360° photo.
- A trip of 2,000 located items on the corner map.
- The larger layout of a zoomed photo in a real window of the browser that showed the lines ("A moving photo" above): it was checked headless on that machine, with its GPU and display scale.
- A moving photo in Safari on an iPhone and a Mac and in Chrome on Android: whether the zoom stays smooth, and how warm the device gets, since there the photo is most likely painted again on every frame; and in Chrome on Android, whether lines flash while two fingers zoom a photo in the gallery.

### Step 2 (#103)

**Schema and routes**
- The migration is `000019_slideshows`, not 18: #98's derivatives took 18. Its tables, checks, keys and indexes are the ones above.
- A slideshow's summary (the list's rows) is `{id, album_id, name, owner_id, owner_name, is_author, can_delete, entry_count, length_s, created_at, updated_at}`: `entry_count` instead of `entries`, which names the entries themselves in `GET /api/slideshows/{id}`. `length_s` is rounded to the millisecond in SQL, and a clip is cut to the video's `duration_sec` where that is known. `photo_s` and an entry's `duration_s`, stored as `REAL`, are read as float32, so 2.3 goes out as 2.3 and not as 2.299999952.
- `GET /api/slideshows/{id}` adds `album_name`, and each entry carries its item as a nested `item` object rather than as fields beside its own, with `id` and `gps_confidence` too (the corner map colours a dot by it). It reads the summary and the entries in one `REPEATABLE READ`, read-only transaction, so they agree.
- `GET /api/slideshows/{id}?include=tile` adds each item's #98 tile (`PresignGetTile`, the URL a grid gets; `null` until made, and when the signature fails, which is logged). The editor asks for it, for the strip; the player does not. Any other `include` is 400. There are still no URLs of originals or previews: the player asks for each entry's as it needs it.
- `GET /api/albums` gives each album's `slideshow_count`, for the card's "Slideshows (N)".
- **Making one.** The query takes the Map's filters through `validateMediaFilters` (dates, media types, `owner`, `has_location`); `trip_id` or `album_id` in the query is 400, since the album is the path's and a trip goes in the body. The body is strict JSON of at most 16 KiB. The selection is counted twice: once without locks, so an album of 50,000 items is refused before anything is locked, then again in the statement that stores the entries (`slideshowSelectionInsertSQL`), which locks the album's rows (`FOR KEY SHARE`, in `media_id` order) and stores nothing past 1,000, so the refusal can come from either count with the same reason. Making one runs again on a deadlock or a foreign key violation, as a save does; after the third attempt, whichever of the two it failed on, it is 409 "The album's items changed while the slideshow was made. Try again." The answer is 201 with the slideshow as `GET` returns it, without tiles.
- **A save.** Every top-level key is required and none may be null. A save may leave no entries: the list then says "No entries", and the view offers the author Edit. The bounds the plan left open: a clip's start 0 to 86,400 s and its end above 0 and at most 86,400 s, and at least 0.5 s after the start, or after 0 without one, since the player and `length_s` start such a clip at 0 ("entry 3: a clip must end at least 0.5 seconds after it starts"; the table's check passes an end alone, so only the server holds it); keyframes `x` and `y` 0–1, `zoom` 1–16, `yaw` within ±4π, `pitch` within ±π/2, `fov` 30–110, `t` 0–86,400 and strictly ascending, and on a photo at most 1 (a fraction of its slide). A refusal names the entry, counted from 1 ("entry 3: duration_s must be 0.5 to 600 seconds"); too many entries reads "a slideshow holds at most 1,000 entries". A camera path is stored as marshalled again from the checked keyframes, never as the bytes sent.
- After the slideshow's row, a save locks the listed items' `album_media` rows (`FOR KEY SHARE`, in a fixed order) before it checks and replaces the entries, so none of them can leave during the save, and a removal that starts later waits for the commit. A removal already under way can still deadlock with a save or a create: removing items deletes `album_media` rows in the order its scan meets them, and removing a member or the album deletes their `album_media` rows before the slideshows its cascade from `album_members` reaches next, while a save goes from its slideshow to `album_media`. A slideshow's delete can deadlock with a removal of items or of a member, because its cascade takes the entries by position and theirs item by item. Whichever side Postgres aborts runs again: a save or a create through `retrySlideshowTx`, a delete through `retryOnDeadlock` (`SlideshowHandler.Delete`), and the removals through `AlbumHandler.execRemoval`, which wraps their one statement in `retryOnDeadlock`. The delete and the removals are one statement each, so an aborted run changed nothing, and a retry deletes once and answers with the right count or status. Each deadlock costs about a second, Postgres's `deadlock_timeout`.
- Both 409s of a save are JSON: `{"error":"stale_version","version":N}` (the stored version) and `{"error":"items_changed"}`, which comes only after 3 attempts that each failed on a deadlock or a foreign key violation, in any mix. Other refusals stay plain text.
- A save and a create retry through `retrySlideshowTx` (a deadlock or a foreign key violation, 3 attempts in all). `retryOnDeadlock`, which takes a deadlock alone, now serves more than the capture time routes: the album routes' removals and a slideshow's delete use it too. Its constant is now `deadlockAttempts` (still 3), and each caller names its area in the log ("media: set taken_at", "albums: remove media", "slideshows: delete"); nothing changed for the capture time routes.
- Making, saving without some entries and deleting a slideshow are logged at Info.

**The pages**
- `SlideshowView` hosts a saved slideshow on the Albums page and from a link. It mounts the player or the editor only once `GET /api/slideshows/{id}` has answered. Until then a shell ("Loading slideshow…", Close) holds the view's history entry, its keys and the focus, and the player or the editor takes the entry over in the commit that closes the shell. The shell takes the focus in a passive effect, not a layout effect: opened from a dialog that closes in the same commit, the dialog's focus trap still takes the focus back during the layout phase. A 404, or a slideshow of another album than the URL names, closes the view with the reason above the albums.
- The view's URL is the mode it was opened in. The author of an empty slideshow gets Edit, which turns the view into the editor and its URL into the edit URL, through the loading shell, so the editor mounts once, on the slideshow fetched again with its tiles; someone else opening an edit link gets the player on the play URL.
- "New slideshow…" opens its dialog over the list rather than in place of it. The list's dialog gives the focus back to the card's "Slideshows (N)" when it closes (Radix has no trigger to return it to), and so does the view.
- A slideshow made from the list opens only while the list is still open on its album. One the new slideshow's dialog hands over after the list closed opens nothing over what the user went on to (the album's grid, another dialog): the albums are reloaded for the count, and the Albums page says where it is in a status line, until a list of slideshows is opened again.
- The Albums page reloads its albums when a slideshow view closes, not after each autosave.
- The Trips page's "Make a slideshow…" opens the editor without a URL: the slideshow is in an album, and the Trips page has no URL for it. A slideshow finished while something else is open over the list (a trip's grid, the Checks view, a dialog, another slideshow) is only announced, since an editor opened under a dialog or over another view would fight it for the keys and the focus. The notice says where to find the slideshow again. A refusal after the trip was added says that its items are in the album now, with the server's reason; the picker's description names the trip.
- Before the album picker opens, "Make a slideshow…" checks the card's own count: a trip without items, or with more than 1,000, is refused at once in a notice that names the trip (the latter ending in the server's "A slideshow holds at most 1,000."), so no album is made and nothing is added; a count gone stale since the list loaded still gets the server's 409. The slideshow is named after the trip, trimmed and cut to 200 code points, else after the album, settled before any request: a trip's name has no length limit and may be spaces only, and the server would refuse such a name only after the add.
- The leave and remove confirmations group their counts ("Your 1,000 items"), and say "items" or "slideshows" without a number when that count failed. Counting a removed member's items lists the whole album (`listMedia` with `album_id`), so on a large album the confirmation comes after a few requests, the button busy meanwhile.

**The editor's model and saving**
- The model (`src/lib/slideshowEdit.ts`) is a reducer outside React. An action that changes nothing returns the same state, so it makes no render and no undo step. `setDuration`, `setClip`, `setSettings` and `rename` take a `coalesce` key, so typing a name or dragging a clip handle is one undo step. Each drag of a clip handle gets a key of its own from a counter outside the component, so two drags are two undo steps even when the clip editor was mounted again between them (the player opening over the editor unmounts the stage). `setTiles` puts new tile URLs into the doc and its history without an undo step or a save.
- Undo and redo keep the selected entries that still exist. When the active entry is gone, the first selected entry still there becomes active, else the entry now at its old position, so undoing an add keeps the author's place in the strip.
- Moving a selection with gaps closes it up, as a file manager does: for A B C D E with B and D selected, earlier gives B D A C E and later gives A C E B D. A drag leaves the dragged entries selected, and Sort by time keeps the selection, in the new strip order. Added entries are selected and the first of them in strip order is active; by time, an undated entry already in the show counts as later than any time, and times compare to the microsecond, as the server sorts them. A removal makes the entry after it active.
- `toSaveInput` trims the name, sends explicit nulls, and nulls a field the item's kind does not take (a duration on a video, a clip or sound on a photo), so no state of the editor makes a body the server refuses for that.
- `earliestClipEnd` and `latestClipStart` give a clip gap the server accepts: in floating point 2.3 − 1.8 is 0.4999…, which it refuses. The clip editor clamps with them. `clipProblem`, like the server, measures an end without a start from 0, so an end alone is at least 0.5 s: `earliestClipEnd(0)` is that end, and an end below 0.5 s has no start that makes a clip.
- `dropMedia` also removes undo and redo steps that no longer change anything once the items are gone, so an undo never does nothing visible. `reset` goes on with the counter of entry keys rather than starting it again, so nothing the screen keeps by key mixes a new entry up with an old one.
- `useAutosave` decides whether there is something to save by content (`sameContent`: the trimmed name, the settings, each entry's stored fields), not by object identity: an undo back to what is stored, or a name that differs only in surrounding spaces, sends nothing.
- It refuses an empty or over-long name itself, without a request; the next change saves as usual.
- `reset` takes the slideshow loaded again, not only its version, so the hook knows exactly what is stored whatever order the reload's two calls run in.
- An `items_changed` 409 is sent again after the usual second, twice in a row at most; the third is a failure. `flush` sends it again at once.
- The hook reads its `version` only when it mounts and follows each save after that. Once it unmounts it sends nothing more and reports nothing; a save in flight is not aborted.

**The editor's screen**
- The editor's own pure parts are in `editor/clip.ts`, `editor/strip.ts` and `editor/editorText.ts`, beside the model rather than in it.
- Back has already left the editor's history entry when its close runs, and the close may wait for a save or ask. So the editor uses `useCloseOnBack(closeOnBack, !entryTaken, url)`, and when the author stays it takes a new entry, so back closes it later.
- Close, Escape and back wait for anything not stored, not only a change waiting or in flight: `flush` tries a failed save once more, and `confirm` asks only when the changes still cannot be stored. A close still waiting when the editor goes (its host closed it meanwhile) neither asks nor calls `onClose`.
- Space goes to the stage's video except in the strip, where it ticks an entry, and on a button, link, option or slider, which it works; M goes to the video everywhere but in a text field. The player takes Space even on its own buttons; an editor has too many buttons for that. `listenVideoKeys` does not pass the key to its callbacks, so a capture listener added just before it notes which key it was.
- The stage's URL cache (by media ID, 10 minutes) decides only whether the server is asked as an entry is shown. An entry shown from the cache keeps those URLs while it stays on the stage, as a fetched entry does, so the cache running out never reloads the entry on screen.
- A key in the strip, or a drop, moves the focus to the active tile only when its action changes the editor's state (`dispatchWithFocus` asks the reducer first, and the wish lasts one commit). After an arrow at an end, or Delete with nothing selected, the focus stays where the author takes it next, and no later render pulls it into the strip, where a Backspace meant for the name would remove an entry.
- A press the strip never heard released is dropped, and a drag it began ends where it began: on a release off the strip (only a drag captures the pointer), on the mouse pressing again off the strip (a release outside the browser's window), on the window losing the focus, and on a mouse moving over the strip with no button held; the mouse's next press on the strip is taken as a new one. So a press that starts off the strip and is dragged over it never moves an entry pressed before.
- The panel's duration field is for the photos selected when it was typed in. A selection that takes in another photo starts it afresh (`CommitField`'s `resetKey`, a round raised only then), so a time is never stored for a photo it was not typed for. One that only loses photos, unselected or dropped by a save, keeps the text, which is still for the photos left. The field is never mounted again, so it keeps the focus, and an Escape there stays the field's. For photos of different times ("Mixed") an empty field puts them all on the slideshow's default once the author typed in it, or on Enter; tabbing through changes nothing.
- The header's button is "Play slideshow", not "Play", beside the clip editor's "Play video" and "Play clip". Its label shows from `sm` up and is for screen readers only below.
- The save status reads "Saving…" both while a change waits for its second and while it is sent, and "Not saved" during a conflict, beside the banner.
- Set start (I) at or past the clip's end lets the end go, so the clip runs to the end of the video; Set end (O) at or before the start lets the start go. A clip dragged or typed out to the whole video is stored as no clip: a start of 0 becomes null, and so does an end within a twentieth of a second (half a tenth) of the video's length, or past it. A handle lands on a tenth, so on a video of 12.345 s dragging to the far right, nudging to the last tenth, End and typing the End field's placeholder ("12.3") all store no end.
- The Add items dialog places items where their capture time fits by default when the show is in time order, else after the selection; the first choice reads "At the end" when nothing is selected. It also has Pick all and Clear picks, keeps picks a filter hides, shows 200 tiles at a time with Show more, and adds the picked items in capture order.
- The Settings section repeats the Name field of the header; both rename with the same undo step. The sound choice reads "The slideshow's default (with sound)" or "(muted)".
- Layout: on a phone held upright one scrolling column, the stage at 38vh (at least 192 px) with the clip editor under it, then the panel; held sideways (`short:`) the same, with the stage at 70vh; from `sm` the stage beside a 320 px panel. The toolbar and the strip stay at the bottom, and on a phone the save status has a row of its own under the header.
- The stage shows a 360° entry as the player does, through the same slide code (`createSlide`): a sphere at the item's default view or at the start of the entry's own path, without the automatic turn (the slide is made as for reduced motion). A 360° photo's texture is its 2048 px preview, else the original. A 360° video's element is the stage's own, kept out of the document like the player's, and is the sphere's texture; its view follows the entry's path, else the item's keyframes, at its `currentTime`. The author can drag to look around, and a drag stores nothing. Step 3 draws every kind of entry through the slide (`useStageSlide`, which replaced Step 2's `useSphereSlide`), and its camera path buttons store the view on the stage ("Step 3 (#104)" below).
- A dragged view holds while the video is paused, until it plays or is sought. A seek while paused puts the view on the path at the new time at once, so the paused stage shows what the show plays there. That holds after a press on the sphere too: the sphere counts every press as a look, and no look time passes while paused, so the hold a press started would otherwise never run out. In Step 2 a tap also played and paused the video; Step 3 took that off the stage. While the video plays, a seek leaves a hold to run out, as in the show.
- The sphere is kept while what it reads (the item's id, type and default view) stays the same, compared by value. In Step 2 the entry's path was among them; since Step 3 a new path goes to the same slide (`SlideEdit.setPath`). A renewed tile copies the item in the doc and its undo steps, and making the sphere again there would make a new WebGL context and lose the view the author dragged to.
- Without WebGL, or once the context is lost, the stage shows `WebGLNotice`; a 360° video's clip editor still works then. Only one context exists, and it is given up while the player is open over the editor.
- In a phone's scrolling column, held either way, a vertical swipe on the sphere scrolls the column, and a drag that starts sideways turns the view. OrbitControls puts `touch-action: none` on its canvas inline, and held sideways the 70vh stage is taller than what the column shows, so nothing under it could be reached by touch; `SPHERE_STAGE` sets `pan-y !important` on the canvas instead. From `sm` on the canvas keeps every touch.
- A tile's length never breaks over two lines ("19.7 s"): the marks beside it (360°, a clip, an own path) move up a row on a narrow tile.
- With 1,000 entries: the strip's tiles are memoised and only those near the viewport render; the "In show" counts are worked out only while the Add items dialog is open; the time order and the count are memoised on the entries, so typing the name does not count them again.

**Not yet tried on real devices**

Vitest runs the editor in jsdom, and the E2E spec makes, reorders and plays a slideshow in desktop Chromium. These were not tried:
- The strip's long-press drag, its auto-scroll and its handling of `touchmove` in Safari on an iPhone and in Chrome on Android.
- The editor's layout on a 360 px phone.
- A slideshow opened from a link or the list whose first entry is a video with sound, in Safari: the player mounts after `GET /api/slideshows/{id}` answers, not inside the click, so the video elements are not `load()`-ed in a gesture and the show may start paused on its Play button. Later clicks bless them.
- The editor's 360° stage in Safari and Firefox: the first frame of a 360° video kept out of the document with `preload` auto, and the frames shown while a paused 360° video is scrubbed.
- On a phone, `touch-action: pan-y` on the sphere: a vertical swipe scrolls the column, a drag that starts sideways turns the view and can then tilt it, and a two-finger pinch still zooms the sphere.

### Step 3 (#104)

**The stage**
- Every entry is drawn by the player's own slide now, a flat one as well as a 360° one (`useStageSlide`, which replaced `useSphereSlide`, on `createSlide`). A flat photo's `<img>` and a video's `<video>` are made outside React, as the player makes them, and loaded in the player's request mode. The slide is made as for reduced motion, so nothing moves on the stage by itself: the automatic zoom and turn are the show's. It is drawn on every animation frame, paused or not, for a photo as for a 360° entry. No photo gets `will-change` on the stage either.
- The slide has an edit API that the player never calls (`SlideEdit` in `contracts.ts`, every slide's `edit`). `view()` reads the view a keyframe would store, `look()` holds a view as a drag does, `setPath()` gives the same slide another path, so a 360° entry keeps its WebGL context, and `release()` ends a look. Without a look, `view()` gives the path's view as stored, not as the stage's clamp draws it, so a store without a drag keeps the path's numbers exactly.
- **Gestures and keys never change the slideshow.** A drag, the wheel, a pinch or a key only moves the view on the stage, as a look. Only the camera path's buttons store a view. A look ends when the video plays (a 360° view blends back over a second, a flat one goes back at once), on a seek while the clock stands still, on a Go to, and on a new path (a store's, an undo's).
- **The preview's shape.** The design's switch is four radio buttons under the stage ("Preview on"): "Your screen", the default, then 16:9, 4:3 and 9:16. "Your screen" is the author's screen as it is held now (`screenAspect`). Browsers report the screen's size turned with it, except Safari on an iPhone, so where the orientation API says otherwise the two sides swap. A screen of no size gives way to the window's size, and that to 16:9.
- The frame is the largest rectangle of the shape that fits the picture's box. It is sized before the slide's first frame and again whenever the box or the window changes size. The box is grey and the frame has a light edge, so the shape shows also where a picture's own black bars meet it. The shape is the editor's state: kept across entries and while the player is open, never stored, and each editor starts on "Your screen".
- **No tap-to-play.** A tap or a click on the stage plays nothing. A video plays only by Space, the clip editor's buttons and its timeline. In Step 2 a tap played and paused a 360° video.
- A flat video takes no gestures or keys while it plays, since its next frame would put it back on its path; the hint then says "Pause the video to frame it." A 360° video keeps its drag and the frame's keys while it plays, and the view goes back to the path as in the show.
- A 360° video without a path of its own is drawn once its keyframes are in or have failed (then in its default view), so it never shows the default view first and jumps. Once drawn, it stays drawn.
- The editor reads the item's own keyframes, not the stage (`useItemKeyframes`): one request per item, kept while the editor is open, also for an entry with a path of its own. A failed request is said in the panel with Try again. In Step 2 the stage played the default view without saying so.
- A video the browser cannot decode shows `VideoDecodeNotice` rather than "Loading…".

**Keys and the playhead**
- The frame is a tab stop: a group named after the item, with the role description "camera view" and the row's hint as its description. On a flat entry the arrows pan by a tenth of the frame (with Shift, by half), and + and − zoom by a quarter, up to 16. On a 360° entry the arrows turn by 5° (with Shift, 20°), and + and − narrow and widen the field of view by a tenth. A key with Ctrl, Cmd or Alt is the editor's.
- A flat frame of no size (a window too short to give the box any height) leaves its keys to the page: a flat view needs a size, and a key would drop the framing without a sign of it.
- Escape during a flat drag or pinch that has moved puts back the view from before it, and the editor stays open.
- Space on a photo's frame does nothing, and the browser does not scroll the column under it either. On a video's frame Space plays and pauses the video, as it does everywhere but in the strip and on a control.
- A photo's playhead is a slider under the stage ("Playhead", said as "2.5 s of 5 s"). The stage draws the photo's path at the playhead and never plays it. The slider's steps are about a tenth of a second, a whole number of them, so its far end is always the photo's end. With steps of a tenth of a second, the slider of a photo of 2.37 s would stop at 2.3 s, and the keyframe at the end could not be replaced from it.
- A video's playhead is a slider of the clip editor's own, before the clip's handles; until #104 it was hidden from screen readers. The arrows move it by a tenth, onto a tenth as a handle lands (with Shift, by a second), Home and End take it to the ends of the clip, and Space plays and pauses, once for a held key. While the video plays, an arrow steps from where it is at the press, not from the last `timeupdate`.
- The slider's spoken value (`aria-valuenow`, `aria-valuetext`) holds while the video plays. A playing video's time changes about four times a second, and a screen reader reads out every change of the focused slider over the video's sound. It changes on the clip editor's own seeks (the slider's keys, the timeline, a handle), and says where the video is when the slider takes the focus.
- The timeline follows the pointer now: a press seeks there, and the video follows the pointer until it lets go.
- The clip editor is a group named "Clip", so its Set start and Set end are told from the camera path's Set start view and Set end view.

**Storing**
- Set start view and Set end view store at the start and the end of the entry: 0 and 1 on a photo, a video's clip (its start, else 0; its end, else the video's length). Set end view waits until that end is known. The middle button reads "Add keyframe", or "Replace keyframe" while the playhead is on a keyframe. While a video plays, its name and the refusals under the row hold what they said when it started: the playhead moves about four times a second, and a name that flipped as it passed a keyframe would be read out again on the focused button. A press still stores where the video is, and says why when that refuses it.
- A store within 0.05 s of a keyframe (`KEYFRAME_TOLERANCE_S`, in seconds of the slide, so a share of a photo's time) replaces that keyframe's view and keeps its time. A keyframe stored again and again then never creeps along. Any other store puts a keyframe in at its time. A path of 32 keyframes refuses a store that would add one.
- A store moves the playhead to the keyframe's time and pauses a video there, so the stage shows the view as stored. A store, an Update, a Delete, Clear path and the copy are one undo step each, never merged with the next.
- **The first store on a 360° video without a path of its own** starts from the video's keyframes within the clip (`basePath`), so it changes the motion only where the author stored. Where the video has keyframes before the clip's start, the copy adds the view they give at the start, and likewise at the end once the end is known, unless a copied keyframe lies within 0.05 s of it. The status line says so: "Keyframe added at 0:02.0. The path starts from the video's keyframes: 4 keyframes.", and the same of a store that replaced one of them. When the clip holds more of them than a path does, the path starts with the new keyframe alone, and the line says that. When they make a full path of exactly 32, a store that would add one is refused with a sentence of its own: "The video's keyframes within the clip make a full path of 32. Press Own path for this entry, then update or delete one." The entry has no keyframe of its own to update or delete until the copy gives it some.
- Update gives a keyframe the view on the stage and keeps its time. Go to and Update bring the stage into sight, since in a phone's column the list is below it. Delete leaves the playhead where it is; with no keyframe left, the entry plays the default motion again. Own path for this entry copies the video's keyframes within the clip, as the first store does, and goes to the clip's start.
- A video keyframe outside the clip stays when the clip changes, and the list marks it "outside the clip": the show never reaches it. The read-only list of the video's keyframes marks them the same way, to show what a copy leaves out. The row's buttons say it in their names too ("Go to keyframe 1 of 3, at 0:01.0, outside the clip"), since a screen reader going from button to button never reads the mark.
- **A press refused at the press.** A store reads the playhead and the view when it is pressed, not when its button was rendered, since a video plays on between renders. A button its render refused is `aria-disabled`, with why on the line under the row, and does nothing. A press that the stage refuses (a picture lost since the render, a full path's Replace pressed after the video played off that keyframe) stores nothing, and the status line says why.
- **A picture that cannot be loaded** refuses the stores with its own sentence, "Could not load this picture.", not "The picture is still loading." That is a photo that did not load, a video that never loaded a frame and that the browser refused, and an entry whose URLs could not be had. Go to and Update in the Keyframes section say the same.
- The refusals come in one order: no 360° view or a picture that cannot be loaded, then the video's keyframes loading or failed, then the picture still loading, then the video's end not known (Set end view alone), then a full path.
- A keyframe keeps the view's numbers unrounded; a 360° one's yaw is brought within −π to π. The editor holds a path to the server's rules before it stores it (`pathProblem`, in `setMotion`), so a save never sends one the server refuses.

**The Keyframes section and the status line**
- The panel's Keyframes section is the active entry's, whatever is selected, with "Entry 3, on the stage." when the selection is not exactly that entry. Its sentence says what the entry plays: its path's keyframes, or without one what the show plays (the automatic zoom or turn, the video's keyframes, the item's default view). While a store would start a path from nothing, a line under it says how to make one.
- Each keyframe's row has its time, Go to, Update and Delete. A video's time reads as the clip editor writes it ("0:02.5"), a photo's as seconds of its slide ("2.5 s"), and two neighbours that would read alike both get hundredths. The buttons are named by position and time ("Go to keyframe 2 of 3, at 0:02.5"), so no two share a name.
- The focus never falls to `<body>`. After Delete it goes to the next row's Delete (after the last row, the row before; after the only one, the heading), after Clear path to the heading, and after Own path for this entry to the first row's Go to. Any other change that takes the focused control away (an undo, a redo, another entry) sends it to the heading.
- Undo and redo say a camera path change of the entry on the stage, with the path it leaves ("Undone: a camera path change. This entry's path: 3 keyframes."), by the header's buttons and by the keys. When the step shows another entry, nothing is said of a path, and other steps stay silent.
- The same sentence twice in a row is read again: the second gets a no-break space, so the status line's text changes.
- The settings' Automatic motion now says it applies "where an entry has no camera path of its own". A tile in the strip says "own camera path" only for a path of the entry's own kind.

**Layout and focus**
- Under the picture are a photo's playhead or a video's clip editor, then the camera path's row: the hint, the three store buttons and the preview's shape. Every control there and in the Keyframes section is 44 px on touch, the labels of the preview's shapes both ways.
- From `sm` on, the picture's box keeps at least 12rem (`MEDIA_BOX`'s `min-h-48`), and the Preview column scrolls (`PREVIEW_COLUMN`) when the box and the controls under it do not fit. A phone's column, held either way, scrolls as a whole, as before.
- On a phone, a swipe that starts on a flat frame pans the picture and never scrolls the column (`touch-none`): the frame takes every touch, as a drag and a pinch need. The grey around the frame and the controls still scroll it. A 360° frame keeps Step 2's rule: a vertical swipe scrolls, a sideways drag turns.
- When an undo, a redo or a save shows another entry, or a box gives way to the picture, a focus that was on the stage goes to the new stage's frame, else to the box's Try again, else to the box itself. A focus elsewhere is never moved.

**URLs**
- Each entry shown asks for its item's URLs unless the cache has them from the last ten minutes. It keeps the URLs it was shown with until another entry is shown or the player covers the stage. So another entry of the same item (a duplicate) and the entry on show when the player closes are shown anew, on URLs at most ten minutes old.
- An earlier request that answers after a later one never replaces the later one's URLs in the cache.
- A request's answer belongs to the showing of the entry that made it. An entry that comes back before the next entry's URLs have come is shown anew too, on the cache's URLs if they are at most ten minutes old and else on new ones, never on those of its last showing. An entry drawn on the cache's URLs keeps them when its own request answers later, or fails.
- The picture's Try again asks the server for new URLs: those it could not be loaded from may have run out.

**The format and the save**
- Pitch now interpolates linearly (`lerpPitch` in `cameraPath.ts`), in the player, `Video360` and the stage alike. Along the shorter arc, which yaw still takes, a path from one pole to the other went the long way round, through the back of the sphere. Elsewhere the two agree, and the arc's own arithmetic is kept there, so stored keyframes play as before.
- An autosave at the caps (1,000 entries of 32 keyframes each) is about 3.4 MB: 3.25 MB with flat keyframes and 3.41 MB with 360° ones, within the 4 MiB limit. The plan said about 2 MB.
- The editor never writes an item's own keyframes or view settings (`api.replaceKeyframes`, `api.updateViewSettings`): an entry's path belongs to the slideshow.

**Left as they are**
- Escape during a 360° drag closes the editor, as it did before #104. The drag is the sphere's own (OrbitControls), and only a flat drag's Escape puts the view back.
- A video kept on the stage keeps its URL past its 15 minutes, as Step 2 decided, so a seek past what the browser has loaded may then fail. Showing another entry and coming back shows it on URLs at most ten minutes old.

**Not yet tried on real devices**

Vitest runs the editor in jsdom, with the frame's size stubbed, and the E2E spec stores a photo's start and end views in desktop Chromium, zooming with the mouse wheel. These were not tried:
- A pinch on a phone: on a flat frame, and on the sphere in the scrolling column.
- Safari on an iPhone and a Mac: the gestures, the frame's keys, and "Your screen" with the phone held each way.
- A trackpad's pinch, which browsers send as a wheel with Ctrl held, and which zooms faster than a mouse's wheel.
- A phone held sideways (`short:`). The 70vh box alone is taller than what the column shows between the header and the toolbar and strip, so the frame and the row of store buttons are never in sight together, as Step 2 accepted for the clip editor. The author frames the picture, then scrolls to the row; a store moves the playhead to its keyframe, which leaves the stored view on the frame.
