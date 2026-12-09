#!/usr/bin/env node
'use strict';

// OpenAI Realtime adapter with a mocked provider socket and a mocked Twilio media socket.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
delete process.env.VOICE_PROVIDER;
delete process.env.OPENAI_VOICE;
delete process.env.OPENAI_REALTIME_MODEL;
delete process.env.OPENAI_TURN_DETECTION;

const http = require('http');
const crypto = require('crypto');
const srv = require('../src/server.js');
const {
  app, createSession, onGrokSocketOpen, handleProviderMessage, handleTwilioMessage, switchSessionVoice,
  sessionsByCallSid, upsertRecord, callRecord, providerRegistry, OPENAI_VOICE_SWITCH_ERROR,
} = srv;

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mockWs() {
  return { readyState: 1, sent: [], send(s) { this.sent.push(JSON.parse(s)); }, close() { this.readyState = 3; } };
}
const newSid = () => `CA${crypto.randomBytes(16).toString('hex')}`;

function liveOpenAI(extra) {
  const callSid = newSid();
  const s = createSession({ callSid, goal: 'Ask about opening hours', style: 'agent', opener: 'Hi there.', provider: 'openai', ...(extra || {}) });
  s.grokWs = mockWs();
  s.twilioWs = mockWs();
  s.streamSid = 'MZtest';
  upsertRecord(callSid, { direction: 'outbound', status: 'in-progress', provider: s.provider, model: s.model });
  return s;
}
const ofType = (ws, type) => ws.sent.filter((m) => m.type === type);

function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: `Bearer ${process.env.BRIDGE_API_KEY}` },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(raw); } catch { /* not json */ } resolve({ status: res.statusCode, json, raw }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

(async () => {
  // ── session.update shape ──
  const s1 = liveOpenAI();
  check(s1.provider === 'openai' && s1.model === 'gpt-realtime-2.1' && s1.voice === 'marin', 'openai session defaults: gpt-realtime-2.1, voice marin');
  onGrokSocketOpen(s1);
  const up = ofType(s1.grokWs, 'session.update')[0];
  const sess = up && up.session;
  check(sess && sess.type === 'realtime' && sess.model === 'gpt-realtime-2.1', 'session.update uses GA schema (session.type realtime, model)');
  check(sess && JSON.stringify(sess.output_modalities) === '["audio"]', 'output_modalities is ["audio"]');
  check(sess && JSON.stringify(sess.audio.input.format) === '{"type":"audio/pcmu"}' && JSON.stringify(sess.audio.output.format) === '{"type":"audio/pcmu"}', 'input and output format are audio/pcmu with no rate');
  check(sess && sess.audio.output.voice === 'marin' && sess.voice === undefined, 'voice is nested at audio.output.voice');
  check(sess && sess.audio.input.turn_detection.type === 'server_vad' && typeof sess.audio.input.turn_detection.silence_duration_ms === 'number', 'turn detection is nested under audio.input (server_vad)');
  check(sess && sess.audio.input.transcription && sess.audio.input.transcription.model === 'gpt-4o-mini-transcribe', 'input transcription model is set');
  check(sess && sess.tool_choice === 'auto' && sess.tools.some((t) => t.name === 'press_digits') && sess.tools.some((t) => t.name === 'ask_assistant'), 'tools translated with tool_choice auto');
  check(sess && !sess.tools.some((t) => t.name === 'set_voice'), 'openai sessions get no set_voice tool');
  check(sess && /cannot be changed on this call/.test(sess.instructions) && !/set_voice/.test(sess.instructions), 'openai prompt does not offer voice switching');
  check(sess && !('turn_detection' in sess), 'no flat xAI fields leak into the GA update');

  // xAI stays as it was.
  const x = createSession({ callSid: newSid(), goal: 'x', style: 'agent', provider: 'xai' });
  x.grokWs = mockWs();
  onGrokSocketOpen(x);
  const xu = ofType(x.grokWs, 'session.update')[0].session;
  check(xu.voice === 'rex' && xu.turn_detection && !xu.type && xu.tools.some((t) => t.name === 'set_voice'), 'xai session.update unchanged (flat voice, set_voice tool)');

  // ── Opener on the GA session.updated echo ──
  handleProviderMessage(s1, { type: 'session.created', session: { audio: { output: { voice: 'marin' } } } });
  handleProviderMessage(s1, { type: 'session.updated', session: { type: 'realtime', audio: { output: { format: { type: 'audio/pcmu' }, voice: 'marin' } } } });
  const opener = ofType(s1.grokWs, 'response.create')[0];
  check(opener && /Hi there\./.test(opener.response.instructions), 'opener is sent once OpenAI confirms audio/pcmu');
  check(s1.grokVoice === 'marin', 'GA session.updated voice echo is tracked');

  // ── Twilio audio -> provider (passthrough) ──
  handleTwilioMessage(s1, JSON.stringify({ event: 'media', media: { payload: 'f39/fw==' } }));
  const app1 = ofType(s1.grokWs, 'input_audio_buffer.append')[0];
  check(app1 && app1.audio === 'f39/fw==', 'Twilio μ-law payload is appended unchanged');

  // ── provider audio -> Twilio media ──
  const chunk = Buffer.alloc(1600, 0x55).toString('base64'); // 200 ms
  handleProviderMessage(s1, { type: 'response.created' });
  handleProviderMessage(s1, { type: 'response.output_audio.delta', item_id: 'item_A', content_index: 0, delta: chunk });
  const media = s1.twilioWs.sent.filter((m) => m.event === 'media');
  check(media.length === 1 && media[0].media.payload === chunk && media[0].streamSid === 'MZtest', 'response.output_audio.delta is forwarded to Twilio as media');
  check(s1.audioProduced && s1.agentSpeaking && s1.playback.itemId === 'item_A', 'audio marks the call as speaking and tracks the playing item');

  // ── transcripts -> utterances ──
  handleProviderMessage(s1, { type: 'response.output_audio_transcript.delta', delta: 'Hi there, ' });
  handleProviderMessage(s1, { type: 'response.output_audio_transcript.done', transcript: 'Hi there, what time do you open?' });
  handleProviderMessage(s1, { type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1', delta: 'We open' });
  handleProviderMessage(s1, { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'We open at nine.' });
  await sleep(450); // callee settle
  const evs = (callRecord(s1.callSid).events || []).filter((e) => e.type === 'utterance');
  const agentU = evs.find((e) => e.speaker === 'agent');
  const calleeU = evs.find((e) => e.speaker === 'callee');
  check(agentU && agentU.text === 'Hi there, what time do you open?', 'agent transcript becomes an utterance event');
  check(calleeU && calleeU.text === 'We open at nine.' && evs.filter((e) => e.speaker === 'callee').length === 1, 'callee transcript (completed only, deltas ignored) becomes one utterance');
  check(agentU && JSON.stringify(Object.keys(agentU).sort()) === JSON.stringify(['speaker', 'text', 'ts', 'type']), 'utterance shape is {type, speaker, text, ts}');
  check(s1.transcript.some((l) => l.role === 'them' && l.text === 'We open at nine.'), 'callee line is in the call transcript');

  // ── barge-in: cancel + truncate at the played ms + Twilio clear ──
  const s2 = liveOpenAI();
  handleProviderMessage(s2, { type: 'response.created' });
  const sec = Buffer.alloc(8000, 0x55).toString('base64'); // 1000 ms
  handleProviderMessage(s2, { type: 'response.output_audio.delta', item_id: 'item_B', content_index: 0, delta: sec });
  handleProviderMessage(s2, { type: 'response.output_audio.delta', item_id: 'item_B', content_index: 0, delta: sec });
  s2.playback.startAt = Date.now() - 400; // caller has heard ~400 ms
  s2.agentSpeakStartedAt = Date.now() - 1000;
  handleProviderMessage(s2, { type: 'input_audio_buffer.speech_started', item_id: 'u2', audio_start_ms: 100 });
  await sleep(400); // BARGE_IN_CONFIRM_MS (280) elapses
  const cancel = ofType(s2.grokWs, 'response.cancel');
  const trunc = ofType(s2.grokWs, 'conversation.item.truncate')[0];
  const clear = s2.twilioWs.sent.filter((m) => m.event === 'clear');
  check(cancel.length === 1, 'barge-in sends response.cancel');
  check(trunc && trunc.item_id === 'item_B' && trunc.content_index === 0 && trunc.audio_end_ms >= 600 && trunc.audio_end_ms <= 900,
    `barge-in truncates the playing item at the played ms (${trunc && trunc.audio_end_ms})`);
  check(clear.length === 1 && clear[0].streamSid === 'MZtest', 'barge-in clears the Twilio buffer');
  check(!s2.agentSpeaking && s2.playback === null, 'barge-in resets speaking/playback state');
  const order = s2.grokWs.sent.map((m) => m.type);
  check(order.indexOf('response.cancel') < order.indexOf('conversation.item.truncate'), 'cancel precedes truncate');

  // ── function call -> tool result + response.create (set_voice after audio is refused) ──
  const before = s1.grokWs.sent.length;
  handleProviderMessage(s1, { type: 'response.function_call_arguments.done', call_id: 'call_v', item_id: 'fc1', arguments: '{"voice":"cedar"}' }); // no name: ignored
  handleProviderMessage(s1, { type: 'response.done' });
  handleProviderMessage(s1, { type: 'response.output_item.done', item: { type: 'function_call', name: 'set_voice', call_id: 'call_v', arguments: '{"voice":"cedar"}' } });
  const after = s1.grokWs.sent.slice(before);
  const out = after.find((m) => m.type === 'conversation.item.create' && m.item.type === 'function_call_output');
  check(out && out.item.call_id === 'call_v' && JSON.parse(out.item.output).ok === false && JSON.parse(out.item.output).error.includes(OPENAI_VOICE_SWITCH_ERROR),
    'set_voice after audio returns ok:false "voice switching is not supported mid-call on openai"');
  check(after.some((m) => m.type === 'response.create'), 'tool result is followed by response.create');
  check(after.filter((m) => m.type === 'conversation.item.create').length === 1, 'the same call_id is handled once');

  // press_digits through the GA function-call event (name present) returns a tool result.
  const b2 = s1.grokWs.sent.length;
  handleProviderMessage(s1, { type: 'response.function_call_arguments.done', name: 'press_digits', call_id: 'call_d', arguments: '{"digits":"7"}' });
  const dOut = s1.grokWs.sent.slice(b2).find((m) => m.type === 'conversation.item.create' && m.item.call_id === 'call_d');
  check(dOut && JSON.parse(dOut.item.output).ok === false, 'press_digits guard result goes back as function_call_output (digit 7 never announced)');

  // ── voice switching ──
  const s3 = liveOpenAI({ voice: 'coral' });
  const r = switchSessionVoice(s3, 'cedar', { announce: false });
  const vu = ofType(s3.grokWs, 'session.update').pop();
  check(r.ok && vu && vu.session.type === 'realtime' && vu.session.audio.output.voice === 'cedar', 'before any audio, a switch sends audio.output.voice');
  handleProviderMessage(s3, { type: 'session.updated', session: { audio: { output: { voice: 'cedar', format: { type: 'audio/pcmu' } } } } });
  check((await r.confirmed) === true, 'and is confirmed by the GA echo');
  handleProviderMessage(s3, { type: 'response.output_audio.delta', item_id: 'i', delta: chunk });
  const r2 = switchSessionVoice(s3, 'ash', { announce: true });
  check(!r2.ok && r2.unsupported && r2.error === OPENAI_VOICE_SWITCH_ERROR, 'after audio, a switch is refused with the documented message');
  check(!switchSessionVoice(s3, 'rex').ok, 'xAI voice names are not openai voices');

  // ── HTTP: /voice 409, /call provider selection, /health ──
  const created = [];
  // twilioClient.calls must be both callable (calls(sid).update) and have .create
  const callsFn = Object.assign(() => ({ update: async () => ({}) }), { create: async (o) => { created.push(o); return { sid: newSid(), status: 'queued' }; } });
  srv.setTwilioClientForTests({ calls: callsFn });

  const server = http.createServer(app);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  try {
    sessionsByCallSid.set(s3.callSid, s3);
    const v = await request(port, 'POST', '/voice', { callSid: s3.callSid, voice: 'ash' });
    check(v.status === 409 && v.json.error === OPENAI_VOICE_SWITCH_ERROR, `/voice on an openai call after audio is 409 (${v.status})`);

    const h = await request(port, 'GET', '/health');
    const p = h.json.providers;
    check(h.json.providerDefault === 'xai' && h.json.voiceDefault === 'rex' && h.json.model === 'grok-voice-latest', '/health top level still describes the default (xai) provider');
    check(p.xai.configured === true && p.openai.configured === true && p.openai.model === 'gpt-realtime-2.1' && p.openai.miniModel === 'gpt-realtime-2.1-mini' && p.openai.voiceDefault === 'marin', '/health providers block');
    check(p.openai.voices.length === 10 && p.openai.voices.includes('cedar') && JSON.stringify(p.xai.voices) === '["ara","eve","rex","sal"]', '/health lists per-provider voices');
    check(!h.raw.includes('sk-test') && !h.raw.includes('xai-test'), '/health exposes no keys');

    const bad = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', provider: 'acme' });
    check(bad.status === 400 && /unknown provider/.test(bad.json.error), 'unknown provider is 400');
    const badVoice = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', provider: 'openai', voice: 'rex' });
    check(badVoice.status === 400 && /unknown openai voice/.test(badVoice.json.error), 'voice is validated against the chosen provider');
    const badXVoice = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', voice: 'marin' });
    check(badXVoice.status === 400 && /unknown xai voice/.test(badXVoice.json.error), 'xai voice list is enforced too');
    const badModel = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', provider: 'xai', model: 'mini' });
    check(badModel.status === 400, 'model "mini" is openai only');
    const badModel2 = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', provider: 'openai', model: 'gpt-4o; drop' });
    check(badModel2.status === 400, 'malformed model is rejected');
    check(created.length === 0, 'no Twilio call was placed for rejected requests');

    const ok = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', provider: 'openai', model: 'mini', voice: 'Cedar' });
    check(ok.status === 200 && ok.json.provider === 'openai' && ok.json.model === 'gpt-realtime-2.1-mini' && ok.json.voice === 'cedar', '/call provider openai + model mini + voice cedar');
    const rec = callRecord(ok.json.call_id);
    check(rec && rec.provider === 'openai' && rec.model === 'gpt-realtime-2.1-mini', 'call record stores provider and model');
    const live = sessionsByCallSid.get(ok.json.call_id);
    check(live && live.provider === 'openai' && live.voice === 'cedar', 'session runs on openai with the requested voice');

    const xOk = await request(port, 'POST', '/call', { to: '+15005550006', instructions: 'x', voice: 'eve' });
    check(xOk.status === 200 && xOk.json.provider === 'xai' && xOk.json.model === 'grok-voice-latest' && xOk.json.voice === 'eve', 'default provider is xai');
    check(created.length === 2, 'only the two valid calls reached Twilio');
  } finally {
    server.close();
  }

  check(providerRegistry.get('openai').realtimeUrl('gpt-realtime-2.1') === 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1', 'openai realtime URL');
  const hdr = providerRegistry.get('openai').headers('k');
  check(hdr.Authorization === 'Bearer k' && !Object.keys(hdr).some((k) => /openai-beta/i.test(k)), 'Bearer auth, no OpenAI-Beta header');

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('openai provider tests passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
