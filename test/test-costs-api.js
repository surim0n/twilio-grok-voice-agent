#!/usr/bin/env node
'use strict';

// Cost tracking through the server: cost on records and SSE, CSV call log, /costs, refresh endpoints, auth.
// No live calls: the Twilio client is a stub and every number is a fake 555 number.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'costs-api-'));
process.env.DATA_DIR = DATA;
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key-0123456789abcdef0123456789';
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
process.env.TWILIO_AUTH_TOKEN = 'test-auth-token-not-real';
process.env.TWILIO_PRICE_RETRY_MS = '0';
process.env.ENABLE_OUTCOME_EXTRACTION = '0';
for (const k of ['COST_TRACKING', 'TWILIO_PRICE_ATTEMPTS', 'OPENAI_REALTIME_PRICING_JSON', 'XAI_VOICE_USD_PER_MIN',
  'TWILIO_FALLBACK_OUTBOUND_USD_PER_MIN', 'TWILIO_FALLBACK_INBOUND_USD_PER_MIN', 'COST_LOG_TZ', 'VOICE_PROVIDER', 'OWNER_PHONE']) {
  delete process.env[k];
}

const http = require('http');
const querystring = require('querystring');
const twilio = require('twilio');
const srv = require('../src/server.js');

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TO = '+15555550123';

function request(port, method, p, body, extraHeaders, auth = true) {
  return new Promise((resolve, reject) => {
    const form = extraHeaders && extraHeaders['content-type'] === 'application/x-www-form-urlencoded';
    const data = body ? (form ? querystring.stringify(body) : JSON.stringify(body)) : '';
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...(extraHeaders || {}) };
    if (auth) headers.authorization = `Bearer ${process.env.BRIDGE_API_KEY}`;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw || 'null'); } catch { /* not json */ }
        resolve({ status: res.statusCode, json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function signedPost(port, p, params) {
  const sig = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, `https://${process.env.PUBLIC_HOST}${p}`, params);
  return request(port, 'POST', p, params, { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig }, false);
}

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(20);
  }
  return null;
}

(async () => {
  let n = 0;
  /** sid -> list of fetch results (last one repeats) */
  const prices = new Map();
  const fetchCount = new Map();
  const calls = Object.assign((sid) => ({
    update: async () => ({}),
    fetch: async () => {
      fetchCount.set(sid, (fetchCount.get(sid) || 0) + 1);
      const seq = prices.get(sid) || [{ price: null }];
      const v = seq[Math.min(fetchCount.get(sid) - 1, seq.length - 1)];
      if (v instanceof Error) throw v;
      return v;
    },
  }), {
    create: async () => { n += 1; return { sid: `CA${String(n).padStart(32, 'a')}`, status: 'queued' }; },
  });
  srv.setTwilioClientForTests({ calls });
  const server = http.createServer(srv.app);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  const csvFile = path.join(DATA, 'call-log.csv');

  try {
    await until(() => fs.existsSync(csvFile));
    check(fs.readFileSync(csvFile, 'utf8').startsWith('date,started_at,ended_at,call_id,call_sid,'), 'call-log.csv created with header on startup');

    // ── 401 on every new endpoint ──
    for (const [method, p] of [['GET', '/costs'], ['GET', '/costs/csv'], ['GET', '/costs?refresh=1'], ['POST', `/calls/CA${'0'.repeat(32)}/refresh-cost`], ['GET', `/calls/CA${'0'.repeat(32)}?refreshCost=1`]]) {
      const r = await request(port, method, p, null, {}, false);
      check(r.status === 401, `${method} ${p} without token -> 401`);
    }

    // ── OpenAI call: tokens + actual Twilio price after one null ──
    const a = await request(port, 'POST', '/call', { to: TO, instructions: 'Ask about the invoice', provider: 'openai' });
    const sidA = a.json.call_id;
    const sa = srv.sessionsByCallSid.get(sidA);
    prices.set(sidA, [{ price: null, priceUnit: 'USD', duration: '61' }, { price: '-0.02800', priceUnit: 'USD', duration: '61' }]);
    const usage = {
      input_tokens: 1500, output_tokens: 800,
      input_token_details: { text_tokens: 1000, audio_tokens: 500, cached_tokens: 600, cached_tokens_details: { text_tokens: 400, audio_tokens: 200 } },
      output_token_details: { text_tokens: 100, audio_tokens: 700 },
    };
    srv.handleProviderMessage(sa, { type: 'response.done', response: { status: 'completed', usage } }, { sendGrok() {} });
    srv.handleProviderMessage(sa, { type: 'response.done', response: { status: 'completed', usage } }, { sendGrok() {} });
    check(sa.usage && sa.usage.input_audio_tokens === 1000 && sa.usage.responses === 2, 'response.done usage accumulated on the session');

    const live = await request(port, 'GET', `/calls/${sidA}`);
    check(live.json.cost && live.json.cost.status === 'pending' && live.json.cost.provider === 'openai' && live.json.cost.usage.output_audio_tokens === 1400, 'GET /calls/:id has a live cost (pending) with usage');
    check(!('twilio_price' in live.json), 'internal twilio_price not exposed');

    await signedPost(port, '/twilio/status', { CallSid: sidA, CallStatus: 'in-progress' });
    // SSE: subscribe, then the call ends.
    const sseText = await new Promise((resolve) => {
      let buf = '';
      const req = http.request({ host: '127.0.0.1', port, path: `/calls/${sidA}/stream`, headers: { authorization: `Bearer ${process.env.BRIDGE_API_KEY}` } }, (res) => {
        res.on('data', (c) => { buf += c; });
        res.on('end', () => resolve(buf));
      });
      req.end();
      setTimeout(() => signedPost(port, '/twilio/status', { CallSid: sidA, CallStatus: 'completed', CallDuration: '61' }), 50);
      setTimeout(() => { req.destroy(); resolve(`${buf}\n[timeout]`); }, 5000);
    });
    const evs = sseText.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    const ended = evs.find((e) => e.type === 'status' && e.status === 'ended');
    const costEv = evs.find((e) => e.type === 'cost');
    const outcomeEv = evs.find((e) => e.type === 'outcome');
    check(ended && ended.cost && ended.cost.status === 'estimated' && ended.cost.twilio_cost_status === 'pending', 'ended event carries the cost (estimated, Twilio pending)');
    check(costEv && costEv.cost.status === 'actual' && costEv.cost.twilio_cost_usd === 0.028, 'follow-up "cost" event with the actual Twilio price');
    check(outcomeEv && outcomeEv.cost && typeof outcomeEv.cost.total_cost_usd === 'number', 'outcome (completion) event carries the cost');
    check(!sseText.includes('[timeout]'), 'stream closed once outcome and cost settled');
    check(fetchCount.get(sidA) === 2, 'Twilio price fetched twice (null, then price)');

    const recA = (await request(port, 'GET', `/calls/${sidA}`)).json;
    const ca = recA.cost;
    check(ca && ca.status === 'actual' && ca.twilio_cost_status === 'actual' && ca.twilio_cost_usd === 0.028 && ca.duration_sec === 61, 'record cost actual, duration from Twilio');
    check(ca.provider_cost_basis === 'tokens' && ca.rates_source === 'builtin' && ca.rates.audio_out === 64 && ca.model === 'gpt-realtime-2.1', 'openai token basis with built-in 2.1 rates');
    const expectProvider = Math.round(((1000 - 400) * 32 + 400 * 0.4 + (2000 - 800) * 4 + 800 * 0.4 + 1400 * 64 + 200 * 24) / 1e6 * 1e6) / 1e6;
    check(ca.provider_cost_usd === expectProvider && ca.total_cost_usd === Math.round((expectProvider + 0.028) * 1e6) / 1e6, `provider cost ${expectProvider}, total = provider + Twilio`);
    const onDisk = JSON.parse(fs.readFileSync(path.join(DATA, 'calls', `${sidA}.json`), 'utf8'));
    check(onDisk.cost && onDisk.cost.status === 'actual', 'cost persisted in the call record JSON');
    const listed = (await request(port, 'GET', '/calls')).json.calls.find((c) => c.call_id === sidA);
    check(listed && listed.cost && listed.cost.total_cost_usd === ca.total_cost_usd, 'GET /calls items include cost');

    let rows = (await request(port, 'GET', '/costs')).json.calls;
    check(rows.length === 1 && rows[0].call_sid === sidA && rows[0].twilio_cost_status === 'actual' && rows[0].total_cost_usd === ca.total_cost_usd && rows[0].input_audio_tokens === 1000, 'CSV row written for the finished call');

    // ── xAI call: Twilio price never final -> estimated, then refresh -> actual ──
    const b = await request(port, 'POST', '/call', { to: TO, instructions: 'x', provider: 'xai' });
    const sidB = b.json.call_id;
    const sb = srv.sessionsByCallSid.get(sidB);
    sb.providerSessionMs = 90000; // 90 s of provider session
    srv.persistCall(sb);
    prices.set(sidB, [{ price: null, duration: '95' }]);
    await signedPost(port, '/twilio/status', { CallSid: sidB, CallStatus: 'completed', CallDuration: '95' });
    const cb = await until(async () => {
      const r = (await request(port, 'GET', `/calls/${sidB}`)).json;
      return r.cost && r.cost.twilio_cost_status === 'estimated' ? r.cost : null;
    });
    check(cb && cb.twilio_cost_usd === 0.028 && cb.provider_cost_usd === 0.12 && cb.provider_cost_basis === 'duration' && cb.status === 'estimated', 'xAI: 90 s at 0.08 = 0.12; Twilio estimated ceil(95/60)=2 min x 0.014');
    check(fetchCount.get(sidB) === 2, 'bounded retry: exactly 2 fetches');

    // A bad date and filters
    for (const q of ['?date=2026-13-01', '?date=yesterday', '?from=2026-12-10&to=2026-12-01', '?from=2026-02-30', '?date=2026-12-01&from=2026-12-01']) {
      check((await request(port, 'GET', `/costs${q}`)).status === 400, `/costs${q} -> 400`);
    }
    check((await request(port, 'GET', '/costs/csv?date=nope')).status === 400, '/costs/csv bad date -> 400');

    // Rows on other days (no records behind them).
    const today = rows[0].date;
    const extra = (sid, date, total) => srv.callLog.upsert({
      date, started_at: `${date}T10:00:00.000Z`, ended_at: `${date}T10:01:00.000Z`, call_id: sid, call_sid: sid, direction: 'inbound',
      provider: 'xai', model: 'grok-voice-latest', duration_sec: 60, twilio_cost_usd: 0.0085, twilio_cost_status: 'actual',
      provider_cost_usd: total - 0.0085, total_cost_usd: total, currency: 'USD', outcome: 'done',
      input_audio_tokens: 0, cached_input_tokens: 0, output_audio_tokens: 0, input_text_tokens: 0, output_text_tokens: 0,
    });
    await extra(`CA${'1'.repeat(32)}`, '2026-12-01', 0.0885);
    await extra(`CA${'2'.repeat(32)}`, '2026-12-01', 0.1);
    await extra(`CA${'3'.repeat(32)}`, '2026-12-05', 0.2);

    const all = (await request(port, 'GET', '/costs')).json;
    check(all.currency === 'USD' && all.calls.length === 5 && all.totals.callCount === 5, '/costs lists every row');
    const d1 = all.daily.find((d) => d.date === '2026-12-01');
    check(d1 && d1.callCount === 2 && d1.totalCostUsd === 0.1885 && d1.totalDurationSec === 120 && d1.twilioCostUsd === 0.017, 'daily rollup for 2026-12-01');
    check(all.daily.map((d) => d.date).join() === ['2026-12-01', '2026-12-05', today].join(), 'daily sorted by date');
    const one = (await request(port, 'GET', '/costs?date=2026-12-05')).json;
    check(one.calls.length === 1 && one.totals.totalCostUsd === 0.2 && one.daily.length === 1, '?date filters to one day');
    const range = (await request(port, 'GET', '/costs?from=2026-12-01&to=2026-12-05')).json;
    check(range.calls.length === 3 && range.totals.callCount === 3, '?from/?to inclusive');
    check(typeof all.calls[0].duration_sec === 'number' && typeof all.calls[0].total_cost_usd === 'number', 'numbers are numbers');

    const csv = await request(port, 'GET', '/costs/csv?from=2026-12-01&to=2026-12-01');
    check(csv.status === 200 && /^text\/csv/.test(csv.headers['content-type']) && /attachment; filename="call-log.csv"/.test(csv.headers['content-disposition']), '/costs/csv content type + attachment');
    const lines = csv.raw.trim().split(/\r\n/);
    check(lines[0].startsWith('date,started_at') && lines.length === 3, '/costs/csv header + filtered rows');
    const emptyCsv = await request(port, 'GET', '/costs/csv?date=2020-01-01');
    check(emptyCsv.raw.trim().split(/\r\n/).length === 1, 'header always included, even with no rows');

    // ?refresh=1: the estimated xAI call becomes actual.
    prices.set(sidB, [{ price: '-0.02660', priceUnit: 'USD', duration: '95' }]);
    const ref = (await request(port, 'GET', `/costs?refresh=1&date=${today}`)).json;
    const rb = ref.calls.find((r) => r.call_sid === sidB);
    check(ref.refreshed === 1 && rb.twilio_cost_status === 'actual' && rb.twilio_cost_usd === 0.0266 && rb.total_cost_usd === 0.1466, '?refresh=1 updates the estimated call (CSV + totals)');
    check(JSON.parse(fs.readFileSync(path.join(DATA, 'calls', `${sidB}.json`), 'utf8')).cost.twilio_cost_status === 'actual', '?refresh=1 updates the call record JSON');
    const csvRaw = fs.readFileSync(csvFile, 'utf8');
    check(csvRaw.split(/\r\n/).filter((l) => l.includes(sidB)).length === 1, 'no duplicate CSV row after refresh');
    check(!/555555012|5550199/.test(csvRaw), 'no phone numbers in the CSV');

    // POST /calls/:id/refresh-cost and GET ?refreshCost=1
    const c3 = await request(port, 'POST', '/call', { to: TO, instructions: 'x', provider: 'xai' });
    const sidC = c3.json.call_id;
    prices.set(sidC, [Object.assign(new Error('network'), { status: 503 })]);
    await signedPost(port, '/twilio/status', { CallSid: sidC, CallStatus: 'completed', CallDuration: '30' });
    await until(async () => ((await request(port, 'GET', `/calls/${sidC}`)).json.cost || {}).twilio_cost_status === 'estimated');
    check(fetchCount.get(sidC) === 2, 'fetch errors: bounded to 2 attempts, then estimated');
    prices.set(sidC, [{ price: '-0.0140', priceUnit: 'USD' }]);
    const before = fetchCount.get(sidC);
    const pr = await request(port, 'POST', `/calls/${sidC}/refresh-cost`);
    check(pr.status === 200 && pr.json.cost.twilio_cost_status === 'actual' && pr.json.cost.twilio_cost_usd === 0.014 && fetchCount.get(sidC) === before + 1, 'POST /calls/:id/refresh-cost -> actual (one fetch)');
    prices.set(sidC, [{ price: '-0.0150', priceUnit: 'USD' }]);
    const gr = await request(port, 'GET', `/calls/${sidC}?refreshCost=1`);
    check(gr.status === 200 && gr.json.cost.twilio_cost_usd === 0.015 && gr.json.call_id === sidC, 'GET /calls/:id?refreshCost=1 refreshes and returns the call');
    check((await request(port, 'POST', `/calls/CA${'f'.repeat(32)}/refresh-cost`)).status === 404, 'refresh-cost unknown id -> 404');
    check((await request(port, 'GET', `/calls/CA${'f'.repeat(32)}?refreshCost=1`)).status === 404, 'refreshCost unknown id -> 404');
    const rowsC = (await request(port, 'GET', '/costs')).json.calls.filter((r) => r.call_sid === sidC);
    check(rowsC.length === 1 && rowsC[0].twilio_cost_usd === 0.015, 'refresh updates the CSV row in place');

    // Not-connected call: outcome no_answer in the CSV, zero cost.
    const d = await request(port, 'POST', '/call', { to: TO, instructions: 'x', provider: 'xai' });
    await signedPost(port, '/twilio/status', { CallSid: d.json.call_id, CallStatus: 'no-answer' });
    const rd = await until(async () => (await request(port, 'GET', '/costs')).json.calls.find((r) => r.call_sid === d.json.call_id));
    check(rd && rd.outcome === 'no_answer' && rd.total_cost_usd === 0 && rd.duration_sec === 0, 'no-answer call -> CSV row, outcome no_answer, zero cost');

    // providerSessionSeconds counts open + closed sockets.
    const fake = { providerSessionMs: 1000, providerLiveSockets: new Map([[{}, Date.now() - 2000]]) };
    const secs = srv.providerSessionSeconds(fake);
    check(secs >= 3 && secs < 3.5, 'provider session seconds = closed + open sockets');
  } finally {
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ cost tracking API');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
