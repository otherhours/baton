import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeRoundFileDeltaPreviews,
  computeRoundFileDeltas,
  hashPatch,
  loadDiff,
  type LoadedDiff,
} from "./git.ts";
import { parsePlan, parseUnifiedDiff } from "./parsePlan.ts";
import {
  formatAgentPrompt,
  isOpenStatus,
  VALID_ANNOTATION_STATUSES,
  VALID_DECISIONS,
  VALID_SURFACES,
  VALID_VERDICTS,
  type AnnotationResolution,
  type AnnotationStatus,
  type DecisionKind,
  type ReviewAnnotation,
  type ReviewAnswer,
  type ReviewDecision,
  type ReviewRound,
  type ReviewSessionSnapshot,
  type ReviewSummary,
  type ReviewSurface,
  type RoundDelta,
  type RoundListItem,
  type SessionEvent,
  type SessionListItem,
  type SessionPhase,
  type VisualArtifact,
} from "./protocol.ts";
import { buildInspectorSnippetUrl, ProxyManager } from "./proxy.ts";
import {
  confinePath,
  confineRealPath,
  defaultSessionIdForRepo,
  extractRequestToken,
  generateToken,
  isAllowedHostHeader,
  isAllowedOrigin,
  isLoopbackHttpUrl,
  isSafeHttpUrl,
  removeRuntimeFileIfOwned,
  resolveDataDir,
  sanitizeDomAnchor,
  sanitizeSessionId,
  timingSafeTokenEqual,
  writeRuntimeFile,
} from "./security.ts";
import {
  ALLOWED_IMAGE_MIME,
  MAX_ASSET_BYTES,
  SessionStore,
  type StoredSessionRecord,
} from "./store.ts";
import {
  deriveSummaryFromDiff,
  findMissingResolutionIds,
  loadResolutionsFile,
  loadSummaryFile,
  normalizeResolutions,
  normalizeSummary,
  type ResolutionInput,
} from "./summary.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(__dirname, "..");
const publicDir = join(repoDir, "public");

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
};

export interface ServerOptions {
  port?: number;
  dataDir?: string;
  repoRoot?: string;
  planPath?: string | null;
  baseRef?: string;
  beforePath?: string;
  afterPath?: string;
  appUrl?: string;
  insecureLocalhost?: boolean;
  caCertPath?: string;
  proxyPort?: number;
  liveMode?: "iframe" | "tab" | "snippet";
  summaryPath?: string;
  resolutionsPath?: string;
  sessionId?: string;
  idleMinutes?: number;
  once?: boolean;
  token?: string;
}

export interface RunningReviewServer {
  url: string;
  port: number;
  token: string;
  dataDir: string;
  defaultSessionId: string;
  getSnapshot: (sessionId?: string) => Promise<ReviewSessionSnapshot>;
  waitForDecision: (sessionId?: string) => Promise<ReviewDecision>;
  close: () => Promise<void>;
}

interface SessionContext {
  record: StoredSessionRecord;
  explicitBaseRef?: string;
  requestedBaseRef: string;
  beforeFile?: string;
  afterFile?: string;
  beforeAssetName?: string;
  afterAssetName?: string;
  beforeHash?: string;
  afterHash?: string;
  beforeLabel?: string;
  afterLabel?: string;
  appUrl?: string;
  insecureLocalhost: boolean;
  caCertPath?: string;
  proxyPort?: number;
  authCookieWarning?: boolean;
  liveMode: "iframe" | "tab" | "snippet";
  proxyUrl?: string;
  proxyError?: string;
  summaryOverride: ReviewSummary | null;
  phase: SessionPhase;
  lastDecision: ReviewDecision | null;
  sseClients: Set<ServerResponse>;
  waiters: Set<(decision: ReviewDecision) => void>;
  idleTimer?: NodeJS.Timeout;
  currentDelta: RoundDelta | null;
  lastDiff: LoadedDiff | null;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  corsOrigin?: string,
): void {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (corsOrigin) {
    headers["access-control-allow-origin"] = corsOrigin;
    headers["vary"] = "Origin";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return (text ? JSON.parse(text) : {}) as T;
}

function hashText(text: string): string {
  return hashPatch(text).slice(0, 16);
}

function nextPhaseFor(decision: ReviewDecision): SessionPhase {
  if (decision.decision === "dismissed") return "dismissed";
  if (
    decision.decision === "annotated" ||
    decision.reopenedAnnotationIds.length > 0 ||
    decision.openAnnotations.length > 0
  ) {
    return "working";
  }
  return "approved";
}

function mapVerdictToStatus(verdict: AnnotationResolution["verdict"]): AnnotationStatus {
  if (verdict === "fixed") return "addressed";
  if (verdict === "disputed") return "disputed";
  if (verdict === "deferred") return "deferred";
  return "open";
}

function parseSessionRoute(pathname: string): { sessionId: string; rest: string } | null {
  const m = pathname.match(/^\/api\/sessions\/([^/]+)(\/.*)?$/);
  if (!m) return null;
  return {
    sessionId: decodeURIComponent(m[1]),
    rest: m[2] ?? "",
  };
}

export async function startReviewServer(
  options: ServerOptions = {},
): Promise<RunningReviewServer> {
  const requestedPort = options.port ?? 4310;
  const dataDir = options.dataDir ? resolve(options.dataDir) : resolveDataDir();
  const store = new SessionStore(dataDir);
  const proxyManager = new ProxyManager();
  const token = options.token ?? generateToken();
  const once = Boolean(options.once);
  const idleMinutes = options.idleMinutes && options.idleMinutes > 0 ? options.idleMinutes : 0;
  const requireReadToken = process.env.BATON_REQUIRE_READ_TOKEN === "1";

  const sessions = new Map<string, SessionContext>();
  let lastActiveSessionId = options.sessionId
    ? sanitizeSessionId(options.sessionId)
    : defaultSessionIdForRepo(resolve(options.repoRoot ?? process.cwd()));

  let activePort = requestedPort;
  let serverClosing = false;

  function allowedOriginsSet(): Set<string> {
    const origins = proxyManager.getAllowedOrigins();
    origins.add(`http://127.0.0.1:${activePort}`);
    origins.add(`http://localhost:${activePort}`);
    for (const ctx of sessions.values()) {
      if (ctx.appUrl && isSafeHttpUrl(ctx.appUrl)) {
        try {
          origins.add(new URL(ctx.appUrl).origin);
        } catch {
          // ignore malformed appUrl
        }
      }
    }
    return origins;
  }

  function matchingCorsOrigin(req: IncomingMessage): string | undefined {
    const origin = req.headers.origin;
    if (typeof origin !== "string" || !origin) return undefined;
    return allowedOriginsSet().has(origin) ? origin : undefined;
  }

  function verifyAuth(req: IncomingMessage, url: URL, requireToken: boolean): {
    ok: boolean;
    status: number;
    error?: string;
  } {
    if (!isAllowedHostHeader(req.headers.host, activePort > 0 ? activePort : undefined)) {
      return { ok: false, status: 403, error: `Disallowed Host header: ${req.headers.host}` };
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isAllowedOrigin(origin, allowedOriginsSet())) {
      return { ok: false, status: 403, error: `Disallowed Origin: ${origin}` };
    }
    if (requireToken || requireReadToken) {
      const provided = extractRequestToken(req, url);
      if (!provided || !timingSafeTokenEqual(token, provided)) {
        return { ok: false, status: 403, error: "Invalid or missing X-Baton-Token" };
      }
    }
    return { ok: true, status: 200 };
  }

  function getOrCreateContext(sessionId: string, repoRootHint?: string): SessionContext {
    const safeId = sanitizeSessionId(sessionId);
    const existing = sessions.get(safeId);
    if (existing) return existing;

    const stored = store.loadSession(safeId);
    const repoRoot = resolve(repoRootHint ?? stored?.repoRoot ?? process.cwd());
    const record: StoredSessionRecord = stored ?? {
      sessionId: safeId,
      repoRoot,
      planPath: null,
      baseRef: "auto",
      currentRound: 1,
      draft: { sessionId: safeId, annotations: [], answers: {}, notes: "" },
      annotations: [],
      resolutions: {},
      phase: "reviewing",
      lastDecision: null,
      updatedAt: new Date().toISOString(),
    };
    if (repoRootHint) {
      record.repoRoot = resolve(repoRootHint);
    }

    const ctx: SessionContext = {
      record,
      explicitBaseRef: record.explicitBaseRef,
      requestedBaseRef: record.baseRef || "auto",
      beforeAssetName: record.beforeAssetName,
      afterAssetName: record.afterAssetName,
      beforeHash: record.beforeHash,
      afterHash: record.afterHash,
      beforeLabel: record.beforeLabel,
      afterLabel: record.afterLabel,
      appUrl: record.appUrl,
      insecureLocalhost: Boolean(record.insecureLocalhost),
      caCertPath: options.caCertPath,
      proxyPort: options.proxyPort,
      authCookieWarning: false,
      liveMode: record.liveMode ?? "iframe",
      summaryOverride: record.summaryOverride ?? null,
      phase: record.phase ?? "reviewing",
      lastDecision: record.lastDecision ?? null,
      sseClients: new Set(),
      waiters: new Set(),
      currentDelta: null,
      lastDiff: null,
    };
    sessions.set(safeId, ctx);
    lastActiveSessionId = safeId;
    return ctx;
  }

  function touchIdleTimer(ctx: SessionContext): void {
    if (!idleMinutes) return;
    if (ctx.idleTimer) clearTimeout(ctx.idleTimer);
    ctx.idleTimer = setTimeout(() => {
      void closeSession(ctx.record.sessionId);
    }, idleMinutes * 60_000);
    ctx.idleTimer.unref?.();
  }

  function buildSessionList(): SessionListItem[] {
    const out: SessionListItem[] = [];
    for (const ctx of sessions.values()) {
      const openAnnotationCount = ctx.record.annotations.filter((a) =>
        isOpenStatus(a.status),
      ).length;
      out.push({
        sessionId: ctx.record.sessionId,
        repoRoot: ctx.record.repoRoot,
        label: basename(ctx.record.repoRoot) || ctx.record.sessionId,
        roundNumber: ctx.record.currentRound,
        phase: ctx.phase,
        openAnnotationCount,
        updatedAt: ctx.record.updatedAt,
        url: `http://127.0.0.1:${activePort}/s/${encodeURIComponent(ctx.record.sessionId)}`,
      });
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
  }

  function broadcast(ctx: SessionContext, event: SessionEvent): void {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of ctx.sseClients) {
      if (!client.writableEnded) {
        client.write(payload);
      }
    }
  }

  function broadcastSessionsChanged(): void {
    const activeSessions = buildSessionList();
    for (const ctx of sessions.values()) {
      broadcast(ctx, { type: "sessions_changed", activeSessions });
    }
  }

  function loadPlanContent(ctx: SessionContext, overridePlanPath?: string | null): { markdown: string; error?: string } {
    const planPath = overridePlanPath === undefined ? ctx.record.planPath : overridePlanPath;
    if (!planPath) return { markdown: "" };
    try {
      const fullPath = confineRealPath(ctx.record.repoRoot, planPath);
      if (!existsSync(fullPath)) {
        return {
          markdown: `# Missing plan\n\nCould not find \`${planPath}\` in \`${ctx.record.repoRoot}\`.`,
        };
      }
      return { markdown: readFileSync(fullPath, "utf8") };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Invalid plan path";
      return {
        markdown: `# Invalid plan path\n\nRefused to read \`${planPath}\`: ${message}`,
        error: message,
      };
    }
  }

  function buildVisualArtifact(ctx: SessionContext): VisualArtifact | null {
    if (!ctx.beforeAssetName && !ctx.afterAssetName && !ctx.appUrl) return null;
    const baseAssetUrl = `/api/sessions/${encodeURIComponent(ctx.record.sessionId)}/asset`;
    const snippetUrl = ctx.appUrl
      ? buildInspectorSnippetUrl(
          activePort,
          ctx.record.sessionId,
          token,
          isSafeHttpUrl(ctx.appUrl) ? new URL(ctx.appUrl).origin : undefined,
        )
      : undefined;
    return {
      label: ctx.afterLabel ?? ctx.beforeLabel ?? ctx.appUrl ?? "visual",
      beforeUrl: ctx.beforeAssetName
        ? `${baseAssetUrl}?file=${encodeURIComponent(ctx.beforeAssetName)}`
        : undefined,
      afterUrl: ctx.afterAssetName
        ? `${baseAssetUrl}?file=${encodeURIComponent(ctx.afterAssetName)}`
        : undefined,
      beforeHash: ctx.beforeHash,
      afterHash: ctx.afterHash,
      appUrl: ctx.appUrl,
      proxyUrl: ctx.proxyUrl,
      proxyError: ctx.proxyError,
      authCookieWarning: ctx.authCookieWarning || undefined,
      snippetUrl,
      liveMode: ctx.liveMode,
    };
  }

  function resolveQuestionImages(ctx: SessionContext, questions: ReturnType<typeof parsePlan>["questions"]): void {
    const assetBase = `/api/sessions/${encodeURIComponent(ctx.record.sessionId)}/asset`;
    const resolveOne = (src: string): string | undefined => {
      if (/^https?:\/\//i.test(src)) return src;
      if (src.startsWith("/")) return undefined;
      try {
        const candidate = confinePath(ctx.record.repoRoot, src);
        if (existsSync(candidate) && ALLOWED_IMAGE_MIME[extname(candidate).toLowerCase()]) {
          return `${assetBase}?ref=${encodeURIComponent(src)}`;
        }
      } catch {
        return undefined;
      }
      return undefined;
    };

    for (const q of questions) {
      for (const img of q.images) {
        img.resolvedUrl = resolveOne(img.src);
      }
      for (const choice of q.choices) {
        if (!choice.images) continue;
        for (const img of choice.images) {
          img.resolvedUrl = resolveOne(img.src);
        }
      }
    }
  }

  async function ensureVisualProxy(ctx: SessionContext): Promise<void> {
    if (!ctx.appUrl) {
      await proxyManager.closeSessionProxies(ctx.record.sessionId);
      ctx.proxyUrl = undefined;
      ctx.proxyError = undefined;
      return;
    }
    if (!isLoopbackHttpUrl(ctx.appUrl)) {
      await proxyManager.closeSessionProxies(ctx.record.sessionId);
      ctx.proxyUrl = undefined;
      ctx.proxyError = "Live-app DOM proxy only runs for loopback URLs (localhost / 127.0.0.1 / [::1]).";
      return;
    }
    try {
      const proxy = await proxyManager.ensureProxy({
        sessionId: ctx.record.sessionId,
        targetUrl: ctx.appUrl,
        batonPort: activePort,
        token,
        insecureLocalhost: ctx.insecureLocalhost,
        caCertPath: ctx.caCertPath,
        proxyPort: ctx.proxyPort,
        onAuthCookieWarning: () => {
          if (!ctx.authCookieWarning) {
            ctx.authCookieWarning = true;
            void buildSnapshot(ctx)
              .then((snap) => broadcast(ctx, { type: "session_updated", session: snap }))
              .catch(() => {});
          }
        },
      });
      ctx.proxyUrl = proxy.proxyUrl;
      ctx.authCookieWarning = proxy.hasAuthCookieWarning();
      ctx.proxyError = undefined;
    } catch (err) {
      ctx.proxyUrl = undefined;
      ctx.proxyError = err instanceof Error ? err.message : String(err);
    }
  }

  function listRoundItems(ctx: SessionContext): RoundListItem[] {
    return store.listRounds(ctx.record.sessionId).map((r) => ({
      roundNumber: r.roundNumber,
      startedAt: r.startedAt,
      submittedAt: r.submittedAt,
      decision: r.decision,
      headline: r.summary.headline,
      fileCount: r.deltaFromPrevious?.filesChangedSinceLastRound.filter((f) => f.status !== "unchanged").length ?? 0,
      resolutionCount: r.resolutions.length,
    }));
  }

  function applyResolutionsInternal(
    ctx: SessionContext,
    items: ResolutionInput[],
  ): { applied: AnnotationResolution[]; unknownIds: string[] } {
    const byId = new Map(ctx.record.annotations.map((a) => [a.id, a]));
    const applied: AnnotationResolution[] = [];
    const unknownIds: string[] = [];
    const now = new Date().toISOString();

    for (const item of items) {
      const target = byId.get(item.annotationId);
      if (!target) {
        unknownIds.push(item.annotationId);
        continue;
      }
      const resObj: AnnotationResolution = {
        annotationId: item.annotationId,
        verdict: item.verdict,
        explanation: item.explanation,
        evidence: item.evidence,
        resolvedInRound: ctx.record.currentRound,
        updatedAt: now,
      };
      ctx.record.resolutions[item.annotationId] = resObj;
      target.status = mapVerdictToStatus(item.verdict);
      target.statusUpdatedInRound = ctx.record.currentRound;
      target.updatedAt = now;
      applied.push(resObj);
      broadcast(ctx, { type: "resolution_updated", resolution: resObj, annotation: target });
    }
    if (applied.length > 0) {
      store.saveSession(ctx.record);
    }
    return { applied, unknownIds };
  }

  function applySessionOptions(
    ctx: SessionContext,
    body: {
      repoRoot?: string;
      planPath?: string | null;
      baseRef?: string | null;
      beforePath?: string | null;
      afterPath?: string | null;
      appUrl?: string | null;
      insecureLocalhost?: boolean;
      liveMode?: "iframe" | "tab" | "snippet";
      summary?: ReviewSummary | null;
      resolutions?: ResolutionInput[];
      clearDraft?: boolean;
      startNewRound?: boolean;
    },
  ): { startedNewRound: boolean; resolutionWarnings: string[]; proxyResetNeeded: boolean } {
    const resolutionWarnings: string[] = [];
    const prevAppUrl = ctx.appUrl;
    const prevInsecure = ctx.insecureLocalhost;
    const hasExistingRound = store.loadRound(ctx.record.sessionId, ctx.record.currentRound) !== null;
    const shouldAdvanceRound = Boolean(
      body.startNewRound ||
        (hasExistingRound && ctx.phase !== "reviewing" && !body.clearDraft),
    );

    if (body.repoRoot?.trim()) {
      ctx.record.repoRoot = resolve(body.repoRoot.trim());
    }
    if (body.planPath !== undefined) {
      ctx.record.planPath = body.planPath?.trim() || null;
    }
    if (body.baseRef !== undefined) {
      ctx.explicitBaseRef = body.baseRef?.trim() || undefined;
      ctx.requestedBaseRef = ctx.explicitBaseRef ?? "auto";
      ctx.record.explicitBaseRef = ctx.explicitBaseRef;
      ctx.record.baseRef = ctx.requestedBaseRef;
    }
    if (body.beforePath !== undefined) {
      if (body.beforePath?.trim()) {
        const full = resolve(ctx.record.repoRoot, body.beforePath.trim());
        const asset = store.ingestAsset(ctx.record.sessionId, full);
        ctx.beforeFile = full;
        ctx.beforeAssetName = asset.fileName;
        ctx.beforeHash = asset.hash;
        ctx.beforeLabel = body.beforePath.trim();
      } else {
        ctx.beforeFile = undefined;
        ctx.beforeAssetName = undefined;
        ctx.beforeHash = undefined;
        ctx.beforeLabel = undefined;
      }
      ctx.record.beforeAssetName = ctx.beforeAssetName;
      ctx.record.beforeHash = ctx.beforeHash;
      ctx.record.beforeLabel = ctx.beforeLabel;
    }
    if (body.afterPath !== undefined) {
      if (body.afterPath?.trim()) {
        const full = resolve(ctx.record.repoRoot, body.afterPath.trim());
        const asset = store.ingestAsset(ctx.record.sessionId, full);
        ctx.afterFile = full;
        ctx.afterAssetName = asset.fileName;
        ctx.afterHash = asset.hash;
        ctx.afterLabel = body.afterPath.trim();
      } else {
        ctx.afterFile = undefined;
        ctx.afterAssetName = undefined;
        ctx.afterHash = undefined;
        ctx.afterLabel = undefined;
      }
      ctx.record.afterAssetName = ctx.afterAssetName;
      ctx.record.afterHash = ctx.afterHash;
      ctx.record.afterLabel = ctx.afterLabel;
    }
    if (body.appUrl !== undefined) {
      ctx.appUrl = isSafeHttpUrl(body.appUrl ?? undefined) ? body.appUrl!.trim() : undefined;
      ctx.record.appUrl = ctx.appUrl;
    }
    if (body.insecureLocalhost !== undefined) {
      ctx.insecureLocalhost = Boolean(body.insecureLocalhost);
      ctx.record.insecureLocalhost = ctx.insecureLocalhost;
    }
    if (body.liveMode === "iframe" || body.liveMode === "tab" || body.liveMode === "snippet") {
      ctx.liveMode = body.liveMode;
      ctx.record.liveMode = ctx.liveMode;
    }
    if (body.summary !== undefined) {
      ctx.summaryOverride = body.summary;
      ctx.record.summaryOverride = body.summary;
    }

    if (body.clearDraft) {
      store.deleteRounds(ctx.record.sessionId);
      ctx.record.annotations = [];
      ctx.record.resolutions = {};
      ctx.record.draft = {
        sessionId: ctx.record.sessionId,
        annotations: [],
        answers: {},
        notes: "",
      };
      ctx.record.currentRound = 1;
      ctx.currentDelta = null;
      ctx.lastDecision = null;
      ctx.record.lastDecision = null;
    } else if (shouldAdvanceRound) {
      ctx.record.currentRound += 1;
      ctx.record.draft.notes = "";
    }

    if (body.resolutions && body.resolutions.length > 0) {
      const providedIds = new Set(body.resolutions.map((r) => r.annotationId));
      const { unknownIds } = applyResolutionsInternal(ctx, body.resolutions);
      if (unknownIds.length > 0) {
        resolutionWarnings.push(
          `Ignored unknown annotation ID(s): ${unknownIds.join(", ")}`,
        );
      }
      const missingIds = findMissingResolutionIds(
        ctx.record.annotations,
        ctx.record.currentRound,
        providedIds,
      );
      if (missingIds.length > 0) {
        resolutionWarnings.push(
          `Missing verdict(s) for open carried-over annotation ID(s): ${missingIds.join(", ")}`,
        );
      }
    }

    ctx.phase = "reviewing";
    ctx.record.phase = ctx.phase;
    lastActiveSessionId = ctx.record.sessionId;
    store.saveSession(ctx.record);
    touchIdleTimer(ctx);
    return {
      startedNewRound: shouldAdvanceRound,
      resolutionWarnings,
      proxyResetNeeded: prevAppUrl !== ctx.appUrl || prevInsecure !== ctx.insecureLocalhost,
    };
  }

  function computeDeltaFromPrevious(
    ctx: SessionContext,
    diff: LoadedDiff,
  ): RoundDelta | null {
    const prevRoundNum = ctx.record.currentRound - 1;
    if (prevRoundNum < 1) return null;
    const prevRound = store.loadRound(ctx.record.sessionId, prevRoundNum);
    if (!prevRound) return null;
    const prevPatch = store.loadRoundPatch(ctx.record.sessionId, prevRoundNum);
    const filesChangedSinceLastRound = computeRoundFileDeltas(prevPatch, diff.files);
    const roundResolutions = Object.values(ctx.record.resolutions).filter(
      (r) => r.resolvedInRound === ctx.record.currentRound,
    );
    const carriedOver = ctx.record.annotations.filter(
      (a) => a.roundCreated < ctx.record.currentRound && isOpenStatus(a.status),
    );
    return {
      fromRound: prevRoundNum,
      filesChangedSinceLastRound,
      resolvedCount: roundResolutions.filter((r) => r.verdict === "fixed").length,
      disputedCount: roundResolutions.filter((r) => r.verdict === "disputed").length,
      reopenedCount: ctx.record.annotations.filter(
        (a) =>
          a.status === "reopened" &&
          (a.statusUpdatedInRound === undefined || a.statusUpdatedInRound === ctx.record.currentRound),
      ).length,
      newAnnotationCount: ctx.record.annotations.filter(
        (a) => a.roundCreated === ctx.record.currentRound,
      ).length,
      carriedOverAnnotationIds: carriedOver.map((a) => a.id),
      previousPatchTruncated: prevRound.patchTruncated,
    };
  }

  async function persistCurrentRound(
    ctx: SessionContext,
    extra?: { submittedAt?: string; decision?: DecisionKind; notes?: string },
  ): Promise<void> {
    const planLoaded = loadPlanContent(ctx);
    const parsedPlan = parsePlan(planLoaded.markdown);
    resolveQuestionImages(ctx, parsedPlan.questions);
    const diff = await loadDiff(ctx.record.repoRoot, ctx.explicitBaseRef);
    ctx.lastDiff = diff;
    const visual = buildVisualArtifact(ctx);
    const summary =
      ctx.summaryOverride ??
      deriveSummaryFromDiff(diff.files, diff.resolvedBaseRef, parsedPlan.questions, visual);
    const deltaFromPrevious = computeDeltaFromPrevious(ctx, diff);
    ctx.currentDelta = deltaFromPrevious;

    const existingRound = store.loadRound(ctx.record.sessionId, ctx.record.currentRound);
    const roundRecord: ReviewRound = {
      roundNumber: ctx.record.currentRound,
      startedAt: existingRound?.startedAt ?? new Date().toISOString(),
      submittedAt: extra?.submittedAt ?? existingRound?.submittedAt,
      baseRef: ctx.requestedBaseRef,
      resolvedBaseRef: diff.resolvedBaseRef,
      summary,
      planPath: ctx.record.planPath,
      planHash: planLoaded.markdown ? hashText(planLoaded.markdown) : undefined,
      diffPatchHash: diff.patchHash,
      visual,
      decision: extra?.decision ?? existingRound?.decision,
      notes: extra?.notes ?? existingRound?.notes,
      resolutions: Object.values(ctx.record.resolutions).filter(
        (r) => r.resolvedInRound === ctx.record.currentRound,
      ),
      deltaFromPrevious: deltaFromPrevious ?? undefined,
    };
    store.saveRound(ctx.record.sessionId, roundRecord, diff.rawPatch);
  }

  async function buildSnapshot(
    ctx: SessionContext,
    roundOverride?: number,
  ): Promise<ReviewSessionSnapshot> {
    if (roundOverride && roundOverride !== ctx.record.currentRound) {
      const historical = store.loadRound(ctx.record.sessionId, roundOverride);
      if (historical) {
        const histPlanLoaded = loadPlanContent(ctx, historical.planPath);
        const histParsedPlan = parsePlan(histPlanLoaded.markdown);
        resolveQuestionImages(ctx, histParsedPlan.questions);
        const histPatch = store.loadRoundPatch(ctx.record.sessionId, historical.roundNumber);
        const histResolutions: Record<string, AnnotationResolution> = {};
        for (const [id, res] of Object.entries(ctx.record.resolutions)) {
          if (res.resolvedInRound <= historical.roundNumber) {
            histResolutions[id] = res;
          }
        }
        return {
          schemaVersion: 2,
          sessionId: ctx.record.sessionId,
          repoRoot: ctx.record.repoRoot,
          roundNumber: historical.roundNumber,
          rounds: listRoundItems(ctx),
          summary: historical.summary,
          deltaFromPrevious: historical.deltaFromPrevious ?? null,
          planPath: historical.planPath,
          planMarkdown: histPlanLoaded.markdown,
          planSegments: histParsedPlan.segments,
          parseWarnings: histParsedPlan.warnings,
          questions: histParsedPlan.questions,
          baseRef: historical.baseRef,
          resolvedBaseRef: historical.resolvedBaseRef,
          diffFiles: parseUnifiedDiff(histPatch),
          visual: historical.visual,
          annotations: ctx.record.annotations.filter((a) => a.roundCreated <= historical.roundNumber),
          resolutions: histResolutions,
          answers: ctx.record.draft.answers,
          notes: historical.notes ?? "",
          phase: ctx.phase,
          lastDecision: ctx.lastDecision,
          activeSessions: buildSessionList(),
          isHistorical: true,
          updatedAt: ctx.record.updatedAt,
        };
      }
    }

    const planLoaded = loadPlanContent(ctx);
    const parsedPlan = parsePlan(planLoaded.markdown);
    resolveQuestionImages(ctx, parsedPlan.questions);
    const diff = await loadDiff(ctx.record.repoRoot, ctx.explicitBaseRef);
    ctx.lastDiff = diff;
    const visual = buildVisualArtifact(ctx);

    const summary =
      ctx.summaryOverride ??
      deriveSummaryFromDiff(diff.files, diff.resolvedBaseRef, parsedPlan.questions, visual);

    const deltaFromPrevious = computeDeltaFromPrevious(ctx, diff);
    ctx.currentDelta = deltaFromPrevious;

    return {
      schemaVersion: 2,
      sessionId: ctx.record.sessionId,
      repoRoot: ctx.record.repoRoot,
      roundNumber: ctx.record.currentRound,
      rounds: listRoundItems(ctx),
      summary,
      deltaFromPrevious,
      planPath: ctx.record.planPath,
      planMarkdown: planLoaded.markdown,
      planSegments: parsedPlan.segments,
      parseWarnings: parsedPlan.warnings,
      questions: parsedPlan.questions,
      baseRef: ctx.requestedBaseRef,
      resolvedBaseRef: diff.resolvedBaseRef,
      diffFallbackReason: diff.diffFallbackReason,
      diffError: diff.diffError,
      untrackedTruncated: diff.untrackedTruncated || undefined,
      diffFiles: diff.files,
      visual,
      annotations: ctx.record.annotations,
      resolutions: ctx.record.resolutions,
      answers: ctx.record.draft.answers,
      notes: ctx.record.draft.notes,
      phase: ctx.phase,
      lastDecision: ctx.lastDecision,
      activeSessions: buildSessionList(),
      isHistorical: false,
      updatedAt: ctx.record.updatedAt,
    };
  }

  async function closeSession(sessionId: string): Promise<boolean> {
    const ctx = sessions.get(sessionId);
    if (!ctx) return false;
    if (ctx.idleTimer) clearTimeout(ctx.idleTimer);
    broadcast(ctx, { type: "closed", sessionId });
    for (const client of ctx.sseClients) client.end();
    ctx.sseClients.clear();
    for (const notify of [...ctx.waiters]) {
      notify({
        schemaVersion: 2,
        sessionId,
        roundNumber: ctx.record.currentRound,
        decision: "dismissed",
        notes: "Session closed",
        annotations: ctx.record.annotations,
        openAnnotations: ctx.record.annotations.filter((a) => a.status !== "accepted"),
        acceptedAnnotationIds: [],
        reopenedAnnotationIds: [],
        answers: Object.values(ctx.record.draft.answers),
        agentPrompt: "Review session closed without a decision. Do not start any edits.",
        submittedAt: new Date().toISOString(),
      });
    }
    ctx.waiters.clear();
    sessions.delete(sessionId);
    await proxyManager.closeSessionProxies(sessionId);
    if (lastActiveSessionId === sessionId) {
      lastActiveSessionId = sessions.keys().next().value ?? "";
    }
    broadcastSessionsChanged();
    return true;
  }

  async function closeAllAndShutdown(): Promise<void> {
    if (serverClosing) return;
    serverClosing = true;
    for (const id of [...sessions.keys()]) {
      await closeSession(id);
    }
    await proxyManager.closeAll();
    removeRuntimeFileIfOwned(dataDir, activePort, process.pid);
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  }

  function buildMarkdownExport(snap: ReviewSessionSnapshot): string {
    const lines: string[] = [
      `# baton Review Report — ${snap.sessionId} (Round ${snap.roundNumber})`,
      "",
      `- **Repo:** \`${snap.repoRoot}\``,
      `- **Phase:** ${snap.phase}`,
      `- **Base:** \`${snap.resolvedBaseRef ?? snap.baseRef}\``,
      `- **Updated:** ${snap.updatedAt}`,
      "",
      `## Walkthrough: ${snap.summary.headline}`,
    ];
    if (snap.summary.nextAction) {
      lines.push("", `**Focus:** ${snap.summary.nextAction}`);
    }
    if (snap.summary.changes.length > 0) {
      lines.push("", "### Changes");
      for (const ch of snap.summary.changes) {
        lines.push(`- **${ch.title}** (\`${ch.id}\`)`);
        if (ch.intent) lines.push(`  - ${ch.intent}`);
        if (ch.uncertainty) lines.push(`  - *Check carefully:* ${ch.uncertainty}`);
      }
    }
    if (snap.summary.risks.length > 0) {
      lines.push("", "### Risks & caveats");
      for (const risk of snap.summary.risks) lines.push(`- ${risk}`);
    }
    const answerList = Object.values(snap.answers ?? {});
    if (answerList.length > 0) {
      const qById = new Map(snap.questions.map((q) => [q.id, q]));
      lines.push("", "## Plan Answers");
      for (const ans of answerList) {
        const q = qById.get(ans.questionId);
        const value = ans.text?.trim() || ans.selected.join(", ") || "Skipped";
        lines.push(`- **${ans.questionId}${q ? `: ${q.prompt}` : ""}** — ${value}`);
        if (ans.note?.trim()) lines.push(`  - Note: ${ans.note.trim()}`);
      }
    }
    if (snap.annotations.length > 0) {
      lines.push("", "## Annotations & Verdicts");
      for (const ann of snap.annotations) {
        lines.push(
          `- \`${ann.id}\` [${ann.surface}] **${ann.target}** · ${ann.anchor} (${ann.status}, R${ann.roundCreated}): ${ann.comment}`,
        );
        const res = snap.resolutions[ann.id];
        if (res) {
          lines.push(`  - Verdict (${res.verdict}, R${res.resolvedInRound}): ${res.explanation}`);
        }
      }
    }
    if (snap.lastDecision) {
      lines.push(
        "",
        `## Last Decision`,
        `- **Decision:** ${snap.lastDecision.decision} (Round ${snap.lastDecision.roundNumber}, ${snap.lastDecision.submittedAt})`,
      );
      if (snap.lastDecision.notes) lines.push(`- **Notes:** ${snap.lastDecision.notes}`);
    }
    return `${lines.join("\n")}\n`;
  }

  function serveIndexHtml(res: ServerResponse, sessionId?: string): void {
    const indexPath = join(publicDir, "index.html");
    let html = readFileSync(indexPath, "utf8");
    const targetSession = sessionId || lastActiveSessionId;
    const bootJson = JSON.stringify({
      token,
      sessionId: targetSession,
      port: activePort,
    }).replace(/</g, "\\u003c");
    const scriptTag = `<script>window.__BATON_BOOT__ = ${bootJson};</script>`;
    html = html.replace("<!--__BATON_BOOT__-->", scriptTag);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(html);
  }

  function serveStaticPublic(res: ServerResponse, relPath: string, corsOrigin?: string): boolean {
    try {
      const fullPath = confinePath(publicDir, relPath.replace(/^\/+/, ""));
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) return false;
      const ext = extname(fullPath).toLowerCase();
      const mime = STATIC_MIME[ext];
      if (!mime) return false;
      const headers: Record<string, string> = {
        "content-type": mime,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      if (corsOrigin) {
        headers["access-control-allow-origin"] = corsOrigin;
        headers["vary"] = "Origin";
      }
      res.writeHead(200, headers);
      res.end(readFileSync(fullPath));
      return true;
    } catch {
      return false;
    }
  }

  async function handleSessionApi(
    ctx: SessionContext,
    method: string,
    rest: string,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    corsOrigin?: string,
  ): Promise<void> {
    if (method === "GET" && (rest === "" || rest === "/")) {
      const auth = verifyAuth(req, url, false);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error }, corsOrigin);
        return;
      }
      const roundParam = url.searchParams.get("round");
      const roundNum = roundParam ? Number.parseInt(roundParam, 10) : undefined;
      sendJson(res, 200, await buildSnapshot(ctx, roundNum), corsOrigin);
      return;
    }

    if (method === "GET" && rest === "/export") {
      const auth = verifyAuth(req, url, false);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error }, corsOrigin);
        return;
      }
      const format = (url.searchParams.get("format") || "md").toLowerCase();
      const roundParam = url.searchParams.get("round");
      const roundNum = roundParam ? Number.parseInt(roundParam, 10) : undefined;
      const snap = await buildSnapshot(ctx, roundNum);
      if (format === "json") {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="baton-${ctx.record.sessionId}-r${snap.roundNumber}.json"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(JSON.stringify(snap, null, 2));
        return;
      }
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="baton-${ctx.record.sessionId}-r${snap.roundNumber}.md"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(buildMarkdownExport(snap));
      return;
    }

    if (method === "GET" && rest === "/events") {
      const auth = verifyAuth(req, url, false);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error }, corsOrigin);
        return;
      }
      const headers: Record<string, string> = {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      };
      if (corsOrigin) {
        headers["access-control-allow-origin"] = corsOrigin;
        headers["vary"] = "Origin";
      }
      res.writeHead(200, headers);
      const snap = await buildSnapshot(ctx);
      res.write(`data: ${JSON.stringify({ type: "snapshot", session: snap })}\n\n`);
      ctx.sseClients.add(res);
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(": keepalive\n\n");
      }, 25_000);
      heartbeat.unref?.();
      req.on("close", () => {
        clearInterval(heartbeat);
        ctx.sseClients.delete(res);
      });
      return;
    }

    if (method === "GET" && rest === "/asset") {
      const auth = verifyAuth(req, url, false);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error }, corsOrigin);
        return;
      }
      const file = url.searchParams.get("file");
      if (file) {
        const asset = store.readAsset(ctx.record.sessionId, file);
        if (!asset) {
          sendJson(res, 404, { error: "Asset not found" }, corsOrigin);
          return;
        }
        res.writeHead(200, {
          "content-type": asset.contentType,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
        });
        res.end(asset.bytes);
        return;
      }

      const ref = url.searchParams.get("ref");
      if (ref) {
        try {
          const full = confineRealPath(ctx.record.repoRoot, ref);
          const ext = extname(full).toLowerCase();
          const contentType = ALLOWED_IMAGE_MIME[ext];
          if (!contentType || !existsSync(full) || statSync(full).size > MAX_ASSET_BYTES) {
            sendJson(res, 404, { error: "Referenced image not found or disallowed" }, corsOrigin);
            return;
          }
          res.writeHead(200, {
            "content-type": contentType,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox",
          });
          res.end(readFileSync(full));
        } catch {
          sendJson(res, 403, { error: "Invalid asset reference" }, corsOrigin);
        }
        return;
      }

      const kind = url.searchParams.get("kind");
      const assetName =
        kind === "before"
          ? ctx.beforeAssetName
          : kind === "after"
            ? ctx.afterAssetName
            : undefined;
      if (!assetName) {
        sendJson(res, 404, { error: "Visual asset not configured" }, corsOrigin);
        return;
      }
      const asset = store.readAsset(ctx.record.sessionId, assetName);
      if (!asset) {
        sendJson(res, 404, { error: "Visual asset missing" }, corsOrigin);
        return;
      }
      res.writeHead(200, {
        "content-type": asset.contentType,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
      });
      res.end(asset.bytes);
      return;
    }

    if (method === "GET" && rest.startsWith("/rounds/")) {
      const auth = verifyAuth(req, url, false);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error }, corsOrigin);
        return;
      }
      const roundNum = Number.parseInt(rest.slice("/rounds/".length), 10);
      const round = store.loadRound(ctx.record.sessionId, roundNum);
      if (!round) {
        sendJson(res, 404, { error: "Round not found" }, corsOrigin);
        return;
      }
      const patch = store.loadRoundPatch(ctx.record.sessionId, roundNum);
      const prevPatch = roundNum > 1 ? store.loadRoundPatch(ctx.record.sessionId, roundNum - 1) : "";
      const deltaPreviews =
        roundNum > 1 && store.loadRound(ctx.record.sessionId, roundNum - 1)
          ? computeRoundFileDeltaPreviews(prevPatch, parseUnifiedDiff(patch))
          : [];
      sendJson(res, 200, {
        round,
        patch,
        deltaPreviews,
      }, corsOrigin);
      return;
    }

    if (method === "GET" && rest === "/wait") {
      const auth = verifyAuth(req, url, true);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error }, corsOrigin);
        return;
      }
      const replay = url.searchParams.get("replay") === "1";
      if (replay && ctx.lastDecision) {
        sendJson(res, 200, ctx.lastDecision, corsOrigin);
        return;
      }
      const timeoutSecRaw = url.searchParams.get("timeout");
      const timeoutSec = timeoutSecRaw ? Number.parseFloat(timeoutSecRaw) : 0;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (decision: ReviewDecision) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        ctx.waiters.delete(finish);
        sendJson(res, 200, decision, corsOrigin);
      };
      if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          ctx.waiters.delete(finish);
          sendJson(
            res,
            408,
            { timeout: true, sessionId: ctx.record.sessionId, phase: ctx.phase, roundNumber: ctx.record.currentRound },
            corsOrigin,
          );
        }, timeoutSec * 1000);
        timer.unref?.();
      }
      ctx.waiters.add(finish);
      res.on("close", () => {
        if (!settled && !res.writableEnded) {
          settled = true;
          if (timer) clearTimeout(timer);
          ctx.waiters.delete(finish);
        }
      });
      return;
    }

    // All mutating session endpoints require Origin + token checks.
    const auth = verifyAuth(req, url, true);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error }, corsOrigin);
      return;
    }

    if (method === "POST" && (rest === "" || rest === "/" || rest === "/rounds")) {
      const body = await readJsonBody<{
        repoRoot?: string;
        planPath?: string | null;
        baseRef?: string | null;
        beforePath?: string | null;
        afterPath?: string | null;
        appUrl?: string | null;
        insecureLocalhost?: boolean;
        liveMode?: "iframe" | "tab" | "snippet";
        summary?: ReviewSummary | null;
        resolutions?: ResolutionInput[];
        clearDraft?: boolean;
        startNewRound?: boolean;
      }>(req);

      if (body.summary) {
        body.summary = normalizeSummary(body.summary);
      }
      if (body.resolutions) {
        body.resolutions = normalizeResolutions(body.resolutions);
      }

      const { startedNewRound, resolutionWarnings, proxyResetNeeded } = applySessionOptions(ctx, body);
      if (proxyResetNeeded) {
        await proxyManager.closeSessionProxies(ctx.record.sessionId);
      }
      await ensureVisualProxy(ctx);
      await persistCurrentRound(ctx);
      const snap = await buildSnapshot(ctx);
      broadcast(ctx, { type: startedNewRound ? "round_updated" : "session_updated", session: snap });
      broadcastSessionsChanged();
      sendJson(res, 200, { ...snap, resolutionWarnings }, corsOrigin);
      return;
    }

    if (method === "POST" && rest === "/annotations") {
      const body = await readJsonBody<{
        surface?: ReviewSurface;
        target?: string;
        anchor?: string;
        side?: "old" | "new";
        diffLineStart?: number;
        diffLineEnd?: number;
        diffLineText?: string;
        clientId?: string;
        xPct?: number;
        yPct?: number;
        dom?: unknown;
        comment?: string;
        source?: "ide-adapter" | "webview" | "inspector" | "agent";
      }>(req);

      if (
        !body.surface ||
        !VALID_SURFACES.has(body.surface) ||
        !body.target?.trim() ||
        !body.anchor?.trim() ||
        !body.comment?.trim()
      ) {
        sendJson(
          res,
          400,
          { error: "Required: surface (diff|plan|dom|walkthrough), target, anchor, comment" },
          corsOrigin,
        );
        return;
      }

      const now = new Date().toISOString();
      const annotation: ReviewAnnotation = {
        id: randomUUID().slice(0, 8),
        roundCreated: ctx.record.currentRound,
        surface: body.surface,
        target: body.target.trim().slice(0, 400),
        anchor: body.anchor.trim().slice(0, 300),
        side: body.side,
        diffLineStart:
          typeof body.diffLineStart === "number" && Number.isInteger(body.diffLineStart)
            ? body.diffLineStart
            : undefined,
        diffLineEnd:
          typeof body.diffLineEnd === "number" && Number.isInteger(body.diffLineEnd)
            ? body.diffLineEnd
            : undefined,
        diffLineText:
          typeof body.diffLineText === "string" && body.diffLineText.trim()
            ? body.diffLineText.slice(0, 300)
            : undefined,
        clientId:
          typeof body.clientId === "string" && body.clientId.trim()
            ? body.clientId.trim().slice(0, 120)
            : undefined,
        xPct: typeof body.xPct === "number" ? body.xPct : undefined,
        yPct: typeof body.yPct === "number" ? body.yPct : undefined,
        dom: sanitizeDomAnchor(body.dom),
        comment: body.comment.trim().slice(0, 4000),
        source: body.source ?? "webview",
        status: "open",
        createdAt: now,
        updatedAt: now,
      };

      ctx.record.annotations.push(annotation);
      ctx.record.draft.annotations = ctx.record.annotations;
      store.saveSession(ctx.record);
      touchIdleTimer(ctx);
      broadcast(ctx, { type: "annotation_added", annotation });
      broadcastSessionsChanged();
      sendJson(res, 201, annotation, corsOrigin);
      return;
    }

    if (method === "PATCH" && rest.startsWith("/annotations/")) {
      const id = decodeURIComponent(rest.slice("/annotations/".length));
      const ann = ctx.record.annotations.find((item) => item.id === id);
      if (!ann) {
        sendJson(res, 404, { error: "Annotation not found" }, corsOrigin);
        return;
      }
      const body = await readJsonBody<{ comment?: string; status?: AnnotationStatus }>(req);
      if (typeof body.comment === "string" && body.comment.trim()) {
        ann.comment = body.comment.trim().slice(0, 4000);
      }
      if (body.status && VALID_ANNOTATION_STATUSES.has(body.status)) {
        ann.status = body.status;
        ann.statusUpdatedInRound = ctx.record.currentRound;
      }
      ann.updatedAt = new Date().toISOString();
      ctx.record.draft.annotations = ctx.record.annotations;
      store.saveSession(ctx.record);
      broadcast(ctx, { type: "annotation_updated", annotation: ann });
      broadcastSessionsChanged();
      sendJson(res, 200, ann, corsOrigin);
      return;
    }

    if (method === "DELETE" && rest.startsWith("/annotations/")) {
      const id = decodeURIComponent(rest.slice("/annotations/".length));
      const beforeCount = ctx.record.annotations.length;
      ctx.record.annotations = ctx.record.annotations.filter((item) => item.id !== id);
      if (ctx.record.annotations.length === beforeCount) {
        sendJson(res, 404, { error: "Annotation not found" }, corsOrigin);
        return;
      }
      delete ctx.record.resolutions[id];
      ctx.record.draft.annotations = ctx.record.annotations;
      store.saveSession(ctx.record);
      broadcast(ctx, { type: "annotation_removed", id });
      broadcastSessionsChanged();
      sendJson(res, 200, { deleted: id }, corsOrigin);
      return;
    }

    if (method === "POST" && rest === "/resolutions") {
      const body = await readJsonBody<unknown>(req);
      const items = normalizeResolutions(body);
      const result = applyResolutionsInternal(ctx, items);
      sendJson(res, 200, result, corsOrigin);
      return;
    }

    if (method === "POST" && rest === "/focus") {
      const body = await readJsonBody<{ id?: string; surface?: ReviewSurface; route?: string }>(req);
      if (!body.id) {
        sendJson(res, 400, { error: "Required: id" }, corsOrigin);
        return;
      }
      broadcast(ctx, {
        type: "focus_annotation",
        id: body.id,
        surface: body.surface,
        route: body.route,
      });
      sendJson(res, 200, { ok: true }, corsOrigin);
      return;
    }

    if (method === "POST" && rest === "/answers") {
      const body = await readJsonBody<{
        questionId?: string;
        selected?: string[];
        text?: string;
        note?: string;
      }>(req);
      if (!body.questionId?.trim() || (!Array.isArray(body.selected) && typeof body.text !== "string")) {
        sendJson(res, 400, { error: "Required: questionId and selected[] or text" }, corsOrigin);
        return;
      }
      const answer: ReviewAnswer = {
        questionId: body.questionId.trim(),
        selected: Array.isArray(body.selected) ? body.selected.map(String) : [],
        text: typeof body.text === "string" && body.text.trim() ? body.text.trim() : undefined,
        note: typeof body.note === "string" && body.note.trim() ? body.note.trim() : undefined,
        updatedAt: new Date().toISOString(),
      };
      ctx.record.draft.answers[answer.questionId] = answer;
      store.saveSession(ctx.record);
      broadcast(ctx, { type: "answer_updated", answer });
      sendJson(res, 200, answer, corsOrigin);
      return;
    }

    if (method === "POST" && rest === "/submit") {
      const body = await readJsonBody<{ decision?: DecisionKind; notes?: string }>(req);
      if (!body.decision || !VALID_DECISIONS.has(body.decision)) {
        sendJson(res, 400, { error: "Required: decision (approved|annotated|dismissed)" }, corsOrigin);
        return;
      }

      const planLoaded = loadPlanContent(ctx);
      const parsedPlan = parsePlan(planLoaded.markdown);
      const answers = Object.values(ctx.record.draft.answers);
      const notes = body.notes?.trim() || undefined;
      ctx.record.draft.notes = notes ?? "";

      const acceptedAnnotationIds = ctx.record.annotations
        .filter(
          (a) =>
            a.status === "accepted" &&
            (a.statusUpdatedInRound === undefined || a.statusUpdatedInRound === ctx.record.currentRound),
        )
        .map((a) => a.id);
      const reopenedAnnotationIds = ctx.record.annotations
        .filter((a) => a.status === "reopened")
        .map((a) => a.id);
      const openAnnotations = ctx.record.annotations.filter((a) => isOpenStatus(a.status));

      const decision: ReviewDecision = {
        schemaVersion: 2,
        sessionId: ctx.record.sessionId,
        roundNumber: ctx.record.currentRound,
        decision: body.decision,
        notes,
        annotations: [...ctx.record.annotations],
        openAnnotations,
        acceptedAnnotationIds,
        reopenedAnnotationIds,
        answers,
        agentPrompt: formatAgentPrompt(
          body.decision,
          ctx.record.annotations,
          answers,
          parsedPlan.questions,
          notes,
          {
            roundNumber: ctx.record.currentRound,
            resolutions: ctx.record.resolutions,
            acceptedAnnotationIds,
            reopenedAnnotationIds,
          },
        ),
        submittedAt: new Date().toISOString(),
      };

      await persistCurrentRound(ctx, {
        submittedAt: decision.submittedAt,
        decision: decision.decision,
        notes: decision.notes,
      });

      ctx.lastDecision = decision;
      ctx.phase = nextPhaseFor(decision);
      ctx.record.lastDecision = decision;
      ctx.record.phase = ctx.phase;
      store.saveSession(ctx.record);
      broadcast(ctx, { type: "submitted", decision, phase: ctx.phase });
      broadcastSessionsChanged();

      if (!once) {
        console.log(`\n=== ReviewDecision Submitted (${ctx.record.sessionId} round ${decision.roundNumber}) ===`);
        console.log(JSON.stringify(decision, null, 2));
      }

      const warnings: string[] = [];
      if (decision.decision === "approved") {
        if (openAnnotations.length > 0) {
          warnings.push(`${openAnnotations.length} open/re-opened annotation(s) remain unresolved.`);
        }
        const unanswered = parsedPlan.questions.filter(
          (q) => !q.settled && !ctx.record.draft.answers[q.id],
        );
        if (unanswered.length > 0) {
          warnings.push(`${unanswered.length} plan question(s) are unanswered.`);
        }
      }

      sendJson(res, 200, warnings.length > 0 ? { ...decision, warnings } : decision, corsOrigin);

      for (const notify of [...ctx.waiters]) {
        notify(decision);
      }
      ctx.waiters.clear();
      return;
    }

    if (method === "POST" && rest === "/reset") {
      store.deleteRounds(ctx.record.sessionId);
      ctx.record.annotations = [];
      ctx.record.resolutions = {};
      ctx.record.draft = {
        sessionId: ctx.record.sessionId,
        annotations: [],
        answers: {},
        notes: "",
      };
      ctx.record.currentRound = 1;
      ctx.record.lastDecision = null;
      ctx.record.phase = "reviewing";
      ctx.currentDelta = null;
      ctx.lastDecision = null;
      ctx.phase = "reviewing";
      store.saveSession(ctx.record);
      await persistCurrentRound(ctx);
      const session = await buildSnapshot(ctx);
      broadcast(ctx, { type: "reset", session });
      broadcastSessionsChanged();
      sendJson(res, 200, session, corsOrigin);
      return;
    }

    if (method === "POST" && rest === "/close") {
      sendJson(res, 200, { ok: true, closed: ctx.record.sessionId }, corsOrigin);
      setImmediate(() => void closeSession(ctx.record.sessionId));
      return;
    }

    sendJson(res, 404, { error: "Not found" }, corsOrigin);
  }

  // Initialize initial session context without clobbering persisted phase/rounds on restart.
  const hasExistingStored = store.hasSession(lastActiveSessionId);
  const initialCtx = getOrCreateContext(lastActiveSessionId, options.repoRoot);
  const hasExplicitSessionFlags =
    options.planPath !== undefined ||
    options.baseRef !== undefined ||
    options.beforePath !== undefined ||
    options.afterPath !== undefined ||
    options.appUrl !== undefined ||
    options.summaryPath !== undefined ||
    options.resolutionsPath !== undefined;

  if (hasExplicitSessionFlags || (!hasExistingStored && options.repoRoot)) {
    applySessionOptions(initialCtx, {
      repoRoot: options.repoRoot,
      planPath: options.planPath,
      baseRef: options.baseRef,
      beforePath: options.beforePath,
      afterPath: options.afterPath,
      appUrl: options.appUrl,
      insecureLocalhost: options.insecureLocalhost,
      liveMode: options.liveMode,
      summary: options.summaryPath
        ? loadSummaryFile(initialCtx.record.repoRoot, options.summaryPath)
        : undefined,
      resolutions: options.resolutionsPath
        ? loadResolutionsFile(initialCtx.record.repoRoot, options.resolutionsPath)
        : undefined,
    });
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${activePort}`);
    const method = req.method ?? "GET";

    try {
      const preRoute = parseSessionRoute(url.pathname);
      if (preRoute) {
        try {
          const preSafeId = sanitizeSessionId(preRoute.sessionId);
          if (!sessions.has(preSafeId) && store.hasSession(preSafeId)) {
            getOrCreateContext(preSafeId);
          }
        } catch {
          // handled below with 400
        }
      }
      const corsOrigin = matchingCorsOrigin(req);

      if (method === "OPTIONS") {
        if (!corsOrigin) {
          res.writeHead(403);
          res.end();
          return;
        }
        res.writeHead(204, {
          "access-control-allow-origin": corsOrigin,
          "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type, x-baton-token",
          "access-control-max-age": "600",
          vary: "Origin",
        });
        res.end();
        return;
      }

      if (method === "GET" && url.pathname === "/") {
        serveIndexHtml(res);
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/s/")) {
        const sid = decodeURIComponent(url.pathname.slice(3).split("/")[0] || "");
        try {
          sanitizeSessionId(sid);
          serveIndexHtml(res, sid);
        } catch {
          sendJson(res, 400, { error: "Invalid session id" });
        }
        return;
      }

      if (method === "GET" && url.pathname === "/api/health") {
        sendJson(
          res,
          200,
          {
            ok: true,
            app: "baton",
            version: 2,
            port: activePort,
            sessionCount: sessions.size,
            sessionId: lastActiveSessionId || undefined,
            phase: sessions.get(lastActiveSessionId)?.phase ?? "reviewing",
          },
          corsOrigin,
        );
        return;
      }

      if (method === "GET" && url.pathname === "/favicon.svg") {
        const iconPath = join(repoDir, "assets", "icon.svg");
        if (existsSync(iconPath)) {
          res.writeHead(200, {
            "content-type": "image/svg+xml; charset=utf-8",
            "cache-control": "public, max-age=3600",
            "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox",
          });
          res.end(readFileSync(iconPath));
          return;
        }
      }

      if (method === "GET" && url.pathname === "/api/sessions") {
        const auth = verifyAuth(req, url, false);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: auth.error }, corsOrigin);
          return;
        }
        sendJson(res, 200, { sessions: buildSessionList() }, corsOrigin);
        return;
      }

      if (method === "POST" && url.pathname === "/api/shutdown") {
        const auth = verifyAuth(req, url, true);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: auth.error }, corsOrigin);
          return;
        }
        sendJson(res, 200, { ok: true, closing: true }, corsOrigin);
        setImmediate(async () => {
          await closeAllAndShutdown();
          if (!once) process.exit(0);
        });
        return;
      }

      const sessionRoute = parseSessionRoute(url.pathname);
      if (sessionRoute) {
        let safeId: string;
        try {
          safeId = sanitizeSessionId(sessionRoute.sessionId);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid session id" }, corsOrigin);
          return;
        }
        const isCreateOrUpdate =
          method === "POST" &&
          (sessionRoute.rest === "" || sessionRoute.rest === "/" || sessionRoute.rest === "/rounds");
        if (!isCreateOrUpdate && !sessions.has(safeId) && !store.hasSession(safeId)) {
          sendJson(res, 404, { error: `Session not found: ${safeId}` }, corsOrigin);
          return;
        }
        const ctx = getOrCreateContext(safeId);
        await handleSessionApi(ctx, method, sessionRoute.rest, req, res, url, corsOrigin);
        return;
      }

      // Legacy single-session aliases mapped onto the most recently active session.
      const legacyMap: Record<string, string> = {
        "/api/session": "",
        "/api/events": "/events",
        "/api/wait": "/wait",
        "/api/asset": "/asset",
        "/api/annotations": "/annotations",
        "/api/answers": "/answers",
        "/api/submit": "/submit",
        "/api/reset": "/reset",
        "/api/resolutions": "/resolutions",
        "/api/focus": "/focus",
      };
      if (url.pathname in legacyMap) {
        const ctx = getOrCreateContext(lastActiveSessionId || defaultSessionIdForRepo(process.cwd()));
        await handleSessionApi(ctx, method, legacyMap[url.pathname], req, res, url, corsOrigin);
        return;
      }
      if (url.pathname.startsWith("/api/annotations/")) {
        const ctx = getOrCreateContext(lastActiveSessionId || defaultSessionIdForRepo(process.cwd()));
        await handleSessionApi(
          ctx,
          method,
          `/annotations/${url.pathname.slice("/api/annotations/".length)}`,
          req,
          res,
          url,
          corsOrigin,
        );
        return;
      }

      if (method === "GET" && serveStaticPublic(res, url.pathname, corsOrigin)) {
        return;
      }

      sendJson(res, 404, { error: "Not found" }, corsOrigin);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal server error";
      const status = msg.startsWith("Invalid session id") || msg.startsWith("Path escapes") ? 400 : 500;
      sendJson(res, status, { error: msg }, matchingCorsOrigin(req));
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
  activePort = addr.port;
  await ensureVisualProxy(initialCtx);
  if (
    hasExplicitSessionFlags ||
    !store.loadRound(initialCtx.record.sessionId, initialCtx.record.currentRound)
  ) {
    await persistCurrentRound(initialCtx);
  }

  writeRuntimeFile(dataDir, {
    app: "baton",
    pid: process.pid,
    port: activePort,
    token,
    startedAt: new Date().toISOString(),
  });

  const liveUrl = `http://127.0.0.1:${activePort}`;

  const cleanExit = () => {
    removeRuntimeFileIfOwned(dataDir, activePort, process.pid);
  };
  process.once("exit", cleanExit);
  if (!once) {
    process.once("SIGINT", () => void closeAllAndShutdown().then(() => process.exit(0)));
    process.once("SIGTERM", () => void closeAllAndShutdown().then(() => process.exit(0)));
  }

  return {
    url: liveUrl,
    port: activePort,
    token,
    dataDir,
    defaultSessionId: initialCtx.record.sessionId,
    getSnapshot: async (sid?: string) => buildSnapshot(getOrCreateContext(sid ?? lastActiveSessionId)),
    waitForDecision: (sid?: string) =>
      new Promise<ReviewDecision>((resolvePromise) => {
        const ctx = getOrCreateContext(sid ?? lastActiveSessionId);
        ctx.waiters.add(resolvePromise);
      }),
    close: async () => {
      process.off("exit", cleanExit);
      await closeAllAndShutdown();
    },
  };
}

function isDirectEntry(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  return fileURLToPath(metaUrl) === resolve(process.argv[1]);
}

if (isDirectEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const readFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
      return args[idx + 1];
    }
    return undefined;
  };
  const port = Number.parseInt(readFlag("--port") ?? "4310", 10);
  const idleRaw = readFlag("--idle-minutes");
  const proxyPortRaw = readFlag("--proxy-port");
  const running = await startReviewServer({
    port,
    dataDir: readFlag("--data-dir"),
    repoRoot: readFlag("--repo"),
    planPath: readFlag("--plan"),
    baseRef: readFlag("--base"),
    beforePath: readFlag("--before"),
    afterPath: readFlag("--after"),
    appUrl: readFlag("--url"),
    insecureLocalhost: args.includes("--insecure-localhost"),
    caCertPath: readFlag("--ca-cert"),
    proxyPort: proxyPortRaw ? Number.parseInt(proxyPortRaw, 10) : undefined,
    summaryPath: readFlag("--summary"),
    resolutionsPath: readFlag("--resolutions"),
    sessionId: readFlag("--session"),
    idleMinutes: idleRaw ? Number.parseInt(idleRaw, 10) : 0,
    once: false,
  });

  const snap = await running.getSnapshot();
  console.log(`baton server listening at ${running.url}/s/${encodeURIComponent(running.defaultSessionId)}`);
  console.log(
    `Session: ${snap.sessionId} | Round: ${snap.roundNumber} | Base: ${snap.resolvedBaseRef ?? snap.baseRef} | Diff files: ${snap.diffFiles.length}`,
  );
  if (snap.diffFallbackReason) console.log(`Diff note: ${snap.diffFallbackReason}`);
  if (snap.diffError) console.log(`Diff error: ${snap.diffError}`);
  if (snap.visual?.proxyUrl) console.log(`Live-app proxy: ${snap.visual.proxyUrl}`);
  if (snap.visual?.proxyError) console.log(`Live-app proxy note: ${snap.visual.proxyError}`);
}
