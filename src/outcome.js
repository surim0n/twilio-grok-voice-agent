'use strict';

/**
 * Structured call outcome: the report_outcome tool, its normalisation, and the post-call
 * extraction from the transcript when the agent never reported one.
 */

const OUTCOME_VALUES = ['done', 'partial', 'failed', 'voicemail', 'no_answer', 'needs_owner'];
const LIST_FIELDS = ['reference_numbers', 'names', 'dates', 'next_steps', 'commitments_made'];
const MAX_ITEMS = 20;
const MAX_ITEM_CHARS = 300;
const MAX_TEXT_CHARS = 2000;

const REPORT_OUTCOME_TOOL = {
  type: 'function',
  name: 'report_outcome',
  description:
    'Record how this call went, for the person you work for. Call it once, right before your goodbye (after the recap), or as soon as the call is clearly over (voicemail left, refusal, wrong number). Fill in every reference number, name, date, next step and anything you agreed to, exactly as confirmed on the call. Never invent values. Never mention this tool or read its result aloud; after it returns, say a short thanks and goodbye.',
  parameters: {
    type: 'object',
    properties: {
      outcome: {
        type: 'string',
        enum: OUTCOME_VALUES,
        description: 'done = task completed; partial = some of it; failed = could not be done; voicemail = left a message; no_answer = nobody reached; needs_owner = the owner must act or decide.',
      },
      summary: { type: 'string', description: 'One or two sentences: what happened and the result.' },
      reference_numbers: { type: 'array', items: { type: 'string' }, description: 'Reference, confirmation, case or ticket numbers, exactly as read back.' },
      names: { type: 'array', items: { type: 'string' }, description: 'Names of people you spoke with (and their role or department if known).' },
      dates: { type: 'array', items: { type: 'string' }, description: 'Dates and times that were agreed or mentioned, with what they are for.' },
      next_steps: { type: 'array', items: { type: 'string' }, description: 'What happens next and who does it.' },
      commitments_made: { type: 'array', items: { type: 'string' }, description: 'Anything you agreed to or promised on the owner\'s behalf.' },
      callback_info: { type: 'string', description: 'Direct line, extension, department, hours or website to follow up with, if given.' },
    },
    required: ['outcome', 'summary'],
  },
};

function cleanText(value, max) {
  if (value == null) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanList(value) {
  const arr = Array.isArray(value) ? value : value == null || value === '' ? [] : [value];
  const out = [];
  for (const v of arr) {
    if (v == null || typeof v === 'object') continue;
    const s = cleanText(v, MAX_ITEM_CHARS);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

/** Outcome value from loose input ("no-answer", "Done", "needs owner"). Null when not recognisable. */
function normalizeOutcomeValue(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return OUTCOME_VALUES.includes(s) ? s : null;
}

/**
 * Normalise report_outcome args (or extracted JSON).
 * @returns {{ok: true, outcome: object} | {ok: false, error: string}}
 */
function normalizeOutcome(raw, { requireOutcome = true } = {}) {
  let args = raw;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args || '{}');
    } catch {
      return { ok: false, error: 'arguments are not valid JSON' };
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: 'arguments must be an object' };
  const outcome = normalizeOutcomeValue(args.outcome);
  if (!outcome && requireOutcome) return { ok: false, error: `outcome must be one of ${OUTCOME_VALUES.join(', ')}` };
  const result = { outcome, summary: cleanText(args.summary, MAX_TEXT_CHARS) };
  for (const f of LIST_FIELDS) result[f] = cleanList(args[f]);
  result.callback_info = cleanText(args.callback_info, MAX_ITEM_CHARS);
  return { ok: true, outcome: result };
}

/** Empty outcome object with every field present (used for status-derived and missing outcomes). */
function blankOutcome(outcome, extra) {
  const o = { outcome: outcome || null, summary: '', callback_info: '' };
  for (const f of LIST_FIELDS) o[f] = [];
  return Object.assign(o, extra || {});
}

const EXTRACTION_SYSTEM_PROMPT = [
  'You read the transcript of a phone call that an assistant placed for the person it works for, and return a JSON object describing the outcome.',
  `Keys: outcome (one of ${OUTCOME_VALUES.join(', ')}), summary (one or two sentences), reference_numbers, names, dates, next_steps, commitments_made (arrays of strings), callback_info (string).`,
  'Use only what is in the transcript. Never invent numbers, names or dates. Use empty arrays or empty strings when unknown.',
  'done = task completed; partial = some of it; failed = could not be done or refused; voicemail = only a voicemail/answering machine was reached; no_answer = nobody was reached; needs_owner = the owner must act or decide.',
  'Reply with the JSON object only.',
].join('\n');

/** The bridge's own count-only keypad line, e.g. "[DTMF: 5 digits, sent]". Anything else tagged DTMF is redacted. */
const SAFE_DTMF_TAG_RE = /^\[DTMF: \d+ digits?(?:, [a-z ]{1,30})?\]$/;

/**
 * Defensive: keypad entries (PINs, account numbers) never reach the extraction model, even from older call
 * records that stored the digits ("[DTMF sent 1234]", "[DTMF 5]").
 */
function redactDtmf(text) {
  return String(text || '').replace(/\[\s*DTMF\b[^\]\n]{0,80}\]?/gi, (m) => (SAFE_DTMF_TAG_RE.test(m) ? m : '[DTMF keypress]'));
}

function transcriptText(lines) {
  return (lines || [])
    .filter((l) => l && l.text)
    .map((l) => `${l.speaker === 'agent' || l.role === 'agent' ? 'Assistant' : 'Other party'}: ${redactDtmf(String(l.text).trim())}`)
    .join('\n')
    .slice(-30000);
}

const PROVIDER_ENDPOINTS = {
  xai: 'https://api.x.ai/v1/chat/completions',
  openai: 'https://api.openai.com/v1/chat/completions',
};

/**
 * Ask the provider's text model for the outcome. Rejects on timeout, HTTP error or unusable JSON.
 * @param {{provider: string, apiKey: string, model: string, transcript: object[], task?: string, fetchImpl?: Function, timeoutMs?: number}} opts
 */
async function extractOutcome({ provider, apiKey, model, transcript, task, fetchImpl, timeoutMs = 20000 }) {
  const url = PROVIDER_ENDPOINTS[provider];
  if (!url) throw new Error(`no text endpoint for provider ${provider}`);
  if (!apiKey) throw new Error(`no API key for provider ${provider}`);
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('fetch is not available');
  const text = transcriptText(transcript);
  if (!text) throw new Error('empty transcript');
  const user = `${task ? `The assistant's task:\n${String(task).slice(0, 4000)}\n\n` : ''}Transcript:\n${text}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
          { role: 'user', content: user },
        ],
        response_format: { type: 'json_object' },
        temperature: 0,
      }),
      signal: ctrl.signal,
    });
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'error'}`);
    const body = await res.json();
    const content = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
    if (!content) throw new Error('no content in response');
    const json = String(content).replace(/^```(?:json)?\s*|\s*```$/g, '');
    const norm = normalizeOutcome(json);
    if (!norm.ok) throw new Error(norm.error);
    return norm.outcome;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`timeout ${timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  OUTCOME_VALUES,
  REPORT_OUTCOME_TOOL,
  normalizeOutcome,
  normalizeOutcomeValue,
  blankOutcome,
  extractOutcome,
  transcriptText,
  redactDtmf,
  EXTRACTION_SYSTEM_PROMPT,
};
