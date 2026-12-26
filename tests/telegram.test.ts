import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { IpoCatalogProvider } from '../src/ipo-provider.js';
import { WhatsAppNotifier } from '../src/notification.js';
import { runIpoAlertCycle } from '../src/scheduler.js';
import { SubscriptionDataProvider } from '../src/subscription-provider.js';
import {
  TelegramNotifier,
  escapeTelegramHtml,
  formatTelegramAlertHtml,
  getTelegramPublicStatus,
  validateTelegramChatId,
} from '../src/telegram.js';
import {
  Env,
  IpoCatalogItem,
  SubscriptionMetrics,
  parseRuntimeConfig,
} from '../src/validation.js';
import { createTestD1Database } from './mock-d1.js';

const MOCK_IPO: IpoCatalogItem = {
  ipoId: 'tg-mainboard-ipo',
  symbol: 'TGMAIN',
  companyName: 'Alpha & Beta <IPO> Ltd',
  issueCategory: 'mainboard',
  offerType: 'ipo',
  stage: 'open',
  openingDate: '2026-12-24',
  closingDate: '2026-12-26',
  priceBand: '210 - 220',
};

function makeProviders(qibMultiple = 125): {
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
          niiMultiple: 32.4,
          retailMultiple: 14.1,
          overallMultiple: 61.5,
          basis: 'exact',
          subscriptionPending: false,
          dataSource: 'ipos.markets (nse & bse)',
          retrievedAt: new Date(now.getTime() - 4 * 60_000).toISOString(),
        };
      },
    },
  };
}

function makeDualChannelEnv(db: D1Database, overrides?: Partial<Env>): Env {
  return {
    DB: db,
    QIB_THRESHOLD: '100',
    MAX_DATA_AGE_MINUTES: '30',
    TIMEZONE: 'Asia/Kolkata',
    WHATSAPP_DRY_RUN: 'true',
    WHATSAPP_API_VERSION: 'v25.0',
    WHATSAPP_ACCESS_TOKEN: 'EAAG-mock-wa-token-secret',
    WHATSAPP_PHONE_NUMBER_ID: '109876543210987',
    WHATSAPP_RECIPIENT_NUMBER: '919900000001',
    WHATSAPP_TEMPLATE_NAME: 'indian_ipo_qib_alert',
    TELEGRAM_ENABLED: 'true',
    TELEGRAM_DRY_RUN: 'false',
    TELEGRAM_BOT_TOKEN: '123456789:AAFakeMockTelegramBotTokenABCDEF12345',
    TELEGRAM_CHAT_ID: '987654321',
    ...overrides,
  };
}

describe('Telegram Bot API integration & dual-channel independence', () => {
  it('1. executes Telegram in dry-run mode without making external HTTP calls', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeDualChannelEnv(db, { TELEGRAM_DRY_RUN: 'true' });
    const mockFetch = vi.fn<typeof fetch>();
    const telegramNotifier = new TelegramNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      telegramNotifier,
      now: new Date('2026-12-26T07:30:00Z'),
    });

    expect(mockFetch).not.toHaveBeenCalled();
    expect(summary.alertsSent).toBe(1);
    expect(summary.channelAlerts).toEqual({ whatsapp: 1, telegram: 1 });
    expect(summary.executionStatus).toBe('SUCCESS');

    const rows = raw
      .prepare('SELECT channel, notification_status FROM notifications ORDER BY channel')
      .all() as Array<{ channel: string; notification_status: string }>;
    expect(rows).toEqual([
      { channel: 'telegram', notification_status: 'DRY_RUN' },
      { channel: 'whatsapp', notification_status: 'DRY_RUN' },
    ]);
  });

  it('2. fails Telegram explicitly when enabled, dry-run=false, and credentials are missing', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeDualChannelEnv(db, {
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
    });
    const telegramNotifier = new TelegramNotifier(env, parseRuntimeConfig(env));

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      telegramNotifier,
      now: new Date('2026-12-26T07:30:00Z'),
    });

    expect(summary.channelAlerts).toEqual({ whatsapp: 1, telegram: 0 });
    expect(summary.executionStatus).toBe('PARTIAL_FAILURE');
    expect(summary.errorDetails).toContain('Telegram configuration incomplete');

    const tgRow = raw
      .prepare("SELECT notification_status FROM notifications WHERE channel = 'telegram'")
      .get() as { notification_status: string };
    expect(tgRow.notification_status).toBe('FAILED');
  });

  it('3. skips Telegram completely when TELEGRAM_ENABLED=false', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeDualChannelEnv(db, { TELEGRAM_ENABLED: 'false' });
    const mockFetch = vi.fn<typeof fetch>();
    const telegramNotifier = new TelegramNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      telegramNotifier,
      now: new Date('2026-12-26T07:30:00Z'),
    });

    expect(mockFetch).not.toHaveBeenCalled();
    expect(summary.channelAlerts).toEqual({ whatsapp: 1, telegram: 0 });
    expect(summary.executionStatus).toBe('SUCCESS');

    const tgCount = raw
      .prepare("SELECT COUNT(*) AS c FROM notifications WHERE channel = 'telegram'")
      .get() as { c: number };
    expect(tgCount.c).toBe(0);
    expect(getTelegramPublicStatus(env, parseRuntimeConfig(env))).toBe('Disabled');
  });

  it('4 & 10. sends valid HTML-escaped Telegram message via sendMessage API', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeDualChannelEnv(db);
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 9001 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const telegramNotifier = new TelegramNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(132.5),
      telegramNotifier,
      now: new Date('2026-12-26T07:30:00Z'),
    });

    expect(summary.channelAlerts).toEqual({ whatsapp: 1, telegram: 1 });
    expect(summary.executionStatus).toBe('SUCCESS');
    expect(capturedUrl).toBe(
      'https://api.telegram.org/bot123456789:AAFakeMockTelegramBotTokenABCDEF12345/sendMessage',
    );
    expect(capturedBody['chat_id']).toBe('987654321');
    expect(capturedBody['parse_mode']).toBe('HTML');
    expect(String(capturedBody['text'])).toContain('Alpha &amp; Beta &lt;IPO&gt; Ltd');
    expect(String(capturedBody['text'])).toContain('ipos.markets (nse &amp; bse)');
    expect(String(capturedBody['text'])).toContain('132.50x');

    const tgRow = raw
      .prepare(
        "SELECT notification_status, whatsapp_message_id, external_message_id FROM notifications WHERE channel = 'telegram'",
      )
      .get() as {
      notification_status: string;
      whatsapp_message_id: string | null;
      external_message_id: string | null;
    };
    expect(tgRow.notification_status).toBe('SENT');
    expect(tgRow.whatsapp_message_id).toBeNull();
    expect(tgRow.external_message_id).toBe('9001');

    // Direct HTML escaping unit assertion
    expect(escapeTelegramHtml('<script>a&b</script>')).toBe(
      '&lt;script&gt;a&amp;b&lt;/script&gt;',
    );
    const html = formatTelegramAlertHtml({
      ipoId: 'test',
      companyName: 'A & B <Corp>',
      closingDate: '2026-12-26',
      qibMultiple: 100,
      niiMultiple: null,
      retailMultiple: 5.5,
      overallMultiple: 40,
      threshold: 100,
      dataSource: 'ipos.markets',
      retrievedAt: '2026-12-26T07:26:00Z',
    });
    expect(html).toContain('A &amp; B &lt;Corp&gt;');
    expect(html).toContain('NII: N/A');
  });

  it('5. rejects invalid chat ID without calling Telegram API', async () => {
    expect(() => validateTelegramChatId('not-a-chat-id')).toThrow(
      'Invalid TELEGRAM_CHAT_ID format',
    );
    expect(() => validateTelegramChatId('123')).toThrow('Invalid TELEGRAM_CHAT_ID format');

    const { db } = createTestD1Database();
    const env = makeDualChannelEnv(db, { TELEGRAM_CHAT_ID: 'invalid_user' });
    const mockFetch = vi.fn<typeof fetch>();
    const telegramNotifier = new TelegramNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      telegramNotifier,
      now: new Date('2026-12-26T07:30:00Z'),
    });

    expect(mockFetch).not.toHaveBeenCalled();
    expect(summary.channelAlerts.telegram).toBe(0);
    expect(summary.executionStatus).toBe('PARTIAL_FAILURE');
  });

  it('6, 7 & 8. handles HTTP rejection, ok:false, timeout, and redacts token/chatId from logs', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeDualChannelEnv(db);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      // HTTP 403 / ok:false leaking token & chatId
      const okFalseFetch = vi.fn<typeof fetch>(async () => {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description:
              'Failed for bot123456789:AAFakeMockTelegramBotTokenABCDEF12345 chat 987654321',
          }),
          { status: 200 },
        );
      });

      const tg1 = new TelegramNotifier(env, parseRuntimeConfig(env), {
        fetchImpl: okFalseFetch,
      });
      const res1 = await runIpoAlertCycle(env, {
        ...makeProviders(110),
        telegramNotifier: tg1,
        now: new Date('2026-12-26T07:30:00Z'),
      });
      expect(res1.channelAlerts.telegram).toBe(0);
      expect(res1.errorDetails).not.toContain('AAFakeMockTelegramBotTokenABCDEF12345');
      expect(res1.errorDetails).not.toContain('987654321');
      expect(res1.errorDetails).toContain('[REDACTED]');

      // Network timeout on retry -> still marked FAILED and recoverable
      const timeoutFetch = vi.fn<typeof fetch>(async () => {
        throw new DOMException('Timed out', 'TimeoutError');
      });
      const tg2 = new TelegramNotifier(env, parseRuntimeConfig(env), {
        fetchImpl: timeoutFetch,
        timeoutMs: 25,
      });
      const res2 = await runIpoAlertCycle(env, {
        ...makeProviders(112),
        telegramNotifier: tg2,
        now: new Date('2026-12-26T08:00:00Z'),
      });
      expect(res2.channelAlerts.telegram).toBe(0);
      const tgRow = raw
        .prepare("SELECT notification_status FROM notifications WHERE channel = 'telegram'")
        .get() as { notification_status: string };
      expect(tgRow.notification_status).toBe('FAILED');

      const allErrLogs = errSpy.mock.calls.flat().join(' ');
      expect(allErrLogs).not.toContain('AAFakeMockTelegramBotTokenABCDEF12345');
      expect(allErrLogs).not.toContain('987654321');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('9. prevents duplicate Telegram notifications across 1 PM and 3 PM runs', async () => {
    const { db } = createTestD1Database();
    const env = makeDualChannelEnv(db);
    const mockFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 555 } }),
        { status: 200 },
      );
    });
    const telegramNotifier = new TelegramNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });

    const first = await runIpoAlertCycle(env, {
      ...makeProviders(105),
      telegramNotifier,
      now: new Date('2026-12-26T07:30:00Z'),
    });
    const second = await runIpoAlertCycle(env, {
      ...makeProviders(155),
      telegramNotifier,
      now: new Date('2026-12-26T09:30:00Z'),
    });

    expect(first.channelAlerts).toEqual({ whatsapp: 1, telegram: 1 });
    expect(second.channelAlerts).toEqual({ whatsapp: 0, telegram: 0 });
    expect(second.duplicatesSuppressed).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('11. Telegram failure does not prevent WhatsApp from sending or overwrite WhatsApp status', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeDualChannelEnv(db, { WHATSAPP_DRY_RUN: 'false' });

    const waFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          messaging_product: 'whatsapp',
          messages: [{ id: 'wamid.wa_ok', message_status: 'accepted' }],
        }),
        { status: 200 },
      );
    });
    const tgFetch = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ ok: false, description: 'Chat not found' }), {
        status: 400,
      });
    });

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      notifier: new WhatsAppNotifier(env, parseRuntimeConfig(env), { fetchImpl: waFetch }),
      telegramNotifier: new TelegramNotifier(env, parseRuntimeConfig(env), {
        fetchImpl: tgFetch,
      }),
      now: new Date('2026-12-26T07:30:00Z'),
    });

    expect(summary.channelAlerts).toEqual({ whatsapp: 1, telegram: 0 });
    expect(summary.executionStatus).toBe('PARTIAL_FAILURE');

    const rows = raw
      .prepare(
        'SELECT channel, notification_status, whatsapp_message_id, external_message_id FROM notifications ORDER BY channel',
      )
      .all() as Array<{
      channel: string;
      notification_status: string;
      whatsapp_message_id: string | null;
      external_message_id: string | null;
    }>;

    expect(rows).toEqual([
      {
        channel: 'telegram',
        notification_status: 'FAILED',
        whatsapp_message_id: null,
        external_message_id: null,
      },
      {
        channel: 'whatsapp',
        notification_status: 'SENT',
        whatsapp_message_id: 'wamid.wa_ok',
        external_message_id: 'wamid.wa_ok',
      },
    ]);
  });

  it('12. WhatsApp failure does not prevent Telegram from sending', async () => {
    const { db, raw } = createTestD1Database();
    const env = makeDualChannelEnv(db, { WHATSAPP_DRY_RUN: 'false' });

    const waFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({ error: { message: 'WhatsApp rejected' } }),
        { status: 400 },
      );
    });
    const tgFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 777 } }),
        { status: 200 },
      );
    });

    const summary = await runIpoAlertCycle(env, {
      ...makeProviders(120),
      notifier: new WhatsAppNotifier(env, parseRuntimeConfig(env), { fetchImpl: waFetch }),
      telegramNotifier: new TelegramNotifier(env, parseRuntimeConfig(env), {
        fetchImpl: tgFetch,
      }),
      now: new Date('2026-12-26T07:30:00Z'),
    });

    expect(summary.channelAlerts).toEqual({ whatsapp: 0, telegram: 1 });
    expect(summary.executionStatus).toBe('PARTIAL_FAILURE');

    const rows = raw
      .prepare(
        'SELECT channel, notification_status, external_message_id FROM notifications ORDER BY channel',
      )
      .all() as Array<{
      channel: string;
      notification_status: string;
      external_message_id: string | null;
    }>;
    expect(rows).toEqual([
      { channel: 'telegram', notification_status: 'SENT', external_message_id: '777' },
      { channel: 'whatsapp', notification_status: 'FAILED', external_message_id: null },
    ]);
  });

  it('exposes Telegram and WhatsApp status on /api/dashboard without leaking credentials', async () => {
    const { db } = createTestD1Database();
    const env = makeDualChannelEnv(db, { TELEGRAM_DRY_RUN: 'true' });

    const res = await worker.fetch(new Request('https://example.com/api/dashboard'), env);
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as {
      whatsappStatus: string;
      telegramStatus: string;
    };

    expect(body.whatsappStatus).toBe('Dry Run');
    expect(body.telegramStatus).toBe('Dry Run');
    expect(text).not.toContain('AAFakeMockTelegramBotTokenABCDEF12345');
    expect(text).not.toContain('987654321');
    expect(text).not.toContain('EAAG-mock-wa-token-secret');
    expect(text).not.toContain('919900000001');
  });

  it('preserves existing WhatsApp rows across backward-compatible migration 0004', () => {
    const sqlite = new DatabaseSync(':memory:');
    const m1 = readFileSync(
      join(process.cwd(), 'migrations', '0001_initial_schema.sql'),
      'utf8',
    );
    const m2 = readFileSync(
      join(process.cwd(), 'migrations', '0002_dashboard_fields.sql'),
      'utf8',
    );
    const m3 = readFileSync(
      join(process.cwd(), 'migrations', '0003_snapshot_dedup.sql'),
      'utf8',
    );
    const m4 = readFileSync(
      join(process.cwd(), 'migrations', '0004_notification_channels.sql'),
      'utf8',
    );

    sqlite.exec(m1);
    sqlite.exec(m2);
    sqlite.exec(m3);

    sqlite
      .prepare(
        "INSERT INTO ipos (ipo_id, symbol, company_name, issue_category, closing_date, last_updated) VALUES ('legacy-ipo', 'LEG', 'Legacy IPO Ltd', 'mainboard', '2026-12-24', '2026-12-24T07:30:00Z')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO notifications (ipo_id, threshold, notification_status, sent_at, whatsapp_message_id) VALUES ('legacy-ipo', 100, 'DRY_RUN', '2026-12-24T07:30:00Z', 'dry-run-legacy')",
      )
      .run();

    sqlite.exec(m4);

    const migratedRow = sqlite
      .prepare('SELECT ipo_id, channel, notification_status, whatsapp_message_id, external_message_id FROM notifications')
      .get() as {
      ipo_id: string;
      channel: string;
      notification_status: string;
      whatsapp_message_id: string;
      external_message_id: string;
    };

    expect(migratedRow).toEqual({
      ipo_id: 'legacy-ipo',
      channel: 'whatsapp',
      notification_status: 'DRY_RUN',
      whatsapp_message_id: 'dry-run-legacy',
      external_message_id: 'dry-run-legacy',
    });

    // Can now insert telegram notification for the exact same (ipo_id, threshold)
    sqlite
      .prepare(
        "INSERT INTO notifications (ipo_id, threshold, channel, notification_status, sent_at, external_message_id) VALUES ('legacy-ipo', 100, 'telegram', 'SENT', '2026-12-24T07:31:00Z', '1001')",
      )
      .run();
    const count = sqlite
      .prepare('SELECT COUNT(*) AS c FROM notifications')
      .get() as { c: number };
    expect(count.c).toBe(2);
  });
});
