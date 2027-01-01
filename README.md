# diffy

Hybrid ADE/IDE + in-browser review loop for coding agents. Keeps code diffs inside your editor's native diff tools while bringing plans, `:::question` cards, and before/after visual pin-comments into one local HTTP + SSE session.

Zero external dependencies — runs directly on Node 24's built-in TypeScript support.

## Quick start: persistent `/diffy` gate

```bash
node diffy.ts \
  --json \
  --before examples/card-before.svg \
  --after examples/card-after.svg \
  --plan examples/plan-bulk-actions.md
```

- Reuses a single persistent local server on **`http://localhost:4310`** (pass `--port <n>` to override; falls back to a free port only if `4310` is occupied by another app).
- Updates the open browser tab live over SSE whenever `diffy.ts` runs again, instead of killing the tab or spinning up a new port each round.
- Does not open the browser automatically (pass `--open` to opt in; `--no-open` is still accepted as a no-op).
- Waits on `GET /api/wait` for **Approve**, **Send Feedback**, or **Dismiss**, emits `ReviewDecision` JSON on `stdout` (or Markdown prompt without `--json`), and exits `0` (`approved`), `1` (`annotated` / `dismissed`), or `2` (startup failure) while keeping the server alive.
- Stop the persistent server anytime with the **Close Server** button in the UI or `node diffy.ts --close` (and pass `--reset` to clear the previous draft on launch).

## Persistent demo server mode

```bash
# Terminal 1: start the server (keeps running across multiple submissions)
node server.ts --before examples/card-before.svg --after examples/card-after.svg

# Terminal 2: simulate an IDE/ADE native diff gutter pushing a live comment over SSE
node ide-adapter-example.ts
```

## Files

| File | Role |
| --- | --- |
| `protocol.ts` | Shared `ReviewAnnotation`, `ReviewAnswer`, `VisualArtifact`, and `ReviewDecision` contract |
| `parsePlan.ts` | Parses `:::question` blocks from Markdown plans and unified git diffs |
| `server.ts` | Exported `startReviewServer()` + persistent CLI (`GET /api/asset`, SSE, draft persistence) |
| `diffy.ts` | One-shot `/diffy` launcher (free port, stderr URL, stdout JSON/prompt, gate exit codes) |
| `ui.html` | Single-file webview UI with **Plan & Questions**, **Visual / Screenshot** (click-to-pin + overlay slider), and **Diff Adapter Preview** |
| `ide-adapter-example.ts` | Minimal example of an IDE diff extension posting `{ surface: "diff" }` annotations live |
| `diffy-skill/SKILL.md` | Ready-to-wire `/diffy` skill instructing an agent how to run the loop |
| `examples/` | Sample blue/green card SVGs, Markdown plan with `:::question` cards, and Mermaid flow diagram |

## HTTP API

- `GET /api/health` — confirms a running `diffy` instance (`app: "diffy"`, port, phase)
- `GET /api/session` — full snapshot (plan, questions, git diff, visual artifact, draft annotations, answers, phase)
- `POST /api/session` — update the live session context (repo, plan, base ref, visuals, session id) and broadcast `session_updated`
- `GET /api/wait` — long-poll until the next `ReviewDecision` without closing the server
- `GET /api/events` — Server-Sent Events stream for live sync across surfaces
- `GET /api/asset?kind=before|after&v=<n>` — serves the configured before/after visual assets with cache busting
- `POST /api/annotations` — add an annotation from `diff`, `plan`, `diagram`, or `dom`
- `DELETE /api/annotations/:id` — remove an annotation
- `POST /api/answers` — save a `:::question` selection and optional note
- `POST /api/submit` — finalize with `approved`, `annotated`, or `dismissed` and emit `agentPrompt`
- `POST /api/reset` — clear the current draft
- `POST /api/shutdown` — stop the persistent server cleanly
