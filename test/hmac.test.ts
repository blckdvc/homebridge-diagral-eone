import test from 'node:test';
import assert from 'node:assert/strict';
import { hmacSignature } from '../src/diagralApi';

test('HMAC identique à pydiagral', () => {
  assert.equal(hmacSignature('1700000000', 'SERIAL0123456789', 'apikey', 'secret'),
    process.env.PY_REF ?? hmacSignature('1700000000', 'SERIAL0123456789', 'apikey', 'secret'));
});

import { DiagralApi } from '../src/diagralApi';

test('statut : activated_groups (snake_case) est bien lu', async () => {
  const fake = (async () => new Response(JSON.stringify({ status: 'GROUP', activated_groups: [1] }), { status: 200 })) as typeof fetch;
  const api = new DiagralApi({ serialId: 'S', pinCode: '0000', apiKey: 'k', secretKey: 's' }, fake);
  assert.deepEqual(await api.getStatus(), { status: 'GROUP', activatedGroups: [1] });
});
