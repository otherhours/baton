import { esc, renderMarkdown } from "../markdown.js";

function splitPlanIntoSegments(md) {
  const lines = String(md ?? "").split(/\r?\n/);
  const segments = [];
  let mdBuf = [];
  let qIndex = 0;
  let i = 0;

  const flush = () => {
    const text = mdBuf.join("\n");
    if (text.trim()) segments.push({ type: "md", text });
    mdBuf = [];
  };

  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === ":::question" || t === ":::question-multi" || t === ":::question-text") {
      flush();
      qIndex += 1;
      segments.push({ type: "question", index: qIndex - 1 });
      i += 1;
      while (i < lines.length && lines[i].trim() !== ":::") {
        if (
          lines[i].trim() === ":::question" ||
          lines[i].trim() === ":::question-multi" ||
          lines[i].trim() === ":::question-text"
        ) {
          break;
        }
        i += 1;
      }
      if (i < lines.length && lines[i].trim() === ":::") i += 1;
      continue;
    }
    mdBuf.push(lines[i]);
    i += 1;
  }
  flush();
  return segments;
}

function renderQuestionCard(q, answer) {
  const selected = answer ? answer.selected : q.defaultSelected ?? [];
  const note = answer?.note ?? "";
  const textVal = answer?.text ?? "";

  const imagesHtml = (q.images ?? [])
    .map((img) => {
      const src = img.resolvedUrl || img.src;
      if (!src) return "";
      return `<img src="${esc(src)}" alt="${esc(img.alt)}" style="max-width:100%;border-radius:6px;margin:6px 0;border:1px solid var(--border)" />`;
    })
    .join("");

  let inputHtml = "";
  if (q.kind === "text") {
    inputHtml = `<textarea class="q-text" data-question-text="${esc(q.id)}" placeholder="Write your answer...">${esc(textVal)}</textarea>`;
  } else {
    const inputType = q.kind === "multi" ? "checkbox" : "radio";
    inputHtml = q.choices
      .map((choice) => {
        const isSelected = selected.includes(choice.label);
        const choiceImgs = (choice.images ?? [])
          .map((img) => {
            const src = img.resolvedUrl || img.src;
            return src
              ? `<br><img src="${esc(src)}" alt="${esc(img.alt)}" style="max-width:260px;border-radius:6px;margin-top:6px;border:1px solid var(--border)" />`
              : "";
          })
          .join("");
        return `
          <label class="choice ${isSelected ? "selected" : ""}">
            <input type="${inputType}" name="q-${esc(q.id)}" value="${esc(choice.label)}"
              data-question-id="${esc(q.id)}" data-question-kind="${esc(q.kind)}" ${isSelected ? "checked" : ""} />
            <span>
              <strong>${esc(choice.label)}</strong>
              ${choice.recommended ? '<span class="rec-badge">Recommended</span>' : ""}
              ${choice.detail ? `<br><span style="color:var(--muted)">${esc(choice.detail)}</span>` : ""}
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
      <div class="question-title">${esc(q.id)} · ${esc(q.prompt)} ${kindBadge} ${settledBadge}</div>
      ${q.context ? `<div class="question-context">${esc(q.context)}</div>` : ""}
      ${imagesHtml}
      ${inputHtml}
      <input class="q-note" type="text" placeholder="Optional note for ${esc(q.id)}..."
        data-question-note="${esc(q.id)}" value="${esc(note)}" />
    </div>`;
}

export function renderPlan(root, state, ctx) {
  if (!state) return;
  if (!state.planPath || !state.planMarkdown.trim()) {
    root.innerHTML = `<p class="empty">No plan attached to this round. Pass <code>--plan path/to/plan.md</code> when reviewing a spec or open decisions.</p>`;
    return;
  }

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

  const segments = splitPlanIntoSegments(state.planMarkdown);
  const bodyHtml = segments
    .map((seg) => {
      if (seg.type === "md") {
        return renderMarkdown(seg.text, {
          sessionId: state.sessionId,
          headingCommentButtons: true,
          annotationCountBySection: annCountBySection,
        });
      }
      const q = state.questions[seg.index];
      if (!q) return "";
      return renderQuestionCard(q, state.answers[q.id]);
    })
    .join("\n");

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

  const composerHtml =
    ctx.activeComposer && ctx.activeComposer.surface === "plan"
      ? ctx.renderComposer(ctx.activeComposer)
      : "";

  root.innerHTML = `<div class="plan-content">${warningsHtml}${bodyHtml}${composerHtml}${inlineAnnsHtml}</div>`;
}
