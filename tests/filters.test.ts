import { describe, expect, it } from 'vitest';
import {
  classifyExecutionType,
  evaluateQibAlertEligibility,
  filterMainboardIposClosingToday,
  formatIstTimestamp,
  getDateInTimeZone,
  isSubscriptionDataFresh,
} from '../src/filters.js';
import {
  IpoCatalogItem,
  SubscriptionMetrics,
  parseIposMarketsCatalogEntry,
  parseIposMarketsSubscription,
} from '../src/validation.js';

function makeMainboardIpo(overrides?: Partial<IpoCatalogItem>): IpoCatalogItem {
  return {
    ipoId: 'acme-mainboard-limited',
    symbol: 'ACMEMAIN',
    companyName: 'Acme Mainboard Limited',
    issueCategory: 'mainboard',
    offerType: 'ipo',
    stage: 'open',
    openingDate: '2026-12-16',
    closingDate: '2026-12-18',
    ...overrides,
  };
}

function makeMetrics(overrides?: Partial<SubscriptionMetrics>): SubscriptionMetrics {
  return {
    ipoId: 'acme-mainboard-limited',
    symbol: 'ACMEMAIN',
    companyName: 'Acme Mainboard Limited',
    issueCategory: 'mainboard',
    qibMultiple: 105.4,
    niiMultiple: 42.1,
    retailMultiple: 18.3,
    overallMultiple: 55.2,
    basis: 'exact',
    subscriptionPending: false,
    dataSource: 'ipos.markets (nse)',
    retrievedAt: '2026-12-18T07:20:00Z',
    ...overrides,
  };
}

describe('IST timezone and schedule classification', () => {
  it('computes Asia/Kolkata date accurately across UTC midnight boundaries', () => {
    // 2026-12-18T18:29:59Z is 2026-12-18 23:59:59 IST
    expect(getDateInTimeZone(new Date('2026-12-18T18:29:59Z'))).toBe('2026-12-18');
    // 2026-12-18T18:30:00Z is 2026-12-19 00:00:00 IST
    expect(getDateInTimeZone(new Date('2026-12-18T18:30:00Z'))).toBe('2026-12-19');
    // 07:30 UTC is 1:00 PM IST
    expect(getDateInTimeZone(new Date('2026-12-18T07:30:00Z'))).toBe('2026-12-18');
  });

  it('classifies 07:30 UTC as 1PM_IST and 09:30 UTC as 3PM_IST', () => {
    expect(classifyExecutionType(new Date('2026-12-18T07:30:00Z'))).toBe('1PM_IST');
    expect(classifyExecutionType(new Date('2026-12-18T09:30:00Z'))).toBe('3PM_IST');
    expect(classifyExecutionType(new Date('2026-12-18T09:30:00Z'), { isManual: true })).toBe(
      'MANUAL',
    );
  });

  it('formats timestamps cleanly in IST', () => {
    const formatted = formatIstTimestamp('2026-12-18T07:30:00Z');
    expect(formatted).toContain('IST');
    expect(formatted).toContain('2026');
  });
});

describe('IPO filtering and QIB threshold rules', () => {
  const now = new Date('2026-12-18T07:30:00Z'); // 1:00 PM IST on 2026-12-18
  const todayIst = '2026-12-18';

  it('includes Mainboard IPO closing today and excludes SME and non-closing IPOs', () => {
    const catalog: IpoCatalogItem[] = [
      makeMainboardIpo({ ipoId: 'main-today', closingDate: '2026-12-18' }),
      makeMainboardIpo({
        ipoId: 'sme-today',
        issueCategory: 'sme',
        closingDate: '2026-12-18',
      }),
      makeMainboardIpo({ ipoId: 'main-tomorrow', closingDate: '2026-12-19' }),
      makeMainboardIpo({
        ipoId: 'debt-today',
        issueCategory: 'debt',
        closingDate: '2026-12-18',
      }),
    ];

    const filtered = filterMainboardIposClosingToday(catalog, todayIst);
    expect(filtered.map((x) => x.ipoId)).toEqual(['main-today']);
  });

  it('does not trigger at QIB 99.99x', () => {
    const result = evaluateQibAlertEligibility(
      makeMainboardIpo(),
      makeMetrics({ qibMultiple: 99.99 }),
      { todayIst, now, qibThreshold: 100, maxDataAgeMinutes: 30 },
    );
    expect(result.shouldAlert).toBe(false);
  });

  it('triggers at QIB 100x and 150x', () => {
    const at100 = evaluateQibAlertEligibility(
      makeMainboardIpo(),
      makeMetrics({ qibMultiple: 100 }),
      { todayIst, now, qibThreshold: 100, maxDataAgeMinutes: 30 },
    );
    expect(at100).toEqual({ shouldAlert: true, qibMultiple: 100 });

    const at150 = evaluateQibAlertEligibility(
      makeMainboardIpo(),
      makeMetrics({ qibMultiple: 150 }),
      { todayIst, now, qibThreshold: 100, maxDataAgeMinutes: 30 },
    );
    expect(at150).toEqual({ shouldAlert: true, qibMultiple: 150 });
  });

  it('does not trigger when QIB is missing even if overall subscription >= 100x', () => {
    const result = evaluateQibAlertEligibility(
      makeMainboardIpo(),
      makeMetrics({ qibMultiple: null, overallMultiple: 145.5 }),
      { todayIst, now, qibThreshold: 100, maxDataAgeMinutes: 30 },
    );
    expect(result.shouldAlert).toBe(false);
  });

  it('rejects data older than 30 minutes', () => {
    // 31 minutes before 07:30:00Z is 06:59:00Z
    expect(isSubscriptionDataFresh('2026-12-18T06:59:00Z', now, 30)).toBe(false);
    // Exactly 30 minutes before is still allowed
    expect(isSubscriptionDataFresh('2026-12-18T07:00:00Z', now, 30)).toBe(true);

    const staleDecision = evaluateQibAlertEligibility(
      makeMainboardIpo(),
      makeMetrics({ qibMultiple: 150, retrievedAt: '2026-12-18T06:55:00Z' }),
      { todayIst, now, qibThreshold: 100, maxDataAgeMinutes: 30 },
    );
    expect(staleDecision.shouldAlert).toBe(false);
  });

  it('never substitutes overall total_times for missing QIB during payload parsing', () => {
    const parsed = parseIposMarketsSubscription(
      {
        slug: 'test-ipo',
        name: 'Test IPO Ltd',
        board: 'mainboard',
        as_of: '2026-12-18T07:25:00Z',
        basis: 'exact',
        total_times: 120.5,
        categories: {
          NII: { times: 200.1 },
          RII: { times: 50.2 },
        },
        source: 'nse',
      },
      'test-ipo',
    );
    expect(parsed.qibMultiple).toBeNull();
    expect(parsed.overallMultiple).toBe(120.5);
  });

  it('ignores malformed catalog entries safely', () => {
    expect(parseIposMarketsCatalogEntry(null)).toBeNull();
    expect(parseIposMarketsCatalogEntry({ slug: 'x', name: 'X', close: 'not-a-date' })).toBeNull();
    const valid = parseIposMarketsCatalogEntry({
      slug: 'valid-ipo',
      name: 'Valid IPO Ltd',
      board: 'mainboard',
      offer_type: 'ipo',
      open: '2026-12-16',
      close: '2026-12-18',
      symbol: 'VALID',
    });
    expect(valid?.ipoId).toBe('valid-ipo');
    expect(valid?.issueCategory).toBe('mainboard');
  });
});
