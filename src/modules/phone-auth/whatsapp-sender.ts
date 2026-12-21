import crypto from 'node:crypto';
/**
 * Sends one-time codes on WhatsApp. The Meta Cloud API is the chosen route (Phase 5 task 6).
 * Nothing here logs; errors carry no phone number or code.
 */
export interface WhatsAppSendResult {
  /** The provider's message id, matched later against delivery webhooks. */
  providerMessageId?: string;
}

/** DEACTIVATION_PURGE: a deactivated account will be removed. SECURITY_ALERT: a recovery code was replaced or the number changed. */
export type WhatsAppNoticeKind = 'DEACTIVATION_PURGE' | 'SECURITY_ALERT';

export interface WhatsAppSender {
  readonly enabled: boolean;
  sendCode(phoneE164: string, code: string): Promise<WhatsAppSendResult>;
  /**
   * EG-03: a fixed-text notice (an approved template with no variables), e.g. that a deactivated account will be removed.
   * Resolves only when WhatsApp accepted it; throws WhatsAppSendError when no notice template is configured or it failed.
   */
  sendNotice?(phoneE164: string, kind: WhatsAppNoticeKind): Promise<void>;
}

export class WhatsAppSendError extends Error {
  constructor(public readonly kind: 'UNAVAILABLE' | 'FAILED') {
    super(kind === 'UNAVAILABLE' ? 'Recipient is not reachable on WhatsApp' : 'WhatsApp send failed');
    this.name = 'WhatsAppSendError';
  }
}

/** Production before Meta approval: the code routes answer 503 OTP_UNAVAILABLE. */
export class DisabledWhatsAppSender implements WhatsAppSender {
  readonly enabled = false;
  async sendCode(): Promise<WhatsAppSendResult> {
    throw new WhatsAppSendError('FAILED');
  }
}

/** Local and tests only; validateProductionConfig refuses it in production. */
export class MemoryWhatsAppSender implements WhatsAppSender {
  readonly enabled = true;
  readonly sent: Array<{ phoneE164: string; code: string; providerMessageId: string }> = [];
  readonly notices: Array<{ phoneE164: string; kind: WhatsAppNoticeKind }> = [];
  failNextNotice = false;

  async sendNotice(phoneE164: string, kind: WhatsAppNoticeKind): Promise<void> {
    if (this.failNextNotice) {
      this.failNextNotice = false;
      throw new WhatsAppSendError('FAILED');
    }
    this.notices.push({ phoneE164, kind });
  }
  failNextSend = false;

  async sendCode(phoneE164: string, code: string): Promise<WhatsAppSendResult> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new WhatsAppSendError('FAILED');
    }
    // Unique across processes, like Meta's ids, so a reused test database never collides.
    const providerMessageId = `wamid.memory.${crypto.randomUUID()}`;
    this.sent.push({ phoneE164, code, providerMessageId });
    return { providerMessageId };
  }

  lastCodeFor(phoneE164: string): string | undefined {
    return [...this.sent].reverse().find((m) => m.phoneE164 === phoneE164)?.code;
  }
}

export interface MetaSenderConfig {
  token: string;
  phoneNumberId: string;
  templateName: string;
  templateLanguage: string;
  /** EG-03: the approved, variable-free template for account notices. Unset: sendNotice always fails (nothing is deleted unannounced). */
  noticeTemplateName?: string;
  /** The approved, variable-free template for the security alert (a recovery code replaced, or the number changed). Unset: the alert is skipped quietly. */
  securityAlertTemplateName?: string;
  graphApiVersion: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Meta Cloud API, authentication template with a copy-code button. The template body is fixed by
 * Meta ("{code} is your verification code."); the code goes in the body and in the button.
 */
export class MetaCloudWhatsAppSender implements WhatsAppSender {
  readonly enabled = true;
  constructor(private readonly config: MetaSenderConfig) {}

  async sendNotice(phoneE164: string, kind: WhatsAppNoticeKind): Promise<void> {
    const templateName = kind === 'SECURITY_ALERT' ? this.config.securityAlertTemplateName : this.config.noticeTemplateName;
    if (!templateName) throw new WhatsAppSendError('FAILED');
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const url = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(this.config.phoneNumberId)}/messages`;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: phoneE164.replace(/^\+/, ''),
          type: 'template',
          template: { name: templateName, language: { code: this.config.templateLanguage } },
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
      });
    } catch {
      throw new WhatsAppSendError('FAILED');
    }
    if (!response.ok) throw new WhatsAppSendError('FAILED');
  }

  async sendCode(phoneE164: string, code: string): Promise<WhatsAppSendResult> {
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const url = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(this.config.phoneNumberId)}/messages`;
    const body = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: phoneE164.replace(/^\+/, ''),
      type: 'template',
      template: {
        name: this.config.templateName,
        language: { code: this.config.templateLanguage },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: code }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
        ],
      },
    };

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
      });
    } catch {
      throw new WhatsAppSendError('FAILED');
    }

    let payload: any = undefined;
    try {
      payload = await response.json();
    } catch {
      // Treated as a failure below.
    }

    if (!response.ok) {
      // 131026: undeliverable, which includes "not on WhatsApp". Usually reported later by webhook.
      const code = payload?.error?.code;
      throw new WhatsAppSendError(code === 131026 ? 'UNAVAILABLE' : 'FAILED');
    }
    const id = payload?.messages?.[0]?.id;
    return { providerMessageId: typeof id === 'string' ? id : undefined };
  }
}

/** The sender the environment asks for. Shared by the API and the scheduled job (which sends the EG-03 notices). */
export function whatsappSenderFromConfig(cfg: {
  WHATSAPP_SENDER: 'disabled' | 'memory' | 'meta';
  META_WHATSAPP_TOKEN?: string;
  META_WHATSAPP_PHONE_NUMBER_ID?: string;
  META_WHATSAPP_TEMPLATE_NAME?: string;
  META_WHATSAPP_NOTICE_TEMPLATE_NAME?: string;
  META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME?: string;
  META_WHATSAPP_TEMPLATE_LANGUAGE: string;
  META_GRAPH_API_VERSION: string;
}): WhatsAppSender {
  if (cfg.WHATSAPP_SENDER === 'meta') {
    return new MetaCloudWhatsAppSender({
      token: cfg.META_WHATSAPP_TOKEN ?? '',
      phoneNumberId: cfg.META_WHATSAPP_PHONE_NUMBER_ID ?? '',
      templateName: cfg.META_WHATSAPP_TEMPLATE_NAME ?? '',
      ...(cfg.META_WHATSAPP_NOTICE_TEMPLATE_NAME ? { noticeTemplateName: cfg.META_WHATSAPP_NOTICE_TEMPLATE_NAME } : {}),
      ...(cfg.META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME ? { securityAlertTemplateName: cfg.META_WHATSAPP_SECURITY_ALERT_TEMPLATE_NAME } : {}),
      templateLanguage: cfg.META_WHATSAPP_TEMPLATE_LANGUAGE,
      graphApiVersion: cfg.META_GRAPH_API_VERSION,
    });
  }
  return cfg.WHATSAPP_SENDER === 'memory' ? new MemoryWhatsAppSender() : new DisabledWhatsAppSender();
}
