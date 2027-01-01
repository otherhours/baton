import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePlanQuestions, parseUnifiedDiff } from "./parsePlan.ts";
import {
  formatAgentPrompt,
  type DecisionKind,
  type DiffFile,
  type ReviewAnnotation,
  type ReviewAnswer,
  type ReviewDecision,
  type ReviewDraft,
  type ReviewSessionSnapshot,
  type ReviewSurface,
  type SessionEvent,
  type SessionPhase,
  type VisualArtifact,
} from "./protocol.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = __dirname;
const defaultDraftsDir = join(__dirname, ".drafts");
const uiHtmlPath = join(__dirname, "ui.html");

export interface ServerOptions {
  port?: number;
  repoRoot?: string;
  planPath?: string;
  baseRef?: string;
  beforePath?: string;
  afterPath?: string;
  appUrl?: string;
  sessionId?: string;
  once?: boolean;
}

export interface RunningReviewServer {
  url: string;
  port: number;
  getSnapshot: () => ReviewSessionSnapshot;
  waitForDecision: () => Promise<ReviewDecision>;
  close: () => Promise<void>;
}

const VALID_SURFACES = new Set<ReviewSurface>(["diff", "plan", "diagram", "dom"]);
const VALID_DECISIONS = new Set<DecisionKind>(["approved", "annotated", "dismissed"]);

function contentTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".svg":
      return "image/svg+xml; charset=utf-8";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return "application/octet-stream";
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return (text ? JSON.parse(text) : {}) as T;
}

function isSafeHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export async function startReviewServer(
  options: ServerOptions = {},
): Promise<RunningReviewServer> {
  const requestedPort = options.port ?? 4310;
  let repoRoot = resolve(options.repoRoot ?? defaultRepoRoot);
  let planPath = options.planPath ?? "examples/plan-bulk-actions.md";
  let explicitBaseRef = options.baseRef?.trim() || undefined;
  let requestedBaseRef = explicitBaseRef ?? "auto";
  let sessionId = options.sessionId ?? "demo-session";
  let beforePathOpt = options.beforePath;
  let afterPathOpt = options.afterPath;
  let beforeFile = beforePathOpt ? resolve(repoRoot, beforePathOpt) : undefined;
  let afterFile = afterPathOpt ? resolve(repoRoot, afterPathOpt) : undefined;
  let appUrl = isSafeHttpUrl(options.appUrl) ? options.appUrl : undefined;
  let draftFile = join(defaultDraftsDir, `${sessionId}.json`);
  let assetVersion = 1;

  interface GitResult {
    ok: boolean;
    stdout: string;
    stderr: string;
  }

  function runGit(args: string[]): GitResult {
    try {
      const stdout = execFileSync("git", args, {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 20 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, stdout, stderr: "" };
    } catch (err) {
      const stdout =
        err && typeof err === "object" && "stdout" in err && typeof err.stdout === "string"
          ? err.stdout
          : "";
      const stderr =
        err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string"
          ? err.stderr
          : err instanceof Error
            ? err.message
            : "";
      return { ok: false, stdout, stderr };
    }
  }

  function refExists(ref: string): boolean {
    return runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).ok;
  }

  function resolveDefaultBaseRef(): string | null {
    const candidates: string[] = ["main", "master"];
    const originHead = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    if (originHead.ok && originHead.stdout.trim()) {
      candidates.push(originHead.stdout.trim());
    }
    candidates.push("origin/main", "origin/master", "HEAD");

    for (const candidate of candidates) {
      if (refExists(candidate)) return candidate;
    }
    return null;
  }

  function collectUntrackedDiffs(): string[] {
    const chunks: string[] = [];
    const untracked = runGit([
      "-c",
      "core.quotepath=false",
      "ls-files",
      "--others",
      "--exclude-standard",
    ]);
    if (!untracked.ok) return chunks;
    for (const file of untracked.stdout.split(/\r?\n/).filter(Boolean)) {
      const patch = runGit([
        "-c",
        "core.quotepath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-index",
        "--unified=3",
        "/dev/null",
        file,
      ]);
      // `git diff --no-index` exits 1 when differences exist, while writing the patch to stdout.
      if (patch.stdout.trim()) chunks.push(patch.stdout);
    }
    return chunks;
  }

  function diffAgainst(ref: string): { files: DiffFile[]; error?: string } {
    const chunks: string[] = [];
    const tracked = runGit([
      "-c",
      "core.quotepath=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--unified=3",
      ref,
    ]);
    if (!tracked.ok && !tracked.stdout.trim()) {
      return {
        files: [],
        error: tracked.stderr.trim() || `git diff failed against "${ref}".`,
      };
    }
    if (tracked.stdout.trim()) chunks.push(tracked.stdout);
    chunks.push(...collectUntrackedDiffs());
    return { files: parseUnifiedDiff(chunks.join("\n")) };
  }

  interface LoadedDiff {
    resolvedBaseRef: string | null;
    diffFallbackReason?: string;
    diffError?: string;
    files: DiffFile[];
  }

  function loadDiffFiles(): LoadedDiff {
    const insideRepo = runGit(["rev-parse", "--is-inside-work-tree"]);
    if (!insideRepo.ok) {
      return {
        resolvedBaseRef: null,
        diffError: `Not a git repository: ${repoRoot}`,
        files: [],
      };
    }

    if (explicitBaseRef) {
      if (!refExists(explicitBaseRef)) {
        return {
          resolvedBaseRef: null,
          diffError: `Base ref "${explicitBaseRef}" could not be resolved in this git repository.`,
          files: [],
        };
      }
      const result = diffAgainst(explicitBaseRef);
      return {
        resolvedBaseRef: explicitBaseRef,
        diffError: result.error,
        files: result.files,
      };
    }

    const defaultRef = resolveDefaultBaseRef();
    if (!defaultRef) {
      const chunks: string[] = [];
      const staged = runGit([
        "-c",
        "core.quotepath=false",
        "diff",
        "--cached",
        "--no-color",
        "--no-ext-diff",
        "--unified=3",
      ]);
      const unstaged = runGit([
        "-c",
        "core.quotepath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--unified=3",
      ]);
      if (staged.stdout.trim()) chunks.push(staged.stdout);
      if (unstaged.stdout.trim()) chunks.push(unstaged.stdout);
      chunks.push(...collectUntrackedDiffs());
      return {
        resolvedBaseRef: null,
        diffFallbackReason: "Repository has no commits yet; showing staged, unstaged, and untracked changes.",
        files: parseUnifiedDiff(chunks.join("\n")),
      };
    }

    const primary = diffAgainst(defaultRef);
    if (primary.files.length > 0 || primary.error) {
      return {
        resolvedBaseRef: defaultRef,
        diffError: primary.error,
        files: primary.files,
      };
    }

    if (refExists("HEAD~1")) {
      const fallback = diffAgainst("HEAD~1");
      if (fallback.files.length > 0) {
        return {
          resolvedBaseRef: "HEAD~1",
          diffFallbackReason: `No changes vs ${defaultRef}; showing latest commit (HEAD~1 to working tree).`,
          files: fallback.files,
        };
      }
    }

    return {
      resolvedBaseRef: defaultRef,
      files: [],
    };
  }

  function loadPlanMarkdown(): string {
    const fullPath = resolve(repoRoot, planPath);
    if (!existsSync(fullPath)) {
      return `# Missing plan\n\nCould not find \`${planPath}\`.`;
    }
    return readFileSync(fullPath, "utf8");
  }

  function buildVisual(): VisualArtifact | null {
    if (!beforeFile && !afterFile && !appUrl) return null;
    return {
      label: afterPathOpt ?? beforePathOpt ?? appUrl ?? "visual",
      beforeUrl: beforeFile ? `/api/asset?kind=before&v=${assetVersion}` : undefined,
      afterUrl: afterFile ? `/api/asset?kind=after&v=${assetVersion}` : undefined,
      appUrl,
    };
  }

  function loadDraft(): ReviewDraft {
    if (existsSync(draftFile)) {
      try {
        const parsed = JSON.parse(readFileSync(draftFile, "utf8")) as ReviewDraft;
        if (parsed && Array.isArray(parsed.annotations) && parsed.answers) {
          return parsed;
        }
      } catch {
        // ignore corrupted draft
      }
    }
    return { sessionId, annotations: [], answers: {}, notes: "" };
  }

  function saveDraft(nextDraft: ReviewDraft): void {
    mkdirSync(defaultDraftsDir, { recursive: true });
    writeFileSync(draftFile, JSON.stringify(nextDraft, null, 2), "utf8");
  }

  let draft = loadDraft();
  let lastDecision: ReviewDecision | null = null;
  let phase: SessionPhase = "reviewing";
  const sseClients = new Set<ServerResponse>();
  const waiters = new Set<(decision: ReviewDecision) => void>();
  let resolveDecision: ((decision: ReviewDecision) => void) | null = null;
  const decisionPromise = new Promise<ReviewDecision>((resolvePromise) => {
    resolveDecision = resolvePromise;
  });

  function buildSnapshot(): ReviewSessionSnapshot {
    const planMarkdown = loadPlanMarkdown();
    const diff = loadDiffFiles();
    return {
      sessionId,
      repoRoot,
      planPath,
      planMarkdown,
      questions: parsePlanQuestions(planMarkdown),
      baseRef: requestedBaseRef,
      resolvedBaseRef: diff.resolvedBaseRef,
      diffFallbackReason: diff.diffFallbackReason,
      diffError: diff.diffError,
      diffFiles: diff.files,
      visual: buildVisual(),
      annotations: draft.annotations,
      answers: draft.answers,
      notes: draft.notes,
      phase,
      lastDecision,
    };
  }

  function nextPhaseFor(decision: ReviewDecision): SessionPhase {
    if (decision.decision === "dismissed") return "dismissed";
    if (decision.decision === "annotated" || decision.annotations.length > 0) {
      return "working";
    }
    return "approved";
  }

  function closeServerSoon(): void {
    broadcast({ type: "closed" });
    setImmediate(() => {
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      server.close(() => {
        if (!options.once) {
          process.exit(0);
        }
      });
    });
  }

  function broadcast(event: SessionEvent): void {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      client.write(payload);
    }
  }

  const server = createServer(async (req, res) => {
    const baseAddr = server.address() as AddressInfo | null;
    const activePort = baseAddr?.port ?? requestedPort;
    const url = new URL(req.url ?? "/", `http://localhost:${activePort}`);
    const method = req.method ?? "GET";

    try {
      if (method === "GET" && url.pathname === "/") {
        const html = readFileSync(uiHtmlPath, "utf8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (method === "GET" && url.pathname === "/api/asset") {
        const kind = url.searchParams.get("kind");
        const target =
          kind === "before" ? beforeFile : kind === "after" ? afterFile : undefined;
        if (!target || !existsSync(target)) {
          sendJson(res, 404, { error: "Visual asset not configured" });
          return;
        }
        res.writeHead(200, {
          "content-type": contentTypeFor(target),
          "cache-control": "no-store",
        });
        res.end(readFileSync(target));
        return;
      }

      if (method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          app: "diffy",
          port: activePort,
          sessionId,
          phase,
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/session") {
        sendJson(res, 200, buildSnapshot());
        return;
      }

      if (method === "POST" && url.pathname === "/api/session") {
        const body = await readJsonBody<{
          repoRoot?: string;
          planPath?: string;
          baseRef?: string | null;
          beforePath?: string | null;
          afterPath?: string | null;
          appUrl?: string | null;
          sessionId?: string;
          clearDraft?: boolean;
        }>(req);

        const nextSessionId = body.sessionId?.trim() || sessionId;
        const sessionChanged = nextSessionId !== sessionId;
        const startingNewRound = sessionChanged || phase !== "reviewing" || Boolean(body.clearDraft);

        if (body.repoRoot?.trim()) {
          repoRoot = resolve(body.repoRoot.trim());
        }
        if (body.planPath?.trim()) {
          planPath = body.planPath.trim();
        }
        if (body.baseRef !== undefined) {
          explicitBaseRef = body.baseRef?.trim() || undefined;
          requestedBaseRef = explicitBaseRef ?? "auto";
        }
        if (body.beforePath !== undefined) {
          beforePathOpt = body.beforePath?.trim() || undefined;
          beforeFile = beforePathOpt ? resolve(repoRoot, beforePathOpt) : undefined;
        }
        if (body.afterPath !== undefined) {
          afterPathOpt = body.afterPath?.trim() || undefined;
          afterFile = afterPathOpt ? resolve(repoRoot, afterPathOpt) : undefined;
        }
        if (body.appUrl !== undefined) {
          appUrl = isSafeHttpUrl(body.appUrl ?? undefined) ? body.appUrl ?? undefined : undefined;
        }

        if (sessionChanged) {
          sessionId = nextSessionId;
          draftFile = join(defaultDraftsDir, `${sessionId}.json`);
          draft = body.clearDraft
            ? { sessionId, annotations: [], answers: {}, notes: "" }
            : loadDraft();
          lastDecision = null;
        } else if (startingNewRound) {
          draft = {
            sessionId,
            annotations: [],
            answers: body.clearDraft ? {} : draft.answers,
            notes: "",
          };
          saveDraft(draft);
        }

        assetVersion += 1;
        phase = "reviewing";
        const session = buildSnapshot();
        broadcast({ type: "session_updated", session });
        sendJson(res, 200, session);
        return;
      }

      if (method === "GET" && url.pathname === "/api/wait") {
        let settled = false;
        const finish = (decision: ReviewDecision) => {
          if (settled) return;
          settled = true;
          waiters.delete(finish);
          sendJson(res, 200, decision);
        };
        waiters.add(finish);
        res.on("close", () => {
          if (!settled && !res.writableEnded) {
            settled = true;
            waiters.delete(finish);
          }
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/shutdown") {
        sendJson(res, 200, { ok: true, closing: true });
        closeServerSoon();
        return;
      }

      if (method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(
          `data: ${JSON.stringify({ type: "snapshot", session: buildSnapshot() })}\n\n`,
        );
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/annotations") {
        const body = await readJsonBody<{
          surface?: ReviewSurface;
          target?: string;
          anchor?: string;
          side?: "old" | "new";
          xPct?: number;
          yPct?: number;
          comment?: string;
          source?: "ide-adapter" | "webview" | "agent";
        }>(req);

        if (
          !body.surface ||
          !VALID_SURFACES.has(body.surface) ||
          !body.target?.trim() ||
          !body.anchor?.trim() ||
          !body.comment?.trim()
        ) {
          sendJson(res, 400, {
            error: "Required: surface (diff|plan|diagram|dom), target, anchor, comment",
          });
          return;
        }

        const annotation: ReviewAnnotation = {
          id: randomUUID().slice(0, 8),
          surface: body.surface,
          target: body.target.trim(),
          anchor: body.anchor.trim(),
          side: body.side,
          xPct: typeof body.xPct === "number" ? body.xPct : undefined,
          yPct: typeof body.yPct === "number" ? body.yPct : undefined,
          comment: body.comment.trim(),
          source: body.source ?? "webview",
          createdAt: new Date().toISOString(),
        };

        draft.annotations.push(annotation);
        saveDraft(draft);
        broadcast({ type: "annotation_added", annotation });
        sendJson(res, 201, annotation);
        return;
      }

      if (method === "DELETE" && url.pathname.startsWith("/api/annotations/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/annotations/".length));
        const beforeCount = draft.annotations.length;
        draft.annotations = draft.annotations.filter((item) => item.id !== id);
        if (draft.annotations.length === beforeCount) {
          sendJson(res, 404, { error: "Annotation not found" });
          return;
        }
        saveDraft(draft);
        broadcast({ type: "annotation_removed", id });
        sendJson(res, 200, { deleted: id });
        return;
      }

      if (method === "POST" && url.pathname === "/api/answers") {
        const body = await readJsonBody<{
          questionId?: string;
          selected?: string[];
          note?: string;
        }>(req);

        if (!body.questionId?.trim() || !Array.isArray(body.selected)) {
          sendJson(res, 400, { error: "Required: questionId, selected[]" });
          return;
        }

        const answer: ReviewAnswer = {
          questionId: body.questionId.trim(),
          selected: body.selected,
          note: body.note?.trim() || undefined,
          updatedAt: new Date().toISOString(),
        };

        draft.answers[answer.questionId] = answer;
        saveDraft(draft);
        broadcast({ type: "answer_updated", answer });
        sendJson(res, 200, answer);
        return;
      }

      if (method === "POST" && url.pathname === "/api/submit") {
        const body = await readJsonBody<{
          decision?: DecisionKind;
          notes?: string;
        }>(req);

        if (!body.decision || !VALID_DECISIONS.has(body.decision)) {
          sendJson(res, 400, {
            error: "Required: decision (approved|annotated|dismissed)",
          });
          return;
        }

        const planMarkdown = loadPlanMarkdown();
        const questions = parsePlanQuestions(planMarkdown);
        const answers = Object.values(draft.answers);
        const notes = body.notes?.trim() || undefined;
        draft.notes = notes ?? "";
        saveDraft(draft);

        const decision: ReviewDecision = {
          sessionId,
          decision: body.decision,
          notes,
          annotations: [...draft.annotations],
          answers,
          agentPrompt: formatAgentPrompt(
            body.decision,
            draft.annotations,
            answers,
            questions,
            notes,
          ),
          submittedAt: new Date().toISOString(),
        };

        lastDecision = decision;
        phase = nextPhaseFor(decision);
        broadcast({ type: "submitted", decision, phase });

        if (!options.once) {
          console.log("\n=== ReviewDecision Submitted ===");
          console.log(JSON.stringify(decision, null, 2));
        }

        sendJson(res, 200, decision);

        for (const notify of [...waiters]) {
          notify(decision);
        }
        waiters.clear();

        if (resolveDecision) {
          const done = resolveDecision;
          resolveDecision = null;
          setImmediate(() => done(decision));
        }
        return;
      }

      if (method === "POST" && url.pathname === "/api/reset") {
        draft = { sessionId, annotations: [], answers: {}, notes: "" };
        lastDecision = null;
        phase = "reviewing";
        saveDraft(draft);
        const session = buildSnapshot();
        broadcast({ type: "reset", session });
        sendJson(res, 200, session);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : "Internal server error",
      });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  const liveUrl = `http://localhost:${addr.port}`;

  return {
    url: liveUrl,
    port: addr.port,
    getSnapshot: buildSnapshot,
    waitForDecision: () => decisionPromise,
    close: async () => {
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}

function readFlag(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return undefined;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number.parseInt(readFlag("--port") ?? "4310", 10);
  const repoRoot = readFlag("--repo");
  const planPath = readFlag("--plan") ?? "examples/plan-bulk-actions.md";
  const baseRef = readFlag("--base");
  const beforePath = readFlag("--before");
  const afterPath = readFlag("--after");
  const appUrl = readFlag("--url");
  const sessionId = readFlag("--session") ?? "diffy-session";

  const running = await startReviewServer({
    port,
    repoRoot,
    planPath,
    baseRef,
    beforePath,
    afterPath,
    appUrl,
    sessionId,
    once: false,
  });

  const snap = running.getSnapshot();
  console.log(`Hybrid Review Server listening at ${running.url}`);
  console.log(
    `Plan: ${planPath} | Base ref: ${snap.resolvedBaseRef ?? snap.baseRef} | Diff files: ${snap.diffFiles.length}`,
  );
  if (snap.diffFallbackReason) console.log(`Diff note: ${snap.diffFallbackReason}`);
  if (snap.diffError) console.log(`Diff error: ${snap.diffError}`);
  if (beforePath || afterPath || appUrl) {
    console.log(
      `Visual: before=${beforePath ?? "none"} after=${afterPath ?? "none"} url=${appUrl ?? "none"}`,
    );
  }
}
