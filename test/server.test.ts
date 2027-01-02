import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { computeRoundFileDeltaPreviews, computeRoundFileDeltas, resolveDefaultBaseRef } from "../src/git.ts";
import { parseUnifiedDiff } from "../src/parsePlan.ts";
import { formatAgentPrompt, isOpenStatus, type ReviewDecision, type ReviewSessionSnapshot } from "../src/protocol.ts";
import { startReviewServer } from "../src/server.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

function makeTempGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "app.ts"), "export const color = 'blue';\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
  return dir;
}

describe("baton server v2", () => {
  it("enforces token/Origin auth, supports 2-round delta + verdicts, and isolates concurrent repos", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "baton-data-"));
    const repoA = makeTempGitRepo("baton-repo-a-");
    const repoB = makeTempGitRepo("baton-repo-b-");
    writeFileSync(join(repoA, "app.ts"), "export const color = 'green';\n");
    writeFileSync(join(repoB, "app.ts"), "export const count = 42;\n");

    const running = await startReviewServer({
      port: 0,
      dataDir,
      repoRoot: repoA,
      sessionId: "repo-a",
      once: true,
    });

    try {
      const base = `http://127.0.0.1:${running.port}`;
      const authHeaders = {
        "content-type": "application/json",
        "x-baton-token": running.token,
      };

      // Health never exposes token
      const health = await (await fetch(`${base}/api/health`)).json() as Record<string, unknown>;
      assert.equal(health.app, "baton");
      assert.equal("token" in health, false);

      // Auth blocks unauthenticated shutdown and bad Origin
      assert.equal((await fetch(`${base}/api/shutdown`, { method: "POST" })).status, 403);
      assert.equal(
        (
          await fetch(`${base}/api/sessions/repo-a/annotations`, {
            method: "POST",
            headers: { ...authHeaders, origin: "https://evil.example" },
            body: JSON.stringify({
              surface: "diff",
              target: "app.ts",
              anchor: "line 1",
              comment: "spoof",
            }),
          })
        ).status,
        403,
      );

      // Default session has no hardcoded Missing plan leak
      const snap1 = (await (await fetch(`${base}/api/sessions/repo-a`)).json()) as ReviewSessionSnapshot;
      assert.equal(snap1.planPath, null);
      assert.equal(snap1.planMarkdown, "");
      assert.equal(snap1.summary.source, "derived");
      assert.equal(snap1.diffFiles[0].path, "app.ts");

      // Multi-session isolation: update repo-b on same daemon
      const snapB = (await (
        await fetch(`${base}/api/sessions/repo-b/rounds`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ repoRoot: repoB }),
        })
      ).json()) as ReviewSessionSnapshot;
      assert.equal(snapB.sessionId, "repo-b");
      assert.match(JSON.stringify(snapB.diffFiles), /count = 42/);
      const snapACheck = (await (await fetch(`${base}/api/sessions/repo-a`)).json()) as ReviewSessionSnapshot;
      assert.match(JSON.stringify(snapACheck.diffFiles), /color = 'green'/);

      // Round 1: add 1 diff annotation + 1 dom annotation
      const ann1 = (await (
        await fetch(`${base}/api/sessions/repo-a/annotations`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            surface: "diff",
            target: "app.ts",
            anchor: "line 1",
            side: "new",
            comment: "Use a design token instead of raw green.",
            source: "ide-adapter",
          }),
        })
      ).json()) as { id: string };

      const ann2 = (await (
        await fetch(`${base}/api/sessions/repo-a/annotations`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            surface: "dom",
            target: "/tasks",
            anchor: "TaskCard (button)",
            dom: {
              url: "http://localhost:3000/tasks",
              route: "/tasks",
              selector: '[data-testid="card-btn"]',
              tagName: "button",
              componentHint: "TaskBoard > TaskCard",
              viewport: { width: 1440, height: 900, devicePixelRatio: 2 },
              boundingBox: { x: 10, y: 20, width: 100, height: 32 },
              computedStyles: { color: "rgb(255, 255, 255)" },
              elementHtml: '<input type="password" value="never-leak">',
            },
            comment: "Increase button padding.",
            source: "inspector",
          }),
        })
      ).json()) as { id: string; dom: { elementHtml: string } };
      assert.doesNotMatch(ann2.dom.elementHtml, /never-leak/);

      // Submit Round 1
      const decision1 = (await (
        await fetch(`${base}/api/sessions/repo-a/submit`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ decision: "annotated" }),
        })
      ).json()) as ReviewDecision;
      assert.equal(decision1.schemaVersion, 2);
      assert.equal(decision1.roundNumber, 1);
      assert.equal(decision1.openAnnotations.length, 2);
      assert.match(decision1.agentPrompt, /\[data-testid="card-btn"\]/);
      assert.match(decision1.agentPrompt, /TaskBoard > TaskCard/);

      // Edit file in repo-a and launch Round 2 with resolutions
      writeFileSync(join(repoA, "app.ts"), "export const color = 'var(--ok)';\n");
      const snap2 = (await (
        await fetch(`${base}/api/sessions/repo-a/rounds`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            summary: {
              headline: "Replaced hardcoded green with token",
              changes: [{ id: "C1", title: "Use --ok token", intent: "Match theme", files: ["app.ts"] }],
            },
            resolutions: [
              { annotationId: ann1.id, verdict: "fixed", explanation: "Switched to var(--ok)." },
              { annotationId: ann2.id, verdict: "disputed", explanation: "Padding already matches 8px grid." },
            ],
          }),
        })
      ).json()) as ReviewSessionSnapshot;

      assert.equal(snap2.roundNumber, 2);
      assert.equal(snap2.summary.source, "agent");
      assert.ok(snap2.deltaFromPrevious);
      assert.equal(snap2.deltaFromPrevious.fromRound, 1);
      assert.equal(snap2.deltaFromPrevious.resolvedCount, 1);
      assert.equal(snap2.deltaFromPrevious.disputedCount, 1);
      const appDelta = snap2.deltaFromPrevious.filesChangedSinceLastRound.find((f) => f.path === "app.ts");
      assert.equal(appDelta?.status, "modified");
      assert.equal("patchDelta" in (appDelta ?? {}), false);

      // Disputed status is consistently non-open across list, submit, and prompt
      assert.equal(isOpenStatus("disputed"), false);
      const sessionsResp = (await (await fetch(`${base}/api/sessions`)).json()) as {
        sessions: Array<{ sessionId: string; openAnnotationCount: number }>;
      };
      const repoASummary = sessionsResp.sessions.find((s) => s.sessionId === "repo-a");
      assert.equal(repoASummary?.openAnnotationCount, 0);

      const disputedPrompt = formatAgentPrompt("annotated", [
        {
          id: "d1",
          roundCreated: 1,
          surface: "diff",
          target: "app.ts",
          anchor: "line 1",
          comment: "disputed note",
          source: "webview",
          status: "disputed",
          createdAt: "",
          updatedAt: "",
        },
      ], [], [], undefined, { roundNumber: 2 });
      assert.doesNotMatch(disputedPrompt, /Open carried-over annotations/);

      // Human accepts ann1 and re-opens ann2
      await fetch(`${base}/api/sessions/repo-a/annotations/${ann1.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ status: "accepted" }),
      });
      await fetch(`${base}/api/sessions/repo-a/annotations/${ann2.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ status: "reopened" }),
      });

      const decision2 = (await (
        await fetch(`${base}/api/sessions/repo-a/submit`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ decision: "annotated" }),
        })
      ).json()) as ReviewDecision;
      assert.equal(decision2.roundNumber, 2);
      assert.deepEqual(decision2.acceptedAnnotationIds, [ann1.id]);
      assert.deepEqual(decision2.reopenedAnnotationIds, [ann2.id]);
      assert.match(decision2.agentPrompt, /## Accepted fixes/);
      assert.match(decision2.agentPrompt, /## Re-opened items/);

      // Round 3 must NOT repeat Round 2's accepted fix
      const snap3 = (await (
        await fetch(`${base}/api/sessions/repo-a/rounds`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({}),
        })
      ).json()) as ReviewSessionSnapshot;
      assert.equal(snap3.roundNumber, 3);
      const decision3 = (await (
        await fetch(`${base}/api/sessions/repo-a/submit`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ decision: "annotated" }),
        })
      ).json()) as ReviewDecision;
      assert.deepEqual(decision3.acceptedAnnotationIds, []);
      assert.doesNotMatch(decision3.agentPrompt, /## Accepted fixes/);

      // Reset removes rounds directory and resets roundNumber to 1
      const resetSnap = (await (
        await fetch(`${base}/api/sessions/repo-a/reset`, {
          method: "POST",
          headers: authHeaders,
        })
      ).json()) as ReviewSessionSnapshot;
      assert.equal(resetSnap.roundNumber, 1);
      assert.equal(resetSnap.rounds.length, 1);

      // Check CLI --help and traversal rejection
      const help = spawnSync(process.execPath, [join(rootDir, "baton.ts"), "--help"], {
        encoding: "utf8",
      });
      assert.equal(help.status, 0);
      assert.match(help.stdout, /--resolutions/);

      const bad = spawnSync(
        process.execPath,
        [join(rootDir, "baton.ts"), "--session", "../evil"],
        { encoding: "utf8" },
      );
      assert.equal(bad.status, 2);

      // Static check: no execFileSync anywhere in src/
      for (const file of readdirSync(join(rootDir, "src"))) {
        if (!file.endsWith(".ts")) continue;
        const src = readFileSync(join(rootDir, "src", file), "utf8");
        assert.doesNotMatch(src, /\bexecFileSync\b/, `Unexpected execFileSync in src/${file}`);
      }
    } finally {
      await running.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repoA, { recursive: true, force: true });
      rmSync(repoB, { recursive: true, force: true });
    }
  });

  it("preserves state across restart when R2 omits flags, keeps round-1.patch immutable on GET, serves historical snapshots, 404s unknown sessions, and allows appUrl Origin", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "baton-persist-"));
    const repo = makeTempGitRepo("baton-repo-persist-");
    writeFileSync(join(repo, "plan.md"), "# Plan\n\n:::question\nShip?\n- [ ] Yes\n- [ ] No\n:::\n");
    writeFileSync(join(repo, "before.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    writeFileSync(join(repo, "app.ts"), "export const color = 'green';\n");

    let running = await startReviewServer({
      port: 0,
      dataDir,
      repoRoot: repo,
      sessionId: "persist-test",
      once: true,
    });

    try {
      let base = `http://127.0.0.1:${running.port}`;
      let authHeaders = {
        "content-type": "application/json",
        "x-baton-token": running.token,
      };

      // Unknown session GET returns 404 and does not create a session directory
      assert.equal((await fetch(`${base}/api/sessions/typo-missing`)).status, 404);
      assert.equal(existsSync(join(dataDir, "sessions", "typo-missing")), false);

      // Launch Round 1 with plan, summary, before asset, live appUrl, liveMode
      const r1 = (await (
        await fetch(`${base}/api/sessions/persist-test/rounds`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repoRoot: repo,
            planPath: "plan.md",
            beforePath: "before.svg",
            appUrl: "http://localhost:3000",
            liveMode: "snippet",
            summary: { headline: "R1 summary", changes: [{ id: "C1", title: "Green", intent: "UI", files: ["app.ts"] }] },
          }),
        })
      ).json()) as ReviewSessionSnapshot;
      assert.equal(r1.roundNumber, 1);
      assert.equal(r1.planSegments.length, 2);
      assert.equal(r1.summary.source, "agent");
      assert.equal(r1.visual?.liveMode, "snippet");
      assert.ok(r1.visual?.beforeUrl);

      // Snippet Fallback CORS allows appUrl Origin (200/204/201)
      const optRes = await fetch(`${base}/api/sessions/persist-test/annotations`, {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "POST",
        },
      });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get("access-control-allow-origin"), "http://localhost:3000");

      const annRes = await fetch(`${base}/api/sessions/persist-test/annotations`, {
        method: "POST",
        headers: { ...authHeaders, origin: "http://localhost:3000" },
        body: JSON.stringify({
          surface: "dom",
          target: "/",
          anchor: "btn",
          comment: "Fix contrast",
        }),
      });
      assert.equal(annRes.status, 201);
      const ann = (await annRes.json()) as { id: string };

      const getWithOrigin = await fetch(`${base}/api/sessions/persist-test`, {
        headers: { origin: "http://localhost:3000" },
      });
      assert.equal(getWithOrigin.status, 200);

      // Submit Round 1 and record round-1.patch hash
      await fetch(`${base}/api/sessions/persist-test/submit`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ decision: "annotated" }),
      });
      const patchPath = join(dataDir, "sessions", "persist-test", "rounds", "round-1.patch");
      const r1Hash = createHash("sha256").update(readFileSync(patchPath)).digest("hex");

      // Edit repo and plan.md after R1 submit, then hit GET (must NOT overwrite round-1.patch or round-1.plan.md)
      writeFileSync(join(repo, "app.ts"), "export const color = 'purple';\n");
      writeFileSync(join(repo, "plan.md"), "# Plan v2 (edited after R1)\n");
      await fetch(`${base}/api/sessions/persist-test`);
      const afterGetHash = createHash("sha256").update(readFileSync(patchPath)).digest("hex");
      assert.equal(afterGetHash, r1Hash);

      // Restart daemon and launch Round 2 omitting plan/summary/before/appUrl/liveMode
      await running.close();
      running = await startReviewServer({
        port: 0,
        dataDir,
        repoRoot: repo,
        sessionId: "persist-test",
        once: true,
      });
      base = `http://127.0.0.1:${running.port}`;
      authHeaders = {
        "content-type": "application/json",
        "x-baton-token": running.token,
      };

      const r2 = (await (
        await fetch(`${base}/api/sessions/persist-test/rounds`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repoRoot: repo,
            resolutions: [{ annotationId: ann.id, verdict: "fixed", explanation: "Darkened." }],
          }),
        })
      ).json()) as ReviewSessionSnapshot;

      assert.equal(r2.roundNumber, 2);
      assert.equal(r2.planPath, "plan.md");
      assert.equal(r2.summary.source, "agent");
      assert.equal(r2.summary.headline, "R1 summary");
      assert.equal(r2.summary.capturedInRound, 1);
      assert.equal(r2.visual?.appUrl, "http://localhost:3000");
      assert.equal(r2.visual?.liveMode, "snippet");
      assert.ok(r2.visual?.beforeUrl);
      assert.equal(r2.visual?.beforeRound, 1);
      assert.equal(r2.deltaFromPrevious?.filesChangedSinceLastRound.find((f) => f.path === "app.ts")?.status, "modified");
      const r2AppPreview = r2.deltaFromPrevious?.fileDeltaPreviews?.find((f) => f.path === "app.ts");
      assert.ok(r2AppPreview?.deltaLines && r2AppPreview.deltaLines.length > 0);
      assert.ok(r2AppPreview.deltaLines.some((l) => l.kind === "del" && l.text.includes("green")));
      assert.ok(r2AppPreview.deltaLines.some((l) => l.kind === "add" && l.text.includes("purple")));
      // Semantic delta lines must never carry a redundant leading +/- sigil
      assert.ok(
        r2AppPreview.deltaLines
          .filter((l) => l.kind === "add" || l.kind === "del")
          .every((l) => !l.text.startsWith("+") && !l.text.startsWith("-")),
      );

      // Historical ?round=1 returns R1's saved patch + snapshotted plan.md + isHistorical: true and filters resolutions
      const hist = (await (await fetch(`${base}/api/sessions/persist-test?round=1`)).json()) as ReviewSessionSnapshot;
      assert.equal(hist.isHistorical, true);
      assert.equal(hist.planFromSnapshot, true);
      assert.match(hist.planMarkdown, /# Plan/);
      assert.doesNotMatch(hist.planMarkdown, /edited after R1/);
      assert.equal(hist.roundNumber, 1);
      assert.match(JSON.stringify(hist.diffFiles), /green/);
      assert.doesNotMatch(JSON.stringify(hist.diffFiles), /purple/);
      assert.equal(Object.keys(hist.resolutions).length, 0);

      // Round 3 without resolutions still surfaces missing-verdict warnings for open carried-over annotations
      const openAnn = (await (
        await fetch(`${base}/api/sessions/persist-test/annotations`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            surface: "diff",
            target: "app.ts",
            anchor: "line 1",
            comment: "Check purple",
          }),
        })
      ).json()) as { id: string };
      const r3 = (await (
        await fetch(`${base}/api/sessions/persist-test/rounds`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ repoRoot: repo, startNewRound: true }),
        })
      ).json()) as ReviewSessionSnapshot & { resolutionWarnings?: string[] };
      assert.equal(r3.roundNumber, 3);
      assert.ok(r3.resolutionWarnings?.some((w) => w.includes(openAnn.id)));

      // GET /rounds/2 exposes deltaPreviews without double --/++ prefix
      const round2Detail = (await (await fetch(`${base}/api/sessions/persist-test/rounds/2`)).json()) as {
        deltaPreviews: Array<{ path: string; patchDelta: string }>;
      };
      const preview = round2Detail.deltaPreviews.find((d) => d.path === "app.ts")?.patchDelta ?? "";
      assert.doesNotMatch(preview, /(^|\n)(--|\+\+)/);
      assert.match(preview, /removed: \+export const color = 'green';/);
      assert.match(preview, /added: \+export const color = 'purple';/);
    } finally {
      await running.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("prefers origin/main when HEAD is on main and ignores hunk header/context shifts in round deltas", async () => {
    const bare = mkdtempSync(join(tmpdir(), "baton-origin-"));
    const repo = makeTempGitRepo("baton-main-");
    try {
      execFileSync("git", ["init", "--bare", bare]);
      execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repo });
      writeFileSync(join(repo, "app.ts"), "export const color = 'amber';\n");
      execFileSync("git", ["add", "."], { cwd: repo });
      execFileSync("git", ["commit", "-m", "unpushed-1"], { cwd: repo });
      writeFileSync(join(repo, "extra.ts"), "export const extra = 1;\n");
      execFileSync("git", ["add", "."], { cwd: repo });
      execFileSync("git", ["commit", "-m", "unpushed-2"], { cwd: repo });

      const baseRef = await resolveDefaultBaseRef(repo);
      assert.equal(baseRef, "origin/main");

      // Hunk header / context shift with identical +/- lines => unchanged
      const patch1 = [
        "diff --git a/app.ts b/app.ts",
        "@@ -1,3 +1,3 @@",
        " ctx1",
        "-old",
        "+new",
        " ctx2",
      ].join("\n");
      const patch2 = [
        "diff --git a/app.ts b/app.ts",
        "@@ -10,3 +10,3 @@",
        " shifted-ctx1",
        "-old",
        "+new",
        " shifted-ctx2",
      ].join("\n");
      const deltas = computeRoundFileDeltas(patch1, parseUnifiedDiff(patch2));
      assert.equal(deltas[0].status, "unchanged");

      const patch3 = [
        "diff --git a/app.ts b/app.ts",
        "@@ -10,3 +10,3 @@",
        " shifted-ctx1",
        "-old",
        "+newer",
        " shifted-ctx2",
      ].join("\n");
      const previews = computeRoundFileDeltaPreviews(patch1, parseUnifiedDiff(patch3));
      assert.equal(previews[0].status, "modified");
      assert.doesNotMatch(previews[0].patchDelta, /(^|\n)(--|\+\+)/);
    } finally {
      rmSync(bare, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("supports panel fixes: sandboxed assets, plan confinement, missing-resolution warnings, export, wait timeout/replay, approve warnings, and diff anchors", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "baton-panel-data-"));
    const repo = makeTempGitRepo("baton-panel-repo-");
    const outside = mkdtempSync(join(tmpdir(), "baton-panel-out-"));
    writeFileSync(join(outside, "secret.md"), "NEVER_EXPOSE_THIS");
    writeFileSync(join(repo, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    writeFileSync(join(repo, "plan.md"), "# Plan\n\n:::question\nShip?\n- [ ] Yes\n- [ ] No\n:::\n");

    const running = await startReviewServer({
      port: 0,
      dataDir,
      repoRoot: repo,
      sessionId: "panel-test",
      once: true,
    });

    try {
      const base = `http://127.0.0.1:${running.port}`;
      const authHeaders = {
        "content-type": "application/json",
        "x-baton-token": running.token,
      };

      // Favicon served with sandbox CSP and nosniff
      const favRes = await fetch(`${base}/favicon.svg`);
      assert.equal(favRes.status, 200);
      assert.equal(favRes.headers.get("content-security-policy"), "sandbox");
      assert.equal(favRes.headers.get("x-content-type-options"), "nosniff");

      // Plan path outside repoRoot is refused instead of bypassing confinePath
      await fetch(`${base}/api/sessions/panel-test/rounds`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ planPath: join(outside, "secret.md") }),
      });
      const refusedSnap = (await (await fetch(`${base}/api/sessions/panel-test`)).json()) as ReviewSessionSnapshot;
      assert.doesNotMatch(refusedSnap.planMarkdown, /NEVER_EXPOSE_THIS/);
      assert.match(refusedSnap.planMarkdown, /Invalid plan path/);

      // Configure valid plan + SVG asset
      const setupSnap = (await (
        await fetch(`${base}/api/sessions/panel-test/rounds`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ planPath: "plan.md", beforePath: "icon.svg" }),
        })
      ).json()) as ReviewSessionSnapshot;
      assert.ok(setupSnap.visual?.beforeUrl);

      // Asset responses carry sandbox CSP + nosniff
      const assetRes = await fetch(`${base}${setupSnap.visual.beforeUrl}`);
      assert.equal(assetRes.status, 200);
      assert.equal(assetRes.headers.get("content-security-policy"), "sandbox");
      assert.equal(assetRes.headers.get("x-content-type-options"), "nosniff");

      // Wait timeout returns 408 cleanly
      const waitTimeoutRes = await fetch(`${base}/api/sessions/panel-test/wait?timeout=0.08`, {
        headers: { "x-baton-token": running.token },
      });
      assert.equal(waitTimeoutRes.status, 408);

      // Structured diff anchor + clientId persisted
      const ann1 = (await (
        await fetch(`${base}/api/sessions/panel-test/annotations`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            surface: "diff",
            target: "app.ts",
            anchor: "line 1",
            side: "new",
            diffLineStart: 1,
            diffLineEnd: 1,
            diffLineText: "export const color = 'blue';",
            clientId: "vscode-1",
            comment: "First note",
            source: "ide-adapter",
          }),
        })
      ).json()) as { id: string; clientId?: string; diffLineStart?: number };
      assert.equal(ann1.clientId, "vscode-1");
      assert.equal(ann1.diffLineStart, 1);

      const ann2 = (await (
        await fetch(`${base}/api/sessions/panel-test/annotations`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            surface: "diff",
            target: "app.ts",
            anchor: "line 1",
            side: "new",
            comment: "Second note",
            source: "ide-adapter",
          }),
        })
      ).json()) as { id: string };

      // Approve with open annotations + unanswered questions emits warnings & allows wait replay
      const approveRes = (await (
        await fetch(`${base}/api/sessions/panel-test/submit`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ decision: "approved" }),
        })
      ).json()) as ReviewDecision & { warnings?: string[] };
      assert.equal(approveRes.decision, "approved");
      assert.ok(Array.isArray(approveRes.warnings) && approveRes.warnings.length >= 2);

      const replayRes = (await (
        await fetch(`${base}/api/sessions/panel-test/wait?replay=1`, {
          headers: { "x-baton-token": running.token },
        })
      ).json()) as ReviewDecision;
      assert.equal(replayRes.decision, "approved");

      // Round 2 resolution covering only ann1 emits warning for missing ann2
      const r2 = (await (
        await fetch(`${base}/api/sessions/panel-test/rounds`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            resolutions: [{ annotationId: ann1.id, verdict: "fixed", explanation: "Done." }],
          }),
        })
      ).json()) as ReviewSessionSnapshot & { resolutionWarnings?: string[] };
      assert.equal(
        r2.resolutionWarnings?.some((w) => w.includes(ann2.id)),
        true,
        `Expected missing verdict warning for ${ann2.id}, got ${JSON.stringify(r2.resolutionWarnings)}`,
      );

      // Markdown export includes headline, annotation, and verdict
      const exportRes = await fetch(`${base}/api/sessions/panel-test/export?format=md`);
      assert.equal(exportRes.status, 200);
      assert.match(exportRes.headers.get("content-disposition") ?? "", /attachment;/);
      const md = await exportRes.text();
      assert.match(md, /baton Review Report/);
      assert.match(md, /First note/);
      assert.match(md, /Verdict \(fixed/);
    } finally {
      await running.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
