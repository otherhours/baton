import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import type { ProxyManager } from "../proxy.ts";
import {
  confinePath,
  extractRequestToken,
  isAllowedHostHeader,
  isAllowedOrigin,
  isSafeHttpUrl,
  timingSafeTokenEqual,
} from "../security.ts";
import type { AuthResult, SessionContext } from "./types.ts";

export const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
};

export function sendJson(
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

export async function readJsonBody<T>(
  req: IncomingMessage,
  maxBytes = 4 * 1024 * 1024,
): Promise<T> {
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

export function parseSessionRoute(pathname: string): { sessionId: string; rest: string } | null {
  const m = pathname.match(/^\/api\/sessions\/([^/]+)(\/.*)?$/);
  if (!m) return null;
  return {
    sessionId: decodeURIComponent(m[1]),
    rest: m[2] ?? "",
  };
}

export function computeAllowedOrigins(
  proxyManager: ProxyManager,
  activePort: number,
  sessions: Iterable<SessionContext>,
): Set<string> {
  const origins = proxyManager.getAllowedOrigins();
  origins.add(`http://127.0.0.1:${activePort}`);
  origins.add(`http://localhost:${activePort}`);
  for (const ctx of sessions) {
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

export function findMatchingCorsOrigin(
  req: IncomingMessage,
  allowedOrigins: Set<string>,
): string | undefined {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !origin) return undefined;
  return allowedOrigins.has(origin) ? origin : undefined;
}

export function verifyRequestAuth(
  req: IncomingMessage,
  url: URL,
  opts: {
    activePort: number;
    allowedOrigins: Set<string>;
    token: string;
    requireToken: boolean;
    requireReadToken: boolean;
  },
): AuthResult {
  if (!isAllowedHostHeader(req.headers.host, opts.activePort > 0 ? opts.activePort : undefined)) {
    return { ok: false, status: 403, error: `Disallowed Host header: ${req.headers.host}` };
  }
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (!isAllowedOrigin(origin, opts.allowedOrigins)) {
    return { ok: false, status: 403, error: `Disallowed Origin: ${origin}` };
  }
  if (opts.requireToken || opts.requireReadToken) {
    const provided = extractRequestToken(req, url);
    if (!provided || !timingSafeTokenEqual(opts.token, provided)) {
      return { ok: false, status: 403, error: "Invalid or missing X-Baton-Token" };
    }
  }
  return { ok: true, status: 200 };
}

export function serveIndexHtml(
  res: ServerResponse,
  publicDir: string,
  boot: { token: string; sessionId: string; port: number },
): void {
  const indexPath = join(publicDir, "index.html");
  let html = readFileSync(indexPath, "utf8");
  const bootJson = JSON.stringify(boot).replace(/</g, "\\u003c");
  const scriptTag = `<script>window.__BATON_BOOT__ = ${bootJson};</script>`;
  html = html.replace("<!--__BATON_BOOT__-->", scriptTag);
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(html);
}

export function serveStaticPublic(
  res: ServerResponse,
  publicDir: string,
  relPath: string,
  corsOrigin?: string,
): boolean {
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
