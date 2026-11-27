import test from 'node:test';
import assert from 'node:assert/strict';
import { createCloudgateClient } from '../src/index.js';

const appId = '12345678-1234-4234-8234-123456789abc';
const baseUrl = 'https://rainfin.example';
const appProxy = { tenancyName: 'rainfin', webAppId: appId };
const json = (body, status = 200) => Response.json(body, { status });

test('discovers sandbox and production proxy with anonymous settings and bearer-only workflows', async () => {
  for (const environment of ['sbx', 'prod']) {
    const calls = [];
    const client = createCloudgateClient({ baseUrl, environment, appProxy, apiKey: 'must-not-leak', apiSecret: 'must-not-leak',
      headers: { Authorization: 'Bearer user', 'x-api-key': 'also-remove', 'X-Timestamp': '0' },
      fetch: async (url, options) => { calls.push({ url, options }); return json(url.includes('/website?') ? { result: { gatewayProxy: { enabled: true } }, success: true } : { balance: 42 }); },
    });
    assert.deepEqual(await client.post('/account/balance', { id: 1 }), { balance: 42 });
    assert.equal(calls[0].url, `${baseUrl}/api/idp/rainfin/website?webAppId=${appId}&environment=${environment}`);
    assert.equal(new Headers(calls[0].options.headers).has('Authorization'), false);
    assert.equal(calls[0].options.credentials, 'omit');
    assert.equal(calls[1].url, `${baseUrl}/api/app-proxy/rainfin/${appId}/${environment}/account/balance`);
    const headers = new Headers(calls[1].options.headers);
    assert.equal(headers.get('Authorization'), 'Bearer user');
    for (const name of ['x-api-key', 'x-timestamp', 'x-authentication-signature']) assert.equal(headers.has(name), false);
    assert.equal(calls[1].options.redirect, 'error');
  }
});

test('older servers and disabled proxies keep direct routes', async () => {
  for (const settings of [{}, { gatewayProxy: { enabled: false } }]) {
    let route;
    const client = createCloudgateClient({ baseUrl, environment: 'sbx', appProxy,
      fetch: async url => url.includes('/website?') ? json(settings) : (route = url, json({ ok: true })) });
    await client.get('/account/wallet');
    assert.equal(route, `${baseUrl}/sbx/account/wallet`);
  }
});

test('failed or malformed discovery never falls back to a direct workflow; errors are not cached', async () => {
  for (const response of [() => json({}, 503), () => json({ gatewayProxy: {} }), () => json([]), () => { throw new Error('offline'); }]) {
    let calls = 0;
    const client = createCloudgateClient({ baseUrl, environment: 'sbx', appProxy, fetch: async url => {
      assert.match(url, /\/website\?/); calls++; return response();
    } });
    await assert.rejects(client.get('/account/balance'));
    await assert.rejects(client.get('/account/balance'));
    assert.equal(calls, 2);
  }
});

test('shares concurrent discovery, caches for 30 seconds, and separates environments', async t => {
  const now = Date.now; let time = now(); Date.now = () => time; t.after(() => { Date.now = now; });
  let environment = 'sbx', discoveries = 0;
  const client = createCloudgateClient({ baseUrl, environment, headers: { Authorization: 'Bearer user' },
    appProxy: { ...appProxy, resolveIdentity: async () => ({ webAppId: appId, environment }) },
    fetch: async url => { if (url.includes('/website?')) discoveries++; return json({ gatewayProxy: { enabled: true } }); },
  });
  await Promise.all([client.get('/a'), client.get('/b')]); assert.equal(discoveries, 1);
  await client.get('/c'); assert.equal(discoveries, 1);
  time += 30_001; await client.get('/c'); assert.equal(discoveries, 2);
  environment = 'prod'; await client.get('/c'); assert.equal(discoveries, 3);
});

test('explicit proxy URL needs no discovery, removes signing headers, and requires a bearer', async () => {
  let calls = 0;
  const client = createCloudgateClient({ baseUrl: `${baseUrl}/api/app-proxy/rainfin/${appId}`, environment: 'sbx',
    apiKey: 'key', apiSecret: 'secret', fetch: async url => { calls++; assert.match(url, /\/sbx\/account\/balance$/); return json({ ok: true }); } });
  assert.equal(client.signingEnabled, false);
  await assert.rejects(client.get('/account/balance'), { status: 401 }); assert.equal(calls, 0);
  await client.get('/account/balance', { headers: { Authorization: 'Bearer user' } }); assert.equal(calls, 1);
  await assert.rejects(client.get('/../../other', { headers: { Authorization: 'Bearer user' } })); assert.equal(calls, 1);
});

test('auth refresh retries once with new bearer and preserves a valid session on upstream refusal', async () => {
  let token = 'first', refreshes = 0, logouts = 0; const sent = [];
  const client = createCloudgateClient({ baseUrl, environment: 'sbx',
    auth: { ensureAccessToken: async () => token, authHeader: () => ({ Authorization: `Bearer ${token}` }),
      refresh: async () => { refreshes++; token = 'second'; return true; }, logout: () => logouts++ },
    fetch: async (url, options) => { sent.push(options.headers.Authorization); return json({}, 401); },
  });
  await assert.rejects(client.get('/account/balance'), { status: 401 });
  assert.deepEqual(sent, ['Bearer first', 'Bearer second']); assert.equal(refreshes, 1); assert.equal(logouts, 0);
});

test('invalid app identity is rejected before any workflow request', async () => {
  const client = createCloudgateClient({ baseUrl, environment: 'sbx', appProxy: { ...appProxy, webAppId: 'rainfin' },
    fetch: () => assert.fail('must not fetch') });
  await assert.rejects(client.get('/account/balance'), /web-app GUID/);
});
