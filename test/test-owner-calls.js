#!/usr/bin/env node
'use strict';

// Owner awareness (OWNER_PHONE / callee_is_owner) and question routing in the system prompt.
// No live calls: Twilio is a stub and every number is a fake test number.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.OWNER_NAME = 'Alex Example';
process.env.AGENT_NAME = 'Robin';
process.env.OWNER_PHONE = '+1 (500) 555-0001'; // formatted on purpose: matching ignores formatting
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
process.env.TWILIO_AUTH_TOKEN = 'test-auth-token-not-real';
process.env.INBOUND_CALLS = '1';
delete process.env.VOICE_PROVIDER;
delete process.env.OUTBOUND_GREETING;
delete process.env.OPERATOR_LABEL;
delete process.env.SKIP_AI_DISCLOSURE;
delete process.env.INBOUND_GREETING;
delete process.env.INBOUND_INSTRUCTIONS;

const http = require('http');
const querystring = require('querystring');
const twilio = require('twilio');
const srv = require('../src/server.js');

const OWNER = '+15005550001';
const OTHER = '+15005550006';

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));

// ── Prompt: owner block per provider and style ──
const OWNER_HEADING = '## Who you are talking to';
const PASS_ALONG_RE = /pass (?:it|a message|anything|this) (?:on|along)|take a message|calling on Alex's behalf|on Alex Example's behalf/i;
for (const provider of ['xai', 'openai']) {
  for (const style of ['agent', 'support', 'custom', 'restaurant-book']) {
    const opener = style === 'agent' ? 'Hi there, this is Robin.' : '';
    const plain = srv.buildInstructions('Check the order', '', style, opener, undefined, provider, false);
    const owner = srv.buildInstructions('Check the order', '', style, opener, undefined, provider, true);
    const tag = `[${provider}/${style}]`;
    check(!plain.includes(OWNER_HEADING), `${tag} no owner block when calleeIsOwner is false`);
    check(owner.includes(OWNER_HEADING) && owner.includes('Alex Example, your boss'), `${tag} owner block with OWNER_NAME when calleeIsOwner is true`);
    check(owner.includes('Never offer to pass a message or note along to them'), `${tag} owner block forbids passing messages along`);
    const ownerWithoutBlock = owner.replace(/## Who you are talking to\n[^\n]*/, '');
    check(!PASS_ALONG_RE.test(ownerWithoutBlock), `${tag} owner prompt has no pass-it-on / take-a-message / on-behalf invitation`);
    check(owner.includes('Robin, Alex\'s assistant'), `${tag} persona intro unchanged for the owner`);
    check(/Never say or hint that you are an AI/.test(owner), `${tag} AI rule unchanged for the owner`);
    for (const [label, text] of [['plain', plain], ['owner', owner]]) {
      check(
        text.includes('## When you cannot do or know something yourself') && /never refuse and never say you cannot/.test(text) && /call ask_assistant with a clear, self-contained question/.test(text),
        `${tag} ${label}: routing rules point to ask_assistant for things it cannot do or know`
      );
    }
    check(/Never share or commit to prices|on Alex's behalf/.test(plain) || style !== 'agent', `${tag} non-owner prompt keeps the usual rules`);
  }
}
const agentPlain = srv.buildInstructions('x', '', 'agent', 'Hi', undefined, 'xai', false);
check(agentPlain.includes("Never share or commit to prices, bookings, payments"), 'approval rule for prices/bookings/personal details intact');
check(/say you will pass it on/.test(agentPlain), 'non-owner calls may still say they will pass it on (after asking)');
check(/transfer_to_owner/.test(agentPlain), 'non-owner agent prompt still offers transfer_to_owner');
check(!/transfer_to_owner/.test(srv.buildInstructions('x', '', 'agent', 'Hi', undefined, 'xai', true)), 'owner prompt does not offer a transfer to the owner');
check(/requests? or information you cannot handle on your own/.test(srv.ASK_ASSISTANT_TOOL ? srv.ASK_ASSISTANT_TOOL.description : srv.toolsForSession({ provider: 'xai' }).find((t) => t.name === 'ask_assistant').description), 'ask_assistant tool description covers requests it cannot handle');

// ── Number matching ──
check(srv.isOwnerPhone(OWNER), 'E.164 matches formatted OWNER_PHONE');
check(srv.isOwnerPhone('+1 500-555-0001') && srv.isOwnerPhone('+1 (500) 555 0001') && srv.isOwnerPhone('+1.500.555.0001'), 'formatting variations match');
check(!srv.isOwnerPhone(OTHER) && !srv.isOwnerPhone('') && !srv.isOwnerPhone(undefined), 'other / empty numbers do not match');
check(srv.buildOwnerOpener() === "Hey Alex, it's Robin, Alex's assistant.", `owner opener (${srv.buildOwnerOpener()})`);
check(srv.buildOutboundOpener('', { calleeIsOwner: true }) === srv.buildOwnerOpener(), 'owner call without greeting uses the owner opener');
check(srv.buildOutboundOpener('Robin here, quick one.', { calleeIsOwner: true }) === 'Robin here, quick one.', 'explicit greeting is kept for the owner');
check(srv.buildOutboundOpener('') === srv.DEFAULT_OUTBOUND_GREETING, 'non-owner default opener unchanged');

function request(port, method, path, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const form = extraHeaders && extraHeaders['content-type'] === 'application/x-www-form-urlencoded';
    const data = body ? (form ? querystring.stringify(body) : JSON.stringify(body)) : '';
    const req = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: `Bearer ${process.env.BRIDGE_API_KEY}`, ...(extraHeaders || {}) },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw || 'null'); } catch { /* xml */ }
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

(async () => {
  let n = 0;
  const calls = Object.assign(() => ({ update: async () => ({}) }), {
    create: async () => { n += 1; return { sid: `CA${String(n).padStart(32, '0')}`, status: 'queued' }; },
  });
  srv.setTwilioClientForTests({ calls });

  const server = http.createServer(srv.app);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  const session = (id) => srv.sessionsByCallSid.get(id);
  try {
    for (const provider of ['xai', 'openai']) {
      const r = await request(port, 'POST', '/call', { to: OWNER, instructions: 'Check in', provider });
      const s = r.json && session(r.json.call_id);
      check(r.status === 200 && r.json.calleeIsOwner === true && s && s.calleeIsOwner === true, `[${provider}] to === OWNER_PHONE -> calleeIsOwner true`);
      check(s && s.instructions.includes(OWNER_HEADING) && s.instructions.includes('Alex Example, your boss'), `[${provider}] built system prompt has the owner block`);
      check(s && s.opener === "Hey Alex, it's Robin, Alex's assistant." && !/on behalf/.test(s.opener), `[${provider}] owner opener, no "on behalf"`);
      check(s && !srv.toolsForSession(s).some((t) => t.name === 'transfer_to_owner'), `[${provider}] no transfer_to_owner tool on an owner call`);
      const g = await request(port, 'GET', `/calls/${r.json.call_id}`);
      check(g.status === 200 && g.json.calleeIsOwner === true, `[${provider}] GET /calls/{id} exposes calleeIsOwner true`);
    }

    const other = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Check in' });
    const so = session(other.json.call_id);
    check(other.status === 200 && other.json.calleeIsOwner === false && so.calleeIsOwner === false, 'different number -> calleeIsOwner false');
    check(!so.instructions.includes(OWNER_HEADING), 'different number -> no owner block');
    check(srv.toolsForSession(so).some((t) => t.name === 'transfer_to_owner'), 'non-owner call keeps the transfer_to_owner tool');
    const go = await request(port, 'GET', `/calls/${other.json.call_id}`);
    check(go.json.calleeIsOwner === false, 'GET /calls/{id} exposes calleeIsOwner false');
    const list = await request(port, 'GET', '/calls');
    check(list.status === 200 && list.json.calls.every((c) => typeof c.calleeIsOwner === 'boolean'), 'GET /calls list carries calleeIsOwner');

    const flagged = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Check in', callee_is_owner: true });
    check(flagged.status === 200 && flagged.json.calleeIsOwner === true && session(flagged.json.call_id).instructions.includes(OWNER_HEADING), 'callee_is_owner:true -> owner call');
    const explicitFalse = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Check in', callee_is_owner: false });
    check(explicitFalse.status === 200 && explicitFalse.json.calleeIsOwner === false, 'callee_is_owner:false on another number -> not owner');

    const before = n;
    for (const bad of ['true', 1, null, {}]) {
      const r = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', callee_is_owner: bad });
      check(r.status === 400 && /callee_is_owner must be a boolean/.test(r.json.error), `callee_is_owner ${JSON.stringify(bad)} -> 400`);
    }
    check(n === before, 'Twilio not called for invalid callee_is_owner');

    // Inbound from the owner's number (signed like Twilio does).
    const inbound = async (from, sid) => {
      const params = { CallSid: sid, From: from, To: '+15005550009' };
      const sig = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, `https://${process.env.PUBLIC_HOST}/twilio/voice`, params);
      return request(port, 'POST', '/twilio/voice', params, { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig });
    };
    const inSid = `CA${'a'.repeat(32)}`;
    const ir = await inbound('+1 500 555 0001', inSid);
    const si = srv.pendingByCallSid ? srv.pendingByCallSid.get(inSid) : null;
    const rec = await request(port, 'GET', `/calls/${inSid}`);
    check(ir.status === 200 && /<Connect>/.test(ir.raw), 'inbound from the owner is answered');
    check(rec.json && rec.json.calleeIsOwner === true, 'inbound From === OWNER_PHONE -> calleeIsOwner true in the record');
    check(rec.json && rec.json.opener === srv.OWNER_INBOUND_OPENER && !/take a message/i.test(rec.json.opener), 'owner inbound opener does not offer to take a message');
    if (si) check(si.instructions.includes(OWNER_HEADING), 'owner inbound prompt has the owner block');
    const inSid2 = `CA${'b'.repeat(32)}`;
    await inbound(OTHER, inSid2);
    const rec2 = await request(port, 'GET', `/calls/${inSid2}`);
    check(rec2.json && rec2.json.calleeIsOwner === false && rec2.json.opener === srv.INBOUND_OPENER, 'inbound from another number unchanged');
  } finally {
    server.close();
  }

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('owner call tests passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
