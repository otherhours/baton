# diffy

Zero-dependency local review cockpit for **understanding what your coding agent did and steering it back and forth across rounds**. Runs directly on Node 24's built-in TypeScript stripping with no build step and no runtime npm packages.

## What makes it useful

- **Walkthrough & round-over-round deltas:** landing tab shows a plain-English summary (`--summary` JSON/MD or auto-derived from `git diff`), changed files since the previous round, and per-annotation agent verdicts (`--resolutions` -> `fixed | disputed | deferred | question`) with **Accept fix** / **Re-open** buttons.
- **Live-app DOM annotation (no browser extension):** pass `--url http://localhost:3000` to launch a loopback-only reverse proxy that preserves HMR/WebSockets, cookies, and SPA routes while injecting a closed Shadow DOM element picker. Clicking any element captures `componentHint`, deterministic `selector`, `route`, `viewport`, curated `computedStyles`, and redacted HTML.
- **Visual before/after slider:** side-by-side and overlay clip-path comparison with numbered coordinate pins and content-hashed round asset history.
- **Full `:::question` & Markdown support:** inline document-order `:::question`, `:::question-multi`, `:::question-text`, settled `- [x]` choices, and safe Markdown rendering.
- **Multi-session + hardened localhost:** repo-scoped `/s/<sessionId>` sessions stored under `~/.local/state/diffy` (override with `DIFFY_DATA_DIR`), `Origin` checks, ephemeral `X-Diffy-Token` auth, and atomic writes.

## Quick start

```bash
# 2-round demo with walkthrough summary, plan questions, and before/after SVGs
node diffy.ts \
  --json \
  --summary examples/summary-bulk-actions.json \
  --plan examples/plan-bulk-actions.md \
  --before examples/card-before.svg \
  --after examples/card-after.svg \
  --diagram examples/task-flow.mmd

# Live-app DOM annotation against your running dev server
node diffy.ts --json --url http://localhost:3000

# Round 2 with agent verdicts for Round 1 feedback
node diffy.ts --json --summary examples/summary-bulk-actions.json --resolutions round-2-resolutions.json
```

Useful management commands:

```bash
node diffy.ts --list                    # list active sessions
node diffy.ts --close --session <id>    # close one session
node diffy.ts --close                   # stop the persistent daemon
npm test                                # run built-in node:test suite
```

## Layout

| Path | Role |
| --- | --- |
| `src/protocol.ts` | Schema v2 contract (`ReviewSummary`, `DomAnchor`, `AnnotationResolution`, `ReviewDecision` v2) |
| `src/security.ts` | `sessionId` sanitization, `Origin`/token auth, loopback guard, `runtime.json`, HTML redaction |
| `src/parsePlan.ts` | `:::question` / `-multi` / `-text` / `- [x]` parser and hardened unified diff parser |
| `src/git.ts` | Async `execFile` git wrapper, untracked binary detection, working-tree round deltas |
| `src/summary.ts` | JSON/MD walkthrough loader, diff-derived fallback, and resolutions validator |
| `src/store.ts` | Externalized session store (`DIFFY_DATA_DIR`), atomic writes, round snapshots, hashed assets |
| `src/proxy.ts` | Loopback-only reverse proxy with WebSocket upgrade piping and HTML inspector injection |
| `src/server.ts` | Multi-session HTTP + SSE server (`/api/sessions/:id/*` + legacy aliases) |
| `src/diffy.ts` | CLI launcher (`node:util` `parseArgs`, daemon reuse, stderr URL, stdout JSON/prompt) |
| `public/` | Modular zero-build browser UI (`app.js`, `markdown.js`, `renderers/*.js`, `inspector.js`) |
| `docs/editor-adapter-protocol.md` | Two-way IDE/ADE gutter sync contract |
| `test/` | Built-in `node:test` unit, store, proxy, and end-to-end server tests |

## diffy vs Plannotator

Use **Plannotator** for PR/MR reviews (GitHub, GitLab, Bitbucket, Forgejo), multi-VCS diffs (JJ, GitButler, P4), interactive Mermaid/Graphviz node comments, async Inbox, and host plan-exit hooks. Use **diffy** when you want one tiny hackable loopback tab tuned for multi-round agent comprehension, before/after screenshot sliders, and live-app DOM annotation with round-over-round verdicts.
