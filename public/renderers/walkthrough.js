import { esc } from "../markdown.js";

export function renderWalkthrough(root, state, ctx) {
  if (!state) return;
  const { summary, deltaFromPrevious, roundNumber, annotations, resolutions } = state;
  const readOnly = Boolean(ctx.isReadOnly);
  const dis = readOnly ? " disabled" : "";

  let deltaHtml = "";
  if (deltaFromPrevious) {
    const changedFiles = deltaFromPrevious.filesChangedSinceLastRound.filter(
      (f) => f.status !== "unchanged",
    );
    deltaHtml = `
      <div class="delta-strip">
        <div>
          <strong>Since Round ${deltaFromPrevious.fromRound}:</strong>
          ${deltaFromPrevious.resolvedCount} fixed ·
          ${deltaFromPrevious.disputedCount} disputed ·
          ${deltaFromPrevious.reopenedCount} re-opened ·
          ${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"} changed
        </div>
        <button type="button" class="ghost active" data-show-round-diff="1">View Round Delta in Diff</button>
      </div>`;
  }

  const sourceBadge =
    summary.source === "agent"
      ? `<span class="chip accepted">Agent walkthrough</span>`
      : `<span class="chip">Derived from git diff</span>`;

  const arrowIcon = `<svg class="ui-icon ui-icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9m0 0-3.2-3.2M12.5 8l-3.2 3.2"/></svg>`;
  const quickJumps = [];
  if (state.visual) {
    quickJumps.push(
      `<button type="button" class="quick-jump-btn" data-tab="visual">${state.visual.appUrl ? "Inspect Live App" : "Review Visual"}${arrowIcon}</button>`,
    );
  }
  const qCount = (state.planSegments ?? []).filter((s) => s.type === "question").length;
  if (state.planPath && state.planMarkdown?.trim()) {
    quickJumps.push(
      `<button type="button" class="quick-jump-btn" data-tab="plan">Plan &amp; Questions${qCount > 0 ? ` (${qCount})` : ""}${arrowIcon}</button>`,
    );
  }
  const diffCount = (state.diffFiles ?? []).length;
  if (diffCount > 0) {
    quickJumps.push(
      `<button type="button" class="quick-jump-btn" data-tab="diff">Diff Preview (${diffCount})${arrowIcon}</button>`,
    );
  }

  const headlineHtml = `
    <div class="headline-card">
      <div class="chip-row">
        <span class="pill">Round ${roundNumber}</span>
        ${sourceBadge}
        ${state.resolvedBaseRef ? `<span class="pill">Base: <code>${esc(state.resolvedBaseRef)}</code></span>` : ""}
      </div>
      <h1>${esc(summary.headline)}</h1>
      ${summary.nextAction ? `<p class="headline-focus"><strong>Focus:</strong> ${esc(summary.nextAction)}</p>` : ""}
      ${quickJumps.length > 0 ? `<div class="quick-jumps">${quickJumps.join("")}</div>` : ""}
    </div>`;

  let changesHtml = "";
  if (summary.source === "derived") {
    changesHtml =
      summary.changes.length === 0
        ? `<div class="empty"><p><strong>No changed files detected yet.</strong></p><p>Make git edits or attach <code>--summary &lt;file.json|.md&gt;</code> for a plain-English walkthrough.</p></div>`
        : `
          <div class="surface-note">
            Showing auto-derived diff stats because no <code>--summary</code> walkthrough was attached. Click any file below to jump into its diff.
          </div>
          ${summary.changes
            .map((ch) => {
              const filesHtml = (ch.files ?? [])
                .map(
                  (f) =>
                    `<button type="button" class="chip" data-jump-file="${esc(f.path)}"><code>${esc(f.path)}</code></button>`,
                )
                .join("");
              return `
                <article class="change-card" data-change-id="${esc(ch.id)}">
                  <div class="change-head">
                    <div class="change-title">${esc(ch.title)}</div>
                  </div>
                  ${ch.intent ? `<p class="change-intent">${esc(ch.intent)}</p>` : ""}
                  <div class="chip-row">${filesHtml}</div>
                </article>`;
            })
            .join("")}`;
  } else {
    changesHtml =
      summary.changes.length === 0
        ? `<p class="empty">No change entries yet. Attach <code>--summary &lt;file.json|.md&gt;</code> or make git edits to populate the walkthrough.</p>`
        : summary.changes
            .map((ch) => {
              const filesHtml = ch.files
                .map(
                  (f) =>
                    `<button type="button" class="chip" data-jump-file="${esc(f.path)}"><code>${esc(f.path)}${f.lines ? `:${esc(f.lines)}` : ""}</code></button>`,
                )
                .join("");
              const verifyHtml = ch.verification
                .map(
                  (v) =>
                    `<span class="chip ${esc(v.status)}" title="${esc(v.ref ?? "")}">${esc(v.kind)}: ${esc(v.label)} (${esc(v.status)})</span>`,
                )
                .join("");
              const composerHere =
                !readOnly &&
                ctx.activeComposer &&
                ctx.activeComposer.surface === "walkthrough" &&
                ctx.activeComposer.target === ch.id
                  ? ctx.renderComposer(ctx.activeComposer)
                  : "";

              return `
                <article class="change-card" data-change-id="${esc(ch.id)}">
                  <div class="change-head">
                    <div class="change-title">${esc(ch.title)}</div>
                    <button type="button" class="ghost comment-trigger" data-walkthrough-comment="${esc(ch.id)}" data-walkthrough-label="${esc(ch.title)}"${dis}>Comment</button>
                  </div>
                  ${ch.intent ? `<p class="change-intent">${esc(ch.intent)}</p>` : ""}
                  <div class="chip-row">${filesHtml}${verifyHtml}</div>
                  ${ch.uncertainty ? `<div class="uncertainty-box"><span><strong>Check carefully:</strong> ${esc(ch.uncertainty)}</span></div>` : ""}
                  ${composerHere}
                </article>`;
            })
            .join("");
  }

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

  const resolutionList = Object.values(resolutions ?? {});
  let resolutionsHtml = "";
  if (resolutionList.length > 0) {
    const annById = new Map(annotations.map((a) => [a.id, a]));
    const unacceptedFixed = !readOnly
      ? resolutionList.filter((r) => {
          const a = annById.get(r.annotationId);
          return r.verdict === "fixed" && a && a.status !== "accepted";
        })
      : [];
    resolutionsHtml = `
      <div style="margin-top:20px">
        <div class="change-head" style="align-items:center;margin-bottom:10px">
          <h2 class="section-heading" style="margin:0">Agent responses to prior feedback</h2>
          ${unacceptedFixed.length > 1 ? `<button type="button" class="ghost active" data-accept-all-fixed="1">Accept all fixed (${unacceptedFixed.length})</button>` : ""}
        </div>
        ${resolutionList
          .map((res) => {
            const ann = annById.get(res.annotationId);
            if (!ann) return "";
            const isAccepted = ann.status === "accepted";
            const isReopened = ann.status === "reopened";
            return `
              <div class="change-card" data-walkthrough-ann="${esc(ann.id)}">
                <div class="change-head">
                  <div>
                    <span class="surface-tag">${esc(ann.surface)}</span>
                    <strong>${esc(ann.target)}</strong> · ${esc(ann.anchor)}
                    <span class="chip ${esc(res.verdict)}">${esc(res.verdict)}</span>
                  </div>
                  <div class="btn-row">
                    ${
                      !isAccepted
                        ? `<button type="button" class="ghost" data-ann-status="accepted" data-ann-id="${esc(ann.id)}"${dis}>Accept fix</button>`
                        : `<span class="chip accepted">Accepted</span>`
                    }
                    ${
                      !isReopened
                        ? `<button type="button" class="ghost" data-ann-status="reopened" data-ann-id="${esc(ann.id)}"${dis}>Re-open</button>`
                        : `<span class="chip reopened">Re-opened</span>`
                    }
                  </div>
                </div>
                <p style="margin:4px 0;font-size:12.5px;color:var(--muted)">Your note: ${esc(ann.comment)}</p>
                <div class="resolution-box ${esc(res.verdict)}">
                  ${esc(res.explanation)}
                  ${res.evidence ? `<div style="margin-top:4px;font-family:var(--mono);font-size:11px;color:var(--muted)">${esc(res.evidence.kind)}: ${esc(res.evidence.ref)}${res.evidence.note ? ` — ${esc(res.evidence.note)}` : ""}</div>` : ""}
                </div>
              </div>`;
          })
          .join("")}
      </div>`;
  }

  root.innerHTML = deltaHtml + headlineHtml + changesHtml + risksHtml + resolutionsHtml;
}
