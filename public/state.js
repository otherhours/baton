export function createInitialUiState(boot = {}) {
  return {
    currentSessionId: boot.sessionId || "",
    authToken: boot.token || "",
    state: null,
    viewingRound: null, // null = current live round
    activeTab: "walkthrough",
    activeComposer: null,
    showOutput: false,
    outputMode: "prompt",
    visualMode: "side",
    liveMode: "iframe",
    iframeViewport: "full",
    sliderPct: 50,
    editingAnnId: null,
    diffScope: "all",
    diffScopeUserChosen: false,
    lastSeenRound: null,
    trayFilter: "all",
    didAutoSelect: false,
    annCursor: -1,
    fileCursor: -1,
    expandedDeltaFiles: new Set(),
    diffSelection: null,
  };
}

export function buildDiffRangeComposer(file, idxA, idxB) {
  if (!file || !Array.isArray(file.lines)) return null;
  const lo = Math.max(0, Math.min(idxA, idxB));
  const hi = Math.min(file.lines.length - 1, Math.max(idxA, idxB));
  const selectedLines = [];
  for (let i = lo; i <= hi; i += 1) {
    const line = file.lines[i];
    if (line && line.kind !== "hunk") {
      selectedLines.push(line);
    }
  }
  if (selectedLines.length === 0) return null;

  const allDel = selectedLines.every((l) => l.kind === "del");
  const side = allDel ? "old" : "new";
  const nums = selectedLines
    .map((l) => (side === "old" ? l.oldLine : (l.newLine ?? l.oldLine)))
    .filter((n) => typeof n === "number" && Number.isInteger(n));
  const startNum = nums.length > 0 ? nums[0] : undefined;
  const endNum = nums.length > 0 ? nums[nums.length - 1] : undefined;
  const isRange = startNum !== undefined && endNum !== undefined && startNum !== endNum;
  const anchor = isRange
    ? `lines ${Math.min(startNum, endNum)}-${Math.max(startNum, endNum)}`
    : startNum !== undefined
      ? `line ${startNum}`
      : `lines ${lo + 1}-${hi + 1}`;
  const diffLineStart =
    startNum !== undefined && endNum !== undefined ? Math.min(startNum, endNum) : startNum;
  const diffLineEnd = isRange ? Math.max(startNum, endNum) : undefined;
  const diffLineText = selectedLines
    .map((l) => l.text)
    .join("\n")
    .slice(0, 300);

  return {
    surface: "diff",
    target: file.path,
    anchor,
    side,
    diffLineStart,
    ...(diffLineEnd !== undefined ? { diffLineEnd } : {}),
    ...(diffLineText ? { diffLineText } : {}),
    source: "webview",
    rangeStartIdx: lo,
    rangeEndIdx: hi,
    rangeAnchorRowIdx: hi,
  };
}

export function isRowInDiffRange(selection, filePath, rowIdx) {
  if (!selection || selection.target !== filePath) return false;
  const lo = Math.min(selection.rangeStartIdx, selection.rangeEndIdx);
  const hi = Math.max(selection.rangeStartIdx, selection.rangeEndIdx);
  return rowIdx >= lo && rowIdx <= hi;
}

export function computeDomPinNumbers(annotations) {
  const map = new Map();
  let n = 0;
  for (const ann of annotations ?? []) {
    if (ann?.surface === "dom" && ann.id && !map.has(ann.id)) {
      n += 1;
      map.set(ann.id, n);
    }
  }
  return map;
}

export function parseEvidenceDiffRef(ref) {
  const raw = String(ref ?? "").trim();
  if (!raw) return null;
  const match = raw.match(/^(.+?):(\d+)(?:-\d+)?$/);
  if (match) {
    return { file: match[1].trim(), line: Number.parseInt(match[2], 10) };
  }
  return { file: raw, line: null };
}

export function isReadOnly(state, viewingRound) {
  if (!state) return false;
  if (state.isHistorical) return true;
  const latest = state.rounds?.[state.rounds.length - 1]?.roundNumber;
  return viewingRound !== null && latest !== undefined && viewingRound !== latest;
}

export function computeDefaultDiffScope(state, { lastSeenRound = null, diffScope = "all", diffScopeUserChosen = false } = {}) {
  if (!state) {
    return { lastSeenRound, diffScope, diffScopeUserChosen };
  }
  let nextUserChosen = diffScopeUserChosen;
  if (lastSeenRound !== null && state.roundNumber !== lastSeenRound) {
    nextUserChosen = false;
  }
  const nextLastSeenRound = state.roundNumber;
  const nextDiffScope = nextUserChosen
    ? diffScope
    : state.deltaFromPrevious && state.roundNumber > 1
      ? "delta"
      : "all";
  return {
    lastSeenRound: nextLastSeenRound,
    diffScope: nextDiffScope,
    diffScopeUserChosen: nextUserChosen,
  };
}

export function pickInitialTab(state) {
  if (!state) return "walkthrough";
  if (state.summary?.source === "agent") return "walkthrough";
  if (state.visual?.appUrl || state.visual?.beforeUrl || state.visual?.afterUrl) return "visual";
  if (state.planPath) return "plan";
  return "walkthrough";
}

export function computeSettledDefaults(state, viewingRound, nowIso = new Date().toISOString()) {
  if (!state || isReadOnly(state, viewingRound)) return [];
  const seeded = [];
  const answers = state.answers ?? {};
  for (const q of state.questions ?? []) {
    if (
      q.settled &&
      Array.isArray(q.defaultSelected) &&
      q.defaultSelected.length > 0 &&
      !answers[q.id]
    ) {
      seeded.push({
        questionId: q.id,
        answer: {
          questionId: q.id,
          selected: [...q.defaultSelected],
          updatedAt: nowIso,
        },
      });
    }
  }
  return seeded;
}

export function stepCursor(current, length, delta) {
  if (!length || length <= 0) return -1;
  return (current + delta + length) % length;
}

export function getApproveConfirmationMessage(state) {
  if (!state) return null;
  const openCount = (state.annotations ?? []).filter(
    (a) => a.status === "open" || a.status === "reopened",
  ).length;
  const unansweredCount = (state.questions ?? []).filter(
    (q) => !q.settled && !state.answers?.[q.id],
  ).length;
  const msgs = [];
  if (openCount > 0) msgs.push(`${openCount} open/re-opened annotation(s)`);
  if (unansweredCount > 0) msgs.push(`${unansweredCount} unanswered plan question(s)`);
  if (msgs.length === 0) return null;
  return `Approve anyway? There are still ${msgs.join(" and ")}.`;
}

export function getPhaseTag(phase) {
  if (phase === "reviewing") return "Waiting";
  if (phase === "working") return "Working";
  if (phase === "approved") return "Approved";
  return "Dismissed";
}

export function buildRenderContext(ui, state, renderComposerFn, iframeTimedOut = false) {
  return {
    activeComposer: ui.activeComposer,
    renderComposer: renderComposerFn,
    visualMode: ui.visualMode,
    liveMode: ui.liveMode,
    iframeViewport: ui.iframeViewport,
    sliderPct: ui.sliderPct,
    editingAnnId: ui.editingAnnId,
    diffScope: ui.diffScope,
    expandedDeltaFiles: ui.expandedDeltaFiles,
    diffSelection: ui.diffSelection,
    trayFilter: ui.trayFilter,
    showOutput: ui.showOutput,
    outputMode: ui.outputMode,
    iframeTimedOut,
    isReadOnly: isReadOnly(state, ui.viewingRound),
  };
}

export function resetUiStateForSessionSwitch(ui) {
  ui.viewingRound = null;
  ui.activeComposer = null;
  ui.showOutput = false;
  ui.diffScope = "all";
  ui.diffScopeUserChosen = false;
  ui.lastSeenRound = null;
  ui.trayFilter = "all";
  ui.didAutoSelect = false;
  ui.annCursor = -1;
  ui.fileCursor = -1;
  ui.expandedDeltaFiles?.clear?.();
  ui.diffSelection = null;
}
