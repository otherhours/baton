import { resolve } from "node:path";
import { hashPatch, loadDiff } from "../git.ts";
import { parsePlan } from "../parsePlan.ts";
import type {
  AnnotationResolution,
  AnnotationStatus,
  DecisionKind,
  ReviewDecision,
  ReviewRound,
  ReviewSummary,
  SessionPhase,
} from "../protocol.ts";
import { isLoopbackHttpUrl, isSafeHttpUrl } from "../security.ts";
import {
  deriveSummaryFromDiff,
  findMissingResolutionIds,
  type ResolutionInput,
} from "../summary.ts";
import {
  buildSnapshot,
  buildVisualArtifact,
  computeDeltaFromPrevious,
  computeResolutionWarnings,
  loadPlanContent,
  resolveQuestionImages,
} from "./snapshot.ts";
import type { SessionContext, SessionHost } from "./types.ts";

export interface SessionUpdateInput {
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
}

export function hashText(text: string): string {
  return hashPatch(text).slice(0, 16);
}

export function nextPhaseFor(decision: ReviewDecision): SessionPhase {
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

export function mapVerdictToStatus(verdict: AnnotationResolution["verdict"]): AnnotationStatus {
  if (verdict === "fixed") return "addressed";
  if (verdict === "disputed") return "disputed";
  if (verdict === "deferred") return "deferred";
  return "open";
}

export async function ensureVisualProxy(host: SessionHost, ctx: SessionContext): Promise<void> {
  if (!ctx.appUrl) {
    await host.proxyManager.closeSessionProxies(ctx.record.sessionId);
    ctx.proxyUrl = undefined;
    ctx.proxyError = undefined;
    return;
  }
  if (!isLoopbackHttpUrl(ctx.appUrl)) {
    await host.proxyManager.closeSessionProxies(ctx.record.sessionId);
    ctx.proxyUrl = undefined;
    ctx.proxyError =
      "Live-app DOM proxy only runs for loopback URLs (localhost / 127.0.0.1 / [::1]).";
    return;
  }
  try {
    const proxy = await host.proxyManager.ensureProxy({
      sessionId: ctx.record.sessionId,
      targetUrl: ctx.appUrl,
      batonPort: host.getActivePort(),
      token: host.token,
      insecureLocalhost: ctx.insecureLocalhost,
      caCertPath: ctx.caCertPath,
      proxyPort: ctx.proxyPort,
      onAuthCookieWarning: () => {
        if (!ctx.authCookieWarning) {
          ctx.authCookieWarning = true;
          void buildSnapshot(host, ctx)
            .then((snap) => host.broadcast(ctx, { type: "session_updated", session: snap }))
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

export function applyResolutionsInternal(
  host: SessionHost,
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
    host.broadcast(ctx, { type: "resolution_updated", resolution: resObj, annotation: target });
  }
  if (applied.length > 0) {
    host.store.saveSession(ctx.record);
  }
  return { applied, unknownIds };
}

export function applySessionOptions(
  host: SessionHost,
  ctx: SessionContext,
  body: SessionUpdateInput,
): { startedNewRound: boolean; resolutionWarnings: string[]; proxyResetNeeded: boolean } {
  const resolutionWarnings: string[] = [];
  const prevAppUrl = ctx.appUrl;
  const prevInsecure = ctx.insecureLocalhost;
  const hasExistingRound =
    host.store.loadRound(ctx.record.sessionId, ctx.record.currentRound) !== null;
  const shouldAdvanceRound = Boolean(
    body.startNewRound ||
      (hasExistingRound && ctx.phase !== "reviewing" && !body.clearDraft),
  );

  if (body.clearDraft) {
    host.store.deleteRounds(ctx.record.sessionId);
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
    ctx.unknownResolutionIds = [];
    ctx.record.unknownResolutionIds = [];
  } else if (shouldAdvanceRound) {
    ctx.record.currentRound += 1;
    ctx.record.draft.notes = "";
    ctx.unknownResolutionIds = [];
    ctx.record.unknownResolutionIds = [];
  }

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
      const asset = host.store.ingestAsset(ctx.record.sessionId, full);
      ctx.beforeFile = full;
      ctx.beforeAssetName = asset.fileName;
      ctx.beforeHash = asset.hash;
      ctx.beforeRound = ctx.record.currentRound;
      ctx.beforeLabel = body.beforePath.trim();
    } else {
      ctx.beforeFile = undefined;
      ctx.beforeAssetName = undefined;
      ctx.beforeHash = undefined;
      ctx.beforeRound = undefined;
      ctx.beforeLabel = undefined;
    }
    ctx.record.beforeAssetName = ctx.beforeAssetName;
    ctx.record.beforeHash = ctx.beforeHash;
    ctx.record.beforeRound = ctx.beforeRound;
    ctx.record.beforeLabel = ctx.beforeLabel;
  }
  if (body.afterPath !== undefined) {
    if (body.afterPath?.trim()) {
      const full = resolve(ctx.record.repoRoot, body.afterPath.trim());
      const asset = host.store.ingestAsset(ctx.record.sessionId, full);
      ctx.afterFile = full;
      ctx.afterAssetName = asset.fileName;
      ctx.afterHash = asset.hash;
      ctx.afterRound = ctx.record.currentRound;
      ctx.afterLabel = body.afterPath.trim();
    } else {
      ctx.afterFile = undefined;
      ctx.afterAssetName = undefined;
      ctx.afterHash = undefined;
      ctx.afterRound = undefined;
      ctx.afterLabel = undefined;
    }
    ctx.record.afterAssetName = ctx.afterAssetName;
    ctx.record.afterHash = ctx.afterHash;
    ctx.record.afterRound = ctx.afterRound;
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
    if (body.summary) {
      ctx.summaryRound = ctx.record.currentRound;
      ctx.summaryOverride = { ...body.summary, capturedInRound: ctx.record.currentRound };
    } else {
      ctx.summaryRound = undefined;
      ctx.summaryOverride = null;
    }
    ctx.record.summaryRound = ctx.summaryRound;
    ctx.record.summaryOverride = ctx.summaryOverride;
  }

  const providedIds = new Set<string>();
  if (body.resolutions && body.resolutions.length > 0) {
    for (const r of body.resolutions) providedIds.add(r.annotationId);
    const { unknownIds } = applyResolutionsInternal(host, ctx, body.resolutions);
    if (unknownIds.length > 0) {
      ctx.unknownResolutionIds = unknownIds;
      ctx.record.unknownResolutionIds = [...unknownIds];
    }
  }
  if (ctx.record.currentRound > 1) {
    for (const res of Object.values(ctx.record.resolutions)) {
      if (res.resolvedInRound === ctx.record.currentRound) {
        providedIds.add(res.annotationId);
      }
    }
  }
  resolutionWarnings.push(...computeResolutionWarnings(ctx, providedIds));

  ctx.phase = "reviewing";
  ctx.lastSubmittedToAgent = undefined;
  ctx.record.phase = ctx.phase;
  host.setLastActiveSessionId(ctx.record.sessionId);
  host.store.saveSession(ctx.record);
  host.touchIdleTimer(ctx);
  return {
    startedNewRound: shouldAdvanceRound,
    resolutionWarnings,
    proxyResetNeeded: prevAppUrl !== ctx.appUrl || prevInsecure !== ctx.insecureLocalhost,
  };
}

export async function persistCurrentRound(
  host: SessionHost,
  ctx: SessionContext,
  extra?: { submittedAt?: string; decision?: DecisionKind; notes?: string },
): Promise<void> {
  const planLoaded = loadPlanContent(ctx);
  const parsedPlan = parsePlan(planLoaded.markdown);
  resolveQuestionImages(ctx, parsedPlan.questions);
  const diff = await loadDiff(ctx.record.repoRoot, ctx.explicitBaseRef);
  ctx.lastDiff = diff;
  const visual = buildVisualArtifact(host, ctx);
  const summary = ctx.summaryOverride
    ? { ...ctx.summaryOverride, capturedInRound: ctx.summaryRound ?? ctx.summaryOverride.capturedInRound }
    : {
        ...deriveSummaryFromDiff(diff.files, diff.resolvedBaseRef, parsedPlan.questions, visual),
        capturedInRound: ctx.record.currentRound,
      };
  const deltaFromPrevious = computeDeltaFromPrevious(host, ctx, diff);
  ctx.currentDelta = deltaFromPrevious;
  const resolutionWarnings = computeResolutionWarnings(ctx);

  const existingRound = host.store.loadRound(ctx.record.sessionId, ctx.record.currentRound);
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
    resolutionWarnings: resolutionWarnings.length > 0 ? resolutionWarnings : undefined,
    deltaFromPrevious: deltaFromPrevious ?? undefined,
  };
  host.store.saveRound(ctx.record.sessionId, roundRecord, diff.rawPatch, planLoaded.markdown);
}
