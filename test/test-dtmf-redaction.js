#!/usr/bin/env node
'use strict';

// Keypad digits (agent press_digits, operator presses, far-end keypresses, rejected presses) never reach console
// logs, transcripts, events, the stored record or outcome-extraction input; only a key count does
// ("[DTMF: 5 digits, sent]"). Also: no call-goal excerpts or suppressed-speech fragments in routine logs.
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
delete process.env.VOICE_PROVIDER;
delete process.env.LOG_TRANSCRIPTS;
delete process.env.ENABLE_OUTCOME_EXTRACTION;

const fs = require('fs');
const path = require('path');
const srv = require('../src/server.js');
const outcomeLib = require('../src/outcome.js');

let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Capture everything the bridge logs.
const logged = [];
const real = { log: console.log, warn: console.warn, error: console.error };
for (const k of ['log', 'warn', 'error']) {
  console[k] = (...a) => { logged.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
}
const out = (m) => real.log(m);
const ok = (m) => { out(`  ✓ ${m}`); };
const bad = (m) => { real.error(`  ✗ ${m}`); failed += 1; };
const expect = (cond, m) => (cond ? ok(m) : bad(m));

// Fixed call SID without the digit runs under test.
const CALL_SID = `CA${'ab'.repeat(16)}`;
const SECRET = '1234';
const GOAL = 'Check the balance on the account. Goal text that must stay out of logs.';

(async () => {
  const s = srv.createSession({ callSid: CALL_SID, goal: GOAL, style: 'agent', opener: 'Hi.', provider: 'openai' });
  // The number the agent was legitimately given lives in context (not persisted), so the record can be checked for it.
  s.context = `Account number ${SECRET}.`;
  const toProvider = [];
  const toTwilio = [];
  s.grokWs = { readyState: 1, send: (m) => toProvider.push(JSON.parse(m)), close() {} };
  s.twilioWs = { readyState: 1, send: (m) => toTwilio.push(JSON.parse(m)), close() {} };
  s.streamSid = 'MZdtmf';
  srv.upsertRecord(CALL_SID, { direction: 'outbound', status: 'in-progress', provider: 'openai', instructions: 'Check the balance.' });

  // Start event: goal length only.
  srv.handleTwilioMessage(s, JSON.stringify({ event: 'start', start: { streamSid: 'MZdtmf' } }));
  s.streamSid = 'MZdtmf';

  // Far end prompts for the number; agent sends "1234#" with press_digits.
  s.transcript.push({ role: 'them', text: 'Please enter your account number followed by the pound key.', ts: Date.now() });
  srv.handleModelToolCall(s, 'press_digits', JSON.stringify({ digits: `${SECRET}#` }), 'call_dtmf_1');
  await sleep(2500);
  const toolOut = toProvider.find((m) => m.type === 'conversation.item.create' && m.item.call_id === 'call_dtmf_1');
  const toolPayload = toolOut && JSON.parse(toolOut.item.output);
  expect(toolPayload && toolPayload.ok === true && toolPayload.result === 'sent 5 digits' && !JSON.stringify(toolPayload).includes(SECRET), 'press_digits "1234#" -> tool result "sent 5 digits", no digits');
  expect(toTwilio.filter((m) => m.event === 'media').length > 10, 'tones were sent');
  expect(s.transcript.some((l) => l.text === '[DTMF: 5 digits, sent]'), 'transcript line "[DTMF: 5 digits, sent]"');

  // Rejected agent press (digit never announced, not a number entry).
  s.dtmfLocked = false;
  s.transcript.push({ role: 'them', text: 'For sales, press 1.', ts: Date.now() });
  s.dtmfLockTranscriptMark = s.transcript.length - 1;
  srv.handleModelToolCall(s, 'press_digits', JSON.stringify({ digits: '9876' }), 'call_dtmf_2');
  await sleep(50);
  const rej = toProvider.find((m) => m.type === 'conversation.item.create' && m.item.call_id === 'call_dtmf_2');
  expect(rej && JSON.parse(rej.item.output).ok === false, 'unannounced press rejected');

  // Operator press.
  s.dtmfPlaybackUntil = 0;
  await srv.playDtmf(s, `${SECRET}#`, 'operator');
  expect(s.transcript.some((l) => l.text === '[DTMF: 5 digits, sent by operator]'), 'operator press -> "[DTMF: 5 digits, sent by operator]"');

  // Far end presses a key.
  srv.handleTwilioMessage(s, JSON.stringify({ event: 'dtmf', dtmf: { digit: '7', track: 'inbound_track' } }));
  expect(s.transcript.some((l) => l.text === '[DTMF: 1 digit, received]'), 'incoming keypress -> "[DTMF: 1 digit, received]"');

  // Suppressed stage direction: no speech fragment in logs.
  srv.handleGrokEvent(s, { type: 'response.output_audio_transcript.done', transcript: '(waits zebra)' });

  srv.persistCall(s);
  const rec = srv.callRecord(CALL_SID);
  const recJson = JSON.stringify(rec);
  const logText = logged.join('\n');
  const events = rec.events || [];
  const dtmfEvents = events.filter((e) => e.type === 'dtmf');

  expect(!logText.includes(SECRET) && !logText.includes('9876'), 'console output never contains the sent or rejected digits');
  expect(!/digit=7|digits=/.test(logText), 'console output has no digit= / digits= fields');
  expect(/dtmf received 1 digit/.test(logText) && /in-band source=agent 5 digits/.test(logText), 'logs carry key counts');
  expect(!logText.includes('Goal text') && /goal_chars=\d+/.test(logText), 'start log carries the goal length, not an excerpt');
  expect(!logText.includes('zebra') && /suppressed (?:stage direction|tool message) .*chars=\d+/.test(logText), 'suppressed speech logged by length only');
  expect(!s.transcript.some((l) => l.text.includes(SECRET) || l.text.includes('9876') || /DTMF.*7/.test(l.text)), 'live transcript has no digits');
  expect(dtmfEvents.length === 3 && dtmfEvents.every((e) => !('digits' in e) && !('digit' in e) && typeof e.count === 'number'), 'dtmf events carry count only');
  expect(dtmfEvents.some((e) => e.direction === 'received' && e.count === 1) && dtmfEvents.filter((e) => e.direction === 'sent' && e.count === 5).length === 2, 'event counts: 2 sends of 5 keys, 1 received key');
  expect(!recJson.includes(SECRET) && !recJson.includes('9876') && !/DTMF[^"]*7/.test(recJson), 'stored record has no digits');
  await sleep(300);
  const file = path.join(process.env.DATA_DIR || '/data', 'calls', `${CALL_SID}.json`);
  if (fs.existsSync(file)) expect(!fs.readFileSync(file, 'utf8').includes(SECRET), 'record file on disk has no digits');

  // Outcome extraction input.
  let body = '';
  const fetchImpl = async (_url, opts) => {
    body = opts.body;
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"outcome":"done","summary":"Balance checked."}' } }] }) };
  };
  const lines = rec.transcript.filter((l) => l.type === 'utterance');
  await outcomeLib.extractOutcome({ provider: 'openai', apiKey: 'sk-test-not-a-real-key', model: 'm', transcript: lines, task: rec.instructions, fetchImpl, timeoutMs: 1000 });
  expect(body && !body.includes(SECRET) && body.includes('[DTMF: 5 digits, sent]'), 'extraction input has counts, not digits');
  // Older records that stored raw digits are redacted before extraction.
  const legacy = outcomeLib.transcriptText([
    { speaker: 'agent', text: '[DTMF sent 1234#]' },
    { speaker: 'agent', text: '[DTMF sent 55 (operator)]' },
    { speaker: 'callee', text: '[DTMF 7]' },
  ]);
  expect(!/1234|55|7/.test(legacy) && (legacy.match(/\[DTMF keypress\]/g) || []).length === 3, 'legacy DTMF lines redacted for extraction');

  for (const k of ['log', 'warn', 'error']) console[k] = real[k];
  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('dtmf redaction tests passed');
  process.exit(0);
})().catch((err) => { for (const k of ['log', 'warn', 'error']) console[k] = real[k]; console.error(err); process.exit(1); });
