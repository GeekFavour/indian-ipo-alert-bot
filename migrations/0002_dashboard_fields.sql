-- Migration: 0002_dashboard_fields.sql
-- Add price_band and issue_status to ipos and optimize snapshot queries for dashboard

ALTER TABLE ipos ADD COLUMN price_band TEXT;
ALTER TABLE ipos ADD COLUMN issue_status TEXT NOT NULL DEFAULT 'open';

CREATE INDEX IF NOT EXISTS idx_ipos_status_closing
  ON ipos (issue_status, issue_category, closing_date);

CREATE INDEX IF NOT EXISTS idx_snapshots_retrieved
  ON subscription_snapshots (retrieved_at DESC);
