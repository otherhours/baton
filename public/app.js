import { createClickHandler } from "./actions.js";
import { createApiClient, sessionApiBase } from "./api.js";
import {
  captureDraftInputs,
  createAnswerSaver,
  renderComposer,
  restoreDraftInputs,
} from "./drafts.js";
import {
  applySliderVisuals,
  computeSliderFromPointer,
  createLiveFrameController,
} from "./liveFrame.js";
import { getVisibleDiffFiles, renderDiff } from "./renderers/diff.js";
import { renderPlan } from "./renderers/plan.js";
import { filterAnnotations, renderTray } from "./renderers/tray.js";
import { renderVisual } from "./renderers/visual.js";
import { renderWalkthrough } from "./renderers/walkthrough.js";
import { createSseController, reduceSseEvent } from "./sse.js";
import {
  buildDiffRangeComposer,
  buildRenderContext,
  computeDefaultDiffScope,
  computeSettledDefaults,
  createInitialUiState,
  isReadOnly as isReadOnlyState,
  pickInitialTab,
  resetUiStateForSessionSwitch as resetUiFields,
  stepCursor,
} from "./state.js";
import {
  announce,
  clearToast,
  flashEl,
  jumpToAnnotation,
  renderHeaderSelectors,
  setActiveTab,
  setClosedUi,
  showToast,
} from "./views.js";

const TAB_ORDER = ["walkthrough", "visual", "plan", "diff"];

const ui = createInitialUiState(window.__BATON_BOOT__ ?? {});
const apiClient = createApiClient({ authToken: ui.authToken });

function notesStorageKey() {
  return `baton:notes:${ui.currentSessionId}`;
}

function restoreSavedNotes() {
  const notesEl = document.getElementById("summary-notes");
  if (!notesEl || notesEl.value) return;
  try {
    const saved = sessionStorage.getItem(notesStorageKey());
    if (saved) notesEl.value = saved;
  } catch {}
}

function isReadOnly() {
  return isReadOnlyState(ui.state, ui.viewingRound);
}

const answerSaver = createAnswerSaver({
  getState: () => ui.state,
  getReadOnly: isReadOnly,
  getSessionId: () => ui.currentSessionId,
  apiClient,
});

const liveFrame = createLiveFrameController({
  getState: () => ui.state,
  getLiveMode: () => ui.liveMode,
});

function renderContext() {
  return buildRenderContext(ui, ui.state, renderComposer, liveFrame.isTimedOut());
}

function activateTab(name) {
  setActiveTab(name, { ui, liveFrame });
}

function resetUiForSessionSwitch() {
  answerSaver.clear();
  liveFrame.reset();
  resetUiFields(ui);
  const notesEl = document.getElementById("summary-notes");
  if (notesEl) notesEl.value = "";
  restoreSavedNotes();
}

function syncDefaultDiffScope() {
  const next = computeDefaultDiffScope(ui.state, ui);
  ui.lastSeenRound = next.lastSeenRound;
  ui.diffScope = next.diffScope;
  ui.diffScopeUserChosen = next.diffScopeUserChosen;
}

function seedSettledDefaults() {
  for (const { questionId, answer } of computeSettledDefaults(ui.state, ui.viewingRound)) {
    ui.state.answers[questionId] = answer;
    answerSaver.markSeeded(questionId);
  }
}

function renderVisualSurface() {
  const draft = captureDraftInputs(answerSaver.draftQuestionValues);
  renderVisual(document.getElementById("tab-visual"), ui.state, renderContext());
  restoreDraftInputs(draft, answerSaver.draftQuestionValues);
  liveFrame.syncMountedProxy(ui.state?.visual?.proxyUrl ?? null, ui.activeTab === "visual");
}

function renderAll() {
  if (!ui.state) return;
  const draft = captureDraftInputs(answerSaver.draftQuestionValues);
  renderHeaderSelectors(ui, isReadOnly());
  const ctx = renderContext();
  renderWalkthrough(document.getElementById("tab-walkthrough"), ui.state, ctx);
  renderVisual(document.getElementById("tab-visual"), ui.state, ctx);
  liveFrame.syncMountedProxy(ui.state.visual?.proxyUrl ?? null, ui.activeTab === "visual");
  renderPlan(document.getElementById("tab-plan"), ui.state, ctx);
  renderDiff(document.getElementById("tab-diff"), ui.state, ctx);
  renderTray(ui.state, ctx);
  restoreDraftInputs(draft, answerSaver.draftQuestionValues);
  if (!isReadOnly()) restoreSavedNotes();
}

function handleSseEvent(evt, es) {
  const { state: nextState, effects } = reduceSseEvent(ui.state, evt, {
    viewingRound: ui.viewingRound,
  });
  ui.state = nextState;

  if (effects.viewingRound !== undefined) ui.viewingRound = effects.viewingRound;
  if (effects.clearPending) answerSaver.clear();
  if (effects.clearNotes) {
    const notesEl = document.getElementById("summary-notes");
    if (notesEl) notesEl.value = "";
    try { sessionStorage.removeItem(notesStorageKey()); } catch {}
  }
  if (effects.liveMode) ui.liveMode = effects.liveMode;
  if (effects.syncDiffScope) syncDefaultDiffScope();
  if (effects.seedDefaults) seedSettledDefaults();
  if (effects.clearNotesIfEmpty) {
    const notesEl = document.getElementById("summary-notes");
    if (notesEl && !ui.state.notes) {
      let saved = "";
      try { saved = sessionStorage.getItem(notesStorageKey()) || ""; } catch {}
      if (!saved) notesEl.value = "";
    }
  }
  if (effects.hideOutput) ui.showOutput = false;
  if (effects.clearComposer) {
    ui.activeComposer = null;
    ui.diffSelection = null;
  }
  if (effects.autoSelectTabIfNeeded && !ui.didAutoSelect) {
    ui.didAutoSelect = true;
    activateTab(pickInitialTab(ui.state));
  }
  if (effects.deleteSeededId) answerSaver.unmarkSeeded(effects.deleteSeededId);
  if (effects.announce) announce(effects.announce);

  if (effects.focusAnnotation) {
    flashEl(document.querySelector(`[data-tray-ann="${CSS.escape(effects.focusAnnotation.id)}"]`));
    void jumpToAnnotation(effects.focusAnnotation, { ui, apiClient, activateTab });
  }
  if (effects.render === "all") {
    renderAll();
  } else if (effects.render === "planAndTray") {
    const draft = captureDraftInputs(answerSaver.draftQuestionValues);
    renderPlan(document.getElementById("tab-plan"), ui.state, renderContext());
    renderTray(ui.state, renderContext());
    restoreDraftInputs(draft, answerSaver.draftQuestionValues);
  } else if (effects.render === "trayAndHeader") {
    renderTray(ui.state, renderContext());
    renderHeaderSelectors(ui, isReadOnly());
  } else if (effects.render === "header") {
    renderHeaderSelectors(ui, isReadOnly());
  }
  if (effects.closed) {
    setClosedUi();
    es.close();
  }
}

const sse = createSseController({
  getEventsUrl: () => `${sessionApiBase(ui.currentSessionId)}/events`,
  onOpen: () => {
    const dot = document.getElementById("sse-dot");
    const label = document.getElementById("sse-label");
    if (dot) dot.className = "dot live";
    if (label) label.textContent = "Live";
  },
  onError: () => {
    const dot = document.getElementById("sse-dot");
    const label = document.getElementById("sse-label");
    if (dot) dot.className = "dot off";
    if (label) label.textContent = "Reconnecting";
  },
  onEvent: handleSseEvent,
});

async function saveActiveComposer() {
  if (!ui.activeComposer || isReadOnly()) return;
  const text = document.getElementById("composer-text")?.value?.trim();
  if (!text) return;
  const {
    rangeStartIdx: _start,
    rangeEndIdx: _end,
    rangeAnchorRowIdx: _anchor,
    ...payload
  } = ui.activeComposer;
  try {
    await apiClient.postAnnotation(ui.currentSessionId, { ...payload, comment: text });
    ui.activeComposer = null;
    ui.diffSelection = null;
    renderAll();
    announce("Annotation saved.");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    showToast(`Saving annotation failed: ${detail}`, { tone: "error", durationMs: 6000 });
  }
}

window.addEventListener("message", (event) => {
  liveFrame.handleWindowMessage(event);
});

document.addEventListener(
  "click",
  createClickHandler({
    ui,
    apiClient,
    answerSaver,
    liveFrame,
    sse,
    isReadOnly,
    renderContext,
    renderAll,
    renderVisualSurface,
    activateTab,
    syncDefaultDiffScope,
    seedSettledDefaults,
    resetUiForSessionSwitch,
    saveActiveComposer,
  }),
);

document.addEventListener("input", (event) => {
  if (event.target.id === "visual-slider") {
    ui.sliderPct = Number.parseInt(event.target.value, 10);
    applySliderVisuals(ui.sliderPct, { scoped: true });
    return;
  }
  if (event.target.id === "summary-notes") {
    try {
      if (event.target.value) sessionStorage.setItem(notesStorageKey(), event.target.value);
      else sessionStorage.removeItem(notesStorageKey());
    } catch {}
    return;
  }
  if (isReadOnly()) return;

  const textInput = event.target.closest("[data-question-text]");
  if (textInput) {
    const qid = textInput.dataset.questionText;
    answerSaver.recordDraft(qid, "text", textInput.value);
    answerSaver.scheduleSave(qid);
    return;
  }
  const noteInput = event.target.closest("[data-question-note]");
  if (noteInput) {
    const qid = noteInput.dataset.questionNote;
    answerSaver.recordDraft(qid, "note", noteInput.value);
    answerSaver.scheduleSave(qid);
  }
});

document.addEventListener("change", async (event) => {
  if (event.target.id === "session-switcher") {
    ui.currentSessionId = event.target.value;
    resetUiForSessionSwitch();
    history.replaceState(null, "", `/s/${encodeURIComponent(ui.currentSessionId)}`);
    sse.connect();
    return;
  }
  if (event.target.id === "round-switcher") {
    const r = Number.parseInt(event.target.value, 10);
    const latest = ui.state?.rounds[ui.state.rounds.length - 1]?.roundNumber;
    ui.viewingRound = r === latest ? null : r;
    answerSaver.clear();
    try {
      ui.state = await apiClient.getSession(ui.currentSessionId, ui.viewingRound);
      syncDefaultDiffScope();
      seedSettledDefaults();
      renderAll();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      showToast(`Loading round failed: ${detail}`, { tone: "error", durationMs: 6000 });
    }
    return;
  }
  if (isReadOnly()) return;

  const input = event.target.closest("[data-question-id]");
  if (input) return void (await answerSaver.saveNow(input.dataset.questionId));
  const textInput = event.target.closest("[data-question-text]");
  if (textInput) return void (await answerSaver.saveNow(textInput.dataset.questionText));
  const noteInput = event.target.closest("[data-question-note]");
  if (noteInput) return void (await answerSaver.saveNow(noteInput.dataset.questionNote));
});

document.addEventListener("keydown", async (event) => {
  if (event.key === "Escape") {
    const shortcutModal = document.getElementById("shortcut-modal");
    if (shortcutModal && !shortcutModal.hidden) {
      shortcutModal.hidden = true;
      document.getElementById("shortcut-btn")?.focus?.();
      return;
    }
    const menu = document.getElementById("session-menu");
    if (menu?.open) {
      menu.open = false;
      menu.querySelector("summary")?.focus?.();
      return;
    }
    if (document.getElementById("toast-root")?.innerHTML) {
      clearToast();
      return;
    }
    if (ui.editingAnnId) {
      ui.editingAnnId = null;
      renderTray(ui.state, renderContext());
      return;
    }
    if (ui.activeComposer) {
      ui.activeComposer = null;
      ui.diffSelection = null;
      renderAll();
      return;
    }
  }

  // WCAG APG arrow-key navigation across role="tablist"
  const tabTarget = event.target?.closest?.('[role="tab"][data-tab]');
  if (tabTarget && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    const idx = TAB_ORDER.indexOf(tabTarget.dataset.tab);
    let nextIdx = idx;
    if (event.key === "ArrowRight") nextIdx = (idx + 1) % TAB_ORDER.length;
    else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = TAB_ORDER.length - 1;
    const nextTab = TAB_ORDER[nextIdx];
    activateTab(nextTab);
    document.getElementById(`tabbtn-${nextTab}`)?.focus?.();
    return;
  }

  // Direct arrow-key stepping on the visual comparison slider handle
  if (event.target?.id === "slider-handle" && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    event.preventDefault();
    const step = event.shiftKey ? 10 : 2;
    const delta = event.key === "ArrowLeft" ? step : -step;
    ui.sliderPct = Math.max(0, Math.min(100, ui.sliderPct + delta));
    applySliderVisuals(ui.sliderPct, { scoped: true, syncInput: true });
    return;
  }

  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    if (event.target.id === "composer-text") {
      event.preventDefault();
      await saveActiveComposer();
      return;
    }
    if (event.target.id === "edit-ann-text" && ui.editingAnnId) {
      event.preventDefault();
      const saveBtn = document.querySelector(`[data-save-edit-ann="${CSS.escape(ui.editingAnnId)}"]`);
      saveBtn?.click?.();
      return;
    }
  }

  const tag = event.target.tagName?.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return;

  if (event.key === "?") {
    const modal = document.getElementById("shortcut-modal");
    if (modal) {
      modal.hidden = !modal.hidden;
      if (!modal.hidden) document.getElementById("shortcut-close")?.focus?.();
    }
    return;
  }

  if (["1", "2", "3", "4"].includes(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const nextTab = TAB_ORDER[Number.parseInt(event.key, 10) - 1];
    if (nextTab) activateTab(nextTab);
    return;
  }

  if (event.key === "j" || event.key === "k") {
    const visibleAnns = filterAnnotations(ui.state?.annotations, ui.trayFilter);
    if (!visibleAnns.length) return;
    ui.annCursor = stepCursor(ui.annCursor, visibleAnns.length, event.key === "j" ? 1 : -1);
    const ann = visibleAnns[ui.annCursor];
    const cardEl = document.querySelector(`[data-tray-ann="${CSS.escape(ann.id)}"]`);
    flashEl(cardEl);
    cardEl?.querySelector("[data-jump-ann]")?.focus?.();
    await jumpToAnnotation(ann, { ui, apiClient, activateTab });
  } else if (event.key === "n" || event.key === "p") {
    const visibleFiles = getVisibleDiffFiles(ui.state, ui.diffScope);
    if (!visibleFiles.length) return;
    activateTab("diff");
    ui.fileCursor = stepCursor(ui.fileCursor, visibleFiles.length, event.key === "n" ? 1 : -1);
    const fileEl = document.querySelector(`[data-diff-file="${CSS.escape(visibleFiles[ui.fileCursor].path)}"]`);
    flashEl(fileEl);
    fileEl?.querySelector("[data-diff-target]")?.focus?.();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const row = event.target?.closest?.("tr[data-diff-target]");
  if (!row || isReadOnly()) return;
  event.preventDefault();
  row.click();
});

let draggingSlider = false;
let diffDrag = null;

function applyDiffDragHighlight(target, lo, hi) {
  const fileEl = document.querySelector(`[data-diff-file="${CSS.escape(target)}"]`);
  if (!fileEl) return;
  fileEl.querySelectorAll("tr[data-diff-row-idx]").forEach((row) => {
    const idx = Number.parseInt(row.dataset.diffRowIdx, 10);
    row.classList.toggle("in-range", idx >= lo && idx <= hi);
  });
}

document.addEventListener("pointerdown", (event) => {
  if (event.target?.closest?.("#slider-handle")) {
    event.preventDefault();
    draggingSlider = true;
    return;
  }
  if (event.button !== 0 || event.shiftKey || isReadOnly()) return;
  const row = event.target?.closest?.("tr[data-diff-target][data-diff-row-idx]");
  if (!row) return;
  const rowIdx = Number.parseInt(row.dataset.diffRowIdx, 10);
  if (!Number.isInteger(rowIdx)) return;
  diffDrag = {
    target: row.dataset.diffTarget,
    anchorRowIdx: rowIdx,
    currentRowIdx: rowIdx,
    moved: false,
  };
});

window.addEventListener("pointermove", (event) => {
  if (draggingSlider) {
    const stage = document.querySelector("#visual-static .pin-stage");
    if (!stage) return;
    const next = computeSliderFromPointer(event.clientX, stage.getBoundingClientRect());
    if (!next) return;
    ui.sliderPct = next.sliderPct;
    applySliderVisuals(ui.sliderPct, { leftPct: next.leftPct, scoped: true, syncInput: true });
    return;
  }
  if (!diffDrag) return;
  const el = document.elementFromPoint?.(event.clientX, event.clientY);
  const row = el?.closest?.("tr[data-diff-target][data-diff-row-idx]");
  if (!row || row.dataset.diffTarget !== diffDrag.target) return;
  const nextIdx = Number.parseInt(row.dataset.diffRowIdx, 10);
  if (!Number.isInteger(nextIdx) || nextIdx === diffDrag.currentRowIdx) return;
  diffDrag.currentRowIdx = nextIdx;
  diffDrag.moved = nextIdx !== diffDrag.anchorRowIdx;
  if (diffDrag.moved) {
    window.getSelection?.()?.removeAllRanges?.();
    const lo = Math.min(diffDrag.anchorRowIdx, diffDrag.currentRowIdx);
    const hi = Math.max(diffDrag.anchorRowIdx, diffDrag.currentRowIdx);
    applyDiffDragHighlight(diffDrag.target, lo, hi);
  }
});

window.addEventListener("pointerup", () => {
  draggingSlider = false;
  if (!diffDrag) return;
  const drag = diffDrag;
  diffDrag = null;
  if (!drag.moved) return;
  const file = ui.state?.diffFiles?.find((f) => f.path === drag.target);
  if (!file) return;
  const lo = Math.min(drag.anchorRowIdx, drag.currentRowIdx);
  const hi = Math.max(drag.anchorRowIdx, drag.currentRowIdx);
  ui.skipNextDiffClick = true;
  setTimeout(() => {
    ui.skipNextDiffClick = false;
  }, 0);
  ui.diffSelection = {
    target: drag.target,
    anchorRowIdx: drag.anchorRowIdx,
    rangeStartIdx: lo,
    rangeEndIdx: hi,
  };
  ui.activeComposer = buildDiffRangeComposer(file, lo, hi);
  renderDiff(document.getElementById("tab-diff"), ui.state, renderContext());
  document.getElementById("composer-text")?.focus();
});

sse.connect();
