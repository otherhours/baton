import { esc } from "../markdown.js";
import { computeDomPinNumbers } from "../state.js";
import { renderEvidenceChip } from "./shared.js";

const ARROW_ICON = [
  `<svg class="ui-icon ui-icon-sm" viewBox="0 0 16 16" fill="none"`,
  ` stroke="currentColor" stroke-width="1.8" stroke-linecap="round"`,
  ` stroke-linejoin="round" aria-hidden="true">`,
  `<path d="M3.5 8h9m0 0-3.2-3.2M12.5 8l-3.2 3.2"/></svg>`,
].join("");

function renderDomDetails(dom) {
  if (!dom) return "";
  const lines = [];
  if (dom.componentHint) lines.push(`<div><strong>${esc(dom.componentHint)}</strong></div>`);
  lines.push(`<div>${esc(dom.route)} · ${dom.viewport.width}x${dom.viewport.height}</div>`);
  lines.push(`<div>${esc(dom.selector)}</div>`);
  const styleSummary = Object.entries(dom.computedStyles ?? {})
    .slice(0, 12)
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ");
  const hasCrop =
    typeof dom.cropDataUrl === "string" &&
    dom.cropDataUrl.startsWith("data:image/png;base64,");
  const cropHtml = hasCrop
    ? `<img class="dom-crop-thumb" src="${esc(dom.cropDataUrl)}" alt="Captured element crop" />`
    : "";
  const detailsHtml = styleSummary
    ? `<details style="margin-top:4px">
         <summary>Styles &amp; HTML</summary>
         <div>${esc(styleSummary)}</div>
         <div>${esc(dom.elementHtml)}</div>
       </details>`
    : "";
  return `
    <div class="dom-meta">
      ${lines.join("")}
      ${cropHtml}
      ${detailsHtml}
    </div>`;
}

export function filterAnnotations(annotations, trayFilter) {
  return (annotations ?? []).filter((ann) => {
    if (trayFilter === "open") return ann.status === "open" || ann.status === "reopened";
    if (trayFilter === "triage") return ann.status === "disputed" || ann.status === "deferred";
    if (trayFilter === "resolved") return ann.status === "addressed" || ann.status === "accepted";
    return true;
  });
}

function renderEmptyChecklist(state) {
  const rows = [];
  const questions = (state.planSegments ?? []).filter((s) => s.type === "question" && s.question);
  const answeredCount = questions.filter((s) => Boolean(state.answers?.[s.question.id])).length;
  if (questions.length > 0) {
    rows.push(`
      <button type="button" class="checklist-row" data-tab="plan">
        <span>Plan questions</span>
        <span class="checklist-meta">${answeredCount}/${questions.length} answered</span>
      </button>`);
  }
  if (state.visual) {
    const label = state.visual.appUrl ? "Live app inspector" : "Before / after visual";
    rows.push(`
      <button type="button" class="checklist-row" data-tab="visual">
        <span>${label}</span>
        <span class="checklist-meta" style="display:inline-flex;align-items:center;gap:4px">
          Pin feedback${ARROW_ICON}
        </span>
      </button>`);
  }
  const diffCount = (state.diffFiles ?? []).length;
  if (diffCount > 0) {
    const plural = diffCount === 1 ? "" : "s";
    rows.push(`
      <button type="button" class="checklist-row" data-tab="diff">
        <span>Diff preview</span>
        <span class="checklist-meta">${diffCount} file${plural}</span>
      </button>`);
  }

  return `
    <div class="tray-empty-card">
      <p class="tray-empty-title">No annotations yet</p>
      <p class="tray-empty-sub">
        Click a walkthrough card, plan heading, diff line, screenshot, or live app element to pin a note.
      </p>
      ${rows.length > 0 ? `<div class="checklist">${rows.join("")}</div>` : ""}
    </div>`;
}

function renderDecisionBanner(state) {
  if (state.phase === "working") {
    const delivered = state.lastSubmittedToAgent !== false;
    if (!delivered) {
      const promptText = state.lastDecision?.agentPrompt ?? "";
      const copyBtn = promptText
        ? `<div class="btn-row" style="margin-top:6px">
             <button type="button" class="ghost active"
               data-copy-text="${esc(promptText)}">Copy Agent Prompt</button>
           </div>`
        : "";
      return `
        <div class="decision-banner annotated">
          <div class="decision-banner-head">
            <span>Feedback saved — no agent is listening</span>
          </div>
          <span style="font-weight:400">
            No <code>baton</code> wait process was connected when you submitted.
            Copy the prompt below and paste it into your agent chat.
          </span>
          ${copyBtn}
        </div>`;
    }
    return `
      <div class="decision-banner annotated">
        <div class="decision-banner-head">
          <span class="pulse-dot" aria-hidden="true"></span>
          <span>Feedback sent — baton passed to agent</span>
        </div>
        <span style="font-weight:400">
          Keeping this tab live while the agent applies edits for Round ${state.roundNumber + 1}.
        </span>
      </div>`;
  }
  if (state.lastDecision) {
    const d = state.lastDecision;
    const when = esc(new Date(d.submittedAt).toLocaleTimeString());
    return `
      <div class="decision-banner ${esc(d.decision)}">
        <div class="decision-banner-head">
          Last decision (R${d.roundNumber}): ${esc(d.decision)}
        </div>
        <span style="font-weight:400;opacity:0.85">${when}</span>
      </div>`;
  }
  return "";
}

function renderAnnotationCard(ann, res, pinNum, ctx, readOnly) {
  const dis = readOnly ? " disabled" : "";
  const pinBadge = pinNum
    ? `<span class="pin-num-badge" title="Pin #${pinNum}">${pinNum}</span>`
    : "";
  const statusChip = `<span class="chip ${esc(ann.status)}">${esc(ann.status)}</span>`;

  let resHtml = "";
  if (res) {
    const evidenceHtml = res.evidence?.ref
      ? `<div class="evidence-row">${renderEvidenceChip(res, ann.id)}</div>`
      : "";
    const acceptBtn =
      ann.status !== "accepted"
        ? `<button type="button" class="ghost"` +
          ` data-ann-status="accepted" data-ann-id="${esc(ann.id)}"${dis}>Accept fix</button>`
        : "";
    const reopenBtn =
      ann.status !== "reopened"
        ? `<button type="button" class="ghost"` +
          ` data-ann-status="reopened" data-ann-id="${esc(ann.id)}"${dis}>Re-open</button>`
        : "";
    resHtml = `
      <div class="resolution-box ${esc(res.verdict)}">
        <strong>${esc(res.verdict)}</strong> (R${res.resolvedInRound}): ${esc(res.explanation)}
        ${evidenceHtml}
        <div class="btn-row" style="margin-top:6px">${acceptBtn}${reopenBtn}</div>
      </div>`;
  }

  const bodyHtml =
    ctx.editingAnnId === ann.id && !readOnly
      ? `<div class="composer" style="margin:6px 0 4px">
           <textarea id="edit-ann-text" aria-label="Edit annotation comment">${esc(ann.comment)}</textarea>
           <div class="btn-row">
             <button type="button" class="primary" data-save-edit-ann="${esc(ann.id)}">Save</button>
             <button type="button" data-cancel-edit-ann="1">Cancel</button>
           </div>
         </div>`
      : `<div>${esc(ann.comment)}</div>`;

  return `
    <div class="ann-card" data-tray-ann="${esc(ann.id)}">
      <div class="ann-meta">
        <button type="button" class="ann-jump" data-jump-ann="${esc(ann.id)}" title="Jump to anchor">
          ${pinBadge}
          <span class="surface-tag">${esc(ann.surface)}</span>
          ${esc(ann.target)} · ${esc(ann.anchor)}
        </button>
        <span class="btn-row">
          ${statusChip}
          <button type="button" class="ghost" data-edit-ann="${esc(ann.id)}"${dis}>Edit</button>
          <button type="button" class="danger-ghost" data-del-id="${esc(ann.id)}"${dis}>Remove</button>
        </span>
      </div>
      ${bodyHtml}
      ${renderDomDetails(ann.dom)}
      ${resHtml}
      <div class="ann-footer" title="${esc(ann.id)}">R${ann.roundCreated} · ${esc(ann.source)}</div>
    </div>`;
}

export function renderTray(state, ctx) {
  if (!state) return;
  const readOnly = Boolean(ctx.isReadOnly);
  const ansCount = Object.keys(state.answers ?? {}).length;
  const annPlural = state.annotations.length === 1 ? "" : "s";
  const ansPlural = ansCount === 1 ? "" : "s";
  document.getElementById("ann-count").textContent = String(state.annotations.length);
  document.getElementById("stats-pill").textContent =
    `${state.annotations.length} annotation${annPlural} · ${ansCount} answer${ansPlural}`;

  const notesEl = document.getElementById("summary-notes");
  notesEl.disabled = readOnly;
  if (document.activeElement !== notesEl && state.notes && !notesEl.value) {
    notesEl.value = state.notes;
  }

  document.querySelectorAll("[data-decision]").forEach((btn) => {
    btn.disabled = readOnly;
  });

  const waitingForAgent = state.phase === "working" && state.lastSubmittedToAgent !== false;
  const phaseLabels = {
    reviewing: `Round ${state.roundNumber} · Waiting`,
    working: waitingForAgent
      ? `Round ${state.roundNumber} · Agent working…`
      : `Round ${state.roundNumber} · Feedback saved`,
    approved: `Round ${state.roundNumber} · Approved`,
    dismissed: `Round ${state.roundNumber} · Dismissed`,
  };
  const phasePill = document.getElementById("phase-pill");
  if (phasePill) {
    const mod =
      state.phase === "working"
        ? " is-working"
        : state.phase === "approved"
          ? " is-approved"
          : "";
    phasePill.textContent = phaseLabels[state.phase] || "Reviewing";
    phasePill.className = `pill pill-phase${mod}`;
  }

  const toggleOutputBtn = document.getElementById("toggle-output");
  if (toggleOutputBtn) {
    toggleOutputBtn.setAttribute("aria-expanded", String(Boolean(ctx.showOutput)));
  }

  document.getElementById("decision-banner").innerHTML = renderDecisionBanner(state);

  document.querySelectorAll("[data-tray-filter]").forEach((btn) => {
    const active = btn.dataset.trayFilter === ctx.trayFilter;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });

  const filtered = filterAnnotations(state.annotations, ctx.trayFilter);
  const pinNumbers = computeDomPinNumbers(state.annotations);
  const fixedUnaccepted = !readOnly
    ? (state.annotations ?? []).filter(
        (a) => state.resolutions?.[a.id]?.verdict === "fixed" && a.status !== "accepted",
      )
    : [];

  const listEl = document.getElementById("annotations-root");
  if (filtered.length === 0) {
    listEl.innerHTML =
      state.annotations.length === 0
        ? renderEmptyChecklist(state)
        : `<p class="empty">No annotations match this filter.</p>`;
  } else {
    const bulkHtml =
      fixedUnaccepted.length > 1
        ? `<div class="btn-row" style="justify-content:flex-end;margin-bottom:8px">
             <button type="button" class="ghost active" data-accept-all-fixed="1">
               Accept all fixed (${fixedUnaccepted.length})
             </button>
           </div>`
        : "";
    const cardsHtml = filtered
      .map((ann) =>
        renderAnnotationCard(ann, state.resolutions?.[ann.id], pinNumbers.get(ann.id), ctx, readOnly),
      )
      .join("");
    listEl.innerHTML = bulkHtml + cardsHtml;
  }

  const outputEl = document.getElementById("output-root");
  outputEl.hidden = !ctx.showOutput;
  if (ctx.showOutput) {
    const payload = state.lastDecision;
    const content = payload
      ? ctx.outputMode === "json"
        ? JSON.stringify(payload, null, 2)
        : payload.agentPrompt
      : "Click Approve, Send Feedback, or Dismiss to generate the agent prompt or JSON output.";
    const promptActive = ctx.outputMode !== "json";
    outputEl.innerHTML = `
      <div class="btn-row" style="margin-top:8px;">
        <button type="button" class="ghost${promptActive ? " active" : ""}"
          data-out-mode="prompt" aria-pressed="${String(promptActive)}">Agent Prompt</button>
        <button type="button" class="ghost${!promptActive ? " active" : ""}"
          data-out-mode="json" aria-pressed="${String(!promptActive)}">Raw JSON</button>
        <button type="button" class="ghost" data-export-md="1">Download .md</button>
      </div>
      <div class="output-box">${esc(content)}</div>`;
  }
}
