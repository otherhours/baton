import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ReviewDecision, ReviewSessionSnapshot } from "../src/protocol.ts";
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

describe("diffy server v2", () => {
  it("enforces token/Origin auth, supports 2-round delta + verdicts, and isolates concurrent repos", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "diffy-data-"));
    const repoA = makeTempGitRepo("diffy-repo-a-");
    const repoB = makeTempGitRepo("diffy-repo-b-");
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
        "x-diffy-token": running.token,
      };

      // Health never exposes token
      const health = await (await fetch(`${base}/api/health`)).json() as Record<string, unknown>;
      assert.equal(health.app, "diffy");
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
      assert.equal(
        snap2.deltaFromPrevious.filesChangedSinceLastRound.find((f) => f.path === "app.ts")?.status,
        "modified",
      );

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

      // Check CLI --help and traversal rejection
      const help = spawnSync(process.execPath, [join(rootDir, "diffy.ts"), "--help"], {
        encoding: "utf8",
      });
      assert.equal(help.status, 0);
      assert.match(help.stdout, /--resolutions/);

      const bad = spawnSync(
        process.execPath,
        [join(rootDir, "diffy.ts"), "--session", "../evil"],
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
});
