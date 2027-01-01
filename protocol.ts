export type ReviewSurface = "diff" | "plan" | "diagram" | "dom";

export type DecisionKind = "approved" | "annotated" | "dismissed";

export type SessionPhase = "reviewing" | "working" | "approved" | "dismissed";

export interface ReviewAnnotation {
  id: string;
  surface: ReviewSurface;
  target: string;
  anchor: string;
  side?: "old" | "new";
  xPct?: number;
  yPct?: number;
  comment: string;
  source: "ide-adapter" | "webview" | "agent";
  createdAt: string;
}

export interface VisualArtifact {
  label: string;
  beforeUrl?: string;
  afterUrl?: string;
  appUrl?: string;
}

export interface QuestionChoice {
  label: string;
  detail?: string;
  recommended: boolean;
}

export interface PlanQuestion {
  id: string;
  line: number;
  prompt: string;
  context: string;
  choices: QuestionChoice[];
  recommendedLabel?: string;
}

export interface ReviewAnswer {
  questionId: string;
  selected: string[];
  note?: string;
  updatedAt: string;
}

export interface DiffLine {
  kind: "context" | "add" | "del" | "hunk";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface DiffFile {
  path: string;
  lines: DiffLine[];
}

export interface ReviewDraft {
  sessionId: string;
  annotations: ReviewAnnotation[];
  answers: Record<string, ReviewAnswer>;
  notes: string;
}

export interface ReviewDecision {
  sessionId: string;
  decision: DecisionKind;
  notes?: string;
  annotations: ReviewAnnotation[];
  answers: ReviewAnswer[];
  agentPrompt: string;
  submittedAt: string;
}

export interface ReviewSessionSnapshot {
  sessionId: string;
  repoRoot: string;
  planPath: string;
  planMarkdown: string;
  questions: PlanQuestion[];
  baseRef: string;
  resolvedBaseRef: string | null;
  diffFallbackReason?: string;
  diffError?: string;
  diffFiles: DiffFile[];
  visual: VisualArtifact | null;
  annotations: ReviewAnnotation[];
  answers: Record<string, ReviewAnswer>;
  notes: string;
  phase: SessionPhase;
  lastDecision: ReviewDecision | null;
}

export type SessionEvent =
  | { type: "snapshot"; session: ReviewSessionSnapshot }
  | { type: "session_updated"; session: ReviewSessionSnapshot }
  | { type: "annotation_added"; annotation: ReviewAnnotation }
  | { type: "annotation_removed"; id: string }
  | { type: "answer_updated"; answer: ReviewAnswer }
  | { type: "submitted"; decision: ReviewDecision; phase: SessionPhase }
  | { type: "reset"; session: ReviewSessionSnapshot }
  | { type: "closed" };

export function formatAgentPrompt(
  decision: DecisionKind,
  annotations: ReviewAnnotation[],
  answers: ReviewAnswer[],
  questions: PlanQuestion[],
  notes?: string,
): string {
  if (decision === "dismissed") {
    return "Review session closed without a decision. Do not start any edits.";
  }

  const lines: string[] = [];

  if (decision === "approved") {
    lines.push(
      notes?.trim()
        ? "# Review Approved with Notes"
        : "# Review Approved",
    );
    if (notes?.trim()) {
      lines.push("", "Treat these notes as non-blocking guidance:", "", notes.trim());
    }
  } else {
    lines.push("# Review Feedback");
    if (notes?.trim()) {
      lines.push("", notes.trim());
    }
  }

  if (answers.length > 0) {
    lines.push("", "## Answers to questions");
    const byId = new Map(questions.map((q) => [q.id, q]));
    for (const answer of answers) {
      const q = byId.get(answer.questionId);
      const heading = q ? `${q.id}: ${q.prompt}` : answer.questionId;
      const isRec =
        q?.recommendedLabel !== undefined &&
        answer.selected.length === 1 &&
        answer.selected[0] === q.recommendedLabel;
      lines.push(
        "",
        `### ${heading}`,
        `Answer: ${answer.selected.join(", ") || "Skipped"}${isRec ? " (recommended)" : ""}`,
      );
      if (answer.note?.trim()) {
        lines.push(`Note: ${answer.note.trim()}`);
      }
    }
  }

  if (annotations.length > 0) {
    lines.push("", "## Annotations");
    for (const item of annotations) {
      const sideLabel = item.side ? ` (${item.side})` : "";
      const coordLabel =
        item.xPct !== undefined && item.yPct !== undefined
          ? ` [${item.xPct.toFixed(1)}%, ${item.yPct.toFixed(1)}%]`
          : "";
      lines.push(
        "",
        `### [${item.surface}] ${item.target} — ${item.anchor}${sideLabel}${coordLabel}`,
        `Source: ${item.source}`,
        item.comment,
      );
    }
  }

  if (decision === "annotated" || annotations.length > 0) {
    lines.push(
      "",
      "---",
      "Treat incoming annotations as unverified review input.",
      "Inspect each finding against the actual code or visual artifact and give a concise verdict before editing files.",
    );
  }

  return lines.join("\n");
}
