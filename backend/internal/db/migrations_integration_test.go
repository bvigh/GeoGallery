package db_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/bvigh/geogallery/internal/testdb"
	"github.com/golang-migrate/migrate/v4"
	_ "github.com/golang-migrate/migrate/v4/database/postgres"
	_ "github.com/golang-migrate/migrate/v4/source/file"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const legacyOwnerID = "00000000-0000-0000-0000-000000000001"

func newMigrator(t *testing.T, dsn string) *migrate.Migrate {
	t.Helper()
	m, err := migrate.New("file://"+testdb.MigrationsDir(), dsn)
	require.NoError(t, err)
	t.Cleanup(func() { m.Close() })
	return m
}

func migrateTo(t *testing.T, m *migrate.Migrate, version uint) {
	t.Helper()
	require.NoError(t, m.Migrate(version), "migrate to %d", version)
	got, dirty, err := m.Version()
	require.NoError(t, err)
	require.False(t, dirty)
	require.Equal(t, version, got)
}

// withConn runs fn on a short-lived connection, closed before the next migration step
// so no cached statement plans survive an ALTER.
func withConn(t *testing.T, dsn string, fn func(ctx context.Context, conn *pgx.Conn)) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, dsn)
	require.NoError(t, err)
	defer conn.Close(ctx)
	fn(ctx, conn)
}

func seedLegacyData(t *testing.T, dsn string) {
	t.Helper()
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		var tripID string
		require.NoError(t, conn.QueryRow(ctx,
			`INSERT INTO trips (name, start_date) VALUES ('Trip 2024-05-01', '2024-05-01') RETURNING id`,
		).Scan(&tripID))
		_, err := conn.Exec(ctx, `
			INSERT INTO media (filename, media_type, storage_key, taken_at, location, gps_source, trip_id, file_hash)
			VALUES ('legacy.jpg', 'photo', 'media/1/legacy.jpg', '2024-05-01T12:00:00Z',
			        ST_MakePoint(19.0402, 47.4979)::geography, 'exif', $1, 'legacyhash')`, tripID)
		require.NoError(t, err)
		_, err = conn.Exec(ctx, `
			INSERT INTO gps_tracks (source, recorded_at, location)
			VALUES ('google_timeline', '2024-05-01T11:00:00Z', ST_MakePoint(19.04, 47.49)::geography)`)
		require.NoError(t, err)
	})
}

func tableExists(ctx context.Context, t *testing.T, conn *pgx.Conn, name string) bool {
	t.Helper()
	var exists bool
	require.NoError(t, conn.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, "public."+name).Scan(&exists))
	return exists
}

var authTables = []string{"users", "sessions", "invites", "api_tokens"}

func assertUsersAuthSchema(t *testing.T, dsn string) {
	t.Helper()
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		for _, table := range authTables {
			assert.True(t, tableExists(ctx, t, conn, table), "table %s should exist", table)
		}

		var issuer, subject *string
		var role, displayName string
		require.NoError(t, conn.QueryRow(ctx,
			`SELECT issuer, subject, role, display_name FROM users WHERE id = $1`, legacyOwnerID,
		).Scan(&issuer, &subject, &role, &displayName))
		assert.Nil(t, issuer)
		assert.Nil(t, subject)
		assert.Equal(t, "admin", role)
		assert.Equal(t, "Owner", displayName)

		for _, table := range []string{"media", "trips", "gps_tracks"} {
			var n int
			require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM `+table).Scan(&n))
			assert.Equal(t, 1, n, "legacy %s row must survive the migration", table)
		}
	})
}

func TestMigration000007_UsersAuth(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)

	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)

	migrateTo(t, m, 7)
	assertUsersAuthSchema(t, dsn)

	migrateTo(t, m, 6)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		for _, table := range authTables {
			assert.False(t, tableExists(ctx, t, conn, table), "table %s should be dropped by down migration", table)
		}
	})

	migrateTo(t, m, 7)
	assertUsersAuthSchema(t, dsn)
}

func TestMigration000007_Constraints(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 7)

	// wantName is the violated constraint, or the column for not-null violations (23502).
	tests := []struct {
		name     string
		sql      string
		wantCode string
		wantName string
	}{
		{"user with issuer and subject", `INSERT INTO users (issuer, subject) VALUES ('https://idp', 'sub-0')`, "", ""},
		{"issuer without subject", `INSERT INTO users (issuer) VALUES ('https://idp')`, "23514", "users_check"},
		{"subject without issuer", `INSERT INTO users (subject) VALUES ('sub-2')`, "23514", "users_check"},
		{"duplicate identity", `INSERT INTO users (issuer, subject) VALUES ('https://idp', 'sub-1')`, "23505", "users_issuer_subject_key"},
		{"invalid role", `INSERT INTO users (role) VALUES ('root')`, "23514", "users_role_check"},
		{"session without id_token", `INSERT INTO sessions (token_hash, user_id, expires_at)
			VALUES ('\x01', '` + legacyOwnerID + `', NOW())`, "23502", "id_token"},
		{"api token without expiry", `INSERT INTO api_tokens (user_id, name, token_hash, display_hint)
			VALUES ('` + legacyOwnerID + `', 'x', '\x02', 'gg_pat_abcdef')`, "23502", "expires_at"},
		{"api token empty name", `INSERT INTO api_tokens (user_id, name, token_hash, display_hint, expires_at)
			VALUES ('` + legacyOwnerID + `', '', '\x03', 'gg_pat_abcdef', NOW())`, "23514", "api_tokens_name_check"},
		{"api token name over 100 chars", `INSERT INTO api_tokens (user_id, name, token_hash, display_hint, expires_at)
			VALUES ('` + legacyOwnerID + `', repeat('a', 101), '\x04', 'gg_pat_abcdef', NOW())`, "23514", "api_tokens_name_check"},
		{"api token valid", `INSERT INTO api_tokens (user_id, name, token_hash, display_hint, expires_at)
			VALUES ('` + legacyOwnerID + `', repeat('a', 100), '\x05', 'gg_pat_abcdef', NOW())`, "", ""},
	}
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		_, err := conn.Exec(ctx, `INSERT INTO users (issuer, subject) VALUES ('https://idp', 'sub-1')`)
		require.NoError(t, err, "seed existing identity for the duplicate case")

		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				_, err := conn.Exec(ctx, tc.sql)
				if tc.wantCode == "" {
					assert.NoError(t, err)
					return
				}
				var pgErr *pgconn.PgError
				require.True(t, errors.As(err, &pgErr), "want PgError, got %v", err)
				assert.Equal(t, tc.wantCode, pgErr.Code)
				gotName := pgErr.ConstraintName
				if tc.wantCode == "23502" {
					gotName = pgErr.ColumnName
				}
				assert.Equal(t, tc.wantName, gotName)
			})
		}
	})
}

var ownedTables = []string{"media", "trips", "gps_tracks"}

func constraintExists(ctx context.Context, t *testing.T, conn *pgx.Conn, table, name string) bool {
	t.Helper()
	var exists bool
	require.NoError(t, conn.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2)`,
		"public."+table, name).Scan(&exists))
	return exists
}

func columnExists(ctx context.Context, t *testing.T, conn *pgx.Conn, table, column string) bool {
	t.Helper()
	var exists bool
	require.NoError(t, conn.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM information_schema.columns
		               WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2)`,
		table, column).Scan(&exists))
	return exists
}

func assertOwnershipSchema(t *testing.T, dsn string) {
	t.Helper()
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		for _, table := range ownedTables {
			var owners []string
			rows, err := conn.Query(ctx, `SELECT owner_id::text FROM `+table)
			require.NoError(t, err)
			for rows.Next() {
				var o string
				require.NoError(t, rows.Scan(&o))
				owners = append(owners, o)
			}
			require.NoError(t, rows.Err())
			assert.Equal(t, []string{legacyOwnerID}, owners, "legacy %s row is backfilled to the Owner", table)
		}

		var tripAssigned bool
		require.NoError(t, conn.QueryRow(ctx, `SELECT trip_id IS NOT NULL FROM media`).Scan(&tripAssigned))
		assert.True(t, tripAssigned, "trip assignment survives the composite FK swap")

		for table, name := range map[string]string{
			"media":      "media_owner_file_hash_key",
			"gps_tracks": "gps_tracks_owner_source_recorded_at_key",
			"trips":      "trips_id_owner_key",
		} {
			assert.True(t, constraintExists(ctx, t, conn, table, name), "%s.%s", table, name)
		}
		assert.True(t, constraintExists(ctx, t, conn, "media", "media_trip_owner_fkey"))
		assert.False(t, constraintExists(ctx, t, conn, "media", "media_trip_id_fkey"))
		assert.False(t, constraintExists(ctx, t, conn, "media", "media_file_hash_key"))

		inserts := map[string]string{
			"media": `INSERT INTO media (filename, media_type, storage_key, file_hash)
				VALUES ('n.jpg', 'photo', 'media/null/n.jpg', 'nullownerhash')`,
			"trips":      `INSERT INTO trips (name) VALUES ('no owner')`,
			"gps_tracks": `INSERT INTO gps_tracks (source, recorded_at, location) VALUES ('x', NOW(), ST_MakePoint(0, 0)::geography)`,
		}
		for _, table := range ownedTables {
			_, err := conn.Exec(ctx, inserts[table])
			var pgErr *pgconn.PgError
			require.True(t, errors.As(err, &pgErr), "%s insert without owner must fail, got %v", table, err)
			assert.Equal(t, "23502", pgErr.Code, table)
			assert.Equal(t, "owner_id", pgErr.ColumnName, table)
		}

		_, err := conn.Exec(ctx, `SELECT auto_detect_trips($1::uuid, 24)`, legacyOwnerID)
		require.NoError(t, err, "per-owner auto_detect_trips exists")
	})
}

func TestMigration000008_Ownership(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)

	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)

	require.NoError(t, m.Up())
	assertOwnershipSchema(t, dsn)

	migrateTo(t, m, 6)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		for _, table := range ownedTables {
			assert.False(t, columnExists(ctx, t, conn, table, "owner_id"), "%s.owner_id dropped", table)
			var n int
			require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM `+table).Scan(&n))
			assert.Equal(t, 1, n, "legacy %s row survives the down migration", table)
		}
		assert.True(t, constraintExists(ctx, t, conn, "media", "media_file_hash_key"))
		assert.True(t, constraintExists(ctx, t, conn, "media", "media_trip_id_fkey"))
		assert.True(t, constraintExists(ctx, t, conn, "gps_tracks", "gps_tracks_source_recorded_at_key"))
		_, err := conn.Exec(ctx, `SELECT auto_detect_trips(24)`)
		require.NoError(t, err, "000004 auto_detect_trips(int) restored")
	})

	require.NoError(t, m.Up())
	assertOwnershipSchema(t, dsn)
}

var albumTables = []string{"albums", "album_members", "album_media"}

func assertAlbumsSchema(t *testing.T, dsn string) {
	t.Helper()
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		for _, table := range albumTables {
			assert.True(t, tableExists(ctx, t, conn, table), "table %s should exist", table)
		}
		for _, c := range []struct{ table, name string }{
			{"media", "media_id_owner_key"},
			{"album_members", "album_members_pkey"},
			{"album_media", "album_media_album_id_owner_id_fkey"},
			{"album_media", "album_media_media_id_owner_id_fkey"},
		} {
			assert.True(t, constraintExists(ctx, t, conn, c.table, c.name), "%s.%s", c.table, c.name)
		}

		var n int
		require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM media`).Scan(&n))
		assert.Equal(t, 1, n, "legacy media row survives")
	})
}

// seedLegacyAlbum puts the legacy media into an album of the Owner, so the down
// migration has to drop populated tables.
func seedLegacyAlbum(t *testing.T, dsn string) {
	t.Helper()
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		var albumID string
		require.NoError(t, conn.QueryRow(ctx,
			`INSERT INTO albums (owner_id, name) VALUES ($1, 'Family') RETURNING id`, legacyOwnerID,
		).Scan(&albumID))
		_, err := conn.Exec(ctx, `INSERT INTO album_members (album_id, user_id) VALUES ($1, $2)`, albumID, legacyOwnerID)
		require.NoError(t, err)
		tag, err := conn.Exec(ctx, `
			INSERT INTO album_media (album_id, media_id, owner_id) SELECT $1, id, owner_id FROM media`, albumID)
		require.NoError(t, err)
		require.Equal(t, int64(1), tag.RowsAffected())
	})
}

func TestMigration000009_Albums(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)

	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 8)

	migrateTo(t, m, 9)
	assertAlbumsSchema(t, dsn)
	seedLegacyAlbum(t, dsn)

	migrateTo(t, m, 8)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		for _, table := range albumTables {
			assert.False(t, tableExists(ctx, t, conn, table), "table %s should be dropped by down migration", table)
		}
		assert.False(t, constraintExists(ctx, t, conn, "media", "media_id_owner_key"))
	})
	assertOwnershipSchema(t, dsn)

	migrateTo(t, m, 9)
	assertAlbumsSchema(t, dsn)
}

// assertCaptureEvidenceColumn checks the column's definition and that the row seedLegacyData wrote
// holds no evidence: existing rows are never backfilled by the migration.
func assertCaptureEvidenceColumn(t *testing.T, dsn string) {
	t.Helper()
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		var dataType, nullable string
		var columnDefault *string
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT data_type, is_nullable, column_default FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'media' AND column_name = 'capture_evidence'`,
		).Scan(&dataType, &nullable, &columnDefault))
		assert.Equal(t, "jsonb", dataType)
		assert.Equal(t, "YES", nullable)
		assert.Nil(t, columnDefault)

		var total, withEvidence int
		require.NoError(t, conn.QueryRow(ctx,
			`SELECT COUNT(*), COUNT(capture_evidence) FROM media`,
		).Scan(&total, &withEvidence))
		assert.Equal(t, 1, total, "the legacy media row survives")
		assert.Zero(t, withEvidence, "existing rows stay NULL")
	})
}

func TestMigration000010_CaptureEvidence(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)

	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 9)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "media", "capture_evidence"))
	})

	migrateTo(t, m, 10)
	assertCaptureEvidenceColumn(t, dsn)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		_, err := conn.Exec(ctx, `UPDATE media SET capture_evidence = '{"v": 1, "by": "ingest"}'`)
		require.NoError(t, err)
	})

	migrateTo(t, m, 9)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "media", "capture_evidence"))
		var n int
		require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM media`).Scan(&n))
		assert.Equal(t, 1, n, "the down migration keeps the media rows")
	})

	migrateTo(t, m, 10)
	assertCaptureEvidenceColumn(t, dsn)
}

// assertCameraClockRulesSchema checks the table and its constraints, and that a rule inserts with
// its defaults.
func assertCameraClockRulesSchema(t *testing.T, dsn string) {
	t.Helper()
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.True(t, tableExists(ctx, t, conn, "camera_clock_rules"))
		for _, name := range []string{
			"camera_clock_rules_pkey", "camera_clock_rules_owner_id_fkey", "camera_clock_rules_no_overlap",
			"camera_clock_rules_period_check", "camera_clock_rules_finite_check",
			"camera_clock_rules_make_check", "camera_clock_rules_model_check",
			"camera_clock_rules_utc_offset_min_check", "camera_clock_rules_note_check",
		} {
			assert.True(t, constraintExists(ctx, t, conn, "camera_clock_rules", name), name)
		}

		tx, err := conn.Begin(ctx)
		require.NoError(t, err)
		defer func() { _ = tx.Rollback(ctx) }()
		var id, note string
		var startsOn, endsOn *string
		var stamped bool
		require.NoError(t, tx.QueryRow(ctx, `
			INSERT INTO camera_clock_rules (owner_id, make, model, utc_offset_min, ends_on)
			VALUES ($1, 'Panasonic', 'DC-TZ200', 120, '2022-12-31')
			RETURNING id::text, note, starts_on::text, ends_on::text, created_at = updated_at AND created_at <= now()`,
			legacyOwnerID).Scan(&id, &note, &startsOn, &endsOn, &stamped))
		assert.NotEmpty(t, id, "the id is generated")
		assert.Empty(t, note, "the note defaults to empty, never NULL")
		assert.Nil(t, startsOn)
		require.NotNil(t, endsOn)
		assert.Equal(t, "2022-12-31", *endsOn)
		assert.True(t, stamped)
	})
}

func TestMigration000011_CameraClockRules(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)

	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 10)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, tableExists(ctx, t, conn, "camera_clock_rules"))
	})

	migrateTo(t, m, 11)
	assertCameraClockRulesSchema(t, dsn)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		_, err := conn.Exec(ctx, `
			INSERT INTO camera_clock_rules (owner_id, make, model, utc_offset_min, starts_on, note)
			VALUES ($1, 'Arashi Vision', 'Insta360 OneRS', 60, '2022-06-01', 'summer 2022')`, legacyOwnerID)
		require.NoError(t, err, "a populated table for the down migration")
	})

	migrateTo(t, m, 10)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, tableExists(ctx, t, conn, "camera_clock_rules"))
		var extension bool
		require.NoError(t, conn.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist')`).Scan(&extension))
		assert.True(t, extension, "the down migration leaves btree_gist")
		var n int
		require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM media`).Scan(&n))
		assert.Equal(t, 1, n, "the down migration keeps the media rows")
	})

	migrateTo(t, m, 11)
	assertCameraClockRulesSchema(t, dsn)
}

// Before 12, an unassigned item on a named trip's days starts an auto trip; from 12 it joins the
// named trip. Down, the old function is back and items already in the named trip stay there.
func TestMigration000012_TripDetectNamedTrips(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 11)

	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		_, err := conn.Exec(ctx, `
			INSERT INTO trips (owner_id, name, user_edited, start_date, end_date)
			VALUES ($1, 'Holland', TRUE, '2019-03-13', '2019-03-18')`, legacyOwnerID)
		require.NoError(t, err)
	})
	// addAndDetect inserts an unassigned photo on one of Holland's days, runs auto_detect_trips and
	// returns the trip of every photo by file name.
	addAndDetect := func(filename string) map[string]string {
		t.Helper()
		trips := map[string]string{}
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			_, err := conn.Exec(ctx, `
				INSERT INTO media (owner_id, filename, media_type, storage_key, file_hash, taken_at)
				VALUES ($1, $2, 'photo', 'media/x/' || $2, $2, '2019-03-15 12:00:00')`, legacyOwnerID, filename)
			require.NoError(t, err)
			_, err = conn.Exec(ctx, `SELECT auto_detect_trips($1::uuid, 24)`, legacyOwnerID)
			require.NoError(t, err)
			rows, err := conn.Query(ctx, `SELECT m.filename, t.name FROM media m JOIN trips t ON t.id = m.trip_id`)
			require.NoError(t, err)
			for rows.Next() {
				var file, trip string
				require.NoError(t, rows.Scan(&file, &trip))
				trips[file] = trip
			}
			require.NoError(t, rows.Err())
		})
		return trips
	}

	assert.Equal(t, map[string]string{"v11.jpg": "Trip 2019-03-15"}, addAndDetect("v11.jpg"))

	migrateTo(t, m, 12)
	assert.Equal(t, map[string]string{"v11.jpg": "Holland", "v12.jpg": "Holland"}, addAndDetect("v12.jpg"),
		"the earlier run's auto trip is rebuilt into Holland")

	migrateTo(t, m, 11)
	assert.Equal(t, map[string]string{"v11.jpg": "Holland", "v12.jpg": "Holland", "down.jpg": "Trip 2019-03-15"},
		addAndDetect("down.jpg"))

	migrateTo(t, m, 12)
	assert.Equal(t, map[string]string{"v11.jpg": "Holland", "v12.jpg": "Holland", "down.jpg": "Holland", "up.jpg": "Holland"},
		addAndDetect("up.jpg"))
}

// clockRule is one camera_clock_rules row for the constraint cases; nil dates are NULL.
type clockRule struct {
	owner, make, model string
	offset             int
	starts, ends       *string
	note               string
}

func day(s string) *string { return &s }

func insertClockRule(ctx context.Context, tx pgx.Tx, r clockRule) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO camera_clock_rules (owner_id, make, model, utc_offset_min, starts_on, ends_on, note)
		VALUES ($1, $2, $3, $4, $5::date, $6::date, $7)`,
		r.owner, r.make, r.model, r.offset, r.starts, r.ends, r.note)
	return err
}

func TestMigration000011_Constraints(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 11)

	var other string
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		require.NoError(t, conn.QueryRow(ctx,
			`INSERT INTO users (issuer, subject) VALUES ('https://idp', 'clock-other') RETURNING id::text`).Scan(&other))
	})
	owner := legacyOwnerID
	tz200 := func(starts, ends *string) clockRule {
		return clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200", offset: 120, starts: starts, ends: ends}
	}
	year2019 := tz200(day("2019-01-01"), day("2019-12-31"))

	// Each case inserts existing, then rule, in a transaction that is rolled back. wantName is the
	// violated constraint.
	tests := []struct {
		name     string
		existing []clockRule
		rule     clockRule
		wantCode string
		wantName string
	}{
		{"a rule", nil, year2019, "", ""},
		{"the same camera in another case, overlapping",
			[]clockRule{year2019},
			clockRule{owner: owner, make: "panasonic", model: "dc-tz200", offset: 60, starts: day("2019-06-01"), ends: day("2020-06-01")},
			"23P01", "camera_clock_rules_no_overlap"},
		{"sharing only the last day, which is included",
			[]clockRule{year2019}, tz200(day("2019-12-31"), day("2020-03-01")), "23P01", "camera_clock_rules_no_overlap"},
		{"sharing only the first day, which is included",
			[]clockRule{year2019}, tz200(nil, day("2019-01-01")), "23P01", "camera_clock_rules_no_overlap"},
		{"two rules without bounds",
			[]clockRule{tz200(nil, nil)}, tz200(nil, nil), "23P01", "camera_clock_rules_no_overlap"},
		{"the next period, from the day after",
			[]clockRule{year2019}, tz200(day("2020-01-01"), day("2020-12-31")), "", ""},
		{"the period before, to the day before",
			[]clockRule{year2019}, tz200(nil, day("2018-12-31")), "", ""},
		{"a one-day rule inside",
			[]clockRule{year2019}, tz200(day("2019-05-05"), day("2019-05-05")), "23P01", "camera_clock_rules_no_overlap"},
		{"the same period for another model",
			[]clockRule{year2019},
			clockRule{owner: owner, make: "Panasonic", model: "DC-TZ100", offset: 120, starts: day("2019-01-01"), ends: day("2019-12-31")},
			"", ""},
		{"the same period for another make",
			[]clockRule{year2019},
			clockRule{owner: owner, make: "Leica", model: "DC-TZ200", offset: 120, starts: day("2019-01-01"), ends: day("2019-12-31")},
			"", ""},
		{"the same period for another owner",
			[]clockRule{year2019},
			clockRule{owner: other, make: "Panasonic", model: "DC-TZ200", offset: 120, starts: day("2019-01-01"), ends: day("2019-12-31")},
			"", ""},
		{"an open-ended rule overlaps a bounded one",
			[]clockRule{year2019}, tz200(nil, nil), "23P01", "camera_clock_rules_no_overlap"},
		{"a bounded rule overlaps an open-ended one",
			[]clockRule{tz200(nil, nil)}, tz200(day("2030-01-01"), day("2030-01-31")), "23P01", "camera_clock_rules_no_overlap"},
		{"no start overlaps any earlier rule",
			[]clockRule{tz200(day("1990-01-01"), day("1990-01-01"))}, tz200(nil, day("2019-01-01")), "23P01", "camera_clock_rules_no_overlap"},
		{"no end overlaps any later rule",
			[]clockRule{tz200(day("2090-01-01"), nil)}, tz200(day("2019-01-01"), nil), "23P01", "camera_clock_rules_no_overlap"},

		{"an untrimmed make", nil,
			clockRule{owner: owner, make: " Panasonic", model: "DC-TZ200", offset: 120}, "23514", "camera_clock_rules_make_check"},
		{"an untrimmed model", nil,
			clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200 ", offset: 120}, "23514", "camera_clock_rules_model_check"},
		{"an empty make", nil,
			clockRule{owner: owner, make: "", model: "DC-TZ200", offset: 120}, "23514", "camera_clock_rules_make_check"},
		{"a model of 201 characters", nil,
			clockRule{owner: owner, make: "Panasonic", model: strings.Repeat("m", 201), offset: 120}, "23514", "camera_clock_rules_model_check"},
		{"a model of 200 characters", nil,
			clockRule{owner: owner, make: "Panasonic", model: strings.Repeat("m", 200), offset: 120}, "", ""},
		{"an offset that is not a quarter hour", nil, clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200", offset: 7},
			"23514", "camera_clock_rules_utc_offset_min_check"},
		{"an offset past +14:00", nil, clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200", offset: 900},
			"23514", "camera_clock_rules_utc_offset_min_check"},
		{"an offset past -12:00", nil, clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200", offset: -735},
			"23514", "camera_clock_rules_utc_offset_min_check"},
		{"+14:00", nil, clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200", offset: 840}, "", ""},
		{"-12:00", nil, clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200", offset: -720}, "", ""},
		{"+05:45", nil, clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200", offset: 345}, "", ""},
		{"a first day after the last", nil, tz200(day("2019-12-31"), day("2019-01-01")), "23514", "camera_clock_rules_period_check"},
		{"infinity is not an open bound", nil, tz200(day("2019-01-01"), day("infinity")), "23514", "camera_clock_rules_finite_check"},
		{"a note of 501 characters", nil,
			clockRule{owner: owner, make: "Panasonic", model: "DC-TZ200", offset: 120, note: strings.Repeat("n", 501)},
			"23514", "camera_clock_rules_note_check"},
		{"an unknown owner", nil,
			clockRule{owner: "00000000-0000-0000-0000-00000000dead", make: "Panasonic", model: "DC-TZ200", offset: 120},
			"23503", "camera_clock_rules_owner_id_fkey"},
	}
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				tx, err := conn.Begin(ctx)
				require.NoError(t, err)
				defer func() { _ = tx.Rollback(ctx) }()
				for _, r := range tc.existing {
					require.NoError(t, insertClockRule(ctx, tx, r), "existing rule")
				}

				err = insertClockRule(ctx, tx, tc.rule)
				if tc.wantCode == "" {
					assert.NoError(t, err)
					return
				}
				var pgErr *pgconn.PgError
				require.True(t, errors.As(err, &pgErr), "want PgError, got %v", err)
				assert.Equal(t, tc.wantCode, pgErr.Code)
				assert.Equal(t, tc.wantName, pgErr.ConstraintName)
			})
		}
	})
}

// Migration 13 adds the first per-user setting, users.camera_timezone: NULL (the server's zone) for
// every existing user, a name of 1 to 64 characters otherwise.
func TestMigration000013_UserCameraTimezone(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 12)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "users", "camera_timezone"))
	})

	migrateTo(t, m, 13)
	assertUserCameraTimezone := func() {
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			assert.True(t, columnExists(ctx, t, conn, "users", "camera_timezone"))
			var zone *string
			require.NoError(t, conn.QueryRow(ctx, `SELECT camera_timezone FROM users WHERE id = $1`, legacyOwnerID).Scan(&zone))
			assert.Nil(t, zone, "an existing user keeps the server's zone")

			_, err := conn.Exec(ctx, `UPDATE users SET camera_timezone = 'Asia/Tokyo' WHERE id = $1`, legacyOwnerID)
			require.NoError(t, err)
			for _, bad := range []string{"", strings.Repeat("A", 65)} {
				_, err := conn.Exec(ctx, `UPDATE users SET camera_timezone = $2 WHERE id = $1`, legacyOwnerID, bad)
				var pgErr *pgconn.PgError
				require.True(t, errors.As(err, &pgErr), "%q: %v", bad, err)
				assert.Equal(t, "users_camera_timezone_length", pgErr.ConstraintName)
			}
		})
	}
	assertUserCameraTimezone()

	migrateTo(t, m, 12)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "users", "camera_timezone"))
		var n int
		require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM users WHERE id = $1`, legacyOwnerID).Scan(&n))
		assert.Equal(t, 1, n, "the down migration keeps the users")
	})

	migrateTo(t, m, 13)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		_, err := conn.Exec(ctx, `UPDATE users SET camera_timezone = NULL`)
		require.NoError(t, err)
	})
	assertUserCameraTimezone()
}

// Migration 14 adds media.time_edit, the owner's own correction of taken_at: NULL for every existing
// row, and a JSON object when set.
func TestMigration000014_MediaTimeEdit(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 13)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "media", "time_edit"))
	})

	migrateTo(t, m, 14)
	assertTimeEdit := func() {
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			assert.True(t, columnExists(ctx, t, conn, "media", "time_edit"))
			assert.True(t, constraintExists(ctx, t, conn, "media", "media_time_edit_object"))
			var total, edited int
			require.NoError(t, conn.QueryRow(ctx,
				`SELECT COUNT(*), COUNT(time_edit) FROM media`).Scan(&total, &edited))
			assert.Equal(t, 1, total, "the legacy media row survives")
			assert.Zero(t, edited, "existing rows stay NULL")

			_, err := conn.Exec(ctx, `UPDATE media SET time_edit = '{"v": 1, "kind": "set"}'`)
			require.NoError(t, err, "an object is accepted")
			for _, bad := range []string{`[]`, `"set"`, `1`, `null`} {
				_, err := conn.Exec(ctx, `UPDATE media SET time_edit = $1::jsonb`, bad)
				var pgErr *pgconn.PgError
				require.True(t, errors.As(err, &pgErr), "%s: %v", bad, err)
				assert.Equal(t, "media_time_edit_object", pgErr.ConstraintName, bad)
			}
			_, err = conn.Exec(ctx, `UPDATE media SET time_edit = NULL`)
			require.NoError(t, err, "SQL NULL is accepted")
		})
	}
	assertTimeEdit()

	migrateTo(t, m, 13)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "media", "time_edit"))
		assert.False(t, constraintExists(ctx, t, conn, "media", "media_time_edit_object"))
		var n int
		require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM media`).Scan(&n))
		assert.Equal(t, 1, n, "the down migration keeps the media rows")
	})

	migrateTo(t, m, 14)
	assertTimeEdit()
}

var challengeTables = []string{"challenges", "challenge_members", "challenge_items", "challenge_scores"}

// Migration 15 adds the four challenge tables and touches nothing else: up, down with the tables
// populated, and up again.
func TestMigration000015_Challenges(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 14)
	assertNoChallengeTables := func() {
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			for _, table := range challengeTables {
				assert.False(t, tableExists(ctx, t, conn, table), "table %s", table)
			}
			var n int
			require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM media`).Scan(&n))
			assert.Equal(t, 1, n, "the media rows are untouched")
		})
	}
	assertNoChallengeTables()

	migrateTo(t, m, 15)
	assertEmptyChallengeTables := func() {
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			for _, table := range challengeTables {
				require.True(t, tableExists(ctx, t, conn, table), "table %s", table)
				var n int
				require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM `+table).Scan(&n))
				assert.Zero(t, n, "table %s starts empty", table)
			}
		})
	}
	assertEmptyChallengeTables()

	// One challenge on the legacy media row, with a guess: the down migration must drop populated tables.
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		var id string
		require.NoError(t, conn.QueryRow(ctx, `
			INSERT INTO challenges (owner_id, name, max_dist_km, bounds_south, bounds_west, bounds_north, bounds_east)
			VALUES ($1, 'Legacy', 1, 47, 19, 47.5, 19.5) RETURNING id`, legacyOwnerID).Scan(&id))
		_, err := conn.Exec(ctx, `INSERT INTO challenge_members (challenge_id, user_id) VALUES ($1, $2)`, id, legacyOwnerID)
		require.NoError(t, err)
		tag, err := conn.Exec(ctx, `
			INSERT INTO challenge_items (challenge_id, position, media_id, location, gps_confidence)
			SELECT $1, 1, id, ST_SetSRID(ST_MakePoint(19.04, 47.5), 4326), 1 FROM media`, id)
		require.NoError(t, err)
		require.Equal(t, int64(1), tag.RowsAffected())
		_, err = conn.Exec(ctx, `
			INSERT INTO challenge_scores (challenge_id, position, user_id, guess, distance_km, location_score, total_score)
			VALUES ($1, 1, $2, ST_SetSRID(ST_MakePoint(19, 47), 4326), 55.7, 0, 0)`, id, legacyOwnerID)
		require.NoError(t, err)
	})

	migrateTo(t, m, 14)
	assertNoChallengeTables()

	migrateTo(t, m, 15)
	assertEmptyChallengeTables()
}

// Migration 16 adds the second per-user setting, users.videos_start_muted: NULL (the server's
// default) for every existing user, true or false once chosen, and nothing else.
func TestMigration000016_UserVideosStartMuted(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 15)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "users", "videos_start_muted"))
		_, err := conn.Exec(ctx, `UPDATE users SET camera_timezone = 'Asia/Tokyo' WHERE id = $1`, legacyOwnerID)
		require.NoError(t, err)
	})

	migrateTo(t, m, 16)
	assertVideosStartMuted := func() {
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			assert.True(t, columnExists(ctx, t, conn, "users", "videos_start_muted"))
			var muted *bool
			var zone *string
			require.NoError(t, conn.QueryRow(ctx,
				`SELECT videos_start_muted, camera_timezone FROM users WHERE id = $1`, legacyOwnerID).Scan(&muted, &zone))
			assert.Nil(t, muted, "an existing user keeps the server's default")
			assert.Equal(t, "Asia/Tokyo", *zone, "the camera zone setting is untouched")

			for _, v := range []bool{true, false} {
				_, err := conn.Exec(ctx, `UPDATE users SET videos_start_muted = $2 WHERE id = $1`, legacyOwnerID, v)
				require.NoError(t, err)
			}
		})
	}
	assertVideosStartMuted()

	migrateTo(t, m, 15)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "users", "videos_start_muted"))
		var zone string
		require.NoError(t, conn.QueryRow(ctx, `SELECT camera_timezone FROM users WHERE id = $1`, legacyOwnerID).Scan(&zone))
		assert.Equal(t, "Asia/Tokyo", zone, "the down migration keeps the users and their other settings")
	})

	migrateTo(t, m, 16)
	assertVideosStartMuted()
}

// Migration 17 adds media.size_bytes: NULL on every existing row until `server backfill-sizes`
// fills it, any size from 0 bytes up, and nothing else.
func TestMigration000017_MediaSizeBytes(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 16)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "media", "size_bytes"))
	})

	migrateTo(t, m, 17)
	assertSizeBytes := func() {
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			assert.True(t, columnExists(ctx, t, conn, "media", "size_bytes"))
			assert.True(t, constraintExists(ctx, t, conn, "media", "media_size_bytes_nonnegative"))
			var total, sized int
			require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*), COUNT(size_bytes) FROM media`).Scan(&total, &sized))
			assert.Equal(t, 1, total, "the legacy media row survives")
			assert.Zero(t, sized, "existing rows stay NULL")

			for _, size := range []int64{0, 1, 5 << 30, 1 << 62} {
				_, err := conn.Exec(ctx, `UPDATE media SET size_bytes = $1`, size)
				require.NoError(t, err, "%d bytes", size)
			}
			_, err := conn.Exec(ctx, `UPDATE media SET size_bytes = -1`)
			var pgErr *pgconn.PgError
			require.True(t, errors.As(err, &pgErr), "%v", err)
			assert.Equal(t, "media_size_bytes_nonnegative", pgErr.ConstraintName)
			_, err = conn.Exec(ctx, `UPDATE media SET size_bytes = NULL`)
			require.NoError(t, err, "NULL is accepted")
		})
	}
	assertSizeBytes()

	migrateTo(t, m, 16)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, columnExists(ctx, t, conn, "media", "size_bytes"))
		assert.False(t, constraintExists(ctx, t, conn, "media", "media_size_bytes_nonnegative"))
		var n int
		require.NoError(t, conn.QueryRow(ctx, `SELECT COUNT(*) FROM media`).Scan(&n))
		assert.Equal(t, 1, n, "the down migration keeps the media rows")
	})

	migrateTo(t, m, 17)
	assertSizeBytes()
}

// Migration 18 adds media_derivative (an item's tile and preview) and ml_task (the derive queue),
// both going with their item, and nothing for the existing rows: `server backfill-derivatives`
// queues them.
func TestMigration000018_MediaDerivatives(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 17)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, tableExists(ctx, t, conn, "media_derivative"))
		assert.False(t, tableExists(ctx, t, conn, "ml_task"))
	})

	migrateTo(t, m, 18)
	pgErr := func(err error) *pgconn.PgError {
		t.Helper()
		var e *pgconn.PgError
		require.True(t, errors.As(err, &e), "%v", err)
		return e
	}
	assertTables := func() {
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			var media string
			require.NoError(t, conn.QueryRow(ctx, `SELECT id::text FROM media`).Scan(&media))
			var n int
			require.NoError(t, conn.QueryRow(ctx,
				`SELECT (SELECT count(*) FROM media_derivative) + (SELECT count(*) FROM ml_task)`).Scan(&n))
			assert.Zero(t, n, "nothing for the existing rows")

			insert := func(kind, key string, w, h int, size int64) error {
				_, err := conn.Exec(ctx, `INSERT INTO media_derivative (media_id, kind, storage_key, width_px, height_px, size_bytes)
					VALUES ($1, $2, $3, $4, $5, $6)`, media, kind, key, w, h, size)
				return err
			}
			require.NoError(t, insert("tile", "derived/t.webp", 640, 480, 30000))
			require.NoError(t, insert("preview", "derived/p.jpg", 2048, 1536, 300000))
			assert.Equal(t, "23505", pgErr(insert("tile", "derived/t2.webp", 1, 1, 1)).Code, "one tile per item")
			assert.Equal(t, "23505", pgErr(insert("preview", "derived/t.webp", 1, 1, 1)).Code, "keys are unique")
			assert.Equal(t, "23514", pgErr(insert("thumbnail", "derived/x", 1, 1, 1)).Code, "only the known kinds")
			assert.Equal(t, "23514", pgErr(insert("tile", "derived/x", 0, 1, 1)).Code)
			assert.Equal(t, "23514", pgErr(insert("tile", "derived/x", 1, 0, 1)).Code)
			assert.Equal(t, "23514", pgErr(insert("tile", "derived/x", 1, 1, -1)).Code)

			_, err := conn.Exec(ctx, `INSERT INTO ml_task (media_id, kind) VALUES ($1, 'derive')`, media)
			require.NoError(t, err)
			var state string
			var attempts int
			var model string
			require.NoError(t, conn.QueryRow(ctx, `SELECT state, attempts, model FROM ml_task`).Scan(&state, &attempts, &model))
			assert.Equal(t, []any{"ready", 0, ""}, []any{state, attempts, model})
			_, err = conn.Exec(ctx, `INSERT INTO ml_task (media_id, kind) VALUES ($1, 'derive')`, media)
			assert.Equal(t, "23505", pgErr(err).Code, "one task per item, kind and model")
			_, err = conn.Exec(ctx, `INSERT INTO ml_task (media_id, kind, model) VALUES ($1, 'embed', 'm')`, media)
			assert.Equal(t, "23514", pgErr(err).Code, "only derive tasks so far")
			// A lease and its end go together, and only with the leased state.
			for _, bad := range []string{
				`UPDATE ml_task SET state = 'leased'`,
				`UPDATE ml_task SET state = 'leased', lease_id = gen_random_uuid()`,
				`UPDATE ml_task SET lease_id = gen_random_uuid(), locked_until = now()`,
				`UPDATE ml_task SET state = 'running'`,
				`UPDATE ml_task SET attempts = -1`,
			} {
				_, err := conn.Exec(ctx, bad)
				assert.Equal(t, "23514", pgErr(err).Code, bad)
			}
			_, err = conn.Exec(ctx, `UPDATE ml_task SET state = 'leased', lease_id = gen_random_uuid(), locked_until = now()`)
			require.NoError(t, err)

			// Both go with the item.
			_, err = conn.Exec(ctx, `DELETE FROM media WHERE id = $1`, media)
			require.NoError(t, err)
			require.NoError(t, conn.QueryRow(ctx,
				`SELECT (SELECT count(*) FROM media_derivative) + (SELECT count(*) FROM ml_task)`).Scan(&n))
			assert.Zero(t, n)
		})
	}
	assertTables()

	migrateTo(t, m, 17)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, tableExists(ctx, t, conn, "media_derivative"))
		assert.False(t, tableExists(ctx, t, conn, "ml_task"))
	})
	// The media row was deleted above; seed another for the second run.
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		_, err := conn.Exec(ctx, `INSERT INTO media (owner_id, filename, media_type, storage_key, file_hash)
			VALUES ($1, 'again.jpg', 'photo', 'media/again.jpg', 'again')`, legacyOwnerID)
		require.NoError(t, err)
	})
	migrateTo(t, m, 18)
	assertTables()
}

// Migration 19 adds the saved slideshows to existing albums without touching them, and its down
// drops the tables with a populated slideshow in them, leaving the album as it was.
func TestMigration000019_Slideshows(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 18)
	seedLegacyAlbum(t, dsn)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, tableExists(ctx, t, conn, "slideshows"))
		assert.False(t, tableExists(ctx, t, conn, "slideshow_entries"))
	})

	assertSlideshows := func() {
		withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
			assert.True(t, tableExists(ctx, t, conn, "slideshows"))
			assert.True(t, tableExists(ctx, t, conn, "slideshow_entries"))
			for _, c := range []struct{ table, name string }{
				{"slideshows", "slideshows_id_album_id_key"},
				{"slideshows", "slideshows_album_id_owner_id_fkey"},
				{"slideshow_entries", "slideshow_entries_pkey"},
				{"slideshow_entries", "slideshow_entries_slideshow_id_album_id_fkey"},
				{"slideshow_entries", "slideshow_entries_album_id_media_id_fkey"},
			} {
				assert.True(t, constraintExists(ctx, t, conn, c.table, c.name), "%s.%s", c.table, c.name)
			}
			var n int
			require.NoError(t, conn.QueryRow(ctx,
				`SELECT (SELECT count(*) FROM slideshows) + (SELECT count(*) FROM slideshow_entries)`).Scan(&n))
			assert.Zero(t, n, "no slideshow for the existing albums")

			// A slideshow of the existing album, holding its item.
			var albumID, mediaID, showID string
			require.NoError(t, conn.QueryRow(ctx, `SELECT album_id::text, media_id::text FROM album_media`).
				Scan(&albumID, &mediaID))
			require.NoError(t, conn.QueryRow(ctx,
				`INSERT INTO slideshows (album_id, owner_id, name) VALUES ($1, $2, 'Family') RETURNING id::text`,
				albumID, legacyOwnerID).Scan(&showID))
			_, err := conn.Exec(ctx, `
				INSERT INTO slideshow_entries (slideshow_id, position, album_id, media_id, duration_s, motion)
				VALUES ($1, 0, $2, $3, 3, '[{"t":0,"x":0.5,"y":0.5,"zoom":1}]'), ($1, 1, $2, $3, NULL, NULL)`,
				showID, albumID, mediaID)
			require.NoError(t, err)
		})
	}

	migrateTo(t, m, 19)
	assertSlideshows()

	migrateTo(t, m, 18)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, tableExists(ctx, t, conn, "slideshows"))
		assert.False(t, tableExists(ctx, t, conn, "slideshow_entries"))
		var n int
		require.NoError(t, conn.QueryRow(ctx,
			`SELECT (SELECT count(*) FROM albums) + (SELECT count(*) FROM album_media) + (SELECT count(*) FROM media)`).Scan(&n))
		assert.Equal(t, 3, n, "the album, its item and the media row stay")
	})

	migrateTo(t, m, 19)
	assertSlideshows()
}

// Migration 20 adds the subtitle tracks: none for existing items, one per language, each gone with its
// video. Its down drops them.
func TestMigration000020_MediaSubtitles(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	m := newMigrator(t, dsn)
	migrateTo(t, m, 6)
	seedLegacyData(t, dsn)
	migrateTo(t, m, 19)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, tableExists(ctx, t, conn, "media_subtitle"))
	})

	migrateTo(t, m, 20)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		var media string
		require.NoError(t, conn.QueryRow(ctx, `SELECT id::text FROM media`).Scan(&media))
		count := func() (n int) {
			require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM media_subtitle`).Scan(&n))
			return n
		}
		assert.Zero(t, count(), "nothing for the existing rows")

		insert := func(language string, cues int) string {
			_, err := conn.Exec(ctx, `INSERT INTO media_subtitle (media_id, language, webvtt, cues)
				VALUES ($1, $2, 'WEBVTT', $3)`, media, language, cues)
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) {
				return pgErr.Code
			}
			require.NoError(t, err)
			return ""
		}
		for _, language := range []string{"en", "fil", "pt-BR", "es-419", "zh-Hant", "zh-Hant-HK"} {
			assert.Empty(t, insert(language, 1), language)
		}
		assert.Equal(t, "23505", insert("en", 1), "one track per language")
		for _, language := range []string{"", "EN", "e", "english", "en-us", "pt_BR", "zh-hant", "en-US-x-mine", "en "} {
			assert.Equal(t, "23514", insert(language, 1), "%q is not canonical", language)
		}
		assert.Equal(t, "23514", insert("de", 0), "a track has a subtitle")

		_, err := conn.Exec(ctx, `DELETE FROM media WHERE id = $1`, media)
		require.NoError(t, err)
		assert.Zero(t, count(), "the tracks go with the item")
	})

	migrateTo(t, m, 19)
	withConn(t, dsn, func(ctx context.Context, conn *pgx.Conn) {
		assert.False(t, tableExists(ctx, t, conn, "media_subtitle"))
	})
	migrateTo(t, m, 20)
}
