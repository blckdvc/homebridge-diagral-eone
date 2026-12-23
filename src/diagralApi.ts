import { createHmac } from 'node:crypto';
import { BASE_URL } from './settings';

export type DiagralStatus = 'OFF' | 'GROUP' | 'TEMPO_GROUP' | 'PRESENCE' | string;
export interface SystemStatus { status: DiagralStatus; activatedGroups: number[] }
export interface AlarmConfiguration {
  groups?: { index: number; name?: string }[];
  presenceGroup?: number[];
  partialGroup1?: number[];
  partialGroup2?: number[];
}
/** `url` is where Diagral sends its notifications. */
export interface WebhookSubscription { url: string }
export type SystemAction = 'start' | 'stop' | 'presence' | 'partial_start_1' | 'partial_start_2';

export class DiagralApiError extends Error {
  constructor(message: string, public readonly status?: number) { super(message); }
}

export interface DiagralCredentials {
  username?: string;
  password?: string;
  serialId: string;
  pinCode: string;
  apiKey?: string;
  secretKey?: string;
}

/** Signature as documented by the Diagral API: HMAC-SHA256(secret, `${ts}.${serial}.${apiKey}`). */
export function hmacSignature(ts: string, serial: string, apiKey: string, secret: string): string {
  return createHmac('sha256', secret).update(`${ts}.${serial}.${apiKey}`).digest('hex');
}

export class DiagralApi {
  constructor(private readonly c: DiagralCredentials, private readonly fetchImpl: typeof fetch = fetch) {}

  private async request<T>(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${BASE_URL}/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data: any = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* non JSON */ }
    if (!res.ok) {
      throw new DiagralApiError(`HTTP ${res.status} on ${method} ${path}: ${data?.detail ?? text.slice(0, 200)}`, res.status);
    }
    return data as T;
  }

  /** One-shot: creates an API key/secret from account credentials. Store them, do not log them. */
  async createApiKey(): Promise<{ apiKey: string; secretKey: string }> {
    if (!this.c.username || !this.c.password) throw new DiagralApiError('username/password required to create an API key');
    const login = await this.request<any>('POST', 'users/authenticate/login?vendor=DIAGRAL',
      {}, { username: this.c.username, password: this.c.password });
    const token = login.access_token ?? login.accessToken;
    if (!token) throw new DiagralApiError('login succeeded but no access token returned');
    const k = await this.request<any>('POST', 'users/api_key', { Authorization: `Bearer ${token}` }, { serial_id: this.c.serialId });
    const apiKey = k.api_key ?? k.apiKey;
    const secretKey = k.secret_key ?? k.secretKey;
    if (!apiKey || !secretKey) throw new DiagralApiError('API key creation returned no key/secret');
    return { apiKey, secretKey };
  }

  private signed(withPin = true): Record<string, string> {
    const { apiKey, secretKey, serialId, pinCode } = this.c;
    if (!apiKey || !secretKey) throw new DiagralApiError('API key/secret not configured');
    const ts = String(Math.floor(Date.now() / 1000));
    const h: Record<string, string> = {
      'X-HMAC': hmacSignature(ts, serialId, apiKey, secretKey),
      'X-TIMESTAMP': ts,
      'X-APIKEY': apiKey,
    };
    if (withPin) h['X-PIN-CODE'] = pinCode;
    return h;
  }

  getConfiguration(): Promise<AlarmConfiguration> {
    return this.request('GET', `systems/${this.c.serialId}/configurations`, this.signed(false));
  }
  /** The API answers in snake_case ({"status":"OFF","activated_groups":[]}). */
  private async statusCall(method: string, path: string, body?: unknown): Promise<SystemStatus> {
    const r = await this.request<any>(method, path, this.signed(), body);
    return { status: r.status, activatedGroups: r.activated_groups ?? r.activatedGroups ?? [] };
  }

  getStatus(): Promise<SystemStatus> {
    return this.statusCall('GET', `systems/${this.c.serialId}/status`);
  }
  action(a: SystemAction): Promise<SystemStatus> {
    return this.statusCall('POST', `systems/${this.c.serialId}/${a}`);
  }
  activateGroups(groups: number[]): Promise<SystemStatus> {
    return this.statusCall('POST', `systems/${this.c.serialId}/activate_group`, { groups });
  }
  disableGroups(groups: number[]): Promise<SystemStatus> {
    return this.statusCall('POST', `systems/${this.c.serialId}/disable_group`, { groups });
  }

  // ---- webhook subscription (one per alarm) ----
  private webhookPath(): string { return `webhooks/${this.c.serialId}/subscription`; }
  private webhookBody(url: string) {
    return { webhook_url: url, subscribe_to_anomaly: false, subscribe_to_alert: true, subscribe_to_state: true };
  }

  /** Returns undefined when the alarm has no subscription, which the API reports as an error. */
  async getWebhook(): Promise<WebhookSubscription | undefined> {
    try {
      const r = await this.request<any>('GET', this.webhookPath(), this.signed(false));
      const url = r?.webhook_url ?? r?.webhookUrl;
      return url ? { url } : undefined;
    } catch (e) {
      if (e instanceof DiagralApiError && (e.status === 404 || /no subscription/i.test(e.message))) return undefined;
      throw e;
    }
  }
  async createWebhook(url: string): Promise<void> {
    await this.request('POST', this.webhookPath(), this.signed(false), this.webhookBody(url));
  }
  async updateWebhook(url: string): Promise<void> {
    await this.request('PUT', this.webhookPath(), this.signed(false), this.webhookBody(url));
  }
  async deleteWebhook(): Promise<void> {
    await this.request('DELETE', this.webhookPath(), this.signed(false));
  }
}
