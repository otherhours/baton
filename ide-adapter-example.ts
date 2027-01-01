/**
 * Two-way example of an ADE/IDE native diff adapter talking to a running baton v2 daemon.
 *
 * Usage:
 *   node ide-adapter-example.ts [sessionId] [target] [anchor] [comment]
 *   node ide-adapter-example.ts --listen [sessionId]
 */
import { readRuntimeFile, resolveDataDir } from "./src/security.ts";

const args = process.argv.slice(2);
const listenOnly = args.includes("--listen");
const positional = args.filter((a) => !a.startsWith("--"));

const dataDir = resolveDataDir();
const runtime = readRuntimeFile(dataDir);
if (!runtime) {
  console.error(`No baton runtime.json found in ${dataDir}. Start baton first.`);
  process.exit(1);
}

const baseUrl = `http://127.0.0.1:${runtime.port}`;
const sessionsRes = await fetch(`${baseUrl}/api/sessions`);
const { sessions } = (await sessionsRes.json()) as {
  sessions: Array<{ sessionId: string; roundNumber: number }>;
};
const sessionId = positional[0] ?? sessions[0]?.sessionId;
if (!sessionId) {
  console.error("No active baton sessions found.");
  process.exit(1);
}

const sessionApi = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}`;

if (!listenOnly) {
  const target = positional[1] ?? "src/hooks/useTasks.ts";
  const anchor = positional[2] ?? "line 44";
  const comment =
    positional[3] ??
    "Add a cancellation guard (AbortController or request id) so slower earlier searches cannot overwrite newer results.";

  const res = await fetch(`${sessionApi}/annotations`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-baton-token": runtime.token,
    },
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
  console.log("Pushed native diff annotation:");
  console.log(JSON.stringify(await res.json(), null, 2));
}

console.log(`Listening to SSE events on ${sessionApi}/events (Ctrl+C to stop)...`);
const sseRes = await fetch(`${sessionApi}/events`);
if (!sseRes.ok || !sseRes.body) {
  console.error("Failed to open SSE stream:", sseRes.status);
  process.exit(1);
}

const decoder = new TextDecoder();
let buf = "";
for await (const chunk of sseRes.body) {
  buf += decoder.decode(chunk, { stream: true });
  const parts = buf.split("\n\n");
  buf = parts.pop() ?? "";
  for (const frame of parts) {
    if (!frame.startsWith("data: ")) continue;
    const evt = JSON.parse(frame.slice(6)) as { type: string; [k: string]: unknown };
    if (evt.type === "snapshot") continue;
    console.log(`[SSE ${evt.type}]`, JSON.stringify(evt));
  }
}
