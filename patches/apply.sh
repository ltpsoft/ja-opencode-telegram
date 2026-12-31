#!/bin/bash
# Apply /model command patch to @grinev/opencode-telegram-bot dist
# Run after: npm install -g @grinev/opencode-telegram-bot@0.22.0

GRINEV_DIST="$HOME/.npm-global/lib/node_modules/@grinev/opencode-telegram-bot/dist"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "Adding /thinking command..."
cp "$SCRIPT_DIR/thinking-command.js" "$GRINEV_DIST/bot/commands/"
echo "Adding /about command..."
cp "$SCRIPT_DIR/about-command.js" "$GRINEV_DIST/bot/commands/"
echo "Adding /model command..."
cp "$SCRIPT_DIR/model-command.js" "$GRINEV_DIST/bot/commands/"
cp "$SCRIPT_DIR/definitions.js" "$GRINEV_DIST/bot/commands/"
cp "$SCRIPT_DIR/command-router.js" "$GRINEV_DIST/bot/routers/"
cp "$SCRIPT_DIR/i18n-en.js" "$GRINEV_DIST/i18n/en.js"

# v2 prompt body nest (bot 0.26.2 + opencode serve 1.18.x):
# @opencode/client@2.0.21 sends flat {text,files,delivery}; server wants
# {prompt:{text,files,agents},delivery}. Without this every prompt 400s
# with 'Missing key at ["prompt"]'.
echo "Applying v2 prompt nest patch (opencode/v2/client.js)..."
cp "$SCRIPT_DIR/v2-client.js" "$GRINEV_DIST/opencode/v2/client.js"

# v2 event-vocab shim (path A, grinev-steer): 1.18.32 emits classic message.*/session.*
# + session.next.* (no session.execution.*); shim.js maps them to the V2 translator
# vocabulary and client.js redirects the V2 SSE subscribe /api/event -> /global/event
# with an ingest-time frame reshape.
echo "Applying v2 event shim (opencode/v2/shim.js)..."
cp "$SCRIPT_DIR/v2-shim.js" "$GRINEV_DIST/opencode/v2/shim.js"

echo "Done. Run: cd ja-opencode-telegram && node --dns-result-order=ipv4first grinev-runner.cjs"
