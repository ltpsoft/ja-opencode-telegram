#!/usr/bin/env node
// Test: a completed assistant message that carries an `error` and NO text must
// surface as a Telegram-facing session error (bridge-surface-model-errors).
//
// Regression it guards: opencode serve finishes a failed run as
// message.updated{info.error, time.completed} with zero text parts. Before the
// patch the aggregator only called onCompleteCallback when finalText.length > 0,
// so the chat stayed silent while the server logged ModelUnavailableError
// (observed 2026-11-10 22:49:31 / 22:53:27 AWST).
//
// Run: node scripts/test-session-error-surface.mjs
//      node scripts/test-session-error-surface.mjs --file /path/to/summary-aggregation-manager.js

// The dist config module demands the bot env at import time. Load the same files
// systemd passes to the service, without echoing any value.
import fs from 'node:fs';
import os from 'node:os';
for (const envFile of [
  `${os.homedir()}/.config/opencode-telegram-bot/.env`,
  `${os.homedir()}/.config/opencode-telegram-bot/opencode-api-key.env`,
  `${os.homedir()}/1-Projects/ja-opencode-telegram/.env`,
]) {
  try {
    for (const line of fs.readFileSync(envFile, 'utf-8').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq <= 0) continue;
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      const k = t.slice(0, eq).trim();
      if (!(k in process.env)) process.env[k] = v;
    }
  } catch { /* file optional */ }
}

const MANAGER_PATH = process.argv.includes('--file')
  ? process.argv[process.argv.indexOf('--file') + 1]
  : `${os.homedir()}/.npm-global/lib/node_modules/@grinev/opencode-telegram-bot/dist/app/managers/summary-aggregation-manager.js`;
const { SummaryAggregator } = await import(MANAGER_PATH);
// The live bot loads settings at startup; the test must do the same or the
// "pinned model" fallback has nothing to read.
const settingsStore = await import(
  MANAGER_PATH.replace('/app/managers/summary-aggregation-manager.js', '/app/stores/settings-store.js'),
);
await settingsStore.loadSettings();

const SESSION = 'ses_error_surface_test';
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) failures++;
};

async function run() {
  const agg = new SummaryAggregator();
  agg.currentSessionId = SESSION;
  agg.typingIndicatorEnabled = false;
  agg.bot = null;
  agg.chatId = null;

  const captured = { errors: [], completes: [] };
  agg.onSessionErrorCallback = (sessionId, message) => captured.errors.push({ sessionId, message });
  agg.onCompleteCallback = (sessionId, messageID, text) => captured.completes.push({ sessionId, messageID, text });

  // 1. The real-world failing shape: ModelUnavailableError, no text parts.
  agg.handleMessageUpdated({
    type: 'message.updated',
    properties: {
      info: {
        id: 'msg_test_unavailable',
        sessionID: SESSION,
        role: 'assistant',
        providerID: 'r9700',
        modelID: process.env.LOCAL_MODEL_PATH || `${os.homedir()}/models/active.gguf`,
        error: {
          name: 'ModelUnavailableError',
          data: { message: `Model unavailable: r9700/${process.env.LOCAL_MODEL_PATH || `${os.homedir()}/models/active.gguf`}` },
        },
        time: { created: 1, completed: 2 },
      },
    },
  });

  // 2. A provider auth error (different shape: name only).
  agg.handleMessageUpdated({
    type: 'message.updated',
    properties: {
      info: {
        id: 'msg_test_auth',
        sessionID: SESSION,
        role: 'assistant',
        providerID: 'deepseek',
        modelID: 'deepseek-flash',
        error: { name: 'ProviderAuthError' },
        time: { created: 3, completed: 4 },
      },
    },
  });

  // 3. A normal completion with text must NOT be reported as an error.
  agg.onCompleteCallback = (sessionId, messageID, text) => captured.completes.push({ sessionId, messageID, text });
  agg.getCombinedMessageText = () => 'normal answer';
  agg.handleMessageUpdated({
    type: 'message.updated',
    properties: {
      info: {
        id: 'msg_test_ok',
        sessionID: SESSION,
        role: 'assistant',
        providerID: 'bailian',
        modelID: 'qwen3.8-max',
        time: { created: 5, completed: 6 },
      },
    },
  });

  // 4. The live serve shape for a bad model: severity-free "Unknown error" envelope.
  //    Must still reach the chat, and must carry the pinned model id.
  agg.handleSessionError({
    type: 'session.error',
    properties: {
      sessionID: SESSION,
      error: { name: 'UnknownError', data: { message: 'Unknown error' } },
    },
  });

  await new Promise((r) => setTimeout(r, 250));

  check('no-text error -> onSessionError fired once per failing message', captured.errors.length === 3,
    `got ${captured.errors.length}`);
  check('error message carries provider/model + cause',
    /\[r9700\/\/home\/ubuntu\/models\/active\.gguf\]/.test(captured.errors[0]?.message || '') &&
    /Model unavailable/.test(captured.errors[0]?.message || ''),
    captured.errors[0]?.message || '(none)');
  check('error for a different provider is attributed correctly',
    /\[deepseek\/deepseek-flash\]/.test(captured.errors[1]?.message || ''),
    captured.errors[1]?.message || '(none)');
  check('error is delivered for the active session', captured.errors.every((e) => e.sessionId === SESSION));
  check('successful completion still goes through onComplete and is not an error',
    captured.completes.length === 1 && captured.completes[0]?.text === 'normal answer' &&
    captured.errors.length === 3,
    `completes=${captured.completes.length}`);
  check('bare "Unknown error" envelope gains the pinned model id',
    /Unknown error \(model .*\)/.test(captured.errors[2]?.message || ''),
    captured.errors[2]?.message || '(none)');

  console.log(failures === 0 ? '\nRESULT: PASS (6/6)' : `\nRESULT: FAIL (${failures} failed)`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('TEST CRASHED:', err);
  process.exit(2);
});
