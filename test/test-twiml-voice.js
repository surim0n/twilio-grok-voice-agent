#!/usr/bin/env node
'use strict';
/**
 * TwiML <Say> voice (TWILIO_SAY_VOICE) on the handoff whisper and the fallbacks, and identity wording in prompts.
 * The parent spawns one child per voice setting, since env is read once at startup.
 */
const { spawnSync } = require('child_process');
const http = require('http');
const path = require('path');

const MODE = process.env.TWIML_VOICE_TEST_MODE;

if (!MODE) {
  let failed = 0;
  for (const mode of ['default', 'override', 'empty']) {
    const env = { ...process.env, TWIML_VOICE_TEST_MODE: mode, NODE_ENV: 'test' };
    const r = spawnSync(process.execPath, [__filename], { env, encoding: 'utf8', cwd: path.join(__dirname, '..') });
    process.stdout.write(r.stdout || '');
    process.stderr.write((r.stderr || '').split('\n').filter((l) => /FAIL/.test(l)).join('\n'));
    if (r.status !== 0) {
      failed++;
      console.error(`FAIL mode ${mode} exited ${r.status}`);
    }
  }
  if (failed) process.exit(1);
  console.log('twiml voice tests passed');
  process.exit(0);
}

// Child. No BRIDGE_API_KEY so media HMAC cannot be minted: the Connect TwiML throws and the <Say> fallbacks run.
delete process.env.BRIDGE_API_KEY;
delete process.env.MEDIA_STREAM_SECRET;
process.env.ALLOW_UNAUTHENTICATED_OPERATOR = '1';
process.env.OWNER_NAME = 'Alex Example';
process.env.AGENT_NAME = 'Robin';
process.env.OWNER_PHONE = '+15005550001';
process.env.XAI_API_KEY = 'xai-test-not-a-real-key';
process.env.PUBLIC_HOST = 'bridge.example.test';
process.env.TWILIO_AUTH_TOKEN = 'test-auth-token-not-real';
process.env.TWILIO_FROM_NUMBER = '+15005550006';
process.env.INBOUND_CALLS = '1';
delete process.env.SKIP_AI_DISCLOSURE;
delete process.env.INBOUND_GREETING;
delete process.env.INBOUND_INSTRUCTIONS;
delete process.env.OUTBOUND_GREETING;
if (MODE === 'default') delete process.env.TWILIO_SAY_VOICE;
else if (MODE === 'override') process.env.TWILIO_SAY_VOICE = 'Polly.Joanna-Neural';
else process.env.TWILIO_SAY_VOICE = '';

const twilio = require('twilio');
const srv = require('../src/server.js');

let failed = 0;
function check(cond, msg) {
  if (cond) console.log(`ok   [${MODE}] ${msg}`);
  else {
    failed++;
    console.error(`FAIL [${MODE}] ${msg}`);
  }
}

const SAY_OPEN = { default: '<Say voice="Polly.Matthew-Neural">', override: '<Say voice="Polly.Joanna-Neural">', empty: '<Say>' }[MODE];

function post(port, urlPath, params) {
  const body = new URLSearchParams(params).toString();
  const sig = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, `https://${process.env.PUBLIC_HOST}${urlPath}`, params);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1', port, method: 'POST', path: urlPath,
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body), 'x-twilio-signature': sig },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode, raw }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function promptChecks() {
  const styles = ['agent', 'support', 'custom', 'restaurant-book'];
  for (const style of styles) {
    for (const calleeIsOwner of [false, true]) {
      for (const provider of ['xai', 'openai']) {
        const opener = style === 'agent' ? srv.buildOutboundOpener('') : '';
        const p = srv.buildInstructions('Check the order', '', style, opener, undefined, provider, calleeIsOwner);
        const tag = `${style}/${provider}/${calleeIsOwner ? 'owner' : 'non-owner'}`;
        const disclose = p.split('\n').filter((l) => !/\b(never|do not|don't|not)\b/i.test(l)).filter((l) =>
          /(disclose|tell them|say|mention|state|explain|admit|confirm)[^.\n]{0,40}\b(you are|you're|being) an? (AI|bot|robot|virtual|digital|automated)/i.test(l) ||
          /\b(disclose|admit|confirm)\b[^.\n]{0,40}\b(AI|bot|robot|automated)\b/i.test(l));
        check(disclose.length === 0, `${tag}: no instruction to disclose being an AI${disclose.length ? `: ${disclose[0]}` : ''}`);
        check(!/don't deny it/i.test(p), `${tag}: no "don't deny it" line`);
        check(/Never say or hint that you are an AI/.test(p) && /Do not use the words "AI" or "automated" about yourself/.test(p), `${tag}: never-say-AI rule present`);
        check(/Do not lie about what you are/.test(p) && /do not lie/.test(p), `${tag}: do-not-lie rule present`);
        check(!/AI assistant/i.test(p), `${tag}: no "AI assistant"`);
      }
    }
  }
  for (const [k, v] of Object.entries({ INBOUND_INSTRUCTIONS: srv.INBOUND_INSTRUCTIONS, OWNER_INBOUND_INSTRUCTIONS: srv.OWNER_INBOUND_INSTRUCTIONS })) {
    check(!/\bAI\b/.test(String(v || '')), `${k} has no "AI"`);
  }
}

(async () => {
  if (MODE === 'default') promptChecks();

  const { server } = srv;
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  try {
    // Handoff whisper with a live session; reason has XML special characters.
    const sid = `CA${'c'.repeat(32)}`;
    const session = srv.createSession({ callSid: sid, goal: 'x', style: 'agent', to: '+15005550002', provider: 'xai' });
    session.handoffReason = 'Billing <question> & "refund"';
    srv.sessionsByCallSid.set(sid, session);
    const w = await post(port, `/twilio/whisper?callSid=${sid}`, {});
    console.log(`     [${MODE}] whisper: ${w.raw}`);
    check(w.status === 200, 'whisper 200');
    check(w.raw === `<Response>${SAY_OPEN}Handoff from your assistant. Billing &lt;question&gt; &amp; &quot;refund&quot;. Connecting you now.</Say></Response>`, 'whisper TwiML exact (voice + escaped reason)');
    check(!/\bAI\b/.test(w.raw), 'whisper has no "AI"');

    const w2 = await post(port, `/twilio/whisper?callSid=${`CA${'d'.repeat(32)}`}`, {});
    check(w2.raw.startsWith(`<Response>${SAY_OPEN}`) && !/\bAI\b/.test(w2.raw), 'whisper without a session: voice set, no "AI"');

    // Inbound: Connect TwiML cannot be built -> unavailable fallback.
    const inSid = `CA${'e'.repeat(32)}`;
    const ib = await post(port, '/twilio/voice', { CallSid: inSid, From: '+15005550003', To: '+15005550006' });
    console.log(`     [${MODE}] inbound fallback: ${ib.raw}`);
    check(ib.status === 500 && ib.raw === `<Response>${SAY_OPEN}Sorry, the assistant is unavailable.</Say><Hangup/></Response>`, 'inbound unavailable fallback TwiML exact');

    // Owner did not answer the handoff and the resume TwiML cannot be built -> owner-unavailable fallback.
    const hr = await post(port, `/twilio/handoff-result?callSid=${sid}`, { DialCallStatus: 'no-answer' });
    console.log(`     [${MODE}] owner-unavailable fallback: ${hr.raw}`);
    check(hr.raw === `<Response>${SAY_OPEN}Sorry, Alex is not available right now. Goodbye.</Say><Hangup/></Response>`, 'owner-unavailable fallback TwiML exact');
  } finally {
    server.close();
  }
  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
