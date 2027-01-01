import { esc } from "../markdown.js";

export function getVisibleDiffFiles(state, diffScope) {
  if (!state) return [];
  const hasDelta = Boolean(state.deltaFromPrevious);
  if (!hasDelta || diffScope !== "delta") return state.diffFiles ?? [];
  const deltaMap = new Map(
    (state.deltaFromPrevious?.filesChangedSinceLastRound ?? []).map((d) => [d.path, d]),
  );
  return (state.diffFiles ?? []).filter((f) => {
    const d = deltaMap.get(f.path);
    return d && d.status !== "unchanged";
  });
}

export function renderDiff(root, state, ctx) {
  if (!state) return;
  const readOnly = Boolean(ctx.isReadOnly);
  const refLabel = state.resolvedBaseRef ?? state.baseRef ?? "auto";
  const hasDelta = Boolean(state.deltaFromPrevious);
  const deltaMap = new Map(
    (state.deltaFromPrevious?.filesChangedSinceLastRound ?? []).map((d) => [d.path, d]),
  );

  const filterBar = hasDelta
    ? `
      <div class="btn-row">
        <button type="button" class="chip ${ctx.diffScope === "delta" ? "active" : ""}" data-diff-scope="delta">Changed since Round ${state.deltaFromPrevious.fromRound}</button>
        <button type="button" class="chip ${ctx.diffScope === "all" ? "active" : ""}" data-diff-scope="all">Full vs ${esc(refLabel)}</button>
      </div>`
    : "";

  const visibleFiles = getVisibleDiffFiles(state, ctx.diffScope);

  const metaHtml = `
    <div class="diff-meta">
      <span class="pill">Base: <code>${esc(refLabel)}</code></span>
      <span class="pill">${visibleFiles.length} file${visibleFiles.length === 1 ? "" : "s"} shown</span>
      ${filterBar}
    </div>
    ${state.diffFallbackReason ? `<div class="diff-notice">${esc(state.diffFallbackReason)}</div>` : ""}
    ${state.diffError ? `<div class="diff-error">${esc(state.diffError)}</div>` : ""}`;

  if (visibleFiles.length === 0) {
    root.innerHTML =
      metaHtml +
      (state.diffError
        ? ""
        : `<p class="empty">${ctx.diffScope === "delta" ? "No files changed since the previous round." : `No diff files found against base ref <code>${esc(refLabel)}</code>.`}</p>`);
    return;
  }

  const diffAnnsByKey = new Map();
  for (const ann of state.annotations) {
    if (ann.surface !== "diff") continue;
    const key = `${ann.target}::${ann.anchor}::${ann.side ?? "new"}`;
    const list = diffAnnsByKey.get(key) ?? [];
    list.push(ann);
    diffAnnsByKey.set(key, list);
  }

  const filesHtml = visibleFiles
    .map((file) => {
      const fileDelta = deltaMap.get(file.path);
      const badge =
        fileDelta && fileDelta.status !== "unchanged"
          ? `<span class="chip ${fileDelta.status === "added" ? "pass" : "pending"}">${esc(fileDelta.status)} vs R${state.deltaFromPrevious.fromRound}</span>`
          : file.status && file.status !== "modified"
            ? `<span class="chip">${esc(file.status)}</span>`
            : "";

      const rows = file.lines
        .map((line) => {
          const isCommentable = !readOnly && line.kind !== "hunk";
          const anchor = line.kind === "del" ? `line ${line.oldLine}` : `line ${line.newLine}`;
          const side = line.kind === "del" ? "old" : "new";
          const key = `${file.path}::${anchor}::${side}`;
          const lineAnns = diffAnnsByKey.get(key) ?? [];
          const rowActive =
            !readOnly &&
            ctx.activeComposer &&
            ctx.activeComposer.surface === "diff" &&
            ctx.activeComposer.target === file.path &&
            ctx.activeComposer.anchor === anchor &&
            ctx.activeComposer.side === side;

          const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
          const codeText = line.kind === "hunk" ? line.text : `${prefix}${line.text}`;

          const inlineHtml =
            lineAnns.length > 0
              ? `<tr class="inline-ann-row"><td colspan="3">${lineAnns
                  .map((a) => {
                    const res = state.resolutions?.[a.id];
                    return `
                      <div class="inline-ann" data-inline-ann="${esc(a.id)}">
                        <span class="chip ${esc(a.status)}">${esc(a.status)}</span>
                        <strong>${esc(a.source)}:</strong> ${esc(a.comment)}
                        ${res ? `<div style="margin-top:3px;color:var(--muted)"><em>${esc(res.verdict)}:</em> ${esc(res.explanation)}</div>` : ""}
                      </div>`;
                  })
                  .join("")}</td></tr>`
              : "";

          return `
            <tr class="${line.kind} ${isCommentable ? "commentable" : ""} ${lineAnns.length > 0 ? "has-ann" : ""}"
              ${isCommentable ? `data-diff-target="${esc(file.path)}" data-diff-anchor="${esc(anchor)}" data-diff-side="${side}"` : ""}>
              <td class="ln">${line.oldLine ?? ""}</td>
              <td class="ln">${line.newLine ?? ""}</td>
              <td class="code">${esc(codeText)}</td>
            </tr>
            ${inlineHtml}
            ${rowActive ? `<tr><td colspan="3">${ctx.renderComposer(ctx.activeComposer)}</td></tr>` : ""}`;
        })
        .join("");

      return `
        <div class="diff-file" data-diff-file="${esc(file.path)}">
          <div class="diff-file-head">
            <span>${esc(file.oldPath && file.renamed ? `${file.oldPath} → ${file.path}` : file.path)}</span>
            ${badge}
          </div>
          <table class="diff-table"><tbody>${rows}</tbody></table>
        </div>`;
    })
    .join("");

  root.innerHTML = metaHtml + filesHtml;
}
