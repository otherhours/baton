import { basename, resolve } from "node:path";
import {
  isOpenStatus,
  type SessionEvent,
  type SessionListItem,
} from "../protocol.ts";
import type { ProxyManager } from "../proxy.ts";
import { sanitizeSessionId } from "../security.ts";
import type { SessionStore, StoredSessionRecord } from "../store.ts";
import { computeAllowedOrigins, verifyRequestAuth } from "./http.ts";
import type { ServerOptions, SessionContext, SessionHost } from "./types.ts";

export interface SessionRegistryOptions {
  store: SessionStore;
  proxyManager: ProxyManager;
  token: string;
  once: boolean;
  idleMinutes: number;
  requireReadToken: boolean;
  initialSessionId: string;
  serverOptions: ServerOptions;
  getActivePort: () => number;
}

export interface SessionRegistry {
  sessions: Map<string, SessionContext>;
  host: SessionHost;
  getLastActiveSessionId: () => string;
  allowedOriginsSet: () => Set<string>;
  getOrCreateContext: (sessionId: string, repoRootHint?: string) => SessionContext;
  buildSessionList: () => SessionListItem[];
  closeSession: (sessionId: string) => Promise<boolean>;
}

export function createSessionRegistry(opts: SessionRegistryOptions): SessionRegistry {
  const {
    store,
    proxyManager,
    token,
    once,
    idleMinutes,
    requireReadToken,
    serverOptions,
    getActivePort,
  } = opts;
  const sessions = new Map<string, SessionContext>();
  let lastActiveSessionId = opts.initialSessionId;

  const allowedOriginsSet = () =>
    computeAllowedOrigins(proxyManager, getActivePort(), sessions.values());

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
    const activePort = getActivePort();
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
      beforeRound: record.beforeRound,
      afterRound: record.afterRound,
      beforeLabel: record.beforeLabel,
      afterLabel: record.afterLabel,
      appUrl: record.appUrl,
      insecureLocalhost: Boolean(record.insecureLocalhost),
      caCertPath: serverOptions.caCertPath,
      proxyPort: serverOptions.proxyPort,
      authCookieWarning: false,
      liveMode: record.liveMode ?? "iframe",
      summaryOverride: record.summaryOverride ?? null,
      summaryRound: record.summaryRound,
      unknownResolutionIds: Array.isArray(record.unknownResolutionIds)
        ? [...record.unknownResolutionIds]
        : [],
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

  const host: SessionHost = {
    store,
    proxyManager,
    token,
    once,
    sessions,
    getActivePort,
    setLastActiveSessionId: (sessionId) => {
      lastActiveSessionId = sessionId;
    },
    verifyAuth: (req, url, requireToken) =>
      verifyRequestAuth(req, url, {
        activePort: getActivePort(),
        allowedOrigins: allowedOriginsSet(),
        token,
        requireToken,
        requireReadToken,
      }),
    touchIdleTimer,
    buildSessionList,
    broadcast,
    broadcastSessionsChanged,
    closeSession,
  };

  return {
    sessions,
    host,
    getLastActiveSessionId: () => lastActiveSessionId,
    allowedOriginsSet,
    getOrCreateContext,
    buildSessionList,
    closeSession,
  };
}
