import { esc } from "./markdown.js";
import { getPhaseTag } from "./state.js";

export function formatDocumentTitle(state) {
  return `[${getPhaseTag(state.phase)}] baton — ${state.sessionId}`;
}

export function formatSessionOptionText(s) {
  const openSuffix = s.openAnnotationCount > 0 ? ` (${s.openAnnotationCount} open)` : "";
  return `[${s.phase}] ${s.label} · R${s.roundNumber}${openSuffix}`;
}

export function formatRoundOptionText(r, isLatest) {
  return `Round ${r.roundNumber}${isLatest ? " (current)" : ""}${r.decision ? ` · ${r.decision}` : ""}`;
}

export function announce(message) {
  const el = document.getElementById("live-announcer");
  if (!el) return;
  el.textContent = "";
  requestAnimationFrame(() => {
    el.textContent = message;
  });
}

let toastTimer = null;

export function clearToast() {
  const root = document.getElementById("toast-root");
  if (root) root.innerHTML = "";
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
}

export function showToast(message, { tone = "info", actionLabel = null, onAction = null, durationMs = 4500 } = {}) {
  const root = document.getElementById("toast-root");
  if (!root) return;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  const safeTone = tone === "error" ? "error" : "info";
  root.innerHTML = `
    <div class="toast ${safeTone}" role="${safeTone === "error" ? "alert" : "status"}">
      <span>${esc(message)}</span>
      <span class="btn-row" style="flex:none">
        ${actionLabel ? `<button type="button" class="ghost active" data-toast-action="1">${esc(actionLabel)}</button>` : ""}
        <button type="button" class="ghost" data-toast-dismiss="1" aria-label="Dismiss message">Close</button>
      </span>
    </div>`;
  const actionBtn = root.querySelector?.("[data-toast-action]");
  if (actionBtn && typeof onAction === "function") {
    actionBtn.addEventListener("click", () => {
      clearToast();
      void onAction();
    });
  }
  const dismissBtn = root.querySelector?.("[data-toast-dismiss]");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", () => clearToast());
  }
  if (durationMs > 0) {
    toastTimer = setTimeout(() => clearToast(), durationMs);
  }
  announce(message);
}

export function showConfirmToast(message, { confirmLabel = "Confirm", danger = false, onConfirm } = {}) {
  const root = document.getElementById("toast-root");
  if (!root) {
    if (typeof onConfirm === "function") void onConfirm();
    return;
  }
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  root.innerHTML = `
    <div class="toast confirm" role="alertdialog" aria-label="${esc(message)}">
      <span>${esc(message)}</span>
      <div class="btn-row" style="justify-content:flex-end">
        <button type="button" class="ghost" data-confirm-cancel="1">Cancel</button>
        <button type="button" class="${danger ? "danger-ghost" : "primary"}" data-confirm-ok="1" ${danger ? 'style="background:var(--danger);color:var(--on-solid);padding:5px 11px;border-radius:var(--radius-ctrl);font-weight:600"' : ""}>${esc(confirmLabel)}</button>
      </div>
    </div>`;
  const cancelBtn = root.querySelector?.("[data-confirm-cancel]");
  const okBtn = root.querySelector?.("[data-confirm-ok]");
  if (cancelBtn) cancelBtn.addEventListener("click", () => clearToast());
  if (okBtn) {
    okBtn.addEventListener("click", () => {
      clearToast();
      if (typeof onConfirm === "function") void onConfirm();
    });
    okBtn.focus?.();
  }
}

export function flashEl(el) {
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 1400);
}

export function setClosedUi() {
  const dot = document.getElementById("sse-dot");
  const label = document.getElementById("sse-label");
  const phase = document.getElementById("phase-pill");
  if (dot) dot.className = "dot off";
  if (label) label.textContent = "Closed";
  if (phase) {
    phase.textContent = "Closed";
    phase.className = "pill pill-phase";
  }
}

export function setActiveTab(name, { ui, liveFrame }) {
  ui.activeTab = name;
  document.querySelectorAll(".tab").forEach((el) => {
    const active = el.dataset.tab === name;
    el.classList.toggle("active", active);
    el.setAttribute("aria-selected", String(active));
    el.setAttribute("tabindex", active ? "0" : "-1");
  });
  ["walkthrough", "visual", "plan", "diff"].forEach((tab) => {
    const el = document.getElementById(`tab-${tab}`);
    if (el) el.hidden = tab !== name;
  });
  if (name === "visual" && ui.state?.visual?.proxyUrl && ui.liveMode === "iframe") {
    liveFrame.scheduleHandshakeCheck();
  }
}

export function updateTabCounts(state) {
  if (!state) return;
  const setCount = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val > 0 ? String(val) : "";
  };
  const changeCount = (state.summary?.changes ?? []).length;
  const visualCount =
    (state.visual?.appUrl ? 1 : 0) + (state.visual?.beforeUrl && state.visual?.afterUrl ? 1 : state.visual?.beforeUrl || state.visual?.afterUrl ? 1 : 0);
  const questionCount = (state.planSegments ?? []).filter((s) => s.type === "question").length;
  const diffCount = (state.diffFiles ?? []).length;

  setCount("tabcount-walkthrough", changeCount);
  setCount("tabcount-visual", visualCount);
  setCount("tabcount-plan", questionCount);
  setCount("tabcount-diff", diffCount);
}

export function updateRelayStepper(state) {
  const el = document.getElementById("relay-stepper");
  if (!el || !state) return;
  const r = state.roundNumber ?? 1;
  const isWorking = state.phase === "working" && state.lastSubmittedToAgent !== false;
  const isSaved = state.phase === "working" && state.lastSubmittedToAgent === false;
  const isApproved = state.phase === "approved";
  const isDismissed = state.phase === "dismissed";

  const reviewCls =
    isWorking || isSaved || isApproved || isDismissed ? "relay-step done" : "relay-step active";
  const agentCls = isWorking
    ? "relay-step active-warn"
    : isApproved
      ? "relay-step done"
      : "relay-step";
  const doneCls = isApproved ? "relay-step done" : "relay-step";
  const agentLabel = isSaved ? "Copy Prompt" : "Agent";

  el.innerHTML = `
    <span class="${reviewCls}">R${r} Review</span>
    <span class="relay-sep" aria-hidden="true"></span>
    <span class="${agentCls}">${isWorking ? '<span class="pulse-dot" aria-hidden="true"></span>' : ""}${agentLabel}</span>
    <span class="relay-sep" aria-hidden="true"></span>
    <span class="${doneCls}">${isDismissed ? "Stopped" : "Done"}</span>`;
}

export function renderHeaderSelectors(ui, readOnly) {
  const sessSel = document.getElementById("session-switcher");
  const sessions = ui.state?.activeSessions ?? [];
  if (ui.state) {
    document.title = formatDocumentTitle(ui.state);
    updateTabCounts(ui.state);
    updateRelayStepper(ui.state);
  }
  if (sessSel) {
    if (sessions.length > 1) {
      sessSel.hidden = false;
      sessSel.innerHTML = sessions
        .map(
          (s) =>
            `<option value="${esc(s.sessionId)}" ${s.sessionId === ui.currentSessionId ? "selected" : ""}>${esc(formatSessionOptionText(s))}</option>`,
        )
        .join("");
    } else {
      sessSel.hidden = true;
    }
  }

  const roundSel = document.getElementById("round-switcher");
  const rounds = ui.state?.rounds ?? [];
  if (roundSel) {
    if (rounds.length > 1) {
      roundSel.hidden = false;
      const activeRoundNum = ui.viewingRound ?? ui.state.roundNumber;
      const latestRoundNum = rounds[rounds.length - 1].roundNumber;
      roundSel.innerHTML = rounds
        .map(
          (r) =>
            `<option value="${r.roundNumber}" ${r.roundNumber === activeRoundNum ? "selected" : ""}>${esc(formatRoundOptionText(r, r.roundNumber === latestRoundNum))}</option>`,
        )
        .join("");
    } else {
      roundSel.hidden = true;
    }
  }

  const resetBtn = document.getElementById("reset-btn");
  if (resetBtn) resetBtn.disabled = readOnly;

  const histBanner = document.getElementById("history-banner");
  if (histBanner) {
    if (readOnly && ui.state) {
      const shownRound = ui.viewingRound ?? ui.state.roundNumber;
      histBanner.hidden = false;
      histBanner.innerHTML = `<span>Viewing historical Round ${shownRound} (read-only snapshot).</span><button type="button" class="ghost active" id="return-live-round">Return to current round</button>`;
    } else {
      histBanner.hidden = true;
    }
  }
}

export async function jumpToAnnotation(ann, { ui, apiClient, activateTab }) {
  if (!ann) return;
  if (ann.surface === "diff") {
    activateTab("diff");
    const target =
      document.querySelector(`[data-inline-ann="${CSS.escape(ann.id)}"]`) ||
      document.querySelector(`[data-diff-file="${CSS.escape(ann.target)}"]`);
    flashEl(target);
  } else if (ann.surface === "plan") {
    activateTab("plan");
    const heading = ann.anchor.replace(/^section:\s*/i, "");
    const target =
      document.querySelector(`[data-plan-heading="${CSS.escape(heading)}"]`) ||
      document.querySelector(`[data-inline-ann="${CSS.escape(ann.id)}"]`);
    flashEl(target);
  } else if (ann.surface === "walkthrough") {
    activateTab("walkthrough");
    flashEl(document.querySelector(`[data-change-id="${CSS.escape(ann.target)}"]`));
  } else if (ann.surface === "dom") {
    activateTab("visual");
    if (ann.dom) {
      const iframe = document.getElementById("live-app-iframe");
      iframe?.contentWindow?.postMessage(
        { type: "baton:focus", id: ann.id, selector: ann.dom.selector, route: ann.dom.route },
        "*",
      );
      await apiClient
        .postFocus(ui.currentSessionId, { id: ann.id, surface: "dom", route: ann.dom.route })
        .catch(() => {});
    } else {
      flashEl(document.querySelector(`[data-pin-id="${CSS.escape(ann.id)}"]`));
    }
  }
}
