#!/usr/bin/env node
'use strict';

// Barge-in while Twilio is still playing buffered agent audio (after response.done), playback marks, truncation at
// the last acknowledged mark, delayed / lost marks, and provider-cancelled responses. No sockets, no network.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
delete process.env.VOICE_PROVIDER;
delete process.env.BARGE_IN_CONFIRM_MS;
delete process.env.BARGE_IN_COOLDOWN_MS;
delete process.env.BARGE_IN_MIN_AGENT_MS;

const crypto = require('crypto');
const srv = require('../src/server.js');

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONFIRM_WAIT = 450; // BARGE_IN_CONFIRM_MS default 280 + margin

function call(provider = 'openai') {
  const callSid = `CA${crypto.randomBytes(16).toString('hex')}`;
  const s = srv.createSession({ callSid, goal: 'Ask about the order', style: 'agent', opener: 'Hi.', provider });
  const toProvider = [];
  const toTwilio = [];
  s.grokWs = { readyState: 1, send: (m) => toProvider.push(JSON.parse(m)), close() {} };
  s.twilioWs = { readyState: 1, send: (m) => toTwilio.push(JSON.parse(m)), close() {} };
  s.streamSid = 'MZbarge';
  s.openerSent = true;
  return { s, toProvider, toTwilio };
}

/** ms of μ-law audio for one item, in 200 ms deltas (1600 bytes each). */
function speak(s, itemId, ms) {
  for (let sent = 0; sent < ms; sent += 200) {
    srv.handleProviderMessage(s, { type: 'response.output_audio.delta', item_id: itemId, content_index: 0, delta: Buffer.alloc(1600, 0x55).toString('base64') });
  }
}
const marksSent = (tw) => tw.filter((m) => m.event === 'mark').map((m) => m.mark.name);
const echo = (s, name) => srv.handleTwilioMessage(s, JSON.stringify({ event: 'mark', streamSid: 'MZbarge', mark: { name } }));
const clears = (tw) => tw.filter((m) => m.event === 'clear').length;

(async () => {
  // ── 1. The reported bug: ~4 s of audio, response.done, no mark echoed yet, then the callee talks ──
  {
    const { s, toProvider, toTwilio } = call('openai');
    srv.handleProviderMessage(s, { type: 'response.created' });
    speak(s, 'item_A', 4000);
    srv.handleProviderMessage(s, { type: 'response.done', response: { status: 'completed' } });
    const marks = marksSent(toTwilio);
    check(marks.length >= 10 && /^resp_/.test(marks[marks.length - 1]), 'marks sent through the audio plus a final mark at response end');
    check(!s.agentSpeaking && srv.agentAudible(s) && srv.playbackActive(s), 'generation over, Twilio playback still active');
    srv.handleProviderMessage(s, { type: 'input_audio_buffer.speech_started' });
    check(Boolean(s.bargeInTimer), 'speech_started after response.done arms the interruption timer');
    await sleep(CONFIRM_WAIT);
    check(clears(toTwilio) === 1, 'confirmed speech -> Twilio clear');
    const tr = toProvider.find((m) => m.type === 'conversation.item.truncate');
    check(tr && tr.item_id === 'item_A' && tr.audio_end_ms >= 0 && tr.audio_end_ms < 4000, 'OpenAI: unheard audio truncated (conversation.item.truncate)');
    check(!srv.playbackActive(s) && s.playbackMarks.length === 0, 'clear resets the pending marks');
    // Twilio echoes the voided marks after a clear; they must not count as heard audio.
    for (const n of marks) echo(s, n);
    check(!srv.playbackActive(s), 'echoes of cleared marks are ignored');
  }

  // ── 2. Truncation uses the last acknowledged mark ──
  {
    const { s, toProvider, toTwilio } = call('openai');
    speak(s, 'item_B', 3000);
    srv.handleProviderMessage(s, { type: 'response.done', response: { status: 'completed' } });
    const marks = marksSent(toTwilio);
    echo(s, marks[0]);
    echo(s, marks[1]);
    const heard = s.playback.ackedMs;
    check(heard > 0 && heard < 3000, `acked playback position tracked (${heard} ms)`);
    srv.handleProviderMessage(s, { type: 'input_audio_buffer.speech_started' });
    await sleep(CONFIRM_WAIT);
    const tr = toProvider.find((m) => m.type === 'conversation.item.truncate');
    check(clears(toTwilio) === 1 && tr && tr.audio_end_ms === heard, 'truncate audio_end_ms = last acknowledged mark');
  }

  // ── 3. After the final mark echoes, speech does NOT clear ──
  {
    const { s, toProvider, toTwilio } = call('openai');
    speak(s, 'item_C', 1000);
    srv.handleProviderMessage(s, { type: 'response.done', response: { status: 'completed' } });
    for (const n of marksSent(toTwilio)) echo(s, n);
    check(!srv.agentAudible(s), 'all marks echoed -> playback finished');
    srv.handleProviderMessage(s, { type: 'input_audio_buffer.speech_started' });
    await sleep(CONFIRM_WAIT);
    check(!s.bargeInTimer && clears(toTwilio) === 0 && !toProvider.some((m) => m.type === 'response.cancel'), 'speech after playback finished -> no clear, no cancel');
  }

  // ── 4. Delayed marks: estimated end passed, mark not back yet -> still interruptible; lost marks time out ──
  {
    const { s, toTwilio } = call('openai');
    speak(s, 'item_D', 400);
    srv.handleProviderMessage(s, { type: 'response.done', response: { status: 'completed' } });
    s.playbackEndsAt = Date.now() - 500;
    check(srv.agentAudible(s), 'mark delayed past the estimated end -> playback still active');
    srv.handleProviderMessage(s, { type: 'input_audio_buffer.speech_started' });
    await sleep(CONFIRM_WAIT);
    check(clears(toTwilio) === 1, 'delayed mark -> barge-in still clears');
    const { s: s2 } = call('openai');
    speak(s2, 'item_E', 400);
    srv.handleProviderMessage(s2, { type: 'response.done', response: { status: 'completed' } });
    s2.playbackEndsAt = Date.now() - 5000;
    check(!srv.agentAudible(s2), 'mark lost well past the estimate -> playback no longer counts as active');
  }

  // ── 5. Provider cancelled the response itself (OpenAI interrupt_response) before the local confirm ──
  {
    const { s, toProvider, toTwilio } = call('openai');
    speak(s, 'item_F', 3000);
    s.agentSpeakStartedAt = Date.now() - 2000;
    srv.handleProviderMessage(s, { type: 'input_audio_buffer.speech_started' });
    check(Boolean(s.bargeInTimer), 'speech while generating arms the timer');
    srv.handleProviderMessage(s, { type: 'response.done', response: { status: 'cancelled', status_details: { type: 'cancelled', reason: 'turn_detected' } } });
    check(!s.agentSpeaking, 'provider cancel ends generation');
    await sleep(CONFIRM_WAIT);
    check(clears(toTwilio) === 1 && toProvider.some((m) => m.type === 'conversation.item.truncate'), 'local confirm still clears Twilio and truncates after a provider cancel');
  }

  // ── 6. Echo / blip: speech stops before confirm -> nothing cleared ──
  {
    const { s, toTwilio } = call('openai');
    speak(s, 'item_G', 2000);
    srv.handleProviderMessage(s, { type: 'response.done', response: { status: 'completed' } });
    srv.handleProviderMessage(s, { type: 'input_audio_buffer.speech_started' });
    srv.handleProviderMessage(s, { type: 'input_audio_buffer.speech_stopped' });
    await sleep(CONFIRM_WAIT);
    check(clears(toTwilio) === 0 && srv.playbackActive(s), 'short blip during playback -> no clear, playback continues');
  }

  // ── 7. xAI: same playback-aware barge-in, no truncate ──
  {
    const { s, toProvider, toTwilio } = call('xai');
    speak(s, 'item_X', 4000);
    srv.handleProviderMessage(s, { type: 'response.done' });
    srv.handleProviderMessage(s, { type: 'input_audio_buffer.speech_started' });
    await sleep(CONFIRM_WAIT);
    check(clears(toTwilio) === 1 && toProvider.some((m) => m.type === 'response.cancel') && !toProvider.some((m) => m.type === 'conversation.item.truncate'), 'xAI: clear + cancel after response.done, no truncate');
  }

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('barge-in playback tests passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
