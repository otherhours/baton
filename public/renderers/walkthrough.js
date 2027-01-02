import { esc } from "../markdown.js";
import { renderEvidenceChip } from "./shared.js";

const ARROW_ICON = [
  `<svg class="ui-icon ui-icon-sm" viewBox="0 0 16 16" fill="none"`,
  ` stroke="currentColor" stroke-width="1.8" stroke-linecap="round"`,
  ` stroke-linejoin="round" aria-hidden="true">`,
  `<path d="M3.5 8h9m0 0-3.2-3.2M12.5 8l-3.2 3.2"/></svg>`,
].join("");

function renderDeltaStrip(delta) {
  if (!delta) return "";
  const changedFiles = delta.filesChangedSinceLastRound.filter((f) => f.status !== "unchanged");
  const plural = changedFiles.length === 1 ? "" : "s";
  return `
    <div class="delta-strip">
      <div>
        <strong>Since Round ${delta.fromRound}:</strong>
        ${delta.resolvedCount} fixed ·
        ${delta.disputedCount} disputed ·
        ${delta.reopenedCount} re-opened ·
        ${changedFiles.length} file${plural} changed
      </div>
      <button type="button" class="ghost active" data-show-round-diff="1">
        View Round Delta in Diff
      </button>
    </div>`;
}

function renderQuickJumps(state) {
  const jumps = [];
  if (state.visual) {
    const label = state.visual.appUrl ? "Inspect Live App" : "Review Visual";
    jumps.push(
      `<button type="button" class="quick-jump-btn" data-tab="visual">` +
        `${label}${ARROW_ICON}</button>`,
    );
  }
  const qCount = (state.planSegments ?? []).filter((s) => s.type === "question").length;
  if (state.planPath && state.planMarkdown?.trim()) {
    const suffix = qCount > 0 ? ` (${qCount})` : "";
    jumps.push(
      `<button type="button" class="quick-jump-btn" data-tab="plan">` +
        `Plan &amp; Questions${suffix}${ARROW_ICON}</button>`,
    );
  }
  const diffCount = (state.diffFiles ?? []).length;
  if (diffCount > 0) {
    jumps.push(
      `<button type="button" class="quick-jump-btn" data-tab="diff">` +
        `Diff Preview (${diffCount})${ARROW_ICON}</button>`,
    );
  }
  return jumps.length > 0 ? `<div class="quick-jumps">${jumps.join("")}</div>` : "";
}

function renderFileChip(f) {
  const lineSuffix = f.lines ? `:${esc(f.lines)}` : "";
  return [
    `<button type="button" class="chip" data-jump-file="${esc(f.path)}">`,
    `<code>${esc(f.path)}${lineSuffix}</code></button>`,
  ].join("");
}

function renderChanges(summary, readOnly, ctx) {
  if (summary.source === "derived") {
    if (summary.changes.length === 0) {
      return `
        <div class="empty">
          <p><strong>No changed files detected yet.</strong></p>
          <p>Make git edits or attach <code>--summary &lt;file.json|.md&gt;</code> for a walkthrough.</p>
        </div>`;
    }
    const cards = summary.changes
      .map((ch) => {
        const filesHtml = (ch.files ?? []).map(renderFileChip).join("");
        const intentHtml = ch.intent ? `<p class="change-intent">${esc(ch.intent)}</p>` : "";
        return `
          <article class="change-card" data-change-id="${esc(ch.id)}">
            <div class="change-head">
              <div class="change-title">${esc(ch.title)}</div>
            </div>
            ${intentHtml}
            <div class="chip-row">${filesHtml}</div>
          </article>`;
      })
      .join("");
    return `
      <div class="surface-note">
        Showing auto-derived diff stats because no <code>--summary</code> walkthrough was attached.
        Click any file below to jump into its diff.
      </div>
      ${cards}`;
  }

  if (summary.changes.length === 0) {
    return `
      <p class="empty">
        No change entries yet. Attach <code>--summary &lt;file.json|.md&gt;</code> or make git edits.
      </p>`;
  }

  const dis = readOnly ? " disabled" : "";
  return summary.changes
    .map((ch) => {
      const filesHtml = ch.files.map(renderFileChip).join("");
      const verifyHtml = ch.verification
        .map((v) => {
          const text = `${esc(v.kind)}: ${esc(v.label)} (${esc(v.status)})`;
          return `<span class="chip ${esc(v.status)}" title="${esc(v.ref ?? "")}">${text}</span>`;
        })
        .join("");
      const composerHere =
        !readOnly &&
        ctx.activeComposer &&
        ctx.activeComposer.surface === "walkthrough" &&
        ctx.activeComposer.target === ch.id
          ? ctx.renderComposer(ctx.activeComposer)
          : "";
      const intentHtml = ch.intent ? `<p class="change-intent">${esc(ch.intent)}</p>` : "";
      const uncertaintyHtml = ch.uncertainty
        ? `<div class="uncertainty-box">
             <span><strong>Check carefully:</strong> ${esc(ch.uncertainty)}</span>
           </div>`
        : "";

      return `
        <article class="change-card" data-change-id="${esc(ch.id)}">
          <div class="change-head">
            <div class="change-title">${esc(ch.title)}</div>
            <button type="button" class="ghost comment-trigger"
              data-walkthrough-comment="${esc(ch.id)}"
              data-walkthrough-label="${esc(ch.title)}"${dis}>Comment</button>
          </div>
          ${intentHtml}
          <div class="chip-row">${filesHtml}${verifyHtml}</div>
          ${uncertaintyHtml}
          ${composerHere}
        </article>`;
    })
    .join("");
}

function renderResolutions(resolutions, annotations, readOnly) {
  const resolutionList = Object.values(resolutions ?? {});
  if (resolutionList.length === 0) return "";

  const dis = readOnly ? " disabled" : "";
  const annById = new Map(annotations.map((a) => [a.id, a]));
  const unacceptedFixed = !readOnly
    ? resolutionList.filter((r) => {
        const a = annById.get(r.annotationId);
        return r.verdict === "fixed" && a && a.status !== "accepted";
      })
    : [];

  const acceptAllBtn =
    unacceptedFixed.length > 1
      ? `<button type="button" class="ghost active" data-accept-all-fixed="1">
           Accept all fixed (${unacceptedFixed.length})
         </button>`
      : "";

  const cards = resolutionList
    .map((res) => {
      const ann = annById.get(res.annotationId);
      if (!ann) return "";
      const isAccepted = ann.status === "accepted";
      const isReopened = ann.status === "reopened";
      const acceptHtml = !isAccepted
        ? `<button type="button" class="ghost"` +
          ` data-ann-status="accepted" data-ann-id="${esc(ann.id)}"${dis}>Accept fix</button>`
        : `<span class="chip accepted">Accepted</span>`;
      const reopenHtml = !isReopened
        ? `<button type="button" class="ghost"` +
          ` data-ann-status="reopened" data-ann-id="${esc(ann.id)}"${dis}>Re-open</button>`
        : `<span class="chip reopened">Re-opened</span>`;
      const evidenceHtml = res.evidence
        ? `<div class="evidence-row">${renderEvidenceChip(res, ann.id, { includeNote: true })}</div>`
        : "";

      return `
        <div class="change-card" data-walkthrough-ann="${esc(ann.id)}">
          <div class="change-head">
            <div>
              <span class="surface-tag">${esc(ann.surface)}</span>
              <strong>${esc(ann.target)}</strong> · ${esc(ann.anchor)}
              <span class="chip ${esc(res.verdict)}">${esc(res.verdict)}</span>
            </div>
            <div class="btn-row">${acceptHtml}${reopenHtml}</div>
          </div>
          <p style="margin:4px 0;font-size:12.5px;color:var(--muted)">
            Your note: ${esc(ann.comment)}
          </p>
          <div class="resolution-box ${esc(res.verdict)}">
            ${esc(res.explanation)}
            ${evidenceHtml}
          </div>
        </div>`;
    })
    .join("");

  return `
    <div style="margin-top:20px">
      <div class="change-head" style="align-items:center;margin-bottom:10px">
        <h2 class="section-heading" style="margin:0">Agent responses to prior feedback</h2>
        ${acceptAllBtn}
      </div>
      ${cards}
    </div>`;
}

export function renderWalkthrough(root, state, ctx) {
  if (!state) return;
  const { summary, deltaFromPrevious, roundNumber, annotations, resolutions } = state;
  const readOnly = Boolean(ctx.isReadOnly);

  const warningsHtml =
    Array.isArray(state.resolutionWarnings) && state.resolutionWarnings.length > 0
      ? `<div class="diff-notice">${state.resolutionWarnings.map((w) => esc(w)).join("<br>")}</div>`
      : "";

  const isReusedSummary =
    summary.source === "agent" &&
    typeof summary.capturedInRound === "number" &&
    summary.capturedInRound < roundNumber;

  const sourceBadge =
    summary.source === "agent"
      ? isReusedSummary
        ? `<span class="chip pending"` +
          ` title="No new --summary was provided for Round ${roundNumber}">` +
          `Reused from R${summary.capturedInRound}</span>`
        : `<span class="chip accepted">Agent walkthrough</span>`
      : `<span class="chip">Derived from git diff</span>`;

  const basePill = state.resolvedBaseRef
    ? `<span class="pill">Base: <code>${esc(state.resolvedBaseRef)}</code></span>`
    : "";
  const focusHtml = summary.nextAction
    ? `<p class="headline-focus"><strong>Focus:</strong> ${esc(summary.nextAction)}</p>`
    : "";

  const headlineHtml = `
    <div class="headline-card">
      <div class="chip-row">
        <span class="pill">Round ${roundNumber}</span>
        ${sourceBadge}
        ${basePill}
      </div>
      <h1>${esc(summary.headline)}</h1>
      ${focusHtml}
      ${renderQuickJumps(state)}
    </div>`;

  const risksHtml =
    summary.risks.length > 0
      ? `
        <div class="change-card">
          <div class="change-title">Risks &amp; caveats</div>
          <ul class="risk-list">
            ${summary.risks.map((r) => `<li>${esc(r)}</li>`).join("")}
          </ul>
        </div>`
      : "";

  root.innerHTML = [
    renderDeltaStrip(deltaFromPrevious),
    warningsHtml,
    headlineHtml,
    renderChanges(summary, readOnly, ctx),
    risksHtml,
    renderResolutions(resolutions, annotations, readOnly),
  ].join("");
}
