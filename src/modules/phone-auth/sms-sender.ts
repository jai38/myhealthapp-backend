/**
 * Sends one-time codes by SMS, the backup when WhatsApp can't deliver (S01/S02 v1.2).
 * Nothing here logs; errors carry no phone number or code. Tests use MemorySmsSender, never a provider.
 */
export interface SmsSendResult {
  providerMessageId?: string;
}

export interface SmsSender {
  readonly enabled: boolean;
  sendCode(phoneE164: string, code: string): Promise<SmsSendResult>;
}

export class SmsSendError extends Error {
  constructor() {
    super('SMS send failed');
    this.name = 'SmsSendError';
  }
}

/** The text of the sign-in SMS. Generic on purpose: no health data (rule 8). It must match the DLT template. */
export function smsCodeText(code: string): string {
  return `Your Ayoreni code is ${code}. Don’t share it with anyone.`;
}

/** SMS is off: no provider is set. */
export class DisabledSmsSender implements SmsSender {
  readonly enabled = false;
  async sendCode(): Promise<SmsSendResult> {
    throw new SmsSendError();
  }
}

/** Local and tests only; validateProductionConfig refuses it in production. */
export class MemorySmsSender implements SmsSender {
  readonly enabled = true;
  readonly sent: Array<{ phoneE164: string; code: string; text: string }> = [];
  failNextSend = false;

  async sendCode(phoneE164: string, code: string): Promise<SmsSendResult> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new SmsSendError();
    }
    this.sent.push({ phoneE164, code, text: smsCodeText(code) });
    return { providerMessageId: `sms.memory.${this.sent.length}` };
  }

  lastCodeFor(phoneE164: string): string | undefined {
    return [...this.sent].reverse().find((m) => m.phoneE164 === phoneE164)?.code;
  }
}

export interface ProviderSmsConfig {
  /** SMS_PROVIDER: the provider the owner chose (owner task O1). */
  provider: string;
  /** SMS_SENDER_ID: the registered sender id (the DLT header for Indian numbers). */
  senderId?: string;
  /** SMS_DLT_ENTITY_ID and SMS_DLT_TEMPLATE_ID: the DLT registration for Indian numbers. */
  dltEntityId?: string;
  dltTemplateId?: string;
  /** SMS_PROVIDER_API_KEY and SMS_PROVIDER_API_SECRET, from Parameter Store. Never logged. */
  apiKey?: string;
  apiSecret?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Skeleton for the real provider. The provider is not chosen yet (owner task O1), so this builds the
 * message and the registration fields it will need but makes no network call: it fails closed with
 * SmsSendError, and the request is marked FAILED. Replace `deliver` with the provider's API when O1
 * is done; validateProductionConfig already insists that the settings below are present.
 */
export class ProviderSmsSender implements SmsSender {
  readonly enabled = true;
  constructor(private readonly config: ProviderSmsConfig) {}

  async sendCode(phoneE164: string, code: string): Promise<SmsSendResult> {
    return this.deliver({
      to: phoneE164,
      text: smsCodeText(code),
      senderId: this.config.senderId,
      dltEntityId: this.config.dltEntityId,
      dltTemplateId: this.config.dltTemplateId,
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async deliver(_message: {
    to: string;
    text: string;
    senderId?: string;
    dltEntityId?: string;
    dltTemplateId?: string;
  }): Promise<SmsSendResult> {
    // Provider call goes here (use this.config.apiKey / apiSecret and this.config.fetchImpl ?? fetch).
    throw new SmsSendError();
  }
}
