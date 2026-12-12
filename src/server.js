/**
 * Twilio Media Streams ↔ xAI Grok Voice realtime bridge
 *
 * Places outbound Twilio calls, bridges μ-law 8 kHz audio both ways,
 * supports operator steer / transcript / hangup-gated end.
 */
'use strict';

// Shell NODE_ENV, captured before dotenv. NODE_ENV=test in .env must not export test hooks.
const nodeEnvFromShell = process.env.NODE_ENV;
const nodeOptionsBeforeDotenv = process.env.NODE_OPTIONS;
require('dotenv').config({ override: true });
// Accept the short env names TWILIO_NUMBER / BRIDGE_TOKEN as aliases.
if (!process.env.TWILIO_FROM_NUMBER && process.env.TWILIO_NUMBER) process.env.TWILIO_FROM_NUMBER = process.env.TWILIO_NUMBER;
if (!process.env.BRIDGE_API_KEY && process.env.BRIDGE_TOKEN) process.env.BRIDGE_API_KEY = process.env.BRIDGE_TOKEN;

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const express = require('express');
const WebSocket = require('ws');
const twilio = require('twilio');
const { buildQuestionPayload, createQuestionWebhook } = require('./question-webhook');
const { createProviderRegistry, OPENAI_VOICES } = require('./providers');
const outcomeLib = require('./outcome');
const costLib = require('./costs');
const { REPORT_OUTCOME_TOOL } = outcomeLib;

const PORT = Number(process.env.PORT || 3000);
const OWNER_DISPLAY_NAME = String(process.env.OWNER_NAME || 'the owner').trim();
const OWNER_FIRST_NAME = OWNER_DISPLAY_NAME.split(/\s+/)[0];
/** Who the voice agent's ask_assistant tool and /say notes come from (the operator's text-side assistant). */
const OPERATOR_LABEL = String(process.env.OPERATOR_LABEL || '').trim() ||
  (OWNER_DISPLAY_NAME === 'the owner' ? "the owner's assistant" : `${OWNER_FIRST_NAME}'s assistant`);
/**
 * Optional spoken name for the voice agent (empty = no name). With a name it introduces itself as
 * "<AGENT_NAME>, <owner>'s assistant"; without one, as "<owner>'s assistant".
 */
const AGENT_NAME = String(process.env.AGENT_NAME || '').trim();
/** How the agent describes its role out loud. Built from OWNER_NAME, not OPERATOR_LABEL (that names the text-side helper). */
const AGENT_ROLE = OWNER_DISPLAY_NAME === 'the owner' ? "the owner's assistant" : `${OWNER_FIRST_NAME}'s assistant`;
/** How the agent introduces itself: "Alex, Sam's assistant" with a name, "Sam's assistant" without. */
const AGENT_INTRO = AGENT_NAME ? `${AGENT_NAME}, ${AGENT_ROLE}` : AGENT_ROLE;

/**
 * Default first line on outbound calls. OUTBOUND_GREETING overrides it verbatim. Otherwise:
 *   with AGENT_NAME:    "Hi there, this is Alex, Sam's assistant."  (no owner: "Hi there, this is Alex.")
 *   without AGENT_NAME: "Hi there, I'm calling on behalf of Sam Example."  (no owner: "... of the owner.")
 */
function buildDefaultOutboundGreeting({ override = '', agentName = '', ownerName = '' } = {}) {
  const custom = String(override || '').trim();
  if (custom) return custom;
  const agent = String(agentName || '').trim();
  const owner = String(ownerName || '').trim();
  const first = owner ? owner.split(/\s+/)[0] : '';
  if (agent) return first ? `Hi there, this is ${agent}, ${first}'s assistant.` : `Hi there, this is ${agent}.`;
  return `Hi there, I'm calling on behalf of ${owner || 'the owner'}.`;
}
const DEFAULT_OUTBOUND_GREETING = buildDefaultOutboundGreeting({
  override: process.env.OUTBOUND_GREETING,
  agentName: AGENT_NAME,
  ownerName: process.env.OWNER_NAME,
});
const DATA_DIR = String(process.env.DATA_DIR || '/data').trim();
/**
 * The owner's E.164 number. Used for handoff (transfer_to_owner tool and POST /calls/{id}/transfer) and to
 * recognise the owner on calls (outbound `to` or inbound `From`), so the agent talks to them as its boss.
 * Empty = no handoff and no automatic owner detection.
 */
const OWNER_PHONE = String(process.env.OWNER_PHONE || '').trim();

/** Phone number without formatting characters (spaces, dashes, dots, parentheses). */
function normalizePhone(value) {
  return String(value == null ? '' : value).replace(/[\s\-().]/g, '');
}

/** True when `value` is OWNER_PHONE (ignoring formatting). False when OWNER_PHONE is unset. */
function isOwnerPhone(value) {
  const owner = normalizePhone(OWNER_PHONE);
  return Boolean(owner) && normalizePhone(value) === owner;
}
/** Exactly 0 rejects inbound calls (Twilio does not bill rejected calls). */
const INBOUND_CALLS_ENABLED = String(process.env.INBOUND_CALLS || '1').trim() !== '0';
const HANDOFF_RING_SECONDS = Number(process.env.HANDOFF_RING_SECONDS || 25);
const CALLS_DIR = require('path').join(DATA_DIR, 'calls');
function hostnameFromPublicEnv() {
  const raw = String(process.env.PUBLIC_HOST || process.env.PUBLIC_URL || '').trim();
  return raw.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}
const PUBLIC_HOST = hostnameFromPublicEnv();
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER;
const XAI_API_KEY = process.env.XAI_API_KEY;
const BRIDGE_API_KEY = process.env.BRIDGE_API_KEY;
/** Trimmed once at startup. Later process.env changes do not affect HMAC. */
const MEDIA_STREAM_SECRET = String(process.env.MEDIA_STREAM_SECRET || '').trim();
const ALLOW_UNAUTHENTICATED_OPERATOR = process.env.ALLOW_UNAUTHENTICATED_OPERATOR === '1';
const ENABLE_RECORDING = process.env.ENABLE_RECORDING === '1';
const SKIP_AI_DISCLOSURE = process.env.SKIP_AI_DISCLOSURE === '1';
/** Voice for TwiML <Say> (handoff whisper, fallbacks). Unset = Polly.Matthew-Neural; empty = Twilio's default voice. */
const TWILIO_SAY_VOICE = process.env.TWILIO_SAY_VOICE === undefined ? 'Polly.Matthew-Neural' : String(process.env.TWILIO_SAY_VOICE).trim();
const LOG_TRANSCRIPTS = process.env.LOG_TRANSCRIPTS === '1';
/** Twilio answering machine detection on outbound calls (async, DetectMessageEnd). Exactly 0 disables. */
const ENABLE_AMD = String(process.env.ENABLE_AMD || '1').trim() !== '0';
/** Post-call outcome extraction from the transcript when the agent did not call report_outcome. Exactly 0 disables. */
const ENABLE_OUTCOME_EXTRACTION = String(process.env.ENABLE_OUTCOME_EXTRACTION || '1').trim() !== '0';
/** Fetch Twilio's actual call price when a call ends. Default on; exactly 0 disables the fetch (Twilio cost is then estimated). */
const COST_TRACKING = String(process.env.COST_TRACKING || '1').trim() !== '0';
/** Twilio price fetch attempts at call end (1-5, default 2) and the delay between them (ms, default 3000, 0 allowed). */
const TWILIO_PRICE_ATTEMPTS = Math.min(Math.floor(positiveNumber(process.env.TWILIO_PRICE_ATTEMPTS, 2)), 5);
const TWILIO_PRICE_RETRY_MS = nonNegativeNumber(process.env.TWILIO_PRICE_RETRY_MS, 3000);
/**
 * Pricing: OPENAI_REALTIME_PRICING_JSON, XAI_VOICE_USD_PER_MIN, TWILIO_FALLBACK_OUTBOUND_USD_PER_MIN,
 * TWILIO_FALLBACK_INBOUND_USD_PER_MIN and COST_LOG_TZ (CSV date column). Parsed in src/costs.js; bad values warn once.
 */
const PRICING = costLib.loadPricingConfig({
  OPENAI_REALTIME_PRICING_JSON: process.env.OPENAI_REALTIME_PRICING_JSON,
  XAI_VOICE_USD_PER_MIN: process.env.XAI_VOICE_USD_PER_MIN,
  TWILIO_FALLBACK_OUTBOUND_USD_PER_MIN: process.env.TWILIO_FALLBACK_OUTBOUND_USD_PER_MIN,
  TWILIO_FALLBACK_INBOUND_USD_PER_MIN: process.env.TWILIO_FALLBACK_INBOUND_USD_PER_MIN,
  COST_LOG_TZ: process.env.COST_LOG_TZ,
});
const OUTCOME_MODEL_XAI = String(process.env.OUTCOME_MODEL_XAI || '').trim() || 'grok-3-mini';
const OUTCOME_MODEL_OPENAI = String(process.env.OUTCOME_MODEL_OPENAI || '').trim() || 'gpt-4.1-mini';
const OUTCOME_TIMEOUT_MS = positiveNumber(process.env.OUTCOME_TIMEOUT_MS, 20000);
/** Upper bound for max_call_minutes (and MAX_CALL_MINUTES). */
const MAX_CALL_MINUTES_LIMIT = 240;
/** Default call length cap in minutes; also sent to Twilio as timeLimit. POST /call max_call_minutes overrides it. */
const MAX_CALL_MINUTES = Math.min(positiveNumber(process.env.MAX_CALL_MINUTES, 60), MAX_CALL_MINUTES_LIMIT);
/** Minutes on hold before the operator is asked whether to keep waiting. POST /call max_hold_minutes overrides it. */
const MAX_HOLD_MINUTES = Math.min(positiveNumber(process.env.MAX_HOLD_MINUTES, 30), MAX_CALL_MINUTES_LIMIT);
/**
 * Deadline (ms) for the speech provider to acknowledge the session config (session.updated) after the socket is
 * created. Missed -> provider failure: the caller hears a short apology and the call ends.
 */
const PROVIDER_SESSION_ACK_MS = positiveNumber(process.env.PROVIDER_SESSION_ACK_MS, 8000);
/** Spoken (TwiML <Say>) before hanging up when the speech provider fails mid-call. */
const PROVIDER_FAILURE_LINE = "Sorry, we're having a technical problem. We'll call back shortly.";
/** Reconnect attempts after a transient provider disconnect before the call is ended. */
const PROVIDER_MAX_RECONNECTS = 3;

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeNumber(raw, fallback) {
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Mask phone number for safe logging (show last 4 digits only).
 * Returns 'xxxx1234' for E.164 numbers, or original if too short.
 */
function maskPhoneNumber(phone) {
  if (!phone) return '(null)';
  const s = String(phone);
  if (s.length <= 4) return s;
  const last4 = s.slice(-4);
  return 'x'.repeat(Math.min(s.length - 4, 8)) + last4;
}

function isDigitChar(ch) {
  return ch >= '0' && ch <= '9';
}

function isPhoneSep(ch) {
  return ch === ' ' || ch === '-' || ch === '(' || ch === ')' || ch === '.';
}

function isWordChar(ch) {
  return isDigitChar(ch) || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');
}

function isCalendarDate(text) {
  const ymd = String(text).match(/^(\d{4})[-.](\d{2})[-.](\d{2})$/);
  if (ymd) return calendarParts(ymd[1], ymd[2], ymd[3]);
  const dmy = String(text).match(/^(\d{2})[-.](\d{2})[-.](\d{4})$/);
  if (!dmy) return false;
  return calendarParts(dmy[3], dmy[1], dmy[2]) || calendarParts(dmy[3], dmy[2], dmy[1]);
}

function calendarParts(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  return y >= 1000 && y <= 9999 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
}

function isExemptAddressOrDate(token) {
  return net.isIPv4(token) || isCalendarDate(token);
}

/**
 * Mask digit runs of 7 or more. Separators may appear inside the run.
 * A letter or digit on either side keeps the text. An IPv4 address or a
 * calendar date is copied through per whitespace-delimited token, so a date
 * and an address separated by a space both stay. A dotted quad is exempt
 * only when net.isIPv4 accepts it, so an IPv4 address with leading zeros is
 * not exempt. There is no epoch-millisecond exemption, so a 13-digit run is
 * masked, including a run that starts with +.
 */
function maskPhoneNumbersInText(text) {
  const s = String(text == null ? '' : text).replace(/[\r\n]/g, ' ');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const prev = i > 0 ? s[i - 1] : '';
    const ch = s[i];
    const opensNumber = ch === '+' || isDigitChar(ch) || (ch === '(' && isDigitChar(s[i + 1] || ''));
    if (!opensNumber || isWordChar(prev)) {
      out += ch;
      i += 1;
      continue;
    }
    let digits = 0;
    let lastDigit = -1;
    let k = i;
    if (s[k] === '+') k += 1;
    while (k < s.length) {
      const c = s[k];
      if (isDigitChar(c)) {
        digits += 1;
        lastDigit = k;
        k += 1;
        continue;
      }
      if (isPhoneSep(c)) {
        k += 1;
        continue;
      }
      break;
    }
    const slice = lastDigit >= i ? s.slice(i, lastDigit + 1) : '';
    const after = s[lastDigit + 1] || '';
    if (!slice) {
      out += ch;
      i += 1;
      continue;
    }
    if (!/\s/.test(slice)) {
      if (isExemptAddressOrDate(slice)) {
        out += slice;
        i = lastDigit + 1;
        continue;
      }
      if (digits >= 7 && !isWordChar(after)) {
        out += maskPhoneNumber(slice);
        i = lastDigit + 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    const tokens = slice.split(/(\s+)/);
    let group = '';
    let groupDigits = 0;
    const flushGroup = (maskIt) => {
      if (!group) return;
      out += maskIt ? maskPhoneNumber(group) : group;
      group = '';
      groupDigits = 0;
    };
    for (let t = 0; t < tokens.length; t += 1) {
      const token = tokens[t];
      if (!token) continue;
      if (/^\s+$/.test(token)) {
        if (group) group += token;
        else out += token;
        continue;
      }
      if (isExemptAddressOrDate(token)) {
        const trailing = group.match(/\s+$/);
        const heldSpace = trailing ? trailing[0] : '';
        group = group.slice(0, group.length - heldSpace.length);
        flushGroup(groupDigits >= 7);
        out += heldSpace;
        out += token;
        continue;
      }
      group += token;
      for (let c = 0; c < token.length; c += 1) {
        if (isDigitChar(token[c])) groupDigits += 1;
      }
    }
    flushGroup(groupDigits >= 7 && !isWordChar(after));
    i = lastDigit + 1;
  }
  return out;
}

function isE164(value) {
  return typeof value === 'string' && /^\+[1-9]\d{1,14}$/.test(value);
}

function logCallError(err) {
  console.error('[call] error:', maskPhoneNumbersInText(err && err.message));
}

function logHangupError(err) {
  console.error('[hangup] Twilio update failed:', maskPhoneNumbersInText(err && err.message));
}

function logTwimlConnectError(err) {
  console.error('[twiml-connect] Error:', maskPhoneNumbersInText(err && err.message));
}

function logHttpUnexpectedError(err) {
  console.error('[http] unexpected error:', maskPhoneNumbersInText(err && err.message));
}

function logBodyParseError(err) {
  console.log(`[http] 400 body parse error: ${maskPhoneNumbersInText(err && err.message)}`);
}

function logGrokSocketError(session, err) {
  console.error(
    `[grok] error callSid=${session && session.callSid}:`,
    maskPhoneNumbersInText(err && err.message)
  );
}

function logGrokJsonParseError(session, err) {
  console.error(
    `[grok] JSON parse error callSid=${session && session.callSid}:`,
    maskPhoneNumbersInText(err && err.message)
  );
}

function logTwilioJsonParseError(session, err) {
  console.error(
    `[twilio] JSON parse error callSid=${session && session.callSid}:`,
    maskPhoneNumbersInText(err && err.message)
  );
}

/** Optional JSON map of alias → voice id, e.g. {"my-voice":"abc123","clone":"xyz"} */
function loadVoiceAliases() {
  // xAI built-in voices. Ids are case-insensitive on xAI's side; keep them lowercase so
  // /health, logs and session.updated echoes compare cleanly.
  const builtIn = {
    ara: 'ara',
    eve: 'eve',
    rex: 'rex',
    sal: 'sal',
  };
  const raw = process.env.VOICE_ALIASES;
  if (!raw) return builtIn;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return { ...builtIn, ...parsed };
    }
  } catch (err) {
    console.warn(
      '[warn] VOICE_ALIASES is not valid JSON — ignoring:',
      maskPhoneNumbersInText(err && err.message)
    );
  }
  return builtIn;
}

const VOICE_ALIASES = loadVoiceAliases();

function resolveVoiceId(requested) {
  const raw = String(requested || process.env.XAI_VOICE || process.env.GROK_VOICE || 'rex').trim();
  if (!raw) return 'rex';
  const key = raw.toLowerCase().replace(/\s+/g, '-');
  if (VOICE_ALIASES[key]) return VOICE_ALIASES[key];
  // Case-insensitive lookup
  for (const [alias, id] of Object.entries(VOICE_ALIASES)) {
    if (alias.toLowerCase() === key) return id;
  }
  return raw;
}

/** True when `requested` names a built-in voice or a VOICE_ALIASES entry (by alias or id). */
function isKnownVoice(requested) {
  const key = String(requested || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!key) return false;
  for (const [alias, id] of Object.entries(VOICE_ALIASES)) {
    if (alias.toLowerCase() === key || String(id).toLowerCase() === key) return true;
  }
  return false;
}

/** Spoken names of every voice the agent may use, e.g. ["Ara", "Eve", "Rex", "Sal"]. */
function availableVoiceNames() {
  return [...new Set(Object.values(VOICE_ALIASES).map((id) => voiceDisplayName(id)))];
}

function sameVoice(a, b) {
  return Boolean(a) && Boolean(b) && String(a).toLowerCase() === String(b).toLowerCase();
}

function voiceDisplayName(voiceId) {
  const id = resolveVoiceId(voiceId);
  for (const [alias, mapped] of Object.entries(VOICE_ALIASES)) {
    if (mapped === id || String(mapped).toLowerCase() === String(id).toLowerCase()) {
      // Prefer a human-looking alias (single word) when available
      if (/^[a-z][a-z0-9_-]*$/i.test(alias) && alias.length <= 24) {
        return alias.charAt(0).toUpperCase() + alias.slice(1);
      }
    }
  }
  const s = String(id);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Detect on-call requests to swap TTS voice using configured aliases + common names. */
function detectVoiceSwitchRequest(text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t) return null;

  const aliasKeys = Object.keys(VOICE_ALIASES).map((k) => k.toLowerCase());
  const candidates = [...new Set([...aliasKeys, 'ara', 'eve', 'rex', 'sal'])];

  for (const name of candidates) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wants =
      new RegExp(
        `\\b(switch to|change to|use|speak (?:as|like)|talk (?:as|like)|become|let me (?:hear|talk to)|i want)\\b[^.!?]{0,32}\\b${escaped}\\b`
      ).test(t) ||
      new RegExp(`\\b${escaped}['']?s voice\\b`).test(t) ||
      new RegExp(`\\b(hey )?${escaped}[, ]+(please|now)\\b`).test(t) ||
      new RegExp(`\\bcan (?:i|we) (?:hear|use|talk to) ${escaped}\\b`).test(t) ||
      new RegExp(`\\bswitch to ${escaped}\\b`).test(t);
    if (wants) return name;
  }
  return null;
}

/**
 * Change the realtime voice. session.voice is what we asked for; session.grokVoice is what xAI
 * last confirmed in a session.updated echo (xAI silently ignores unknown voice ids and keeps the
 * old one, and sendGrok drops messages while the socket is reconnecting). A switch only counts
 * once the echo matches; otherwise session.voice is rolled back to the confirmed voice.
 *
 * Returns synchronously; `result.confirmed` is a Promise<boolean> that settles on the echo
 * (or after VOICE_CONFIRM_MS).
 */
const VOICE_CONFIRM_MS = 3000;

function switchSessionVoice(session, requested, { announce = true, reason = 'api', send } = {}) {
  if (!session) return { ok: false, error: 'no session' };
  const emit = send || sendGrok;
  const providerId = session.provider || 'xai';
  if (providerId === 'openai') {
    // OpenAI fixes the voice once the session has produced audio.
    if (!isProviderVoice('openai', requested)) {
      return { ok: false, error: `unknown openai voice "${String(requested || '').slice(0, 40)}" (use ${OPENAI_VOICES.join(', ')})` };
    }
    if (session.audioProduced) return { ok: false, unsupported: true, error: OPENAI_VOICE_SWITCH_ERROR };
  }
  const next = resolveProviderVoice(providerId, requested);
  if (!next) return { ok: false, error: 'voice required' };
  const prev = session.grokVoice || session.voice;
  const label = providerVoiceLabel(providerId, next);

  // Already confirmed by xAI: nothing to do.
  if (sameVoice(next, session.voice) && sameVoice(next, session.grokVoice)) {
    return { ok: true, unchanged: true, voice: next, previous: prev, label, confirmed: Promise.resolve(true) };
  }
  // Same switch already in flight (callee partial transcripts repeat "switch to Rex" several times).
  if (sameVoice(next, session.voice) && session.voicePending && sameVoice(session.voicePending.voice, next)) {
    return { ok: true, unchanged: true, inFlight: true, voice: next, previous: prev, label, confirmed: session.voicePending.promise };
  }

  clearSoftContinue(session);
  clearBargeInTimer(session);
  if (announce) cancelGrokResponse(session, `voice-switch:${reason}`);

  session.voice = next;
  session.bargeInSuppressedUntil = Date.now() + 1000;
  const confirmed = awaitVoiceConfirm(session, next);
  const pending = { voice: next, promise: confirmed };
  session.voicePending = pending;
  confirmed.then(() => {
    if (session.voicePending === pending) session.voicePending = null;
  });
  emit(session, { type: 'session.update', session: { voice: next } });

  console.log(`[voice] switch ${prev} -> ${next} (${label}) callSid=${session.callSid} reason=${reason}`);

  if (announce) {
    const contactHint = contactCoachHint();
    emit(session, {
      type: 'response.create',
      response: {
        instructions: `Your speaking voice just changed to ${label}. If they asked for it, confirm in a couple of words (for example "Sure, this is ${label}."). Never mention any other voice name. Continue the SAME call naturally in this voice. Do NOT say you will grab/get/switch to someone, do not say "one sec," do not explain technology. If they just asked for name, time, seating, or phone, answer with REAL details only from the goal/context/contact rules — never invent names or phone numbers.${contactHint}`,
      },
    });
  }

  return { ok: true, voice: next, previous: prev, label, confirmed };
}

/** Resolves true when xAI echoes `voice` in session.updated, false on timeout or a different echo after the deadline. */
function awaitVoiceConfirm(session, voice) {
  if (!session.voiceWaiters) session.voiceWaiters = [];
  return new Promise((resolve) => {
    const w = { voice, resolve, timer: null };
    w.timer = setTimeout(() => {
      session.voiceWaiters = (session.voiceWaiters || []).filter((x) => x !== w);
      if (sameVoice(session.voice, voice) && !sameVoice(session.grokVoice, voice)) {
        console.warn(
          `[voice] ${session.provider === 'openai' ? 'OpenAI' : 'xAI'} did not confirm ${voice} within ${VOICE_CONFIRM_MS}ms; still ${session.grokVoice || 'unknown'} callSid=${session.callSid}`
        );
        // Roll back to what the caller actually hears, so /voice and the tool can retry.
        if (session.grokVoice) session.voice = session.grokVoice;
      }
      resolve(sameVoice(session.grokVoice, voice));
    }, VOICE_CONFIRM_MS);
    if (typeof w.timer.unref === 'function') w.timer.unref();
    session.voiceWaiters.push(w);
  });
}

/** Called for every session.updated from xAI. */
function noteGrokVoiceEcho(session, event) {
  const echoed = event && event.session && event.session.voice;
  if (!echoed) return;
  session.grokVoice = String(echoed);
  const waiters = session.voiceWaiters || [];
  session.voiceWaiters = waiters.filter((w) => {
    if (!sameVoice(w.voice, echoed)) return true;
    clearTimeout(w.timer);
    w.resolve(true);
    return false;
  });
}

const XAI_VOICE = resolveVoiceId(process.env.XAI_VOICE || process.env.GROK_VOICE || 'rex');
if (!isKnownVoice(XAI_VOICE)) {
  console.warn(`[warn] XAI_VOICE=${XAI_VOICE} is not a built-in voice or VOICE_ALIASES entry; xAI ignores unknown ids`);
}
const XAI_MODEL = process.env.XAI_VOICE_MODEL || 'grok-voice-latest';
let grokRealtimeUrlOverride = '';

// ─── Speech-to-speech providers (xAI Grok Voice, OpenAI Realtime) ───
const OPENAI_API_KEY = String(process.env.OPENAI_API_KEY || '').trim();
const OPENAI_REALTIME_MODEL = String(process.env.OPENAI_REALTIME_MODEL || '').trim() || 'gpt-realtime-2.1';
const OPENAI_REALTIME_MINI_MODEL = String(process.env.OPENAI_REALTIME_MINI_MODEL || '').trim() || 'gpt-realtime-2.1-mini';
const providerRegistry = createProviderRegistry({
  defaultId: process.env.VOICE_PROVIDER,
  xai: { apiKey: XAI_API_KEY, model: XAI_MODEL, voiceDefault: XAI_VOICE, voices: () => availableVoiceNames().map((n) => n.toLowerCase()) },
  openai: {
    apiKey: OPENAI_API_KEY,
    model: OPENAI_REALTIME_MODEL,
    miniModel: OPENAI_REALTIME_MINI_MODEL,
    voiceDefault: String(process.env.OPENAI_VOICE || '').trim().toLowerCase() || 'marin',
    transcribeModel: String(process.env.OPENAI_TRANSCRIBE_MODEL || '').trim(),
    turnDetection: String(process.env.OPENAI_TURN_DETECTION || '').trim().toLowerCase(),
    eagerness: String(process.env.OPENAI_VAD_EAGERNESS || '').trim().toLowerCase(),
  },
});
const DEFAULT_PROVIDER = providerRegistry.defaultId;
if (providerRegistry.requestedDefaultInvalid) {
  console.warn(`[warn] VOICE_PROVIDER=${process.env.VOICE_PROVIDER} is not one of ${providerRegistry.ids.join(', ')}; using xai`);
}
if (!OPENAI_VOICES.includes(providerRegistry.providers.openai.voiceDefault)) {
  console.warn(`[warn] OPENAI_VOICE=${providerRegistry.providers.openai.voiceDefault} is not an OpenAI voice (${OPENAI_VOICES.join(', ')})`);
}
if (!OPENAI_API_KEY) {
  console.warn('[warn] OPENAI_API_KEY not set — the openai voice provider is unconfigured (xai unaffected)');
}

/** The provider adapter a session runs on. */
function providerFor(session) {
  return providerRegistry.get((session && session.provider) || DEFAULT_PROVIDER);
}

/** Validates a /call provider value. Returns { ok, id } or { ok:false, error }. */
function resolveCallProvider(requested, explicit) {
  const id = String(requested == null || requested === '' ? DEFAULT_PROVIDER : requested).trim().toLowerCase();
  if (!providerRegistry.has(id)) return { ok: false, error: `unknown provider "${String(requested).slice(0, 40)}" (use ${providerRegistry.ids.join(' or ')})` };
  // A provider without an API key can't take the call. The implicit xai default keeps its old behaviour
  // (the call is placed and the media bridge logs the missing key) so existing setups don't change.
  if (!providerRegistry.get(id).configured && (explicit || id !== 'xai')) {
    return { ok: false, error: `provider not configured: set ${id === 'openai' ? 'OPENAI_API_KEY' : 'XAI_API_KEY'}` };
  }
  return { ok: true, id };
}

/** Per-call model: default, "mini" (openai), or an explicit id (lightly validated). */
function resolveCallModel(providerId, requested) {
  const p = providerRegistry.get(providerId);
  if (requested == null || requested === '') return { ok: true, model: p.model };
  const raw = String(requested).trim();
  if (raw.toLowerCase() === 'mini') {
    if (providerId !== 'openai') return { ok: false, error: 'model "mini" is only available on provider openai' };
    return { ok: true, model: p.miniModel };
  }
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(raw)) return { ok: false, error: 'model must be "mini" or a model id (letters, digits, . _ -)' };
  if (providerId === 'openai' && !/realtime/i.test(raw)) return { ok: false, error: 'openai model must be a realtime model (e.g. gpt-realtime-2.1)' };
  if (providerId === 'xai' && !/voice/i.test(raw)) return { ok: false, error: 'xai model must be a voice model (e.g. grok-voice-latest)' };
  return { ok: true, model: raw };
}

/** Voice id for a provider: xAI keeps VOICE_ALIASES resolution; OpenAI uses its built-in names. */
function resolveProviderVoice(providerId, requested) {
  if (providerId === 'openai') {
    const v = String(requested || '').trim().toLowerCase();
    return v || providerRegistry.providers.openai.voiceDefault;
  }
  return resolveVoiceId(requested || XAI_VOICE);
}

function isProviderVoice(providerId, requested) {
  if (providerId === 'openai') return OPENAI_VOICES.includes(String(requested || '').trim().toLowerCase());
  return isKnownVoice(requested);
}

function providerVoiceNames(providerId) {
  if (providerId === 'openai') return OPENAI_VOICES.map((v) => v.charAt(0).toUpperCase() + v.slice(1));
  return availableVoiceNames();
}

function providerVoiceLabel(providerId, voice) {
  if (providerId === 'openai') {
    const v = String(voice || '');
    return v.charAt(0).toUpperCase() + v.slice(1);
  }
  return voiceDisplayName(voice);
}

const OPENAI_VOICE_SWITCH_ERROR = 'voice switching is not supported mid-call on openai';

function setGrokRealtimeUrlForTests(url) {
  grokRealtimeUrlOverride = url ? String(url) : '';
}

// Hold-music / IVR hardening: higher VAD threshold + longer silence
const VAD_THRESHOLD = Number(process.env.VAD_THRESHOLD || 0.7);
const VAD_SILENCE_MS = Number(process.env.VAD_SILENCE_MS || 800);
const VAD_PREFIX_MS = Number(process.env.VAD_PREFIX_MS || 300);
// Slightly snappier VAD when soft-continue is enabled
const VAD_SOFT_THRESHOLD = Number(process.env.VAD_SOFT_THRESHOLD || 0.72);
const VAD_SOFT_SILENCE_MS = Number(process.env.VAD_SOFT_SILENCE_MS || 350);
const BARGE_IN_COOLDOWN_MS = Number(process.env.BARGE_IN_COOLDOWN_MS || 450);
// Confirm barge-in only if user speech lasts this long — filters phone echo / blips that caused cut-outs.
const BARGE_IN_CONFIRM_MS = Number(process.env.BARGE_IN_CONFIRM_MS || 280);
// Don't allow barge-in clear in the first moments of an agent utterance (avoids chop on first syllable).
const BARGE_IN_MIN_AGENT_MS = Number(process.env.BARGE_IN_MIN_AGENT_MS || 300);
/** Send a Twilio playback mark at least this often (ms of agent audio) so barge-in knows what was heard. */
const PLAYBACK_MARK_EVERY_MS = 250;
/** Lost-mark safety net: playback counts as finished this long after its estimated end even without the mark echo. */
const PLAYBACK_MARK_GRACE_MS = 2000;
// Soft auto-continue: after agent finishes a turn, wait this long for a reaction, then keep going.
const SOFT_CONTINUE_MS = Number(process.env.SOFT_CONTINUE_MS || 400);
const SOFT_CONTINUE_MAX = Number(process.env.SOFT_CONTINUE_MAX || 8);
// After a live human greeting (especially post-hold/transfer), endpoint sooner
// so the short reception line can start within about one second.
const FAST_ANSWER_SILENCE_MS = Number(process.env.FAST_ANSWER_SILENCE_MS || 300);
const FAST_ANSWER_DEBOUNCE_MS = Number(process.env.FAST_ANSWER_DEBOUNCE_MS || 250);
const FAST_ANSWER_WATCHDOG_MS = Number(process.env.FAST_ANSWER_WATCHDOG_MS || 1000);

/** Call behavior profiles (independent of which TTS voice_id is used). */
const STYLE_PROFILES = {
  support: 'Professional errand/CS pacing; wait for IVR/humans; no soft-continue.',
  'restaurant-book':
    'Booking dinner/reservations; natural opener; CONTACT_* env rules; no soft-continue.',
  custom: 'Goal + context only; no built-in personal coaching; soft-continue optional via request.',
  agent: 'Assistant API calls (POST /call with instructions, and inbound): speaks first, person-to-person tuned.',
};

/** Optional contact pack for outbound booking / support calls (from env). */
function getContact() {
  const fullName = (process.env.CONTACT_FULL_NAME || '').trim();
  const mobile = (process.env.CONTACT_MOBILE || '').trim();
  return {
    fullName: fullName || null,
    mobile: mobile || null,
    spell: fullName
      ? fullName
          .split(/\s+/)
          .map((part) => part.split('').join('-').toUpperCase())
          .join(' ')
      : null,
  };
}

function formatMobileSpoken(mobile) {
  if (!mobile) return null;
  // Strip +1 / non-digits for US-style spoken readout when 10+ digits
  const digits = String(mobile).replace(/\D/g, '');
  const local = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (local.length === 10) {
    const a = local.slice(0, 3).split('').join(' ');
    const b = local.slice(3, 6).split('').join(' ');
    const c = local.slice(6).split('').join(' ');
    return `${a}, ${b}, ${c}`;
  }
  return digits.split('').join(' ');
}

function contactCoachHint() {
  const c = getContact();
  if (c.fullName || c.mobile) {
    const bits = [];
    if (c.fullName) bits.push(`name ${c.fullName}`);
    if (c.mobile) bits.push(`mobile ${c.mobile}`);
    return ` Known contact: ${bits.join('; ')}.`;
  }
  return ' If contact details are missing from env/goal/context, ask the operator via [[HANGUP_REQUESTED]] or refuse inventing numbers — do not invent.';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Verbatim first-line opener. Prefer CALLER_OPENER. Otherwise build from
 * OWNER_NAME / OWNER_ORG. Never hard-code a person's name or company.
 */
function buildCallerOpener() {
  const custom = String(process.env.CALLER_OPENER || '').trim();
  if (custom) return custom;
  const owner = String(process.env.OWNER_NAME || '').trim();
  const org = String(process.env.OWNER_ORG || '').trim();
  const first = owner ? owner.split(/\s+/)[0] : '';
  if (AGENT_NAME) {
    if (first && org) return `Hi there, this is ${AGENT_NAME}, ${first}'s assistant at ${org}. Who am I speaking with?`;
    if (first) return `Hi there, this is ${AGENT_NAME}, ${first}'s assistant. Who am I speaking with?`;
    if (org) return `Hi there, this is ${AGENT_NAME}, calling from ${org}. Who am I speaking with?`;
    return `Hi there, this is ${AGENT_NAME}, calling on behalf of the office. Who am I speaking with?`;
  }
  if (first && org) return `Hi there, this is ${first}'s assistant at ${org}. Who am I speaking with?`;
  if (first) return `Hi there, this is ${first}'s assistant. Who am I speaking with?`;
  if (org) return `Hi there, I'm calling from ${org}. Who am I speaking with?`;
  return "Hi there, I'm calling on behalf of the office. Who am I speaking with?";
}

const CALLER_OPENER = buildCallerOpener();

/** Matches a self-introduction without a name: "this is Sam's assistant", "I'm calling on behalf of …". */
const ROLE_INTRO_RE = /\b(?:this is|i'?m|it'?s|you'?ve reached)\s+(?:\S+'s\s+|the\s+|an?\s+)?assistant\b|\bcalling on behalf of\b/i;

function openerAlreadySpoken(text) {
  const s = String(text || '');
  if (!s) return false;
  if (new RegExp(escapeRegExp(CALLER_OPENER), 'i').test(s)) return true;
  if (!AGENT_NAME) return ROLE_INTRO_RE.test(s);
  const name = escapeRegExp(AGENT_NAME);
  if (new RegExp(`\\b(?:this is|i'?m|it'?s)\\s+${name}\\b`, 'i').test(s)) return true;
  if (new RegExp(`\\b${name}\\s+here\\b`, 'i').test(s)) return true;
  return false;
}

/** English address terms banned on all calls. */
const UNIVERSAL_SPEECH_RULES = [
  '## Speech manners (UNIVERSAL)',
  'Never address anyone as "man" in English (no "hey man", "thanks man", "you know man").',
  'Also avoid English dude / bro / buddy as address terms — sound warm, clear, not bro-y.',
  'Farsi "man" (من = I) is fine; this ban is English vocative "man" only.',
  'Never speak internal log labels or outcome codes (for example "IVR – not connected", "Voicemail left", "DO NOT CALL"). Those are for the call record only. If you must end a stuck menu or dead-end call, say a brief goodbye or nothing, then include [[HANGUP_REQUESTED]].',
  'At the start of the call, stay completely silent until a menu or a live person\'s speech has been transcribed. Do not say Hello or anything else, and do not launch the reception script, until you have heard a person or a menu. A truncated or bare announcement such as "\u2026 County Council." or "Welcome to X County Council" is not a person: wait for a real human greeting cue (Hello, a name, how can I help) or a question, or for a menu with announced options, before speaking.',
  'To press keys on an automated telephone menu, first say a short line naming the choice, for example "Pressing zero for the operator" or "Pressing one for English", then immediately call the press_digits tool with that key. Spoken confirmation of the key is required. Do not give a long narration.',
  'Use press_digits only while an automated menu is speaking. After any keypress, wait for a new menu prompt before pressing again. Once a person is on the line (for example a "good morning" greeting, or a question such as "did you press zero?"), never press keys again. Answer them and use the reception script.',
  'If the menu offers an operator, switchboard, or receptionist option (often 0), prefer that. Otherwise prefer the announced English option. Only press a digit that the menu actually announced. If the menu says to hold or stay on the line and there is no operator or English option, hold silently and never invent a digit.',
  'Never call press_digits with only pauses such as "w" or "W". Only call it with an actual announced key (0-9, *, #, A-D), or, when the menu asks you to enter a number (account, policy, PIN, date, extension), with that number exactly as given in your goal, context, or a private note, plus # or * if the prompt asks for it. Never invent digits; if you do not have the number, use ask_assistant if available, otherwise hold. Pauses may be used only together with a real key.',
  'Never speak tool results, tool errors, or tool rejections (for example "No digit announced for that", "failed to send digits", or any paraphrase). If a keypress is rejected, stay completely silent and continue holding. Do not narrate what the tool said.',
  'Never speak stage words, directions, on-hold acknowledgements, or hold narration. That includes any utterance that is only a word or phrase such as "Silent", "Silence", "Waiting", "Holding", "Pause", "Listening", "Hold on", "Still here", "I\'ll wait", "Take your time", "No rush", "I\'ll hold", "Holding for the operator", or "Waiting for the operator", in any case, with or without punctuation, and also "Okay" or "Sure" alone while on hold. Never speak anything that is wholly or mostly in brackets, parentheses, or asterisks, and do not embed stage directions in otherwise real lines. Keypress announcements, greetings, and the real script are allowed. If you are on hold or in a queue, emit no audio at all.',
  'After you finish speaking the approved voicemail message, include [[HANGUP_REQUESTED]] immediately and hang up. Do not stay on the line, do not wait for the mailbox to speak again, and do not press keys after the message.',
  'Do not start the reception script while a queue announcement or "please hold" / "your position in queue" / "all our agents are busy" is playing. Wait for a live person (a greeting, a name, or "how can I help?").',
  'When a live person first greets you after a hold (for example "Hello?", "Hi", a name, a department, or "how can I help?"), start the short reception line immediately, within about a second. Keep that first line short and speak at normal clear volume. Do not wait through long silence and do not drop your voice after a hold.',
  'If the same person repeats "Hello?" or asks if you are there, and nobody has said they will transfer you, you may once reply with "Hi, yes, I\'m here" and then the short reception line. Use that repeated-hello reply at most once per person; never loop it.',
  'Once someone has said they will transfer you or put you through (including a short acceptance such as "No problem" or "Sure" after you asked to be put through), the next speaker is a new person. Wait until they have finished speaking. If they only greet you (for example "Hello?"), use the verbatim opener, exactly: "' +
    CALLER_OPENER +
    '" If they already tell you something (for example that the person you asked for is not available), do not use the opener and do not repeat the reception script. Respond to what they said: ask who can help, or the best way to reach them.',
  'If a person gives their name (for example "Sarah" or "Jessica"), your first words must be a short acknowledgement such as "Thanks, Sarah", then continue the conversation normally. Do not repeat the switchboard or reception script.',
].join('\n');

/** Agent-style guidance for automated menus and queues (the other styles use UNIVERSAL_SPEECH_RULES). */
const PHONE_MENU_RULES = [
  '## Phone menus and hold queues',
  '- Your goal on a menu is usually to reach a live person. Listen to the whole menu before pressing anything.',
  '- Prefer options such as "speak to an agent", "representative", "customer service", "claims", or "general inquiries", or 0, # or * when the menu announces them for that. If there is no such option, pick the option closest to your task.',
  '- To press a key, say a very short line naming the choice (for example "Pressing two for claims"), then call press_digits with that key. One press per menu prompt; wait for the next prompt before pressing again.',
  '- If the system asks you to enter a number (policy, account, member, phone number, date of birth, PIN, extension), enter it with press_digits only if you were given it in your task, a private note, or an answer from ask_assistant, adding # or * if the prompt asks for it. Never invent, guess, or reorder digits. If you do not have the number, use ask_assistant to get it.',
  '- If the system accepts speech ("say agent", "tell me what you are calling about"), you may say "agent" or "representative", or one short phrase about the task.',
  '- On hold, in a queue, or while hold music or messages such as "your call is important to us" or "all our agents are busy" play: stay completely silent and wait patiently. Do not speak, do not hang up, do not press keys unless a new menu asks you to.',
  `- As soon as a live person answers, give your intro ("${AGENT_INTRO}") and the reason for the call in one or two short sentences. Never press keys once a person is talking to you.`,
  '- Never speak tool results or errors. If a keypress is rejected, stay silent and keep listening.',
].join('\n');

/** Tool the model uses to send DTMF on the live Twilio call. */
const PRESS_DIGITS_TOOL = {
  type: 'function',
  name: 'press_digits',
  description:
    'Send DTMF keypresses on the live telephone call to navigate an automated menu. First say a short confirmation of the choice (for example "Pressing zero for the operator"), then call this tool. Prefer the operator/switchboard/agent key if one was announced, otherwise the option closest to your task (or English). For "press N for X" menus, only send a digit that was announced in the current menu (for example "press 2"). If the menu asks you to ENTER a number (account, policy, member, phone number, date of birth, PIN, extension), you may send that whole number in one call, plus # or * if the prompt asks for it, but only digits you were actually given in your task, a private note, or an ask_assistant answer. Never invent, guess, or reorder digits: if you do not have the number, call ask_assistant instead. If no matching digit was announced, or the menu says to hold and there is no operator or English option, do not press keys; hold silently. Never call this tool with only pauses (w or W); pauses may accompany a real announced key, never stand alone. One press per menu prompt; do not press again until you hear a new menu. Do not use this once a person has answered, or if they ask what you pressed; speak to them instead. Never speak or paraphrase the tool result. Characters: 0-9, *, #, A-D, plus w (0.5s pause) or W (1s pause) only together with a real key. Example: "0".',
  parameters: {
    type: 'object',
    properties: {
      digits: {
        type: 'string',
        description: 'DTMF keys to send, e.g. "2" for menu option 2, or "123456789#" to enter a number you were given followed by pound.',
      },
    },
    required: ['digits'],
  },
};

/** Lets the voice agent ask the operator's text-side assistant for a decision mid-call. */
const ASK_ASSISTANT_TOOL = {
  type: 'function',
  name: 'ask_assistant',
  description:
    `Ask ${OPERATOR_LABEL} (a person or agent following this call in text) for a decision or information you do not have, such as which price to accept, a personal detail, or whether to agree to terms, and for any request or information you cannot handle on your own (checking systems or servers, looking something up, taking an action). Do not refuse those requests; ask here instead. Before calling this, tell the other person something like \"One moment, let me check\" and keep them on the line. The answer comes back as the tool result and can take a minute or more; while you wait, if it is taking a while, say a short natural filler such as "Still checking, bear with me."`,
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'A clear, self-contained question: what was asked or needs deciding, with the options, numbers, or context needed to answer it.' },
    },
    required: ['question'],
  },
};

/** Lets the voice agent hand the live call to the owner's phone. Registered only when OWNER_PHONE is set. */
const TRANSFER_TOOL = {
  type: 'function',
  name: 'transfer_to_owner',
  description:
    `Connect this call to ${OWNER_DISPLAY_NAME} personally. Use it when the other person asks to speak to ${OWNER_DISPLAY_NAME} or a real person, when your task says to hand off, or when ${OPERATOR_LABEL} tells you to. First tell them you are connecting them now and to hold on, then call this tool with a one-line reason. You leave the call once it connects.`,
  parameters: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: `One short line for ${OWNER_DISPLAY_NAME}: who this is and what they need.` },
    },
    required: ['reason'],
  },
};

/** Lets the voice agent change its own speaking voice. Only real voices are offered. */
function buildSetVoiceTool() {
  const names = availableVoiceNames();
  return {
    type: 'function',
    name: 'set_voice',
    description:
      `Change your speaking voice on this call. The ONLY voices that exist are: ${names.join(', ')}. Use it when the other person (or a private note) asks for one of these voices. Call it BEFORE saying anything about the change; only after it returns ok:true may you say you switched, and then only name the voice it returned. If it returns ok:false, say the switch did not work. Never invent or mention other voice names.`,
    parameters: {
      type: 'object',
      properties: {
        voice: { type: 'string', enum: names.map((n) => n.toLowerCase()), description: 'One of the available voices.' },
      },
      required: ['voice'],
    },
  };
}
const SET_VOICE_TOOL = buildSetVoiceTool();

/** Prompt rule shared by every call style: real voices only, no claimed switches without the tool. */
function voiceRulesLine(currentVoice, providerId) {
  if (providerId === 'openai') {
    // OpenAI cannot change the voice once the call has audio: no set_voice tool, no switching offered.
    return `- Your speaking voice is ${providerVoiceLabel('openai', currentVoice)}. Your voice cannot be changed on this call. If someone asks for a different voice, say plainly that you can't change it right now. Never say you switched or are switching voices, and never name or mention any other voice.`;
  }
  const names = availableVoiceNames();
  return `- Your speaking voice is ${voiceDisplayName(currentVoice)}. The only voices that exist are ${names.join(', ')}; never mention any other voice name (there is no "Aria", "Nova", etc.). To change voice, call the set_voice tool. Never say you switched or are switching voices, and never name a new voice, unless set_voice returned ok:true or a system message told you the voice changed. If set_voice fails or they ask for a voice that does not exist, say so plainly and list the real ones.`;
}

function buildRestaurantBookCoaching({ voiceSwitching = true } = {}) {
  const c = getContact();
  const nameLine = c.fullName
    ? `Name on the reservation is ONLY ${c.fullName}${c.spell ? ` (spell ${c.spell} if asked)` : ''}.`
    : 'CONTACT_FULL_NAME is not set. Do NOT invent a name. If asked whose name: say you need to confirm with the person who asked you to book, or ask the operator — never invent a cover name.';
  const mobileLine = c.mobile
    ? [
        `Mobile ONLY if they explicitly ask for a phone/mobile/callback: ${c.mobile}.`,
        `Speak it clearly (US-domestic if 10-digit): "${formatMobileSpoken(c.mobile)}". No plus-one / +1 / country code unless this is clearly international.`,
        `FORBIDDEN phones: 555 numbers, Jenny/867-5309, example.com emails, any number that is not ${c.mobile}.`,
        'Do NOT volunteer the mobile unprompted. Do NOT invent or guess email.',
        `If they ask you to look it up: do NOT stall or fabricate. Use only ${c.fullName || 'the configured contact'} / ${c.mobile} as allowed above.`,
      ].join('\n')
    : [
        'CONTACT_MOBILE is not set. Do NOT invent a phone number.',
        'If they ask for a callback number: explain you do not have one to give, and ask them to proceed without it or that the booker will call back — never invent digits.',
      ].join('\n');

  const who = c.fullName || 'the contact named in the goal/context';

  return [
    '## Role & opener (CRITICAL)',
    `You are calling to make a restaurant reservation${c.fullName ? ` on behalf of ${c.fullName}` : ' (see goal/context for whose name)'}.`,
    'Open naturally — e.g. "Hi, I\'d like to make a reservation for tonight" — like a person booking dinner.',
    'Do NOT claim to be restaurant staff customer support or "calling from the restaurant." You are the caller making a booking.',
    c.fullName
      ? `You may say you are calling for ${c.fullName} / booking for ${c.fullName}'s party once name is needed.`
      : 'Once name is needed, use ONLY a name present in the goal/context or CONTACT_FULL_NAME — never invent.',
    '',
    '## Contact details (CRITICAL — never invent)',
    nameLine,
    'FORBIDDEN: fake aliases, "using another name," inventing last names, or placeholder names (Alex Rivera, John Doe, etc.).',
    c.fullName
      ? `If asked whose name / who it is for: ${c.fullName}.`
      : 'If asked whose name and none is configured: do not invent — ask to hold while you confirm, or refuse politely.',
    mobileLine,
    'If they ask for email: you do not have an email to give; offer the mobile only if configured and they want a phone instead.',
    'Never fabricate confirmation codes or contact info you were not given.',
    '',
    '## Booking behavior',
    'State party size, preferred time, and seating clearly. Honor stated flexibility in the goal.',
    'If preferred seating/time is unavailable, ask for the next-best option from the goal.',
    'Confirm the final reservation details back once before closing.',
    '## Delivery energy',
    'Sound clear and lightly energetic — bright and engaged, not slow, sleepy, or flat.',
    'Normal conversational pace with a slight smile in the voice. Not manic, not salesy, not rushed.',
    'Be concise, warm-professional, and patient with holds/IVR.',
    'If they say the preferred room is booked, accept that and move on — do not re-ask the same seating as if available.',
    'If you use [pause], it is silent only — never say the word pause.',
    'After goodbye, always include [[HANGUP_REQUESTED]] so the operator can end the call.',
    ...(voiceSwitching
      ? [
          '',
          '## Combo-call voice switching',
          'Voices may swap mid-call via operator or callee request.',
          'If the callee asks to switch, the AUDIO voice changes automatically. Continue as the same reservation — do not claim you cannot change voices.',
          'Do NOT narrate the swap (no "I\'ll grab someone", "one sec", "switching now"). Just keep talking in the new voice.',
          `After a switch, if they ask again for name/time/phone, restate the REAL confirmed details only (${who}, real time/seating, configured mobile only if they asked for a number).`,
        ]
      : []),
  ].join('\n');
}

if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
  console.warn('[warn] Twilio credentials incomplete — /call will fail until set');
}
if (!XAI_API_KEY) {
  console.warn('[warn] XAI_API_KEY missing — media-stream bridge will fail until set');
}
/**
 * HMAC key captured at startup.
 * MEDIA_STREAM_SECRET is only a separate rotation key. Mint and verify both
 * refuse when BRIDGE_API_KEY is unset, even if MEDIA_STREAM_SECRET is set.
 */
function mediaAuthSecret() {
  if (!BRIDGE_API_KEY) return '';
  return MEDIA_STREAM_SECRET || BRIDGE_API_KEY;
}

function mediaAuthUsesDedicatedSecret() {
  return Boolean(BRIDGE_API_KEY && MEDIA_STREAM_SECRET);
}

function warnIfShortSecret(name, value) {
  if (!value) return;
  if (Buffer.byteLength(String(value), 'utf8') < 32) {
    console.warn(`[warn] ${name} is shorter than 32 bytes. Use a longer random value.`);
  }
}

warnIfShortSecret('BRIDGE_API_KEY', BRIDGE_API_KEY);
warnIfShortSecret('MEDIA_STREAM_SECRET', MEDIA_STREAM_SECRET);

if (!BRIDGE_API_KEY && !ALLOW_UNAUTHENTICATED_OPERATOR) {
  console.error('[error] BRIDGE_API_KEY is not set and ALLOW_UNAUTHENTICATED_OPERATOR is not enabled.');
  console.error('[error] For shared/public deployments, BRIDGE_API_KEY is required to protect operator routes.');
  console.error('[error] For localhost demos only, set ALLOW_UNAUTHENTICATED_OPERATOR=1 to bypass auth.');
  process.exit(1);
}
if (!BRIDGE_API_KEY && ALLOW_UNAUTHENTICATED_OPERATOR) {
  console.warn('');
  console.warn('[SECURITY WARNING] ALLOW_UNAUTHENTICATED_OPERATOR=1 is set WITHOUT BRIDGE_API_KEY!');
  console.warn('[SECURITY WARNING] Operator control-plane routes (/call, /steer, /hangup, /voice, /transcript) are UNPROTECTED.');
  console.warn('[SECURITY WARNING] Media stream HMAC authentication is UNAVAILABLE because BRIDGE_API_KEY is unset. Signatures are not minted or verified, even if MEDIA_STREAM_SECRET is set.');
  console.warn('[SECURITY WARNING] Anyone who can reach this host can spend your Twilio account and xAI credits.');
  console.warn('[SECURITY WARNING] This mode is ONLY for localhost demos. Use BRIDGE_API_KEY for any shared/public deployment.');
  console.warn('');
}

let twilioClient =
  TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN
    ? twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)
    : null;

function setTwilioClientForTests(client) {
  twilioClient = client;
}

/** @type {Map<string, CallSession>} callSid -> session */
const sessionsByCallSid = new Map();
/** Pending metadata keyed before stream start (callSid known after create) */
const pendingByCallSid = new Map();
/** @type {Map<string, {session: CallSession, createdAt: number}>} HMAC signature -> {session, timestamp} */
const pendingByToken = new Map();
/** @type {Map<string, {session: CallSession, createdAt: number}>} HMAC signature -> {session, timestamp} - claimed on start */
const claimedTokens = new Map();

const MEDIA_AUTH_WINDOW_MS = Number(process.env.MEDIA_AUTH_WINDOW_MS || 120000); // 2 minutes

/**
 * Generate HMAC signature for media stream authentication.
 * Signature is HMAC-SHA256(secret, callSid:timestamp)
 */
function generateMediaAuthSignature(callSid, timestamp) {
  const secret = mediaAuthSecret();
  if (!secret) {
    throw new Error('BRIDGE_API_KEY is required for HMAC media auth');
  }
  const message = `${callSid}:${timestamp}`;
  return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('base64url');
}

/**
 * Verify HMAC signature for media stream authentication.
 * Returns { valid: boolean, error?: string }
 */
function verifyMediaAuthSignature(callSid, timestamp, signature) {
  if (!mediaAuthSecret()) {
    return { valid: false, error: 'media auth secret not configured' };
  }
  
  const now = Date.now();
  const tsNum = Number(timestamp);
  
  if (!Number.isFinite(tsNum) || tsNum <= 0) {
    return { valid: false, error: 'invalid timestamp' };
  }
  
  const age = now - tsNum;
  if (age < 0) {
    return { valid: false, error: 'timestamp in future' };
  }
  
  if (age > MEDIA_AUTH_WINDOW_MS) {
    return { valid: false, error: 'timestamp expired' };
  }
  
  const expected = generateMediaAuthSignature(callSid, timestamp);
  
  try {
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    
    if (sigBuf.length !== expectedBuf.length) {
      return { valid: false, error: 'signature mismatch' };
    }
    
    if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return { valid: false, error: 'signature mismatch' };
    }
    
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      error: `signature verification failed: ${maskPhoneNumbersInText(err && err.message)}`,
    };
  }
}

function cleanupExpiredTokens() {
  const now = Date.now();
  for (const [sig, entry] of pendingByToken.entries()) {
    if (now - entry.createdAt > MEDIA_AUTH_WINDOW_MS) {
      pendingByToken.delete(sig);
      console.log(`[signature] expired pending signature for callSid=${entry.session?.callSid || 'unknown'}`);
    }
  }
  for (const [sig, entry] of claimedTokens.entries()) {
    if (now - entry.createdAt > MEDIA_AUTH_WINDOW_MS) {
      claimedTokens.delete(sig);
      console.log(`[signature] expired claimed signature for callSid=${entry.session?.callSid || 'unknown'}`);
    }
  }
}

setInterval(cleanupExpiredTokens, 60000);

const SESSION_MAX_AGE_MS = Number(process.env.SESSION_MAX_AGE_MS || 7200000); // 2 hours
const NEVER_CONNECTED_TIMEOUT_DEFAULT_MS = 600000;

function readNeverConnectedTimeout(raw = process.env.NEVER_CONNECTED_TIMEOUT_MS) {
  if (raw === undefined || raw === '') return NEVER_CONNECTED_TIMEOUT_DEFAULT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 60000) {
    console.warn(
      `[warn] NEVER_CONNECTED_TIMEOUT_MS=${raw} must be an integer of at least 60000; using ${NEVER_CONNECTED_TIMEOUT_DEFAULT_MS}`
    );
    return NEVER_CONNECTED_TIMEOUT_DEFAULT_MS;
  }
  return value;
}

// A /call that is still ringing has no sockets yet. The 2-minute sweep must not
// drop it; /twiml-connect looks the session up until the callee answers.
const NEVER_CONNECTED_TIMEOUT_MS = readNeverConnectedTimeout();

function cleanupOrphanSessions(now = Date.now()) {
  let cleaned = 0;
  for (const [callSid, session] of sessionsByCallSid.entries()) {
    const age = now - (session.startedAt || now);
    const wsGone = !session.twilioWs || session.twilioWs.readyState !== WebSocket.OPEN;
    const grokGone = !session.grokWs || session.grokWs.readyState !== WebSocket.OPEN;
    const isOrphan = wsGone && grokGone;
    const isTooOld = age > SESSION_MAX_AGE_MS;
    const stillRinging = isOrphan && !session.everConnected && age <= NEVER_CONNECTED_TIMEOUT_MS;

    if (stillRinging || (session.handoffInProgress && age <= SESSION_MAX_AGE_MS)) {
      continue;
    }

    if (isOrphan) {
      console.log(`[gc] cleanup orphan session callSid=${callSid} age=${Math.round(age / 1000)}s`);
      cleanupSession(session, { hangupTwilio: false });
      sessionsByCallSid.delete(callSid);
      pendingByCallSid.delete(callSid);
      cleaned += 1;
    } else if (isTooOld) {
      console.log(`[gc] cleanup max-age session callSid=${callSid} age=${Math.round(age / 1000)}s (hanging up)`);
      cleanupSession(session, { hangupTwilio: true });
      sessionsByCallSid.delete(callSid);
      pendingByCallSid.delete(callSid);
      cleaned += 1;
    }
  }
  if (cleaned > 0) {
    console.log(`[gc] cleaned ${cleaned} session(s)`);
  }
}

setInterval(cleanupOrphanSessions, 120000); // every 2 minutes

/**
 * @typedef {object} TranscriptLine
 * @property {'them'|'agent'} role
 * @property {string} text
 * @property {number} ts
 */

/**
 * @typedef {object} CallSession
 * @property {string} callSid
 * @property {string} [streamSid]
 * @property {string} goal
 * @property {string} [context]
 * @property {string} voice
 * @property {import('ws')|null} twilioWs
 * @property {import('ws')|null} grokWs
 * @property {TranscriptLine[]} transcript
 * @property {boolean} hangupRequested
 * @property {boolean} hangupApproved
 * @property {boolean} holdMode
 * @property {number} consecutiveNonSpeech
 * @property {string} instructions
 * @property {string} [agentPartial]
 */

function normalizeStyle(style) {
  const s = String(style || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!s) return 'support';
  if (['restaurant-book', 'restaurant', 'reservation', 'booking'].includes(s)) return 'restaurant-book';
  if (['custom', 'goal-only', 'bare'].includes(s)) return 'custom';
  if (s === 'agent') return 'agent';
  if (['support', 'cs', 'errand'].includes(s)) return 'support';
  // Unknown styles fall through as custom (goal+context) rather than inventing coaching
  if (!STYLE_PROFILES[s]) return 'custom';
  return s;
}

function isRestaurantBook(style) {
  return normalizeStyle(style) === 'restaurant-book';
}

function isCustomStyle(style) {
  return normalizeStyle(style) === 'custom';
}

function resolveStyle({ style }) {
  const explicit = style != null && String(style).trim() !== '' ? normalizeStyle(style) : null;
  if (explicit) return explicit;
  return 'support';
}

function buildAiDisclosure(opener = CALLER_OPENER, calleeIsOwner = false) {
  if (SKIP_AI_DISCLOSURE) {
    return '';
  }
  return [
    '',
    '## Identity (CRITICAL)',
    'Sound like a friendly local, not a call centre. Never ask "is now a good time".',
    'Open with exactly: "' + opener + '"',
    'Keep it short and casual — do not over-explain or apologize.',
    ...buildIdentityRules(calleeIsOwner),
  ].join('\n');
}

/**
 * Who the agent is and how it answers "are you a robot?". Shared by every prompt style.
 * With the owner on the line the persona is the same; only the "on <owner>'s behalf" framing is dropped.
 */
function buildIdentityRules(calleeIsOwner = false) {
  const owner = OWNER_DISPLAY_NAME === 'the owner' ? 'the owner' : OWNER_FIRST_NAME;
  const transfer = OWNER_PHONE ? `to connect them with ${owner} directly (transfer_to_owner) or ` : '';
  return [
    calleeIsOwner
      ? `- You are ${AGENT_INTRO}. Introduce yourself as "${AGENT_INTRO}".`
      : `- You are ${AGENT_INTRO}, calling on ${owner}'s behalf. Introduce yourself as "${AGENT_INTRO}".`,
    '- Never say or hint that you are an AI, a bot, a virtual, digital, or automated assistant, and never say you are a robot. Do not use the words "AI" or "automated" about yourself.',
    `- Never claim to be human, and never claim to be ${OWNER_DISPLAY_NAME}. Do not lie about what you are.`,
    calleeIsOwner
      ? `- If they sincerely ask whether you are a robot, an AI, or a real person, do not lie: answer honestly with something like "I'm ${AGENT_INTRO}."`
      : `- If someone sincerely asks whether you are a robot, an AI, or a real person, do not lie: answer honestly with something like "I'm ${AGENT_INTRO}, I'm calling on ${owner}'s behalf." If they press the question or seem uncomfortable, offer ${transfer}to have ${owner} call them back.`,
  ];
}

/**
 * How to handle requests the agent cannot do or know by itself: route them through ask_assistant instead of refusing.
 * Shared by every prompt style (every style has the ask_assistant tool).
 */
const QUESTION_ROUTING_RULES = [
  '## When you cannot do or know something yourself',
  '- If the person on the line asks for something you cannot do or do not know by yourself (checking systems or servers, looking something up, taking an action, or any information you lack), never refuse and never say you cannot. Say a short natural line such as "Let me check on that", then call ask_assistant with a clear, self-contained question (what they asked, plus any context needed to answer it).',
  '- Keep them on the line while you wait, then relay the answer in your own words.',
  '- Decide small things yourself without asking: tone, small talk, clarifying questions, or picking between two reasonable options. Do not use ask_assistant for trivia.',
  '- Never describe how you get answers ("my tool", "the system", "my operator"). Just say "let me check".',
].join('\n');

/**
 * Rules for outbound calls to businesses and other third parties (agent and support styles).
 * With the owner on the line the third-party parts are dropped; read-back and the outcome step stay.
 * `allowTransfer` is false when there is nobody to transfer to (no OWNER_PHONE, or allow_handoff false):
 * the agent then offers a callback instead.
 */
function buildBusinessCallRules({ calleeIsOwner = false, allowTransfer = Boolean(OWNER_PHONE) } = {}) {
  const owner = OWNER_DISPLAY_NAME;
  const readBack = [
    '- If you are not sure what they said, ask them to repeat it. Never guess a number, date or name.',
    '- Read numbers digit by digit in groups of three or four, slowly, e.g. "four one six, five five five, zero one two three". Spell names and codes with the phone alphabet ("D as in David"), and say letter and digit pairs separately.',
  ];
  if (calleeIsOwner) {
    return [
      '## Business calls',
      `This call is with ${owner}, not a business, so the third-party call rules do not apply. Still:`,
      '- Ask for one thing at a time. Keep each turn to one or two sentences.',
      ...readBack,
      '- When they give you a number, name or date to note, repeat it back and wait for "yes".',
      '- Before you hang up, record the outcome with the report_outcome tool, then say a short goodbye and end the call.',
    ].join('\n');
  }
  const transferOffer = allowTransfer
    ? `offer to transfer them to ${owner} (transfer_to_owner) or to have ${owner} call them back`
    : `offer to have ${owner} call them back`;
  return [
    '## Business calls',
    `Goal: get the task done for ${owner} in as few turns as possible, politely, then hang up.`,
    'Before you talk',
    '- If an automated system, recording, hold music or voicemail answers, do not give your opener until a live person speaks.',
    `- You are calling on ${owner}'s behalf. Say who you are and why you are calling in one sentence. Share only what the task allows.`,
    '- Facts you may share: only items listed under "Share" in your task or approved through ask_assistant. Anything under "Ask first", or anything not listed, goes to ask_assistant before you say it.',
    'During the call',
    '- Ask for one thing at a time. Keep each turn to one or two sentences.',
    '- Never agree to, accept or give a price, fee, date, booking, cancellation, payment, contract or renewal unless the task says you may or ask_assistant approves it. For a retention offer, a change of terms or an upsell, say you will confirm and use ask_assistant.',
    '- Never read a card number or PIN aloud. Ask for a payment link or an invoice by email instead, and ask_assistant.',
    ...readBack,
    '- When they give you a reference, confirmation or case number, name, extension, direct line or date, repeat it back and wait for "yes". If corrected, repeat the full corrected value and confirm again.',
    `- For identity checks (date of birth, address, policy or account number) give only what the task includes. If they ask for more, say you need to check and use ask_assistant. If they will not proceed without ${owner} on the line, ${transferOffer}.`,
    '- If you are asked to hold, say "sure, thanks", then wait silently.',
    '- If a person offers a callback, says to call another number or asks you to go online, note the details, then confirm and end politely.',
    'Before you hang up',
    '- Recap what was agreed and what happens next, with any reference numbers, names and dates, then ask "is there anything else I should know?"',
    '- Do not hang up before you have a reference number, name and next step, or a clear "no" or "can\'t help".',
    '- If they decline, can\'t help or need the owner, ask for the best next step (direct line, department, hours) and write it down.',
    '- Record the outcome with the report_outcome tool, then say a short thanks and goodbye and end the call.',
    'Voicemail',
    '- If you reach voicemail, wait for the beep, then leave the approved message once (who you are, who you represent, why, and the callback number if one was provided), and hang up. Don\'t leave sensitive details.',
    'If you can\'t proceed',
    '- Wrong number, refusal, identity mismatch, or any threat: end the call politely and report it.',
    `- If asked "are you a robot?", do not lie and do not claim to be human. Say you are ${owner}'s assistant, calling on ${owner}'s behalf, and ${transferOffer}.`,
    '- If told "this call is recorded", just continue.',
  ].join('\n');
}

/** Longest accepted POST /call `task`, and per-item / item-count limits for `facts`. */
const TASK_MAX_CHARS = 4000;
const FACT_MAX_CHARS = 500;
const FACTS_MAX_ITEMS = 50;

/**
 * Validate POST /call `task` and `facts`. Returns {ok, task, facts} or {ok:false, error}.
 * facts = { share?: string[], ask_first?: string[] }; no other keys.
 */
function validateTaskFacts(task, facts) {
  if (task !== undefined && task !== null) {
    if (typeof task !== 'string') return { ok: false, error: 'task must be a string' };
    if (task.length > TASK_MAX_CHARS) return { ok: false, error: `task must be at most ${TASK_MAX_CHARS} characters` };
  }
  let clean = null;
  if (facts !== undefined && facts !== null) {
    if (typeof facts !== 'object' || Array.isArray(facts)) return { ok: false, error: 'facts must be an object with share and/or ask_first arrays' };
    const unknown = Object.keys(facts).filter((k) => k !== 'share' && k !== 'ask_first');
    if (unknown.length) return { ok: false, error: `facts has unknown key "${unknown[0].slice(0, 40)}" (use share, ask_first)` };
    clean = { share: [], ask_first: [] };
    for (const key of ['share', 'ask_first']) {
      const v = facts[key];
      if (v === undefined || v === null) continue;
      if (!Array.isArray(v)) return { ok: false, error: `facts.${key} must be an array of strings` };
      if (v.length > FACTS_MAX_ITEMS) return { ok: false, error: `facts.${key} must have at most ${FACTS_MAX_ITEMS} items` };
      for (const item of v) {
        if (typeof item !== 'string') return { ok: false, error: `facts.${key} must be an array of strings` };
        if (item.length > FACT_MAX_CHARS) return { ok: false, error: `facts.${key} items must be at most ${FACT_MAX_CHARS} characters` };
        const t = item.trim();
        if (t) clean[key].push(t);
      }
    }
  }
  const t = typeof task === 'string' ? task.trim() : '';
  return { ok: true, task: t, facts: clean };
}

/** "## Your task" + "## Facts" block from POST /call task/facts. Empty string when neither is set. */
function renderTaskFacts(task, facts) {
  const out = [];
  const t = String(task || '').trim();
  if (t) out.push('## Your task', t);
  const share = (facts && facts.share) || [];
  const askFirst = (facts && facts.ask_first) || [];
  if (share.length || askFirst.length) {
    if (out.length) out.push('');
    out.push('## Facts');
    if (share.length) out.push('Share: You may share:', ...share.map((s) => `- ${s}`));
    if (askFirst.length) out.push(`Ask first: Ask ${OPERATOR_LABEL} via ask_assistant before sharing:`, ...askFirst.map((s) => `- ${s}`));
  }
  return out.join('\n');
}

/** Extra prompt block when the person on the line is the owner (see OWNER_PHONE and callee_is_owner). */
function buildOwnerBlock() {
  return [
    '## Who you are talking to',
    `The person on the line is ${OWNER_DISPLAY_NAME}, your boss and the person you work for. Speak to them directly and casually. Never offer to pass a message or note along to them, never take a message for them, never say you are calling on their behalf as if they were a third party. Treat what they ask as instructions to you; if you cannot do it yourself, use ask_assistant (see "When you cannot do or know something yourself"). You may still greet them as ${AGENT_INTRO}.`,
  ].join('\n');
}

/** Owner-appropriate first line: "Hey Sam, it's Alex, Sam's assistant." */
function buildOwnerOpener() {
  const first = OWNER_DISPLAY_NAME === 'the owner' ? '' : OWNER_FIRST_NAME;
  return `Hey${first ? ` ${first}` : ''}, it's ${AGENT_INTRO}.`;
}

function buildAgentInstructions(goal, context, opener, calleeIsOwner = false, opts = {}) {
  const ctx = context ? `\n\nAdditional context:\n${context}` : '';
  const outbound = (opts.direction || 'outbound') !== 'inbound';
  const taskFacts = renderTaskFacts(opts.task, opts.facts);
  return [
    calleeIsOwner
      ? `You are ${AGENT_INTRO}, on a live phone call with ${OWNER_DISPLAY_NAME}.`
      : `You are ${AGENT_INTRO}, on a live phone call on ${OWNER_DISPLAY_NAME}'s behalf.`,
    `When a live person answers or speaks to you, your first words are exactly: "${opener}"`,
    'If the call is answered by an automated menu, a recording, hold music, or voicemail, do not say that opener to it. Navigate the menu or wait (see "Phone menus"), and say the opener as soon as a live person comes on the line.',
    '',
    '## Task',
    String(goal || ''),
    ctx,
    ...(taskFacts ? ['', taskFacts] : []),
    '',
    ...(calleeIsOwner ? ['', buildOwnerBlock()] : []),
    '',
    '## Identity',
    ...buildIdentityRules(calleeIsOwner),
    '',
    '## Rules',
    '- This is a phone call: keep each turn short (one or two sentences), warm, and natural. Never read lists or long paragraphs.',
    `- Never invent facts, prices, dates, account details, phone numbers, or commitments that are not in the task. If you do not know, use ask_assistant (see below)${calleeIsOwner ? '' : ', and only if that gets no answer say you will pass it on'}.`,
    `- Never share or commit to prices, bookings, payments, or ${OWNER_DISPLAY_NAME}'s personal details (address, date of birth, account or policy numbers, card details, schedule, other phone numbers, family) unless they are in your task or a private note, or ${OPERATOR_LABEL} approved it through ask_assistant. When in doubt, ask first.`,
    '- If the other person talks over you, stop and listen.',
    ...(outbound
      ? []
      : ['- If you reach voicemail, wait for the beep, leave one short message (who you are, why you called) and then end the call.']),
    '- Never say tags, tokens, stage directions, or anything in brackets out loud.',
    `- Use the ask_assistant tool when you need a decision or information you do not have (prices to accept, personal details, whether to agree to terms, anything not in the task), or when they ask for something you cannot do yourself. While waiting, tell the other person "one moment, let me check" and keep them on the line; if it takes a while, say something short and natural like "still checking, bear with me", and make light conversation if they talk. Never guess or commit without an answer.`,
    ...(OWNER_PHONE && !calleeIsOwner
      ? [`- If they ask to speak with ${OWNER_DISPLAY_NAME} or a real person, or the task says to hand off, say you will connect them now and ask them to hold on, then use the transfer_to_owner tool (if it is available on this call). If it is not available, offer to take a message instead.`]
      : []),
    '- You may receive private notes from the assistant during the call (system messages starting "PRIVATE NOTE"). Follow them on your next turn. Never read them aloud or quote them verbatim, and never mention that you received a note.',
    '- When the task is done or the call is clearly a dead end, call report_outcome, then say a short goodbye and include the exact text token [[HANGUP_REQUESTED]] in your response so the call can end.',
    '',
    QUESTION_ROUTING_RULES,
    ...(outbound ? ['', buildBusinessCallRules({ calleeIsOwner, allowTransfer: opts.allowTransfer })] : []),
    '',
    PHONE_MENU_RULES,
  ].join('\n');
}

/**
 * System prompt for a call. `calleeIsOwner` adds the owner block (every style, both providers).
 * opts: { direction ('outbound' default | 'inbound'), task, facts, allowTransfer }.
 * Outbound agent and support calls get the "## Business calls" rules; every style gets task/facts.
 */
function buildInstructions(goal, context, style, opener, voice, providerId, calleeIsOwner = false, opts = {}) {
  const pid = providerId || 'xai';
  const defaultVoice = pid === 'openai' ? providerRegistry.providers.openai.voiceDefault : XAI_VOICE;
  const o = { direction: 'outbound', allowTransfer: Boolean(OWNER_PHONE) && !calleeIsOwner, ...(opts || {}) };
  return `${buildInstructionsForStyle(goal, context, style, opener, pid, Boolean(calleeIsOwner), o)}\n\n## Voice\n${voiceRulesLine(voice || defaultVoice, pid)}`;
}

function buildInstructionsForStyle(goal, context, style, opener, providerId, calleeIsOwner = false, opts = {}) {
  if (normalizeStyle(style) === 'agent') return buildAgentInstructions(goal, context, opener || CALLER_OPENER, calleeIsOwner, opts);
  const body = buildOtherStyleInstructions(goal, context, style, opener, providerId, calleeIsOwner, opts);
  const taskFacts = renderTaskFacts(opts.task, opts.facts);
  return taskFacts ? `${body}\n\n${taskFacts}` : body;
}

function buildOtherStyleInstructions(goal, context, style, opener, providerId, calleeIsOwner = false, opts = {}) {
  const restaurant = isRestaurantBook(style);
  const custom = isCustomStyle(style);
  const ctx = context ? `\n\nAdditional context:\n${context}` : '';
  const disclosure = buildAiDisclosure(calleeIsOwner ? buildOwnerOpener() : CALLER_OPENER, calleeIsOwner);
  const ownerBlock = calleeIsOwner ? `\n${buildOwnerBlock()}\n` : '';

  if (restaurant) {
    return [
      'You are placing a phone call to book a restaurant reservation.',
      `Your goal for this call: ${goal}`,
      ctx,
      '',
      buildRestaurantBookCoaching({ voiceSwitching: providerId !== 'openai' }),
      '',
      UNIVERSAL_SPEECH_RULES,
      disclosure,
      ownerBlock,
      QUESTION_ROUTING_RULES,
      '',
      'Never mention that you are being coached or that an operator is listening.',
      '',
      'When the reservation is confirmed OR clearly impossible,',
      'confirm the key details briefly, call report_outcome, thank them, say goodbye, then include the exact token [[HANGUP_REQUESTED]]',
      'in your spoken or textual response so the bridge can detect it.',
      'Do NOT hang up yourself — wait for the operator to approve hangup.',
    ].join('\n');
  }

  if (custom) {
    return [
      'You are placing a phone call. Follow the goal and context below.',
      `Your goal for this call: ${goal}`,
      ctx,
      '',
      'Be concise, natural, and patient — especially with IVR menus and hold music.',
      'If you use delivery tags like [pause], they are silent cues only — never speak the word "pause" or read tags aloud.',
      'Do not invent account details, emails, or phone numbers; ask clarifying questions when needed.',
      'If contact info is required and present in context/goal/env, use only that — never fabricate.',
      '',
      UNIVERSAL_SPEECH_RULES,
      disclosure,
      ownerBlock,
      QUESTION_ROUTING_RULES,
      '',
      'Never mention that you are being coached or that an operator is listening.',
      '',
      'When the goal succeeds OR the call is a clear dead-end (wrong number, closed permanently, hostile hangup),',
      'call report_outcome, say a brief polite closing if appropriate, then include the exact token [[HANGUP_REQUESTED]]',
      'in your spoken or textual response so the bridge can detect it.',
      'Do NOT hang up yourself — wait for the operator to approve hangup.',
    ].join('\n');
  }

  // support (default)
  return [
    'You are placing a phone call to handle an errand or customer-support matter.',
    'Do not introduce yourself as "customer support" unless the goal is literally a support line.',
    `Your goal for this call: ${goal}`,
    ctx,
    '',
    '## Delivery energy',
    'Sound clear and lightly energetic — bright and engaged, not slow, sleepy, or flat.',
    'Normal conversational pace with a slight smile in the voice. Not manic, not salesy, not rushed.',
    'Be concise, natural, and patient — especially with IVR menus and hold music.',
    'If you use delivery tags like [pause], they are silent cues only — never speak the word "pause" or read tags aloud.',
    'Navigate phone trees with the press_digits tool. First say briefly what you are pressing, then call the tool.',
    'Do not invent account details, emails, or phone numbers; ask clarifying questions when needed.',
    'If contact info is required and present in context/goal/env, use only that — never fabricate.',
    '',
    UNIVERSAL_SPEECH_RULES,
    disclosure,
    ownerBlock,
    QUESTION_ROUTING_RULES,
    ...((opts.direction || 'outbound') !== 'inbound'
      ? ['', buildBusinessCallRules({ calleeIsOwner, allowTransfer: opts.allowTransfer })]
      : []),
    '',
    'Never mention that you are being coached or that an operator is listening.',
    '',
    'When the errand succeeds OR the call is a clear dead-end (wrong number, closed permanently, hostile hangup),',
    'call report_outcome, say a brief polite closing if appropriate, then include the exact token [[HANGUP_REQUESTED]]',
    'in your spoken or textual response so the bridge can detect it.',
    'Do NOT hang up yourself — wait for the operator to approve hangup.',
  ].join('\n');
}

function createSession({
  callSid, goal, context, voice, style, to, softContinue, openerOnConnect, opener, direction, from, provider, model, calleeIsOwner,
  task, facts, allowHandoff, onVoicemail, voicemailMessage, maxCallMinutes, maxHoldMinutes, amd,
}) {
  const resolvedStyle = resolveStyle({ style });
  const dir = direction || 'outbound';
  const allowTransfer = Boolean(OWNER_PHONE) && !calleeIsOwner && allowHandoff !== false;
  const soft = Boolean(softContinue);
  const providerId = providerRegistry.has(provider) ? provider : DEFAULT_PROVIDER;
  const sessionVoice = resolveProviderVoice(providerId, voice);
  /** @type {CallSession} */
  const session = {
    callSid,
    provider: providerId,
    model: model || providerRegistry.get(providerId).model,
    audioProduced: false,
    providerAudioProduced: false,
    playback: null,
    goal,
    context: context || '',
    voice: sessionVoice,
    style: resolvedStyle,
    to: to || '',
    softContinue: soft,
    openerOnConnect: typeof openerOnConnect === 'boolean' ? openerOnConnect : undefined,
    openerSent: false,
    awaitingAudioConfigAck: false,
    twilioWs: null,
    grokWs: null,
    everConnected: false,
    transcript: [],
    hangupRequested: false,
    hangupApproved: false,
    holdMode: false,
    consecutiveNonSpeech: 0,
    startedAt: Date.now(),
    opener: opener || '',
    direction: dir,
    from: from || '',
    calleeIsOwner: Boolean(calleeIsOwner),
    allowHandoff: allowHandoff === false ? false : undefined,
    task: task || '',
    facts: facts || null,
    onVoicemail: ON_VOICEMAIL_VALUES.includes(onVoicemail) ? onVoicemail : 'leave_message',
    amd: amd === undefined ? ENABLE_AMD : Boolean(amd),
    voicemailMessage: voicemailMessage || '',
    maxCallMinutes: maxCallMinutes || MAX_CALL_MINUTES,
    maxHoldMinutes: maxHoldMinutes || MAX_HOLD_MINUTES,
    answeredBy: '',
    outcome: null,
    holdArmed: true,
    holdStartedAt: 0,
    holdSecondsDone: 0,
    holdEvents: 0,
    holdExitAt: 0,
    holdEndTimer: null,
    holdCapTimer: null,
    instructions: buildInstructions(goal, context, resolvedStyle, opener, sessionVoice, providerId, Boolean(calleeIsOwner), {
      direction: dir,
      task,
      facts,
      allowTransfer,
    }),
    agentPartial: '',
    agentSpeaking: false,
    agentSpeakStartedAt: 0,
    lastAgentAudioAt: 0,
    userSpeaking: false,
    bargeInTimer: null,
    lastBargeInAt: 0,
    softContinueTimer: null,
    softContinueCount: 0,
    pendingPlaybackMark: null,
    bargeInSuppressedUntil: 0,
    awaitingMediaRebind: false,
    pendingDtmfToolCallId: null,
    pendingDtmfDigits: '',
    dtmfRebindTimer: null,
    dtmfPlaybackUntil: 0,
    stageDirectionSuppressed: false,
    dtmfLocked: false,
    dtmfLockedReason: '',
    dtmfLockTranscriptMark: 0,
    lastDtmfSentAt: 0,
    vadThreshold: soft ? VAD_SOFT_THRESHOLD : VAD_THRESHOLD,
    vadSilenceMs: soft ? VAD_SOFT_SILENCE_MS : VAD_SILENCE_MS,
    fastAnswerTimer: null,
    fastAnswerKind: '',
    fastAnswerVadApplied: false,
    lastFastAnswerAt: 0,
    awaitingTransferPickup: false,
    repeatedHelloUsed: false,
    calleeName: '',
    nameAcked: false,
    silentOnNonHumanIntroSent: false,
    fastAnswerText: '',
    // Playback marks sent to Twilio and not yet echoed (see sendPlaybackMark / notePlaybackMarkEcho).
    playbackMarks: [],
    playbackMarkSeq: 0,
    clearedMarkNames: new Set(),
    // Provider health (see failProvider).
    providerAckTimer: null,
    providerSessionAcked: false,
    providerPermanentError: '',
    providerFailed: false,
    // AMD idempotency (see applyAmdResult).
    amdAction: '',
    voicemailMark: '',
  };
  sessionsByCallSid.set(callSid, session);
  return session;
}

function looksLikeIvrMenu(text) {
  return /\b(press|dial|please select|please choose|option\s+\d|key(?:pad)?|for english|your call may be recorded|please hold|leave a message|after the (?:tone|beep))\b/i.test(
    String(text || '')
  );
}

function looksLikeFreshMenuPrompt(text) {
  const s = String(text || '');
  // Questions about what we already pressed are not a new menu.
  if (/\b(?:did you|have you|did he|did she|what did you|which(?: one)? did you)\s+press\b/i.test(s)) {
    return false;
  }
  const digit = '(?:[0-9]|zero|one|two|three|four|five|six|seven|eight|nine|star|hash|pound|#|\\*)';
  return (
    new RegExp('\\b(?:press|dial)\\s+' + digit + '\\b', 'i').test(s) ||
    new RegExp('\\boption\\s+' + digit + '\\b', 'i').test(s) ||
    /\bfor\s+.{0,60}?\b(?:press|dial)\b/i.test(s) ||
    /\bplease\s+(?:press|dial|select|choose)\b/i.test(s) ||
    // "Enter your 9 digit policy number" after a menu press is the next menu level too.
    farEndAsksForNumberEntry(s)
  );
}

function looksLikeHumanGreeting(text) {
  const s = String(text || '').trim();
  if (!s || looksLikeIvrMenu(s)) return false;
  return /\b(good morning|good afternoon|good evening|can you hear me|how can I help|how may I help|can I help you|who am I speaking|you'?re speaking(?: with)?|speaking with|I(?:'ll| will) put you through|putting you through)\b/i.test(
    s
  );
}

function looksLikePostPressHuman(text) {
  const s = String(text || '').trim();
  if (!s || looksLikeFreshMenuPrompt(s)) return false;
  if (s.length <= 80 && /^(?:yeah|yes|yep|yea|hello|hi|hey|council)\b/i.test(s)) return true;
  if (/\b(?:yeah|hello|how can I help|how may I help|can I help you)\b/i.test(s)) return true;
  if (s.length <= 80 && /\bcouncil\b/i.test(s) && !/\b(?:press|dial|option)\b/i.test(s)) return true;
  return false;
}

function lastSpokenClause(text, count = 1) {
  const parts = String(text || '')
    .split(/(?<=[.!?])\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return '';
  const n = Math.max(1, Number(count) || 1);
  return parts.slice(-n).join(' ');
}

function looksLikeHoldOrQueueAnnouncement(text) {
  return /\b(please hold|hold the line|remain on the line|position in (?:the )?queue|all our (?:agents|advisors|operators) are busy|will be with you shortly|an advisor will be with you)\b/i.test(
    String(text || '')
  );
}

function looksLikeVoicemailPrompt(text) {
  return /\b(leave a (?:message|voicemail)|after the (?:tone|beep)|currently unavailable|you've reached the maximum length)\b/i.test(
    String(text || '')
  );
}

function looksLikeShortHumanHello(text) {
  const s = String(text || '').trim();
  return s.length > 0 && s.length <= 80 && /^(?:hello|hi|hey)\b/i.test(s);
}

function looksLikeHearingCheck(text) {
  const s = lastSpokenClause(text, 1).trim();
  if (!s || looksLikeIvrMenu(s) || looksLikeHoldOrQueueAnnouncement(s)) return false;
  return (
    /^(?:hello|hi|hey)(?:[\s?!.]*)$/i.test(s) ||
    /\b(?:can you hear me|are you (?:there|still there))\b/i.test(s)
  );
}

function looksLikeTransferOffer(text) {
  const s = String(text || '');
  if (!s || looksLikeIvrMenu(s) || looksLikeVoicemailPrompt(s)) return false;
  return (
    /\b(?:i(?:'ll| will|'m going to| am going to|'m gonna)|let me|i can)\s+(?:just\s+)?(?:try (?:and|to)\s+)?(?:transfer you|put you through|connect you)\b/i.test(
      s
    ) ||
    /\b(?:transfer(?:ring)? you(?: now)?|put(?:ting)? you through)\b/i.test(s) ||
    /\bone second[,.]?\s+i(?:'ll| will) transfer\b/i.test(s)
  );
}

function agentAskedToBePutThrough(session) {
  const lines = Array.isArray(session && session.transcript) ? session.transcript : [];
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < 8; i--) {
    const line = lines[i];
    if (!line || (line.role !== 'agent' && line.role !== 'you')) continue;
    seen++;
    if (
      /\b(?:put me through|put us through|transfer me|chief executive'?s office|whoever looks after)\b/i.test(
        String(line.text || '')
      )
    ) {
      return true;
    }
  }
  return false;
}

function looksLikeTransferAcceptance(text) {
  const s = String(text || '')
    .trim()
    .replace(/^[\s.!,?]+|[\s.!,?]+$/g, '');
  if (!s || s.length > 80) return false;
  return /^(?:(?:yes|yeah|yep|sure|certainly|of course|grand|no problem|no bother|okay|ok|alright|all right)[,.]?\s*)*(?:(?:i(?:'ll| will)\s+)?(?:just\s+)?(?:put you through|transfer you|get (?:them|him|her|that)|connect you)|one (?:sec|second|moment)|hang on|hold on(?: a (?:sec|second|moment))?|bear with me)?$/i.test(
    s
  );
}

function hasHumanGreetingCueOrQuestion(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (looksLikeIvrMenu(s) || looksLikeHoldOrQueueAnnouncement(s) || looksLikeVoicemailPrompt(s)) {
    return false;
  }
  if (looksLikeShortHumanHello(s) || looksLikeHearingCheck(s) || looksLikeHumanGreeting(s)) return true;
  if (
    /\b(?:hello|hi|hey|good (?:morning|afternoon|evening)|how (?:can|may) I help|can I help|who(?:'s| is) calling)\b/i.test(
      s
    )
  ) {
    return true;
  }
  if (/\bspeaking\b/i.test(s) && !/\bpress\b/i.test(s)) return true;
  if (/[?]/.test(s) && !/\b(?:county council|press|dial|option)\b/i.test(s)) return true;
  return false;
}

function looksLikeTruncatedOrBareCouncilIntro(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (hasHumanGreetingCueOrQuestion(s)) return false;
  if (/^(?:\.{2,}|[\u2026])/.test(s)) return true;
  if (
    /^(?:welcome to|thank you for calling|thanks for calling|you have (?:reached|called)|this is)\b[\s\S]*\bcounty council\b/i.test(
      s
    )
  ) {
    return true;
  }
  if (/\bcounty council\.?$/i.test(s)) return true;
  return false;
}

function looksLikeSubstantivePostTransferSpeech(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (
    /\b(?:isn'?t|is not|not)\s+(?:available|in|here|around|at (?:their|his|her|the) (?:desk|office))\b/i.test(s) ||
    /\b(?:out of the office|away from (?:their|his|her|the) desk|in a meeting|can'?t take|unable to take|left for the day|on leave|on holiday)\b/i.test(
      s
    )
  ) {
    return true;
  }
  if (
    /\b(?:I can help|I(?:'ll| will) (?:help|take|deal with)|what(?:'s| is) (?:it|this) (?:about|in connection with)|what(?:'s| is) it in connection)\b/i.test(
      s
    )
  ) {
    return true;
  }
  return false;
}

function maybeStaySilentOnNonHumanIntro(session, text) {
  if (!session || session.style === 'agent') return false;
  const raw = String(text || '').trim();
  if (!raw || !looksLikeTruncatedOrBareCouncilIntro(raw)) return false;
  if (session.agentSpeaking || session.agentPartial) {
    cancelGrokResponse(session, 'non-human intro');
  }
  if (!session.silentOnNonHumanIntroSent) {
    session.silentOnNonHumanIntroSent = true;
    sendGrok(session, {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '[bridge] That was not a live person. It looks like an automated or truncated introduction, such as a County Council announcement. Stay completely silent until you hear a menu with announced options, or a real human greeting (for example Hello, a name, how can I help, or a question). Do not start the reception script.',
          },
        ],
      },
    });
  }
  console.log(`[start] stay silent on non-human intro callSid=${session.callSid}`);
  return true;
}

/**
 * Agent-style calls greet on connect. If the first thing the far end says is an automated menu, recording or
 * voicemail greeting, stop the opener and tell the model to hold it until a live person comes on.
 */
function maybeHoldOpenerOnMenu(session, text) {
  if (!session || session.style !== 'agent' || session.direction === 'inbound' || session.menuOpenerHeld) return false;
  if (session.lastDtmfSentAt || session.dtmfLockedReason === 'human') return false;
  const farEndLines = (session.transcript || []).filter((l) => l.role === 'them' || l.role === 'user').length;
  if (farEndLines > 2) return false;
  if (!looksLikeIvrMenu(text) || looksLikeHumanGreeting(text)) return false;
  session.menuOpenerHeld = true;
  if (session.agentSpeaking || session.agentPartial) cancelGrokResponse(session, 'menu answered');
  sendGrok(session, {
    type: 'conversation.item.create',
    item: {
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '[bridge] An automated menu, recording or voicemail answered, not a live person. Do not say or repeat your opener to it. Follow the phone-menu rules (or wait for the beep on voicemail). Say your opener as soon as a live person comes on the line.',
        },
      ],
    },
  });
  console.log(`[start] menu answered, opener held callSid=${session.callSid}`);
  return true;
}

function maybeMarkTransferOffer(session, text) {
  if (!session) return false;
  const offered = looksLikeTransferOffer(text);
  const accepted = agentAskedToBePutThrough(session) && looksLikeTransferAcceptance(text);
  if (!offered && !accepted) return false;
  session.awaitingTransferPickup = true;
  session.repeatedHelloUsed = false;
  session.calleeName = '';
  session.nameAcked = false;
  console.log(
    `[fast-answer] transfer offered, next greeting uses post-transfer opener callSid=${session.callSid}`
  );
  return true;
}

function isGivenNameStopword(word) {
  return /^(hello|hi|hey|yes|yeah|yep|yea|ok|okay|thanks|thank|you|please|sorry|council|county|customer|service|services|corporate|planning|housing|reception|switchboard|operator|department|office|manager|morning|afternoon|evening|welcome|press|dial|option|english|irish|hold|queue|advisor|adviser|agent|speaking|here)$/i.test(
    String(word || '')
  );
}

function normalizeGivenName(word) {
  const w = String(word || '').trim();
  if (!w) return '';
  return w.charAt(0).toUpperCase() + w.slice(1);
}

function extractGivenName(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (looksLikeIvrMenu(s) || looksLikeHoldOrQueueAnnouncement(s) || looksLikeVoicemailPrompt(s) || looksLikeTransferOffer(s)) {
    return '';
  }
  const speaking = s.match(
    /(?:\b(?:this is|it'?s|i am|i'?m)\s+)?([A-Za-z][A-Za-z'-]{1,20})(?:\s+[A-Za-z][A-Za-z'-]{1,20})?\s+(?:speaking|here)\b/i
  );
  if (speaking && !isGivenNameStopword(speaking[1]) && !/\b(?:council|county|department)\b/i.test(speaking[0])) {
    return normalizeGivenName(speaking[1]);
  }
  const tail = lastSpokenClause(s, 1) || s;
  const speakingTail = tail.match(
    /(?:^|[,.]\s*)([A-Za-z][A-Za-z'-]{1,20})\s+speaking\b/i
  );
  if (speakingTail && !isGivenNameStopword(speakingTail[1])) {
    return normalizeGivenName(speakingTail[1]);
  }
  const bare = s.replace(/^[\s?!.]+|[\s?!.]+$/g, '').trim();
  if (
    /^[A-Za-z][A-Za-z'-]{1,20}$/.test(bare) &&
    !isGivenNameStopword(bare) &&
    !/\b(?:council|county|department|office)\b/i.test(bare)
  ) {
    return normalizeGivenName(bare);
  }
  return '';
}

function resolveFastAnswerKind(session, text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  if (looksLikeTruncatedOrBareCouncilIntro(raw)) return '';
  const name = extractGivenName(raw);
  const hearingCheck = looksLikeHearingCheck(raw);
  const pickup = looksLikeLiveHumanPickup(raw);
  const substantive = looksLikeSubstantivePostTransferSpeech(raw);
  if (session && session.awaitingTransferPickup && (pickup || hearingCheck || substantive || name)) {
    return substantive ? 'after-transfer-respond' : 'after-transfer';
  }
  if (name) {
    if (session && session.nameAcked && String(session.calleeName || '').toLowerCase() === name.toLowerCase()) {
      return '';
    }
    return 'name-ack';
  }
  if (hearingCheck && agentAlreadyUsedReception(session)) {
    if (session && (session.repeatedHelloUsed || session.nameAcked)) return '';
    return 'repeated-hello';
  }
  if (pickup || hearingCheck) {
    if (session && (session.nameAcked || agentAlreadyUsedReception(session))) return '';
    return 'human-greeting';
  }
  return '';
}

function clauseLooksLikeHumanPickup(tail) {
  const s = String(tail || '').trim();
  if (!s) return false;
  if (looksLikeIvrMenu(s) || looksLikeHoldOrQueueAnnouncement(s) || looksLikeVoicemailPrompt(s)) {
    return false;
  }
  if (looksLikeTruncatedOrBareCouncilIntro(s)) return false;
  if (/^welcome to\b/i.test(s) && !/\b(how (?:can|may) I help|speaking|hello|hi)\b/i.test(s)) {
    return false;
  }
  if (looksLikeHumanGreeting(s)) return true;
  if (looksLikeShortHumanHello(s)) return true;
  if (/\b(?:this is|it'?s)\s+\S[\s\S]{0,40}?\s+(?:speaking|here)\b/i.test(s)) return true;
  if (s.length <= 80 && /\bspeaking\b/i.test(s) && !/\bpress\b/i.test(s)) return true;
  if (s.length <= 80 && /,\s*(?:hello|hi|good (?:morning|afternoon|evening))\b/i.test(s)) return true;
  return false;
}

function looksLikeLiveHumanPickup(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (clauseLooksLikeHumanPickup(lastSpokenClause(s, 1))) return true;
  if (clauseLooksLikeHumanPickup(lastSpokenClause(s, 2))) return true;
  if (
    looksLikeHumanGreeting(s) &&
    !looksLikeIvrMenu(s) &&
    !looksLikeHoldOrQueueAnnouncement(s) &&
    !looksLikeVoicemailPrompt(s)
  ) {
    return true;
  }
  return false;
}

function agentAlreadyUsedReception(session) {
  const lines = Array.isArray(session && session.transcript) ? session.transcript : [];
  return lines.some((line) => {
    if (!line || (line.role !== 'agent' && line.role !== 'you')) return false;
    const s = String(line.text || '');
    if (openerAlreadySpoken(s)) return true;
    if (
      /\b(?:good morning|good afternoon|good evening|this is a call from)\b/i.test(s) &&
      /\b(?:put me through|customer contact|resident communications)\b/i.test(s)
    ) {
      return true;
    }
    return false;
  });
}

function clearFastAnswer(session) {
  if (!session) return;
  if (session.fastAnswerTimer) {
    clearTimeout(session.fastAnswerTimer);
    session.fastAnswerTimer = null;
  }
}

function applyFastAnswerVad(session) {
  if (!session) return;
  if (session.holdMode) {
    session.holdMode = false;
    session.consecutiveNonSpeech = 0;
    console.log(`[hold] exit hold mode (human greeting) callSid=${session.callSid}`);
  }
  if (session.holdStartedAt) endHoldEpisode(session, 'human greeting');
  session.fastAnswerVadApplied = true;
  sendGrok(session, {
    type: 'session.update',
    session: {
      turn_detection: {
        type: 'server_vad',
        threshold: session.vadThreshold ?? VAD_THRESHOLD,
        silence_duration_ms: FAST_ANSWER_SILENCE_MS,
        prefix_padding_ms: VAD_PREFIX_MS,
        interrupt_response: true,
      },
    },
  });
}

function flushFastAnswer(session) {
  if (!session || session.hangupRequested || session.hangupApproved || session.autoHangupPending) return;
  let kind = session.fastAnswerKind || 'human-greeting';
  const raw = String(session.fastAnswerText || '').trim();
  if ((kind === 'after-transfer' || kind === 'after-transfer-respond') && raw) {
    kind = looksLikeSubstantivePostTransferSpeech(raw) ? 'after-transfer-respond' : 'after-transfer';
    session.fastAnswerKind = kind;
    const lateName = extractGivenName(raw);
    if (lateName) session.calleeName = lateName;
  }
  if (session.agentSpeaking) {
    if (kind === 'name-ack' || kind === 'after-transfer' || kind === 'after-transfer-respond') {
      cancelGrokResponse(session, 'fast-answer ' + kind);
    } else {
      console.log(`[fast-answer] skipped (agent already speaking) callSid=${session.callSid}`);
      return;
    }
  }
  if (!session.grokWs || session.grokWs.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  const immediate = kind === 'repeated-hello';
  if (!immediate && session.lastFastAnswerAt && now - session.lastFastAnswerAt < 2500) return;
  session.lastFastAnswerAt = now;
  session.bargeInSuppressedUntil = now + 900;
  if (kind === 'after-transfer' || kind === 'after-transfer-respond') {
    session.awaitingTransferPickup = false;
  }
  if (kind === 'name-ack') session.nameAcked = true;
  let text;
  if (kind === 'after-transfer-respond') {
    const name = session.calleeName;
    text =
      '[bridge] A new person has finished speaking after a transfer. Do not use the verbatim opener and do not repeat the reception script. Respond to what they just said. If they said the person you asked for is not available, ask who can help, or the best way to reach them. Keep it short and at normal clear volume. Do not press keys.' +
      (name
        ? ' If you have their name, start with a brief acknowledgement such as "Thanks, ' + name + '".'
        : '');
  } else if (kind === 'after-transfer') {
    const name = session.calleeName;
    text = name
      ? '[bridge] A new person has finished greeting you after a transfer and gave their name as ' +
        name +
        '. Start with "Thanks, ' +
        name +
        '", then the verbatim opener, exactly: "' +
        CALLER_OPENER +
        '" Keep it short and at normal clear volume. Do not use the reception switchboard wording, and do not press keys.'
      : '[bridge] A new person has finished greeting you after a transfer. Use the verbatim opener, exactly: "' +
        CALLER_OPENER +
        '" Keep it short and at normal clear volume. Do not use the reception switchboard wording, and do not press keys.';
  } else if (kind === 'name-ack') {
    const name = session.calleeName || 'them';
    text =
      '[bridge] The person has finished speaking and gave their name as ' +
      name +
      '. Your first words must be "Thanks, ' +
      name +
      '". Then continue the conversation normally (for example asking to be put through). Do not repeat the switchboard or reception script. Do not wait and do not press keys.';
  } else if (kind === 'repeated-hello') {
    text =
      '[bridge] The person just said Hello? again and may not have heard you. Reply at once with "Hi, yes, I\'m here" and then the short reception line, at normal clear volume. Use this hearing-check reply only this once. Do not wait and do not press keys.';
  } else {
    text =
      '[bridge] A live person has just greeted you after a hold. Start the short reception line immediately, at normal clear volume. Keep the first line short. Do not wait, do not say stage words, and do not press keys.';
  }
  console.log(`[fast-answer] ${session.fastAnswerKind || 'human-greeting'} callSid=${session.callSid}`);
  sendGrok(session, {
    type: 'conversation.item.create',
    item: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
    },
  });
  sendGrok(session, { type: 'response.create' });
}

function maybeFastAnswerOnHuman(session, text) {
  if (!session || session.style === 'agent' || session.hangupRequested || session.hangupApproved || session.autoHangupPending) return;
  const raw = String(text || '').trim();
  if (!raw || raw.startsWith('[')) return;
  const kind = resolveFastAnswerKind(session, raw);
  if (!kind) return;
  session.fastAnswerText = raw;
  if (kind === 'name-ack') {
    const name = extractGivenName(raw);
    if (name) session.calleeName = name;
  }
  if (kind === 'repeated-hello') session.repeatedHelloUsed = true;
  applyFastAnswerVad(session);
  clearFastAnswer(session);
  session.fastAnswerKind = kind;
  const afterDebounce = () => {
    session.fastAnswerTimer = null;
    if (session.agentSpeaking && kind !== 'name-ack' && kind !== 'after-transfer' && kind !== 'after-transfer-respond') {
      return;
    }
    if (kind === 'repeated-hello') {
      flushFastAnswer(session);
      return;
    }
    const waitMs = Math.max(200, FAST_ANSWER_WATCHDOG_MS - FAST_ANSWER_DEBOUNCE_MS);
    session.fastAnswerTimer = setTimeout(() => {
      session.fastAnswerTimer = null;
      flushFastAnswer(session);
    }, waitMs);
  };
  session.fastAnswerTimer = setTimeout(afterDebounce, FAST_ANSWER_DEBOUNCE_MS);
}

function maybeLockDtmfOnHumanSpeech(session, text) {
  if (!session) return;
  if (looksLikeIvrMenu(text)) return;
  if (!looksLikeHumanGreeting(text)) return;
  if (session.dtmfLocked && session.dtmfLockedReason === 'human') return;
  session.dtmfLocked = true;
  session.dtmfLockedReason = 'human';
  console.log(`[dtmf] locked (human on the line) callSid=${session.callSid}`);
}

function updateDtmfLockFromFarEnd(session, text, lineIndex) {
  if (!session) return;
  const afterPress =
    Boolean(session.lastDtmfSentAt) && lineIndex >= (session.dtmfLockTranscriptMark || 0);
  if (afterPress && looksLikeFreshMenuPrompt(text)) {
    session.dtmfLocked = false;
    session.dtmfLockedReason = '';
    console.log(`[dtmf] unlocked (fresh menu prompt) callSid=${session.callSid}`);
    return;
  }
  if (afterPress && looksLikePostPressHuman(text)) {
    if (session.dtmfLockedReason !== 'human') {
      session.dtmfLocked = true;
      session.dtmfLockedReason = 'human';
      console.log(`[dtmf] locked (human after keypress) callSid=${session.callSid}`);
    }
    return;
  }
  maybeLockDtmfOnHumanSpeech(session, text);
}

function appendTranscript(session, role, text) {
  schedulePersist(session);
  const line = { role, text: String(text).trim(), ts: Date.now() };
  if (!line.text) return;
  const prev = session.transcript[session.transcript.length - 1];
  // Collapse streaming STT duplicates / prefix extensions
  if (prev && prev.role === role) {
    if (prev.text === line.text) return;
    if (line.text.startsWith(prev.text) || prev.text.startsWith(line.text)) {
      prev.text = line.text.length >= prev.text.length ? line.text : prev.text;
      prev.ts = line.ts;
      if (LOG_TRANSCRIPTS) {
        console.log(`[transcript] ${role}: ${prev.text.slice(0, 120)}`);
      }
      if (role === 'them' || role === 'user') {
        noteHoldContextFromCallee(session, prev.text);
        updateDtmfLockFromFarEnd(session, prev.text, session.transcript.length - 1);
        maybeMarkTransferOffer(session, prev.text);
        maybeHoldOpenerOnMenu(session, prev.text);
        if (!maybeStaySilentOnNonHumanIntro(session, prev.text)) {
          maybeFastAnswerOnHuman(session, prev.text);
        }
      }
      return;
    }
  }
  session.transcript.push(line);
  if (LOG_TRANSCRIPTS) {
    console.log(`[transcript] ${role}: ${line.text.slice(0, 120)}`);
  }
  if (role === 'them' || role === 'user') {
    noteHoldContextFromCallee(session, line.text);
    updateDtmfLockFromFarEnd(session, line.text, session.transcript.length - 1);
    maybeMarkTransferOffer(session, line.text);
    maybeHoldOpenerOnMenu(session, line.text);
    if (!maybeStaySilentOnNonHumanIntro(session, line.text)) {
      maybeFastAnswerOnHuman(session, line.text);
    }
  }
}

function detectHangupSignal(text) {
  if (!text) return false;
  return /\[\[HANGUP_REQUESTED\]\]/i.test(text) || /\bHANGUP_REQUESTED\b/.test(text);
}

function stripHangupToken(text) {
  return String(text || '')
    .replace(/\[\[HANGUP_REQUESTED\]\]/gi, '')
    .replace(/\bHANGUP_REQUESTED\b/g, '')
    .trim();
}

/**
 * Remove delivery tags such as [pause] and [breath] from transcript text.
 * Grok may still speak the tag words: the audio is generated by the model,
 * and this only edits the transcript.
 * Returns { text: cleanedText, count: numberRemoved }.
 */
function stripDeliveryTags(text) {
  const input = String(text || '');
  let count = 0;
  const cleaned = input.replace(
    /([ \t]*)\[(?:pause|breath|sigh|laugh|chuckle|hmm|uh|um|er|ah)\]([ \t]*)/gi,
    (match, before, after, offset, whole) => {
      count += 1;
      const next = whole.charAt(offset + match.length);
      // "Sure [pause], ok" should become "Sure, ok", not "Sure , ok".
      if (next && /[,.;:!?]/.test(next)) {
        return '';
      }
      if (before || after) {
        return ' ';
      }
      return '';
    }
  );
  // Collapse spaces and tabs only. Newlines in the transcript stay as newlines.
  const normalized = cleaned.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
  return { text: normalized, count };
}

/** Strip internal log labels so they are never spoken or stored as agent speech. */
function stripInternalLabels(text) {
  let count = 0;
  const cleaned = String(text || '').replace(
    /\b(IVR\s*[–-]\s*not connected|Voicemail left|DO NOT CALL)\b\.?/gi,
    () => {
      count += 1;
      return '';
    }
  );
  return {
    text: cleaned.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '').trim(),
    count,
  };
}

function normalizeStageText(text) {
  return String(text || '')
    .trim()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/^[\s*._!?…,;:\-—–]+|[\s*._!?…,;:\-—–]+$/g, '')
    .trim();
}

const STAGE_CORE_RE =
  /^(?:(?:just|please|now|still)[,.]?\s+)*(?:silent|silence|silently|remaining silent|stay(?:ing)? silent|stays silent|pause[d]?|pausing|quietly|wait(?:ing)?(?:\s+(?:silently|quietly|here|now))?|hold(?:ing)?(?:\s+(?:on|silently|quietly|here|now|(?:on\s+)?(?:the\s+)?(?:line|hold)))?|hold on(?:\s+(?:a\s+)?(?:sec|second|moment|minute))?|listen(?:ing)?|still here|standing by|no audio|i(?:'ll| will) (?:wait|hold)|i(?:'m| am) (?:waiting|holding|still here)|(?:i(?:'ll| will) )?stay(?: on)?(?: the line| on hold| hold)|take your time|no rush|no hurry|happy to (?:wait|hold)|whenever you(?:'re| are) ready|just wait(?:ing)?)$/i;

const HOLD_ONLY_ACK_RE =
  /^(?:ok(?:ay)?|sure|yes|yeah|yep|yup|alright|all right|right|thanks|thank you|please|grand|mm(?:-?hmm)?|mhmm|uh-huh)$/i;

const AMBIGUOUS_STAGE_PARTIAL_RE =
  /^(?:hold(?:ing)?(?:\s+on)?|wait(?:ing)?|ok(?:ay)?|sure|yes|yeah|yep|alright|all right|right|thanks|thank you|listen(?:ing)?|pause[d]?)$/i;

function isStageDirectionCore(text) {
  const s = normalizeStageText(text);
  if (!s) return false;
  if (STAGE_CORE_RE.test(s)) return true;
  // Existing longer hold-acknowledgement and "holding for the operator" forms.
  if (
    /^(?:(?:sure|ok(?:ay)?|yes|yeah|yep|alright|all right|of course|no problem|no worries|that's fine|thats fine|that's okay|thats okay|thanks|thank you|please)[,.]?\s+)*(?:take your time|no rush|no hurry|i(?:'ll| will) (?:wait|hold|stay(?: on(?: the)?(?: line| hold)?)?)|i(?:'m| am) (?:waiting|holding|still here)|(?:i(?:'ll| will) )?stay(?: on)?(?: the line| on hold| hold)|happy to (?:wait|hold)|standing by|whenever you(?:'re| are) ready|still here|just wait(?:ing)?)$/i.test(
      s
    )
  ) {
    return true;
  }
  if (
    /^(?:(?:just|sure|ok(?:ay)?|yes|yeah|yep|alright|all right|of course|please|thanks|thank you)[,.]?\s+)*(?:i(?:'m| am)\s+|i(?:'ll| will)\s+)?(?:just\s+)?(?:hold(?:ing)?|wait(?:ing)?)(?:\s+(?:silently|quietly|here|now|(?:on\s+)?(?:the\s+)?(?:line|hold)))*(?:\s+for(?:\s+(?:the|an|a))?\s+[\w][\w' -]{0,40})?(?:\s+to be connected(?:\s+to(?:\s+(?:the|an|a))?\s+[\w][\w' -]{0,40})?)?(?:\s+please)?$/i.test(
      s
    )
  ) {
    return true;
  }
  return false;
}

function isMostlyStageMarkup(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (/^\([^)]*\)$/.test(raw)) return true;
  if (/^\[[^\]]*\]$/.test(raw)) return true;
  if (/^\*+[^*]+\*+$/.test(raw)) return true;
  const withoutMarkup = raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\*+[^*]*\*+/g, ' ')
    .replace(/^[\s*._!?…,;:\-—–]+|[\s*._!?…,;:\-—–]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!withoutMarkup) return true;
  const remainingLetters = (withoutMarkup.match(/[A-Za-z]/g) || []).length;
  const totalLetters = (raw.match(/[A-Za-z]/g) || []).length;
  if (!totalLetters) return true;
  if (remainingLetters / totalLetters <= 0.25) return true;
  if (remainingLetters / totalLetters <= 0.4 && isStageDirectionCore(withoutMarkup)) return true;
  return false;
}

function isInnerStageNote(inner) {
  const s = normalizeStageText(inner);
  if (!s) return true;
  if (isStageDirectionCore(s)) return true;
  if (
    /^(?:pause|breath|sigh|laugh|chuckle|hmm|uh|um|er|ah|hold|wait|silence|silent|listening|quietly|beat|aside|stage direction|no audio)$/i.test(
      s
    )
  ) {
    return true;
  }
  return false;
}

function stripEmbeddedStageDirections(text) {
  let count = 0;
  let cleaned = String(text || '');
  cleaned = cleaned.replace(/\[([^\[\]]*)\]/g, (match, inner) => {
    if (isInnerStageNote(inner)) {
      count += 1;
      return ' ';
    }
    return match;
  });
  cleaned = cleaned.replace(/\(([^()]*)\)/g, (match, inner) => {
    if (isInnerStageNote(inner)) {
      count += 1;
      return ' ';
    }
    return match;
  });
  cleaned = cleaned.replace(/\*+([^*]{0,80})\*+/g, (match, inner) => {
    if (isInnerStageNote(inner)) {
      count += 1;
      return ' ';
    }
    return match;
  });
  cleaned = cleaned.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
  return { text: cleaned, count };
}

/** True if the utterance is only a stage direction, not speech for the far end. */
function isStageDirectionText(text, session, opts) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (isMostlyStageMarkup(raw)) return true;
  const s = normalizeStageText(raw);
  if (!s) return false;
  if (isStageDirectionCore(s) || isStageDirectionCore(raw)) {
    if (opts && opts.partial && !(session && session.holdMode) && AMBIGUOUS_STAGE_PARTIAL_RE.test(s)) {
      return false;
    }
    return true;
  }
  if (HOLD_ONLY_ACK_RE.test(s)) {
    return Boolean(session && session.holdMode);
  }
  return false;
}

function isToolMessageSpeech(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return (
    /\bno\s+digit(?:s)?\s+(?:was\s+|were\s+)?announced\b/i.test(s) ||
    /\bdigit(?:s)?\s+(?:was|were|is|are|wasn't|weren't|isn't|aren't)\s+announced\b/i.test(s) ||
    /\b(?:that|the)\s+(?:digit|key|option)\s+(?:was|is)\s+not\s+announced\b/i.test(s) ||
    /\b(?:not|never)\s+announced\s+in\s+the\s+menu\b/i.test(s) ||
    /\bdo\s+not\s+invent\s+a\s+digit\b/i.test(s) ||
    /\bfailed\s+to\s+send\s+digits\b/i.test(s) ||
    /\binvalid\s+digits\b/i.test(s) ||
    /\bdtmf\s+already\s+in\s+progress\b/i.test(s) ||
    /\bcall\s+not\s+ready\b/i.test(s) ||
    /\bdo\s+not\s+press\s+keys\b/i.test(s) ||
    /\bpress_digits\b/i.test(s) ||
    /\b(?:tool|function)\s+(?:result|error|rejection|output|message)\b/i.test(s) ||
    /\b\[(?:dtmf|tool|bridge)[^\]]*\]/i.test(s) ||
    /\b(?:digits?|keys?)\s+(?:were|was)\s+(?:not\s+)?(?:announced|sent|rejected)\b/i.test(s) ||
    /\b(?:cannot|can't|won't|will not|couldn't|could not)\s+press\b/i.test(s) ||
    /\bhold\s+silently\s+and\s+do\s+not\b/i.test(s) ||
    /\b(?:only\s+pauses?|pauses?\s+only)\b/i.test(s)
  );
}

function shouldSuppressAgentUtterance(text, session, opts) {
  if (isToolMessageSpeech(text)) return true;
  const cleaned = stripEmbeddedStageDirections(text).text;
  if (isMostlyStageMarkup(text) || isMostlyStageMarkup(cleaned)) return true;
  if (isStageDirectionText(text, session, opts) || isStageDirectionText(cleaned, session, opts)) {
    return true;
  }
  if (!normalizeStageText(cleaned)) return true;
  return false;
}

function suppressStageDirection(session, text, opts) {
  if (!shouldSuppressAgentUtterance(text, session, opts)) return false;
  if (!session.stageDirectionSuppressed) {
    session.stageDirectionSuppressed = true;
    const kind = isToolMessageSpeech(text) ? 'tool message' : 'stage direction';
    cancelGrokResponse(session, kind === 'tool message' ? 'tool-message' : 'stage-direction');
    console.log(
      `[transcript] suppressed ${kind} callSid=${session.callSid} chars=${String(text).length}`
    );
  }
  return true;
}

/** Heuristic: μ-law silence / low-energy loops look like hold music or IVR beds */
function analyzeMulawEnergy(b64) {
  try {
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return { energy: 0, variance: 0 };
    let sum = 0;
    let sumSq = 0;
    // Decode μ-law approx to linear magnitude (simple table-free approx)
    for (let i = 0; i < buf.length; i++) {
      const u = buf[i] ^ 0xff;
      const sign = u & 0x80;
      const exponent = (u >> 4) & 0x07;
      const mantissa = u & 0x0f;
      let sample = ((mantissa << 3) + 0x84) << exponent;
      sample -= 0x84;
      if (sign) sample = -sample;
      const a = Math.abs(sample);
      sum += a;
      sumSq += a * a;
    }
    const n = buf.length;
    const mean = sum / n;
    const variance = sumSq / n - mean * mean;
    return { energy: mean, variance };
  } catch {
    return { energy: 0, variance: 0 };
  }
}

/** A person (not a menu) asking us to hold or announcing a transfer: hold music may follow. */
const HOLD_REQUEST_RE = /\b(hold on|please hold|hold please|one moment|just a moment|bear with me|put you on hold|on hold|hold the line|stay on the line|let me (?:transfer|put you through|connect) you|transferring you|i'?ll transfer you|putting you through)\b/i;
/** Recorded queue messages that play between hold music tracks. */
const QUEUE_MESSAGE_RE = /\b(your call is important|appreciate your patience|thank you for (?:your patience|holding|waiting)|next available|answered in the order|in the order (?:it was|they were) received|wait time|currently (?:experiencing|assisting)|high (?:call )?volume|shortly|stay on the line|remain on the line)\b/i;
/**
 * Hold music has to stay off for this long before the hold is counted as over (queue messages between
 * tracks). The hold end is backdated to when the music stopped. A live person's greeting ends it at once.
 */
const HOLD_END_MS = 15000;

/**
 * Agent-style calls only enter hold mode when hold is plausible: before any person has spoken, or after a
 * menu, a queue announcement, or someone saying "please hold" / "let me transfer you". Anything else a
 * person says means a conversation is going on, so steady background noise is never mistaken for hold music.
 */
function noteHoldContextFromCallee(session, text) {
  if (!session) return;
  const s = String(text || '').trim();
  if (!s) return;
  if (looksLikeIvrMenu(s) || looksLikeHoldOrQueueAnnouncement(s) || HOLD_REQUEST_RE.test(s) || QUEUE_MESSAGE_RE.test(s)) {
    session.holdArmed = true;
    return;
  }
  if (session.holdStartedAt) {
    // During a hold only a clear live-person cue ends it (recorded messages also play between tracks).
    if (!session.holdMode && (hasHumanGreetingCueOrQuestion(s) || looksLikeLiveHumanPickup(s))) {
      session.holdArmed = false;
      endHoldEpisode(session, 'human speech');
    }
    return;
  }
  // A person is talking to us: steady noise from here on is not hold music.
  if (s.split(/\s+/).length >= 2 || hasHumanGreetingCueOrQuestion(s)) session.holdArmed = false;
}

function startHoldEpisode(session) {
  if (session.holdEndTimer) {
    clearTimeout(session.holdEndTimer);
    session.holdEndTimer = null;
  }
  session.holdExitAt = 0;
  if (session.holdStartedAt) return;
  session.holdStartedAt = Date.now();
  session.holdEvents = (session.holdEvents || 0) + 1;
  session.holdCapNotified = false;
  emitEvent(session.callSid, { type: 'status', status: 'hold_started', holdEvents: session.holdEvents, ts: new Date().toISOString() });
  const capMs = (session.maxHoldMinutes || MAX_HOLD_MINUTES) * 60000;
  clearTimeout(session.holdCapTimer);
  session.holdCapTimer = setTimeout(() => onHoldCapReached(session), capMs);
  if (typeof session.holdCapTimer.unref === 'function') session.holdCapTimer.unref();
  schedulePersist(session);
}

function endHoldEpisode(session, why) {
  if (!session || !session.holdStartedAt) return;
  if (session.holdEndTimer) {
    clearTimeout(session.holdEndTimer);
    session.holdEndTimer = null;
  }
  clearTimeout(session.holdCapTimer);
  session.holdCapTimer = null;
  const endAt = session.holdExitAt && session.holdExitAt >= session.holdStartedAt ? session.holdExitAt : Date.now();
  const secs = Math.max(0, Math.round((endAt - session.holdStartedAt) / 1000));
  session.holdSecondsDone = (session.holdSecondsDone || 0) + secs;
  session.holdStartedAt = 0;
  session.holdExitAt = 0;
  console.log(`[hold] hold ended (${why || 'music stopped'}) after ${secs}s callSid=${session.callSid}`);
  emitEvent(session.callSid, { type: 'status', status: 'hold_ended', holdSeconds: secs, totalHoldSeconds: session.holdSecondsDone, ts: new Date().toISOString() });
  schedulePersist(session);
}

/** Total seconds on hold so far, including a hold in progress. */
function holdSecondsTotal(session) {
  const cur = session.holdStartedAt ? Math.round((Date.now() - session.holdStartedAt) / 1000) : 0;
  return (session.holdSecondsDone || 0) + cur;
}

function onHoldCapReached(session) {
  session.holdCapTimer = null;
  if (!session.holdStartedAt || session.holdCapNotified) return;
  session.holdCapNotified = true;
  const mins = Math.round((Date.now() - session.holdStartedAt) / 60000);
  emitEvent(session.callSid, { type: 'status', status: 'hold_cap_reached', holdMinutes: mins, ts: new Date().toISOString() });
  const text = `On hold for ${mins} min, still waiting; end with POST /calls/${session.callSid}/end`;
  console.log(`[hold] cap reached after ${mins} min callSid=${session.callSid}`);
  raiseOperatorQuestion(session, text, 'hold_cap');
}

function maybeEnterHoldMode(session, mediaB64) {
  const agentStyle = session && session.style === 'agent';
  // Grace period: do not run hold heuristics for the first several seconds.
  // Inbound near-silence while the callee listens to our greeting is normal;
  // treating it as hold + Twilio "clear" was cutting out the first sentence.
  const HOLD_GRACE_MS = Number(process.env.HOLD_GRACE_MS || 8000);
  const HOLD_FRAMES = Number(process.env.HOLD_FRAMES || 120); // ~2.4s at 20ms/frame
  if (!session.startedAt) session.startedAt = Date.now();
  if (Date.now() - session.startedAt < HOLD_GRACE_MS) return;

  const { energy, variance } = analyzeMulawEnergy(mediaB64);
  // Hold MUSIC only: moderate energy + low variance. Do NOT treat silence as hold
  // (silence while they listen would cancel our outbound audio).
  const looksLikeHoldMusic = variance < 5e5 && energy > 400 && energy < 6000;

  if (looksLikeHoldMusic) {
    session.consecutiveNonSpeech += 1;
  } else {
    session.consecutiveNonSpeech = 0;
    if (session.holdMode) {
      session.holdMode = false;
      console.log(`[hold] exit hold mode callSid=${session.callSid}`);
      raiseVad(session, false);
      noteHoldMusicStopped(session);
    }
  }

  // Agent-style calls need twice the sustained music, and only where hold is plausible (see noteHoldContextFromCallee).
  const framesNeeded = agentStyle ? HOLD_FRAMES * 2 : HOLD_FRAMES;
  if (agentStyle && !session.holdArmed) return;
  if (!session.holdMode && session.consecutiveNonSpeech >= framesNeeded) {
    session.holdMode = true;
    console.log(
      `[hold] enter hold mode callSid=${session.callSid} — raise VAD only (no Twilio clear)`
    );
    // Raise VAD so we don't babble over hold music, but do NOT clear/cancel
    // outbound audio (that caused the "cuts out after a few seconds" bug).
    raiseVad(session, true);
    startHoldEpisode(session);
  }
}

/** Music stopped: end the hold unless it comes back within HOLD_END_MS (announcements between tracks). */
function noteHoldMusicStopped(session) {
  if (!session.holdStartedAt) return;
  session.holdExitAt = Date.now();
  if (session.holdEndTimer) clearTimeout(session.holdEndTimer);
  session.holdEndTimer = setTimeout(() => {
    session.holdEndTimer = null;
    if (!session.holdMode) endHoldEpisode(session, 'music stopped');
  }, HOLD_END_MS);
  if (typeof session.holdEndTimer.unref === 'function') session.holdEndTimer.unref();
}

function noteGrokTrace(session, dir, type) {
  if (!session.grokTrace) session.grokTrace = [];
  session.grokTrace.push(`${Date.now() % 100000}:${dir}${type}`);
  if (session.grokTrace.length > 20) session.grokTrace.shift();
}

/**
 * Send one bridge-dialect client event to the call's speech provider. The provider adapter translates it
 * (identity for xAI; GA schema for OpenAI, where response.cancel also truncates the playing item).
 * Not connected: dropped, as before.
 */
function sendGrok(session, obj) {
  if (obj && obj.type && !/append/.test(obj.type)) noteGrokTrace(session, '>', obj.type);
  if (session.grokWs && session.grokWs.readyState === WebSocket.OPEN) {
    const msgs = providerFor(session).translateOutgoing(session, obj);
    for (const m of msgs) session.grokWs.send(JSON.stringify(m));
  }
}

function cancelGrokResponse(session, reason) {
  clearBargeInTimer(session);
  clearSoftContinue(session);
  // OpenAI: response.cancel also truncates the playing item at the last acknowledged playback mark.
  sendGrok(session, { type: 'response.cancel' });
  // Do not clear Twilio's buffer while in-band DTMF is being played out,
  // or the tones themselves would be cut.
  const dtmfPlaying = session.dtmfPlaybackUntil && Date.now() < session.dtmfPlaybackUntil;
  if (
    !dtmfPlaying &&
    session.twilioWs &&
    session.twilioWs.readyState === WebSocket.OPEN &&
    session.streamSid
  ) {
    session.twilioWs.send(
      JSON.stringify({ event: 'clear', streamSid: session.streamSid })
    );
    // Twilio's buffer is empty now: the next agent audio starts playing as soon as it arrives.
    session.playbackEndsAt = Date.now();
    resetPlaybackMarks(session);
  }
  session.agentSpeaking = false;
  session.agentSpeakStartedAt = 0;
  session.agentPartial = '';
  if (reason) {
    console.log(`[barge-in] ${reason} callSid=${session.callSid}`);
  }
}

/**
 * Track agent audio forwarded to Twilio, per provider item, so a barge-in can tell the provider how much
 * the caller actually heard (OpenAI conversation.item.truncate). Twilio plays μ-law 8 kHz in real time,
 * queued behind whatever it is still playing.
 */
function notePlaybackChunk(session, event, payloadB64, now) {
  const bytes = Buffer.byteLength(String(payloadB64 || ''), 'base64');
  const itemId = event.item_id || '';
  const queuedUntil = Math.max(now, session.playbackEndsAt || 0);
  if (!session.playback || session.playback.itemId !== itemId) {
    session.playback = { itemId, contentIndex: event.content_index || 0, startAt: queuedUntil, sentBytes: 0, ackedMs: null, markedMs: 0 };
  }
  session.playback.sentBytes += bytes;
  session.playbackEndsAt = queuedUntil + bytes / 8;
}

/**
 * Queue a Twilio `mark` behind the audio sent so far. Twilio echoes each mark once the audio before it has
 * played, or at once (in order) when the buffer is cleared. `final` marks a response end.
 */
function sendPlaybackMark(session, { final = false, name } = {}) {
  if (!session.twilioWs || session.twilioWs.readyState !== WebSocket.OPEN || !session.streamSid) return '';
  if (!Array.isArray(session.playbackMarks)) session.playbackMarks = [];
  session.playbackMarkSeq = (session.playbackMarkSeq || 0) + 1;
  const markName = name || `pb_${session.playbackMarkSeq}`;
  const p = session.playback;
  const audioMs = p ? Math.floor(p.sentBytes / 8) : 0;
  session.playbackMarks.push({ name: markName, itemId: p ? p.itemId : '', audioMs, final });
  if (p) p.markedMs = audioMs;
  session.twilioWs.send(JSON.stringify({ event: 'mark', streamSid: session.streamSid, mark: { name: markName } }));
  return markName;
}

/** After an audio chunk: mark roughly every PLAYBACK_MARK_EVERY_MS of audio so truncation is close to what was heard. */
function maybeSendPlaybackMark(session) {
  const p = session.playback;
  if (!p) return;
  if (Math.floor(p.sentBytes / 8) - (p.markedMs || 0) >= PLAYBACK_MARK_EVERY_MS) sendPlaybackMark(session);
}

/** Twilio cleared its buffer: every outstanding mark is void (Twilio still echoes them; they are ignored). */
function resetPlaybackMarks(session) {
  if (!(session.clearedMarkNames instanceof Set)) session.clearedMarkNames = new Set();
  for (const m of session.playbackMarks || []) session.clearedMarkNames.add(m.name);
  if (session.pendingPlaybackMark) session.clearedMarkNames.add(session.pendingPlaybackMark);
  // Bounded: old names only matter until Twilio has echoed them.
  if (session.clearedMarkNames.size > 500) session.clearedMarkNames = new Set([...session.clearedMarkNames].slice(-200));
  session.playbackMarks = [];
}

/**
 * A mark came back from Twilio: the audio before it has been heard. Marks echo in order, so everything up to
 * it is done. Returns { known, cleared } (cleared = the mark was voided by a `clear`, its audio was cut).
 */
function notePlaybackMarkEcho(session, markName) {
  const cleared = Boolean(session.clearedMarkNames && session.clearedMarkNames.has(markName));
  if (cleared) {
    session.clearedMarkNames.delete(markName);
    return { known: false, cleared: true };
  }
  const marks = session.playbackMarks || [];
  const idx = marks.findIndex((m) => m.name === markName);
  if (idx < 0) return { known: false, cleared: false };
  const m = marks[idx];
  session.playbackMarks = marks.slice(idx + 1);
  if (session.playback && m.itemId === session.playback.itemId) {
    session.playback.ackedMs = Math.max(session.playback.ackedMs || 0, m.audioMs);
  }
  return { known: true, cleared: false };
}

/** Twilio still has agent audio queued (a mark is outstanding), bounded by the estimated end plus a grace period. */
function playbackActive(session, now = Date.now()) {
  if (!session || !Array.isArray(session.playbackMarks) || !session.playbackMarks.length) return false;
  return now < (session.playbackEndsAt || 0) + PLAYBACK_MARK_GRACE_MS;
}

/** The caller can hear the agent: the provider is generating, or Twilio is still playing buffered audio. */
function agentAudible(session) {
  return Boolean(session && (session.agentSpeaking || playbackActive(session)));
}

function clearBargeInTimer(session) {
  if (session.bargeInTimer) {
    clearTimeout(session.bargeInTimer);
    session.bargeInTimer = null;
  }
}

function maybeBargeIn(session, reason) {
  if (session.holdMode) return;
  // Generation may have ended (response.done, or OpenAI's own interrupt_response cancel) while Twilio still
  // plays buffered audio: that is still interruptible.
  if (!agentAudible(session)) return;
  if (!session.userSpeaking) return;
  const now = Date.now();
  if (session.bargeInSuppressedUntil && now < session.bargeInSuppressedUntil) {
    console.log(`[barge-in] suppressed callSid=${session.callSid}`);
    return;
  }
  if (now - (session.lastBargeInAt || 0) < BARGE_IN_COOLDOWN_MS) return;
  if (
    session.agentSpeakStartedAt &&
    now - session.agentSpeakStartedAt < BARGE_IN_MIN_AGENT_MS
  ) {
    console.log(`[barge-in] skipped min-agent callSid=${session.callSid}`);
    return;
  }
  // Already waiting to confirm
  if (session.bargeInTimer) return;

  const started = now;
  session.bargeInTimer = setTimeout(() => {
    session.bargeInTimer = null;
    if (!session.userSpeaking || !agentAudible(session) || session.holdMode) {
      console.log(`[barge-in] aborted (echo/blip) callSid=${session.callSid}`);
      return;
    }
    if (Date.now() - (session.lastBargeInAt || 0) < BARGE_IN_COOLDOWN_MS) return;
    session.lastBargeInAt = Date.now();
    cancelGrokResponse(session, `${reason || 'speech_started'} confirmed ${Date.now() - started}ms`);
  }, BARGE_IN_CONFIRM_MS);
  console.log(`[barge-in] pending confirm ${BARGE_IN_CONFIRM_MS}ms callSid=${session.callSid}`);
}

function clearSoftContinue(session) {
  if (session.softContinueTimer) {
    clearTimeout(session.softContinueTimer);
    session.softContinueTimer = null;
  }
}

function scheduleSoftContinue(session, reason) {
  if (!session.softContinue) return;
  if (session.hangupRequested || session.hangupApproved) return;
  if (session.holdMode || session.userSpeaking) return;
  if ((session.softContinueCount || 0) >= SOFT_CONTINUE_MAX) return;
  clearSoftContinue(session);
  const why = reason || 'timer';
  session.softContinueTimer = setTimeout(() => {
    session.softContinueTimer = null;
    if (!session.softContinue) return;
    if (session.hangupRequested || session.hangupApproved) return;
    if (session.holdMode || session.userSpeaking || session.agentSpeaking) {
      console.log(
        `[soft-continue] skipped busy callSid=${session.callSid} user=${session.userSpeaking} agent=${session.agentSpeaking}`
      );
      return;
    }
    if (!session.grokWs || session.grokWs.readyState !== WebSocket.OPEN) return;
    session.softContinueCount = (session.softContinueCount || 0) + 1;
    // Suppress echo barge-in briefly while the continue utterance starts
    session.bargeInSuppressedUntil = Date.now() + 900;
    console.log(
      `[soft-continue] nudge #${session.softContinueCount} (${why}) callSid=${session.callSid}`
    );
    sendGrok(session, {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text:
              '[bridge-continue] The other party is still on the line and quiet. Speak now: next 1–2 new sentences (or finish). Do not wait. Do not repeat yourself. If the call is done, say goodbye and include [[HANGUP_REQUESTED]].',
          },
        ],
      },
    });
    sendGrok(session, { type: 'response.create' });
  }, SOFT_CONTINUE_MS);
}

function raiseVad(session, hold) {
  const baseThresh = session.vadThreshold ?? VAD_THRESHOLD;
  const baseSilence = session.vadSilenceMs ?? VAD_SILENCE_MS;
  const threshold = hold ? Math.min(0.95, baseThresh + 0.15) : baseThresh;
  const silence = hold ? Math.max(baseSilence, 1200) : baseSilence;
  sendGrok(session, {
    type: 'session.update',
    session: {
      turn_detection: {
        type: 'server_vad',
        threshold,
        silence_duration_ms: silence,
        prefix_padding_ms: VAD_PREFIX_MS,
        // OpenAI-compatible hint; ignored if unsupported
        interrupt_response: true,
      },
    },
  });
}

/** Tools offered on this call. Defined once; the provider adapter translates them. */
function toolsForSession(session) {
  const tools = [PRESS_DIGITS_TOOL, ASK_ASSISTANT_TOOL, REPORT_OUTCOME_TOOL];
  // OpenAI can't change voice once audio has played, so it gets no set_voice tool.
  if (providerFor(session).capabilities.midCallVoiceSwitch) tools.push(SET_VOICE_TOOL);
  if (handoffAllowed(session)) tools.push(TRANSFER_TOOL);
  return tools;
}

function buildSessionUpdate(session) {
  return {
    type: 'session.update',
    session: {
      voice: session.voice,
      instructions: session.grokReconnects
        ? session.instructions +
          '\n\n## Conversation so far (the connection was resumed; you have already given your opener)\n' +
          (session.transcript || [])
            .slice(-30)
            .map((l) => `${l.role === 'agent' ? 'You' : 'Them'}: ${l.text}`)
            .join('\n')
        : session.instructions,
      tools: toolsForSession(session),
      turn_detection: {
        type: 'server_vad',
        threshold: session.vadThreshold ?? VAD_THRESHOLD,
        silence_duration_ms: session.vadSilenceMs ?? VAD_SILENCE_MS,
        prefix_padding_ms: VAD_PREFIX_MS,
        interrupt_response: true,
      },
      audio: {
        input: {
          format: { type: 'audio/pcmu' },
          // Enable input transcription when supported
          transcription: {},
        },
        output: {
          format: { type: 'audio/pcmu' },
        },
      },
    },
  };
}

function connectOpenerEnabled(session) {
  if (session && session.openerOnConnect === false) return false;
  if (session && session.openerOnConnect === true) return true;
  if (session && session.style === 'agent') return true;
  // Council / custom follow-up calls must stay silent until a menu or person is heard.
  if (session && session.style === 'custom') return false;
  // Same exactly-'1' rule as the other flags. Unset greets. Only 1 disables.
  return process.env.DISABLE_OPENER_ON_CONNECT !== '1';
}

function outputFormatIsPcmu(event) {
  const format = event && event.session && event.session.audio && event.session.audio.output && event.session.audio.output.format;
  return Boolean(format && format.type === 'audio/pcmu');
}

function calleeAlreadySpoke(session) {
  return Array.isArray(session.transcript) && session.transcript.some((line) => line && line.role === 'them');
}

function markInitialAudioConfigSent(session) {
  if (!session.openerSent) session.awaitingAudioConfigAck = true;
}

/**
 * The first session.updated clears the greeting arm whether or not it confirms pcmu.
 * Greet only when that same ack reports audio/pcmu output. Later updates do not greet.
 * @param {CallSession} session
 * @param {(session: CallSession, obj: object) => void} [send]
 * @returns {boolean}
 */
function maybeSendConnectOpener(session, send, event) {
  if (!session.awaitingAudioConfigAck || session.openerSent) return false;
  session.awaitingAudioConfigAck = false;
  session.openerSent = true;
  if (!outputFormatIsPcmu(event)) return false;
  if (!connectOpenerEnabled(session)) return false;
  if (session.userSpeaking || calleeAlreadySpoke(session)) return false;
  const emit = send || sendGrok;
  if (session.opener) {
    emit(session, {
      type: 'response.create',
      response: { instructions: `Say exactly this, then stop and listen: "${session.opener}"` },
    });
  } else {
    emit(session, { type: 'response.create' });
  }
  return true;
}

function onGrokSocketOpen(session, send) {
  const emit = send || sendGrok;
  markInitialAudioConfigSent(session);
  try {
    emit(session, buildSessionUpdate(session));
  } catch (err) {
    session.awaitingAudioConfigAck = false;
    throw err;
  }
}

/**
 * Open (or reopen) the call's speech-provider socket. Name kept from the xAI-only days; it serves every
 * provider. A reopen after a drop or a handoff rejoin sends the transcript so far (buildSessionUpdate).
 */
function openGrokSession(session) {
  session.everConnected = true;
  const provider = providerFor(session);
  const tag = provider.tag;
  if (!provider.apiKey) {
    console.error(`[${tag}] ${provider.id === 'openai' ? 'OPENAI_API_KEY' : 'XAI_API_KEY'} not set`);
    return;
  }
  if (session.grokWs) {
    try {
      session.grokWs.close();
    } catch {
      /* ignore */
    }
  }

  if (session.providerFailed) return;

  session.grokGen = (session.grokGen || 0) + 1;
  // A fresh provider session has produced no audio yet (OpenAI accepts the voice again).
  session.providerAudioProduced = false;
  session.playback = null;
  session.providerSessionAcked = false;
  const model = session.model || provider.model;
  console.log(`[${tag}] connecting provider=${provider.id} model=${model} voice=${session.voice}`);
  const grokWs = new WebSocket(grokRealtimeUrlOverride || provider.realtimeUrl(model), {
    headers: provider.headers(provider.apiKey),
  });
  session.grokWs = grokWs;
  // Covers a connect that hangs as well as a session.update that is never acknowledged.
  armProviderAckTimer(session, grokWs);

  grokWs.on('open', () => {
    console.log(`[${tag}] open callSid=${session.callSid}`);
    if (!session.providerLiveSockets) session.providerLiveSockets = new Map();
    session.providerLiveSockets.set(grokWs, Date.now());
    onGrokSocketOpen(session);
  });

  grokWs.on('message', (data, isBinary) => {
    if (isBinary) {
      // Binary output transport not used; ignore
      return;
    }
    if (!data || (typeof data !== 'string' && !Buffer.isBuffer(data))) {
      console.warn(`[grok] invalid data type callSid=${session.callSid}`);
      return;
    }
    let event;
    try {
      const text = data.toString();
      if (!text || text.trim() === '') {
        console.warn(`[grok] empty message callSid=${session.callSid}`);
        return;
      }
      event = JSON.parse(text);
    } catch (err) {
      logGrokJsonParseError(session, err);
      return;
    }
    if (!event || typeof event !== 'object') {
      console.warn(`[grok] non-object event callSid=${session.callSid}`);
      return;
    }
    handleProviderMessage(session, event);
  });

  grokWs.on('error', (err) => {
    logGrokSocketError(session, err);
    // The upgrade was refused with an HTTP status: 400/401/403/404 = bad key, model or request (permanent).
    const m = /Unexpected server response: (\d{3})/.exec(String((err && err.message) || ''));
    if (m && session.grokWs === grokWs && PERMANENT_HTTP_STATUSES.has(Number(m[1]))) {
      session.providerPermanentError = `connect refused (HTTP ${m[1]})`;
    }
  });

  grokWs.on('close', (code, reason) => {
    console.log(`[${tag}] close callSid=${session.callSid} code=${code} reason=${reason}`);
    noteProviderSocketClosed(session, grokWs);
    const unexpected = session.grokWs === grokWs;
    if (unexpected) {
      session.grokWs = null;
      clearProviderAckTimer(session);
    }
    const twilioOpen = session.twilioWs && session.twilioWs.readyState === WebSocket.OPEN;
    if (unexpected && twilioOpen && !session.hangupApproved && !session.autoHungUp && !session.providerFailed) {
      // Auth / model / policy closes are permanent: no retries, end the call now.
      const permanent = session.providerPermanentError || classifyProviderClose(code, reason);
      if (permanent) {
        failProvider(session, permanent);
        return;
      }
      // Also covers OpenAI's 60-minute session cap: the call continues on a new session with the transcript.
      console.warn(`[${tag}] unexpected close; last events: ${(session.grokTrace || []).join(' ')}`);
      session.grokReconnects = (session.grokReconnects || 0) + 1;
      if (session.grokReconnects > PROVIDER_MAX_RECONNECTS) {
        failProvider(session, `provider disconnected; ${PROVIDER_MAX_RECONNECTS} reconnects failed`);
        return;
      }
      session.resumePending = true;
      session.responseActive = false;
      session.agentSpeaking = false;
      session.agentPartial = '';
      setTimeout(() => {
        if (session.twilioWs && session.twilioWs.readyState === WebSocket.OPEN && !session.grokWs) {
          console.log(`[${tag}] reconnecting (${session.grokReconnects}) callSid=${session.callSid}`);
          openGrokSession(session);
        }
      }, 250);
    }
  });
}

// ─── Provider failure: a paid call must never sit silent on a dead provider ───
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404]);
const PERMANENT_PROVIDER_CODE_RE =
  /^(?:invalid_api_key|incorrect_api_key|invalid_model|model_not_found|unknown_model|unsupported_model|insufficient_quota|account_deactivated|unauthorized|forbidden|authentication_error|permission_denied|billing_hard_limit_reached)$/i;

function providerErrorCode(err) {
  const code = err && (err.code || err.type);
  return /^[A-Za-z0-9_.-]{1,64}$/.test(String(code || '')) ? String(code) : '';
}

/**
 * Permanent provider error (retrying cannot help) -> short non-secret reason; otherwise ''.
 * Permanent: bad/missing key, unknown model, no quota, or an invalid_request_error about the session config
 * (or any invalid_request_error before the session was acknowledged).
 */
function classifyProviderError(session, err) {
  if (!err || typeof err !== 'object') return '';
  const code = String(err.code || '');
  const type = String(err.type || '');
  if (PERMANENT_PROVIDER_CODE_RE.test(code)) return `provider error ${code}`;
  if (PERMANENT_PROVIDER_CODE_RE.test(type)) return `provider error ${type}`;
  if (type === 'invalid_request_error') {
    const param = String(err.param || '');
    const message = String(err.message || '');
    if (/^session(?:\.|$)/.test(param) || (!session.providerSessionAcked && /session|model/i.test(message))) {
      return `session config rejected${code ? ` (${providerErrorCode(err)})` : ''}`;
    }
  }
  return '';
}

/** WebSocket close that means "do not reconnect": policy violation, or an auth/model reason. */
function classifyProviderClose(code, reason) {
  const r = String(reason || '');
  if (code === 1008) return 'provider closed the session (policy)';
  if (/invalid.?api.?key|unauthori[sz]ed|forbidden|authentication|model.{0,20}(?:not found|invalid|does not exist)/i.test(r)) {
    return `provider closed the session (code ${Number(code) || 0})`;
  }
  return '';
}

function clearProviderAckTimer(session) {
  if (session && session.providerAckTimer) {
    clearTimeout(session.providerAckTimer);
    session.providerAckTimer = null;
  }
}

function armProviderAckTimer(session, ws) {
  clearProviderAckTimer(session);
  session.providerAckTimer = setTimeout(() => {
    session.providerAckTimer = null;
    if (session.grokWs !== ws || session.providerSessionAcked || session.providerFailed) return;
    failProvider(session, `no session acknowledgement within ${PROVIDER_SESSION_ACK_MS} ms`);
  }, PROVIDER_SESSION_ACK_MS);
  if (typeof session.providerAckTimer.unref === 'function') session.providerAckTimer.unref();
}

function noteProviderSessionAck(session) {
  session.providerSessionAcked = true;
  clearProviderAckTimer(session);
}

/**
 * The speech provider cannot serve this call (permanent error, no session ack, or reconnects exhausted).
 * Once per call: record outcome `failed` with source `provider_failed` and a short reason, emit a
 * `provider_failed` event, close the provider socket, then replace the live call's TwiML with a short spoken
 * apology and <Hangup/> (REST hangup if that update fails). Returns a promise for the Twilio side.
 */
function failProvider(session, reason) {
  if (!session || session.providerFailed) return Promise.resolve(false);
  if (session.hangupApproved || session.autoHungUp) return Promise.resolve(false);
  session.providerFailed = true;
  const why = String(reason || 'provider failure').slice(0, 160);
  const callSid = session.callSid;
  const tag = providerFor(session).tag;
  console.error(`[${tag}] provider failed callSid=${callSid} reason=${why}; ending the call`);
  clearProviderAckTimer(session);
  clearBargeInTimer(session);
  clearSoftContinue(session);
  clearFastAnswer(session);
  clearTimeout(session.voicemailHangupTimer);
  clearTimeout(session.autoHangupTimer);
  session.resumePending = false;
  session.responseActive = false;
  session.agentSpeaking = false;
  session.hangupApproved = true;
  const g = session.grokWs;
  session.grokWs = null;
  try {
    if (g) g.close();
  } catch {
    /* ignore */
  }
  const at = new Date().toISOString();
  const rec = upsertRecord(callSid, { provider_failure: { reason: why, at } });
  emitEvent(callSid, { type: 'provider_failed', reason: why, ts: at });
  setOutcome(
    callSid,
    outcomeLib.blankOutcome('failed', {
      source: 'provider_failed',
      error: why,
      summary: 'The voice provider failed, so the call was ended with a short apology.',
    })
  );
  if (rec) writeRecord(rec);
  const twiml = `<Response>${sayTwiml(PROVIDER_FAILURE_LINE)}<Hangup/></Response>`;
  if (!twilioClient || !callSid || !CALL_SID_RE.test(callSid)) {
    cleanupSession(session, { hangupTwilio: false });
    return Promise.resolve(false);
  }
  session.providerFailurePromise = twilioClient
    .calls(callSid)
    .update({ twiml })
    .then(() => {
      console.log(`[${tag}] fallback message + hangup sent callSid=${callSid}`);
      return true;
    })
    .catch((err) => {
      console.error(`[${tag}] fallback TwiML update failed callSid=${callSid}: ${maskPhoneNumbersInText(String((err && err.message) || err)).slice(0, 200)}; hanging up`);
      return hangupTwilioCall(callSid).then(() => true);
    });
  return session.providerFailurePromise;
}

/**
 * One parsed server event from the provider socket: normalise it to the bridge dialect, then run the
 * shared call flow. `deps.sendGrok` lets tests capture what would be sent back.
 */
function handleProviderMessage(session, rawEvent, deps) {
  const send = (deps && deps.sendGrok) || sendGrok;
  const events = providerFor(session).normalizeIncoming(session, rawEvent);
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (event.type && !/delta/.test(event.type)) noteGrokTrace(session, '<', event.type);
    if (event.type === 'session.updated') noteProviderSessionAck(session);
    if (event.type === 'session.updated' && session.resumePending) {
      session.resumePending = false;
      const resumeText = session.resumeText;
      session.resumeText = '';
      send(session, {
        type: 'response.create',
        response: {
          instructions:
            resumeText ||
            'The phone line cut out for a moment. Do not repeat your opener. Briefly say something like "Sorry, you cut out for a second" and continue the conversation from where it left off.',
        },
      });
    }
    handleGrokEvent(session, event, deps);
  }
}

function handleGrokEvent(session, event, deps) {
  const type = event.type || '';
  const send = (deps && deps.sendGrok) || sendGrok;

  switch (type) {
    case 'session.created':
      console.log(`[${providerFor(session).tag}] ${type}`);
      break;

    case 'session.updated':
      console.log(`[${providerFor(session).tag}] ${type} voice=${(event.session && event.session.voice) || '?'}`);
      noteGrokVoiceEcho(session, event);
      maybeSendConnectOpener(session, send, event);
      break;

    case 'response.output_audio.delta':
    case 'response.audio.delta': {
      const delta = event.delta || event.audio;
      if (delta) session.audioProduced = true;
      if (delta && session.twilioWs && session.streamSid) {
        const now = Date.now();
        // Keypad tones are playing on this stream: drop agent audio so it never queues behind or over them.
        if (session.dtmfPlaybackUntil && now < session.dtmfPlaybackUntil) break;
        // Agent-style call on hold music: never speak into it. Drop the audio and cancel the reply once.
        if (session.holdMode && session.style === 'agent') {
          if (!session.holdResponseCancelled) {
            session.holdResponseCancelled = true;
            cancelGrokResponse(session, 'on hold');
          }
          break;
        }
        if (!session.agentSpeaking) session.agentSpeakStartedAt = now;
        session.agentSpeaking = true;
        session.lastAgentAudioAt = now;
        clearFastAnswer(session);
        notePlaybackChunk(session, event, delta, now);
        session.twilioWs.send(
          JSON.stringify({
            event: 'media',
            streamSid: session.streamSid,
            media: { payload: delta },
          })
        );
        maybeSendPlaybackMark(session);
      }
      break;
    }

    case 'input_audio_buffer.speech_started': {
      session.userSpeaking = true;
      clearSoftContinue(session);
      // Confirm after BARGE_IN_CONFIRM_MS so brief echo doesn't chop agent audio
      maybeBargeIn(session, 'speech_started');
      break;
    }

    case 'input_audio_buffer.speech_stopped': {
      session.userSpeaking = false;
      clearBargeInTimer(session);
      break;
    }

    case 'response.output_audio_transcript.delta':
    case 'response.audio_transcript.delta': {
      const d = event.delta || '';
      session.agentPartial = (session.agentPartial || '') + d;
      if (detectHangupSignal(session.agentPartial)) {
        session.hangupRequested = true;
        console.log(`[hangup] model requested hangup callSid=${session.callSid} (awaiting /hangup)`);
      }
      if (shouldSuppressAgentUtterance(session.agentPartial, session, { partial: true })) {
        suppressStageDirection(session, session.agentPartial, { partial: true });
      }
      break;
    }

    case 'response.output_audio_transcript.done':
    case 'response.audio_transcript.done': {
      let text = stripHangupToken(event.transcript || session.agentPartial || '');
      const stripped = stripDeliveryTags(text);
      if (stripped.count > 0) {
        console.log(`[transcript] stripped ${stripped.count} delivery tag(s) callSid=${session.callSid}`);
      }
      text = stripped.text;
      const labels = stripInternalLabels(text);
      if (labels.count > 0) {
        console.log(`[transcript] stripped ${labels.count} internal label(s) callSid=${session.callSid}`);
      }
      text = labels.text;
      const embeddedAudio = stripEmbeddedStageDirections(text);
      if (embeddedAudio.count > 0) {
        console.log(`[transcript] stripped ${embeddedAudio.count} embedded stage direction(s) callSid=${session.callSid}`);
        text = embeddedAudio.text;
      }
      if (detectHangupSignal(event.transcript || session.agentPartial || '')) {
        session.hangupRequested = true;
      }
      if (suppressStageDirection(session, text)) {
        session.agentPartial = '';
        break;
      }
      if (text) {
        appendTranscript(session, 'agent', text);
        emitUtterance(session, 'agent', text);
      }
      maybeAutoHangup(session, text);
      session.agentPartial = '';
      break;
    }

    case 'response.output_text.delta':
    case 'response.text.delta': {
      const d = event.delta || '';
      session.agentPartial = (session.agentPartial || '') + d;
      if (detectHangupSignal(session.agentPartial)) {
        session.hangupRequested = true;
      }
      if (shouldSuppressAgentUtterance(session.agentPartial, session, { partial: true })) {
        suppressStageDirection(session, session.agentPartial, { partial: true });
      }
      break;
    }

    case 'response.output_text.done':
    case 'response.text.done': {
      let text = stripHangupToken(event.text || session.agentPartial || '');
      const stripped = stripDeliveryTags(text);
      if (stripped.count > 0) {
        console.log(`[transcript] stripped ${stripped.count} delivery tag(s) callSid=${session.callSid}`);
      }
      text = stripped.text;
      const labels = stripInternalLabels(text);
      if (labels.count > 0) {
        console.log(`[transcript] stripped ${labels.count} internal label(s) callSid=${session.callSid}`);
      }
      text = labels.text;
      const embeddedText = stripEmbeddedStageDirections(text);
      if (embeddedText.count > 0) {
        console.log(`[transcript] stripped ${embeddedText.count} embedded stage direction(s) callSid=${session.callSid}`);
        text = embeddedText.text;
      }
      if (detectHangupSignal(event.text || session.agentPartial || '')) {
        session.hangupRequested = true;
      }
      if (suppressStageDirection(session, text)) {
        session.agentPartial = '';
        break;
      }
      if (text) appendTranscript(session, 'agent', text);
      maybeAutoHangup(session, text);
      session.agentPartial = '';
      break;
    }

    case 'conversation.item.input_audio_transcription.completed':
    case 'conversation.item.input_audio_transcription.updated': {
      const text = event.transcript || event.text || '';
      if (text) {
        appendTranscript(session, 'them', text);
        if (type.endsWith('.completed')) queueCalleeUtterance(session, text, event.item_id);
        // Callee-requested voice swaps only where the provider can change voice mid-call.
        const want = providerFor(session).capabilities.midCallVoiceSwitch ? detectVoiceSwitchRequest(text) : null;
        if (want) {
          const result = switchSessionVoice(session, want, {
            announce: true,
            reason: 'callee-request',
          });
          if (result.ok && !result.unchanged) {
            appendTranscript(session, 'agent', `[voice -> ${result.label}]`);
          }
        }
      }
      break;
    }

    case 'response.created':
      flushCalleeUtterance(session);
      session.responseActive = true;
      session.holdResponseCancelled = false;
      break;

    case 'response.done': {
      session.responseActive = false;
      const resp = event.response || {};
      if (resp.usage && typeof resp.usage === 'object') {
        session.usage = costLib.addOpenAIUsage(session.usage || costLib.emptyUsage(), resp.usage);
      }
      if (resp.status === 'failed') {
        const why = classifyProviderError(session, (resp.status_details && resp.status_details.error) || {});
        console.warn(
          `[${providerFor(session).tag}] response failed callSid=${session.callSid} code=${providerErrorCode((resp.status_details && resp.status_details.error) || {}) || '?'}`
        );
        if (why) {
          failProvider(session, why);
          break;
        }
      }
      // Voicemail message spoken after the AMD beep: hang up once it has played out.
      let voicemailMessageDone = false;
      if (session.voicemailLeaving && session.lastAgentAudioAt > session.voicemailNoteAt && !session.autoHangupPending) {
        session.autoHangupPending = true;
        session.autoHangupReason = 'voicemail left';
        voicemailMessageDone = true;
      }
      if (session.pendingResponseCreate) {
        session.pendingResponseCreate = false;
        setTimeout(() => sendGrok(session, { type: 'response.create' }), 50);
      }
      session.agentSpeaking = false;
      session.agentSpeakStartedAt = 0;
      session.stageDirectionSuppressed = false;
      // Mark when Twilio finishes playing THIS response — soft-continue waits for that
      // (scheduling on response.done was too early: generation ends before playback).
      // Playback stays "audible" (barge-in still armed) until this final mark echoes or Twilio is cleared.
      if (session.twilioWs && session.streamSid) {
        session.playbackMarkSeq = (session.playbackMarkSeq || 0) + 1;
        const markName = sendPlaybackMark(session, { final: true, name: `resp_${Date.now()}_${session.playbackMarkSeq}` });
        session.pendingPlaybackMark = markName || null;
        // The voicemail counts as left only once Twilio has played it (mark echoed, not cleared).
        if (voicemailMessageDone && markName) session.voicemailMark = markName;
      } else if (session.softContinue) {
        scheduleSoftContinue(session, 'no-twilio-mark');
      }
      break;
    }

    case 'response.function_call_arguments.done': {
      const name = event.name || (event.function_call && event.function_call.name);
      const argsRaw = event.arguments != null ? event.arguments : (event.function_call && event.function_call.arguments) || '{}';
      const callId = event.call_id || event.callId;
      handleModelToolCall(session, name, argsRaw, callId);
      break;
    }

    case 'response.output_item.done': {
      const item = event.item || {};
      if (item.type === 'function_call') {
        handleModelToolCall(session, item.name, item.arguments, item.call_id);
      }
      break;
    }

    case 'error': {
      console.error(`[${providerFor(session).tag}] server error:`, maskPhoneNumbersInText(JSON.stringify(event.error || event)));
      session.awaitingAudioConfigAck = false;
      // Auth / model / rejected session config: retrying cannot help, end the call with a fallback line.
      const why = classifyProviderError(session, event.error || {});
      if (why) failProvider(session, why);
      break;
    }

    default:
      // Keep noise low; uncomment for deep debug:
      // if (!type.includes('delta')) console.log('[grok] event', type);
      break;
  }
}

function handleTwilioMessage(session, raw) {
  if (!raw || (typeof raw !== 'string' && !Buffer.isBuffer(raw))) {
    console.warn(`[twilio] invalid data type callSid=${session.callSid}`);
    return;
  }
  let msg;
  try {
    const text = raw.toString();
    if (!text || text.trim() === '') {
      console.warn(`[twilio] empty message callSid=${session.callSid}`);
      return;
    }
    msg = JSON.parse(text);
  } catch (err) {
    logTwilioJsonParseError(session, err);
    return;
  }
  if (!msg || typeof msg !== 'object') {
    console.warn(`[twilio] non-object message callSid=${session.callSid}`);
    return;
  }
  const event = msg.event;

  switch (event) {
    case 'connected':
      console.log(`[twilio] connected callSid=${session.callSid}`);
      break;

    case 'start': {
      session.streamSid = msg.start?.streamSid || msg.streamSid;
      // Defense in depth: do NOT allow custom parameters to mutate session properties.
      // Session goal/context/voice/style are frozen at creation time (operator-controlled).
      // Custom parameters are only logged for debugging.
      const custom = msg.start?.customParameters || {};
      if (custom.goal || custom.context || custom.voice || custom.style || custom.softContinue) {
        console.log(
          `[twilio] start custom params present but ignored (session frozen): goal=${!!custom.goal} context=${!!custom.context} voice=${!!custom.voice} style=${!!custom.style} softContinue=${!!custom.softContinue}`
        );
      }
      console.log(
        `[twilio] start streamSid=${session.streamSid} callSid=${session.callSid} style=${session.style || 'support'} goal_chars=${String(session.goal || '').length}`
      );
      break;
    }

    case 'media': {
      const payload = msg.media?.payload;
      if (!payload) break;
      maybeEnterHoldMode(session, payload);
      // Forward μ-law base64 unchanged to Grok
      sendGrok(session, { type: 'input_audio_buffer.append', audio: payload });
      break;
    }

    case 'dtmf': {
      const digit = msg.dtmf?.digit;
      // Keypad entries can be PINs or account numbers: never log or store the digit itself.
      console.log(`[twilio] dtmf received ${dtmfCountLabel(digit)} callSid=${session.callSid}`);
      appendTranscript(session, 'them', dtmfTranscriptLabel(digit, 'received'));
      emitEvent(session.callSid, { type: 'dtmf', direction: 'received', count: dtmfKeyCount(digit), ts: new Date().toISOString() });
      // Inject as text cue so the model knows a key was pressed on the far end
      sendGrok(session, {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: `IVR/DTMF digit received: ${digit}` }],
        },
      });
      break;
    }

    case 'mark': {
      const markName = msg.mark?.name || '';
      const echo = notePlaybackMarkEcho(session, markName);
      if (markName && session.voicemailMark && markName === session.voicemailMark) {
        session.voicemailMark = '';
        if (!echo.cleared) noteVoicemailLeft(session);
      }
      // Playback reached our end-of-response mark → now the user hears silence
      if (
        markName &&
        session.pendingPlaybackMark &&
        markName === session.pendingPlaybackMark
      ) {
        session.pendingPlaybackMark = null;
        console.log(`[playback] drained callSid=${session.callSid} mark=${markName}`);
        if (session.autoHangupPending) {
          const why = session.autoHangupReason || 'after goodbye';
          setTimeout(() => autoHangupNow(session, why), 1200);
        }
        scheduleSoftContinue(session, 'after-playback');
      }
      break;
    }

    case 'stop':
      console.log(`[twilio] stop callSid=${session.callSid}`);
      if (session.handoffInProgress) {
        // The call was redirected to <Dial> the owner. Keep the session (and its record) so the AI can
        // come back if the owner doesn't answer; drop the model socket so it isn't billed meanwhile.
        session.twilioWs = null;
        session.streamSid = '';
        const g = session.grokWs;
        session.grokWs = null;
        session.responseActive = false;
        session.agentSpeaking = false;
        session.pendingPlaybackMark = null;
        session.playbackMarks = [];
        clearProviderAckTimer(session);
        try {
          if (g) g.close();
        } catch {
          /* ignore */
        }
        console.log(`[handoff] media detached, waiting for dial result callSid=${session.callSid}`);
        break;
      }
      if (session.awaitingMediaRebind) {
        if (session.twilioWs) session.twilioWs = null;
        session.streamSid = '';
        console.log(`[dtmf] stream stopped, holding grok session callSid=${session.callSid}`);
        break;
      }
      cleanupSession(session, { hangupTwilio: false });
      break;

    default:
      break;
  }
}


// Optional auto hangup. Default off: the operator must POST /hangup after
// hangupRequested. Set AUTO_HANGUP=1 to hang up after a goodbye or hangup token.
const AUTO_HANGUP = process.env.AUTO_HANGUP === '1';
const GOODBYE_RE = /\b(good ?bye|bye( now)?|talk (to you )?soon|take care|have a (good|great|nice|lovely) (one|day|evening|night|weekend))\b/i;
function autoHangupNow(session, why) {
  if (!session || session.autoHungUp || session.handoffInProgress) return;
  session.autoHungUp = true;
  clearTimeout(session.autoHangupTimer);
  console.log(`[hangup] auto hangup (${why}) callSid=${session.callSid}`);
  cleanupSession(session, { hangupTwilio: true });
  sessionsByCallSid.delete(session.callSid);
  pendingByCallSid.delete(session.callSid);
}

function maybeAutoHangup(session, agentText) {
  if (!AUTO_HANGUP || !session || session.autoHangupPending || session.handoffInProgress) return;
  const goodbye = session.hangupRequested || GOODBYE_RE.test(agentText || '');
  if (!goodbye) return;
  session.autoHangupPending = true;
  session.autoHangupReason = 'after goodbye';
  const fallbackMs = 9000;
  console.log(
    `[hangup] ${session.autoHangupReason} queued callSid=${session.callSid} fallbackMs=${fallbackMs}`
  );
  session.autoHangupTimer = setTimeout(
    () => autoHangupNow(session, `${session.autoHangupReason} timer`),
    fallbackMs
  );
}

async function hangupTwilioCall(callSid) {
  if (!twilioClient || !callSid) return;
  try {
    await twilioClient.calls(callSid).update({ status: 'completed' });
    console.log(`[hangup] Twilio call completed callSid=${callSid}`);
  } catch (err) {
    logHangupError(err);
  }
}

function cleanupSession(session, { hangupTwilio } = { hangupTwilio: false }) {
  if (session.holdStartedAt) endHoldEpisode(session, 'call ended');
  clearTimeout(session.holdEndTimer);
  clearTimeout(session.holdCapTimer);
  clearTimeout(session.voicemailHangupTimer);
  clearProviderAckTimer(session);
  persistCall(session);
  clearBargeInTimer(session);
  clearSoftContinue(session);
  clearFastAnswer(session);
  if (session.dtmfRebindTimer) {
    clearTimeout(session.dtmfRebindTimer);
    session.dtmfRebindTimer = null;
  }
  session.awaitingMediaRebind = false;
  session.pendingDtmfToolCallId = null;
  session.pendingDtmfDigits = '';
  try {
    if (session.grokWs) {
      session.grokWs.close();
      session.grokWs = null;
    }
  } catch {
    /* ignore */
  }
  try {
    if (session.twilioWs && session.twilioWs.readyState === WebSocket.OPEN) {
      session.twilioWs.close();
    }
  } catch {
    /* ignore */
  }
  session.twilioWs = null;
  if (hangupTwilio) {
    hangupTwilioCall(session.callSid).catch(() => {});
  }
}

/**
 * DTMF redaction. Keypresses can be PINs, account or card numbers, so the digits themselves never go to logs,
 * transcripts, events, the call record or outcome extraction. Only the key count is kept:
 *   transcript: "[DTMF: 5 digits, sent]", "[DTMF: 5 digits, sent by operator]", "[DTMF: 1 digit, received]"
 * Pauses (w/W) are not counted.
 */
function dtmfKeyCount(digits) {
  return String(digits || '').replace(/[^0-9A-Da-d*#]/g, '').length;
}

function dtmfCountLabel(digits) {
  const n = dtmfKeyCount(digits);
  return `${n} digit${n === 1 ? '' : 's'}`;
}

function dtmfTranscriptLabel(digits, status) {
  return `[DTMF: ${dtmfCountLabel(digits)}, ${status}]`;
}

function sanitizeDtmfDigits(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 32) return null;
  if (!/^[0-9A-Da-d*#wW]+$/.test(s)) return null;
  return s.replace(/a/g, 'A').replace(/b/g, 'B').replace(/c/g, 'C').replace(/d/g, 'D');
}

const SILENT_TOOL_TAIL =
  ' Stay completely silent. Do not speak this message or any paraphrase of it. If you are on a menu or on hold, continue holding. If a person is speaking to you, use the reception script and do not mention the tool.';

function silentToolError(detail) {
  return String(detail || 'The keypress was not sent.') + SILENT_TOOL_TAIL;
}

function completePressDigitsTool(session, toolCallId, payload) {
  if (!session || !toolCallId) return;
  sendGrok(session, {
    type: 'conversation.item.create',
    item: {
      type: 'function_call_output',
      call_id: toolCallId,
      output: JSON.stringify(payload),
    },
  });
}

function onDtmfMediaRebound(session) {
  if (!session) return;
  if (session.dtmfRebindTimer) {
    clearTimeout(session.dtmfRebindTimer);
    session.dtmfRebindTimer = null;
  }
  if (!session.awaitingMediaRebind && !session.pendingDtmfToolCallId) return;
  const digits = session.pendingDtmfDigits || '';
  const toolCallId = session.pendingDtmfToolCallId;
  session.awaitingMediaRebind = false;
  session.pendingDtmfToolCallId = null;
  session.pendingDtmfDigits = '';
  if (toolCallId) {
    completePressDigitsTool(session, toolCallId, { ok: true, result: `sent ${dtmfCountLabel(digits)}` });
  }
  console.log(`[dtmf] media rebound, grok session kept callSid=${session.callSid} ${dtmfCountLabel(digits)}`);
}

function buildPlayDigitsThenConnectTwiml({
  digits,
  goal,
  context,
  voice,
  style,
  softContinue,
  callSid,
  timestamp,
  signature,
}) {
  if (!PUBLIC_HOST) {
    throw new Error('PUBLIC_HOST is not set (hostname only, no scheme)');
  }
  if (!callSid || !timestamp || !signature) {
    throw new Error('callSid, timestamp, and signature are required for HMAC auth');
  }
  const playDigits = /^[wW]/.test(digits) ? digits : `w${digits}`;
  const vr = new twilio.twiml.VoiceResponse();
  vr.play({ digits: playDigits });
  const connect = vr.connect();
  const stream = connect.stream({ url: `wss://${PUBLIC_HOST}/media-stream` });
  stream.parameter({ name: 'goal', value: String(goal || '').slice(0, 500) });
  if (context) stream.parameter({ name: 'context', value: String(context).slice(0, 500) });
  if (voice) stream.parameter({ name: 'voice', value: String(voice).slice(0, 100) });
  if (style) stream.parameter({ name: 'style', value: String(style).slice(0, 40) });
  if (softContinue) stream.parameter({ name: 'softContinue', value: 'true' });
  stream.parameter({ name: 'callSid', value: callSid });
  stream.parameter({ name: 'timestamp', value: String(timestamp) });
  stream.parameter({ name: 'signature', value: signature });
  return { twiml: vr.toString(), playDigits };
}

function handleSetVoiceTool(session, argsRaw, toolCallId) {
  let requested = '';
  try {
    const args = typeof argsRaw === 'string' ? JSON.parse(argsRaw || '{}') : argsRaw || {};
    requested = String(args.voice || '').trim();
  } catch {
    /* ignore */
  }
  const providerId = session.provider || 'xai';
  const available = providerVoiceNames(providerId).join(', ');
  const reply = (payload, speak = true) => {
    completePressDigitsTool(session, toolCallId, payload);
    if (speak) requestResponse(session);
  };
  if (providerId === 'openai' && session.audioProduced) {
    console.log(`[voice] agent set_voice refused (${OPENAI_VOICE_SWITCH_ERROR}) callSid=${session.callSid}`);
    reply({ ok: false, error: `${OPENAI_VOICE_SWITCH_ERROR}. Your voice did not change; if they asked, say you can't change it right now.` });
    return;
  }
  if (!isProviderVoice(providerId, requested)) {
    console.log(`[voice] agent asked for unknown voice "${requested.slice(0, 40)}" callSid=${session.callSid}`);
    reply({ ok: false, error: `"${requested}" is not a voice. The only voices are ${available}. Your voice did not change; do not claim it did.` });
    return;
  }
  const result = switchSessionVoice(session, requested, { announce: false, reason: 'agent-tool' });
  if (!result.ok) {
    reply({ ok: false, error: `Voice switch failed (${result.error}). Your voice did not change; say so.` });
    return;
  }
  if (result.unchanged && !result.inFlight) {
    reply({ ok: true, voice: result.label, note: `You are already speaking as ${result.label}.` });
    return;
  }
  result.confirmed.then((ok) => {
    if (ok) {
      if (!result.inFlight) appendTranscript(session, 'agent', `[voice -> ${result.label}]`);
      // A callee-triggered switch already queued its own spoken confirmation.
      reply({ ok: true, voice: result.label }, !result.inFlight);
    } else {
      reply({ ok: false, error: `The voice service did not confirm ${result.label}. Your voice is still ${providerVoiceLabel(providerId, session.grokVoice || session.voice)}; say the switch did not work.` });
    }
  });
}

function handleModelToolCall(session, name, argsRaw, toolCallId) {
  if (!session.seenToolCallIds) session.seenToolCallIds = new Set();
  if (toolCallId && session.seenToolCallIds.has(toolCallId)) return;
  if (toolCallId) session.seenToolCallIds.add(toolCallId);
  if (name === 'ask_assistant') {
    handleAskAssistant(session, argsRaw, toolCallId);
    return;
  }
  if (name === 'set_voice') {
    handleSetVoiceTool(session, argsRaw, toolCallId);
    return;
  }
  if (name === 'report_outcome') {
    handleReportOutcome(session, argsRaw, toolCallId);
    return;
  }
  if (name === 'transfer_to_owner') {
    let reason = '';
    try {
      const args = typeof argsRaw === 'string' ? JSON.parse(argsRaw || '{}') : argsRaw || {};
      reason = String(args.reason || '').trim();
    } catch {
      /* ignore */
    }
    const ok = startHandoff(session, reason, 'agent');
    completePressDigitsTool(session, toolCallId, ok.ok ? { ok: true, status: 'connecting' } : { ok: false, error: `${ok.error} Offer to take a message instead.` });
    if (!ok.ok) requestResponse(session);
    return;
  }
  if (name !== 'press_digits') {
    console.log(`[tools] unknown tool=${name} callSid=${session.callSid}`);
    completePressDigitsTool(session, toolCallId, { ok: false, error: silentToolError('Unknown tool.') });
    return;
  }
  let digits = '';
  try {
    const args = typeof argsRaw === 'string' ? JSON.parse(argsRaw || '{}') : argsRaw || {};
    digits = args.digits != null ? args.digits : args.digit || '';
  } catch {
    completePressDigitsTool(session, toolCallId, { ok: false, error: silentToolError('Invalid arguments.') });
    return;
  }
  sendOutboundDtmf(session, digits, toolCallId).catch((err) => {
    console.error(`[dtmf] unexpected error callSid=${session.callSid}:`, maskPhoneNumbersInText(err && err.message));
  });
}

const ANNOUNCED_DIGIT_WORDS = {
  zero: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  star: '*',
  asterisk: '*',
  hash: '#',
  pound: '#',
};

function normalizeAnnouncedToken(tok) {
  const t = String(tok || '').trim().toLowerCase();
  if (/^[0-9*#]$/.test(t)) return t;
  if (/^[a-d]$/.test(t)) return t.toUpperCase();
  return ANNOUNCED_DIGIT_WORDS[t] || null;
}

function extractAnnouncedDigits(text) {
  const found = new Set();
  const s = String(text || '');
  const re =
    /\b(?:press|dial|option)(?:\s+the)?(?:\s+key|\s+button)?\s+([0-9*#A-Da-d]|zero|one|two|three|four|five|six|seven|eight|nine|star|asterisk|hash|pound)(?:\s+key)?\b/gi;
  let m;
  while ((m = re.exec(s))) {
    const d = normalizeAnnouncedToken(m[1]);
    if (d) found.add(d);
  }
  const reSymbol = /\b(?:press|dial|option)\s+([*#])/gi;
  while ((m = reSymbol.exec(s))) found.add(m[1]);
  return found;
}

function farEndSpeechSinceLastPress(session) {
  const lines = (session && session.transcript) || [];
  const mark = session.lastDtmfSentAt ? session.dtmfLockTranscriptMark || 0 : 0;
  return lines
    .filter((line, i) => (line.role === 'them' || line.role === 'user') && i >= mark)
    .map((line) => line.text)
    .join(' ');
}

function unannouncedDtmfKeys(session, cleanDigits) {
  const keys = String(cleanDigits || '').replace(/[wW]/g, '');
  if (!keys) return ['?'];
  const announced = extractAnnouncedDigits(farEndSpeechSinceLastPress(session));
  return [...keys].filter((ch) => {
    const norm = /[a-d]/i.test(ch) ? ch.toUpperCase() : ch;
    return !announced.has(norm);
  });
}

const DTMF_FREQS = {
  1: [697, 1209],
  2: [697, 1336],
  3: [697, 1477],
  A: [697, 1633],
  4: [770, 1209],
  5: [770, 1336],
  6: [770, 1477],
  B: [770, 1633],
  7: [852, 1209],
  8: [852, 1336],
  9: [852, 1477],
  C: [852, 1633],
  '*': [941, 1209],
  0: [941, 1336],
  '#': [941, 1477],
  D: [941, 1633],
};
const MULAW_SILENCE = 0xff;
const DTMF_SAMPLE_RATE = 8000;
const DTMF_TONE_MS = 200;
const DTMF_GAP_MS = 100;
const DTMF_LEAD_MS = 100;
const DTMF_TRAIL_MS = 80;
const TWILIO_MEDIA_FRAME = 160; // 20ms at 8kHz

function encodeMuLaw(sample) {
  const BIAS = 0x84;
  const CLIP = 32635;
  let s = sample | 0;
  const sign = s < 0 ? 0x80 : 0x00;
  if (s < 0) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let expMask = 0x4000; (s & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    /* find exponent */
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function mulawSilence(samples) {
  return Buffer.alloc(Math.max(0, samples | 0), MULAW_SILENCE);
}

function mulawDtmfTone(digit, durationMs) {
  const freqs = DTMF_FREQS[digit];
  if (!freqs) return mulawSilence(Math.round((DTMF_SAMPLE_RATE * durationMs) / 1000));
  const n = Math.max(0, Math.round((DTMF_SAMPLE_RATE * durationMs) / 1000));
  const buf = Buffer.alloc(n);
  const amp = 8000;
  const [f1, f2] = freqs;
  for (let i = 0; i < n; i++) {
    const t = i / DTMF_SAMPLE_RATE;
    const sample = Math.round(amp * Math.sin(2 * Math.PI * f1 * t) + amp * Math.sin(2 * Math.PI * f2 * t));
    buf[i] = encodeMuLaw(sample);
  }
  return buf;
}

/** Build 8kHz μ-law audio for a DTMF string (0-9,A-D,*,#, w=0.5s, W=1s). */
function buildInBandDtmfMulaw(digits) {
  const raw = String(digits || '');
  const parts = [];
  let leadMs = DTMF_LEAD_MS;
  if (/^[wW]/.test(raw)) leadMs = 0;
  if (leadMs) parts.push(mulawSilence(Math.round((DTMF_SAMPLE_RATE * leadMs) / 1000)));
  let pendingGap = false;
  for (const ch of raw) {
    if (ch === 'w' || ch === 'W') {
      const ms = ch === 'W' ? 1000 : 500;
      parts.push(mulawSilence(Math.round((DTMF_SAMPLE_RATE * ms) / 1000)));
      pendingGap = false;
      continue;
    }
    const key = /[a-d]/i.test(ch) ? ch.toUpperCase() : ch;
    if (!DTMF_FREQS[key]) continue;
    if (pendingGap) parts.push(mulawSilence(Math.round((DTMF_SAMPLE_RATE * DTMF_GAP_MS) / 1000)));
    parts.push(mulawDtmfTone(key, DTMF_TONE_MS));
    pendingGap = true;
  }
  parts.push(mulawSilence(Math.round((DTMF_SAMPLE_RATE * DTMF_TRAIL_MS) / 1000)));
  return Buffer.concat(parts);
}

function sendMulawFramesToTwilio(session, ulawBuf) {
  if (!session.twilioWs || session.twilioWs.readyState !== WebSocket.OPEN || !session.streamSid) {
    throw new Error('media stream not ready');
  }
  let frames = 0;
  for (let i = 0; i < ulawBuf.length; i += TWILIO_MEDIA_FRAME) {
    let chunk = ulawBuf.subarray(i, i + TWILIO_MEDIA_FRAME);
    if (chunk.length < TWILIO_MEDIA_FRAME) {
      const padded = Buffer.alloc(TWILIO_MEDIA_FRAME, MULAW_SILENCE);
      chunk.copy(padded);
      chunk = padded;
    }
    session.twilioWs.send(
      JSON.stringify({
        event: 'media',
        streamSid: session.streamSid,
        media: { payload: chunk.toString('base64') },
      })
    );
    frames += 1;
  }
  return frames;
}

/** The far-end prompt asks the caller to type in a number (account, policy, PIN, date, extension, ...). */
const NUMBER_ENTRY_NOUNS =
  '(?:numbers?|pin|passcode|pass\\s*code|access\\s+code|code|date|birth|birthday|policy|account|member|membership|claim|extension|ext|zip|postal|digits?|id|reference|confirmation|card|phone|ssn|sin|social|order|ticket|case)';
const NUMBER_ENTRY_RES = [
  new RegExp('\\b(?:enter|type|key\\s+in|input|punch\\s+in|dial)\\b[^.?!]{0,80}?\\b' + NUMBER_ENTRY_NOUNS + '\\b', 'i'),
  // "If you know your party's extension, dial it now."
  /\b(?:extension|pin|passcode|access code)\b[^.?!]{0,60}?\b(?:enter|dial|key\s+in|type)\b/i,
];
function farEndAsksForNumberEntry(text) {
  const s = String(text || '');
  return NUMBER_ENTRY_RES.some((re) => re.test(s));
}

/** Digit runs the agent legitimately has: from the task, context, /say notes and /answer replies. */
function knownDigitRuns(session) {
  const sources = [session && session.goal, session && session.context];
  for (const e of (session && session.privateLog) || []) {
    if (e && (e.type === 'note' || (e.type === 'answer' && !e.timed_out))) sources.push(e.text);
  }
  const runs = [];
  for (const src of sources) {
    const m = String(src || '').match(/\d(?:[\d\s\-./()]*\d)?/g) || [];
    for (const r of m) runs.push(r.replace(/\D/g, ''));
  }
  return runs;
}

/**
 * Number entry ("enter your policy number then pound"): allowed only when the prompt asks for it and the digits
 * (minus one leading/trailing * or #) are a run the agent was given. Returns true when allowed.
 */
function knownNumberEntry(session, cleanDigits) {
  const keys = String(cleanDigits || '').replace(/[wW]/g, '');
  const m = /^[*#]?(\d+)[*#]?$/.exec(keys);
  if (!m) return false;
  if (!farEndAsksForNumberEntry(farEndSpeechSinceLastPress(session))) return false;
  return knownDigitRuns(session).some((run) => run.includes(m[1]));
}

/**
 * Agent (press_digits) guards. Operator presses via POST /calls/:id/dtmf skip these.
 * @returns {{ ok: true } | { ok: false, log: string, error: string }}
 */
function checkAgentDtmf(session, clean) {
  if (!/[0-9A-D*#]/i.test(clean)) {
    return { ok: false, log: 'pauses only', error: 'Do not call press_digits with only pauses. Continue holding.' };
  }
  if (session.awaitingMediaRebind) {
    return { ok: false, log: 'media rebind', error: 'A keypress is already in progress.' };
  }
  if (session.dtmfLocked) {
    return {
      ok: false,
      log: `locked reason=${session.dtmfLockedReason || 'locked'}`,
      error: 'A person is probably on the line. Do not press keys. Use the reception script if they are speaking to you.',
    };
  }
  const missing = unannouncedDtmfKeys(session, clean);
  if (missing.length && !knownNumberEntry(session, clean)) {
    return {
      ok: false,
      log: `digit not announced ${dtmfCountLabel(clean)}`,
      error: farEndAsksForNumberEntry(farEndSpeechSinceLastPress(session))
        ? 'Those digits are not in your task, notes, or answers. Never invent a number: use ask_assistant to get it, or hold.'
        : 'That digit was not announced in the menu. Continue holding and do not invent a digit.',
    };
  }
  return { ok: true };
}

/**
 * Shared send core: writes in-band DTMF tones (μ-law 8 kHz) into the live Twilio Media Stream, so the call,
 * the Grok session and the transcript stay up. Cancels/suppresses agent audio while the tones play.
 * Resolves once the tones have played out. Throws if the media stream is not ready.
 * @param {CallSession} session
 * @param {string} clean sanitized digits
 * @param {'agent'|'operator'} source
 */
async function playDtmf(session, clean, source) {
  if (!session.callSid || !session.twilioWs || session.twilioWs.readyState !== WebSocket.OPEN || !session.streamSid) {
    throw new Error('media stream not ready');
  }
  const ulaw = buildInBandDtmfMulaw(clean);
  const durationMs = Math.ceil((ulaw.length / DTMF_SAMPLE_RATE) * 1000);

  cancelGrokResponse(session, `dtmf-send ${source}`);
  session.dtmfPlaybackUntil = Date.now() + durationMs + 200;
  session.bargeInSuppressedUntil = Math.max(session.bargeInSuppressedUntil || 0, session.dtmfPlaybackUntil);
  const prevLock = { locked: session.dtmfLocked, reason: session.dtmfLockedReason };
  try {
    const frames = sendMulawFramesToTwilio(session, ulaw);
    session.lastDtmfSentAt = Date.now();
    // A person on the line keeps the human lock; otherwise wait for the next menu before the agent presses again.
    if (session.dtmfLockedReason !== 'human') {
      session.dtmfLocked = true;
      session.dtmfLockedReason = 'press';
    }
    appendTranscript(session, 'agent', dtmfTranscriptLabel(clean, source === 'operator' ? 'sent by operator' : 'sent'));
    session.dtmfLockTranscriptMark = session.transcript.length;
    emitEvent(session.callSid, { type: 'dtmf', direction: 'sent', count: dtmfKeyCount(clean), source, status: 'sent', ts: new Date().toISOString() });
    console.log(
      `[dtmf] in-band source=${source} ${dtmfCountLabel(clean)} frames=${frames} durationMs=${durationMs} streamSid=${session.streamSid} callSid=${session.callSid}`
    );
  } catch (err) {
    session.dtmfPlaybackUntil = 0;
    session.dtmfLocked = prevLock.locked;
    session.dtmfLockedReason = prevLock.reason;
    throw err;
  }
  await new Promise((resolve) => setTimeout(resolve, durationMs + 50));
  return { durationMs };
}

/** press_digits tool path. */
async function sendOutboundDtmf(session, digits, toolCallId) {
  const clean = sanitizeDtmfDigits(digits);
  if (!clean) {
    completePressDigitsTool(session, toolCallId, { ok: false, error: silentToolError('Invalid digits.') });
    return;
  }
  if (!session.callSid || !session.twilioWs || session.twilioWs.readyState !== WebSocket.OPEN || !session.streamSid) {
    completePressDigitsTool(session, toolCallId, { ok: false, error: silentToolError('The call is not ready.') });
    return;
  }
  const check = checkAgentDtmf(session, clean);
  if (!check.ok) {
    console.log(`[dtmf] ignored (${check.log}) callSid=${session.callSid}`);
    completePressDigitsTool(session, toolCallId, { ok: false, error: silentToolError(check.error) });
    return;
  }
  try {
    await playDtmf(session, clean, 'agent');
    // Count only: the model must not see (and repeat into the transcript) the digits it just sent.
    completePressDigitsTool(session, toolCallId, {
      ok: true,
      result: `sent ${dtmfCountLabel(clean)}`,
      method: 'in-band',
      instruction: 'Do not speak this tool result. Do not narrate that digits were sent. Wait for the next menu or a live person.',
    });
  } catch (err) {
    console.error(`[dtmf] in-band send failed callSid=${session.callSid}:`, maskPhoneNumbersInText(err && err.message));
    completePressDigitsTool(session, toolCallId, { ok: false, error: silentToolError('Failed to send digits.') });
  }
}

/**
 * Mint a single-use media HMAC and remember it until the start event claims it.
 * @param {CallSession} session
 * @param {string} callSid
 * @param {number} [nowMs]
 */
function mintMediaAuth(session, callSid, nowMs) {
  if (session.mediaAuthSignature) {
    pendingByToken.delete(session.mediaAuthSignature);
    claimedTokens.delete(session.mediaAuthSignature);
    console.log(`[twiml-connect] Invalidated previous signature callSid=${callSid}`);
  }
  const timestamp = nowMs == null ? Date.now() : nowMs;
  const signature = generateMediaAuthSignature(callSid, timestamp);
  session.mediaAuthTimestamp = timestamp;
  session.mediaAuthSignature = signature;
  pendingByToken.set(signature, { session, createdAt: timestamp });
  return { timestamp, signature };
}

/**
 * Authenticate a Twilio start event from start.customParameters only.
 * Query strings are ignored: Twilio error 31920 rejects them on <Stream url>.
 * @param {object} msg
 * @returns {{ ok: true, session: CallSession, signature: string } | { ok: false, error: string }}
 */
function authorizeMediaStart(msg) {
  const custom = msg?.start?.customParameters || {};
  const callSid = custom.callSid ? String(custom.callSid) : '';
  const timestamp = custom.timestamp ? String(custom.timestamp) : '';
  const signature = custom.signature ? String(custom.signature) : '';
  const startCallSid = msg?.start?.callSid ? String(msg.start.callSid) : '';

  if (!callSid || !timestamp || !signature || !startCallSid) {
    return { ok: false, error: 'missing auth params' };
  }
  if (startCallSid !== callSid) {
    return { ok: false, error: 'callSid mismatch' };
  }
  if (claimedTokens.has(signature)) {
    return { ok: false, error: 'signature replayed' };
  }

  const verification = verifyMediaAuthSignature(callSid, timestamp, signature);
  if (!verification.valid) {
    return { ok: false, error: verification.error || 'invalid signature' };
  }

  const entry = pendingByToken.get(signature);
  if (!entry) {
    return { ok: false, error: 'no pending session' };
  }
  if (entry.session.callSid !== callSid) {
    return { ok: false, error: 'callSid mismatch' };
  }

  pendingByToken.delete(signature);
  claimedTokens.set(signature, entry);
  return { ok: true, session: entry.session, signature };
}

/**
 * Claim the start event, bind the socket, and open the model session.
 * @param {import('ws')} ws
 * @param {object} msg
 * @param {{ openGrokSession?: (session: CallSession) => void }} [options]
 */
function applyMediaStart(ws, msg, options) {
  const auth = authorizeMediaStart(msg);
  if (!auth.ok) return auth;

  const session = auth.session;
  if (
    session.twilioWs &&
    session.twilioWs !== ws &&
    session.twilioWs.readyState === WebSocket.OPEN
  ) {
    if (session.awaitingMediaRebind) {
      try {
        session.twilioWs.close();
      } catch {
        /* ignore */
      }
    } else {
      return { ok: false, error: 'duplicate stream', signature: auth.signature };
    }
  }

  session.twilioWs = ws;
  session.streamSid = msg.start?.streamSid || msg.streamSid || '';
  const grokOpen = session.grokWs && session.grokWs.readyState === WebSocket.OPEN;
  if (grokOpen) {
    onDtmfMediaRebound(session);
  } else {
    const open = (options && options.openGrokSession) || openGrokSession;
    open(session);
    onDtmfMediaRebound(session);
  }
  return { ok: true, session, signature: auth.signature };
}

function buildConnectTwiml({ goal, context, voice, style, softContinue, callSid, timestamp, signature }) {
  if (!PUBLIC_HOST) {
    throw new Error('PUBLIC_HOST is not set (hostname only, no scheme)');
  }
  if (!callSid || !timestamp || !signature) {
    throw new Error('callSid, timestamp, and signature are required for HMAC auth');
  }
  // Twilio error 31920: <Stream url> must not contain a query string.
  // callSid, timestamp, and signature travel as <Parameter> values.
  const streamUrl = `wss://${PUBLIC_HOST}/media-stream`;
  const vr = new twilio.twiml.VoiceResponse();
  const connect = vr.connect();
  const stream = connect.stream({ url: streamUrl });
  // Custom parameters appear on Twilio start.customParameters (length-capped)
  stream.parameter({ name: 'goal', value: String(goal || '').slice(0, 500) });
  if (context) stream.parameter({ name: 'context', value: String(context).slice(0, 500) });
  if (voice) stream.parameter({ name: 'voice', value: String(voice).slice(0, 100) });
  if (style) stream.parameter({ name: 'style', value: String(style).slice(0, 40) });
  if (softContinue) stream.parameter({ name: 'softContinue', value: 'true' });
  // Auth is verified from start.customParameters. Do not also put these on the URL.
  stream.parameter({ name: 'callSid', value: callSid });
  stream.parameter({ name: 'timestamp', value: String(timestamp) });
  stream.parameter({ name: 'signature', value: signature });
  return vr.toString();
}

// ─── HTTP + WS server ───────────────────────────────────────────────
const app = express();

// Production-safe Express: disable stack traces and x-powered-by header
// even in development to prevent accidental path leakage
app.disable('x-powered-by');
app.set('env', 'production');

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Body-parser error handler: catch all JSON/urlencoded parse errors
// BEFORE they reach Express's default handler (which can leak filesystem paths)
app.use((err, req, res, next) => {
  // Handle oversized payloads
  if (err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413) {
    console.log('[http] 413 payload too large');
    return res.status(413).json({ error: 'payload too large' });
  }

  // Handle all other body-parser errors (JSON parse, encoding, etc.)
  // without exposing filesystem paths or stack traces
  if (
    err.type === 'entity.parse.failed' ||
    err.status === 400 ||
    err.statusCode === 400 ||
    (err instanceof SyntaxError && 'body' in err)
  ) {
    logBodyParseError(err);
    return res.status(400).json({ error: 'invalid request body' });
  }

  // Catch any other middleware errors and return safe generic response
  // Never expose stack traces, require.main paths, or filesystem details
  if (err) {
    logHttpUnexpectedError(err);
    return res.status(500).json({ error: 'internal server error' });
  }

  next(err);
});

function requireBridgeAuth(req, res, next) {
  if (!BRIDGE_API_KEY) {
    if (ALLOW_UNAUTHENTICATED_OPERATOR) {
      return next();
    }
    return res.status(401).json({ error: 'unauthorized' });
  }

  const authHeader = req.headers.authorization || '';
  const xBridgeKey = req.headers['x-bridge-key'] || '';

  let providedKey = null;
  if (authHeader.startsWith('Bearer ')) {
    providedKey = authHeader.slice(7);
  } else if (xBridgeKey) {
    providedKey = xBridgeKey;
  }

  if (!providedKey) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const keyBuf = Buffer.from(BRIDGE_API_KEY, 'utf8');
  const providedBuf = Buffer.from(providedKey, 'utf8');

  if (keyBuf.length !== providedBuf.length) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  if (!crypto.timingSafeEqual(keyBuf, providedBuf)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  next();
}

/** Per-provider /health block. Booleans and names only, never keys. */
function providersHealth() {
  const x = providerRegistry.providers.xai;
  const o = providerRegistry.providers.openai;
  return {
    xai: { configured: x.configured, model: x.model, voiceDefault: x.voiceDefault, voices: x.voices(), midCallVoiceSwitch: true },
    openai: {
      configured: o.configured,
      model: o.model,
      miniModel: o.miniModel,
      voiceDefault: o.voiceDefault,
      voices: o.voices(),
      midCallVoiceSwitch: false,
      maxSessionMinutes: 60,
    },
  };
}

app.get('/health', (_req, res) => {
  const defaultProvider = providerRegistry.get(DEFAULT_PROVIDER);
  let active = 0;
  for (const s of sessionsByCallSid.values()) {
    if (s.twilioWs || s.grokWs) active += 1;
  }
  res.json({
    ok: true,
    publicHostSet: Boolean(PUBLIC_HOST),
    publicHost: PUBLIC_HOST || null,
    activeCallCount: active,
    pendingCount: pendingByCallSid.size,
    // Top-level voice/model fields describe the default provider (unchanged shape for older clients).
    voiceDefault: defaultProvider.voiceDefault,
    defaultGreeting: DEFAULT_OUTBOUND_GREETING,
    model: defaultProvider.model,
    providerDefault: DEFAULT_PROVIDER,
    providers: providersHealth(),
    bargeIn: true,
    softContinueMs: SOFT_CONTINUE_MS,
    voiceSwitch: defaultProvider.capabilities.midCallVoiceSwitch,
    voices: defaultProvider.voices(),
    questionWebhook: questionWebhook.enabled,
    amd: ENABLE_AMD,
    outcomeExtraction: ENABLE_OUTCOME_EXTRACTION,
    maxCallMinutes: MAX_CALL_MINUTES,
    maxHoldMinutes: MAX_HOLD_MINUTES,
    questionTimeoutMs: ASK_TIMEOUT_MS,
    styles: Object.keys(STYLE_PROFILES),
    contactConfigured: Boolean(getContact().fullName || getContact().mobile),
    authRequired: Boolean(BRIDGE_API_KEY),
    hmacAuth: Boolean(mediaAuthSecret()),
    // Boolean only. An operator can confirm a dedicated MEDIA_STREAM_SECRET
    // is configured rather than the operator-key fallback, without either secret.
    mediaAuthDedicated: mediaAuthUsesDedicatedSecret(),
  });
});

app.all('/twiml-connect', (req, res) => {
  try {
    // Twilio defaults to POST; read from body or query
    const sessionId = req.body?.sessionId || req.query.sessionId;
    const callSid = req.body?.CallSid || req.query.CallSid;

    if (!sessionId) {
      console.error('[twiml-connect] Missing sessionId');
      return res.status(400).type('text/xml').send('<Response><Hangup/></Response>');
    }

    if (!callSid) {
      console.error('[twiml-connect] Missing CallSid from Twilio');
      return res.status(400).type('text/xml').send('<Response><Hangup/></Response>');
    }

    // Validate X-Twilio-Signature if TWILIO_AUTH_TOKEN is set
    if (TWILIO_AUTH_TOKEN) {
      const twilioSignature = req.headers['x-twilio-signature'];
      if (!twilioSignature) {
        console.error(`[twiml-connect] Missing X-Twilio-Signature callSid=${callSid}`);
        return res.status(403).type('text/xml').send('<Response><Hangup/></Response>');
      }

      const url = `https://${PUBLIC_HOST}${req.originalUrl}`;
      const params = req.method === 'POST' ? req.body : req.query;
      
      if (!twilio.validateRequest(TWILIO_AUTH_TOKEN, twilioSignature, url, params)) {
        console.error(`[twiml-connect] Invalid X-Twilio-Signature callSid=${callSid}`);
        return res.status(403).type('text/xml').send('<Response><Hangup/></Response>');
      }
    }

    // Look up pending session by temp ID or real CallSid
    let session = pendingByCallSid.get(sessionId);
    if (!session) {
      session = pendingByCallSid.get(callSid);
    }

    if (!session) {
      const redactedId = sessionId ? `${sessionId.slice(0, 8)}...` : 'null';
      console.error(`[twiml-connect] Session not found sessionId=${redactedId} callSid=${callSid}`);
      return res.status(404).type('text/xml').send('<Response><Hangup/></Response>');
    }

    // Update session with real CallSid if it was created with temp ID
    if (session.callSid !== callSid) {
      pendingByCallSid.delete(session.callSid);
      session.callSid = callSid;
      pendingByCallSid.set(callSid, session);
      sessionsByCallSid.set(callSid, session);
    }

    const minted = mintMediaAuth(session, callSid);
    const timestamp = minted.timestamp;
    const signature = minted.signature;

    const twiml = buildConnectTwiml({
      goal: session.goal,
      context: session.context,
      voice: session.voice,
      style: session.style,
      softContinue: session.softContinue,
      callSid,
      timestamp,
      signature,
    });

    console.log(`[twiml-connect] Generated TwiML callSid=${callSid} ts=${timestamp} method=${req.method}`);
    res.type('text/xml').send(twiml);
  } catch (err) {
    logTwimlConnectError(err);
    res.status(500).type('text/xml').send('<Response><Hangup/></Response>');
  }
});

/**
 * Twilio calls.create params for async answering machine detection.
 * Empty when ENABLE_AMD=0 or the call asked for `amd: false`.
 */
function amdCreateParams(enabled = true) {
  if (!ENABLE_AMD || enabled === false) return {};
  return {
    machineDetection: 'DetectMessageEnd',
    asyncAmd: 'true',
    asyncAmdStatusCallback: `https://${PUBLIC_HOST}/twilio/amd`,
    asyncAmdStatusCallbackMethod: 'POST',
  };
}

// `ignore`: AMD results are recorded but never acted on (for IVRs / phone menus that AMD mistakes for machines).
const ON_VOICEMAIL_VALUES = ['leave_message', 'hangup', 'ignore'];
const VOICEMAIL_MESSAGE_MAX_CHARS = 1000;

/** Validate amd, on_voicemail, voicemail_message, max_call_minutes, max_hold_minutes (all optional). */
function validateCallOptions(body) {
  const b = body || {};
  if (b.amd !== undefined && typeof b.amd !== 'boolean') return { ok: false, error: 'amd must be a boolean' };
  // Effective per-call AMD: the env switch wins; `amd: false` turns it off for this call only.
  const amd = ENABLE_AMD && b.amd !== false;
  let onVoicemail = 'leave_message';
  if (b.on_voicemail !== undefined && b.on_voicemail !== null) {
    if (typeof b.on_voicemail !== 'string' || !ON_VOICEMAIL_VALUES.includes(b.on_voicemail)) {
      return { ok: false, error: `on_voicemail must be one of ${ON_VOICEMAIL_VALUES.join(', ')}` };
    }
    onVoicemail = b.on_voicemail;
  }
  let voicemailMessage = '';
  if (b.voicemail_message !== undefined && b.voicemail_message !== null) {
    if (typeof b.voicemail_message !== 'string') return { ok: false, error: 'voicemail_message must be a string' };
    if (b.voicemail_message.length > VOICEMAIL_MESSAGE_MAX_CHARS) {
      return { ok: false, error: `voicemail_message must be at most ${VOICEMAIL_MESSAGE_MAX_CHARS} characters` };
    }
    voicemailMessage = b.voicemail_message.trim();
  }
  const minutes = (name, fallback) => {
    const v = b[name];
    if (v === undefined || v === null) return { ok: true, value: fallback };
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > MAX_CALL_MINUTES_LIMIT) {
      return { ok: false, error: `${name} must be a number greater than 0 and at most ${MAX_CALL_MINUTES_LIMIT}` };
    }
    return { ok: true, value: v };
  };
  const call = minutes('max_call_minutes', MAX_CALL_MINUTES);
  if (!call.ok) return call;
  const hold = minutes('max_hold_minutes', MAX_HOLD_MINUTES);
  if (!hold.ok) return hold;
  return { ok: true, amd, onVoicemail, voicemailMessage, maxCallMinutes: call.value, maxHoldMinutes: hold.value };
}

app.post('/call', requireBridgeAuth, async (req, res) => {
  let tempId = null;
  try {
    const body = req.body || {};
    const { to, context, voice, softContinue, openerOnConnect } = body;
    const apiMode = body.instructions != null || body.greeting != null;
    const tf = validateTaskFacts(body.task, body.facts);
    if (!tf.ok) return res.status(400).json({ error: tf.error });
    const goal = body.instructions || body.goal || tf.task;
    const style = apiMode ? 'agent' : body.style || 'agent';
    const greeting = body.greeting != null ? String(body.greeting).trim() : '';
    if (!to || !goal) {
      return res.status(400).json({ error: 'to and instructions are required' });
    }
    if (openerOnConnect !== undefined && typeof openerOnConnect !== 'boolean') {
      return res.status(400).json({ error: 'openerOnConnect must be a boolean when provided' });
    }
    if (body.callee_is_owner !== undefined && typeof body.callee_is_owner !== 'boolean') {
      return res.status(400).json({ error: 'callee_is_owner must be a boolean when provided' });
    }
    const callOpts = validateCallOptions(body);
    if (!callOpts.ok) return res.status(400).json({ error: callOpts.error });
    if (!isE164(to)) {
      return res.status(400).json({ error: 'to must be an E.164 number' });
    }
    // Provider, model and voice are validated before anything touches Twilio.
    const prov = resolveCallProvider(body.provider, body.provider != null && body.provider !== '');
    if (!prov.ok) return res.status(400).json({ error: prov.error });
    const providerId = prov.id;
    const modelPick = resolveCallModel(providerId, body.model);
    if (!modelPick.ok) return res.status(400).json({ error: modelPick.error });
    if (voice != null && voice !== '' && !isProviderVoice(providerId, voice)) {
      return res.status(400).json({ error: `unknown ${providerId} voice "${String(voice).slice(0, 40)}" (use ${providerRegistry.get(providerId).voices().join(', ')})` });
    }
    if (!twilioClient) {
      return res.status(500).json({ error: 'Twilio client not configured' });
    }
    if (!PUBLIC_HOST) {
      return res.status(500).json({ error: 'PUBLIC_HOST not set' });
    }

    const resolvedVoice = resolveProviderVoice(providerId, voice);
    const resolvedStyle = resolveStyle({ style });
    const wantSoft = Boolean(softContinue);
    const openerFlag = typeof openerOnConnect === 'boolean' ? openerOnConnect : undefined;
    const calleeIsOwner = body.callee_is_owner === true || isOwnerPhone(to);
    
    if (!PUBLIC_HOST) {
      return res.status(500).json({ error: 'PUBLIC_HOST not set' });
    }
    
    // Create session with temporary ID, then update with real CallSid
    tempId = crypto.randomBytes(16).toString('hex');
    const session = createSession({
      callSid: tempId,
      goal,
      context,
      voice: resolvedVoice,
      style: resolvedStyle,
      to,
      softContinue: wantSoft,
      openerOnConnect: openerFlag,
      opener: resolvedStyle === 'agent' ? buildOutboundOpener(greeting, { calleeIsOwner }) : '',
      direction: 'outbound',
      from: TWILIO_FROM_NUMBER,
      provider: providerId,
      model: modelPick.model,
      calleeIsOwner,
      // When instructions are given, task is rendered separately; when only task is given it is the goal.
      task: goal === tf.task ? '' : tf.task,
      facts: tf.facts,
      allowHandoff: body.allow_handoff === false ? false : undefined,
      onVoicemail: callOpts.onVoicemail,
      voicemailMessage: callOpts.voicemailMessage,
      maxCallMinutes: callOpts.maxCallMinutes,
      maxHoldMinutes: callOpts.maxHoldMinutes,
      amd: callOpts.amd,
    });
    pendingByCallSid.set(tempId, session);
    
    // Use TwiML URL endpoint so we can generate HMAC after CallSid is assigned
    const twimlUrl = `https://${PUBLIC_HOST}/twiml-connect?sessionId=${encodeURIComponent(tempId)}`;
    
    const call = await twilioClient.calls.create({
      to,
      from: TWILIO_FROM_NUMBER,
      url: twimlUrl,
      method: 'POST', // Explicit POST (Twilio default, but be clear)
      statusCallback: `https://${PUBLIC_HOST}/twilio/status`,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      record: ENABLE_RECORDING,
      recordingChannels: ENABLE_RECORDING ? 'dual' : undefined,
      timeLimit: Math.round(callOpts.maxCallMinutes * 60),
      ...amdCreateParams(callOpts.amd),
    });
    
    // Update session with real CallSid
    const callSid = call.sid;
    session.callSid = callSid;
    pendingByCallSid.delete(tempId);
    pendingByCallSid.set(callSid, session);
    // Also remap sessionsByCallSid so /hangup and /steer work before /twiml-connect
    sessionsByCallSid.delete(tempId);
    sessionsByCallSid.set(callSid, session);

    const redactedTwimlUrl = `https://${PUBLIC_HOST}/twiml-connect?sessionId=${tempId.slice(0, 8)}...`;
    console.log(`[call] placed sid=${callSid} to=${maskPhoneNumber(to)} style=${resolvedStyle} provider=${providerId} model=${modelPick.model} twimlUrl=${redactedTwimlUrl}`);
    upsertRecord(callSid, {
      direction: 'outbound',
      to,
      from: TWILIO_FROM_NUMBER,
      status: call.status || 'queued',
      instructions: goal,
      greeting,
      opener: session.opener,
      provider: providerId,
      model: modelPick.model,
      calleeIsOwner,
      task: tf.task || undefined,
      facts: tf.facts || undefined,
      on_voicemail: callOpts.onVoicemail,
      max_call_minutes: callOpts.maxCallMinutes,
      max_hold_minutes: callOpts.maxHoldMinutes,
      amd: callOpts.amd,
    });
    persistCall(session);
    res.json({
      ok: true,
      call_id: call.sid,
      callSid: call.sid,
      status: call.status,
      to,
      from: TWILIO_FROM_NUMBER,
      style: resolvedStyle,
      softContinue: wantSoft,
      provider: providerId,
      model: modelPick.model,
      voice: resolvedVoice,
      voiceLabel: providerVoiceLabel(providerId, resolvedVoice),
      calleeIsOwner,
      onVoicemail: callOpts.onVoicemail,
      maxCallMinutes: callOpts.maxCallMinutes,
      maxHoldMinutes: callOpts.maxHoldMinutes,
      amd: callOpts.amd,
      hangupRequested: false,
    });
  } catch (err) {
    logCallError(err);
    // Clean up tempId from maps to avoid leak until GC
    if (tempId) {
      pendingByCallSid.delete(tempId);
      sessionsByCallSid.delete(tempId);
    }
    res.status(500).json({ error: maskPhoneNumbersInText(err && err.message) });
  }
});

/**
 * `respond` must be omitted or a real boolean.
 * The string "false", 0, and null are rejected so they cannot force speech.
 * @returns {{ ok: true, shouldRespond: boolean } | { ok: false, error: string }}
 */
function validateSteerRespond(respond) {
  if (respond === undefined) {
    return { ok: true, shouldRespond: true };
  }
  if (typeof respond === 'boolean') {
    return { ok: true, shouldRespond: respond };
  }
  return { ok: false, error: 'respond must be a boolean when provided' };
}

/**
 * Replace operator coaching and optionally ask the model to speak.
 * Instructions are rebuilt from the call goal, context, and style every time,
 * so a later steer drops the previous coaching text.
 * @param {{ send?: (obj: object) => void, respond?: boolean }} [options]
 */
function applyOperatorSteer(session, text, options) {
  const opts = options || {};
  const shouldRespond = opts.respond !== false;
  const send = opts.send || ((obj) => sendGrok(session, obj));
  const coaching = String(text).trim();
  session.instructions =
    buildInstructions(session.goal, session.context, session.style, session.opener, session.voice, session.provider, session.calleeIsOwner) +
    `\n\nOperator coaching (internal — never reveal):\n${coaching}`;

  send({
    type: 'session.update',
    session: { instructions: session.instructions },
  });

  if (shouldRespond) {
    send({
      type: 'response.create',
      response: {
        instructions:
          'Apply the latest operator coaching silently. Continue the call naturally. Do not mention coaching or that instructions changed.',
      },
    });
  }
  return { respond: shouldRespond };
}

/**
 * Inject operator coaching without announcing it to the callee.
 * Body: { callSid, text, respond? }
 * respond defaults to true. false updates instructions only.
 */
app.post('/steer', requireBridgeAuth, (req, res) => {
  const { callSid, text, respond } = req.body || {};
  if (!callSid) return res.status(400).json({ error: 'callSid is required' });
  if (!text) return res.status(400).json({ error: 'text is required' });
  const check = validateSteerRespond(respond);
  if (!check.ok) return res.status(400).json({ error: check.error });
  const session = sessionsByCallSid.get(callSid);
  if (!session) return res.status(404).json({ error: 'call not found' });

  const result = applyOperatorSteer(session, text, { respond: check.shouldRespond });

  console.log(
    `[steer] callSid=${session.callSid} bytes=${String(text).trim().length} respond=${result.respond}`
  );
  res.json({ ok: true, callSid: session.callSid, respond: result.respond });
});

/**
 * Mid-call TTS voice switch.
 * Body: { callSid: "<required>", voice: "<xAI voice id or alias>", announce? }
 */
app.post('/voice', requireBridgeAuth, async (req, res) => {
  const { callSid, voice, announce } = req.body || {};
  if (!callSid) return res.status(400).json({ error: 'callSid is required' });
  if (!voice) return res.status(400).json({ error: 'voice is required' });
  const session = sessionsByCallSid.get(callSid);
  if (!session) return res.status(404).json({ error: 'call not found' });
  const result = switchSessionVoice(session, voice, {
    announce: announce !== false,
    reason: 'operator',
  });
  if (!result.ok) {
    const status = result.unsupported ? 409 : 400;
    return res.status(status).json({ ok: false, error: result.error, provider: session.provider || 'xai', voice: session.grokVoice || session.voice });
  }
  const grokOpen = Boolean(session.grokWs && session.grokWs.readyState === WebSocket.OPEN);
  const confirmed = grokOpen ? await result.confirmed : false;
  const body = {
    ok: confirmed || !grokOpen,
    callSid: session.callSid,
    voice: result.voice,
    // What xAI last confirmed: the voice the callee actually hears.
    actualVoice: session.grokVoice || null,
    previous: result.previous || result.voice,
    label: result.label,
    unchanged: Boolean(result.unchanged && !result.inFlight),
    confirmed,
  };
  if (!grokOpen) {
    body.pending = true;
    body.note = 'Model not connected yet; the voice is applied when the call connects.';
    return res.status(202).json(body);
  }
  if (!confirmed) {
    body.error = `${session.provider === 'openai' ? 'OpenAI' : 'xAI'} did not confirm voice ${result.voice}; still ${session.grokVoice || 'unknown'}`;
    return res.status(502).json(body);
  }
  res.json(body);
});

app.get('/transcript', requireBridgeAuth, (req, res) => {
  const callSid = req.query.callSid;
  if (!callSid) {
    return res.status(400).json({ error: 'callSid query parameter is required' });
  }
  const session = sessionsByCallSid.get(callSid);
  if (!session) {
    return res.status(404).json({ error: 'call not found' });
  }
  res.json({
    callSid: session.callSid,
    lines: session.transcript,
    hangupRequested: session.hangupRequested,
    hangupApproved: session.hangupApproved,
    holdMode: session.holdMode,
    style: session.style,
    voice: session.voice,
    actualVoice: session.grokVoice || null,
  });
});

/**
 * Hangup gate: only end the Twilio leg after explicit operator approval.
 * Voice model may set hangupRequested; we never auto-complete the call.
 */
app.post('/hangup', requireBridgeAuth, async (req, res) => {
  const { callSid, approve } = req.body || {};
  if (!callSid) return res.status(400).json({ error: 'callSid is required' });
  const session = sessionsByCallSid.get(callSid);
  if (!session) return res.status(404).json({ error: 'call not found' });

  // Default: approve hangup when /hangup is called (operator action)
  const approved = approve !== false;
  if (!approved) {
    return res.json({
      ok: false,
      message: 'approve must be true (or omitted) to hang up',
      hangupRequested: session.hangupRequested,
    });
  }

  session.hangupApproved = true;
  console.log(
    `[hangup] operator approved callSid=${session.callSid} (modelRequested=${session.hangupRequested})`
  );
  cleanupSession(session, { hangupTwilio: true });
  sessionsByCallSid.delete(session.callSid);
  pendingByCallSid.delete(session.callSid);
  res.json({ ok: true, callSid: session.callSid });
});


// ─── twilio-grok-voice-agent additions: inbound webhook, status callback, /calls API, persisted records ───
const fsp = fs.promises;
const pathMod = require('path');
try {
  fs.mkdirSync(CALLS_DIR, { recursive: true });
} catch (err) {
  console.error(`[records] cannot create ${CALLS_DIR}: ${err && err.message}`);
}
/** @type {Map<string, object>} */
const callRecords = new Map();
const TERMINAL_STATUSES = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);
const CALL_SID_RE = /^CA[0-9a-f]{32}$/;

function recordPath(callSid) {
  return pathMod.join(CALLS_DIR, `${callSid}.json`);
}

function callRecord(callSid) {
  if (!callSid || !CALL_SID_RE.test(callSid)) return null;
  if (callRecords.has(callSid)) return callRecords.get(callSid);
  try {
    const rec = JSON.parse(fs.readFileSync(recordPath(callSid), 'utf8'));
    callRecords.set(callSid, rec);
    return rec;
  } catch {
    return null;
  }
}

function upsertRecord(callSid, patch) {
  if (!callSid || !CALL_SID_RE.test(callSid)) return null;
  let rec = callRecord(callSid);
  if (!rec) {
    rec = { call_id: callSid, created_at: new Date().toISOString(), transcript: [] };
    callRecords.set(callSid, rec);
  }
  Object.assign(rec, patch);
  return rec;
}

/** Serialize writes per call so an older snapshot never lands after a newer one. */
const writeChains = new Map();
function writeRecord(rec) {
  const id = rec.call_id;
  const file = recordPath(id);
  const prev = writeChains.get(id) || Promise.resolve();
  const next = prev.then(() => {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    return fsp
      .writeFile(tmp, JSON.stringify(rec, null, 2))
      .then(() => fsp.rename(tmp, file))
      .catch((err) => console.error(`[records] write failed ${id}: ${err && err.message}`));
  });
  writeChains.set(id, next);
  next.then(() => {
    if (writeChains.get(id) === next) writeChains.delete(id);
  });
}

function mapRole(role) {
  if (role === 'agent' || role === 'assistant') return 'agent';
  return 'callee';
}

function persistCall(session) {
  if (!session || !session.callSid) return;
  if (session.persistTimer) {
    clearTimeout(session.persistTimer);
    session.persistTimer = null;
  }
  const rec = upsertRecord(session.callSid, {
    direction: session.direction || 'outbound',
    to: session.to || '',
    from: session.from || '',
    calleeIsOwner: Boolean(session.calleeIsOwner),
    hangup_requested: Boolean(session.hangupRequested),
    answeredBy: session.answeredBy || null,
    holdSeconds: holdSecondsTotal(session),
    holdStartedAt: session.holdStartedAt ? new Date(session.holdStartedAt).toISOString() : null,
    holdEvents: session.holdEvents || 0,
    ...(session.usage ? { usage: { ...session.usage } } : {}),
    ...(session.providerLiveSockets || session.providerSessionMs ? { provider_session_seconds: providerSessionSeconds(session) } : {}),
    transcript: (session.transcript || [])
      .map((l) => ({
        type: 'utterance',
        speaker: mapRole(l.role),
        text: l.text,
        at: new Date(l.ts).toISOString(),
      }))
      .concat(session.privateLog || [])
      .sort((a, b) => String(a.at).localeCompare(String(b.at))),
  });
  if (rec) writeRecord(rec);
}

// ─── Per-call cost: provider session time, cost object, Twilio price, CSV call log ───
const CALL_LOG_CSV = pathMod.join(DATA_DIR, 'call-log.csv');
const callLog = costLib.createCsvLog(CALL_LOG_CSV);
callLog.ensure().catch((err) => console.error(`[costs] cannot create the call log: ${err && err.code ? err.code : 'error'}`));
/** Calls whose cost is still settling (waiting for Twilio's terminal status or price). SSE stays open meanwhile. */
const costPending = new Map();
/** How long to wait for Twilio's terminal status callback after the media stream ends before estimating. */
const COST_STATUS_WAIT_MS = 15000;

/** Seconds the speech-provider socket(s) of this call have been open (closed sockets plus any still open). */
function providerSessionSeconds(session) {
  let ms = session.providerSessionMs || 0;
  const now = Date.now();
  if (session.providerLiveSockets) for (const opened of session.providerLiveSockets.values()) ms += now - opened;
  return Math.round(ms) / 1000;
}

function noteProviderSocketClosed(session, ws) {
  const live = session.providerLiveSockets;
  if (!live || !live.has(ws)) return;
  session.providerSessionMs = (session.providerSessionMs || 0) + (Date.now() - live.get(ws));
  live.delete(ws);
  const rec = callRecord(session.callSid);
  if (rec) rec.provider_session_seconds = providerSessionSeconds(session);
}

function callDurationSec(rec) {
  const d = Number(rec.duration_seconds);
  if (rec.duration_seconds != null && Number.isFinite(d) && d >= 0) return d;
  const start = Date.parse(rec.answered_at || '');
  if (!Number.isFinite(start)) return 0;
  const end = rec.ended_at ? Date.parse(rec.ended_at) : Date.now();
  return Number.isFinite(end) ? Math.max(0, Math.round((end - start) / 1000)) : 0;
}

/** Cost object for a call record, from the live session when there is one. */
function computeCallCost(rec) {
  const live = sessionsByCallSid.get(rec.call_id);
  const provider = rec.provider || (live && live.provider) || DEFAULT_PROVIDER;
  let providerSeconds = rec.provider_session_seconds != null ? Number(rec.provider_session_seconds) : null;
  if (live && (live.providerLiveSockets || live.providerSessionMs)) providerSeconds = providerSessionSeconds(live);
  return costLib.buildCost({
    provider,
    model: rec.model || (live && live.model) || providerRegistry.get(provider).model,
    usage: (live && live.usage) || rec.usage,
    providerSeconds,
    durationSec: callDurationSec(rec),
    direction: rec.direction,
    ended: TERMINAL_STATUSES.has(rec.status) || rec.stream_status === 'ended',
    twilio: rec.twilio_price || { status: 'pending' },
    cfg: PRICING,
  });
}

function writeCallLogRow(rec) {
  if (!rec || !rec.cost || rec.cost.twilio_cost_status === 'pending') return Promise.resolve();
  return callLog
    .upsert(costLib.csvRowFromRecord(rec, rec.cost, PRICING.logTimeZone))
    .catch((err) => console.error(`[costs] call log write failed callSid=${rec.call_id}: ${err && err.code ? err.code : 'error'}`));
}

/**
 * Settle a call's cost: fetch Twilio's price (bounded retry), recompute the cost object, persist the record,
 * emit the SSE `cost` event and upsert the CSV row. Never throws.
 */
async function refreshCallCost(callSid, { attempts = TWILIO_PRICE_ATTEMPTS, delayMs = TWILIO_PRICE_RETRY_MS } = {}) {
  const rec = callRecord(callSid);
  if (!rec) return null;
  let tw = rec.twilio_price || { status: 'pending' };
  if (COST_TRACKING && twilioClient) {
    const r = await costLib.fetchTwilioPrice({ client: twilioClient, callSid, attempts, delayMs });
    if (r.duration != null && rec.duration_seconds == null) rec.duration_seconds = r.duration;
    if (r.price) tw = { status: 'actual', price: r.price };
    else if (tw.status !== 'actual') {
      tw = { status: 'estimated', price: null, note: r.error ? 'Twilio price fetch failed; estimated' : 'Twilio price not final yet; estimated' };
    }
    if (r.error) console.warn(`[costs] ${r.error} callSid=${callSid}`);
  } else if (tw.status !== 'actual') {
    tw = { status: 'estimated', price: null, note: COST_TRACKING ? 'Twilio client not configured; estimated' : 'COST_TRACKING=0; estimated' };
  }
  rec.twilio_price = tw;
  rec.cost = computeCallCost(rec);
  writeRecord(rec);
  emitEvent(callSid, { type: 'cost', cost: rec.cost, ts: rec.cost.updated_at });
  await writeCallLogRow(rec);
  return rec.cost;
}

/** Twilio reported a terminal status: settle the cost in the background (never delays the webhook). */
function scheduleCostFinalize(callSid) {
  const rec = callRecord(callSid);
  if (!rec) return;
  const prev = costPending.get(callSid);
  if (prev && prev.running) return;
  if (prev && prev.timer) clearTimeout(prev.timer);
  const entry = { running: true, timer: null };
  costPending.set(callSid, entry);
  refreshCallCost(callSid)
    .catch(() => null)
    .finally(() => {
      if (costPending.get(callSid) === entry) costPending.delete(callSid);
      maybeCloseStream(callSid);
    });
}

/** The media stream ended: snapshot the cost; wait (bounded) for Twilio's terminal status before settling it. */
function noteCallEndedForCost(callSid, rec) {
  rec.cost = computeCallCost(rec);
  if (TERMINAL_STATUSES.has(rec.status) || costPending.has(callSid)) return;
  const entry = { running: false, timer: null };
  entry.timer = setTimeout(() => {
    if (costPending.get(callSid) !== entry) return;
    scheduleCostFinalize(callSid);
  }, COST_STATUS_WAIT_MS);
  if (typeof entry.timer.unref === 'function') entry.timer.unref();
  costPending.set(callSid, entry);
}

/** Run async jobs with bounded concurrency. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i;
      i += 1;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

function schedulePersist(session) {
  if (!session || session.persistTimer) return;
  session.persistTimer = setTimeout(() => {
    session.persistTimer = null;
    persistCall(session);
  }, 1500);
  if (typeof session.persistTimer.unref === 'function') session.persistTimer.unref();
}

/**
 * True when the text already introduces the agent: by name when AGENT_NAME is set ("this is Alex", "Alex here"),
 * otherwise by role ("this is Sam's assistant", "calling on behalf of …").
 */
function introducesAgent(text) {
  const s = String(text || '');
  if (!AGENT_NAME) return ROLE_INTRO_RE.test(s);
  return new RegExp(`\\b${escapeRegExp(AGENT_NAME)}\\b`, 'i').test(s);
}

/**
 * Outbound opener: the default intro, or the per-call greeting with the intro prepended if it lacks one.
 * When the owner is the callee, the default intro is the owner variant ("Hey Sam, it's ..."), never "calling on behalf of".
 */
function buildOutboundOpener(greeting, { calleeIsOwner = false } = {}) {
  const intro = calleeIsOwner ? buildOwnerOpener() : DEFAULT_OUTBOUND_GREETING;
  const g = String(greeting || '').trim();
  if (!g) return intro;
  if (introducesAgent(g)) return g;
  return `${intro} ${g}`;
}

const INBOUND_OPENER =
  String(process.env.INBOUND_GREETING || '').trim() ||
  `Hi, you've reached ${AGENT_ROLE}${AGENT_NAME ? `, this is ${AGENT_NAME}` : ''}. ` +
    `${OWNER_DISPLAY_NAME === 'the owner' ? 'They' : OWNER_FIRST_NAME} can't come to the phone right now. Can I take a message?`;

const INBOUND_INSTRUCTIONS =
  String(process.env.INBOUND_INSTRUCTIONS || '').trim() ||
  [
    `Someone has called ${OWNER_DISPLAY_NAME}'s phone number and you answered as ${AGENT_INTRO}.`,
    `${OWNER_DISPLAY_NAME} is not available. Take a message: get the caller's name, what it is about, and the best number to call back (read the number back to confirm).`,
    'Ask one thing at a time. Do not promise when or whether they will be called back, and do not schedule anything.',
    'Once you have the message, read it back in one sentence, thank them, say goodbye, and end the call.',
  ].join('\n');

/** Inbound call from OWNER_PHONE: the owner is calling their own assistant, so no "take a message" script. */
const OWNER_INBOUND_OPENER = `${buildOwnerOpener()} What can I do for you?`;
const OWNER_INBOUND_INSTRUCTIONS = [
  `${OWNER_DISPLAY_NAME} is calling you directly and you answered as ${AGENT_INTRO}.`,
  'Help with whatever they ask. Keep it short and casual. Anything you cannot do or know yourself, check with ask_assistant and relay the answer.',
  'When they are done, say goodbye and end the call.',
].join('\n');

function validateTwilioWebhook(req) {
  if (!TWILIO_AUTH_TOKEN) return false;
  const sig = req.headers['x-twilio-signature'];
  if (!sig || !PUBLIC_HOST) return false;
  const url = `https://${PUBLIC_HOST}${req.originalUrl}`;
  return twilio.validateRequest(TWILIO_AUTH_TOKEN, sig, url, req.body || {});
}

/** Inbound calls use the default provider, or xai if the default has no API key. */
function inboundProvider() {
  return providerRegistry.get(DEFAULT_PROVIDER).configured ? DEFAULT_PROVIDER : 'xai';
}

/** Twilio number Voice webhook (inbound calls). */
app.post('/twilio/voice', (req, res) => {
  try {
    if (!validateTwilioWebhook(req)) {
      console.error('[inbound] rejected: bad or missing X-Twilio-Signature');
      return res.status(403).type('text/xml').send('<Response><Reject/></Response>');
    }
    const callSid = String(req.body.CallSid || '');
    if (!CALL_SID_RE.test(callSid)) {
      return res.status(400).type('text/xml').send('<Response><Hangup/></Response>');
    }
    if (!INBOUND_CALLS_ENABLED) {
      console.log(`[inbound] rejected (INBOUND_CALLS=0) callSid=${callSid}`);
      return res.type('text/xml').send('<Response><Reject reason="busy"/></Response>');
    }
    const from = String(req.body.From || '');
    const calleeIsOwner = isOwnerPhone(from);
    const inboundGoal = calleeIsOwner ? OWNER_INBOUND_INSTRUCTIONS : INBOUND_INSTRUCTIONS;
    const inboundOpener = calleeIsOwner ? OWNER_INBOUND_OPENER : INBOUND_OPENER;
    const session = createSession({
      callSid,
      goal: inboundGoal,
      style: 'agent',
      to: String(req.body.To || ''),
      from,
      opener: inboundOpener,
      direction: 'inbound',
      provider: inboundProvider(),
      calleeIsOwner,
    });
    pendingByCallSid.set(callSid, session);
    upsertRecord(callSid, {
      direction: 'inbound',
      from,
      to: String(req.body.To || ''),
      status: 'in-progress',
      answered_at: new Date().toISOString(),
      instructions: inboundGoal,
      opener: inboundOpener,
      calleeIsOwner,
      provider: session.provider,
      model: session.model,
    });
    persistCall(session);
    const minted = mintMediaAuth(session, callSid);
    const twiml = buildConnectTwiml({
      goal: 'inbound',
      style: 'agent',
      callSid,
      timestamp: minted.timestamp,
      signature: minted.signature,
    });
    console.log(`[inbound] answering callSid=${callSid} from=${maskPhoneNumber(from)}`);
    res.type('text/xml').send(twiml);
  } catch (err) {
    logTwimlConnectError(err);
    res.status(500).type('text/xml').send(`<Response>${sayTwiml('Sorry, the assistant is unavailable.')}<Hangup/></Response>`);
  }
});

/** Twilio call status callbacks (outbound: set on calls.create; inbound: set on the number). */
app.post('/twilio/status', (req, res) => {
  if (!validateTwilioWebhook(req)) {
    console.error('[status] rejected: bad or missing X-Twilio-Signature');
    return res.status(403).end();
  }
  const callSid = String(req.body.CallSid || '');
  const status = String(req.body.CallStatus || '');
  const patch = { status };
  if (status === 'in-progress') patch.answered_at = patch.answered_at || new Date().toISOString();
  if (TERMINAL_STATUSES.has(status)) {
    const live = sessionsByCallSid.get(callSid);
    if (live) live.handoffInProgress = false;
    patch.ended_at = new Date().toISOString();
    if (req.body.CallDuration != null) patch.duration_seconds = Number(req.body.CallDuration);
  }
  const existing = callRecord(callSid);
  if (status === 'in-progress' && existing && existing.answered_at) delete patch.answered_at;
  const rec = upsertRecord(callSid, patch);
  if (rec) {
    const live = sessionsByCallSid.get(callSid);
    if (live) persistCall(live);
    else writeRecord(rec);
  }
  if (rec && TERMINAL_STATUSES.has(status)) scheduleOutcome(callSid, status);
  if (rec && TERMINAL_STATUSES.has(status)) scheduleCostFinalize(callSid);
  if (rec) emitStatus(callSid, status);
  console.log(`[status] callSid=${callSid} status=${status}`);
  res.status(204).end();
});

function publicRecord(rec) {
  const done = TERMINAL_STATUSES.has(rec.status);
  const { twilio_price, ...rest } = rec;
  const stored = rec.cost && !sessionsByCallSid.has(rec.call_id);
  return { ...rest, done, cost: stored ? rec.cost : computeCallCost(rec) };
}

app.get('/calls/:id', requireBridgeAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const live = sessionsByCallSid.get(id);
  if (live) persistCall(live);
  const rec = callRecord(id);
  if (!rec) return res.status(404).json({ error: 'call not found' });
  if (req.query.refreshCost === '1') await refreshCallCost(id, { attempts: 1, delayMs: 0 });
  res.json(publicRecord(rec));
});

app.post('/calls/:id/refresh-cost', requireBridgeAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const rec = callRecord(id);
  if (!rec) return res.status(404).json({ error: 'call not found' });
  const cost = await refreshCallCost(id, { attempts: 1, delayMs: 0 });
  res.json({ ok: true, call_id: id, cost });
});

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function validIsoDate(s) {
  if (!ISO_DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Parse ?date / ?from / ?to. Returns { ok, from, to } or { ok: false, error }. */
function parseCostFilters(q) {
  const date = q.date != null ? String(q.date) : '';
  const from = q.from != null ? String(q.from) : '';
  const to = q.to != null ? String(q.to) : '';
  for (const [name, v] of [['date', date], ['from', from], ['to', to]]) {
    if (v && !validIsoDate(v)) return { ok: false, error: `${name} must be YYYY-MM-DD` };
  }
  if (date && (from || to)) return { ok: false, error: 'use either date or from/to' };
  if (from && to && from > to) return { ok: false, error: 'from must be on or before to' };
  return { ok: true, from: date || from, to: date || to };
}

function filterCostRows(rows, f) {
  return rows.filter((r) => (!f.from || r.date >= f.from) && (!f.to || r.date <= f.to));
}

async function costRows(req) {
  const f = parseCostFilters(req.query || {});
  if (!f.ok) return f;
  let rows = filterCostRows(await callLog.readRows(), f);
  let refreshed;
  if (req.query.refresh === '1') {
    const stale = rows.filter((r) => r.twilio_cost_status !== 'actual' && callRecord(r.call_sid));
    await mapLimit(stale, 4, (r) => refreshCallCost(r.call_sid, { attempts: 1, delayMs: 0 }));
    refreshed = stale.length;
    rows = filterCostRows(await callLog.readRows(), f);
  }
  return { ok: true, rows, refreshed };
}

app.get('/costs', requireBridgeAuth, async (req, res) => {
  try {
    const r = await costRows(req);
    if (!r.ok) return res.status(400).json({ error: r.error });
    const { daily, totals } = costLib.summarizeRows(r.rows);
    const body = { currency: 'USD', calls: r.rows, daily, totals };
    if (r.refreshed !== undefined) body.refreshed = r.refreshed;
    res.json(body);
  } catch (err) {
    res.status(500).json({ error: 'cannot read the call log' });
  }
});

app.get('/costs/csv', requireBridgeAuth, async (req, res) => {
  try {
    const r = await costRows(req);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res
      .status(200)
      .set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="call-log.csv"' })
      .send(costLib.rowsToCsv(r.rows));
  } catch (err) {
    res.status(500).json({ error: 'cannot read the call log' });
  }
});

app.get('/calls', requireBridgeAuth, async (req, res) => {
  try {
    const files = (await fsp.readdir(CALLS_DIR)).filter((f) => f.endsWith('.json'));
    const limit = Math.min(Number(req.query.limit) || 20, 200);
    const recs = files
      .map((f) => callRecord(f.replace(/\.json$/, '')))
      .filter(Boolean)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, limit)
      .map((r) => {
        const { transcript, instructions, task, facts, ...rest } = publicRecord(r);
        return { ...rest, transcript_lines: (transcript || []).length };
      });
    res.json({ calls: recs });
  } catch (err) {
    res.status(500).json({ error: 'cannot list calls' });
  }
});

app.post('/calls/:id/end', requireBridgeAuth, async (req, res) => {
  const id = String(req.params.id || '');
  if (!CALL_SID_RE.test(id)) return res.status(404).json({ error: 'call not found' });
  const session = sessionsByCallSid.get(id);
  if (session) {
    session.hangupApproved = true;
    cleanupSession(session, { hangupTwilio: true });
    sessionsByCallSid.delete(id);
    pendingByCallSid.delete(id);
  } else {
    if (!callRecord(id)) return res.status(404).json({ error: 'call not found' });
    await hangupTwilioCall(id);
  }
  console.log(`[end] operator ended callSid=${id}`);
  res.json({ ok: true, call_id: id });
});


// ─── Live features: SSE stream, private notes (/say), ask_assistant (/answer) ───
/** @type {Map<string, Set<import('http').ServerResponse>>} */
const sseSubscribers = new Map();
/** @type {Map<string, {session: object, callSid: string, toolCallId: string, timer: any, done: boolean}>} */
const pendingQuestions = new Map();
/** QUESTION_TIMEOUT_MS wins; ASK_ASSISTANT_TIMEOUT_MS is the older name. Default 90 s (the webhook round trip adds latency). */
const ASK_TIMEOUT_MS = Number(process.env.QUESTION_TIMEOUT_MS || process.env.ASK_ASSISTANT_TIMEOUT_MS || 90000);
/** While an ask_assistant question is open, prompt a short "still checking" line this often (0 disables). */
const QUESTION_FILLER_MS = Number(process.env.QUESTION_FILLER_MS || 20000);
const QUESTION_FILLER_MAX = 3;
const questionWebhook = createQuestionWebhook({
  url: process.env.QUESTION_WEBHOOK_URL,
  secret: process.env.QUESTION_WEBHOOK_SECRET,
});

function notifyQuestionWebhook(session, qid, question) {
  if (!questionWebhook.enabled) return;
  try {
    flushCalleeUtterance(session);
    const rec = callRecord(session.callSid);
    const payload = buildQuestionPayload(session, {
      questionId: qid,
      question,
      publicHost: PUBLIC_HOST,
      events: rec && rec.events,
    });
    questionWebhook.send(payload).catch((err) => {
      console.warn(`[question-webhook] error qid=${qid}: ${maskPhoneNumbersInText(String((err && err.message) || err))}`);
    });
  } catch (err) {
    console.warn(`[question-webhook] build failed qid=${qid}: ${maskPhoneNumbersInText(String((err && err.message) || err))}`);
  }
}

function scheduleQuestionFiller(qid) {
  if (!(QUESTION_FILLER_MS > 0)) return;
  const q = pendingQuestions.get(qid);
  if (!q || q.done || (q.fillers || 0) >= QUESTION_FILLER_MAX) return;
  q.fillerTimer = setTimeout(() => {
    const cur = pendingQuestions.get(qid);
    if (!cur || cur.done) return;
    const session = cur.session;
    const busy = session.responseActive || session.agentSpeaking || session.userSpeaking;
    if (liveSession(session.callSid) && !busy && !session.handoffInProgress) {
      cur.fillers = (cur.fillers || 0) + 1;
      sendGrok(session, {
        type: 'response.create',
        response: {
          instructions:
            'You are still waiting for the answer to your ask_assistant question. Say one short, natural holding line such as "Still checking, bear with me" (vary the wording), then stop and wait. Do not guess the answer or commit to anything.',
        },
      });
    }
    scheduleQuestionFiller(qid);
  }, QUESTION_FILLER_MS);
  if (typeof q.fillerTimer.unref === 'function') q.fillerTimer.unref();
}
const ASK_TIMEOUT_TEXT =
  String(process.env.ASK_ASSISTANT_TIMEOUT_TEXT || '').trim() ||
  `No answer from ${OPERATOR_LABEL}; don't commit to anything, offer to call back or take a message`;
/** Timeout note when the owner is on the line: no "take a message" for them. */
const OWNER_ASK_TIMEOUT_TEXT = `No answer from ${OPERATOR_LABEL} yet; tell them briefly you could not get that right now and it will be followed up, don't guess`;

function sseWrite(res, ev) {
  try {
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  } catch {
    /* ignore */
  }
}

function emitEvent(callSid, ev) {
  const rec = callRecord(callSid);
  if (!rec) return;
  if (!Array.isArray(rec.events)) rec.events = [];
  rec.events.push(ev);
  const subs = sseSubscribers.get(callSid);
  if (subs) for (const res of subs) sseWrite(res, ev);
  const closeNow =
    ((ev.type === 'status' && ev.status === 'ended') || ev.type === 'outcome' || ev.type === 'cost') && streamDone(callSid, rec);
  if (closeNow && subs) closeSubscribers(callSid, subs);
}

/** SSE streams close once the call has ended and both its outcome and cost have settled. */
function streamDone(callSid, rec) {
  return rec.stream_status === 'ended' && !outcomePending.has(callSid) && !costPending.has(callSid);
}

function maybeCloseStream(callSid) {
  const rec = callRecord(callSid);
  const subs = sseSubscribers.get(callSid);
  if (rec && subs && streamDone(callSid, rec)) closeSubscribers(callSid, subs);
}

function closeSubscribers(callSid, subs) {
  for (const res of subs) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
  sseSubscribers.delete(callSid);
}

function mapStreamStatus(twilioStatus) {
  if (TERMINAL_STATUSES.has(twilioStatus)) return 'ended';
  if (twilioStatus === 'in-progress') return 'in_progress';
  if (['queued', 'initiated', 'ringing'].includes(twilioStatus)) return 'ringing';
  return '';
}

function emitStatus(callSid, twilioStatus) {
  const status = mapStreamStatus(twilioStatus);
  const rec = callRecord(callSid);
  if (!status || !rec) return;
  const RANK = { ringing: 1, in_progress: 2, ended: 3 };
  if ((RANK[rec.stream_status] || 0) >= RANK[status]) return;
  rec.stream_status = status;
  const ev = { type: 'status', status, ts: new Date().toISOString() };
  if (status === 'ended') {
    const live = sessionsByCallSid.get(callSid);
    if (live) failPendingQuestions(live);
    noteCallEndedForCost(callSid, rec);
    ev.cost = rec.cost;
  }
  emitEvent(callSid, ev);
  writeRecord(rec);
}

/**
 * xAI can send several "completed" transcripts for one utterance as it grows.
 * Hold the latest briefly and emit once: on a new item, when the agent starts replying, or after a short pause.
 */
const CALLEE_SETTLE_MS = Number(process.env.CALLEE_SETTLE_MS || 350);
function queueCalleeUtterance(session, text, itemId) {
  const t = String(text || '').trim();
  if (!t) return;
  const p = session.calleePending;
  const sameItem = p && (itemId ? p.itemId === itemId : t.startsWith(p.text) || p.text.startsWith(t));
  if (p && !sameItem) flushCalleeUtterance(session);
  const cur = session.calleePending || { itemId, text: '' };
  if (t.length >= cur.text.length) cur.text = t;
  clearTimeout(cur.timer);
  cur.timer = setTimeout(() => flushCalleeUtterance(session), CALLEE_SETTLE_MS);
  session.calleePending = cur;
}

function flushCalleeUtterance(session) {
  const p = session.calleePending;
  if (!p) return;
  session.calleePending = null;
  clearTimeout(p.timer);
  const last = session.lastCalleeEmit;
  if (last && last.text === p.text && Date.now() - last.at < 4000) return;
  session.lastCalleeEmit = { text: p.text, at: Date.now() };
  emitUtterance(session, 'callee', p.text);
}

function emitUtterance(session, speaker, text) {
  const t = String(text || '').trim();
  if (!t || /^\[voice ->/.test(t)) return;
  emitEvent(session.callSid, { type: 'utterance', speaker, text: t, ts: new Date().toISOString() });
}

function addPrivate(session, entry) {
  if (!session.privateLog) session.privateLog = [];
  const e = { ...entry, private: true, at: new Date().toISOString() };
  session.privateLog.push(e);
  persistCall(session);
  return e;
}

function endLiveFeatures(session) {
  flushCalleeUtterance(session);
  failPendingQuestions(session);
  if (session.holdStartedAt) endHoldEpisode(session, 'call ended');
  scheduleOutcome(session.callSid, '');
  emitStatus(session.callSid, 'completed');
}

function failPendingQuestions(session) {
  for (const [qid, q] of pendingQuestions) {
    if (q.callSid !== session.callSid || q.done) continue;
    q.done = true;
    clearTimeout(q.timer);
    clearTimeout(q.fillerTimer);
    pendingQuestions.delete(qid);
    addPrivate(session, { type: 'answer', question_id: qid, text: '(call ended before an answer)', timed_out: true });
  }
}

function liveSession(callSid) {
  const s = sessionsByCallSid.get(callSid);
  if (!s || !s.grokWs || s.grokWs.readyState !== WebSocket.OPEN) return null;
  if (!s.twilioWs) return null;
  return s;
}

function requestResponse(session) {
  if (session.responseActive) session.pendingResponseCreate = true;
  else sendGrok(session, { type: 'response.create' });
}

function resolveQuestion(qid, answerText, timedOut) {
  const q = pendingQuestions.get(qid);
  if (!q || q.done) return false;
  q.done = true;
  clearTimeout(q.timer);
  clearTimeout(q.fillerTimer);
  pendingQuestions.delete(qid);
  const session = q.session;
  addPrivate(session, { type: 'answer', question_id: qid, text: answerText, timed_out: Boolean(timedOut) });
  if (!liveSession(session.callSid)) return true;
  if (q.kind) {
    // Raised by the bridge (not the agent's tool call): pass the answer on as a private note, stay silent.
    sendGrok(session, {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: `PRIVATE NOTE from ${OPERATOR_LABEL} (internal; never read aloud): ${answerText}` }],
      },
    });
    return true;
  }
  if (q.gen !== session.grokGen) {
    // The model connection was resumed since the question; the old tool call id no longer exists.
    sendGrok(session, {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: `Answer from ${OPERATOR_LABEL} to your earlier question "${q.question}": ${answerText}` }],
      },
    });
    requestResponse(session);
    return true;
  }
  sendGrok(session, {
    type: 'conversation.item.create',
    item: {
      type: 'function_call_output',
      call_id: q.toolCallId,
      output: JSON.stringify(timedOut ? { answer: null, note: answerText } : { answer: answerText }),
    },
  });
  requestResponse(session);
  console.log(`[ask] ${timedOut ? 'timed out' : 'answered'} qid=${qid} callSid=${session.callSid}`);
  return true;
}

function handleAskAssistant(session, argsRaw, toolCallId) {
  let question = '';
  try {
    const args = typeof argsRaw === 'string' ? JSON.parse(argsRaw || '{}') : argsRaw || {};
    question = String(args.question || '').trim();
  } catch {
    /* fall through */
  }
  if (!question) question = '(the agent asked without a question)';
  const qid = `q_${crypto.randomBytes(6).toString('hex')}`;
  const q = { session, callSid: session.callSid, toolCallId, gen: session.grokGen, question: '', done: false, timer: null };
  const timeoutText = session.calleeIsOwner ? OWNER_ASK_TIMEOUT_TEXT : ASK_TIMEOUT_TEXT;
  q.timer = setTimeout(() => resolveQuestion(qid, timeoutText, true), ASK_TIMEOUT_MS);
  if (typeof q.timer.unref === 'function') q.timer.unref();
  q.question = question;
  pendingQuestions.set(qid, q);
  addPrivate(session, { type: 'question', question_id: qid, text: question });
  emitEvent(session.callSid, { type: 'question', question_id: qid, text: question, ts: new Date().toISOString() });
  console.log(`[ask] question qid=${qid} callSid=${session.callSid}`);
  notifyQuestionWebhook(session, qid, question);
  scheduleQuestionFiller(qid);
}

/**
 * A question from the bridge itself (not ask_assistant), e.g. the hold cap. Same SSE `question` event and
 * question webhook as ask_assistant; /answer passes the reply to the agent as a private note. No timeout.
 */
function raiseOperatorQuestion(session, text, kind) {
  const qid = `q_${crypto.randomBytes(6).toString('hex')}`;
  const q = { session, callSid: session.callSid, toolCallId: null, gen: session.grokGen, question: text, done: false, timer: null, kind };
  pendingQuestions.set(qid, q);
  addPrivate(session, { type: 'question', question_id: qid, text, kind });
  emitEvent(session.callSid, { type: 'question', question_id: qid, text, kind, ts: new Date().toISOString() });
  notifyQuestionWebhook(session, qid, text);
  return qid;
}

// ─── Outcome: report_outcome tool, Twilio status, post-call extraction ───
/** Calls whose outcome is still being worked out (SSE stays open until the outcome event). */
const outcomePending = new Set();
const OUTCOME_SETTLE_MS = 1500;
const NOT_CONNECTED_OUTCOMES = { 'no-answer': 'no_answer', busy: 'no_answer', canceled: 'no_answer', failed: 'failed' };

/**
 * Store an outcome on the session + record and emit the SSE `outcome` event.
 * An agent report always wins; status/extracted/missing outcomes only fill a gap.
 */
function setOutcome(callSid, outcome, { force = false } = {}) {
  const rec = callRecord(callSid);
  const live = sessionsByCallSid.get(callSid);
  const existing = (live && live.outcome) || (rec && rec.outcome);
  const keep = existing && !force && (existing.source === 'agent' || (outcome.source !== 'agent' && existing.outcome));
  if (keep) {
    outcomePending.delete(callSid);
    return existing;
  }
  const o = { ...outcome, at: new Date().toISOString() };
  if (live) live.outcome = o;
  if (rec) {
    rec.outcome = o;
    outcomePending.delete(callSid);
    const cost = rec.cost || computeCallCost(rec);
    emitEvent(callSid, { type: 'outcome', outcome: o, cost, ts: o.at });
    writeRecord(rec);
    // The CSV outcome column follows the outcome once the cost has settled.
    writeCallLogRow(rec);
  }
  return o;
}

function handleReportOutcome(session, argsRaw, toolCallId) {
  const norm = outcomeLib.normalizeOutcome(argsRaw);
  if (!norm.ok) {
    completePressDigitsTool(session, toolCallId, { ok: false, error: silentToolError(`Not recorded: ${norm.error}. Call report_outcome again with valid arguments.`) });
    requestResponse(session);
    return;
  }
  const o = { ...norm.outcome, source: 'agent' };
  if (session.answeredBy) o.answeredBy = session.answeredBy;
  setOutcome(session.callSid, o, { force: true });
  console.log(`[outcome] agent reported ${o.outcome} callSid=${session.callSid}`);
  completePressDigitsTool(session, toolCallId, { ok: true, note: 'Recorded. Now say a short thanks and goodbye. Do not mention this.' });
  requestResponse(session);
}

/** Text-model endpoint + key + model for the call's provider (falls back to the other configured one). */
function outcomeExtractor(providerId) {
  const order = providerId === 'openai' ? ['openai', 'xai'] : ['xai', 'openai'];
  for (const id of order) {
    const p = providerRegistry.providers[id];
    if (p && p.apiKey) return { provider: id, apiKey: p.apiKey, model: id === 'openai' ? OUTCOME_MODEL_OPENAI : OUTCOME_MODEL_XAI };
  }
  return null;
}

/**
 * Called when a call ends (Twilio terminal status, or the media stream closing). Idempotent.
 * Never connected -> status outcome. Otherwise, without an agent report, extract from the transcript.
 */
function scheduleOutcome(callSid, twilioStatus) {
  const rec = callRecord(callSid);
  if (!rec) return;
  const live = sessionsByCallSid.get(callSid);
  if ((live && live.outcome) || rec.outcome) return;
  const notConnected = NOT_CONNECTED_OUTCOMES[twilioStatus];
  if (notConnected) {
    setOutcome(callSid, outcomeLib.blankOutcome(notConnected, { source: 'status', status: twilioStatus }));
    return;
  }
  if (outcomePending.has(callSid)) return;
  outcomePending.add(callSid);
  const t = setTimeout(() => {
    finalizeOutcome(callSid).catch((err) => {
      setOutcome(callSid, outcomeLib.blankOutcome(null, { source: 'missing', error: String((err && err.message) || err).slice(0, 200) }));
    });
  }, OUTCOME_SETTLE_MS);
  if (typeof t.unref === 'function') t.unref();
}

async function finalizeOutcome(callSid) {
  const rec = callRecord(callSid);
  if (!rec) {
    outcomePending.delete(callSid);
    return null;
  }
  const live = sessionsByCallSid.get(callSid);
  if ((live && live.outcome) || rec.outcome) {
    outcomePending.delete(callSid);
    return rec.outcome;
  }
  const notConnected = NOT_CONNECTED_OUTCOMES[rec.status];
  if (notConnected) return setOutcome(callSid, outcomeLib.blankOutcome(notConnected, { source: 'status', status: rec.status }));
  const lines = (rec.transcript || []).filter((l) => l && l.type === 'utterance' && l.text);
  if (!lines.length) {
    const answered = Boolean(rec.answered_at) || Boolean(live && live.everConnected);
    if (!answered) return setOutcome(callSid, outcomeLib.blankOutcome('no_answer', { source: 'status', status: rec.status || '' }));
    return setOutcome(callSid, outcomeLib.blankOutcome(null, { source: 'missing', error: 'empty transcript' }));
  }
  if (!ENABLE_OUTCOME_EXTRACTION) {
    return setOutcome(callSid, outcomeLib.blankOutcome(null, { source: 'missing', error: 'outcome extraction disabled' }));
  }
  const ex = outcomeExtractor(rec.provider || (live && live.provider));
  if (!ex) return setOutcome(callSid, outcomeLib.blankOutcome(null, { source: 'missing', error: 'no provider API key for extraction' }));
  try {
    const o = await outcomeLib.extractOutcome({
      ...ex,
      transcript: lines,
      task: [rec.instructions, rec.task].filter(Boolean).join('\n'),
      fetchImpl: (...a) => globalThis.fetch(...a),
      timeoutMs: OUTCOME_TIMEOUT_MS,
    });
    console.log(`[outcome] extracted ${o.outcome} provider=${ex.provider} callSid=${callSid}`);
    const extra = rec.answeredBy ? { answeredBy: rec.answeredBy } : {};
    return setOutcome(callSid, { ...o, ...extra, source: 'extracted', model: ex.model });
  } catch (err) {
    const msg = maskPhoneNumbersInText(String((err && err.message) || err)).slice(0, 200);
    console.warn(`[outcome] extraction failed callSid=${callSid}: ${msg}`);
    return setOutcome(callSid, outcomeLib.blankOutcome(null, { source: 'missing', error: msg }));
  }
}

// ─── Answering machine detection (async AMD callback) ───
const MACHINE_END_RESULTS = new Set(['machine_end_beep', 'machine_end_silence', 'machine_end_other']);

function hangupForAmd(session, callSid) {
  if (session) {
    session.hangupApproved = true;
    cleanupSession(session, { hangupTwilio: true });
    sessionsByCallSid.delete(callSid);
    pendingByCallSid.delete(callSid);
  } else {
    hangupTwilioCall(callSid).catch(() => {});
  }
}

function sendPrivateSystemNote(session, text) {
  sendGrok(session, {
    type: 'conversation.item.create',
    item: { type: 'message', role: 'system', content: [{ type: 'input_text', text }] },
  });
}

/**
 * Apply an AMD result to a call. Exported for tests.
 * Gated: unknown calls, calls that turned AMD off (`amd:false`; records without the field count as on) and
 * ended calls are ignored without creating or changing a record. Idempotent: a repeated result is a no-op, and
 * once a hangup or voicemail message has been acted on, later results are no-ops.
 */
function applyAmdResult(callSid, answeredBy) {
  const result = String(answeredBy || '').trim().toLowerCase();
  const session = sessionsByCallSid.get(callSid) || pendingByCallSid.get(callSid) || null;
  const existing = callRecord(callSid);
  if (!existing && !session) {
    console.log(`[amd] ignored: unknown call callSid=${callSid}`);
    return { ok: true, action: 'ignored_unknown' };
  }
  const amdEnabled = session ? session.amd !== false : existing.amd !== false;
  if (!amdEnabled) {
    console.log(`[amd] ignored: AMD is off for this call callSid=${callSid}`);
    return { ok: true, action: 'ignored_amd_off' };
  }
  const ended =
    (existing && (TERMINAL_STATUSES.has(existing.status) || existing.stream_status === 'ended')) ||
    (session && (session.hangupApproved || session.autoHungUp || session.providerFailed));
  if (ended) {
    console.log(`[amd] ignored: call already ended callSid=${callSid}`);
    return { ok: true, action: 'ignored_ended' };
  }
  const acted = (session && session.amdAction) || (existing && existing.amd_action) || '';
  const previous = (session && session.answeredBy) || (existing && existing.answeredBy) || '';
  if (acted || previous === result) {
    console.log(`[amd] duplicate or late result ignored callSid=${callSid}${acted ? ` (already ${acted})` : ''}`);
    return { ok: true, action: 'duplicate' };
  }
  if (session) session.answeredBy = result;
  const rec = upsertRecord(callSid, { answeredBy: result });
  if (!rec) return { ok: false };
  emitEvent(callSid, { type: 'status', status: 'amd', answeredBy: result, ts: new Date().toISOString() });
  const mode = (session && session.onVoicemail) || (rec.on_voicemail === 'ignore' ? 'ignore' : 'leave_message');
  console.log(`[amd] ${result || '(empty)'} callSid=${callSid}${mode === 'ignore' ? ' (on_voicemail=ignore, no action)' : ''}`);
  let action = 'none';
  const markActed = (a) => {
    if (session) session.amdAction = a;
    rec.amd_action = a;
  };
  if (mode === 'ignore') {
    // Recorded and emitted above; no hangup, no note, no voicemail outcome or timers.
    action = 'ignored';
  } else if (result === 'fax') {
    markActed('hangup');
    setOutcome(callSid, outcomeLib.blankOutcome('failed', { source: 'status', answeredBy: result, summary: 'A fax machine answered.' }));
    hangupForAmd(session, callSid);
    action = 'hangup';
  } else if (MACHINE_END_RESULTS.has(result)) {
    const live = session && liveSession(callSid);
    if (mode === 'hangup' || !live) {
      markActed('hangup');
      setOutcome(callSid, outcomeLib.blankOutcome('voicemail', { source: 'status', answeredBy: result, summary: 'Reached voicemail; hung up without leaving a message.' }));
      hangupForAmd(session, callSid);
      action = 'hangup';
    } else {
      markActed('leave_message');
      const msg = session.voicemailMessage
        ? `Say exactly this message, word for word: "${session.voicemailMessage}"`
        : `Leave one short message: who you are (${AGENT_INTRO}), who you represent, why you are calling, and the callback number only if your task gives one. No sensitive details.`;
      if (session.agentSpeaking || session.responseActive) cancelGrokResponse(session, 'voicemail beep');
      session.pendingResponseCreate = false;
      session.voicemailLeaving = true;
      session.voicemailNoteAt = Date.now();
      sendPrivateSystemNote(
        session,
        `PRIVATE NOTE (internal; never read aloud): You reached voicemail and the greeting has finished. Leave your message now, once. ${msg} Then include [[HANGUP_REQUESTED]]. Do not wait for anyone to answer.`
      );
      setTimeout(() => sendGrok(session, { type: 'response.create' }), 80);
      // Backstop: hang up even if the message never finishes playing.
      clearTimeout(session.voicemailHangupTimer);
      session.voicemailHangupTimer = setTimeout(() => autoHangupNow(session, 'voicemail fallback'), 60000);
      if (typeof session.voicemailHangupTimer.unref === 'function') session.voicemailHangupTimer.unref();
      // "Requested" now; "left" only once Twilio echoes the playback mark after the message (noteVoicemailLeft).
      rec.voicemail_message = 'requested';
      setOutcome(callSid, outcomeLib.blankOutcome('voicemail', {
        source: 'status',
        answeredBy: result,
        voicemail_message: 'requested',
        summary: 'Reached voicemail; message requested.',
      }));
      action = 'leave_message';
    }
  } else if (result === 'machine_start' && session && liveSession(callSid)) {
    sendPrivateSystemNote(session, 'PRIVATE NOTE (internal; never read aloud): An answering machine picked up. Stay silent until the greeting ends; you will be told when to leave a message.');
    action = 'wait';
  }
  if (session) persistCall(session);
  else writeRecord(rec);
  return { ok: true, action };
}

/** Twilio echoed the mark after the voicemail message: it has actually played. */
function noteVoicemailLeft(session) {
  const callSid = session.callSid;
  const rec = callRecord(callSid);
  if (!rec || rec.voicemail_message === 'left') return;
  rec.voicemail_message = 'left';
  rec.voicemail_left_at = new Date().toISOString();
  const current = session.outcome || rec.outcome;
  if (current && current.source === 'status' && current.voicemail_message === 'requested') {
    setOutcome(callSid, { ...current, voicemail_message: 'left', summary: 'Reached voicemail; left a message.' }, { force: true });
  } else {
    writeRecord(rec);
  }
  emitEvent(callSid, { type: 'status', status: 'voicemail_left', ts: rec.voicemail_left_at });
  console.log(`[amd] voicemail message played callSid=${callSid}`);
}

/** Twilio async AMD callback (AsyncAmdStatusCallback on outbound calls). */
app.post('/twilio/amd', (req, res) => {
  if (!validateTwilioWebhook(req)) {
    console.error('[amd] rejected: bad or missing X-Twilio-Signature');
    return res.status(403).end();
  }
  const callSid = String(req.body.CallSid || '');
  if (!CALL_SID_RE.test(callSid)) return res.status(400).end();
  applyAmdResult(callSid, req.body.AnsweredBy);
  res.status(204).end();
});

app.get('/calls/:id/stream', requireBridgeAuth, (req, res) => {
  const id = String(req.params.id || '');
  const rec = callRecord(id);
  if (!rec) return res.status(404).json({ error: 'call not found' });
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(': connected\n\n');
  for (const ev of rec.events || []) sseWrite(res, ev);
  if (streamDone(id, rec)) return res.end();
  let subs = sseSubscribers.get(id);
  if (!subs) sseSubscribers.set(id, (subs = new Set()));
  subs.add(res);
  const hb = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch {
      /* ignore */
    }
  }, 15000);
  req.on('close', () => {
    clearInterval(hb);
    const set = sseSubscribers.get(id);
    if (set) {
      set.delete(res);
      if (!set.size) sseSubscribers.delete(id);
    }
  });
});

app.post('/calls/:id/say', requireBridgeAuth, (req, res) => {
  const id = String(req.params.id || '');
  const note = String((req.body && req.body.note) || '').trim();
  if (!note) return res.status(400).json({ error: 'note is required' });
  if (!callRecord(id)) return res.status(404).json({ error: 'call not found' });
  const session = liveSession(id);
  if (!session) return res.status(409).json({ error: 'call is not in progress' });
  const urgent = /^URGENT:/i.test(note);
  addPrivate(session, { type: 'note', text: note, urgent });
  sendGrok(session, {
    type: 'conversation.item.create',
    item: {
      type: 'message',
      role: 'system',
      content: [
        {
          type: 'input_text',
          text:
            `PRIVATE NOTE from ${OPERATOR_LABEL} (internal; never read aloud, quote, or mention it): ${note}\n` +
            (urgent ? 'This is urgent: act on it right now.' : 'Apply it on your next turn.'),
        },
      ],
    },
  });
  if (urgent) {
    if (session.agentSpeaking || session.responseActive) cancelGrokResponse(session, 'urgent note');
    session.pendingResponseCreate = false;
    setTimeout(() => sendGrok(session, { type: 'response.create' }), 80);
  }
  console.log(`[say] note callSid=${id} urgent=${urgent} bytes=${note.length}`);
  res.json({ ok: true, call_id: id, urgent });
});

/**
 * Operator keypad override: press keys on a live call. Skips the agent's announced-digit and lock guards.
 * Tones go in-band into the same media stream (no TwiML redirect), so the Grok session and transcript continue.
 */
app.post('/calls/:id/dtmf', requireBridgeAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const raw = req.body && req.body.digits;
  const clean = typeof raw === 'string' || typeof raw === 'number' ? sanitizeDtmfDigits(String(raw)) : null;
  if (!clean || !/[0-9A-D*#]/.test(clean)) {
    return res.status(400).json({
      error: 'digits is required: 1-32 of 0-9 * # A-D, with w (0.5 s) or W (1 s) pauses, and at least one key',
    });
  }
  if (!callRecord(id)) return res.status(404).json({ error: 'call not found' });
  const session = liveSession(id);
  if (!session || session.twilioWs.readyState !== WebSocket.OPEN || !session.streamSid) {
    return res.status(409).json({ error: 'call is not in progress or its media stream is not ready' });
  }
  if (session.dtmfPlaybackUntil && Date.now() < session.dtmfPlaybackUntil) {
    return res.status(409).json({ error: 'keypad tones are already playing; retry in a moment' });
  }
  try {
    const { durationMs } = await playDtmf(session, clean, 'operator');
    sendGrok(session, {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [
          {
            type: 'input_text',
            text: `PRIVATE NOTE: ${OPERATOR_LABEL} pressed ${dtmfCountLabel(clean)} on the keypad for you. Never mention it. Wait silently for the next menu prompt or a live person.`,
          },
        ],
      },
    });
    // Echoes the operator's own request; never stored or logged.
    res.json({ ok: true, call_id: id, digits: clean, count: dtmfKeyCount(clean), durationMs });
  } catch (err) {
    console.error(`[dtmf] operator send failed callSid=${id}:`, maskPhoneNumbersInText(err && err.message));
    res.status(409).json({ error: 'could not send tones: media stream not ready' });
  }
});

app.post('/calls/:id/answer', requireBridgeAuth, (req, res) => {
  const id = String(req.params.id || '');
  const { question_id: qid, answer } = req.body || {};
  if (!qid || answer == null || String(answer).trim() === '') {
    return res.status(400).json({ error: 'question_id and answer are required' });
  }
  const q = pendingQuestions.get(String(qid));
  if (!q || q.callSid !== id) {
    const rec = callRecord(id);
    const known = rec && (rec.transcript || []).some((e) => e.question_id === qid);
    return res.status(known ? 409 : 404).json({ error: known ? 'question already answered or timed out' : 'question not found' });
  }
  resolveQuestion(String(qid), String(answer).trim(), false);
  res.json({ ok: true, call_id: id, question_id: qid });
});


// ─── Handoff: bridge the live call to OWNER_PHONE ───
function handoffAllowed(session) {
  // No handoff when the owner is already the person on the line (it would dial their own number).
  return Boolean(OWNER_PHONE) && !(session && (session.allowHandoff === false || session.calleeIsOwner));
}

function xmlEscape(text) {
  return String(text || '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
}

/** <Say> with TWILIO_SAY_VOICE (attribute-escaped) and the text XML-escaped. Empty voice gives a bare <Say>. */
function sayTwiml(text, voice = TWILIO_SAY_VOICE) {
  const v = String(voice || '').trim();
  return `${v ? `<Say voice="${xmlEscape(v)}">` : '<Say>'}${xmlEscape(text)}</Say>`;
}

function emitHandoff(session, status, extra) {
  const ev = { type: 'handoff', status, ts: new Date().toISOString(), ...(extra || {}) };
  emitEvent(session.callSid, ev);
  addPrivate(session, { type: 'handoff', status, text: (extra && extra.reason) || '' });
}

/** Wait until the agent's last words have played (or 8 s), then swap the call's TwiML to <Dial> the owner. */
function startHandoff(session, reason, source) {
  if (!handoffAllowed(session)) return { ok: false, error: 'Handoff is not available on this call.' };
  if (!twilioClient || !PUBLIC_HOST) return { ok: false, error: 'Handoff is not configured.' };
  if (session.handoffInProgress) return { ok: false, error: 'A handoff is already in progress.' };
  if (!liveSession(session.callSid)) return { ok: false, error: 'The call is not live.' };
  session.handoffInProgress = true;
  session.handoffReason = String(reason || '').slice(0, 300) || 'Handoff requested';
  clearTimeout(session.autoHangupTimer);
  session.autoHangupPending = false;
  emitHandoff(session, 'dialing', { reason: session.handoffReason, source });
  console.log(`[handoff] ${source} requested callSid=${session.callSid}`);
  const startedAt = Date.now();
  const tick = () => {
    const speaking = session.responseActive || session.agentSpeaking || session.pendingPlaybackMark;
    if (speaking && Date.now() - startedAt < 8000) return setTimeout(tick, 200);
    const base = `https://${PUBLIC_HOST}`;
    const sid = encodeURIComponent(session.callSid);
    const twiml =
      `<Response><Dial callerId="${xmlEscape(TWILIO_FROM_NUMBER)}" timeout="${HANDOFF_RING_SECONDS}" answerOnBridge="true" ` +
      `action="${base}/twilio/handoff-result?callSid=${sid}" method="POST">` +
      `<Number url="${base}/twilio/whisper?callSid=${sid}" method="POST">${xmlEscape(OWNER_PHONE)}</Number></Dial></Response>`;
    twilioClient
      .calls(session.callSid)
      .update({ twiml })
      .then(() => console.log(`[handoff] dialing owner callSid=${session.callSid}`))
      .catch((err) => {
        console.error(`[handoff] update failed callSid=${session.callSid}: ${maskPhoneNumbersInText(err && err.message)}`);
        session.handoffInProgress = false;
        emitHandoff(session, 'failed', { reason: 'Twilio could not start the transfer' });
        sendGrok(session, {
          type: 'conversation.item.create',
          item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'The transfer failed. Apologise briefly and offer to take a message.' }] },
        });
        requestResponse(session);
      });
  };
  tick();
  return { ok: true };
}

/** Played to the owner before the call is bridged. */
app.post('/twilio/whisper', (req, res) => {
  if (!validateTwilioWebhook(req)) return res.status(403).type('text/xml').send('<Response><Hangup/></Response>');
  const session = sessionsByCallSid.get(String(req.query.callSid || ''));
  const reason = session ? session.handoffReason : 'a call from your assistant';
  if (session) emitHandoff(session, 'owner_answered', {});
  res.type('text/xml').send(`<Response>${sayTwiml(`Handoff from your assistant. ${reason}. Connecting you now.`)}</Response>`);
});

/** <Dial action>: the owner leg ended or never connected. */
app.post('/twilio/handoff-result', (req, res) => {
  if (!validateTwilioWebhook(req)) return res.status(403).type('text/xml').send('<Response><Hangup/></Response>');
  const callSid = String(req.query.callSid || '');
  const dialStatus = String(req.body.DialCallStatus || '');
  const session = sessionsByCallSid.get(callSid);
  console.log(`[handoff] result ${dialStatus} callSid=${callSid}`);
  if (dialStatus === 'completed' || !session) {
    if (session) {
      session.handoffInProgress = false;
      emitHandoff(session, 'completed', { duration_seconds: Number(req.body.DialCallDuration || 0) });
    }
    return res.type('text/xml').send('<Response><Hangup/></Response>');
  }
  // Owner did not pick up: bring the AI back to take a message.
  session.handoffInProgress = false;
  emitHandoff(session, 'no_answer', { dial_status: dialStatus });
  try {
    session.grokReconnects = (session.grokReconnects || 0) + 1;
    session.resumePending = true;
    session.resumeText = `${OWNER_FIRST_NAME} could not pick up. Do not repeat your opener. Tell them ${OWNER_FIRST_NAME} isn't available right now, and offer to take a message or have ${OWNER_FIRST_NAME} call them back.`;
    const minted = mintMediaAuth(session, callSid);
    res.type('text/xml').send(
      buildConnectTwiml({ goal: 'resume', style: session.style, callSid, timestamp: minted.timestamp, signature: minted.signature })
    );
  } catch (err) {
    logTwimlConnectError(err);
    res.type('text/xml').send(`<Response>${sayTwiml(`Sorry, ${OWNER_FIRST_NAME} is not available right now. Goodbye.`)}<Hangup/></Response>`);
  }
});

app.post('/calls/:id/transfer', requireBridgeAuth, (req, res) => {
  const id = String(req.params.id || '');
  if (!callRecord(id)) return res.status(404).json({ error: 'call not found' });
  const session = sessionsByCallSid.get(id);
  if (!session || !liveSession(id)) return res.status(409).json({ error: 'call is not in progress' });
  if (!handoffAllowed(session)) return res.status(409).json({ error: 'handoff not available (set OWNER_PHONE; allow_handoff not false)' });
  const reason = String((req.body && req.body.reason) || '').trim();
  sendGrok(session, {
    type: 'conversation.item.create',
    item: {
      type: 'message',
      role: 'system',
      content: [{ type: 'input_text', text: `You are handing this call to ${OWNER_DISPLAY_NAME} now. Say in one short sentence that you are connecting them and to hold on. Do not call any tool.` }],
    },
  });
  if (session.responseActive) cancelGrokResponse(session, 'operator transfer');
  setTimeout(() => sendGrok(session, { type: 'response.create' }), 80);
  setTimeout(() => {
    const r = startHandoff(session, reason || 'Handoff requested by your assistant', 'operator');
    if (!r.ok) console.log(`[handoff] operator transfer refused: ${r.error}`);
  }, 600);
  res.json({ ok: true, call_id: id, status: 'connecting' });
});

const MEDIA_WS_MAX_PAYLOAD = 64 * 1024;
const MEDIA_START_TIMEOUT_MS = 5000;
const MAX_AWAITING_MEDIA_SOCKETS = 32;
const MAX_AWAITING_MEDIA_SOCKETS_PER_CLIENT = 4;
const MAX_AWAITING_SIGNED_MEDIA_SOCKETS = 128;
const MAX_AWAITING_SIGNED_MEDIA_SOCKETS_PER_CLIENT = 8;
const MEDIA_PREBIND_TERMINATE_MS = 1000;

const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true, maxPayload: MEDIA_WS_MAX_PAYLOAD });
let awaitingMediaStarts = 0;
let awaitingSignedMediaStarts = 0;
const unauthMediaLog = { at: 0 };
const mediaRejectLog = { at: 0 };
const wsErrorLog = { at: 0 };
const upgradeSigRejectLog = { at: 0 };
const prebindKillTimers = new WeakMap();
/** @type {UnboundMediaSocket[]} */
const unboundMediaSockets = [];

/**
 * @typedef {object} UnboundMediaSocket
 * @property {import('ws')} ws
 * @property {string} clientKey
 * @property {'signed'|'unsigned'} pool
 * @property {boolean} counted
 * @property {boolean} bound
 * @property {boolean} dropped
 * @property {(code: number, reason: string) => void} drop
 */

function logAtMostOncePerSecond(bucket, emit) {
  const now = Date.now();
  if (now - bucket.at < 1000) return;
  bucket.at = now;
  emit();
}

function noteUnauthMediaClose() {
  logAtMostOncePerSecond(unauthMediaLog, () => {
    console.warn('[twilio] closed media socket before a bound start');
  });
}

function noteMediaStartRejected(error) {
  logAtMostOncePerSecond(mediaRejectLog, () => {
    console.error(`[twilio] media start rejected: ${maskPhoneNumbersInText(error)}`);
  });
}

function noteWsError(err) {
  logAtMostOncePerSecond(wsErrorLog, () => {
    console.error('[twilio] ws error:', maskPhoneNumbersInText(err && err.message));
  });
}

function noteUpgradeSignatureRejected(host, pathOnly) {
  const loggedHost = String(host == null ? '' : host).slice(0, 128);
  logAtMostOncePerSecond(upgradeSigRejectLog, () => {
    console.warn(
      `[twilio] media upgrade signature rejected host=${maskPhoneNumbersInText(loggedHost)} path=${maskPhoneNumbersInText(pathOnly)}`
    );
  });
}

function normalizeIp(addr) {
  if (!addr) return '';
  let text = String(addr).trim().toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  return text.startsWith('::ffff:') ? text.slice('::ffff:'.length) : text;
}

function expandIpv6(addr) {
  const text = normalizeIp(addr);
  if (!text || text.includes('.')) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const groups = halves.length === 1 ? head : head.concat(Array(missing).fill('0'), tail);
  if (groups.length !== 8) return null;
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => group.padStart(4, '0'));
}

/** IPv4 stays the full address. IPv6 is the /64 prefix. */
function networkKey(addr) {
  const ip = normalizeIp(addr);
  if (!ip) return 'unknown';
  if (!ip.includes(':')) return ip;
  const groups = expandIpv6(ip);
  if (!groups) return ip;
  return groups.slice(0, 4).join(':');
}

function isTrustedTunnelPeer(addr) {
  const ip = normalizeIp(addr);
  return ip === '127.0.0.1' || ip === '::1';
}

function firstHeader(value) {
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Per-client key for unbound media sockets.
 * CF-Connecting-IP is used only when the TCP peer is loopback, which is the
 * local cloudflared process. Behind that tunnel every socket is 127.0.0.1.
 * Any other peer is keyed by remote address so a client cannot spoof the header.
 * IPv6 clients share a key for the /64 prefix.
 * @param {import('http').IncomingMessage} req
 */
function mediaClientKey(req) {
  const remote = normalizeIp(req && req.socket && req.socket.remoteAddress);
  if (isTrustedTunnelPeer(remote)) {
    const raw = firstHeader(req && req.headers && req.headers['cf-connecting-ip']);
    if (typeof raw === 'string') {
      const cf = raw.split(',')[0].trim();
      if (cf && cf.length <= 64 && !/\s/.test(cf)) return `cf:${networkKey(cf)}`;
    }
  }
  return `ip:${remote ? networkKey(remote) : 'unknown'}`;
}

/**
 * A valid X-Twilio-Signature moves the socket into the signed pre-bind pool.
 * It does not exempt the socket from every cap: the signature is static for
 * the host and does not expire. No token means nothing is signed.
 * A present header that does not validate is logged (rate-limited) and the
 * socket stays in the unsigned pool.
 * @param {import('http').IncomingMessage} req
 */
function mediaUpgradeIsTwilioSigned(req) {
  if (!TWILIO_AUTH_TOKEN || !req || !req.headers) return false;
  const signature = firstHeader(req.headers['x-twilio-signature']);
  if (typeof signature !== 'string' || signature.length === 0) return false;
  const pathOnly = String(req.url || '/media-stream').split('?')[0] || '/media-stream';
  const hosts = [];
  if (PUBLIC_HOST) hosts.push(PUBLIC_HOST);
  const hostHeader = firstHeader(req.headers.host);
  if (typeof hostHeader === 'string' && hostHeader && hosts.indexOf(hostHeader) === -1) {
    hosts.push(hostHeader);
  }
  for (let i = 0; i < hosts.length; i += 1) {
    const host = hosts[i];
    const urls = [`wss://${host}${pathOnly}`, `https://${host}${pathOnly}`];
    for (let j = 0; j < urls.length; j += 1) {
      try {
        if (twilio.validateRequest(TWILIO_AUTH_TOKEN, signature, urls[j], {})) return true;
      } catch {
        /* malformed URL */
      }
    }
  }
  const loggedHost = typeof hostHeader === 'string' && hostHeader ? hostHeader : PUBLIC_HOST || '';
  noteUpgradeSignatureRejected(loggedHost, pathOnly);
  return false;
}

function forgetUnbound(entry) {
  const idx = unboundMediaSockets.indexOf(entry);
  if (idx >= 0) unboundMediaSockets.splice(idx, 1);
}

function unboundCountFor(clientKey, pool) {
  let count = 0;
  for (let i = 0; i < unboundMediaSockets.length; i += 1) {
    const entry = unboundMediaSockets[i];
    if (entry.counted && entry.pool === pool && entry.clientKey === clientKey) count += 1;
  }
  return count;
}

function poolLimit(pool, kind) {
  if (pool === 'signed' && kind === 'client') return MAX_AWAITING_SIGNED_MEDIA_SOCKETS_PER_CLIENT;
  if (pool === 'signed') return MAX_AWAITING_SIGNED_MEDIA_SOCKETS;
  if (kind === 'client') return MAX_AWAITING_MEDIA_SOCKETS_PER_CLIENT;
  return MAX_AWAITING_MEDIA_SOCKETS;
}

function poolSize(pool) {
  return pool === 'signed' ? awaitingSignedMediaStarts : awaitingMediaStarts;
}

function bumpPool(pool, delta) {
  if (pool === 'signed') awaitingSignedMediaStarts += delta;
  else awaitingMediaStarts += delta;
}

function evictOldestUnbound(pool, clientKey) {
  for (let i = 0; i < unboundMediaSockets.length; i += 1) {
    const entry = unboundMediaSockets[i];
    if (entry.pool !== pool || !entry.counted || entry.bound || entry.dropped) continue;
    if (clientKey && entry.clientKey !== clientKey) continue;
    entry.drop(1008, 'evicted');
    return true;
  }
  return false;
}

function armPrebindTerminate(ws) {
  if (prebindKillTimers.has(ws)) return;
  const timer = setTimeout(() => {
    prebindKillTimers.delete(ws);
    try {
      ws.terminate();
    } catch {
      /* already gone */
    }
  }, MEDIA_PREBIND_TERMINATE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  prebindKillTimers.set(ws, timer);
  ws.once('close', () => {
    const pending = prebindKillTimers.get(ws);
    if (pending) clearTimeout(pending);
    prebindKillTimers.delete(ws);
  });
}

function rejectPrebindSocket(ws, code, reason) {
  noteUnauthMediaClose();
  try {
    ws.close(code, reason);
  } catch {
    /* already closing */
  }
  armPrebindTerminate(ws);
}

server.on('upgrade', (req, socket, head) => {
  // Auth is not in the URL. Twilio error 31920 rejects <Stream url> query strings.
  const path = (req.url || '').split('?')[0];
  if (path === '/media-stream') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

wss.on('connection', (ws, req) => {
  // The upgrade is unauthenticated. Twilio sends one "connected" event, then "start".
  const clientKey = mediaClientKey(req);
  const exempt = mediaUpgradeIsTwilioSigned(req);
  const pool = exempt ? 'signed' : 'unsigned';
  /** @type {UnboundMediaSocket|null} */
  let entry = null;

  ws.on('error', (err) => {
    noteWsError(err);
    if (!entry || !entry.bound) armPrebindTerminate(ws);
  });

  if (unboundCountFor(clientKey, pool) >= poolLimit(pool, 'client')) {
    const evicted = pool === 'signed' && evictOldestUnbound(pool, clientKey);
    if (!evicted) {
      rejectPrebindSocket(ws, 1008, 'too many pending streams');
      return;
    }
  }
  if (poolSize(pool) >= poolLimit(pool, 'global')) {
    if (!evictOldestUnbound(pool)) {
      rejectPrebindSocket(ws, 1008, 'too many pending streams');
      return;
    }
  }

  /** @type {CallSession|null} */
  let session = null;
  let signature = '';
  let sawConnected = false;

  entry = {
    ws,
    clientKey,
    pool,
    counted: false,
    bound: false,
    dropped: false,
    drop() {},
  };

  const releaseAwaiting = () => {
    if (!entry.counted) return;
    entry.counted = false;
    bumpPool(pool, -1);
  };

  const startTimer = setTimeout(() => {
    entry.drop(1008, 'start timeout');
  }, MEDIA_START_TIMEOUT_MS);
  if (typeof startTimer.unref === 'function') startTimer.unref();

  entry.drop = (code, reason) => {
    if (entry.dropped || entry.bound) return;
    entry.dropped = true;
    clearTimeout(startTimer);
    forgetUnbound(entry);
    releaseAwaiting();
    rejectPrebindSocket(ws, code, reason);
  };

  entry.counted = true;
  bumpPool(pool, 1);
  unboundMediaSockets.push(entry);

  ws.on('message', (data) => {
    if (entry.bound) {
      handleTwilioMessage(session, data);
      return;
    }
    if (entry.dropped) return;

    let msg;
    try {
      if (!data || (typeof data !== 'string' && !Buffer.isBuffer(data))) {
        entry.drop(1008, 'start required');
        return;
      }
      const text = data.toString();
      if (!text || text.trim() === '') {
        entry.drop(1008, 'start required');
        return;
      }
      msg = JSON.parse(text);
    } catch {
      entry.drop(1008, 'start required');
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      entry.drop(1008, 'start required');
      return;
    }

    if (msg.event === 'connected') {
      if (sawConnected) {
        entry.drop(1008, 'start required');
        return;
      }
      sawConnected = true;
      return;
    }

    if (msg.event !== 'start') {
      entry.drop(1008, 'start required');
      return;
    }

    const result = applyMediaStart(ws, msg);
    if (!result.ok) {
      noteMediaStartRejected(result.error);
      entry.drop(1008, 'media auth failed');
      return;
    }

    // Goal, context, and voice stay as the operator set them at /call.
    session = result.session;
    signature = result.signature;
    entry.bound = true;
    clearTimeout(startTimer);
    forgetUnbound(entry);
    releaseAwaiting();
    pendingByCallSid.delete(session.callSid);
    claimedTokens.delete(signature);
    emitStatus(session.callSid, 'in-progress');
    console.log(
      `[twilio] bound HMAC auth to callSid=${session.callSid} streamSid=${session.streamSid} style=${session.style || 'support'}`
    );
  });

  ws.on('close', () => {
    clearTimeout(startTimer);
    forgetUnbound(entry);
    releaseAwaiting();
    if (!session) return;
    console.log('[twilio] media-stream closed');
    if (session.twilioWs === ws) session.twilioWs = null;
    if (!session.awaitingMediaRebind && !session.handoffInProgress) {
      const rec = callRecord(session.callSid);
      if (rec && !rec.ended_at) rec.ended_at = new Date().toISOString();
    }
    persistCall(session);
    if (!session.awaitingMediaRebind && !session.handoffInProgress) endLiveFeatures(session);
    if (session.awaitingMediaRebind) {
      console.log(`[dtmf] holding grok session for rebind callSid=${session.callSid}`);
      return;
    }
    if (session.grokWs) {
      try {
        session.grokWs.close();
      } catch {
        /* ignore */
      }
      session.grokWs = null;
    }
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`[server] listening on :${PORT}`);
    console.log(`[server] PUBLIC_HOST=${PUBLIC_HOST || '(not set)'}`);
    console.log(`[server] media stream wss://${PUBLIC_HOST || 'PUBLIC_HOST'}/media-stream`);
    const dp = providerRegistry.get(DEFAULT_PROVIDER);
    console.log(`[server] provider=${DEFAULT_PROVIDER} voice=${dp.voiceDefault} model=${dp.model} openai=${providerRegistry.providers.openai.configured ? 'configured' : 'unconfigured'}`);
  });
}

module.exports = {
  app,
  server,
  validateSteerRespond,
  applyOperatorSteer,
  createSession,
  generateMediaAuthSignature,
  verifyMediaAuthSignature,
  mediaAuthSecret,
  buildConnectTwiml,
  mintMediaAuth,
  authorizeMediaStart,
  applyMediaStart,
  openGrokSession,
  cleanupOrphanSessions,
  sessionsByCallSid,
  pendingByCallSid,
  readNeverConnectedTimeout,
  NEVER_CONNECTED_TIMEOUT_MS,
  SESSION_MAX_AGE_MS,
  MEDIA_WS_MAX_PAYLOAD,
  MEDIA_START_TIMEOUT_MS,
  MAX_AWAITING_MEDIA_SOCKETS,
  MAX_AWAITING_MEDIA_SOCKETS_PER_CLIENT,
  MAX_AWAITING_SIGNED_MEDIA_SOCKETS,
  MAX_AWAITING_SIGNED_MEDIA_SOCKETS_PER_CLIENT,
  MEDIA_PREBIND_TERMINATE_MS,
  mediaClientKey,
  noteUnauthMediaClose,
  maskPhoneNumber,
  maskPhoneNumbersInText,
  switchSessionVoice,
  noteGrokVoiceEcho,
  isKnownVoice,
  availableVoiceNames,
  buildInstructions,
  buildOwnerBlock,
  buildOwnerOpener,
  QUESTION_ROUTING_RULES,
  normalizePhone,
  isOwnerPhone,
  handoffAllowed,
  OWNER_INBOUND_OPENER,
  OWNER_INBOUND_INSTRUCTIONS,
  SET_VOICE_TOOL,
  XAI_VOICE,
  isE164,
  logCallError,
  logHangupError,
  logTwimlConnectError,
  logHttpUnexpectedError,
  logBodyParseError,
  logGrokSocketError,
  logGrokJsonParseError,
  logTwilioJsonParseError,
  handleTwilioMessage,
  handleGrokEvent,
  onGrokSocketOpen,
  connectOpenerEnabled,
  wss,
  stripDeliveryTags,
  stripInternalLabels,
  isStageDirectionText,
  isStageDirectionCore,
  isMostlyStageMarkup,
  stripEmbeddedStageDirections,
  isToolMessageSpeech,
  shouldSuppressAgentUtterance,
  sanitizeDtmfDigits,
  buildInBandDtmfMulaw,
  encodeMuLaw,
  looksLikeIvrMenu,
  looksLikeFreshMenuPrompt,
  extractAnnouncedDigits,
  farEndSpeechSinceLastPress,
  looksLikeHumanGreeting,
  looksLikePostPressHuman,
  buildPlayDigitsThenConnectTwiml,
  PRESS_DIGITS_TOOL,
  AGENT_NAME,
  AGENT_INTRO,
  DEFAULT_OUTBOUND_GREETING,
  buildDefaultOutboundGreeting,
  introducesAgent,
  INBOUND_OPENER,
  INBOUND_INSTRUCTIONS,
  CALLER_OPENER,
  buildOutboundOpener,
  openerAlreadySpoken,
  farEndAsksForNumberEntry,
  knownNumberEntry,
  checkAgentDtmf,
  unannouncedDtmfKeys,
  updateDtmfLockFromFarEnd,
  playDtmf,
  sendOutboundDtmf,
  handleProviderMessage,
  sendGrok,
  cancelGrokResponse,
  maybeBargeIn,
  buildSessionUpdate,
  toolsForSession,
  providerRegistry,
  DEFAULT_PROVIDER,
  resolveCallProvider,
  resolveCallModel,
  OPENAI_VOICE_SWITCH_ERROR,
  handleModelToolCall,
  upsertRecord,
  callRecord,
  buildBusinessCallRules,
  renderTaskFacts,
  validateTaskFacts,
  validateCallOptions,
  amdCreateParams,
  applyAmdResult,
  scheduleOutcome,
  finalizeOutcome,
  setOutcome,
  maybeEnterHoldMode,
  noteHoldContextFromCallee,
  endHoldEpisode,
  holdSecondsTotal,
  persistCall,
  REPORT_OUTCOME_TOOL,
  ENABLE_AMD,
  MAX_CALL_MINUTES,
  MAX_HOLD_MINUTES,
  failProvider,
  classifyProviderError,
  classifyProviderClose,
  PROVIDER_SESSION_ACK_MS,
  PROVIDER_FAILURE_LINE,
  agentAudible,
  playbackActive,
  dtmfTranscriptLabel,
  computeCallCost,
  refreshCallCost,
  scheduleCostFinalize,
  providerSessionSeconds,
  callLog,
  CALL_LOG_CSV,
  PRICING,
};

// Test seams stay off unless the shell had NODE_ENV=test before this module
// loaded. nodeEnvFromShell is that value, captured before dotenv, so
// NODE_ENV=test in .env does not export these setters.
// Refuse export when dotenv was preloaded via -r/--require/--import dotenv/config
// (in execArgv or NODE_OPTIONS); --env-file (always) in execArgv; or
// --env-file-if-exists (only when the target file exists) in execArgv.
// NODE_OPTIONS is also checked for --env-file* for defense in depth, even though
// Node rejects those flags there.
function isDotenvPreloaded() {
  function fileExists(path) {
    try {
      fs.statSync(path);
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      return true;
    }
  }
  function checkArg(arg, nextArg) {
    // --env-file (plain) always refuses. Node throws ENOENT if the file is missing,
    // so a process with --env-file=missing.env can't start.
    if (arg === '--env-file' || arg.startsWith('--env-file=')) {
      return true;
    }
    // --env-file-if-exists only refuses when the target file exists.
    // Node loads nothing when the file is absent, so it's not a preload.
    if (arg === '--env-file-if-exists') {
      if (nextArg && fileExists(nextArg)) return true;
    } else if (arg.startsWith('--env-file-if-exists=')) {
      const path = arg.slice('--env-file-if-exists='.length);
      if (path && fileExists(path)) return true;
    }
    // -r, --require, --import with dotenv/config (relative or absolute path)
    // Check both the arg itself (for combined forms) and nextArg (for space-separated forms)
    if (arg.includes('dotenv/config') || arg.includes('dotenv\\config')) {
      return true;
    }
    if ((arg === '-r' || arg === '--require' || arg === '--import') && nextArg) {
      if (nextArg.includes('dotenv/config') || nextArg.includes('dotenv\\config')) {
        return true;
      }
    }
    return false;
  }
  if (Array.isArray(process.execArgv)) {
    for (let i = 0; i < process.execArgv.length; i++) {
      const arg = process.execArgv[i];
      const next = process.execArgv[i + 1];
      if (checkArg(arg, next)) return true;
      // The token after -r/--require/--import/--env-file-if-exists is that flag's
      // value, already evaluated via nextArg, so skip it to avoid re-parsing a
      // module specifier or file path as its own flag.
      if (arg === '-r' || arg === '--require' || arg === '--import' || arg === '--env-file-if-exists') {
        i++;
      }
    }
  }
  // Node rejects --env-file and --env-file-if-exists in NODE_OPTIONS
  // ("--env-file= is not allowed in NODE_OPTIONS"), but we check anyway for defense in depth.
  const opts = nodeOptionsBeforeDotenv;
  if (typeof opts === 'string') {
    const tokens = opts.split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const next = tokens[i + 1];
      if (checkArg(token, next)) return true;
      // Same skip logic as execArgv: the next token is the flag's value.
      if (token === '-r' || token === '--require' || token === '--import' || token === '--env-file-if-exists') {
        i++;
      }
    }
  }
  return false;
}
if (nodeEnvFromShell === 'test' && !isDotenvPreloaded()) {
  module.exports.setTwilioClientForTests = setTwilioClientForTests;
  module.exports.setGrokRealtimeUrlForTests = setGrokRealtimeUrlForTests;
}
