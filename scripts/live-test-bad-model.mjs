#!/usr/bin/env node
// LIVE test for bridge-surface-model-errors: make the bot's own session fail with a
// deliberately bad provider/model id and confirm the bridge now SENDS an error message
// to Telegram instead of staying silent.
//
// It posts straight to opencode serve (same endpoints the bridge uses), so no fake
// Telegram update is needed. It prints the message id it produced and leaves restoring
// the session model to the caller (see --restore).
//
// Usage:
//   node scripts/live-test-bad-model.mjs            # fire the failing prompt
//   node scripts/live-test-bad-model.mjs --restore  # put the session back on the live model
//
// The bridge must be running with the error-surface patch loaded (restart it first).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = 'http://127.0.0.1:4096';
const SETTINGS = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'settings.json');
const RESTORE = process.argv.includes('--restore');
const GOOD = { providerID: 'r9700', modelID: process.env.LOCAL_MODEL_PATH || path.join(os.homedir(), 'models/active.gguf') };

const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf-8'));
const sessionID = settings?.currentSession?.id;
const directory = settings?.currentSession?.directory || '/';
if (!sessionID) {
  console.error('No currentSession.id in settings.json — aborting.');
  process.exit(2);
}

const headers = { 'Content-Type': 'application/json', 'x-opencode-directory': directory };

async function promptAsync(model, text) {
  const body = {
    model,
    agent: 'build',
    parts: [{ type: 'text', text }],
  };
  const res = await fetch(`${BASE}/session/${encodeURIComponent(sessionID)}/prompt_async`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  return { status: res.status, raw: raw.slice(0, 400) };
}

if (RESTORE) {
  const out = await promptAsync(GOOD, 'SELFTEST restore — session model back to the local R9700 model. Reply with OK.');
  console.log('restore ->', out.status, out.raw);
  process.exit(out.status < 300 ? 0 : 1);
}

console.log(`session=${sessionID} directory=${directory}`);
const out = await promptAsync(
  { providerID: 'selftest-bogus', modelID: 'no-such-model' },
  '[SELFTEST 00:5x AWST] Deliberate bad-model error test by the overnight runner — ignore this message.',
);
console.log('bad-model prompt ->', out.status, out.raw);
console.log('\nNow watch the bridge journal for:');
console.log('  [Aggregator] Completed assistant message carries an error (no text): ... [selftest-bogus/no-such-model] ...');
console.log('and the Telegram chat for: 🔴 OpenCode returned an error: [selftest-bogus/no-such-model] Model unavailable: ...');
console.log('Then run with --restore.');
