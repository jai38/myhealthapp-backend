/**
 * Phase 8 D9: the server push sender. It is used only for the generic new-phone alert and never carries health
 * data. It is off unless EXPO_ACCESS_TOKEN is set; off, it sends nothing and logs nothing. It never logs a token,
 * a message or a response body: a failure is a fixed line with a count.
 */
export interface PushMessage {
  to: string;
  title: string;
  body: string;
  /** Ids and type codes only. */
  data?: Record<string, string>;
  channelId?: string;
}

export interface PushOutcome {
  /** Tokens Expo says are no longer registered: the caller removes them. */
  invalidTokens: string[];
  sent: number;
}

export interface PushSender {
  readonly enabled: boolean;
  send(messages: PushMessage[]): Promise<PushOutcome>;
}

export class DisabledPushSender implements PushSender {
  readonly enabled = false;
  async send(): Promise<PushOutcome> {
    return { invalidTokens: [], sent: 0 };
  }
}

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

export interface ExpoPushConfig {
  accessToken: string;
  fetchImpl?: typeof fetch;
  url?: string;
  timeoutMs?: number;
}

export class ExpoPushSender implements PushSender {
  readonly enabled = true;
  constructor(private readonly config: ExpoPushConfig) {}

  async send(messages: PushMessage[]): Promise<PushOutcome> {
    const outcome: PushOutcome = { invalidTokens: [], sent: 0 };
    if (messages.length === 0) return outcome;
    const fetchImpl = this.config.fetchImpl ?? fetch;
    // Expo takes up to 100 messages a request.
    for (let i = 0; i < messages.length; i += 100) {
      const batch = messages.slice(i, i + 100);
      try {
        const res = await fetchImpl(this.config.url ?? EXPO_PUSH_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.config.accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(batch.map((m) => ({ to: m.to, title: m.title, body: m.body, data: m.data ?? {}, channelId: m.channelId, priority: 'high', sound: 'default' }))),
          signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
        });
        if (!res.ok) {
          console.error(JSON.stringify({ level: 'warn', event: 'push_send_failed', status: res.status }));
          continue;
        }
        const body = (await res.json().catch(() => null)) as { data?: Array<{ status?: string; details?: { error?: string } }> } | null;
        (body?.data ?? []).forEach((ticket, idx) => {
          if (ticket?.status === 'ok') outcome.sent += 1;
          else if (ticket?.details?.error === 'DeviceNotRegistered' && batch[idx]) outcome.invalidTokens.push(batch[idx]!.to);
        });
      } catch {
        console.error(JSON.stringify({ level: 'warn', event: 'push_send_failed', status: 0 }));
      }
    }
    return outcome;
  }
}

export function pushSenderFromToken(accessToken: string | undefined, fetchImpl?: typeof fetch): PushSender {
  const token = accessToken?.trim();
  return token ? new ExpoPushSender({ accessToken: token, fetchImpl }) : new DisabledPushSender();
}

const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,200}\]$/;
export const isExpoPushToken = (value: unknown): value is string => typeof value === 'string' && EXPO_TOKEN.test(value);
