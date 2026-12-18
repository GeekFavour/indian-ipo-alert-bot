import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AlertDatabase } from '../src/database.js';
import worker from '../src/index.js';
import { Env } from '../src/validation.js';
import { createTestD1Database } from './mock-d1.js';

function makeEnv(db: D1Database, overrides?: Partial<Env>): Env {
  return {
    DB: db,
    QIB_THRESHOLD: '100',
    MAX_DATA_AGE_MINUTES: '30',
    TIMEZONE: 'Asia/Kolkata',
    WHATSAPP_DRY_RUN: 'true',
    ADMIN_TRIGGER_TOKEN: 'super-secret-admin-token',
    WHATSAPP_ACCESS_TOKEN: 'secret-wa-token',
    WHATSAPP_PHONE_NUMBER_ID: '100200300',
    WHATSAPP_RECIPIENT_NUMBER: '919876543210',
    WHATSAPP_TEMPLATE_NAME: 'ipo_qib_alert',
    ...overrides,
  };
}

describe('Dashboard and Historical API endpoints', () => {
  it('returns Today, Active Mainboard IPOs, and sanitized execution logs from D1 without external fetch', async () => {
    const { db } = createTestD1Database();
    const repo = new AlertDatabase(db);
    const now = new Date();
    const todayIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const tomorrowIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(now.getTime() + 24 * 60 * 60 * 1000));

    // Seed Mainboard today, Mainboard tomorrow, and SME today (must be excluded)
    await repo.upsertIpo(
      {
        ipoId: 'mainboard-today',
        symbol: 'MAINTODAY',
        companyName: 'Mainboard Today Ltd',
        issueCategory: 'mainboard',
        offerType: 'ipo',
        stage: 'open',
        openingDate: todayIst,
        closingDate: todayIst,
        priceBand: '100 - 110',
      },
      now.toISOString(),
      'open',
    );
    await repo.upsertIpo(
      {
        ipoId: 'mainboard-tomorrow',
        symbol: 'MAINTOM',
        companyName: 'Mainboard Tomorrow Ltd',
        issueCategory: 'mainboard',
        offerType: 'ipo',
        stage: 'open',
        openingDate: todayIst,
        closingDate: tomorrowIst,
        priceBand: '200 - 210',
      },
      now.toISOString(),
      'open',
    );
    await repo.upsertIpo(
      {
        ipoId: 'sme-today',
        symbol: 'SMETODAY',
        companyName: 'SME Today Ltd',
        issueCategory: 'sme',
        offerType: 'ipo',
        stage: 'open',
        openingDate: todayIst,
        closingDate: todayIst,
        priceBand: '50 - 55',
      },
      now.toISOString(),
      'open',
    );

    const recentIso = new Date(now.getTime() - 5 * 60_000).toISOString();
    await repo.insertSubscriptionSnapshot(
      {
        ipoId: 'mainboard-today',
        symbol: 'MAINTODAY',
        companyName: 'Mainboard Today Ltd',
        issueCategory: 'mainboard',
        qibMultiple: 118.4,
        niiMultiple: 44.2,
        retailMultiple: 12.6,
        overallMultiple: 56.1,
        basis: 'exact',
        subscriptionPending: false,
        dataSource: 'ipos.markets (nse)',
        retrievedAt: recentIso,
      },
      now.toISOString(),
    );
    await repo.insertSubscriptionSnapshot(
      {
        ipoId: 'mainboard-tomorrow',
        symbol: 'MAINTOM',
        companyName: 'Mainboard Tomorrow Ltd',
        issueCategory: 'mainboard',
        qibMultiple: 4.5,
        niiMultiple: 2.1,
        retailMultiple: 1.9,
        overallMultiple: 2.8,
        basis: 'exact',
        subscriptionPending: false,
        dataSource: 'ipos.markets (nse)',
        retrievedAt: recentIso,
      },
      now.toISOString(),
    );
    await repo.insertExecutionLog({
      executionId: 'exec-1',
      executionTimestamp: now.toISOString(),
      executionType: '1PM_IST',
      iposEvaluated: 1,
      alertsSent: 1,
      executionStatus: 'PARTIAL_FAILURE',
      errorDetails: 'https://graph.facebook.com Bearer secret-wa-token HTTP 500',
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const env = makeEnv(db);
      const res = await worker.fetch(new Request('https://example.com/api/dashboard'), env);
      expect(res.status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();

      const body = (await res.json()) as {
        whatsappStatus: string;
        summary: {
          activeMainboardCount: number;
          closingTodayCount: number;
          qibThresholdCrossedCount: number;
        };
        todaysClosingIpos: Array<{ ipoId: string; priceBand: string | null }>;
        activeIpos: Array<{ ipoId: string }>;
        executionHistory: Array<{ errorSummary: string | null }>;
      };

      expect(body.whatsappStatus).toBe('Dry Run');
      expect(body.summary.activeMainboardCount).toBe(2);
      expect(body.summary.closingTodayCount).toBe(1);
      expect(body.summary.qibThresholdCrossedCount).toBe(1);
      expect(body.todaysClosingIpos.map((x) => x.ipoId)).toEqual(['mainboard-today']);
      expect(body.todaysClosingIpos[0]?.priceBand).toBe('100 - 110');
      expect(body.activeIpos.map((x) => x.ipoId)).toEqual([
        'mainboard-today',
        'mainboard-tomorrow',
      ]);

      // Ensure raw secrets / internal URLs are sanitized out of public logs
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('secret-wa-token');
      expect(serialized).not.toContain('super-secret-admin-token');
      expect(serialized).not.toContain('919876543210');
      expect(serialized).not.toContain('sme-today');
      expect(body.executionHistory[0]?.errorSummary).toBe('Notification delivery error');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns only actual D1 snapshots for Last 7 Days and never fabricates empty data', async () => {
    const { db } = createTestD1Database();
    const repo = new AlertDatabase(db);
    const now = new Date();
    const todayIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);

    const env = makeEnv(db);

    // Empty database -> 0 fake IPOs or snapshots
    const emptyRes = await worker.fetch(
      new Request('https://example.com/api/history?days=7'),
      env,
    );
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as { ipos: unknown[] };
    expect(emptyBody.ipos).toEqual([]);

    // Insert IPO with 2 actual snapshots
    await repo.upsertIpo(
      {
        ipoId: 'hist-mainboard',
        symbol: 'HIST',
        companyName: 'Hist Mainboard Ltd',
        issueCategory: 'mainboard',
        offerType: 'ipo',
        stage: 'open',
        openingDate: todayIst,
        closingDate: todayIst,
      },
      now.toISOString(),
      'open',
    );
    await repo.insertSubscriptionSnapshot(
      {
        ipoId: 'hist-mainboard',
        symbol: 'HIST',
        companyName: 'Hist Mainboard Ltd',
        issueCategory: 'mainboard',
        qibMultiple: 12.5,
        niiMultiple: 8.1,
        retailMultiple: 3.2,
        overallMultiple: 7.4,
        basis: 'exact',
        subscriptionPending: false,
        dataSource: 'ipos.markets (nse)',
        retrievedAt: new Date(now.getTime() - 2 * 60 * 60_000).toISOString(),
      },
      now.toISOString(),
    );
    await repo.insertSubscriptionSnapshot(
      {
        ipoId: 'hist-mainboard',
        symbol: 'HIST',
        companyName: 'Hist Mainboard Ltd',
        issueCategory: 'mainboard',
        qibMultiple: 104.2,
        niiMultiple: 55.0,
        retailMultiple: 18.4,
        overallMultiple: 61.8,
        basis: 'exact',
        subscriptionPending: false,
        dataSource: 'ipos.markets (nse)',
        retrievedAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
      },
      now.toISOString(),
    );

    const histRes = await worker.fetch(
      new Request('https://example.com/api/history?days=7&ipoId=hist-mainboard'),
      env,
    );
    expect(histRes.status).toBe(200);
    const histBody = (await histRes.json()) as {
      ipos: Array<{ ipoId: string; snapshots: Array<{ qibMultiple: number }> }>;
    };
    expect(histBody.ipos).toHaveLength(1);
    expect(histBody.ipos[0]?.snapshots.map((s) => s.qibMultiple)).toEqual([12.5, 104.2]);

    // Validate query parameters strictly
    const badDays = await worker.fetch(
      new Request('https://example.com/api/history?days=999'),
      env,
    );
    expect(badDays.status).toBe(400);

    const badSlug = await worker.fetch(
      new Request('https://example.com/api/history?ipoId=bad;DROP%20TABLE'),
      env,
    );
    expect(badSlug.status).toBe(400);
  });

  it('verifies public frontend assets have no credentials, no polling, no admin calls, and responsive CSS', () => {
    const html = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8');
    const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8');
    const css = readFileSync(join(process.cwd(), 'public', 'styles.css'), 'utf8');

    expect(html).toContain('IPO Monitor India');
    expect(js).not.toContain('/admin/');
    expect(js).not.toContain('WHATSAPP_');
    expect(js).not.toContain('ADMIN_TRIGGER_TOKEN');
    expect(js).not.toContain('setInterval');
    expect(css).toContain('@media (max-width: 640px)');
  });
});
