import { formatIstTimestamp } from './filters.js';
import { AlertNotifier, AlertPayload, NotificationResult } from './notification.js';
import { Env, RuntimeConfig, asNonEmptyString, isRecord } from './validation.js';

export type TelegramPublicStatus = 'Configured' | 'Dry Run' | 'Disabled';

const TELEGRAM_BOT_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{20,}$/;
const TELEGRAM_CHAT_ID_RE = /^-?\d{5,20}$/;

export function escapeTelegramHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function validateTelegramBotToken(raw: string): string {
  const trimmed = raw.trim();
  if (!TELEGRAM_BOT_TOKEN_RE.test(trimmed)) {
    throw new Error('Invalid TELEGRAM_BOT_TOKEN format');
  }
  return trimmed;
}

export function validateTelegramChatId(raw: string): string {
  const trimmed = raw.trim();
  if (!TELEGRAM_CHAT_ID_RE.test(trimmed)) {
    throw new Error('Invalid TELEGRAM_CHAT_ID format (expected numeric Telegram chat ID)');
  }
  return trimmed;
}

function redactTelegramSensitiveText(
  text: string,
  secrets: Array<string | null | undefined>,
): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  return sanitized;
}

export function getTelegramPublicStatus(
  env: Env,
  config: RuntimeConfig,
): TelegramPublicStatus {
  if (!config.telegramEnabled) {
    return 'Disabled';
  }
  if (config.telegramDryRun) {
    return 'Dry Run';
  }
  const hasAllCredentials =
    Boolean(asNonEmptyString(env.TELEGRAM_BOT_TOKEN)) &&
    Boolean(asNonEmptyString(env.TELEGRAM_CHAT_ID));
  return hasAllCredentials ? 'Configured' : 'Disabled';
}

function formatMultipleValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'N/A';
  return `${value.toFixed(2).replace(/\.00$/, '')}x`;
}

export function formatTelegramAlertHtml(
  payload: AlertPayload,
  timeZone = 'Asia/Kolkata',
): string {
  const retrievedIst = formatIstTimestamp(payload.retrievedAt, timeZone);

  return [
    '🚨 <b>INDIAN IPO ALERT</b>',
    '',
    `<b>Company:</b> ${escapeTelegramHtml(payload.companyName)}`,
    '<b>Category:</b> Mainboard',
    `<b>Closing Date:</b> ${escapeTelegramHtml(payload.closingDate)}`,
    '',
    '📊 <b>Subscription Details</b>',
    '',
    `QIB: <b>${escapeTelegramHtml(formatMultipleValue(payload.qibMultiple))}</b>`,
    `NII: ${escapeTelegramHtml(formatMultipleValue(payload.niiMultiple))}`,
    `Retail: ${escapeTelegramHtml(formatMultipleValue(payload.retailMultiple))}`,
    `Overall: ${escapeTelegramHtml(formatMultipleValue(payload.overallMultiple))}`,
    '',
    `🎯 <b>QIB Threshold:</b> ${escapeTelegramHtml(`${payload.threshold}x`)}`,
    '<b>Status:</b> THRESHOLD CROSSED',
    '',
    `<b>Data Source:</b> ${escapeTelegramHtml(payload.dataSource)}`,
    `<b>Data Retrieved:</b> ${escapeTelegramHtml(retrievedIst)}`,
    '',
    'IPO Monitor India',
    'Automated notification.',
  ].join('\n');
}

export class TelegramNotifier implements AlertNotifier {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly env: Env,
    private readonly config: RuntimeConfig,
    options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
  ) {
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.timeoutMs = options?.timeoutMs ?? 10_000;
  }

  private getMissingSecrets(): string[] {
    const missing: string[] = [];
    if (!asNonEmptyString(this.env.TELEGRAM_BOT_TOKEN)) {
      missing.push('TELEGRAM_BOT_TOKEN');
    }
    if (!asNonEmptyString(this.env.TELEGRAM_CHAT_ID)) {
      missing.push('TELEGRAM_CHAT_ID');
    }
    return missing;
  }

  async sendQibThresholdAlert(
    payload: AlertPayload,
    now: Date = new Date(),
  ): Promise<NotificationResult> {
    if (!this.config.telegramEnabled) {
      throw new Error('Telegram notifications are disabled');
    }

    const sentAt = now.toISOString();
    const previewText = formatTelegramAlertHtml(payload, this.config.timeZone);

    // Mandatory dry-run safeguard: never send real Telegram messages while telegramDryRun=true.
    if (this.config.telegramDryRun) {
      console.log(
        JSON.stringify({
          event: 'telegram_dry_run',
          ipoId: payload.ipoId,
          status: 'DRY_RUN',
          reason: 'TELEGRAM_DRY_RUN enabled',
        }),
      );
      return {
        status: 'DRY_RUN',
        messageId: `dry-run-tg-${crypto.randomUUID()}`,
        messageStatus: 'simulated',
        sentAt,
        previewText,
      };
    }

    const missing = this.getMissingSecrets();
    if (missing.length > 0) {
      throw new Error(
        `Telegram configuration incomplete: missing ${missing.join(', ')}`,
      );
    }

    const rawToken = asNonEmptyString(this.env.TELEGRAM_BOT_TOKEN)!;
    const rawChatId = asNonEmptyString(this.env.TELEGRAM_CHAT_ID)!;

    const botToken = validateTelegramBotToken(rawToken);
    const chatId = validateTelegramChatId(rawChatId);
    const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: previewText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: controller.signal,
      });

      const responseData: unknown = await response.json().catch(() => null);
      if (!response.ok || !isRecord(responseData) || responseData.ok !== true) {
        const description =
          isRecord(responseData) && typeof responseData.description === 'string'
            ? responseData.description
            : `HTTP ${response.status}`;
        const safeError = redactTelegramSensitiveText(description, [
          botToken,
          `bot${botToken}`,
          chatId,
          rawChatId,
        ]);
        throw new Error(`Telegram Bot API error: ${safeError}`);
      }

      const resultObj = isRecord(responseData.result) ? responseData.result : null;
      const msgIdNum =
        resultObj && typeof resultObj.message_id === 'number'
          ? resultObj.message_id
          : null;

      if (msgIdNum === null || !Number.isFinite(msgIdNum)) {
        throw new Error('Telegram Bot API response missing result.message_id');
      }

      const messageId = String(msgIdNum);
      console.log(
        JSON.stringify({
          event: 'telegram_api_accepted',
          ipoId: payload.ipoId,
          status: 'SENT',
          messageId,
        }),
      );

      return {
        status: 'SENT',
        messageId,
        messageStatus: 'accepted',
        sentAt,
        previewText,
      };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : 'Telegram delivery error';
      const safeMessage = redactTelegramSensitiveText(rawMessage, [
        botToken,
        `bot${botToken}`,
        chatId,
        rawChatId,
      ]);
      console.error(
        JSON.stringify({
          event: 'telegram_delivery_failed',
          ipoId: payload.ipoId,
          status: 'FAILED',
          error: safeMessage,
        }),
      );
      throw new Error(safeMessage);
    } finally {
      clearTimeout(timer);
    }
  }
}
