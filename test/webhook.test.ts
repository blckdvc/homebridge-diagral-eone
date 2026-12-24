import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HomebridgeAPI } from 'homebridge/lib/api';
import { DiagralApi, DiagralApiError } from '../src/diagralApi';
import { DiagralPlatform } from '../src/platform';
import { webhookPort } from '../src/settings';
import { WebhookReceiver, parseNotification, publicOrigin, subscribe, unsubscribe } from '../src/webhook';

const SERIAL = '12345678901234';
const ORIGIN = 'https://pi.example.ts.net';
const realFetch = globalThis.fetch;

test('notifications are classified by code, sent as text or number', () => {
  for (const code of ['1130', 1139, '1141']) assert.equal(parseNotification(JSON.stringify({ alarm_code: code }))?.kind, 'intrusion');
  assert.equal(parseNotification('{"alarm_code":"3401"}')?.kind, 'status');
  assert.equal(parseNotification('{"alarm_code":"1301"}')?.kind, 'other');
  for (const bad of ['', 'null', '[]', '{}', '{"alarm_code":""}', '{"alarm_code":"x"}', '{"alarm_code":{}}']) {
    assert.equal(parseNotification(bad), undefined);
  }
  assert.equal(parseNotification('{"alarm_code":1130,"alarm_description":"a\\nb"}')?.description, 'a b');
});

test('settings: only an HTTPS address and an unprivileged port are accepted', () => {
  assert.equal(publicOrigin(` ${ORIGIN}/ `), ORIGIN);
  for (const bad of [undefined, '', 'pi.example.ts.net', 'http://pi.example.ts.net']) assert.equal(publicOrigin(bad), undefined);
  assert.equal(webhookPort(undefined), 18581);
  assert.equal(webhookPort(2000), 2000);
  for (const bad of [80, 70000, 'abc', 2000.5]) assert.equal(webhookPort(bad), undefined);
});

test('the receiver only accepts a POST on the secret path', async () => {
  const seen: number[] = [];
  const r = new WebhookReceiver('s3cret', (n) => seen.push(n.code));
  const base = `http://127.0.0.1:${await r.listen(0)}`;
  const send = async (path: string, method = 'POST', body?: string) => (await realFetch(base + path, { method, body })).status;
  try {
    const body = '{"alarm_code":"1130"}';
    assert.equal(await send('/', 'POST', body), 404);
    assert.equal(await send('/diagral/wrong', 'POST', body), 404);
    assert.equal(await send('/diagral/s3cret', 'GET'), 404);
    // Whatever the test message Diagral sends to check the address, it must be accepted.
    for (const check of [undefined, '', '{}', 'nope']) assert.equal(await send('/diagral/s3cret', 'POST', check), 200);
    assert.equal(await send('/diagral/s3cret', 'POST', 'x'.repeat(20_000)), 413);
    assert.deepEqual(seen, []);
    assert.equal(await send('/diagral/s3cret', 'POST', body), 200);
    assert.deepEqual(seen, [1130]);
  } finally { r.close(); }
});

function fakeSubscriptions(url?: string) {
  const calls: string[] = [];
  return {
    calls,
    getWebhook: async () => (url ? { url } : undefined),
    createWebhook: async () => { calls.push('create'); },
    updateWebhook: async () => { calls.push('update'); },
    deleteWebhook: async () => { calls.push('delete'); },
  };
}

test('a subscription made by another tool is never replaced without consent', async () => {
  const mine = `${ORIGIN}/diagral/new`;
  const other = 'https://ha.example.com/api/webhook/x';
  const run = async (existing: string | undefined, previous?: string, replace = false) => {
    const api = fakeSubscriptions(existing);
    return { ...(await subscribe(api, mine, previous, replace)), calls: api.calls };
  };
  assert.deepEqual(await run(undefined), { calls: ['create'] });
  assert.deepEqual(await run(other), { conflict: 'https://ha.example.com', calls: [] });
  assert.deepEqual(await run(other, undefined, true), { calls: ['update'] });
  assert.deepEqual(await run(`${ORIGIN}/diagral/old`), { calls: ['update'] });
  assert.deepEqual(await run('https://old.ts.net/diagral/a', 'https://old.ts.net/diagral/a'), { calls: ['update'] });

  const foreign = fakeSubscriptions(other);
  await unsubscribe(foreign, mine);
  assert.deepEqual(foreign.calls, []);
  const own = fakeSubscriptions(mine);
  await unsubscribe(own, mine);
  assert.deepEqual(own.calls, ['delete']);
});

test('API: a missing subscription is not an error, other failures are', async () => {
  const api = (status: number, detail: string) => new DiagralApi({ serialId: SERIAL, pinCode: '0', apiKey: 'k', secretKey: 's' },
    (async () => new Response(JSON.stringify({ detail }), { status })) as typeof fetch);
  assert.equal(await api(400, `There is no subscription for ${SERIAL}`).getWebhook(), undefined);
  await assert.rejects(api(500, 'oops').getWebhook(), DiagralApiError);
});

// ---- whole plugin, with a simulated Diagral cloud ----------------------------------------
async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as any; s.close(() => resolve(port)); });
  });
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail('timed out');
}

test('an intrusion is shown until the alarm is disarmed, even after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'diagral-'));
  const port = await freePort();
  const cloud = { status: 'GROUP', webhook: undefined as string | undefined, webhookFails: false };
  const calls: string[] = [];
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
    if (url.endsWith('/configurations')) return json({ groups: [{ index: 1 }] });
    if (url.endsWith('/subscription')) {
      calls.push(init.method);
      if (cloud.webhookFails) return json({ detail: 'forbidden' }, 403);
      if (init.method === 'GET' && !cloud.webhook) return json({ detail: `There is no subscription for ${SERIAL}` }, 400);
      if (init.method === 'DELETE') cloud.webhook = undefined;
      else if (init.method !== 'GET') {
        // Like the real cloud: the address is called first, and refused unless it answers 200.
        const target = JSON.parse(init.body).webhook_url;
        const { status } = await realFetch(`http://127.0.0.1:${port}${new URL(target).pathname}`, { method: 'POST', body: '{}' });
        if (status !== 200) return json({ detail: `Webhook endpoint answered ${status}` }, 422);
        cloud.webhook = target;
      }
      return json({ webhook_url: cloud.webhook });
    }
    if (url.endsWith('/stop')) cloud.status = 'OFF';
    return json({ status: cloud.status, activated_groups: cloud.status === 'OFF' ? [] : [1] });
  }) as typeof fetch;

  const logs: string[] = [];
  const add = (...a: unknown[]) => { logs.push(a.join(' ')); };
  const log = Object.assign(add, { info: add, warn: add, error: add, debug: add, log: add, success: add }) as any;
  let accessory: any;
  const running: HomebridgeAPI[] = [];
  const launch = (extra: object) => {
    const hb = new HomebridgeAPI();
    running.push(hb);
    (hb as any).user = { storagePath: () => dir };
    (hb as any).registerPlatformAccessories = (_p: string, _n: string, [a]: any[]) => { accessory = a; };
    (hb as any).updatePlatformAccessories = () => {};
    const config = { platform: 'DiagralEOne', serialId: SERIAL, pinCode: '1234', apiKey: 'k', secretKey: 's', ...extra };
    const p: any = new DiagralPlatform(log, config as any, hb);
    if (accessory) p.configureAccessory(accessory);
    hb.emit('didFinishLaunching');
    return p;
  };
  const enabled = { webhookEnabled: true, webhookUrl: ORIGIN, webhookPort: port };
  const { Characteristic: C } = new HomebridgeAPI().hap;
  const S = C.SecuritySystemCurrentState;
  const send = (code: string) => realFetch(`http://127.0.0.1:${port}${new URL(cloud.webhook!).pathname}`,
    { method: 'POST', body: JSON.stringify({ alarm_code: code }) });

  try {
    // Off by default: Diagral's subscriptions are not even read.
    let p = launch({});
    await until(() => p.timer);
    assert.equal(p.lastCurrent, S.AWAY_ARM);
    assert.deepEqual(calls, []);
    running.at(-1)!.emit('shutdown');

    p = launch(enabled);
    await until(() => cloud.webhook !== undefined && logs.some((l) => l.includes('will notify')));
    const stateFile = join(dir, 'diagral-eone-webhook.json');
    const { secret } = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(cloud.webhook, `${ORIGIN}/diagral/${secret}`);
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);

    assert.equal((await send('1130')).status, 200);
    assert.equal(p.lastCurrent, S.ALARM_TRIGGERED);
    await p.refresh();
    assert.equal(p.lastCurrent, S.ALARM_TRIGGERED, 'polling must not hide the alert');
    running.at(-1)!.emit('shutdown');

    p = launch(enabled);
    await until(() => p.receiver && p.lastCurrent !== undefined);
    assert.equal(p.lastCurrent, S.ALARM_TRIGGERED, 'still shown after a restart');
    await p.onSetTarget(C.SecuritySystemTargetState.DISARM);
    assert.equal(p.lastCurrent, S.DISARMED);

    // Armed from the Diagral app: shown without waiting for the next poll, and no longer triggered.
    cloud.status = 'GROUP';
    await send('3401');
    await until(() => p.lastCurrent === S.AWAY_ARM);
    running.at(-1)!.emit('shutdown');

    // A refused subscription must not stop the rest of the plugin.
    cloud.webhookFails = true;
    p = launch(enabled);
    await until(() => logs.some((l) => l.includes('subscription failed')));
    assert.ok(p.api_ && p.timer);
    cloud.webhookFails = false;
    running.at(-1)!.emit('shutdown');

    // Option turned off: the subscription is removed.
    p = launch({});
    await until(() => logs.some((l) => l.includes('subscription was removed')));
    assert.equal(cloud.webhook, undefined);
    assert.ok(!logs.some((l) => l.includes(secret)), 'the secret path is never logged');
  } finally {
    globalThis.fetch = realFetch;
    for (const hb of running) hb.emit('shutdown');
  }
});
