import { buildExportUrl } from "./api.js";
import { getVisibleDiffFiles, renderDiff } from "./renderers/diff.js";
import { renderPlan } from "./renderers/plan.js";
import { renderTray } from "./renderers/tray.js";
import { renderWalkthrough } from "./renderers/walkthrough.js";
import { buildDiffRangeComposer, getApproveConfirmationMessage } from "./state.js";
import {
  announce,
  clearToast,
  flashEl,
  jumpToAnnotation,
  setClosedUi,
  showConfirmToast,
  showToast,
} from "./views.js";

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

function closeSessionMenu() {
  const menu = document.getElementById("session-menu");
  if (menu) menu.open = false;
}

function clearSavedNotes(sessionId) {
  try {
    sessionStorage.removeItem(`baton:notes:${sessionId}`);
  } catch {}
}

async function runSafe(label, fn) {
  try {
    return await fn();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    showToast(`${label} failed: ${detail}`, { tone: "error", durationMs: 6000 });
    return undefined;
  }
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
  let lastComposerTrigger = null;

  return async function handleClick(event) {
    const menu = document.getElementById("session-menu");
    if (menu?.open && !event.target.closest?.("#session-menu")) {
      menu.open = false;
    }

    if (event.target.id === "shortcut-btn") {
      const modal = document.getElementById("shortcut-modal");
      if (modal) {
        modal.hidden = false;
        document.getElementById("shortcut-close")?.focus?.();
      }
      return;
    }
    if (event.target.id === "shortcut-close" || event.target.id === "shortcut-modal") {
      const modal = document.getElementById("shortcut-modal");
      if (modal) modal.hidden = true;
      document.getElementById("shortcut-btn")?.focus?.();
      return;
    }

    const tabBtn = event.target.closest("[data-tab]");
    if (tabBtn) return activateTab(tabBtn.dataset.tab);

    const filterBtn = event.target.closest("[data-tray-filter]");
    if (filterBtn) {
      ui.trayFilter = filterBtn.dataset.trayFilter;
      ui.annCursor = -1;
      renderTray(ui.state, renderContext());
      announce(`Showing ${filterBtn.textContent.trim()} annotations.`);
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

    const toggleDeltaBtn = event.target.closest("[data-toggle-delta-file]");
    if (toggleDeltaBtn) {
      const filePath = toggleDeltaBtn.dataset.toggleDeltaFile;
      const expanded = ui.expandedDeltaFiles ?? new Set();
      ui.expandedDeltaFiles = expanded;

      if (expanded.has(filePath)) {
        expanded.delete(filePath);
      } else {
        expanded.add(filePath);
      }

      renderDiff(document.getElementById("tab-diff"), ui.state, renderContext());
      return;
    }

    const jumpFileBtn = event.target.closest("[data-jump-file]");
    if (jumpFileBtn) {
      const filePath = jumpFileBtn.dataset.jumpFile;
      const lineNum = jumpFileBtn.dataset.jumpLine ? Number.parseInt(jumpFileBtn.dataset.jumpLine, 10) : null;
      const isEvidenceJump = Boolean(jumpFileBtn.dataset.jumpEvidenceDiff);
      let needsRender = false;
      if (!getVisibleDiffFiles(ui.state, ui.diffScope).some((f) => f.path === filePath)) {
        ui.diffScope = "all";
        ui.diffScopeUserChosen = true;
        needsRender = true;
      }
      if (isEvidenceJump && lineNum && ui.diffScope === "delta") {
        if (!ui.expandedDeltaFiles) ui.expandedDeltaFiles = new Set();
        if (!ui.expandedDeltaFiles.has(filePath)) {
          ui.expandedDeltaFiles.add(filePath);
          needsRender = true;
        }
      }
      if (needsRender) {
        renderDiff(document.getElementById("tab-diff"), ui.state, renderContext());
      }
      activateTab("diff");
      const fileEl = document.querySelector(`[data-diff-file="${CSS.escape(filePath)}"]`);
      const lineEl =
        lineNum && fileEl
          ? fileEl.querySelector(`tr[data-diff-line-num="${lineNum}"]`)
          : null;
      flashEl(lineEl || fileEl);
      return;
    }

    const vpBtn = event.target.closest("[data-viewport]");
    if (vpBtn) {
      ui.iframeViewport = vpBtn.dataset.viewport;
      renderVisualSurface();
      return;
    }

    if (event.target.closest("#export-btn") || event.target.closest("[data-export-md]")) {
      const a = document.createElement("a");
      a.href = buildExportUrl(ui.currentSessionId, "md");
      a.download = `baton-${ui.currentSessionId}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast("Exported Markdown review report.");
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
      announce("Copied to clipboard.");
      setTimeout(() => {
        copyBtn.textContent = old;
      }, 1200);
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
      await runSafe("Loading current round", async () => {
        ui.viewingRound = null;
        ui.state = await apiClient.getSession(ui.currentSessionId);
        syncDefaultDiffScope();
        seedSettledDefaults();
        renderAll();
      });
      return;
    }

    if (event.target.closest("#toggle-output")) {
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

    if (event.target.closest("#close-session-btn")) {
      closeSessionMenu();
      showConfirmToast("Close this repository session? Saved rounds remain on disk.", {
        confirmLabel: "Close Session",
        danger: true,
        onConfirm: async () => {
          await runSafe("Closing session", async () => {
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
          });
        },
      });
      return;
    }

    if (event.target.closest("#close-server-btn")) {
      closeSessionMenu();
      showConfirmToast("Stop the local baton server and close all active sessions?", {
        confirmLabel: "Close Server",
        danger: true,
        onConfirm: async () => {
          await runSafe("Closing server", async () => {
            await apiClient.shutdown();
          });
        },
      });
      return;
    }

    if (isReadOnly()) return;

    if (event.target.closest("#reset-btn")) {
      closeSessionMenu();
      showConfirmToast("Reset draft annotations, answers, and round history for this session?", {
        confirmLabel: "Reset Drafts",
        danger: true,
        onConfirm: async () => {
          await runSafe("Resetting session", async () => {
            answerSaver.clear();
            await apiClient.postReset(ui.currentSessionId);
            const notesEl = document.getElementById("summary-notes");
            if (notesEl) notesEl.value = "";
            clearSavedNotes(ui.currentSessionId);
            showToast("Round drafts reset.");
          });
        },
      });
      return;
    }

    if (event.target.closest("[data-accept-all-fixed]")) {
      const toAccept = (ui.state?.annotations ?? []).filter(
        (a) => ui.state?.resolutions?.[a.id]?.verdict === "fixed" && a.status !== "accepted",
      );
      if (toAccept.length === 0) return;
      await runSafe("Accepting fixed annotations", async () => {
        await Promise.all(
          toAccept.map((a) =>
            apiClient.patchAnnotation(ui.currentSessionId, a.id, { status: "accepted" }),
          ),
        );
        showToast(`Accepted ${toAccept.length} fixed annotation${toAccept.length === 1 ? "" : "s"}.`);
      });
      return;
    }

    const pinStage = event.target.closest("[data-pin-stage]");
    if (pinStage && !event.target.closest(".pin-marker")) {
      lastComposerTrigger = pinStage;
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
      lastComposerTrigger = walkBtn;
      ui.activeComposer = buildWalkthroughComposer(walkBtn.dataset);
      renderWalkthrough(document.getElementById("tab-walkthrough"), ui.state, renderContext());
      document.getElementById("composer-text")?.focus();
      return;
    }

    const planBtn = event.target.closest("[data-plan-comment]");
    if (planBtn) {
      lastComposerTrigger = planBtn;
      ui.activeComposer = buildPlanComposer(ui.state.planPath, planBtn.dataset.planComment);
      renderPlan(document.getElementById("tab-plan"), ui.state, renderContext());
      document.getElementById("composer-text")?.focus();
      return;
    }

    const diffRow = event.target.closest("[data-diff-target]");
    if (diffRow) {
      if (ui.skipNextDiffClick) {
        ui.skipNextDiffClick = false;
        return;
      }
      lastComposerTrigger = diffRow;
      const target = diffRow.dataset.diffTarget;
      const rowIdxRaw = diffRow.dataset.diffRowIdx;
      const rowIdx = rowIdxRaw !== undefined ? Number.parseInt(rowIdxRaw, 10) : NaN;
      const file = ui.state?.diffFiles?.find((f) => f.path === target);

      if (file && Number.isInteger(rowIdx)) {
        const hasAnchor =
          event.shiftKey &&
          ui.diffSelection &&
          ui.diffSelection.target === target &&
          Number.isInteger(ui.diffSelection.anchorRowIdx);
        const startIdx = hasAnchor ? ui.diffSelection.anchorRowIdx : rowIdx;
        const lo = Math.min(startIdx, rowIdx);
        const hi = Math.max(startIdx, rowIdx);
        ui.diffSelection = {
          target,
          anchorRowIdx: startIdx,
          rangeStartIdx: lo,
          rangeEndIdx: hi,
        };
        ui.activeComposer = buildDiffRangeComposer(file, startIdx, rowIdx);
      } else {
        ui.diffSelection = null;
        ui.activeComposer = buildDiffComposer(diffRow.dataset);
      }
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
        await runSafe("Updating annotation", async () => {
          await apiClient.patchAnnotation(ui.currentSessionId, saveEditBtn.dataset.saveEditAnn, {
            comment: nextComment,
          });
          announce("Annotation updated.");
        });
      }
      ui.editingAnnId = null;
      renderTray(ui.state, renderContext());
      return;
    }

    if (event.target.id === "composer-cancel") {
      ui.activeComposer = null;
      ui.diffSelection = null;
      renderAll();
      lastComposerTrigger?.focus?.();
      lastComposerTrigger = null;
      return;
    }

    if (event.target.id === "composer-save") return saveActiveComposer();

    const statusBtn = event.target.closest("[data-ann-status]");
    if (statusBtn) {
      await runSafe("Updating status", async () => {
        await apiClient.patchAnnotation(ui.currentSessionId, statusBtn.dataset.annId, {
          status: statusBtn.dataset.annStatus,
        });
        announce(`Marked annotation as ${statusBtn.dataset.annStatus}.`);
      });
      return;
    }

    const delBtn = event.target.closest("[data-del-id]");
    if (delBtn) {
      const removed = ui.state?.annotations.find((a) => a.id === delBtn.dataset.delId);
      await runSafe("Removing annotation", async () => {
        await apiClient.deleteAnnotation(ui.currentSessionId, delBtn.dataset.delId);
        if (removed) {
          showToast("Annotation removed.", {
            actionLabel: "Undo",
            durationMs: 6000,
            onAction: async () => {
              await runSafe("Restoring annotation", async () => {
                await apiClient.postAnnotation(ui.currentSessionId, {
                  surface: removed.surface,
                  target: removed.target,
                  anchor: removed.anchor,
                  comment: removed.comment,
                  side: removed.side,
                  xPct: removed.xPct,
                  yPct: removed.yPct,
                  diffLineStart: removed.diffLineStart,
                  diffLineEnd: removed.diffLineEnd,
                  diffLineText: removed.diffLineText,
                  dom: removed.dom,
                  source: removed.source,
                });
                announce("Annotation restored.");
              });
            },
          });
        } else {
          announce("Annotation removed.");
        }
      });
      return;
    }

    const decisionBtn = event.target.closest("[data-decision]");
    if (decisionBtn) {
      const decision = decisionBtn.dataset.decision;
      const submitDecision = async () => {
        await runSafe("Submitting decision", async () => {
          if (decision !== "dismissed") await answerSaver.flushAll();
          const notes = document.getElementById("summary-notes")?.value ?? "";
          await apiClient.postSubmit(ui.currentSessionId, { decision, notes });
          clearSavedNotes(ui.currentSessionId);
          clearToast();
          renderTray(ui.state, renderContext());
          if (decision === "annotated") {
            const msg =
              ui.state?.lastSubmittedToAgent === false
                ? "Feedback saved (no agent listening). Use Copy Agent Prompt to share it."
                : "Feedback sent. Waiting for the agent to apply edits.";
            showToast(msg);
          } else if (decision === "approved") {
            showToast("Round approved.");
          } else {
            showToast("Review dismissed.");
          }
        });
      };

      if (decision === "approved") {
        const msg = getApproveConfirmationMessage(ui.state);
        if (msg) {
          showConfirmToast(msg, { confirmLabel: "Approve Anyway", onConfirm: submitDecision });
          return;
        }
      }
      await submitDecision();
    }
  };
}
