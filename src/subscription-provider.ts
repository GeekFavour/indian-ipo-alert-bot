import { fetchJsonWithTimeout, ProviderHttpOptions } from './ipo-provider.js';
import {
  IpoCatalogItem,
  SubscriptionMetrics,
  parseIposMarketsSubscription,
} from './validation.js';

export interface SubscriptionDataProvider {
  readonly name: string;
  fetchSubscription(ipo: IpoCatalogItem, now?: Date): Promise<SubscriptionMetrics>;
}

const DEFAULT_BASE_URL = 'https://ipos.markets';
const DEFAULT_TIMEOUT_MS = 10_000;

export class IposMarketsSubscriptionProvider implements SubscriptionDataProvider {
  readonly name = 'ipos.markets';
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(options?: ProviderHttpOptions) {
    this.baseUrl = (options?.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (options?.fetchImpl) {
      this.fetchImpl = options.fetchImpl;
    }
  }

  async fetchSubscription(
    ipo: IpoCatalogItem,
    now: Date = new Date(),
  ): Promise<SubscriptionMetrics> {
    const lookupKey = ipo.symbol ?? ipo.ipoId;
    const cacheBucket = Math.floor(now.getTime() / 60_000);
    const url = `${this.baseUrl}/api/v1/subscription?symbol=${encodeURIComponent(lookupKey)}&_t=${cacheBucket}`;

    const payload = await fetchJsonWithTimeout(url, {
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      timeoutMs: this.timeoutMs,
    });

    return parseIposMarketsSubscription(payload, ipo.ipoId);
  }
}
