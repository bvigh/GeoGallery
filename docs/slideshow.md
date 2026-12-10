# Slideshows — design

Status: designed on 2026-11-22; its questions were settled on 2026-11-30. Step 1 (#102) is built, and "Implementation notes" at the end lists where its code differs from this plan. Steps 2 to 4 are designed and not built. It designs #55 ("Trip video"), whose issue asks what that should be: an automatic slideshow of a trip, an exported MP4, or something to edit and share. The answer here is a slideshow that plays in the browser, is kept in an album, is edited by one member and is watched by every member. An exported video file is left for later ("Later"). "Decisions" holds what was decided, and no question is left open.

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

### Schema — `000018_slideshows.up.sql`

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
  - An entry whose item has left the album is dropped and counted in `dropped`. An item that leaves during the save (a foreign key violation) is 409 too, and the editor saves again.
  - Removing an item from the album cascades into the entries while the PUT replaces them, so the two can deadlock. The PUT runs again on a deadlock (`retryOnDeadlock`, 3 attempts), as the capture time routes do.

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

The format comes from Step 1 and the `motion` column from Step 2. This step adds the editing.

- **A flat photo or video.** The stage shows the entry at the shape of the author's screen. Dragging pans, and the mouse wheel or a pinch zooms, with `ZoomableImage`'s gestures. **Set start** and **Set end** store the view as the first and last keyframe, the usual pan and zoom. **Add keyframe** stores one at the time under the playhead. A switch previews the path on a 16:9, a 4:3 or an upright 9:16 screen, since the path keeps its centre and zoom on every shape.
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
- The schema: an entry of an item that is not in its album is refused, and so is an entry whose album is not its slideshow's. Each cascade: an item removed from the album, the media deleted, a member leaving (their slideshows go, and their items leave other members' slideshows), the album deleted. Migration 18 up, down and up again.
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

**E2E**
- Alice makes a slideshow in the album she shares with Bob and reorders two entries.
- Bob plays it from its link, and Space pauses it; he has no Edit button.
- The slideshow is removed in a `finally`.

## Phases (one PR each)

1. **Step 1, gallery play and the player** (#102, M). No backend change. Built.
2. **Step 2, saved slideshows** (#103, L): the migration, the routes, the Albums and Trips pages, and the editor without camera paths. It needs #98's tiles for the strip and the item picker: without them, the strip would load originals.
3. **Step 3, camera paths in the editor** (#104, M).
4. **Step 4, music** (#105, M).

## Known effects and risks

- An item that leaves the album takes its entries with it, and the author's edits on them go too. Nothing tells the author, and adding the item to the album again does not bring them back.
- A member who leaves, or is removed, takes their slideshows away from everyone.
- A 360° video seeks slowly: an 8K HEVC clip that starts mid-file can take a second or two. Preloading hides that only when the slide before it lasts long enough.
- A phone may not manage two 8K decoders at once, the playing video and the next one being sought. The player therefore only seeks the next video and never plays it ahead of time.
- The map's line joins entries in show order, so two members' photos taken at the same time in different places draw jumps. The `trail` setting turns the line off.
- An autosave sends the whole slideshow: about 20 KB for 100 entries without paths, and up to about 2 MB at the caps (1,000 entries of 32 keyframes each).

## Issues

#55 ("Trip video") is the parent, and the four steps are its sub-issues:

- #102: Step 1, play a trip or album gallery as a slideshow. Built.
- #103: Step 2, saved slideshows in albums, with an editor. It needs #98's tiles.
- #104: Step 3, pan and zoom keyframes in the editor.
- #105: Step 4, background music.

## Implementation notes

Where the code of Step 1 differs from or adds to the plan above. `CLAUDE.md` documents the current behaviour.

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
- The bar also comes back for its 3 s on the viewer's own keys (a step, Space, M) and on Tab, not only on pointer movement: where a step led and whether the sound is on are shown there.
- The progress bar is one bar with separators between the entries up to 100 entries; beyond that it is plain, and a click still lands on the entry under it. Home and End on it go to the first and last entry.
- "Play again" starts at the entry the show was opened on. The map's line starts at the lowest entry shown.
- Arrow keys do not repeat while held.
- The wake lock is given up after a minute on one slide that does not load, and asked for again when the tab is shown again.
- The field of view of a 360° keyframe is limited where the view is set (`SphereView.setFov`), not in `cameraPath.ts`.

**The corner map**
- The entries' dots are circles on one canvas, in the gallery's colours, and only the current entry is the gallery's green marker. A fly then moves one canvas instead of one element per item. The dots take no click and no focus.
- Leaflet's own keyboard handling is off on this map and the map is no stop for Tab, so the arrow keys step the show after a click on the map.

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
