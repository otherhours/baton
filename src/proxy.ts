import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { isLoopbackHttpUrl } from "./security.ts";

export interface ProxyStartOptions {
  sessionId: string;
  targetUrl: string;
  diffyPort: number;
  token: string;
  insecureLocalhost?: boolean;
}

export interface RunningProxy {
  key: string;
  sessionId: string;
  targetUrl: string;
  targetOrigin: string;
  proxyPort: number;
  proxyOrigin: string;
  proxyUrl: string;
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

function rewriteSetCookie(cookie: string, isHttpProxy: boolean): string {
  let out = cookie.replace(/;\s*domain=[^;]*/gi, "");
  if (isHttpProxy) {
    out = out.replace(/;\s*secure\b/gi, "");
  }
  return out;
}

function rewriteCspForInspector(
  csp: string,
  diffyOrigins: string[],
): string {
  const originList = diffyOrigins.join(" ");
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

  const defaultSrc = directives.get("default-src") ?? "'self'";

  // Allow framing inside the diffy cockpit UI.
  const frameAncestors = directives.get("frame-ancestors");
  if (frameAncestors) {
    directives.set("frame-ancestors", `${frameAncestors} ${originList}`);
  } else {
    directives.set("frame-ancestors", `'self' ${originList}`);
  }

  // Allow loading inspector.js from diffy.
  const scriptSrc = directives.get("script-src");
  if (scriptSrc) {
    if (!scriptSrc.includes(diffyOrigins[0])) {
      directives.set("script-src", `${scriptSrc} ${originList}`);
    }
  } else if (directives.has("default-src")) {
    directives.set("script-src", `${defaultSrc} ${originList}`);
  }

  // Allow inspector.js SSE and REST calls back to diffy.
  const connectSrc = directives.get("connect-src");
  if (connectSrc) {
    if (!connectSrc.includes(diffyOrigins[0])) {
      directives.set("connect-src", `${connectSrc} ${originList}`);
    }
  } else if (directives.has("default-src")) {
    directives.set("connect-src", `${defaultSrc} ${originList}`);
  }

  return [...directives.entries()]
    .map(([name, value]) => (value ? `${name} ${value}` : name))
    .join("; ");
}

function isFullHtmlDocument(html: string): boolean {
  return /<html\b|<head\b|<body\b|<!doctype\s+html/i.test(html);
}

function injectInspectorTag(html: string, scriptTag: string): string {
  if (html.includes("data-diffy-injected=\"1\"")) return html;
  const bodyClose = /<\/body\s*>/i.exec(html);
  if (bodyClose) {
    return `${html.slice(0, bodyClose.index)}${scriptTag}\n${html.slice(bodyClose.index)}`;
  }
  const headClose = /<\/head\s*>/i.exec(html);
  if (headClose) {
    return `${html.slice(0, headClose.index)}${scriptTag}\n${html.slice(headClose.index)}`;
  }
  return `${html}\n${scriptTag}`;
}

export function buildInspectorSnippetUrl(
  diffyPort: number,
  sessionId: string,
  token: string,
  targetOrigin?: string,
): string {
  const params = new URLSearchParams({
    session: sessionId,
    token,
  });
  if (targetOrigin) params.set("target", targetOrigin);
  return `http://127.0.0.1:${diffyPort}/inspector.js?${params.toString()}`;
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
  const isHttps = target.protocol === "https:";
  const targetPort = Number(target.port || (isHttps ? 443 : 80));
  const diffyOrigins = [
    `http://127.0.0.1:${options.diffyPort}`,
    `http://localhost:${options.diffyPort}`,
  ];
  const openSockets = new Set<Socket>();

  let proxyPort = 0;
  let proxyOrigin = "";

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
        hostname: target.hostname,
        port: targetPort,
        method: req.method,
        path: reqUrl,
        headers: outHeaders,
        rejectUnauthorized: isHttps ? !options.insecureLocalhost : undefined,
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
            respHeaders[k] = list.map((c) => rewriteSetCookie(c, true));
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
          if (typeof origCsp === "string" && origCsp.trim()) {
            respHeaders["x-diffy-original-csp"] = origCsp;
            respHeaders["content-security-policy"] = rewriteCspForInspector(origCsp, diffyOrigins);
          } else if (Array.isArray(origCsp) && origCsp.length > 0) {
            respHeaders["x-diffy-original-csp"] = origCsp.join(", ");
            respHeaders["content-security-policy"] = origCsp.map((c) =>
              rewriteCspForInspector(c, diffyOrigins),
            );
          }
          delete respHeaders["x-frame-options"];

          const srcUrl = buildInspectorSnippetUrl(
            options.diffyPort,
            options.sessionId,
            options.token,
            targetOrigin,
          );
          const scriptTag = `<script data-diffy-injected="1" src="${srcUrl}" defer></script>`;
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
      res.end(`diffy proxy could not reach ${targetOrigin}: ${err.message}`);
    });

    req.on("error", () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  });

  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  server.on("upgrade", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    const cleanHost = target.hostname.replace(/^\[|\]$/g, "");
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
            servername: cleanHost,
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
    server.listen(0, "127.0.0.1", () => {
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
