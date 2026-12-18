-- Migration: 0001_initial_schema.sql
-- Indian Mainboard IPO Alert Bot schema for Cloudflare D1

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS ipos (
  ipo_id TEXT PRIMARY KEY,
  symbol TEXT,
  company_name TEXT NOT NULL,
  issue_category TEXT NOT NULL CHECK (issue_category IN ('mainboard', 'sme', 'debt', 'unknown')),
  opening_date TEXT,
  closing_date TEXT NOT NULL,
  last_updated TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ipos_category_closing
  ON ipos (issue_category, closing_date);

CREATE TABLE IF NOT EXISTS subscription_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ipo_id TEXT NOT NULL,
  qib_subscription REAL NOT NULL,
  nii_subscription REAL,
  retail_subscription REAL,
  overall_subscription REAL,
  data_source TEXT NOT NULL,
  retrieved_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (ipo_id) REFERENCES ipos (ipo_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_snapshots_ipo_retrieved
  ON subscription_snapshots (ipo_id, retrieved_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ipo_id TEXT NOT NULL,
  threshold REAL NOT NULL,
  notification_status TEXT NOT NULL CHECK (notification_status IN ('PENDING', 'SENT', 'DRY_RUN', 'FAILED')),
  sent_at TEXT NOT NULL,
  whatsapp_message_id TEXT,
  error_message TEXT,
  FOREIGN KEY (ipo_id) REFERENCES ipos (ipo_id) ON DELETE CASCADE,
  UNIQUE (ipo_id, threshold)
);

CREATE INDEX IF NOT EXISTS idx_notifications_status
  ON notifications (notification_status, sent_at DESC);

CREATE TABLE IF NOT EXISTS execution_logs (
  execution_id TEXT PRIMARY KEY,
  execution_timestamp TEXT NOT NULL,
  execution_type TEXT NOT NULL CHECK (execution_type IN ('1PM_IST', '3PM_IST', 'MANUAL', 'OTHER_CRON')),
  ipos_evaluated INTEGER NOT NULL DEFAULT 0,
  alerts_sent INTEGER NOT NULL DEFAULT 0,
  execution_status TEXT NOT NULL CHECK (execution_status IN ('SUCCESS', 'PARTIAL_FAILURE', 'FAILED')),
  error_details TEXT
);

CREATE INDEX IF NOT EXISTS idx_execution_logs_timestamp
  ON execution_logs (execution_timestamp DESC);
