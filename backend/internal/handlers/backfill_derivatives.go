package handlers

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// BackfillDerivativesResult counts what RunBackfillDerivatives queued.
type BackfillDerivativesResult struct {
	Missing  int // items without a tile or a preview
	Enqueued int // of those, items that had no task: one was added
	Requeued int // items whose task had failed (or finished without both derivatives): ready again
	Queued   int // items whose task was waiting or running already: left as they were
}

// backfillDerivativesSQL queues a derive task for every item, of every owner, that lacks a tile or a
// preview: a new task, or its failed or finished task ready again with no attempts. A task already
// waiting or running stays as it is.
//
// A queued task's time (run_at) is its item's capture time, or its upload time where that is
// earlier, and the Unix epoch for an undated item: always before now, so the claim, which takes the
// latest time first, makes every upload's tile before the backfill's, which come newest photo
// first and undated ones last.
//
// The items are locked (FOR KEY SHARE, which neither the derive loop's lock nor an edit's blocks),
// so an item deleted meanwhile is skipped rather than failing the tasks' foreign key.
const backfillDerivativesSQL = `
	WITH missing AS (
		SELECT m.id,
		       CASE WHEN m.taken_at IS NULL THEN timestamptz 'epoch' ELSE least(m.taken_at, m.created_at) END AS queued_at
		FROM media m
		WHERE NOT EXISTS (SELECT 1 FROM media_derivative d WHERE d.media_id = m.id AND d.kind = 'tile')
		   OR NOT EXISTS (SELECT 1 FROM media_derivative d WHERE d.media_id = m.id AND d.kind = 'preview')
		FOR KEY SHARE OF m
	), queued AS (
		INSERT INTO ml_task (media_id, kind, run_at)
		SELECT id, 'derive', queued_at FROM missing
		ON CONFLICT (media_id, kind, model) DO UPDATE
		SET state = 'ready', attempts = 0, run_at = EXCLUDED.run_at,
		    lease_id = NULL, run_id = NULL, locked_until = NULL, last_error = NULL
		WHERE ml_task.state IN ('failed', 'done')
		RETURNING xmax = 0 AS inserted
	)
	SELECT (SELECT count(*) FROM missing),
	       count(*) FILTER (WHERE inserted),
	       count(*) FILTER (WHERE NOT inserted)
	FROM queued`

type backfillDerivativesDB interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// BackfillDerivativesDeps is what RunBackfillDerivatives needs.
type BackfillDerivativesDeps struct {
	db backfillDerivativesDB
}

func NewBackfillDerivativesDeps(pool *pgxpool.Pool) BackfillDerivativesDeps {
	return BackfillDerivativesDeps{db: pool}
}

// RunBackfillDerivatives queues the derivatives of every item stored before they were made (#98),
// and of every item whose derive task failed for good. It is `server backfill-derivatives`; there
// is no HTTP route. It only queues, in one statement: the server's derive loop makes them, one
// item at a time, after any upload's and newest photo first. A re-run queues only what is still
// missing.
func RunBackfillDerivatives(ctx context.Context, deps BackfillDerivativesDeps) (BackfillDerivativesResult, error) {
	var res BackfillDerivativesResult
	if err := deps.db.QueryRow(ctx, backfillDerivativesSQL).Scan(&res.Missing, &res.Enqueued, &res.Requeued); err != nil {
		return res, fmt.Errorf("queue derivatives: %w", err)
	}
	res.Queued = res.Missing - res.Enqueued - res.Requeued
	return res, nil
}
