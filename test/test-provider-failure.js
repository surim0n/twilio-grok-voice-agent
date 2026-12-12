#!/usr/bin/env node
'use strict';

// Provider failure must never leave a paid call silent: no session ack, permanent errors (no retries), transient
// disconnects (reconnect, call continues), retry exhaustion (ended exactly once), failed response.done, and the REST
// hangup fallback. Mock provider WebSocket server and Twilio stub; no network, no real keys, fake numbers only.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
process.env.PROVIDER_SESSION_ACK_MS = '300';
delete process.env.VOICE_PROVIDER;
delete process.env.TWILIO_SAY_VOICE;
delete process.env.QUESTION_WEBHOOK_URL;

const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');
const srv = require('../src/server.js');

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(20);
  }
  return null;
}

const ACK = { type: 'session.updated', session: { type: 'realtime', audio: { output: { format: { type: 'audio/pcmu' }, voice: 'marin' } } } };

(async () => {
  // Mock realtime server. `mode` decides what each new connection does.
  let mode = 'ack';
  let upgrades = 0;
  const conns = [];
  const pHttp = http.createServer();
  const pWss = new WebSocket.Server({ noServer: true });
  pHttp.on('upgrade', (req, socket, head) => {
    upgrades += 1;
    if (mode === 'http401') {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    pWss.handleUpgrade(req, socket, head, (ws) => pWss.emit('connection', ws, req));
  });
  pWss.on('connection', (socket) => {
    const c = { socket, msgs: [], mode };
    conns.push(c);
    socket.on('message', (d) => {
      const m = JSON.parse(d.toString());
      c.msgs.push(m);
      if (m.type !== 'session.update') return;
      if (c.mode === 'ack' || c.mode === 'ack-then-drop') socket.send(JSON.stringify(ACK));
      if (c.mode === 'auth-error') {
        socket.send(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'Incorrect API key provided.' } }));
      }
      if (c.mode === 'ack-then-drop') setTimeout(() => socket.terminate(), 30);
    });
    if (c.mode === 'drop') setTimeout(() => socket.terminate(), 10);
  });
  await new Promise((r) => pHttp.listen(0, '127.0.0.1', r));
  srv.setGrokRealtimeUrlForTests(`ws://127.0.0.1:${pHttp.address().port}/v1/realtime`);

  const updates = [];
  let failTwiml = false;
  const calls = Object.assign((sid) => ({
    update: async (o) => {
      updates.push({ sid, ...o });
      if (o.twiml && failTwiml) throw new Error('Call is not in-progress');
      return {};
    },
  }), { create: async () => ({ sid: 'CAx', status: 'queued' }) });
  srv.setTwilioClientForTests({ calls });

  const sessions = [];
  function liveCall(provider = 'openai') {
    const callSid = `CA${crypto.randomBytes(16).toString('hex')}`;
    const session = srv.createSession({ callSid, goal: 'Ask about the order', style: 'agent', opener: 'Hi there.', provider });
    session.twilioWs = { readyState: 1, sent: [], send(s) { this.sent.push(JSON.parse(s)); }, close() {} };
    session.streamSid = 'MZprov';
    srv.upsertRecord(callSid, { direction: 'outbound', status: 'in-progress', provider, amd: true });
    sessions.push(session);
    return session;
  }
  const updatesFor = (s) => updates.filter((u) => u.sid === s.callSid);
  const fallback = (u) => u && typeof u.twiml === 'string' && /<Say[^>]*>Sorry, we(?:'|&apos;)re having a technical problem\. We(?:'|&apos;)ll call back shortly\.<\/Say><Hangup\/>/.test(u.twiml);

  try {
    check(srv.PROVIDER_SESSION_ACK_MS === 300, 'PROVIDER_SESSION_ACK_MS read from the environment');

    // ── 1. Provider never acknowledges the session ──
    mode = 'silent';
    const s1 = liveCall();
    srv.openGrokSession(s1);
    const u1 = await waitFor(() => updatesFor(s1)[0]);
    check(fallback(u1), 'no session ack -> live call updated with the Neural <Say> apology + <Hangup/>');
    check(u1 && /voice="Polly\.Matthew-Neural"/.test(u1.twiml), 'fallback uses the sayTwiml Neural voice');
    const r1 = srv.callRecord(s1.callSid);
    check(r1.outcome && r1.outcome.outcome === 'failed' && r1.outcome.source === 'provider_failed' && /no session acknowledgement/.test(r1.outcome.error), 'outcome failed, source provider_failed, short reason');
    check(r1.provider_failure && /no session acknowledgement/.test(r1.provider_failure.reason), 'record has provider_failure');
    check((r1.events || []).filter((e) => e.type === 'provider_failed').length === 1, 'one provider_failed event');
    check(s1.grokWs === null && s1.providerAckTimer === null, 'provider socket closed, ack timer cleared');
    check(!/sk-test/.test(JSON.stringify(r1)), 'no secret in the record');

    // ── 2. Permanent auth error over the socket: no retries ──
    mode = 'auth-error';
    upgrades = 0;
    const s2 = liveCall();
    srv.openGrokSession(s2);
    const u2 = await waitFor(() => updatesFor(s2)[0]);
    await sleep(600);
    check(fallback(u2), 'invalid_api_key error -> call ended with the fallback line');
    check(upgrades === 1 && !(s2.grokReconnects > 0), 'permanent error -> no reconnect attempts');
    check(srv.callRecord(s2.callSid).outcome.error === 'provider error invalid_api_key', 'reason names the error code only');

    // ── 2b. HTTP 401 on the WebSocket upgrade: no retries ──
    mode = 'http401';
    upgrades = 0;
    const s2b = liveCall();
    srv.openGrokSession(s2b);
    const u2b = await waitFor(() => updatesFor(s2b)[0]);
    await sleep(600);
    check(fallback(u2b) && upgrades === 1, 'HTTP 401 on connect -> ended at once, no retries');
    check(/HTTP 401/.test(srv.callRecord(s2b.callSid).outcome.error), 'reason: connect refused (HTTP 401)');

    // ── 3. Transient disconnect that recovers: call NOT ended ──
    mode = 'ack';
    const s3 = liveCall();
    srv.openGrokSession(s3);
    await waitFor(() => s3.providerSessionAcked);
    const first = conns[conns.length - 1];
    first.socket.terminate();
    const reconnected = await waitFor(() => conns.length && conns[conns.length - 1] !== first && s3.providerSessionAcked && s3.grokReconnects === 1 && conns[conns.length - 1]);
    await sleep(500);
    check(Boolean(reconnected), 'transient disconnect -> reconnects and the new session is acknowledged');
    check(updatesFor(s3).length === 0 && !s3.providerFailed && !srv.callRecord(s3.callSid).outcome, 'transient disconnect that recovers -> call not ended, no outcome');

    // ── 4. Retry budget exhausted: ended exactly once ──
    mode = 'ack-then-drop';
    const s4 = liveCall();
    srv.openGrokSession(s4);
    await waitFor(() => s4.providerFailed, 5000);
    await sleep(700);
    check(s4.grokReconnects === 4, 'three reconnects attempted, the fourth drop ends the call');
    check(updatesFor(s4).length === 1 && fallback(updatesFor(s4)[0]), 'retry exhaustion -> fallback TwiML sent exactly once');
    check(/3 reconnects failed/.test(srv.callRecord(s4.callSid).outcome.error), 'reason: reconnects exhausted');
    check((srv.callRecord(s4.callSid).events || []).filter((e) => e.type === 'provider_failed').length === 1, 'exactly one provider_failed event');
    srv.failProvider(s4, 'again');
    await sleep(50);
    check(updatesFor(s4).length === 1, 'failProvider is idempotent');

    // ── 5. response.done status failed ──
    mode = 'ack';
    const s5 = liveCall();
    srv.openGrokSession(s5);
    await waitFor(() => s5.providerSessionAcked);
    srv.handleProviderMessage(s5, { type: 'response.done', response: { status: 'failed', status_details: { type: 'failed', error: { type: 'server_error', code: 'server_error' } } } });
    await sleep(100);
    check(updatesFor(s5).length === 0 && !s5.providerFailed, 'failed response with a transient error -> call continues');
    srv.handleProviderMessage(s5, { type: 'response.done', response: { status: 'failed', status_details: { type: 'failed', error: { type: 'insufficient_quota', code: 'insufficient_quota' } } } });
    const u5 = await waitFor(() => updatesFor(s5)[0]);
    check(fallback(u5) && srv.callRecord(s5.callSid).outcome.error === 'provider error insufficient_quota', 'failed response with a permanent error -> provider failure');

    // ── 6. TwiML update fails -> REST hangup ──
    mode = 'silent';
    failTwiml = true;
    const s6 = liveCall();
    srv.openGrokSession(s6);
    await waitFor(() => updatesFor(s6).some((u) => u.status === 'completed'));
    const u6 = updatesFor(s6);
    check(u6.length === 2 && fallback(u6[0]) && u6[1].status === 'completed', 'fallback update rejected -> hung up via REST (status completed)');
    failTwiml = false;

    // ── 7. Classification units ──
    const fresh = { providerSessionAcked: true };
    check(srv.classifyProviderError(fresh, { type: 'invalid_request_error', code: 'model_not_found' }) === 'provider error model_not_found', 'model_not_found is permanent');
    check(srv.classifyProviderError(fresh, { type: 'invalid_request_error', param: 'session.voice', message: 'bad voice' }) !== '', 'invalid_request on session.* is permanent');
    check(srv.classifyProviderError(fresh, { type: 'invalid_request_error', message: 'Conversation item not found' }) === '', 'other invalid_request after ack is not fatal');
    check(srv.classifyProviderError(fresh, { type: 'server_error' }) === '', 'server_error is transient');
    check(srv.classifyProviderError({}, { message: 'session.update rejected' }) === '', 'untyped error is not fatal');
    check(srv.classifyProviderClose(1008, '') !== '' && srv.classifyProviderClose(1006, '') === '' && srv.classifyProviderClose(1000, 'Invalid API key') !== '', 'close classification');

    // ── 8. xAI uses the same path ──
    mode = 'silent';
    const s8 = liveCall('xai');
    srv.openGrokSession(s8);
    check(fallback(await waitFor(() => updatesFor(s8)[0])), 'xAI: no ack -> same fallback hangup');
  } finally {
    for (const s of sessions) {
      s.hangupApproved = true;
      try { if (s.grokWs) s.grokWs.close(); } catch { /* ignore */ }
      clearTimeout(s.providerAckTimer);
    }
    pWss.close();
    pHttp.close();
  }

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('provider failure tests passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
