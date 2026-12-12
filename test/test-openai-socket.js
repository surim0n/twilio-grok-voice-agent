#!/usr/bin/env node
'use strict';

// OpenAI provider end to end against a mock realtime WebSocket server: connect headers, GA session.update,
// reconnect with transcript context, ask_assistant -> /answer, URGENT /say, operator DTMF, transfer tool,
// and the hangup token. No network, no real keys.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
process.env.OWNER_PHONE = '+15005550001';
process.env.QUESTION_FILLER_MS = '0';
delete process.env.VOICE_PROVIDER;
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
async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(20);
  }
  return null;
}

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
  // Mock OpenAI realtime server.
  const conns = [];
  const oaHttp = http.createServer();
  const oaWss = new WebSocket.Server({ server: oaHttp });
  oaWss.on('connection', (socket, req) => {
    const c = { socket, headers: req.headers, url: req.url, msgs: [] };
    socket.on('message', (d) => c.msgs.push(JSON.parse(d.toString())));
    conns.push(c);
    socket.send(JSON.stringify({ type: 'session.created', session: { audio: { output: { voice: 'marin' } } } }));
  });
  await new Promise((r) => oaHttp.listen(0, '127.0.0.1', r));
  srv.setGrokRealtimeUrlForTests(`ws://127.0.0.1:${oaHttp.address().port}/v1/realtime?model=gpt-realtime-2.1`);

  const updates = [];
  const calls = Object.assign((sid) => ({ update: async (o) => { updates.push({ sid, ...o }); return {}; } }), { create: async () => ({ sid: 'CAx', status: 'queued' }) });
  srv.setTwilioClientForTests({ calls });

  const api = http.createServer(srv.app);
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const port = api.address().port;

  const callSid = `CA${crypto.randomBytes(16).toString('hex')}`;
  const session = srv.createSession({ callSid, goal: 'Check the order status for order 4417', style: 'agent', opener: 'Hi there.', provider: 'openai' });
  const twilio = { readyState: 1, sent: [], send(s) { this.sent.push(JSON.parse(s)); }, close() {} };
  session.twilioWs = twilio;
  session.streamSid = 'MZsock';
  srv.sessionsByCallSid.set(callSid, session);
  srv.upsertRecord(callSid, { direction: 'outbound', status: 'in-progress', provider: 'openai', model: session.model });
  const peerSend = (c, ev) => c.socket.send(JSON.stringify(ev));
  const msgsOf = (c, type) => c.msgs.filter((m) => m.type === type);

  try {
    // ── connect ──
    srv.openGrokSession(session);
    const c1 = await waitFor(() => conns[0] && conns[0].msgs.length && conns[0]);
    check(c1 && c1.headers.authorization === 'Bearer sk-test-not-a-real-key', 'connects with Authorization: Bearer <OPENAI_API_KEY>');
    check(c1 && !('openai-beta' in c1.headers), 'no OpenAI-Beta header (GA API)');
    const su = c1 && c1.msgs[0];
    check(su && su.type === 'session.update' && su.session.type === 'realtime' && su.session.audio.output.voice === 'marin', 'first client event is the GA session.update');
    peerSend(c1, { type: 'session.updated', session: { type: 'realtime', audio: { input: { format: { type: 'audio/pcmu' } }, output: { format: { type: 'audio/pcmu' }, voice: 'marin' } } } });
    check(await waitFor(() => msgsOf(c1, 'response.create').length === 1), 'opener response.create after session.updated');

    // ── conversation ──
    peerSend(c1, { type: 'response.created' });
    peerSend(c1, { type: 'response.output_audio.delta', item_id: 'a1', content_index: 0, delta: Buffer.alloc(800, 0x55).toString('base64') });
    peerSend(c1, { type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'Hi there.' });
    peerSend(c1, { type: 'response.done' });
    peerSend(c1, { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'Hello, orders desk.' });
    check(await waitFor(() => session.transcript.length >= 2), 'transcript lines arrive through the socket');
    check(twilio.sent.some((m) => m.event === 'media'), 'audio reached the Twilio stream');

    // ── ask_assistant -> /answer ──
    peerSend(c1, { type: 'response.output_item.done', item: { type: 'function_call', name: 'ask_assistant', call_id: 'call_q', arguments: '{"question":"Accept a 3 day delay?"}' } });
    const q = await waitFor(() => (srv.callRecord(callSid).events || []).find((e) => e.type === 'question'));
    check(q && q.text === 'Accept a 3 day delay?', 'question event emitted with the same shape');
    const ans = await request(port, 'POST', `/calls/${callSid}/answer`, { question_id: q.question_id, answer: 'Yes, accept it.' });
    check(ans.status === 200, '/answer accepted');
    const fco = await waitFor(() => c1.msgs.find((m) => m.type === 'conversation.item.create' && m.item.type === 'function_call_output' && m.item.call_id === 'call_q'));
    check(fco && JSON.parse(fco.item.output).answer === 'Yes, accept it.', 'answer goes back as function_call_output');
    check(await waitFor(() => msgsOf(c1, 'response.create').length >= 2), 'followed by response.create');

    // ── URGENT /say ──
    session.responseActive = true;
    session.agentSpeaking = true;
    const nCancel = msgsOf(c1, 'response.cancel').length;
    const say = await request(port, 'POST', `/calls/${callSid}/say`, { note: 'URGENT: ask for a refund instead' });
    check(say.status === 200 && say.json.urgent === true, '/say URGENT accepted');
    const note = await waitFor(() => c1.msgs.find((m) => m.type === 'conversation.item.create' && m.item.role === 'system' && /PRIVATE NOTE/.test(m.item.content[0].text)));
    check(note && note.item.content[0].type === 'input_text', 'note is a system input_text item');
    check(await waitFor(() => msgsOf(c1, 'response.cancel').length > nCancel), 'URGENT cancels the current response');
    check(await waitFor(() => msgsOf(c1, 'response.create').length >= 3), 'and asks for a new one');
    check(twilio.sent.some((m) => m.event === 'clear'), 'and clears Twilio playback');
    session.responseActive = false;

    // ── operator DTMF (in-band, provider-agnostic) ──
    const mediaBefore = twilio.sent.filter((m) => m.event === 'media').length;
    const d = await request(port, 'POST', `/calls/${callSid}/dtmf`, { digits: '1' });
    check(d.status === 200 && d.json.digits === '1', '/calls/{id}/dtmf works on an openai call');
    check(twilio.sent.filter((m) => m.event === 'media').length > mediaBefore + 5, 'tones were written into the Twilio media stream');
    check(await waitFor(() => c1.msgs.find((m) => m.type === 'conversation.item.create' && m.item.content && /pressed 1 digit on the keypad/.test(m.item.content[0].text))), 'model is told about the operator keypress (count only)');
    // Agent audio arriving while tones play is dropped.
    session.dtmfPlaybackUntil = Date.now() + 5000;
    const mediaNow = twilio.sent.filter((m) => m.event === 'media').length;
    peerSend(c1, { type: 'response.output_audio.delta', item_id: 'a2', delta: Buffer.alloc(160, 0x55).toString('base64') });
    await sleep(100);
    check(twilio.sent.filter((m) => m.event === 'media').length === mediaNow, 'agent audio is suppressed while tones play');
    session.dtmfPlaybackUntil = 0;

    // ── hangup token ──
    peerSend(c1, { type: 'response.output_audio_transcript.done', item_id: 'a3', transcript: 'Thanks, goodbye. [[HANGUP_REQUESTED]]' });
    await waitFor(() => session.hangupRequested);
    const lastAgent = session.transcript.filter((l) => l.role === 'agent').pop();
    check(session.hangupRequested && lastAgent.text === 'Thanks, goodbye.', '[[HANGUP_REQUESTED]] is detected and stripped');
    session.hangupRequested = false;

    // ── unexpected close -> reconnect with transcript context ──
    c1.socket.terminate();
    const c2 = await waitFor(() => conns[1] && conns[1].msgs.length && conns[1], 3000);
    const su2 = c2 && c2.msgs[0];
    check(su2 && su2.type === 'session.update' && /Conversation so far/.test(su2.session.instructions) && /Hello, orders desk\./.test(su2.session.instructions),
      'reconnect opens a new session with the transcript so far');
    check(su2 && su2.session.audio.output.voice === 'marin', 'reconnect keeps the voice');
    peerSend(c2, { type: 'session.updated', session: { audio: { output: { format: { type: 'audio/pcmu' }, voice: 'marin' } } } });
    const resume = await waitFor(() => msgsOf(c2, 'response.create')[0]);
    check(resume && /cut out/.test(resume.response.instructions), 'resume prompt instead of a second opener');

    // ── transfer tool -> Twilio <Dial> ──
    // The mock Twilio socket never acks playback marks; a real one does once the audio has played.
    srv.handleTwilioMessage(session, JSON.stringify({ event: 'mark', mark: { name: session.pendingPlaybackMark } }));
    session.agentSpeaking = false;
    peerSend(c2, { type: 'response.output_item.done', item: { type: 'function_call', name: 'transfer_to_owner', call_id: 'call_t', arguments: '{"reason":"Wants the owner"}' } });
    const tOut = await waitFor(() => c2.msgs.find((m) => m.item && m.item.call_id === 'call_t'));
    check(tOut && JSON.parse(tOut.item.output).ok === true, 'transfer_to_owner returns ok:true');
    const dial = await waitFor(() => updates.find((u) => u.sid === callSid && /<Dial/.test(u.twiml || '')), 3000);
    check(dial && dial.twiml.includes('+15005550001'), 'handoff swaps the call to <Dial> the owner');
    check((srv.callRecord(callSid).events || []).some((e) => e.type === 'handoff' && e.status === 'dialing'), 'handoff event emitted');

    // ── rejoin after no answer: same path as /twilio/handoff-result ──
    srv.handleTwilioMessage(session, JSON.stringify({ event: 'stop' }));
    check(session.grokWs === null, 'media stop during handoff drops the provider socket');
    session.handoffInProgress = false;
    session.twilioWs = twilio;
    session.streamSid = 'MZsock2';
    session.grokReconnects = (session.grokReconnects || 0) + 1;
    session.resumePending = true;
    session.resumeText = 'The owner could not pick up. Offer to take a message.';
    srv.openGrokSession(session);
    const c3 = await waitFor(() => conns[2] && conns[2].msgs.length && conns[2], 3000);
    check(c3 && /Conversation so far/.test(c3.msgs[0].session.instructions), 'rejoin starts a new openai session with transcript context');
    peerSend(c3, { type: 'session.updated', session: { audio: { output: { format: { type: 'audio/pcmu' }, voice: 'marin' } } } });
    const rj = await waitFor(() => msgsOf(c3, 'response.create')[0]);
    check(rj && /could not pick up/.test(rj.response.instructions), 'rejoin speaks the no-answer line');
  } finally {
    session.hangupApproved = true;
    try { if (session.grokWs) session.grokWs.close(); } catch { /* ignore */ }
    api.close();
    oaWss.close();
    oaHttp.close();
  }

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('openai socket tests passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
