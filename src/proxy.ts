import { readFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIP, type AddressInfo, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { isLoopbackHttpUrl } from "./security.ts";

export interface ProxyStartOptions {
  sessionId: string;
  targetUrl: string;
  batonPort: number;
  token: string;
  insecureLocalhost?: boolean;
  caCertPath?: string;
  proxyPort?: number;
  onAuthCookieWarning?: () => void;
}

export interface RunningProxy {
  key: string;
  sessionId: string;
  targetUrl: string;
  targetOrigin: string;
  proxyPort: number;
  proxyOrigin: string;
  proxyUrl: string;
  hasAuthCookieWarning: () => boolean;
  close: () => Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

function rewriteSetCookie(
  cookie: string,
  isHttpProxy: boolean,
): { cookie: string; hasPrefixCookie: boolean } {
  let out = cookie.replace(/;\s*domain=[^;]*/gi, "");
  if (isHttpProxy) {
    out = out.replace(/;\s*secure\b/gi, "");
    out = out.replace(/;\s*samesite\s*=\s*none\b/gi, "; SameSite=Lax");
  }
  const name = out.split("=", 1)[0]?.trim() ?? "";
  const hasPrefixCookie = name.startsWith("__Secure-") || name.startsWith("__Host-");
  return { cookie: out, hasPrefixCookie };
}

function appendCspOrigins(value: string, batonOrigins: string[]): string {
  const tokens = value
    .split(/\s+/)
    .filter((t) => t && t.toLowerCase() !== "'none'");
  for (const origin of batonOrigins) {
    if (!tokens.includes(origin)) tokens.push(origin);
  }
  return tokens.join(" ");
}

function extractCspNonce(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = value.match(/'nonce-([^'\s]+)'/i);
  return match?.[1];
}

function stripStrictDynamic(value: string): string {
  return value
    .split(/\s+/)
    .filter((t) => t && t.toLowerCase() !== "'strict-dynamic'")
    .join(" ");
}

function parseCspDirectives(csp: string): Map<string, string> {
  const parts = csp
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  const directives = new Map<string, string>();
  for (const part of parts) {
    const spaceIdx = part.indexOf(" ");
    if (spaceIdx === -1) {
      directives.set(part.toLowerCase(), "");
    } else {
      directives.set(part.slice(0, spaceIdx).toLowerCase(), part.slice(spaceIdx + 1).trim());
    }
  }
  return directives;
}

function rewriteCspForInspector(
  csp: string,
  batonOrigins: string[],
  options: { useNonce?: string } = {},
): { csp: string; nonce?: string } {
  const directives = parseCspDirectives(csp);
  const defaultSrc = directives.get("default-src") ?? "'self'";

  // Allow framing inside the baton cockpit UI.
  const frameAncestors = directives.get("frame-ancestors");
  if (frameAncestors) {
    directives.set("frame-ancestors", appendCspOrigins(frameAncestors, batonOrigins));
  } else {
    directives.set("frame-ancestors", appendCspOrigins("'self'", batonOrigins));
  }

  const rawScriptSrc = directives.get("script-src");
  const rawScriptSrcElem = directives.get("script-src-elem");
  const nonce =
    options.useNonce ??
    extractCspNonce(rawScriptSrcElem) ??
    extractCspNonce(rawScriptSrc);

  // Allow loading inspector.js from baton.
  if (rawScriptSrc !== undefined) {
    let nextScriptSrc = appendCspOrigins(rawScriptSrc || defaultSrc, batonOrigins);
    if (!nonce) nextScriptSrc = stripStrictDynamic(nextScriptSrc);
    directives.set("script-src", nextScriptSrc);
  } else if (directives.has("default-src")) {
    let nextScriptSrc = appendCspOrigins(defaultSrc, batonOrigins);
    if (!nonce) nextScriptSrc = stripStrictDynamic(nextScriptSrc);
    directives.set("script-src", nextScriptSrc);
  }

  if (rawScriptSrcElem !== undefined) {
    let nextElem = appendCspOrigins(
      rawScriptSrcElem || rawScriptSrc || defaultSrc,
      batonOrigins,
    );
    if (!nonce) nextElem = stripStrictDynamic(nextElem);
    directives.set("script-src-elem", nextElem);
  }

  // Allow inspector.js SSE and REST calls back to baton.
  const connectSrc = directives.get("connect-src");
  if (connectSrc !== undefined) {
    directives.set("connect-src", appendCspOrigins(connectSrc || defaultSrc, batonOrigins));
  } else if (directives.has("default-src")) {
    directives.set("connect-src", appendCspOrigins(defaultSrc, batonOrigins));
  }

  return {
    csp: [...directives.entries()]
      .map(([name, value]) => (value ? `${name} ${value}` : name))
      .join("; "),
    nonce,
  };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isFullHtmlDocument(html: string): boolean {
  return /<html\b|<head\b|<body\b|<!doctype\s+html/i.test(html);
}

function collectIgnoredHtmlSpans(html: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const ignoreRe =
    /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)|<style\b[^>]*>[\s\S]*?(?:<\/style\s*>|$)/gi;
  for (const m of html.matchAll(ignoreRe)) {
    if (m.index !== undefined) {
      spans.push([m.index, m.index + m[0].length]);
    }
  }
  return spans;
}

function findLastTagOutsideSpans(
  html: string,
  tagRe: RegExp,
  ignoredSpans: Array<[number, number]>,
): number {
  let lastIdx = -1;
  for (const m of html.matchAll(tagRe)) {
    if (m.index === undefined) continue;
    const insideIgnored = ignoredSpans.some(([start, end]) => m.index! >= start && m.index! < end);
    if (!insideIgnored) lastIdx = m.index;
  }
  return lastIdx;
}

function injectInspectorTag(html: string, scriptTag: string): string {
  if (html.includes('data-baton-injected="1"')) return html;
  const ignoredSpans = collectIgnoredHtmlSpans(html);
  const bodyIdx = findLastTagOutsideSpans(html, /<\/body\s*>/gi, ignoredSpans);
  if (bodyIdx !== -1) {
    return `${html.slice(0, bodyIdx)}${scriptTag}\n${html.slice(bodyIdx)}`;
  }
  const headIdx = findLastTagOutsideSpans(html, /<\/head\s*>/gi, ignoredSpans);
  if (headIdx !== -1) {
    return `${html.slice(0, headIdx)}${scriptTag}\n${html.slice(headIdx)}`;
  }
  return `${html}\n${scriptTag}`;
}

export function buildInspectorSnippetUrl(
  batonPort: number,
  sessionId: string,
  token: string,
  targetOrigin?: string,
): string {
  const params = new URLSearchParams({
    session: sessionId,
    token,
  });
  if (targetOrigin) params.set("target", targetOrigin);
  return `http://127.0.0.1:${batonPort}/inspector.js?${params.toString()}`;
}

export async function startLoopbackProxy(
  options: ProxyStartOptions,
): Promise<RunningProxy> {
  if (!isLoopbackHttpUrl(options.targetUrl)) {
    throw new Error(
      `Live-app proxy only allows loopback URLs (localhost / 127.0.0.1 / [::1]): ${options.targetUrl}`,
    );
  }

  const target = new URL(options.targetUrl);
  const targetOrigin = target.origin;
  const cleanHost = target.hostname.replace(/^\[|\]$/g, "");
  const isHttps = target.protocol === "https:";
  const targetPort = Number(target.port || (isHttps ? 443 : 80));
  const caCert = isHttps && options.caCertPath ? readFileSync(options.caCertPath) : undefined;
  const batonOrigins = [
    `http://127.0.0.1:${options.batonPort}`,
    `http://localhost:${options.batonPort}`,
  ];
  const openSockets = new Set<Socket>();

  let proxyPort = 0;
  let proxyOrigin = "";
  let sawAuthCookieWarning = false;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = req.url ?? "/";
    const outHeaders: Record<string, string | string[] | undefined> = {};

    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      if (lower === "host") {
        outHeaders[k] = target.host;
        continue;
      }
      if (lower === "origin" && typeof v === "string") {
        outHeaders[k] = v === proxyOrigin ? targetOrigin : v;
        continue;
      }
      if (lower === "referer" && typeof v === "string" && v.startsWith(proxyOrigin)) {
        outHeaders[k] = `${targetOrigin}${v.slice(proxyOrigin.length)}`;
        continue;
      }
      if (lower === "accept-encoding") {
        // Force identity encoding on loopback so HTML rewriting never corrupts compressed bodies.
        outHeaders[k] = "identity";
        continue;
      }
      if (lower === "if-none-match" || lower === "if-modified-since") {
        continue;
      }
      outHeaders[k] = v;
    }
    outHeaders.host = target.host;
    if (!outHeaders["accept-encoding"]) {
      outHeaders["accept-encoding"] = "identity";
    }

    const reqFn = isHttps ? httpsRequest : httpRequest;
    const upstreamReq = reqFn(
      {
        protocol: target.protocol,
        hostname: cleanHost,
        port: targetPort,
        method: req.method,
        path: reqUrl,
        headers: outHeaders,
        ...(isHttps
          ? {
              rejectUnauthorized: !options.insecureLocalhost,
              ...(caCert ? { ca: caCert } : {}),
            }
          : {}),
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502;
        const respHeaders: Record<string, string | string[] | undefined> = {};
        const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
        const contentEncoding = String(upstreamRes.headers["content-encoding"] ?? "").toLowerCase();

        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          const lower = k.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower)) continue;
          if (lower === "location" && typeof v === "string" && v.startsWith(targetOrigin)) {
            respHeaders[k] = `${proxyOrigin}${v.slice(targetOrigin.length)}`;
            continue;
          }
          if (lower === "set-cookie" && v) {
            const list = Array.isArray(v) ? v : [v];
            let hasPrefixCookie = false;
            respHeaders[k] = list.map((c) => {
              const rewritten = rewriteSetCookie(c, true);
              if (rewritten.hasPrefixCookie) hasPrefixCookie = true;
              return rewritten.cookie;
            });
            if (hasPrefixCookie) {
              sawAuthCookieWarning = true;
              respHeaders["x-baton-auth-cookie-warning"] = "1";
              options.onAuthCookieWarning?.();
            }
            continue;
          }
          respHeaders[k] = v;
        }

        const shouldAttemptInject =
          req.method !== "HEAD" &&
          status >= 200 &&
          status < 300 &&
          status !== 204 &&
          contentType.includes("text/html") &&
          (!contentEncoding || contentEncoding === "identity");

        if (!shouldAttemptInject) {
          res.writeHead(status, respHeaders);
          upstreamRes.pipe(res);
          return;
        }

        const chunks: Buffer[] = [];
        upstreamRes.on("data", (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        upstreamRes.on("end", () => {
          const rawHtml = Buffer.concat(chunks).toString("utf8");
          if (!isFullHtmlDocument(rawHtml)) {
            res.writeHead(status, respHeaders);
            res.end(rawHtml);
            return;
          }

          const origCsp = respHeaders["content-security-policy"];
          let scriptNonce: string | undefined;
          if (typeof origCsp === "string" && origCsp.trim()) {
            respHeaders["x-baton-original-csp"] = origCsp;
            const rewritten = rewriteCspForInspector(origCsp, batonOrigins);
            respHeaders["content-security-policy"] = rewritten.csp;
            scriptNonce = rewritten.nonce;
          } else if (Array.isArray(origCsp) && origCsp.length > 0) {
            respHeaders["x-baton-original-csp"] = origCsp.join(", ");
            const foundNonces = new Set<string>();
            for (const c of origCsp) {
              const d = parseCspDirectives(c);
              const n =
                extractCspNonce(d.get("script-src-elem")) ??
                extractCspNonce(d.get("script-src"));
              if (n) foundNonces.add(n);
            }
            const sharedNonce = foundNonces.size === 1 ? [...foundNonces][0] : undefined;
            respHeaders["content-security-policy"] = origCsp.map((c) =>
              rewriteCspForInspector(c, batonOrigins, { useNonce: sharedNonce ?? "" }).csp,
            );
            scriptNonce = sharedNonce;
          }
          delete respHeaders["x-frame-options"];
          delete respHeaders["etag"];
          delete respHeaders["last-modified"];
          respHeaders["cache-control"] = "no-store";

          const srcUrl = buildInspectorSnippetUrl(
            options.batonPort,
            options.sessionId,
            options.token,
            targetOrigin,
          );
          const nonceAttr = scriptNonce ? ` nonce="${escapeHtmlAttr(scriptNonce)}"` : "";
          const scriptTag = `<script data-baton-injected="1"${nonceAttr} src="${srcUrl}" defer></script>`;
          const injected = injectInspectorTag(rawHtml, scriptTag);
          const buf = Buffer.from(injected, "utf8");
          respHeaders["content-length"] = String(buf.byteLength);
          res.writeHead(status, respHeaders);
          res.end(buf);
        });
        upstreamRes.on("error", () => {
          if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
          res.end("Upstream response error");
        });
      },
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end(`baton proxy could not reach ${targetOrigin}: ${err.message}`);
    });

    req.on("error", () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  });

  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  server.on("upgrade", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    const onConnect = () => {
      const lines: string[] = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`];
      let sawHost = false;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        const lower = name.toLowerCase();
        if (lower === "host") {
          lines.push(`${name}: ${target.host}`);
          sawHost = true;
        } else if (lower === "origin" && value === proxyOrigin) {
          lines.push(`${name}: ${targetOrigin}`);
        } else {
          lines.push(`${name}: ${value}`);
        }
      }
      if (!sawHost) lines.push(`Host: ${target.host}`);
      lines.push("", "");
      upstreamSocket.write(lines.join("\r\n"));
      if (head && head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    };

    const upstreamSocket: Socket = isHttps
      ? tlsConnect(
          {
            host: cleanHost,
            port: targetPort,
            ...(isIP(cleanHost) === 0 ? { servername: cleanHost } : {}),
            ...(caCert ? { ca: caCert } : {}),
            rejectUnauthorized: !options.insecureLocalhost,
          },
          onConnect,
        )
      : netConnect(targetPort, cleanHost, onConnect);

    openSockets.add(upstreamSocket);
    upstreamSocket.on("close", () => {
      openSockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    upstreamSocket.on("error", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    clientSocket.on("error", () => {
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.proxyPort ?? 0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  proxyPort = addr.port;
  proxyOrigin = `http://127.0.0.1:${proxyPort}`;
  const initialPath = `${target.pathname}${target.search}${target.hash}`;
  const key = `${options.sessionId}::${targetOrigin}`;

  return {
    key,
    sessionId: options.sessionId,
    targetUrl: options.targetUrl,
    targetOrigin,
    proxyPort,
    proxyOrigin,
    proxyUrl: `${proxyOrigin}${initialPath}`,
    hasAuthCookieWarning: () => sawAuthCookieWarning,
    close: async () => {
      for (const s of openSockets) {
        if (!s.destroyed) s.destroy();
      }
      openSockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}

export class ProxyManager {
  private readonly proxies = new Map<string, RunningProxy>();

  getAllowedOrigins(): Set<string> {
    const out = new Set<string>();
    for (const p of this.proxies.values()) {
      out.add(p.proxyOrigin);
    }
    return out;
  }

  async ensureProxy(options: ProxyStartOptions): Promise<RunningProxy> {
    const target = new URL(options.targetUrl);
    const key = `${options.sessionId}::${target.origin}`;
    const existing = this.proxies.get(key);
    if (existing) {
      const initialPath = `${target.pathname}${target.search}${target.hash}`;
      return {
        ...existing,
        targetUrl: options.targetUrl,
        proxyUrl: `${existing.proxyOrigin}${initialPath}`,
      };
    }
    const created = await startLoopbackProxy(options);
    this.proxies.set(key, created);
    return created;
  }

  async closeSessionProxies(sessionId: string): Promise<void> {
    const prefix = `${sessionId}::`;
    for (const [key, proxy] of [...this.proxies.entries()]) {
      if (key.startsWith(prefix)) {
        this.proxies.delete(key);
        await proxy.close();
      }
    }
  }

  async closeAll(): Promise<void> {
    const list = [...this.proxies.values()];
    this.proxies.clear();
    await Promise.all(list.map((p) => p.close()));
  }
}
