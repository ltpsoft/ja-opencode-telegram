#!/usr/bin/env node
/**
 * mode-selftest.mjs — offline + live test matrix for the runner's /mode command.
 *
 * NEVER drives the live Telegram bot (no updates are injected, no messages sent).
 *
 *  1. STATUS  — exercises the /mode status path against the live opencode server
 *               (/config/providers) and the live settings store.
 *  2. SWITCH  — for each mode alias: selectModel() through the bot's own
 *               model-selection-service (same code path /mode uses), wait for the
 *               settings.json write to flush, read it back, compare.
 *  3. ROUNDTRIP — a real `opencode run -m <provider>/<model>` prompt, 90s timeout.
 *  4. RESTORE — the operator's live selection (r9700/active.gguf) is written back at the end,
 *               then re-read from disk to prove it.
 *
 * Usage: node scripts/mode-selftest.mjs [--json out.json]
 * Exit: 0 = all checks passed, 1 = at least one failure.
 *
 * NOTE: runs in the repo with OPENCODE_TELEGRAM_RUNTIME_MODE=sources, so the bot's
 * settings store resolves settings.json to the repo root — the same file the live
 * service (WorkingDirectory=$HOME/1-Projects/ja-opencode-telegram,
 * mode=sources) uses.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const DIST = path.join(os.homedir(), '.npm-global/lib/node_modules/@grinev/opencode-telegram-bot/dist');
const SETTINGS = path.join(REPO, 'settings.json');
const SERVER = 'http://127.0.0.1:4096';
const RESTORE = { providerID: 'r9700', modelID: process.env.LOCAL_MODEL_PATH || path.join(os.homedir(), 'models/active.gguf'), variant: 'default' };
const PROMPT = 'Reply with exactly: PONG-MODE';
const TIMEOUT_MS = 90_000;

process.env.OPENCODE_TELEGRAM_RUNTIME_MODE = 'sources';

// The bot's config.js hard-requires these env vars at import time. The live unit gets
// them from EnvironmentFile=; load the same files here (never printed, never copied).
for (const envFile of [path.join(os.homedir(), '.config/opencode-telegram-bot/.env'), path.join(REPO, '.env')]) {
  if (!fs.existsSync(envFile)) continue;
  for (const line of fs.readFileSync(envFile, 'utf-8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
    if (!(k in process.env) || k === 'OPENCODE_API_URL' || k === 'OPENCODE_SERVER_VERSION') {
      process.env[k] = v;
    }
  }
}
process.env.OPENCODE_API_URL = process.env.OPENCODE_API_URL || SERVER;
process.env.OPENCODE_TELEGRAM_RUNTIME_MODE = 'sources';

const require = createRequire(import.meta.url);
const svc = require(path.join(DIST, 'app/services/model-selection-service.js'));
const store = require(path.join(DIST, 'app/stores/settings-store.js'));
// CRITICAL: the store starts with an EMPTY in-memory object; every setter writes the
// whole object back. Without loadSettings() the first selectModel() would replace
// settings.json with just {currentModel}, silently dropping the operator's session/project/pin
// settings. The live runner calls loadSettings() at boot, so the selftest must too.
await store.loadSettings();
// Write through a .bak of the pre-test settings so a crash mid-run is recoverable.
const PRE_TEST_BK = SETTINGS + '.selftest-pretest';
fs.copyFileSync(SETTINGS, PRE_TEST_BK);

// Mirrors MODE_ALIASES in grinev-runner.cjs (kept in sync manually; /mode self-test
// asserts both tables agree when the runner is loadable, see checkRunnerTable()).
const ALIASES = {
  local: { providerID: 'r9700', modelID: process.env.LOCAL_MODEL_PATH || path.join(os.homedir(), 'models/active.gguf') },
  bailian: { providerID: 'bailian', modelID: 'qwen3.8-max' },
  deepseek: { providerID: 'deepseek', modelID: 'deepseek-flash' },
  zen: { providerID: 'opencode', modelID: 'beam-free' },
  go: { providerID: 'opencode-go', modelID: 'mimo-v2.6-flash' },
  // Round-trip extras that are not switch defaults:
  'deepseek-v4-pro': { providerID: 'deepseek', modelID: 'deepseek-v4-pro', roundTripOnly: true },
};

const results = { startedAt: new Date().toISOString(), status: [], switches: [], roundtrips: [], restore: null, ok: true };
const add = (bucket, row) => { results[bucket].push(row); if (row.pass === false) results.ok = false; };

function readSettingsOnDisk() {
  return JSON.parse(fs.readFileSync(SETTINGS, 'utf-8'));
}
async function waitForDiskModel(expected, timeoutMs = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const m = readSettingsOnDisk().currentModel;
      if (m?.providerID === expected.providerID && m?.modelID === expected.modelID) return { ok: true, model: m, ms: Date.now() - t0 };
    } catch { /* mid-rename, retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { ok: false, model: readSettingsOnDisk().currentModel, ms: Date.now() - t0 };
}

function checkRunnerTable() {
  // Static assertion: every alias in this script exists in the runner with the same target.
  const src = fs.readFileSync(path.join(REPO, 'grinev-runner.cjs'), 'utf-8');
  const bad = [];
  for (const [name, m] of Object.entries(ALIASES)) {
    if (m.roundTripOnly) continue;
    if (!src.includes(`${name}: { providerID: '${m.providerID}', modelID: '${m.modelID}' }`)) bad.push(name);
  }
  return { pass: bad.length === 0, mismatched: bad };
}

async function providerStatus() {
  const t0 = Date.now();
  try {
    const resp = await fetch(SERVER + '/config/providers', { signal: AbortSignal.timeout(5000) });
    const data = await resp.json();
    const providers = (data.providers || []).map((p) => ({
      id: p.id,
      models: Object.keys(p.models || {}).length,
      local: p.id === 'r9700',
    }));
    return { reachable: true, ms: Date.now() - t0, providers };
  } catch (e) {
    return { reachable: false, ms: Date.now() - t0, error: e.message, providers: [] };
  }
}

function runPrompt(model) {
  // `opencode run -m <provider>/<model>` — real round-trip, 90s hard timeout.
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn('opencode', ['run', '-m', `${model.providerID}/${model.modelID}`, PROMPT], {
      cwd: REPO,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      const raw = (out + '\n' + err).replace(/\x1b\[[0-9;]*m/g, '').trim();
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
      const errLine = lines.find((l) => /^Error[:\s]/i.test(l) || /is unavailable|subscription is required|trains on request data/i.test(l)) || null;
      // Literal reply = the last line that is not the honcho banner / model header.
      const replyLines = lines.filter((l) => !l.includes('[honcho-plugin]') && !/^>\s/.test(l));
      const reply = replyLines.length ? replyLines[replyLines.length - 1] : '';
      const pass = !timedOut && code === 0 && !errLine && /PONG-MODE/.test(reply);
      resolve({
        provider: model.providerID,
        model: model.modelID,
        pass,
        latencyMs: Date.now() - t0,
        exitCode: code,
        timedOut,
        reply,
        errorString: errLine,
      });
    });
  });
}

(async () => {
  console.log('=== /mode selftest ===');
  console.log('settings file:', SETTINGS);
  const before = readSettingsOnDisk().currentModel;
  console.log('currentModel before:', JSON.stringify(before));

  const table = checkRunnerTable();
  add('status', { check: 'runner alias table matches selftest', pass: table.pass, mismatched: table.mismatched });

  const ps = await providerStatus();
  add('status', {
    check: '/config/providers reachable',
    pass: ps.reachable,
    ms: ps.ms,
    providers: ps.providers,
    providersListed: ps.providers.map((p) => p.id),
    expectedAllPresent: ['opencode', 'deepseek', 'opencode-go', 'bailian', 'r9700'].every((id) => ps.providers.some((p) => p.id === id)),
  });
  const stored = svc.getStoredModel();
  add('status', { check: 'getStoredModel() returns r9700/active.gguf', pass: stored.providerID === RESTORE.providerID && stored.modelID === RESTORE.modelID, stored });

  // SWITCH: exercise selectModel() — the same function /mode calls.
  for (const [name, m] of Object.entries(ALIASES)) {
    if (m.roundTripOnly) continue;
    const t0 = Date.now();
    let switched = false, errMsg = null;
    try {
      // Exactly what handleModeCommand does (minus Telegram I/O).
      svc.selectModel({ providerID: m.providerID, modelID: m.modelID, variant: 'default' });
      switched = true;
    } catch (e) { errMsg = e.message; }
    const disk = await waitForDiskModel(m);
    const inMemory = store.getCurrentModel();
    const memOk = inMemory?.providerID === m.providerID && inMemory?.modelID === m.modelID;
    add('switches', {
      mode: name,
      target: { providerID: m.providerID, modelID: m.modelID },
      pass: switched && disk.ok && memOk,
      ms: Date.now() - t0,
      diskModel: disk.model,
      diskConfirmedInMs: disk.ms,
      inMemoryModel: inMemory,
      error: errMsg,
    });
    console.log(`switch ${name.padEnd(9)} -> ${m.providerID}/${m.modelID} : ${switched && disk.ok && memOk ? 'PASS' : 'FAIL'} (disk ${disk.ms}ms)`);
  }

  // ROUNDTRIP: each provider with its default model, plus deepseek-v4-pro.
  for (const [name, m] of Object.entries(ALIASES)) {
    process.stdout.write(`roundtrip ${name} (${m.providerID}/${m.modelID}) ... `);
    const r = await runPrompt(m);
    add('roundtrips', { mode: name, ...r });
    console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.latencyMs}ms reply=${JSON.stringify(r.reply)}${r.errorString ? ' err=' + JSON.stringify(r.errorString) : ''}`);
  }

  // RESTORE the operator's live selection exactly, through the same service.
  svc.selectModel({ ...RESTORE });
  const restored = await waitForDiskModel(RESTORE);
  const memAfter = store.getCurrentModel();
  results.restore = {
    pass: restored.ok && memAfter?.providerID === RESTORE.providerID && memAfter?.modelID === RESTORE.modelID,
    diskModel: restored.model,
    inMemoryModel: memAfter,
    ms: restored.ms,
  };
  if (!results.restore.pass) results.ok = false;
  console.log('restore ->', JSON.stringify(restored.model), results.restore.pass ? 'PASS' : 'FAIL');

  results.finishedAt = new Date().toISOString();
  // Prove the settings file still carries the operator's non-model settings (loadSettings guard).
  const finalSettings = readSettingsOnDisk();
  const preserved = {
    currentProject: !!finalSettings.currentProject,
    currentSession: !!finalSettings.currentSession,
    pinnedMessageId: !!finalSettings.pinnedMessageId,
    promptQueueEnabled: finalSettings.promptQueueEnabled === true,
  };
  results.settingsPreserved = { pass: Object.values(preserved).every(Boolean), ...preserved };
  if (!results.settingsPreserved.pass) results.ok = false;
  console.log('settings preserved:', JSON.stringify(results.settingsPreserved));
  const jsonFlag = process.argv.indexOf('--json');
  if (jsonFlag > 0 && process.argv[jsonFlag + 1]) {
    fs.writeFileSync(process.argv[jsonFlag + 1], JSON.stringify(results, null, 2));
    console.log('json written:', process.argv[jsonFlag + 1]);
  }
  console.log('OVERALL:', results.ok ? 'PASS' : 'FAIL');
  process.exit(results.ok ? 0 : 1);
})().catch((e) => {
  console.error('selftest crashed:', e);
  process.exit(1);
});
