<p align="center">
  <img src="assets/social-preview.png" alt="baton — local review cockpit for coding agents" width="100%" />
</p>

<h3 align="center">Pass the baton between your coding agent and you across review rounds.</h3>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-the-loop-works">How it works</a> ·
  <a href="#cli-reference">CLI</a> ·
  <a href="docs/editor-adapter-protocol.md">Editor protocol</a> ·
  <a href="baton-skill/SKILL.md">Skill</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D24.0.0-161615?style=flat-square" alt="Node 24+" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-C44522?style=flat-square" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/tests-node%3Atest-15803D?style=flat-square" alt="node:test" />
  <img src="https://img.shields.io/badge/default%20port-4310-57534B?style=flat-square" alt="Default port 4310" />
</p>

---

**baton** is a zero-dependency local review cockpit for understanding what your coding agent did and steering it back and forth across rounds. It runs directly on Node 24's built-in TypeScript stripping — no build step, no runtime npm packages, and no browser extension.

Code diffs stay fast and native inside your editor when you want them there. baton pulls everything else — plain-English walkthroughs, live DOM pins, visual before/after sliders, `:::question` decisions, and round-over-round verdicts — into one hardened loopback tab.

## Review surfaces

| Surface | What it does |
| --- | --- |
| **Walkthrough** | Shows a plain-English summary (`--summary` JSON/MD or auto-derived from `git diff`), files changed since last round, and per-annotation agent verdicts (`fixed`, `disputed`, `deferred`, `question`) with **Accept fix** and **Re-open** actions. |
| **Visual & Live App** | Pairs side-by-side / overlay clip-path screenshot sliders and numbered pins with a loopback-only reverse proxy (`--url http://localhost:3000`). A closed Shadow DOM picker captures `componentHint`, `selector`, `route`, `viewport`, computed styles, and redacted HTML — with HMR/WebSockets and cookies preserved. |
| **Plan & Questions** | Renders Markdown plans with inline `:::question`, `:::question-multi`, and `:::question-text` cards plus settled `- [x]` choices in document order. |
| **Diff Preview** | Displays parsed unified diffs (`--base` auto-detected) and syncs live gutter comments from native IDE/ADE adapters over SSE. |
| **Diagram** | Opens optional Mermaid (`.mmd`) architecture and flow diagrams alongside the review session (`--diagram`). |

## How the loop works

```mermaid
flowchart LR
  A["Coding agent"] -->|"node baton.ts --json"| B["Persistent daemon<br/>localhost:4310/s/&lt;id&gt;"]
  B --> C["Human review<br/>Walkthrough · DOM · Visual · Plan · Diff"]
  C -->|"Approve"| D["Exit 0 — done"]
  C -->|"Send Feedback"| E["Exit 1 — ReviewDecision v2 JSON"]
  E -->|"Fix + --resolutions"| A
  C -->|"Dismiss"| F["Exit 1 — stop"]
```

- **One persistent daemon** on `http://localhost:4310` reuses your open browser tab across rounds over SSE instead of spawning new ports.
- **Repo-scoped sessions** (`/s/<sessionId>`) keep concurrent checkouts isolated.
- **Explicit verdicts** carry forward round to round so every piece of feedback ends up `accepted`, `reopened`, `disputed`, or `deferred`.

## Quick start

Requires **Node.js >= 24.0.0**. No `npm install` needed.

```bash
# Full demo: walkthrough, plan questions, before/after SVGs, and Mermaid diagram
node baton.ts \
  --json \
  --summary examples/summary-bulk-actions.json \
  --plan examples/plan-bulk-actions.md \
  --before examples/card-before.svg \
  --after examples/card-after.svg \
  --diagram examples/task-flow.mmd

# Live-app DOM annotation against a running dev server (no browser extension)
node baton.ts --json --url http://localhost:3000

# Round 2 with agent verdicts for Round 1 annotations
node baton.ts \
  --json \
  --summary examples/summary-bulk-actions.json \
  --resolutions examples/resolutions-round-2.json
```

> **Browser launch:** baton prints the live session URL to `stderr` and does not open a browser automatically. Pass `--open` if you want it to launch a tab for you.

### Managing sessions

```bash
node baton.ts --list                    # list active sessions on the daemon
node baton.ts --close --session <id>    # close a single session
node baton.ts --close                   # stop the persistent daemon
node baton.ts --close-all               # stop the daemon and close all sessions
```

## CLI reference

| Flag | Description |
| --- | --- |
| `--plan <path>` | Markdown plan with `:::question`, `:::question-multi`, or `:::question-text` blocks |
| `--summary <path>` | Walkthrough summary (`.json` or `.md`); auto-derived from git diff when omitted |
| `--resolutions <path>` | Agent verdicts JSON for previous-round annotations |
| `--diagram <path>` | Mermaid (`.mmd`) diagram source to inspect |
| `--base <ref>` | Git base ref to diff against (auto-detected if omitted) |
| `--before <path>` / `--after <path>` | Before/after screenshot or SVG assets for the comparison slider |
| `--url <url>` | Local app URL (`http://localhost:PORT/`) to proxy for live DOM annotation |
| `--live-mode <mode>` | Live view mode: `iframe`, `tab`, or `snippet` (default: `iframe`) |
| `--insecure-localhost` | Allow self-signed HTTPS loopback dev servers in the proxy |
| `--session <id>` | Explicit session ID (defaults to `<repo>-<hash>`) |
| `--port <n>` | Server port (default: `4310`) |
| `--data-dir <path>` | Override state directory (default: `~/.local/state/baton`) |
| `--idle-minutes <n>` | Optional idle timeout to auto-close inactive sessions |
| `--new-round` / `--reset` | Advance to the next round, or clear draft state and round history |
| `--json` | Emit `ReviewDecision` v2 JSON on `stdout` |
| `--open` | Open the session URL in your default browser (`--no-open` is accepted as a no-op) |
| `--list` / `--close` / `--close-all` | Inspect or stop sessions and the daemon |

**Exit codes:** `0` approved · `1` annotated or dismissed · `2` startup/usage failure.

## Agent skill

Drop [baton-skill/SKILL.md](baton-skill/SKILL.md) into your agent's skills directory to trigger the full multi-round loop whenever you include `/baton` in a prompt.

## Editor & ADE integration

baton stays strictly loopback-only and stores its owner-only (`0600`) runtime discovery file at `${BATON_DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/baton}/runtime.json`.

- Send `X-Baton-Token: <token>` on mutating requests (`POST`, `PATCH`, `DELETE`) and `GET /api/sessions/:id/wait`.
- `GET /api/health` confirms a running daemon (`app: "baton"`) without exposing the token.
- See [docs/editor-adapter-protocol.md](docs/editor-adapter-protocol.md) for the full REST + SSE contract, and run `node ide-adapter-example.ts` to test live two-way gutter comments.

## Security & persistence

- **Hardened localhost:** loopback binding, `Origin` validation, ephemeral `X-Baton-Token` auth, and `sessionId` traversal protection.
- **Safe HTML capture:** element snapshots redact sensitive HTML and strip scripts and inline handlers before storage.
- **Atomic writes:** session metadata, round deltas, and content-hashed visual assets are persisted atomically under `~/.local/state/baton` (override with `BATON_DATA_DIR`).

## Project layout

| Path | Role |
| --- | --- |
| `src/protocol.ts` | Schema v2 contract (`ReviewSummary`, `DomAnchor`, `AnnotationResolution`, `ReviewDecision`) |
| `src/security.ts` | `sessionId` sanitization, `Origin`/token auth, loopback guard, `runtime.json`, HTML redaction |
| `src/parsePlan.ts` | `:::question` / `-multi` / `-text` / `- [x]` parser and hardened unified diff parser |
| `src/git.ts` | Async `execFile` git wrapper, untracked binary detection, working-tree round deltas |
| `src/summary.ts` | JSON/MD walkthrough loader, diff-derived fallback, and resolutions validator |
| `src/store.ts` | Externalized session store (`BATON_DATA_DIR`), atomic writes, round snapshots, hashed assets |
| `src/proxy.ts` | Loopback-only reverse proxy with WebSocket upgrade piping and HTML inspector injection |
| `src/server.ts` | Multi-session HTTP + SSE server (`/api/sessions/:id/*` + legacy aliases) |
| `src/baton.ts` | CLI launcher (`node:util` `parseArgs`, daemon reuse, stderr URL, stdout JSON/prompt) |
| `public/` | Modular zero-build browser UI (`app.js`, `markdown.js`, `renderers/*.js`, `inspector.js`) |
| `assets/` | Brand mark (`icon.svg`, `icon.png`) and README/GitHub social banner (`social-preview.svg`, `social-preview.png`) |
| `examples/` | Sample card SVGs, Markdown plan, walkthrough summary, round-2 verdicts, and Mermaid flow |
| `docs/editor-adapter-protocol.md` | Two-way IDE/ADE gutter sync contract |
| `test/` | Built-in `node:test` unit, store, proxy, and end-to-end server tests |

## baton vs Plannotator

Use **Plannotator** for PR/MR reviews (GitHub, GitLab, Bitbucket, Forgejo), multi-VCS diffs (JJ, GitButler, P4), interactive Mermaid/Graphviz node comments, async Inbox, and host plan-exit hooks. Use **baton** when you want one tiny, hackable loopback tab tuned for multi-round agent comprehension, before/after screenshot sliders, and live-app DOM annotation with round-over-round verdicts.

## Development

```bash
npm test       # run built-in node:test suite
npm run smoke  # verify CLI entrypoint (--help)
npm start      # start the server directly
```
