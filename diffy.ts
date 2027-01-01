import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { startReviewServer } from "./server.ts";

function getFlag(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith("--")) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.unref();
}

const repoRoot = process.cwd();
const portRaw = getFlag("--port") ?? "0";
const port = Number.parseInt(portRaw, 10);
if (Number.isNaN(port) || port < 0 || port > 65535) {
  console.error(`Invalid --port: ${portRaw}`);
  process.exit(2);
}

const planPath = getFlag("--plan") ?? "examples/plan-bulk-actions.md";
const baseRef = getFlag("--base");
const beforePath = getFlag("--before");
const afterPath = getFlag("--after");
const appUrl = getFlag("--url");
const sessionId = getFlag("--session") ?? "diffy-session";
const asJson = hasFlag("--json");
const shouldOpen = hasFlag("--open") && !hasFlag("--no-open");

for (const [label, filePath] of [
  ["--before", beforePath],
  ["--after", afterPath],
] as const) {
  if (filePath && !existsSync(resolve(repoRoot, filePath))) {
    console.error(`File not found for ${label}: ${filePath}`);
    process.exit(2);
  }
}

const running = await startReviewServer({
  port,
  repoRoot,
  planPath,
  baseRef,
  beforePath,
  afterPath,
  appUrl,
  sessionId,
  once: true,
});

// Status always goes to stderr so stdout stays clean for JSON or prompt parsing.
const snap = running.getSnapshot();
console.error(`diffy session ready: ${running.url}`);
console.error(
  `diffy diff ready: base=${snap.resolvedBaseRef ?? snap.baseRef} files=${snap.diffFiles.length}`,
);
if (snap.diffFallbackReason) {
  console.error(`diffy diff note: ${snap.diffFallbackReason}`);
}
if (snap.diffError) {
  console.error(`diffy diff error: ${snap.diffError}`);
}
if (beforePath || afterPath || appUrl) {
  console.error(
    `diffy visual attached: before=${beforePath ?? "none"} after=${afterPath ?? "none"} url=${appUrl ?? "none"}`,
  );
}
console.error(
  `Waiting for Approve, Send Feedback, or Dismiss. Open ${running.url} when ready.`,
);

if (shouldOpen) {
  openBrowser(running.url);
}

const onSignal = async () => {
  await running.close();
  console.error(`diffy session stopped: ${running.url} (server closed)`);
  process.exit(130);
};
process.once("SIGINT", () => void onSignal());
process.once("SIGTERM", () => void onSignal());

const decision = await running.waitForDecision();
await running.close();
console.error(
  `diffy session finished (${decision.decision}): ${running.url} (server closed)`,
);

if (asJson) {
  process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
} else {
  process.stdout.write(`${decision.agentPrompt}\n`);
}

process.exit(decision.decision === "approved" ? 0 : 1);
