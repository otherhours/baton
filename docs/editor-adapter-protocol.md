# Editor / ADE Adapter Protocol (v2)

This contract connects a native editor diff view (VS Code `CommentController`, Zed, or T3 Code) to a running `baton` daemon so gutter comments, agent verdicts, and human acceptance stay synchronized in real time.

## 1. Discovery & Authentication

Read the owner-only (`0600`) runtime state file:

- Path: `${BATON_DATA_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/baton}/runtime.json`
- Shape: `{ "app": "baton", "pid": 12345, "port": 4310, "token": "<base64url>", "startedAt": "..." }`
- Send `X-Baton-Token: <token>` on every mutating request (`POST`, `PATCH`, `DELETE`) and on `GET /api/sessions/:id/wait`.
- Verify server identity via `GET http://127.0.0.1:<port>/api/health` (never leaks the token).

## 2. Session-Scoped REST Endpoints

Base URL: `http://127.0.0.1:<port>/api/sessions/<sessionId>`

| Method & Path | Purpose |
| --- | --- |
| `GET /` | Fetch full `ReviewSessionSnapshot` (optional `?round=<n>`) |
| `GET /events` | Subscribe to Server-Sent Events (`SessionEvent` JSON frames) |
| `POST /annotations` | Push a gutter comment (`surface: "diff"`, `target`, `anchor: "line N"`, `side: "old"|"new"`, `comment`, `source: "ide-adapter"`) |
| `PATCH /annotations/:annId` | Update `comment` or `status` (`open | accepted | reopened | addressed | disputed | deferred`) |
| `DELETE /annotations/:annId` | Remove an annotation |
| `POST /resolutions` | Attach agent verdicts (`fixed | disputed | deferred | question`) + explanations + evidence refs |
| `POST /focus` | Broadcast `focus_annotation` so the companion browser cockpit / live app scrolls & pulses the target |

## 3. SSE Events to Handle in the Editor

| Event `type` | Recommended editor action |
| --- | --- |
| `snapshot` / `session_updated` / `round_updated` | Replace local gutter thread map with `evt.session.annotations` and `evt.session.resolutions`. |
| `annotation_added` | Create gutter thread if `surface === "diff"` (skip duplicating if you originated the POST). |
| `annotation_updated` | Refresh thread body and status badge (`accepted`, `reopened`, `addressed`, `disputed`). |
| `annotation_removed` | Dispose matching gutter thread. |
| `resolution_updated` | Append agent verdict reply + evidence ref to the gutter thread. |
| `focus_annotation` | Reveal the file and line in the editor when `surface === "diff"`. |
| `submitted` | Update status bar (`Round N: approved / working / dismissed`). |
| `closed` | Disconnect SSE cleanly and clear ephemeral status bar state. |
