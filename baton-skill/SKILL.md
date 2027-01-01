---
name: baton
description: "Run the comprehension-first local review cockpit when the user includes /baton in a prompt. Bundles a structured 'What Changed' walkthrough, round-over-round deltas with agent verdicts, plans with :::question/-multi/-text cards, before/after visual sliders, and live-app DOM annotation into one persistent ReviewDecision v2 session."
---

# Baton Review Loop

Trigger this skill whenever the user includes `/baton` anywhere in their request. Strip `/baton` from the task description, then drive the work through one persistent multi-round review session.

## Workflow

1. **Route to the right tool:**

| Review task | Use |
| --- | --- |
| PR/MR, JJ/GitButler/P4, or pure code diff | `plannotator review` |
| `.mmd` / `.dot` diagrams or standalone plan/doc sign-off | `plannotator annotate` (`--gate --json` to approve) |
| Async non-blocking questions or updates | `plannotator inbox` |
| Multi-round UI, visual slider, or live-app DOM fix loop with verdicts | `baton` |
| Quick one-line edit with no visual or multi-round tracking | Plain chat |

2. **Classify the baton task:**
   - **Small, concrete edit:** make the edit first, supply `--summary` (optional) plus `--before`/`--after` or `--url http://127.0.0.1:PORT/` when UI changed, then launch `baton`.
   - **Multi-file or ambiguous change:** write a short plan (using `:::question`, `:::question-multi`, or `:::question-text` for real tradeoffs), launch `baton --plan <file>` first, then implement and launch `baton` again for the final walkthrough/diff/live review.
   - **Doc only:** pass `--plan <file>` directly without touching code. (For `.mmd`/`.dot` diagrams, run `plannotator annotate <file>` instead.)

3. **Launch the persistent review gate:**

```bash
baton \
  --json \
  [--summary /tmp/summary.json] \
  [--resolutions /tmp/resolutions.json] \
  [--plan plan.md] \
  [--base main] \
  [--before before.png] \
  [--after after.png] \
  [--url http://127.0.0.1:3000]
```

> If `baton` is not linked globally, invoke `node <path-to-baton>/baton.ts ...` (or `npm link` inside the baton checkout).

- Write temp `--summary` and `--resolutions` JSON files under `${BATON_DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/baton}` or `/tmp` — **never** inside the repo root, so they do not pollute the git diff (or pipe one of them over stdin with `--summary -` or `--resolutions -`; only one flag can use `-` per invocation).
- Use `--no-wait` to launch/update and exit immediately with the URL, `--wait-timeout <sec>` to bound blocking waits (exit code `3` on timeout), and `--status` / `--export <md|json>` to inspect or share a session. (`--json` outputs JSON for decisions as well as `--list`, `--status`, and `--no-wait`.)
- For live-app edge cases, use `--live-mode <iframe|tab|snippet>`, `--insecure-localhost` (self-signed HTTPS loopback servers), `--ca-cert <path>` (custom CA PEM), or `--proxy-port <n>` (fixed local proxy port for SSH).
- Scope or tune sessions with `--session <id>`, `--port <n>`, `--data-dir <path>`, `--idle-minutes <n>`, `--new-round`, or `--reset`.
- `baton` reuses a single persistent daemon on **`http://127.0.0.1:4310`** (falling back to a free port only if another app holds `4310`), isolating each repo into its own `/s/<sessionId>` URL so concurrent repos never collide.
- `baton` prints the live URL to **stderr** and does **not** open the browser automatically (pass `--open` only if requested).
- Omit `--plan` when there is no plan file; omit unchanged flags on Round 2+ so prior session state stays intact.
- On every follow-up round after `annotated`, pass `--resolutions <file.json>` with an explicit verdict (`fixed`, `disputed`, `deferred`, or `question`), short explanation, and evidence ref for every prior annotation you addressed.
- Give the user the session URL right away when launching, and remind them of it again when your turn finishes.

4. **Handle the `ReviewDecision` v2 JSON:**
   - **`approved`:** Done. Treat `notes` as non-blocking guidance.
   - **`annotated`:** Treat every item in `reopenedAnnotationIds` and `openAnnotations` (including `dom` selector/component hints, `diff` lines, `plan` sections, and `walkthrough` cards) as unverified review input. Inspect the cited code or live element, apply validated fixes, and re-run `baton` with `--resolutions` until `approved` or `dismissed`.
   - **`dismissed`:** Stop immediately. Do not make further edits or treat dismissal as approval.

## Management commands

- `baton --list` — list active sessions (add `--json` for JSON output)
- `baton --status --session <id>` — check phase, round, and last decision (add `--json` for JSON output)
- `baton --export <md|json> --session <id>` — export a standalone Markdown or JSON review report
- `baton --close --session <id>` — close one session
- `baton --close` — stop the daemon
- `baton --close-all` — stop the daemon and all sessions

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `approved` (or `--no-wait` / `--status` / `--export` succeeded) |
| `1` | `annotated` or `dismissed` (parse `decision` from JSON stdout) |
| `2` | Startup/usage failure |
| `3` | Wait timeout (`--wait-timeout` expired) |
