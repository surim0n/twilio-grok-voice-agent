#!/usr/bin/env node
'use strict';

process.env.BRIDGE_API_KEY = process.env.BRIDGE_API_KEY || 'ci-test-key';
const {
  switchSessionVoice, noteGrokVoiceEcho, isKnownVoice, availableVoiceNames, buildInstructions, SET_VOICE_TOOL,
} = require('../src/server.js');

let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));

function fresh(voice, grokVoice) {
  const sent = [];
  return { session: { callSid: 'CA_test', voice, grokVoice, transcript: [] }, sent, send: (s, obj) => sent.push(obj) };
}
const updates = (sent) => sent.filter((o) => o.type === 'session.update' && o.session && o.session.voice);

(async () => {
  check(JSON.stringify(availableVoiceNames()) === JSON.stringify(['Ara', 'Eve', 'Rex', 'Sal']), 'available voices are Ara, Eve, Rex, Sal');
  check(isKnownVoice('Rex') && isKnownVoice('eve') && !isKnownVoice('Aria') && !isKnownVoice('Nova'), 'Aria/Nova are not voices');
  check(JSON.stringify(SET_VOICE_TOOL.parameters.properties.voice.enum) === JSON.stringify(['ara', 'eve', 'rex', 'sal']), 'set_voice tool only offers real voices');
  const instr = buildInstructions('Call Bob', '', 'agent', 'Hi', 'rex');
  check(/speaking voice is Rex/.test(instr) && /set_voice/.test(instr) && /never mention any other voice name/.test(instr), 'prompt names the current voice and forbids invented names');

  // Normal switch: update sent, confirmed by the echo.
  let t = fresh('eve', 'eve');
  let r = switchSessionVoice(t.session, 'rex', { announce: false, send: t.send });
  check(r.ok && !r.unchanged && updates(t.sent).length === 1 && updates(t.sent)[0].session.voice === 'rex', 'switch sends session.update voice=rex');
  noteGrokVoiceEcho(t.session, { type: 'session.updated', session: { voice: 'rex' } });
  check((await r.confirmed) === true && t.session.grokVoice === 'rex', 'echo confirms the switch');

  // Duplicate request while in flight does not resend.
  t = fresh('eve', 'eve');
  r = switchSessionVoice(t.session, 'rex', { announce: false, send: t.send });
  const dup = switchSessionVoice(t.session, 'Rex', { announce: false, send: t.send });
  check(dup.unchanged && dup.inFlight && updates(t.sent).length === 1, 'repeat "switch to Rex" while in flight is not re-sent');
  noteGrokVoiceEcho(t.session, { session: { voice: 'rex' } });
  check((await dup.confirmed) === true, 'in-flight duplicate resolves with the original');

  // The CA6798… bug: bridge thinks Rex, xAI still on Eve. /voice rex must re-send, not return unchanged.
  t = fresh('rex', 'eve');
  r = switchSessionVoice(t.session, 'rex', { announce: false, send: t.send });
  check(!r.unchanged && updates(t.sent).length === 1, 'diverged state (voice=rex, xAI=eve) re-sends the update');
  noteGrokVoiceEcho(t.session, { session: { voice: 'rex' } });
  check((await r.confirmed) === true, 'and is confirmed');

  // Truly unchanged only when xAI confirmed it.
  t = fresh('rex', 'rex');
  r = switchSessionVoice(t.session, 'rex', { announce: false, send: t.send });
  check(r.unchanged && updates(t.sent).length === 0, 'unchanged only when xAI already confirmed that voice');

  // xAI ignores an id (keeps old voice): roll back, report failure.
  t = fresh('eve', 'eve');
  r = switchSessionVoice(t.session, 'custom-clone-id', { announce: false, send: t.send });
  noteGrokVoiceEcho(t.session, { session: { voice: 'eve' } });
  const ok = await r.confirmed; // waits VOICE_CONFIRM_MS
  check(ok === false && t.session.voice === 'eve', 'unconfirmed switch reports false and rolls back to the real voice');

  if (failed) {
    console.error(`${failed} failure(s)`);
    process.exit(1);
  }
  console.log('voice switch tests passed');
  process.exit(0);
})();
