import { describe, expect, it } from 'vitest';
import {
  evaluateQibAlertEligibility,
  filterActiveMainboardIpos,
  filterMainboardIposClosingToday,
} from '../src/filters.js';
import worker from '../src/index.js';
import { IpoCatalogProvider } from '../src/ipo-provider.js';
import {
  AlertNotifier,
  AlertPayload,
  NotificationResult,
  formatAlertMessageText,
} from '../src/notification.js';
import { runIpoAlertCycle } from '../src/scheduler.js';
import { SubscriptionDataProvider } from '../src/subscription-provider.js';
import {
  Env,
  IpoCatalogItem,
  SubscriptionMetrics,
  parseIposMarketsSubscription,
} from '../src/validation.js';
import { createTestD1Database } from './mock-d1.js';

function makeEnv(db: D1Database): Env {
  return {
    DB: db,
    QIB_THRESHOLD: '100',
    MAX_DATA_AGE_MINUTES: '30',
    TIMEZONE: 'Asia/Kolkata',
    WHATSAPP_DRY_RUN: 'true',
  };
}

class SpyNotifier implements AlertNotifier {
  public payloads: AlertPayload[] = [];
  async sendQibThresholdAlert(
    payload: AlertPayload,
    now: Date = new Date(),
  ): Promise<NotificationResult> {
    this.payloads.push(payload);
    return {
      status: 'DRY_RUN',
      messageId: `dry-${this.payloads.length}`,
      sentAt: now.toISOString(),
      previewText: 'dry-run',
    };
  }
}

describe('Phase 2 audit scenarios: staleness, inconsistent figures, and dual snapshots', () => {
  it('retains separate 1 PM and 3 PM historical snapshots without overwriting in D1 and /api/history', async () => {
    const { db } = createTestD1Database();
    const env = makeEnv(db);
    const notifier = new SpyNotifier();
    const now = new Date();
    const todayIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const onePmIso = `${todayIst}T07:30:00.000Z`;
    const threePmIso = `${todayIst}T09:30:00.000Z`;
    const snap1Iso = `${todayIst}T07:26:00.000Z`;
    const snap2Iso = `${todayIst}T09:26:00.000Z`;

    const ipo: IpoCatalogItem = {
      ipoId: 'dual-snap-ipo',
      symbol: 'DUALSNAP',
      companyName: 'Dual Snapshot Mainboard Ltd',
      issueCategory: 'mainboard',
      offerType: 'ipo',
      stage: 'open',
      openingDate: todayIst,
      closingDate: todayIst,
      priceBand: '300.00 - 315.00',
    };

    const catalogProvider: IpoCatalogProvider = {
      name: 'mock',
      async fetchActiveIpos() {
        return [ipo];
      },
    };

    let qib = 42.1;
    const subscriptionProvider: SubscriptionDataProvider = {
      name: 'mock',
      async fetchSubscription(item, currentNow = new Date()): Promise<SubscriptionMetrics> {
        return {
          ipoId: item.ipoId,
          symbol: item.symbol,
          companyName: item.companyName,
          issueCategory: 'mainboard',
          qibMultiple: qib,
          niiMultiple: 12.5,
          retailMultiple: 6.2,
          overallMultiple: 21.3,
          basis: 'exact',
          subscriptionPending: false,
          dataSource: 'ipos.markets (nse)',
          retrievedAt: new Date(currentNow.getTime() - 4 * 60_000).toISOString(),
        };
      },
    };

    await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: new Date(onePmIso), // 1 PM IST
    });

    qib = 114.8;
    await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: new Date(threePmIso), // 3 PM IST
    });

    expect(notifier.payloads).toHaveLength(1);

    const histRes = await worker.fetch(
      new Request('https://example.com/api/history?days=7&ipoId=dual-snap-ipo'),
      env,
    );
    expect(histRes.status).toBe(200);
    const body = (await histRes.json()) as {
      ipos: Array<{
        ipoId: string;
        snapshots: Array<{ qibMultiple: number; retrievedAt: string }>;
      }>;
    };

    expect(body.ipos).toHaveLength(1);
    expect(body.ipos[0]?.snapshots).toEqual([
      expect.objectContaining({
        qibMultiple: 42.1,
        retrievedAt: snap1Iso,
      }),
      expect.objectContaining({
        qibMultiple: 114.8,
        retrievedAt: snap2Iso,
      }),
    ]);
  });

  it('rejects stale closing-day data and subscription_pending payloads without alerting', async () => {
    const { db } = createTestD1Database();
    const env = makeEnv(db);
    const notifier = new SpyNotifier();
    const onePm = new Date('2026-12-18T07:30:00Z');

    const ipo: IpoCatalogItem = {
      ipoId: 'stale-or-pending-ipo',
      symbol: 'STALEPEND',
      companyName: 'Stale Or Pending Ltd',
      issueCategory: 'mainboard',
      offerType: 'ipo',
      stage: 'open',
      openingDate: '2026-12-16',
      closingDate: '2026-12-18',
    };

    const catalogProvider: IpoCatalogProvider = {
      name: 'mock',
      async fetchActiveIpos() {
        return [ipo];
      },
    };

    const staleProvider: SubscriptionDataProvider = {
      name: 'mock',
      async fetchSubscription(item, now = new Date()): Promise<SubscriptionMetrics> {
        return {
          ipoId: item.ipoId,
          symbol: item.symbol,
          companyName: item.companyName,
          issueCategory: 'mainboard',
          qibMultiple: 180,
          niiMultiple: 90,
          retailMultiple: 30,
          overallMultiple: 110,
          basis: 'exact',
          subscriptionPending: false,
          dataSource: 'ipos.markets (nse)',
          retrievedAt: new Date(now.getTime() - 45 * 60_000).toISOString(),
        };
      },
    };

    const staleSummary = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider: staleProvider,
      notifier,
      now: onePm,
    });
    expect(staleSummary.alertsSent).toBe(0);
    expect(staleSummary.activeSnapshotsRecorded).toBe(0);
    expect(staleSummary.executionStatus).toBe('FAILED');
    expect(notifier.payloads).toHaveLength(0);

    const pendingProvider: SubscriptionDataProvider = {
      name: 'mock',
      async fetchSubscription(item, now = new Date()): Promise<SubscriptionMetrics> {
        return {
          ipoId: item.ipoId,
          symbol: item.symbol,
          companyName: item.companyName,
          issueCategory: 'mainboard',
          qibMultiple: 120,
          niiMultiple: 20,
          retailMultiple: 10,
          overallMultiple: 50,
          basis: 'exact',
          subscriptionPending: true,
          dataSource: 'ipos.markets (nse)',
          retrievedAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
        };
      },
    };

    const pendingSummary = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider: pendingProvider,
      notifier,
      now: new Date('2026-12-18T09:30:00Z'),
    });
    expect(pendingSummary.alertsSent).toBe(0);
    expect(pendingSummary.activeSnapshotsRecorded).toBe(0);
    expect(pendingSummary.executionStatus).toBe('FAILED');
    expect(notifier.payloads).toHaveLength(0);
  });

  it('rejects string/negative/NaN QIB multiples during provider payload parsing', () => {
    const parsedStringQib = parseIposMarketsSubscription(
      {
        slug: 'bad-qib-str',
        name: 'Bad QIB Str Ltd',
        board: 'mainboard',
        as_of: '2026-12-18T07:25:00Z',
        basis: 'exact',
        total_times: 140,
        categories: { QIB: { times: '140.5' } },
      },
      'bad-qib-str',
    );
    expect(parsedStringQib.qibMultiple).toBeNull();

    const parsedNegativeQib = parseIposMarketsSubscription(
      {
        slug: 'neg-qib',
        name: 'Neg QIB Ltd',
        board: 'mainboard',
        as_of: '2026-12-18T07:25:00Z',
        basis: 'exact',
        total_times: 140,
        categories: { QIB: { times: -5 } },
      },
      'neg-qib',
    );
    expect(parsedNegativeQib.qibMultiple).toBeNull();
  });

  it('excludes InvIT and REIT trusts from Mainboard equity IPO processing', () => {
    const todayIst = '2026-12-18';
    const items: IpoCatalogItem[] = [
      {
        ipoId: 'ndr-invit-trust',
        symbol: 'NDRINVIT',
        companyName: 'NDR InvIT Trust',
        issueCategory: 'mainboard',
        offerType: 'ipo',
        stage: 'open',
        openingDate: '2026-12-18',
        closingDate: '2026-12-18',
      },
      {
        ipoId: 'nexus-select-reit',
        symbol: 'NXST',
        companyName: 'Nexus Select REIT',
        issueCategory: 'mainboard',
        offerType: 'ipo',
        stage: 'open',
        openingDate: '2026-12-16',
        closingDate: '2026-12-20',
      },
      {
        ipoId: 'acme-equity-ipo',
        symbol: 'ACME',
        companyName: 'Acme Equity Ltd',
        issueCategory: 'mainboard',
        offerType: 'ipo',
        stage: 'open',
        openingDate: '2026-12-16',
        closingDate: '2026-12-18',
      },
    ];

    expect(filterMainboardIposClosingToday(items, todayIst).map((i) => i.ipoId)).toEqual([
      'acme-equity-ipo',
    ]);
    expect(filterActiveMainboardIpos(items, todayIst).map((i) => i.ipoId)).toEqual([
      'acme-equity-ipo',
    ]);
  });

  it('validates provider IPO identity, bse_exchange_only, and QIB bid/times consistency', () => {
    const expectedIpo: IpoCatalogItem = {
      ipoId: 'expected-ipo',
      symbol: 'EXPIPO',
      companyName: 'Expected IPO Ltd',
      issueCategory: 'mainboard',
      offerType: 'ipo',
      stage: 'open',
      openingDate: '2026-12-16',
      closingDate: '2026-12-18',
    };

    expect(() =>
      parseIposMarketsSubscription(
        {
          slug: 'completely-different-ipo',
          symbol: 'OTHER',
          name: 'Other IPO Ltd',
          board: 'mainboard',
          as_of: '2026-12-18T07:25:00Z',
          categories: { QIB: { times: 150 } },
        },
        expectedIpo,
      ),
    ).toThrow('Mismatched IPO identity');

    const bseOnly = parseIposMarketsSubscription(
      {
        slug: 'expected-ipo',
        symbol: 'EXPIPO',
        name: 'Expected IPO Ltd',
        board: 'mainboard',
        as_of: '2026-12-18T07:25:00Z',
        bse_exchange_only: true,
        categories: { QIB: { bid: 1000, times: 125 } },
      },
      expectedIpo,
    );
    expect(bseOnly.bseExchangeOnly).toBe(true);
    const bseDecision = evaluateQibAlertEligibility(expectedIpo, bseOnly, {
      todayIst: '2026-12-18',
      now: new Date('2026-12-18T07:30:00Z'),
      qibThreshold: 100,
      maxDataAgeMinutes: 30,
    });
    expect(bseDecision.shouldAlert).toBe(false);

    const inconsistentZeroBid = parseIposMarketsSubscription(
      {
        slug: 'expected-ipo',
        symbol: 'EXPIPO',
        name: 'Expected IPO Ltd',
        board: 'mainboard',
        as_of: '2026-12-18T07:25:00Z',
        total_bid: 50000,
        categories: { QIB: { bid: 0, times: 120 } },
      },
      expectedIpo,
    );
    expect(inconsistentZeroBid.qibMultiple).toBeNull();
    expect(inconsistentZeroBid.consistencyError).toContain('QIB bid is 0');

    const inconsistentExceedsTotal = parseIposMarketsSubscription(
      {
        slug: 'expected-ipo',
        symbol: 'EXPIPO',
        name: 'Expected IPO Ltd',
        board: 'mainboard',
        as_of: '2026-12-18T07:25:00Z',
        total_bid: 1000,
        categories: { QIB: { bid: 50000, times: 120 } },
      },
      expectedIpo,
    );
    expect(inconsistentExceedsTotal.qibMultiple).toBeNull();
    expect(inconsistentExceedsTotal.consistencyError).toContain('exceeds total_bid');
  });

  it('deduplicates identical (ipo_id, retrieved_at) snapshots safely in D1', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeEnv(db);
    const notifier = new SpyNotifier();
    const fixedAsOf = '2026-12-18T07:25:00.000Z';

    const ipo: IpoCatalogItem = {
      ipoId: 'dedup-snap-ipo',
      symbol: 'DEDUP',
      companyName: 'Dedup Snap Ltd',
      issueCategory: 'mainboard',
      offerType: 'ipo',
      stage: 'open',
      openingDate: '2026-12-16',
      closingDate: '2026-12-18',
    };

    const catalogProvider: IpoCatalogProvider = {
      name: 'mock',
      async fetchActiveIpos() {
        return [ipo];
      },
    };
    const subscriptionProvider: SubscriptionDataProvider = {
      name: 'mock',
      async fetchSubscription(): Promise<SubscriptionMetrics> {
        return {
          ipoId: ipo.ipoId,
          symbol: ipo.symbol,
          companyName: ipo.companyName,
          issueCategory: 'mainboard',
          qibMultiple: 55.2,
          niiMultiple: 14.1,
          retailMultiple: 4.3,
          overallMultiple: 22.0,
          basis: 'exact',
          subscriptionPending: false,
          dataSource: 'ipos.markets (nse)',
          retrievedAt: fixedAsOf,
        };
      },
    };

    const first = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: new Date('2026-12-18T07:30:00Z'),
    });
    const second = await runIpoAlertCycle(env, {
      catalogProvider,
      subscriptionProvider,
      notifier,
      now: new Date('2026-12-18T07:35:00Z'),
    });

    expect(first.activeSnapshotsRecorded).toBe(1);
    expect(second.activeSnapshotsRecorded).toBe(0);

    const countRow = raw
      .prepare('SELECT COUNT(*) AS c FROM subscription_snapshots WHERE ipo_id = ?')
      .get('dedup-snap-ipo') as { c: number };
    expect(countRow.c).toBe(1);
  });

  it('uses transactional Utility-friendly notification wording', () => {
    const text = formatAlertMessageText({
      ipoId: 'utility-ipo',
      companyName: 'Utility Check Ltd',
      closingDate: '2026-12-18',
      qibMultiple: 105,
      niiMultiple: 40,
      retailMultiple: 12,
      overallMultiple: 55,
      threshold: 100,
      dataSource: 'ipos.markets (nse)',
      retrievedAt: '2026-12-18T07:25:00Z',
    });
    expect(text).toContain('Automated threshold notification from IPO Monitor India.');
    expect(text).not.toContain('investment decision');
  });
});
