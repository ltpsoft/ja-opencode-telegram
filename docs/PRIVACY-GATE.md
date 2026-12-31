# Privacy gate

A local git hook that stops secrets and personal data from being committed or
pushed to GitHub. It runs on your machine, before anything leaves it.

- **pre-commit** - scans the lines you staged.
- **pre-push** - scans the commits a push would publish.

Both call one checker: a single python3 script (stdlib only, no dependencies,
no network) that reports `BLOCKED` and exits non-zero on a hit.

---

## What it catches

**Secrets (generic, safe to ship in a repository)**

| Class | Example shape |
| --- | --- |
| AWS access keys | `AKIA…` / `ASIA…` + 16 chars |
| GitHub tokens/PATs | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_` |
| OpenAI / Anthropic keys | `sk-…`, `sk-ant-…` |
| Google API keys | `AIza…` |
| Slack tokens | `xoxa-`, `xoxb-`, `xoxp-`, `xoxr-`, `xoxs-` |
| Telegram bot tokens | `<8-10 digits>:<35 chars>` |
| JWTs | `eyJ…​.…​.…` |
| Private keys | `-----BEGIN … PRIVATE KEY-----` |
| High-entropy assignments | `password|secret|api_key|token = "…"` with entropy > 3.5 |

**Personal data (local only, from your patterns file)**

Chat/account IDs, personal email addresses and domains, home directory paths,
hostnames, LAN ranges, employer/client names, family names, street and suburb
names, phone numbers. These patterns are **not** in the repository — see
[Personal patterns](#personal-patterns).

**Not scanned:** deletions, untouched context lines, binary files, files over
2 MB, and anything in a line carrying the `privacy-allow` marker.

---

## Install

### The checker

It lives outside every repository:

```
~/.local/bin/git-privacy-check          # chmod +x, python3 stdlib only
~/.config/git-privacy/personal-patterns.txt   # optional, chmod 600
```

Copy it from a machine that already has it. Commit it to a private repo of its
own if you want to move it around — it contains no personal values, only
pattern regexes, so it is safe to store. Do **not** put the patterns file in
any repository.

### The hooks, in this repository

```bash
scripts/privacy-check.sh --install-hooks     # writes .git/hooks/{pre-commit,pre-push}
scripts/privacy-check.sh --staged            # dry run against what is staged
```

Hooks are local to a clone: every fresh clone or new machine repeats this step.

### The hooks, for every repository you create from now on

```bash
scripts/privacy-check.sh --install-template
```

That seeds `~/.git-templates/hooks/` and sets `git config --global init.templateDir
~/.git-templates`, so `git init` and `git clone` pick the hooks up automatically.
It applies to **new** repositories only; existing ones keep their own hooks. If
`init.templateDir` is already set to another directory the command refuses and
reports it — merge the hooks into that directory instead of overwriting the
setting.

---

## Personal patterns

`~/.config/git-privacy/personal-patterns.txt` — one python regex per line,
`#` starts a comment. Created with mode `600`, never inside a repository.

```
# chat / account ids
<id-from-your-account>
# domains
example\.com
# case-insensitive match
(?i)acme
# AU mobile, local and +61 forms
(?:\+?61|0)4\d{2}\d{3}\d{3}
```

Without this file the checker still runs every generic secret check, so a
missing patterns file degrades gracefully instead of silently passing
everything. A bad regex is reported and skipped; the rest still apply.

To check what a pattern would match before adding it:

```bash
python3 -c 'import re,sys; print(re.compile(sys.argv[1]).findall(sys.stdin.read()))' 'PATTERN'
```

---

## When it blocks

```
git-privacy-check: BLOCKED - 2 finding(s)
  bad.env:1  [secret:telegram-bot-token]  1234…ef
  bad.env:2  [personal:p9]  1111…22
```

Values are always masked (first 4 … last 2). The full secret is never printed,
so a blocked run is safe to paste into a chat or an issue.

`personal:pN` refers to **line N** of your personal-patterns file.

Three ways forward, in order of preference:

1. **Remove the value.** Move it to `.env` (gitignored), read it from the
   environment, or use a placeholder.
2. **Mark the line.** Append `privacy-allow` if the match is a verified false
   positive — e.g. a documented example value. It silences that line only.
3. **Bypass once.** `git commit --no-verify` or `git push --no-verify`. Never
   for a real secret: once pushed, a secret is public and must be rotated, not
   just deleted.

If something already reached the remote, the gate cannot help — rotate the
credential and rewrite history (`git filter-repo`), then force-push.

---

## Tests

The tests need a value your patterns file actually matches — use one of your own
identifiers, not a real secret.

```bash
# staged scan: stage a file whose content matches a personal pattern
git add .privacy-test.tmp && scripts/privacy-check.sh --staged   # expect exit 1
git reset -q .privacy-test.tmp && rm -f .privacy-test.tmp

# marker silences one line
# ... same file with  privacy-allow  appended -> expect exit 0

# history scan
scripts/privacy-check.sh --range HEAD~1..HEAD                    # expect exit 0 when clean
```

A clean commit should pass silently through the hook. To test without touching
the index, run the hook directly from the repository root: `.git/hooks/pre-commit`
(exit `0` = allowed, `1` = blocked).

---

## Limits

- **History already pushed is out of scope.** The gate only looks at what is
  about to move.
- **Binary files and files over 2 MB are skipped** (no text to scan reliably).
- **Novel secret formats are missed.** Only the listed shapes are matched; a
  brand-new vendor prefix is not known until its pattern is added.
- **Split secrets are missed.** A key assembled from two lines or two files
  never appears whole in a single added line.
- **Personal patterns are only as good as the list.** Add new identifiers when
  your own details change.
- **Regexes can over-match.** A drug name, a surname, a version string can trip
  a broad pattern; that is what `privacy-allow` is for.
- **Not a substitute for a server-side scanner.** It runs in your clone, on
  your machine, with your config. People who disable it are not covered.
