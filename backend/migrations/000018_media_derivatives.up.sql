-- Smaller copies of every item (#98, docs/search.md "Step 0"): a WebP tile for grids and a 2048-px
-- JPEG preview, made by the server without metadata. One row per item and kind; its object sits
-- under an opaque key, like the original's, and is deleted with the item (best-effort).
CREATE TABLE media_derivative (
    media_id    UUID NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('tile', 'preview')),
    storage_key TEXT NOT NULL UNIQUE,
    width_px    INT NOT NULL CHECK (width_px > 0),
    height_px   INT NOT NULL CHECK (height_px > 0),
    size_bytes  BIGINT NOT NULL CHECK (size_bytes >= 0),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (media_id, kind)
);

-- The work queue of docs/search.md ("The work queue"). Here it carries only the backend's own
-- derive tasks: one per item, claimed by the derive loop with a lease, retried after a growing
-- delay and parked as failed after its last attempt. Visual search (#99) adds its kinds.
CREATE TABLE ml_task (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    media_id     UUID NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL CHECK (kind IN ('derive')),
    model        TEXT NOT NULL DEFAULT '',
    state        TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'leased', 'done', 'failed')),
    -- Raised when a task is claimed, so a file that kills its worker counts against itself.
    attempts     INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    run_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    lease_id     UUID,
    run_id       TEXT,
    locked_until TIMESTAMPTZ,
    last_error   TEXT,
    UNIQUE (media_id, kind, model),
    -- A leased task always has its lease and its end; no other state keeps them.
    CONSTRAINT ml_task_lease CHECK ((state = 'leased') = (lease_id IS NOT NULL AND locked_until IS NOT NULL))
);
-- The claim takes the newest ready task first (ORDER BY run_at DESC, id DESC).
CREATE INDEX ml_task_ready_idx ON ml_task (kind, run_at DESC, id DESC) WHERE state = 'ready';
-- The sweeper finds the leases that ran out.
CREATE INDEX ml_task_leased_idx ON ml_task (locked_until) WHERE state = 'leased';
