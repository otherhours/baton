# Editor / ADE Adapter Protocol (v2)

This contract connects a native editor diff view (VS Code `CommentController`, Zed, or T3 Code) to a running `baton` daemon so gutter comments, agent verdicts, and human acceptance stay synchronized in real time.

## 1. Discovery & Authentication

Read the owner-only (`0600`) runtime state file:

- Path: `${BATON_DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/baton}/runtime.json` (or `runtime-<port>.json` when running on a non-default port)
- Shape: `{ "app": "baton", "pid": 12345, "port": 4310, "token": "<base64url>", "startedAt": "..." }`
- Send `X-Baton-Token: <token>` (or `?token=<token>` for clients that cannot set headers) on every mutating request (`POST`, `PATCH`, `DELETE`) and on `GET /api/sessions/:id/wait`. Set `BATON_REQUIRE_READ_TOKEN=1` on shared hosts to also require the token on read and SSE endpoints.
- Verify server identity via `GET http://127.0.0.1:<port>/api/health` (never leaks the token).
- Non-loopback `Host` headers (or mismatched ports) and disallowed `Origin` headers are rejected with HTTP `403` to prevent DNS rebinding and cross-origin abuse.

## 2. Session-Scoped REST Endpoints

Base URL: `http://127.0.0.1:<port>/api/sessions/<sessionId>`

| Method & Path | Purpose |
| --- | --- |
| `GET /` | Fetch full `ReviewSessionSnapshot` (optional `?round=<n>`) |
| `GET /export?format=md\|json` | Export a standalone Markdown review report or JSON snapshot (optional `?round=<n>`; unknown `format` falls back to `md`) |
| `GET /rounds/:n` | Fetch historical round metadata, unified patch, and delta previews |
| `GET /events` | Subscribe to Server-Sent Events (`SessionEvent` JSON frames, with `: keepalive` heartbeats every 25s) |
| `GET /wait?timeout=<sec>&replay=1` | Wait for next decision (optional timeout returning HTTP `408`, or `replay=1` to return `lastDecision` immediately) |
| `POST /annotations` | Push a gutter comment (`surface: "diff"`, `target`, `anchor: "line N"`, `side: "old"\|"new"`, optional `diffLineStart`/`diffLineEnd`/`diffLineText`/`clientId`, `comment`, `source: "ide-adapter"`). Server accepts `diff \| plan \| diagram \| dom \| walkthrough`; `"diagram"` is retained for wire compatibility only. |
| `PATCH /annotations/:annId` | Update `comment` or `status` (`open \| accepted \| reopened \| addressed \| disputed \| deferred`) |
| `DELETE /annotations/:annId` | Remove an annotation |
| `POST /resolutions` | Attach agent verdicts (`fixed \| disputed \| deferred \| question`) + explanations + evidence refs (accepts an array or `{ resolutions: [...] }`) |
| `POST /focus` | Broadcast `focus_annotation` so the companion browser cockpit / live app scrolls & pulses the target |

Top-level daemon endpoints also include `GET /api/sessions` and `POST /api/shutdown`. Session cockpit endpoints (`POST /rounds`, `POST /answers`, `POST /submit`, `POST /reset`, `POST /close`) share the same session base URL.

## 3. SSE Events to Handle in the Editor

| Event `type` | Recommended editor action |
| --- | --- |
| `snapshot` / `session_updated` / `round_updated` | Replace local gutter thread map with `evt.session.annotations` and `evt.session.resolutions`. |
| `annotation_added` | Create gutter thread if `surface === "diff"` (compare optional `clientId` to suppress your own echoed POST). |
| `annotation_updated` | Refresh thread body and status badge (`accepted`, `reopened`, `addressed`, `disputed`). |
| `annotation_removed` | Dispose matching gutter thread. |
| `resolution_updated` | Append agent verdict reply + evidence ref to the gutter thread. |
| `focus_annotation` | Reveal the file and line in the editor when `surface === "diff"`. |
| `submitted` | Update status bar (`Round N: approved / working / dismissed`). |
| `reset` | Clear local gutter state and reload from `evt.session`. |
| `closed` | Disconnect SSE cleanly and clear ephemeral status bar state. |

Other `SessionEvent` frames (`answer_updated`, `sessions_changed`) may also arrive and can be safely ignored by diff-only adapters.
