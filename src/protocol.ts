/**
 * Review surface identifiers for annotations and focus events.
 * Note: `"diagram"` is retained for schema v2 wire compatibility only; baton
 * has no interactive diagram review surface (Mermaid fences in Markdown render
 * as static source blocks, and standalone `.mmd`/`.dot` diagrams are routed to
 * `plannotator annotate`).
 */
export type ReviewSurface = "diff" | "plan" | "diagram" | "dom" | "walkthrough";

export type DecisionKind = "approved" | "annotated" | "dismissed";

export type SessionPhase = "reviewing" | "working" | "approved" | "dismissed";

export type AnnotationStatus =
  | "open"
  | "addressed"
  | "disputed"
  | "deferred"
  | "accepted"
  | "reopened";

export type ResolutionVerdict = "fixed" | "disputed" | "deferred" | "question";

export type QuestionKind = "single" | "multi" | "text";

export interface ReviewVerification {
  kind: "test" | "visual" | "live" | "manual";
  label: string;
  status: "pass" | "fail" | "pending" | "skipped";
  ref?: string;
}

export interface WalkthroughChange {
  id: string;
  title: string;
  intent: string;
  files: Array<{ path: string; lines?: string }>;
  verification: ReviewVerification[];
  uncertainty?: string;
}

export interface ReviewSummary {
  source: "agent" | "derived";
  headline: string;
  changes: WalkthroughChange[];
  risks: string[];
  nextAction?: string;
  capturedInRound?: number;
}

export interface DomAnchor {
  url: string;
  route: string;
  viewport: { width: number; height: number; devicePixelRatio: number };
  scrollOffset: { x: number; y: number };
  selector: string;
  fallbackSelectors: string[];
  tagName: string;
  role?: string;
  accessibleName?: string;
  ariaAttributes?: Record<string, string>;
  tabIndex?: number;
  textSnippet?: string;
  testId?: string;
  componentHint?: string;
  boundingBox: { x: number; y: number; width: number; height: number };
  computedStyles: Record<string, string>;
  elementHtml: string;
  cropDataUrl?: string;
}

export interface ReviewAnnotation {
  id: string;
  roundCreated: number;
  surface: ReviewSurface;
  target: string;
  anchor: string;
  side?: "old" | "new";
  diffLineStart?: number;
  diffLineEnd?: number;
  diffLineText?: string;
  clientId?: string;
  xPct?: number;
  yPct?: number;
  dom?: DomAnchor;
  comment: string;
  source: "ide-adapter" | "webview" | "inspector" | "agent";
  status: AnnotationStatus;
  statusUpdatedInRound?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AnnotationResolution {
  annotationId: string;
  verdict: ResolutionVerdict;
  explanation: string;
  evidence?: {
    kind: "diff" | "command" | "dom" | "visual";
    ref: string;
    note?: string;
  };
  resolvedInRound: number;
  updatedAt: string;
}

export interface RoundFileDelta {
  path: string;
  status: "added" | "modified" | "removed" | "unchanged";
  addedLines: number;
  removedLines: number;
}

export interface RoundDeltaLine {
  kind: "add" | "del" | "context" | "hunk";
  text: string;
  oldLine?: number;
  newLine?: number;
  note?: string;
}

export interface RoundFileDeltaPreview extends RoundFileDelta {
  patchDelta: string;
  deltaLines?: RoundDeltaLine[];
  deltaTruncated?: boolean;
  deltaAddedLines?: number;
  deltaRemovedLines?: number;
}

export interface RoundDelta {
  fromRound: number;
  filesChangedSinceLastRound: RoundFileDelta[];
  fileDeltaPreviews?: RoundFileDeltaPreview[];
  resolvedCount: number;
  disputedCount: number;
  reopenedCount: number;
  newAnnotationCount: number;
  carriedOverAnnotationIds: string[];
  resolutionWarnings?: string[];
  /** Populated when the previous round's diff patch exceeded the storage cap (not currently surfaced in the UI). */
  previousPatchTruncated?: boolean;
}

export interface VisualArtifact {
  label: string;
  beforeUrl?: string;
  afterUrl?: string;
  beforeHash?: string;
  afterHash?: string;
  beforeRound?: number;
  afterRound?: number;
  appUrl?: string;
  proxyUrl?: string;
  proxyError?: string;
  authCookieWarning?: boolean;
  snippetUrl?: string;
  liveMode?: "iframe" | "tab" | "snippet";
}

export type PlanSegment =
  | { type: "markdown"; content: string; startLine: number }
  | { type: "question"; question: PlanQuestion };

export interface QuestionImage {
  alt: string;
  src: string;
  resolvedUrl?: string;
}

export interface QuestionChoice {
  label: string;
  detail?: string;
  recommended: boolean;
  checked: boolean;
  images?: QuestionImage[];
}

export interface PlanQuestion {
  id: string;
  kind: QuestionKind;
  line: number;
  prompt: string;
  context: string;
  images: QuestionImage[];
  choices: QuestionChoice[];
  recommendedLabel?: string;
  recommendedLabels: string[];
  settled: boolean;
  defaultSelected: string[];
}

export interface ParseWarning {
  line: number;
  message: string;
}

export interface ReviewAnswer {
  questionId: string;
  selected: string[];
  text?: string;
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
  oldPath?: string;
  binary?: boolean;
  renamed?: boolean;
  status?: "added" | "modified" | "deleted" | "renamed";
  lines: DiffLine[];
}

export interface ReviewDraft {
  sessionId: string;
  annotations: ReviewAnnotation[];
  answers: Record<string, ReviewAnswer>;
  notes: string;
}

export interface ReviewRound {
  roundNumber: number;
  startedAt: string;
  submittedAt?: string;
  baseRef: string;
  resolvedBaseRef: string | null;
  summary: ReviewSummary;
  planPath: string | null;
  planHash?: string;
  diffPatchHash: string;
  patchTruncated?: boolean;
  visual: VisualArtifact | null;
  decision?: DecisionKind;
  notes?: string;
  resolutions: AnnotationResolution[];
  resolutionWarnings?: string[];
  deltaFromPrevious?: RoundDelta;
}

export interface RoundListItem {
  roundNumber: number;
  startedAt: string;
  submittedAt?: string;
  decision?: DecisionKind;
  headline: string;
  fileCount: number;
  resolutionCount: number;
}

export interface ReviewDecision {
  schemaVersion: 2;
  sessionId: string;
  roundNumber: number;
  decision: DecisionKind;
  notes?: string;
  annotations: ReviewAnnotation[];
  openAnnotations: ReviewAnnotation[];
  acceptedAnnotationIds: string[];
  reopenedAnnotationIds: string[];
  answers: ReviewAnswer[];
  agentPrompt: string;
  submittedAt: string;
}

export interface SessionListItem {
  sessionId: string;
  repoRoot: string;
  label: string;
  roundNumber: number;
  phase: SessionPhase;
  openAnnotationCount: number;
  updatedAt: string;
  url: string;
}

export interface ReviewSessionSnapshot {
  schemaVersion: 2;
  sessionId: string;
  repoRoot: string;
  roundNumber: number;
  rounds: RoundListItem[];
  summary: ReviewSummary;
  deltaFromPrevious: RoundDelta | null;
  planPath: string | null;
  planMarkdown: string;
  planSegments: PlanSegment[];
  parseWarnings: ParseWarning[];
  questions: PlanQuestion[];
  baseRef: string;
  resolvedBaseRef: string | null;
  diffFallbackReason?: string;
  diffError?: string;
  untrackedTruncated?: boolean;
  diffFiles: DiffFile[];
  visual: VisualArtifact | null;
  annotations: ReviewAnnotation[];
  resolutions: Record<string, AnnotationResolution>;
  resolutionWarnings?: string[];
  answers: Record<string, ReviewAnswer>;
  notes: string;
  phase: SessionPhase;
  lastDecision: ReviewDecision | null;
  agentListening?: boolean;
  lastSubmittedToAgent?: boolean;
  activeSessions: SessionListItem[];
  isHistorical?: boolean;
  planFromSnapshot?: boolean;
  updatedAt: string;
}

export type SessionEvent =
  | { type: "snapshot"; session: ReviewSessionSnapshot }
  | { type: "session_updated"; session: ReviewSessionSnapshot }
  | { type: "round_updated"; session: ReviewSessionSnapshot }
  | { type: "annotation_added"; annotation: ReviewAnnotation }
  | { type: "annotation_updated"; annotation: ReviewAnnotation }
  | { type: "annotation_removed"; id: string }
  | { type: "resolution_updated"; resolution: AnnotationResolution; annotation?: ReviewAnnotation }
  | { type: "answer_updated"; answer: ReviewAnswer }
  | { type: "focus_annotation"; id: string; surface?: ReviewSurface; route?: string }
  | { type: "submitted"; decision: ReviewDecision; phase: SessionPhase; agentListening?: boolean }
  | { type: "waiter_changed"; agentListening: boolean }
  | { type: "reset"; session: ReviewSessionSnapshot }
  | { type: "sessions_changed"; activeSessions: SessionListItem[] }
  | { type: "closed"; sessionId?: string };

/** Valid `ReviewSurface` values accepted on the wire (includes legacy/reserved `"diagram"`). */
export const VALID_SURFACES = new Set<ReviewSurface>([
  "diff",
  "plan",
  "diagram",
  "dom",
  "walkthrough",
]);

export const VALID_DECISIONS = new Set<DecisionKind>([
  "approved",
  "annotated",
  "dismissed",
]);

export const VALID_ANNOTATION_STATUSES = new Set<AnnotationStatus>([
  "open",
  "addressed",
  "disputed",
  "deferred",
  "accepted",
  "reopened",
]);

export function isOpenStatus(status: AnnotationStatus): boolean {
  return status === "open" || status === "reopened";
}

export const VALID_VERDICTS = new Set<ResolutionVerdict>([
  "fixed",
  "disputed",
  "deferred",
  "question",
]);

export function formatDomDetails(dom: DomAnchor): string[] {
  const lines: string[] = [];
  if (dom.componentHint) lines.push(`Component: ${dom.componentHint}`);
  lines.push(
    `Route: ${dom.route} | Viewport: ${dom.viewport.width}x${dom.viewport.height}@${dom.viewport.devicePixelRatio}`,
  );
  lines.push(`Selector: \`${dom.selector}\``);
  if (dom.fallbackSelectors.length > 0) {
    lines.push(`Fallbacks: ${dom.fallbackSelectors.map((s) => `\`${s}\``).join(", ")}`);
  }
  if (dom.accessibleName || dom.role) {
    lines.push(`A11y: ${dom.role ?? dom.tagName}${dom.accessibleName ? ` "${dom.accessibleName}"` : ""}`);
  }
  if (dom.ariaAttributes && Object.keys(dom.ariaAttributes).length > 0) {
    lines.push(
      `ARIA: ${Object.entries(dom.ariaAttributes).map(([k, v]) => `${k}=${v}`).join(", ")}`,
    );
  }
  if (dom.tabIndex !== undefined) {
    lines.push(`tabIndex: ${dom.tabIndex}`);
  }
  if (dom.textSnippet) {
    lines.push(`Text: "${dom.textSnippet}"`);
  }
  const styleEntries = Object.entries(dom.computedStyles);
  if (styleEntries.length > 0) {
    lines.push(`Styles: ${styleEntries.map(([k, v]) => `${k}: ${v}`).join("; ")}`);
  }
  if (dom.elementHtml) {
    lines.push(`HTML: \`${dom.elementHtml}\``);
  }
  return lines;
}

function formatAnnotationBlock(
  item: ReviewAnnotation,
  resolution?: AnnotationResolution,
): string[] {
  const sideLabel = item.side ? ` (${item.side})` : "";
  const coordLabel =
    item.xPct !== undefined && item.yPct !== undefined
      ? ` [${item.xPct.toFixed(1)}%, ${item.yPct.toFixed(1)}%]`
      : "";
  const lines: string[] = [
    "",
    `### [${item.surface}] ${item.target} — ${item.anchor}${sideLabel}${coordLabel}`,
    `ID: \`${item.id}\` | Round: ${item.roundCreated} | Status: ${item.status} | Source: ${item.source}`,
  ];
  if (item.dom) {
    lines.push(...formatDomDetails(item.dom));
  }
  lines.push(item.comment);
  if (resolution) {
    lines.push(
      `> Prior verdict (${resolution.verdict}, round ${resolution.resolvedInRound}): ${resolution.explanation}`,
    );
  }
  return lines;
}

export function formatAgentPrompt(
  decision: DecisionKind,
  annotations: ReviewAnnotation[],
  answers: ReviewAnswer[],
  questions: PlanQuestion[],
  notes?: string,
  options?: {
    roundNumber?: number;
    resolutions?: Record<string, AnnotationResolution>;
    acceptedAnnotationIds?: string[];
    reopenedAnnotationIds?: string[];
  },
): string {
  if (decision === "dismissed") {
    return "Review session closed without a decision. Do not start any edits.";
  }

  const roundNumber = options?.roundNumber ?? 1;
  const resolutions = options?.resolutions ?? {};
  const acceptedIds = new Set(options?.acceptedAnnotationIds ?? []);
  const reopenedIds = new Set(options?.reopenedAnnotationIds ?? []);

  const lines: string[] = [];

  if (decision === "approved") {
    lines.push(
      notes?.trim()
        ? `# Review Approved with Notes (Round ${roundNumber})`
        : `# Review Approved (Round ${roundNumber})`,
    );
    if (notes?.trim()) {
      lines.push("", "Treat these notes as non-blocking guidance:", "", notes.trim());
    }
  } else {
    lines.push(`# Review Feedback (Round ${roundNumber})`);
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
      let answerText = "";
      if (q?.kind === "text") {
        answerText = answer.text?.trim() || answer.selected.join(", ") || "Skipped";
      } else {
        const isRec =
          q !== undefined &&
          q.recommendedLabels.length > 0 &&
          answer.selected.length === q.recommendedLabels.length &&
          q.recommendedLabels.every((rec) => answer.selected.includes(rec));
        answerText = `${answer.selected.join(", ") || "Skipped"}${isRec ? " (recommended)" : ""}`;
      }
      lines.push("", `### ${heading}`, `Answer: ${answerText}`);
      if (answer.text?.trim() && q?.kind !== "text") {
        lines.push(`Response: ${answer.text.trim()}`);
      }
      if (answer.note?.trim()) {
        lines.push(`Note: ${answer.note.trim()}`);
      }
    }
  }

  const accepted = annotations.filter(
    (item) =>
      (acceptedIds.has(item.id) || item.status === "accepted") &&
      (item.statusUpdatedInRound === undefined || item.statusUpdatedInRound === roundNumber),
  );
  const reopened = annotations.filter(
    (item) => reopenedIds.has(item.id) || item.status === "reopened",
  );
  const fresh = annotations.filter(
    (item) =>
      !acceptedIds.has(item.id) &&
      !reopenedIds.has(item.id) &&
      isOpenStatus(item.status) &&
      item.status !== "reopened" &&
      item.roundCreated === roundNumber,
  );
  const carried = annotations.filter(
    (item) =>
      !acceptedIds.has(item.id) &&
      !reopenedIds.has(item.id) &&
      isOpenStatus(item.status) &&
      item.status !== "reopened" &&
      item.roundCreated < roundNumber,
  );

  if (accepted.length > 0) {
    lines.push("", "## Accepted fixes");
    for (const item of accepted) {
      lines.push(`- \`${item.id}\` [${item.surface}] ${item.target} — ${item.anchor}: ${item.comment}`);
    }
  }

  if (reopened.length > 0) {
    lines.push("", "## Re-opened items (needs follow-up)");
    for (const item of reopened) {
      lines.push(...formatAnnotationBlock(item, resolutions[item.id]));
    }
  }

  if (fresh.length > 0) {
    lines.push("", "## New annotations");
    for (const item of fresh) {
      lines.push(...formatAnnotationBlock(item, resolutions[item.id]));
    }
  }

  if (carried.length > 0) {
    lines.push("", "## Open carried-over annotations");
    for (const item of carried) {
      lines.push(...formatAnnotationBlock(item, resolutions[item.id]));
    }
  }

  const needsAction = reopened.length > 0 || fresh.length > 0 || carried.length > 0;
  if (decision === "annotated" || needsAction) {
    lines.push(
      "",
      "---",
      "Treat incoming annotations as unverified review input.",
      "Inspect each finding against the actual code or live UI and pass `--resolutions <file.json>` on the next round with your verdict (`fixed`, `disputed`, `deferred`, or `question`) and evidence.",
    );
  }

  return lines.join("\n");
}
