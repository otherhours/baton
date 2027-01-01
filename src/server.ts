import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReviewDecision } from "./protocol.ts";
import { ProxyManager } from "./proxy.ts";
import {
  defaultSessionIdForRepo,
  generateToken,
  removeRuntimeFileIfOwned,
  resolveDataDir,
  sanitizeSessionId,
  writeRuntimeFile,
} from "./security.ts";
import {
  findMatchingCorsOrigin,
  parseSessionRoute,
  sendJson,
  serveIndexHtml,
  serveStaticPublic,
} from "./server/http.ts";
import {
  applySessionOptions,
  ensureVisualProxy,
  persistCurrentRound,
} from "./server/rounds.ts";
import { handleSessionApi } from "./server/routes.ts";
import { createSessionRegistry } from "./server/sessions.ts";
import { buildSnapshot } from "./server/snapshot.ts";
import type { RunningReviewServer, ServerOptions } from "./server/types.ts";
import { SessionStore } from "./store.ts";
import { loadResolutionsFile, loadSummaryFile } from "./summary.ts";

export type { RunningReviewServer, ServerOptions } from "./server/types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(__dirname, "..");
const publicDir = join(repoDir, "public");

const LEGACY_SESSION_ROUTES: Record<string, string> = {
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

  const initialSessionId = options.sessionId
    ? sanitizeSessionId(options.sessionId)
    : defaultSessionIdForRepo(resolve(options.repoRoot ?? process.cwd()));

  let activePort = requestedPort;
  let serverClosing = false;

  const registry = createSessionRegistry({
    store,
    proxyManager,
    token,
    once,
    idleMinutes,
    requireReadToken,
    initialSessionId,
    serverOptions: options,
    getActivePort: () => activePort,
  });
  const { sessions, host, allowedOriginsSet, getOrCreateContext, buildSessionList, closeSession } =
    registry;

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

  // Initialize initial session context without clobbering persisted phase/rounds on restart.
  const hasExistingStored = store.hasSession(initialSessionId);
  const initialCtx = getOrCreateContext(initialSessionId, options.repoRoot);
  const hasExplicitSessionFlags =
    options.planPath !== undefined ||
    options.baseRef !== undefined ||
    options.beforePath !== undefined ||
    options.afterPath !== undefined ||
    options.appUrl !== undefined ||
    options.summaryPath !== undefined ||
    options.resolutionsPath !== undefined;

  if (hasExplicitSessionFlags || (!hasExistingStored && options.repoRoot)) {
    applySessionOptions(host, initialCtx, {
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
      const corsOrigin = findMatchingCorsOrigin(req, allowedOriginsSet());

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
        serveIndexHtml(res, publicDir, {
          token,
          sessionId: registry.getLastActiveSessionId(),
          port: activePort,
        });
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/s/")) {
        const sid = decodeURIComponent(url.pathname.slice(3).split("/")[0] || "");
        try {
          sanitizeSessionId(sid);
          serveIndexHtml(res, publicDir, {
            token,
            sessionId: sid,
            port: activePort,
          });
        } catch {
          sendJson(res, 400, { error: "Invalid session id" });
        }
        return;
      }

      if (method === "GET" && url.pathname === "/api/health") {
        const lastActiveId = registry.getLastActiveSessionId();
        sendJson(
          res,
          200,
          {
            ok: true,
            app: "baton",
            version: 2,
            port: activePort,
            sessionCount: sessions.size,
            sessionId: lastActiveId || undefined,
            phase: sessions.get(lastActiveId)?.phase ?? "reviewing",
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
        const auth = host.verifyAuth(req, url, false);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: auth.error }, corsOrigin);
          return;
        }
        sendJson(res, 200, { sessions: buildSessionList() }, corsOrigin);
        return;
      }

      if (method === "POST" && url.pathname === "/api/shutdown") {
        const auth = host.verifyAuth(req, url, true);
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
          sendJson(
            res,
            400,
            { error: err instanceof Error ? err.message : "Invalid session id" },
            corsOrigin,
          );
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
        await handleSessionApi(host, ctx, method, sessionRoute.rest, req, res, url, corsOrigin);
        return;
      }

      // Legacy single-session aliases mapped onto the most recently active session.
      if (url.pathname in LEGACY_SESSION_ROUTES) {
        const ctx = getOrCreateContext(
          registry.getLastActiveSessionId() || defaultSessionIdForRepo(process.cwd()),
        );
        await handleSessionApi(
          host,
          ctx,
          method,
          LEGACY_SESSION_ROUTES[url.pathname],
          req,
          res,
          url,
          corsOrigin,
        );
        return;
      }
      if (url.pathname.startsWith("/api/annotations/")) {
        const ctx = getOrCreateContext(
          registry.getLastActiveSessionId() || defaultSessionIdForRepo(process.cwd()),
        );
        await handleSessionApi(
          host,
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

      if (method === "GET" && serveStaticPublic(res, publicDir, url.pathname, corsOrigin)) {
        return;
      }

      sendJson(res, 404, { error: "Not found" }, corsOrigin);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal server error";
      const status =
        msg.startsWith("Invalid session id") || msg.startsWith("Path escapes") ? 400 : 500;
      sendJson(res, status, { error: msg }, findMatchingCorsOrigin(req, allowedOriginsSet()));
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
  await ensureVisualProxy(host, initialCtx);
  if (
    hasExplicitSessionFlags ||
    !store.loadRound(initialCtx.record.sessionId, initialCtx.record.currentRound)
  ) {
    await persistCurrentRound(host, initialCtx);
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
    getSnapshot: async (sid?: string) =>
      buildSnapshot(host, getOrCreateContext(sid ?? registry.getLastActiveSessionId())),
    waitForDecision: (sid?: string) =>
      new Promise<ReviewDecision>((resolvePromise) => {
        const ctx = getOrCreateContext(sid ?? registry.getLastActiveSessionId());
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
  console.log(
    `baton server listening at ${running.url}/s/${encodeURIComponent(running.defaultSessionId)}`,
  );
  console.log(
    `Session: ${snap.sessionId} | Round: ${snap.roundNumber} | Base: ${snap.resolvedBaseRef ?? snap.baseRef} | Diff files: ${snap.diffFiles.length}`,
  );
  if (snap.diffFallbackReason) console.log(`Diff note: ${snap.diffFallbackReason}`);
  if (snap.diffError) console.log(`Diff error: ${snap.diffError}`);
  if (snap.visual?.proxyUrl) console.log(`Live-app proxy: ${snap.visual.proxyUrl}`);
  if (snap.visual?.proxyError) console.log(`Live-app proxy note: ${snap.visual.proxyError}`);
}
