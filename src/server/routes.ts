import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";
import { computeRoundFileDeltaPreviews } from "../git.ts";
import { parsePlan, parseUnifiedDiff } from "../parsePlan.ts";
import {
  formatAgentPrompt,
  isOpenStatus,
  VALID_ANNOTATION_STATUSES,
  VALID_DECISIONS,
  VALID_SURFACES,
  type AnnotationStatus,
  type DecisionKind,
  type ReviewAnnotation,
  type ReviewAnswer,
  type ReviewDecision,
  type ReviewSurface,
} from "../protocol.ts";
import { confineRealPath, sanitizeDomAnchor } from "../security.ts";
import { ALLOWED_IMAGE_MIME, MAX_ASSET_BYTES } from "../store.ts";
import { normalizeResolutions, normalizeSummary } from "../summary.ts";
import { readJsonBody, sendJson } from "./http.ts";
import {
  applyResolutionsInternal,
  applySessionOptions,
  ensureVisualProxy,
  nextPhaseFor,
  persistCurrentRound,
  type SessionUpdateInput,
} from "./rounds.ts";
import { buildMarkdownExport, buildSnapshot, loadPlanContent } from "./snapshot.ts";
import type { SessionContext, SessionHost } from "./types.ts";

export async function handleSessionApi(
  host: SessionHost,
  ctx: SessionContext,
  method: string,
  rest: string,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  corsOrigin?: string,
): Promise<void> {
  if (method === "GET" && (rest === "" || rest === "/")) {
    const auth = host.verifyAuth(req, url, false);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error }, corsOrigin);
      return;
    }
    const roundParam = url.searchParams.get("round");
    const roundNum = roundParam ? Number.parseInt(roundParam, 10) : undefined;
    sendJson(res, 200, await buildSnapshot(host, ctx, roundNum), corsOrigin);
    return;
  }

  if (method === "GET" && rest === "/export") {
    const auth = host.verifyAuth(req, url, false);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error }, corsOrigin);
      return;
    }
    const format = (url.searchParams.get("format") || "md").toLowerCase();
    const roundParam = url.searchParams.get("round");
    const roundNum = roundParam ? Number.parseInt(roundParam, 10) : undefined;
    const snap = await buildSnapshot(host, ctx, roundNum);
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
    const auth = host.verifyAuth(req, url, false);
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
    const snap = await buildSnapshot(host, ctx);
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
    const auth = host.verifyAuth(req, url, false);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error }, corsOrigin);
      return;
    }
    const file = url.searchParams.get("file");
    if (file) {
      const asset = host.store.readAsset(ctx.record.sessionId, file);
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
    const asset = host.store.readAsset(ctx.record.sessionId, assetName);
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
    const auth = host.verifyAuth(req, url, false);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error }, corsOrigin);
      return;
    }
    const roundNum = Number.parseInt(rest.slice("/rounds/".length), 10);
    const round = host.store.loadRound(ctx.record.sessionId, roundNum);
    if (!round) {
      sendJson(res, 404, { error: "Round not found" }, corsOrigin);
      return;
    }
    const patch = host.store.loadRoundPatch(ctx.record.sessionId, roundNum);
    const prevPatch = roundNum > 1 ? host.store.loadRoundPatch(ctx.record.sessionId, roundNum - 1) : "";
    const deltaPreviews =
      roundNum > 1 && host.store.loadRound(ctx.record.sessionId, roundNum - 1)
        ? computeRoundFileDeltaPreviews(prevPatch, parseUnifiedDiff(patch))
        : [];
    sendJson(res, 200, { round, patch, deltaPreviews }, corsOrigin);
    return;
  }

  if (method === "GET" && rest === "/wait") {
    const auth = host.verifyAuth(req, url, true);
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
    const notifyWaiters = () => {
      host.broadcast(ctx, { type: "waiter_changed", agentListening: ctx.waiters.size > 0 });
    };
    const finish = (decision: ReviewDecision) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      ctx.waiters.delete(finish);
      notifyWaiters();
      sendJson(res, 200, decision, corsOrigin);
    };
    if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ctx.waiters.delete(finish);
        notifyWaiters();
        sendJson(
          res,
          408,
          {
            timeout: true,
            sessionId: ctx.record.sessionId,
            phase: ctx.phase,
            roundNumber: ctx.record.currentRound,
          },
          corsOrigin,
        );
      }, timeoutSec * 1000);
      timer.unref?.();
    }
    ctx.waiters.add(finish);
    notifyWaiters();
    res.on("close", () => {
      if (!settled && !res.writableEnded) {
        settled = true;
        if (timer) clearTimeout(timer);
        ctx.waiters.delete(finish);
        notifyWaiters();
      }
    });
    return;
  }

  // All mutating session endpoints require Origin + token checks.
  const auth = host.verifyAuth(req, url, true);
  if (!auth.ok) {
    sendJson(res, auth.status, { error: auth.error }, corsOrigin);
    return;
  }

  if (method === "POST" && (rest === "" || rest === "/" || rest === "/rounds")) {
    const body = await readJsonBody<SessionUpdateInput>(req);
    if (body.summary) {
      body.summary = normalizeSummary(body.summary);
    }
    if (body.resolutions) {
      body.resolutions = normalizeResolutions(body.resolutions);
    }

    const { startedNewRound, resolutionWarnings, proxyResetNeeded } = applySessionOptions(
      host,
      ctx,
      body,
    );
    if (proxyResetNeeded) {
      await host.proxyManager.closeSessionProxies(ctx.record.sessionId);
    }
    await ensureVisualProxy(host, ctx);
    await persistCurrentRound(host, ctx);
    const snap = await buildSnapshot(host, ctx);
    host.broadcast(ctx, {
      type: startedNewRound ? "round_updated" : "session_updated",
      session: snap,
    });
    host.broadcastSessionsChanged();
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
        { error: "Required: surface (diff|plan|diagram|dom|walkthrough), target, anchor, comment" },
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
    host.store.saveSession(ctx.record);
    host.touchIdleTimer(ctx);
    host.broadcast(ctx, { type: "annotation_added", annotation });
    host.broadcastSessionsChanged();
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
    host.store.saveSession(ctx.record);
    host.broadcast(ctx, { type: "annotation_updated", annotation: ann });
    host.broadcastSessionsChanged();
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
    host.store.saveSession(ctx.record);
    host.broadcast(ctx, { type: "annotation_removed", id });
    host.broadcastSessionsChanged();
    sendJson(res, 200, { deleted: id }, corsOrigin);
    return;
  }

  if (method === "POST" && rest === "/resolutions") {
    const body = await readJsonBody<unknown>(req);
    const items = normalizeResolutions(body);
    const result = applyResolutionsInternal(host, ctx, items);
    if (result.unknownIds.length > 0) {
      ctx.unknownResolutionIds = result.unknownIds;
      ctx.record.unknownResolutionIds = [...result.unknownIds];
      host.store.saveSession(ctx.record);
    }
    const snap = await buildSnapshot(host, ctx);
    host.broadcast(ctx, { type: "session_updated", session: snap });
    sendJson(res, 200, result, corsOrigin);
    return;
  }

  if (method === "POST" && rest === "/focus") {
    const body = await readJsonBody<{ id?: string; surface?: ReviewSurface; route?: string }>(req);
    if (!body.id) {
      sendJson(res, 400, { error: "Required: id" }, corsOrigin);
      return;
    }
    host.broadcast(ctx, {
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
    if (
      !body.questionId?.trim() ||
      (!Array.isArray(body.selected) && typeof body.text !== "string")
    ) {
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
    host.store.saveSession(ctx.record);
    host.broadcast(ctx, { type: "answer_updated", answer });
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
          (a.statusUpdatedInRound === undefined ||
            a.statusUpdatedInRound === ctx.record.currentRound),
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

    await persistCurrentRound(host, ctx, {
      submittedAt: decision.submittedAt,
      decision: decision.decision,
      notes: decision.notes,
    });

    const agentListening = ctx.waiters.size > 0;
    ctx.lastDecision = decision;
    ctx.lastSubmittedToAgent = agentListening;
    ctx.phase = nextPhaseFor(decision);
    ctx.record.lastDecision = decision;
    ctx.record.phase = ctx.phase;
    host.store.saveSession(ctx.record);
    host.broadcast(ctx, { type: "submitted", decision, phase: ctx.phase, agentListening });
    host.broadcastSessionsChanged();

    if (!host.once) {
      console.log(
        `\n=== ReviewDecision Submitted (${ctx.record.sessionId} round ${decision.roundNumber}) ===`,
      );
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
    ctx.record.lastDecision = null;
    ctx.record.phase = "reviewing";
    ctx.record.unknownResolutionIds = [];
    ctx.unknownResolutionIds = [];
    ctx.currentDelta = null;
    ctx.lastDecision = null;
    ctx.lastSubmittedToAgent = undefined;
    ctx.phase = "reviewing";
    host.store.saveSession(ctx.record);
    await persistCurrentRound(host, ctx);
    const session = await buildSnapshot(host, ctx);
    host.broadcast(ctx, { type: "reset", session });
    host.broadcastSessionsChanged();
    sendJson(res, 200, session, corsOrigin);
    return;
  }

  if (method === "POST" && rest === "/close") {
    sendJson(res, 200, { ok: true, closed: ctx.record.sessionId }, corsOrigin);
    setImmediate(() => void host.closeSession(ctx.record.sessionId));
    return;
  }

  sendJson(res, 404, { error: "Not found" }, corsOrigin);
}
