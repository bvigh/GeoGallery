# GeoGallery roadmap

As of 2026-11-22. This replaces the phase list in `PRD.md`. Every item has a GitHub issue, under a milestone of the same name. The issue holds the details; this page holds the order and the reasons for it. Items marked **design** need a short design note (like `docs/sharing-albums.md`) before they can be estimated.

Sizes: **XS** < 2 h, **S** ≤ 1 day, **M** 2–4 days, **L** a week or more.

## Where the PRD phases stand

- **Phase 1 (MLP):** done.
- **Phase 2 (sharing with friends):** done, beyond its scope: invite-only OIDC instead of a shared password, albums with members instead of a read-only view, a layout that works on phones.
- **Phase 3 (public release):** partly done. Marker clustering and cursor pagination (#36) are in. The rest is under "Public release" below.
- **Phase 4 (hosted multi-user):** multi-tenancy and social login (through the IdP) are done. Billing is not planned.
- **F6.R1 (trip GPS track overlay):** not built; it is #32.

## Ranking rules

1. Bugs that get in the way of daily use come first. They are cheap.
2. Metadata correctness next. It is PRD priority 1, and a wrong time or place spreads into trips, interpolation and the game.
3. Then browsing (PRD priority 2), then the game (priority 3).
4. New social features after that.
5. Heavy media processing last, each with a design note first.

## M1: Papercuts

Mostly frontend. Small enough to ship as two or three bundled PRs.

| Issue | Item | Size |
|---|---|---|
| #11 | Keep the current-item (green) marker above the other markers | XS |
| #12 | Escape in the album dialog closes the whole trip gallery | S |
| #13 | Space does not toggle a video after clicking play or pause | S |
| #14 | Toggle mute with the M key | XS |
| #15 | Open the 360° view and keyframe editor from the Trips and Albums galleries | S |
| #16 | Open the Game's guess map on the region of the filtered media | S |
| #17 | Highlight the last viewed trip or album | S |
| #18 | Jump to a position or date inside a trip or album gallery | S |
| #19 | Filter panel: "Select all matching" and "Clear" | S |
| #20 | Integration test: a manual location re-places nearby interpolated items | XS |
| #21 | Fix `npm run lint` | S |

#20 answers an open question. Setting a location by hand does move nearby items, by design. The new manual track point re-places every interpolated item of the owner within `GPS_MATCH_WINDOW_HOURS`. Items with an EXIF or manual location are left alone. An integration test now pins it (`media_location_integration_test.go`).

## M2: Time and place correctness

| Issue | Item | Size |
|---|---|---|
| #22 | Matcher: use KML and GeoJSON points only when no recorded source is in range | S |
| #23 | Track parsers: skip far-future points, decide on times without an offset | S |
| #24 | Per-user camera clock rules, defined in Settings, and port `server retime` | M |
| #25 | Per-user camera time zone, with an override per upload batch | M |
| #26 | Edit and shift capture times in the UI | M |
| #27 | Let the owner mark an item as 360° or flat | M |
| #28 | Make 360° auto-detection more reliable | S |
| #29 | Spike: does GPS survive uploads from a phone? | S |
| #30 | Capture time from the filename as a last fallback | S |
| #61 | "Why here?": explain one item's position and capture time | L |
| #62 | Checks page: find suspect track files, formats and items | M |
| #63 | Clock check: test camera clocks against GPS data | L |

#61, #62, #32 and #63 are the four steps of `docs/gps-debugging.md`, in that order. That note also keeps everything the design left for later.

#24 grew beyond its issue: instead of one built-in rule for the Insta360 ONE RS in 2022, each user defines rules for their own cameras in Settings (a make and model, the UTC offset its clock showed, an optional period), and `server retime` applies them to stored items. Make-wide facts stay in `backend/camera-rules.json`.

#30 also repairs what is stored: `server retime` gives a file without an EXIF time the date and time its name holds, where its stored time came from the name or the file time, so edited copies whose EXIF was stripped leave the day they were copied.

360° is the owner's decision (#27). Ingest still makes a first guess, but a manual choice always wins. #28 is built: the guess no longer reads the file name, whose keywords ("360" in a date or a counter, a phone's "PANO") made 28 flat photos and 1 flat video 360° on one real library. A photo's XMP (`GPano:ProjectionType`) decides when it names a projection, then a 2:1 frame of at least 3000 px, now within 1%. Insta360's name and make are not used: a reframed export keeps the 360° clip's name. Stored items keep their type until #27.

Data repairs on the existing deployments are operator work, not issues: the far dashcam rows, the Insta360 photos and videos, and checking the hosted instance. The esoko week rollover is repaired, by correcting the two source logs and importing them again. They are tracked in local notes kept out of this repository, because they describe personal location history.

## M3: Browsing and organisation

| Issue | Item | Size |
|---|---|---|
| #31 | Keep navigation state in the URL | M |
| #32 | Trip GPS track overlay (PRD F6.R1), scope in `docs/gps-debugging.md` Step 3 | M |
| #33 | Keyboard navigation in searchable lists | M |
| #34 | Labels | M, design |
| #35 | Search by name, date, label and place: text search, on the map and in the grid (`docs/search.md` Step 1) | L |
| #36 | Cursor pagination for `GET /api/media` | M |
| #37 | Comments on media | M, design |
| #38 | Default mute setting for videos | S |
| #97 | Database image with pgvector | M |
| #98 | Thumbnails, previews and grids, with a Library tab (`docs/search.md` Step 0) | L |
| #99 | Visual search for photos and videos (`docs/search.md` Step 2) | L |

#38 is built: Settings → "Video sound" starts every full-size player's video muted or with sound, with sound by default. 360° videos follow it too; they used to start muted, so they could play before the page had a click. A browser that allows no sound yet still starts one muted.

`docs/search.md` designs search in four steps; its questions were settled on 2026-11-22. Thumbnails and grids (#98) come first: search results need them, and trips, albums and a new Library tab gain a grid on the way. Text search (#35) follows, then visual search (#99), which needs pgvector (#97). The new database image is worth having on its own, for two more years of security fixes, so it can go in at any time before. Labels (#34), comments (#37) and transcripts (#52) become searchable text once they exist. #98 is built: the server makes every item's tile and preview in the background, `server backfill-derivatives` queues those of the items stored before, and trips, albums and the new Library tab open a grid.

Visual search is opt-in per user. Images and video frames are embedded on AWS Lambda in Frankfurt, on CPUs, so the server stays a CX23 and only encodes queries and makes thumbnails. The model is a base-size one, chosen between SigLIP 2 B/16 and SigLIP 1 i18n by a test of real queries: English and German work best, Polish and Hungarian less well, which does not justify a bigger server.

## M4: Sharing and social

| Issue | Item | Size |
|---|---|---|
| #39 | Game challenge: five fixed items with high scores | M |
| #40 | Album members suggest a location, the owner approves | M, design |
| #41 | Album members suggest a 360° view and keyframes | S |
| #42 | Admin: storage use per user, trip and album | M |
| #43 | Share media by link | L, design |
| #44 | No-login demo | M, design |
| #81 | Challenge dialog: offer only the albums every chosen player is in | S |
| #82 | Challenge results: open a round's photo or video full size | M |
| #83 | Challenge pool: only items in albums every player is in | S, design |
| #84 | Challenge dialog: show how many items every player can see before creating | M |
| #85 | Game: spread free rounds over places and periods like a challenge's | M, design |
| #86 | Challenge draw: keep an item's use count after its challenge is deleted | S, design |
| #87 | Challenge results: spread pins that land on one spot | S |
| #102 | Play a trip or album gallery as a slideshow (`docs/slideshow.md` Step 1) | M |
| #103 | Saved slideshows in albums, with an editor (`docs/slideshow.md` Step 2) | L |
| #104 | Slideshows: pan and zoom keyframes in the editor (`docs/slideshow.md` Step 3) | M |
| #105 | Slideshows: background music (`docs/slideshow.md` Step 4) | M |

#39 is built for people with an account: a challenge's players are picked from the user list, its five items are drawn from what all of them can already see, and its link (`/game/<id>`) opens it for them alone. Its last point, challenges for people without an account, is share links (#43) and waits for that decision.

#42 is built, with one change from the issue: the Admin page's Storage section gives each user's totals only (items, size, track points, counted on request), and each user sees their own storage per trip and per album in Settings, so trip and album names stay with their owners and album members. Ingest now records each file's size; `server backfill-sizes` reads the sizes of the rows stored before (one HEAD per object), and until it runs those items count as of unknown size.

#81 to #87 are what #39's pull request (#80) left. #81 and #83 are one rule seen from the dialog and from the server; #83 closes the limit #80 accepted. #86 waits for evidence that deleting finished challenges brings repeats. #82 is built: the results open a round's photo or video full size.

#102 to #105 are the four steps of `docs/slideshow.md`, which designs #55 ("Trip video") as slideshows; its questions were settled on 2026-11-30. #102 plays any trip or album gallery as a slideshow, with the corner map following along, and needs no backend change. #103 saves slideshows in albums: every member watches them, only the author edits, and an entry shows only an item of its album. It needs #98's tiles for its editor. #104 (pan and zoom) and #105 (music) build on #103. #55 stays open as their parent. #102 is built: every trip and album gallery has Play slideshow, and the player it adds is the one saved slideshows (#103) play in. #103 is built: an album card's Slideshows list plays, makes and deletes them, a trip card's "Make a slideshow…" makes one of the trip in an album, and the editor (order, durations, clips, sound, settings, undo) saves by itself; a slideshow has a link (`/albums/<id>/slideshows/<id>`, and `…/edit` for its author). #104 is built: the editor's stage draws each entry as the show plays it, framed by drag, wheel, pinch or keys on the shape of screen chosen, and stores its start and end views and keyframes between them, which the panel lists with Go to, Update and Delete.

## Public release

What is left of PRD Phase 3.

| Issue | Item | Size |
|---|---|---|
| #45 | Refresh the README and add contribution guidelines | S |
| #46 | Publish container images | M |
| #47 | Continuous integration | M |
| #48 | Version the API under `/api/v1` | M |
| #49 | Presigned URLs from docker compose point to an internal host | S |

## Ideas

Each needs a design note before it can be estimated.

| Issue | Item |
|---|---|
| #50 | Explore motion photos (Samsung Motion Photos, Apple Live Photos) |
| #51 | Rotate media without changing the file (the first step of media editing) |
| #52 | Subtitles for video audio (a GPU worker task on #99's queue, `docs/search.md` Step 3) |
| #53 | Help choose the best photo among near-duplicates (#99's vectors could group them) |
| #54 | Face recognition (parked: biometric data) |

Subtitles that a video's owner uploads are built, without an issue of their own: a SubRip or WebVTT file per language on any flat or 360° video, shown in the galleries, on the Map page, in slideshows and in a challenge's results. What #52 adds to that is making them from a video's sound. Its worker can store a transcript as one more such track.

## Dependencies

- URL state (#31) → challenge links (#39, built), share links (#43) → challenges for people without an account. It did not absorb #17: a tab switch opens a new page entry, so the last viewed trip or album is kept in `sessionStorage` instead.
- `retime` port (#24) → editing capture times (#26).
- Per-user settings (#25) → default mute (#38).
- Labels (#34) → search (#35).
- Thumbnails and grids (#98) → search results in the grid (#35) → visual search (#99), whose worker reads #98's previews and shares its task queue.
- Database image with pgvector (#97) → visual search (#99).
- Visual search (#99) → transcripts on a GPU worker (#52), near-duplicate groups (#53), perhaps.
- Location suggestions (#40) → keyframe suggestions (#41).
- Albums in the challenge dialog (#81, built) and the pool's album rule (#83) go together; the count before creating (#84) follows the pool's rule.
- Lint fix (#21) → CI (#47).
- Gallery play (#102, built) → saved slideshows (#103, built) → pan and zoom (#104, built), music (#105).
- Thumbnails and grids (#98, built) → saved slideshows (#103), whose editor shows tiles.
- "Why here?" (#61) → Checks page (#62), track overlay (#32), clock check (#63).
- Clock check (#63) finds what #24 and #26 repair.

## Next PRs

1. #11, #12, #20: map and gallery fixes.
2. #13, #14: video keys.
3. #15: the view editor in the galleries.
4. #22, #23: matcher and parser guards.
5. #24: per-user camera clock rules and the `retime` port, then the local repair with `server retime`.
6. #61: "Why here?", as one pull request. Its design planned four, but the parts share files.
