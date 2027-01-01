import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { connect as netConnect } from "node:net";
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
});
