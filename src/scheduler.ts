import { AlertDatabase, ExecutionStatus } from './database.js';
import {
  ExecutionType,
  classifyExecutionType,
  evaluateQibAlertEligibility,
  filterActiveMainboardIpos,
  filterMainboardIposClosingToday,
  getDateInTimeZone,
  isSubscriptionDataFresh,
} from './filters.js';
import { IpoCatalogProvider, IposMarketsCatalogProvider } from './ipo-provider.js';
import { AlertNotifier, WhatsAppNotifier } from './notification.js';
import {
  IposMarketsSubscriptionProvider,
  SubscriptionDataProvider,
} from './subscription-provider.js';
import { Env, parseRuntimeConfig } from './validation.js';

export interface SchedulerDependencies {
  catalogProvider?: IpoCatalogProvider;
  subscriptionProvider?: SubscriptionDataProvider;
  notifier?: AlertNotifier;
  now?: Date;
  isManual?: boolean;
}

export interface ExecutionSummary {
  executionId: string;
  executionTimestamp: string;
  executionType: ExecutionType;
  todayIst: string;
  iposEvaluated: number;
  activeSnapshotsRecorded: number;
  alertsSent: number;
  duplicatesSuppressed: number;
  executionStatus: ExecutionStatus;
  errorDetails: string | null;
}

export async function runIpoAlertCycle(
  env: Env,
  deps?: SchedulerDependencies,
): Promise<ExecutionSummary> {
  const config = parseRuntimeConfig(env);
  const now = deps?.now ?? new Date();
  const nowIso = now.toISOString();
  const executionId = crypto.randomUUID();
  const executionType = classifyExecutionType(now, {
    ...(deps?.isManual !== undefined ? { isManual: deps.isManual } : {}),
    timeZone: config.timeZone,
  });
  const todayIst = getDateInTimeZone(now, config.timeZone);

  const db = new AlertDatabase(env.DB);
  const catalogProvider = deps?.catalogProvider ?? new IposMarketsCatalogProvider();
  const subscriptionProvider =
    deps?.subscriptionProvider ?? new IposMarketsSubscriptionProvider();
  const notifier = deps?.notifier ?? new WhatsAppNotifier(env, config);

  let iposEvaluated = 0;
  let activeSnapshotsRecorded = 0;
  let alertsSent = 0;
  let duplicatesSuppressed = 0;
  const errors: string[] = [];

  try {
    const allIssues = await catalogProvider.fetchActiveIpos(now);
    const closingTodayMainboard = filterMainboardIposClosingToday(allIssues, todayIst);
    const activeOpenMainboard = filterActiveMainboardIpos(allIssues, todayIst);

    // Reconcile open status in D1 so Active IPOs view reflects current open Mainboard issues.
    const activeIds = activeOpenMainboard.map((i) => i.ipoId);
    await db.markStaleOpenIposClosed(activeIds, todayIst, nowIso);

    const closingTodayIds = new Set(closingTodayMainboard.map((i) => i.ipoId));
    const nonClosingActive = activeOpenMainboard.filter(
      (i) => !closingTodayIds.has(i.ipoId),
    );

    if (closingTodayMainboard.length === 0 && nonClosingActive.length === 0) {
      const summary: ExecutionSummary = {
        executionId,
        executionTimestamp: nowIso,
        executionType,
        todayIst,
        iposEvaluated: 0,
        activeSnapshotsRecorded: 0,
        alertsSent: 0,
        duplicatesSuppressed: 0,
        executionStatus: 'SUCCESS',
        errorDetails: null,
      };
      await db.insertExecutionLog({
        executionId: summary.executionId,
        executionTimestamp: summary.executionTimestamp,
        executionType: summary.executionType,
        iposEvaluated: 0,
        alertsSent: 0,
        executionStatus: 'SUCCESS',
        errorDetails: null,
      });
      return summary;
    }

    // 1. Evaluate Mainboard IPOs closing TODAY (threshold alerting + snapshots).
    for (const ipo of closingTodayMainboard) {
      iposEvaluated += 1;
      try {
        await db.upsertIpo(ipo, nowIso, ipo.stage === 'closed' ? 'closed' : 'open');
        const metrics = await subscriptionProvider.fetchSubscription(ipo, now);

        const fresh = isSubscriptionDataFresh(
          metrics.retrievedAt,
          now,
          config.maxDataAgeMinutes,
        );

        if (
          metrics.issueCategory === 'mainboard' &&
          metrics.qibMultiple !== null &&
          fresh &&
          !metrics.subscriptionPending &&
          !metrics.bseExchangeOnly &&
          !metrics.consistencyError
        ) {
          const inserted = await db.insertSubscriptionSnapshot(metrics, nowIso);
          if (inserted) {
            activeSnapshotsRecorded += 1;
          }
        }

        const decision = evaluateQibAlertEligibility(ipo, metrics, {
          todayIst,
          now,
          qibThreshold: config.qibThreshold,
          maxDataAgeMinutes: config.maxDataAgeMinutes,
        });

        if (!decision.shouldAlert) {
          console.log(
            JSON.stringify({
              event: 'ipo_evaluated_no_alert',
              ipoId: ipo.ipoId,
              reason: decision.reason,
            }),
          );
          if (
            !fresh ||
            metrics.qibMultiple === null ||
            metrics.subscriptionPending ||
            metrics.bseExchangeOnly ||
            Boolean(metrics.consistencyError) ||
            metrics.issueCategory !== 'mainboard'
          ) {
            errors.push(`${ipo.ipoId}: ${decision.reason}`);
          }
          continue;
        }

        const slotId = await db.claimNotificationSlot(
          ipo.ipoId,
          config.qibThreshold,
          nowIso,
        );

        if (slotId === null) {
          duplicatesSuppressed += 1;
          console.log(
            JSON.stringify({
              event: 'duplicate_alert_suppressed',
              ipoId: ipo.ipoId,
              threshold: config.qibThreshold,
            }),
          );
          continue;
        }

        console.log(
          JSON.stringify({
            event: 'whatsapp_queued',
            ipoId: ipo.ipoId,
            slotId,
            threshold: config.qibThreshold,
          }),
        );

        try {
          const result = await notifier.sendQibThresholdAlert(
            {
              ipoId: ipo.ipoId,
              companyName: ipo.companyName,
              closingDate: ipo.closingDate,
              qibMultiple: decision.qibMultiple,
              niiMultiple: metrics.niiMultiple,
              retailMultiple: metrics.retailMultiple,
              overallMultiple: metrics.overallMultiple,
              threshold: config.qibThreshold,
              dataSource: metrics.dataSource,
              retrievedAt: metrics.retrievedAt,
            },
            now,
          );

          await db.completeNotificationSlot(
            slotId,
            result.status,
            result.sentAt,
            result.messageId,
            null,
          );
          alertsSent += 1;
        } catch (notifyErr) {
          const errMsg =
            notifyErr instanceof Error ? notifyErr.message : 'Notification send failed';
          await db.completeNotificationSlot(slotId, 'FAILED', nowIso, null, errMsg);
          errors.push(`${ipo.ipoId}: ${errMsg}`);
        }
      } catch (ipoErr) {
        const errMsg = ipoErr instanceof Error ? ipoErr.message : 'IPO processing error';
        errors.push(`${ipo.ipoId}: ${errMsg}`);
      }
    }

    // 2. Refresh snapshots (best-effort, no alerts) for active open Mainboard IPOs closing later.
    for (const ipo of nonClosingActive) {
      try {
        await db.upsertIpo(ipo, nowIso, 'open');
        const metrics = await subscriptionProvider.fetchSubscription(ipo, now);
        const fresh = isSubscriptionDataFresh(
          metrics.retrievedAt,
          now,
          config.maxDataAgeMinutes,
        );
        if (
          metrics.issueCategory === 'mainboard' &&
          metrics.qibMultiple !== null &&
          fresh &&
          !metrics.subscriptionPending &&
          !metrics.bseExchangeOnly &&
          !metrics.consistencyError
        ) {
          const inserted = await db.insertSubscriptionSnapshot(metrics, nowIso);
          if (inserted) {
            activeSnapshotsRecorded += 1;
          }
        }
      } catch (activeErr) {
        console.log(
          JSON.stringify({
            event: 'active_ipo_snapshot_skipped',
            ipoId: ipo.ipoId,
            error: activeErr instanceof Error ? activeErr.message : 'Unknown error',
          }),
        );
      }
    }

    const executionStatus: ExecutionStatus =
      errors.length === 0
        ? 'SUCCESS'
        : errors.length < closingTodayMainboard.length || alertsSent > 0
          ? 'PARTIAL_FAILURE'
          : 'FAILED';

    const errorDetails = errors.length > 0 ? errors.join('; ') : null;

    await db.insertExecutionLog({
      executionId,
      executionTimestamp: nowIso,
      executionType,
      iposEvaluated,
      alertsSent,
      executionStatus,
      errorDetails,
    });

    return {
      executionId,
      executionTimestamp: nowIso,
      executionType,
      todayIst,
      iposEvaluated,
      activeSnapshotsRecorded,
      alertsSent,
      duplicatesSuppressed,
      executionStatus,
      errorDetails,
    };
  } catch (fatalErr) {
    const errMsg = fatalErr instanceof Error ? fatalErr.message : 'Scheduler failed';
    await db
      .insertExecutionLog({
        executionId,
        executionTimestamp: nowIso,
        executionType,
        iposEvaluated,
        alertsSent,
        executionStatus: 'FAILED',
        errorDetails: errMsg,
      })
      .catch(() => undefined);

    return {
      executionId,
      executionTimestamp: nowIso,
      executionType,
      todayIst,
      iposEvaluated,
      activeSnapshotsRecorded,
      alertsSent,
      duplicatesSuppressed,
      executionStatus: 'FAILED',
      errorDetails: errMsg,
    };
  }
}
