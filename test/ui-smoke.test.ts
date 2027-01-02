import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startReviewServer } from "../src/server.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const publicDir = join(rootDir, "public");

function makeTempGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "app.ts"), "export const color = 'blue';\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
  writeFileSync(join(dir, "app.ts"), "export const color = 'green';\n");
  return dir;
}

function extractTagAttrs(html: string, tagName: string): Array<Record<string, string>> {
  const tags: Array<Record<string, string>> = [];
  const re = new RegExp(`<${tagName}\\b([^>]*)>`, "gi");
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    const attrs: Record<string, string> = {};
    const attrRe = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(match[1]))) {
      attrs[am[1].toLowerCase()] = am[2] ?? am[3] ?? am[4] ?? "";
    }
    tags.push(attrs);
  }
  return tags;
}

function extractStaticModuleImports(source: string): string[] {
  const specs: string[] = [];
  const re = /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    specs.push(match[1]);
  }
  return [...new Set(specs)];
}

function createFakeElement(tag = "div", id = "") {
  const attrs = new Map<string, string>();
  const classSet = new Set<string>();
  const dataset: Record<string, string> = {};
  const style: Record<string, string> = {};
  const children = new Map<string, ReturnType<typeof createFakeElement>>();
  const lists = new Map<string, ReturnType<typeof createFakeElement>[]>();

  const el = {
    tagName: tag.toUpperCase(),
    id,
    innerHTML: "",
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    src: "",
    dataset,
    style,
    classList: {
      add: (c: string) => classSet.add(c),
      remove: (c: string) => classSet.delete(c),
      toggle: (c: string, force?: boolean) => {
        const next = force === undefined ? !classSet.has(c) : Boolean(force);
        if (next) classSet.add(c);
        else classSet.delete(c);
        return next;
      },
      contains: (c: string) => classSet.has(c),
    },
    setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    removeAttribute: (k: string) => {
      attrs.delete(k);
      if (k === "src") el.src = "";
    },
    querySelector: (sel: string) => children.get(sel) ?? null,
    querySelectorAll: (sel: string) => lists.get(sel) ?? [],
    _children: children,
    _lists: lists,
  };
  return el;
}

function withMockDocument<T>(
  elementsById: Record<string, ReturnType<typeof createFakeElement>>,
  listsBySelector: Record<string, ReturnType<typeof createFakeElement>[]>,
  activeElement: unknown,
  fn: () => T,
): T {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const mockDoc = {
    activeElement,
    getElementById: (id: string) => elementsById[id] ?? null,
    querySelectorAll: (sel: string) => listsBySelector[sel] ?? [],
  };
  Object.defineProperty(globalThis, "document", {
    value: mockDoc,
    configurable: true,
    writable: true,
  });
  try {
    return fn();
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, "document", prevDescriptor);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
  }
}

async function importPublicModule<T = Record<string, unknown>>(relPath: string): Promise<T> {
  return (await import(pathToFileURL(join(publicDir, relPath)).href)) as T;
}

function assertNoRawXss(html: string, context: string): void {
  assert.equal(/<script\b/i.test(html), false, `${context}: unexpected raw <script> tag in:\n${html}`);
  assert.equal(/<svg[^>]+onload\s*=/i.test(html), false, `${context}: unexpected raw onload attribute in:\n${html}`);
  for (const attrs of extractTagAttrs(html, "img")) {
    assert.equal("onerror" in attrs, false, `${context}: unexpected raw onerror attribute on <img> in:\n${html}`);
    assert.equal("onload" in attrs, false, `${context}: unexpected raw onload attribute on <img> in:\n${html}`);
  }
}

describe("UI smoke — served HTML, assets, and ES module graph", () => {
  it("serves / and /s/<id> with valid __BATON_BOOT__ and every referenced asset/module resolves 200 with proper MIME", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "baton-ui-smoke-data-"));
    const repo = makeTempGitRepo("baton-ui-smoke-repo-");
    const sessionId = "ui-smoke-sess";

    const running = await startReviewServer({
      port: 0,
      dataDir,
      repoRoot: repo,
      sessionId,
      once: true,
    });

    try {
      const base = `http://127.0.0.1:${running.port}`;

      for (const route of ["/", `/s/${encodeURIComponent(sessionId)}`]) {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, `${route} should return 200`);
        assert.match(res.headers.get("content-type") ?? "", /^text\/html\b/i);
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");

        const html = await res.text();
        assert.equal(html.includes("<!--__BATON_BOOT__-->"), false, `${route} should replace boot placeholder`);

        const bootMatch = html.match(/<script>window\.__BATON_BOOT__ = (\{[\s\S]*?\});<\/script>/);
        assert.ok(bootMatch, `${route} must inline window.__BATON_BOOT__`);
        const boot = JSON.parse(bootMatch[1]) as { token: string; sessionId: string; port: number };
        assert.equal(boot.token, running.token);
        assert.equal(boot.sessionId, sessionId);
        assert.equal(boot.port, running.port);
      }

      const rootHtml = await (await fetch(`${base}/`)).text();
      const linkTags = extractTagAttrs(rootHtml, "link").filter((a) => a.href);
      const scriptTags = extractTagAttrs(rootHtml, "script").filter((a) => a.src);
      assert.ok(linkTags.length >= 2, "expected stylesheet and icon links");
      assert.ok(scriptTags.length >= 1, "expected at least one module script");

      for (const link of linkTags) {
        const assetUrl = new URL(link.href, base);
        const res = await fetch(assetUrl);
        assert.equal(res.status, 200, `link ${link.href} should return 200`);
        const mime = res.headers.get("content-type") ?? "";
        if (link.rel === "stylesheet" || link.href.endsWith(".css")) {
          assert.match(mime, /^text\/css\b/i, `${link.href} MIME should be text/css`);
        } else if (link.href.endsWith(".svg")) {
          assert.match(mime, /^image\/svg\+xml\b/i, `${link.href} MIME should be image/svg+xml`);
        }
      }

      // Walk the full static ES import graph starting from script tags plus known public modules.
      const queue = new Set<string>(scriptTags.map((s) => new URL(s.src, base).pathname));
      queue.add("/inspector.js");
      queue.add("/markdown.js");
      for (const file of readdirSync(join(publicDir, "renderers"))) {
        if (file.endsWith(".js")) queue.add(`/renderers/${file}`);
      }

      const visited = new Set<string>();
      for (const pathname of queue) {
        if (visited.has(pathname)) continue;
        visited.add(pathname);

        const url = new URL(pathname, base);
        const res = await fetch(url);
        assert.equal(res.status, 200, `module ${pathname} should return 200`);
        assert.match(
          res.headers.get("content-type") ?? "",
          /^(?:application|text)\/javascript\b/i,
          `module ${pathname} should be served as JS`,
        );

        const body = await res.text();
        for (const spec of extractStaticModuleImports(body)) {
          if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) {
            const resolved = new URL(spec, url).pathname;
            assert.equal(resolved.endsWith(".js"), true, `import "${spec}" in ${pathname} must end with .js`);
            if (!visited.has(resolved)) queue.add(resolved);
          }
        }
      }

      assert.ok(visited.has("/app.js"));
      assert.ok(visited.has("/markdown.js"));
      assert.ok(visited.has("/inspector.js"));
      for (const renderer of ["diff.js", "plan.js", "tray.js", "visual.js", "walkthrough.js"]) {
        assert.ok(visited.has(`/renderers/${renderer}`), `expected /renderers/${renderer} to be verified`);
      }
    } finally {
      await running.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("UI smoke — index.html landmarks, IDs, and ARIA contract", () => {
  const html = readFileSync(join(publicDir, "index.html"), "utf8");

  it("has no duplicate element IDs", () => {
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(ids.length > 20);
    const seen = new Set<string>();
    for (const id of ids) {
      assert.equal(seen.has(id), false, `duplicate id="${id}" in public/index.html`);
      seen.add(id);
    }
  });

  it("wires tablist tabs and tabpanels with matching ARIA controls/labelledby and initial hidden state", () => {
    assert.match(html, /<nav[^>]*role="tablist"[^>]*aria-label="[^"]+"/i);

    const expectedTabs = ["walkthrough", "visual", "plan", "diff"];
    for (const tab of expectedTabs) {
      const btnRe = new RegExp(`<button[^>]*id="tabbtn-${tab}"[^>]*>`, "i");
      const btnMatch = html.match(btnRe);
      assert.ok(btnMatch, `missing tab button #tabbtn-${tab}`);
      const btn = extractTagAttrs(btnMatch[0], "button")[0];
      assert.equal(btn.role, "tab");
      assert.equal(btn["aria-controls"], `tab-${tab}`);
      assert.equal(btn["data-tab"], tab);
      assert.equal(btn["aria-selected"], tab === "walkthrough" ? "true" : "false");

      const panelRe = new RegExp(`<div[^>]*id="tab-${tab}"[^>]*>`, "i");
      const panelMatch = html.match(panelRe);
      assert.ok(panelMatch, `missing tabpanel #tab-${tab}`);
      const panel = extractTagAttrs(panelMatch[0], "div")[0];
      assert.equal(panel.role, "tabpanel");
      assert.equal(panel["aria-labelledby"], `tabbtn-${tab}`);
      if (tab === "walkthrough") {
        assert.equal("hidden" in panel, false, "walkthrough tabpanel should be visible initially");
      } else {
        assert.equal("hidden" in panel, true, `${tab} tabpanel should start hidden`);
      }
    }
  });

  it("declares required header, live-announcer, live-iframe, and tray controls", () => {
    const announcerMatch = html.match(/<div[^>]*id="live-announcer"[^>]*>/i);
    assert.ok(announcerMatch, "missing #live-announcer");
    const announcer = extractTagAttrs(announcerMatch[0], "div")[0];
    assert.equal(announcer["aria-live"], "polite");
    assert.equal(announcer["aria-atomic"], "true");

    const trayMatch = html.match(/<aside[^>]*class="[^"]*\btray\b[^"]*"[^>]*>/i);
    assert.ok(trayMatch, "missing tray <aside> landmark");
    const tray = extractTagAttrs(trayMatch[0], "aside")[0];
    assert.ok(tray["aria-label"], "tray landmark must have aria-label");

    const requiredIds = [
      "session-switcher",
      "round-switcher",
      "sse-dot",
      "sse-label",
      "phase-pill",
      "stats-pill",
      "export-btn",
      "toggle-output",
      "reset-btn",
      "close-session-btn",
      "close-server-btn",
      "history-banner",
      "visual-controls",
      "live-iframe-shell",
      "auth-cookie-banner",
      "live-handshake-notice",
      "live-iframe-label",
      "iframe-viewport-wrap",
      "live-app-iframe",
      "visual-static",
      "ann-count",
      "decision-banner",
      "annotations-root",
      "output-root",
      "summary-notes",
    ];
    for (const id of requiredIds) {
      assert.ok(html.includes(`id="${id}"`), `missing required id="${id}"`);
    }

    const iframeMatch = html.match(/<iframe[^>]*id="live-app-iframe"[^>]*>/i);
    assert.ok(iframeMatch);
    assert.ok(extractTagAttrs(iframeMatch[0], "iframe")[0].title, "iframe must have accessible title");

    for (const filter of ["all", "open", "triage", "resolved"]) {
      assert.match(html, new RegExp(`data-tray-filter="${filter}"[^>]*aria-pressed="(?:true|false)"`));
    }
    for (const decision of ["approved", "annotated", "dismissed"]) {
      assert.ok(html.includes(`data-decision="${decision}"`), `missing decision button ${decision}`);
    }
    for (const vp of ["full", "1440", "768", "375"]) {
      assert.match(html, new RegExp(`data-viewport="${vp}"[^>]*aria-pressed="(?:true|false)"`));
    }
  });
});

describe("UI renderers — walkthrough, plan, tray, diff, visual", () => {
  const xss = `<script>alert("xss")</script><img src=x onerror="evil()">`;

  it("walkthrough.js renders empty, derived, agent populated, delta, readOnly, and escapes XSS", async () => {
    const { renderWalkthrough } = await importPublicModule<{
      renderWalkthrough: (root: { innerHTML: string }, state: unknown, ctx: unknown) => void;
    }>("renderers/walkthrough.js");

    const root = { innerHTML: "" };

    // Empty derived state
    renderWalkthrough(
      root,
      {
        roundNumber: 1,
        summary: { source: "derived", headline: "Nothing yet", changes: [], risks: [] },
        annotations: [],
        resolutions: {},
      },
      { isReadOnly: false },
    );
    assert.match(root.innerHTML, /No changed files detected yet\./);

    // Populated agent state with round delta, composer, resolutions, and XSS payloads
    renderWalkthrough(
      root,
      {
        roundNumber: 2,
        resolvedBaseRef: `main${xss}`,
        deltaFromPrevious: {
          fromRound: 1,
          resolvedCount: 2,
          disputedCount: 1,
          reopenedCount: 0,
          filesChangedSinceLastRound: [
            { path: "a.ts", status: "modified" },
            { path: "b.ts", status: "unchanged" },
          ],
        },
        summary: {
          source: "agent",
          headline: `Refactor ${xss}`,
          nextAction: `Check ${xss}`,
          changes: [
            {
              id: "ch-1",
              title: `Change ${xss}`,
              intent: `Intent ${xss}`,
              files: [{ path: `src/a.ts`, lines: `1-5${xss}` }],
              verification: [{ kind: "test", label: `npm test ${xss}`, status: "pass", ref: xss }],
              uncertainty: `Careful ${xss}`,
            },
          ],
          risks: [`Risk ${xss}`],
        },
        annotations: [
          { id: "ann-1", surface: "diff", target: "a.ts", anchor: "line 1", status: "addressed", comment: xss },
          { id: "ann-2", surface: "diff", target: "a.ts", anchor: "line 2", status: "accepted", comment: "ok" },
        ],
        resolutions: {
          "ann-1": { annotationId: "ann-1", verdict: "fixed", explanation: `Fixed ${xss}`, evidence: { kind: "diff", ref: `src/a.ts:12`, note: xss } },
          "ann-2": { annotationId: "ann-2", verdict: "fixed", explanation: "Already accepted" },
        },
        resolutionWarnings: [`Missing verdict for ann-9 ${xss}`],
      },
      {
        isReadOnly: false,
        activeComposer: { surface: "walkthrough", target: "ch-1" },
        renderComposer: () => `<div class="mock-composer"></div>`,
      },
    );
    assertNoRawXss(root.innerHTML, "walkthrough populated");
    assert.match(root.innerHTML, /Since Round 1:/);
    assert.match(root.innerHTML, /1 file changed/);
    assert.match(root.innerHTML, /data-show-round-diff="1"/);
    assert.match(root.innerHTML, /Missing verdict for ann-9/);
    assert.match(root.innerHTML, /data-jump-evidence-diff="1" data-jump-file="src\/a\.ts" data-jump-line="12"/);
    assert.match(root.innerHTML, /class="mock-composer"/);
    assert.match(root.innerHTML, /data-ann-status="accepted" data-ann-id="ann-1"/);
    assert.equal(root.innerHTML.includes(`data-ann-status="accepted" data-ann-id="ann-2"`), false);

    // Reused summary from an earlier round is flagged explicitly
    renderWalkthrough(
      root,
      {
        roundNumber: 3,
        summary: { source: "agent", capturedInRound: 1, headline: "Old", changes: [], risks: [] },
        annotations: [],
        resolutions: {},
      },
      { isReadOnly: false },
    );
    assert.match(root.innerHTML, /Reused from R1/);

    // Read-only disables buttons and hides composer
    renderWalkthrough(
      root,
      {
        roundNumber: 2,
        summary: {
          source: "agent",
          headline: "Done",
          changes: [{ id: "ch-1", title: "T", intent: "", files: [], verification: [] }],
          risks: [],
        },
        annotations: [],
        resolutions: {},
      },
      {
        isReadOnly: true,
        activeComposer: { surface: "walkthrough", target: "ch-1" },
        renderComposer: () => `<div class="mock-composer"></div>`,
      },
    );
    assert.match(root.innerHTML, /data-walkthrough-comment="ch-1"[^>]*disabled/);
    assert.equal(root.innerHTML.includes("mock-composer"), false);
  });

  it("plan.js renders empty, segmented questions/markdown, composer fallback, readOnly, and escapes XSS", async () => {
    const { renderPlan } = await importPublicModule<{
      renderPlan: (root: { innerHTML: string }, state: unknown, ctx: unknown) => void;
    }>("renderers/plan.js");

    const root = { innerHTML: "" };

    renderPlan(root, { planPath: null, planMarkdown: "", annotations: [] }, { isReadOnly: false });
    assert.match(root.innerHTML, /No plan attached to this round/);

    const baseState = {
      sessionId: "sess-1",
      planPath: "plan.md",
      planMarkdown: "## Architecture\nBody",
      planSegments: [
        { type: "markdown", content: "## Architecture\nDetails here." },
        {
          type: "question",
          question: {
            id: "Q1",
            kind: "multi",
            prompt: `Pick options ${xss}`,
            context: `Context ${xss}`,
            settled: true,
            defaultSelected: ["A"],
            choices: [
              { label: "A", detail: `Detail ${xss}`, recommended: true },
              { label: `B ${xss}`, detail: "Second" },
            ],
            images: [{ alt: `Alt ${xss}`, src: `javascript:alert(1)` }],
          },
        },
        {
          type: "question",
          question: {
            id: "Q2",
            kind: "text",
            prompt: "Free text?",
            choices: [],
          },
        },
      ],
      answers: { Q2: { questionId: "Q2", selected: [], text: `My ${xss}`, note: `Note ${xss}` } },
      parseWarnings: [{ line: 4, message: `Warn ${xss}` }],
      annotations: [{ id: "pa-1", surface: "plan", target: "plan.md", anchor: "section: Architecture", status: "open", comment: `Plan note ${xss}` }],
    };

    renderPlan(root, baseState, {
      isReadOnly: false,
      activeComposer: { surface: "plan", anchor: "section: Architecture" },
      renderComposer: () => `<div class="inline-plan-composer"></div>`,
    });
    assertNoRawXss(root.innerHTML, "plan populated");
    assert.equal(root.innerHTML.includes("javascript:alert(1)"), false);
    assert.match(root.innerHTML, /1 note/);
    assert.match(root.innerHTML, /class="inline-plan-composer"/);
    assert.match(root.innerHTML, /type="checkbox"/);
    assert.match(root.innerHTML, /checked/);
    assert.match(root.innerHTML, /Settled/);
    assert.match(root.innerHTML, /Recommended/);
    assert.match(root.innerHTML, /Line 4: Warn/);

    // Unmatched composer anchor still mounts fallback composer once
    renderPlan(root, baseState, {
      isReadOnly: false,
      activeComposer: { surface: "plan", anchor: "section: Missing" },
      renderComposer: () => `<div class="fallback-plan-composer"></div>`,
    });
    assert.equal(root.innerHTML.split("fallback-plan-composer").length - 1, 1);

    // Read-only disables inputs and hides composer
    renderPlan(root, baseState, {
      isReadOnly: true,
      activeComposer: { surface: "plan", anchor: "section: Architecture" },
      renderComposer: () => `<div class="inline-plan-composer"></div>`,
    });
    assert.match(root.innerHTML, /data-question-text="Q2"[^>]*disabled/);
    assert.match(root.innerHTML, /data-question-note="Q1"[^>]*disabled/);
    assert.match(root.innerHTML, /data-plan-comment="Architecture"[^>]*disabled/);
    assert.equal(root.innerHTML.includes("inline-plan-composer"), false);
  });

  it("tray.js filters annotations, enforces crop/XSS guards, supports readOnly and output modes", async () => {
    const { filterAnnotations, renderTray } = await importPublicModule<{
      filterAnnotations: (anns: Array<{ id: string; status: string }> | undefined, filter: string) => Array<{ id: string }>;
      renderTray: (state: unknown, ctx: unknown) => void;
    }>("renderers/tray.js");

    const sampleAnns = [
      { id: "1", status: "open" },
      { id: "2", status: "reopened" },
      { id: "3", status: "disputed" },
      { id: "4", status: "deferred" },
      { id: "5", status: "addressed" },
      { id: "6", status: "accepted" },
    ];
    assert.deepEqual(filterAnnotations(sampleAnns, "all").map((a) => a.id), ["1", "2", "3", "4", "5", "6"]);
    assert.deepEqual(filterAnnotations(sampleAnns, "open").map((a) => a.id), ["1", "2"]);
    assert.deepEqual(filterAnnotations(sampleAnns, "triage").map((a) => a.id), ["3", "4"]);
    assert.deepEqual(filterAnnotations(sampleAnns, "resolved").map((a) => a.id), ["5", "6"]);
    assert.deepEqual(filterAnnotations(undefined, "open"), []);

    const annCount = createFakeElement("span", "ann-count");
    const statsPill = createFakeElement("span", "stats-pill");
    const notesEl = createFakeElement("textarea", "summary-notes");
    const phasePill = createFakeElement("span", "phase-pill");
    const bannerEl = createFakeElement("div", "decision-banner");
    const listEl = createFakeElement("div", "annotations-root");
    const outputEl = createFakeElement("div", "output-root");
    const decisionBtns = [createFakeElement("button"), createFakeElement("button")];
    const filterChips = ["all", "open", "triage", "resolved"].map((f) => {
      const c = createFakeElement("button");
      c.dataset.trayFilter = f;
      return c;
    });

    const byId = {
      "ann-count": annCount,
      "stats-pill": statsPill,
      "summary-notes": notesEl,
      "phase-pill": phasePill,
      "decision-banner": bannerEl,
      "annotations-root": listEl,
      "output-root": outputEl,
    };
    const bySel = {
      "[data-decision]": decisionBtns,
      "[data-tray-filter]": filterChips,
    };

    withMockDocument(byId, bySel, null, () => {
      // Empty state
      renderTray(
        { roundNumber: 1, phase: "reviewing", annotations: [], answers: {}, notes: "Saved note", resolutions: {} },
        { isReadOnly: false, trayFilter: "all", showOutput: false, outputMode: "prompt" },
      );
      assert.equal(annCount.textContent, "0");
      assert.equal(statsPill.textContent, "0 annotations · 0 answers");
      assert.equal(notesEl.value, "Saved note");
      assert.equal(outputEl.hidden, true);
      assert.match(listEl.innerHTML, /No annotations yet/);

      // Populated with valid PNG crop + malicious crop + XSS + edit mode + output prompt
      const validCrop = "data:image/png;base64,AAAA";
      const badCrop = "javascript:alert(1)";
      const state = {
        roundNumber: 2,
        phase: "working",
        annotations: [
          {
            id: "a1",
            surface: "dom",
            target: "/home",
            anchor: `btn ${xss}`,
            status: "open",
            comment: `Fix ${xss}`,
            roundCreated: 1,
            source: "inspector",
            dom: {
              componentHint: `Card ${xss}`,
              route: `/home?x=${xss}`,
              viewport: { width: 1280, height: 720 },
              selector: `.btn${xss}`,
              computedStyles: { color: `red;${xss}` },
              elementHtml: `<button onclick="evil()">${xss}</button>`,
              cropDataUrl: validCrop,
            },
          },
          {
            id: "a2",
            surface: "dom",
            target: "/bad",
            anchor: "bad",
            status: "addressed",
            comment: "bad crop test",
            roundCreated: 2,
            source: "inspector",
            dom: {
              route: "/bad",
              viewport: { width: 800, height: 600 },
              selector: ".bad",
              computedStyles: {},
              elementHtml: "",
              cropDataUrl: badCrop,
            },
          },
        ],
        answers: { Q1: { questionId: "Q1" } },
        resolutions: {
          a2: { annotationId: "a2", verdict: "fixed", resolvedInRound: 2, explanation: `Done ${xss}` },
        },
        lastDecision: {
          roundNumber: 2,
          decision: "annotated",
          submittedAt: "2027-01-01T00:00:00.000Z",
          agentPrompt: `PROMPT ${xss}`,
        },
      };

      renderTray(state, {
        isReadOnly: false,
        trayFilter: "all",
        editingAnnId: "a1",
        showOutput: true,
        outputMode: "prompt",
      });
      assert.equal(annCount.textContent, "2");
      assert.equal(statsPill.textContent, "2 annotations · 1 answer");
      assert.equal(phasePill.textContent, "Round 2 · Agent working…");
      assert.match(bannerEl.innerHTML, /Feedback sent/);
      assert.equal(listEl.innerHTML.includes(validCrop), true);
      assert.equal(listEl.innerHTML.includes(badCrop), false);
      assert.match(listEl.innerHTML, /class="pin-num-badge"/);
      assert.match(listEl.innerHTML, /id="edit-ann-text"/);
      assert.equal(outputEl.hidden, false);
      assertNoRawXss(listEl.innerHTML, "tray list");
      assertNoRawXss(outputEl.innerHTML, "tray output");

      // When no agent waiter was connected, tray stays honest and offers Copy Agent Prompt
      renderTray(
        { ...state, lastSubmittedToAgent: false },
        { isReadOnly: false, trayFilter: "all", showOutput: false },
      );
      assert.equal(phasePill.textContent, "Round 2 · Feedback saved");
      assert.match(bannerEl.innerHTML, /no agent is listening/);
      assert.match(bannerEl.innerHTML, /Copy Agent Prompt/);

      // Read-only disables buttons and hides edit composer
      renderTray(state, {
        isReadOnly: true,
        trayFilter: "triage",
        editingAnnId: "a1",
        showOutput: true,
        outputMode: "json",
      });
      assert.equal(notesEl.disabled, true);
      assert.equal(decisionBtns.every((b) => b.disabled), true);
      assert.match(listEl.innerHTML, /No annotations match this filter/);
      assert.equal(filterChips.find((c) => c.dataset.trayFilter === "triage")?.getAttribute("aria-pressed"), "true");
      assert.match(outputEl.innerHTML, /&quot;decision&quot;: &quot;annotated&quot;/);
    });
  });

  it("diff.js filters round delta, escapes code/XSS, handles readOnly and inline annotations", async () => {
    const { getVisibleDiffFiles, renderDiff } = await importPublicModule<{
      getVisibleDiffFiles: (state: unknown, diffScope: string) => Array<{ path: string }>;
      renderDiff: (root: { innerHTML: string }, state: unknown, ctx: unknown) => void;
    }>("renderers/diff.js");

    const state = {
      roundNumber: 2,
      resolvedBaseRef: "main",
      diffFallbackReason: `Fallback ${xss}`,
      untrackedTruncated: true,
      deltaFromPrevious: {
        fromRound: 1,
        filesChangedSinceLastRound: [
          { path: "changed.ts", status: "added" },
          { path: "same.ts", status: "unchanged" },
        ],
      },
      diffFiles: [
        {
          path: "changed.ts",
          oldPath: "old.ts",
          renamed: true,
          status: "modified",
          lines: [
            { kind: "hunk", text: "@@ -1,1 +1,2 @@" },
            { kind: "del", oldLine: 1, text: `const a = "${xss}";` },
            { kind: "add", newLine: 1, text: `const b = 1; // ${xss}` },
          ],
        },
        {
          path: "same.ts",
          status: "modified",
          lines: [{ kind: "ctx", oldLine: 1, newLine: 1, text: "export const ok = true;" }],
        },
      ],
      annotations: [
        { id: "da-1", surface: "diff", target: "changed.ts", anchor: "line 1", side: "new", status: "open", source: "webview", comment: `Check ${xss}` },
      ],
      resolutions: {
        "da-1": { annotationId: "da-1", verdict: "disputed", explanation: `Why ${xss}` },
      },
    };

    assert.deepEqual(getVisibleDiffFiles(state, "all").map((f) => f.path), ["changed.ts", "same.ts"]);
    assert.deepEqual(getVisibleDiffFiles(state, "delta").map((f) => f.path), ["changed.ts"]);

    const root = { innerHTML: "" };
    renderDiff(root, state, {
      isReadOnly: false,
      diffScope: "delta",
      activeComposer: { surface: "diff", target: "changed.ts", anchor: "line 1", side: "old" },
      renderComposer: () => `<div class="diff-composer"></div>`,
    });
    assertNoRawXss(root.innerHTML, "diff populated");
    assert.match(root.innerHTML, /old\.ts → changed\.ts/);
    assert.match(root.innerHTML, /added vs R1/);
    assert.match(root.innerHTML, /More than 200 untracked files/);
    assert.match(root.innerHTML, /class="diff-composer"/);
    assert.match(root.innerHTML, /data-inline-ann="da-1"/);
    assert.match(root.innerHTML, /role="button" aria-label="Comment on changed\.ts line 1"/);
    // Hunk line must not be commentable
    assert.equal(/class="hunk commentable"/.test(root.innerHTML), false);
    // Unchanged file filtered out in delta scope
    assert.equal(root.innerHTML.includes(`data-diff-file="same.ts"`), false);

    // Read-only omits commentable attributes and composer
    renderDiff(root, state, {
      isReadOnly: true,
      diffScope: "delta",
      activeComposer: { surface: "diff", target: "changed.ts", anchor: "line 1", side: "old" },
      renderComposer: () => `<div class="diff-composer"></div>`,
    });
    assert.equal(root.innerHTML.includes("data-diff-target="), false);
    assert.equal(root.innerHTML.includes("diff-composer"), false);

    // Empty delta message
    renderDiff(
      root,
      { ...state, diffFiles: [{ path: "same.ts", status: "modified", lines: [] }], annotations: [] },
      { isReadOnly: false, diffScope: "delta" },
    );
    assert.match(root.innerHTML, /No files changed since the previous round/);

    // Compact deltaLines render with toggle when fileDeltaPreviews is present
    renderDiff(
      root,
      {
        ...state,
        deltaFromPrevious: {
          fromRound: 1,
          filesChangedSinceLastRound: [{ path: "changed.ts", status: "modified", addedLines: 1, removedLines: 1 }],
          fileDeltaPreviews: [
            {
              path: "changed.ts",
              status: "modified",
              addedLines: 1,
              removedLines: 1,
              patchDelta: "removed: +old\nadded: +new",
              deltaLines: [
                { kind: "del", text: "+const oldVal = 1;" },
                { kind: "add", text: "+const newVal = 2;" },
              ],
            },
          ],
        },
      },
      { isReadOnly: false, diffScope: "delta", expandedDeltaFiles: new Set() },
    );
    assert.match(root.innerHTML, /Changed since Round 1:/);
    assert.match(root.innerHTML, /data-toggle-delta-file="changed\.ts"/);
    assert.match(root.innerHTML, /Show full vs main/);

    // Expanding shows full file diff table
    renderDiff(
      root,
      {
        ...state,
        deltaFromPrevious: {
          fromRound: 1,
          filesChangedSinceLastRound: [{ path: "changed.ts", status: "modified", addedLines: 1, removedLines: 1 }],
          fileDeltaPreviews: [
            {
              path: "changed.ts",
              status: "modified",
              addedLines: 1,
              removedLines: 1,
              patchDelta: "removed: +old\nadded: +new",
              deltaLines: [{ kind: "add", text: "+const newVal = 2;" }],
            },
          ],
        },
      },
      { isReadOnly: false, diffScope: "delta", expandedDeltaFiles: new Set(["changed.ts"]) },
    );
    assert.match(root.innerHTML, /Delta vs R1/);
    assert.match(root.innerHTML, /data-inline-ann="da-1"/);

    // Multi-line range annotation highlights covered rows and mounts below diffLineEnd
    const rangeState = {
      roundNumber: 1,
      resolvedBaseRef: "main",
      diffFiles: [
        {
          path: "range.ts",
          status: "modified",
          lines: [
            { kind: "hunk", text: "@@ -1,3 +1,3 @@" },
            { kind: "add", newLine: 1, text: "const x = 1;" },
            { kind: "add", newLine: 2, text: "const y = 2;" },
            { kind: "add", newLine: 3, text: "const z = 3;" },
          ],
        },
      ],
      annotations: [
        {
          id: "ra-1",
          surface: "diff",
          target: "range.ts",
          anchor: "lines 1-3",
          side: "new",
          diffLineStart: 1,
          diffLineEnd: 3,
          status: "open",
          source: "webview",
          comment: "Combine these declarations",
        },
      ],
      resolutions: {},
    };
    renderDiff(root, rangeState, {
      isReadOnly: false,
      diffScope: "all",
      diffSelection: {
        target: "range.ts",
        rangeStartIdx: 1,
        rangeEndIdx: 2,
      },
      activeComposer: {
        surface: "diff",
        target: "range.ts",
        anchor: "lines 1-2",
        side: "new",
        rangeStartIdx: 1,
        rangeEndIdx: 2,
        rangeAnchorRowIdx: 2,
      },
      renderComposer: () => `<div class="range-composer"></div>`,
    });
    assert.match(root.innerHTML, /class="add commentable has-ann in-range"/);
    assert.match(root.innerHTML, /class="range-composer"/);
    assert.match(root.innerHTML, /data-inline-ann="ra-1"/);
  });

  it("visual.js keeps live iframe mounted across re-renders, switches modes/viewports, and escapes XSS", async () => {
    const { renderVisual } = await importPublicModule<{
      renderVisual: (root: ReturnType<typeof createFakeElement>, state: unknown, ctx: unknown) => void;
    }>("renderers/visual.js");

    const root = createFakeElement("div", "tab-visual");
    const controlsEl = createFakeElement("div", "visual-controls");
    const shellEl = createFakeElement("div", "live-iframe-shell");
    const staticEl = createFakeElement("div", "visual-static");
    const iframeEl = createFakeElement("iframe", "live-app-iframe");
    const noticeEl = createFakeElement("div", "live-handshake-notice");
    const labelEl = createFakeElement("span", "live-iframe-label");
    const authBannerEl = createFakeElement("div", "auth-cookie-banner");
    const vpBtns = ["full", "1440", "768", "375"].map((vp) => {
      const b = createFakeElement("button");
      b.dataset.viewport = vp;
      return b;
    });

    shellEl._children.set("#live-app-iframe", iframeEl);
    shellEl._children.set("#live-handshake-notice", noticeEl);
    shellEl._children.set("#live-iframe-label", labelEl);
    shellEl._children.set("#auth-cookie-banner", authBannerEl);
    shellEl._lists.set("[data-viewport]", vpBtns);
    root._children.set("#visual-controls", controlsEl);
    root._children.set("#live-iframe-shell", shellEl);
    root._children.set("#visual-static", staticEl);

    // Track src assignments to ensure SSE re-renders do not reload iframe
    let srcAssignments = 0;
    let srcValue = "";
    Object.defineProperty(iframeEl, "src", {
      get: () => srcValue,
      set: (val: string) => {
        srcAssignments += 1;
        srcValue = val;
      },
      configurable: true,
    });

    // Empty visual state
    renderVisual(root, { visual: null, annotations: [] }, { isReadOnly: false });
    assert.equal(shellEl.hidden, true);
    assert.match(staticEl.innerHTML, /No screenshot or live app attached yet/);

    const liveState = {
      roundNumber: 2,
      visual: {
        label: `Home ${xss}`,
        appUrl: "http://localhost:3000",
        proxyUrl: "http://127.0.0.1:41234",
        snippetUrl: `http://127.0.0.1:45678/inspector.js?x=${xss}`,
        authCookieWarning: true,
        beforeUrl: "/api/sessions/s/asset?ref=before.png",
        afterUrl: "/api/sessions/s/asset?ref=after.png",
        beforeRound: 1,
        afterRound: 2,
      },
      annotations: [
        { id: "p1", surface: "dom", target: `Home ${xss} (before)`, status: "open", xPct: 10, yPct: 20, comment: `Before ${xss}` },
        { id: "p2", surface: "dom", target: `Home ${xss}`, status: "reopened", xPct: 50, yPct: 60, comment: `After ${xss}` },
      ],
    };

    // First render mounts iframe once
    renderVisual(root, liveState, {
      isReadOnly: false,
      liveMode: "iframe",
      visualMode: "side",
      iframeViewport: "375",
      sliderPct: 50,
      iframeTimedOut: true,
    });
    assert.equal(shellEl.hidden, false);
    assert.equal(srcAssignments, 1);
    assert.match(staticEl.innerHTML, /from R1/);
    assert.equal(iframeEl.src, "http://127.0.0.1:41234");
    assert.equal(iframeEl.style.width, "375px");
    assert.equal(authBannerEl.hidden, false);
    assert.equal(noticeEl.hidden, false);
    assert.equal(vpBtns.find((b) => b.dataset.viewport === "375")?.getAttribute("aria-pressed"), "true");
    assertNoRawXss(controlsEl.innerHTML, "visual controls iframe");
    assertNoRawXss(staticEl.innerHTML, "visual static side-by-side");

    // Second render with same proxyUrl MUST NOT reload iframe
    renderVisual(root, liveState, {
      isReadOnly: false,
      liveMode: "iframe",
      visualMode: "slider",
      iframeViewport: "full",
      sliderPct: 30,
      iframeTimedOut: false,
      activeComposer: { surface: "dom", xPct: 25, yPct: 40 },
      renderComposer: () => `<div class="dom-composer"></div>`,
    });
    assert.equal(srcAssignments, 1, "re-render with unchanged proxyUrl must not reload iframe");
    assert.equal(iframeEl.style.width, "100%");
    assert.equal(noticeEl.hidden, true);
    assert.match(staticEl.innerHTML, /Before \/ After Overlay \(30% after\)/);
    assert.match(staticEl.innerHTML, /clip-path:inset\(0 0 0 70%\)/);
    assert.match(staticEl.innerHTML, /class="dom-composer"/);
    assert.match(staticEl.innerHTML, /pin-marker draft/);

    // Snippet mode escapes script tag and bookmarklet URL
    renderVisual(root, liveState, {
      isReadOnly: true,
      liveMode: "snippet",
      visualMode: "side",
      iframeViewport: "full",
      sliderPct: 50,
    });
    assert.equal(shellEl.hidden, true);
    assertNoRawXss(controlsEl.innerHTML, "visual snippet");
    assert.match(controlsEl.innerHTML, /Copy &lt;script&gt; tag/);
    assert.equal(staticEl.innerHTML.includes("pin-marker draft"), false);

    // Clearing visual removes mounted proxy src
    renderVisual(root, { visual: null, annotations: [] }, { isReadOnly: false });
    assert.equal(iframeEl.dataset.mountedProxyUrl, undefined);
    assert.equal(existsSync(join(publicDir, "renderers/visual.js")), true);
  });
});
