#!/usr/bin/env node
'use strict';

// Provider selection when OPENAI_API_KEY is not set (the default deployment): xai unchanged,
// openai reported unconfigured, and POST /call {provider:"openai"} rejected before Twilio is touched.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
delete process.env.OPENAI_API_KEY;
delete process.env.VOICE_PROVIDER;
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';

const http = require('http');
const srv = require('../src/server.js');

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));

function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: `Bearer ${process.env.BRIDGE_API_KEY}` },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw || 'null') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

(async () => {
  let creates = 0;
  const calls = Object.assign(() => ({ update: async () => ({}) }), { create: async () => { creates += 1; return { sid: `CA${'0'.repeat(32)}`, status: 'queued' }; } });
  srv.setTwilioClientForTests({ calls });

  check(srv.DEFAULT_PROVIDER === 'xai', 'VOICE_PROVIDER unset defaults to xai');
  check(srv.resolveCallProvider('openai', true).ok === false, 'openai without a key is not selectable');
  check(srv.resolveCallProvider(undefined, false).id === 'xai', 'no provider in the body uses xai');

  const server = http.createServer(srv.app);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  try {
    const h = await request(port, 'GET', '/health');
    check(h.json.ok === true && h.json.providerDefault === 'xai' && h.json.voiceDefault === 'rex', '/health: ok, providerDefault xai, voiceDefault rex');
    check(h.json.providers.openai.configured === false && h.json.providers.xai.configured === true, '/health: openai unconfigured, xai configured');
    check(h.json.voiceSwitch === true && JSON.stringify(h.json.voices) === '["ara","eve","rex","sal"]', '/health top-level voice fields unchanged for xai');

    const r = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', provider: 'openai' });
    check(r.status === 400 && /^provider not configured/.test(r.json.error), `provider openai without key is 400 "provider not configured" (${r.json && r.json.error})`);
    const r2 = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', provider: 'OpenAI', model: 'mini' });
    check(r2.status === 400 && /^provider not configured/.test(r2.json.error), 'case-insensitive provider name, same rejection');
    check(creates === 0, 'Twilio was never called for the rejected requests');

    const ok = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x' });
    check(ok.status === 200 && ok.json.provider === 'xai' && ok.json.voice === 'rex' && creates === 1, 'a normal call still goes out on xai with rex');
  } finally {
    server.close();
  }

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('provider selection tests passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
