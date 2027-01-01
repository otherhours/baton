import { esc } from "./markdown.js";
import { renderDiff } from "./renderers/diff.js";
import { renderPlan } from "./renderers/plan.js";
import { renderTray } from "./renderers/tray.js";
import { renderVisual } from "./renderers/visual.js";
import { renderWalkthrough } from "./renderers/walkthrough.js";

const boot = window.__DIFFY_BOOT__ ?? {};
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
let sliderPct = 50;
let diffScope = "all";
let trayFilter = "all";
let didAutoSelect = false;
let eventSource = null;
let iframeTimer = null;
let iframeTimedOut = false;
let annCursor = -1;
let fileCursor = -1;

function sessionApiBase() {
  return `/api/sessions/${encodeURIComponent(currentSessionId)}`;
}

async function api(path, options = {}) {
  const headers = {
    "content-type": "application/json",
    ...(authToken ? { "x-diffy-token": authToken } : {}),
    ...(options.headers ?? {}),
  };
  const res = await fetch(path, { ...options, headers });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return res.json();
}

function setActiveTab(name) {
  activeTab = name;
  document.querySelectorAll(".tab").forEach((el) => {
    el.classList.toggle("active", el.dataset.tab === name);
  });
  ["walkthrough", "visual", "plan", "diff", "diagram"].forEach((tab) => {
    const el = document.getElementById(`tab-${tab}`);
    if (el) el.hidden = tab !== name;
  });
  if (name === "visual" && state?.visual?.proxyUrl && liveMode === "iframe") {
    scheduleIframeHandshakeCheck();
  }
}

function scheduleIframeHandshakeCheck() {
  if (iframeTimer) clearTimeout(iframeTimer);
  iframeTimedOut = false;
  iframeTimer = setTimeout(() => {
    iframeTimedOut = true;
    if (activeTab === "visual") renderVisualSurface();
  }, 2500);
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

function renderContext() {
  return {
    activeComposer,
    renderComposer,
    visualMode,
    liveMode,
    sliderPct,
    diffScope,
    trayFilter,
    showOutput,
    outputMode,
    iframeTimedOut,
  };
}

function renderDiagram() {
  const btn = document.getElementById("diagram-tab-btn");
  const root = document.getElementById("tab-diagram");
  if (!state?.diagram) {
    btn.hidden = true;
    root.innerHTML = "";
    return;
  }
  btn.hidden = false;
  const lines = state.diagram.content.split(/\r?\n/);
  const annCount = state.annotations.filter((a) => a.surface === "diagram").length;
  const composerHtml =
    activeComposer && activeComposer.surface === "diagram" ? renderComposer(activeComposer) : "";
  root.innerHTML = `
    <div class="surface-note">
      <strong>Diagram source:</strong> <code>${esc(state.diagram.path)}</code> (${annCount} note${annCount === 1 ? "" : "s"}). Click any line to comment.
    </div>
    ${composerHtml}
    <div class="diff-file">
      <table class="diff-table"><tbody>
        ${lines
          .map(
            (line, i) => `
            <tr class="commentable" data-diagram-line="line ${i + 1}">
              <td class="ln">${i + 1}</td>
              <td class="code">${esc(line)}</td>
            </tr>`,
          )
          .join("")}
      </tbody></table>
    </div>`;
}

function renderHeaderSelectors() {
  const sessSel = document.getElementById("session-switcher");
  const sessions = state?.activeSessions ?? [];
  if (sessions.length > 1) {
    sessSel.hidden = false;
    sessSel.innerHTML = sessions
      .map(
        (s) =>
          `<option value="${esc(s.sessionId)}" ${s.sessionId === currentSessionId ? "selected" : ""}>${esc(s.label)} (${esc(s.sessionId)}) · R${s.roundNumber}</option>`,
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

  const histBanner = document.getElementById("history-banner");
  if (viewingRound !== null && state && viewingRound !== state.rounds[state.rounds.length - 1]?.roundNumber) {
    histBanner.hidden = false;
    histBanner.innerHTML = `<span>Viewing historical Round ${viewingRound} (read-only snapshot).</span><button type="button" class="ghost" id="return-live-round">Return to current round</button>`;
  } else {
    histBanner.hidden = true;
  }
}

function renderVisualSurface() {
  renderVisual(document.getElementById("tab-visual"), state, renderContext());
}

function renderAll() {
  if (!state) return;
  renderHeaderSelectors();
  const ctx = renderContext();
  renderWalkthrough(document.getElementById("tab-walkthrough"), state, ctx);
  renderVisualSurface();
  renderPlan(document.getElementById("tab-plan"), state, ctx);
  renderDiff(document.getElementById("tab-diff"), state, ctx);
  renderDiagram();
  renderTray(state, ctx);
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
  } else if (ann.surface === "diagram") {
    setActiveTab("diagram");
    flashEl(document.querySelector(`[data-diagram-line="${CSS.escape(ann.anchor)}"]`));
  } else if (ann.surface === "dom") {
    setActiveTab("visual");
    if (ann.dom) {
      const iframe = document.getElementById("live-app-iframe");
      iframe?.contentWindow?.postMessage(
        { type: "diffy:focus", id: ann.id, selector: ann.dom.selector, route: ann.dom.route },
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
      if (state.visual?.liveMode) liveMode = state.visual.liveMode;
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
          setActiveTab("walkthrough");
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
      renderPlan(document.getElementById("tab-plan"), state, renderContext());
      renderTray(state, renderContext());
    } else if (evt.type === "submitted") {
      state.lastDecision = evt.decision;
      state.phase = evt.phase ?? state.phase;
      renderTray(state, renderContext());
      renderHeaderSelectors();
    } else if (evt.type === "sessions_changed") {
      if (state) {
        state.activeSessions = evt.activeSessions;
        renderHeaderSelectors();
      }
    } else if (evt.type === "closed") {
      dot.className = "dot off";
      label.textContent = "Closed";
      document.getElementById("phase-pill").textContent = "Closed";
      es.close();
    }
  };
}

// Listen for ready handshake from embedded live-app inspector iframe.
window.addEventListener("message", (event) => {
  if (event.data?.type === "diffy:ready") {
    if (iframeTimer) clearTimeout(iframeTimer);
    iframeTimedOut = false;
  }
});

async function saveActiveComposer() {
  if (!activeComposer) return;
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
    renderTray(state, renderContext());
    return;
  }

  const diffScopeBtn = event.target.closest("[data-diff-scope]");
  if (diffScopeBtn) {
    diffScope = diffScopeBtn.dataset.diffScope;
    renderDiff(document.getElementById("tab-diff"), state, renderContext());
    return;
  }

  if (event.target.closest("[data-show-round-diff]")) {
    diffScope = "delta";
    setActiveTab("diff");
    renderDiff(document.getElementById("tab-diff"), state, renderContext());
    return;
  }

  const jumpFileBtn = event.target.closest("[data-jump-file]");
  if (jumpFileBtn) {
    setActiveTab("diff");
    flashEl(document.querySelector(`[data-diff-file="${CSS.escape(jumpFileBtn.dataset.jumpFile)}"]`));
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
    if (liveMode === "iframe") scheduleIframeHandshakeCheck();
    renderVisualSurface();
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
    if (iframe) iframe.src = iframe.src;
    scheduleIframeHandshakeCheck();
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

  const pinEl = event.target.closest("[data-pin-id]");
  if (pinEl) {
    flashEl(document.querySelector(`[data-tray-ann="${CSS.escape(pinEl.dataset.pinId)}"]`));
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
      source: "ide-adapter",
    };
    renderDiff(document.getElementById("tab-diff"), state, renderContext());
    document.getElementById("composer-text")?.focus();
    return;
  }

  const diagRow = event.target.closest("[data-diagram-line]");
  if (diagRow && state?.diagram) {
    activeComposer = {
      surface: "diagram",
      target: state.diagram.path,
      anchor: diagRow.dataset.diagramLine,
      source: "webview",
    };
    renderDiagram();
    document.getElementById("composer-text")?.focus();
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

  const jumpBtn = event.target.closest("[data-jump-ann]");
  if (jumpBtn) {
    const ann = state?.annotations.find((a) => a.id === jumpBtn.dataset.jumpAnn);
    await jumpToAnnotation(ann);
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
    const notes = document.getElementById("summary-notes").value;
    await api(`${sessionApiBase()}/submit`, {
      method: "POST",
      body: JSON.stringify({ decision: decisionBtn.dataset.decision, notes }),
    });
    showOutput = true;
    renderTray(state, renderContext());
    return;
  }

  if (event.target.id === "return-live-round") {
    viewingRound = null;
    state = await api(sessionApiBase());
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

  if (event.target.id === "reset-btn") {
    await api(`${sessionApiBase()}/reset`, { method: "POST" });
    document.getElementById("summary-notes").value = "";
    return;
  }

  if (event.target.id === "close-server-btn") {
    await api("/api/shutdown", { method: "POST" });
  }
});

document.addEventListener("input", (event) => {
  if (event.target.id === "visual-slider") {
    sliderPct = Number.parseInt(event.target.value, 10);
    const overlay = document.querySelector(".pin-overlay-after");
    if (overlay) overlay.style.clipPath = `inset(0 0 0 ${100 - sliderPct}%)`;
    const head = document.querySelector(".visual-frame-head");
    if (head && head.textContent.includes("Overlay")) {
      head.textContent = `Before / After Overlay (${sliderPct}% after)`;
    }
  }
});

document.addEventListener("change", async (event) => {
  if (event.target.id === "session-switcher") {
    currentSessionId = event.target.value;
    viewingRound = null;
    history.replaceState(null, "", `/s/${encodeURIComponent(currentSessionId)}`);
    connectSse();
    return;
  }

  if (event.target.id === "round-switcher") {
    const r = Number.parseInt(event.target.value, 10);
    const latest = state?.rounds[state.rounds.length - 1]?.roundNumber;
    viewingRound = r === latest ? null : r;
    state = await api(viewingRound ? `${sessionApiBase()}?round=${viewingRound}` : sessionApiBase());
    renderAll();
    return;
  }

  const input = event.target.closest("[data-question-id]");
  if (input) {
    const qid = input.dataset.questionId;
    const kind = input.dataset.questionKind;
    const note = document.querySelector(`[data-question-note="${CSS.escape(qid)}"]`)?.value ?? "";
    let selected = [];
    if (kind === "multi") {
      selected = [...document.querySelectorAll(`[data-question-id="${CSS.escape(qid)}"]:checked`)].map(
        (el) => el.value,
      );
    } else {
      selected = [input.value];
    }
    await api(`${sessionApiBase()}/answers`, {
      method: "POST",
      body: JSON.stringify({ questionId: qid, selected, note }),
    });
    return;
  }

  const textInput = event.target.closest("[data-question-text]");
  if (textInput) {
    const qid = textInput.dataset.questionText;
    const note = document.querySelector(`[data-question-note="${CSS.escape(qid)}"]`)?.value ?? "";
    await api(`${sessionApiBase()}/answers`, {
      method: "POST",
      body: JSON.stringify({ questionId: qid, selected: [], text: textInput.value, note }),
    });
    return;
  }

  const noteInput = event.target.closest("[data-question-note]");
  if (noteInput) {
    const qid = noteInput.dataset.questionNote;
    const prev = state.answers[qid];
    await api(`${sessionApiBase()}/answers`, {
      method: "POST",
      body: JSON.stringify({
        questionId: qid,
        selected: prev?.selected ?? [],
        text: prev?.text,
        note: noteInput.value,
      }),
    });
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

  if ((event.key === "j" || event.key === "k") && state?.annotations?.length) {
    annCursor =
      event.key === "j"
        ? (annCursor + 1) % state.annotations.length
        : (annCursor - 1 + state.annotations.length) % state.annotations.length;
    const ann = state.annotations[annCursor];
    flashEl(document.querySelector(`[data-tray-ann="${CSS.escape(ann.id)}"]`));
    await jumpToAnnotation(ann);
  } else if ((event.key === "n" || event.key === "p") && state?.diffFiles?.length) {
    setActiveTab("diff");
    fileCursor =
      event.key === "n"
        ? (fileCursor + 1) % state.diffFiles.length
        : (fileCursor - 1 + state.diffFiles.length) % state.diffFiles.length;
    flashEl(document.querySelector(`[data-diff-file="${CSS.escape(state.diffFiles[fileCursor].path)}"]`));
  }
});

connectSse();
