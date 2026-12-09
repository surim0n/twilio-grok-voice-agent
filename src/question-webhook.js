'use strict';

/**
 * Push `question` events (ask_assistant) to an external webhook so the owner's
 * text assistant can answer live without polling the SSE stream.
 *
 * Fire-and-forget: never blocks the call. 5 s timeout per attempt, one retry.
 * The secret is only ever sent in the Authorization header, never logged.
 */

const DEFAULT_TIMEOUT_MS = 5000;
const RECENT_ENTRIES = 8;

/**
 * Last N spoken lines as {speaker, text}. Prefers the settled stream utterances
 * (one entry per line, same as SSE `utterance` events); falls back to the raw
 * session transcript when no events exist.
 */
function recentLines(session, events) {
  const fromEvents = (events || [])
    .filter((e) => e && e.type === 'utterance' && e.text)
    .map((e) => ({ speaker: e.speaker === 'agent' ? 'agent' : 'callee', text: String(e.text) }));
  if (fromEvents.length) return fromEvents.slice(-RECENT_ENTRIES);
  return (session.transcript || [])
    .filter((l) => l && l.text && !/^\[voice ->/.test(l.text))
    .map((l) => ({ speaker: l.role === 'agent' ? 'agent' : 'callee', text: String(l.text) }))
    .slice(-RECENT_ENTRIES);
}

/**
 * @param {object} session live call session ({callSid, direction, to, from, transcript})
 * @param {{questionId: string, question: string, publicHost: string, events?: object[], now?: Date}} q
 */
function buildQuestionPayload(session, { questionId, question, publicHost, events, now }) {
  const callId = session.callSid;
  return {
    type: 'question',
    call_id: callId,
    question_id: questionId,
    question,
    direction: session.direction === 'inbound' ? 'inbound' : 'outbound',
    to: session.to || '',
    from: session.from || '',
    recent: recentLines(session, events),
    answer_url: `https://${publicHost}/calls/${encodeURIComponent(callId)}/answer`,
    ts: (now || new Date()).toISOString(),
  };
}

/**
 * @param {{url?: string, secret?: string, fetchImpl?: typeof fetch, timeoutMs?: number, retryDelayMs?: number, logger?: Console}} opts
 * @returns {{enabled: boolean, reason: string, send: (payload: object) => Promise<{ok: boolean, status?: number, attempts: number, skipped?: boolean}>}}
 */
function createQuestionWebhook(opts = {}) {
  const url = String(opts.url || '').trim();
  const secret = String(opts.secret || '').trim();
  const logger = opts.logger || console;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const retryDelayMs = opts.retryDelayMs != null ? opts.retryDelayMs : 1000;

  let reason = '';
  if (!url) reason = 'QUESTION_WEBHOOK_URL not set';
  else if (!/^https?:\/\//i.test(url)) reason = 'QUESTION_WEBHOOK_URL must be http(s)';
  else if (!secret) reason = 'QUESTION_WEBHOOK_SECRET missing or empty';
  const enabled = !reason;

  // One warning, only when someone tried to configure it.
  if (!enabled && url) logger.warn(`[question-webhook] disabled: ${reason}`);

  async function attempt(body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
        body,
        signal: ctrl.signal,
      });
      return { ok: res.ok, status: res.status };
    } catch (err) {
      return { ok: false, error: err && err.name === 'AbortError' ? `timeout ${timeoutMs}ms` : String((err && err.message) || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(payload) {
    if (!enabled) return { ok: false, attempts: 0, skipped: true };
    const body = JSON.stringify(payload);
    const tag = `qid=${payload.question_id} call=${payload.call_id}`;
    for (let n = 1; n <= 2; n += 1) {
      const r = await attempt(body);
      if (r.ok) {
        logger.log(`[question-webhook] delivered ${tag} status=${r.status} attempt=${n}`);
        return { ok: true, status: r.status, attempts: n };
      }
      logger.warn(`[question-webhook] failed ${tag} attempt=${n} ${r.status ? `status=${r.status}` : r.error}`);
      if (n === 1 && retryDelayMs) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    return { ok: false, attempts: 2 };
  }

  return { enabled, reason, send };
}

module.exports = { buildQuestionPayload, createQuestionWebhook, recentLines };
