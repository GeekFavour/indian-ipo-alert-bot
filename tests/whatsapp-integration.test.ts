import { describe, expect, it, vi } from 'vitest';
import { IpoCatalogProvider } from '../src/ipo-provider.js';
import {
  WhatsAppNotifier,
  buildWhatsAppTemplatePayload,
  normalizeAndValidateRecipientNumber,
  sanitizeTemplateParameter,
} from '../src/notification.js';
import { runIpoAlertCycle } from '../src/scheduler.js';
import { SubscriptionDataProvider } from '../src/subscription-provider.js';
import {
  Env,
  IpoCatalogItem,
  SubscriptionMetrics,
  parseRuntimeConfig,
} from '../src/validation.js';
import { createTestD1Database } from './mock-d1.js';

const MOCK_IPO: IpoCatalogItem = {
  ipoId: 'mock-mainboard-ipo',
  symbol: 'MOCKMAIN',
  companyName: 'Mock Mainboard Industries Ltd',
  issueCategory: 'mainboard',
  offerType: 'ipo',
  stage: 'open',
  openingDate: '2026-12-16',
  closingDate: '2026-12-18',
  priceBand: '100 - 105',
};

function makeProviders(qibMultiple: number): {
  catalogProvider: IpoCatalogProvider;
  subscriptionProvider: SubscriptionDataProvider;
} {
  return {
    catalogProvider: {
      name: 'mock',
      async fetchActiveIpos() {
        return [MOCK_IPO];
      },
    },
    subscriptionProvider: {
      name: 'mock',
      async fetchSubscription(ipo, now = new Date()): Promise<SubscriptionMetrics> {
        return {
          ipoId: ipo.ipoId,
          symbol: ipo.symbol,
          companyName: ipo.companyName,
          issueCategory: 'mainboard',
          qibMultiple,
          niiMultiple: 24.5,
          retailMultiple: 11.2,
          overallMultiple: 48.9,
          basis: 'exact',
          subscriptionPending: false,
          dataSource: 'ipos.markets (nse)',
          retrievedAt: new Date(now.getTime() - 4 * 60_000).toISOString(),
        };
      },
    },
  };
}

function makeLiveMockEnv(db: D1Database, overrides?: Partial<Env>): Env {
  return {
    DB: db,
    QIB_THRESHOLD: '100',
    MAX_DATA_AGE_MINUTES: '30',
    TIMEZONE: 'Asia/Kolkata',
    WHATSAPP_DRY_RUN: 'false',
    WHATSAPP_API_VERSION: 'v25.0',
    WHATSAPP_ACCESS_TOKEN: 'EAAG-mock-never-log-this-token-xyz',
    WHATSAPP_PHONE_NUMBER_ID: '109876543210987',
    WHATSAPP_RECIPIENT_NUMBER: '+919900000001',
    WHATSAPP_TEMPLATE_NAME: 'indian_ipo_qib_alert',
    ...overrides,
  };
}

describe('WhatsApp Cloud API integration & safety suite', () => {
  it('1. handles dry-run notification path without external calls', async () => {
    const { db } = createTestD1Database();
    const env = makeLiveMockEnv(db, { WHATSAPP_DRY_RUN: 'true' });
    const mockFetch = vi.fn<typeof fetch>();
    const notifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(125),
      notifier,
      now: new Date('2026-12-18T07:30:00Z'),
    });

    expect(mockFetch).not.toHaveBeenCalled();
    expect(summary.alertsSent).toBe(1);
    expect(summary.executionStatus).toBe('SUCCESS');
  });

  it('2-4. enforces QIB threshold at 99.99x (no alert), 100x (alert), and 150x (alert)', async () => {
    for (const [qib, expectedAlerts] of [
      [99.99, 0],
      [100, 1],
      [150, 1],
    ] as const) {
      const { db } = createTestD1Database();
      const env = makeLiveMockEnv(db);
      const mockFetch = vi.fn<typeof fetch>(async () => {
        return new Response(
          JSON.stringify({
            messaging_product: 'whatsapp',
            messages: [{ id: 'wamid.mock.1', message_status: 'accepted' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const notifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
        fetchImpl: mockFetch,
      });

      const summary = await runIpoAlertCycle(env, {
        ...makeProviders(qib),
        notifier,
        now: new Date('2026-12-18T07:30:00Z'),
      });

      expect(summary.alertsSent).toBe(expectedAlerts);
      expect(mockFetch).toHaveBeenCalledTimes(expectedAlerts);
    }
  });

  it('5. fails explicitly when dry-run is false and WhatsApp credentials are missing', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeLiveMockEnv(db, {
      WHATSAPP_ACCESS_TOKEN: '',
      WHATSAPP_TEMPLATE_NAME: '',
    });
    const notifier = new WhatsAppNotifier(env, parseRuntimeConfig(env));

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      notifier,
      now: new Date('2026-12-18T07:30:00Z'),
    });

    expect(summary.alertsSent).toBe(0);
    expect(summary.executionStatus).toBe('FAILED');
    expect(summary.errorDetails).toContain('WhatsApp configuration incomplete');

    const row = raw
      .prepare('SELECT notification_status FROM notifications WHERE ipo_id = ?')
      .get(MOCK_IPO.ipoId) as { notification_status: string };
    expect(row.notification_status).toBe('FAILED');
  });

  it('6. validates recipient number format and normalizes leading + cleanly', async () => {
    expect(normalizeAndValidateRecipientNumber('+919900000001')).toBe('919900000001');
    expect(normalizeAndValidateRecipientNumber('919900000001')).toBe('919900000001');
    expect(() => normalizeAndValidateRecipientNumber('invalid-phone')).toThrow(
      'Invalid WHATSAPP_RECIPIENT_NUMBER format',
    );
    expect(() => normalizeAndValidateRecipientNumber('+0123456789')).toThrow(
      'Invalid WHATSAPP_RECIPIENT_NUMBER format',
    );

    const { db } = createTestD1Database();
    const env = makeLiveMockEnv(db, { WHATSAPP_RECIPIENT_NUMBER: 'not-a-number' });
    const mockFetch = vi.fn<typeof fetch>();
    const notifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      notifier,
      now: new Date('2026-12-18T07:30:00Z'),
    });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(summary.executionStatus).toBe('FAILED');
  });

  it('7. handles Meta API rejection (HTTP 400 and message_status=rejected) without false SUCCESS', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeLiveMockEnv(db);

    const rejectHttpFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          error: {
            message: '(#132012) Template parameter format mismatch',
            code: 132012,
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const notifier1 = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: rejectHttpFetch,
    });
    const run1 = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      notifier: notifier1,
      now: new Date('2026-12-18T07:30:00Z'),
    });

    expect(run1.alertsSent).toBe(0);
    expect(run1.executionStatus).toBe('FAILED');
    const slotAfterRun1 = raw
      .prepare('SELECT notification_status FROM notifications WHERE ipo_id = ?')
      .get(MOCK_IPO.ipoId) as { notification_status: string };
    expect(slotAfterRun1.notification_status).toBe('FAILED');

    // Also reject 200 OK payload if message_status is rejected
    const rejectedStatusFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          messaging_product: 'whatsapp',
          messages: [{ id: 'wamid.rej', message_status: 'rejected' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const notifier2 = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: rejectedStatusFetch,
    });
    const run2 = await runIpoAlertCycle(env, {
      ...makeProviders(125),
      notifier: notifier2,
      now: new Date('2026-12-18T09:30:00Z'),
    });
    expect(run2.alertsSent).toBe(0);
    expect(run2.executionStatus).toBe('FAILED');
  });

  it('8. handles Meta API timeout or network failure and permits safe subsequent retry', async () => {
    const { db } = createTestD1Database();
    const env = makeLiveMockEnv(db);

    const timeoutFetch = vi.fn<typeof fetch>(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });

    const failingNotifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: timeoutFetch,
      timeoutMs: 50,
    });

    const failedRun = await runIpoAlertCycle(env, {
      ...makeProviders(110),
      notifier: failingNotifier,
      now: new Date('2026-12-18T07:30:00Z'),
    });
    expect(failedRun.alertsSent).toBe(0);
    expect(failedRun.executionStatus).toBe('FAILED');

    const okFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          messaging_product: 'whatsapp',
          messages: [{ id: 'wamid.recovered', message_status: 'accepted' }],
        }),
        { status: 200 },
      );
    });
    const okNotifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: okFetch,
    });

    const retryRun = await runIpoAlertCycle(env, {
      ...makeProviders(115),
      notifier: okNotifier,
      now: new Date('2026-12-18T09:30:00Z'),
    });
    expect(retryRun.alertsSent).toBe(1);
    expect(retryRun.executionStatus).toBe('SUCCESS');
    expect(okFetch).toHaveBeenCalledTimes(1);
  });

  it('9. prevents duplicate Meta API deliveries across 1 PM and 3 PM runs', async () => {
    const { db } = createTestD1Database();
    const env = makeLiveMockEnv(db);
    const mockFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          messaging_product: 'whatsapp',
          messages: [{ id: 'wamid.once', message_status: 'accepted' }],
        }),
        { status: 200 },
      );
    });
    const notifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });

    const first = await runIpoAlertCycle(env, {
      ...makeProviders(105),
      notifier,
      now: new Date('2026-12-18T07:30:00Z'),
    });
    const second = await runIpoAlertCycle(env, {
      ...makeProviders(140),
      notifier,
      now: new Date('2026-12-18T09:30:00Z'),
    });

    expect(first.alertsSent).toBe(1);
    expect(second.alertsSent).toBe(0);
    expect(second.duplicatesSuppressed).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('10. redacts sensitive values and never emits tokens or recipient numbers in logs', async () => {
    const { db } = createTestD1Database();
    const env = makeLiveMockEnv(db);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      // Simulate Meta echoing sensitive strings back in an error message
      const leakyErrorFetch = vi.fn<typeof fetch>(async () => {
        return new Response(
          JSON.stringify({
            error: {
              message:
                'Rejected token EAAG-mock-never-log-this-token-xyz for 919900000001 on 109876543210987',
            },
          }),
          { status: 401 },
        );
      });

      const notifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
        fetchImpl: leakyErrorFetch,
      });

      await runIpoAlertCycle(env, {
        ...makeProviders(130),
        notifier,
        now: new Date('2026-12-18T07:30:00Z'),
      });

      const allLoggedText = [
        ...logSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ].join(' ');

      expect(allLoggedText).not.toContain('EAAG-mock-never-log-this-token-xyz');
      expect(allLoggedText).not.toContain('919900000001');
      expect(allLoggedText).not.toContain('109876543210987');
      expect(allLoggedText).toContain('[REDACTED]');
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('sanitizes template parameters and builds 9-parameter indian_ipo_qib_alert payload', () => {
    expect(sanitizeTemplateParameter('Acme\n\tCorp   Ltd')).toBe('Acme Corp Ltd');
    expect(sanitizeTemplateParameter('   ')).toBe('N/A');

    const body = buildWhatsAppTemplatePayload(
      {
        ipoId: 'acme-ltd',
        companyName: 'Acme\nLtd',
        closingDate: '2026-12-18',
        qibMultiple: 100,
        niiMultiple: null,
        retailMultiple: 12.5,
        overallMultiple: 55.4,
        threshold: 100,
        dataSource: 'ipos.markets (nse)',
        retrievedAt: '2026-12-18T07:25:00Z',
      },
      {
        recipientNumber: '919900000001',
        templateName: 'indian_ipo_qib_alert',
        templateLang: 'en',
        timeZone: 'Asia/Kolkata',
      },
    ) as {
      to: string;
      template: {
        name: string;
        components: Array<{ parameters: Array<{ type: string; text: string }> }>;
      };
    };

    expect(body.to).toBe('919900000001');
    expect(body.template.name).toBe('indian_ipo_qib_alert');
    const params = body.template.components[0]?.parameters ?? [];
    expect(params).toHaveLength(9);
    expect(params[0]?.text).toBe('Acme Ltd');
    expect(params[2]?.text).toBe('100x');
    expect(params[3]?.text).toBe('N/A');
  });
});
