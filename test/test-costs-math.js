#!/usr/bin/env node
'use strict';

// Cost math and the CSV log (src/costs.js). No network: the Twilio client is a stub.
const fs = require('fs');
const os = require('os');
const path = require('path');
const c = require('../src/costs.js');

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));
const near = (a, b) => Math.abs(a - b) < 1e-9;

(async () => {
  // ── OpenAI rates and model matching ──
  const cfg = c.loadPricingConfig({}, () => {});
  check(c.resolveOpenAIRates('gpt-realtime-2.1', cfg).rates.text_out === 24, 'gpt-realtime-2.1 exact match');
  check(c.resolveOpenAIRates('gpt-realtime-2.1-mini', cfg).model_key === 'gpt-realtime-2.1-mini', 'gpt-realtime-2.1-mini does not resolve to gpt-realtime-2.1');
  check(c.resolveOpenAIRates('gpt-realtime-mini', cfg).model_key === 'gpt-realtime-mini', 'gpt-realtime-mini does not resolve to gpt-realtime');
  check(c.resolveOpenAIRates('gpt-realtime-2.1-2026-11-01', cfg).model_key === 'gpt-realtime-2.1', 'dated 2.1 snapshot -> gpt-realtime-2.1');
  check(c.resolveOpenAIRates('gpt-realtime-2.1-mini-2026-11-01', cfg).model_key === 'gpt-realtime-2.1-mini', 'dated 2.1-mini snapshot -> gpt-realtime-2.1-mini');
  check(c.resolveOpenAIRates('gpt-realtime-mini-2025-10-06', cfg).model_key === 'gpt-realtime-mini', 'dated mini snapshot -> gpt-realtime-mini');
  check(c.resolveOpenAIRates('gpt-realtime-2025-08-28', cfg).rates.text_out === 16, 'dated gpt-realtime snapshot -> gpt-realtime');
  check(c.resolveOpenAIRates('gpt-4o-realtime-preview-2025-06-03', cfg).rates.audio_in === 40, 'dated 4o preview snapshot');
  const unk = c.resolveOpenAIRates('some-future-model', cfg);
  check(unk.source === 'fallback' && unk.rates.audio_in === 32 && unk.rates.text_out === 24, 'unknown model -> gpt-realtime-2.1 rates, source fallback');
  check(c.resolveOpenAIRates('gpt-realtime', cfg).rates.image_in === 4, 'image rates default to text rates for older models');
  check(c.resolveOpenAIRates('gpt-realtime-2.1-mini', cfg).rates.image_in === 0.8, '2.1-mini image rate');

  // ── Usage accumulation ──
  const u = c.emptyUsage();
  c.addOpenAIUsage(u, {
    input_tokens: 1500, output_tokens: 800,
    input_token_details: { text_tokens: 1000, audio_tokens: 500, cached_tokens: 600, cached_tokens_details: { text_tokens: 400, audio_tokens: 200 } },
    output_token_details: { text_tokens: 100, audio_tokens: 700 },
  });
  c.addOpenAIUsage(u, {
    input_token_details: { text_tokens: 200, audio_tokens: 300, cached_tokens: 0 },
    output_token_details: { text_tokens: 50, audio_tokens: 250 },
  });
  check(u.input_text_tokens === 1200 && u.input_audio_tokens === 800 && u.output_text_tokens === 150 && u.output_audio_tokens === 950, 'multiple response.done usages accumulate');
  check(u.cached_input_tokens === 600 && u.cached_text_tokens === 400 && u.cached_audio_tokens === 200 && u.responses === 2, 'cached split from cached_tokens_details');
  const r21 = c.resolveOpenAIRates('gpt-realtime-2.1', cfg).rates;
  const expected = (
    (800 - 200) * 32 + 200 * 0.4 + (1200 - 400) * 4 + 400 * 0.4 + 950 * 64 + 150 * 24
  ) / 1e6;
  check(near(c.openaiCostUsd(u, r21), c.round6(expected)), `token cost = ${c.round6(expected)}`);

  const m = c.addOpenAIUsage(c.emptyUsage(), { input_token_details: null, output_token_details: { audio_tokens: null } });
  check(m.input_audio_tokens === 0 && m.output_audio_tokens === 0 && c.openaiCostUsd(m, r21) === 0, 'missing/null fields count as 0');
  check(c.addOpenAIUsage(c.emptyUsage(), null).responses === 0, 'no usage object -> unchanged');

  const nd = c.addOpenAIUsage(c.emptyUsage(), { input_token_details: { text_tokens: 100, audio_tokens: 1000, cached_tokens: 300 } });
  check(nd.cached_text_tokens === 100 && nd.cached_audio_tokens === 200 && nd.cached_input_tokens === 300, 'no cached_tokens_details: cached attributed to text first, then audio');
  const over = c.addOpenAIUsage(c.emptyUsage(), { input_token_details: { text_tokens: 10, audio_tokens: 10, cached_tokens: 999 } });
  check(over.cached_input_tokens === 20, 'cached tokens capped at input tokens');

  // ── Env overrides ──
  const warns = [];
  const env = c.loadPricingConfig({
    OPENAI_REALTIME_PRICING_JSON: JSON.stringify({ 'gpt-realtime-2.1': { audio_in: 30 }, 'my-model': { audio_in: 1, audio_out: 2, text_in: 3, text_out: 4 } }),
    XAI_VOICE_USD_PER_MIN: '0.1',
    TWILIO_FALLBACK_OUTBOUND_USD_PER_MIN: '0.02',
    COST_LOG_TZ: 'America/Toronto',
  }, (w) => warns.push(w));
  const ov = c.resolveOpenAIRates('gpt-realtime-2.1-2026-01-01', env);
  check(ov.rates.audio_in === 30 && ov.rates.audio_out === 64 && ov.source === 'env', 'env JSON merged over built-in rates (rates_source env)');
  check(c.resolveOpenAIRates('gpt-realtime-2.1-mini', env).source === 'builtin', 'non-overridden model stays builtin');
  const mine = c.resolveOpenAIRates('my-model', env);
  check(mine.source === 'env' && mine.rates.text_out === 4 && mine.rates.image_in === 3, 'env-only model works, image uses its text rate');
  check(env.xaiUsdPerMin === 0.1 && env.twilioOutboundUsdPerMin === 0.02 && env.twilioInboundUsdPerMin === 0.0085, 'numeric overrides parsed');
  check(env.logTimeZone === 'America/Toronto' && warns.length === 0, 'COST_LOG_TZ accepted, no warnings');
  const badWarns = [];
  const bad = c.loadPricingConfig({ OPENAI_REALTIME_PRICING_JSON: '{nope', XAI_VOICE_USD_PER_MIN: '-1', TWILIO_FALLBACK_INBOUND_USD_PER_MIN: 'abc', COST_LOG_TZ: 'Mars/Base' }, (w) => badWarns.push(w));
  check(Object.keys(bad.openaiOverrides).length === 0 && bad.xaiUsdPerMin === 0.08 && bad.twilioInboundUsdPerMin === 0.0085 && bad.logTimeZone === 'UTC', 'invalid overrides fall back to defaults');
  check(badWarns.length === 4 && badWarns.every((w) => !w.includes('{nope') && !w.includes('abc')), 'one warning per invalid value, values not echoed');
  const badKey = [];
  c.loadPricingConfig({ OPENAI_REALTIME_PRICING_JSON: '{"gpt-realtime":{"audio_in":"x"}}' }, (w) => badKey.push(w));
  check(badKey.length === 1, 'non-numeric rate rejected');

  // ── xAI ──
  check(c.xaiCostUsd(90, 0.08) === 0.12, 'xAI 90 s at 0.08/min = 0.12 (no rounding up)');
  check(c.xaiCostUsd(1, 0.08) === c.round6(0.08 / 60), 'xAI billed per second');
  const xc = c.buildCost({ provider: 'xai', model: 'grok-voice-latest', providerSeconds: 120, durationSec: 130, direction: 'outbound', ended: true, twilio: { status: 'pending' }, cfg: env });
  check(xc.provider_cost_usd === 0.2 && xc.provider_cost_basis === 'duration' && xc.rates.usd_per_min === 0.1 && xc.rates_source === 'env', 'xAI env override 0.1/min on 120 s = 0.2');
  const xd = c.buildCost({ provider: 'xai', model: 'grok-voice-latest', providerSeconds: null, durationSec: 60, direction: 'outbound', ended: true, cfg });
  check(xd.provider_cost_usd === 0.08, 'xAI falls back to call duration without provider seconds');

  // ── Twilio ──
  check(c.normalizeTwilioPrice('-0.01400', 'USD').value === 0.014, 'negative price string -> positive number');
  check(c.normalizeTwilioPrice(null) === null && c.normalizeTwilioPrice('') === null && c.normalizeTwilioPrice('x') === null, 'null/empty/garbage price -> null');
  check(c.normalizeTwilioPrice('-1.5', 'eur').unit === 'EUR', 'unit upper-cased');
  check(c.twilioFallbackUsd(61, 'outbound', cfg).usd === 0.028 && c.twilioFallbackUsd(61, 'outbound', cfg).minutes === 2, 'outbound fallback: ceil(61/60)=2 min at 0.014');
  check(c.twilioFallbackUsd(60, 'inbound', cfg).usd === 0.0085, 'inbound fallback: 60 s = 1 min at 0.0085');
  check(c.twilioFallbackUsd(0, 'outbound', cfg).usd === 0, 'zero duration -> 0');

  const mk = (seq) => {
    let n = 0;
    const client = { calls: () => ({ fetch: async () => { const v = seq[Math.min(n, seq.length - 1)]; n += 1; if (v instanceof Error) throw v; return v; } }) };
    return { client, count: () => n };
  };
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };
  let t = mk([{ price: null, priceUnit: 'USD', duration: '61' }, { price: '-0.02800', priceUnit: 'USD', duration: '61' }]);
  let r = await c.fetchTwilioPrice({ client: t.client, callSid: 'CAx', attempts: 2, delayMs: 3000, sleep });
  check(r.price && r.price.value === 0.028 && r.attempts === 2 && slept[0] === 3000, 'null then price: retried once after the delay, actual');
  t = mk([{ price: null, duration: '61' }]);
  r = await c.fetchTwilioPrice({ client: t.client, callSid: 'CAx', attempts: 2, delayMs: 0, sleep });
  check(r.price === null && t.count() === 2 && r.duration === 61, 'always null -> 2 attempts (bounded), duration kept');
  t = mk([Object.assign(new Error('boom +15555550123'), { status: 500 })]);
  r = await c.fetchTwilioPrice({ client: t.client, callSid: 'CAx', attempts: 3, delayMs: 0, sleep });
  check(r.price === null && t.count() === 3 && r.error === 'twilio fetch failed (HTTP 500)', 'fetch errors retried up to attempts, error has no message text');
  t = mk([{ price: null }]);
  r = await c.fetchTwilioPrice({ client: t.client, callSid: 'CAx', attempts: 99, delayMs: 0, sleep });
  check(t.count() === 5, 'attempts capped at 5');
  r = await c.fetchTwilioPrice({ client: { calls: () => ({ update() {} }) }, callSid: 'CAx' });
  check(r.unavailable && r.attempts === 0, 'client without fetch -> unavailable, no retries');
  t = mk([{ price: '-0.05', priceUnit: 'EUR' }]);
  r = await c.fetchTwilioPrice({ client: t.client, callSid: 'CAx', attempts: 2, delayMs: 0, sleep });
  const eur = c.buildCost({ provider: 'xai', model: 'grok-voice-latest', providerSeconds: 0, durationSec: 61, direction: 'outbound', ended: true, twilio: { status: 'actual', price: r.price }, cfg });
  check(eur.twilio_cost_status === 'estimated' && eur.twilio_price_unit === 'EUR' && eur.twilio_cost_reported === 0.05 && eur.twilio_cost_usd === 0.028 && /EUR/.test(eur.note) && eur.status === 'estimated', 'non-USD price kept, marked estimated, USD fallback summed');

  // ── cost object ──
  const oc = c.buildCost({ provider: 'openai', model: 'gpt-realtime-2.1', usage: u, durationSec: 61, direction: 'outbound', ended: true, twilio: { status: 'actual', price: { value: 0.028, unit: 'USD' } }, cfg });
  const keys = ['currency', 'status', 'twilio_cost_usd', 'twilio_cost_status', 'twilio_price_unit', 'provider', 'model', 'provider_cost_usd', 'provider_cost_basis', 'total_cost_usd', 'duration_sec', 'usage', 'rates', 'rates_source', 'updated_at'];
  check(keys.every((k) => k in oc), 'cost object has every documented key');
  check(oc.status === 'actual' && oc.total_cost_usd === c.round6(0.028 + oc.provider_cost_usd) && oc.provider_cost_basis === 'tokens', 'openai + actual Twilio: total = twilio + provider');
  check(JSON.stringify(Object.keys(oc.usage)) === JSON.stringify(['input_audio_tokens', 'cached_input_tokens', 'output_audio_tokens', 'input_text_tokens', 'output_text_tokens']), 'usage keys');
  const pend = c.buildCost({ provider: 'openai', model: 'gpt-realtime-2.1', durationSec: 10, direction: 'outbound', ended: false, cfg });
  check(pend.status === 'pending' && pend.twilio_cost_status === 'pending', 'live call -> pending');
  const est = c.buildCost({ provider: 'openai', model: 'gpt-realtime-2.1', durationSec: 10, direction: 'inbound', ended: true, twilio: { status: 'pending' }, cfg });
  check(est.status === 'estimated' && est.twilio_cost_usd === 0.0085, 'ended, Twilio not known yet -> status estimated with the fallback value');
  check(String(c.round6(0.1234567891)) === '0.123457', 'round6');

  // ── CSV ──
  check(c.dateInTz('2026-12-12T03:00:00Z', 'America/Toronto') === '2026-12-11' && c.dateInTz('2026-12-12T03:00:00Z', 'UTC') === '2026-12-12', 'date column honours the time zone');
  check(c.csvEscape('a,b') === '"a,b"' && c.csvEscape('say "hi"') === '"say ""hi"""' && c.csvEscape('a\nb') === '"a\nb"', 'RFC 4180 escaping');
  check(c.csvEscape('=SUM(A1)') === "'=SUM(A1)" && c.csvEscape('+1') === "'+1" && c.csvEscape('@x') === "'@x" && c.csvEscape('-x') === "'-x", 'formula injection guard');
  check(c.csvEscape(-1, { numeric: true }) === '-1', 'numbers are not prefixed');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'costs-csv-'));
  const file = path.join(dir, 'call-log.csv');
  const log = c.createCsvLog(file);
  await log.ensure();
  check(fs.readFileSync(file, 'utf8') === `${c.CSV_COLUMNS.join(',')}\r\n`, 'header row created when absent');
  check(c.CSV_COLUMNS.join(',') === 'date,started_at,ended_at,call_id,call_sid,direction,provider,model,duration_sec,twilio_cost_usd,twilio_cost_status,provider_cost_usd,total_cost_usd,currency,outcome,input_audio_tokens,cached_input_tokens,output_audio_tokens,input_text_tokens,output_text_tokens', 'CSV columns exactly as specified');
  const rec = (i, extra = {}) => ({
    call_id: `CA${String(i).padStart(32, '0')}`, direction: 'outbound', to: '+15555550123', from: '+15555550199',
    created_at: '2026-12-12T10:00:00.000Z', answered_at: '2026-12-12T10:00:05.000Z', ended_at: '2026-12-12T10:01:06.000Z',
    status: 'completed', outcome: { outcome: 'done', summary: 'Called +15555550123 about the bill' }, transcript: [{ text: 'secret' }], ...extra,
  });
  const cost1 = c.buildCost({ provider: 'xai', model: 'grok-voice-latest', providerSeconds: 60, durationSec: 61, direction: 'outbound', ended: true, twilio: { status: 'estimated' }, cfg });
  await log.upsert(c.csvRowFromRecord(rec(1), cost1));
  let rows = await log.readRows();
  check(rows.length === 1 && rows[0].twilio_cost_status === 'estimated' && rows[0].duration_sec === 61 && rows[0].outcome === 'done', 'row appended');
  const cost1b = c.buildCost({ provider: 'xai', model: 'grok-voice-latest', providerSeconds: 60, durationSec: 61, direction: 'outbound', ended: true, twilio: { status: 'actual', price: { value: 0.0275, unit: 'USD' } }, cfg });
  await log.upsert(c.csvRowFromRecord(rec(1), cost1b));
  rows = await log.readRows();
  check(rows.length === 1 && rows[0].twilio_cost_status === 'actual' && rows[0].twilio_cost_usd === 0.0275, 'estimated -> actual rewrites the row in place, no duplicate');
  await log.upsert(c.csvRowFromRecord(rec(1), cost1b));
  check((await log.readRows()).length === 1, 'idempotent upsert');

  // Hostile values in string fields.
  const hostile = c.csvRowFromRecord(rec(2, { model: '=HYPERLINK("x")', outcome: { outcome: 'free text, with "quotes"\nand lines' } }), { ...cost1, model: '=HYPERLINK("x"),\n"' });
  await log.upsert(hostile);
  // Concurrent upserts are serialized.
  await Promise.all(Array.from({ length: 20 }, (_, i) => log.upsert(c.csvRowFromRecord(rec(100 + i), cost1))));
  await Promise.all(Array.from({ length: 20 }, (_, i) => log.upsert(c.csvRowFromRecord(rec(100 + i), cost1b))));
  rows = await log.readRows();
  const sids = rows.map((x) => x.call_sid);
  check(rows.length === 22 && new Set(sids).size === 22, 'concurrent writes: 22 unique rows, none lost or duplicated');
  check(rows.filter((x) => x.call_sid.startsWith('CA00000000000000000000000000001')).every((x) => x.twilio_cost_status === 'actual'), 'concurrent in-place updates all applied');
  const h = rows.find((x) => x.call_sid === hostile.call_sid);
  check(h.model === '=HYPERLINK("x"),\n"' && h.outcome === 'unknown', 'hostile model round-trips; free-text outcome replaced by "unknown"');
  const raw = fs.readFileSync(file, 'utf8');
  check(raw.includes(`"'=HYPERLINK(""x""),`), 'file has the quoted, guarded formula');
  check(!/5555550123|5555550199|secret|bill/.test(raw), 'no phone numbers, transcript or summary text in the CSV');
  check(c.parseCsv(raw).every((f) => f.length === c.CSV_COLUMNS.length), 'every parsed line has 20 fields');
  check(fs.readdirSync(dir).every((f) => !f.endsWith('.tmp')), 'no temp files left behind');

  // Rollups
  const sum = c.summarizeRows([
    { date: '2026-12-11', duration_sec: 60, twilio_cost_usd: 0.014, provider_cost_usd: 0.08, total_cost_usd: 0.094 },
    { date: '2026-12-12', duration_sec: 30, twilio_cost_usd: 0.014, provider_cost_usd: 0.04, total_cost_usd: 0.054 },
    { date: '2026-12-11', duration_sec: 10, twilio_cost_usd: null, provider_cost_usd: 0.01, total_cost_usd: 0.01 },
  ]);
  check(sum.daily.length === 2 && sum.daily[0].date === '2026-12-11' && sum.daily[0].callCount === 2 && sum.daily[0].totalCostUsd === 0.104, 'daily rollup');
  check(sum.totals.callCount === 3 && sum.totals.totalDurationSec === 100 && sum.totals.totalCostUsd === 0.158, 'totals');

  fs.rmSync(dir, { recursive: true, force: true });
  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ cost math and CSV log');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
