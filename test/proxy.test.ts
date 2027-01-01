import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { startLoopbackProxy } from "../src/proxy.ts";

describe("loopback reverse proxy", () => {
  it("injects inspector.js, rewrites CSP/XFO/Location/Set-Cookie, skips partials, and pipes WS upgrades", async () => {
    let lastSeenHost = "";
    let lastSeenOrigin = "";
    let lastSeenAcceptEncoding = "";

    const app = createServer((req, res) => {
      lastSeenHost = String(req.headers.host ?? "");
      lastSeenOrigin = String(req.headers.origin ?? "");
      lastSeenAcceptEncoding = String(req.headers["accept-encoding"] ?? "");

      if (req.url === "/") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "x-frame-options": "DENY",
          "content-security-policy": "default-src 'self'; script-src 'self'",
          "set-cookie": "sid=abc; Domain=localhost; Path=/; Secure; HttpOnly",
        });
        res.end("<!doctype html><html><head><title>App</title></head><body><h1>Hi</h1></body></html>");
        return;
      }
      if (req.url === "/partial") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<div>partial fragment</div>");
        return;
      }
      if (req.url === "/redir") {
        const port = (app.address() as AddressInfo).port;
        res.writeHead(302, { location: `http://127.0.0.1:${port}/target-page` });
        res.end();
        return;
      }
      if (req.url === "/_next/static/app.js") {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end("console.log('ok');");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const wsSockets = new Set<Socket>();
    app.on("upgrade", (req, socket: Socket) => {
      wsSockets.add(socket);
      socket.on("close", () => wsSockets.delete(socket));
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "\r\n",
      );
      socket.on("data", (chunk) => socket.write(chunk));
      if (req.url === "/ws") return;
    });

    await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
    const appPort = (app.address() as AddressInfo).port;

    const proxy = await startLoopbackProxy({
      sessionId: "s1",
      targetUrl: `http://127.0.0.1:${appPort}/`,
      batonPort: 4310,
      token: "tok123",
    });

    try {
      // 1. HTML injection + CSP/XFO/Cookie rewriting
      const htmlRes = await fetch(proxy.proxyUrl, {
        headers: { origin: proxy.proxyOrigin },
      });
      const body = await htmlRes.text();
      assert.equal(htmlRes.status, 200);
      assert.match(body, /http:\/\/127\.0\.0\.1:4310\/inspector\.js\?session=s1&token=tok123/);
      assert.equal(htmlRes.headers.get("x-frame-options"), null);
      assert.equal(
        htmlRes.headers.get("x-baton-original-csp"),
        "default-src 'self'; script-src 'self'",
      );
      assert.match(htmlRes.headers.get("content-security-policy") ?? "", /frame-ancestors/);
      assert.match(htmlRes.headers.get("content-security-policy") ?? "", /connect-src/);
      const cookie = htmlRes.headers.get("set-cookie") ?? "";
      assert.doesNotMatch(cookie, /domain=/i);
      assert.doesNotMatch(cookie, /;\s*secure\b/i);
      assert.equal(lastSeenHost, `127.0.0.1:${appPort}`);
      assert.equal(lastSeenOrigin, `http://127.0.0.1:${appPort}`);
      assert.equal(lastSeenAcceptEncoding, "identity");

      // 2. Partial HTML fragment untouched
      const partialRes = await fetch(`${proxy.proxyOrigin}/partial`);
      assert.equal(await partialRes.text(), "<div>partial fragment</div>");

      // 3. Redirect rewritten back to proxy origin
      const redirRes = await fetch(`${proxy.proxyOrigin}/redir`, { redirect: "manual" });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.get("location"), `${proxy.proxyOrigin}/target-page`);

      // 4. Root-relative asset intact
      const jsRes = await fetch(`${proxy.proxyOrigin}/_next/static/app.js`);
      assert.equal(await jsRes.text(), "console.log('ok');");

      // 5. WebSocket upgrade passthrough echoes bytes
      const echo = await new Promise<string>((resolveEcho, rejectEcho) => {
        const client = netConnect(proxy.proxyPort, "127.0.0.1", () => {
          client.write(
            "GET /ws HTTP/1.1\r\n" +
              `Host: 127.0.0.1:${proxy.proxyPort}\r\n` +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n\r\n",
          );
        });
        let gotUpgrade = false;
        let data = "";
        client.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (!gotUpgrade && data.includes("101 Switching Protocols")) {
            gotUpgrade = true;
            data = "";
            client.write("hello-hmr");
          } else if (gotUpgrade && data.includes("hello-hmr")) {
            client.end();
            resolveEcho(data);
          }
        });
        client.on("error", rejectEcho);
      });
      assert.equal(echo, "hello-hmr");

      // 6. SSRF guard rejects non-loopback targets
      await assert.rejects(
        () =>
          startLoopbackProxy({
            sessionId: "s1",
            targetUrl: "https://example.com/",
            batonPort: 4310,
            token: "tok123",
          }),
        /loopback/,
      );
    } finally {
      await proxy.close();
      for (const s of wsSockets) s.destroy();
      app.closeAllConnections();
      await new Promise<void>((r) => app.close(() => r()));
    }
  });

  it("rewrites CSP script-src-elem, strict-dynamic, and none; preserves nonce; avoids script body strings; strips HTML cache headers", async () => {
    let seenIfNoneMatch: string | undefined;
    let seenIfModifiedSince: string | undefined;

    const app = createServer((req, res) => {
      seenIfNoneMatch = req.headers["if-none-match"];
      seenIfModifiedSince = req.headers["if-modified-since"];

      if (req.url === "/nonce") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          etag: '"v1"',
          "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT",
          "cache-control": "public, max-age=3600",
          "content-security-policy":
            "default-src 'none'; script-src 'nonce-abc123' 'strict-dynamic'; script-src-elem 'self' 'none'; connect-src 'none'; frame-ancestors 'none'",
          "set-cookie": [
            "__Secure-authjs.session-token=tok; Path=/; HttpOnly; Secure; SameSite=Lax",
            "cross=1; Path=/; Secure; SameSite=None",
          ],
        });
        res.end(
          '<!doctype html><html><head><script>const s = "</body>";</script></head><!-- </body> --><body><h1>Hi</h1></body></html>',
        );
        return;
      }

      if (req.url === "/hash-strict") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "script-src 'sha256-deadbeef' 'strict-dynamic'",
        });
        res.end("<!doctype html><html><body>ok</body></html>");
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
    const appPort = (app.address() as AddressInfo).port;

    const proxy = await startLoopbackProxy({
      sessionId: "s-csp",
      targetUrl: `http://127.0.0.1:${appPort}`,
      batonPort: 4310,
      token: "tok999",
    });

    try {
      const res = await fetch(`${proxy.proxyOrigin}/nonce`, {
        headers: {
          "if-none-match": '"v1"',
          "if-modified-since": "Wed, 01 Jan 2025 00:00:00 GMT",
        },
      });
      assert.equal(res.status, 200);
      assert.equal(seenIfNoneMatch, undefined);
      assert.equal(seenIfModifiedSince, undefined);
      assert.equal(res.headers.get("etag"), null);
      assert.equal(res.headers.get("last-modified"), null);
      assert.equal(res.headers.get("cache-control"), "no-store");

      const csp = res.headers.get("content-security-policy") ?? "";
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /script-src 'nonce-abc123' 'strict-dynamic' http:\/\/127\.0\.0\.1:4310 http:\/\/localhost:4310/);
      assert.match(csp, /script-src-elem 'self' http:\/\/127\.0\.0\.1:4310 http:\/\/localhost:4310/);
      assert.match(csp, /connect-src http:\/\/127\.0\.0\.1:4310 http:\/\/localhost:4310/);
      assert.match(csp, /frame-ancestors http:\/\/127\.0\.0\.1:4310 http:\/\/localhost:4310/);
      assert.doesNotMatch(csp, /script-src-elem[^;]*'none'/);
      assert.doesNotMatch(csp, /connect-src[^;]*'none'/);
      assert.doesNotMatch(csp, /frame-ancestors[^;]*'none'/);

      assert.equal(res.headers.get("x-baton-auth-cookie-warning"), "1");
      const cookies = res.headers.getSetCookie();
      assert.equal(
        cookies.some((c) => c.startsWith("__Secure-authjs.session-token=tok") && !/;\s*secure\b/i.test(c)),
        true,
      );
      assert.equal(
        cookies.some((c) => c.startsWith("cross=1") && /;\s*SameSite=Lax\b/i.test(c) && !/SameSite=None/i.test(c)),
        true,
      );

      const html = await res.text();
      assert.match(html, /const s = "<\/body>";/);
      assert.match(
        html,
        /<script data-baton-injected="1" nonce="abc123" src="http:\/\/127\.0\.0\.1:4310\/inspector\.js\?[^"]+" defer><\/script>\n<\/body><\/html>$/,
      );

      const hashRes = await fetch(`${proxy.proxyOrigin}/hash-strict`);
      const hashCsp = hashRes.headers.get("content-security-policy") ?? "";
      assert.doesNotMatch(hashCsp, /'strict-dynamic'/);
      assert.match(hashCsp, /http:\/\/127\.0\.0\.1:4310/);
    } finally {
      await proxy.close();
      app.closeAllConnections();
      await new Promise<void>((r) => app.close(() => r()));
    }
  });

  it("proxies IPv6 loopback [::1] HTTP requests", async () => {
    const app = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>ipv6-ok</body></html>");
    });
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        app.once("error", rejectListen);
        app.listen(0, "::1", () => resolveListen());
      });
    } catch {
      // Environment lacks IPv6 loopback support.
      return;
    }
    const appPort = (app.address() as AddressInfo).port;
    const proxy = await startLoopbackProxy({
      sessionId: "s-ipv6",
      targetUrl: `http://[::1]:${appPort}/`,
      batonPort: 4310,
      token: "tokv6",
    });
    try {
      const res = await fetch(proxy.proxyUrl);
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.match(body, /ipv6-ok/);
      assert.match(body, /data-baton-injected="1"/);
    } finally {
      await proxy.close();
      app.closeAllConnections();
      await new Promise<void>((r) => app.close(() => r()));
    }
  });

  it("omits TLS SNI servername for IP literals during HTTPS WebSocket upgrades", async () => {
    const certDir = mkdtempSync(join(tmpdir(), "baton-tls-"));
    const keyPath = join(certDir, "key.pem");
    const certPath = join(certDir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
      ],
      { stdio: "ignore" },
    );

    const app = createHttpsServer({
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
    });
    const wsSockets = new Set<Socket>();
    app.on("upgrade", (_req, socket: Socket) => {
      wsSockets.add(socket);
      socket.on("close", () => wsSockets.delete(socket));
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n\r\n",
      );
      socket.on("data", (chunk) => socket.write(chunk));
    });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
    const appPort = (app.address() as AddressInfo).port;

    const proxy = await startLoopbackProxy({
      sessionId: "s-tls",
      targetUrl: `https://127.0.0.1:${appPort}`,
      batonPort: 4310,
      token: "toktls",
      insecureLocalhost: true,
    });

    const warnings: Array<{ name: string; code?: string; message: string }> = [];
    const onWarning = (w: Error & { code?: string }) => {
      warnings.push({ name: w.name, code: w.code, message: w.message });
    };
    process.on("warning", onWarning);
    try {
      const echo = await new Promise<string>((resolveEcho, rejectEcho) => {
        const client = netConnect(proxy.proxyPort, "127.0.0.1", () => {
          client.write(
            "GET /ws HTTP/1.1\r\n" +
              `Host: 127.0.0.1:${proxy.proxyPort}\r\n` +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n\r\n",
          );
        });
        let upgraded = false;
        let data = "";
        client.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (!upgraded && data.includes("101 Switching Protocols")) {
            upgraded = true;
            data = "";
            client.write("tls-ok");
          } else if (upgraded && data.includes("tls-ok")) {
            client.end();
            resolveEcho(data);
          }
        });
        client.on("error", rejectEcho);
      });
      assert.equal(echo, "tls-ok");
      assert.equal(
        warnings.some((w) => w.code === "DEP0123"),
        false,
        `Unexpected DEP0123 warning: ${JSON.stringify(warnings)}`,
      );
    } finally {
      process.off("warning", onWarning);
      await proxy.close();
      for (const s of wsSockets) s.destroy();
      app.closeAllConnections();
      await new Promise<void>((r) => app.close(() => r()));
      rmSync(certDir, { recursive: true, force: true });
    }
  });
});
