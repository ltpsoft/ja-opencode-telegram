#!/usr/bin/env bash
# ===========================================================================
# privacy-check.sh - run the git privacy gate, or install its hooks
#
# This repo ships hooks + docs only. The checker itself is a small python3
# script that lives OUTSIDE every repository (so personal patterns can never
# be committed alongside it):
#
#     ~/.local/bin/git-privacy-check
#     ~/.config/git-privacy/personal-patterns.txt   (optional, chmod 600)
#
# Requirements: python3 (stdlib only), git. No packages, no network.
#
# Usage
#   scripts/privacy-check.sh --staged          # scan what is staged
#   scripts/privacy-check.sh --range A..B      # scan a commit range
#   scripts/privacy-check.sh --install-hooks   # write .git/hooks/{pre-commit,pre-push}
#   scripts/privacy-check.sh --install-template  # seed ~/.git-templates for new repos
#   scripts/privacy-check.sh --help
#
# Env
#   PRIVACY_CHECK_BIN   path to the checker (default ~/.local/bin/git-privacy-check)
#
# If the checker is missing, recreate it from docs/PRIVACY-GATE.md or copy it
# from a machine that has it. --install-hooks still installs hooks, but commits
# and pushes fail closed with an install message until the checker exists.
#
# Bypass for one run:  git commit --no-verify  /  git push --no-verify
# Silence one line:    append the marker  privacy-allow
# ===========================================================================
set -euo pipefail

CHECK="${PRIVACY_CHECK_BIN:-$HOME/.local/bin/git-privacy-check}"
TEMPLATE_DIR="${GIT_TEMPLATE_DIR:-$HOME/.git-templates}"

die() { echo "privacy-check: $*" >&2; exit 2; }

repo_root() {
    git rev-parse --show-toplevel 2>/dev/null || die "not inside a git repository"
}

write_hooks() {
    local hooks="$1"
    mkdir -p "$hooks"

    cat > "$hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
# pre-commit privacy gate (installed by scripts/privacy-check.sh --install-hooks)
# Bypass: git commit --no-verify   |  Docs: docs/PRIVACY-GATE.md
set -u
CHECK="${PRIVACY_CHECK_BIN:-$HOME/.local/bin/git-privacy-check}"
if [ ! -x "$CHECK" ]; then
    echo "pre-commit: privacy checker not found at $CHECK" >&2
    echo "  install it, set PRIVACY_CHECK_BIN, or bypass: git commit --no-verify" >&2
    exit 1
fi
exec "$CHECK" --staged
HOOK

    cat > "$hooks/pre-push" <<'HOOK'
#!/usr/bin/env bash
# pre-push privacy gate (installed by scripts/privacy-check.sh --install-hooks)
# Bypass: git push --no-verify   |  Docs: docs/PRIVACY-GATE.md
set -u
CHECK="${PRIVACY_CHECK_BIN:-$HOME/.local/bin/git-privacy-check}"
ZERO="0000000000000000000000000000000000000000"
MAX_COMMITS=200
if [ ! -x "$CHECK" ]; then
    echo "pre-push: privacy checker not found at $CHECK" >&2
    echo "  install it, set PRIVACY_CHECK_BIN, or bypass: git push --no-verify" >&2
    exit 1
fi
status=0
while read -r local_ref local_sha remote_ref remote_sha; do
    [ -z "${local_sha:-}" ] && continue
    [ "$local_sha" = "$ZERO" ] && continue
    [ "${remote_sha:-$ZERO}" = "$local_sha" ] && continue
    if [ "${remote_sha:-$ZERO}" = "$ZERO" ]; then
        echo "pre-push: scanning new ref $local_ref (up to $MAX_COMMITS commits)" >&2
        "$CHECK" --range "$local_sha" --not-remotes --max-commits "$MAX_COMMITS" || status=1
    else
        echo "pre-push: scanning $local_ref" >&2
        "$CHECK" --range "${remote_sha}..${local_sha}" || status=1
    fi
done
if [ "$status" -ne 0 ]; then
    echo "" >&2
    echo "pre-push: push blocked by the privacy gate." >&2
    exit "$status"
fi
exit 0
HOOK

    chmod +x "$hooks/pre-commit" "$hooks/pre-push"
}

install_hooks() {
    local root hooks
    root="$(repo_root)"
    hooks="$root/.git/hooks"
    [ -d "$hooks" ] || die "no hooks directory at $hooks"
    write_hooks "$hooks"
    echo "privacy-check: installed $hooks/pre-commit"
    echo "privacy-check: installed $hooks/pre-push"
    [ -x "$CHECK" ] || echo "privacy-check: warning: checker missing at $CHECK - commits will fail closed until it is installed" >&2
}

install_template() {
    local existing
    existing="$(git config --global --get init.templateDir || true)"
    if [ -n "$existing" ] && [ "$existing" != "$TEMPLATE_DIR" ]; then
        die "init.templateDir already set to '$existing' - not overwriting. Merge the hooks into that directory yourself."
    fi
    write_hooks "$TEMPLATE_DIR/hooks"
    git config --global init.templateDir "$TEMPLATE_DIR"
    echo "privacy-check: installed $TEMPLATE_DIR/hooks/{pre-commit,pre-push}"
    echo "privacy-check: init.templateDir = $TEMPLATE_DIR (applies to new init/clone only)"
}

case "${1:-}" in
    --install-hooks) install_hooks ;;
    --install-template) install_template ;;
    --help|-h)
        sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
        ;;
    "")
        die "nothing to do - pass --staged, --range A..B, --install-hooks, or --install-template (try --help)"
        ;;
    *)
        [ -x "$CHECK" ] || die "checker not found at $CHECK (set PRIVACY_CHECK_BIN or see docs/PRIVACY-GATE.md)"
        exec "$CHECK" "$@"
        ;;
esac
