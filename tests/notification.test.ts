import { describe, expect, it } from 'vitest';
import { IposMarketsCatalogProvider } from '../src/ipo-provider.js';
import { WhatsAppNotifier, formatAlertMessageText } from '../src/notification.js';
import { IposMarketsSubscriptionProvider } from '../src/subscription-provider.js';
import { Env, IpoCatalogItem, parseRuntimeConfig } from '../src/validation.js';

describe('WhatsAppNotifier and API providers error safety', () => {
  const samplePayload = {
    ipoId: 'svatantra-microfin-limited',
    companyName: 'Svatantra Microfin Limited',
    closingDate: '2026-12-18',
    qibMultiple: 108.45,
    niiMultiple: 45.2,
    retailMultiple: 12.1,
    overallMultiple: 52.8,
    threshold: 100,
    dataSource: 'ipos.markets (nse)',
    retrievedAt: '2026-12-18T07:25:00Z',
  };

  it('formats the alert message cleanly in IST', () => {
    const text = formatAlertMessageText(samplePayload);
    expect(text).toContain('INDIAN IPO ALERT');
    expect(text).toContain('Company: Svatantra Microfin Limited');
    expect(text).toContain('Category: Mainboard');
    expect(text).toContain('QIB Subscription: 108.45x');
    expect(text).toContain('Threshold: 100x');
    expect(text).toContain('Status: QIB THRESHOLD CROSSED');
    expect(text).toContain('IST');
  });

  it('runs in dry-run mode without making external HTTP calls when WHATSAPP_DRY_RUN=true', async () => {
    let called = false;
    const mockFetch: typeof fetch = async () => {
      called = true;
      throw new Error('Should not be called');
    };

    const env = {
      DB: {} as D1Database,
      WHATSAPP_DRY_RUN: 'true',
    } as Env;
    const notifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });
    const result = await notifier.sendQibThresholdAlert(
      samplePayload,
      new Date('2026-12-18T07:30:00Z'),
    );

    expect(called).toBe(false);
    expect(result.status).toBe('DRY_RUN');
    expect(result.messageId.startsWith('dry-run-')).toBe(true);
  });

  it('posts a Meta WhatsApp template payload when live credentials are enabled', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    let capturedAuth = '';

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = new Headers(init?.headers).get('Authorization') ?? '';
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          messaging_product: 'whatsapp',
          messages: [{ id: 'wamid.test123' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const env = {
      DB: {} as D1Database,
      WHATSAPP_DRY_RUN: 'false',
      WHATSAPP_ACCESS_TOKEN: 'secret-token-value',
      WHATSAPP_PHONE_NUMBER_ID: '1234567890',
      WHATSAPP_RECIPIENT_NUMBER: '919999999999',
      WHATSAPP_TEMPLATE_NAME: 'ipo_qib_alert',
      WHATSAPP_API_VERSION: 'v21.0',
    } as Env;

    const notifier = new WhatsAppNotifier(env, parseRuntimeConfig(env), {
      fetchImpl: mockFetch,
    });
    const result = await notifier.sendQibThresholdAlert(
      samplePayload,
      new Date('2026-12-18T07:30:00Z'),
    );

    expect(capturedUrl).toBe('https://graph.facebook.com/v21.0/1234567890/messages');
    expect(capturedAuth).toBe('Bearer secret-token-value');
    expect(capturedBody['type']).toBe('template');
    expect(result.status).toBe('SENT');
    expect(result.messageId).toBe('wamid.test123');
  });

  it('rejects upstream HTTP errors and malformed timestamps safely', async () => {
    const errorFetch: typeof fetch = async () =>
      new Response('Bad Gateway', { status: 502 });

    const catalogProvider = new IposMarketsCatalogProvider({ fetchImpl: errorFetch });
    await expect(catalogProvider.fetchActiveIpos()).rejects.toThrow('HTTP 502');

    const badTimestampFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          slug: 'bad-ts',
          name: 'Bad TS Ltd',
          board: 'mainboard',
          as_of: 'Oct 9 2026 5:00PM',
          categories: { QIB: { times: 120 } },
        }),
        { status: 200 },
      );

    const subProvider = new IposMarketsSubscriptionProvider({
      fetchImpl: badTimestampFetch,
    });
    const ipo: IpoCatalogItem = {
      ipoId: 'bad-ts',
      symbol: 'BADTS',
      companyName: 'Bad TS Ltd',
      issueCategory: 'mainboard',
      offerType: 'ipo',
      stage: 'open',
      openingDate: '2026-12-16',
      closingDate: '2026-12-18',
    };

    await expect(subProvider.fetchSubscription(ipo)).rejects.toThrow(
      'Missing or invalid ISO timestamp',
    );
  });
});
