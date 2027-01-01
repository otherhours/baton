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

export function flashEl(el) {
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 1400);
}

export function setClosedUi() {
  document.getElementById("sse-dot").className = "dot off";
  document.getElementById("sse-label").textContent = "Closed";
  document.getElementById("phase-pill").textContent = "Closed";
}

export function setActiveTab(name, { ui, liveFrame }) {
  ui.activeTab = name;
  document.querySelectorAll(".tab").forEach((el) => {
    const active = el.dataset.tab === name;
    el.classList.toggle("active", active);
    el.setAttribute("aria-selected", String(active));
  });
  ["walkthrough", "visual", "plan", "diff"].forEach((tab) => {
    const el = document.getElementById(`tab-${tab}`);
    if (el) el.hidden = tab !== name;
  });
  if (name === "visual" && ui.state?.visual?.proxyUrl && ui.liveMode === "iframe") {
    liveFrame.scheduleHandshakeCheck();
  }
}

export function renderHeaderSelectors(ui, readOnly) {
  const sessSel = document.getElementById("session-switcher");
  const sessions = ui.state?.activeSessions ?? [];
  if (ui.state) {
    document.title = formatDocumentTitle(ui.state);
  }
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

  const roundSel = document.getElementById("round-switcher");
  const rounds = ui.state?.rounds ?? [];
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

  const resetBtn = document.getElementById("reset-btn");
  if (resetBtn) resetBtn.disabled = readOnly;

  const histBanner = document.getElementById("history-banner");
  if (readOnly && ui.state) {
    const shownRound = ui.viewingRound ?? ui.state.roundNumber;
    histBanner.hidden = false;
    histBanner.innerHTML = `<span>Viewing historical Round ${shownRound} (read-only snapshot).</span><button type="button" class="ghost" id="return-live-round">Return to current round</button>`;
  } else {
    histBanner.hidden = true;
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
