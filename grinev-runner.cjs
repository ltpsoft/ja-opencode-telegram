#!/usr/bin/env node
/**
 * ja-opencode-telegram — custom polling bot for OpenCode via Telegram
 * Uses raw https.request for getUpdates (avoids grammy v1 409 race condition)
 * Keeps all grinev bot message handlers, middleware, and services intact
 *
 * Run: node --dns-result-order=ipv4first ja-opencode-telegram.cjs
 */
'use strict';

const https = require('https');
const os = require('os');
const path = require('path');
const fs = require('fs');

// ── Load environment (ALWAYS from .env file, overriding system env) ─────
// System env may have another bot token set globally — we MUST use
// our own .env token to avoid 409 conflicts from two bots on same token.
const ENV_PATH = path.join(__dirname, '.env');
if (fs.existsSync(ENV_PATH)) {
    for (const line of fs.readFileSync(ENV_PATH, 'utf-8').split('\n')) {
        const t = line.trim();
        if (t && !t.startsWith('#')) {
            const eq = t.indexOf('=');
            if (eq > 0) {
                let v = t.slice(eq + 1).trim();
                if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"')))
                    v = v.slice(1, -1);
                process.env[t.slice(0, eq).trim()] = v;
            }
        }
    }
}

process.env.TELEGRAM_FORCE_IPV4 = 'true';
process.env.OPENCODE_AUTO_RESTART_ENABLED = 'false';

const DIST = path.join(os.homedir(), '.npm-global/lib/node_modules/@grinev/opencode-telegram-bot/dist');
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

if (!BOT_TOKEN) {
    console.error('[FATAL] TELEGRAM_BOT_TOKEN not set');
    process.exit(1);
}

// ── Shared IPv4 agent (single agent for all Telegram requests) ────────
const sharedAgent = new https.Agent({
    family: 4,
    keepAlive: true,
    keepAliveMsecs: 60000,
});

// ── Raw Telegram API helper (bypasses grammy entirely for polling) ────
function tgApiCall(method, payload) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify(payload);
        const opts = {
            hostname: 'api.telegram.org',
            path: '/bot' + BOT_TOKEN + '/' + method,
            method: 'POST',
            agent: sharedAgent,
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
        };
        const req = https.request(opts, (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(new Error('JSON parse error: ' + data.slice(0, 200)));
                }
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

// ── Graceful shutdown ─────────────────────────────────────────────────
let shuttingDown = false;
let appContainer = null;
let heartbeatTimer = null;
let opencodeProcess = null;

// ── Prompt queueing (queue messages that arrive while agent is busy) ────
// When a text prompt is sent while the agent session is running a task, instead of
// replying "already running", we store it and auto-submit it once the agent goes idle.
const queuedPrompts = [];      // [{chatId, text, ts, notifyMsgId}]
let queuedFlushTimer = null;
let queuedBusyCheck = null;

const OPENCODE_HTTP = 'http://127.0.0.1:4096';

async function isSessionBusy() {
    // Ask OpenCode server which sessions are currently streaming/active.
    // The /session list does NOT carry a status field; real busy state lives in
    // /session/status?directory=... -> { [sessionId]: { type: "busy"|"idle"|... } }.
    try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2500);
        // Resolve the current session + its directory from the runtime settings
        // (same store grinev's settings-store uses), defaulting to "/".
        let dir = '/', sessionId = null;
        try {
            const st = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf-8'));
            if (st && st.currentSession) {
                if (st.currentSession.directory) dir = st.currentSession.directory;
                if (st.currentSession.id) sessionId = st.currentSession.id;
            }
        } catch (e) { /* settings unreadable — fall back to directory "/" */ }
        const resp = await fetch(OPENCODE_HTTP + '/session/status?directory=' + encodeURIComponent(dir), { signal: ctrl.signal });
        clearTimeout(t);
        if (!resp.ok) return false;
        const statuses = await resp.json(); // { [sessionId]: { type } }
        if (!statuses || typeof statuses !== 'object') return false;
        const busy = (st) => st && (st.type === 'busy' || st.type === 'streaming' || st.type === 'running' || st.type === 'pending');
        if (sessionId && statuses[sessionId]) return busy(statuses[sessionId]);
        return Object.values(statuses).some(busy);
    } catch (e) {
        return false; // server unreachable — assume not busy
    }
}

function sendQueuedAck(bot, chatId, text, position) {
    // Send a lightweight "queued" reply so the user knows it's accepted
    const short = text.length > 60 ? text.slice(0, 57) + '...' : text;
    const suffix = position > 1 ? ` (position ${position} in queue)` : '';
    bot.api.sendMessage(chatId,
        `⏳ Agent is busy — your message is queued${suffix}.\n\n"${short}"\n\nIt will be sent automatically when the current task finishes.`)
        .catch(() => {});
}

async function flushQueuedPrompts(bot) {
    if (queuedFlushTimer) return; // already flushing
    queuedFlushTimer = true;
    try {
        while (queuedPrompts.length > 0 && !(await isSessionBusy())) {
            const item = queuedPrompts.shift();
            if (!item || !bot) continue;
            console.log('[QUEUE] Dispatching queued prompt: ' + (item.text || '').slice(0, 60));
            // Acknowledge dispatch
            bot.api.sendMessage(item.chatId, '▶️ Running your queued message now:')
                .catch(() => {});
            // Replay the message through the bot's normal update handling.
            // We simulate a Telegram message update so all middleware/handlers apply.
            const fakeUpdate = {
                update_id: Date.now() | 0,
                message: {
                    message_id: Math.floor(Math.random() * 1e9),
                    from: { id: item.userId || 0, is_bot: false, first_name: 'Queued' },
                    chat: { id: item.chatId, type: 'private', first_name: 'Queued' },
                    date: Math.floor(Date.now() / 1000),
                    text: item.text,
                },
            };
            try {
                await bot.handleUpdates([fakeUpdate]);
            } catch (e) {
                console.error('[QUEUE] Error dispatching queued prompt:', e.message);
            }
            await new Promise((r) => setTimeout(r, 1500));
        }
    } finally {
        queuedFlushTimer = null;
    }
}

function scheduleQueueFlush(bot) {
    if (queuedFlushTimer) return;
    // Poll the server every 5s until queue empties
    queuedBusyCheck = setInterval(() => {
        if (queuedPrompts.length === 0) {
            clearInterval(queuedBusyCheck);
            queuedBusyCheck = null;
            return;
        }
        flushQueuedPrompts(bot).catch((e) => console.error('[QUEUE] flush error:', e.message));
    }, 5000);
}

function enqueuePrompt(bot, ctx) {
    const chatId = ctx.chat?.id;
    const text = (ctx.message?.text || '').trim();
    const userId = ctx.from?.id;
    if (chatId === undefined || !text) return;
    queuedPrompts.push({ chatId, text, userId, ts: Date.now() });
    console.log('[QUEUE] Enqueued prompt (busy): ' + text.slice(0, 60) + ' — queue size ' + queuedPrompts.length);
    sendQueuedAck(bot, chatId, text, queuedPrompts.length);
    scheduleQueueFlush(bot);
}

function wrapPromptQueueing(bot) {
    const originalHandle = bot.handleUpdates.bind(bot);
    bot.handleUpdates = async (updates) => {
        // First, intercept any text prompts that arrive while the agent is busy.
        const busy = await isSessionBusy();
        const replay = [];
        for (const u of updates || []) {
            const text = u.message?.text;
            const isCommand = typeof text === 'string' && text.trim().startsWith('/');
            // Queue only plain text prompts while busy (not commands like /status, /abort, /detach)
            if (busy && typeof text === 'string' && text.trim() && !isCommand) {
                enqueuePrompt(bot, { chat: { id: u.message.chat.id }, message: { text }, from: { id: u.message.from?.id } });
            } else {
                replay.push(u);
            }
        }
        if (replay.length > 0) {
            await originalHandle(replay);
        }
    };
}

// ── /mode — one-command provider switch ──────────────────────────────
// Intercepts `/mode` updates before grammy sees them (the bot has no /mode command,
// and grammy's default handler dispatches each update on the next tick, so returning
// early from handleUpdates is enough to suppress the bot's handlers for that update).
//
// The switch itself goes through the SAME code path the bot's /model inline menu uses:
// model-selection-service.selectModel() -> settings-store.setCurrentModel() -> the live
// in-memory settings object + an atomic settings.json write. A hand-rolled settings.json
// write would be invisible to the running process; this is not.
const MODE_DEFAULT_MODEL = 'r9700';
const MODE_ALIASES = {
    local: { providerID: 'r9700', modelID: process.env.LOCAL_MODEL_PATH || '/home/you/models/active.gguf' },
    bailian: { providerID: 'bailian', modelID: 'qwen3.8-max' },
    deepseek: { providerID: 'deepseek', modelID: 'deepseek-flash' },
    zen: { providerID: 'opencode', modelID: 'beam-free' },
    go: { providerID: 'opencode-go', modelID: 'mimo-v2.6-flash' },
};
// Extra accepted spellings -> canonical mode name.
const MODE_ALIAS_SPELLINGS = {
    r9700: 'local', 'opencode': 'zen', 'opencode-go': 'go', 'bailian/qwen': 'bailian',
};
const MODE_HELP = [
    'Modes: local | bailian | deepseek | zen | go',
    'Usage: /mode <mode>  (or /mode to see status)',
].join('\n');

function parseModeArg(raw) {
    const arg = String(raw || '').trim().toLowerCase();
    if (!arg) return { kind: 'status' };
    const name = MODE_ALIAS_SPELLINGS[arg] || arg;
    if (MODE_ALIASES[name]) return { kind: 'switch', name, model: MODE_ALIASES[name] };
    // Full provider id (e.g. `/mode opencode-go` handled above only as 'go'); accept any
    // provider id as a mode and use that provider's default from the alias table, else
    // its first listed model.
    return { kind: 'switch-by-provider', name: arg };
}

async function fetchProviderSummary() {
    // Read /config/providers directly: cheap, no model-catalog warm-up wait, and the
    // runner only needs provider ids + model counts for the status line.
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    try {
        const resp = await fetch(OPENCODE_HTTP + '/config/providers', { signal: ctrl.signal });
        if (!resp.ok) return { ok: false, error: 'HTTP ' + resp.status, providers: [] };
        const data = await resp.json();
        const providers = (data.providers || []).map((p) => ({
            id: p.id,
            name: p.name || p.id,
            modelCount: Object.keys(p.models || {}).length,
            modelIDs: Object.keys(p.models || {}),
            local: p.id === 'r9700',
        }));
        return { ok: true, providers };
    } catch (e) {
        return { ok: false, error: e.message, providers: [] };
    } finally {
        clearTimeout(t);
    }
}

async function abortAllSessions() {
    // Same pre-switch abort the runner does for `model:` callbacks, so a running turn
    // does not keep streaming from the old provider after the switch.
    // Uses fetch (not http.request(url, ...)) so there is no URL-string signature trap.
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2500);
    try {
        const resp = await fetch(OPENCODE_HTTP + '/session', { signal: ctrl.signal });
        clearTimeout(t);
        if (!resp.ok) return;
        const sessions = await resp.json();
        const list = Array.isArray(sessions) ? sessions : [];
        await Promise.all(list.map(async (s) => {
            try {
                await fetch(OPENCODE_HTTP + '/session/' + encodeURIComponent(s.id) + '/abort', {
                    method: 'POST', signal: AbortSignal.timeout(2500),
                });
            } catch (e) { /* best effort */ }
        }));
    } catch (e) {
        clearTimeout(t);
    }
}

function resolveModeTarget(parsed, providerSummary) {
    // Returns { model } or { error }.
    if (parsed.kind === 'switch') return { model: parsed.model };
    const provider = providerSummary.providers.find((p) => p.id === parsed.name);
    if (!provider) return { error: 'Unknown mode: ' + parsed.name };
    const alias = provider.id === 'r9700'
        ? MODE_ALIASES.local
        : Object.values(MODE_ALIASES).find((m) => m.providerID === provider.id);
    if (alias && provider.modelIDs.includes(alias.modelID)) {
        return { model: { providerID: provider.id, modelID: alias.modelID } };
    }
    if (provider.modelIDs.length === 0) return { error: 'Provider ' + provider.id + ' lists no models' };
    return { model: { providerID: provider.id, modelID: provider.modelIDs[0] } };
}

async function handleModeCommand(bot, ctx, deps) {
    const chatId = ctx.chat.id;
    const reply = (text) => bot.api.sendMessage(chatId, text, { disable_web_page_preview: true });
    const parsed = parseModeArg(ctx.match ? ctx.match[1] : '');

    const providerSummary = await fetchProviderSummary();

    if (parsed.kind === 'status') {
        let current = { providerID: 'unknown', modelID: 'unknown' };
        try {
            const { getStoredModel } = require(path.join(DIST, 'app/services/model-selection-service.js'));
            current = getStoredModel();
        } catch (e) { /* fall through to unknown */ }
        const lines = ['Mode: ' + current.providerID + '/' + current.modelID];
        const defaultMode = Object.keys(MODE_ALIASES).find((k) =>
            MODE_ALIASES[k].providerID === current.providerID && MODE_ALIASES[k].modelID === current.modelID);
        if (defaultMode) lines[0] += ' (' + defaultMode + ')';
        lines.push('');
        if (!providerSummary.ok) {
            lines.push('Providers: unreachable (' + providerSummary.error + ')');
        } else {
            const counts = new Map(providerSummary.providers.map((p) => [p.id, p]));
            for (const mode of Object.keys(MODE_ALIASES)) {
                const m = MODE_ALIASES[mode];
                const p = counts.get(m.providerID);
                const mark = current.providerID === m.providerID ? '*' : ' ';
                if (!p) {
                    lines.push(mark + mode + ': ' + m.providerID + ' — not listed');
                } else {
                    lines.push(mark + mode + ': ' + m.providerID + ' (' + p.modelCount + ' models)' +
                        (m.providerID === 'r9700' ? ' [local]' : '') + ' → ' + m.modelID);
                }
            }
        }
        await reply(lines.join('\n'));
        return;
    }

    const target = resolveModeTarget(parsed, providerSummary);
    if (target.error) {
        await reply(target.error + '\n\n' + MODE_HELP);
        return;
    }

    try {
        await abortAllSessions();
        const { selectModel } = require(path.join(DIST, 'app/services/model-selection-service.js'));
        const model = { providerID: target.model.providerID, modelID: target.model.modelID, variant: 'default' };
        selectModel(model);
        // Mirror the menu flow's UI side-effects when deps are available.
        try {
            if (deps && deps.keyboardManager && chatId) {
                deps.keyboardManager.initialize(bot.api, chatId);
                deps.keyboardManager.updateModel(model);
                if (deps.pinnedMessageManager) await deps.pinnedMessageManager.refreshContextLimit();
            }
        } catch (e) {
            console.warn('[MODE] UI side-effect warning: ' + e.message);
        }
        console.log('[MODE] Switched to ' + model.providerID + '/' + model.modelID);
        await reply('✅ Mode → ' + model.providerID + '/' + model.modelID);
    } catch (e) {
        console.error('[MODE] Switch failed: ' + e.message);
        await reply('❌ Switch failed: ' + e.message);
    }
}

function wrapModeCommand(bot, getDeps) {
    const originalHandle = bot.handleUpdates.bind(bot);
    bot.handleUpdates = async (updates) => {
        const passthrough = [];
        const modeJobs = [];
        for (const u of updates || []) {
            const text = u.message?.text;
            const isMode = typeof text === 'string' && /^\/mode(@\w+)?(\s[\s\S]*)?$/.test(text.trim());
            if (!isMode) { passthrough.push(u); continue; }
            const ctx = {
                chat: u.message.chat,
                from: u.message.from,
                message: u.message,
                match: [text.trim(), text.trim().replace(/^\/mode(@\w+)?\s*/, '')],
            };
            const deps = getDeps ? getDeps() : null;
            // Fire and forget: Telegram replies go out when the promise settles.
            modeJobs.push(handleModeCommand(bot, ctx, deps).catch((e) =>
                console.error('[MODE] handler error:', e.message)));
            console.log('[MODE] Intercepted ' + text.trim().slice(0, 60));
        }
        if (passthrough.length > 0) await originalHandle(passthrough);
        if (modeJobs.length > 0) await Promise.all(modeJobs);
    };
}

// ── Ensure OpenCode server is running ────────────────────────────────
async function ensureOpencodeServer() {
    // Check if already running on port 4096
    try {
        const resp = await fetch('http://localhost:4096/health', { signal: AbortSignal.timeout(2000) });
        if (resp.ok) {
            console.log('[OPENCODE] Already running');
            return;
        }
    } catch (e) { /* not running */ }

    console.log('[OPENCODE] Starting server...');
    const { spawn } = require('child_process');
    opencodeProcess = spawn('opencode', ['serve', '--port', '4096', '--print-logs'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
    });

    opencodeProcess.stdout.on('data', (d) => {
        const line = d.toString().trim();
        if (line) console.log('[OPENCODE]', line);
    });
    opencodeProcess.stderr.on('data', (d) => {
        const line = d.toString().trim();
        if (line) console.log('[OPENCODE]', line);
    });
    opencodeProcess.on('exit', (code) => {
        console.log('[OPENCODE] Process exited (code=' + code + ')');
        opencodeProcess = null;
        if (!shuttingDown) {
            // Restart on crash
            console.log('[OPENCODE] Restarting in 3s...');
            setTimeout(ensureOpencodeServer, 3000);
        }
    });

    // Wait for server to be ready
    for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 1000));
        try {
            const resp = await fetch('http://localhost:4096/health', { signal: AbortSignal.timeout(1000) });
            if (resp.ok) {
                console.log('[OPENCODE] Server ready on port 4096');
                return;
            }
        } catch (e) { /* still starting */ }
    }
    console.warn('[OPENCODE] Server did not become ready within 30s');
}

async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[SHUTDOWN] ${reason} — cleaning up...`);
    if (appContainer && typeof appContainer.cleanupProcess === 'function') {
        try { appContainer.cleanupProcess('runner_shutdown_' + reason); } catch (e) { /* ignore */ }
    }
    if (opencodeProcess) {
        console.log('[SHUTDOWN] Stopping OpenCode server...');
        opencodeProcess.kill('SIGTERM');
        opencodeProcess = null;
    }
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
    console.log('[SHUTDOWN] Done');
    process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
    console.error('[UNCAUGHT]', err.message);
    shutdown('uncaughtException');
});

// ── Main ──────────────────────────────────────────────────────────────
async function main() {
    console.log('[START] ' + new Date().toISOString());

    // 1. Load grinev bot modules
    const grinevIndex = require(path.join(DIST, 'bot/index.js'));
    const { initializeLogger } = require(path.join(DIST, 'utils/logger.js'));
    const { config } = require(path.join(DIST, 'config.js'));
    const { loadSettings } = require(path.join(DIST, 'app/stores/settings-store.js'));
    const { reconcileStoredModelSelection } = require(path.join(DIST, 'app/services/model-selection-service.js'));
    const { registerOpenCodeReadyRefreshHandler, notifyOpencodeReadyIfHealthy } = require(path.join(DIST, 'opencode/ready-refresh.js'));
    const { createAppContainer } = require(path.join(DIST, 'app/bootstrap/app-container.js'));

    // 2. Initialize logging
    await initializeLogger();
    console.log('[INIT] Logger initialized');

    // 3. App container (0.26.x API) + load settings and services
    appContainer = createAppContainer();
    try {
        await loadSettings();
        await reconcileStoredModelSelection();
        registerOpenCodeReadyRefreshHandler(appContainer);
        console.log('[INIT] Services loaded');
    } catch (e) {
        console.warn('[INIT] Non-critical service error:', e.message);
    }

    // 4. Create the grinev bot (handlers, middleware, composer)
    const bot = grinevIndex.createBot(appContainer);
    await bot.init();
    console.log('[BOT] @' + bot.botInfo.username + ' (id=' + bot.botInfo.id + ')');

    // 4.4 Enable /mode (must be wrapped BEFORE queueing so /mode never gets queued as text)
    try {
        wrapModeCommand(bot, () => appContainer);
        console.log('[MODE] /mode command enabled');
    } catch (e) {
        console.warn('[MODE] Could not enable /mode:', e.message);
    }

    // 4.5 Enable prompt queueing (queue prompts sent while busy)
    try {
        wrapPromptQueueing(bot);
        console.log('[QUEUE] Prompt queueing enabled');
    } catch (e) {
        console.warn('[QUEUE] Could not enable queueing:', e.message);
    }

    // 5. Initialize scheduled task runtime
    try {
        await appContainer.scheduledTaskRuntime.initialize(bot, {});
        console.log('[INIT] Scheduled task runtime initialized');
    } catch (e) {
        console.warn('[INIT] Scheduled task runtime warning:', e.message);
    }

    // 6. Start OpenCode server
    await ensureOpencodeServer();

    // 6.5 Notify the ready lifecycle like the official start-bot-app.js does: this runs
    // the followed-session restore + event subscription at boot instead of waiting for
    // the first Telegram message. (grinev-steer path A: v2 needs it wired at startup.)
    try {
        const readyOk = await notifyOpencodeReadyIfHealthy('runner_startup', appContainer);
        console.log('[READY] OpenCode ready notification: ' + (readyOk ? 'healthy' : 'unavailable'));
    } catch (e) {
        console.warn('[READY] notifyOpencodeReadyIfHealthy failed:', e.message);
    }

    // 7. Heartbeat (every 60s)
    let hbCount = 0;
    heartbeatTimer = setInterval(() => {
        hbCount++;
        if (hbCount % 2 === 0) {
            console.log('[HEARTBEAT] #' + hbCount + ' — alive at ' + new Date().toISOString());
        }
    }, 30000);

    // 7. Pre-drain any pending updates (prevents grammy's stop() race condition)
    console.log('[DRAIN] Checking for pending updates...');
    let offset = 0;
    let drained = await tgApiCall('getUpdates', { offset: 0, timeout: 2, limit: 100, allowed_updates: [] });
    while (drained.ok && drained.result && drained.result.length > 0) {
        offset = drained.result[drained.result.length - 1].update_id + 1;
        console.log('[DRAIN] Consumed ' + drained.result.length + ' pending updates, offset=' + offset);
        drained = await tgApiCall('getUpdates', { offset, timeout: 2, limit: 100, allowed_updates: [] });
    }
    console.log('[DRAIN] Complete — offset=' + offset);

    // 8. Polling loop
    const POLL_TIMEOUT = 30; // seconds
    const POLL_LIMIT = 100;
    let pollCount = 0;
    let lastUpdateTime = Date.now();
    let consecutiveErrors = 0;

    console.log('[POLL] Starting polling loop (timeout=' + POLL_TIMEOUT + 's)...');

    while (!shuttingDown) {
        pollCount++;

        try {
            const result = await tgApiCall('getUpdates', {
                offset,
                timeout: POLL_TIMEOUT,
                limit: POLL_LIMIT,
                allowed_updates: [],
            });

            if (!result.ok) {
                // 409 conflict — log and continue (offset unchanged)
                if (result.error_code === 409) {
                    console.log('[409] Poll #' + pollCount + ' — ' + (result.description || 'conflict'));
                    consecutiveErrors++;
                    if (consecutiveErrors > 100) {
                        console.warn('[409] Too many consecutive 409s, sleeping 5s...');
                        await new Promise(r => setTimeout(r, 5000));
                        consecutiveErrors = 0;
                    }
                    continue;
                }

                // Other error
                console.error('[ERR] Poll #' + pollCount + ' — ' + result.error_code + ': ' + (result.description || 'unknown'));
                consecutiveErrors++;
                if (consecutiveErrors > 10) {
                    console.error('[ERR] Too many errors, sleeping 10s...');
                    await new Promise(r => setTimeout(r, 10000));
                    consecutiveErrors = 0;
                }
                continue;
            }

            // Success — reset error counter
            consecutiveErrors = 0;

            const updates = result.result || [];
            if (updates.length > 0) {
                // Update offset
                offset = updates[updates.length - 1].update_id + 1;
                lastUpdateTime = Date.now();

                // Pre-process: auto-abort session before model changes
                let hasModelAction = false;
                for (const u of updates) {
                    if (u.callback_query?.data?.startsWith('model:')) {
                        hasModelAction = true;
                        break;
                    }
                }
                if (hasModelAction) {
                    const http = require('http');
                    http.get('http://127.0.0.1:4096/session', { timeout: 2000 }, (res) => {
                        let data = '';
                        res.on('data', c => data += c);
                        res.on('end', () => {
                            try {
                                const ss = JSON.parse(data);
                                for (const s of ss) {
                                    const r = http.request('POST', 'http://127.0.0.1:4096/session/' + encodeURIComponent(s.id) + '/abort', { timeout: 2000 });
                                    r.end();
                                }
                            } catch (e) {}
                        });
                    }).on('error', () => {});
                }

                // Process through grammy's middleware
                console.log('[UPDATE] Processing ' + updates.length + ' update(s)' + (hasModelAction ? ' (auto-aborted)' : ''));
                try {
                    await bot.handleUpdates(updates);
                } catch (handlerError) {
                    console.error('[HANDLE] Error processing updates:', handlerError.message);
                    // Don't crash — continue polling
                }
            }

            // Log every 50th poll
            if (pollCount % 50 === 0) {
                const uptime = Math.floor((Date.now() - new Date().getTime() + 36000000) / 1000);
                console.log('[POLL] #' + pollCount + ' — offset=' + offset + ' — ' + updates.length + ' updates');
            }
        } catch (netError) {
            console.error('[NET] Poll #' + pollCount + ' — ' + netError.message);
            consecutiveErrors++;
            if (consecutiveErrors > 5) {
                console.error('[NET] Too many network errors, sleeping 5s...');
                await new Promise(r => setTimeout(r, 5000));
                consecutiveErrors = 0;
            }
        }
    }

    // Shouldn't reach here
    shutdown('end_of_loop');
}

main().catch((err) => {
    console.error('[FATAL]', err.message);
    process.exit(1);
});
