import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseUnifiedDiff } from "./parsePlan.ts";
import type {
  DiffFile,
  RoundDeltaLine,
  RoundFileDelta,
  RoundFileDeltaPreview,
} from "./protocol.ts";

const execFileAsync = promisify(execFile);

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface LoadedDiff {
  resolvedBaseRef: string | null;
  diffFallbackReason?: string;
  diffError?: string;
  untrackedTruncated?: boolean;
  files: DiffFile[];
  rawPatch: string;
  patchHash: string;
}

export async function runGit(repoRoot: string, args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 25 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr:
        typeof e.stderr === "string"
          ? e.stderr
          : typeof e.message === "string"
            ? e.message
            : "",
    };
  }
}

export async function refExists(repoRoot: string, ref: string): Promise<boolean> {
  const res = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return res.ok;
}

export async function resolveDefaultBaseRef(repoRoot: string): Promise<string | null> {
  const branch = await runGit(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const currentBranch = branch.ok ? branch.stdout.trim() : "";
  const originHead = await runGit(repoRoot, [
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  const remoteCandidates: string[] = [];
  if (originHead.ok && originHead.stdout.trim()) {
    remoteCandidates.push(originHead.stdout.trim());
  }
  remoteCandidates.push("origin/main", "origin/master", "upstream/main", "upstream/master");

  const candidates: string[] =
    currentBranch === "main" || currentBranch === "master"
      ? [...remoteCandidates, "main", "master", "HEAD"]
      : ["main", "master", ...remoteCandidates, "HEAD"];

  for (const candidate of candidates) {
    if (await refExists(repoRoot, candidate)) return candidate;
  }
  return null;
}

function isLikelyBinaryFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (st.size === 0) return false;
    const probeLen = Math.min(st.size, 8192);
    const buf = Buffer.alloc(probeLen);
    const fd = openSync(filePath, "r");
    try {
      readSync(fd, buf, 0, probeLen, 0);
    } finally {
      closeSync(fd);
    }
    return buf.includes(0);
  } catch {
    return false;
  }
}

export async function collectUntrackedDiffs(
  repoRoot: string,
): Promise<{ chunks: string[]; truncated: boolean }> {
  const chunks: string[] = [];
  const untracked = await runGit(repoRoot, [
    "-c",
    "core.quotepath=false",
    "ls-files",
    "--others",
    "--exclude-standard",
  ]);
  if (!untracked.ok) return { chunks, truncated: false };

  const allFiles = untracked.stdout.split(/\r?\n/).filter(Boolean);
  const truncated = allFiles.length > 200;
  const files = allFiles.slice(0, 200);
  for (const file of files) {
    const fullPath = join(repoRoot, file);
    if (isLikelyBinaryFile(fullPath)) {
      chunks.push(
        `diff --git a/${file} b/${file}\nnew file mode 100644\nBinary files /dev/null and b/${file} differ\n`,
      );
      continue;
    }
    const patch = await runGit(repoRoot, [
      "-c",
      "core.quotepath=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-index",
      "--unified=3",
      "--",
      "/dev/null",
      file,
    ]);
    // `git diff --no-index` exits 1 when differences exist, while writing the patch to stdout.
    if (patch.stdout.trim()) chunks.push(patch.stdout);
  }
  return { chunks, truncated };
}

async function diffAgainst(
  repoRoot: string,
  ref: string,
): Promise<{ files: DiffFile[]; rawPatch: string; untrackedTruncated: boolean; error?: string }> {
  const chunks: string[] = [];
  const tracked = await runGit(repoRoot, [
    "-c",
    "core.quotepath=false",
    "diff",
    "--find-renames",
    "--no-color",
    "--no-ext-diff",
    "--unified=3",
    ref,
  ]);
  if (!tracked.ok && !tracked.stdout.trim()) {
    return {
      files: [],
      rawPatch: "",
      untrackedTruncated: false,
      error: tracked.stderr.trim() || `git diff failed against "${ref}".`,
    };
  }
  if (tracked.stdout.trim()) chunks.push(tracked.stdout);
  const untracked = await collectUntrackedDiffs(repoRoot);
  chunks.push(...untracked.chunks);
  const rawPatch = chunks.join("\n");
  return {
    files: parseUnifiedDiff(rawPatch),
    rawPatch,
    untrackedTruncated: untracked.truncated,
  };
}

export function hashPatch(patch: string): string {
  return createHash("sha256").update(patch).digest("hex");
}

export async function loadDiff(
  repoRoot: string,
  explicitBaseRef?: string,
): Promise<LoadedDiff> {
  const insideRepo = await runGit(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!insideRepo.ok) {
    return {
      resolvedBaseRef: null,
      diffError: `Not a git repository: ${repoRoot}`,
      files: [],
      rawPatch: "",
      patchHash: hashPatch(""),
    };
  }

  if (explicitBaseRef) {
    if (!(await refExists(repoRoot, explicitBaseRef))) {
      return {
        resolvedBaseRef: null,
        diffError: `Base ref "${explicitBaseRef}" could not be resolved in this git repository.`,
        files: [],
        rawPatch: "",
        patchHash: hashPatch(""),
      };
    }
    const result = await diffAgainst(repoRoot, explicitBaseRef);
    return {
      resolvedBaseRef: explicitBaseRef,
      diffError: result.error,
      untrackedTruncated: result.untrackedTruncated,
      files: result.files,
      rawPatch: result.rawPatch,
      patchHash: hashPatch(result.rawPatch),
    };
  }

  const defaultRef = await resolveDefaultBaseRef(repoRoot);
  if (!defaultRef) {
    const chunks: string[] = [];
    const staged = await runGit(repoRoot, [
      "-c",
      "core.quotepath=false",
      "diff",
      "--cached",
      "--find-renames",
      "--no-color",
      "--no-ext-diff",
      "--unified=3",
    ]);
    const unstaged = await runGit(repoRoot, [
      "-c",
      "core.quotepath=false",
      "diff",
      "--find-renames",
      "--no-color",
      "--no-ext-diff",
      "--unified=3",
    ]);
    if (staged.stdout.trim()) chunks.push(staged.stdout);
    if (unstaged.stdout.trim()) chunks.push(unstaged.stdout);
    const untracked = await collectUntrackedDiffs(repoRoot);
    chunks.push(...untracked.chunks);
    const rawPatch = chunks.join("\n");
    return {
      resolvedBaseRef: null,
      diffFallbackReason:
        "Repository has no commits yet; showing staged, unstaged, and untracked changes.",
      untrackedTruncated: untracked.truncated,
      files: parseUnifiedDiff(rawPatch),
      rawPatch,
      patchHash: hashPatch(rawPatch),
    };
  }

  const primary = await diffAgainst(repoRoot, defaultRef);
  if (primary.files.length > 0 || primary.error) {
    return {
      resolvedBaseRef: defaultRef,
      diffError: primary.error,
      untrackedTruncated: primary.untrackedTruncated,
      files: primary.files,
      rawPatch: primary.rawPatch,
      patchHash: hashPatch(primary.rawPatch),
    };
  }

  if (await refExists(repoRoot, "HEAD~1")) {
    const fallback = await diffAgainst(repoRoot, "HEAD~1");
    if (fallback.files.length > 0) {
      return {
        resolvedBaseRef: "HEAD~1",
        diffFallbackReason: `No changes vs ${defaultRef}; showing latest commit (HEAD~1 to working tree).`,
        untrackedTruncated: fallback.untrackedTruncated,
        files: fallback.files,
        rawPatch: fallback.rawPatch,
        patchHash: hashPatch(fallback.rawPatch),
      };
    }
  }

  return {
    resolvedBaseRef: defaultRef,
    files: [],
    rawPatch: "",
    patchHash: hashPatch(""),
  };
}

function serializeFileLines(file: DiffFile): string[] {
  return file.lines
    .filter((line) => line.kind === "add" || line.kind === "del")
    .map((line) => (line.kind === "add" ? `+${line.text}` : `-${line.text}`));
}

function multisetLineDelta(prevLines: string[], currLines: string[]): {
  added: string[];
  removed: string[];
} {
  const counts = new Map<string, number>();
  for (const line of prevLines) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const line of currLines) {
    const c = counts.get(line) ?? 0;
    if (c > 0) {
      counts.set(line, c - 1);
    } else {
      added.push(line);
    }
  }
  const removed: string[] = [];
  for (const [line, c] of counts.entries()) {
    for (let i = 0; i < c; i += 1) {
      removed.push(line);
    }
  }
  return { added, removed };
}

/**
 * Compares the previous round's saved unified patch against the current diffFiles
 * without writing anything into the target repository's `.git/` directory.
 */
export function computeRoundFileDeltas(
  prevPatchText: string,
  currentFiles: DiffFile[],
): RoundFileDelta[] {
  const prevFiles = parseUnifiedDiff(prevPatchText);
  const prevMap = new Map(prevFiles.map((f) => [f.path, serializeFileLines(f)]));
  const currMap = new Map(currentFiles.map((f) => [f.path, serializeFileLines(f)]));
  const allPaths = [...new Set([...prevMap.keys(), ...currMap.keys()])].sort();

  const deltas: RoundFileDelta[] = [];

  for (const path of allPaths) {
    const prev = prevMap.get(path);
    const curr = currMap.get(path);
    if (!prev && curr) {
      deltas.push({
        path,
        status: "added",
        addedLines: curr.filter((l) => l.startsWith("+")).length,
        removedLines: curr.filter((l) => l.startsWith("-")).length,
      });
      continue;
    }
    if (prev && !curr) {
      deltas.push({
        path,
        status: "removed",
        addedLines: 0,
        removedLines: prev.length,
      });
      continue;
    }
    const prevLines = prev ?? [];
    const currLines = curr ?? [];
    if (prevLines.join("\n") === currLines.join("\n")) {
      deltas.push({
        path,
        status: "unchanged",
        addedLines: 0,
        removedLines: 0,
      });
      continue;
    }
    const { added, removed } = multisetLineDelta(prevLines, currLines);
    deltas.push({
      path,
      status: "modified",
      addedLines: added.length,
      removedLines: removed.length,
    });
  }

  return deltas;
}

export type { RoundFileDeltaPreview };

const MAX_DELTA_PREVIEW_LINES = 120;

/**
 * Builds clean, ordered round-over-round diff lines with true visual polarity:
 * - `+` in curr (not in prev)  => added line (`add`)
 * - `-` in curr (not in prev)  => deleted base line (`del`)
 * - `+` in prev (not in curr)  => removed R(n-1) addition (`del`)
 * - `-` in prev (not in curr)  => restored base line (`add`)
 */
function buildSemanticDeltaLines(
  prevFile: DiffFile | undefined,
  currFile: DiffFile | undefined,
  fromRoundLabel = "previous round",
): {
  deltaLines: RoundDeltaLine[];
  deltaTruncated: boolean;
  deltaAddedLines: number;
  deltaRemovedLines: number;
} {
  if (!prevFile && currFile) {
    const raw: RoundDeltaLine[] = currFile.lines.map((line) => ({
      kind: line.kind === "hunk" ? "hunk" : line.kind,
      text: line.text,
      oldLine: line.oldLine,
      newLine: line.newLine,
    }));
    return {
      deltaLines: raw.slice(0, MAX_DELTA_PREVIEW_LINES),
      deltaTruncated: raw.length > MAX_DELTA_PREVIEW_LINES,
      deltaAddedLines: currFile.lines.filter((l) => l.kind === "add").length,
      deltaRemovedLines: currFile.lines.filter((l) => l.kind === "del").length,
    };
  }

  if (prevFile && !currFile) {
    const raw: RoundDeltaLine[] = [
      { kind: "hunk", text: `Removed from diff since ${fromRoundLabel}.` },
      ...prevFile.lines
        .filter((l) => l.kind === "add" || l.kind === "del")
        .map((l): RoundDeltaLine => ({
          kind: l.kind === "add" ? "del" : "add",
          text: l.text,
          oldLine: l.oldLine,
          newLine: l.newLine,
          note: l.kind === "del" ? "restored" : undefined,
        })),
    ];
    const deltaAddedLines = raw.filter((l) => l.kind === "add").length;
    const deltaRemovedLines = raw.filter((l) => l.kind === "del").length;
    return {
      deltaLines: raw.slice(0, MAX_DELTA_PREVIEW_LINES),
      deltaTruncated: raw.length > MAX_DELTA_PREVIEW_LINES,
      deltaAddedLines,
      deltaRemovedLines,
    };
  }

  const prevCounts = new Map<string, number>();
  for (const s of serializeFileLines(prevFile!)) {
    prevCounts.set(s, (prevCounts.get(s) ?? 0) + 1);
  }
  const currCounts = new Map<string, number>();
  for (const s of serializeFileLines(currFile!)) {
    currCounts.set(s, (currCounts.get(s) ?? 0) + 1);
  }

  const remainingPrev = new Map(prevCounts);
  const currNewLines: RoundDeltaLine[] = [];
  for (const line of currFile!.lines) {
    if (line.kind !== "add" && line.kind !== "del") continue;
    const key = line.kind === "add" ? `+${line.text}` : `-${line.text}`;
    const c = remainingPrev.get(key) ?? 0;
    if (c > 0) {
      remainingPrev.set(key, c - 1);
      continue;
    }
    currNewLines.push({
      kind: line.kind,
      text: line.text,
      oldLine: line.oldLine,
      newLine: line.newLine,
    });
  }

  const remainingCurr = new Map(currCounts);
  const prevRemovedLines: RoundDeltaLine[] = [];
  for (const line of prevFile!.lines) {
    if (line.kind !== "add" && line.kind !== "del") continue;
    const key = line.kind === "add" ? `+${line.text}` : `-${line.text}`;
    const c = remainingCurr.get(key) ?? 0;
    if (c > 0) {
      remainingCurr.set(key, c - 1);
      continue;
    }
    prevRemovedLines.push({
      kind: line.kind === "add" ? "del" : "add",
      text: line.text,
      oldLine: line.oldLine,
      newLine: line.newLine,
      note: line.kind === "del" ? "restored" : `from ${fromRoundLabel}`,
    });
  }

  // Interleave replaced lines cleanly when both sides changed at once
  const combined: RoundDeltaLine[] = [];
  if (prevRemovedLines.length > 0 && currNewLines.length > 0) {
    combined.push({ kind: "hunk", text: `Changed since ${fromRoundLabel}` });
  }
  if (
    prevRemovedLines.length === 1 &&
    currNewLines.length === 1 &&
    prevRemovedLines[0].kind === "del" &&
    currNewLines[0].kind === "add"
  ) {
    combined.push(prevRemovedLines[0], currNewLines[0]);
  } else {
    if (prevRemovedLines.length > 0) {
      if (currNewLines.length > 0) {
        combined.push({ kind: "hunk", text: `Removed or reverted from ${fromRoundLabel}` });
      }
      combined.push(...prevRemovedLines);
    }
    if (currNewLines.length > 0) {
      if (prevRemovedLines.length > 0) {
        combined.push({ kind: "hunk", text: "New or updated in current round" });
      }
      combined.push(...currNewLines);
    }
  }

  if (combined.length === 0) {
    return {
      deltaLines: [{ kind: "hunk", text: "Lines reordered (same additions/removals)." }],
      deltaTruncated: false,
      deltaAddedLines: 0,
      deltaRemovedLines: 0,
    };
  }

  const deltaAddedLines =
    prevRemovedLines.filter((l) => l.kind === "add").length +
    currNewLines.filter((l) => l.kind === "add").length;
  const deltaRemovedLines =
    prevRemovedLines.filter((l) => l.kind === "del").length +
    currNewLines.filter((l) => l.kind === "del").length;

  return {
    deltaLines: combined.slice(0, MAX_DELTA_PREVIEW_LINES),
    deltaTruncated: combined.length > MAX_DELTA_PREVIEW_LINES,
    deltaAddedLines,
    deltaRemovedLines,
  };
}

export function computeRoundFileDeltaPreviews(
  prevPatchText: string,
  currentFiles: DiffFile[],
): RoundFileDeltaPreview[] {
  const prevFiles = parseUnifiedDiff(prevPatchText);
  const prevFileMap = new Map(prevFiles.map((f) => [f.path, f]));
  const currFileMap = new Map(currentFiles.map((f) => [f.path, f]));
  const prevMap = new Map(prevFiles.map((f) => [f.path, serializeFileLines(f)]));
  const currMap = new Map(currentFiles.map((f) => [f.path, serializeFileLines(f)]));
  const allPaths = [...new Set([...prevMap.keys(), ...currMap.keys()])].sort();

  const deltas: RoundFileDeltaPreview[] = [];

  for (const path of allPaths) {
    const prev = prevMap.get(path);
    const curr = currMap.get(path);
    const prevFile = prevFileMap.get(path);
    const currFile = currFileMap.get(path);
    if (!prev && curr) {
      const semantic = buildSemanticDeltaLines(undefined, currFile);
      deltas.push({
        path,
        status: "added",
        addedLines: curr.filter((l) => l.startsWith("+")).length,
        removedLines: curr.filter((l) => l.startsWith("-")).length,
        patchDelta: curr.slice(0, 60).join("\n"),
        ...semantic,
      });
      continue;
    }
    if (prev && !curr) {
      const semantic = buildSemanticDeltaLines(prevFile, undefined);
      deltas.push({
        path,
        status: "removed",
        addedLines: 0,
        removedLines: prev.length,
        patchDelta: "Removed from diff since previous round.",
        ...semantic,
      });
      continue;
    }
    const prevLines = prev ?? [];
    const currLines = curr ?? [];
    if (prevLines.join("\n") === currLines.join("\n")) {
      deltas.push({
        path,
        status: "unchanged",
        addedLines: 0,
        removedLines: 0,
        patchDelta: "",
        deltaLines: [],
        deltaTruncated: false,
        deltaAddedLines: 0,
        deltaRemovedLines: 0,
      });
      continue;
    }
    const { added, removed } = multisetLineDelta(prevLines, currLines);
    const semantic = buildSemanticDeltaLines(prevFile, currFile);
    const previewLines =
      added.length === 0 && removed.length === 0
        ? ["Lines reordered (same additions/removals)."]
        : [
            ...removed.slice(0, 20).map((l) => `removed: ${l}`),
            ...added.slice(0, 20).map((l) => `added: ${l}`),
          ];
    deltas.push({
      path,
      status: "modified",
      addedLines: added.length,
      removedLines: removed.length,
      patchDelta: previewLines.join("\n"),
      ...semantic,
    });
  }

  return deltas;
}
