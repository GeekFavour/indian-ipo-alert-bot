import { formatIstTimestamp } from './filters.js';
import { Env, RuntimeConfig, asNonEmptyString, isRecord } from './validation.js';

export type WhatsAppPublicStatus = 'Configured' | 'Dry Run' | 'Disabled';

const E164_DIGITS_RE = /^[1-9]\d{7,14}$/;
const PHONE_NUMBER_ID_RE = /^\d{5,30}$/;
const TEMPLATE_NAME_RE = /^[a-z0-9_]{1,512}$/;

/**
 * Normalizes and validates an E.164 recipient phone number as digits without '+'.
 * Throws without echoing the raw phone number if invalid.
 */
export function normalizeAndValidateRecipientNumber(raw: string): string {
  const trimmed = raw.trim();
  const digitsOnly = trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  if (!E164_DIGITS_RE.test(digitsOnly)) {
    throw new Error(
      'Invalid WHATSAPP_RECIPIENT_NUMBER format (expected 8-15 E.164 digits without +)',
    );
  }
  return digitsOnly;
}

export function validatePhoneNumberId(raw: string): string {
  const trimmed = raw.trim();
  if (!PHONE_NUMBER_ID_RE.test(trimmed)) {
    throw new Error('Invalid WHATSAPP_PHONE_NUMBER_ID format');
  }
  return trimmed;
}

export function validateTemplateName(raw: string): string {
  const trimmed = raw.trim();
  if (!TEMPLATE_NAME_RE.test(trimmed)) {
    throw new Error(
      'Invalid WHATSAPP_TEMPLATE_NAME format (expected lowercase alphanumeric and underscores)',
    );
  }
  return trimmed;
}

/**
 * Sanitizes template body parameters per Meta WhatsApp Cloud API rules
 * (no newlines/tabs, max 4 consecutive spaces, non-empty, <= maxLength).
 */
export function sanitizeTemplateParameter(value: string, maxLength = 256): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return 'N/A';
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function redactSensitiveText(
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
  messageStatus?: string;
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
    'Automated threshold notification from IPO Monitor India.',
  ].join('\n');
}

export function buildWhatsAppTemplatePayload(
  payload: AlertPayload,
  options: {
    recipientNumber: string;
    templateName: string;
    templateLang: string;
    timeZone: string;
  },
): Record<string, unknown> {
  const retrievedIst = formatIstTimestamp(payload.retrievedAt, options.timeZone);
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: options.recipientNumber,
    type: 'template',
    template: {
      name: options.templateName,
      language: {
        code: options.templateLang,
      },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: sanitizeTemplateParameter(payload.companyName) },
            { type: 'text', text: sanitizeTemplateParameter(payload.closingDate) },
            {
              type: 'text',
              text: sanitizeTemplateParameter(formatMultiple(payload.qibMultiple)),
            },
            {
              type: 'text',
              text: sanitizeTemplateParameter(formatMultiple(payload.niiMultiple)),
            },
            {
              type: 'text',
              text: sanitizeTemplateParameter(formatMultiple(payload.retailMultiple)),
            },
            {
              type: 'text',
              text: sanitizeTemplateParameter(formatMultiple(payload.overallMultiple)),
            },
            {
              type: 'text',
              text: sanitizeTemplateParameter(`${payload.threshold}x`),
            },
            { type: 'text', text: sanitizeTemplateParameter(payload.dataSource) },
            { type: 'text', text: sanitizeTemplateParameter(retrievedIst) },
          ],
        },
      ],
    },
  };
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

  private getMissingSecrets(): string[] {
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

    // Mandatory dry-run safeguard: never send real WhatsApp messages while dryRun=true.
    if (this.config.dryRun) {
      console.log(
        JSON.stringify({
          event: 'whatsapp_dry_run',
          ipoId: payload.ipoId,
          status: 'DRY_RUN',
          reason: 'WHATSAPP_DRY_RUN enabled',
          previewText,
        }),
      );
      return {
        status: 'DRY_RUN',
        messageId: `dry-run-${crypto.randomUUID()}`,
        messageStatus: 'simulated',
        sentAt,
        previewText,
      };
    }

    const missing = this.getMissingSecrets();
    if (missing.length > 0) {
      throw new Error(
        `WhatsApp configuration incomplete: missing ${missing.join(', ')}`,
      );
    }

    const accessToken = asNonEmptyString(this.env.WHATSAPP_ACCESS_TOKEN)!;
    const rawPhoneNumberId = asNonEmptyString(this.env.WHATSAPP_PHONE_NUMBER_ID)!;
    const rawRecipient = asNonEmptyString(this.env.WHATSAPP_RECIPIENT_NUMBER)!;
    const rawTemplateName = asNonEmptyString(this.env.WHATSAPP_TEMPLATE_NAME)!;

    const phoneNumberId = validatePhoneNumberId(rawPhoneNumberId);
    const recipientNumber = normalizeAndValidateRecipientNumber(rawRecipient);
    const templateName = validateTemplateName(rawTemplateName);

    const endpoint = `https://graph.facebook.com/${encodeURIComponent(
      this.config.whatsappApiVersion,
    )}/${encodeURIComponent(phoneNumberId)}/messages`;

    const requestBody = buildWhatsAppTemplatePayload(payload, {
      recipientNumber,
      templateName,
      templateLang: this.config.whatsappTemplateLang,
      timeZone: this.config.timeZone,
    });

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
        const rawApiError =
          isRecord(responseData) &&
          isRecord(responseData.error) &&
          typeof responseData.error.message === 'string'
            ? responseData.error.message
            : `HTTP ${response.status}`;
        const safeError = redactSensitiveText(rawApiError, [
          accessToken,
          recipientNumber,
          rawRecipient,
          phoneNumberId,
        ]);
        throw new Error(`WhatsApp Cloud API error: ${safeError}`);
      }

      if (isRecord(responseData) && isRecord(responseData.error)) {
        const rawMsg =
          typeof responseData.error.message === 'string'
            ? responseData.error.message
            : 'API error payload';
        const safeError = redactSensitiveText(rawMsg, [
          accessToken,
          recipientNumber,
          rawRecipient,
          phoneNumberId,
        ]);
        throw new Error(`WhatsApp Cloud API error: ${safeError}`);
      }

      const firstMessage =
        isRecord(responseData) &&
        Array.isArray(responseData.messages) &&
        isRecord(responseData.messages[0])
          ? responseData.messages[0]
          : null;

      const messageId =
        firstMessage && typeof firstMessage.id === 'string' ? firstMessage.id : null;
      const messageStatus =
        firstMessage && typeof firstMessage.message_status === 'string'
          ? firstMessage.message_status
          : 'accepted';

      if (!messageId) {
        throw new Error('WhatsApp Cloud API response missing messages[0].id');
      }

      if (messageStatus === 'failed' || messageStatus === 'rejected') {
        throw new Error(`WhatsApp Cloud API message status: ${messageStatus}`);
      }

      console.log(
        JSON.stringify({
          event: 'whatsapp_api_accepted',
          ipoId: payload.ipoId,
          status: 'SENT',
          messageId,
          messageStatus,
        }),
      );

      return {
        status: 'SENT',
        messageId,
        messageStatus,
        sentAt,
        previewText,
      };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : 'WhatsApp delivery error';
      const safeMessage = redactSensitiveText(rawMessage, [
        accessToken,
        recipientNumber,
        rawRecipient,
        phoneNumberId,
      ]);
      console.error(
        JSON.stringify({
          event: 'whatsapp_delivery_failed',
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
