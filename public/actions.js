import { buildExportUrl } from "./api.js";
import { getVisibleDiffFiles, renderDiff } from "./renderers/diff.js";
import { renderPlan } from "./renderers/plan.js";
import { renderTray } from "./renderers/tray.js";
import { renderWalkthrough } from "./renderers/walkthrough.js";
import { getApproveConfirmationMessage } from "./state.js";
import { announce, flashEl, jumpToAnnotation, setClosedUi } from "./views.js";

export function buildPinComposer({ clientX, clientY, rect, target }) {
  const xPct = Number((((clientX - rect.left) / rect.width) * 100).toFixed(1));
  const yPct = Number((((clientY - rect.top) / rect.height) * 100).toFixed(1));
  return {
    surface: "dom",
    target,
    anchor: `pin (${xPct}%, ${yPct}%)`,
    xPct,
    yPct,
    source: "webview",
  };
}

export function buildWalkthroughComposer(dataset) {
  return {
    surface: "walkthrough",
    target: dataset.walkthroughComment,
    anchor: dataset.walkthroughLabel,
    source: "webview",
  };
}

export function buildPlanComposer(planPath, sectionHeading) {
  return {
    surface: "plan",
    target: planPath || "plan",
    anchor: `section: ${sectionHeading}`,
    source: "webview",
  };
}

export function buildDiffComposer(dataset) {
  return {
    surface: "diff",
    target: dataset.diffTarget,
    anchor: dataset.diffAnchor,
    side: dataset.diffSide,
    diffLineStart: dataset.diffLineNum ? Number.parseInt(dataset.diffLineNum, 10) : undefined,
    diffLineText: dataset.diffLineText || undefined,
    source: "webview",
  };
}

export function createClickHandler({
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
}) {
  return async function handleClick(event) {
    const tabBtn = event.target.closest("[data-tab]");
    if (tabBtn) return activateTab(tabBtn.dataset.tab);

    const filterBtn = event.target.closest("[data-tray-filter]");
    if (filterBtn) {
      ui.trayFilter = filterBtn.dataset.trayFilter;
      ui.annCursor = -1;
      renderTray(ui.state, renderContext());
      return;
    }

    const diffScopeBtn = event.target.closest("[data-diff-scope]");
    if (diffScopeBtn) {
      ui.diffScopeUserChosen = true;
      ui.diffScope = diffScopeBtn.dataset.diffScope;
      ui.fileCursor = -1;
      renderDiff(document.getElementById("tab-diff"), ui.state, renderContext());
      return;
    }

    if (event.target.closest("[data-show-round-diff]")) {
      ui.diffScopeUserChosen = true;
      ui.diffScope = "delta";
      ui.fileCursor = -1;
      activateTab("diff");
      renderDiff(document.getElementById("tab-diff"), ui.state, renderContext());
      return;
    }

    const jumpFileBtn = event.target.closest("[data-jump-file]");
    if (jumpFileBtn) {
      const filePath = jumpFileBtn.dataset.jumpFile;
      if (!getVisibleDiffFiles(ui.state, ui.diffScope).some((f) => f.path === filePath)) {
        ui.diffScope = "all";
        ui.diffScopeUserChosen = true;
        renderDiff(document.getElementById("tab-diff"), ui.state, renderContext());
      }
      activateTab("diff");
      flashEl(document.querySelector(`[data-diff-file="${CSS.escape(filePath)}"]`));
      return;
    }

    const vpBtn = event.target.closest("[data-viewport]");
    if (vpBtn) {
      ui.iframeViewport = vpBtn.dataset.viewport;
      renderVisualSurface();
      return;
    }

    if (event.target.id === "export-btn" || event.target.closest("[data-export-md]")) {
      const a = document.createElement("a");
      a.href = buildExportUrl(ui.currentSessionId, "md");
      a.download = `baton-${ui.currentSessionId}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      announce("Exported Markdown review report.");
      return;
    }

    const visualModeBtn = event.target.closest("[data-visual-mode]");
    if (visualModeBtn) {
      ui.visualMode = visualModeBtn.dataset.visualMode;
      renderVisualSurface();
      return;
    }

    const liveModeBtn = event.target.closest("[data-live-mode]");
    if (liveModeBtn) {
      ui.liveMode = liveModeBtn.dataset.liveMode;
      renderVisualSurface();
      if (ui.liveMode === "iframe") liveFrame.scheduleHandshakeCheck();
      return;
    }

    if (event.target.closest("[data-open-companion]")) {
      ui.liveMode = "tab";
      if (ui.state?.visual?.proxyUrl) window.open(ui.state.visual.proxyUrl, "_blank", "noopener");
      renderVisualSurface();
      return;
    }

    if (event.target.closest("[data-reload-iframe]")) {
      liveFrame.reload();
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
      const ann = ui.state?.annotations.find((a) => a.id === jumpBtn.dataset.jumpAnn);
      await jumpToAnnotation(ann, { ui, apiClient, activateTab });
      return;
    }

    if (event.target.id === "return-live-round") {
      ui.viewingRound = null;
      ui.state = await apiClient.getSession(ui.currentSessionId);
      syncDefaultDiffScope();
      seedSettledDefaults();
      renderAll();
      return;
    }

    if (event.target.id === "toggle-output") {
      ui.showOutput = !ui.showOutput;
      renderTray(ui.state, renderContext());
      return;
    }

    const modeBtn = event.target.closest("[data-out-mode]");
    if (modeBtn) {
      ui.outputMode = modeBtn.dataset.outMode;
      renderTray(ui.state, renderContext());
      return;
    }

    if (event.target.id === "close-session-btn") {
      await apiClient.closeSession(ui.currentSessionId);
      const listRes = await apiClient.listSessions().catch(() => ({ sessions: [] }));
      const remaining = (listRes.sessions ?? []).filter((s) => s.sessionId !== ui.currentSessionId);
      if (remaining.length > 0) {
        ui.currentSessionId = remaining[0].sessionId;
        resetUiForSessionSwitch();
        history.replaceState(null, "", `/s/${encodeURIComponent(ui.currentSessionId)}`);
        sse.connect();
      } else {
        sse.close();
        setClosedUi();
      }
      return;
    }

    if (event.target.id === "close-server-btn") {
      if (!window.confirm("Stop the baton daemon and close ALL active sessions?")) return;
      await apiClient.shutdown();
      return;
    }

    if (isReadOnly()) return;

    const pinStage = event.target.closest("[data-pin-stage]");
    if (pinStage && !event.target.closest(".pin-marker")) {
      ui.activeComposer = buildPinComposer({
        clientX: event.clientX,
        clientY: event.clientY,
        rect: pinStage.getBoundingClientRect(),
        target: pinStage.dataset.pinTarget,
      });
      renderVisualSurface();
      document.getElementById("composer-text")?.focus();
      return;
    }

    const walkBtn = event.target.closest("[data-walkthrough-comment]");
    if (walkBtn) {
      ui.activeComposer = buildWalkthroughComposer(walkBtn.dataset);
      renderWalkthrough(document.getElementById("tab-walkthrough"), ui.state, renderContext());
      document.getElementById("composer-text")?.focus();
      return;
    }

    const planBtn = event.target.closest("[data-plan-comment]");
    if (planBtn) {
      ui.activeComposer = buildPlanComposer(ui.state.planPath, planBtn.dataset.planComment);
      renderPlan(document.getElementById("tab-plan"), ui.state, renderContext());
      document.getElementById("composer-text")?.focus();
      return;
    }

    const diffRow = event.target.closest("[data-diff-target]");
    if (diffRow) {
      ui.activeComposer = buildDiffComposer(diffRow.dataset);
      renderDiff(document.getElementById("tab-diff"), ui.state, renderContext());
      document.getElementById("composer-text")?.focus();
      return;
    }

    const editAnnBtn = event.target.closest("[data-edit-ann]");
    if (editAnnBtn) {
      ui.editingAnnId = editAnnBtn.dataset.editAnn;
      renderTray(ui.state, renderContext());
      document.getElementById("edit-ann-text")?.focus();
      return;
    }

    if (event.target.closest("[data-cancel-edit-ann]")) {
      ui.editingAnnId = null;
      renderTray(ui.state, renderContext());
      return;
    }

    const saveEditBtn = event.target.closest("[data-save-edit-ann]");
    if (saveEditBtn) {
      const nextComment = document.getElementById("edit-ann-text")?.value?.trim();
      if (nextComment) {
        await apiClient.patchAnnotation(ui.currentSessionId, saveEditBtn.dataset.saveEditAnn, {
          comment: nextComment,
        });
      }
      ui.editingAnnId = null;
      renderTray(ui.state, renderContext());
      return;
    }

    if (event.target.id === "composer-cancel") {
      ui.activeComposer = null;
      renderAll();
      return;
    }

    if (event.target.id === "composer-save") return saveActiveComposer();

    const statusBtn = event.target.closest("[data-ann-status]");
    if (statusBtn) {
      await apiClient.patchAnnotation(ui.currentSessionId, statusBtn.dataset.annId, {
        status: statusBtn.dataset.annStatus,
      });
      return;
    }

    const delBtn = event.target.closest("[data-del-id]");
    if (delBtn) {
      await apiClient.deleteAnnotation(ui.currentSessionId, delBtn.dataset.delId);
      return;
    }

    const decisionBtn = event.target.closest("[data-decision]");
    if (decisionBtn) {
      const decision = decisionBtn.dataset.decision;
      if (decision !== "dismissed") await answerSaver.flushAll();
      if (decision === "approved") {
        const msg = getApproveConfirmationMessage(ui.state);
        if (msg && !window.confirm(msg)) return;
      }
      const notes = document.getElementById("summary-notes").value;
      await apiClient.postSubmit(ui.currentSessionId, { decision, notes });
      ui.showOutput = true;
      renderTray(ui.state, renderContext());
      return;
    }

    if (event.target.id === "reset-btn") {
      answerSaver.clear();
      await apiClient.postReset(ui.currentSessionId);
      document.getElementById("summary-notes").value = "";
    }
  };
}
