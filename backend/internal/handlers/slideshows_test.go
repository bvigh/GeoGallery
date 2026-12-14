package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	testShowID      = "33333333-3333-4333-8333-333333333333"
	testShowAlbumID = "22222222-2222-4222-8222-222222222222"
	testShowItemID  = "44444444-4444-4444-8444-444444444444"
	testShowItem2ID = "55555555-5555-4555-8555-555555555555"
	testShowTripID  = "66666666-6666-4666-8666-666666666666"

	// invalidSaveBody is the 400 of a PUT body that is not the JSON object the route takes.
	invalidSaveBody = "invalid body: want a JSON object with version, name, photo_s, transition, auto_motion, video_sound, trail and entries"
	// invalidCreateBody is the 400 of a create body that is not the JSON object the route takes.
	invalidCreateBody = "invalid body: want a JSON object with name and trip_id"
)

// --- a fake database -------------------------------------------------------------------------

// slideshowAnswer is how a fake answers a statement: the rows a query returns (a QueryRow takes
// the first, and none is pgx.ErrNoRows; an Exec reports their number as rows affected), or the
// error it fails with.
type slideshowAnswer func(sql string, args []any) ([][]any, error)

// fakeSlideshowConn answers statements and records every one, with its arguments, in calls.
type fakeSlideshowConn struct {
	answer slideshowAnswer
	calls  *[]slideshowCall
}

type slideshowCall struct {
	sql  string
	args []any
}

func (c *fakeSlideshowConn) run(sql string, args []any) ([][]any, error) {
	*c.calls = append(*c.calls, slideshowCall{sql, args})
	if c.answer == nil {
		return nil, errors.New("fake: no statement expected")
	}
	return c.answer(sql, args)
}

func (c *fakeSlideshowConn) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	rows, err := c.run(sql, args)
	if err != nil {
		return nil, err
	}
	return &fakeSlideshowRows{rows: rows}, nil
}

func (c *fakeSlideshowConn) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	rows, err := c.run(sql, args)
	return fakeSlideshowRow{rows: rows, err: err}
}

func (c *fakeSlideshowConn) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	rows, err := c.run(sql, args)
	return pgconn.NewCommandTag(fmt.Sprintf("EXEC %d", len(rows))), err
}

// fakeSlideshowDB is the pool: its own statements, and one transaction per Begin in turn.
type fakeSlideshowDB struct {
	fakeSlideshowConn
	txs    []*fakeSlideshowTx
	begins int
	opts   []pgx.TxOptions
}

func newFakeSlideshowDB(answer slideshowAnswer, txAnswers ...slideshowAnswer) *fakeSlideshowDB {
	calls := &[]slideshowCall{}
	db := &fakeSlideshowDB{fakeSlideshowConn: fakeSlideshowConn{answer: answer, calls: calls}}
	for _, a := range txAnswers {
		db.txs = append(db.txs, &fakeSlideshowTx{fakeSlideshowConn: fakeSlideshowConn{answer: a, calls: calls}})
	}
	return db
}

func (d *fakeSlideshowDB) Begin(ctx context.Context) (pgx.Tx, error) {
	return d.BeginTx(ctx, pgx.TxOptions{})
}

func (d *fakeSlideshowDB) BeginTx(_ context.Context, opts pgx.TxOptions) (pgx.Tx, error) {
	d.begins++
	d.opts = append(d.opts, opts)
	if d.begins > len(d.txs) {
		return nil, errors.New("fake: no transaction expected")
	}
	return d.txs[d.begins-1], nil
}

// sqls returns every statement run, on the pool and in its transactions, in order.
func (d *fakeSlideshowDB) sqls() []string {
	var out []string
	for _, c := range *d.calls {
		out = append(out, c.sql)
	}
	return out
}

// call returns the arguments of the first run of sql, failing the test when it never ran.
func (d *fakeSlideshowDB) call(t *testing.T, sql string) []any {
	t.Helper()
	for _, c := range *d.calls {
		if c.sql == sql {
			return c.args
		}
	}
	require.Failf(t, "statement never ran", "%s", sql)
	return nil
}

func (d *fakeSlideshowDB) ran(sql string) bool {
	for _, c := range *d.calls {
		if c.sql == sql {
			return true
		}
	}
	return false
}

func (d *fakeSlideshowDB) commits() int {
	n := 0
	for _, tx := range d.txs {
		if tx.committed {
			n++
		}
	}
	return n
}

type fakeSlideshowTx struct {
	fakeSlideshowConn
	committed bool
}

func (tx *fakeSlideshowTx) Commit(context.Context) error {
	tx.committed = true
	return nil
}
func (tx *fakeSlideshowTx) Rollback(context.Context) error        { return nil }
func (tx *fakeSlideshowTx) Begin(context.Context) (pgx.Tx, error) { panic("unexpected") }
func (tx *fakeSlideshowTx) LargeObjects() pgx.LargeObjects        { panic("unexpected") }
func (tx *fakeSlideshowTx) Conn() *pgx.Conn                       { panic("unexpected") }
func (tx *fakeSlideshowTx) SendBatch(context.Context, *pgx.Batch) pgx.BatchResults {
	panic("unexpected")
}
func (tx *fakeSlideshowTx) CopyFrom(context.Context, pgx.Identifier, []string, pgx.CopyFromSource) (int64, error) {
	panic("unexpected")
}
func (tx *fakeSlideshowTx) Prepare(context.Context, string, string) (*pgconn.StatementDescription, error) {
	panic("unexpected")
}

type fakeSlideshowRow struct {
	rows [][]any
	err  error
}

func (r fakeSlideshowRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(r.rows) == 0 {
		return pgx.ErrNoRows
	}
	return assignScan(dest, r.rows[0])
}

type fakeSlideshowRows struct {
	rows [][]any
	pos  int
}

func (r *fakeSlideshowRows) Next() bool {
	r.pos++
	return r.pos <= len(r.rows)
}
func (r *fakeSlideshowRows) Scan(dest ...any) error { return assignScan(dest, r.rows[r.pos-1]) }
func (r *fakeSlideshowRows) Err() error             { return nil }
func (r *fakeSlideshowRows) Close()                 {}
func (r *fakeSlideshowRows) CommandTag() pgconn.CommandTag {
	return pgconn.NewCommandTag("SELECT " + fmt.Sprint(len(r.rows)))
}
func (r *fakeSlideshowRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *fakeSlideshowRows) Values() ([]any, error)                       { return r.rows[r.pos-1], nil }
func (r *fakeSlideshowRows) RawValues() [][]byte                          { return nil }
func (r *fakeSlideshowRows) Conn() *pgx.Conn                              { return nil }

// assignScan puts row's values into dest as pgx would: nil as the zero value (a nil pointer), a
// value into a pointer to its type, numbers converted (a float64 into a float32).
func assignScan(dest []any, row []any) error {
	if len(dest) != len(row) {
		return fmt.Errorf("fake: a row of %d columns scanned into %d", len(row), len(dest))
	}
	for i, d := range dest {
		target := reflect.ValueOf(d).Elem()
		if row[i] == nil {
			target.SetZero()
			continue
		}
		v := reflect.ValueOf(row[i])
		if target.Kind() == reflect.Pointer && v.Kind() != reflect.Pointer {
			p := reflect.New(target.Type().Elem())
			p.Elem().Set(v.Convert(target.Type().Elem()))
			target.Set(p)
			continue
		}
		target.Set(v.Convert(target.Type()))
	}
	return nil
}

// fakeTileSigner signs every key, or fails with err.
type fakeTileSigner struct {
	err  error
	keys []string
}

func (s *fakeTileSigner) PresignGetTile(_ context.Context, key string) (string, error) {
	s.keys = append(s.keys, key)
	if s.err != nil {
		return "", s.err
	}
	return "https://s3.test/" + key + "?tile=1", nil
}

// --- requests and bodies ----------------------------------------------------------------------

// slideshowRequest is a request to a slideshow route with {id} set and the test user signed in.
func slideshowRequest(method, target, id string, body io.Reader) *http.Request {
	r := httptest.NewRequest(method, target, body)
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("id", id)
	r = r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
	return withTestUser(r)
}

// unreadBody fails nothing, and tells whether the handler read it.
type unreadBody struct{ read bool }

func (b *unreadBody) Read([]byte) (int, error) {
	b.read = true
	return 0, io.EOF
}

// showBody is a valid PUT body with mutate applied to it.
func showBody(mutate func(m map[string]any)) string {
	m := map[string]any{"version": 1, "name": "Lake", "photo_s": 5, "transition": "fade",
		"auto_motion": true, "video_sound": true, "trail": true, "entries": []any{}}
	if mutate != nil {
		mutate(m)
	}
	b, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	return string(b)
}

func withEntries(entries ...any) func(map[string]any) {
	return func(m map[string]any) { m["entries"] = entries }
}

func setKey(key string, value any) func(map[string]any) {
	return func(m map[string]any) { m[key] = value }
}

func withoutKey(key string) func(map[string]any) {
	return func(m map[string]any) { delete(m, key) }
}

// showEntry is an entry of testShowItemID with extra keys.
func showEntry(extra map[string]any) map[string]any {
	e := map[string]any{"media_id": testShowItemID}
	for k, v := range extra {
		e[k] = v
	}
	return e
}

// motionEntry is an entry of testShowItemID whose motion is raw.
func motionEntry(raw string) map[string]any {
	return showEntry(map[string]any{"motion": json.RawMessage(raw)})
}

// flatFrames is n flat keyframes, t from 0 in steps of 1/n.
func flatFrames(n int) string {
	frames := make([]string, n)
	for i := range frames {
		frames[i] = fmt.Sprintf(`{"t":%v,"x":0.5,"y":0.5,"zoom":1.5}`, float64(i)/float64(n))
	}
	return "[" + strings.Join(frames, ",") + "]"
}

func decodeSave(t *testing.T, body string) (slideshowSave, error) {
	t.Helper()
	var in slideshowSaveInput
	dec := json.NewDecoder(strings.NewReader(body))
	dec.DisallowUnknownFields()
	require.NoError(t, dec.Decode(&in), body)
	return validateSlideshowSave(in)
}

// --- validation -------------------------------------------------------------------------------

func TestValidateSlideshowSave_AcceptsEveryBound(t *testing.T) {
	fourPi, halfPi := 4*math.Pi, math.Pi/2
	thousand := make([]any, maxSlideshowEntries)
	for i := range thousand {
		thousand[i] = showEntry(nil)
	}
	tests := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{"no entries", nil},
		{"1,000 entries", withEntries(thousand...)},
		{"photo_s at 0.5", setKey("photo_s", 0.5)},
		{"photo_s at 600", setKey("photo_s", 600)},
		{"cut", setKey("transition", "cut")},
		{"every switch off", func(m map[string]any) { m["auto_motion"], m["video_sound"], m["trail"] = false, false, false }},
		{"a duration of 0.5", withEntries(showEntry(map[string]any{"duration_s": 0.5}))},
		{"a duration of 600", withEntries(showEntry(map[string]any{"duration_s": 600}))},
		{"every optional key null", withEntries(showEntry(map[string]any{"duration_s": nil, "clip_start_s": nil,
			"clip_end_s": nil, "sound": nil, "motion": nil}))},
		{"a clip of exactly 0.5 s from 0", withEntries(showEntry(map[string]any{"clip_start_s": 0, "clip_end_s": 0.5}))},
		{"a clip's start alone, at the last second", withEntries(showEntry(map[string]any{"clip_start_s": 86400}))},
		{"a clip's end alone, at the last second", withEntries(showEntry(map[string]any{"clip_end_s": 86400}))},
		{"a clip's end alone, at 0.5 s", withEntries(showEntry(map[string]any{"clip_end_s": 0.5}))},
		{"sound off", withEntries(showEntry(map[string]any{"sound": false}))},
		{"32 keyframes", withEntries(motionEntry(flatFrames(32)))},
		{"one keyframe", withEntries(motionEntry(`[{"t":0,"x":0,"y":1,"zoom":16}]`))},
		{"flat bounds", withEntries(motionEntry(`[{"t":0,"x":0,"y":0,"zoom":1},{"t":86400,"x":1,"y":1,"zoom":16}]`))},
		{"360° bounds", withEntries(motionEntry(fmt.Sprintf(
			`[{"t":0,"yaw":%v,"pitch":%v,"fov":30},{"t":1,"yaw":%v,"pitch":%v,"fov":110}]`, -fourPi, -halfPi, fourPi, halfPi)))},
		{"the same item twice", withEntries(showEntry(nil), showEntry(nil))},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := decodeSave(t, showBody(tt.mutate))
			assert.NoError(t, err)
		})
	}

	t.Run("the values as validated", func(t *testing.T) {
		v, err := decodeSave(t, showBody(func(m map[string]any) {
			m["version"], m["name"], m["photo_s"], m["transition"] = 7, "  Lake Balaton  ", 2.5, "cut"
			m["auto_motion"], m["video_sound"], m["trail"] = false, true, false
			m["entries"] = []any{showEntry(map[string]any{"media_id": strings.ToUpper(testShowItemID), "duration_s": 3}),
				showEntry(map[string]any{"media_id": testShowItem2ID, "clip_start_s": 1, "clip_end_s": 4, "sound": false})}
		}))
		require.NoError(t, err)
		assert.Equal(t, 7, v.version)
		assert.Equal(t, "Lake Balaton", v.name, "trimmed, as an album's name")
		assert.Equal(t, 2.5, v.photoS)
		assert.Equal(t, "cut", v.transition)
		assert.Equal(t, []bool{false, true, false}, []bool{v.autoMotion, v.videoSound, v.trail})
		require.Len(t, v.entries, 2)
		assert.Equal(t, testShowItemID, v.entries[0].mediaID, "in canonical form")
		assert.Equal(t, 3.0, *v.entries[0].durationS)
		assert.Nil(t, v.entries[0].clipStartS)
		assert.Nil(t, v.entries[0].motion)
		assert.Equal(t, 1.0, *v.entries[1].clipStartS)
		assert.Equal(t, 4.0, *v.entries[1].clipEndS)
		assert.False(t, *v.entries[1].sound)
	})
}

// Motion is stored from the validated keyframes, never as the client spelled it: exactly its
// kind's four keys, in one order, the numbers in their shortest form.
func TestValidateSlideshowSave_MotionIsMarshalledAgain(t *testing.T) {
	v, err := decodeSave(t, showBody(withEntries(
		motionEntry(` [ {"zoom": 2.50, "y": 25e-2, "x": 0.5, "t": 0} , {"t":1.0,"x":0.5,"y":0.5,"zoom":1.000} ] `),
		motionEntry(`[{"fov":75.0,"pitch":-0.0,"yaw":1E-1,"t":0},{"t":2,"yaw":0.2,"pitch":0.1,"fov":60}]`),
		showEntry(map[string]any{"motion": nil}),
	)))
	require.NoError(t, err)
	require.Len(t, v.entries, 3)
	assert.Equal(t, `[{"t":0,"x":0.5,"y":0.25,"zoom":2.5},{"t":1,"x":0.5,"y":0.5,"zoom":1}]`, v.entries[0].motion.json())
	assert.Equal(t, `[{"t":0,"yaw":0.1,"pitch":-0,"fov":75},{"t":2,"yaw":0.2,"pitch":0.1,"fov":60}]`, v.entries[1].motion.json())
	assert.Nil(t, v.entries[2].motion, "null is the default motion")

	cols := entryColumns(v.entries)
	require.Len(t, cols, 6)
	motions := cols[5].([]*string)
	require.Len(t, motions, 3)
	assert.Equal(t, v.entries[0].motion.json(), *motions[0])
	assert.Equal(t, v.entries[1].motion.json(), *motions[1])
	assert.Nil(t, motions[2], "stored as NULL")
	assert.Equal(t, []string{testShowItemID, testShowItemID, testShowItemID}, cols[0])
}

// Every refusal of a PUT body is a 400 with its reason, before any database work.
func TestUpdateSlideshow_RefusesBodiesBeforeTheDatabase(t *testing.T) {
	over := make([]any, maxSlideshowEntries+1)
	for i := range over {
		over[i] = showEntry(nil)
	}
	tests := []struct {
		name string
		body string
		want string
	}{
		{"not JSON", `version=1`, invalidSaveBody},
		{"empty", ``, invalidSaveBody},
		{"an array", `[]`, invalidSaveBody},
		{"data after the object", showBody(nil) + `{}`, invalidSaveBody},
		{"an unknown key", showBody(setKey("music", "none")), invalidSaveBody},
		{"an unknown key in an entry", showBody(withEntries(showEntry(map[string]any{"volume": 1}))), invalidSaveBody},
		{"a version that is not an integer", showBody(setKey("version", 1.5)), invalidSaveBody},
		{"a version as text", showBody(setKey("version", "1")), invalidSaveBody},
		{"a switch as text", showBody(setKey("trail", "true")), invalidSaveBody},
		{"entries not an array", showBody(setKey("entries", map[string]any{})), invalidSaveBody},
		{"a media_id that is a number", showBody(withEntries(showEntry(map[string]any{"media_id": 7}))), invalidSaveBody},
		{"version 0", showBody(setKey("version", 0)), "version must be 1 or more"},
		{"version -1", showBody(setKey("version", -1)), "version must be 1 or more"},
		{"an empty name", showBody(setKey("name", "")), "name must be 1-200 characters"},
		{"a name of spaces", showBody(setKey("name", "   ")), "name must be 1-200 characters"},
		{"a name of 201 characters", showBody(setKey("name", strings.Repeat("é", 201))), "name must be 1-200 characters"},
		{"a name with NUL", showBody(setKey("name", "a\x00b")), "name must be 1-200 characters"},
		{"photo_s below 0.5", showBody(setKey("photo_s", 0.49)), "photo_s must be 0.5 to 600 seconds"},
		{"photo_s 0", showBody(setKey("photo_s", 0)), "photo_s must be 0.5 to 600 seconds"},
		{"photo_s above 600", showBody(setKey("photo_s", 600.01)), "photo_s must be 0.5 to 600 seconds"},
		{"another transition", showBody(setKey("transition", "dissolve")), "transition must be cut or fade"},
		{"a transition in capitals", showBody(setKey("transition", "Fade")), "transition must be cut or fade"},
		{"an empty transition", showBody(setKey("transition", "")), "transition must be cut or fade"},
		{"1,001 entries", showBody(withEntries(over...)), "a slideshow holds at most 1,000 entries"},
		{"an entry without media_id", showBody(withEntries(map[string]any{"duration_s": 3})), "invalid media_id in entry 1"},
		{"a null media_id", showBody(withEntries(showEntry(map[string]any{"media_id": nil}))), "invalid media_id in entry 1"},
		{"a malformed media_id", showBody(withEntries(showEntry(map[string]any{"media_id": "nope"}))), "invalid media_id in entry 1"},
		{"the second entry's", showBody(withEntries(showEntry(nil), showEntry(map[string]any{"media_id": ""}))), "invalid media_id in entry 2"},
		{"a duration below 0.5", showBody(withEntries(showEntry(nil), showEntry(map[string]any{"duration_s": 0.4}))),
			"entry 2: duration_s must be 0.5 to 600 seconds"},
		{"a duration above 600", showBody(withEntries(showEntry(map[string]any{"duration_s": 600.5}))),
			"entry 1: duration_s must be 0.5 to 600 seconds"},
		{"a clip starting before 0", showBody(withEntries(showEntry(map[string]any{"clip_start_s": -0.001}))),
			"entry 1: clip_start_s must be 0 to 86400 seconds"},
		{"a clip starting after a day", showBody(withEntries(showEntry(map[string]any{"clip_start_s": 86400.5}))),
			"entry 1: clip_start_s must be 0 to 86400 seconds"},
		{"a clip ending at 0", showBody(withEntries(showEntry(map[string]any{"clip_end_s": 0}))),
			"entry 1: clip_end_s must be more than 0 and at most 86400 seconds"},
		{"a clip ending before 0", showBody(withEntries(showEntry(map[string]any{"clip_end_s": -2}))),
			"entry 1: clip_end_s must be more than 0 and at most 86400 seconds"},
		{"a clip ending after a day", showBody(withEntries(showEntry(map[string]any{"clip_end_s": 86400.01}))),
			"entry 1: clip_end_s must be more than 0 and at most 86400 seconds"},
		{"a clip under 0.5 s", showBody(withEntries(showEntry(map[string]any{"clip_start_s": 10, "clip_end_s": 10.4}))),
			"entry 1: a clip must end at least 0.5 seconds after it starts"},
		{"a clip ending before it starts", showBody(withEntries(showEntry(map[string]any{"clip_start_s": 10, "clip_end_s": 5}))),
			"entry 1: a clip must end at least 0.5 seconds after it starts"},
		{"a clip under 0.5 s from 0", showBody(withEntries(showEntry(map[string]any{"clip_start_s": 0, "clip_end_s": 0.05}))),
			"entry 1: a clip must end at least 0.5 seconds after it starts"},
		{"a clip's end alone under 0.5 s: it starts at 0", showBody(withEntries(showEntry(map[string]any{"clip_end_s": 0.05}))),
			"entry 1: a clip must end at least 0.5 seconds after it starts"},
		{"a clip's end alone just under 0.5 s", showBody(withEntries(showEntry(map[string]any{"clip_end_s": 0.499}))),
			"entry 1: a clip must end at least 0.5 seconds after it starts"},
		{"motion an object", showBody(withEntries(motionEntry(`{"t":0,"x":0.5,"y":0.5,"zoom":1}`))),
			"entry 1: motion must be null or an array of keyframes, each an object of numbers"},
		{"motion text", showBody(withEntries(motionEntry(`"zoom in"`))),
			"entry 1: motion must be null or an array of keyframes, each an object of numbers"},
		{"motion of numbers", showBody(withEntries(motionEntry(`[1,2]`))),
			"entry 1: motion must be null or an array of keyframes, each an object of numbers"},
		{"a keyframe value as text", showBody(withEntries(motionEntry(`[{"t":"0","x":0.5,"y":0.5,"zoom":1}]`))),
			"entry 1: motion must be null or an array of keyframes, each an object of numbers"},
		{"a nested keyframe value", showBody(withEntries(motionEntry(`[{"t":0,"x":[0.5],"y":0.5,"zoom":1}]`))),
			"entry 1: motion must be null or an array of keyframes, each an object of numbers"},
		{"no keyframes", showBody(withEntries(motionEntry(`[]`))), "entry 1: motion must have 1 to 32 keyframes"},
		{"33 keyframes", showBody(withEntries(motionEntry(flatFrames(33)))), "entry 1: motion must have 1 to 32 keyframes"},
		{"a keyframe without zoom", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5}]`))),
			"entry 1: keyframe 1 must have exactly t, x, y and zoom, or t, yaw, pitch and fov"},
		{"a keyframe without t", showBody(withEntries(motionEntry(`[{"yaw":0,"pitch":0,"fov":60}]`))),
			"entry 1: keyframe 1 must have exactly t, x, y and zoom, or t, yaw, pitch and fov"},
		{"a keyframe with a key too many", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5,"zoom":1,"fov":60}]`))),
			"entry 1: keyframe 1 must have exactly t, x, y and zoom, or t, yaw, pitch and fov"},
		{"a keyframe of both kinds' keys", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5,"fov":60}]`))),
			"entry 1: keyframe 1 must have exactly t, x, y and zoom, or t, yaw, pitch and fov"},
		{"an empty keyframe", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5,"zoom":1},{}]`))),
			"entry 1: keyframe 2 must have exactly t, x, y and zoom, or t, yaw, pitch and fov"},
		{"a misspelt key", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5,"Zoom":1}]`))),
			"entry 1: keyframe 1 must have exactly t, x, y and zoom, or t, yaw, pitch and fov"},
		{"a null value", showBody(withEntries(motionEntry(`[{"t":0,"x":null,"y":0.5,"zoom":1}]`))),
			"entry 1: keyframe 1: every value must be a number"},
		{"keyframes of two kinds", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5,"zoom":1},{"t":1,"yaw":0,"pitch":0,"fov":60}]`))),
			"entry 1: keyframes must all be of one kind: x, y and zoom, or yaw, pitch and fov"},
		{"t before 0", showBody(withEntries(motionEntry(`[{"t":-0.1,"x":0.5,"y":0.5,"zoom":1}]`))),
			"entry 1: keyframe 1: t must be 0 to 86400"},
		{"t after a day", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5,"zoom":1},{"t":86400.5,"x":0.5,"y":0.5,"zoom":1}]`))),
			"entry 1: keyframe 2: t must be 0 to 86400"},
		{"yaw past 4π", showBody(withEntries(motionEntry(`[{"t":0,"yaw":12.6,"pitch":0,"fov":60}]`))),
			"entry 1: keyframe 1: yaw must be within ±4π radians"},
		{"yaw past -4π", showBody(withEntries(motionEntry(`[{"t":0,"yaw":-12.6,"pitch":0,"fov":60}]`))),
			"entry 1: keyframe 1: yaw must be within ±4π radians"},
		{"pitch past π/2", showBody(withEntries(motionEntry(`[{"t":0,"yaw":0,"pitch":1.58,"fov":60}]`))),
			"entry 1: keyframe 1: pitch must be within ±π/2 radians"},
		{"pitch past -π/2", showBody(withEntries(motionEntry(`[{"t":0,"yaw":0,"pitch":-1.58,"fov":60}]`))),
			"entry 1: keyframe 1: pitch must be within ±π/2 radians"},
		{"fov below 30", showBody(withEntries(motionEntry(`[{"t":0,"yaw":0,"pitch":0,"fov":29.9}]`))),
			"entry 1: keyframe 1: fov must be 30 to 110 degrees"},
		{"fov above 110", showBody(withEntries(motionEntry(`[{"t":0,"yaw":0,"pitch":0,"fov":110.1}]`))),
			"entry 1: keyframe 1: fov must be 30 to 110 degrees"},
		{"x below 0", showBody(withEntries(motionEntry(`[{"t":0,"x":-0.01,"y":0.5,"zoom":1}]`))),
			"entry 1: keyframe 1: x and y must be 0 to 1"},
		{"y above 1", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":1.01,"zoom":1}]`))),
			"entry 1: keyframe 1: x and y must be 0 to 1"},
		{"zoom below 1", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5,"zoom":0.99}]`))),
			"entry 1: keyframe 1: zoom must be 1 to 16"},
		{"zoom above 16", showBody(withEntries(motionEntry(`[{"t":0,"x":0.5,"y":0.5,"zoom":16.5}]`))),
			"entry 1: keyframe 1: zoom must be 1 to 16"},
		{"two keyframes at one time", showBody(withEntries(motionEntry(`[{"t":0.5,"x":0.5,"y":0.5,"zoom":1},{"t":0.5,"x":0.5,"y":0.5,"zoom":2}]`))),
			"entry 1: keyframe times must be strictly ascending"},
		{"keyframes going back", showBody(withEntries(motionEntry(`[{"t":0,"yaw":0,"pitch":0,"fov":60},{"t":2,"yaw":0,"pitch":0,"fov":60},{"t":1,"yaw":0,"pitch":0,"fov":60}]`))),
			"entry 1: keyframe times must be strictly ascending"},
	}
	for _, key := range []string{"version", "name", "photo_s", "transition", "auto_motion", "video_sound", "trail", "entries"} {
		tests = append(tests,
			struct{ name, body, want string }{"without " + key, showBody(withoutKey(key)), key + " is required"},
			struct{ name, body, want string }{key + " null", showBody(setKey(key, nil)), key + " is required"})
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			db := newFakeSlideshowDB(nil)
			h := &SlideshowHandler{db: db}
			w := httptest.NewRecorder()
			h.Update(w, slideshowRequest(http.MethodPut, "/api/slideshows/"+testShowID, testShowID, strings.NewReader(tt.body)))

			assert.Equal(t, http.StatusBadRequest, w.Code)
			assert.Equal(t, tt.want+"\n", w.Body.String())
			assert.Empty(t, db.sqls(), "refused before any database work")
			assert.Zero(t, db.begins)
		})
	}
}

// What an entry may hold depends on its item's type, read in the save's transaction.
func TestSlideshowEntryFitsItem(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	b := func(v bool) *bool { return &v }
	path := func(raw string) *cameraPath {
		p, err := parseCameraPath(json.RawMessage(raw))
		require.NoError(t, err)
		return p
	}
	flat := path(`[{"t":0,"x":0.5,"y":0.5,"zoom":1},{"t":1,"x":0.5,"y":0.5,"zoom":2}]`)
	flatPastOne := path(`[{"t":0,"x":0.5,"y":0.5,"zoom":1},{"t":4,"x":0.5,"y":0.5,"zoom":2}]`)
	sphere := path(`[{"t":0,"yaw":0,"pitch":0,"fov":60},{"t":1,"yaw":1,"pitch":0,"fov":60}]`)
	spherePastOne := path(`[{"t":0,"yaw":0,"pitch":0,"fov":60},{"t":12,"yaw":1,"pitch":0,"fov":60}]`)

	tests := []struct {
		name      string
		entry     slideshowEntryValue
		mediaType string
		want      string // "" for a fit
	}{
		{"a plain photo", slideshowEntryValue{}, "photo", ""},
		{"a plain video", slideshowEntryValue{}, "video_360", ""},
		{"a photo's duration", slideshowEntryValue{durationS: f(3)}, "photo", ""},
		{"a 360° photo's duration", slideshowEntryValue{durationS: f(3)}, "photo_360", ""},
		{"a video's duration", slideshowEntryValue{durationS: f(3)}, "video", "entry 4: duration_s is only for photos; a video plays its clip"},
		{"a 360° video's duration", slideshowEntryValue{durationS: f(3)}, "video_360", "entry 4: duration_s is only for photos; a video plays its clip"},
		{"a video's clip and sound", slideshowEntryValue{clipStartS: f(1), clipEndS: f(3), sound: b(false)}, "video", ""},
		{"a photo's clip start", slideshowEntryValue{clipStartS: f(1)}, "photo", "entry 4: a clip is only for videos"},
		{"a 360° photo's clip end", slideshowEntryValue{clipEndS: f(3)}, "photo_360", "entry 4: a clip is only for videos"},
		{"a photo's sound", slideshowEntryValue{sound: b(true)}, "photo", "entry 4: sound is only for videos"},
		{"flat keyframes on a photo", slideshowEntryValue{motion: flat}, "photo", ""},
		{"flat keyframes on a video, past 1 s", slideshowEntryValue{motion: flatPastOne}, "video", ""},
		{"360° keyframes on a 360° photo", slideshowEntryValue{motion: sphere}, "photo_360", ""},
		{"360° keyframes on a 360° video, past 1 s", slideshowEntryValue{motion: spherePastOne}, "video_360", ""},
		{"360° keyframes on a photo", slideshowEntryValue{motion: sphere}, "photo", "entry 4: a flat item takes keyframes of t, x, y and zoom"},
		{"360° keyframes on a video", slideshowEntryValue{motion: sphere}, "video", "entry 4: a flat item takes keyframes of t, x, y and zoom"},
		{"flat keyframes on a 360° photo", slideshowEntryValue{motion: flat}, "photo_360", "entry 4: a 360° item takes keyframes of t, yaw, pitch and fov"},
		{"flat keyframes on a 360° video", slideshowEntryValue{motion: flat}, "video_360", "entry 4: a 360° item takes keyframes of t, yaw, pitch and fov"},
		{"a photo's keyframes past 1", slideshowEntryValue{motion: flatPastOne}, "photo", "entry 4: a photo's keyframe times are fractions of its slide, 0 to 1"},
		{"a 360° photo's keyframes past 1", slideshowEntryValue{motion: spherePastOne}, "photo_360", "entry 4: a photo's keyframe times are fractions of its slide, 0 to 1"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := slideshowEntryFitsItem(4, tt.entry, tt.mediaType)
			if tt.want == "" {
				assert.NoError(t, err)
			} else {
				assert.EqualError(t, err, tt.want)
			}
		})
	}
}

func TestSlideshowSelectionRefusal(t *testing.T) {
	tests := []struct {
		n       int64
		want    string
		refused bool
	}{
		{0, "No item of the album matches this selection.", true},
		{1, "", false},
		{999, "", false},
		{1000, "", false},
		{1001, "This selection has 1,001 items. A slideshow holds at most 1,000.", true},
		{1450, "This selection has 1,450 items. A slideshow holds at most 1,000.", true},
		{1000001, "This selection has 1,000,001 items. A slideshow holds at most 1,000.", true},
	}
	for _, tt := range tests {
		t.Run(fmt.Sprint(tt.n), func(t *testing.T) {
			got, refused := slideshowSelectionRefusal(tt.n)
			assert.Equal(t, tt.refused, refused)
			assert.Equal(t, tt.want, got)
		})
	}
}

func TestGroupThousands(t *testing.T) {
	for n, want := range map[int64]string{0: "0", 7: "7", 999: "999", 1000: "1,000", 12345: "12,345",
		123456: "123,456", 1000000: "1,000,000", -1450: "-1,450"} {
		assert.Equal(t, want, groupThousands(n), n)
	}
}

func TestParseSlideshowInclude(t *testing.T) {
	tests := []struct {
		query string
		tiles bool
		err   bool
	}{
		{"", false, false},
		{"include=tile", true, false},
		{"include=tile&include=tile", true, false},
		{"include=", false, true},
		{"include=tiles", false, true},
		{"include=url", false, true},
		{"include=tile&include=url", false, true},
	}
	for _, tt := range tests {
		t.Run(tt.query, func(t *testing.T) {
			q, err := url.ParseQuery(tt.query)
			require.NoError(t, err)
			tiles, err := parseSlideshowInclude(q)
			if tt.err {
				assert.EqualError(t, err, "invalid include: want tile")
				return
			}
			assert.NoError(t, err)
			assert.Equal(t, tt.tiles, tiles)
		})
	}
}

// A create's query and body are refused, 400 with the reason, before any database work: the query
// first, then the body.
func TestCreateSlideshow_RefusesBeforeTheDatabase(t *testing.T) {
	const notInQuery = "trip_id and album_id do not go in the query: the album is the path's, and a trip goes in the body"
	tests := []struct {
		name, query, body, want string
	}{
		{"a trip in the query", "trip_id=" + testShowTripID, `{"name":"Lake"}`, notInQuery},
		{"unassigned in the query", "trip_id=unassigned", `{"name":"Lake"}`, notInQuery},
		{"an empty trip in the query", "trip_id=", `{"name":"Lake"}`, notInQuery},
		{"an album in the query", "album_id=" + testShowAlbumID, `{"name":"Lake"}`, notInQuery},
		{"a malformed date", "from_date=2024-13-01", `{"name":"Lake"}`, "invalid from_date: want YYYY-MM-DD"},
		{"a malformed end date", "to_date=yesterday", `{"name":"Lake"}`, "invalid to_date: want YYYY-MM-DD"},
		{"another owner", "owner=everyone", `{"name":"Lake"}`, "invalid owner: want mine or shared"},
		{"has_location false", "has_location=false", `{"name":"Lake"}`, "invalid has_location: want true"},
		{"the query before the body", "owner=x", `nope`, "invalid owner: want mine or shared"},
		{"no name", "", `{}`, "name is required"},
		{"a null name", "", `{"name":null}`, "name is required"},
		{"an empty name", "", `{"name":""}`, "name must be 1-200 characters"},
		{"a name of 201 characters", "", `{"name":"` + strings.Repeat("a", 201) + `"}`, "name must be 1-200 characters"},
		{"a malformed trip", "", `{"name":"Lake","trip_id":"nope"}`, "invalid trip_id"},
		{"a trip that is not text", "", `{"name":"Lake","trip_id":5}`, invalidCreateBody},
		{"a name that is not text", "", `{"name":5}`, invalidCreateBody},
		{"an unknown key", "", `{"name":"Lake","entries":[]}`, invalidCreateBody},
		{"data after the object", "", `{"name":"Lake"} {}`, invalidCreateBody},
		{"an array", "", `[]`, invalidCreateBody},
		{"no body", "", ``, invalidCreateBody},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			db := newFakeSlideshowDB(nil)
			h := &SlideshowHandler{db: db}
			w := httptest.NewRecorder()
			target := "/api/albums/" + testShowAlbumID + "/slideshows?" + tt.query
			h.Create(w, slideshowRequest(http.MethodPost, target, testShowAlbumID, strings.NewReader(tt.body)))

			assert.Equal(t, http.StatusBadRequest, w.Code)
			assert.Equal(t, tt.want+"\n", w.Body.String())
			assert.Empty(t, db.sqls(), "refused before any database work")
			assert.Zero(t, db.begins)
		})
	}
}

// A malformed ID in the path is 404 on every route, with the body unread and no database work.
func TestSlideshowRoutes_MalformedIDIs404WithTheBodyUnread(t *testing.T) {
	routes := []struct {
		name    string
		method  string
		handler func(h *SlideshowHandler) http.HandlerFunc
	}{
		{"list", http.MethodGet, func(h *SlideshowHandler) http.HandlerFunc { return h.List }},
		{"create", http.MethodPost, func(h *SlideshowHandler) http.HandlerFunc { return h.Create }},
		{"get", http.MethodGet, func(h *SlideshowHandler) http.HandlerFunc { return h.Get }},
		{"save", http.MethodPut, func(h *SlideshowHandler) http.HandlerFunc { return h.Update }},
		{"delete", http.MethodDelete, func(h *SlideshowHandler) http.HandlerFunc { return h.Delete }},
	}
	for _, route := range routes {
		for _, id := range []string{"nope", "", testShowID + "0", "33333333333343338333333333333333x"} {
			t.Run(route.name+" "+id, func(t *testing.T) {
				db := newFakeSlideshowDB(nil)
				h := &SlideshowHandler{db: db}
				body := &unreadBody{}
				w := httptest.NewRecorder()
				route.handler(h)(w, slideshowRequest(route.method, "/api/x?include=nope", id, body))

				assert.Equal(t, http.StatusNotFound, w.Code)
				assert.False(t, body.read, "the body is not read")
				assert.Empty(t, db.sqls())
				assert.Zero(t, db.begins)
			})
		}
	}
}

func TestGetSlideshow_RefusesAnotherInclude(t *testing.T) {
	for _, query := range []string{"include=url", "include=", "include=tile&include=keyframes"} {
		t.Run(query, func(t *testing.T) {
			db := newFakeSlideshowDB(nil)
			h := &SlideshowHandler{db: db}
			w := httptest.NewRecorder()
			h.Get(w, slideshowRequest(http.MethodGet, "/api/slideshows/"+testShowID+"?"+query, testShowID, nil))

			assert.Equal(t, http.StatusBadRequest, w.Code)
			assert.Equal(t, "invalid include: want tile\n", w.Body.String())
			assert.Empty(t, db.sqls())
			assert.Zero(t, db.begins)
		})
	}
}

// padded is body with spaces before its closing brace, to exactly size bytes.
func padded(t *testing.T, body string, size int) string {
	t.Helper()
	require.True(t, strings.HasSuffix(body, "}"))
	require.LessOrEqual(t, len(body), size)
	return body[:len(body)-1] + strings.Repeat(" ", size-len(body)) + "}"
}

// A body up to the limit is read whole; one byte more is 413 before any database work.
func TestSlideshowRoutes_BodyLimits(t *testing.T) {
	tests := []struct {
		name  string
		limit int
		body  string
		call  func(h *SlideshowHandler, w http.ResponseWriter, body string)
	}{
		{"save", 4 << 20, showBody(nil), func(h *SlideshowHandler, w http.ResponseWriter, body string) {
			h.Update(w, slideshowRequest(http.MethodPut, "/api/slideshows/"+testShowID, testShowID, strings.NewReader(body)))
		}},
		{"create", 16 << 10, `{"name":"Lake"}`, func(h *SlideshowHandler, w http.ResponseWriter, body string) {
			h.Create(w, slideshowRequest(http.MethodPost, "/api/albums/"+testShowAlbumID+"/slideshows", testShowAlbumID,
				strings.NewReader(body)))
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name+" over the limit", func(t *testing.T) {
			db := newFakeSlideshowDB(nil)
			w := httptest.NewRecorder()
			tt.call(&SlideshowHandler{db: db}, w, padded(t, tt.body, tt.limit+1))

			assert.Equal(t, http.StatusRequestEntityTooLarge, w.Code)
			assert.Equal(t, "request body too large\n", w.Body.String())
			assert.Empty(t, db.sqls())
			assert.Zero(t, db.begins)
		})
		t.Run(tt.name+" at the limit", func(t *testing.T) {
			captureLogs(t)
			db := newFakeSlideshowDB(nil) // every statement fails
			w := httptest.NewRecorder()
			tt.call(&SlideshowHandler{db: db}, w, padded(t, tt.body, tt.limit))

			assert.Equal(t, http.StatusInternalServerError, w.Code, "read whole, then on to the database")
			assert.NotEqual(t, 0, len(db.sqls())+db.begins)
		})
	}
}

// --- the transactions -------------------------------------------------------------------------

var (
	fkViolation   = &pgconn.PgError{Code: "23503", Message: "insert or update on table violates foreign key constraint"}
	serializeFail = &pgconn.PgError{Code: "40001", Message: "could not serialize access"}
	showCreated   = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
)

// showDetailRow is slideshowDetailSQL's row of testShowID, version version.
func showDetailRow(version int) []any {
	return []any{testShowID, testShowAlbumID, "Lake", testOwnerID, "Alice", true, true, 1, 5.0, showCreated,
		showCreated, "Summer", version, 5.0, "fade", true, true, true}
}

// saveAnswer answers a save's transaction: testShowID in testShowAlbumID, by the caller when
// author, at version stored; items maps the items still in the album to their media type;
// inserting the entries fails with fail.
func saveAnswer(author bool, stored int, items map[string]string, fail error) slideshowAnswer {
	return func(sql string, _ []any) ([][]any, error) {
		switch sql {
		case slideshowLockSQL:
			return [][]any{{testShowAlbumID, author, stored}}, nil
		case slideshowItemsLockSQL:
			var rows [][]any
			for id, mediaType := range items {
				rows = append(rows, []any{id, mediaType})
			}
			return rows, nil
		case slideshowInsertEntriesSQL:
			return nil, fail
		case slideshowDetailSQL:
			return [][]any{showDetailRow(stored + 1)}, nil
		}
		return nil, nil
	}
}

// createAnswers answer a create: the pool (the caller a member of the album, count items in the
// selection) and the transaction, whose entries statement fails with fail.
func createAnswers(count int64, fail error) (slideshowAnswer, slideshowAnswer) {
	pool := func(sql string, _ []any) ([][]any, error) {
		switch {
		case strings.Contains(sql, "FROM albums a JOIN album_members mem"):
			return [][]any{{false}}, nil
		case strings.HasPrefix(sql, "SELECT COUNT(*) FROM album_media held"):
			return [][]any{{count}}, nil
		case sql == slideshowTripSQL:
			return [][]any{{true}}, nil
		}
		return nil, fmt.Errorf("fake: unexpected statement %s", sql)
	}
	tx := func(sql string, _ []any) ([][]any, error) {
		switch {
		case sql == slideshowInsertSQL:
			return [][]any{{testShowID}}, nil
		case strings.Contains(sql, "WITH picked"):
			if fail != nil {
				return nil, fail
			}
			return [][]any{{count, count}}, nil
		case sql == slideshowDetailSQL:
			return [][]any{showDetailRow(1)}, nil
		case sql == slideshowEntriesSQL:
			return nil, nil
		}
		return nil, fmt.Errorf("fake: unexpected statement %s", sql)
	}
	return pool, tx
}

// A save or a create that fails on a concurrent change of the album (a deadlock, 40P01, or an item
// leaving it, 23503) committed nothing, so it runs again from Begin, up to three times in all; a
// third failure of either kind is the 409 that says the items changed. Any other error is a 500 at
// once.
func TestSlideshowTx_RetriesADeadlockOrAnItemLeaving(t *testing.T) {
	tests := []struct {
		name       string
		fails      []error // one per attempt; nil succeeds
		wantBegins int
		wantSave   int    // PUT's status
		wantCreate int    // POST's
		wantBody   string // PUT's, and POST's after "|"
	}{
		{"a deadlock, then success", []error{deadlockErr, nil}, 2, http.StatusOK, http.StatusCreated, ""},
		{"an item leaving, then success", []error{fkViolation, nil}, 2, http.StatusOK, http.StatusCreated, ""},
		{"two of them, then success", []error{deadlockErr, fkViolation, nil}, 3, http.StatusOK, http.StatusCreated, ""},
		{"a deadlock every time: three attempts", []error{deadlockErr, deadlockErr, deadlockErr, nil}, 3,
			http.StatusConflict, http.StatusConflict,
			`{"error":"items_changed"}` + "\n|The album's items changed while the slideshow was made. Try again.\n"},
		{"an item leaving every time: three attempts", []error{fkViolation, fkViolation, fkViolation, nil}, 3,
			http.StatusConflict, http.StatusConflict,
			`{"error":"items_changed"}` + "\n|The album's items changed while the slideshow was made. Try again.\n"},
		{"items leaving, then a deadlock: three attempts", []error{fkViolation, fkViolation, deadlockErr, nil}, 3,
			http.StatusConflict, http.StatusConflict,
			`{"error":"items_changed"}` + "\n|The album's items changed while the slideshow was made. Try again.\n"},
		{"another database error: no retry", []error{serializeFail, nil}, 1,
			http.StatusInternalServerError, http.StatusInternalServerError, "db error\n|db error\n"},
		{"a deadlock, then another error: no more retries", []error{deadlockErr, serializeFail, nil}, 2,
			http.StatusInternalServerError, http.StatusInternalServerError, "db error\n|db error\n"},
	}
	for _, tt := range tests {
		for _, route := range []string{"save", "create"} {
			t.Run(route+": "+tt.name, func(t *testing.T) {
				logs := captureLogs(t)
				var db *fakeSlideshowDB
				w := httptest.NewRecorder()
				if route == "save" {
					var txs []slideshowAnswer
					for _, err := range tt.fails {
						txs = append(txs, saveAnswer(true, 1, map[string]string{testShowItemID: "photo"}, err))
					}
					db = newFakeSlideshowDB(nil, txs...)
					body := showBody(withEntries(showEntry(nil)))
					(&SlideshowHandler{db: db}).Update(w, slideshowRequest(http.MethodPut, "/api/slideshows/"+testShowID,
						testShowID, strings.NewReader(body)))
				} else {
					var pool slideshowAnswer
					var txs []slideshowAnswer
					for _, err := range tt.fails {
						var tx slideshowAnswer
						pool, tx = createAnswers(3, err)
						txs = append(txs, tx)
					}
					db = newFakeSlideshowDB(pool, txs...)
					(&SlideshowHandler{db: db}).Create(w, slideshowRequest(http.MethodPost,
						"/api/albums/"+testShowAlbumID+"/slideshows", testShowAlbumID, strings.NewReader(`{"name":"Lake"}`)))
				}

				want, wantBody := tt.wantSave, tt.wantBody
				if route == "create" {
					want = tt.wantCreate
				}
				if bodies := strings.Split(tt.wantBody, "|"); len(bodies) == 2 {
					wantBody = bodies[0]
					if route == "create" {
						wantBody = bodies[1]
					}
				}
				assert.Equal(t, want, w.Code, w.Body.String())
				assert.Equal(t, tt.wantBegins, db.begins)
				if wantBody != "" {
					assert.Equal(t, wantBody, w.Body.String())
				}
				switch {
				case w.Code < 300:
					assert.Equal(t, 1, db.commits(), "the last attempt commits, once")
					assert.Contains(t, logs.String(), "level=WARN")
					assert.Contains(t, logs.String(), "concurrent change of the album")
					assert.NotContains(t, logs.String(), "level=ERROR")
				case w.Code == http.StatusConflict:
					assert.Zero(t, db.commits())
					assert.NotContains(t, logs.String(), "level=ERROR", "an album that kept changing is no server error")
				default:
					assert.Zero(t, db.commits())
					assert.Contains(t, logs.String(), "level=ERROR")
				}
				for _, sql := range db.sqls() {
					assert.NotContains(t, sql, "gps_tracks")
				}
			})
		}
	}
}

// The save's outcomes in its transaction: 404, 403 and the stale version write nothing; an entry
// that does not fit its item writes nothing; entries whose item left the album are dropped.
func TestUpdateSlideshow_Outcomes(t *testing.T) {
	entryBody := showBody(withEntries(showEntry(map[string]any{"duration_s": 3})))
	writes := []string{slideshowDeleteEntriesSQL, slideshowInsertEntriesSQL, slideshowUpdateSQL}
	tests := []struct {
		name       string
		answer     slideshowAnswer
		body       string
		wantStatus int
		wantBody   string
		wantWrites bool
	}{
		{"not in the album, or no such slideshow", func(sql string, _ []any) ([][]any, error) { return nil, nil },
			entryBody, http.StatusNotFound, "not found\n", false},
		{"a member who is not its author", saveAnswer(false, 1, nil, nil), entryBody,
			http.StatusForbidden, "only the slideshow's author can change it\n", false},
		{"a stale version", saveAnswer(true, 4, map[string]string{testShowItemID: "photo"}, nil), entryBody,
			http.StatusConflict, `{"error":"stale_version","version":4}` + "\n", false},
		{"a duration on a video", saveAnswer(true, 1, map[string]string{testShowItemID: "video"}, nil), entryBody,
			http.StatusBadRequest, "entry 1: duration_s is only for photos; a video plays its clip\n", false},
		{"the second entry misfits", saveAnswer(true, 1, map[string]string{testShowItemID: "photo", testShowItem2ID: "photo"}, nil),
			showBody(withEntries(showEntry(nil), showEntry(map[string]any{"media_id": testShowItem2ID, "sound": true}))),
			http.StatusBadRequest, "entry 2: sound is only for videos\n", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			db := newFakeSlideshowDB(nil, tt.answer)
			w := httptest.NewRecorder()
			(&SlideshowHandler{db: db}).Update(w, slideshowRequest(http.MethodPut, "/api/slideshows/"+testShowID, testShowID,
				strings.NewReader(tt.body)))

			assert.Equal(t, tt.wantStatus, w.Code)
			assert.Equal(t, tt.wantBody, w.Body.String())
			for _, sql := range writes {
				assert.False(t, db.ran(sql), "nothing written")
			}
			assert.Zero(t, db.commits())
			assert.Equal(t, []any{testShowID, testOwnerID}, db.call(t, slideshowLockSQL))
		})
	}

	t.Run("entries whose item left the album are dropped and counted", func(t *testing.T) {
		db := newFakeSlideshowDB(nil, saveAnswer(true, 3, map[string]string{testShowItem2ID: "video_360"}, nil))
		body := showBody(func(m map[string]any) {
			m["version"] = 3
			m["entries"] = []any{
				showEntry(map[string]any{"duration_s": 2}), // gone from the album
				showEntry(map[string]any{"media_id": testShowItem2ID, "clip_start_s": 1, "clip_end_s": 9, "sound": false,
					"motion": json.RawMessage(`[{"t":1,"yaw":0.5,"pitch":0,"fov":70}]`)}),
				showEntry(nil), // gone too
				showEntry(map[string]any{"media_id": testShowItem2ID}),
			}
		})
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Update(w, slideshowRequest(http.MethodPut, "/api/slideshows/"+testShowID, testShowID,
			strings.NewReader(body)))

		require.Equal(t, http.StatusOK, w.Code, w.Body.String())
		var got map[string]any
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &got))
		assert.Equal(t, 2.0, got["dropped"])
		assert.Equal(t, 4.0, got["version"], "the version the read-back gives")
		assert.Equal(t, []any{}, got["entries"], "never null")
		assert.Equal(t, 1, db.commits())

		assert.Equal(t, []any{testShowAlbumID, []string{testShowItemID, testShowItem2ID}}, db.call(t, slideshowItemsLockSQL),
			"each item locked once, in the album the slideshow is in")
		assert.Equal(t, []any{testShowID}, db.call(t, slideshowDeleteEntriesSQL))
		args := db.call(t, slideshowInsertEntriesSQL)
		require.Len(t, args, 8)
		assert.Equal(t, []any{testShowID, testShowAlbumID}, args[:2])
		assert.Equal(t, []string{testShowItem2ID, testShowItem2ID}, args[2], "the kept entries, in order")
		starts := args[4].([]*float64)
		assert.Equal(t, 1.0, *starts[0])
		assert.Nil(t, starts[1])
		motions := args[7].([]*string)
		assert.Equal(t, `[{"t":1,"yaw":0.5,"pitch":0,"fov":70}]`, *motions[0])
		assert.Nil(t, motions[1])
		assert.Equal(t, []any{testShowID, "Lake", 5.0, "fade", true, true, true}, db.call(t, slideshowUpdateSQL))
	})

	t.Run("every entry gone: the entries are cleared and nothing is inserted", func(t *testing.T) {
		db := newFakeSlideshowDB(nil, saveAnswer(true, 1, nil, nil))
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Update(w, slideshowRequest(http.MethodPut, "/api/slideshows/"+testShowID, testShowID,
			strings.NewReader(entryBody)))

		require.Equal(t, http.StatusOK, w.Code, w.Body.String())
		assert.Contains(t, w.Body.String(), `"dropped":1`)
		assert.True(t, db.ran(slideshowDeleteEntriesSQL))
		assert.False(t, db.ran(slideshowInsertEntriesSQL))
		assert.True(t, db.ran(slideshowUpdateSQL))
	})

	t.Run("no entries: no item is locked", func(t *testing.T) {
		db := newFakeSlideshowDB(nil, saveAnswer(true, 1, nil, nil))
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Update(w, slideshowRequest(http.MethodPut, "/api/slideshows/"+testShowID, testShowID,
			strings.NewReader(showBody(nil))))

		require.Equal(t, http.StatusOK, w.Code, w.Body.String())
		assert.Contains(t, w.Body.String(), `"dropped":0`)
		assert.False(t, db.ran(slideshowItemsLockSQL))
		assert.True(t, db.ran(slideshowDeleteEntriesSQL))
	})
}

func TestCreateSlideshow_Outcomes(t *testing.T) {
	t.Run("not a member", func(t *testing.T) {
		db := newFakeSlideshowDB(func(string, []any) ([][]any, error) { return nil, nil })
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Create(w, slideshowRequest(http.MethodPost, "/api/albums/"+testShowAlbumID+"/slideshows",
			testShowAlbumID, strings.NewReader(`{"name":"Lake"}`)))
		assert.Equal(t, http.StatusNotFound, w.Code)
		assert.Equal(t, "not found\n", w.Body.String())
		assert.Len(t, db.sqls(), 1, "nothing after the membership check")
	})

	t.Run("a trip that is not the caller's", func(t *testing.T) {
		pool, _ := createAnswers(3, nil)
		db := newFakeSlideshowDB(func(sql string, args []any) ([][]any, error) {
			if sql == slideshowTripSQL {
				return [][]any{{false}}, nil
			}
			return pool(sql, args)
		})
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Create(w, slideshowRequest(http.MethodPost, "/api/albums/"+testShowAlbumID+"/slideshows",
			testShowAlbumID, strings.NewReader(`{"name":"Lake","trip_id":"`+strings.ToUpper(testShowTripID)+`"}`)))
		assert.Equal(t, http.StatusNotFound, w.Code)
		assert.Equal(t, "trip not found\n", w.Body.String())
		assert.Equal(t, []any{testShowTripID, testOwnerID}, db.call(t, slideshowTripSQL), "the trip in canonical form, the caller's")
		assert.Zero(t, db.begins)
	})

	for _, n := range []int64{0, 1001} {
		t.Run(fmt.Sprintf("a selection of %d", n), func(t *testing.T) {
			pool, _ := createAnswers(n, nil)
			db := newFakeSlideshowDB(pool)
			w := httptest.NewRecorder()
			(&SlideshowHandler{db: db}).Create(w, slideshowRequest(http.MethodPost, "/api/albums/"+testShowAlbumID+"/slideshows",
				testShowAlbumID, strings.NewReader(`{"name":"Lake"}`)))
			want, _ := slideshowSelectionRefusal(n)
			assert.Equal(t, http.StatusConflict, w.Code)
			assert.Equal(t, want+"\n", w.Body.String())
			assert.Zero(t, db.begins, "refused before anything is locked")
		})
	}

	t.Run("the selection changed under the count", func(t *testing.T) {
		pool, _ := createAnswers(3, nil)
		_, tx := createAnswers(1001, nil) // counted again as it stores: 1,001
		db := newFakeSlideshowDB(pool, tx)
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Create(w, slideshowRequest(http.MethodPost, "/api/albums/"+testShowAlbumID+"/slideshows",
			testShowAlbumID, strings.NewReader(`{"name":"Lake"}`)))
		assert.Equal(t, http.StatusConflict, w.Code)
		assert.Equal(t, "This selection has 1,001 items. A slideshow holds at most 1,000.\n", w.Body.String())
		assert.Zero(t, db.commits(), "the slideshow is rolled back")
	})

	t.Run("the caller left the album meanwhile", func(t *testing.T) {
		pool, tx := createAnswers(3, nil)
		db := newFakeSlideshowDB(pool, func(sql string, args []any) ([][]any, error) {
			if sql == slideshowInsertSQL {
				return nil, fkViolation
			}
			return tx(sql, args)
		})
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Create(w, slideshowRequest(http.MethodPost, "/api/albums/"+testShowAlbumID+"/slideshows",
			testShowAlbumID, strings.NewReader(`{"name":"Lake"}`)))
		assert.Equal(t, http.StatusNotFound, w.Code)
		assert.Equal(t, 1, db.begins, "not run again")
		assert.Zero(t, db.commits())
	})

	t.Run("the filters and the trip bound after the caller, the album then the trip", func(t *testing.T) {
		pool, tx := createAnswers(3, nil)
		db := newFakeSlideshowDB(pool, tx)
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Create(w, slideshowRequest(http.MethodPost,
			"/api/albums/"+testShowAlbumID+"/slideshows?from_date=2024-06-01&media_type=photo&media_type=video&owner=mine",
			testShowAlbumID, strings.NewReader(`{"name":"  Lake  ","trip_id":"`+testShowTripID+`"}`)))
		require.Equal(t, http.StatusCreated, w.Code, w.Body.String())

		assert.Equal(t, []any{testShowAlbumID, testOwnerID, "Lake"}, db.call(t, slideshowInsertSQL), "the name trimmed")
		var countSQL, insertSQL string
		var countArgs, insertArgs []any
		for _, c := range *db.calls {
			switch {
			case strings.HasPrefix(c.sql, "SELECT COUNT(*) FROM album_media held"):
				countSQL, countArgs = c.sql, c.args
			case strings.Contains(c.sql, "WITH picked"):
				insertSQL, insertArgs = c.sql, c.args
			}
		}
		require.NotEmpty(t, countSQL)
		n := len(countArgs)
		assert.Equal(t, testOwnerID, countArgs[0])
		assert.Equal(t, testShowAlbumID, countArgs[n-2])
		assert.Equal(t, testShowTripID, countArgs[n-1])
		assert.Contains(t, countSQL, fmt.Sprintf("held.album_id = $%d", n-1))
		assert.Contains(t, countSQL, fmt.Sprintf("m.owner_id = $1 AND m.trip_id = $%d", n))
		assert.Equal(t, append(countArgs, testShowID), insertArgs, "the same selection, then the new slideshow")
		assert.Contains(t, insertSQL, fmt.Sprintf("$%d::uuid, position, $%d::uuid", n+1, n-1))
	})
}

func TestNewSlideshowSelection(t *testing.T) {
	q := url.Values{"to_date": {"2024-06-30"}, "media_type": {"photo"}, "has_location": {"true"}}
	conds, args, albumArg := newSlideshowSelection(q, testOwnerID, testShowAlbumID, "")
	assert.Equal(t, len(args), albumArg, "without a trip the album is the last argument")
	assert.Equal(t, testShowAlbumID, args[albumArg-1])
	assert.Equal(t, testOwnerID, args[0])
	assert.Contains(t, conds, fmt.Sprintf("held.album_id = $%d", albumArg))
	for _, c := range conds {
		assert.NotContains(t, c, "m.trip_id", "no trip condition without a trip")
	}

	sql := slideshowSelectionInsertSQL(conds, albumArg, albumArg+1)
	assert.Contains(t, sql, "FOR KEY SHARE OF held", "the album's rows are locked as they are read")
	assert.Contains(t, sql, "ORDER BY held.media_id", "in a fixed order")
	assert.Contains(t, sql, "ORDER BY taken_at ASC NULLS LAST, media_id", "by capture time, undated last")
	assert.Contains(t, sql, fmt.Sprintf("WHERE total <= %d", maxSlideshowEntries))
	assert.Contains(t, slideshowSelectionCountSQL(conds), strings.Join(conds, " AND "))
}

// The corner map shows the entries' own items: no statement of the slideshow routes reads a track,
// and none writes to an item or its keyframes (docs/slideshow.md, Invariant 5).
func TestSlideshowSQL_NeverReadsTracksOrWritesMedia(t *testing.T) {
	q := url.Values{"from_date": {"2024-01-01"}, "to_date": {"2024-12-31"}, "media_type": {"photo"},
		"owner": {"mine"}, "has_location": {"true"}}
	conds, _, albumArg := newSlideshowSelection(q, testOwnerID, testShowAlbumID, testShowTripID)
	statements := map[string]string{
		"list":            slideshowListSQL,
		"detail":          slideshowDetailSQL,
		"entries":         slideshowEntriesSQL,
		"trip":            slideshowTripSQL,
		"insert":          slideshowInsertSQL,
		"selection count": slideshowSelectionCountSQL(conds),
		"selection":       slideshowSelectionInsertSQL(conds, albumArg, albumArg+2),
		"lock":            slideshowLockSQL,
		"items lock":      slideshowItemsLockSQL,
		"delete entries":  slideshowDeleteEntriesSQL,
		"insert entries":  slideshowInsertEntriesSQL,
		"update":          slideshowUpdateSQL,
		"delete lookup":   slideshowDeleteLookupSQL,
		"delete":          slideshowDeleteSQL,
	}
	for name, sql := range statements {
		assert.NotContains(t, sql, "gps_tracks", name)
		assert.NotContains(t, sql, "video_keyframes", name)
		for _, write := range []string{"UPDATE media", "INSERT INTO media ", "DELETE FROM media "} {
			assert.NotContains(t, sql, write, name)
		}
	}
}

// --- reading ----------------------------------------------------------------------------------

// showEntryRow is a row of slideshowEntriesSQL: a photo, with a tile when tileKey is set.
func showEntryRow(mediaID string, tileKey any) []any {
	taken := time.Date(2024, 6, 1, 10, 0, 0, 0, time.UTC)
	var w, h any
	if tileKey != nil {
		w, h = 480, 360
	}
	return []any{mediaID, 2.3, nil, nil, nil, []byte(`[{"t":0,"x":0.5,"y":0.5,"zoom":1}]`),
		mediaID, "lake.jpg", "photo", 47.5, 19.04, 1.0, taken, testOwnerID, "Alice",
		nil, nil, nil, nil, 4000, 3000, tileKey, w, h}
}

func TestGetSlideshow(t *testing.T) {
	answer := func(sql string, _ []any) ([][]any, error) {
		switch sql {
		case slideshowDetailSQL:
			return [][]any{showDetailRow(2)}, nil
		case slideshowEntriesSQL:
			return [][]any{showEntryRow(testShowItemID, "derived/x/tile.webp"), showEntryRow(testShowItem2ID, nil)}, nil
		}
		return nil, fmt.Errorf("fake: unexpected statement %s", sql)
	}
	get := func(t *testing.T, signer *fakeTileSigner, query string) (*httptest.ResponseRecorder, *fakeSlideshowDB) {
		db := newFakeSlideshowDB(nil, answer)
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db, storage: signer}).Get(w, slideshowRequest(http.MethodGet,
			"/api/slideshows/"+testShowID+query, testShowID, nil))
		return w, db
	}
	entries := func(t *testing.T, w *httptest.ResponseRecorder) []map[string]any {
		var body struct {
			Entries []map[string]any `json:"entries"`
		}
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &body))
		require.Len(t, body.Entries, 2)
		return body.Entries
	}

	t.Run("without include: no URL at all", func(t *testing.T) {
		signer := &fakeTileSigner{}
		w, db := get(t, signer, "")
		require.Equal(t, http.StatusOK, w.Code, w.Body.String())
		assert.Equal(t, []pgx.TxOptions{{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}}, db.opts,
			"one read-only snapshot")
		assert.Equal(t, []any{testOwnerID, testShowID}, db.call(t, slideshowDetailSQL))
		for _, e := range entries(t, w) {
			item := e["item"].(map[string]any)
			assert.NotContains(t, item, "tile")
			assert.NotContains(t, item, "url")
		}
		assert.Empty(t, signer.keys)
		assert.NotContains(t, w.Body.String(), "https://")
		assert.Contains(t, w.Body.String(), `"duration_s":2.3,`, "a REAL goes out as written")
		assert.Contains(t, w.Body.String(), `"motion":[{"t":0,"x":0.5,"y":0.5,"zoom":1}]`, "as stored")
	})

	t.Run("include=tile: each item's tile, null without one", func(t *testing.T) {
		signer := &fakeTileSigner{}
		w, _ := get(t, signer, "?include=tile")
		require.Equal(t, http.StatusOK, w.Code, w.Body.String())
		e := entries(t, w)
		assert.Equal(t, map[string]any{"url": "https://s3.test/derived/x/tile.webp?tile=1", "width": 480.0, "height": 360.0},
			e[0]["item"].(map[string]any)["tile"])
		item := e[1]["item"].(map[string]any)
		assert.Contains(t, item, "tile")
		assert.Nil(t, item["tile"])
		assert.Equal(t, []string{"derived/x/tile.webp"}, signer.keys)
	})

	t.Run("a tile that cannot be signed is null, and logged", func(t *testing.T) {
		logs := captureLogs(t)
		w, _ := get(t, &fakeTileSigner{err: errors.New("signer down")}, "?include=tile")
		require.Equal(t, http.StatusOK, w.Code, w.Body.String())
		for _, e := range entries(t, w) {
			assert.Nil(t, e["item"].(map[string]any)["tile"])
		}
		assert.Contains(t, logs.String(), "level=ERROR")
		assert.Contains(t, logs.String(), "presign tile failed")
	})

	t.Run("not a member, or no such slideshow", func(t *testing.T) {
		db := newFakeSlideshowDB(nil, func(string, []any) ([][]any, error) { return nil, nil })
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Get(w, slideshowRequest(http.MethodGet, "/api/slideshows/"+testShowID, testShowID, nil))
		assert.Equal(t, http.StatusNotFound, w.Code)
		assert.False(t, db.ran(slideshowEntriesSQL))
	})

	t.Run("a database error is a logged 500", func(t *testing.T) {
		logs := captureLogs(t)
		db := newFakeSlideshowDB(nil, func(string, []any) ([][]any, error) { return nil, errors.New("too many clients") })
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).Get(w, slideshowRequest(http.MethodGet, "/api/slideshows/"+testShowID, testShowID, nil))
		assert.Equal(t, http.StatusInternalServerError, w.Code)
		assert.NotContains(t, w.Body.String(), "too many clients", "the error stays in the log")
		assert.Contains(t, logs.String(), "level=ERROR")
	})
}

func TestListSlideshows(t *testing.T) {
	t.Run("an album without slideshows lists []", func(t *testing.T) {
		db := newFakeSlideshowDB(func(sql string, _ []any) ([][]any, error) {
			if sql == slideshowListSQL {
				return nil, nil
			}
			return [][]any{{false}}, nil // a member
		})
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).List(w, slideshowRequest(http.MethodGet, "/api/albums/"+testShowAlbumID+"/slideshows",
			testShowAlbumID, nil))
		require.Equal(t, http.StatusOK, w.Code)
		assert.Equal(t, "[]\n", w.Body.String())
		assert.Equal(t, []any{testOwnerID, testShowAlbumID}, db.call(t, slideshowListSQL))
	})

	t.Run("not a member", func(t *testing.T) {
		db := newFakeSlideshowDB(func(string, []any) ([][]any, error) { return nil, nil })
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).List(w, slideshowRequest(http.MethodGet, "/api/albums/"+testShowAlbumID+"/slideshows",
			testShowAlbumID, nil))
		assert.Equal(t, http.StatusNotFound, w.Code)
		assert.False(t, db.ran(slideshowListSQL))
	})

	t.Run("a database error is a logged 500", func(t *testing.T) {
		logs := captureLogs(t)
		db := newFakeSlideshowDB(func(string, []any) ([][]any, error) { return nil, errors.New("too many clients") })
		w := httptest.NewRecorder()
		(&SlideshowHandler{db: db}).List(w, slideshowRequest(http.MethodGet, "/api/albums/"+testShowAlbumID+"/slideshows",
			testShowAlbumID, nil))
		assert.Equal(t, http.StatusInternalServerError, w.Code)
		assert.Contains(t, logs.String(), "level=ERROR")
	})
}

// A delete answers by the caller's right and by what the statement deleted. The statement runs
// again while Postgres aborts it as a deadlock victim (it can deadlock with a removal from the
// album), three times in all; any other error is a 500 at once.
func TestDeleteSlideshow(t *testing.T) {
	tests := []struct {
		name       string
		lookup     [][]any
		fails      []error // one per run of the delete before it deletes
		deleted    int
		wantStatus int
		wantBody   string
		wantRuns   int // of the delete
	}{
		{"not a member, or no such slideshow", nil, nil, 0, http.StatusNotFound, "not found\n", 0},
		{"a member who is neither", [][]any{{false, false}}, nil, 0, http.StatusForbidden,
			"only the slideshow's author or the album's owner can delete it\n", 0},
		{"its author", [][]any{{true, false}}, nil, 1, http.StatusNoContent, "", 1},
		{"the album's owner", [][]any{{false, true}}, nil, 1, http.StatusNoContent, "", 1},
		{"gone meanwhile", [][]any{{true, false}}, nil, 0, http.StatusNotFound, "not found\n", 1},
		{"a deadlock, then deleted", [][]any{{true, false}}, []error{deadlockErr}, 1, http.StatusNoContent, "", 2},
		{"two deadlocks, then deleted", [][]any{{false, true}}, []error{deadlockErr, deadlockErr}, 1,
			http.StatusNoContent, "", 3},
		{"a deadlock, then gone meanwhile", [][]any{{true, false}}, []error{deadlockErr}, 0,
			http.StatusNotFound, "not found\n", 2},
		{"a deadlock every time: three runs", [][]any{{true, false}}, []error{deadlockErr, deadlockErr, deadlockErr}, 1,
			http.StatusInternalServerError, "db error\n", 3},
		{"another database error: no retry", [][]any{{true, false}}, []error{serializeFail}, 1,
			http.StatusInternalServerError, "db error\n", 1},
		{"a deadlock, then another error: no more retries", [][]any{{true, false}}, []error{deadlockErr, serializeFail}, 1,
			http.StatusInternalServerError, "db error\n", 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			logs := captureLogs(t)
			runs := 0
			db := newFakeSlideshowDB(func(sql string, _ []any) ([][]any, error) {
				switch sql {
				case slideshowDeleteLookupSQL:
					return tt.lookup, nil
				case slideshowDeleteSQL:
					runs++
					if runs <= len(tt.fails) {
						return nil, tt.fails[runs-1]
					}
					return make([][]any, tt.deleted), nil
				}
				return nil, fmt.Errorf("fake: unexpected statement %s", sql)
			})
			w := httptest.NewRecorder()
			(&SlideshowHandler{db: db}).Delete(w, slideshowRequest(http.MethodDelete, "/api/slideshows/"+testShowID, testShowID, nil))

			assert.Equal(t, tt.wantStatus, w.Code)
			assert.Equal(t, tt.wantBody, w.Body.String())
			assert.Equal(t, tt.wantRuns, runs, "runs of the delete")
			assert.Zero(t, db.begins, "one statement, in no transaction of the handler's")
			for _, c := range *db.calls {
				if c.sql == slideshowDeleteSQL {
					assert.Equal(t, []any{testShowID, testOwnerID}, c.args, "the delete checks the caller's right again")
				}
			}
			if len(tt.fails) > 0 && errors.Is(tt.fails[0], deadlockErr) {
				assert.Contains(t, logs.String(), "slideshows: delete aborted as a deadlock victim, running it again")
			}
			if w.Code == http.StatusInternalServerError {
				assert.Contains(t, logs.String(), "level=ERROR")
			} else {
				assert.NotContains(t, logs.String(), "level=ERROR")
			}
		})
	}
}
