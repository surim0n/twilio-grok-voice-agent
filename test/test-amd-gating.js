#!/usr/bin/env node
'use strict';

// AMD callback gating and idempotency: unknown SIDs create no record, amd:false calls and ended calls are no-ops,
// duplicate machine_end results act once, and "left a message" waits for the Twilio playback mark.
// Twilio is a stub; fake numbers only; no calls are placed.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
process.env.TWILIO_AUTH_TOKEN = 'test-auth-token-not-real';
delete process.env.ENABLE_AMD;
delete process.env.VOICE_PROVIDER;
delete process.env.AUTO_HANGUP;

const http = require('http');
const fs = require('fs');
const path = require('path');
const querystring = require('querystring');
const twilio = require('twilio');
const srv = require('../src/server.js');

const OTHER = '+15005550001';

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(port, method, p, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const form = extraHeaders && /urlencoded/.test(extraHeaders['content-type'] || '');
    const data = body ? (form ? querystring.stringify(body) : JSON.stringify(body)) : '';
    const req = http.request({
      host: '127.0.0.1', port, method, path: p,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: `Bearer ${process.env.BRIDGE_API_KEY}`, ...(extraHeaders || {}) },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw || 'null'); } catch { /* not json */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function signedPost(port, p, params) {
  const sig = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, `https://${process.env.PUBLIC_HOST}${p}`, params);
  return request(port, 'POST', p, params, { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig });
}

function fakeLive(session) {
  const toProvider = [];
  const toTwilio = [];
  session.grokWs = { readyState: 1, send: (m) => toProvider.push(JSON.parse(m)), close() {} };
  session.twilioWs = { readyState: 1, send: (m) => toTwilio.push(JSON.parse(m)), close() {} };
  session.streamSid = 'MZamd';
  return { toProvider, toTwilio };
}

(async () => {
  let n = 0;
  const updates = [];
  const calls = Object.assign((sid) => ({ update: async (p) => { updates.push({ sid, p }); return {}; } }), {
    create: async () => { n += 1; return { sid: `CA${String(n).padStart(32, '0')}`, status: 'queued' }; },
  });
  srv.setTwilioClientForTests({ calls });
  const server = http.createServer(srv.app);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  const session = (id) => srv.sessionsByCallSid.get(id);
  const amdEvents = (id) => (srv.callRecord(id).events || []).filter((e) => e.type === 'status' && e.status === 'amd');

  try {
    // ── Unknown call SID: no record ──
    const unknown = `CA${'f'.repeat(32)}`;
    const r0 = await signedPost(port, '/twilio/amd', { CallSid: unknown, AnsweredBy: 'machine_end_beep' });
    const file = path.join(process.env.DATA_DIR || '/data', 'calls', `${unknown}.json`);
    await sleep(50);
    check(r0.status === 204 && srv.callRecord(unknown) === null && !fs.existsSync(file), 'unknown SID -> 2xx, no record created');
    check(srv.applyAmdResult(unknown, 'fax').action === 'ignored_unknown' && !updates.some((u) => u.sid === unknown), 'unknown SID -> no hangup');

    // ── amd:false call: no-op ──
    const off = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Get through the menu', amd: false });
    fakeLive(session(off.json.call_id));
    const r1 = await signedPost(port, '/twilio/amd', { CallSid: off.json.call_id, AnsweredBy: 'machine_end_beep' });
    const offRec = srv.callRecord(off.json.call_id);
    check(r1.status === 204 && !offRec.answeredBy && !offRec.outcome && amdEvents(off.json.call_id).length === 0, 'amd:false call -> callback is a no-op');
    check(!updates.some((u) => u.sid === off.json.call_id) && !session(off.json.call_id).voicemailLeaving, 'amd:false call -> no hangup, no message');
    // Same with only the record (no live session): the record's amd:false gates it.
    srv.sessionsByCallSid.delete(off.json.call_id);
    srv.pendingByCallSid.delete(off.json.call_id);
    check(srv.applyAmdResult(off.json.call_id, 'fax').action === 'ignored_amd_off', 'amd:false on the record alone also gates');
    // Legacy record without the amd field counts as enabled.
    const legacy = `CA${'e'.repeat(32)}`;
    srv.upsertRecord(legacy, { direction: 'outbound', status: 'in-progress' });
    check(srv.applyAmdResult(legacy, 'human').action === 'none' && srv.callRecord(legacy).answeredBy === 'human', 'record without amd field -> treated as enabled');

    // ── Terminal call: no-op ──
    const t = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    await signedPost(port, '/twilio/status', { CallSid: t.json.call_id, CallStatus: 'completed' });
    const before = updates.length;
    const rt = srv.applyAmdResult(t.json.call_id, 'machine_end_beep');
    check(rt.action === 'ignored_ended' && updates.length === before && amdEvents(t.json.call_id).length === 0, 'ended call -> late callback is a no-op');

    // ── Duplicate machine_end: one message, one timer ──
    const vm = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', voicemail_message: 'Hi, this is a test message, please call back.' });
    const vs = session(vm.json.call_id);
    const { toProvider, toTwilio } = fakeLive(vs);
    await signedPost(port, '/twilio/amd', { CallSid: vm.json.call_id, AnsweredBy: 'machine_end_beep' });
    const timer1 = vs.voicemailHangupTimer;
    await signedPost(port, '/twilio/amd', { CallSid: vm.json.call_id, AnsweredBy: 'machine_end_beep' });
    const late = srv.applyAmdResult(vm.json.call_id, 'machine_end_silence');
    await sleep(200);
    const notes = toProvider.filter((m) => m.type === 'conversation.item.create' && m.item.role === 'system' && /reached voicemail/.test(m.item.content[0].text));
    check(notes.length === 1 && toProvider.filter((m) => m.type === 'response.create').length === 1, 'duplicate machine_end -> one voicemail message');
    check(vs.voicemailHangupTimer === timer1 && late.action === 'duplicate', 'duplicate / late result -> no second timer');
    check(amdEvents(vm.json.call_id).length === 1 && srv.callRecord(vm.json.call_id).amd_action === 'leave_message', 'classification recorded once, action stored');

    // ── leave_message: "requested" until the playback mark echoes ──
    let rec = srv.callRecord(vm.json.call_id);
    check(rec.outcome.outcome === 'voicemail' && rec.outcome.voicemail_message === 'requested' && /message requested/.test(rec.outcome.summary), 'outcome says message requested, not left');
    check(rec.voicemail_message === 'requested' && !rec.voicemail_left_at, 'record: voicemail_message requested');
    // Message audio plays, the response ends: still not left until Twilio echoes the mark.
    srv.handleGrokEvent(vs, { type: 'response.created' });
    srv.handleGrokEvent(vs, { type: 'response.output_audio.delta', item_id: 'vm1', delta: Buffer.alloc(3200, 0x55).toString('base64') });
    srv.handleGrokEvent(vs, { type: 'response.done' });
    const mark = vs.voicemailMark;
    rec = srv.callRecord(vm.json.call_id);
    check(mark && toTwilio.some((m) => m.event === 'mark' && m.mark.name === mark), 'final playback mark sent after the message');
    check(rec.outcome.voicemail_message === 'requested', 'response.done alone does not mark the message left');
    srv.handleTwilioMessage(vs, JSON.stringify({ event: 'mark', mark: { name: mark } }));
    rec = srv.callRecord(vm.json.call_id);
    check(rec.outcome.voicemail_message === 'left' && /left a message/.test(rec.outcome.summary) && rec.voicemail_left_at, 'mark echoed -> "left a message"');
    check((rec.events || []).some((e) => e.type === 'status' && e.status === 'voicemail_left'), 'voicemail_left status event');
    clearTimeout(vs.voicemailHangupTimer);
    clearTimeout(vs.autoHangupTimer);

    // ── Message cut by a clear: its echoed mark does not count ──
    const vc = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    const vcs = session(vc.json.call_id);
    fakeLive(vcs);
    srv.applyAmdResult(vc.json.call_id, 'machine_end_other');
    await sleep(10); // message audio arrives after the voicemail note
    srv.handleGrokEvent(vcs, { type: 'response.output_audio.delta', item_id: 'vm2', delta: Buffer.alloc(3200, 0x55).toString('base64') });
    srv.handleGrokEvent(vcs, { type: 'response.done' });
    const cutMark = vcs.voicemailMark;
    vcs.lastBargeInAt = 0;
    srv.cancelGrokResponse(vcs, 'test clear');
    srv.handleTwilioMessage(vcs, JSON.stringify({ event: 'mark', mark: { name: cutMark } }));
    check(cutMark && srv.callRecord(vc.json.call_id).outcome.voicemail_message === 'requested', 'cleared message mark -> not marked left');
    clearTimeout(vcs.voicemailHangupTimer);

    // ── Hangup acts once ──
    const fx = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', on_voicemail: 'hangup' });
    fakeLive(session(fx.json.call_id));
    srv.applyAmdResult(fx.json.call_id, 'machine_end_beep');
    await sleep(20);
    const hangups = () => updates.filter((u) => u.sid === fx.json.call_id && u.p.status === 'completed').length;
    const h1 = hangups();
    srv.applyAmdResult(fx.json.call_id, 'fax');
    await sleep(20);
    check(h1 === 1 && hangups() === 1, 'hangup acted on once; later results are no-ops');
  } finally {
    server.close();
  }

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('amd gating tests passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
