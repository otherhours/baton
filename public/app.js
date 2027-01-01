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
  flashEl,
  jumpToAnnotation,
  renderHeaderSelectors,
  setActiveTab,
  setClosedUi,
} from "./views.js";

const ui = createInitialUiState(window.__BATON_BOOT__ ?? {});
const apiClient = createApiClient({ authToken: ui.authToken });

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
  }
  if (effects.liveMode) ui.liveMode = effects.liveMode;
  if (effects.syncDiffScope) syncDefaultDiffScope();
  if (effects.seedDefaults) seedSettledDefaults();
  if (effects.clearNotesIfEmpty) {
    const notesEl = document.getElementById("summary-notes");
    if (notesEl && !ui.state.notes) notesEl.value = "";
  }
  if (effects.hideOutput) ui.showOutput = false;
  if (effects.clearComposer) ui.activeComposer = null;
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
    document.getElementById("sse-dot").className = "dot live";
    document.getElementById("sse-label").textContent = "Live SSE";
  },
  onError: () => {
    document.getElementById("sse-dot").className = "dot off";
    document.getElementById("sse-label").textContent = "Reconnecting";
  },
  onEvent: handleSseEvent,
});

async function saveActiveComposer() {
  if (!ui.activeComposer || isReadOnly()) return;
  const text = document.getElementById("composer-text")?.value?.trim();
  if (!text) return;
  await apiClient.postAnnotation(ui.currentSessionId, { ...ui.activeComposer, comment: text });
  ui.activeComposer = null;
  renderAll();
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
    ui.state = await apiClient.getSession(ui.currentSessionId, ui.viewingRound);
    syncDefaultDiffScope();
    seedSettledDefaults();
    renderAll();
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
  if (event.key === "Escape" && ui.activeComposer) {
    ui.activeComposer = null;
    renderAll();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && event.target.id === "composer-text") {
    event.preventDefault();
    await saveActiveComposer();
    return;
  }
  const tag = event.target.tagName?.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return;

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
document.addEventListener("pointerdown", (event) => {
  if (!event.target?.closest?.("#slider-handle")) return;
  event.preventDefault();
  draggingSlider = true;
});
window.addEventListener("pointermove", (event) => {
  if (!draggingSlider) return;
  const stage = document.querySelector("#visual-static .pin-stage");
  if (!stage) return;
  const next = computeSliderFromPointer(event.clientX, stage.getBoundingClientRect());
  if (!next) return;
  ui.sliderPct = next.sliderPct;
  applySliderVisuals(ui.sliderPct, { leftPct: next.leftPct, scoped: true, syncInput: true });
});
window.addEventListener("pointerup", () => {
  draggingSlider = false;
});

sse.connect();
