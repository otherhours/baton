import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import {
  isOpenStatus,
  VALID_VERDICTS,
  type AnnotationResolution,
  type DiffFile,
  type PlanQuestion,
  type ReviewAnnotation,
  type ReviewSummary,
  type ReviewVerification,
  type VisualArtifact,
  type WalkthroughChange,
} from "./protocol.ts";

function normalizeVerification(raw: unknown): ReviewVerification[] {
  if (!Array.isArray(raw)) return [];
  const out: ReviewVerification[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const kind =
      obj.kind === "test" || obj.kind === "visual" || obj.kind === "live" || obj.kind === "manual"
        ? obj.kind
        : "manual";
    const status =
      obj.status === "pass" || obj.status === "fail" || obj.status === "pending" || obj.status === "skipped"
        ? obj.status
        : "pending";
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    if (!label) continue;
    out.push({
      kind,
      label,
      status,
      ref: typeof obj.ref === "string" && obj.ref.trim() ? obj.ref.trim() : undefined,
    });
  }
  return out;
}

function normalizeChanges(raw: unknown): WalkthroughChange[] {
  if (!Array.isArray(raw)) return [];
  const out: WalkthroughChange[] = [];
  raw.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    if (!title) return;
    const filesRaw = Array.isArray(obj.files) ? obj.files : [];
    const files = filesRaw
      .map((f) => {
        if (typeof f === "string" && f.trim()) return { path: f.trim() };
        if (f && typeof f === "object") {
          const fo = f as Record<string, unknown>;
          if (typeof fo.path === "string" && fo.path.trim()) {
            return {
              path: fo.path.trim(),
              lines: typeof fo.lines === "string" && fo.lines.trim() ? fo.lines.trim() : undefined,
            };
          }
        }
        return null;
      })
      .filter((x): x is { path: string; lines?: string } => x !== null);

    out.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `C${idx + 1}`,
      title,
      intent: typeof obj.intent === "string" ? obj.intent.trim() : "",
      files,
      verification: normalizeVerification(obj.verification),
      uncertainty:
        typeof obj.uncertainty === "string" && obj.uncertainty.trim()
          ? obj.uncertainty.trim()
          : undefined,
    });
  });
  return out;
}

export function normalizeSummary(raw: unknown): ReviewSummary {
  if (!raw || typeof raw !== "object") {
    throw new Error("Summary must be a JSON object with at least a `headline` or `changes` array.");
  }
  const obj = raw as Record<string, unknown>;
  const changes = normalizeChanges(obj.changes);
  const headline =
    typeof obj.headline === "string" && obj.headline.trim()
      ? obj.headline.trim()
      : changes[0]?.title ?? "Review round ready";
  const risks = Array.isArray(obj.risks)
    ? obj.risks.filter((r): r is string => typeof r === "string" && Boolean(r.trim())).map((r) => r.trim())
    : [];
  const nextAction =
    typeof obj.nextAction === "string" && obj.nextAction.trim()
      ? obj.nextAction.trim()
      : undefined;

  return {
    source: "agent",
    headline,
    changes,
    risks,
    nextAction,
  };
}

/**
 * Lightweight Markdown summary parser:
 * # Headline
 * ## Changes
 * ### Change title
 * Intent: ...
 * Files: src/a.ts:10-20, src/b.ts
 * Verify: [pass] test: npm test
 * Uncertainty: ...
 * ## Risks
 * - ...
 * ## Next action
 * ...
 */
export function parseSummaryMarkdown(markdown: string): ReviewSummary {
  const lines = markdown.split(/\r?\n/);
  let headline = "";
  let section: "" | "changes" | "risks" | "next" = "";
  const changes: WalkthroughChange[] = [];
  let currentChange: WalkthroughChange | null = null;
  const risks: string[] = [];
  const nextParts: string[] = [];

  const flushChange = () => {
    if (currentChange) {
      changes.push(currentChange);
      currentChange = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("# ") && !headline) {
      headline = line.slice(2).trim();
      continue;
    }
    if (line.startsWith("## ")) {
      flushChange();
      const h = line.slice(3).trim().toLowerCase();
      if (h.includes("change")) section = "changes";
      else if (h.includes("risk") || h.includes("caveat")) section = "risks";
      else if (h.includes("next")) section = "next";
      else section = "";
      continue;
    }
    if (section === "changes" && line.startsWith("### ")) {
      flushChange();
      currentChange = {
        id: `C${changes.length + 1}`,
        title: line.slice(4).trim(),
        intent: "",
        files: [],
        verification: [],
      };
      continue;
    }
    if (section === "changes" && currentChange) {
      if (line.toLowerCase().startsWith("intent:")) {
        currentChange.intent = line.slice(7).trim();
      } else if (line.toLowerCase().startsWith("files:")) {
        const items = line
          .slice(6)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        currentChange.files = items.map((entry) => {
          const m = entry.match(/^(.+?):(\d+(?:-\d+)?)$/);
          return m ? { path: m[1].trim(), lines: m[2] } : { path: entry };
        });
      } else if (line.toLowerCase().startsWith("verify:")) {
        const rest = line.slice(7).trim();
        const vm = rest.match(/^\[(pass|fail|pending|skipped)\]\s*(?:(test|visual|live|manual):\s*)?(.+)$/i);
        if (vm) {
          currentChange.verification.push({
            status: vm[1].toLowerCase() as ReviewVerification["status"],
            kind: (vm[2]?.toLowerCase() as ReviewVerification["kind"]) ?? "manual",
            label: vm[3].trim(),
          });
        } else {
          currentChange.verification.push({
            status: "pending",
            kind: "manual",
            label: rest,
          });
        }
      } else if (line.toLowerCase().startsWith("uncertainty:")) {
        currentChange.uncertainty = line.slice(12).trim();
      } else if (!currentChange.intent) {
        currentChange.intent = line;
      } else {
        currentChange.intent += ` ${line}`;
      }
      continue;
    }
    if (section === "risks") {
      risks.push(line.replace(/^[-*]\s+/, "").trim());
      continue;
    }
    if (section === "next") {
      nextParts.push(line.replace(/^[-*]\s+/, "").trim());
    }
  }
  flushChange();

  return {
    source: "agent",
    headline: headline || changes[0]?.title || "Review round ready",
    changes,
    risks,
    nextAction: nextParts.length > 0 ? nextParts.join(" ") : undefined,
  };
}

export function loadSummaryFile(repoRoot: string, summaryPath: string): ReviewSummary {
  const fullPath = resolve(repoRoot, summaryPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Summary file not found: ${summaryPath}`);
  }
  const raw = readFileSync(fullPath, "utf8");
  if (extname(fullPath).toLowerCase() === ".json") {
    return normalizeSummary(JSON.parse(raw));
  }
  return parseSummaryMarkdown(raw);
}

export function deriveSummaryFromDiff(
  diffFiles: DiffFile[],
  resolvedBaseRef: string | null,
  questions: PlanQuestion[],
  visual: VisualArtifact | null,
): ReviewSummary {
  const fileCount = diffFiles.length;
  const totalAdded = diffFiles.reduce(
    (sum, f) => sum + f.lines.filter((l) => l.kind === "add").length,
    0,
  );
  const totalRemoved = diffFiles.reduce(
    (sum, f) => sum + f.lines.filter((l) => l.kind === "del").length,
    0,
  );

  const changes: WalkthroughChange[] = diffFiles.slice(0, 12).map((file, idx) => {
    const adds = file.lines.filter((l) => l.kind === "add").length;
    const dels = file.lines.filter((l) => l.kind === "del").length;
    const statusLabel = file.status ? `${file.status} ` : "";
    const detail = file.binary
      ? "Binary file changed."
      : `+${adds} / -${dels} lines across ${file.lines.filter((l) => l.kind === "hunk").length} hunk(s).`;
    return {
      id: `D${idx + 1}`,
      title: `${statusLabel}${file.path}`.trim(),
      intent: detail,
      files: [{ path: file.path }],
      verification: [],
    };
  });

  if (fileCount > 12) {
    changes.push({
      id: "D13",
      title: `${fileCount - 12} additional changed file(s)`,
      intent: "Open the Diff tab to inspect the full file list.",
      files: diffFiles.slice(12).map((f) => ({ path: f.path })),
      verification: [],
    });
  }

  const headline =
    fileCount === 0
      ? `No code changes detected${resolvedBaseRef ? ` vs ${resolvedBaseRef}` : ""}.`
      : `${fileCount} file${fileCount === 1 ? "" : "s"} changed (+${totalAdded} / -${totalRemoved})${resolvedBaseRef ? ` vs ${resolvedBaseRef}` : ""}.`;

  const risks: string[] = [];
  if (fileCount === 0 && !visual && questions.length === 0) {
    risks.push("Pass --summary, --plan, --before/--after, or --url to give this round more context.");
  }

  const nextParts: string[] = [];
  if (visual?.appUrl) nextParts.push("inspect the live app");
  else if (visual?.beforeUrl || visual?.afterUrl) nextParts.push("check the visual comparison");
  if (questions.length > 0) nextParts.push(`answer ${questions.length} open question(s)`);
  if (fileCount > 0) nextParts.push("confirm the changed files");

  return {
    source: "derived",
    headline,
    changes,
    risks,
    nextAction:
      nextParts.length > 0
        ? `Derived summary (no --summary provided). Suggested check: ${nextParts.join(", ")}.`
        : undefined,
  };
}

export interface ResolutionInput {
  annotationId: string;
  verdict: AnnotationResolution["verdict"];
  explanation: string;
  evidence?: AnnotationResolution["evidence"];
}

export function normalizeResolutions(raw: unknown): ResolutionInput[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { resolutions?: unknown }).resolutions)
      ? (raw as { resolutions: unknown[] }).resolutions
      : null;
  if (!list) {
    throw new Error("Resolutions payload must be an array or `{ resolutions: [...] }`.");
  }
  const out: ResolutionInput[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const annotationId = typeof obj.annotationId === "string" ? obj.annotationId.trim() : "";
    const verdict = typeof obj.verdict === "string" ? obj.verdict.trim() : "";
    const explanation = typeof obj.explanation === "string" ? obj.explanation.trim() : "";
    if (!annotationId || !VALID_VERDICTS.has(verdict as AnnotationResolution["verdict"]) || !explanation) {
      throw new Error(
        `Invalid resolution entry: requires annotationId, verdict (fixed|disputed|deferred|question), and explanation.`,
      );
    }
    let evidence: AnnotationResolution["evidence"] | undefined;
    if (obj.evidence && typeof obj.evidence === "object") {
      const ev = obj.evidence as Record<string, unknown>;
      const kind =
        ev.kind === "diff" || ev.kind === "command" || ev.kind === "dom" || ev.kind === "visual"
          ? ev.kind
          : "diff";
      if (typeof ev.ref === "string" && ev.ref.trim()) {
        evidence = {
          kind,
          ref: ev.ref.trim(),
          note: typeof ev.note === "string" && ev.note.trim() ? ev.note.trim() : undefined,
        };
      }
    }
    out.push({
      annotationId,
      verdict: verdict as AnnotationResolution["verdict"],
      explanation,
      evidence,
    });
  }
  return out;
}

export function loadResolutionsFile(repoRoot: string, resolutionsPath: string): ResolutionInput[] {
  const fullPath = resolve(repoRoot, resolutionsPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Resolutions file not found: ${resolutionsPath}`);
  }
  const raw = JSON.parse(readFileSync(fullPath, "utf8"));
  return normalizeResolutions(raw);
}

export function findMissingResolutionIds(
  annotations: ReviewAnnotation[],
  currentRound: number,
  providedIds: Set<string>,
): string[] {
  return annotations
    .filter((a) => a.roundCreated < currentRound && isOpenStatus(a.status) && !providedIds.has(a.id))
    .map((a) => a.id);
}
