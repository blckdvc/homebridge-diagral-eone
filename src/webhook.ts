import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { WebhookSubscription } from './diagralApi';

const PATH_PREFIX = '/diagral/';
const MAX_BODY_BYTES = 16 * 1024;

/** Diagral codes (same list as hass-diagral): intrusion, confirmed intrusion, confirmed pre-alarm. */
const INTRUSION_CODES = new Set([1130, 1139, 1141]);
/** Arming and disarming (same list as pydiagral). */
const STATUS_CODES = new Set([1306, 1401, 1407, 3401, 3407]);

export type NotificationKind = 'intrusion' | 'status' | 'other';
export interface DiagralNotification { kind: NotificationKind; code: number; description: string }

/** Returns undefined when the body is not a Diagral notification. */
export function parseNotification(body: string): DiagralNotification | undefined {
  let data: any;
  try { data = JSON.parse(body); } catch { return undefined; }
  const raw = data?.alarm_code;
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const code = Number(raw);
  if (!Number.isInteger(code) || code <= 0) return undefined;
  const kind = INTRUSION_CODES.has(code) ? 'intrusion' : STATUS_CODES.has(code) ? 'status' : 'other';
  // Printable characters only: this text ends up in the log.
  const description = String(data.alarm_description ?? '').replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, ' ').slice(0, 100);
  return { kind, code, description };
}

/** Keeps only the origin of the public address. Returns undefined unless it is a valid HTTPS address. */
export function publicOrigin(value: unknown): string | undefined {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'https:' ? url.origin : undefined;
  } catch { return undefined; }
}

// ---- stored state ----------------------------------------------------------------------
/** `url` is the address last registered at Diagral, kept so that it can be replaced or removed later. */
export interface WebhookState { secret: string; url?: string }

export function loadState(file: string): WebhookState | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return /^[0-9a-f]{64}$/.test(s?.secret) ? { secret: s.secret, url: s.url } : undefined;
  } catch { return undefined; }
}

export function saveState(file: string, state: WebhookState): void {
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
}

export function newState(): WebhookState { return { secret: randomBytes(32).toString('hex') }; }

export function webhookUrl(origin: string, secret: string): string { return `${origin}${PATH_PREFIX}${secret}`; }

// ---- subscription ----------------------------------------------------------------------
export interface SubscriptionApi {
  getWebhook(): Promise<WebhookSubscription | undefined>;
  createWebhook(url: string): Promise<void>;
  updateWebhook(url: string): Promise<void>;
  deleteWebhook(): Promise<void>;
}

function originOf(url: string): string | undefined {
  try { return new URL(url).origin; } catch { return undefined; }
}

/**
 * Registers `url` at Diagral, which accepts a single subscription per alarm.
 * An address set by another tool is left alone unless `replace` is true: its origin is then returned as `conflict`.
 */
export async function subscribe(
  api: SubscriptionApi, url: string, previousUrl: string | undefined, replace: boolean,
): Promise<{ conflict?: string }> {
  const existing = await api.getWebhook();
  if (!existing) { await api.createWebhook(url); return {}; }
  const ours = existing.url === previousUrl || originOf(existing.url) === originOf(url);
  if (!ours && !replace) return { conflict: originOf(existing.url) ?? 'unknown address' };
  await api.updateWebhook(url);
  return {};
}

/** Removes the subscription only if it is still the one this plugin registered. */
export async function unsubscribe(api: SubscriptionApi, ownUrl: string): Promise<void> {
  if ((await api.getWebhook())?.url === ownUrl) await api.deleteWebhook();
}

// ---- receiver --------------------------------------------------------------------------
/** Local HTTP server behind the user's tunnel. It only listens on the loopback interface. */
export class WebhookReceiver {
  private readonly server: Server;
  private readonly expected: Buffer;

  constructor(secret: string, private readonly onNotification: (n: DiagralNotification) => void,
    private readonly onUnknown: () => void = () => { /* ignored */ }) {
    this.expected = this.digest(PATH_PREFIX + secret);
    this.server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, (req, res) => this.handle(req, res));
    this.server.maxConnections = 50;
  }

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private digest(s: string): Buffer { return createHash('sha256').update(s).digest(); }

  private reply(res: ServerResponse, status: number): void {
    res.writeHead(status, { Connection: 'close' });
    res.end();
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const path = (req.url ?? '').split('?')[0];
    // Same answer for a wrong path and a wrong method: nothing reveals that the address exists.
    if (!timingSafeEqual(this.digest(path), this.expected) || req.method !== 'POST') {
      this.reply(res, 404);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('error', () => { /* connection dropped by the sender */ });
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else if (!res.headersSent) this.reply(res, 413);
    });
    req.on('end', () => {
      if (res.headersSent) return;
      const n = parseNotification(Buffer.concat(chunks).toString('utf8'));
      // Diagral checks the address with a test message before accepting the subscription, and refuses it on an error.
      this.reply(res, 200);
      if (n) this.onNotification(n);
      else this.onUnknown();
    });
  }
}
