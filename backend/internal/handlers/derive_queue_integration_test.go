package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bvigh/geogallery/internal/derive"
	"github.com/bvigh/geogallery/internal/ingest/exiftest"
	"github.com/bvigh/geogallery/internal/storage"
	"github.com/bvigh/geogallery/internal/testdb"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// fakeMaker stands in for internal/derive: it writes small files and says what size they are.
// during runs inside Make, before it returns, so a test can change the database meanwhile.
type fakeMaker struct {
	mu       sync.Mutex
	calls    []derive.Input
	files    []bool // whether the photo's original was on disk when Make ran
	err      error
	duration *float64
	during   func(in derive.Input)
}

func (f *fakeMaker) Make(_ context.Context, in derive.Input, dir string) (derive.Result, error) {
	f.mu.Lock()
	f.calls = append(f.calls, in)
	_, statErr := os.Stat(in.File)
	f.files = append(f.files, in.File != "" && statErr == nil)
	during, err, duration := f.during, f.err, f.duration
	f.mu.Unlock()
	if during != nil {
		during(in)
	}
	if err != nil {
		return derive.Result{}, err
	}
	write := func(name, body string) string {
		path := filepath.Join(dir, name)
		if werr := os.WriteFile(path, []byte(body), 0o600); werr != nil {
			panic(werr)
		}
		return path
	}
	res := derive.Result{
		Tile:    derive.Image{Path: write("tile.webp", "tile-bytes"), Width: 640, Height: 480, Size: 10, ContentType: "image/webp", Ext: ".webp"},
		Preview: derive.Image{Path: write("preview.jpg", "preview-bytes!"), Width: 2048, Height: 1536, Size: 14, ContentType: "image/jpeg", Ext: ".jpg"},
	}
	if strings.HasPrefix(in.MediaType, "video") {
		res.DurationS = duration
	}
	return res, nil
}

func (f *fakeMaker) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func deriveDepsFor(pool *pgxpool.Pool, store *fakeObjectStore, maker deriveMaker) DeriveDeps {
	return DeriveDeps{db: pool, storage: store, maker: maker, runID: "test-run", idle: 10 * time.Millisecond}
}

// insertItem stores one of ownerID's items of a media type, with its original in the bucket, and
// returns its ID.
func insertItem(t *testing.T, pool *pgxpool.Pool, store *fakeObjectStore, ownerID, filename, mediaType string, durationSec *float64) string {
	t.Helper()
	key := "media/" + ownerID + "/" + filename
	var id string
	require.NoError(t, pool.QueryRow(context.Background(), `
		INSERT INTO media (owner_id, filename, media_type, storage_key, file_hash, taken_at, duration_sec)
		VALUES ($1, $2, $3, $4, $5, '2024-05-01T12:00:00Z', $6) RETURNING id::text`,
		ownerID, filename, mediaType, key, "hash-"+ownerID+"-"+filename, durationSec).Scan(&id))
	store.mu.Lock()
	if store.objects == nil {
		store.objects = map[string][]byte{}
	}
	store.objects[key] = []byte("original of " + filename)
	store.mu.Unlock()
	return id
}

func enqueueDerive(t *testing.T, pool *pgxpool.Pool, mediaID string) {
	t.Helper()
	_, err := pool.Exec(context.Background(), requeueDeriveSQL, mediaID)
	require.NoError(t, err)
}

type taskRow struct {
	state     string
	attempts  int
	lastError *string
	delay     time.Duration // run_at minus now
	leased    bool
}

func taskOf(t *testing.T, pool *pgxpool.Pool, mediaID string) (taskRow, bool) {
	t.Helper()
	var r taskRow
	var delayS float64
	err := pool.QueryRow(context.Background(), `
		SELECT state, attempts, last_error, extract(epoch FROM run_at - now()), lease_id IS NOT NULL
		FROM ml_task WHERE media_id = $1 AND kind = 'derive'`, mediaID).
		Scan(&r.state, &r.attempts, &r.lastError, &delayS, &r.leased)
	if err != nil {
		return taskRow{}, false
	}
	r.delay = time.Duration(delayS * float64(time.Second))
	return r, true
}

type derivativeRow struct {
	key           string
	width, height int
	size          int64
}

func derivativesOf(t *testing.T, pool *pgxpool.Pool, mediaID string) map[string]derivativeRow {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		`SELECT kind, storage_key, width_px, height_px, size_bytes FROM media_derivative WHERE media_id = $1`, mediaID)
	require.NoError(t, err)
	defer rows.Close()
	out := map[string]derivativeRow{}
	for rows.Next() {
		var kind string
		var d derivativeRow
		require.NoError(t, rows.Scan(&kind, &d.key, &d.width, &d.height, &d.size))
		out[kind] = d
	}
	require.NoError(t, rows.Err())
	return out
}

func (s *fakeObjectStore) deletedKeys() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string{}, s.deleted...)
}

func (s *fakeObjectStore) has(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.objects[key]
	return ok
}

func drainDeriveWake() {
	select {
	case <-deriveWake:
	default:
	}
}

func TestRegisterMedia_EnqueuesDerive_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	reg := &MediaRegistrar{db: pool, storage: store}
	ctx := context.Background()
	drainDeriveWake()

	content := []byte("a photo's bytes")
	res, err := reg.registerMedia(ctx, alice, bytes.NewReader(content), int64(len(content)), "a.jpg", nil)
	require.NoError(t, err)
	require.True(t, res.inserted)
	task, ok := taskOf(t, pool, res.mediaID)
	require.True(t, ok, "a new item's derive task is stored with it")
	assert.Equal(t, "ready", task.state)
	assert.Zero(t, task.attempts)
	select {
	case <-deriveWake:
	default:
		t.Error("the loop of this process is woken")
	}

	// A duplicate adds nothing.
	dup, err := reg.registerMedia(ctx, alice, bytes.NewReader(content), int64(len(content)), "copy.jpg", nil)
	require.NoError(t, err)
	assert.False(t, dup.inserted)
	var n int
	require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM ml_task`).Scan(&n))
	assert.Equal(t, 1, n)
}

func TestDeriveNext_StoresDerivatives_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	photo := insertItem(t, pool, store, alice, "a.jpg", "photo", nil)
	video := insertItem(t, pool, store, alice, "v.mp4", "video", nil)
	measured := insertItem(t, pool, store, alice, "m.mp4", "video", ptr(7.0))
	sphere := insertItem(t, pool, store, alice, "s.jpg", "photo_360", nil)
	_, err := pool.Exec(context.Background(),
		`UPDATE media SET initial_yaw = 0.5, initial_pitch = -0.25, initial_fov = 60 WHERE id = $1`, sphere)
	require.NoError(t, err)
	for _, id := range []string{photo, video, measured, sphere} {
		enqueueDerive(t, pool, id)
	}
	maker := &fakeMaker{duration: ptr(12.5)}
	deps := deriveDepsFor(pool, store, maker)

	for range 4 {
		worked, err := deriveNext(context.Background(), deps)
		require.NoError(t, err)
		require.True(t, worked)
	}
	worked, err := deriveNext(context.Background(), deps)
	require.NoError(t, err)
	assert.False(t, worked, "nothing left")

	for _, id := range []string{photo, video, measured, sphere} {
		task, _ := taskOf(t, pool, id)
		assert.Equal(t, taskRow{state: "done", attempts: 1, delay: task.delay}, task, id)
		d := derivativesOf(t, pool, id)
		require.Len(t, d, 2, id)
		assert.Regexp(t, `^derived/`+alice+`/[0-9a-f]{32}\.webp$`, d["tile"].key)
		assert.Regexp(t, `^derived/`+alice+`/[0-9a-f]{32}\.jpg$`, d["preview"].key)
		assert.Equal(t, derivativeRow{key: d["tile"].key, width: 640, height: 480, size: 10}, d["tile"])
		assert.Equal(t, derivativeRow{key: d["preview"].key, width: 2048, height: 1536, size: 14}, d["preview"])
		assert.True(t, store.has(d["tile"].key))
		assert.True(t, store.has(d["preview"].key))
		assert.Equal(t, storage.TileCacheControl, store.cacheControl[d["tile"].key], "a tile is cached")
		assert.Empty(t, store.cacheControl[d["preview"].key], "a preview is not")
	}

	durationOf := func(id string) *float64 {
		var d *float64
		require.NoError(t, pool.QueryRow(context.Background(), `SELECT duration_sec FROM media WHERE id = $1`, id).Scan(&d))
		return d
	}
	assert.Equal(t, ptr(12.5), durationOf(video), "a missing duration is filled")
	assert.Equal(t, ptr(7.0), durationOf(measured), "a stored one is kept")
	assert.Nil(t, durationOf(photo))

	// A photo is read from its original, downloaded; a video through a URL.
	byType := map[string]derive.Input{}
	for i, in := range maker.calls {
		byType[in.MediaType] = in
		if strings.HasPrefix(in.MediaType, "photo") {
			assert.True(t, maker.files[i], "the original was on disk")
			assert.Empty(t, in.URL)
		} else {
			assert.Empty(t, in.File)
			assert.Contains(t, in.URL, "http://s3.internal.test/media/"+alice+"/")
		}
	}
	assert.Equal(t, derive.View{Yaw: ptr(0.5), Pitch: ptr(-0.25), Fov: ptr(60.0)}, byType["photo_360"].View)
	assert.Equal(t, derive.View{}, byType["photo"].View)
}

// Queued again (a new default view), an item's derivatives are made again and the old objects go.
func TestDeriveNext_ReplacesDerivatives_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	id := insertItem(t, pool, store, alice, "s.jpg", "photo_360", nil)
	enqueueDerive(t, pool, id)
	deps := deriveDepsFor(pool, store, &fakeMaker{})
	_, err := deriveNext(context.Background(), deps)
	require.NoError(t, err)
	first := derivativesOf(t, pool, id)

	enqueueDerive(t, pool, id)
	task, _ := taskOf(t, pool, id)
	assert.Equal(t, "ready", task.state)
	assert.Zero(t, task.attempts)
	_, err = deriveNext(context.Background(), deps)
	require.NoError(t, err)

	second := derivativesOf(t, pool, id)
	assert.NotEqual(t, first["tile"].key, second["tile"].key)
	assert.NotEqual(t, first["preview"].key, second["preview"].key)
	assert.ElementsMatch(t, []string{first["tile"].key, first["preview"].key}, store.deletedKeys())
}

// A result whose lease was lost meanwhile (the item queued again) is dropped with its objects; the
// next claim makes it from the item as it is now.
func TestDeriveNext_DropsAResultWhoseLeaseWasLost_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	id := insertItem(t, pool, store, alice, "s.jpg", "photo_360", nil)
	enqueueDerive(t, pool, id)
	maker := &fakeMaker{during: func(derive.Input) { enqueueDerive(t, pool, id) }}
	deps := deriveDepsFor(pool, store, maker)

	worked, err := deriveNext(context.Background(), deps)
	require.NoError(t, err)
	assert.True(t, worked)
	assert.Empty(t, derivativesOf(t, pool, id))
	assert.Len(t, store.deletedKeys(), 2, "both objects made for it are deleted")
	task, _ := taskOf(t, pool, id)
	assert.Equal(t, "ready", task.state)

	maker.during = nil
	_, err = deriveNext(context.Background(), deps)
	require.NoError(t, err)
	assert.Len(t, derivativesOf(t, pool, id), 2)
}

// An item deleted while its derivatives were made leaves no row and no object behind.
func TestDeriveNext_ItemDeletedMeanwhile_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	id := insertItem(t, pool, store, alice, "a.jpg", "photo", nil)
	enqueueDerive(t, pool, id)
	router := newOwnershipRouter(pool, store)
	maker := &fakeMaker{during: func(derive.Input) {
		rec := do(t, router, alice, http.MethodDelete, "/api/media/"+id, "")
		require.Equal(t, http.StatusNoContent, rec.Code)
	}}

	worked, err := deriveNext(context.Background(), deriveDepsFor(pool, store, maker))
	require.NoError(t, err)
	assert.True(t, worked)
	var n int
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT count(*) FROM media_derivative`).Scan(&n))
	assert.Zero(t, n)
	// The original by the delete; the two derivatives the loop had uploaded by the loop.
	assert.Len(t, store.deletedKeys(), 3)
	for _, key := range store.deletedKeys() {
		if strings.HasPrefix(key, "derived/") {
			continue
		}
		assert.Equal(t, "media/"+alice+"/a.jpg", key)
	}
}

// DELETE /api/media/{id} and the loop's commit lock the item in one order: whichever comes second
// sees what the first committed, so no derivative object outlives its item.
func TestDelete_RacesTheDeriveCommit_Integration(t *testing.T) {
	ctx := context.Background()

	t.Run("the loop's commit first", func(t *testing.T) {
		pool := testdb.New(t)
		store := &fakeObjectStore{}
		alice := createUser(t, pool, "alice")
		id := insertItem(t, pool, store, alice, "a.jpg", "photo", nil)
		router := newOwnershipRouter(pool, store)

		// What storeDerivatives does, held open.
		tx, err := pool.Begin(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `SELECT 1 FROM media WHERE id = $1 FOR NO KEY UPDATE`, id)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `INSERT INTO media_derivative (media_id, kind, storage_key, width_px, height_px, size_bytes)
			VALUES ($1, 'tile', 'derived/late-tile.webp', 1, 1, 1)`, id)
		require.NoError(t, err)

		done := make(chan int)
		go func() { done <- do(t, router, alice, http.MethodDelete, "/api/media/"+id, "").Code }()
		select {
		case <-done:
			t.Fatal("the delete must wait for the commit")
		case <-time.After(200 * time.Millisecond):
		}
		require.NoError(t, tx.Commit(ctx))
		assert.Equal(t, http.StatusNoContent, <-done)
		assert.Contains(t, store.deletedKeys(), "derived/late-tile.webp", "the delete saw the committed tile")
	})

	t.Run("the delete first", func(t *testing.T) {
		pool := testdb.New(t)
		store := &fakeObjectStore{}
		alice := createUser(t, pool, "alice")
		id := insertItem(t, pool, store, alice, "a.jpg", "photo", nil)
		enqueueDerive(t, pool, id)
		task, ok, err := claimDerive(ctx, pool, "test-run")
		require.NoError(t, err)
		require.True(t, ok)

		// What Delete does, held open.
		tx, err := pool.Begin(ctx)
		require.NoError(t, err)
		_, err = tx.Exec(ctx, `SELECT storage_key FROM media WHERE id = $1 FOR UPDATE`, id)
		require.NoError(t, err)

		type stored struct {
			kept bool
			err  error
		}
		done := make(chan stored)
		go func() {
			_, kept, err := storeDerivatives(ctx, pool, task, []storedDerivative{{
				kind: "tile", key: "derived/new-tile.webp", img: derive.Image{Width: 1, Height: 1, Size: 1},
			}}, nil)
			done <- stored{kept, err}
		}()
		select {
		case <-done:
			t.Fatal("the commit must wait for the delete")
		case <-time.After(200 * time.Millisecond):
		}
		_, err = tx.Exec(ctx, `DELETE FROM media WHERE id = $1`, id)
		require.NoError(t, err)
		require.NoError(t, tx.Commit(ctx))
		got := <-done
		require.NoError(t, got.err)
		assert.False(t, got.kept, "the item is gone: the caller deletes the new objects")
	})
}

func TestDeriveNext_RetriesThenParks_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	id := insertItem(t, pool, store, alice, "a.jpg", "photo", nil)
	enqueueDerive(t, pool, id)
	maker := &fakeMaker{err: errors.New("vipsthumbnail: exit status 1: out of memory")}
	deps := deriveDepsFor(pool, store, maker)
	ctx := context.Background()

	wantDelays := []time.Duration{time.Second, 16 * time.Second, 81 * time.Second, 256 * time.Second}
	for attempt := 1; attempt <= deriveMaxAttempts; attempt++ {
		worked, err := deriveNext(ctx, deps)
		require.NoError(t, err)
		require.True(t, worked, "attempt %d", attempt)
		task, _ := taskOf(t, pool, id)
		assert.Equal(t, attempt, task.attempts)
		require.NotNil(t, task.lastError)
		assert.Contains(t, *task.lastError, "out of memory")
		assert.False(t, task.leased)
		if attempt < deriveMaxAttempts {
			assert.Equal(t, "ready", task.state, "attempt %d", attempt)
			assert.InDelta(t, wantDelays[attempt-1].Seconds(), task.delay.Seconds(), 1.5, "attempt %d's delay", attempt)
			// Not before its delay.
			worked, err := deriveNext(ctx, deps)
			require.NoError(t, err)
			assert.False(t, worked)
			_, err = pool.Exec(ctx, `UPDATE ml_task SET run_at = now() WHERE media_id = $1`, id)
			require.NoError(t, err)
		} else {
			assert.Equal(t, "failed", task.state, "the last attempt parks it")
		}
	}
	worked, err := deriveNext(ctx, deps)
	require.NoError(t, err)
	assert.False(t, worked, "a parked task is not taken")
	assert.Empty(t, derivativesOf(t, pool, id))
}

func TestDeriveNext_PermanentFailures_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	ctx := context.Background()

	t.Run("not an image", func(t *testing.T) {
		id := insertItem(t, pool, store, alice, "a.jpg", "photo", nil)
		enqueueDerive(t, pool, id)
		_, err := deriveNext(ctx, deriveDepsFor(pool, store, &fakeMaker{err: derive.ErrUnsupported}))
		require.NoError(t, err)
		task, _ := taskOf(t, pool, id)
		assert.Equal(t, "failed", task.state)
		assert.Equal(t, 1, task.attempts)
	})
	t.Run("the original is not in the bucket", func(t *testing.T) {
		id := insertItem(t, pool, store, alice, "lost.jpg", "photo", nil)
		store.mu.Lock()
		delete(store.objects, "media/"+alice+"/lost.jpg")
		store.mu.Unlock()
		enqueueDerive(t, pool, id)
		maker := &fakeMaker{}
		_, err := deriveNext(ctx, deriveDepsFor(pool, store, maker))
		require.NoError(t, err)
		task, _ := taskOf(t, pool, id)
		assert.Equal(t, "failed", task.state)
		require.NotNil(t, task.lastError)
		assert.Contains(t, *task.lastError, "no such object")
		assert.Zero(t, maker.callCount())
	})
	t.Run("a video whose original is not in the bucket", func(t *testing.T) {
		id := insertItem(t, pool, store, alice, "lost.mp4", "video", nil)
		store.mu.Lock()
		delete(store.objects, "media/"+alice+"/lost.mp4")
		store.mu.Unlock()
		enqueueDerive(t, pool, id)
		maker := &fakeMaker{}
		_, err := deriveNext(ctx, deriveDepsFor(pool, store, maker))
		require.NoError(t, err)
		task, _ := taskOf(t, pool, id)
		assert.Equal(t, "failed", task.state, "a HEAD finds it gone before ffprobe is asked")
		assert.Zero(t, maker.callCount())
	})
	t.Run("a long error is cut", func(t *testing.T) {
		id := insertItem(t, pool, store, alice, "long.jpg", "photo", nil)
		enqueueDerive(t, pool, id)
		_, err := deriveNext(ctx, deriveDepsFor(pool, store, &fakeMaker{err: errors.New(strings.Repeat("é", 3000))}))
		require.NoError(t, err)
		task, _ := taskOf(t, pool, id)
		require.NotNil(t, task.lastError)
		assert.LessOrEqual(t, len(*task.lastError), deriveErrorLimit)
		assert.Greater(t, len(*task.lastError), deriveErrorLimit-4)
	})
}

func TestSweepDeriveLeases_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	ctx := context.Background()
	lease := func(id string, attempts int, until string) {
		enqueueDerive(t, pool, id)
		_, err := pool.Exec(ctx, `UPDATE ml_task SET state = 'leased', attempts = $2, lease_id = gen_random_uuid(),
			run_id = 'gone', locked_until = now() + $3::interval WHERE media_id = $1`, id, attempts, until)
		require.NoError(t, err)
	}
	expired := insertItem(t, pool, store, alice, "expired.jpg", "photo", nil)
	lease(expired, 2, "-1 minute")
	last := insertItem(t, pool, store, alice, "last.jpg", "photo", nil)
	lease(last, deriveMaxAttempts, "-1 second")
	running := insertItem(t, pool, store, alice, "running.jpg", "photo", nil)
	lease(running, 1, "10 minutes")

	n, err := sweepDeriveLeases(ctx, pool)
	require.NoError(t, err)
	assert.Equal(t, int64(2), n)

	task, _ := taskOf(t, pool, expired)
	assert.Equal(t, "ready", task.state)
	assert.Equal(t, 2, task.attempts, "the attempt that ran out counts")
	assert.InDelta(t, 16, task.delay.Seconds(), 1.5)
	assert.False(t, task.leased)
	require.NotNil(t, task.lastError)
	assert.Contains(t, *task.lastError, "lease ran out")

	task, _ = taskOf(t, pool, last)
	assert.Equal(t, "failed", task.state)
	task, _ = taskOf(t, pool, running)
	assert.Equal(t, "leased", task.state)
}

func TestClaimDerive_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	ctx := context.Background()
	item := func(name, runAt, state string) string {
		id := insertItem(t, pool, store, alice, name, "photo", nil)
		enqueueDerive(t, pool, id)
		_, err := pool.Exec(ctx, `UPDATE ml_task SET run_at = now() + $2::interval, state = $3 WHERE media_id = $1`, id, runAt, state)
		require.NoError(t, err)
		return id
	}
	old := item("old.jpg", "-2 hours", "ready")
	newer := item("newer.jpg", "-1 hour", "ready")
	newest := item("newest.jpg", "0", "ready")
	item("later.jpg", "1 minute", "ready")
	item("failed.jpg", "-3 hours", "failed")
	item("done.jpg", "-3 hours", "done")

	var claimed []string
	for {
		task, ok, err := claimDerive(ctx, pool, "run-1")
		require.NoError(t, err)
		if !ok {
			break
		}
		assert.Equal(t, 1, task.attempts)
		assert.NotEmpty(t, task.leaseID)
		claimed = append(claimed, task.mediaID)
	}
	assert.Equal(t, []string{newest, newer, old}, claimed, "newest first; none before its time, none failed or done")

	var runID string
	var lockedFor float64
	require.NoError(t, pool.QueryRow(ctx, `SELECT run_id, extract(epoch FROM locked_until - now()) FROM ml_task WHERE media_id = $1`,
		newest).Scan(&runID, &lockedFor))
	assert.Equal(t, "run-1", runID)
	assert.InDelta(t, deriveLease.Seconds(), lockedFor, 5)
}

// Concurrent claims never take one task twice.
func TestClaimDerive_Concurrent_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	ctx := context.Background()
	for i := range 20 {
		enqueueDerive(t, pool, insertItem(t, pool, store, alice, string(rune('a'+i))+".jpg", "photo", nil))
	}
	var mu sync.Mutex
	seen := map[string]int{}
	var wg sync.WaitGroup
	for w := range 8 {
		wg.Go(func() {
			for {
				task, ok, err := claimDerive(ctx, pool, "run")
				if err != nil {
					t.Error(err)
					return
				}
				if !ok {
					return
				}
				mu.Lock()
				seen[task.mediaID]++
				mu.Unlock()
				_ = w
			}
		})
	}
	wg.Wait()
	assert.Len(t, seen, 20)
	for id, n := range seen {
		assert.Equal(t, 1, n, id)
	}
}

func TestRunDeriveLoop_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	id := insertItem(t, pool, store, alice, "a.jpg", "photo", nil)
	deps := deriveDepsFor(pool, store, &fakeMaker{})
	deps.idle = time.Hour // only a wake-up or the task already waiting moves it

	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		RunDeriveLoop(ctx, deps)
		close(stopped)
	}()
	enqueueDerive(t, pool, id)
	wakeDeriveLoop()
	require.Eventually(t, func() bool {
		task, _ := taskOf(t, pool, id)
		return task.state == "done"
	}, 10*time.Second, 20*time.Millisecond)
	assert.Len(t, derivativesOf(t, pool, id), 2)

	cancel()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the loop stops when its context ends")
	}
}

func TestRunBackfillDerivatives_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	bob := createUser(t, pool, "bob")
	ctx := context.Background()
	setTask := func(id, state string) {
		enqueueDerive(t, pool, id)
		lease := "NULL"
		if state == "leased" {
			lease = "gen_random_uuid()"
		}
		_, err := pool.Exec(ctx, `UPDATE ml_task SET state = $2, attempts = 3, last_error = 'x', lease_id = `+lease+`,
			locked_until = CASE WHEN $2 = 'leased' THEN now() + interval '1 minute' END WHERE media_id = $1`, id, state)
		require.NoError(t, err)
	}
	derived := func(id string, kinds ...string) {
		for _, k := range kinds {
			_, err := pool.Exec(ctx, `INSERT INTO media_derivative (media_id, kind, storage_key, width_px, height_px, size_bytes)
				VALUES ($1, $2, $3, 1, 1, 1)`, id, k, "derived/"+id+"-"+k)
			require.NoError(t, err)
		}
	}

	fresh := insertItem(t, pool, store, alice, "fresh.jpg", "photo", nil) // stored before #98: no task
	bobs := insertItem(t, pool, store, bob, "bob.jpg", "photo", nil)      // every owner's
	failed := insertItem(t, pool, store, alice, "failed.jpg", "photo", nil)
	setTask(failed, "failed")
	half := insertItem(t, pool, store, alice, "half.jpg", "photo", nil)
	setTask(half, "done")
	derived(half, "tile")
	ready := insertItem(t, pool, store, alice, "ready.jpg", "photo", nil)
	setTask(ready, "ready")
	leased := insertItem(t, pool, store, alice, "leased.jpg", "photo", nil)
	setTask(leased, "leased")
	complete := insertItem(t, pool, store, alice, "complete.jpg", "photo", nil)
	setTask(complete, "done")
	derived(complete, "tile", "preview")

	res, err := RunBackfillDerivatives(ctx, NewBackfillDerivativesDeps(pool))
	require.NoError(t, err)
	assert.Equal(t, BackfillDerivativesResult{Missing: 6, Enqueued: 2, Requeued: 2, Queued: 2}, res)

	for _, id := range []string{fresh, bobs, failed, half} {
		task, ok := taskOf(t, pool, id)
		require.True(t, ok)
		assert.Equal(t, "ready", task.state, id)
		assert.Zero(t, task.attempts, id)
		assert.Nil(t, task.lastError, id)
	}
	task, _ := taskOf(t, pool, ready)
	assert.Equal(t, 3, task.attempts, "a waiting task is left as it was")
	task, _ = taskOf(t, pool, leased)
	assert.Equal(t, "leased", task.state, "a running one too")
	task, _ = taskOf(t, pool, complete)
	assert.Equal(t, "done", task.state)

	again, err := RunBackfillDerivatives(ctx, NewBackfillDerivativesDeps(pool))
	require.NoError(t, err)
	assert.Equal(t, BackfillDerivativesResult{Missing: 6, Queued: 6}, again, "a re-run queues nothing twice")
}

// The backfill queues the newest items last, so the claim, newest task first, makes theirs first.
func TestRunBackfillDerivatives_NewestFirst_Integration(t *testing.T) {
	pool := testdb.New(t)
	alice := createUser(t, pool, "alice")
	ctx := context.Background()
	at := map[string]string{"2019.jpg": "2019-01-01", "2024.jpg": "2024-01-01", "2021.jpg": "2021-01-01"}
	ids := map[string]string{}
	for name, day := range at {
		ids[name] = insertMedia(t, pool, mediaFixture{owner: alice, filename: name, takenAt: day + "T12:00:00Z"})
	}
	undated := insertMedia(t, pool, mediaFixture{owner: alice, filename: "undated.jpg", takenAt: "2020-01-01T00:00:00Z"})
	_, err := pool.Exec(ctx, `UPDATE media SET taken_at = NULL WHERE id = $1`, undated)
	require.NoError(t, err)
	_, err = RunBackfillDerivatives(ctx, NewBackfillDerivativesDeps(pool))
	require.NoError(t, err)

	var claimed []string
	for {
		task, ok, err := claimDerive(ctx, pool, "run")
		require.NoError(t, err)
		if !ok {
			break
		}
		claimed = append(claimed, task.mediaID)
	}
	assert.Equal(t, []string{ids["2024.jpg"], ids["2021.jpg"], ids["2019.jpg"], undated}, claimed)
}

// The backfill's tasks come after every upload's still waiting, though the backfill runs later.
func TestRunBackfillDerivatives_AfterUploads_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	alice := createUser(t, pool, "alice")
	ctx := context.Background()
	old := insertMedia(t, pool, mediaFixture{owner: alice, filename: "old.jpg", takenAt: "2024-01-01T12:00:00Z"})
	// Taken "in the future" by a wrong clock: still before the upload's task.
	future := insertMedia(t, pool, mediaFixture{owner: alice, filename: "future.jpg", takenAt: "2099-01-01T12:00:00Z"})
	content := []byte("a new upload")
	up, err := (&MediaRegistrar{db: pool, storage: store}).registerMedia(ctx, alice, bytes.NewReader(content), int64(len(content)), "new.jpg", nil)
	require.NoError(t, err)
	time.Sleep(10 * time.Millisecond)
	_, err = RunBackfillDerivatives(ctx, NewBackfillDerivativesDeps(pool))
	require.NoError(t, err)

	var claimed []string
	for {
		task, ok, err := claimDerive(ctx, pool, "run")
		require.NoError(t, err)
		if !ok {
			break
		}
		claimed = append(claimed, task.mediaID)
	}
	assert.Equal(t, []string{up.mediaID, future, old}, claimed)
}

// An item deleted while the backfill reads it is skipped, not a failed run.
func TestRunBackfillDerivatives_ItemDeletedMeanwhile_Integration(t *testing.T) {
	pool := testdb.New(t)
	alice := createUser(t, pool, "alice")
	ctx := context.Background()
	kept := insertMedia(t, pool, mediaFixture{owner: alice, filename: "kept.jpg", takenAt: "2024-01-01T12:00:00Z"})
	gone := insertMedia(t, pool, mediaFixture{owner: alice, filename: "gone.jpg", takenAt: "2024-01-02T12:00:00Z"})

	// What DELETE /api/media/{id} does, held open.
	tx, err := pool.Begin(ctx)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `SELECT 1 FROM media WHERE id = $1 FOR UPDATE`, gone)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `DELETE FROM media WHERE id = $1`, gone)
	require.NoError(t, err)

	type result struct {
		res BackfillDerivativesResult
		err error
	}
	done := make(chan result)
	go func() {
		res, err := RunBackfillDerivatives(ctx, NewBackfillDerivativesDeps(pool))
		done <- result{res, err}
	}()
	select {
	case <-done:
		t.Fatal("the backfill waits for the delete")
	case <-time.After(200 * time.Millisecond):
	}
	require.NoError(t, tx.Commit(ctx))
	got := <-done
	require.NoError(t, got.err)
	assert.Equal(t, BackfillDerivativesResult{Missing: 1, Enqueued: 1}, got.res)
	_, ok := taskOf(t, pool, kept)
	assert.True(t, ok)
}

// A 360° item's tile is a view at its default view: changing the view queues it again.
func TestUpdateViewSettings_RequeuesTheTile_Integration(t *testing.T) {
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	router := newOwnershipRouter(pool, store)
	alice := createUser(t, pool, "alice")
	bob := createUser(t, pool, "bob")
	ctx := context.Background()
	sphere := insertItem(t, pool, store, alice, "s.jpg", "photo_360", nil)
	video := insertItem(t, pool, store, alice, "s.mp4", "video_360", nil)
	flat := insertItem(t, pool, store, alice, "f.jpg", "photo", nil)
	for _, id := range []string{sphere, video} {
		enqueueDerive(t, pool, id)
		_, err := pool.Exec(ctx, `UPDATE ml_task SET state = 'done', attempts = 2 WHERE media_id = $1`, id)
		require.NoError(t, err)
	}
	patch := func(user, id, body string) int {
		return do(t, router, user, http.MethodPatch, "/api/media/"+id+"/view-settings", body).Code
	}
	const view = `{"initial_yaw":0.5,"initial_pitch":0.1,"initial_fov":60}`

	assert.Equal(t, http.StatusNoContent, patch(alice, sphere, view))
	task, _ := taskOf(t, pool, sphere)
	assert.Equal(t, taskRow{state: "ready", delay: task.delay}, task, "queued again, attempts reset")

	// The same view again changes nothing to be made.
	_, err := pool.Exec(ctx, `UPDATE ml_task SET state = 'done' WHERE media_id = $1`, sphere)
	require.NoError(t, err)
	assert.Equal(t, http.StatusNoContent, patch(alice, sphere, view))
	task, _ = taskOf(t, pool, sphere)
	assert.Equal(t, "done", task.state)

	// Back to the default (nulls) is a change.
	assert.Equal(t, http.StatusNoContent, patch(alice, sphere, `{}`))
	task, _ = taskOf(t, pool, sphere)
	assert.Equal(t, "ready", task.state)

	assert.Equal(t, http.StatusNoContent, patch(alice, video, view))
	task, _ = taskOf(t, pool, video)
	assert.Equal(t, "ready", task.state, "a 360° video's tile is a view too")

	// A flat item's tile has no view.
	assert.Equal(t, http.StatusNoContent, patch(alice, flat, view))
	_, ok := taskOf(t, pool, flat)
	assert.False(t, ok)

	// Another user's item: 404, nothing written or queued.
	_, err = pool.Exec(ctx, `UPDATE ml_task SET state = 'done' WHERE media_id = $1`, sphere)
	require.NoError(t, err)
	assert.Equal(t, http.StatusNotFound, patch(bob, sphere, `{"initial_yaw":2}`))
	task, _ = taskOf(t, pool, sphere)
	assert.Equal(t, "done", task.state)
	var yaw *float64
	require.NoError(t, pool.QueryRow(ctx, `SELECT initial_yaw FROM media WHERE id = $1`, sphere).Scan(&yaw))
	assert.Nil(t, yaw)

	assert.Equal(t, http.StatusNotFound, patch(alice, "not-a-uuid", view))
}

// Tiles and previews are read like originals: only for items the caller can read.
func TestTilesAndPreviews_FollowReadAccess_Integration(t *testing.T) {
	f := newOwnershipFixture(t)
	ctx := context.Background()
	carol := createUser(t, f.pool, "carol")
	for _, k := range []struct{ kind, key string }{{"tile", "derived/a-tile.webp"}, {"preview", "derived/a-preview.jpg"}} {
		_, err := f.pool.Exec(ctx, `INSERT INTO media_derivative (media_id, kind, storage_key, width_px, height_px, size_bytes)
			VALUES ($1, $2, $3, 720, 480, 100)`, f.mediaA, k.kind, k.key)
		require.NoError(t, err)
	}
	// Bob reads A's item through an album; carol does not.
	var album string
	require.NoError(t, f.pool.QueryRow(ctx, `INSERT INTO albums (owner_id, name) VALUES ($1, 'shared') RETURNING id::text`, f.userA).Scan(&album))
	_, err := f.pool.Exec(ctx, `INSERT INTO album_members (album_id, user_id) VALUES ($1, $2), ($1, $3)`, album, f.userA, f.userB)
	require.NoError(t, err)
	_, err = f.pool.Exec(ctx, `INSERT INTO album_media (album_id, media_id, owner_id) VALUES ($1, $2, $3)`, album, f.mediaA, f.userA)
	require.NoError(t, err)

	tilesOf := func(user string) map[string]any {
		rec := do(t, f.router, user, http.MethodGet, "/api/media?include=tile", "")
		require.Equal(t, http.StatusOK, rec.Code)
		var items []map[string]any
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &items))
		out := map[string]any{}
		for _, it := range items {
			out[it["id"].(string)] = it["tile"]
		}
		return out
	}
	wantTile := map[string]any{"url": "https://s3.test/derived/a-tile.webp?tile=1&X-Amz-Signature=sig", "width": 720.0, "height": 480.0}
	a := tilesOf(f.userA)
	assert.Equal(t, wantTile, a[f.mediaA])
	assert.Contains(t, a, f.mediaAUnlocated)
	assert.Nil(t, a[f.mediaAUnlocated], "no tile made yet")
	assert.Equal(t, wantTile, tilesOf(f.userB)[f.mediaA], "a member reads a shared item's tile")
	assert.NotContains(t, tilesOf(carol), f.mediaA)

	urlOf := func(user string) (int, map[string]any) {
		rec := do(t, f.router, user, http.MethodGet, "/api/media/"+f.mediaA+"/url", "")
		var body map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		return rec.Code, body
	}
	code, body := urlOf(f.userB)
	require.Equal(t, http.StatusOK, code)
	assert.Equal(t, "https://s3.test/derived/a-preview.jpg?X-Amz-Signature=sig", body["preview_url"])
	code, _ = urlOf(carol)
	assert.Equal(t, http.StatusNotFound, code)

	rec := do(t, f.router, f.userA, http.MethodGet, "/api/media?include=tile&limit=501", "")
	assert.Equal(t, http.StatusBadRequest, rec.Code)
}

func TestDeleteMedia_DeletesDerivatives_Integration(t *testing.T) {
	f := newOwnershipFixture(t)
	ctx := context.Background()
	for _, k := range []struct{ kind, key string }{{"tile", "derived/a-tile.webp"}, {"preview", "derived/a-preview.jpg"}} {
		_, err := f.pool.Exec(ctx, `INSERT INTO media_derivative (media_id, kind, storage_key, width_px, height_px, size_bytes)
			VALUES ($1, $2, $3, 1, 1, 1)`, f.mediaA, k.kind, k.key)
		require.NoError(t, err)
	}
	enqueueDerive(t, f.pool, f.mediaA)

	rec := do(t, f.router, f.userB, http.MethodDelete, "/api/media/"+f.mediaA, "")
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Empty(t, f.store.deletedKeys(), "another user's delete removes nothing")

	rec = do(t, f.router, f.userA, http.MethodDelete, "/api/media/"+f.mediaA, "")
	require.Equal(t, http.StatusNoContent, rec.Code)
	assert.Equal(t, []string{"media/" + f.userA + "/a1.jpg", "derived/a-preview.jpg", "derived/a-tile.webp"}, f.store.deletedKeys())
	var n int
	require.NoError(t, f.pool.QueryRow(ctx,
		`SELECT (SELECT count(*) FROM media_derivative) + (SELECT count(*) FROM ml_task)`).Scan(&n))
	assert.Zero(t, n, "rows and task go with the item")
}

// From upload to a grid's tile, with the real commands (CI installs them).
func TestDerive_RealTools_Integration(t *testing.T) {
	if err := derive.CheckTools(); err != nil {
		t.Skipf("derive: %v", err)
	}
	pool := testdb.New(t)
	store := &fakeObjectStore{}
	router := newOwnershipRouter(pool, store)
	alice := createUser(t, pool, "alice")
	ctx := context.Background()

	img := image.NewRGBA(image.Rect(0, 0, 1200, 800))
	for y := range 800 {
		for x := range 1200 {
			img.Set(x, y, color.RGBA{uint8(x), uint8(y), 90, 255})
		}
	}
	var b bytes.Buffer
	require.NoError(t, jpeg.Encode(&b, img, nil))
	file := exiftest.WithExif(b.Bytes(), exiftest.Photo{
		Make: "GeoGallery-test-camera", DateTimeOriginal: "2024:05:01 12:00:00",
		GPS: &exiftest.GPS{Lat: 50.06143, Lng: 19.93658},
	})
	res, err := (&MediaRegistrar{db: pool, storage: store}).registerMedia(ctx, alice, bytes.NewReader(file), int64(len(file)), "a.jpg", nil)
	require.NoError(t, err)
	var key string
	require.NoError(t, pool.QueryRow(ctx, `SELECT storage_key FROM media WHERE id = $1`, res.mediaID).Scan(&key))
	store.mu.Lock()
	store.objects = map[string][]byte{key: file} // the fake upload keeps no bytes
	store.mu.Unlock()

	worked, err := deriveNext(ctx, DeriveDeps{db: pool, storage: store, maker: derive.New(), runID: "test"})
	require.NoError(t, err)
	require.True(t, worked)
	task, _ := taskOf(t, pool, res.mediaID)
	require.Equal(t, "done", task.state, "last error: %v", task.lastError)

	d := derivativesOf(t, pool, res.mediaID)
	assert.Equal(t, [2]int{720, 480}, [2]int{d["tile"].width, d["tile"].height})
	assert.Equal(t, [2]int{1200, 800}, [2]int{d["preview"].width, d["preview"].height})
	for _, k := range []string{d["tile"].key, d["preview"].key} {
		store.mu.Lock()
		obj := store.objects[k]
		store.mu.Unlock()
		require.NotEmpty(t, obj)
		assert.Equal(t, d[map[bool]string{true: "tile", false: "preview"}[strings.HasSuffix(k, ".webp")]].size, int64(len(obj)))
		assert.NotContains(t, string(obj), "Exif", "metadata stripped")
		assert.NotContains(t, string(obj), "GeoGallery-test-camera")
	}

	rec := do(t, router, alice, http.MethodGet, "/api/media?include=tile", "")
	require.Equal(t, http.StatusOK, rec.Code)
	var items []struct {
		Tile *mediaTile `json:"tile"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &items))
	require.Len(t, items, 1)
	require.NotNil(t, items[0].Tile)
	assert.Equal(t, mediaTile{URL: "https://s3.test/" + d["tile"].key + "?tile=1&X-Amz-Signature=sig", Width: 720, Height: 480}, *items[0].Tile)
}
