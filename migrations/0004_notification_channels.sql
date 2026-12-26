-- Migration: 0004_notification_channels.sql
-- Backward-compatible migration adding per-channel idempotency tracking (whatsapp, telegram)

PRAGMA foreign_keys = OFF;

CREATE TABLE notifications_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ipo_id TEXT NOT NULL,
  threshold REAL NOT NULL,
  channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp', 'telegram')),
  notification_status TEXT NOT NULL CHECK (notification_status IN ('PENDING', 'SENT', 'DRY_RUN', 'FAILED')),
  sent_at TEXT NOT NULL,
  whatsapp_message_id TEXT,
  external_message_id TEXT,
  error_message TEXT,
  FOREIGN KEY (ipo_id) REFERENCES ipos (ipo_id) ON DELETE CASCADE,
  UNIQUE (ipo_id, threshold, channel)
);

INSERT INTO notifications_new (
  id, ipo_id, threshold, channel, notification_status, sent_at,
  whatsapp_message_id, external_message_id, error_message
)
SELECT
  id, ipo_id, threshold, 'whatsapp', notification_status, sent_at,
  whatsapp_message_id, whatsapp_message_id, error_message
FROM notifications;

DROP TABLE notifications;
ALTER TABLE notifications_new RENAME TO notifications;

CREATE INDEX IF NOT EXISTS idx_notifications_status
  ON notifications (notification_status, sent_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_channel_ipo
  ON notifications (channel, ipo_id, threshold);

PRAGMA foreign_keys = ON;
