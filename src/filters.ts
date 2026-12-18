import {
  IpoCatalogItem,
  SubscriptionMetrics,
  isNonEquityTrustIssue,
  parseStrictIsoTimestampMs,
} from './validation.js';

export type ExecutionType = '1PM_IST' | '3PM_IST' | 'MANUAL' | 'OTHER_CRON';

export type AlertEvaluationResult =
  | { shouldAlert: true; qibMultiple: number }
  | { shouldAlert: false; reason: string };

/**
 * Formats a Date into YYYY-MM-DD in the target IANA timezone (default Asia/Kolkata).
 */
export function getDateInTimeZone(date: Date, timeZone = 'Asia/Kolkata'): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Returns the 24-hour clock hour (0-23) in the target timezone.
 */
export function getHourInTimeZone(date: Date, timeZone = 'Asia/Kolkata'): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hourPart = parts.find((p) => p.type === 'hour')?.value;
  return hourPart ? Number(hourPart) : date.getUTCHours();
}

/**
 * Formats a timestamp into human-readable IST date & time string.
 */
export function formatIstTimestamp(
  timestamp: Date | string,
  timeZone = 'Asia/Kolkata',
): string {
  const date = typeof timestamp === 'string' ? new Date(timestamp) : timestamp;
  if (Number.isNaN(date.getTime())) {
    return String(timestamp);
  }
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(date);
  return `${formatted} IST`;
}

/**
 * Maps scheduled execution time (in IST) or manual flag to execution type.
 */
export function classifyExecutionType(
  now: Date,
  options?: { isManual?: boolean; timeZone?: string },
): ExecutionType {
  if (options?.isManual) {
    return 'MANUAL';
  }
  const hour = getHourInTimeZone(now, options?.timeZone ?? 'Asia/Kolkata');
  if (hour === 13) return '1PM_IST';
  if (hour === 15) return '3PM_IST';
  return 'OTHER_CRON';
}

/**
 * Computes the next scheduled execution time (1:00 PM IST or 3:00 PM IST) formatted in IST.
 */
export function getNextScheduledExecutionIst(
  now: Date,
  timeZone = 'Asia/Kolkata',
): string {
  // Schedule runs at 07:30 UTC (1:00 PM IST) and 09:30 UTC (3:00 PM IST) daily.
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();

  const candidate1Pm = new Date(Date.UTC(year, month, day, 7, 30, 0, 0));
  const candidate3Pm = new Date(Date.UTC(year, month, day, 9, 30, 0, 0));

  let nextRun: Date;
  if (now.getTime() < candidate1Pm.getTime()) {
    nextRun = candidate1Pm;
  } else if (now.getTime() < candidate3Pm.getTime()) {
    nextRun = candidate3Pm;
  } else {
    nextRun = new Date(Date.UTC(year, month, day + 1, 7, 30, 0, 0));
  }

  return formatIstTimestamp(nextRun, timeZone);
}

/**
 * Filters to Indian Mainboard IPOs (excluding SME, debt, FPOs) closing TODAY in IST.
 */
export function isMainboardIpoClosingToday(
  ipo: IpoCatalogItem,
  todayIst: string,
): boolean {
  if (ipo.issueCategory !== 'mainboard') return false;
  if (ipo.offerType !== 'ipo') return false;
  if (isNonEquityTrustIssue(ipo)) return false;
  return ipo.closingDate === todayIst;
}

export function filterMainboardIposClosingToday(
  catalog: IpoCatalogItem[],
  todayIst: string,
): IpoCatalogItem[] {
  return catalog.filter((ipo) => isMainboardIpoClosingToday(ipo, todayIst));
}

/**
 * Identifies currently active (open and not past closing date) Mainboard equity IPOs.
 */
export function isActiveMainboardIpo(
  ipo: IpoCatalogItem,
  todayIst: string,
): boolean {
  if (ipo.issueCategory !== 'mainboard') return false;
  if (ipo.offerType !== 'ipo') return false;
  if (isNonEquityTrustIssue(ipo)) return false;
  if (ipo.stage === 'closed' || ipo.stage === 'listed' || ipo.stage === 'post_listing') {
    return false;
  }
  return ipo.closingDate >= todayIst;
}

export function filterActiveMainboardIpos(
  catalog: IpoCatalogItem[],
  todayIst: string,
): IpoCatalogItem[] {
  return catalog.filter((ipo) => isActiveMainboardIpo(ipo, todayIst));
}

/**
 * Ensures subscription snapshot timestamp is parseable, not older than maxAgeMinutes,
 * and not unreasonably far in the future.
 */
export function isSubscriptionDataFresh(
  retrievedAtIso: string,
  now: Date,
  maxAgeMinutes: number,
): boolean {
  const retrievedMs = parseStrictIsoTimestampMs(retrievedAtIso);
  if (retrievedMs === null) return false;

  const nowMs = now.getTime();
  const ageMs = nowMs - retrievedMs;
  const maxAgeMs = maxAgeMinutes * 60 * 1000;
  const futureSkewToleranceMs = 5 * 60 * 1000;

  return ageMs <= maxAgeMs && ageMs >= -futureSkewToleranceMs;
}

/**
 * Evaluates whether a Mainboard IPO closing today should trigger a QIB threshold alert.
 */
export function evaluateQibAlertEligibility(
  ipo: IpoCatalogItem,
  metrics: SubscriptionMetrics,
  options: {
    todayIst: string;
    now: Date;
    qibThreshold: number;
    maxDataAgeMinutes: number;
  },
): AlertEvaluationResult {
  if (!isMainboardIpoClosingToday(ipo, options.todayIst)) {
    return {
      shouldAlert: false,
      reason: `IPO ${ipo.ipoId} is not a Mainboard IPO closing on ${options.todayIst}`,
    };
  }

  if (metrics.issueCategory !== 'mainboard') {
    return {
      shouldAlert: false,
      reason: `Subscription payload category is ${metrics.issueCategory}, expected mainboard`,
    };
  }

  if (metrics.subscriptionPending) {
    return {
      shouldAlert: false,
      reason: `Subscription book is marked pending for ${ipo.ipoId}`,
    };
  }

  if (metrics.bseExchangeOnly) {
    return {
      shouldAlert: false,
      reason: `Subscription payload is BSE-exchange only (consolidated book unavailable) for ${ipo.ipoId}`,
    };
  }

  if (metrics.consistencyError) {
    return {
      shouldAlert: false,
      reason: `Inconsistent subscription figures for ${ipo.ipoId}: ${metrics.consistencyError}`,
    };
  }

  if (
    !isSubscriptionDataFresh(
      metrics.retrievedAt,
      options.now,
      options.maxDataAgeMinutes,
    )
  ) {
    return {
      shouldAlert: false,
      reason: `Subscription data for ${ipo.ipoId} is stale or has invalid timestamp (${metrics.retrievedAt})`,
    };
  }

  if (
    metrics.qibMultiple === null ||
    !Number.isFinite(metrics.qibMultiple) ||
    metrics.qibMultiple < 0
  ) {
    return {
      shouldAlert: false,
      reason: `Missing or invalid QIB subscription multiple for ${ipo.ipoId}`,
    };
  }

  if (metrics.qibMultiple < options.qibThreshold) {
    return {
      shouldAlert: false,
      reason: `QIB multiple ${metrics.qibMultiple}x is below threshold ${options.qibThreshold}x`,
    };
  }

  return {
    shouldAlert: true,
    qibMultiple: metrics.qibMultiple,
  };
}
