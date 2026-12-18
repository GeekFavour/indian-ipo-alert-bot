import { formatIstTimestamp } from './filters.js';
import { Env, RuntimeConfig, asNonEmptyString, isRecord } from './validation.js';

export type WhatsAppPublicStatus = 'Configured' | 'Dry Run' | 'Disabled';

export function getWhatsAppPublicStatus(
  env: Env,
  config: RuntimeConfig,
): WhatsAppPublicStatus {
  const hasAllCredentials =
    Boolean(asNonEmptyString(env.WHATSAPP_ACCESS_TOKEN)) &&
    Boolean(asNonEmptyString(env.WHATSAPP_PHONE_NUMBER_ID)) &&
    Boolean(asNonEmptyString(env.WHATSAPP_RECIPIENT_NUMBER)) &&
    Boolean(asNonEmptyString(env.WHATSAPP_TEMPLATE_NAME));

  if (config.dryRun) {
    return 'Dry Run';
  }
  return hasAllCredentials ? 'Configured' : 'Disabled';
}

export interface AlertPayload {
  ipoId: string;
  companyName: string;
  closingDate: string;
  qibMultiple: number;
  niiMultiple: number | null;
  retailMultiple: number | null;
  overallMultiple: number | null;
  threshold: number;
  dataSource: string;
  retrievedAt: string;
}

export interface NotificationResult {
  status: 'SENT' | 'DRY_RUN';
  messageId: string;
  sentAt: string;
  previewText: string;
}

export interface AlertNotifier {
  sendQibThresholdAlert(payload: AlertPayload, now?: Date): Promise<NotificationResult>;
}

function formatMultiple(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'N/A';
  return `${value.toFixed(2).replace(/\.00$/, '')}x`;
}

export function formatAlertMessageText(
  payload: AlertPayload,
  timeZone = 'Asia/Kolkata',
): string {
  const retrievedIst = formatIstTimestamp(payload.retrievedAt, timeZone);

  return [
    'INDIAN IPO ALERT',
    `Company: ${payload.companyName}`,
    'Category: Mainboard',
    `Closing Date: ${payload.closingDate}`,
    `QIB Subscription: ${formatMultiple(payload.qibMultiple)}`,
    `NII Subscription: ${formatMultiple(payload.niiMultiple)}`,
    `Retail Subscription: ${formatMultiple(payload.retailMultiple)}`,
    `Overall Subscription: ${formatMultiple(payload.overallMultiple)}`,
    `Threshold: ${payload.threshold}x`,
    'Status: QIB THRESHOLD CROSSED',
    `Data Source: ${payload.dataSource}`,
    `Data Retrieved: ${retrievedIst}`,
    'Please review the IPO details before making an investment decision.',
  ].join('\n');
}

export class WhatsAppNotifier implements AlertNotifier {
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

  private getMissingConfigReasons(): string[] {
    const missing: string[] = [];
    if (!asNonEmptyString(this.env.WHATSAPP_ACCESS_TOKEN)) {
      missing.push('WHATSAPP_ACCESS_TOKEN');
    }
    if (!asNonEmptyString(this.env.WHATSAPP_PHONE_NUMBER_ID)) {
      missing.push('WHATSAPP_PHONE_NUMBER_ID');
    }
    if (!asNonEmptyString(this.env.WHATSAPP_RECIPIENT_NUMBER)) {
      missing.push('WHATSAPP_RECIPIENT_NUMBER');
    }
    if (!asNonEmptyString(this.env.WHATSAPP_TEMPLATE_NAME)) {
      missing.push('WHATSAPP_TEMPLATE_NAME');
    }
    return missing;
  }

  async sendQibThresholdAlert(
    payload: AlertPayload,
    now: Date = new Date(),
  ): Promise<NotificationResult> {
    const sentAt = now.toISOString();
    const previewText = formatAlertMessageText(payload, this.config.timeZone);
    const missing = this.getMissingConfigReasons();

    if (this.config.dryRun || missing.length > 0) {
      const reason = this.config.dryRun
        ? 'WHATSAPP_DRY_RUN enabled'
        : `Missing secrets: ${missing.join(', ')}`;
      console.log(
        JSON.stringify({
          event: 'whatsapp_dry_run',
          ipoId: payload.ipoId,
          reason,
          previewText,
        }),
      );
      return {
        status: 'DRY_RUN',
        messageId: `dry-run-${crypto.randomUUID()}`,
        sentAt,
        previewText,
      };
    }

    const accessToken = asNonEmptyString(this.env.WHATSAPP_ACCESS_TOKEN)!;
    const phoneNumberId = asNonEmptyString(this.env.WHATSAPP_PHONE_NUMBER_ID)!;
    const recipientNumber = asNonEmptyString(this.env.WHATSAPP_RECIPIENT_NUMBER)!;
    const templateName = asNonEmptyString(this.env.WHATSAPP_TEMPLATE_NAME)!;
    const retrievedIst = formatIstTimestamp(payload.retrievedAt, this.config.timeZone);

    const endpoint = `https://graph.facebook.com/${encodeURIComponent(
      this.config.whatsappApiVersion,
    )}/${encodeURIComponent(phoneNumberId)}/messages`;

    const requestBody = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipientNumber,
      type: 'template',
      template: {
        name: templateName,
        language: {
          code: this.config.whatsappTemplateLang,
        },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: payload.companyName },
              { type: 'text', text: payload.closingDate },
              { type: 'text', text: formatMultiple(payload.qibMultiple) },
              { type: 'text', text: formatMultiple(payload.niiMultiple) },
              { type: 'text', text: formatMultiple(payload.retailMultiple) },
              { type: 'text', text: formatMultiple(payload.overallMultiple) },
              { type: 'text', text: `${payload.threshold}x` },
              { type: 'text', text: payload.dataSource },
              { type: 'text', text: retrievedIst },
            ],
          },
        ],
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      const responseData: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const apiError =
          isRecord(responseData) &&
          isRecord(responseData.error) &&
          typeof responseData.error.message === 'string'
            ? responseData.error.message
            : `HTTP ${response.status}`;
        throw new Error(`WhatsApp Cloud API error: ${apiError}`);
      }

      const messageId =
        isRecord(responseData) &&
        Array.isArray(responseData.messages) &&
        isRecord(responseData.messages[0]) &&
        typeof responseData.messages[0].id === 'string'
          ? responseData.messages[0].id
          : null;

      if (!messageId) {
        throw new Error('WhatsApp Cloud API response missing messages[0].id');
      }

      return {
        status: 'SENT',
        messageId,
        sentAt,
        previewText,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
