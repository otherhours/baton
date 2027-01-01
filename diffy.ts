import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReviewDecision, ReviewSessionSnapshot } from "./protocol.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverScript = join(__dirname, "server.ts");
const DEFAULT_PORT = 4310;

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

async function checkDiffyHealth(port: number): Promise<"diffy" | "busy" | "free"> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return "busy";
    const data = (await res.json()) as { app?: string };
    return data.app === "diffy" ? "diffy" : "busy";
  } catch (err) {
    const code =
      err && typeof err === "object" && "cause" in err && err.cause && typeof err.cause === "object" && "code" in err.cause
        ? String((err.cause as { code?: unknown }).code)
        : "";
    if (code === "ECONNREFUSED") return "free";
    return "busy";
  } finally {
    clearTimeout(timer);
  }
}

async function pickFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      const chosen = typeof addr === "object" && addr ? addr.port : 0;
      probe.close(() => resolvePort(chosen));
    });
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForServerReady(port: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await checkDiffyHealth(port)) === "diffy") return true;
    await sleep(60);
  }
  return false;
}

const repoRoot = process.cwd();
const explicitPortRaw = getFlag("--port");
const portRaw = explicitPortRaw ?? String(DEFAULT_PORT);
const requestedPort = Number.parseInt(portRaw, 10);
if (Number.isNaN(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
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
const shouldClose = hasFlag("--close");
const clearDraft = hasFlag("--reset");

if (shouldClose) {
  const state = await checkDiffyHealth(requestedPort);
  if (state === "diffy") {
    await fetch(`http://127.0.0.1:${requestedPort}/api/shutdown`, { method: "POST" });
    console.error(`diffy server closed: http://localhost:${requestedPort}`);
    process.exit(0);
  }
  console.error(`No diffy server running on port ${requestedPort}`);
  process.exit(0);
}

for (const [label, filePath] of [
  ["--before", beforePath],
  ["--after", afterPath],
] as const) {
  if (filePath && !existsSync(resolve(repoRoot, filePath))) {
    console.error(`File not found for ${label}: ${filePath}`);
    process.exit(2);
  }
}

let activePort = requestedPort === 0 ? await pickFreePort() : requestedPort;
let health = await checkDiffyHealth(activePort);
let reusedExisting = false;

if (health === "diffy") {
  reusedExisting = true;
} else {
  if (health === "busy") {
    if (explicitPortRaw) {
      console.error(`Port ${activePort} is already in use by another process.`);
      process.exit(2);
    }
    const fallbackPort = await pickFreePort();
    console.error(
      `Default port ${activePort} is busy; starting diffy on http://localhost:${fallbackPort} instead.`,
    );
    activePort = fallbackPort;
  }

  const serverArgs = [
    serverScript,
    "--port",
    String(activePort),
    "--repo",
    repoRoot,
    "--plan",
    planPath,
    "--session",
    sessionId,
  ];
  if (baseRef) serverArgs.push("--base", baseRef);
  if (beforePath) serverArgs.push("--before", beforePath);
  if (afterPath) serverArgs.push("--after", afterPath);
  if (appUrl) serverArgs.push("--url", appUrl);

  const child = spawn(process.execPath, serverArgs, {
    detached: true,
    stdio: "ignore",
    cwd: __dirname,
  });
  child.unref();

  const ready = await waitForServerReady(activePort);
  if (!ready) {
    console.error(`Timed out waiting for diffy server on port ${activePort}`);
    process.exit(2);
  }
}

const baseUrl = `http://127.0.0.1:${activePort}`;
const displayUrl = `http://localhost:${activePort}`;

const updateRes = await fetch(`${baseUrl}/api/session`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    repoRoot,
    planPath,
    baseRef: baseRef ?? null,
    beforePath: beforePath ?? null,
    afterPath: afterPath ?? null,
    appUrl: appUrl ?? null,
    sessionId,
    clearDraft,
  }),
});

if (!updateRes.ok) {
  console.error(`Failed to update diffy session: ${await updateRes.text()}`);
  process.exit(2);
}

const snap = (await updateRes.json()) as ReviewSessionSnapshot;

// Status always goes to stderr so stdout stays clean for JSON or prompt parsing.
console.error(
  `diffy session ${reusedExisting ? "updated" : "ready"}: ${displayUrl}`,
);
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
  `Waiting for Approve, Send Feedback, or Dismiss. Open ${displayUrl} when ready.`,
);

if (shouldOpen) {
  openBrowser(displayUrl);
}

let decision: ReviewDecision;
try {
  const waitRes = await fetch(`${baseUrl}/api/wait`);
  if (!waitRes.ok) {
    throw new Error(`HTTP ${waitRes.status}: ${await waitRes.text()}`);
  }
  decision = (await waitRes.json()) as ReviewDecision;
} catch (err) {
  console.error(
    `diffy wait interrupted: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(130);
}

const phaseNote =
  decision.decision === "dismissed"
    ? "session remains open until Close Server or --close"
    : decision.decision === "annotated" || decision.annotations.length > 0
      ? "server stays live for your follow-up edits"
      : "server stays live until Close Server or --close";

console.error(
  `diffy decision (${decision.decision}): ${displayUrl} (${phaseNote})`,
);

if (asJson) {
  process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
} else {
  process.stdout.write(`${decision.agentPrompt}\n`);
}

process.exit(decision.decision === "approved" ? 0 : 1);
