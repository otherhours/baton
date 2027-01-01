import type {
  DiffFile,
  DiffLine,
  ParseWarning,
  PlanQuestion,
  PlanSegment,
  QuestionChoice,
  QuestionImage,
  QuestionKind,
} from "./protocol.ts";

export type { PlanSegment };

export interface ParsedPlan {
  questions: PlanQuestion[];
  segments: PlanSegment[];
  warnings: ParseWarning[];
}

const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

function extractImages(text: string): { cleaned: string; images: QuestionImage[] } {
  const images: QuestionImage[] = [];
  const cleaned = text
    .replace(IMAGE_RE, (_full, alt: string, src: string) => {
      images.push({ alt: alt.trim(), src: src.trim() });
      return "";
    })
    .replace(/\s{2,}/g, " ")
    .trim();
  return { cleaned, images };
}

function parseQuestionHeaderKind(line: string): QuestionKind | null {
  if (line === ":::question") return "single";
  if (line === ":::question-multi") return "multi";
  if (line === ":::question-text") return "text";
  return null;
}

export function parsePlan(markdown: string): ParsedPlan {
  const lines = markdown.split(/\r?\n/);
  const questions: PlanQuestion[] = [];
  const segments: PlanSegment[] = [];
  const warnings: ParseWarning[] = [];

  let i = 0;
  let counter = 0;
  let mdBuffer: string[] = [];
  let mdStartLine = 1;
  let activeFence: { char: "`" | "~"; len: number } | null = null;

  const flushMarkdown = () => {
    const content = mdBuffer.join("\n");
    if (content.trim()) {
      segments.push({ type: "markdown", content, startLine: mdStartLine });
    }
    mdBuffer = [];
  };

  while (i < lines.length) {
    const rawLine = lines[i];
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0] as "`" | "~";
      const rest = fenceMatch[2] ?? "";
      if (!activeFence) {
        activeFence = { char, len: marker.length };
      } else if (char === activeFence.char && marker.length >= activeFence.len && !rest.trim()) {
        activeFence = null;
      }
      if (mdBuffer.length === 0) mdStartLine = i + 1;
      mdBuffer.push(rawLine);
      i += 1;
      continue;
    }

    if (activeFence) {
      if (mdBuffer.length === 0) mdStartLine = i + 1;
      mdBuffer.push(rawLine);
      i += 1;
      continue;
    }

    const trimmed = rawLine.trim();
    const headerKind = parseQuestionHeaderKind(trimmed);
    if (!headerKind) {
      if (mdBuffer.length === 0) mdStartLine = i + 1;
      mdBuffer.push(rawLine);
      i += 1;
      continue;
    }

    flushMarkdown();
    const startLine = i + 1;
    i += 1;
    const blockLines: string[] = [];
    let closed = false;

    while (i < lines.length) {
      if (lines[i].trim() === ":::") {
        closed = true;
        i += 1;
        break;
      }
      // Guard against an unclosed block swallowing the next question block.
      if (parseQuestionHeaderKind(lines[i].trim())) {
        break;
      }
      blockLines.push(lines[i]);
      i += 1;
    }

    if (!closed) {
      warnings.push({
        line: startLine,
        message: `Unclosed ${trimmed} block starting at line ${startLine}.`,
      });
    }

    const nonEmpty = blockLines.map((l) => l.trim()).filter(Boolean);
    if (nonEmpty.length === 0) {
      warnings.push({
        line: startLine,
        message: `Empty ${trimmed} block starting at line ${startLine}.`,
      });
      continue;
    }

    counter += 1;
    const prompt = nonEmpty[0];
    const contextParts: string[] = [];
    const contextImages: QuestionImage[] = [];
    const choices: QuestionChoice[] = [];
    const defaultSelected: string[] = [];
    let recommendedRaw: string | undefined;

    for (const entry of nonEmpty.slice(1)) {
      if (entry.startsWith("Recommended:")) {
        recommendedRaw = entry.slice("Recommended:".length).trim();
        continue;
      }

      const choiceMatch = entry.match(/^-\s+\[([ xX])\]\s+(.+)$/);
      if (choiceMatch) {
        const checked = choiceMatch[1].toLowerCase() === "x";
        const { cleaned, images } = extractImages(choiceMatch[2].trim());
        const dashIndex = cleaned.indexOf(" — ");
        const label = (dashIndex !== -1 ? cleaned.slice(0, dashIndex) : cleaned).trim();
        const detail = dashIndex !== -1 ? cleaned.slice(dashIndex + 3).trim() : undefined;
        choices.push({
          label,
          detail,
          recommended: false,
          checked,
          images: images.length > 0 ? images : undefined,
        });
        if (checked) defaultSelected.push(label);
        continue;
      }

      const { cleaned, images } = extractImages(entry);
      if (images.length > 0) contextImages.push(...images);
      if (cleaned) contextParts.push(cleaned);
    }

    const kind: QuestionKind =
      headerKind === "text" || choices.length === 0 ? "text" : headerKind;

    const recommendedLabels: string[] = [];
    if (recommendedRaw) {
      if (kind === "multi") {
        // Match comma-and-"and"-separated lists against choice labels when possible.
        const candidateParts = recommendedRaw
          .split(/\s*,\s*|\s+and\s+/)
          .map((s) => s.trim())
          .filter(Boolean);
        for (const choice of choices) {
          if (candidateParts.includes(choice.label)) {
            choice.recommended = true;
            recommendedLabels.push(choice.label);
          }
        }
        if (recommendedLabels.length === 0) {
          recommendedLabels.push(recommendedRaw);
        }
      } else {
        recommendedLabels.push(recommendedRaw);
        for (const choice of choices) {
          if (choice.label === recommendedRaw) {
            choice.recommended = true;
          }
        }
      }
    }

    const question: PlanQuestion = {
      id: `Q${counter}`,
      kind,
      line: startLine,
      prompt,
      context: contextParts.join(" "),
      images: contextImages,
      choices,
      recommendedLabel: recommendedRaw,
      recommendedLabels,
      settled: defaultSelected.length > 0,
      defaultSelected,
    };

    questions.push(question);
    segments.push({ type: "question", question });
  }

  flushMarkdown();
  return { questions, segments, warnings };
}

export function parsePlanQuestions(markdown: string): PlanQuestion[] {
  return parsePlan(markdown).questions;
}

export function parseUnifiedDiff(diffText: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) {
      const match = raw.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/);
      current = {
        path: match ? match[2] : raw.slice(11),
        oldPath: match && match[1] !== match[2] ? match[1] : undefined,
        status: "modified",
        lines: [],
      };
      files.push(current);
      continue;
    }

    if (!current) continue;

    if (raw.startsWith("new file mode")) {
      current.status = "added";
      continue;
    }
    if (raw.startsWith("deleted file mode")) {
      current.status = "deleted";
      continue;
    }
    if (raw.startsWith("rename from ")) {
      current.oldPath = raw.slice("rename from ".length).trim();
      current.renamed = true;
      current.status = "renamed";
      continue;
    }
    if (raw.startsWith("rename to ")) {
      current.path = raw.slice("rename to ".length).trim();
      current.renamed = true;
      current.status = "renamed";
      continue;
    }
    if (raw.startsWith("Binary files ") && raw.endsWith(" differ")) {
      current.binary = true;
      current.lines.push({ kind: "hunk", text: raw });
      continue;
    }
    if (
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("similarity index ") ||
      raw.startsWith("dissimilarity index ") ||
      raw.startsWith("\\ No newline at end of file")
    ) {
      continue;
    }

    if (raw.startsWith("@@")) {
      const match = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldLine = match ? Number.parseInt(match[1], 10) : 0;
      newLine = match ? Number.parseInt(match[2], 10) : 0;
      current.lines.push({ kind: "hunk", text: raw });
      continue;
    }

    if (raw.startsWith("+")) {
      const line: DiffLine = {
        kind: "add",
        newLine,
        text: raw.slice(1),
      };
      newLine += 1;
      current.lines.push(line);
      continue;
    }

    if (raw.startsWith("-")) {
      const line: DiffLine = {
        kind: "del",
        oldLine,
        text: raw.slice(1),
      };
      oldLine += 1;
      current.lines.push(line);
      continue;
    }

    if (raw.startsWith(" ") || raw === "") {
      if (current.lines.length === 0) continue;
      if (raw === "") continue;
      const line: DiffLine = {
        kind: "context",
        oldLine,
        newLine,
        text: raw.slice(1),
      };
      oldLine += 1;
      newLine += 1;
      current.lines.push(line);
    }
  }

  return files;
}
