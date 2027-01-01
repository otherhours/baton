import { esc, inlineMd, renderMarkdown, safeHref } from "../markdown.js";

function renderQuestionCard(q, answer, readOnly, sessionId) {
  const selected = answer ? answer.selected : q.defaultSelected ?? [];
  const note = answer?.note ?? "";
  const textVal = answer?.text ?? "";
  const dis = readOnly ? " disabled" : "";

  const imagesHtml = (q.images ?? [])
    .map((img) => {
      const src = safeHref(img.resolvedUrl || img.src, sessionId);
      if (!src) return "";
      return `<img src="${esc(src)}" alt="${esc(img.alt)}" style="max-width:100%;border-radius:6px;margin:6px 0;border:1px solid var(--border)" />`;
    })
    .join("");

  let inputHtml = "";
  if (q.kind === "text") {
    inputHtml = `<textarea class="q-text" data-question-text="${esc(q.id)}" placeholder="Write your answer..."${dis}>${esc(textVal)}</textarea>`;
  } else {
    const inputType = q.kind === "multi" ? "checkbox" : "radio";
    inputHtml = q.choices
      .map((choice) => {
        const isSelected = selected.includes(choice.label);
        const choiceImgs = (choice.images ?? [])
          .map((img) => {
            const src = safeHref(img.resolvedUrl || img.src, sessionId);
            return src
              ? `<br><img src="${esc(src)}" alt="${esc(img.alt)}" style="max-width:260px;border-radius:6px;margin-top:6px;border:1px solid var(--border)" />`
              : "";
          })
          .join("");
        return `
          <label class="choice ${isSelected ? "selected" : ""}">
            <input type="${inputType}" name="q-${esc(q.id)}" value="${esc(choice.label)}"
              data-question-id="${esc(q.id)}" data-question-kind="${esc(q.kind)}" ${isSelected ? "checked" : ""}${dis} />
            <span>
              <strong>${inlineMd(choice.label, sessionId)}</strong>
              ${choice.recommended ? '<span class="rec-badge">Recommended</span>' : ""}
              ${choice.detail ? `<br><span style="color:var(--muted)">${inlineMd(choice.detail, sessionId)}</span>` : ""}
              ${choiceImgs}
            </span>
          </label>`;
      })
      .join("");
  }

  const kindBadge =
    q.kind === "multi"
      ? '<span class="chip">Multi-select</span>'
      : q.kind === "text"
        ? '<span class="chip">Free text</span>'
        : "";
  const settledBadge = q.settled ? '<span class="chip accepted">Settled</span>' : "";

  return `
    <div class="question-card ${q.settled ? "settled" : ""}" data-qid="${esc(q.id)}">
      <fieldset class="question-fieldset">
        <legend class="question-legend">${esc(q.id)} · ${inlineMd(q.prompt, sessionId)} ${kindBadge} ${settledBadge}</legend>
        ${q.context ? `<div class="question-context">${inlineMd(q.context, sessionId)}</div>` : ""}
        ${imagesHtml}
        ${inputHtml}
      </fieldset>
      <input class="q-note" type="text" placeholder="Optional note for ${esc(q.id)}..."
        aria-label="Optional note for ${esc(q.id)}"
        data-question-note="${esc(q.id)}" value="${esc(note)}"${dis} />
    </div>`;
}

export function renderPlan(root, state, ctx) {
  if (!state) return;
  if (!state.planPath || !state.planMarkdown.trim()) {
    root.innerHTML = `<p class="empty">No plan attached to this round. Pass <code>--plan path/to/plan.md</code> when reviewing a spec or open decisions.</p>`;
    return;
  }

  const readOnly = Boolean(ctx.isReadOnly);
  const planAnns = state.annotations.filter((a) => a.surface === "plan");
  const annCountBySection = new Map();
  for (const a of planAnns) {
    const sec = a.anchor.replace(/^section:\s*/i, "");
    annCountBySection.set(sec, (annCountBySection.get(sec) ?? 0) + 1);
  }

  const warningsHtml =
    state.parseWarnings?.length > 0
      ? `<div class="diff-notice">${state.parseWarnings.map((w) => `Line ${w.line}: ${esc(w.message)}`).join("<br>")}</div>`
      : "";

  const composerHtml =
    !readOnly && ctx.activeComposer && ctx.activeComposer.surface === "plan"
      ? ctx.renderComposer(ctx.activeComposer)
      : "";
  const composerAnchor = !readOnly && ctx.activeComposer?.surface === "plan"
    ? ctx.activeComposer.anchor
    : null;
  let composerMounted = false;

  const mdOptions = {
    sessionId: state.sessionId,
    headingCommentButtons: true,
    annotationCountBySection: annCountBySection,
    readOnly,
    inlineComposerAnchor: composerAnchor,
    inlineComposerHtml: composerHtml,
    onComposerMounted: () => { composerMounted = true; },
  };

  let bodyHtml = "";
  if (Array.isArray(state.planSegments) && state.planSegments.length > 0) {
    bodyHtml = state.planSegments
      .map((seg) => {
        if (seg.type === "markdown") {
          return renderMarkdown(seg.content, mdOptions);
        }
        if (seg.type === "question" && seg.question) {
          return renderQuestionCard(seg.question, state.answers[seg.question.id], readOnly, state.sessionId);
        }
        return "";
      })
      .join("\n");
  } else {
    bodyHtml = renderMarkdown(state.planMarkdown, mdOptions);
  }

  const fallbackComposerHtml = composerHtml && !composerMounted ? composerHtml : "";

  const inlineAnnsHtml =
    planAnns.length > 0
      ? `<div style="margin-top:16px">
          <h3 style="font-size:13.5px;margin:0 0 6px;color:var(--muted)">Plan annotations</h3>
          ${planAnns
            .map(
              (a) =>
                `<div class="inline-ann" data-inline-ann="${esc(a.id)}"><strong>${esc(a.anchor)}</strong> (${esc(a.status)}): ${esc(a.comment)}</div>`,
            )
            .join("")}
        </div>`
      : "";

  root.innerHTML = `<div class="plan-content">${warningsHtml}${bodyHtml}${fallbackComposerHtml}${inlineAnnsHtml}</div>`;
}
