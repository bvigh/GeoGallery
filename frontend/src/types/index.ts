export interface MediaItem {
  id: string;
  filename: string;
  media_type: "photo" | "video" | "photo_360" | "video_360";
  lat: number | null;
  lng: number | null;
  gps_confidence: number | null;
  gps_source: "exif" | "interpolated" | "manual" | "none" | null;
  taken_at: string | null;
  storage_key: string;
  trip_id: string | null; // always null for media the caller does not own
  owner_id: string;
  owner_name: string | null;
  url?: string;
  initial_yaw?: number;
  initial_pitch?: number;
  initial_fov?: number;
  keyframes?: OrientationKeyframe[];
  camera_model?: string | null; // the EXIF model; older backends omit it
  // A video's length in seconds; null for photos and for videos not measured yet. Older backends
  // omit it.
  duration_sec?: number | null;
  // Only with GET /api/media?include=tile: the item's tile, null until the server has made it (or
  // when it could not).
  tile?: MediaTile | null;
}

// A small WebP copy of an item for grids: its own aspect ratio, 480 px on the short side at most.
// Its URL stays the same for hours, so the browser's cache keeps it.
export interface MediaTile {
  url: string;
  width: number;
  height: number;
}

// GET /api/media/{id}/url: the original, and a 2048-px JPEG preview without metadata (a 360° photo's
// stays equirectangular, a video's is a poster frame), null until the server has made it. Both
// last 15 minutes.
export interface MediaUrls {
  url: string;
  preview_url: string | null;
}

export interface OrientationKeyframe {
  time: number;   // seconds into video
  yaw: number;    // radians
  pitch: number;  // radians
  fov: number;    // degrees (30–100)
}

// One language's subtitles of a video, at most one track per language. language is a canonical BCP 47
// tag (en, pt-BR, zh-Hant); cues counts the subtitles; updated_at changes when the track is replaced.
export interface SubtitleTrack {
  language: string;
  cues: number;
  updated_at: string;
}

export interface Trip {
  id: string;
  name: string;
  start_date: string | null;
  end_date: string | null;
  media_count: number;
  cover_key: string | null;
  user_edited: boolean;
}

export interface Album {
  id: string;
  name: string;
  owner_id: string;
  owner_name: string | null;
  is_owner: boolean;
  member_count: number;
  media_count: number;
  start_date: string | null;
  end_date: string | null;
  created_at: string;
  // When the caller last added one of their items; null when none of them is in the album.
  last_added_at: string | null;
  // How many slideshows the album holds (#103). Older backends omit it.
  slideshow_count?: number;
}

export interface AlbumMember {
  user_id: string;
  display_name: string | null;
  email: string | null;
  is_owner: boolean;
  added_at: string;
}

// An entry of the user directory (GET /api/users): active, claimed users.
export interface DirectoryUser {
  id: string;
  display_name: string | null;
  email: string | null;
}

export interface FilterState {
  fromDate: string;
  toDate: string;
  // Trips and albums together are one "Collections" filter, combined with OR.
  tripIds: string[];
  albumIds: string[];
  mediaTypes: MediaItem["media_type"][];
  owner: "all" | "mine" | "shared";
}

export interface GameRound {
  id: string;
  media_type: string;
  url: string;
  initial_yaw?: number;
  initial_pitch?: number;
  initial_fov?: number;
  max_dist_km: number;
  // [south, west, north, east] of the filtered media the round was drawn from.
  bounds: [number, number, number, number] | null;
}

export interface CurrentUser {
  id: string;
  email: string | null;
  display_name: string | null;
  role: "admin" | "user";
}

export interface AdminUser extends CurrentUser {
  disabled: boolean;
  last_login_at: string | null;
  created_at: string;
}

// What a set of media items takes in storage: `bytes` counts only the items whose size is known.
// `unknown_items` were stored before sizes were recorded, until `server backfill-sizes` fills them in.
export interface StorageUse {
  items: number;
  bytes: number;
  unknown_items: number;
}

export interface StorageTrip extends StorageUse {
  id: string;
  name: string;
  start_date: string | null; // YYYY-MM-DD
  end_date: string | null;
  user_edited: boolean;
}

// An album holding some of the caller's items: the counts are those items only, never the other
// members'.
export interface StorageAlbum extends StorageUse {
  id: string;
  name: string;
  owner_id: string;
  owner_name: string | null; // display name, else email
  is_owner: boolean;
}

// GET /api/me/storage: the caller's own items. The trips and `no_trip` add up to the top-level
// counts; an item counts in every album it is in, since albums hold references, not copies.
export interface MyStorage extends StorageUse {
  trips: StorageTrip[]; // largest first
  no_trip: StorageUse;
  albums: StorageAlbum[]; // largest first
}

export interface AdminStorageUser extends StorageUse {
  id: string;
  display_name: string | null;
  email: string | null;
  disabled: boolean;
  claimed: boolean; // false for the owner of the data stored before sign-in, until an admin invite claims it
  track_points: number;
}

// GET /api/admin/storage: each user's totals, never their trips or albums. The top-level counts
// are every user's.
export interface AdminStorage extends StorageUse {
  track_points: number;
  users: AdminStorageUser[]; // largest first
}

export interface ApiToken {
  id: string;
  name: string;
  display_hint: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface CreatedApiToken extends ApiToken {
  token: string;
}

// One of the caller's cameras whose clock showed a fixed UTC offset during a period
// (/api/camera-clock-rules). Ingest matches it on the file's EXIF Make and Model, without case,
// and on the wall clock's calendar day. Days are "YYYY-MM-DD" on the camera's own clock, inclusive.
export interface CameraClockRuleInput {
  make: string;
  model: string;
  utc_offset_min: number; // what the clock showed: -720..840, a multiple of 15
  starts_on: string | null; // null: no first day
  ends_on: string | null; // null: no last day
  note: string;
}

export interface CameraClockRule extends CameraClockRuleInput {
  id: string;
  created_at: string;
  updated_at: string;
}

// GET /api/cameras: a camera in the caller's own library. Only items whose capture evidence
// recorded a make are counted.
export interface LibraryCamera {
  make: string; // the most frequent spelling
  model: string;
  items: number;
  first_taken_at: string | null;
  last_taken_at: string | null;
}

// POST /api/gps-tracks/upload. skipped: points imported before; empty: files without a
// timestamped point; failed: files that could not be read; files: each file that held points.
export interface GpsUploadResult {
  inserted: number;
  skipped: number;
  empty: string[];
  failed: { file: string; reason: string }[];
  files?: TrackFileReport[]; // older backends omit it
}

// One file of a track upload that held at least one point.
export interface TrackFileReport {
  file: string; // the uploaded file name
  format: string; // what the backend read it as: gpx, nmea, ...
  points: number; // read from the file, whether imported before or not
  first: string | null; // RFC 3339 UTC; null when JSON cannot carry the year
  last: string | null;
}

// POST /api/media/upload. Go sends an empty list as null.
export interface UploadResponse {
  uploaded: string[] | null;
  skipped?: string[] | null; // duplicates; older backends omit it
  failed?: string[] | null;
  album_added?: number; // with ?album_id only: new uploads and duplicates the album gained
  time_report?: TimeReport; // older backends omit it
}

// Who named the camera zone a wall clock was read in: the upload or scan itself ("batch"), the
// owner's setting ("user"), or CAMERA_TIMEZONE or the server's own zone ("server").
export type CameraZoneFrom = "batch" | "user" | "server";

// How the capture times of one upload request's new files were read, counted by the values their
// capture_evidence records. Duplicates and failed files are not counted.
export interface TimeReport {
  // Older backends omit filename: they never dated a file by its name.
  by_source: Omit<Record<CaptureSource, number>, "filename"> & { filename?: number };
  by_zone: Record<ZoneRule, number>;
  camera_zone: string; // the IANA name, or the literal "server zone (unset)"
  camera_zone_from?: CameraZoneFrom; // older backends omit it: the server's
  // A file was read in the camera zone, that zone is UTC all year, and the upload did not name it.
  assumed_zone_is_utc: boolean;
  file_date_names: string[]; // the files dated by their modified date (src "mtime")
}

// GET and PATCH /api/me/settings: the caller's own settings, null where the server's default
// applies, and those defaults.
export interface UserSettings {
  camera_timezone: string | null; // the IANA zone the caller's camera clocks show
  // Whether a video the caller opens full size starts muted (true) or with sound (false).
  videos_start_muted: boolean | null;
  defaults: {
    camera_timezone: string; // the server's: the IANA name, or the literal "server zone (unset)"
    videos_start_muted: boolean;
  };
}

// A PATCH body: the settings to change, null returning one to its default.
export type UserSettingsPatch = Partial<Pick<UserSettings, "camera_timezone" | "videos_start_muted">>;

// media.time_edit: the owner's last change of taken_at through PATCH /api/media/{id}/taken-at
// ("set") or POST /api/media/shift-time ("shift"). capture_evidence still says how the file's own
// time was read. Every key is always present; instants are RFC 3339 in UTC.
export interface TimeEdit {
  v: number;
  kind: "set" | "shift";
  at: string; // when the change was made
  from: string | null; // taken_at before this change; null when the item had none
  original: string | null; // taken_at before the first change
  delta_s: number | null; // the new time minus from, in seconds; null when from is null
  wall: string | null; // set only: the wall clock as entered, "YYYY-MM-DDTHH:MM:SS"
  zone: string | null; // set only: the IANA zone named
  offset_min: number | null; // set only: the UTC offset the wall clock was read at
}

// The zone a wall clock entered by hand is read in: an IANA zone, whose offset on that date
// applies, or a fixed UTC offset.
export type TakenAtZone = { zone: string } | { utcOffsetMin: number };

// PATCH /api/media/{id}/taken-at. trip_id is the item's trip after trip detection ran again;
// followup_failed says the matcher or trip detection failed after the time was saved.
export interface SetTakenAtResult {
  taken_at: string;
  trip_id: string | null;
  followup_failed: boolean;
}

// POST /api/media/shift-time. undated: items without a time, left as they were; trips: the trips
// the shifted items are in after trip detection, most items first.
export interface ShiftTimesResult {
  shifted: number;
  undated: number;
  trips: { id: string; items: number }[];
  followup_failed: boolean;
}

export interface GuessResult {
  actual_lat: number;
  actual_lng: number;
  actual_date: string | null;
  distance_km: number;
  date_diff_days: number | null;
  location_score: number;
  time_score: number | null;
  total_score: number;
}

// Game challenges: five fixed rounds that every player guesses once (/api/challenges).

// A challenge in the caller's list, with their own standing in it.
export interface ChallengeSummary {
  id: string;
  name: string;
  owner_id: string;
  owner_name: string | null;
  is_owner: boolean;
  created_at: string;
  member_count: number;
  // The rounds it has now: a round whose media was deleted is gone.
  item_count: number;
  // The caller's own: rounds guessed, and the sum of their scores.
  played: number;
  score: number;
  // No round is left for the caller to play.
  finished: boolean;
}

// One player. Members come in a fixed order (the owner, then by ID), not by score.
export interface ChallengeMember {
  user_id: string;
  // Display name, else email.
  name: string | null;
  is_owner: boolean;
  played: number;
  score: number;
}

// The caller's next round. `position` names it in the guess; `number` counts the rounds left in
// the challenge from 1.
export interface ChallengeRound extends GameRound {
  position: number;
  number: number;
}

export interface ChallengeGuess {
  user_id: string;
  lat: number;
  lng: number;
  // YYYY-MM-DD; null when the player guessed no date.
  guess_date: string | null;
  distance_km: number;
  date_diff_days: number | null;
  location_score: number;
  time_score: number | null;
  total_score: number;
}

// One round once the caller has finished. A round whose item the caller can no longer read has
// `available: false`, nulls and no guesses.
export interface ChallengeRoundResult {
  position: number;
  number: number;
  available: boolean;
  media_id: string | null;
  media_type: string | null;
  url: string | null;
  // The item's 360° default view, as its round had it; null without one.
  initial_yaw: number | null;
  initial_pitch: number | null;
  initial_fov: number | null;
  actual_lat: number | null;
  actual_lng: number | null;
  actual_date: string | null;
  guesses: ChallengeGuess[];
}

export interface Challenge extends ChallengeSummary {
  members: ChallengeMember[];
  // The caller's next round; null once they have finished.
  round: ChallengeRound | null;
  // Every round's answer and guesses; null until the caller has finished.
  results: ChallengeRoundResult[] | null;
}

// "Why here?": GET /api/media/{id}/provenance and /provenance/file (docs/gps-debugging.md, Step 1).
// Every instant is RFC 3339 in UTC.

// In the order ingest takes them: EXIF, the video container, the date and time in the file name, the
// file's modified time.
export type CaptureSource = "exif_original" | "exif_ifd0" | "container" | "filename" | "mtime" | "none";
export type ZoneRule = "gps" | "offset" | "clock_rule" | "camera";
export type PlacementState =
  | "current"
  | "stale"
  | "no_support"
  | "pending"
  | "no_bracket"
  | "no_time"
  | "own_position"
  | "manual";
export type BracketShape = "two_sided" | "one_sided" | "exact";

// The owner's clock rule a capture time was read with, as the rule was then: it may have been
// changed or deleted since.
export interface EvidenceClockRule {
  id: string;
  make: string;
  model: string;
  offset_min: number;
  starts_on: string | null; // "YYYY-MM-DD" on the camera's own clock
  ends_on: string | null;
}

// media.capture_evidence: how taken_at was derived, recorded at ingest, or by server retime when
// that moved taken_at. Every key is always present, except those marked optional, which older rows
// lack.
export interface CaptureEvidence {
  v: number;
  by: "ingest" | "backfill" | "retime";
  retimed_from?: string | null; // taken_at before server retime moved it
  src: CaptureSource;
  zone: ZoneRule | null;
  wall: string | null;
  gps_utc: string | null;
  wall_minus_gps_s: number | null;
  offset_tag: string | null;
  offset_ignored: boolean;
  offset_used_min: number | null;
  clock_rule?: EvidenceClockRule | null; // set when zone is "clock_rule"
  camera_zone: string; // the IANA name, or the literal "server zone (unset)"
  camera_zone_from?: CameraZoneFrom; // rows recorded before per-user zones lack it: the server's
  camera_zone_utc_fallback: boolean;
  make: string | null;
  model: string | null;
  exif_partial: boolean;
  creation_time: string | null;
  // The date and time the file name holds, "YYYY-MM-DD HH:MM:SS", whichever source won; rows recorded
  // before names were read lack it.
  name_wall?: string | null;
  file_mtime: string | null;
  duration_s: number | null;
  encoder: string | null;
  codec: string | null;
  transcoded: boolean;
}

// The camera zone the owner's uploads get today: their setting, else the server's. (The name
// predates per-user zones.)
export interface ServerCameraZone {
  name: string; // "server zone (unset)" when CAMERA_TIMEZONE is unset and the owner has none
  set: boolean;
  from?: "user" | "server"; // older backends omit it: the server's
  utc_fallback: boolean;
  offset_now_min: number;
}

export interface TrackSource {
  label: string;
  format: string; // "other" when the prefix matches no known format
  kind: "recorded" | "semantic" | "time_may_be_estimated" | "derived" | "other";
}

export interface TrackPoint {
  t: string;
  lat: number;
  lng: number;
  s: number; // index into sources
  acc: number | null;
  alt: number | null;
}

export interface TrackResponse {
  windows: { from: string; to: string }[];
  match_window_s: number;
  total_points: number;
  returned_points: number;
  bucket_s: number; // 0 when nothing was downsampled
  sources: TrackSource[];
  points: TrackPoint[];
}

export interface Bracket {
  source: string;
  format: string;
  kind: "log" | "exif" | "manual";
  t: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  altitude_m: number | null;
  gap_s: number; // absolute distance in time from the item
  origin: {
    state: "linked" | "orphan" | "burst";
    media: { id: string; filename: string }[];
  } | null; // null for kind "log"
}

export interface Estimate {
  lat: number;
  lng: number;
  confidence: number;
  delta_m: number | null; // distance from the stored position; null when there is none
  before: Bracket | null;
  after: Bracket | null;
  arithmetic: {
    shape: BracketShape;
    pair_gap_s: number | null; // null for one_sided
    pair_km: number | null; // null for one_sided
    t: number | null; // two_sided only: 0 at before, 1 at after
    time_factor: number;
    distance_factor: number | null; // null for one_sided
    confidence: number;
    implied_kmh: number | null; // two_sided only
  };
}

export interface OutsidePoint {
  source: string;
  format: string;
  t: string;
  lat: number;
  lng: number;
  gap_s: number;
}

// One format's nearest point on one side of the item's time, within the match window.
export interface OtherPoint {
  source: string;
  t: string;
  lat: number;
  lng: number;
  gap_s: number;
  accuracy_m: number | null;
  distance_m: number | null; // from the position on the map
  used: boolean; // the estimate's before or after point
  self: boolean; // the item's own exif or manual point
}

// One format on its own: its nearest point on each side, and where those alone place the item.
export interface OtherFormat {
  format: string; // the raw prefix, so an unknown one is shown as written
  before: OtherPoint | null; // null when the format has no point on that side within the window
  after: OtherPoint | null; // the same row as before when it is at the item's exact time
  alone: {
    lat: number;
    lng: number;
    shape: BracketShape;
    confidence: number;
    distance_m: number | null; // from the position on the map
  };
  used: boolean; // one of its points is the estimate's before or after point
}

export type WarningCode = "pair_impossible" | "pair_far" | "logger_parked" | "confidence_zero" | "point_orphan";

export interface Warning {
  code: WarningCode;
  level: "warn" | "info";
}

// The trip an own item is in, so the Checks view can open the item among its neighbours.
export interface ProvenanceTrip {
  id: string;
  name: string;
}

export interface ProvenanceResponse {
  item: {
    id: string;
    filename: string;
    media_type: MediaItem["media_type"];
    taken_at: string | null;
    created_at: string; // upload time
    lat: number | null;
    lng: number | null;
    gps_source: MediaItem["gps_source"];
    gps_confidence: number | null;
    camera_model: string | null;
    width_px: number | null;
    height_px: number | null;
    duration_sec: number | null;
    trip: ProvenanceTrip | null; // the owner's trip the item is in
  };
  time: {
    recorded: "ingest" | "backfill" | "retime" | "not_recorded";
    evidence: CaptureEvidence | null; // null when not_recorded
    server_camera_zone: ServerCameraZone;
    edit?: TimeEdit | null; // null when the owner never changed the time; older backends omit it
  };
  placement: {
    state: PlacementState;
    window_s: number;
    now: Estimate | null;
    independent: {
      lat: number;
      lng: number;
      confidence: number;
      moved_m: number | null;
      before: Bracket | null;
      after: Bracket | null;
    } | null;
    nearest_outside: { before: OutsidePoint | null; after: OutsidePoint | null } | null;
    others: OtherFormat[]; // never null
    warnings: Warning[]; // never null
  };
  context: TrackResponse; // empty arrays when taken_at is null
}

// GET /api/media/{id}/provenance/file: the stored file read again with today's rules.
export interface FileReread {
  basis: "reread_now";
  stored_taken_at: string | null;
  uploaded_at: string;
  file: {
    wall_clock: string | null;
    wall_tag: "DateTimeOriginal" | "DateTime" | null;
    offset_tag: string | null;
    offset_ignored: boolean;
    gps_stamp: string | null;
    wall_minus_gps_s: number | null;
    make: string | null;
    model: string | null;
    video: {
      creation_time: string | null;
      duration_s: number | null;
      encoder: string | null;
      codec: string | null;
    } | null;
    name_wall?: string | null; // the date and time the file name holds; older backends omit it
  };
  rule_today: {
    source: "exif_original" | "exif_ifd0" | "container" | "filename";
    zone_rule: ZoneRule | null; // "camera" for a time from the file name
    offset_min: number | null; // null for a container time
    zone_name: string | null; // set only when zone_rule is "camera"
    zone_from?: CameraZoneFrom | null; // who named zone_name; set only when zone_rule is "camera"
    clock_rule: EvidenceClockRule | null; // set only when zone_rule is "clock_rule"
    taken_at: string;
  } | null; // null when no capture time could be read
  delta_s: number | null; // rule_today.taken_at minus stored, in seconds
  class: "same" | "whole_offset" | "other" | "no_file_time" | "stored_has_no_time" | "unverifiable_transcoded";
  checks: { id: string; level: "ok" | "warn" | "info"; delta_s: number | null }[];
  tags: { name: string; value: string }[];
}

// Checks: GET /api/checks and /api/checks/agreement (docs/gps-debugging.md, Step 2). The caller's own
// tracks and items only. Every instant is RFC 3339 in UTC, or null when JSON cannot carry its year.

export type CheckCode =
  | "pair_impossible"
  | "future_track_points"
  | "taken_after_upload"
  | "stale_estimates"
  | "pair_far"
  | "orphan_points"
  | "time_may_be_estimated_used";

// One track file: every point with one source label, derived labels (exif, manual) included.
export interface ChecksFile {
  source: string; // the full label, e.g. "gpx:ride.gpx", "exif", "manual"
  format: string; // the raw prefix, the part before the first colon
  kind: TrackSource["kind"];
  points: number;
  first: string | null;
  last: string | null;
  items_placed: number; // own estimates whose recomputed before or after point has this label
}

// How far one log format's points sit from photos with their own position, within 5 s.
export interface ChecksResidual {
  format: string; // a log format's raw prefix
  n: number; // own-position photos with a point of this format within 5 s
  p50_m: number;
  p90_m: number;
}

export interface ChecksGroup {
  key: string;
  label: string;
  count: number;
  evidence: Record<string, string | number | null>; // keys per code (lib/checks.ts)
  media_ids: string[]; // at most 200, by taken_at then id; [] for findings about points only
}

export interface ChecksCheck {
  code: CheckCode;
  severity: "high" | "low";
  total: number; // distinct items, or points for the two point checks, across all groups
  groups: ChecksGroup[]; // count desc, then key; [] when nothing was found
}

export interface ChecksResponse {
  generated_at: string;
  window_s: number; // GPS_MATCH_WINDOW_HOURS in seconds
  files: ChecksFile[]; // by source
  residuals: ChecksResidual[];
  checks: ChecksCheck[]; // all seven, high severity first
}

// One log file compared with the other formats at up to 20 moments, and its time spacing.
export interface AgreementFile {
  source: string;
  samples: number;
  matched: number;
  median_m: number | null; // null with fewer than 5 matches
  modal_gap_share: number | null; // share of gaps equal to the file's most common one; null with fewer than 10 gaps
}

// One request of a comparison: the log files from index `from` on, in label order, as far as the
// server's time budget went. The view asks again from next_from until it is null.
export interface AgreementResponse {
  generated_at: string;
  files: AgreementFile[]; // the log files this request compared, in label order
  truncated: boolean; // true exactly when next_from is not null
  total_files: number; // log files in this request's inventory
  next_from: number | null; // the index of the first log file not compared; null once the last was
}

// ── Slideshows (docs/slideshow.md) ───────────────────────────────────────────

// A camera path's keyframes (docs/slideshow.md, "Camera paths"). t: a fraction of the slide on a
// photo (0 at its start, 1 at its end), the video's own time in seconds on a video. Ascending in t.
// x, y: the point of the picture at the centre of the screen, as fractions of its width and height.
// zoom: 1 shows the whole picture as large as fits, 2 half of it; 1 to 16.
export interface FlatKeyframe { t: number; x: number; y: number; zoom: number }
// yaw and pitch in radians, fov in degrees across the viewport's shorter side: as OrientationKeyframe.
export interface SphereKeyframe { t: number; yaw: number; pitch: number; fov: number }
export type CameraPath = FlatKeyframe[] | SphereKeyframe[];

// What a slideshow reads of an item. A gallery's MediaItem fits as it is.
export type SlideshowItem = Pick<
  MediaItem,
  "id" | "filename" | "media_type" | "lat" | "lng" | "taken_at" | "owner_id" | "owner_name"
> & {
  gps_confidence?: number | null;
  initial_yaw?: number | null;
  initial_pitch?: number | null;
  initial_fov?: number | null;
  // A 360° video's own keyframes when the host already has them; else the player fetches them.
  keyframes?: OrientationKeyframe[];
};

// One appearance of an item in a show. Gallery play sets only `item`; the names of the rest are
// the columns of docs/slideshow.md, Step 2.
export interface SlideshowEntry {
  item: SlideshowItem;
  duration_s?: number | null;   // photos; null: settings.photo_s
  clip_start_s?: number | null; // videos; null: from the start
  clip_end_s?: number | null;   // videos; null: to the end
  sound?: boolean | null;       // videos; null: settings.video_sound
  motion?: CameraPath | null;   // null: the default motion
}

export interface SlideshowSettings {
  photo_s: number;
  transition: "cut" | "fade";
  auto_motion: boolean;
  video_sound: boolean;
  trail: boolean; // the corner map's line
}

// ── Saved slideshows (#103; docs/slideshow.md, Step 2) ───────────────────────

// One slideshow of an album as GET /api/albums/{id}/slideshows lists it.
export interface SlideshowSummary {
  id: string;
  album_id: string;
  name: string;
  owner_id: string; // its author
  owner_name: string | null; // the author's display name, else email
  is_author: boolean; // the caller made it: only they edit it
  can_delete: boolean; // the author, or the album's owner
  entry_count: number;
  // The photos' times and the clips whose length is known, added up, in seconds.
  length_s: number;
  created_at: string;
  updated_at: string;
}

// An entry's item as GET /api/slideshows/{id} gives it: what the player and the editor need, and
// never a presigned URL (a show can outlast one; each entry's URL is asked for as it is needed).
export interface SlideshowItemDetails extends SlideshowItem {
  gps_confidence: number | null;
  initial_yaw: number | null;
  initial_pitch: number | null;
  initial_fov: number | null;
  duration_sec: number | null; // a video's length once the server measured it
  width_px: number | null;
  height_px: number | null;
  // Only with ?include=tile: the item's tile (#98), null until the server made it.
  tile?: MediaTile | null;
}

// A stored entry: the item and the entry's own settings, in show order.
export interface SavedSlideshowEntry {
  media_id: string;
  duration_s: number | null;
  clip_start_s: number | null;
  clip_end_s: number | null;
  sound: boolean | null;
  motion: CameraPath | null;
  item: SlideshowItemDetails;
}

// GET /api/slideshows/{id}, and PUT's answer (with dropped).
export interface SavedSlideshow extends SlideshowSummary, SlideshowSettings {
  album_name: string;
  version: number;
  entries: SavedSlideshowEntry[];
}

// One entry of a PUT /api/slideshows/{id} body, in show order.
export interface SlideshowEntryInput {
  media_id: string;
  duration_s?: number | null;
  clip_start_s?: number | null;
  clip_end_s?: number | null;
  sound?: boolean | null;
  motion?: CameraPath | null;
}

// The whole slideshow, as PUT /api/slideshows/{id} replaces it. version: the one the editor
// started from (or its last save's); another one is a 409.
export interface SlideshowSaveInput extends SlideshowSettings {
  version: number;
  name: string;
  entries: SlideshowEntryInput[];
}

export interface SlideshowSaveResult extends SavedSlideshow {
  // Entries whose item had left the album, left out of what was stored.
  dropped: number;
}

// Which of the album's items a new slideshow starts with (POST /api/albums/{id}/slideshows): the
// filters go in the query string as the Map's do (dates, media types, owner), and a trip of the
// caller's in the body.
export interface NewSlideshowInput {
  name: string;
  trip_id?: string;
  from_date?: string; // YYYY-MM-DD
  to_date?: string;
  media_types?: MediaItem["media_type"][];
  owner?: "mine" | "shared";
}
