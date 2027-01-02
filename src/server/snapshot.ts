import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import {
  computeRoundFileDeltaPreviews,
  computeRoundFileDeltas,
  loadDiff,
  type LoadedDiff,
} from "../git.ts";
import { parsePlan, parseUnifiedDiff } from "../parsePlan.ts";
import {
  isOpenStatus,
  type AnnotationResolution,
  type ReviewSessionSnapshot,
  type RoundDelta,
  type RoundListItem,
  type VisualArtifact,
} from "../protocol.ts";
import { buildInspectorSnippetUrl } from "../proxy.ts";
import { confineRealPath, isSafeHttpUrl } from "../security.ts";
import { ALLOWED_IMAGE_MIME } from "../store.ts";
import { deriveSummaryFromDiff, findMissingResolutionIds } from "../summary.ts";
import type { SessionContext, SessionHost } from "./types.ts";

export function computeResolutionWarnings(
  ctx: SessionContext,
  extraProvidedIds?: Set<string>,
): string[] {
  const warnings: string[] = [];
  if (ctx.unknownResolutionIds.length > 0) {
    warnings.push(
      `Ignored unknown annotation ID(s): ${ctx.unknownResolutionIds.join(", ")}`,
    );
  }
  if (ctx.record.currentRound > 1) {
    const providedIds = new Set<string>(extraProvidedIds ?? []);
    for (const res of Object.values(ctx.record.resolutions)) {
      if (res.resolvedInRound === ctx.record.currentRound) {
        providedIds.add(res.annotationId);
      }
    }
    const missingIds = findMissingResolutionIds(
      ctx.record.annotations,
      ctx.record.currentRound,
      providedIds,
    );
    if (missingIds.length > 0) {
      warnings.push(
        `Missing verdict(s) for open carried-over annotation ID(s): ${missingIds.join(", ")}`,
      );
    }
  }
  return warnings;
}

export function loadPlanContent(
  ctx: SessionContext,
  overridePlanPath?: string | null,
): { markdown: string; error?: string } {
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

export function buildVisualArtifact(
  host: SessionHost,
  ctx: SessionContext,
): VisualArtifact | null {
  if (!ctx.beforeAssetName && !ctx.afterAssetName && !ctx.appUrl) return null;
  const baseAssetUrl = `/api/sessions/${encodeURIComponent(ctx.record.sessionId)}/asset`;
  const snippetUrl = ctx.appUrl
    ? buildInspectorSnippetUrl(
        host.getActivePort(),
        ctx.record.sessionId,
        host.token,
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
    beforeRound: ctx.beforeRound,
    afterRound: ctx.afterRound,
    appUrl: ctx.appUrl,
    proxyUrl: ctx.proxyUrl,
    proxyError: ctx.proxyError,
    authCookieWarning: ctx.authCookieWarning || undefined,
    snippetUrl,
    liveMode: ctx.liveMode,
  };
}

export function resolveQuestionImages(
  ctx: SessionContext,
  questions: ReturnType<typeof parsePlan>["questions"],
): void {
  const assetBase = `/api/sessions/${encodeURIComponent(ctx.record.sessionId)}/asset`;
  const resolveOne = (src: string): string | undefined => {
    if (/^https?:\/\//i.test(src)) return src;
    if (src.startsWith("/")) return undefined;
    try {
      const candidate = confineRealPath(ctx.record.repoRoot, src);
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

export function listRoundItems(host: SessionHost, ctx: SessionContext): RoundListItem[] {
  return host.store.listRounds(ctx.record.sessionId).map((r) => ({
    roundNumber: r.roundNumber,
    startedAt: r.startedAt,
    submittedAt: r.submittedAt,
    decision: r.decision,
    headline: r.summary.headline,
    fileCount:
      r.deltaFromPrevious?.filesChangedSinceLastRound.filter((f) => f.status !== "unchanged")
        .length ?? 0,
    resolutionCount: r.resolutions.length,
  }));
}

export function computeDeltaFromPrevious(
  host: SessionHost,
  ctx: SessionContext,
  diff: LoadedDiff,
): RoundDelta | null {
  const prevRoundNum = ctx.record.currentRound - 1;
  if (prevRoundNum < 1) return null;
  const prevRound = host.store.loadRound(ctx.record.sessionId, prevRoundNum);
  if (!prevRound) return null;
  const prevPatch = host.store.loadRoundPatch(ctx.record.sessionId, prevRoundNum);
  const filesChangedSinceLastRound = computeRoundFileDeltas(prevPatch, diff.files);
  const fileDeltaPreviews = computeRoundFileDeltaPreviews(prevPatch, diff.files);
  const roundResolutions = Object.values(ctx.record.resolutions).filter(
    (r) => r.resolvedInRound === ctx.record.currentRound,
  );
  const carriedOver = ctx.record.annotations.filter(
    (a) => a.roundCreated < ctx.record.currentRound && isOpenStatus(a.status),
  );
  const resolutionWarnings = computeResolutionWarnings(ctx);
  return {
    fromRound: prevRoundNum,
    filesChangedSinceLastRound,
    fileDeltaPreviews,
    resolvedCount: roundResolutions.filter((r) => r.verdict === "fixed").length,
    disputedCount: roundResolutions.filter((r) => r.verdict === "disputed").length,
    reopenedCount: ctx.record.annotations.filter(
      (a) =>
        a.status === "reopened" &&
        (a.statusUpdatedInRound === undefined ||
          a.statusUpdatedInRound === ctx.record.currentRound),
    ).length,
    newAnnotationCount: ctx.record.annotations.filter(
      (a) => a.roundCreated === ctx.record.currentRound,
    ).length,
    carriedOverAnnotationIds: carriedOver.map((a) => a.id),
    resolutionWarnings: resolutionWarnings.length > 0 ? resolutionWarnings : undefined,
    previousPatchTruncated: prevRound.patchTruncated,
  };
}

export async function buildSnapshot(
  host: SessionHost,
  ctx: SessionContext,
  roundOverride?: number,
): Promise<ReviewSessionSnapshot> {
  if (roundOverride && roundOverride !== ctx.record.currentRound) {
    const historical = host.store.loadRound(ctx.record.sessionId, roundOverride);
    if (historical) {
      const snapPlan = host.store.loadRoundPlan(ctx.record.sessionId, historical.roundNumber);
      const histPlanLoaded =
        snapPlan !== null
          ? { markdown: snapPlan }
          : loadPlanContent(ctx, historical.planPath);
      const histParsedPlan = parsePlan(histPlanLoaded.markdown);
      resolveQuestionImages(ctx, histParsedPlan.questions);
      const histPatch = host.store.loadRoundPatch(ctx.record.sessionId, historical.roundNumber);
      const histResolutions: Record<string, AnnotationResolution> = {};
      for (const [id, res] of Object.entries(ctx.record.resolutions)) {
        if (res.resolvedInRound <= historical.roundNumber) {
          histResolutions[id] = res;
        }
      }
      const histDelta =
        historical.deltaFromPrevious && !historical.deltaFromPrevious.fileDeltaPreviews
          ? (() => {
              const prevPatch =
                historical.roundNumber > 1
                  ? host.store.loadRoundPatch(ctx.record.sessionId, historical.roundNumber - 1)
                  : "";
              return {
                ...historical.deltaFromPrevious,
                fileDeltaPreviews: computeRoundFileDeltaPreviews(
                  prevPatch,
                  parseUnifiedDiff(histPatch),
                ),
              };
            })()
          : historical.deltaFromPrevious ?? null;
      return {
        schemaVersion: 2,
        sessionId: ctx.record.sessionId,
        repoRoot: ctx.record.repoRoot,
        roundNumber: historical.roundNumber,
        rounds: listRoundItems(host, ctx),
        summary: historical.summary,
        deltaFromPrevious: histDelta,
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
        resolutionWarnings: historical.resolutionWarnings,
        answers: ctx.record.draft.answers,
        notes: historical.notes ?? "",
        phase: ctx.phase,
        lastDecision: ctx.lastDecision,
        activeSessions: host.buildSessionList(),
        isHistorical: true,
        planFromSnapshot: snapPlan !== null,
        updatedAt: ctx.record.updatedAt,
      };
    }
  }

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

  return {
    schemaVersion: 2,
    sessionId: ctx.record.sessionId,
    repoRoot: ctx.record.repoRoot,
    roundNumber: ctx.record.currentRound,
    rounds: listRoundItems(host, ctx),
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
    resolutionWarnings: resolutionWarnings.length > 0 ? resolutionWarnings : undefined,
    answers: ctx.record.draft.answers,
    notes: ctx.record.draft.notes,
    phase: ctx.phase,
    lastDecision: ctx.lastDecision,
    agentListening: ctx.waiters.size > 0,
    lastSubmittedToAgent: ctx.lastSubmittedToAgent,
    activeSessions: host.buildSessionList(),
    isHistorical: false,
    updatedAt: ctx.record.updatedAt,
  };
}

export function buildMarkdownExport(snap: ReviewSessionSnapshot): string {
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
