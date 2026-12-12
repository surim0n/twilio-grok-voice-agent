#!/usr/bin/env node
'use strict';

// Public-repo hygiene: tracked files must not contain private (RFC 1918) IPv4 addresses, home-directory paths, or
// phone numbers other than placeholders (555, zero runs, 1234567890). Patterns are built from parts so this file never matches itself.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
let failed = 0;
const fail = (m) => { console.error(`  ✗ ${m}`); failed += 1; };
const pass = (m) => console.log(`  ✓ ${m}`);

function trackedFiles() {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString().split('\0').filter(Boolean);
  } catch {
    // No git (e.g. a source tarball): walk the tree.
    const out = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (['node_modules', '.git', 'data'].includes(e.name)) continue;
        const rel = path.join(dir, e.name);
        if (e.isDirectory()) walk(rel);
        else out.push(rel);
      }
    };
    walk('');
    return out;
  }
}

const SKIP = new Set(['package-lock.json']);
const oct = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const PRIVATE_IP = new RegExp(
  `(?<![\\d.])(?:${['1' + '0', oct, oct, oct].join('\\.')}|${['19' + '2', '16' + '8', oct, oct].join('\\.')}|${['17' + '2', '(?:1[6-9]|2\\d|3[01])', oct, oct].join('\\.')})(?![\\d.])`,
  'g'
);
const HOME_PATH = new RegExp(['/', 'Users', '/[A-Za-z0-9._-]+'].join(''), 'g');
// NANP numbers (optional +1, common separators) and other E.164 numbers.
const PHONE = /(?<![\w.])(?:\+?1[ .-]?)?\(?([2-9]\d{2})\)?[ .-]?(\d{3})[ .-]?(\d{4})(?![\w])|\+(?!1)\d{9,14}(?!\d)/g;

/** Placeholders: a 555 exchange, a run of five zeros, or a 0123456789 / 1234567890 sequence. */
function isPlaceholderPhone(m) {
  const d = m.replace(/\D/g, '');
  return /555/.test(d) || /00000/.test(d) || /1234567890|0123456789/.test(d);
}

// Self-check of the patterns on synthetic input.
const sample = ['10', '1', '2', '3'].join('.') + ' ' + ['192', '168', '0', '5'].join('.') + ' ' + ['172', '20', '1', '1'].join('.');
if ((sample.match(PRIVATE_IP) || []).length !== 3) fail('private IP pattern self-check');
if ((['8', '8', '8', '8'].join('.').match(PRIVATE_IP) || []).length) fail('public IP must not match');
if (!['+1', '416', '867', '5309'].join('').match(PHONE) || isPlaceholderPhone(['+1', '416', '867', '5309'].join(''))) fail('phone pattern self-check');
if (!isPlaceholderPhone('+15555550123')) fail('555 placeholder self-check');

const files = trackedFiles().filter((f) => !SKIP.has(path.basename(f)));
const hits = [];
for (const rel of files) {
  let text;
  try {
    const buf = fs.readFileSync(path.join(root, rel));
    if (buf.includes(0)) continue; // binary
    text = buf.toString('utf8');
  } catch {
    continue;
  }
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const m of line.match(PRIVATE_IP) || []) hits.push(`${rel}:${i + 1} private IP ${m}`);
    for (const m of line.match(HOME_PATH) || []) hits.push(`${rel}:${i + 1} home path ${m}`);
    for (const m of line.match(PHONE) || []) {
      if (!isPlaceholderPhone(m)) hits.push(`${rel}:${i + 1} phone number ${m}`);
    }
  });
}
if (hits.length) {
  for (const h of hits.slice(0, 50)) fail(h);
} else {
  pass(`${files.length} tracked files: no private IPs, home paths, or non-placeholder phone numbers`);
}

if (failed) {
  console.error(`\n${failed} hygiene check(s) failed`);
  process.exit(1);
}
console.log('\n✓ repo hygiene');
