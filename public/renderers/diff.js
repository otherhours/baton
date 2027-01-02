import { esc } from "../markdown.js";
import { isRowInDiffRange } from "../state.js";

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
  const strRe = /(&quot;(?:(?!&quot;).)*&quot;|&#39;(?:(?!&#39;).)*&#39;|`[^`]*`)/g;
  const cmtRe = /(^|\s)(\/\/.*|#\s.*)$/;
  const highlighted = escaped
    .replace(strRe, (m) => stash(`<span class="tok-str">${m}</span>`))
    .replace(cmtRe, (_m, lead, cmt) => `${lead}${stash(`<span class="tok-cmt">${cmt}</span>`)}`)
    .replace(KW_RE, (m) => stash(`<span class="tok-kw">${m}</span>`))
    .replace(/\b(\d+(?:\.\d+)?)\b/g, (m) => stash(`<span class="tok-num">${m}</span>`));
  return highlighted.replace(/\u0000T(\d+)\u0000/g, (_m, i) => slots[Number(i)] ?? "");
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

function renderDeltaRows(file, fileDeltaPreview, fromRound, refLabel) {
  const addedCount = fileDeltaPreview.deltaAddedLines ?? fileDeltaPreview.addedLines ?? 0;
  const removedCount = fileDeltaPreview.deltaRemovedLines ?? fileDeltaPreview.removedLines ?? 0;
  const bodyRows = fileDeltaPreview.deltaLines
    .map((line) => {
      if (line.kind === "hunk") {
        const label = line.text.replace(/previous round/g, `Round ${fromRound}`);
        return [
          `<tr class="hunk">`,
          `<td class="ln ln-sep"></td>`,
          `<td class="code">${esc(label)}</td>`,
          `</tr>`,
        ].join("");
      }
      const sigil = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
      const lineNum = line.kind === "del" ? line.oldLine : (line.newLine ?? line.oldLine);
      const lnText = typeof lineNum === "number" ? String(lineNum) : "";
      const noteText = line.note
        ? `<span class="delta-line-note">${esc(line.note.replace(/previous round/g, `R${fromRound}`))}</span>`
        : "";
      return [
        `<tr class="${line.kind}">`,
        `<td class="ln ln-sep">${lnText}</td>`,
        `<td class="code"><span class="diff-sigil">${sigil}</span>`,
        `${highlightCodeLine(line.text, file.path)}${noteText}</td>`,
        `</tr>`,
      ].join("");
    })
    .join("");

  const truncBanner = fileDeltaPreview.deltaTruncated
    ? `<div class="delta-preview-banner">
         Showing first ${fileDeltaPreview.deltaLines.length} lines changed since Round ${fromRound}.
         Click <strong>Show full vs ${esc(refLabel)}</strong> to view the entire file diff.
       </div>`
    : `<div class="delta-preview-banner">
         Changed since Round ${fromRound}:
         <span class="stat-add">+${addedCount}</span>
         <span class="stat-del">-${removedCount}</span>
       </div>`;

  return `
    ${truncBanner}
    <div class="diff-table-wrap">
      <table class="diff-table delta-table">
        <colgroup><col class="col-ln" /><col /></colgroup>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>`;
}

function renderInlineAnnotations(lineAnns, resolutions) {
  if (lineAnns.length === 0) return "";
  const cards = lineAnns
    .map((a) => {
      const res = resolutions?.[a.id];
      const resHtml = res
        ? `<div style="margin-top:3px;color:var(--muted)">
             <em>${esc(res.verdict)}:</em> ${esc(res.explanation)}
           </div>`
        : "";
      return `
        <div class="inline-ann" data-inline-ann="${esc(a.id)}">
          <span class="chip ${esc(a.status)}">${esc(a.status)}</span>
          <strong>${esc(a.source)}:</strong> ${esc(a.comment)}
          ${resHtml}
        </div>`;
    })
    .join("");
  return `<tr class="inline-ann-row"><td colspan="3">${cards}</td></tr>`;
}

function renderFileBadge(file, fileDelta, fromRound) {
  if (fileDelta && fileDelta.status !== "unchanged") {
    const tone = fileDelta.status === "added" ? "pass" : "pending";
    return `<span class="chip ${tone}">${esc(fileDelta.status)} vs R${fromRound}</span>`;
  }
  if (file.status && file.status !== "modified") {
    return `<span class="chip">${esc(file.status)}</span>`;
  }
  return "";
}

function renderFileJumpBar(visibleFiles) {
  if (visibleFiles.length <= 1) return "";
  const chips = visibleFiles
    .map((f) => {
      const parts = f.path.split("/");
      const shortName = parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : f.path;
      return [
        `<button type="button" class="chip diff-jump-chip"`,
        ` data-jump-file="${esc(f.path)}"`,
        ` title="${esc(f.path)}"><code>${esc(shortName)}</code></button>`,
      ].join("");
    })
    .join("");
  return `<div class="diff-jump-bar" aria-label="Jump to changed file">${chips}</div>`;
}

export function renderDiff(root, state, ctx) {
  if (!state) return;
  const readOnly = Boolean(ctx.isReadOnly);
  const refLabel = state.resolvedBaseRef ?? state.baseRef ?? "auto";
  const hasDelta = Boolean(state.deltaFromPrevious);
  const fromRound = state.deltaFromPrevious?.fromRound;
  const deltaMap = new Map(
    (state.deltaFromPrevious?.filesChangedSinceLastRound ?? []).map((d) => [d.path, d]),
  );
  const deltaPreviewMap = new Map(
    (state.deltaFromPrevious?.fileDeltaPreviews ?? []).map((d) => [d.path, d]),
  );
  const expandedDeltaFiles = ctx.expandedDeltaFiles ?? new Set();

  const filterBar = hasDelta
    ? `
      <div class="btn-row">
        <button type="button" class="chip ${ctx.diffScope === "delta" ? "active" : ""}"
          data-diff-scope="delta">Changed since Round ${fromRound}</button>
        <button type="button" class="chip ${ctx.diffScope === "all" ? "active" : ""}"
          data-diff-scope="all">Full vs ${esc(refLabel)}</button>
      </div>`
    : "";

  const visibleFiles = getVisibleDiffFiles(state, ctx.diffScope);

  let totalAdds = 0;
  let totalDels = 0;
  for (const file of visibleFiles) {
    for (const line of file.lines ?? []) {
      if (line.kind === "add") totalAdds += 1;
      else if (line.kind === "del") totalDels += 1;
    }
  }

  const statSummaryHtml =
    visibleFiles.length > 0
      ? [
          `<span class="diff-totals">`,
          `<span class="stat-add">+${totalAdds}</span>`,
          `<span class="stat-del">-${totalDels}</span>`,
          `</span>`,
        ].join("")
      : "";

  const fallbackHtml = state.diffFallbackReason
    ? `<div class="diff-notice">${esc(state.diffFallbackReason)}</div>`
    : "";
  const untrackedHtml = state.untrackedTruncated
    ? `<div class="diff-notice">
         More than 200 untracked files detected; only the first 200 untracked files are shown.
       </div>`
    : "";
  const errorHtml = state.diffError
    ? `<div class="diff-error">${esc(state.diffError)}</div>`
    : "";

  const metaHtml = `
    <div class="diff-meta">
      <span class="pill">Base: <code>${esc(refLabel)}</code></span>
      <span class="pill">${visibleFiles.length} file${visibleFiles.length === 1 ? "" : "s"} shown</span>
      ${statSummaryHtml}
      ${filterBar}
    </div>
    ${fallbackHtml}
    ${untrackedHtml}
    ${errorHtml}`;

  if (visibleFiles.length === 0) {
    const emptyMsg =
      ctx.diffScope === "delta"
        ? "No files changed since the previous round."
        : `No diff files found against base ref <code>${esc(refLabel)}</code>.`;
    root.innerHTML = metaHtml + (state.diffError ? "" : `<p class="empty">${emptyMsg}</p>`);
    return;
  }

  const diffAnnsByKey = new Map();
  const rangeAnnsByFile = new Map();
  for (const ann of state.annotations) {
    if (ann.surface !== "diff") continue;
    const isRange =
      typeof ann.diffLineStart === "number" &&
      typeof ann.diffLineEnd === "number" &&
      ann.diffLineEnd > ann.diffLineStart;
    if (isRange) {
      const side = ann.side ?? "new";
      const endKey = `${ann.target}::line ${ann.diffLineEnd}::${side}`;
      const list = diffAnnsByKey.get(endKey) ?? [];
      list.push(ann);
      diffAnnsByKey.set(endKey, list);
      const fileRanges = rangeAnnsByFile.get(ann.target) ?? [];
      fileRanges.push(ann);
      rangeAnnsByFile.set(ann.target, fileRanges);
    } else {
      const key = `${ann.target}::${ann.anchor}::${ann.side ?? "new"}`;
      const list = diffAnnsByKey.get(key) ?? [];
      list.push(ann);
      diffAnnsByKey.set(key, list);
    }
  }

  const filesHtml = visibleFiles
    .map((file) => {
      const fileDelta = deltaMap.get(file.path);
      const fileDeltaPreview = deltaPreviewMap.get(file.path);
      const hasDeltaLines =
        ctx.diffScope === "delta" &&
        Boolean(fileDeltaPreview?.deltaLines && fileDeltaPreview.deltaLines.length > 0);
      const showDeltaOnly = hasDeltaLines && !expandedDeltaFiles.has(file.path);
      const badge = renderFileBadge(file, fileDelta, fromRound);
      const toggleLabel = showDeltaOnly
        ? `Show full vs ${esc(refLabel)}`
        : `Delta vs R${fromRound}`;
      const deltaToggleBtn = hasDeltaLines
        ? [
            `<button type="button" class="ghost"`,
            ` data-toggle-delta-file="${esc(file.path)}">${toggleLabel}</button>`,
          ].join("")
        : "";

      let adds = 0;
      let dels = 0;
      for (const line of file.lines) {
        if (line.kind === "add") adds += 1;
        else if (line.kind === "del") dels += 1;
      }
      const displayAdds = showDeltaOnly
        ? (fileDeltaPreview.deltaAddedLines ?? fileDeltaPreview.addedLines ?? 0)
        : adds;
      const displayDels = showDeltaOnly
        ? (fileDeltaPreview.deltaRemovedLines ?? fileDeltaPreview.removedLines ?? 0)
        : dels;
      const addSpan = displayAdds > 0 ? `<span class="stat-add">+${displayAdds}</span>` : "";
      const delSpan = displayDels > 0 ? `<span class="stat-del">-${displayDels}</span>` : "";
      const statsHtml =
        displayAdds > 0 || displayDels > 0
          ? `<span class="diff-file-stats"` +
            ` aria-label="${displayAdds} additions, ${displayDels} deletions">` +
            `${addSpan}${delSpan}</span>`
          : "";

      const fileRanges = rangeAnnsByFile.get(file.path) ?? [];
      const rows = showDeltaOnly
        ? ""
        : file.lines
            .map((line, rowIdx) => {
              const isCommentable = !readOnly && line.kind !== "hunk";
              const lineNum = line.kind === "del" ? line.oldLine : line.newLine;
              const anchor = `line ${lineNum}`;
              const side = line.kind === "del" ? "old" : "new";
              const key = `${file.path}::${anchor}::${side}`;
              const lineAnns = diffAnnsByKey.get(key) ?? [];
              const inSavedRange =
                line.kind !== "hunk" &&
                typeof lineNum === "number" &&
                fileRanges.some(
                  (ann) =>
                    (ann.side ?? "new") === side &&
                    lineNum >= ann.diffLineStart &&
                    lineNum <= ann.diffLineEnd,
                );
              const activeComposerMatchesFile =
                !readOnly &&
                ctx.activeComposer &&
                ctx.activeComposer.surface === "diff" &&
                ctx.activeComposer.target === file.path;
              const inActiveSelection =
                !readOnly &&
                line.kind !== "hunk" &&
                (isRowInDiffRange(ctx.diffSelection, file.path, rowIdx) ||
                  (activeComposerMatchesFile &&
                    typeof ctx.activeComposer.rangeStartIdx === "number" &&
                    typeof ctx.activeComposer.rangeEndIdx === "number" &&
                    rowIdx >= ctx.activeComposer.rangeStartIdx &&
                    rowIdx <= ctx.activeComposer.rangeEndIdx));
              const rowActive =
                activeComposerMatchesFile &&
                (typeof ctx.activeComposer.rangeAnchorRowIdx === "number"
                  ? ctx.activeComposer.rangeAnchorRowIdx === rowIdx
                  : ctx.activeComposer.anchor === anchor && ctx.activeComposer.side === side);

              const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
              const codeHtml =
                line.kind === "hunk"
                  ? esc(line.text)
                  : `<span class="diff-sigil">${esc(prefix)}</span>` +
                    highlightCodeLine(line.text, file.path);

              const commentAttrs = isCommentable
                ? [
                    `tabindex="0"`,
                    `role="button" aria-label="Comment on ${esc(file.path)} ${esc(anchor)}"`,
                    `data-diff-target="${esc(file.path)}"`,
                    `data-diff-row-idx="${rowIdx}"`,
                    `data-diff-anchor="${esc(anchor)}"`,
                    `data-diff-side="${side}"`,
                    `data-diff-line-num="${lineNum ?? ""}"`,
                    `data-diff-line-text="${esc(line.text.slice(0, 200))}"`,
                  ].join(" ")
                : "";
              const rowCls = [
                line.kind,
                isCommentable ? "commentable" : "",
                lineAnns.length > 0 || inSavedRange ? "has-ann" : "",
                inActiveSelection ? "in-range" : "",
              ]
                .filter(Boolean)
                .join(" ");

              const composerRow = rowActive
                ? `<tr><td colspan="3">${ctx.renderComposer(ctx.activeComposer)}</td></tr>`
                : "";

              return `
                <tr class="${rowCls}" ${commentAttrs}>
                  <td class="ln">${line.oldLine ?? ""}</td>
                  <td class="ln ln-sep">${line.newLine ?? ""}</td>
                  <td class="code">${codeHtml}</td>
                </tr>
                ${renderInlineAnnotations(lineAnns, state.resolutions)}
                ${composerRow}`;
            })
            .join("");

      const bodyHtml = showDeltaOnly
        ? renderDeltaRows(file, fileDeltaPreview, fromRound, refLabel)
        : `<div class="diff-table-wrap">
             <table class="diff-table">
               <colgroup><col class="col-ln" /><col class="col-ln" /><col /></colgroup>
               <tbody>${rows}</tbody>
             </table>
           </div>`;

      const displayPath =
        file.oldPath && file.renamed ? `${file.oldPath} → ${file.path}` : file.path;

      return `
        <div class="diff-file" data-diff-file="${esc(file.path)}">
          <div class="diff-file-head">
            <span class="diff-file-path">${esc(displayPath)}</span>
            <span class="btn-row">${deltaToggleBtn}${statsHtml}${badge}</span>
          </div>
          ${bodyHtml}
        </div>`;
    })
    .join("");

  root.innerHTML = metaHtml + renderFileJumpBar(visibleFiles) + filesHtml;
}
