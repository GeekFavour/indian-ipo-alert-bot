export type IssueCategory = 'mainboard' | 'sme' | 'debt' | 'unknown';

export interface IpoCatalogItem {
  ipoId: string;
  symbol: string | null;
  companyName: string;
  issueCategory: IssueCategory;
  offerType: string;
  stage: string | null;
  openingDate: string | null;
  closingDate: string;
  priceBand?: string | null;
}

export interface SubscriptionMetrics {
  ipoId: string;
  symbol: string | null;
  companyName: string;
  issueCategory: IssueCategory;
  qibMultiple: number | null;
  niiMultiple: number | null;
  retailMultiple: number | null;
  overallMultiple: number | null;
  basis: 'exact' | 'lower_bound' | 'bids_only';
  subscriptionPending: boolean;
  dataSource: string;
  retrievedAt: string;
}

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  QIB_THRESHOLD?: string;
  MAX_DATA_AGE_MINUTES?: string;
  TIMEZONE?: string;
  WHATSAPP_DRY_RUN?: string;
  WHATSAPP_API_VERSION?: string;
  WHATSAPP_TEMPLATE_LANG?: string;
  // Secrets (configured via `wrangler secret put`, never in wrangler.jsonc)
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_RECIPIENT_NUMBER?: string;
  WHATSAPP_TEMPLATE_NAME?: string;
  WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
  ADMIN_TRIGGER_TOKEN?: string;
}

export interface RuntimeConfig {
  qibThreshold: number;
  maxDataAgeMinutes: number;
  timeZone: string;
  dryRun: boolean;
  whatsappApiVersion: string;
  whatsappTemplateLang: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asNullableFiniteNonNegativeNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed);
}

export function parseStrictIsoTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_DATETIME_WITH_TZ_RE.test(value)) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeIssueCategory(board: unknown): IssueCategory {
  if (typeof board !== 'string') return 'unknown';
  const normalized = board.trim().toLowerCase();
  if (normalized === 'mainboard') return 'mainboard';
  if (normalized === 'sme') return 'sme';
  if (normalized === 'debt') return 'debt';
  return 'unknown';
}

export function parseRuntimeConfig(env: Env): RuntimeConfig {
  const rawThreshold = env.QIB_THRESHOLD !== undefined ? Number(env.QIB_THRESHOLD) : 100;
  const qibThreshold =
    Number.isFinite(rawThreshold) && rawThreshold > 0 ? rawThreshold : 100;

  const rawMaxAge =
    env.MAX_DATA_AGE_MINUTES !== undefined ? Number(env.MAX_DATA_AGE_MINUTES) : 30;
  const maxDataAgeMinutes =
    Number.isFinite(rawMaxAge) && rawMaxAge > 0 ? rawMaxAge : 30;

  const timeZone = asNonEmptyString(env.TIMEZONE) ?? 'Asia/Kolkata';
  const dryRun = env.WHATSAPP_DRY_RUN !== 'false';
  const whatsappApiVersion = asNonEmptyString(env.WHATSAPP_API_VERSION) ?? 'v21.0';
  const whatsappTemplateLang = asNonEmptyString(env.WHATSAPP_TEMPLATE_LANG) ?? 'en';

  return {
    qibThreshold,
    maxDataAgeMinutes,
    timeZone,
    dryRun,
    whatsappApiVersion,
    whatsappTemplateLang,
  };
}

/**
 * Validates and normalizes an entry from ipos.markets `/data/overview.json`.
 * Returns null if essential fields (slug, name, closing date) are missing/invalid.
 */
export function parseIposMarketsCatalogEntry(raw: unknown): IpoCatalogItem | null {
  if (!isRecord(raw)) return null;

  const slug = asNonEmptyString(raw.slug);
  const companyName = asNonEmptyString(raw.name);
  const closingDate = raw.close;

  if (!slug || !companyName || !isValidIsoDate(closingDate)) {
    return null;
  }

  const symbol = asNonEmptyString(raw.symbol);
  const issueCategory = normalizeIssueCategory(raw.board);
  const offerType = (asNonEmptyString(raw.offer_type) ?? 'ipo').toLowerCase();
  const stage = asNonEmptyString(raw.stage);
  const openingDate = isValidIsoDate(raw.open) ? raw.open : null;
  const priceBand = asNonEmptyString(raw.band);

  return {
    ipoId: slug,
    symbol,
    companyName,
    issueCategory,
    offerType,
    stage,
    openingDate,
    closingDate,
    priceBand,
  };
}

const SLUG_RE = /^[a-z0-9-]{1,120}$/;

export function isValidIpoSlug(value: string): boolean {
  return SLUG_RE.test(value);
}

/**
 * Validates and normalizes a response from ipos.markets `/api/v1/subscription`.
 * Throws on structurally invalid payloads or unparseable timestamps so callers fail safely.
 */
export function parseIposMarketsSubscription(
  raw: unknown,
  fallbackIpoId: string,
): SubscriptionMetrics {
  if (!isRecord(raw)) {
    throw new Error('Subscription payload is not a JSON object');
  }

  const ipoId = asNonEmptyString(raw.slug) ?? fallbackIpoId;
  const companyName = asNonEmptyString(raw.name);
  const retrievedAt = asNonEmptyString(raw.as_of);

  if (!companyName) {
    throw new Error(`Missing company name in subscription payload for ${ipoId}`);
  }

  if (!retrievedAt || parseStrictIsoTimestampMs(retrievedAt) === null) {
    throw new Error(`Missing or invalid ISO timestamp (as_of) for ${ipoId}`);
  }

  const basisRaw = asNonEmptyString(raw.basis);
  const basis: SubscriptionMetrics['basis'] =
    basisRaw === 'exact' || basisRaw === 'lower_bound' || basisRaw === 'bids_only'
      ? basisRaw
      : 'bids_only';

  const categories = isRecord(raw.categories) ? raw.categories : {};
  const qibCat = isRecord(categories.QIB) ? categories.QIB : null;
  const niiCat = isRecord(categories.NII) ? categories.NII : null;
  const riiCat = isRecord(categories.RII) ? categories.RII : null;

  // Never substitute overall multiple for QIB multiple.
  const qibMultiple = qibCat ? asNullableFiniteNonNegativeNumber(qibCat.times) : null;
  const niiMultiple = niiCat ? asNullableFiniteNonNegativeNumber(niiCat.times) : null;
  const retailMultiple = riiCat ? asNullableFiniteNonNegativeNumber(riiCat.times) : null;
  const overallMultiple =
    basis === 'exact'
      ? asNullableFiniteNonNegativeNumber(raw.total_times)
      : asNullableFiniteNonNegativeNumber(raw.lower_bound_times);

  const sourceTag = asNonEmptyString(raw.source) ?? 'nse_bse';

  return {
    ipoId,
    symbol: asNonEmptyString(raw.symbol),
    companyName,
    issueCategory: normalizeIssueCategory(raw.board),
    qibMultiple,
    niiMultiple,
    retailMultiple,
    overallMultiple,
    basis,
    subscriptionPending: raw.subscription_pending === true,
    dataSource: `ipos.markets (${sourceTag})`,
    retrievedAt,
  };
}
