package db_test

import (
	"context"
	"math"
	"testing"

	"github.com/bvigh/geogallery/internal/testdb"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The tests run on the database image of deploy/db, which carries pgvector for visual search (#99).
// No migration creates the extension yet, so this test creates it in a throwaway database: the library
// loads and computes on this machine's CPU, since the image is built without -march=native.
// postgis/postgis:16-3.4, the image before, fails it.
func TestDatabaseImage_Pgvector(t *testing.T) {
	dsn := testdb.NewEmpty(t)
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, dsn)
	require.NoError(t, err)
	defer conn.Close(ctx)

	var version string
	err = conn.QueryRow(ctx, `SELECT default_version FROM pg_available_extensions WHERE name = 'vector'`).Scan(&version)
	require.NoError(t, err, "pgvector is not available: the server does not run deploy/db's image "+
		"(docs/deployment.md §13 switches a database to it)")
	assert.NotEmpty(t, version)

	_, err = conn.Exec(ctx, `CREATE EXTENSION vector`)
	require.NoError(t, err)
	var distance float64
	require.NoError(t, conn.QueryRow(ctx, `SELECT '[1,2,3]'::vector <-> '[3,2,1]'::vector`).Scan(&distance))
	assert.InDelta(t, math.Sqrt(8), distance, 1e-9)
}
