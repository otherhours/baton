import type { DiffFile, DiffLine, PlanQuestion, QuestionChoice } from "./protocol.ts";

export function parsePlanQuestions(markdown: string): PlanQuestion[] {
  const lines = markdown.split(/\r?\n/);
  const questions: PlanQuestion[] = [];

  let i = 0;
  let counter = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line.startsWith(":::question")) {
      i += 1;
      continue;
    }

    const startLine = i + 1;
    i += 1;
    const blockLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== ":::") {
      blockLines.push(lines[i]);
      i += 1;
    }
    i += 1; // skip closing :::

    const nonEmpty = blockLines.map((l) => l.trim()).filter(Boolean);
    if (nonEmpty.length === 0) continue;

    counter += 1;
    const prompt = nonEmpty[0];
    const contextParts: string[] = [];
    const choices: QuestionChoice[] = [];
    let recommendedLabel: string | undefined;

    for (const entry of nonEmpty.slice(1)) {
      if (entry.startsWith("Recommended:")) {
        recommendedLabel = entry.slice("Recommended:".length).trim();
        continue;
      }

      const choiceMatch = entry.match(/^-\s+\[[ xX]\]\s+(.+)$/);
      if (choiceMatch) {
        const raw = choiceMatch[1].trim();
        const dashIndex = raw.indexOf(" — ");
        if (dashIndex !== -1) {
          choices.push({
            label: raw.slice(0, dashIndex).trim(),
            detail: raw.slice(dashIndex + 3).trim(),
            recommended: false,
          });
        } else {
          choices.push({ label: raw, recommended: false });
        }
        continue;
      }

      contextParts.push(entry);
    }

    if (recommendedLabel) {
      for (const choice of choices) {
        if (choice.label === recommendedLabel) {
          choice.recommended = true;
        }
      }
    }

    questions.push({
      id: `Q${counter}`,
      line: startLine,
      prompt,
      context: contextParts.join(" "),
      choices,
      recommendedLabel,
    });
  }

  return questions;
}

export function parseUnifiedDiff(diffText: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) {
      const match = raw.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/);
      current = { path: match ? match[2] : raw.slice(11), lines: [] };
      files.push(current);
      continue;
    }

    if (!current) continue;

    if (
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("new file mode") ||
      raw.startsWith("deleted file mode")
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
      const line: DiffLine = {
        kind: "context",
        oldLine,
        newLine,
        text: raw.startsWith(" ") ? raw.slice(1) : "",
      };
      oldLine += 1;
      newLine += 1;
      current.lines.push(line);
    }
  }

  return files;
}
