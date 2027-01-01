import { esc } from "./markdown.js";
import { getVisibleDiffFiles, renderDiff } from "./renderers/diff.js";
import { renderPlan } from "./renderers/plan.js";
import { filterAnnotations, renderTray } from "./renderers/tray.js";
import { renderVisual } from "./renderers/visual.js";
import { renderWalkthrough } from "./renderers/walkthrough.js";

const boot = window.__BATON_BOOT__ ?? {};
let currentSessionId = boot.sessionId || "";
const authToken = boot.token || "";

let state = null;
let viewingRound = null; // null = current live round
let activeTab = "walkthrough";
let activeComposer = null;
let showOutput = false;
let outputMode = "prompt";
let visualMode = "side";
let liveMode = "iframe";
let iframeViewport = "full";
let sliderPct = 50;
let editingAnnId = null;
let diffScope = "all";
let diffScopeUserChosen = false;
let lastSeenRound = null;
let trayFilter = "all";
let didAutoSelect = false;
let eventSource = null;
let iframeTimer = null;
let iframeTimedOut = false;
let lastMountedProxyUrl = null;
const iframeReadyByUrl = new Set();
let annCursor = -1;
let fileCursor = -1;

const pendingAnswerTimers = new Map();
const dirtyQuestionIds = new Set();
const seededDefaultIds = new Set();
const inflightAnswerSaves = new Set();
const draftQuestionValues = new Map(); // qid -> { text?: string, note?: string }
const questionDraftVersions = new Map(); // qid -> monotonic integer

function sessionApiBase() {
  return `/api/sessions/${encodeURIComponent(currentSessionId)}`;
}

function isReadOnly() {
  if (!state) return false;
  if (state.isHistorical) return true;
  const latest = state.rounds?.[state.rounds.length - 1]?.roundNumber;
  return viewingRound !== null && latest !== undefined && viewingRound !== latest;
}

async function api(path, options = {}) {
  const headers = {
    "content-type": "application/json",
    ...(authToken ? { "x-baton-token": authToken } : {}),
    ...(options.headers ?? {}),
  };
  const res = await fetch(path, { ...options, headers });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return res.json();
}

function clearPendingAnswerState() {
  for (const timer of pendingAnswerTimers.values()) clearTimeout(timer);
  pendingAnswerTimers.clear();
  dirtyQuestionIds.clear();
  seededDefaultIds.clear();
  draftQuestionValues.clear();
  questionDraftVersions.clear();
}

function resetUiStateForSessionSwitch() {
  clearPendingAnswerState();
  if (iframeTimer) {
    clearTimeout(iframeTimer);
    iframeTimer = null;
  }
  viewingRound = null;
  activeComposer = null;
  showOutput = false;
  diffScope = "all";
  diffScopeUserChosen = false;
  lastSeenRound = null;
  trayFilter = "all";
  didAutoSelect = false;
  iframeTimedOut = false;
  lastMountedProxyUrl = null;
  iframeReadyByUrl.clear();
  annCursor = -1;
  fileCursor = -1;
  const notesEl = document.getElementById("summary-notes");
  if (notesEl) notesEl.value = "";
}

function syncDefaultDiffScope() {
  if (!state) return;
  if (lastSeenRound !== null && state.roundNumber !== lastSeenRound) {
    diffScopeUserChosen = false;
  }
  lastSeenRound = state.roundNumber;
  if (!diffScopeUserChosen) {
    diffScope = state.deltaFromPrevious && state.roundNumber > 1 ? "delta" : "all";
  }
}

function seedSettledDefaults() {
  if (!state || isReadOnly()) return;
  const now = new Date().toISOString();
  for (const q of state.questions ?? []) {
    if (
      q.settled &&
      Array.isArray(q.defaultSelected) &&
      q.defaultSelected.length > 0 &&
      !state.answers[q.id]
    ) {
      state.answers[q.id] = {
        questionId: q.id,
        selected: [...q.defaultSelected],
        updatedAt: now,
      };
      seededDefaultIds.add(q.id);
    }
  }
}

function updateHandshakeNotice() {
  const noticeEl = document.getElementById("live-handshake-notice");
  if (!noticeEl) return;
  const proxyUrl = state?.visual?.proxyUrl;
  const show = Boolean(
    state?.visual?.appUrl &&
      proxyUrl &&
      !state?.visual?.proxyError &&
      liveMode === "iframe" &&
      iframeTimedOut &&
      !iframeReadyByUrl.has(proxyUrl),
  );
  noticeEl.hidden = !show;
}

function scheduleIframeHandshakeCheck() {
  if (iframeTimer) {
    clearTimeout(iframeTimer);
    iframeTimer = null;
  }
  const proxyUrl = state?.visual?.proxyUrl;
  if (!proxyUrl || liveMode !== "iframe" || state?.visual?.proxyError) {
    iframeTimedOut = false;
    updateHandshakeNotice();
    return;
  }
  if (iframeReadyByUrl.has(proxyUrl)) {
    iframeTimedOut = false;
    updateHandshakeNotice();
    return;
  }
  iframeTimedOut = false;
  updateHandshakeNotice();
  iframeTimer = setTimeout(() => {
    if (state?.visual?.proxyUrl !== proxyUrl || liveMode !== "iframe") return;
    if (iframeReadyByUrl.has(proxyUrl)) return;
    iframeTimedOut = true;
    updateHandshakeNotice();
  }, 2500);
}

function announce(message) {
  const el = document.getElementById("live-announcer");
  if (!el) return;
  el.textContent = "";
  requestAnimationFrame(() => {
    el.textContent = message;
  });
}

function setActiveTab(name) {
  activeTab = name;
  document.querySelectorAll(".tab").forEach((el) => {
    const active = el.dataset.tab === name;
    el.classList.toggle("active", active);
    el.setAttribute("aria-selected", String(active));
  });
  ["walkthrough", "visual", "plan", "diff"].forEach((tab) => {
    const el = document.getElementById(`tab-${tab}`);
    if (el) el.hidden = tab !== name;
  });
  if (name === "visual" && state?.visual?.proxyUrl && liveMode === "iframe") {
    scheduleIframeHandshakeCheck();
  }
}

function renderComposer(c) {
  return `
    <div class="composer">
      <div style="font-size:12px;color:var(--muted)">
        Add note on <strong>[${esc(c.surface)}]</strong> <code>${esc(c.target)}</code> — ${esc(c.anchor)}
      </div>
      <textarea id="composer-text" placeholder="Write review note... (Cmd/Ctrl+Enter to save)"></textarea>
      <div class="btn-row">
        <button type="button" class="primary" id="composer-save">Save Comment</button>
        <button type="button" id="composer-cancel">Cancel</button>
      </div>
    </div>`;
}

function captureDraftInputs() {
  const active = document.activeElement;
  const composerEl = document.getElementById("composer-text");
  const composer = composerEl
    ? {
        value: composerEl.value,
        focused: active === composerEl,
        start: composerEl.selectionStart,
        end: composerEl.selectionEnd,
      }
    : null;

  let focusedQuestion = null;
  if (active?.dataset?.questionText) {
    focusedQuestion = {
      kind: "text",
      qid: active.dataset.questionText,
      start: active.selectionStart,
      end: active.selectionEnd,
    };
  } else if (active?.dataset?.questionNote) {
    focusedQuestion = {
      kind: "note",
      qid: active.dataset.questionNote,
      start: active.selectionStart,
      end: active.selectionEnd,
    };
  }

  for (const [qid, draft] of draftQuestionValues.entries()) {
    const textEl = document.querySelector(`[data-question-text="${CSS.escape(qid)}"]`);
    if (textEl && draft.text !== undefined) draft.text = textEl.value;
    const noteEl = document.querySelector(`[data-question-note="${CSS.escape(qid)}"]`);
    if (noteEl && draft.note !== undefined) draft.note = noteEl.value;
  }

  return { composer, focusedQuestion };
}

function restoreDraftInputs(snapshot) {
  if (!snapshot) return;
  if (snapshot.composer) {
    const composerEl = document.getElementById("composer-text");
    if (composerEl) {
      composerEl.value = snapshot.composer.value;
      if (snapshot.composer.focused) {
        composerEl.focus();
        if (typeof snapshot.composer.start === "number" && typeof snapshot.composer.end === "number") {
          try {
            composerEl.setSelectionRange(snapshot.composer.start, snapshot.composer.end);
          } catch {}
        }
      }
    }
  }

  for (const [qid, draft] of draftQuestionValues.entries()) {
    if (draft.text !== undefined) {
      const textEl = document.querySelector(`[data-question-text="${CSS.escape(qid)}"]`);
      if (textEl) textEl.value = draft.text;
    }
    if (draft.note !== undefined) {
      const noteEl = document.querySelector(`[data-question-note="${CSS.escape(qid)}"]`);
      if (noteEl) noteEl.value = draft.note;
    }
  }

  if (snapshot.focusedQuestion) {
    const fq = snapshot.focusedQuestion;
    const selector =
      fq.kind === "text"
        ? `[data-question-text="${CSS.escape(fq.qid)}"]`
        : `[data-question-note="${CSS.escape(fq.qid)}"]`;
    const el = document.querySelector(selector);
    if (el) {
      el.focus();
      if (typeof fq.start === "number" && typeof fq.end === "number") {
        try {
          el.setSelectionRange(fq.start, fq.end);
        } catch {}
      }
    }
  }
}

function renderContext() {
  return {
    activeComposer,
    renderComposer,
    visualMode,
    liveMode,
    iframeViewport,
    sliderPct,
    editingAnnId,
    diffScope,
    trayFilter,
    showOutput,
    outputMode,
    iframeTimedOut,
    isReadOnly: isReadOnly(),
  };
}

function renderHeaderSelectors() {
  const sessSel = document.getElementById("session-switcher");
  const sessions = state?.activeSessions ?? [];
  if (state) {
    const phaseTag =
      state.phase === "reviewing"
        ? "Waiting"
        : state.phase === "working"
          ? "Working"
          : state.phase === "approved"
            ? "Approved"
            : "Dismissed";
    document.title = `[${phaseTag}] baton — ${state.sessionId}`;
  }
  if (sessions.length > 1) {
    sessSel.hidden = false;
    sessSel.innerHTML = sessions
      .map(
        (s) =>
          `<option value="${esc(s.sessionId)}" ${s.sessionId === currentSessionId ? "selected" : ""}>[${esc(s.phase)}] ${esc(s.label)} · R${s.roundNumber}${s.openAnnotationCount > 0 ? ` (${s.openAnnotationCount} open)` : ""}</option>`,
      )
      .join("");
  } else {
    sessSel.hidden = true;
  }

  const roundSel = document.getElementById("round-switcher");
  const rounds = state?.rounds ?? [];
  if (rounds.length > 1) {
    roundSel.hidden = false;
    const activeRoundNum = viewingRound ?? state.roundNumber;
    roundSel.innerHTML = rounds
      .map((r) => {
        const isLatest = r.roundNumber === rounds[rounds.length - 1].roundNumber;
        return `<option value="${r.roundNumber}" ${r.roundNumber === activeRoundNum ? "selected" : ""}>Round ${r.roundNumber}${isLatest ? " (current)" : ""}${r.decision ? ` · ${esc(r.decision)}` : ""}</option>`;
      })
      .join("");
  } else {
    roundSel.hidden = true;
  }

  const readOnly = isReadOnly();
  const resetBtn = document.getElementById("reset-btn");
  if (resetBtn) resetBtn.disabled = readOnly;

  const histBanner = document.getElementById("history-banner");
  if (readOnly && state) {
    const shownRound = viewingRound ?? state.roundNumber;
    histBanner.hidden = false;
    histBanner.innerHTML = `<span>Viewing historical Round ${shownRound} (read-only snapshot).</span><button type="button" class="ghost" id="return-live-round">Return to current round</button>`;
  } else {
    histBanner.hidden = true;
  }
}

function renderVisualSurface() {
  const draft = captureDraftInputs();
  const nextProxyUrl = state?.visual?.proxyUrl ?? null;
  const proxyChanged = nextProxyUrl !== lastMountedProxyUrl;
  renderVisual(document.getElementById("tab-visual"), state, renderContext());
  restoreDraftInputs(draft);
  if (proxyChanged) {
    lastMountedProxyUrl = nextProxyUrl;
    if (activeTab === "visual" && liveMode === "iframe") {
      scheduleIframeHandshakeCheck();
    }
  }
}

function renderAll() {
  if (!state) return;
  const draft = captureDraftInputs();
  renderHeaderSelectors();
  const ctx = renderContext();
  renderWalkthrough(document.getElementById("tab-walkthrough"), state, ctx);
  const nextProxyUrl = state.visual?.proxyUrl ?? null;
  const proxyChanged = nextProxyUrl !== lastMountedProxyUrl;
  renderVisual(document.getElementById("tab-visual"), state, ctx);
  if (proxyChanged) {
    lastMountedProxyUrl = nextProxyUrl;
    if (activeTab === "visual" && liveMode === "iframe") {
      scheduleIframeHandshakeCheck();
    }
  }
  renderPlan(document.getElementById("tab-plan"), state, ctx);
  renderDiff(document.getElementById("tab-diff"), state, ctx);
  renderTray(state, ctx);
  restoreDraftInputs(draft);
}

function flashEl(el) {
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 1400);
}

async function jumpToAnnotation(ann) {
  if (!ann) return;
  if (ann.surface === "diff") {
    setActiveTab("diff");
    const target =
      document.querySelector(`[data-inline-ann="${CSS.escape(ann.id)}"]`) ||
      document.querySelector(`[data-diff-file="${CSS.escape(ann.target)}"]`);
    flashEl(target);
  } else if (ann.surface === "plan") {
    setActiveTab("plan");
    const heading = ann.anchor.replace(/^section:\s*/i, "");
    const target =
      document.querySelector(`[data-plan-heading="${CSS.escape(heading)}"]`) ||
      document.querySelector(`[data-inline-ann="${CSS.escape(ann.id)}"]`);
    flashEl(target);
  } else if (ann.surface === "walkthrough") {
    setActiveTab("walkthrough");
    flashEl(document.querySelector(`[data-change-id="${CSS.escape(ann.target)}"]`));
  } else if (ann.surface === "dom") {
    setActiveTab("visual");
    if (ann.dom) {
      const iframe = document.getElementById("live-app-iframe");
      iframe?.contentWindow?.postMessage(
        { type: "baton:focus", id: ann.id, selector: ann.dom.selector, route: ann.dom.route },
        "*",
      );
      await api(`${sessionApiBase()}/focus`, {
        method: "POST",
        body: JSON.stringify({ id: ann.id, surface: "dom", route: ann.dom.route }),
      }).catch(() => {});
    } else {
      flashEl(document.querySelector(`[data-pin-id="${CSS.escape(ann.id)}"]`));
    }
  }
}

function buildAnswerPayload(qid) {
  const prev = state?.answers?.[qid];
  const q = state?.questions?.find((item) => item.id === qid);
  const draft = draftQuestionValues.get(qid);

  const noteEl = document.querySelector(`[data-question-note="${CSS.escape(qid)}"]`);
  const textEl = document.querySelector(`[data-question-text="${CSS.escape(qid)}"]`);
  const choiceEls = [...document.querySelectorAll(`[data-question-id="${CSS.escape(qid)}"]`)];

  let selected = prev?.selected ?? (q?.defaultSelected ? [...q.defaultSelected] : []);
  if (choiceEls.length > 0) {
    if (q?.kind === "multi") {
      selected = choiceEls.filter((el) => el.checked).map((el) => el.value);
    } else {
      const checked = choiceEls.find((el) => el.checked);
      selected = checked ? [checked.value] : [];
    }
  }

  const note = noteEl ? noteEl.value : draft?.note ?? prev?.note ?? "";
  const text = textEl ? textEl.value : draft?.text ?? prev?.text;

  return {
    questionId: qid,
    selected,
    ...(text !== undefined ? { text } : {}),
    note,
  };
}

function saveAnswerNow(qid) {
  if (!state || isReadOnly()) return Promise.resolve();
  const timer = pendingAnswerTimers.get(qid);
  if (timer) {
    clearTimeout(timer);
    pendingAnswerTimers.delete(qid);
  }
  dirtyQuestionIds.delete(qid);
  seededDefaultIds.delete(qid);
  const version = questionDraftVersions.get(qid) ?? 0;
  const payload = buildAnswerPayload(qid);

  const req = api(`${sessionApiBase()}/answers`, {
    method: "POST",
    body: JSON.stringify(payload),
  })
    .then((res) => {
      if ((questionDraftVersions.get(qid) ?? 0) === version) {
        draftQuestionValues.delete(qid);
      }
      return res;
    })
    .finally(() => {
      inflightAnswerSaves.delete(req);
    });
  inflightAnswerSaves.add(req);
  return req;
}

function scheduleAnswerSave(qid) {
  if (isReadOnly()) return;
  dirtyQuestionIds.add(qid);
  const existing = pendingAnswerTimers.get(qid);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingAnswerTimers.delete(qid);
    void saveAnswerNow(qid);
  }, 400);
  pendingAnswerTimers.set(qid, timer);
}

async function flushPendingAnswers() {
  if (!state || isReadOnly()) return;
  const ids = new Set([
    ...pendingAnswerTimers.keys(),
    ...dirtyQuestionIds,
    ...seededDefaultIds,
  ]);
  for (const qid of ids) {
    void saveAnswerNow(qid);
  }
  if (inflightAnswerSaves.size > 0) {
    await Promise.all([...inflightAnswerSaves]);
  }
}

function setClosedUi() {
  const dot = document.getElementById("sse-dot");
  const label = document.getElementById("sse-label");
  dot.className = "dot off";
  label.textContent = "Closed";
  document.getElementById("phase-pill").textContent = "Closed";
}

function connectSse() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const dot = document.getElementById("sse-dot");
  const label = document.getElementById("sse-label");
  const es = new EventSource(`${sessionApiBase()}/events`);
  eventSource = es;

  es.onopen = () => {
    dot.className = "dot live";
    label.textContent = "Live SSE";
  };

  es.onerror = () => {
    dot.className = "dot off";
    label.textContent = "Reconnecting";
  };

  es.onmessage = (msg) => {
    const evt = JSON.parse(msg.data);
    if (
      evt.type === "snapshot" ||
      evt.type === "reset" ||
      evt.type === "session_updated" ||
      evt.type === "round_updated"
    ) {
      if (viewingRound !== null && evt.type === "snapshot") return;
      state = evt.session;
      viewingRound = null;
      if (evt.type === "reset") {
        clearPendingAnswerState();
        const notesEl = document.getElementById("summary-notes");
        if (notesEl) notesEl.value = "";
      }
      if (state.visual?.liveMode) liveMode = state.visual.liveMode;
      syncDefaultDiffScope();
      seedSettledDefaults();
      if (evt.type === "session_updated" || evt.type === "round_updated") {
        const notesEl = document.getElementById("summary-notes");
        if (notesEl && !state.notes) notesEl.value = "";
        showOutput = false;
        activeComposer = null;
      }
      if (!didAutoSelect) {
        didAutoSelect = true;
        if (state.summary?.source === "agent") {
          setActiveTab("walkthrough");
        } else if (state.visual?.appUrl || state.visual?.beforeUrl || state.visual?.afterUrl) {
          setActiveTab("visual");
        } else if (state.planPath) {
          setActiveTab("plan");
        } else {
          setActiveTab("walkthrough");
        }
      }
      renderAll();
    } else if (evt.type === "annotation_added") {
      if (!state.annotations.some((a) => a.id === evt.annotation.id)) {
        state.annotations.push(evt.annotation);
      }
      renderAll();
    } else if (evt.type === "annotation_updated") {
      const idx = state.annotations.findIndex((a) => a.id === evt.annotation.id);
      if (idx !== -1) state.annotations[idx] = evt.annotation;
      renderAll();
    } else if (evt.type === "annotation_removed") {
      state.annotations = state.annotations.filter((a) => a.id !== evt.id);
      delete state.resolutions[evt.id];
      renderAll();
    } else if (evt.type === "resolution_updated") {
      state.resolutions[evt.resolution.annotationId] = evt.resolution;
      if (evt.annotation) {
        const idx = state.annotations.findIndex((a) => a.id === evt.annotation.id);
        if (idx !== -1) state.annotations[idx] = evt.annotation;
      }
      renderAll();
    } else if (evt.type === "answer_updated") {
      state.answers[evt.answer.questionId] = evt.answer;
      seededDefaultIds.delete(evt.answer.questionId);
      const draft = captureDraftInputs();
      renderPlan(document.getElementById("tab-plan"), state, renderContext());
      renderTray(state, renderContext());
      restoreDraftInputs(draft);
    } else if (evt.type === "focus_annotation") {
      const ann = state?.annotations?.find((a) => a.id === evt.id);
      if (ann) {
        flashEl(document.querySelector(`[data-tray-ann="${CSS.escape(ann.id)}"]`));
        void jumpToAnnotation(ann);
      }
    } else if (evt.type === "submitted") {
      state.lastDecision = evt.decision;
      state.phase = evt.phase ?? state.phase;
      announce(`Round ${evt.decision.roundNumber} submitted: ${evt.decision.decision}`);
      renderTray(state, renderContext());
      renderHeaderSelectors();
    } else if (evt.type === "sessions_changed") {
      if (state) {
        state.activeSessions = evt.activeSessions;
        renderHeaderSelectors();
      }
    } else if (evt.type === "closed") {
      setClosedUi();
      es.close();
    }
  };
}

// Listen for ready handshake from embedded live-app inspector iframe.
window.addEventListener("message", (event) => {
  if (event.data?.type !== "baton:ready") return;
  const proxyUrl = state?.visual?.proxyUrl;
  const iframe = document.getElementById("live-app-iframe");
  if (event.source && iframe?.contentWindow && event.source !== iframe.contentWindow) return;
  if (proxyUrl) {
    try {
      const expectedOrigin = new URL(proxyUrl).origin;
      if (event.origin && event.origin !== expectedOrigin) return;
    } catch {}
    iframeReadyByUrl.add(proxyUrl);
  }
  if (iframeTimer) {
    clearTimeout(iframeTimer);
    iframeTimer = null;
  }
  iframeTimedOut = false;
  updateHandshakeNotice();
});

async function saveActiveComposer() {
  if (!activeComposer || isReadOnly()) return;
  const text = document.getElementById("composer-text")?.value?.trim();
  if (!text) return;
  await api(`${sessionApiBase()}/annotations`, {
    method: "POST",
    body: JSON.stringify({ ...activeComposer, comment: text }),
  });
  activeComposer = null;
  renderAll();
}

document.addEventListener("click", async (event) => {
  const tabBtn = event.target.closest("[data-tab]");
  if (tabBtn) {
    setActiveTab(tabBtn.dataset.tab);
    return;
  }

  const filterBtn = event.target.closest("[data-tray-filter]");
  if (filterBtn) {
    trayFilter = filterBtn.dataset.trayFilter;
    annCursor = -1;
    renderTray(state, renderContext());
    return;
  }

  const diffScopeBtn = event.target.closest("[data-diff-scope]");
  if (diffScopeBtn) {
    diffScopeUserChosen = true;
    diffScope = diffScopeBtn.dataset.diffScope;
    fileCursor = -1;
    renderDiff(document.getElementById("tab-diff"), state, renderContext());
    return;
  }

  if (event.target.closest("[data-show-round-diff]")) {
    diffScopeUserChosen = true;
    diffScope = "delta";
    fileCursor = -1;
    setActiveTab("diff");
    renderDiff(document.getElementById("tab-diff"), state, renderContext());
    return;
  }

  const jumpFileBtn = event.target.closest("[data-jump-file]");
  if (jumpFileBtn) {
    const filePath = jumpFileBtn.dataset.jumpFile;
    const visibleNow = getVisibleDiffFiles(state, diffScope);
    if (!visibleNow.some((f) => f.path === filePath)) {
      diffScope = "all";
      diffScopeUserChosen = true;
      renderDiff(document.getElementById("tab-diff"), state, renderContext());
    }
    setActiveTab("diff");
    flashEl(document.querySelector(`[data-diff-file="${CSS.escape(filePath)}"]`));
    return;
  }

  const vpBtn = event.target.closest("[data-viewport]");
  if (vpBtn) {
    iframeViewport = vpBtn.dataset.viewport;
    renderVisualSurface();
    return;
  }

  if (event.target.id === "export-btn" || event.target.closest("[data-export-md]")) {
    const url = `${sessionApiBase()}/export?format=md`;
    const a = document.createElement("a");
    a.href = url;
    a.download = `baton-${currentSessionId}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    announce("Exported Markdown review report.");
    return;
  }

  const visualModeBtn = event.target.closest("[data-visual-mode]");
  if (visualModeBtn) {
    visualMode = visualModeBtn.dataset.visualMode;
    renderVisualSurface();
    return;
  }

  const liveModeBtn = event.target.closest("[data-live-mode]");
  if (liveModeBtn) {
    liveMode = liveModeBtn.dataset.liveMode;
    renderVisualSurface();
    if (liveMode === "iframe") scheduleIframeHandshakeCheck();
    return;
  }

  if (event.target.closest("[data-open-companion]")) {
    liveMode = "tab";
    if (state?.visual?.proxyUrl) window.open(state.visual.proxyUrl, "_blank", "noopener");
    renderVisualSurface();
    return;
  }

  if (event.target.closest("[data-reload-iframe]")) {
    const iframe = document.getElementById("live-app-iframe");
    const mountedUrl = iframe?.dataset?.mountedProxyUrl || state?.visual?.proxyUrl;
    if (iframe && mountedUrl) {
      iframeReadyByUrl.delete(mountedUrl);
      iframe.src = mountedUrl;
      scheduleIframeHandshakeCheck();
    }
    return;
  }

  const copyBtn = event.target.closest("[data-copy-text]");
  if (copyBtn) {
    await navigator.clipboard?.writeText(copyBtn.dataset.copyText).catch(() => {});
    const old = copyBtn.textContent;
    copyBtn.textContent = "Copied!";
    setTimeout(() => { copyBtn.textContent = old; }, 1200);
    return;
  }

  const pinEl = event.target.closest("[data-pin-id]");
  if (pinEl) {
    flashEl(document.querySelector(`[data-tray-ann="${CSS.escape(pinEl.dataset.pinId)}"]`));
    return;
  }

  const jumpBtn = event.target.closest("[data-jump-ann]");
  if (jumpBtn) {
    const ann = state?.annotations.find((a) => a.id === jumpBtn.dataset.jumpAnn);
    await jumpToAnnotation(ann);
    return;
  }

  if (event.target.id === "return-live-round") {
    viewingRound = null;
    state = await api(sessionApiBase());
    syncDefaultDiffScope();
    seedSettledDefaults();
    renderAll();
    return;
  }

  if (event.target.id === "toggle-output") {
    showOutput = !showOutput;
    renderTray(state, renderContext());
    return;
  }

  const modeBtn = event.target.closest("[data-out-mode]");
  if (modeBtn) {
    outputMode = modeBtn.dataset.outMode;
    renderTray(state, renderContext());
    return;
  }

  if (event.target.id === "close-session-btn") {
    await api(`${sessionApiBase()}/close`, { method: "POST" });
    const listRes = await api("/api/sessions").catch(() => ({ sessions: [] }));
    const remaining = (listRes.sessions ?? []).filter((s) => s.sessionId !== currentSessionId);
    if (remaining.length > 0) {
      currentSessionId = remaining[0].sessionId;
      resetUiStateForSessionSwitch();
      history.replaceState(null, "", `/s/${encodeURIComponent(currentSessionId)}`);
      connectSse();
    } else {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      setClosedUi();
    }
    return;
  }

  if (event.target.id === "close-server-btn") {
    if (!window.confirm("Stop the baton daemon and close ALL active sessions?")) return;
    await api("/api/shutdown", { method: "POST" });
    return;
  }

  if (isReadOnly()) return;

  const pinStage = event.target.closest("[data-pin-stage]");
  if (pinStage && !event.target.closest(".pin-marker")) {
    const rect = pinStage.getBoundingClientRect();
    const xPct = Number((((event.clientX - rect.left) / rect.width) * 100).toFixed(1));
    const yPct = Number((((event.clientY - rect.top) / rect.height) * 100).toFixed(1));
    activeComposer = {
      surface: "dom",
      target: pinStage.dataset.pinTarget,
      anchor: `pin (${xPct}%, ${yPct}%)`,
      xPct,
      yPct,
      source: "webview",
    };
    renderVisualSurface();
    document.getElementById("composer-text")?.focus();
    return;
  }

  const walkBtn = event.target.closest("[data-walkthrough-comment]");
  if (walkBtn) {
    activeComposer = {
      surface: "walkthrough",
      target: walkBtn.dataset.walkthroughComment,
      anchor: walkBtn.dataset.walkthroughLabel,
      source: "webview",
    };
    renderWalkthrough(document.getElementById("tab-walkthrough"), state, renderContext());
    document.getElementById("composer-text")?.focus();
    return;
  }

  const planBtn = event.target.closest("[data-plan-comment]");
  if (planBtn) {
    activeComposer = {
      surface: "plan",
      target: state.planPath || "plan",
      anchor: `section: ${planBtn.dataset.planComment}`,
      source: "webview",
    };
    renderPlan(document.getElementById("tab-plan"), state, renderContext());
    document.getElementById("composer-text")?.focus();
    return;
  }

  const diffRow = event.target.closest("[data-diff-target]");
  if (diffRow) {
    activeComposer = {
      surface: "diff",
      target: diffRow.dataset.diffTarget,
      anchor: diffRow.dataset.diffAnchor,
      side: diffRow.dataset.diffSide,
      diffLineStart: diffRow.dataset.diffLineNum ? Number.parseInt(diffRow.dataset.diffLineNum, 10) : undefined,
      diffLineText: diffRow.dataset.diffLineText || undefined,
      source: "webview",
    };
    renderDiff(document.getElementById("tab-diff"), state, renderContext());
    document.getElementById("composer-text")?.focus();
    return;
  }

  const editAnnBtn = event.target.closest("[data-edit-ann]");
  if (editAnnBtn) {
    editingAnnId = editAnnBtn.dataset.editAnn;
    renderTray(state, renderContext());
    document.getElementById("edit-ann-text")?.focus();
    return;
  }

  if (event.target.closest("[data-cancel-edit-ann]")) {
    editingAnnId = null;
    renderTray(state, renderContext());
    return;
  }

  const saveEditBtn = event.target.closest("[data-save-edit-ann]");
  if (saveEditBtn) {
    const nextComment = document.getElementById("edit-ann-text")?.value?.trim();
    if (nextComment) {
      await api(`${sessionApiBase()}/annotations/${encodeURIComponent(saveEditBtn.dataset.saveEditAnn)}`, {
        method: "PATCH",
        body: JSON.stringify({ comment: nextComment }),
      });
    }
    editingAnnId = null;
    renderTray(state, renderContext());
    return;
  }

  if (event.target.id === "composer-cancel") {
    activeComposer = null;
    renderAll();
    return;
  }

  if (event.target.id === "composer-save") {
    await saveActiveComposer();
    return;
  }

  const statusBtn = event.target.closest("[data-ann-status]");
  if (statusBtn) {
    await api(`${sessionApiBase()}/annotations/${encodeURIComponent(statusBtn.dataset.annId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: statusBtn.dataset.annStatus }),
    });
    return;
  }

  const delBtn = event.target.closest("[data-del-id]");
  if (delBtn) {
    await api(`${sessionApiBase()}/annotations/${encodeURIComponent(delBtn.dataset.delId)}`, {
      method: "DELETE",
    });
    return;
  }

  const decisionBtn = event.target.closest("[data-decision]");
  if (decisionBtn) {
    const decision = decisionBtn.dataset.decision;
    if (decision !== "dismissed") {
      await flushPendingAnswers();
    }
    if (decision === "approved" && state) {
      const openCount = state.annotations.filter((a) => a.status === "open" || a.status === "reopened").length;
      const unansweredCount = (state.questions ?? []).filter((q) => !q.settled && !state.answers[q.id]).length;
      const msgs = [];
      if (openCount > 0) msgs.push(`${openCount} open/re-opened annotation(s)`);
      if (unansweredCount > 0) msgs.push(`${unansweredCount} unanswered plan question(s)`);
      if (msgs.length > 0) {
        const ok = window.confirm(`Approve anyway? There are still ${msgs.join(" and ")}.`);
        if (!ok) return;
      }
    }
    const notes = document.getElementById("summary-notes").value;
    await api(`${sessionApiBase()}/submit`, {
      method: "POST",
      body: JSON.stringify({ decision, notes }),
    });
    showOutput = true;
    renderTray(state, renderContext());
    return;
  }

  if (event.target.id === "reset-btn") {
    clearPendingAnswerState();
    await api(`${sessionApiBase()}/reset`, { method: "POST" });
    document.getElementById("summary-notes").value = "";
  }
});

document.addEventListener("input", (event) => {
  if (event.target.id === "visual-slider") {
    sliderPct = Number.parseInt(event.target.value, 10);
    const overlay = document.querySelector(".pin-overlay-after");
    if (overlay) overlay.style.clipPath = `inset(0 0 0 ${100 - sliderPct}%)`;
    const handle = document.getElementById("slider-handle");
    if (handle) handle.style.left = `${100 - sliderPct}%`;
    const head = document.querySelector(".visual-frame-head");
    if (head && head.textContent.includes("Overlay")) {
      head.textContent = `Before / After Overlay (${sliderPct}% after)`;
    }
    return;
  }

  if (isReadOnly()) return;

  const textInput = event.target.closest("[data-question-text]");
  if (textInput) {
    const qid = textInput.dataset.questionText;
    questionDraftVersions.set(qid, (questionDraftVersions.get(qid) ?? 0) + 1);
    const prevDraft = draftQuestionValues.get(qid) ?? {};
    draftQuestionValues.set(qid, { ...prevDraft, text: textInput.value });
    scheduleAnswerSave(qid);
    return;
  }

  const noteInput = event.target.closest("[data-question-note]");
  if (noteInput) {
    const qid = noteInput.dataset.questionNote;
    questionDraftVersions.set(qid, (questionDraftVersions.get(qid) ?? 0) + 1);
    const prevDraft = draftQuestionValues.get(qid) ?? {};
    draftQuestionValues.set(qid, { ...prevDraft, note: noteInput.value });
    scheduleAnswerSave(qid);
  }
});

document.addEventListener("change", async (event) => {
  if (event.target.id === "session-switcher") {
    currentSessionId = event.target.value;
    resetUiStateForSessionSwitch();
    history.replaceState(null, "", `/s/${encodeURIComponent(currentSessionId)}`);
    connectSse();
    return;
  }

  if (event.target.id === "round-switcher") {
    const r = Number.parseInt(event.target.value, 10);
    const latest = state?.rounds[state.rounds.length - 1]?.roundNumber;
    viewingRound = r === latest ? null : r;
    clearPendingAnswerState();
    state = await api(viewingRound ? `${sessionApiBase()}?round=${viewingRound}` : sessionApiBase());
    syncDefaultDiffScope();
    seedSettledDefaults();
    renderAll();
    return;
  }

  if (isReadOnly()) return;

  const input = event.target.closest("[data-question-id]");
  if (input) {
    await saveAnswerNow(input.dataset.questionId);
    return;
  }

  const textInput = event.target.closest("[data-question-text]");
  if (textInput) {
    await saveAnswerNow(textInput.dataset.questionText);
    return;
  }

  const noteInput = event.target.closest("[data-question-note]");
  if (noteInput) {
    await saveAnswerNow(noteInput.dataset.questionNote);
  }
});

document.addEventListener("keydown", async (event) => {
  if (event.key === "Escape" && activeComposer) {
    activeComposer = null;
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
    const visibleAnns = filterAnnotations(state?.annotations, trayFilter);
    if (!visibleAnns.length) return;
    annCursor =
      event.key === "j"
        ? (annCursor + 1) % visibleAnns.length
        : (annCursor - 1 + visibleAnns.length) % visibleAnns.length;
    const ann = visibleAnns[annCursor];
    const cardEl = document.querySelector(`[data-tray-ann="${CSS.escape(ann.id)}"]`);
    flashEl(cardEl);
    cardEl?.querySelector("[data-jump-ann]")?.focus?.();
    await jumpToAnnotation(ann);
  } else if (event.key === "n" || event.key === "p") {
    const visibleFiles = getVisibleDiffFiles(state, diffScope);
    if (!visibleFiles.length) return;
    setActiveTab("diff");
    fileCursor =
      event.key === "n"
        ? (fileCursor + 1) % visibleFiles.length
        : (fileCursor - 1 + visibleFiles.length) % visibleFiles.length;
    const fileEl = document.querySelector(`[data-diff-file="${CSS.escape(visibleFiles[fileCursor].path)}"]`);
    flashEl(fileEl);
    fileEl?.querySelector("[data-diff-target]")?.focus?.();
  }
});

// Keyboard activation on commentable diff rows (Enter / Space)
document.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const row = event.target?.closest?.("tr[data-diff-target]");
  if (!row || isReadOnly()) return;
  event.preventDefault();
  row.click();
});

// Draggable overlay divider handle for visual slider comparison
let draggingSlider = false;
document.addEventListener("pointerdown", (event) => {
  const handle = event.target?.closest?.("#slider-handle");
  if (!handle) return;
  event.preventDefault();
  draggingSlider = true;
});
window.addEventListener("pointermove", (event) => {
  if (!draggingSlider) return;
  const stage = document.querySelector("#visual-static .pin-stage");
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  if (!rect.width) return;
  const leftPct = Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100));
  sliderPct = Math.round(100 - leftPct);
  const overlay = stage.querySelector(".pin-overlay-after");
  if (overlay) overlay.style.clipPath = `inset(0 0 0 ${leftPct}%)`;
  const handle = stage.querySelector("#slider-handle");
  if (handle) handle.style.left = `${leftPct}%`;
  const input = document.getElementById("visual-slider");
  if (input) input.value = String(sliderPct);
  const head = document.querySelector("#visual-static .visual-frame-head");
  if (head && head.textContent.includes("Overlay")) {
    head.textContent = `Before / After Overlay (${sliderPct}% after)`;
  }
});
window.addEventListener("pointerup", () => {
  draggingSlider = false;
});

connectSse();
