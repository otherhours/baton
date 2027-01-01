/**
 * Minimal example of an ADE/IDE native diff adapter talking to the shared
 * review session server.
 *
 * In a real editor extension (VS Code CommentController, Zed, T3 Code):
 *   1. Listen to the user submitting a gutter comment in the native diff pane.
 *   2. POST { surface: "diff", target, anchor, side, comment, source: "ide-adapter" }
 *      to /api/annotations.
 *   3. Subscribe to GET /api/events (SSE) to mirror annotations from the webview
 *      back into the editor gutter or status bar.
 */

const baseUrl = process.argv[2] ?? "http://localhost:4310";
const target = process.argv[3] ?? "src/hooks/useTasks.ts";
const anchor = process.argv[4] ?? "line 44";
const comment =
  process.argv[5] ??
  "Add a cancellation guard (AbortController or request id) so slower earlier searches cannot overwrite newer results.";

const res = await fetch(`${baseUrl}/api/annotations`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    surface: "diff",
    target,
    anchor,
    side: "new",
    comment,
    source: "ide-adapter",
  }),
});

if (!res.ok) {
  console.error("Failed to push annotation:", res.status, await res.text());
  process.exit(1);
}

const created = await res.json();
console.log("Pushed native diff annotation into live session:");
console.log(JSON.stringify(created, null, 2));
