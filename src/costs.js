/**
 * Per-call cost accounting: OpenAI Realtime token math, xAI per-minute math, Twilio price normalisation
 * and fallback estimates, the cost object stored on call records, and the CSV call log.
 *
 * Rates are USD. Built-in rates were checked on 2026-12-12 against the public OpenAI, xAI and Twilio
 * pricing pages. Rates change: override them with the env vars documented in docs/CONFIGURATION.md.
 */
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const pathMod = require('path');

const fsp = fs.promises;

/** USD per 1M tokens. image_* fall back to the text rates where OpenAI lists no image price. */
const OPENAI_PRICING = Object.freeze({
  'gpt-realtime-2.1': { audio_in: 32, audio_in_cached: 0.4, audio_out: 64, text_in: 4, text_in_cached: 0.4, text_out: 24, image_in: 5, image_in_cached: 0.5 },
  'gpt-realtime-2.1-mini': { audio_in: 10, audio_in_cached: 0.3, audio_out: 20, text_in: 0.6, text_in_cached: 0.06, text_out: 2.4, image_in: 0.8, image_in_cached: 0.08 },
  'gpt-realtime': { audio_in: 32, audio_in_cached: 0.4, audio_out: 64, text_in: 4, text_in_cached: 0.4, text_out: 16, image_in: 4, image_in_cached: 0.4 },
  'gpt-realtime-mini': { audio_in: 10, audio_in_cached: 0.3, audio_out: 20, text_in: 0.6, text_in_cached: 0.06, text_out: 2.4, image_in: 0.6, image_in_cached: 0.06 },
  'gpt-4o-realtime-preview': { audio_in: 40, audio_in_cached: 2.5, audio_out: 80, text_in: 5, text_in_cached: 2.5, text_out: 20, image_in: 5, image_in_cached: 2.5 },
});
const OPENAI_FALLBACK_MODEL = 'gpt-realtime-2.1';
const RATE_KEYS = ['audio_in', 'audio_in_cached', 'audio_out', 'text_in', 'text_in_cached', 'text_out', 'image_in', 'image_in_cached'];
const DEFAULT_XAI_USD_PER_MIN = 0.08;
const DEFAULT_TWILIO_OUTBOUND_USD_PER_MIN = 0.014;
const DEFAULT_TWILIO_INBOUND_USD_PER_MIN = 0.0085;

const CSV_COLUMNS = Object.freeze([
  'date', 'started_at', 'ended_at', 'call_id', 'call_sid', 'direction', 'provider', 'model', 'duration_sec',
  'twilio_cost_usd', 'twilio_cost_status', 'provider_cost_usd', 'total_cost_usd', 'currency', 'outcome',
  'input_audio_tokens', 'cached_input_tokens', 'output_audio_tokens', 'input_text_tokens', 'output_text_tokens',
]);
const CSV_NUMERIC = new Set([
  'duration_sec', 'twilio_cost_usd', 'provider_cost_usd', 'total_cost_usd',
  'input_audio_tokens', 'cached_input_tokens', 'output_audio_tokens', 'input_text_tokens', 'output_text_tokens',
]);

function round6(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 1e6) / 1e6;
}

function nonNegative(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function validRate(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * Read the pricing env vars. Invalid values warn once (names only, never values that could be secrets)
 * and fall back to the defaults.
 */
function loadPricingConfig(env = process.env, warn = (m) => console.warn(m)) {
  const cfg = {
    openaiOverrides: {},
    xaiUsdPerMin: DEFAULT_XAI_USD_PER_MIN,
    xaiSource: 'builtin',
    twilioOutboundUsdPerMin: DEFAULT_TWILIO_OUTBOUND_USD_PER_MIN,
    twilioInboundUsdPerMin: DEFAULT_TWILIO_INBOUND_USD_PER_MIN,
    twilioSource: 'builtin',
    logTimeZone: 'UTC',
  };
  const rawJson = String(env.OPENAI_REALTIME_PRICING_JSON || '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      const out = {};
      for (const [model, rates] of Object.entries(parsed)) {
        if (!rates || typeof rates !== 'object' || Array.isArray(rates)) throw new Error('model entry not an object');
        const entry = {};
        for (const [k, v] of Object.entries(rates)) {
          if (!RATE_KEYS.includes(k)) throw new Error(`unknown rate key ${k}`);
          if (!validRate(v)) throw new Error(`bad rate for ${k}`);
          entry[k] = v;
        }
        out[String(model).trim()] = entry;
      }
      cfg.openaiOverrides = out;
    } catch (err) {
      warn(`[costs] OPENAI_REALTIME_PRICING_JSON ignored (${(err && err.message) || 'invalid'}); using built-in rates`);
    }
  }
  const num = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === '') return { value: fallback, set: false };
    const n = Number(String(raw).trim());
    if (!Number.isFinite(n) || n < 0) {
      warn(`[costs] ${name} is not a non-negative number; using the default ${fallback}`);
      return { value: fallback, set: false };
    }
    return { value: n, set: true };
  };
  const x = num('XAI_VOICE_USD_PER_MIN', DEFAULT_XAI_USD_PER_MIN);
  cfg.xaiUsdPerMin = x.value;
  if (x.set) cfg.xaiSource = 'env';
  const to = num('TWILIO_FALLBACK_OUTBOUND_USD_PER_MIN', DEFAULT_TWILIO_OUTBOUND_USD_PER_MIN);
  const ti = num('TWILIO_FALLBACK_INBOUND_USD_PER_MIN', DEFAULT_TWILIO_INBOUND_USD_PER_MIN);
  cfg.twilioOutboundUsdPerMin = to.value;
  cfg.twilioInboundUsdPerMin = ti.value;
  if (to.set || ti.set) cfg.twilioSource = 'env';
  const tz = String(env.COST_LOG_TZ || '').trim();
  if (tz) {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: tz });
      cfg.logTimeZone = tz;
    } catch {
      warn('[costs] COST_LOG_TZ is not a valid IANA time zone; using UTC');
    }
  }
  return cfg;
}

/**
 * Rates for an OpenAI Realtime model: exact name, else the longest known prefix followed by "-"
 * (dated snapshots), else the gpt-realtime-2.1 rates with source "fallback".
 * Env overrides are merged over the built-in table; a model only in the env table must be complete
 * (missing keys are filled from the fallback model).
 */
function resolveOpenAIRates(model, cfg = {}) {
  const overrides = cfg.openaiOverrides || {};
  const names = new Set([...Object.keys(OPENAI_PRICING), ...Object.keys(overrides)]);
  const m = String(model || '').trim();
  let key = names.has(m) ? m : '';
  if (!key) {
    for (const n of names) {
      if (m.startsWith(`${n}-`) && n.length > key.length) key = n;
    }
  }
  const build = (k) => {
    const base = OPENAI_PRICING[k] || OPENAI_PRICING[OPENAI_FALLBACK_MODEL];
    const rates = { ...base, ...(overrides[k] || {}) };
    if (!OPENAI_PRICING[k]) {
      // An env-only model without image rates uses its text rates for images.
      if (!overrides[k] || overrides[k].image_in === undefined) rates.image_in = rates.text_in;
      if (!overrides[k] || overrides[k].image_in_cached === undefined) rates.image_in_cached = rates.text_in_cached;
    }
    return rates;
  };
  if (!key) return { model_key: OPENAI_FALLBACK_MODEL, rates: build(OPENAI_FALLBACK_MODEL), source: 'fallback' };
  return { model_key: key, rates: build(key), source: overrides[key] ? 'env' : 'builtin' };
}

function emptyUsage() {
  return {
    input_audio_tokens: 0,
    cached_input_tokens: 0,
    output_audio_tokens: 0,
    input_text_tokens: 0,
    output_text_tokens: 0,
    input_image_tokens: 0,
    cached_audio_tokens: 0,
    cached_text_tokens: 0,
    cached_image_tokens: 0,
    responses: 0,
  };
}

/**
 * Add one response.done `usage` to running totals (mutates and returns `totals`). Missing/null fields are 0.
 * Cached tokens are a subset of input tokens. Without cached_tokens_details, cached tokens are attributed to
 * text first, then audio, then image, each capped at that category's input count. Text-first is the
 * conservative choice: audio stays at the higher uncached rate, so the estimate never undercounts.
 */
function addOpenAIUsage(totals, usage) {
  const t = totals || emptyUsage();
  if (!usage || typeof usage !== 'object') return t;
  const inD = usage.input_token_details || {};
  const outD = usage.output_token_details || {};
  const audioIn = nonNegative(inD.audio_tokens);
  const textIn = nonNegative(inD.text_tokens);
  const imageIn = nonNegative(inD.image_tokens);
  const cached = nonNegative(inD.cached_tokens);
  const cd = inD.cached_tokens_details;
  let cAudio = 0;
  let cText = 0;
  let cImage = 0;
  if (cd && typeof cd === 'object') {
    cAudio = Math.min(nonNegative(cd.audio_tokens), audioIn);
    cText = Math.min(nonNegative(cd.text_tokens), textIn);
    cImage = Math.min(nonNegative(cd.image_tokens), imageIn);
  } else if (cached > 0) {
    let left = cached;
    cText = Math.min(left, textIn);
    left -= cText;
    cAudio = Math.min(left, audioIn);
    left -= cAudio;
    cImage = Math.min(left, imageIn);
  }
  t.input_audio_tokens += audioIn;
  t.input_text_tokens += textIn;
  t.input_image_tokens += imageIn;
  t.output_audio_tokens += nonNegative(outD.audio_tokens);
  t.output_text_tokens += nonNegative(outD.text_tokens);
  t.cached_audio_tokens += cAudio;
  t.cached_text_tokens += cText;
  t.cached_image_tokens += cImage;
  t.cached_input_tokens += cd && typeof cd === 'object' ? cAudio + cText + cImage : Math.min(cached, audioIn + textIn + imageIn);
  t.responses += 1;
  return t;
}

/** USD for accumulated OpenAI token totals at the given per-1M rates. */
function openaiCostUsd(usage, rates) {
  const u = { ...emptyUsage(), ...(usage || {}) };
  const per = (n, r) => (nonNegative(n) * nonNegative(r)) / 1e6;
  const total =
    per(u.input_audio_tokens - u.cached_audio_tokens, rates.audio_in) +
    per(u.cached_audio_tokens, rates.audio_in_cached) +
    per(u.input_text_tokens - u.cached_text_tokens, rates.text_in) +
    per(u.cached_text_tokens, rates.text_in_cached) +
    per(u.input_image_tokens - u.cached_image_tokens, rates.image_in) +
    per(u.cached_image_tokens, rates.image_in_cached) +
    per(u.output_audio_tokens, rates.audio_out) +
    per(u.output_text_tokens, rates.text_out);
  return round6(total);
}

/** xAI Grok Voice: billed per second at a per-minute rate, no rounding up. */
function xaiCostUsd(seconds, usdPerMin) {
  return round6((nonNegative(seconds) / 60) * nonNegative(usdPerMin));
}

/** Twilio fallback: billed per started minute. */
function twilioFallbackUsd(durationSec, direction, cfg = {}) {
  const rate = direction === 'inbound'
    ? (cfg.twilioInboundUsdPerMin ?? DEFAULT_TWILIO_INBOUND_USD_PER_MIN)
    : (cfg.twilioOutboundUsdPerMin ?? DEFAULT_TWILIO_OUTBOUND_USD_PER_MIN);
  const d = nonNegative(durationSec);
  const minutes = d > 0 ? Math.ceil(d / 60) : 0;
  return { usd: round6(minutes * rate), minutes, usd_per_min: rate };
}

/** Twilio Call.price is a negative string like "-0.01400", or null before it is final. */
function normalizeTwilioPrice(price, unit) {
  if (price === null || price === undefined || String(price).trim() === '') return null;
  const n = parseFloat(String(price));
  if (!Number.isFinite(n)) return null;
  return { value: round6(Math.abs(n)), unit: String(unit || 'USD').trim().toUpperCase() || 'USD' };
}

const sleepMs = (ms) => new Promise((r) => {
  const t = setTimeout(r, ms);
  if (typeof t.unref === 'function') t.unref();
});

/**
 * Fetch a call's Twilio price with a bounded retry. Never throws.
 * Returns { price: {value, unit} | null, duration: number|null, attempts, error?, unavailable? }.
 */
async function fetchTwilioPrice({ client, callSid, attempts = 2, delayMs = 3000, sleep = sleepMs } = {}) {
  const max = Math.max(1, Math.min(5, Math.floor(Number(attempts) || 1)));
  let ctx;
  try {
    ctx = client && typeof client.calls === 'function' ? client.calls(callSid) : null;
  } catch {
    ctx = null;
  }
  if (!ctx || typeof ctx.fetch !== 'function') return { price: null, duration: null, attempts: 0, unavailable: true };
  let lastError = '';
  let duration = null;
  let made = 0;
  for (let i = 0; i < max; i += 1) {
    made += 1;
    try {
      const call = await ctx.fetch();
      if (call && call.duration != null && Number.isFinite(Number(call.duration))) duration = Number(call.duration);
      const p = normalizeTwilioPrice(call && call.price, call && (call.priceUnit || call.price_unit));
      if (p) return { price: p, duration, attempts: made };
    } catch (err) {
      // Only the status code: Twilio error messages can echo numbers or URLs.
      lastError = `twilio fetch failed${err && err.status ? ` (HTTP ${err.status})` : ''}`;
    }
    if (i < max - 1 && delayMs > 0) await sleep(delayMs);
  }
  return { price: null, duration, attempts: made, ...(lastError ? { error: lastError } : {}) };
}

/**
 * Build the cost object for a call.
 * @param {object} p
 * @param {'openai'|'xai'} p.provider
 * @param {string} p.model
 * @param {object} p.usage             accumulated token totals (emptyUsage shape)
 * @param {number|null} p.providerSeconds  speech-provider session seconds (xAI); null = use durationSec
 * @param {number} p.durationSec       Twilio call duration
 * @param {string} p.direction         inbound | outbound
 * @param {boolean} p.ended            call has ended
 * @param {{status: 'actual'|'estimated'|'pending', price?: {value, unit}|null, note?: string}} p.twilio
 * @param {object} p.cfg               loadPricingConfig() result
 */
function buildCost({ provider, model, usage, providerSeconds, durationSec, direction, ended, twilio = {}, cfg = {}, now = new Date() }) {
  const dur = Math.round(nonNegative(durationSec));
  const u = { ...emptyUsage(), ...(usage || {}) };
  let providerCost = 0;
  let basis = 'tokens';
  let rates = {};
  let ratesSource = 'builtin';
  if (provider === 'openai') {
    const r = resolveOpenAIRates(model, cfg);
    providerCost = openaiCostUsd(u, r.rates);
    rates = { ...r.rates, unit: 'USD per 1M tokens', model_key: r.model_key };
    ratesSource = r.source;
  } else {
    basis = 'duration';
    const secs = providerSeconds == null ? dur : nonNegative(providerSeconds);
    const perMin = cfg.xaiUsdPerMin ?? DEFAULT_XAI_USD_PER_MIN;
    providerCost = xaiCostUsd(secs, perMin);
    rates = { usd_per_min: perMin, billed_seconds: round6(secs) };
    ratesSource = cfg.xaiSource || 'builtin';
  }
  const fb = twilioFallbackUsd(dur, direction, cfg);
  let twilioStatus = twilio.status || 'pending';
  let twilioUsd = fb.usd;
  let unit = 'USD';
  const out = {};
  if (twilio.price && twilioStatus === 'actual') {
    if (twilio.price.unit === 'USD') {
      twilioUsd = twilio.price.value;
    } else {
      // Only USD is summed: keep the reported value, use the USD estimate for the total.
      twilioStatus = 'estimated';
      unit = twilio.price.unit;
      out.twilio_cost_reported = twilio.price.value;
      out.note = `Twilio reported the price in ${twilio.price.unit}; total uses the USD fallback estimate`;
    }
  }
  if (twilioStatus !== 'actual') {
    rates.twilio_fallback_usd_per_min = fb.usd_per_min;
    if (cfg.twilioSource === 'env' && ratesSource === 'builtin') ratesSource = 'env';
  }
  if (twilio.note && !out.note) out.note = twilio.note;
  const status = !ended ? 'pending' : twilioStatus === 'actual' ? 'actual' : 'estimated';
  return {
    currency: 'USD',
    status,
    twilio_cost_usd: twilioUsd,
    twilio_cost_status: twilioStatus,
    twilio_price_unit: unit,
    provider: provider === 'openai' ? 'openai' : 'xai',
    model: String(model || ''),
    provider_cost_usd: providerCost,
    provider_cost_basis: basis,
    total_cost_usd: round6(twilioUsd + providerCost),
    duration_sec: dur,
    usage: {
      input_audio_tokens: u.input_audio_tokens,
      cached_input_tokens: u.cached_input_tokens,
      output_audio_tokens: u.output_audio_tokens,
      input_text_tokens: u.input_text_tokens,
      output_text_tokens: u.output_text_tokens,
    },
    rates,
    rates_source: ratesSource,
    updated_at: now.toISOString(),
    ...out,
  };
}

// ─── CSV ───

/** YYYY-MM-DD of an ISO timestamp in an IANA time zone. */
function dateInTz(iso, timeZone = 'UTC') {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** RFC 4180 field with a formula-injection guard on string values. */
function csvEscape(value, { numeric = false } = {}) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (!numeric && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Parse RFC 4180 text into arrays of fields. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let i = 0;
  let quoted = false;
  const s = String(text || '');
  while (i < s.length) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      i += 1;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += ch === '\r' && s[i + 1] === '\n' ? 2 : 1;
    } else {
      field += ch;
      i += 1;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function rowToLine(row) {
  return CSV_COLUMNS.map((c) => csvEscape(row[c], { numeric: CSV_NUMERIC.has(c) && typeof row[c] === 'number' })).join(',');
}

function headerLine() {
  return CSV_COLUMNS.join(',');
}

/** Fields -> row object (numbers as numbers; the injection guard prefix removed). */
function fieldsToRow(fields) {
  const row = {};
  CSV_COLUMNS.forEach((c, i) => {
    const v = fields[i] === undefined ? '' : fields[i];
    if (CSV_NUMERIC.has(c)) {
      row[c] = v === '' ? null : Number(v);
    } else {
      row[c] = /^'[=+\-@\t\r]/.test(v) ? v.slice(1) : v;
    }
  });
  return row;
}

function rowsToCsv(rows) {
  return [headerLine(), ...rows.map(rowToLine)].join('\r\n') + '\r\n';
}

const OUTCOME_SAFE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * One CSV row for a call record. Only ids, enums, numbers and timestamps: no phone numbers, names, DTMF,
 * transcripts or goals.
 */
function csvRowFromRecord(rec, cost, timeZone = 'UTC') {
  const startedAt = rec.answered_at || rec.created_at || '';
  const rawOutcome = String((rec.outcome && rec.outcome.outcome) || rec.status || '').toLowerCase();
  const callSid = String(rec.call_id || '');
  const u = (cost && cost.usage) || {};
  return {
    date: startedAt ? dateInTz(startedAt, timeZone) : '',
    started_at: startedAt,
    ended_at: rec.ended_at || '',
    call_id: callSid,
    call_sid: callSid,
    direction: rec.direction === 'inbound' ? 'inbound' : 'outbound',
    provider: cost ? cost.provider : String(rec.provider || ''),
    model: cost ? cost.model : String(rec.model || ''),
    duration_sec: cost ? cost.duration_sec : 0,
    twilio_cost_usd: cost ? cost.twilio_cost_usd : null,
    twilio_cost_status: cost ? cost.twilio_cost_status : 'pending',
    provider_cost_usd: cost ? cost.provider_cost_usd : null,
    total_cost_usd: cost ? cost.total_cost_usd : null,
    currency: 'USD',
    outcome: OUTCOME_SAFE_RE.test(rawOutcome) ? rawOutcome : 'unknown',
    input_audio_tokens: u.input_audio_tokens || 0,
    cached_input_tokens: u.cached_input_tokens || 0,
    output_audio_tokens: u.output_audio_tokens || 0,
    input_text_tokens: u.input_text_tokens || 0,
    output_text_tokens: u.output_text_tokens || 0,
  };
}

/**
 * The CSV call log. Every write goes through one in-process promise queue; a new call_sid is appended,
 * an existing one is replaced in place (tmp file + rename). Never duplicates a call_sid.
 */
function createCsvLog(file) {
  let queue = Promise.resolve();
  const enqueue = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  async function readRowsRaw() {
    let text;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    const parsed = parseCsv(text).filter((f) => !(f.length === 1 && f[0] === ''));
    if (parsed.length && parsed[0].join(',') === headerLine()) parsed.shift();
    return parsed.map(fieldsToRow);
  }

  async function writeAll(rows) {
    await fsp.mkdir(pathMod.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, rowsToCsv(rows));
    await fsp.rename(tmp, file);
  }

  return {
    file,
    /** Insert or replace the row for row.call_sid. */
    upsert(row) {
      return enqueue(async () => {
        const rows = await readRowsRaw();
        if (rows === null) return writeAll([row]);
        const idx = rows.findIndex((r) => r.call_sid === row.call_sid);
        if (idx === -1) {
          await fsp.appendFile(file, `${rowToLine(row)}\r\n`);
          return;
        }
        rows[idx] = row;
        // Drop any stray duplicates of the same call_sid.
        const seen = new Set();
        const dedup = rows.filter((r) => {
          if (seen.has(r.call_sid)) return false;
          seen.add(r.call_sid);
          return true;
        });
        return writeAll(dedup);
      });
    },
    /** Create the file with only the header row when it does not exist. */
    ensure() {
      return enqueue(async () => {
        const rows = await readRowsRaw();
        if (rows === null) await writeAll([]);
      });
    },
    /** All rows (waits for queued writes). */
    readRows() {
      return enqueue(async () => (await readRowsRaw()) || []);
    },
  };
}

/** Daily rollup and totals for /costs. */
function summarizeRows(rows) {
  const byDate = new Map();
  const totals = { callCount: 0, totalDurationSec: 0, twilioCostUsd: 0, providerCostUsd: 0, totalCostUsd: 0 };
  for (const r of rows) {
    const d = byDate.get(r.date) || { date: r.date, callCount: 0, totalDurationSec: 0, twilioCostUsd: 0, providerCostUsd: 0, totalCostUsd: 0 };
    for (const agg of [d, totals]) {
      agg.callCount += 1;
      agg.totalDurationSec += r.duration_sec || 0;
      agg.twilioCostUsd += r.twilio_cost_usd || 0;
      agg.providerCostUsd += r.provider_cost_usd || 0;
      agg.totalCostUsd += r.total_cost_usd || 0;
    }
    byDate.set(r.date, d);
  }
  const fix = (a) => ({ ...a, twilioCostUsd: round6(a.twilioCostUsd), providerCostUsd: round6(a.providerCostUsd), totalCostUsd: round6(a.totalCostUsd) });
  return {
    daily: [...byDate.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))).map(fix),
    totals: fix(totals),
  };
}

module.exports = {
  OPENAI_PRICING,
  OPENAI_FALLBACK_MODEL,
  DEFAULT_XAI_USD_PER_MIN,
  DEFAULT_TWILIO_OUTBOUND_USD_PER_MIN,
  DEFAULT_TWILIO_INBOUND_USD_PER_MIN,
  CSV_COLUMNS,
  round6,
  loadPricingConfig,
  resolveOpenAIRates,
  emptyUsage,
  addOpenAIUsage,
  openaiCostUsd,
  xaiCostUsd,
  twilioFallbackUsd,
  normalizeTwilioPrice,
  fetchTwilioPrice,
  buildCost,
  dateInTz,
  csvEscape,
  parseCsv,
  rowsToCsv,
  csvRowFromRecord,
  createCsvLog,
  summarizeRows,
};
