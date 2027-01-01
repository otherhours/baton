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
| **Diff Preview** | Defaults to round-delta (`Changed since Round N`) on Round 2+ with opt-in full unified diffs (`--base` auto-detected) and live gutter comment sync from native IDE/ADE adapters over SSE. |

## How the loop works

```mermaid
flowchart LR
  A["Coding agent"] -->|"node baton.ts --json"| B["Persistent daemon<br/>127.0.0.1:4310/s/&lt;id&gt;"]
  B --> C["Human review<br/>Walkthrough · DOM · Visual · Plan · Diff"]
  C -->|"Approve"| D["Exit 0 — done"]
  C -->|"Send Feedback"| E["Exit 1 — ReviewDecision v2 JSON"]
  E -->|"Fix + --resolutions"| A
  C -->|"Dismiss"| F["Exit 1 — stop"]
```

- **One persistent daemon** on `http://127.0.0.1:4310` reuses your open browser tab across rounds over SSE instead of spawning new ports (same loopback host as the live-app proxy so `SameSite` cookies work).
- **Repo-scoped sessions** (`/s/<sessionId>`) keep concurrent checkouts isolated.
- **Explicit verdicts** carry forward round to round so every piece of feedback ends up `accepted`, `reopened`, `disputed`, or `deferred`.

## Quick start

Requires **Node.js >= 24.0.0**. No `npm install` needed.

```bash
# Full demo: walkthrough, plan questions, and before/after SVGs
node baton.ts \
  --json \
  --summary examples/summary-bulk-actions.json \
  --plan examples/plan-bulk-actions.md \
  --before examples/card-before.svg \
  --after examples/card-after.svg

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
node baton.ts --list                    # list active sessions on the daemon (--json supported)
node baton.ts --status --session <id>   # print phase, round, and last decision (--json supported)
node baton.ts --export md --session <id>   # export standalone report (md or json)
node baton.ts --close --session <id>    # close a single session
node baton.ts --close                   # stop the persistent daemon
node baton.ts --close-all               # stop the daemon and close all sessions
```

## CLI reference

| Flag | Description |
| --- | --- |
| `--plan <path>` | Optional Markdown plan with `:::question`, `:::question-multi`, or `:::question-text` blocks |
| `--summary <path\|->` | Optional walkthrough summary (`.json`, `.md`, or `-` for stdin); auto-derived from git diff when omitted |
| `--resolutions <path\|->` | Optional agent verdicts JSON (or `-` for stdin) for previous-round annotations |
| `--base <ref>` | Git base ref to compare against (auto-detected if omitted) |
| `--before <path>` / `--after <path>` | Before/after screenshot or SVG asset paths for the comparison slider |
| `--url <url>` | Running local app URL (`http://localhost:PORT/`) to proxy for live DOM annotation |
| `--live-mode <mode>` | Live view mode: `iframe`, `tab`, or `snippet` (default: `iframe`) |
| `--insecure-localhost` | Allow self-signed HTTPS loopback dev server in the proxy |
| `--ca-cert <path>` | Custom CA certificate PEM path for the HTTPS loopback proxy |
| `--proxy-port <n>` | Pin the live-app proxy to a fixed local port (useful for SSH port forwarding) |
| `--session <id>` | Explicit session ID (defaults to `<repo>-<hash>`) |
| `--port <n>` | Server port (default: `4310`) |
| `--data-dir <path>` | Override storage directory (default: `~/.local/state/baton`) |
| `--idle-minutes <n>` | Optional idle timeout to auto-close inactive sessions |
| `--new-round` / `--reset` | Force advancing to the next review round, or clear draft annotations, answers, and round history |
| `--no-wait` | Start/update session and exit immediately with the URL (or summary JSON with `--json`) |
| `--wait-timeout <sec>` | Fail with exit `3` if no decision arrives within `N` seconds |
| `--status` | Print current phase, round, and last decision for the session |
| `--export <md\|json>` | Export a standalone review report (`md` or `json`) for the session |
| `--json` | Print `ReviewDecision` v2 JSON on `stdout` (also outputs JSON for `--list`, `--status`, and `--no-wait`) |
| `--open` / `--no-open` | Open the session URL in your browser (`--no-open` is kept as a no-op for compatibility) |
| `--list` / `--close` / `--close-all` | List active sessions, stop the daemon (or close only `--session <id>`), or stop the daemon and all sessions |
| `--help`, `-h` | Show CLI help text |

> **Stdin note:** Only one of `--summary` or `--resolutions` may use `-` in a single invocation.

**Exit codes:** `0` approved (or `--no-wait` / `--status` / `--export` succeeded) · `1` annotated or dismissed · `2` startup/usage failure · `3` wait timeout (`--wait-timeout` expired). *(A blocking wait interrupted by a connection error exits `130`.)*

## Agent skill

Drop [baton-skill/SKILL.md](baton-skill/SKILL.md) into your agent's skills directory to trigger the full multi-round loop whenever you include `/baton` in a prompt.

## Editor & ADE integration

baton stays strictly loopback-only and stores its owner-only (`0600`) runtime discovery file at `${BATON_DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/baton}/runtime.json` (or `runtime-<port>.json` when running on a non-default port).

- Send `X-Baton-Token: <token>` (or `?token=<token>`) on mutating requests (`POST`, `PATCH`, `DELETE`) and `GET /api/sessions/:id/wait`. Set `BATON_REQUIRE_READ_TOKEN=1` on shared hosts to also require the token on read and SSE endpoints.
- `GET /api/health` confirms a running daemon (`app: "baton"`) without exposing the token.
- See [docs/editor-adapter-protocol.md](docs/editor-adapter-protocol.md) for the full REST + SSE contract, and run `node ide-adapter-example.ts` to test live two-way gutter comments.

## Security & persistence

- **Hardened localhost:** loopback binding, `Host` and `Origin` validation, ephemeral `X-Baton-Token` auth, and `sessionId` traversal protection.
- **Safe HTML capture:** element snapshots redact sensitive HTML and strip scripts and inline handlers before storage.
- **Atomic writes:** session metadata, round deltas, and content-hashed visual assets are persisted atomically under `~/.local/state/baton` (override with `BATON_DATA_DIR`, falling back to `$XDG_STATE_HOME/baton`).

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
| `src/server.ts` | Multi-session HTTP + SSE server entry (`/api/sessions/:id/*` + legacy aliases) |
| `src/server/` | Extracted server modules (`types.ts`, `http.ts`, `snapshot.ts`, `rounds.ts`, `sessions.ts`, `routes.ts`) |
| `src/baton.ts` | CLI launcher (`node:util` `parseArgs`, daemon reuse, stderr URL, stdout JSON/prompt) |
| `baton.ts` / `server.ts` | Root compatibility wrappers re-exporting `src/baton.ts` and `src/server.ts` |
| `ide-adapter-example.ts` | Sample two-way IDE/ADE gutter adapter using REST + SSE |
| `baton-skill/` | Agent skill definition (`SKILL.md`) for `/baton` multi-round workflows |
| `public/` | Modular zero-build browser UI (`app.js`, `state.js`, `api.js`, `drafts.js`, `liveFrame.js`, `sse.js`, `views.js`, `actions.js`, `markdown.js`, `renderers/*.js`, `inspector.js`) |
| `assets/` | Brand mark (`icon.svg`, `icon.png`) and README/GitHub social banner (`social-preview.svg`, `social-preview.png`) |
| `examples/` | Sample card SVGs, Markdown plan, walkthrough summary, and round-2 verdicts |
| `docs/editor-adapter-protocol.md` | Two-way IDE/ADE gutter sync contract |
| `test/` | Built-in `node:test` unit, store, proxy, markdown, UI smoke, inspector, frontend state, and end-to-end server tests |

## When to use baton vs Plannotator

| Review task | Use |
| --- | --- |
| PR/MR, JJ/GitButler/P4, or pure code diff | `plannotator review` |
| `.mmd` / `.dot` diagrams or standalone plan/doc sign-off | `plannotator annotate` (`--gate --json` to approve) |
| Async non-blocking questions or updates | `plannotator inbox` |
| Multi-round UI, visual slider, or live-app DOM fix loop with verdicts | `baton` |
| Quick one-line edit with no visual or multi-round tracking | Plain chat |

## Development

```bash
npm test       # run built-in node:test suite
npm run smoke  # verify CLI entrypoint (--help)
npm start      # start the server directly
```
