import { ExecutionType, formatIstTimestamp } from './filters.js';
import { IpoCatalogItem, SubscriptionMetrics } from './validation.js';

export type NotificationStatus = 'PENDING' | 'SENT' | 'DRY_RUN' | 'FAILED';
export type NotificationChannel = 'whatsapp' | 'telegram';
export type ExecutionStatus = 'SUCCESS' | 'PARTIAL_FAILURE' | 'FAILED';

export interface ExecutionLogRecord {
  executionId: string;
  executionTimestamp: string;
  executionType: ExecutionType;
  iposEvaluated: number;
  alertsSent: number;
  executionStatus: ExecutionStatus;
  errorDetails: string | null;
}

export interface DashboardIpoRow {
  ipoId: string;
  symbol: string | null;
  companyName: string;
  openingDate: string | null;
  closingDate: string;
  priceBand: string | null;
  issueStatus: string;
  qibMultiple: number | null;
  niiMultiple: number | null;
  retailMultiple: number | null;
  overallMultiple: number | null;
  dataSource: string | null;
  lastUpdatedAt: string | null;
  lastUpdatedIst: string | null;
  notificationStatus: string | null;
  telegramNotificationStatus: string | null;
  thresholdCrossed: boolean;
}

export interface PublicExecutionRow {
  executionId: string;
  executionTimestamp: string;
  executionTimestampIst: string;
  executionType: ExecutionType;
  iposEvaluated: number;
  alertsSent: number;
  executionStatus: ExecutionStatus;
  errorSummary: string | null;
}

export interface HistoricalSnapshotPoint {
  qibMultiple: number;
  niiMultiple: number | null;
  retailMultiple: number | null;
  overallMultiple: number | null;
  dataSource: string;
  retrievedAt: string;
  retrievedAtIst: string;
}

export interface HistoricalIpoSeries {
  ipoId: string;
  symbol: string | null;
  companyName: string;
  openingDate: string | null;
  closingDate: string;
  priceBand: string | null;
  snapshots: HistoricalSnapshotPoint[];
}

export function sanitizePublicError(rawError: string | null): string | null {
  if (!rawError) return null;
  const lower = rawError.toLowerCase();
  if (
    lower.includes('whatsapp') ||
    lower.includes('graph.facebook.com') ||
    lower.includes('telegram') ||
    lower.includes('api.telegram.org')
  ) {
    return 'Notification delivery error';
  }
  if (lower.includes('stale') || lower.includes('qib') || lower.includes('pending')) {
    return 'Stale or incomplete QIB subscription data skipped';
  }
  if (lower.includes('http') || lower.includes('upstream') || lower.includes('abort')) {
    return 'Upstream IPO data fetch error';
  }
  return 'Partial execution issue (details restricted)';
}

interface RawDashboardJoinedRow {
  ipoId: string;
  symbol: string | null;
  companyName: string;
  openingDate: string | null;
  closingDate: string;
  priceBand: string | null;
  issueStatus: string;
  qibMultiple: number | null;
  niiMultiple: number | null;
  retailMultiple: number | null;
  overallMultiple: number | null;
  dataSource: string | null;
  lastUpdatedAt: string | null;
  notificationStatus: string | null;
  telegramNotificationStatus: string | null;
}

interface RawHistoricalJoinedRow {
  ipoId: string;
  symbol: string | null;
  companyName: string;
  openingDate: string | null;
  closingDate: string;
  priceBand: string | null;
  qibMultiple: number | null;
  niiMultiple: number | null;
  retailMultiple: number | null;
  overallMultiple: number | null;
  dataSource: string | null;
  retrievedAt: string | null;
}

export class AlertDatabase {
  constructor(private readonly db: D1Database) {}

  async upsertIpo(
    ipo: IpoCatalogItem,
    lastUpdatedIso: string,
    issueStatus: 'open' | 'closed' = 'open',
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO ipos (
          ipo_id, symbol, company_name, issue_category, opening_date, closing_date,
          last_updated, price_band, issue_status
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
        ON CONFLICT(ipo_id) DO UPDATE SET
          symbol = COALESCE(excluded.symbol, ipos.symbol),
          company_name = excluded.company_name,
          issue_category = excluded.issue_category,
          opening_date = COALESCE(excluded.opening_date, ipos.opening_date),
          closing_date = excluded.closing_date,
          last_updated = excluded.last_updated,
          price_band = COALESCE(excluded.price_band, ipos.price_band),
          issue_status = excluded.issue_status`,
      )
      .bind(
        ipo.ipoId,
        ipo.symbol,
        ipo.companyName,
        ipo.issueCategory,
        ipo.openingDate,
        ipo.closingDate,
        lastUpdatedIso,
        ipo.priceBand ?? null,
        issueStatus,
      )
      .run();
  }

  async markStaleOpenIposClosed(
    activeIpoIds: string[],
    todayIst: string,
    lastUpdatedIso: string,
  ): Promise<void> {
    if (activeIpoIds.length === 0) {
      await this.db
        .prepare(
          `UPDATE ipos
           SET issue_status = 'closed', last_updated = ?1
           WHERE issue_category = 'mainboard' AND issue_status = 'open'`,
        )
        .bind(lastUpdatedIso)
        .run();
      return;
    }

    const placeholders = activeIpoIds.map((_, idx) => `?${idx + 3}`).join(', ');
    await this.db
      .prepare(
        `UPDATE ipos
         SET issue_status = 'closed', last_updated = ?1
         WHERE issue_category = 'mainboard'
           AND issue_status = 'open'
           AND (closing_date < ?2 OR ipo_id NOT IN (${placeholders}))`,
      )
      .bind(lastUpdatedIso, todayIst, ...activeIpoIds)
      .run();
  }

  async insertSubscriptionSnapshot(
    metrics: SubscriptionMetrics,
    createdAtIso: string,
  ): Promise<boolean> {
    if (metrics.qibMultiple === null) {
      throw new Error('Cannot store subscription snapshot without valid QIB multiple');
    }

    const result = await this.db
      .prepare(
        `INSERT INTO subscription_snapshots (
          ipo_id, qib_subscription, nii_subscription, retail_subscription,
          overall_subscription, data_source, retrieved_at, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT(ipo_id, retrieved_at) DO NOTHING`,
      )
      .bind(
        metrics.ipoId,
        metrics.qibMultiple,
        metrics.niiMultiple,
        metrics.retailMultiple,
        metrics.overallMultiple,
        metrics.dataSource,
        metrics.retrievedAt,
        createdAtIso,
      )
      .run();

    return Number(result.meta?.changes ?? 0) > 0;
  }

  /**
   * Atomically claims an idempotency slot for (ipo_id, threshold, channel).
   * Returns the row id if this run is authorized to send the alert, or null if
   * a notification was already sent/dry-run/in-flight for this IPO, threshold & channel.
   */
  async claimNotificationSlot(
    ipoId: string,
    threshold: number,
    claimedAtIso: string,
    channel: NotificationChannel = 'whatsapp',
  ): Promise<number | null> {
    const row = await this.db
      .prepare(
        `INSERT INTO notifications (
          ipo_id, threshold, channel, notification_status, sent_at
        ) VALUES (?1, ?2, ?3, 'PENDING', ?4)
        ON CONFLICT(ipo_id, threshold, channel) DO UPDATE SET
          notification_status = 'PENDING',
          sent_at = excluded.sent_at,
          error_message = NULL
        WHERE notifications.notification_status = 'FAILED'
        RETURNING id`,
      )
      .bind(ipoId, threshold, channel, claimedAtIso)
      .first<{ id: number }>();

    return row ? row.id : null;
  }

  async completeNotificationSlot(
    id: number,
    status: Exclude<NotificationStatus, 'PENDING'>,
    sentAtIso: string,
    externalMessageId: string | null,
    errorMessage: string | null,
    channel: NotificationChannel = 'whatsapp',
  ): Promise<void> {
    const whatsappMsgId = channel === 'whatsapp' ? externalMessageId : null;
    await this.db
      .prepare(
        `UPDATE notifications
         SET notification_status = ?1,
             sent_at = ?2,
             whatsapp_message_id = COALESCE(?3, whatsapp_message_id),
             external_message_id = ?4,
             error_message = ?5
         WHERE id = ?6`,
      )
      .bind(status, sentAtIso, whatsappMsgId, externalMessageId, errorMessage, id)
      .run();
  }

  async insertExecutionLog(record: ExecutionLogRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO execution_logs (
          execution_id, execution_timestamp, execution_type,
          ipos_evaluated, alerts_sent, execution_status, error_details
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .bind(
        record.executionId,
        record.executionTimestamp,
        record.executionType,
        record.iposEvaluated,
        record.alertsSent,
        record.executionStatus,
        record.errorDetails,
      )
      .run();
  }

  async getRecentExecutionLogs(limit = 20): Promise<ExecutionLogRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const result = await this.db
      .prepare(
        `SELECT
          execution_id AS executionId,
          execution_timestamp AS executionTimestamp,
          execution_type AS executionType,
          ipos_evaluated AS iposEvaluated,
          alerts_sent AS alertsSent,
          execution_status AS executionStatus,
          error_details AS errorDetails
         FROM execution_logs
         ORDER BY execution_timestamp DESC
         LIMIT ?1`,
      )
      .bind(safeLimit)
      .all<ExecutionLogRecord>();

    return result.results ?? [];
  }

  private mapDashboardRow(
    row: RawDashboardJoinedRow,
    qibThreshold: number,
    timeZone: string,
  ): DashboardIpoRow {
    const qib = row.qibMultiple;
    return {
      ipoId: row.ipoId,
      symbol: row.symbol,
      companyName: row.companyName,
      openingDate: row.openingDate,
      closingDate: row.closingDate,
      priceBand: row.priceBand,
      issueStatus: row.issueStatus,
      qibMultiple: qib,
      niiMultiple: row.niiMultiple,
      retailMultiple: row.retailMultiple,
      overallMultiple: row.overallMultiple,
      dataSource: row.dataSource,
      lastUpdatedAt: row.lastUpdatedAt,
      lastUpdatedIst: row.lastUpdatedAt
        ? formatIstTimestamp(row.lastUpdatedAt, timeZone)
        : null,
      notificationStatus: row.notificationStatus,
      telegramNotificationStatus: row.telegramNotificationStatus,
      thresholdCrossed: qib !== null && qib >= qibThreshold,
    };
  }

  async getDashboardSnapshot(
    todayIst: string,
    qibThreshold: number,
    timeZone = 'Asia/Kolkata',
  ): Promise<{
    todaysClosingIpos: DashboardIpoRow[];
    activeIpos: DashboardIpoRow[];
    lastDataRetrieval: string | null;
    lastSuccessfulExecution: PublicExecutionRow | null;
    executionHistory: PublicExecutionRow[];
  }> {
    const ipoQuery = `
      WITH latest_snapshots AS (
        SELECT
          ipo_id,
          qib_subscription,
          nii_subscription,
          retail_subscription,
          overall_subscription,
          data_source,
          retrieved_at,
          ROW_NUMBER() OVER (
            PARTITION BY ipo_id
            ORDER BY retrieved_at DESC, id DESC
          ) AS rn
        FROM subscription_snapshots
      )
      SELECT
        i.ipo_id AS ipoId,
        i.symbol AS symbol,
        i.company_name AS companyName,
        i.opening_date AS openingDate,
        i.closing_date AS closingDate,
        i.price_band AS priceBand,
        i.issue_status AS issueStatus,
        s.qib_subscription AS qibMultiple,
        s.nii_subscription AS niiMultiple,
        s.retail_subscription AS retailMultiple,
        s.overall_subscription AS overallMultiple,
        s.data_source AS dataSource,
        s.retrieved_at AS lastUpdatedAt,
        nw.notification_status AS notificationStatus,
        nt.notification_status AS telegramNotificationStatus
      FROM ipos i
      LEFT JOIN latest_snapshots s
        ON s.ipo_id = i.ipo_id AND s.rn = 1
      LEFT JOIN notifications nw
        ON nw.ipo_id = i.ipo_id AND nw.threshold = ?1 AND nw.channel = 'whatsapp'
      LEFT JOIN notifications nt
        ON nt.ipo_id = i.ipo_id AND nt.threshold = ?1 AND nt.channel = 'telegram'
      WHERE i.issue_category = 'mainboard'
        AND (i.closing_date = ?2 OR (i.issue_status = 'open' AND i.closing_date >= ?2))
      ORDER BY i.closing_date ASC, i.company_name ASC
    `;

    const [ipoRowsResult, latestRetrievalRow, logs, lastSuccessRow] = await Promise.all([
      this.db.prepare(ipoQuery).bind(qibThreshold, todayIst).all<RawDashboardJoinedRow>(),
      this.db
        .prepare('SELECT MAX(retrieved_at) AS maxRetrievedAt FROM subscription_snapshots')
        .first<{ maxRetrievedAt: string | null }>(),
      this.getRecentExecutionLogs(10),
      this.db
        .prepare(
          `SELECT
            execution_id AS executionId,
            execution_timestamp AS executionTimestamp,
            execution_type AS executionType,
            ipos_evaluated AS iposEvaluated,
            alerts_sent AS alertsSent,
            execution_status AS executionStatus,
            error_details AS errorDetails
           FROM execution_logs
           WHERE execution_status = 'SUCCESS'
           ORDER BY execution_timestamp DESC
           LIMIT 1`,
        )
        .first<ExecutionLogRecord>(),
    ]);

    const allRows = (ipoRowsResult.results ?? []).map((r) =>
      this.mapDashboardRow(r, qibThreshold, timeZone),
    );

    const todaysClosingIpos = allRows.filter((r) => r.closingDate === todayIst);
    const activeIpos = allRows.filter(
      (r) => r.issueStatus === 'open' && r.closingDate >= todayIst,
    );

    const mapExec = (log: ExecutionLogRecord): PublicExecutionRow => ({
      executionId: log.executionId,
      executionTimestamp: log.executionTimestamp,
      executionTimestampIst: formatIstTimestamp(log.executionTimestamp, timeZone),
      executionType: log.executionType,
      iposEvaluated: log.iposEvaluated,
      alertsSent: log.alertsSent,
      executionStatus: log.executionStatus,
      errorSummary: sanitizePublicError(log.errorDetails),
    });

    return {
      todaysClosingIpos,
      activeIpos,
      lastDataRetrieval: latestRetrievalRow?.maxRetrievedAt ?? null,
      lastSuccessfulExecution: lastSuccessRow ? mapExec(lastSuccessRow) : null,
      executionHistory: logs.map(mapExec),
    };
  }

  async getHistoricalSnapshots(
    cutoffTimestampIso: string,
    cutoffDateIst: string,
    options?: { ipoId?: string; timeZone?: string },
  ): Promise<HistoricalIpoSeries[]> {
    const timeZone = options?.timeZone ?? 'Asia/Kolkata';
    const ipoFilterClause = options?.ipoId ? 'AND i.ipo_id = ?3' : '';

    const query = `
      SELECT
        i.ipo_id AS ipoId,
        i.symbol AS symbol,
        i.company_name AS companyName,
        i.opening_date AS openingDate,
        i.closing_date AS closingDate,
        i.price_band AS priceBand,
        s.qib_subscription AS qibMultiple,
        s.nii_subscription AS niiMultiple,
        s.retail_subscription AS retailMultiple,
        s.overall_subscription AS overallMultiple,
        s.data_source AS dataSource,
        s.retrieved_at AS retrievedAt
      FROM ipos i
      LEFT JOIN subscription_snapshots s
        ON s.ipo_id = i.ipo_id
       AND s.retrieved_at >= ?1
      WHERE i.issue_category = 'mainboard'
        AND (i.closing_date >= ?2 OR s.id IS NOT NULL)
        ${ipoFilterClause}
      ORDER BY i.closing_date DESC, i.company_name ASC, s.retrieved_at ASC, s.id ASC
    `;

    const stmt = this.db.prepare(query);
    const bound = options?.ipoId
      ? stmt.bind(cutoffTimestampIso, cutoffDateIst, options.ipoId)
      : stmt.bind(cutoffTimestampIso, cutoffDateIst);

    const result = await bound.all<RawHistoricalJoinedRow>();
    const grouped = new Map<string, HistoricalIpoSeries>();

    for (const row of result.results ?? []) {
      let entry = grouped.get(row.ipoId);
      if (!entry) {
        entry = {
          ipoId: row.ipoId,
          symbol: row.symbol,
          companyName: row.companyName,
          openingDate: row.openingDate,
          closingDate: row.closingDate,
          priceBand: row.priceBand,
          snapshots: [],
        };
        grouped.set(row.ipoId, entry);
      }

      if (row.retrievedAt && row.qibMultiple !== null && row.dataSource) {
        entry.snapshots.push({
          qibMultiple: row.qibMultiple,
          niiMultiple: row.niiMultiple,
          retailMultiple: row.retailMultiple,
          overallMultiple: row.overallMultiple,
          dataSource: row.dataSource,
          retrievedAt: row.retrievedAt,
          retrievedAtIst: formatIstTimestamp(row.retrievedAt, timeZone),
        });
      }
    }

    return Array.from(grouped.values());
  }
}
