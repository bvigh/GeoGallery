package handlers

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/bvigh/geogallery/internal/derive"
	"github.com/bvigh/geogallery/internal/storage"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The derive loop makes every item's tile and preview (internal/derive), one item at a time, from
// the ml_task queue (migration 18). registerMedia enqueues a new item in its INSERT, a change of a
// 360° item's default view enqueues it again, and `server backfill-derivatives` enqueues the items
// stored before. Upload and scan never wait: grids show a placeholder until the tile exists.
//
// A task is claimed with a lease, committed in its own statement before any work starts. Its
// attempts rise at the claim, so a file that kills the process counts against itself. A failure, or
// a lease that ran out, makes it ready again after attempts⁴ seconds (1 s, 16 s, 81 s, 256 s); the
// fifth parks it as failed with its last error, for `server backfill-derivatives` to try again. A
// result is written only while the lease is still the task's and the item still exists, so an item
// deleted or a view changed meanwhile leaves nothing stale; the objects made for it are deleted.
//
// The loop acts on every owner's items, as `server backfill-sizes` does: it reads each item's own
// row and writes only that item's derivatives, never another row's.

const deriveTaskKind = "derive"

// The derive loop's timing.
const (
	// deriveTimeout bounds one item's work: the download, every command, the uploads and the commit.
	deriveTimeout = 10 * time.Minute
	// deriveLease outlasts deriveTimeout, so a lease runs out only when the process stopped.
	deriveLease = 15 * time.Minute
	// deriveIdle is how long the loop waits when no task is ready. A task enqueued in this process
	// wakes it at once (wakeDeriveLoop); one from `server scan` waits for the next look.
	deriveIdle = 5 * time.Second
	// deriveMaxAttempts parks a task as failed.
	deriveMaxAttempts = 5
	// deriveErrorLimit is how much of an error ml_task.last_error keeps.
	deriveErrorLimit = 2000
)

// requeueDeriveSQL makes an item's derivatives again: a task for it, or its task ready again with
// no attempts, whatever its state. A task leased meanwhile loses its lease, so its result is refused
// and the item is made again from what it is now.
const requeueDeriveSQL = `
	INSERT INTO ml_task (media_id, kind) VALUES ($1, 'derive')
	ON CONFLICT (media_id, kind, model) DO UPDATE
	SET state = 'ready', attempts = 0, run_at = now(),
	    lease_id = NULL, run_id = NULL, locked_until = NULL, last_error = NULL`

// claimDeriveSQL leases the newest ready derive task ($1 the run, $2 the lease in seconds). Newest
// first, so a new upload is not queued behind a night's backfill, and a retry is taken when its
// delay has passed.
const claimDeriveSQL = `
	UPDATE ml_task SET state = 'leased', attempts = attempts + 1, run_id = $1,
	       lease_id = gen_random_uuid(), locked_until = now() + make_interval(secs => $2)
	WHERE id = (
		SELECT id FROM ml_task
		WHERE kind = 'derive' AND state = 'ready' AND run_at <= now()
		ORDER BY run_at DESC, id DESC
		FOR UPDATE SKIP LOCKED
		LIMIT 1)
	RETURNING id, media_id::text, lease_id::text, attempts`

// sweepDeriveLeasesSQL returns the derive tasks whose lease ran out: ready again after attempts⁴
// seconds, or failed after the last attempt ($1).
const sweepDeriveLeasesSQL = `
	UPDATE ml_task SET
		state = CASE WHEN attempts >= $1 THEN 'failed' ELSE 'ready' END,
		run_at = now() + make_interval(secs => power(attempts, 4)),
		lease_id = NULL, run_id = NULL, locked_until = NULL,
		last_error = 'the lease ran out: the process stopped while it made the derivatives'
	WHERE kind = 'derive' AND state = 'leased' AND locked_until < now()`

// failDeriveSQL records a failed attempt while the lease is still the task's: ready again after
// attempts⁴ seconds, or failed when it was the last attempt ($4) or no attempt can succeed ($3).
const failDeriveSQL = `
	UPDATE ml_task SET
		state = CASE WHEN $3 OR attempts >= $4 THEN 'failed' ELSE 'ready' END,
		run_at = now() + make_interval(secs => power(attempts, 4)),
		lease_id = NULL, run_id = NULL, locked_until = NULL, last_error = $5
	WHERE id = $1 AND lease_id = $2`

// deriveItemSQL reads what the derivatives are made from.
const deriveItemSQL = `
	SELECT owner_id::text, media_type, storage_key, initial_yaw, initial_pitch, initial_fov
	FROM media WHERE id = $1`

type deriveDB interface {
	Begin(ctx context.Context) (pgx.Tx, error)
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

type deriveStorage interface {
	Download(ctx context.Context, key string, w io.Writer) (int64, error)
	ObjectSize(ctx context.Context, key string) (int64, error)
	PresignGetInternal(ctx context.Context, key string) (string, error)
	UploadCached(ctx context.Context, key string, body io.Reader, size int64, contentType, cacheControl string) error
	Delete(ctx context.Context, key string) error
}

type deriveMaker interface {
	Make(ctx context.Context, in derive.Input, dir string) (derive.Result, error)
}

// DeriveDeps is what RunDeriveLoop needs.
type DeriveDeps struct {
	db      deriveDB
	storage deriveStorage
	maker   deriveMaker
	runID   string // ml_task.run_id of this process's leases
	idle    time.Duration
}

// NewDeriveDeps returns the derive loop's dependencies for this process.
func NewDeriveDeps(pool *pgxpool.Pool, s3 *storage.Client) DeriveDeps {
	host, _ := os.Hostname()
	return DeriveDeps{
		db:      pool,
		storage: s3,
		maker:   derive.New(),
		runID:   fmt.Sprintf("backend:%s:%d", host, os.Getpid()),
		idle:    deriveIdle,
	}
}

// deriveWake wakes the derive loop of this process when a task is enqueued here, so a new upload's
// tile does not wait for the next look.
var deriveWake = make(chan struct{}, 1)

func wakeDeriveLoop() {
	select {
	case deriveWake <- struct{}{}:
	default:
	}
}

// RunDeriveLoop makes derivatives until ctx ends: it returns the expired leases to the queue, takes
// the newest ready task, makes its item's tile and preview, and waits when none is ready.
func RunDeriveLoop(ctx context.Context, deps DeriveDeps) {
	slog.Info("derive: loop started", "run", deps.runID)
	for ctx.Err() == nil {
		if n, err := sweepDeriveLeases(ctx, deps.db); err != nil {
			if ctx.Err() == nil {
				slog.Error("derive: return expired leases failed", "err", err)
			}
		} else if n > 0 {
			slog.Warn("derive: leases ran out and went back to the queue", "tasks", n)
		}
		worked, err := deriveNext(ctx, deps)
		if err != nil && ctx.Err() == nil {
			slog.Error("derive: claim failed", "err", err)
		}
		if worked {
			continue
		}
		select {
		case <-ctx.Done():
		case <-deriveWake:
		case <-time.After(deps.idle):
		}
	}
	slog.Info("derive: loop stopped")
}

// deriveTask is a leased task.
type deriveTask struct {
	id       int64
	mediaID  string
	leaseID  string
	attempts int
}

// sweepDeriveLeases returns the derive tasks whose lease ran out to the queue, and says how many.
func sweepDeriveLeases(ctx context.Context, db deriveDB) (int64, error) {
	tag, err := db.Exec(ctx, sweepDeriveLeasesSQL, deriveMaxAttempts)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// claimDerive leases the newest ready derive task for run; ok is false when none is ready.
func claimDerive(ctx context.Context, db deriveDB, run string) (t deriveTask, ok bool, err error) {
	err = db.QueryRow(ctx, claimDeriveSQL, run, deriveLease.Seconds()).
		Scan(&t.id, &t.mediaID, &t.leaseID, &t.attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return deriveTask{}, false, nil
	}
	if err != nil {
		return deriveTask{}, false, err
	}
	return t, true, nil
}

// deriveNext claims one task and works on it. It reports whether there was one.
func deriveNext(ctx context.Context, deps DeriveDeps) (bool, error) {
	t, ok, err := claimDerive(ctx, deps.db, deps.runID)
	if !ok || err != nil {
		return false, err
	}

	start := time.Now()
	workCtx, cancel := context.WithTimeout(ctx, deriveTimeout)
	defer cancel()
	err = deriveItem(workCtx, deps, t)
	switch {
	case err == nil:
		slog.Info("derive: item done", "media_id", t.mediaID, "attempt", t.attempts, "elapsed", time.Since(start))
		return true, nil
	case ctx.Err() != nil:
		// Shutting down: the lease runs out and the task is taken again, this attempt counted.
		return true, nil
	}
	permanent := errors.Is(err, derive.ErrUnsupported) || errors.Is(err, storage.ErrNoObject)
	slog.Error("derive: item failed", "media_id", t.mediaID, "attempt", t.attempts,
		"last_attempt", permanent || t.attempts >= deriveMaxAttempts, "err", err)
	if _, ferr := deps.db.Exec(ctx, failDeriveSQL, t.id, t.leaseID, permanent, deriveMaxAttempts,
		truncateError(err.Error(), deriveErrorLimit)); ferr != nil {
		slog.Error("derive: record failure failed", "media_id", t.mediaID, "err", ferr)
	}
	return true, nil
}

// deriveSource is what an item's derivatives are made from.
type deriveSource struct {
	ownerID, mediaType, storageKey string
	view                           derive.View
}

// deriveItem makes one item's derivatives and stores them. An item deleted meanwhile is no error.
func deriveItem(ctx context.Context, deps DeriveDeps, t deriveTask) error {
	var src deriveSource
	err := deps.db.QueryRow(ctx, deriveItemSQL, t.mediaID).Scan(&src.ownerID, &src.mediaType, &src.storageKey,
		&src.view.Yaw, &src.view.Pitch, &src.view.Fov)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // deleted after the claim, and its task with it
	}
	if err != nil {
		return fmt.Errorf("read item: %w", err)
	}

	dir, err := os.MkdirTemp("", "geogallery-derive-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)

	in := derive.Input{MediaType: src.mediaType, View: src.view}
	if src.mediaType == "video" || src.mediaType == "video_360" {
		// ffmpeg reads the keyframe through the URL in ranges: a 6 GB video is never downloaded. A
		// HEAD first tells an object that is gone (storage.ErrNoObject: no retry helps) from a
		// failure of ffprobe's.
		if _, err := deps.storage.ObjectSize(ctx, src.storageKey); err != nil {
			return err
		}
		if in.URL, err = deps.storage.PresignGetInternal(ctx, src.storageKey); err != nil {
			return err
		}
	} else {
		in.File = filepath.Join(dir, "original")
		if err := downloadTo(ctx, deps.storage, src.storageKey, in.File); err != nil {
			return err
		}
	}
	res, err := deps.maker.Make(ctx, in, dir)
	if err != nil {
		return err
	}

	tile := storedDerivative{kind: derive.KindTile, img: res.Tile, key: newDerivativeKey(src.ownerID, res.Tile.Ext)}
	preview := storedDerivative{kind: derive.KindPreview, img: res.Preview, key: newDerivativeKey(src.ownerID, res.Preview.Ext)}
	var uploaded []string
	discard := func() {
		for _, key := range uploaded {
			deleteDerivativeObject(ctx, deps.storage, key)
		}
	}
	for _, d := range []storedDerivative{tile, preview} {
		cache := ""
		if d.kind == derive.KindTile {
			cache = storage.TileCacheControl
		}
		if err := uploadFile(ctx, deps.storage, d.key, d.img, cache); err != nil {
			discard()
			return err
		}
		uploaded = append(uploaded, d.key)
	}

	replaced, kept, err := storeDerivatives(ctx, deps.db, t, []storedDerivative{tile, preview}, res.DurationS)
	if errors.Is(err, errDeriveCommitUnknown) {
		// The rows may point at the new objects and the old ones alike: both are kept, and at worst
		// left unreferenced, as registerMedia keeps an object when its INSERT's outcome is unknown.
		slog.Warn("derive: commit outcome unknown, keeping the objects in case the rows were stored",
			"media_id", t.mediaID, "keys", uploaded, "err", err)
		return err
	}
	if err != nil {
		discard()
		return err
	}
	if !kept {
		discard()
		slog.Info("derive: result dropped: the item was deleted or queued again meanwhile", "media_id", t.mediaID)
		return nil
	}
	for _, key := range replaced {
		deleteDerivativeObject(ctx, deps.storage, key)
	}
	return nil
}

// storedDerivative is one derivative and its new key.
type storedDerivative struct {
	kind string
	img  derive.Image
	key  string
}

// errDeriveCommitUnknown marks a commit whose outcome is unknown: the error came after COMMIT was
// sent (a dropped connection, the work's deadline), so the rows may be stored.
var errDeriveCommitUnknown = errors.New("commit outcome unknown")

// storeDerivatives writes an item's derivatives and marks its task done, in one transaction, while
// the lease is still the task's and the item still exists; kept reports whether it did. It returns
// the keys of the derivatives it replaced, whose objects the caller deletes once it committed.
//
// The item's row is locked first, as DELETE /api/media/{id} and a view change lock it: a delete then
// waits for this commit and deletes the new objects too, or commits first and this finds no item.
// A duration ffprobe read fills a video's where none is stored.
func storeDerivatives(ctx context.Context, db deriveDB, t deriveTask, ds []storedDerivative, durationS *float64) (replaced []string, kept bool, err error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback(ctx)

	var one int
	err = tx.QueryRow(ctx, `SELECT 1 FROM media WHERE id = $1 FOR NO KEY UPDATE`, t.mediaID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("lock item: %w", err)
	}
	err = tx.QueryRow(ctx,
		`SELECT 1 FROM ml_task WHERE id = $1 AND lease_id = $2 AND state = 'leased' FOR UPDATE`,
		t.id, t.leaseID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("check lease: %w", err)
	}

	for _, d := range ds {
		var old *string
		err := tx.QueryRow(ctx, `
			WITH old AS (SELECT storage_key FROM media_derivative WHERE media_id = $1 AND kind = $2)
			INSERT INTO media_derivative (media_id, kind, storage_key, width_px, height_px, size_bytes)
			VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (media_id, kind) DO UPDATE
			SET storage_key = EXCLUDED.storage_key, width_px = EXCLUDED.width_px,
			    height_px = EXCLUDED.height_px, size_bytes = EXCLUDED.size_bytes, created_at = now()
			RETURNING (SELECT storage_key FROM old)`,
			t.mediaID, d.kind, d.key, d.img.Width, d.img.Height, d.img.Size).Scan(&old)
		if err != nil {
			return nil, false, fmt.Errorf("store %s: %w", d.kind, err)
		}
		if old != nil && *old != d.key {
			replaced = append(replaced, *old)
		}
	}
	if durationS != nil {
		if _, err := tx.Exec(ctx,
			`UPDATE media SET duration_sec = $2 WHERE id = $1 AND duration_sec IS NULL`, t.mediaID, *durationS); err != nil {
			return nil, false, fmt.Errorf("store duration: %w", err)
		}
	}
	if _, err := tx.Exec(ctx, `
		UPDATE ml_task SET state = 'done', lease_id = NULL, run_id = NULL, locked_until = NULL, last_error = NULL
		WHERE id = $1`, t.id); err != nil {
		return nil, false, fmt.Errorf("finish task: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		if insertRejected(err) {
			return nil, false, err
		}
		return nil, false, fmt.Errorf("%w: %w", errDeriveCommitUnknown, err)
	}
	return replaced, true, nil
}

// downloadTo writes the object under key to the file path.
func downloadTo(ctx context.Context, s deriveStorage, key, path string) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	if _, err := s.Download(ctx, key, f); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// uploadFile uploads a derivative from its file.
func uploadFile(ctx context.Context, s deriveStorage, key string, img derive.Image, cacheControl string) error {
	f, err := os.Open(img.Path)
	if err != nil {
		return err
	}
	defer f.Close()
	return s.UploadCached(ctx, key, f, img.Size, img.ContentType, cacheControl)
}

// deleteDerivativeObject removes an object no row references. A failure only leaves an orphan in
// the private bucket, as with an original, so it is logged.
func deleteDerivativeObject(ctx context.Context, s deriveStorage, key string) {
	if err := s.Delete(context.WithoutCancel(ctx), key); err != nil {
		slog.Error("derive: delete unreferenced object failed", "key", key, "err", err)
	}
}

// newDerivativeKey returns an opaque key for a derivative of ownerID's item, by newStorageKey's
// rule: neither the file name nor a time enters it, since presigned URLs show the key.
func newDerivativeKey(ownerID, ext string) string {
	return "derived" + newStorageKey(ownerID, ext)[len("media"):]
}

// truncateError cuts s to at most n bytes, dropping a rune cut in two.
func truncateError(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return strings.ToValidUTF8(s[:n], "")
}
