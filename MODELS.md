# Model catalog — verified live 2026-11-02 21:56 AWST (opencode serve 1.19.5, port 4096)

Bot loads these 4 connected providers (198 models in keyboard catalog).
Smoke test = real round-trip through the serve API today.

## Current settings
- **Telegram bot active model:** `bailian/qwen3.8-max` (settings.json → currentModel, verified in keyboard init)
- **opencode.json defaults:** model `bailian/qwen3.8-max`, small_model `bailian/qwen3.8-flash`

## bailian (Token Plan, key sk-sp-… OK) — free quota, 262k context
Verified: `qwen3.8-flash` ✅ PONG, `qwen3.8-max` ✅ PONG
Full list: `auto, qwen3.8-max, qwen3.8-flash, qwen3.7-max, qwen3.7-plus, qwen3.6-flash,
glm-5.3, glm-5.2, deepseek-v4-pro, deepseek-v4.1-flash, deepseek-v4-flash-0731,
wan2.7-image, wan2.7-image-pro, qwen-audio-3.0-tts-plus, qwen-audio-3.0-realtime-plus`
(text models are the usable ones; wan/qwen-audio are image/speech endpoints)

## opencode (Zen, key oc_sk_… partially expired)
- `beam-free` ✅ PONG (1M ctx, $0)
- `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, `deepseek-flash`, `glm-5.1`,
  `kimi-k2.6`, `minimax-m2.5`, `qwen3.6-plus`, `qwen3.7-max` ❌ 500 — deprecated, limit=0
- `mimo-v2.6-flash-free` ❌ REMOVED in 1.19.5 ("Unsupported API: native") — this broke the bot
- `deepseek-v4.1-flash-free` ❌ key-expired error at 13:46 UTC Nov 2 (was working before)
- Paid Zen models listed in catalog (claude/gpt/gemini/kimi etc.) — untested, key may block

## opencode-go — same oc_sk_ key, unverified (expect same expiry issue)
Includes `qwen3.8-max/flash, glm-5.3, mimo-v2.6-pro, beam-free, iceman-contributor-free` etc.

## deepseek (api.deepseek.com, key OK)
`deepseek-flash` ($0.15/$0.60, 1M ctx), `deepseek-v4-pro` ($0.66/$1.98, 1M ctx) — untested today

## Action items
- If a free lane is wanted: `opencode/beam-free` is the only verified-free model that works.
- opencode/opencode-go key: sign-in does NOT renew — needs a fresh key from OpenCode Console.
- After any settings.json model change: `systemctl --user restart ja-opencode-telegram.service`
  (runner only reads settings.json at startup).
