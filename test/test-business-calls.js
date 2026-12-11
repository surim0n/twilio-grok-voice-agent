#!/usr/bin/env node
'use strict';

// Business-call rules, task/facts, report_outcome, post-call extraction, AMD, hold handling and call caps.
// No live calls: Twilio is a stub, fetch is stubbed, every number is a fake test number.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.OWNER_NAME = 'Alex Example';
process.env.AGENT_NAME = 'Robin';
process.env.OWNER_PHONE = '+15005550001';
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
process.env.TWILIO_AUTH_TOKEN = 'test-auth-token-not-real';
process.env.HOLD_GRACE_MS = '0';
process.env.HOLD_FRAMES = '5';
delete process.env.ENABLE_AMD;
delete process.env.MAX_CALL_MINUTES;
delete process.env.MAX_HOLD_MINUTES;
delete process.env.ENABLE_OUTCOME_EXTRACTION;
delete process.env.OUTCOME_MODEL_XAI;
delete process.env.OUTCOME_MODEL_OPENAI;
delete process.env.VOICE_PROVIDER;
delete process.env.OUTBOUND_GREETING;
delete process.env.SKIP_AI_DISCLOSURE;
delete process.env.AUTO_HANGUP;

const http = require('http');
const path = require('path');
const querystring = require('querystring');
const { execFileSync } = require('child_process');
const twilio = require('twilio');
const srv = require('../src/server.js');
const outcomeLib = require('../src/outcome.js');

const OWNER = '+15005550001';
const OTHER = '+15005550006';
const RULES = '## Business calls';

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 1. Rules block in the built prompt ──
for (const provider of ['xai', 'openai']) {
  for (const style of ['agent', 'support']) {
    const plain = srv.buildInstructions('Cancel the gym membership', '', style, 'Hi there, this is Robin.', undefined, provider, false);
    const owner = srv.buildInstructions('Check in', '', style, 'Hi there, this is Robin.', undefined, provider, true);
    const tag = `[${provider}/${style}]`;
    check(plain.includes(RULES) && plain.includes('Goal: get the task done for Alex Example'), `${tag} business rules for a non-owner call, owner name templated`);
    check(/digit by digit in groups of three or four/.test(plain) && /phone alphabet/.test(plain), `${tag} read-back and spelling rules`);
    check(/repeat it back and wait for "yes"/.test(plain), `${tag} confirm-back rule`);
    check(plain.includes('If told "this call is recorded", just continue.'), `${tag} recording line present`);
    check(!/Never record anyone/i.test(plain) && !/Never record anyone/i.test(owner), `${tag} no "Never record anyone" sentence`);
    check(/report_outcome/.test(plain), `${tag} points to report_outcome`);
    check(/ask_assistant/.test(plain) && plain.includes('## When you cannot do or know something yourself'), `${tag} ask_assistant routing kept`);
    check(/transfer_to_owner/.test(plain.slice(plain.indexOf(RULES))), `${tag} transfer offered when OWNER_PHONE is set`);
    check(owner.includes(RULES) && /not a business/.test(owner), `${tag} owner variant of the rules`);
    check(!/Facts you may share|Never read a card number|identity checks/.test(owner), `${tag} owner variant drops third-party parts`);
    check(!/call them back/.test(owner.slice(owner.indexOf(RULES))), `${tag} owner variant does not offer the owner a callback`);
    check(/Never say or hint that you are an AI/.test(plain), `${tag} persona rule unchanged`);
  }
  const resto = srv.buildInstructions('Book a table for two', '', 'restaurant-book', '', undefined, provider, false);
  check(resto.includes('You are placing a phone call to book a restaurant reservation.') && !resto.includes(RULES), `[${provider}] restaurant-book style unchanged (no business block)`);
  const inbound = srv.buildInstructions('Take a message', '', 'agent', 'Hi', undefined, provider, false, { direction: 'inbound' });
  check(!inbound.includes(RULES) && /wait for the beep/.test(inbound), `[${provider}] inbound agent prompt has no business block, keeps its voicemail rule`);
}
const agentPlain = srv.buildInstructions('x', '', 'agent', 'Hi', undefined, 'xai', false);
check((agentPlain.match(/If you reach voicemail/g) || []).length === 1, 'one voicemail rule (merged into the business block)');
check(/Never share or commit to prices, bookings, payments/.test(agentPlain), 'approval rule kept');
const noTransfer = srv.buildBusinessCallRules({ calleeIsOwner: false, allowTransfer: false });
check(!/transfer/.test(noTransfer) && /offer to have Alex Example call them back/.test(noTransfer), 'without a transfer target the rules offer a callback');

// ── 5. Task / facts rendering and validation ──
const facts = { share: ['Member number 12345'], ask_first: ['Date of birth'] };
const withFacts = srv.buildInstructions('Cancel the membership', '', 'agent', 'Hi', undefined, 'openai', false, { task: 'Cancel by end of month', facts });
check(withFacts.includes('## Your task\nCancel by end of month'), 'task rendered under "## Your task"');
check(withFacts.includes('## Facts\nShare: You may share:\n- Member number 12345'), 'share list rendered');
check(/Ask first: Ask .* via ask_assistant before sharing:\n- Date of birth/.test(withFacts), 'ask_first list rendered');
check(srv.renderTaskFacts('', null) === '', 'no task/facts -> nothing rendered');
for (const [task, f, label] of [
  [5, undefined, 'non-string task'],
  ['x'.repeat(4001), undefined, 'overlong task'],
  [undefined, [], 'facts array'],
  [undefined, 'x', 'facts string'],
  [undefined, { share: 'a' }, 'share not array'],
  [undefined, { ask_first: [1] }, 'ask_first non-string'],
  [undefined, { share: ['x'.repeat(501)] }, 'overlong fact'],
  [undefined, { other: [] }, 'unknown facts key'],
]) {
  check(!srv.validateTaskFacts(task, f).ok, `validateTaskFacts rejects ${label}`);
}
check(srv.validateTaskFacts('t', { share: [' a '] }).facts.share[0] === 'a', 'facts trimmed');

// ── 2. report_outcome tool and normalisation ──
const norm = outcomeLib.normalizeOutcome({ outcome: 'No-Answer', summary: '  hi  ', names: ['Sam', 'Sam', { x: 1 }], reference_numbers: [1234], dates: 'Friday' });
check(norm.ok && norm.outcome.outcome === 'no_answer' && norm.outcome.summary === 'hi' && norm.outcome.names.length === 1 && norm.outcome.reference_numbers[0] === '1234' && norm.outcome.dates[0] === 'Friday', 'normalizeOutcome cleans values');
check(!outcomeLib.normalizeOutcome({ outcome: 'great' }).ok, 'normalizeOutcome rejects unknown outcome');

// ── 3. AMD params ──
const amd = srv.amdCreateParams();
check(amd.machineDetection === 'DetectMessageEnd' && amd.asyncAmd === 'true' && amd.asyncAmdStatusCallback === 'https://bridge.example.test/twilio/amd' && amd.asyncAmdStatusCallbackMethod === 'POST', 'AMD params by default');
const off = execFileSync(process.execPath, ['-e', `const s=require(${JSON.stringify(path.join(__dirname, '../src/server.js'))});console.log(JSON.stringify(s.amdCreateParams()));process.exit(0)`], {
  env: { ...process.env, ENABLE_AMD: '0', NODE_ENV: 'production' },
}).toString().trim().split('\n').pop();
check(off === '{}', 'ENABLE_AMD=0 -> no AMD params');
const AMD_KEYS = ['machineDetection', 'asyncAmd', 'asyncAmdStatusCallback', 'asyncAmdStatusCallbackMethod'];
check(JSON.stringify(srv.amdCreateParams(false)) === '{}' && AMD_KEYS.every((k) => k in srv.amdCreateParams(true)), 'amdCreateParams(false) -> no AMD params; (true) -> all four');
const offOpts = execFileSync(process.execPath, ['-e', `const s=require(${JSON.stringify(path.join(__dirname, '../src/server.js'))});console.log(JSON.stringify([s.validateCallOptions({ amd: true }).amd, s.validateCallOptions({}).amd, s.amdCreateParams(true)]));process.exit(0)`], {
  env: { ...process.env, ENABLE_AMD: '0', NODE_ENV: 'production' },
}).toString().trim().split('\n').pop();
check(offOpts === '[false,false,{}]', 'ENABLE_AMD=0 -> amd:true still off for the call');
check(srv.validateCallOptions({}).amd === true && srv.validateCallOptions({ amd: false }).amd === false, 'validateCallOptions: amd defaults true, amd:false honoured');
check(srv.validateCallOptions({ on_voicemail: 'ignore' }).onVoicemail === 'ignore', 'validateCallOptions accepts on_voicemail ignore');

function request(port, method, p, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const form = extraHeaders && extraHeaders['content-type'] === 'application/x-www-form-urlencoded';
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
        resolve({ status: res.statusCode, json, raw });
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

/** Make a session look live (open model + media sockets) and capture what is sent to the model. */
function fakeLive(session) {
  const sent = [];
  session.grokWs = { readyState: 1, send: (m) => sent.push(JSON.parse(m)), close() {} };
  session.twilioWs = { readyState: 1, send() {}, close() {} };
  session.streamSid = 'MZtest';
  return sent;
}

// μ-law byte 0xCF decodes to a steady mid-level sample: looks like hold music to the energy heuristic.
const MUSIC = Buffer.alloc(160, 0xcf).toString('base64');
const SPEECH = Buffer.from(Array.from({ length: 160 }, (_, i) => (i % 2 ? 0x80 : 0x00))).toString('base64');
const media = (session, payload, n) => {
  for (let i = 0; i < n; i += 1) srv.handleTwilioMessage(session, JSON.stringify({ event: 'media', media: { payload } }));
};

(async () => {
  let n = 0;
  const created = [];
  const updates = [];
  const calls = Object.assign((sid) => ({ update: async (p) => { updates.push({ sid, p }); return {}; } }), {
    create: async (p) => { created.push(p); n += 1; return { sid: `CA${String(n).padStart(32, '0')}`, status: 'queued' }; },
  });
  srv.setTwilioClientForTests({ calls });
  const server = http.createServer(srv.app);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  const session = (id) => srv.sessionsByCallSid.get(id);
  const realFetch = globalThis.fetch;
  try {
    // ── POST /call: defaults, AMD + timeLimit on create, built prompt ──
    for (const provider of ['xai', 'openai']) {
      const r = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Ask about the invoice', provider });
      const s = session(r.json.call_id);
      const p = created[created.length - 1];
      check(r.status === 200 && s.instructions.includes(RULES), `[${provider}] live session prompt has the business rules`);
      check(srv.toolsForSession(s).some((t) => t.name === 'report_outcome'), `[${provider}] report_outcome in the tool list`);
      check(p.timeLimit === 3600 && p.machineDetection === 'DetectMessageEnd' && p.asyncAmd === 'true', `[${provider}] calls.create has timeLimit 3600 and AMD`);
      check(r.json.onVoicemail === 'leave_message' && r.json.maxCallMinutes === 60 && r.json.maxHoldMinutes === 30, `[${provider}] defaults in the response`);
      check(r.json.amd === true && s.amd === true && AMD_KEYS.every((k) => k in p), `[${provider}] amd default: all four AMD params on create, amd true in response/session`);
    }
    const noAmd = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Navigate the phone menu', amd: false });
    const noAmdP = created[created.length - 1];
    const noAmdRec = (await request(port, 'GET', `/calls/${noAmd.json.call_id}`)).json;
    check(noAmd.status === 200 && AMD_KEYS.every((k) => !(k in noAmdP)), 'amd:false -> none of the AMD params on create');
    check(noAmd.json.amd === false && session(noAmd.json.call_id).amd === false && noAmdRec.amd === false, 'amd:false reflected in response, session and record');
    const ign = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', on_voicemail: 'ignore' });
    check(ign.status === 200 && ign.json.onVoicemail === 'ignore' && session(ign.json.call_id).onVoicemail === 'ignore', 'on_voicemail ignore accepted');
    const ownerCall = await request(port, 'POST', '/call', { to: OWNER, instructions: 'Check in' });
    check(session(ownerCall.json.call_id).instructions.includes('not a business') && ownerCall.json.calleeIsOwner === true, 'owner call still detected, gets the owner rules variant');

    const capped = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', max_call_minutes: 10, max_hold_minutes: 5 });
    check(capped.status === 200 && created[created.length - 1].timeLimit === 600, 'max_call_minutes -> Twilio timeLimit seconds');

    // task/facts via the API
    const tf = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Call the clinic', task: 'Move the appointment to next week', facts });
    const tfs = session(tf.json.call_id);
    check(tf.status === 200 && tfs.instructions.includes('## Your task\nMove the appointment') && tfs.instructions.includes('- Date of birth'), 'task/facts rendered in the live prompt');
    const tfRec = await request(port, 'GET', `/calls/${tf.json.call_id}`);
    check(tfRec.json.task === 'Move the appointment to next week' && tfRec.json.facts.ask_first[0] === 'Date of birth', 'task/facts stored on the record');
    const list = await request(port, 'GET', '/calls');
    check(list.json.calls.every((c) => !('facts' in c) && !('task' in c) && !('instructions' in c)), 'GET /calls list leaves out task/facts');
    const taskOnly = await request(port, 'POST', '/call', { to: OTHER, task: 'Ask for opening hours' });
    check(taskOnly.status === 200 && (session(taskOnly.json.call_id).instructions.match(/Ask for opening hours/g) || []).length === 1, 'task alone works as the goal (not repeated)');

    const before = n;
    for (const [body, re] of [
      [{ task: 7 }, /task must be a string/],
      [{ facts: { share: [1] } }, /facts\.share/],
      [{ facts: [] }, /facts must be an object/],
      [{ on_voicemail: 'shout' }, /on_voicemail must be one of leave_message, hangup, ignore/],
      [{ amd: 'yes' }, /^amd must be a boolean$/],
      [{ amd: 0 }, /^amd must be a boolean$/],
      [{ voicemail_message: 3 }, /voicemail_message must be a string/],
      [{ max_call_minutes: 0 }, /max_call_minutes/],
      [{ max_call_minutes: 241 }, /max_call_minutes/],
      [{ max_call_minutes: '10' }, /max_call_minutes/],
      [{ max_hold_minutes: -1 }, /max_hold_minutes/],
    ]) {
      const r = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', ...body });
      check(r.status === 400 && re.test(r.json.error), `400 for ${JSON.stringify(body)}`);
    }
    check(n === before, 'Twilio not called for invalid input');

    // ── report_outcome: record + SSE event ──
    const rc = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Get a refund' });
    const rs = session(rc.json.call_id);
    let sent = fakeLive(rs);
    srv.handleModelToolCall(rs, 'report_outcome', JSON.stringify({ outcome: 'done', summary: 'Refund approved', reference_numbers: ['AB-1234'], names: ['Jordan'] }), 'call_1');
    const out = sent.find((m) => m.type === 'conversation.item.create' && m.item.type === 'function_call_output');
    check(out && JSON.parse(out.item.output).ok === true, 'report_outcome returns ok to the model');
    check(sent.some((m) => m.type === 'response.create'), 'model is asked to continue (goodbye) after report_outcome');
    let g = await request(port, 'GET', `/calls/${rc.json.call_id}`);
    check(g.json.outcome && g.json.outcome.outcome === 'done' && g.json.outcome.source === 'agent' && g.json.outcome.reference_numbers[0] === 'AB-1234' && g.json.outcome.at, 'GET /calls/{id} has the agent outcome');
    check((g.json.events || []).some((e) => e.type === 'outcome' && e.outcome.outcome === 'done'), 'SSE outcome event recorded');
    sent.length = 0;
    srv.handleModelToolCall(rs, 'report_outcome', JSON.stringify({ outcome: 'meh' }), 'call_2');
    const bad = sent.find((m) => m.item && m.item.type === 'function_call_output');
    check(bad && JSON.parse(bad.item.output).ok === false, 'invalid report_outcome -> ok:false');
    await srv.finalizeOutcome(rc.json.call_id);
    g = await request(port, 'GET', `/calls/${rc.json.call_id}`);
    check(g.json.outcome.source === 'agent', 'agent outcome is not overwritten at the end of the call');

    // ── Post-call extraction (stubbed fetch) ──
    const fetchCalls = [];
    globalThis.fetch = async (url, opts) => {
      fetchCalls.push({ url, body: JSON.parse(opts.body), auth: Boolean(opts.headers.Authorization) });
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ outcome: 'partial', summary: 'Asked to call back', next_steps: ['Call Monday'] }) } }] }) };
    };
    for (const provider of ['xai', 'openai']) {
      const c = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Ask about the order', provider });
      const s = session(c.json.call_id);
      s.everConnected = true;
      s.transcript.push({ role: 'agent', text: 'Hi, I am calling about an order.', ts: Date.now() }, { role: 'them', text: 'Call back Monday please.', ts: Date.now() });
      srv.persistCall(s);
      await srv.finalizeOutcome(c.json.call_id);
      const rec = (await request(port, 'GET', `/calls/${c.json.call_id}`)).json;
      const f = fetchCalls[fetchCalls.length - 1];
      const expectUrl = provider === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.x.ai/v1/chat/completions';
      const expectModel = provider === 'openai' ? 'gpt-4.1-mini' : 'grok-3-mini';
      check(f.url === expectUrl && f.body.model === expectModel && f.auth && f.body.response_format.type === 'json_object', `[${provider}] extraction uses ${expectModel} with JSON output`);
      check(rec.outcome && rec.outcome.source === 'extracted' && rec.outcome.outcome === 'partial' && rec.outcome.next_steps[0] === 'Call Monday', `[${provider}] extracted outcome stored`);
    }
    globalThis.fetch = async () => { throw new Error('network down'); };
    const fc = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    const fs1 = session(fc.json.call_id);
    fs1.everConnected = true;
    fs1.transcript.push({ role: 'them', text: 'Hello?', ts: Date.now() });
    srv.persistCall(fs1);
    await srv.finalizeOutcome(fc.json.call_id);
    let frec = (await request(port, 'GET', `/calls/${fc.json.call_id}`)).json;
    check(frec.outcome && frec.outcome.outcome === null && frec.outcome.source === 'missing' && /network down/.test(frec.outcome.error), 'extraction failure -> outcome missing with error');

    // Scheduled path (media close) with live SSE: the stream stays open until the outcome event.
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"outcome":"done","summary":"ok"}' } }] }) });
    const sc = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    const ss = session(sc.json.call_id);
    ss.everConnected = true;
    ss.transcript.push({ role: 'them', text: 'All done, thanks.', ts: Date.now() });
    srv.persistCall(ss);
    const sseText = await new Promise((resolve) => {
      let buf = '';
      const req = http.request({ host: '127.0.0.1', port, path: `/calls/${sc.json.call_id}/stream`, headers: { authorization: `Bearer ${process.env.BRIDGE_API_KEY}` } }, (res) => {
        res.on('data', (c) => { buf += c; });
        res.on('end', () => resolve(buf));
      });
      req.end();
      setTimeout(() => signedPost(port, '/twilio/status', { CallSid: sc.json.call_id, CallStatus: 'completed', CallDuration: '30' }), 100);
      setTimeout(() => { req.destroy(); resolve(buf); }, 6000);
    });
    check(/event: status[\s\S]*"ended"/.test(sseText) && /event: outcome/.test(sseText), 'SSE gets the outcome event after ended, then closes');

    // Never connected -> status outcome
    const na = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    await signedPost(port, '/twilio/status', { CallSid: na.json.call_id, CallStatus: 'no-answer' });
    const narec = (await request(port, 'GET', `/calls/${na.json.call_id}`)).json;
    check(narec.outcome && narec.outcome.outcome === 'no_answer' && narec.outcome.source === 'status', 'no-answer status -> outcome no_answer (status)');
    const bz = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    await signedPost(port, '/twilio/status', { CallSid: bz.json.call_id, CallStatus: 'failed' });
    check((await request(port, 'GET', `/calls/${bz.json.call_id}`)).json.outcome.outcome === 'failed', 'failed status -> outcome failed');
    globalThis.fetch = realFetch;

    // ── AMD callback ──
    const h = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    const hs = session(h.json.call_id);
    const unsigned = await request(port, 'POST', '/twilio/amd', { CallSid: h.json.call_id, AnsweredBy: 'human' }, { 'content-type': 'application/x-www-form-urlencoded' });
    check(unsigned.status === 403, 'AMD callback requires a Twilio signature');
    const hr = await signedPost(port, '/twilio/amd', { CallSid: h.json.call_id, AnsweredBy: 'human' });
    const hrec = (await request(port, 'GET', `/calls/${h.json.call_id}`)).json;
    check(hr.status === 204 && hs.answeredBy === 'human' && hrec.answeredBy === 'human' && !hrec.outcome, 'human: answeredBy stored, no outcome');
    check(hrec.events.some((e) => e.type === 'status' && e.status === 'amd' && e.answeredBy === 'human'), 'SSE status amd event');

    const vm = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', voicemail_message: 'Hi, this is Robin for Alex, please call back.' });
    const vs = session(vm.json.call_id);
    sent = fakeLive(vs);
    const updBefore = updates.length;
    const vr = await signedPost(port, '/twilio/amd', { CallSid: vm.json.call_id, AnsweredBy: 'machine_end_beep' });
    await sleep(150);
    const note = sent.find((m) => m.type === 'conversation.item.create' && m.item.role === 'system');
    check(vr.status === 204 && note && /reached voicemail/.test(note.item.content[0].text) && note.item.content[0].text.includes('"Hi, this is Robin for Alex, please call back."'), 'leave_message: private note with the verbatim message');
    check(sent.some((m) => m.type === 'response.create') && updates.length === updBefore, 'leave_message: agent speaks, call not hung up yet');
    const vrec = (await request(port, 'GET', `/calls/${vm.json.call_id}`)).json;
    check(vrec.outcome && vrec.outcome.outcome === 'voicemail' && vrec.answeredBy === 'machine_end_beep', 'leave_message: outcome voicemail');
    // Message played -> hang up after playback.
    vs.lastAgentAudioAt = Date.now() + 1;
    srv.handleGrokEvent(vs, { type: 'response.done' });
    check(vs.autoHangupPending === true, 'leave_message: hangup queued after the message');
    clearTimeout(vs.voicemailHangupTimer);

    const vh = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', on_voicemail: 'hangup' });
    fakeLive(session(vh.json.call_id));
    await signedPost(port, '/twilio/amd', { CallSid: vh.json.call_id, AnsweredBy: 'machine_end_silence' });
    await sleep(20);
    const vhrec = (await request(port, 'GET', `/calls/${vh.json.call_id}`)).json;
    check(updates.some((u) => u.sid === vh.json.call_id && u.p.status === 'completed'), 'hangup mode: Twilio call ended');
    check(vhrec.outcome && vhrec.outcome.outcome === 'voicemail' && vhrec.outcome.source === 'status', 'hangup mode: outcome voicemail');

    const fx = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    await signedPost(port, '/twilio/amd', { CallSid: fx.json.call_id, AnsweredBy: 'fax' });
    await sleep(20);
    check((await request(port, 'GET', `/calls/${fx.json.call_id}`)).json.outcome.outcome === 'failed', 'fax -> hang up, outcome failed');

    // on_voicemail ignore: record + emit, but never act (IVRs that AMD mistakes for machines).
    for (const ab of ['machine_end_beep', 'machine_end_silence', 'fax', 'machine_start']) {
      const ic = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Get through the bank menu', on_voicemail: 'ignore' });
      const is = session(ic.json.call_id);
      const isent = fakeLive(is);
      const r = srv.applyAmdResult(ic.json.call_id, ab);
      const rr = await signedPost(port, '/twilio/amd', { CallSid: ic.json.call_id, AnsweredBy: ab });
      await sleep(120);
      const irec = (await request(port, 'GET', `/calls/${ic.json.call_id}`)).json;
      check(r.ok && r.action === 'ignored' && rr.status === 204, `ignore/${ab}: action 'ignored'`);
      check(!updates.some((u) => u.sid === ic.json.call_id) && !is.autoHangupPending && !is.voicemailLeaving && !is.voicemailHangupTimer, `ignore/${ab}: no hangup, no voicemail timers`);
      check(isent.length === 0 && !irec.outcome, `ignore/${ab}: no private note, no response, no outcome`);
      check(is.answeredBy === ab && irec.answeredBy === ab && irec.events.some((e) => e.type === 'status' && e.status === 'amd' && e.answeredBy === ab), `ignore/${ab}: answeredBy recorded and SSE amd event emitted`);
    }
    // Unchanged modes via applyAmdResult directly.
    const lm = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    const lms = session(lm.json.call_id);
    fakeLive(lms);
    check(srv.applyAmdResult(lm.json.call_id, 'machine_end_beep').action === 'leave_message', 'leave_message mode unchanged (action leave_message)');
    clearTimeout(lms.voicemailHangupTimer);
    const hm = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x', on_voicemail: 'hangup' });
    fakeLive(session(hm.json.call_id));
    check(srv.applyAmdResult(hm.json.call_id, 'machine_end_beep').action === 'hangup', 'hangup mode unchanged (action hangup)');
    const fm = await request(port, 'POST', '/call', { to: OTHER, instructions: 'x' });
    check(srv.applyAmdResult(fm.json.call_id, 'fax').action === 'hangup', 'fax still hangs up outside ignore mode');

    // ── Hold handling (agent style) ──
    const hc = await request(port, 'POST', '/call', { to: OTHER, instructions: 'Wait in the queue', max_hold_minutes: 0.002 });
    const hcs = session(hc.json.call_id);
    sent = fakeLive(hcs);
    hcs.startedAt = Date.now() - 60000;
    media(hcs, MUSIC, 6);
    check(!hcs.holdMode, 'agent style needs sustained music (2x HOLD_FRAMES)');
    media(hcs, MUSIC, 6);
    check(hcs.holdMode && hcs.holdStartedAt > 0, 'agent style enters hold on sustained music');
    // Agent audio is dropped and the reply cancelled while on hold.
    hcs.responseActive = true;
    sent.length = 0;
    srv.handleGrokEvent(hcs, { type: 'response.output_audio.delta', delta: 'AAAA' });
    check(sent.some((m) => m.type === 'response.cancel') && !hcs.agentSpeaking, 'agent audio suppressed on hold');
    await sleep(250);
    let hrec2 = (await request(port, 'GET', `/calls/${hc.json.call_id}`)).json;
    check(hrec2.events.some((e) => e.status === 'hold_started'), 'SSE hold_started');
    check(hrec2.events.some((e) => e.status === 'hold_cap_reached') && hrec2.events.some((e) => e.type === 'question' && /On hold for \d+ min, still waiting; end with POST \/calls\/CA[0-9a-f]+\/end/.test(e.text)), 'hold cap -> status + question event');
    check(!updates.some((u) => u.sid === hc.json.call_id), 'hold cap keeps waiting by default');
    check(hrec2.holdEvents === 1 && hrec2.holdStartedAt, 'hold fields on the record during hold');
    // A live person: audio exits hold, their greeting ends the hold.
    media(hcs, SPEECH, 2);
    check(!hcs.holdMode, 'speech frames exit hold mode at once');
    hcs.transcript.push({ role: 'agent', text: 'x', ts: Date.now() });
    srv.noteHoldContextFromCallee(hcs, 'Hi, thanks for holding, how can I help?');
    check(!hcs.holdStartedAt, 'a live greeting ends the hold');
    srv.persistCall(hcs);
    hrec2 = (await request(port, 'GET', `/calls/${hc.json.call_id}`)).json;
    check(typeof hrec2.holdSeconds === 'number' && hrec2.holdSeconds >= 0 && hrec2.holdStartedAt === null && hrec2.events.some((e) => e.status === 'hold_ended'), 'holdSeconds recorded, SSE hold_ended');
    // Conversation with a person: steady noise is not hold music.
    media(hcs, MUSIC, 20);
    check(!hcs.holdMode, 'no hold once a person is talking (noise is not hold music)');
    srv.noteHoldContextFromCallee(hcs, 'Please hold while I transfer you.');
    media(hcs, MUSIC, 12);
    check(hcs.holdMode && hcs.holdEvents === 2, '"please hold" re-arms hold detection');

    // Support style keeps its own (unchanged) thresholds.
    const sp = await request(port, 'POST', '/call', { to: OTHER, goal: 'x', style: 'support' });
    const sps = session(sp.json.call_id);
    sps.startedAt = Date.now() - 60000;
    media(sps, MUSIC, 6);
    check(sps.holdMode, 'support style hold detection unchanged');
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('business call tests passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
