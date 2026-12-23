import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { decide, readAccessKeys, readEnforceMode, routeLevel, levelFromAuthorization } from '../src/access.js';

const ENV = {
  PIVOICE_KEY_VIEW: 'key-view',
  PIVOICE_KEY_CONTENT_CREATION: 'key-content',
  PIVOICE_KEY_OPERATE: 'key-operate',
  PIVOICE_KEY_SETUP: 'key-setup',
  PIVOICE_KEY_ADMIN: 'key-admin',
};

const stubService = { status: () => ({ ok: true }), pollCompleted() {} };

async function start(mode, token = 'legacy-token') {
  const access = { mode, keys: readAccessKeys(ENV) };
  const server = createServer({ service: stubService, store: {}, token, access });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}

const auth = (key) => ({ authorization: `Bearer ${key}` });

test('pivoice access: flag, keys, classes', () => {
  assert.equal(readEnforceMode({}), 'off');
  assert.equal(readEnforceMode({ PIVOICE_ACCESS_ENFORCE: 'ON' }), 'on');
  const keys = readAccessKeys(ENV);
  assert.equal(levelFromAuthorization('Bearer key-operate', keys), 'operate');
  assert.equal(routeLevel('POST', '/api/v1/capture/start'), 'operate');
  assert.equal(routeLevel('GET', '/api/v1/status'), 'view');
  assert.equal(routeLevel('PUT', '/api/v1/config'), 'setup');
  assert.equal(decide('PUT', '/api/v1/config', 'Bearer key-operate', keys).status, 403);
});

test('pivoice access off: legacy token still required, level keys ignored', async (t) => {
  const s = await start('off');
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/v1/status`)).status, 401);
  assert.equal((await fetch(`${s.base}/api/v1/status`, { headers: auth('legacy-token') })).status, 200);
  assert.equal((await fetch(`${s.base}/api/v1/status`, { headers: auth('key-view') })).status, 401);
});

test('pivoice access log: legacy token still decides; refusals only logged', async (t) => {
  const s = await start('log');
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/v1/status`, { headers: auth('key-view') })).status, 401);
  assert.equal((await fetch(`${s.base}/api/v1/status`, { headers: auth('legacy-token') })).status, 200);
});

test('pivoice access on: levels enforced, legacy token refused, health open', async (t) => {
  const s = await start('on');
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/health`)).status, 200);
  assert.equal((await fetch(`${s.base}/api/v1/status`)).status, 401);
  assert.equal((await fetch(`${s.base}/api/v1/status`, { headers: auth('legacy-token') })).status, 401);
  assert.equal((await fetch(`${s.base}/api/v1/status`, { headers: auth('key-view') })).status, 200);
  assert.equal((await fetch(`${s.base}/api/v1/config`, { method: 'PUT', headers: auth('key-operate'), body: '{}' })).status, 403);
  const ok = await fetch(`${s.base}/api/v1/config`, { method: 'PUT', headers: auth('key-setup'), body: '{}' });
  assert.notEqual(ok.status, 401);
  assert.notEqual(ok.status, 403);
});
