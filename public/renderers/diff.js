import { esc } from "../markdown.js";

const CODE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sql|css|scss|less|json|ya?ml|toml|sh|bash|zsh)$/i;

const KW_RE =
  /(?<![\w-])(import|export|from|const|let|var|function|async|await|return|if|else|for|of|in|while|class|interface|type|extends|implements|new|try|catch|finally|throw|def|fn|pub|struct|impl|match|SELECT|FROM|WHERE|JOIN|INSERT|UPDATE|DELETE|CREATE|TRUE|FALSE|null|undefined|true|false|None|True|False)(?![\w-])/g;

function highlightCodeLine(raw, filePath) {
  const escaped = esc(raw);
  if (!CODE_EXT_RE.test(filePath ?? "")) {
    return escaped;
  }
  const slots = [];
  const stash = (html) => `\u0000T${slots.push(html) - 1}\u0000`;
  let s = escaped
    .replace(/(&quot;(?:(?!&quot;).)*&quot;|&#39;(?:(?!&#39;).)*&#39;|`[^`]*`)/g, (m) =>
      stash(`<span class="tok-str">${m}</span>`),
    )
    .replace(/(^|\s)(\/\/.*|#\s.*)$/, (_m, lead, cmt) => `${lead}${stash(`<span class="tok-cmt">${cmt}</span>`)}`)
    .replace(KW_RE, (m) => stash(`<span class="tok-kw">${m}</span>`))
    .replace(/\b(\d+(?:\.\d+)?)\b/g, (m) => stash(`<span class="tok-num">${m}</span>`));
  return s.replace(/\u0000T(\d+)\u0000/g, (_m, i) => slots[Number(i)] ?? "");
}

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

  let totalAdds = 0;
  let totalDels = 0;
  for (const file of visibleFiles) {
    for (const line of file.lines ?? []) {
      if (line.kind === "add") totalAdds++;
      else if (line.kind === "del") totalDels++;
    }
  }

  const statSummaryHtml =
    visibleFiles.length > 0
      ? `<span class="diff-totals"><span class="stat-add">+${totalAdds}</span><span class="stat-del">-${totalDels}</span></span>`
      : "";

  const metaHtml = `
    <div class="diff-meta">
      <span class="pill">Base: <code>${esc(refLabel)}</code></span>
      <span class="pill">${visibleFiles.length} file${visibleFiles.length === 1 ? "" : "s"} shown</span>
      ${statSummaryHtml}
      ${filterBar}
    </div>
      ${state.diffFallbackReason ? `<div class="diff-notice">${esc(state.diffFallbackReason)}</div>` : ""}
      ${state.untrackedTruncated ? `<div class="diff-notice">More than 200 untracked files detected; only the first 200 untracked files are shown in this diff.</div>` : ""}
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

  const fileJumpBar =
    visibleFiles.length > 1
      ? `<div class="diff-jump-bar" aria-label="Jump to changed file">${visibleFiles
          .map((f) => {
            const parts = f.path.split("/");
            const shortName = parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : f.path;
            return `<button type="button" class="chip diff-jump-chip" data-jump-file="${esc(f.path)}" title="${esc(f.path)}"><code>${esc(shortName)}</code></button>`;
          })
          .join("")}</div>`
      : "";

  const filesHtml = visibleFiles
    .map((file) => {
      const fileDelta = deltaMap.get(file.path);
      const badge =
        fileDelta && fileDelta.status !== "unchanged"
          ? `<span class="chip ${fileDelta.status === "added" ? "pass" : "pending"}">${esc(fileDelta.status)} vs R${state.deltaFromPrevious.fromRound}</span>`
          : file.status && file.status !== "modified"
            ? `<span class="chip">${esc(file.status)}</span>`
            : "";

      let adds = 0;
      let dels = 0;
      for (const line of file.lines) {
        if (line.kind === "add") adds++;
        else if (line.kind === "del") dels++;
      }
      const statsHtml =
        adds > 0 || dels > 0
          ? `<span class="diff-file-stats" aria-label="${adds} additions, ${dels} deletions">${adds > 0 ? `<span class="stat-add">+${adds}</span>` : ""}${dels > 0 ? `<span class="stat-del">-${dels}</span>` : ""}</span>`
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
          const codeHtml =
            line.kind === "hunk"
              ? esc(line.text)
              : `<span class="diff-sigil">${esc(prefix)}</span>${highlightCodeLine(line.text, file.path)}`;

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
              ${isCommentable ? `tabindex="0" role="button" aria-label="Comment on ${esc(file.path)} ${esc(anchor)}" data-diff-target="${esc(file.path)}" data-diff-anchor="${esc(anchor)}" data-diff-side="${side}" data-diff-line-num="${line.kind === "del" ? line.oldLine ?? "" : line.newLine ?? ""}" data-diff-line-text="${esc(line.text.slice(0, 200))}"` : ""}>
              <td class="ln">${line.oldLine ?? ""}</td>
              <td class="ln ln-sep">${line.newLine ?? ""}</td>
              <td class="code">${codeHtml}</td>
            </tr>
            ${inlineHtml}
            ${rowActive ? `<tr><td colspan="3">${ctx.renderComposer(ctx.activeComposer)}</td></tr>` : ""}`;
        })
        .join("");

      return `
        <div class="diff-file" data-diff-file="${esc(file.path)}">
          <div class="diff-file-head">
            <span class="diff-file-path">${esc(file.oldPath && file.renamed ? `${file.oldPath} → ${file.path}` : file.path)}</span>
            <span class="btn-row">${statsHtml}${badge}</span>
          </div>
          <div class="diff-table-wrap">
            <table class="diff-table"><colgroup><col class="col-ln" /><col class="col-ln" /><col /></colgroup><tbody>${rows}</tbody></table>
          </div>
        </div>`;
    })
    .join("");

  root.innerHTML = metaHtml + fileJumpBar + filesHtml;
}
