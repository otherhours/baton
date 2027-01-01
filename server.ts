import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startReviewServer } from "./src/server.ts";

export { startReviewServer } from "./src/server.ts";
export type { RunningReviewServer, ServerOptions } from "./src/server.ts";

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const readFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
      return args[idx + 1];
    }
    return undefined;
  };
  const running = await startReviewServer({
    port: Number.parseInt(readFlag("--port") ?? "4310", 10),
    dataDir: readFlag("--data-dir"),
    repoRoot: readFlag("--repo"),
    planPath: readFlag("--plan") ?? null,
    diagramPath: readFlag("--diagram") ?? null,
    baseRef: readFlag("--base"),
    beforePath: readFlag("--before"),
    afterPath: readFlag("--after"),
    appUrl: readFlag("--url"),
    insecureLocalhost: args.includes("--insecure-localhost"),
    summaryPath: readFlag("--summary"),
    resolutionsPath: readFlag("--resolutions"),
    sessionId: readFlag("--session"),
    once: false,
  });
  const snap = await running.getSnapshot();
  console.log(`baton server listening at ${running.url}/s/${encodeURIComponent(running.defaultSessionId)}`);
  console.log(
    `Session: ${snap.sessionId} | Round: ${snap.roundNumber} | Base: ${snap.resolvedBaseRef ?? snap.baseRef} | Diff files: ${snap.diffFiles.length}`,
  );
}
