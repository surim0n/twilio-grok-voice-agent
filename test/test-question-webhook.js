#!/usr/bin/env node
'use strict';

const { buildQuestionPayload, createQuestionWebhook } = require('../src/question-webhook.js');

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));

function fakeLogger() {
  const lines = [];
  return { lines, log: (...a) => lines.push(['log', a.join(' ')]), warn: (...a) => lines.push(['warn', a.join(' ')]) };
}

(async () => {
  const SECRET = 'test-secret-value-123';
  const URL = 'https://hooks.example.com/q';

  // Payload shape
  const events = [{ type: 'status', status: 'in_progress' }];
  for (let i = 0; i < 10; i += 1) events.push({ type: 'utterance', speaker: i % 2 ? 'agent' : 'callee', text: `line ${i}` });
  events.push({ type: 'question', question_id: 'q_1', text: 'ignored' });
  const session = { callSid: 'CA123', direction: 'outbound', to: '+15555550100', from: '+15555550199', transcript: [] };
  const payload = buildQuestionPayload(session, {
    questionId: 'q_abc',
    question: 'Accept $40?',
    publicHost: 'calls.example.com',
    events,
    now: new Date('2026-12-09T00:00:00Z'),
  });
  const keys = ['type', 'call_id', 'question_id', 'question', 'direction', 'to', 'from', 'recent', 'answer_url', 'ts'];
  check(JSON.stringify(Object.keys(payload)) === JSON.stringify(keys), 'payload has exactly the documented keys');
  check(payload.type === 'question' && payload.call_id === 'CA123' && payload.question_id === 'q_abc', 'type/call_id/question_id');
  check(payload.direction === 'outbound' && payload.to === '+15555550100' && payload.from === '+15555550199', 'direction/to/from');
  check(payload.answer_url === 'https://calls.example.com/calls/CA123/answer', 'answer_url');
  check(payload.ts === '2026-12-09T00:00:00.000Z', 'ts');
  check(payload.recent.length === 8 && payload.recent[0].text === 'line 2' && payload.recent[7].text === 'line 9', 'recent = last 8 utterances');
  check(payload.recent.every((r) => Object.keys(r).join() === 'speaker,text' && ['agent', 'callee'].includes(r.speaker)), 'recent entries are {speaker,text}');
  const inbound = buildQuestionPayload({ ...session, direction: 'inbound', transcript: [{ role: 'them', text: 'hi' }, { role: 'agent', text: '[voice -> Rex]' }] }, { questionId: 'q', question: 'x', publicHost: 'h' });
  check(inbound.direction === 'inbound' && inbound.recent.length === 1 && inbound.recent[0].speaker === 'callee', 'falls back to session transcript, skips voice markers');

  // POST shape
  const calls = [];
  const okFetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
  const log1 = fakeLogger();
  const hook = createQuestionWebhook({ url: URL, secret: SECRET, fetchImpl: okFetch, logger: log1 });
  check(hook.enabled, 'enabled with url + secret');
  const r = await hook.send(payload);
  check(r.ok && r.attempts === 1 && calls.length === 1, 'one POST on success');
  const c = calls[0];
  check(c.url === URL && c.init.method === 'POST', 'POSTs to QUESTION_WEBHOOK_URL');
  check(c.init.headers.Authorization === `Bearer ${SECRET}`, 'Authorization: Bearer <secret>');
  check(c.init.headers['Content-Type'] === 'application/json', 'Content-Type application/json');
  check(JSON.stringify(JSON.parse(c.init.body)) === JSON.stringify(payload), 'body is the JSON payload');
  check(c.init.signal && typeof c.init.signal.aborted === 'boolean', 'request has an abort signal (timeout)');

  // One retry, then give up
  let n = 0;
  const log2 = fakeLogger();
  const flaky = createQuestionWebhook({ url: URL, secret: SECRET, retryDelayMs: 0, logger: log2, fetchImpl: async () => { n += 1; return { ok: false, status: 500 }; } });
  const r2 = await flaky.send(payload);
  check(!r2.ok && r2.attempts === 2 && n === 2, 'retries once then stops');

  // Timeout
  const slow = createQuestionWebhook({
    url: URL, secret: SECRET, timeoutMs: 50, retryDelayMs: 0, logger: fakeLogger(),
    fetchImpl: (u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))),
  });
  const t0 = Date.now();
  const r3 = await slow.send(payload);
  check(!r3.ok && r3.attempts === 2 && Date.now() - t0 < 1000, 'aborts each attempt at the timeout');

  const allLogs = [...log1.lines, ...log2.lines].map((l) => l[1]).join('\n');
  check(!allLogs.includes(SECRET), 'secret never logged');

  // Missing / empty secret disables it with one warning
  for (const secret of [undefined, '', '   ']) {
    const lg = fakeLogger();
    let called = 0;
    const off = createQuestionWebhook({ url: URL, secret, logger: lg, fetchImpl: async () => { called += 1; return { ok: true }; } });
    const rr = await off.send(payload);
    check(!off.enabled && rr.skipped && called === 0, `secret ${JSON.stringify(secret)} disables the webhook (no POST)`);
    check(lg.lines.filter((l) => l[0] === 'warn').length === 1, `secret ${JSON.stringify(secret)} logs exactly one warning`);
  }
  const lgNoUrl = fakeLogger();
  const noUrl = createQuestionWebhook({ url: '', secret: SECRET, logger: lgNoUrl });
  check(!noUrl.enabled && lgNoUrl.lines.length === 0, 'no URL: off and silent');

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('question webhook tests passed');
})();
