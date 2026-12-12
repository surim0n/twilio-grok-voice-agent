#!/usr/bin/env node
'use strict';

// Persona openers (AGENT_NAME set and empty), default voice, and DTMF guards (no live calls).
// Persona constants are read at module load, so the empty-AGENT_NAME case runs in a child process.
const { spawnSync } = require('child_process');

const NO_NAME_CHILD = process.env.PERSONA_TEST_CHILD === 'no-name';
process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key';
if (!NO_NAME_CHILD) {
  process.env.OWNER_NAME = 'Alex Example';
  process.env.AGENT_NAME = 'Robin';
}
delete process.env.OUTBOUND_GREETING;
delete process.env.OPERATOR_LABEL;
delete process.env.XAI_VOICE;
delete process.env.GROK_VOICE;
delete process.env.CALLER_OPENER;
delete process.env.INBOUND_GREETING;
delete process.env.INBOUND_INSTRUCTIONS;
delete process.env.OWNER_ORG;

const WebSocket = require('ws');
const srv = require('../src/server.js');

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));

// ── Child: AGENT_NAME empty (neutral persona) ──
if (NO_NAME_CHILD) {
  const owner = process.env.OWNER_NAME || '';
  const first = owner ? owner.split(/\s+/)[0] : '';
  check(srv.AGENT_NAME === '', '[no name] AGENT_NAME is empty');
  check(
    srv.DEFAULT_OUTBOUND_GREETING === `Hi there, I'm calling on behalf of ${owner || 'the owner'}.`,
    `[no name, owner=${owner || 'unset'}] neutral outbound greeting is exact`
  );
  check(
    srv.buildOutboundOpener('Quick question about my order.') === `${srv.DEFAULT_OUTBOUND_GREETING} Quick question about my order.`,
    '[no name] greeting without intro gets the neutral intro prepended'
  );
  if (first) {
    check(
      srv.buildOutboundOpener(`Hi, this is ${first}'s assistant, quick question.`) === `Hi, this is ${first}'s assistant, quick question.`,
      '[no name] greeting that already introduces the assistant is used as is'
    );
    check(
      srv.INBOUND_OPENER === `Hi, you've reached ${first}'s assistant. ${first} can't come to the phone right now. Can I take a message?`,
      '[no name] inbound opener is exact'
    );
    check(srv.CALLER_OPENER === `Hi there, this is ${first}'s assistant. Who am I speaking with?`, '[no name] caller opener is exact');
  } else {
    check(!/\bthe can't\b/.test(srv.INBOUND_OPENER), '[no name, no owner] inbound opener reads naturally');
  }
  check(srv.openerAlreadySpoken(srv.DEFAULT_OUTBOUND_GREETING), '[no name] openerAlreadySpoken matches the neutral greeting');
  check(srv.openerAlreadySpoken(srv.CALLER_OPENER), '[no name] openerAlreadySpoken matches the caller opener');
  check(!srv.openerAlreadySpoken('Thanks, I will hold.'), '[no name] openerAlreadySpoken ignores other lines');
  check(!srv.introducesAgent('Thanks, I will hold.'), '[no name] introducesAgent does not match everything');
  const prompt = srv.buildInstructions('Call the clinic', '', 'agent', srv.buildOutboundOpener(''), 'rex');
  check(!/You are ,|this is ,|undefined/.test(prompt), '[no name] agent prompt has no empty name slot');
  check(/Never claim to be human/.test(prompt) && /never say you are a robot/i.test(prompt), '[no name] identity rules kept');
  check(!/AI assistant/i.test(prompt + srv.INBOUND_INSTRUCTIONS), '[no name] no "AI assistant"');
  if (failed) {
    console.error(`\n${failed} no-name persona check(s) failed`);
    process.exit(1);
  }
  process.exit(0);
}

// ── Pure greeting builder ──
const b = srv.buildDefaultOutboundGreeting;
check(b({ agentName: 'Robin', ownerName: 'Alex Example' }) === "Hi there, this is Robin, Alex's assistant.", 'builder: name + owner');
check(b({ agentName: 'Robin' }) === 'Hi there, this is Robin.', 'builder: name, no owner');
check(b({ ownerName: 'Alex Example' }) === "Hi there, I'm calling on behalf of Alex Example.", 'builder: no name, owner');
check(b({}) === "Hi there, I'm calling on behalf of the owner.", 'builder: no name, no owner');
check(b({ override: ' Hello from the desk. ', agentName: 'Robin', ownerName: 'Alex' }) === 'Hello from the desk.', 'builder: OUTBOUND_GREETING verbatim');

// ── Persona (AGENT_NAME=Robin, OWNER_NAME=Alex Example) ──
check(srv.DEFAULT_OUTBOUND_GREETING === "Hi there, this is Robin, Alex's assistant.", 'default outbound greeting is exact');
check(srv.buildOutboundOpener('') === srv.DEFAULT_OUTBOUND_GREETING, 'no greeting -> default intro');
check(
  srv.buildOutboundOpener("I'm calling about the booking for Friday.") ===
    "Hi there, this is Robin, Alex's assistant. I'm calling about the booking for Friday.",
  'greeting without intro gets the intro prepended'
);
check(
  srv.buildOutboundOpener("Hey, it's Robin from Alex's office, quick question.") === "Hey, it's Robin from Alex's office, quick question.",
  'greeting that already introduces the agent is used as is'
);
check(
  srv.INBOUND_OPENER === "Hi, you've reached Alex's assistant, this is Robin. Alex can't come to the phone right now. Can I take a message?",
  'inbound opener introduces the agent by name'
);
check(srv.openerAlreadySpoken("Hi there, this is Robin, Alex's assistant. Who am I speaking with?"), 'openerAlreadySpoken matches the named opener');
check(!srv.openerAlreadySpoken('Thanks, I will hold.'), 'openerAlreadySpoken ignores other lines');

const texts = {
  outbound: srv.buildOutboundOpener(''),
  outboundGreeting: srv.buildOutboundOpener('Quick question about my order.'),
  inbound: srv.INBOUND_OPENER,
  inboundInstructions: srv.INBOUND_INSTRUCTIONS,
  caller: srv.CALLER_OPENER,
  agentPrompt: srv.buildInstructions('Call the clinic', '', 'agent', srv.buildOutboundOpener(''), 'rex'),
  supportPrompt: srv.buildInstructions('Call the clinic', '', 'support', '', 'rex'),
  customPrompt: srv.buildInstructions('Call the clinic', '', 'custom', '', 'rex'),
  restaurantPrompt: srv.buildInstructions('Book a table', '', 'restaurant-book', '', 'rex'),
};
for (const [k, v] of Object.entries(texts)) {
  check(!/AI assistant/i.test(v), `${k} has no "AI assistant"`);
}
check(/Robin, Alex's assistant/.test(texts.agentPrompt) && /Never claim to be human/.test(texts.agentPrompt), 'agent prompt: named agent, never claims to be human');
check(/never say you are a robot/i.test(texts.agentPrompt) && /sincerely asks/.test(texts.agentPrompt), 'agent prompt: robot deflection rule');
check(/Phone menus and hold queues/.test(texts.agentPrompt) && /stay completely silent and wait/i.test(texts.agentPrompt), 'agent prompt: menu + hold rules');
check(/Never share or commit to prices, bookings, payments/.test(texts.agentPrompt), 'agent prompt: personal-details rule');
check(/do not say that opener to it/.test(texts.agentPrompt), 'agent prompt: opener held for menus/voicemail');
check(/speaking voice is Rex/.test(srv.buildInstructions('x', '', 'agent', 'Hi', undefined)), 'default voice is rex');

// ── AGENT_NAME empty, in child processes (with and without OWNER_NAME) ──
for (const ownerName of ['Alex Example', '']) {
  const env = { ...process.env, PERSONA_TEST_CHILD: 'no-name', AGENT_NAME: '' };
  if (ownerName) env.OWNER_NAME = ownerName; else delete env.OWNER_NAME;
  const r = spawnSync(process.execPath, [__filename], { env, encoding: 'utf8' });
  process.stdout.write(r.stdout || '');
  process.stderr.write(r.stderr || '');
  check(r.status === 0, `no-name persona checks pass (owner=${ownerName || 'unset'})`);
}

// ── DTMF guards ──
function sess(lines, extra = {}) {
  return {
    callSid: 'CA_test',
    goal: 'Call the insurer. Policy number: AB-123-456-789. Date of birth 1985-03-07.',
    context: '',
    privateLog: [],
    transcript: lines.map((t) => ({ role: t[0], text: t[1], ts: Date.now() })),
    dtmfLocked: false,
    dtmfLockedReason: '',
    dtmfLockTranscriptMark: 0,
    lastDtmfSentAt: 0,
    ...extra,
  };
}

let s = sess([['them', 'For claims, press 2. For billing, press 3.']]);
check(srv.checkAgentDtmf(s, '2').ok, 'announced key 2 allowed');
check(!srv.checkAgentDtmf(s, '5').ok, 'unannounced key 5 rejected on a press-N menu');
check(!srv.checkAgentDtmf(s, '123456789#').ok, 'number rejected when the menu did not ask to enter one');

s = sess([['them', 'Please enter your 9 digit policy number, followed by the pound key.']]);
check(srv.farEndAsksForNumberEntry(s.transcript[0].text), 'detects number-entry prompt');
check(srv.checkAgentDtmf(s, '123456789#').ok, 'known policy number + # allowed on entry prompt');
check(srv.checkAgentDtmf(s, '123456789').ok, 'known policy number without terminator allowed');
check(!srv.checkAgentDtmf(s, '987654321#').ok, 'invented number rejected');
check(/ask_assistant/.test(srv.checkAgentDtmf(s, '987654321#').error), 'invented number error points to ask_assistant');
check(!srv.checkAgentDtmf(s, '12A#').ok, 'letters rejected in number entry');

s = sess([['them', 'Please enter your account number.']]);
check(!srv.checkAgentDtmf(s, '55501234').ok, 'number not yet known is rejected');
s.privateLog.push({ type: 'answer', text: 'Account is 555-01234', timed_out: false });
check(srv.checkAgentDtmf(s, '55501234').ok, 'number from an /answer reply allowed');
s = sess([['them', 'Enter your PIN.']]);
s.privateLog.push({ type: 'note', text: 'PIN 4321' });
check(srv.checkAgentDtmf(s, '4321#').ok, 'number from a /say note allowed');
s = sess([['them', "If you know your party's extension, dial it now."]], { goal: 'Ask for extension 204.' });
check(srv.checkAgentDtmf(s, '204').ok, 'known extension allowed');

// Lock: after a press, the next menu level unlocks; a person keeps it locked.
s = sess([['them', 'For claims, press 2.'], ['agent', '[DTMF sent 2]']], { lastDtmfSentAt: Date.now(), dtmfLocked: true, dtmfLockedReason: 'press', dtmfLockTranscriptMark: 2 });
check(!srv.checkAgentDtmf(s, '2').ok, 'locked right after a press');
s.transcript.push({ role: 'them', text: 'For auto claims press 1. For home claims press 2.', ts: Date.now() });
srv.updateDtmfLockFromFarEnd(s, s.transcript[2].text, 2);
check(!s.dtmfLocked, 'next menu level unlocks');
check(srv.checkAgentDtmf(s, '1').ok && !srv.checkAgentDtmf(s, '3').ok, 'only keys from the new menu are allowed');

s = sess([['them', 'For claims, press 2.'], ['agent', '[DTMF sent 2]']], { lastDtmfSentAt: Date.now(), dtmfLocked: true, dtmfLockedReason: 'press', dtmfLockTranscriptMark: 2 });
s.transcript.push({ role: 'them', text: 'Please enter your policy number followed by pound.', ts: Date.now() });
srv.updateDtmfLockFromFarEnd(s, s.transcript[2].text, 2);
check(!s.dtmfLocked && srv.checkAgentDtmf(s, '123456789#').ok, 'number-entry prompt after a press unlocks and allows the known number');

s = sess([['them', 'For claims, press 2.'], ['agent', '[DTMF sent 2]']], { lastDtmfSentAt: Date.now(), dtmfLocked: true, dtmfLockedReason: 'press', dtmfLockTranscriptMark: 2 });
s.transcript.push({ role: 'them', text: 'Hello, claims department, how can I help you?', ts: Date.now() });
srv.updateDtmfLockFromFarEnd(s, s.transcript[2].text, 2);
check(s.dtmfLocked && s.dtmfLockedReason === 'human', 'a person after a press locks the keypad');

// ── Shared send core (fake media socket) ──
(async () => {
  const frames = [];
  const fakeWs = { readyState: WebSocket.OPEN, send: (m) => frames.push(JSON.parse(m)) };
  const live = sess([['them', 'Hello, how can I help you?']], {
    twilioWs: fakeWs,
    streamSid: 'MZ_test',
    dtmfLocked: true,
    dtmfLockedReason: 'human',
    transcript: [],
  });
  const r = await srv.playDtmf(live, '1w#', 'operator');
  const media = frames.filter((f) => f.event === 'media');
  check(media.length > 0 && media.every((f) => f.streamSid === 'MZ_test'), 'operator tones are written into the same media stream');
  check(r.durationMs > 700, 'durationMs includes the w pause');
  check(live.transcript.some((l) => l.text === '[DTMF: 2 digits, sent by operator]'), 'transcript marks the operator press by key count only');
  check(!live.transcript.some((l) => /1w#|DTMF sent 1/.test(l.text)), 'transcript never holds the operator digits');
  check(live.dtmfLockedReason === 'human', 'operator press keeps the human lock for the agent');
  check(live.dtmfPlaybackUntil > 0, 'agent audio is suppressed during playback');

  const notReady = sess([], { twilioWs: null, streamSid: '' });
  let threw = false;
  try { await srv.playDtmf(notReady, '1', 'operator'); } catch { threw = true; }
  check(threw, 'playDtmf throws when the media stream is not ready');

  if (failed) {
    console.error(`\n${failed} persona/dtmf check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ persona + DTMF checks passed');
  process.exit(0);
})();
