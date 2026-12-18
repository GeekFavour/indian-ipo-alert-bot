import {
  IpoCatalogItem,
  isRecord,
  parseIposMarketsCatalogEntry,
} from './validation.js';

export interface IpoCatalogProvider {
  readonly name: string;
  fetchActiveIpos(now?: Date): Promise<IpoCatalogItem[]>;
}

export interface ProviderHttpOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  baseUrl?: string;
}

const DEFAULT_BASE_URL = 'https://ipos.markets';
const DEFAULT_TIMEOUT_MS = 10_000;

export async function fetchJsonWithTimeout(
  url: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<unknown> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'indian-ipo-alert-bot/1.0',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${new URL(url).origin}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export class IposMarketsCatalogProvider implements IpoCatalogProvider {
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

  async fetchActiveIpos(now: Date = new Date()): Promise<IpoCatalogItem[]> {
    // 1-minute bucket query parameter bypasses stale 5-min edge cache when needed.
    const cacheBucket = Math.floor(now.getTime() / 60_000);
    const url = `${this.baseUrl}/data/overview.json?_t=${cacheBucket}`;
    const payload = await fetchJsonWithTimeout(url, {
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      timeoutMs: this.timeoutMs,
    });

    if (!isRecord(payload)) {
      throw new Error('Invalid overview catalog payload from ipos.markets');
    }

    const openList = Array.isArray(payload.open) ? payload.open : null;
    const closedList = Array.isArray(payload.closed) ? payload.closed : [];

    if (!openList) {
      throw new Error('Missing open issues array in ipos.markets overview payload');
    }

    // Include recently closed entries so closing-day checks remain accurate if stage flips early.
    const seen = new Map<string, IpoCatalogItem>();
    for (const rawEntry of [...openList, ...closedList]) {
      const parsed = parseIposMarketsCatalogEntry(rawEntry);
      if (parsed && !seen.has(parsed.ipoId)) {
        seen.set(parsed.ipoId, parsed);
      }
    }

    return Array.from(seen.values());
  }
}
