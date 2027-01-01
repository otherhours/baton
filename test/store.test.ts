import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  confinePath,
  confineRealPath,
  defaultSessionIdForRepo,
  isAllowedHostHeader,
  isLoopbackHttpUrl,
  sanitizeDomAnchor,
  sanitizeElementHtml,
  sanitizeSessionId,
} from "../src/security.ts";
import { SessionStore } from "../src/store.ts";

describe("security helpers", () => {
  it("sanitizes session ids and blocks traversal", () => {
    assert.equal(sanitizeSessionId("my-repo_1.0"), "my-repo_1.0");
    assert.throws(() => sanitizeSessionId("../evil"));
    assert.throws(() => sanitizeSessionId("a/b"));
    assert.throws(() => sanitizeSessionId("a\\b"));
    assert.throws(() => sanitizeSessionId(".."));
    assert.throws(() => sanitizeSessionId(""));
    assert.throws(() => sanitizeSessionId("a".repeat(65)));
  });

  it("confines paths and enforces loopback checks", () => {
    assert.equal(confinePath("/tmp/root", "a/b.txt"), "/tmp/root/a/b.txt");
    assert.throws(() => confinePath("/tmp/root", "../secret"));
    assert.equal(isLoopbackHttpUrl("http://localhost:3000"), true);
    assert.equal(isLoopbackHttpUrl("http://127.0.0.1:5173/tasks"), true);
    assert.equal(isLoopbackHttpUrl("https://[::1]:8443"), true);
    assert.equal(isLoopbackHttpUrl("https://example.com"), false);
    assert.equal(isLoopbackHttpUrl("file:///etc/passwd"), false);
  });

  it("redacts sensitive HTML and strips scripts/handlers", () => {
    const clean = sanitizeElementHtml(
      '<input type="password" value="hunter2" onclick="alert(1)"><script>evil()</script>',
    );
    assert.doesNotMatch(clean, /hunter2/);
    assert.doesNotMatch(clean, /<script/i);
    assert.doesNotMatch(clean, /onclick/i);

    const dom = sanitizeDomAnchor({
      url: "http://localhost:3000/login",
      route: "/login",
      selector: '[data-testid="pw"]',
      tagName: "INPUT",
      viewport: { width: 1280, height: 720, devicePixelRatio: 2 },
      boundingBox: { x: 10, y: 20, width: 200, height: 40 },
      computedStyles: { color: "rgb(0,0,0)" },
      elementHtml: '<input type="password" value="secret123">',
      cropDataUrl: "javascript:alert(1)",
    });
    assert.ok(dom);
    assert.doesNotMatch(dom.elementHtml, /secret123/);
    assert.equal(dom.cropDataUrl, undefined);
  });

  it("caps url, route, and selector at 1024 chars instead of 300/500", () => {
    const longUrl = `http://localhost:3000/items?q=${"u".repeat(1200)}`;
    const longRoute = `/items?filter=${"r".repeat(1200)}`;
    const longSelector = `${"div > ".repeat(220)}button`.slice(0, 1200);
    const midRoute = `/items?filter=${"m".repeat(800)}`;
    const midSelector = `body > ${"div > ".repeat(100)}span`;

    const truncated = sanitizeDomAnchor({
      url: longUrl,
      route: longRoute,
      selector: longSelector,
      tagName: "button",
    });
    assert.ok(truncated);
    assert.equal(truncated.url.length, 1024);
    assert.equal(truncated.route.length, 1024);
    assert.equal(truncated.selector.length, 1024);

    const preserved = sanitizeDomAnchor({
      url: `http://localhost:3000${midRoute}`,
      route: midRoute,
      selector: midSelector,
      tagName: "span",
    });
    assert.ok(preserved);
    assert.equal(preserved.route, midRoute);
    assert.equal(preserved.selector, midSelector);
  });

  it("generates deterministic repo session ids", () => {
    const a = defaultSessionIdForRepo("/tmp/My App");
    const b = defaultSessionIdForRepo("/tmp/My App");
    assert.equal(a, b);
    assert.match(a, /^my-app-[a-f0-9]{8}$/);
  });

  it("redacts data-token/data-secret on non-input tags, blocks symlink escapes, and validates Host headers", () => {
    const divClean = sanitizeElementHtml('<div data-token="sk_live_123" data-secret=xyz>ok</div>');
    assert.doesNotMatch(divClean, /sk_live_123/);
    assert.doesNotMatch(divClean, /xyz/);
    assert.match(divClean, /\[redacted\]/);

    const root = mkdtempSync(join(tmpdir(), "baton-sym-root-"));
    const outside = mkdtempSync(join(tmpdir(), "baton-sym-out-"));
    try {
      const secretFile = join(outside, "secret.md");
      writeFileSync(secretFile, "top secret");
      const insideDir = join(root, "docs");
      mkdirSync(insideDir);
      symlinkSync(secretFile, join(insideDir, "escape.md"));
      assert.throws(() => confineRealPath(root, "docs/escape.md"), /symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }

    assert.equal(isAllowedHostHeader("127.0.0.1:4310", 4310), true);
    assert.equal(isAllowedHostHeader("localhost:4310", 4310), true);
    assert.equal(isAllowedHostHeader("[::1]:4310", 4310), true);
    assert.equal(isAllowedHostHeader("evil.example:4310", 4310), false);
    assert.equal(isAllowedHostHeader("127.0.0.1:9999", 4310), false);
  });
});

describe("SessionStore", () => {
  it("persists sessions, rounds, patches, and content-hashed assets", () => {
    const dir = mkdtempSync(join(tmpdir(), "baton-store-"));
    try {
      const store = new SessionStore(dir);
      const id = "demo-1234";
      store.saveSession({
        sessionId: id,
        repoRoot: dir,
        planPath: null,
        baseRef: "auto",
        currentRound: 1,
        draft: { sessionId: id, annotations: [], answers: {}, notes: "" },
        annotations: [],
        resolutions: {},
        updatedAt: new Date().toISOString(),
      });
      const loaded = store.loadSession(id);
      assert.ok(loaded);
      assert.equal(loaded.sessionId, id);

      const svgPath = join(dir, "card.svg");
      writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      const asset = store.ingestAsset(id, svgPath);
      const read = store.readAsset(id, asset.fileName);
      assert.ok(read);
      assert.match(read.contentType, /image\/svg\+xml/);
      assert.equal(store.readAsset(id, "../session.json"), null);

      store.saveRound(
        id,
        {
          roundNumber: 1,
          startedAt: new Date().toISOString(),
          baseRef: "main",
          resolvedBaseRef: "main",
          summary: { source: "derived", headline: "Round 1", changes: [], risks: [] },
          planPath: null,
          diffPatchHash: "abc",
          visual: null,
          resolutions: [],
        },
        "diff --git a/a.ts b/a.ts\n",
      );
      assert.equal(store.loadRound(id, 1)?.summary.headline, "Round 1");
      assert.match(store.loadRoundPatch(id, 1), /diff --git a\/a\.ts b\/a\.ts/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
