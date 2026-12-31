#!/usr/bin/env node
/**
 * mode-handler-dryrun.cjs — exercises grinev-runner.cjs's REAL /mode wrapper offline.
 *
 * Loads the runner's actual code (no copy of the logic), stubs bot.api.sendMessage and
 * bot.handleUpdates, feeds synthetic updates into the wrapped handleUpdates, and prints
 * every reply that WOULD have been sent. Nothing is sent to Telegram, and no real bot is
 * created (grammy's Bot is never instantiated — only an object shaped like the parts the
 * wrapper touches).
 *
 * Usage: node scripts/mode-handler-dryrun.cjs
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const REPO = path.resolve(__dirname, '..');
const DIST = path.join(os.homedir(), '.npm-global/lib/node_modules/@grinev/opencode-telegram-bot/dist');
const SETTINGS = path.join(REPO, 'settings.json');

process.env.OPENCODE_TELEGRAM_RUNTIME_MODE = 'sources';
for (const envFile of [path.join(os.homedir(), '.config/opencode-telegram-bot/.env'), path.join(REPO, '.env')]) {
    if (!fs.existsSync(envFile)) continue;
    for (const line of fs.readFileSync(envFile, 'utf-8').split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq <= 0) continue;
        let v = t.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
        process.env[t.slice(0, eq).trim()] = v;
    }
}

(async () => {
    const preTest = SETTINGS + '.dryrun-pretest';
    fs.copyFileSync(SETTINGS, preTest);
    const store = require(path.join(DIST, 'app/stores/settings-store.js'));
    await store.loadSettings(); // same boot step the runner does before enabling /mode

    // Extract wrapModeCommand from the runner without executing main(): eval the source
    // with a stub for the `main()` call at the bottom.
    const src = fs.readFileSync(path.join(REPO, 'grinev-runner.cjs'), 'utf-8');
    const start = src.indexOf('// ── /mode — one-command provider switch');
    const end = src.indexOf('// ── Ensure OpenCode server is running');
    if (start < 0 || end < 0) throw new Error('mode block not found in runner');
    const block = src.slice(start, end);
    // eslint-disable-next-line no-new-func
    const factory = new Function('require', 'path', 'fs', 'DIST', 'OPENCODE_HTTP', 'console',
        block + '\nreturn { wrapModeCommand, parseModeArg, MODE_ALIASES };');
    const { wrapModeCommand } = factory(require, path, fs, DIST, 'http://127.0.0.1:4096', console);

    const sent = [];
    const bot = {
        api: { sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return { ok: true }; } },
        handleUpdates: async (updates) => { sent.push({ forwardedToBot: updates.length }); },
    };
    wrapModeCommand(bot, () => null);

    const mkUpdate = (text, n) => ({
        update_id: 900000 + n,
        message: {
            message_id: 1000 + n,
            from: { id: 1, is_bot: false, first_name: 'dryrun' },
            chat: { id: 123456789, type: 'private', first_name: 'dryrun' }, // dummy fixture ID (personal chat ID removed 18 Nov)
            date: Math.floor(Date.now() / 1000),
            text,
        },
    });

    const cases = ['/mode', '/mode deepseek', '/mode zen', '/mode go', '/mode opencode-go',
        '/mode r9700', '/mode bogus-provider', '/mode@ja_bot local'];
    const out = [];
    for (let i = 0; i < cases.length; i++) {
        const before = sent.length;
        await bot.handleUpdates([mkUpdate(cases[i], i)]);
        const replies = sent.slice(before).filter((s) => s.text);
        out.push({ input: cases[i], replies: replies.map((r) => r.text) });
        console.log('--- ' + cases[i]);
        for (const r of replies) console.log(r.text.split('\n').map((l) => '    ' + l).join('\n'));
    }

    // Restore the operator's live selection via the same service the bot uses.
    const svc = require(path.join(DIST, 'app/services/model-selection-service.js'));
    svc.selectModel({ providerID: 'r9700', modelID: process.env.LOCAL_MODEL_PATH || path.join(os.homedir(), 'models/active.gguf'), variant: 'default' });
    await new Promise((r) => setTimeout(r, 400));
    const disk = JSON.parse(fs.readFileSync(SETTINGS, 'utf-8'));
    console.log('--- restore currentModel:', JSON.stringify(disk.currentModel), 'keys=' + Object.keys(disk).length);
    fs.writeFileSync('/tmp/mode-dryrun.json', JSON.stringify({ cases: out, restored: disk.currentModel }, null, 2));
})().catch((e) => { console.error('dryrun failed:', e); process.exit(1); });
