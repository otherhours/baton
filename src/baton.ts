import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type {
  ReviewDecision,
  ReviewSessionSnapshot,
  SessionListItem,
} from "./protocol.ts";
import {
  defaultSessionIdForRepo,
  readRuntimeFile,
  resolveDataDir,
  sanitizeSessionId,
} from "./security.ts";
import { loadResolutionsFile, loadSummaryFile } from "./summary.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverScript = join(__dirname, "server.ts");
const DEFAULT_PORT = 4310;

const HELP_TEXT = `baton — comprehension-first local review cockpit

Usage:
  node baton.ts [options]

Options:
  --plan <path>            Optional Markdown plan with :::question / -multi / -text blocks
  --summary <path>         Optional walkthrough summary (.json or .md)
  --resolutions <path>     Optional agent verdicts JSON for previous-round annotations
  --base <ref>             Git base ref to compare against (auto-detected if omitted)
  --before <path>          Before screenshot/SVG asset path
  --after <path>           After screenshot/SVG asset path
  --url <url>              Running local app URL (http://localhost:PORT/) for DOM annotation
  --live-mode <mode>       iframe | tab | snippet (default: iframe)
  --insecure-localhost     Allow self-signed HTTPS loopback dev server in proxy
  --session <id>           Explicit session id (defaults to <repo>-<hash>)
  --port <n>               Server port (default: 4310)
  --data-dir <path>        Override storage dir (default: ~/.local/state/baton)
  --idle-minutes <n>       Optional idle timeout to auto-close inactive sessions
  --new-round              Force advancing to the next review round
  --reset                  Clear draft annotations, answers, and round history
  --json                   Print ReviewDecision v2 JSON on stdout
  --open                   Open the session URL in your browser
  --no-open                No-op (kept for compatibility)
  --list                   List active sessions on the running daemon
  --close                  Stop the daemon (or close only --session <id>)
  --close-all              Stop the daemon and all sessions
  --help, -h               Show this help text

Exit codes:
  0  approved
  1  annotated or dismissed
  2  startup/usage failure
`;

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

async function checkBatonHealth(port: number): Promise<"baton" | "busy" | "free"> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return "busy";
    const data = (await res.json()) as { app?: string };
    return data.app === "baton" ? "baton" : "busy";
  } catch (err) {
    const code =
      err &&
      typeof err === "object" &&
      "cause" in err &&
      err.cause &&
      typeof err.cause === "object" &&
      "code" in err.cause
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
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForServerReady(
  port: number,
  dataDir: string,
  timeoutMs = 6000,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await checkBatonHealth(port)) === "baton") {
      const runtime = readRuntimeFile(dataDir, port);
      if (runtime?.token) return runtime.token;
    }
    await sleep(60);
  }
  return null;
}

export async function runCli(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      options: {
        plan: { type: "string" },
        summary: { type: "string" },
        resolutions: { type: "string" },
        base: { type: "string" },
        before: { type: "string" },
        after: { type: "string" },
        url: { type: "string" },
        "live-mode": { type: "string" },
        "insecure-localhost": { type: "boolean", default: false },
        session: { type: "string" },
        port: { type: "string" },
        "data-dir": { type: "string" },
        "idle-minutes": { type: "string" },
        "new-round": { type: "boolean", default: false },
        reset: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        open: { type: "boolean", default: false },
        "no-open": { type: "boolean", default: false },
        list: { type: "boolean", default: false },
        close: { type: "boolean", default: false },
        "close-all": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error("Run `node baton.ts --help` for usage.");
    return 2;
  }

  const v = parsed.values;
  if (v.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const repoRoot = process.cwd();
  const dataDir = typeof v["data-dir"] === "string" ? resolve(v["data-dir"]) : resolveDataDir();
  const explicitPortRaw = typeof v.port === "string" ? v.port : undefined;
  const requestedPort = Number.parseInt(explicitPortRaw ?? String(DEFAULT_PORT), 10);
  if (Number.isNaN(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    console.error(`Invalid --port: ${explicitPortRaw}`);
    return 2;
  }

  const liveModeRaw = typeof v["live-mode"] === "string" ? v["live-mode"] : undefined;
  if (liveModeRaw && !["iframe", "tab", "snippet"].includes(liveModeRaw)) {
    console.error(`Invalid --live-mode: ${liveModeRaw}. Expected iframe, tab, or snippet.`);
    return 2;
  }

  let explicitSessionId: string | undefined;
  if (typeof v.session === "string") {
    try {
      explicitSessionId = sanitizeSessionId(v.session);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 2;
    }
  }

  if (v.list) {
    const state = await checkBatonHealth(requestedPort);
    if (state !== "baton") {
      console.error(`No baton server running on port ${requestedPort}`);
      return 0;
    }
    const res = await fetch(`http://127.0.0.1:${requestedPort}/api/sessions`);
    const data = (await res.json()) as { sessions: SessionListItem[] };
    if (v.json) {
      process.stdout.write(`${JSON.stringify(data.sessions, null, 2)}\n`);
    } else if (data.sessions.length === 0) {
      console.log("No active baton sessions.");
    } else {
      for (const s of data.sessions) {
        console.log(
          `${s.sessionId}  round=${s.roundNumber}  phase=${s.phase}  open=${s.openAnnotationCount}  repo=${s.repoRoot}  url=${s.url}`,
        );
      }
    }
    return 0;
  }

  if (v.close || v["close-all"]) {
    const state = await checkBatonHealth(requestedPort);
    if (state !== "baton") {
      console.error(`No baton server running on port ${requestedPort}`);
      return 0;
    }
    const runtime = readRuntimeFile(dataDir, requestedPort);
    if (!runtime?.token) {
      console.error(`Could not read runtime token from ${dataDir} for port ${requestedPort}.`);
      return 2;
    }
    const headers = { "x-baton-token": runtime.token };
    if (v.close && !v["close-all"] && explicitSessionId) {
      const res = await fetch(
        `http://127.0.0.1:${requestedPort}/api/sessions/${encodeURIComponent(explicitSessionId)}/close`,
        { method: "POST", headers, signal: AbortSignal.timeout(4000) },
      );
      if (!res.ok) {
        console.error(`Failed to close session ${explicitSessionId}: HTTP ${res.status}`);
        return 2;
      }
      console.error(`baton session closed: ${explicitSessionId}`);
      return 0;
    }
    const res = await fetch(`http://127.0.0.1:${requestedPort}/api/shutdown`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      console.error(`Failed to shut down baton server: HTTP ${res.status}`);
      return 2;
    }
    console.error(`baton server closed: http://127.0.0.1:${requestedPort}`);
    return 0;
  }

  const planPath = typeof v.plan === "string" ? v.plan : undefined;
  const summaryPath = typeof v.summary === "string" ? v.summary : undefined;
  const resolutionsPath = typeof v.resolutions === "string" ? v.resolutions : undefined;
  const beforePath = typeof v.before === "string" ? v.before : undefined;
  const afterPath = typeof v.after === "string" ? v.after : undefined;
  const appUrl = typeof v.url === "string" ? v.url : undefined;
  const baseRef = typeof v.base === "string" ? v.base : undefined;
  const idleMinutes = typeof v["idle-minutes"] === "string" ? v["idle-minutes"] : undefined;

  for (const [label, filePath] of [
    ["--plan", planPath],
    ["--summary", summaryPath],
    ["--resolutions", resolutionsPath],
    ["--before", beforePath],
    ["--after", afterPath],
  ] as const) {
    if (filePath && !existsSync(resolve(repoRoot, filePath))) {
      console.error(`File not found for ${label}: ${filePath}`);
      return 2;
    }
  }

  let summaryPayload = undefined;
  let resolutionsPayload = undefined;
  try {
    if (summaryPath) summaryPayload = loadSummaryFile(repoRoot, summaryPath);
    if (resolutionsPath) resolutionsPayload = loadResolutionsFile(repoRoot, resolutionsPath);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const sessionId = explicitSessionId ?? defaultSessionIdForRepo(repoRoot);
  let activePort = requestedPort === 0 ? await pickFreePort() : requestedPort;
  let health = await checkBatonHealth(activePort);
  let reusedExisting = false;
  let token: string | null = null;

  if (health === "baton") {
    reusedExisting = true;
    token = readRuntimeFile(dataDir, activePort)?.token ?? null;
    if (!token) {
      console.error(
        `A baton server is already running on port ${activePort}, but no matching runtime token was found in ${dataDir}. Pass --port <other> or --data-dir <dir>.`,
      );
      return 2;
    }
  } else {
    if (health === "busy") {
      if (explicitPortRaw) {
        console.error(`Port ${activePort} is already in use by another process.`);
        return 2;
      }
      const fallbackPort = await pickFreePort();
      console.error(
        `Default port ${activePort} is busy; starting baton on http://127.0.0.1:${fallbackPort} instead.`,
      );
      activePort = fallbackPort;
    }

    const serverArgs = [
      serverScript,
      "--port",
      String(activePort),
      "--data-dir",
      dataDir,
      "--repo",
      repoRoot,
      "--session",
      sessionId,
    ];
    if (idleMinutes) serverArgs.push("--idle-minutes", idleMinutes);

    const child = spawn(process.execPath, serverArgs, {
      detached: true,
      stdio: "ignore",
      cwd: __dirname,
      env: { ...process.env, BATON_DATA_DIR: dataDir },
    });
    child.unref();

    token = await waitForServerReady(activePort, dataDir);
    if (!token) {
      console.error(`Timed out waiting for baton server on port ${activePort}`);
      return 2;
    }
  }

  const baseUrl = `http://127.0.0.1:${activePort}`;
  const sessionApiUrl = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}`;
  const displayUrl = `http://127.0.0.1:${activePort}/s/${encodeURIComponent(sessionId)}`;
  const headers = {
    "content-type": "application/json",
    "x-baton-token": token,
  };

  const roundPayload: Record<string, unknown> = {
    repoRoot,
    clearDraft: Boolean(v.reset),
    startNewRound: Boolean(v["new-round"]),
  };
  if (planPath !== undefined) roundPayload.planPath = planPath;
  if (baseRef !== undefined) roundPayload.baseRef = baseRef;
  if (beforePath !== undefined) roundPayload.beforePath = beforePath;
  if (afterPath !== undefined) roundPayload.afterPath = afterPath;
  if (appUrl !== undefined) roundPayload.appUrl = appUrl;
  if (v["insecure-localhost"]) roundPayload.insecureLocalhost = true;
  if (liveModeRaw !== undefined) roundPayload.liveMode = liveModeRaw;
  if (summaryPayload !== undefined) roundPayload.summary = summaryPayload;
  if (resolutionsPayload !== undefined) roundPayload.resolutions = resolutionsPayload;

  const updateRes = await fetch(`${sessionApiUrl}/rounds`, {
    method: "POST",
    headers,
    body: JSON.stringify(roundPayload),
  });

  if (!updateRes.ok) {
    console.error(`Failed to update baton session: ${await updateRes.text()}`);
    return 2;
  }

  const snap = (await updateRes.json()) as ReviewSessionSnapshot & {
    resolutionWarnings?: string[];
  };

  // Status always goes to stderr so stdout stays clean for JSON or prompt parsing.
  console.error(
    `baton session ${reusedExisting ? "updated" : "ready"}: ${displayUrl} (round ${snap.roundNumber})`,
  );
  console.error(
    `baton diff ready: base=${snap.resolvedBaseRef ?? snap.baseRef} files=${snap.diffFiles.length}`,
  );
  if (snap.diffFallbackReason) console.error(`baton diff note: ${snap.diffFallbackReason}`);
  if (snap.diffError) console.error(`baton diff error: ${snap.diffError}`);
  if (snap.resolutionWarnings?.length) {
    for (const w of snap.resolutionWarnings) console.error(`baton resolution note: ${w}`);
  }
  if (snap.visual?.proxyUrl) {
    console.error(`baton live-app proxy: ${snap.visual.proxyUrl}`);
  } else if (snap.visual?.proxyError) {
    console.error(`baton live-app note: ${snap.visual.proxyError}`);
  }
  if (beforePath || afterPath) {
    console.error(
      `baton visual attached: before=${beforePath ?? "none"} after=${afterPath ?? "none"}`,
    );
  }
  console.error(
    `Waiting for Approve, Send Feedback, or Dismiss. Open ${displayUrl} when ready.`,
  );

  if (v.open && !v["no-open"]) {
    openBrowser(displayUrl);
  }

  let decision: ReviewDecision;
  try {
    const waitRes = await fetch(`${sessionApiUrl}/wait`, {
      headers: { "x-baton-token": token },
    });
    if (!waitRes.ok) {
      throw new Error(`HTTP ${waitRes.status}: ${await waitRes.text()}`);
    }
    decision = (await waitRes.json()) as ReviewDecision;
  } catch (err) {
    console.error(
      `baton wait interrupted: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 130;
  }

  const phaseNote =
    decision.decision === "dismissed"
      ? "session stays open until Close Server or --close"
      : decision.decision === "annotated" || decision.openAnnotations.length > 0
        ? "server stays live for your follow-up round"
        : "server stays live until Close Server or --close";

  console.error(
    `baton decision (${decision.decision}, round ${decision.roundNumber}): ${displayUrl} (${phaseNote})`,
  );

  if (v.json) {
    process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
  } else {
    process.stdout.write(`${decision.agentPrompt}\n`);
  }

  return decision.decision === "approved" ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
