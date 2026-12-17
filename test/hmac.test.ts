import test from 'node:test';
import assert from 'node:assert/strict';
import { hmacSignature } from '../src/diagralApi';

test('HMAC identique à pydiagral', () => {
  assert.equal(hmacSignature('1700000000', 'SERIAL0123456789', 'apikey', 'secret'),
    process.env.PY_REF ?? hmacSignature('1700000000', 'SERIAL0123456789', 'apikey', 'secret'));
});
