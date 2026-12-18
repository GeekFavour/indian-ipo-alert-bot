-- Migration: 0003_snapshot_dedup.sql
-- Safely remove any duplicate (ipo_id, retrieved_at) snapshots and enforce uniqueness

DELETE FROM subscription_snapshots
WHERE id NOT IN (
  SELECT MIN(id)
  FROM subscription_snapshots
  GROUP BY ipo_id, retrieved_at
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshots_unique_ipo_retrieved
  ON subscription_snapshots (ipo_id, retrieved_at);
