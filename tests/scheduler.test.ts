import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { IpoCatalogProvider } from '../src/ipo-provider.js';
import { AlertNotifier, AlertPayload, NotificationResult } from '../src/notification.js';
import { runIpoAlertCycle } from '../src/scheduler.js';
import { SubscriptionDataProvider } from '../src/subscription-provider.js';
import { Env, IpoCatalogItem, SubscriptionMetrics } from '../src/validation.js';
import { createTestD1Database } from './mock-d1.js';

function makeEnv(db: D1Database, overrides?: Partial<Env>): Env {
  return {
    DB: db,
    QIB_THRESHOLD: '100',
    MAX_DATA_AGE_MINUTES: '30',
    TIMEZONE: 'Asia/Kolkata',
    WHATSAPP_DRY_RUN: 'true',
    ...overrides,
  };
}

class MockNotifier implements AlertNotifier {
  public sentPayloads: AlertPayload[] = [];
  public shouldFail = false;

  async sendQibThresholdAlert(
    payload: AlertPayload,
    now: Date = new Date(),
  ): Promise<NotificationResult> {
    if (this.shouldFail) {
      throw new Error('Simulated WhatsApp Cloud API outage');
    }
    this.sentPayloads.push(payload);
    return {
      status: 'DRY_RUN',
      messageId: `dry-${this.sentPayloads.length}`,
      sentAt: now.toISOString(),
      previewText: `Alert for ${payload.companyName}`,
    };
  }
}

describe('Scheduler end-to-end with D1 idempotency and error resilience', () => {
  const onePmIst = new Date('2026-12-18T07:30:00Z');
  const threePmIst = new Date('2026-12-18T09:30:00Z');

  const catalog: IpoCatalogItem[] = [
    {
      ipoId: 'alpha-mainboard-ltd',
      symbol: 'ALPHA',
      companyName: 'Alpha Mainboard Ltd',
      issueCategory: 'mainboard',
      offerType: 'ipo',
      stage: 'open',
      openingDate: '2026-12-16',
      closingDate: '2026-12-18',
    },
    {
      ipoId: 'beta-sme-ltd',
      symbol: 'BETASME',
      companyName: 'Beta SME Ltd',
      issueCategory: 'sme',
      offerType: 'ipo',
      stage: 'open',
      openingDate: '2026-12-16',
      closingDate: '2026-12-18',
    },
    {
      ipoId: 'gamma-tomorrow-ltd',
      symbol: 'GAMMA',
      companyName: 'Gamma Tomorrow Ltd',
      issueCategory: 'mainboard',
      offerType: 'ipo',
      stage: 'open',
      openingDate: '2026-12-17',
      closingDate: '2026-12-19',
    },
  ];

  it('prevents duplicate alert at 3 PM when IPO already alerted at 1 PM', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeEnv(db);
    const notifier = new MockNotifier();

    const catalogProvider: IpoCatalogProvider = {
      name: 'mock',
      async fetchActiveIpos() {
        return catalog;
      },
    };

    const subscriptionProvider: SubscriptionDataProvider = {
      name: 'mock',
      async fetchSubscription(ipo, now = new Date()): Promise<SubscriptionMetrics> {
        return {
          ipoId: ipo.ipoId,
          symbol: ipo.symbol,
          companyName: ipo.companyName,
          issueCategory: ipo.issueCategory,
          qibMultiple: 120.5,
          niiMultiple: 80.1,
          retailMultiple: 15.2,
          overallMultiple: 72.3,
          basis: 'exact',
          subscriptionPending: false,
          dataSource: 'mock',
          retrievedAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
        };
      },
    };

    const run1Pm = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: onePmIst,
    });
    expect(run1Pm.executionType).toBe('1PM_IST');
    expect(run1Pm.iposEvaluated).toBe(1);
    expect(run1Pm.alertsSent).toBe(1);
    expect(notifier.sentPayloads).toHaveLength(1);

    const run3Pm = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: threePmIst,
    });
    expect(run3Pm.executionType).toBe('3PM_IST');
    expect(run3Pm.iposEvaluated).toBe(1);
    expect(run3Pm.alertsSent).toBe(0);
    expect(run3Pm.duplicatesSuppressed).toBe(1);
    expect(notifier.sentPayloads).toHaveLength(1);

    const alphaSnapshots = raw
      .prepare(
        "SELECT COUNT(*) AS c FROM subscription_snapshots WHERE ipo_id = 'alpha-mainboard-ltd'",
      )
      .get() as { c: number };
    expect(alphaSnapshots.c).toBe(2);

    const gammaNotifications = raw
      .prepare(
        "SELECT COUNT(*) AS c FROM notifications WHERE ipo_id = 'gamma-tomorrow-ltd'",
      )
      .get() as { c: number };
    expect(gammaNotifications.c).toBe(0);
  });

  it('sends alert at 3 PM if IPO was below 100x at 1 PM and crossed 100x by 3 PM', async () => {
    const { db } = createTestD1Database();
    const env = makeEnv(db);
    const notifier = new MockNotifier();

    let currentQib = 85.4;
    const catalogProvider: IpoCatalogProvider = {
      name: 'mock',
      async fetchActiveIpos() {
        return [catalog[0]!];
      },
    };
    const subscriptionProvider: SubscriptionDataProvider = {
      name: 'mock',
      async fetchSubscription(ipo, now = new Date()): Promise<SubscriptionMetrics> {
        return {
          ipoId: ipo.ipoId,
          symbol: ipo.symbol,
          companyName: ipo.companyName,
          issueCategory: ipo.issueCategory,
          qibMultiple: currentQib,
          niiMultiple: 40,
          retailMultiple: 10,
          overallMultiple: 50,
          basis: 'exact',
          subscriptionPending: false,
          dataSource: 'mock',
          retrievedAt: new Date(now.getTime() - 3 * 60_000).toISOString(),
        };
      },
    };

    const run1Pm = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: onePmIst,
    });
    expect(run1Pm.alertsSent).toBe(0);
    expect(notifier.sentPayloads).toHaveLength(0);

    currentQib = 112.8;
    const run3Pm = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: threePmIst,
    });
    expect(run3Pm.alertsSent).toBe(1);
    expect(notifier.sentPayloads).toHaveLength(1);
    expect(notifier.sentPayloads[0]?.qibMultiple).toBe(112.8);
  });

  it('allows 3 PM run to succeed independently after 1 PM API error or notification failure', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeEnv(db);
    const notifier = new MockNotifier();

    let failCatalog = true;
    const catalogProvider: IpoCatalogProvider = {
      name: 'mock',
      async fetchActiveIpos() {
        if (failCatalog) throw new Error('Upstream 503');
        return [catalog[0]!];
      },
    };
    const subscriptionProvider: SubscriptionDataProvider = {
      name: 'mock',
      async fetchSubscription(ipo, now = new Date()): Promise<SubscriptionMetrics> {
        return {
          ipoId: ipo.ipoId,
          symbol: ipo.symbol,
          companyName: ipo.companyName,
          issueCategory: ipo.issueCategory,
          qibMultiple: 130,
          niiMultiple: 50,
          retailMultiple: 20,
          overallMultiple: 65,
          basis: 'exact',
          subscriptionPending: false,
          dataSource: 'mock',
          retrievedAt: new Date(now.getTime() - 4 * 60_000).toISOString(),
        };
      },
    };

    // 1 PM fails on upstream API error -> zero alerts, FAILED logged
    const failed1Pm = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: onePmIst,
    });
    expect(failed1Pm.executionStatus).toBe('FAILED');
    expect(failed1Pm.alertsSent).toBe(0);
    expect(notifier.sentPayloads).toHaveLength(0);

    // Next attempt (notification fails transiently) -> slot marked FAILED, reclaimed on retry
    failCatalog = false;
    notifier.shouldFail = true;
    const failedNotify = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: new Date('2026-12-18T08:00:00Z'),
    });
    expect(failedNotify.executionStatus).toBe('FAILED');
    expect(failedNotify.alertsSent).toBe(0);

    // 3 PM succeeds independently and sends the alert
    notifier.shouldFail = false;
    const run3Pm = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: threePmIst,
    });
    expect(run3Pm.executionStatus).toBe('SUCCESS');
    expect(run3Pm.alertsSent).toBe(1);
    expect(notifier.sentPayloads).toHaveLength(1);

    const logCount = raw
      .prepare('SELECT COUNT(*) AS c FROM execution_logs')
      .get() as { c: number };
    expect(logCount.c).toBe(3);
  });

  it('protects admin endpoints and exposes no internal errors', async () => {
    const { db } = createTestD1Database();
    const envDisabled = makeEnv(db);

    const healthRes = await worker.fetch(new Request('https://example.com/health'), envDisabled);
    expect(healthRes.status).toBe(200);

    const disabledRes = await worker.fetch(
      new Request('https://example.com/admin/logs'),
      envDisabled,
    );
    expect(disabledRes.status).toBe(503);

    const envAuth = makeEnv(db, { ADMIN_TRIGGER_TOKEN: 'super-secret-token' });
    const unauthRes = await worker.fetch(
      new Request('https://example.com/admin/logs', {
        headers: { Authorization: 'Bearer wrong-token' },
      }),
      envAuth,
    );
    expect(unauthRes.status).toBe(401);

    const authRes = await worker.fetch(
      new Request('https://example.com/admin/logs', {
        headers: { Authorization: 'Bearer super-secret-token' },
      }),
      envAuth,
    );
    expect(authRes.status).toBe(200);
    const body = (await authRes.json()) as { logs: unknown[] };
    expect(Array.isArray(body.logs)).toBe(true);
  });
});
