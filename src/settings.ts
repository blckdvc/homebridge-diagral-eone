export const PLATFORM_NAME = 'DiagralEOne';
export const PLUGIN_NAME = '@blckdvc/homebridge-diagral-eone';
export const BASE_URL = 'https://appv3.tt-monitor.com/emerald/v1';

export const POLL_MIN_SECONDS = 15;
export const POLL_MAX_SECONDS = 3600;
export const POLL_DEFAULT_SECONDS = 60;

export const WEBHOOK_DEFAULT_PORT = 18581;

/** Local webhook port, or undefined when the configured value is not usable. */
export function webhookPort(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return WEBHOOK_DEFAULT_PORT;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : undefined;
}

/**
 * Polling interval in seconds, clamped to [15, 3600].
 * The upper bound also keeps setInterval below its 2^31-1 ms limit, beyond which Node fires it immediately and continuously.
 */
export function pollSeconds(value: unknown): number {
  const n = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(n)) return POLL_DEFAULT_SECONDS;
  return Math.min(POLL_MAX_SECONDS, Math.max(POLL_MIN_SECONDS, Math.round(n)));
}
