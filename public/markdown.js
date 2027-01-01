const ASCII_PUNCT_RE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;
const WHITESPACE_RE = /\s/;

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function safeHref(raw, sessionId) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  // Block ASCII control characters to prevent java\tscript: / java\nscript: bypasses.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "";
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("#") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return trimmed;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    // Block javascript:, data:, vbscript:, file:, and unknown schemes.
    return "";
  }
  if (sessionId && /\.(png|jpe?g|svg|webp|gif)$/i.test(trimmed)) {
    return `/api/sessions/${encodeURIComponent(sessionId)}/asset?ref=${encodeURIComponent(trimmed)}`;
  }
  return trimmed;
}

function findClosingBackticks(input, from, tickLen) {
  let i = from;
  while (i < input.length) {
    if (input[i] === "`") {
      let end = i;
      while (end < input.length && input[end] === "`") end += 1;
      if (end - i === tickLen) return i;
      i = end;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findClosingBracket(input, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let end = i;
      while (end < input.length && input[end] === "`") end += 1;
      const close = findClosingBackticks(input, end, end - i);
      i = close === -1 ? end : close + (end - i);
      continue;
    }
    if (ch === "[") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

function scanLinkDestination(input, openParenIdx) {
  let depth = 0;
  let url = "";
  let i = openParenIdx + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length && "()\\".includes(input[i + 1])) {
      url += input[i + 1];
      i += 2;
      continue;
    }
    if (WHITESPACE_RE.test(ch)) return null;
    if (ch === "(") {
      depth += 1;
      url += ch;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) {
        return url ? { url, nextIndex: i + 1 } : null;
      }
      depth -= 1;
      url += ch;
      i += 1;
      continue;
    }
    url += ch;
    i += 1;
  }
  return null;
}

function computeDelimiterFlags(marker, before, after) {
  const beforeIsSpace = before === "" || WHITESPACE_RE.test(before);
  const afterIsSpace = after === "" || WHITESPACE_RE.test(after);
  const beforeIsPunct = before !== "" && UNICODE_PUNCT_RE.test(before);
  const afterIsPunct = after !== "" && UNICODE_PUNCT_RE.test(after);
  const leftFlanking = !afterIsSpace && (!afterIsPunct || beforeIsSpace || beforeIsPunct);
  const rightFlanking = !beforeIsSpace && (!beforeIsPunct || afterIsSpace || afterIsPunct);

  if (marker === "*") {
    return { canOpen: leftFlanking, canClose: rightFlanking };
  }
  return {
    canOpen: leftFlanking && (!rightFlanking || beforeIsPunct),
    canClose: rightFlanking && (!leftFlanking || afterIsPunct),
  };
}

function applyEmphasis(delims) {
  // CommonMark-style delimiter stack so nested/mixed emphasis stays well-formed.
  const openersBottom = {
    "*": [0, 0, 0],
    _: [0, 0, 0],
  };

  let closerIdx = 0;
  while (closerIdx < delims.length) {
    const closer = delims[closerIdx];
    if (!closer.active || !closer.canClose || closer.count === 0) {
      closerIdx += 1;
      continue;
    }

    const bottomKey = closer.origCount % 3;
    const minIdx = openersBottom[closer.marker][bottomKey];
    let openerIdx = -1;

    for (let j = closerIdx - 1; j >= minIdx; j -= 1) {
      const candidate = delims[j];
      if (!candidate.active || !candidate.canOpen || candidate.count === 0) continue;
      if (candidate.marker !== closer.marker) continue;
      // Rule of 3: avoid mis-nesting runs that can both open and close.
      if (
        (candidate.canOpen && candidate.canClose || closer.canOpen && closer.canClose) &&
        (candidate.origCount + closer.origCount) % 3 === 0 &&
        (candidate.origCount % 3 !== 0 || closer.origCount % 3 !== 0)
      ) {
        continue;
      }
      openerIdx = j;
      break;
    }

    if (openerIdx === -1) {
      openersBottom[closer.marker][bottomKey] = closerIdx;
      if (!closer.canOpen) closer.active = false;
      closerIdx += 1;
      continue;
    }

    const opener = delims[openerIdx];
    const use = opener.count >= 2 && closer.count >= 2 ? 2 : 1;
    const openTag = use === 2 ? "<strong>" : "<em>";
    const closeTag = use === 2 ? "</strong>" : "</em>";

    opener.count -= use;
    closer.count -= use;
    opener.openTags.unshift(openTag);
    closer.closeTags.push(closeTag);

    // Deactivate inner unmatched delimiters so emitted tags never cross/overlap.
    for (let k = openerIdx + 1; k < closerIdx; k += 1) {
      delims[k].active = false;
    }

    if (opener.count === 0) opener.active = false;
    if (closer.count === 0) {
      closer.active = false;
      closerIdx += 1;
    }
  }
}

export function inlineMd(text, sessionId) {
  const input = String(text ?? "");
  const tokens = [];
  const delims = [];

  let i = 0;
  while (i < input.length) {
    const ch = input[i];

    // Backslash escape for ASCII punctuation.
    if (ch === "\\" && i + 1 < input.length && ASCII_PUNCT_RE.test(input[i + 1])) {
      tokens.push({ type: "text", value: input[i + 1] });
      i += 2;
      continue;
    }

    // Inline code spans (single or multi-backtick runs stay literal).
    if (ch === "`") {
      let end = i;
      while (end < input.length && input[end] === "`") end += 1;
      const tickLen = end - i;
      const close = findClosingBackticks(input, end, tickLen);
      if (close !== -1) {
        let code = input.slice(end, close);
        // CommonMark: strip one matching leading and trailing space when not all spaces.
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        tokens.push({ type: "html", value: `<code>${esc(code)}</code>` });
        i = close + tickLen;
        continue;
      }
      tokens.push({ type: "text", value: input.slice(i, end) });
      i = end;
      continue;
    }

    // Images: ![alt](src)
    if (ch === "!" && input[i + 1] === "[") {
      const closeBracket = findClosingBracket(input, i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const dest = scanLinkDestination(input, closeBracket + 1);
        if (dest) {
          const alt = input.slice(i + 2, closeBracket);
          const resolved = safeHref(dest.url, sessionId);
          if (!resolved) {
            tokens.push({ type: "text", value: alt });
          } else {
            tokens.push({
              type: "html",
              value: `<img src="${esc(resolved)}" alt="${esc(alt)}" loading="lazy" />`,
            });
          }
          i = dest.nextIndex;
          continue;
        }
      }
      tokens.push({ type: "text", value: "!" });
      i += 1;
      continue;
    }

    // Links: [label](href)
    if (ch === "[") {
      const closeBracket = findClosingBracket(input, i);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const dest = scanLinkDestination(input, closeBracket + 1);
        if (dest) {
          const label = input.slice(i + 1, closeBracket);
          const labelHtml = inlineMd(label, sessionId);
          const safe = safeHref(dest.url, sessionId);
          if (!safe) {
            tokens.push({ type: "html", value: labelHtml });
          } else {
            const ext = /^https?:/i.test(safe) ? ' target="_blank" rel="noreferrer"' : "";
            tokens.push({
              type: "html",
              value: `<a href="${esc(safe)}"${ext}>${labelHtml}</a>`,
            });
          }
          i = dest.nextIndex;
          continue;
        }
      }
      tokens.push({ type: "text", value: "[" });
      i += 1;
      continue;
    }

    // Emphasis delimiter runs (* or _).
    if (ch === "*" || ch === "_") {
      let end = i;
      while (end < input.length && input[end] === ch) end += 1;
      const before = i > 0 ? input[i - 1] : "";
      const after = end < input.length ? input[end] : "";
      const flags = computeDelimiterFlags(ch, before, after);
      const count = end - i;
      const token = {
        type: "delim",
        marker: ch,
        count,
        origCount: count,
        canOpen: flags.canOpen,
        canClose: flags.canClose,
        active: true,
        openTags: [],
        closeTags: [],
      };
      tokens.push(token);
      delims.push(token);
      i = end;
      continue;
    }

    tokens.push({ type: "text", value: ch });
    i += 1;
  }

  applyEmphasis(delims);

  let html = "";
  for (const tok of tokens) {
    if (tok.type === "html") {
      html += tok.value;
    } else if (tok.type === "delim") {
      const rem = tok.count > 0 ? esc(tok.marker.repeat(tok.count)) : "";
      html += tok.closeTags.join("") + rem + tok.openTags.join("");
    } else {
      html += esc(tok.value);
    }
  }
  return html;
}

function splitTableRow(line) {
  if (!line.startsWith("|")) return null;
  // Trailing pipe must be unescaped (even number of preceding backslashes).
  let bs = 0;
  for (let j = line.length - 2; j >= 0 && line[j] === "\\"; j -= 1) bs += 1;
  if (!line.endsWith("|") || bs % 2 === 1) return null;

  const cells = [];
  let current = "";
  let i = 1;
  const limit = line.length - 1;

  while (i < limit) {
    const ch = line[i];

    // Keep pipes inside inline code spans in the same cell (and unescape \| per GFM).
    if (ch === "`") {
      let end = i;
      while (end < limit && line[end] === "`") end += 1;
      const tickLen = end - i;
      const close = findClosingBackticks(line, end, tickLen);
      if (close !== -1 && close < limit) {
        current += line.slice(i, end);
        for (let k = end; k < close; k += 1) {
          if (line[k] === "\\" && line[k + 1] === "|") {
            current += "|";
            k += 1;
          } else {
            current += line[k];
          }
        }
        current += line.slice(close, close + tickLen);
        i = close + tickLen;
        continue;
      }
      current += line.slice(i, end);
      i = end;
      continue;
    }

    if (ch === "\\" && i + 1 < limit) {
      if (line[i + 1] === "|") {
        current += "|";
        i += 2;
        continue;
      }
      if (line[i + 1] === "\\") {
        current += "\\\\";
        i += 2;
        continue;
      }
    }

    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  cells.push(current.trim());
  return cells;
}

function isTableDelimiterRow(cells) {
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}

export function renderMarkdown(markdown, options = {}) {
  const {
    sessionId,
    headingCommentButtons = false,
    annotationCountBySection,
    readOnly = false,
    inlineComposerAnchor = null,
    inlineComposerHtml = "",
    onComposerMounted,
  } = options;
  const lines = String(markdown ?? "").split(/\r?\n/);
  const out = [];
  let inCode = false;
  let codeFence = "";
  let codeFenceLen = 0;
  let codeLang = "";
  let codeBuf = [];
  let listType = null; // "ul" | "ol"
  let inTable = false;
  let inQuote = false;
  let quoteLines = [];

  const flushQuote = () => {
    if (!inQuote) return;
    const first = quoteLines[0] ?? "";
    const alertMatch = first.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
    if (alertMatch) {
      const kind = alertMatch[1].toUpperCase();
      const tone =
        kind === "WARNING"
          ? "warn"
          : kind === "TIP"
            ? "tip"
            : kind === "CAUTION"
              ? "caution"
              : "note";
      const rest = [alertMatch[2], ...quoteLines.slice(1)].filter(Boolean);
      out.push(
        `<div class="md-callout ${tone}"><div class="md-callout-title">${esc(kind)}</div>${rest.map((l) => `<p>${inlineMd(l, sessionId)}</p>`).join("")}</div>`,
      );
    } else {
      out.push(`<blockquote>${quoteLines.map((l) => `<p>${inlineMd(l, sessionId)}</p>`).join("")}</blockquote>`);
    }
    inQuote = false;
    quoteLines = [];
  };

  const closeBlocks = () => {
    if (listType) { out.push(`</${listType}>`); listType = null; }
    if (inTable) { out.push("</tbody></table></div>"); inTable = false; }
    flushQuote();
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (!inCode && fenceMatch) {
      closeBlocks();
      inCode = true;
      codeFence = fenceMatch[1][0];
      codeFenceLen = fenceMatch[1].length;
      codeLang = fenceMatch[2].trim();
      codeBuf = [];
      continue;
    }
    if (
      inCode &&
      trimmed.startsWith(codeFence.repeat(codeFenceLen)) &&
      trimmed.slice(codeFenceLen).replace(new RegExp(`^\\${codeFence}*`), "").trim() === ""
    ) {
      const cls = codeLang ? ` class="language-${esc(codeLang)}"` : "";
      const codeHtml = `<pre><code${cls}>${esc(codeBuf.join("\n"))}</code></pre>`;
      if (codeLang.toLowerCase() === "mermaid") {
        out.push(`<div class="mermaid-block"><span class="mermaid-badge">mermaid source</span>${codeHtml}</div>`);
      } else {
        out.push(codeHtml);
      }
      inCode = false;
      codeFence = "";
      codeFenceLen = 0;
      codeLang = "";
      continue;
    }
    if (inCode) {
      codeBuf.push(raw);
      continue;
    }

    const line = trimmed;
    if (!line) {
      closeBlocks();
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      closeBlocks();
      out.push("<hr />");
      continue;
    }

    const hm = line.match(/^(#{1,6})\s+(.+)$/);
    if (hm) {
      closeBlocks();
      const level = hm[1].length;
      const rawTitle = hm[2].trim();
      const badgeCount = annotationCountBySection?.get(rawTitle) ?? 0;
      const badge = badgeCount > 0 ? ` <span class="pill">${badgeCount} note${badgeCount === 1 ? "" : "s"}</span>` : "";
      const commentBtn =
        headingCommentButtons && (level === 2 || level === 3)
          ? `<span class="btn-row">${badge}<button type="button" class="ghost" data-plan-comment="${esc(rawTitle)}"${readOnly ? " disabled" : ""}>Comment</button></span>`
          : "";
      out.push(`<h${level} data-plan-heading="${esc(rawTitle)}"><span>${inlineMd(rawTitle, sessionId)}</span>${commentBtn}</h${level}>`);
      if (inlineComposerHtml && inlineComposerAnchor === `section: ${rawTitle}`) {
        out.push(inlineComposerHtml);
        if (typeof onComposerMounted === "function") onComposerMounted();
      }
      continue;
    }

    if (line.startsWith("> ") || line === ">") {
      if (listType) { out.push(`</${listType}>`); listType = null; }
      if (inTable) { out.push("</tbody></table></div>"); inTable = false; }
      inQuote = true;
      quoteLines.push(line === ">" ? "" : line.slice(2));
      continue;
    }

    const tableCells = splitTableRow(line);
    if (tableCells) {
      if (inTable && isTableDelimiterRow(tableCells)) continue;
      if (!inTable && isTableDelimiterRow(tableCells)) {
        // Standalone delimiter row without header stays literal paragraph.
      } else {
        if (listType) { out.push(`</${listType}>`); listType = null; }
        flushQuote();
        const rendered = tableCells.map((c) => inlineMd(c, sessionId));
        if (!inTable) {
          out.push(`<div class="table-wrap"><table><thead><tr>${rendered.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>`);
          inTable = true;
        } else {
          out.push(`<tr>${rendered.map((c) => `<td>${c}</td>`).join("")}</tr>`);
        }
        continue;
      }
    }

    const indentSpaces = (raw.match(/^(\s*)/)?.[1] ?? "").replace(/\t/g, "  ").length;
    if (/^[-*+]\s+/.test(line)) {
      if (inTable) { out.push("</tbody></table></div>"); inTable = false; }
      flushQuote();
      if (listType !== "ul") {
        if (listType) out.push(`</${listType}>`);
        out.push("<ul>");
        listType = "ul";
      }
      const pad = indentSpaces >= 2 ? ` style="margin-left:${Math.min(indentSpaces * 8, 32)}px"` : "";
      out.push(`<li${pad}>${inlineMd(line.replace(/^[-*+]\s+/, ""), sessionId)}</li>`);
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      if (inTable) { out.push("</tbody></table></div>"); inTable = false; }
      flushQuote();
      if (listType !== "ol") {
        if (listType) out.push(`</${listType}>`);
        out.push("<ol>");
        listType = "ol";
      }
      const pad = indentSpaces >= 2 ? ` style="margin-left:${Math.min(indentSpaces * 8, 32)}px"` : "";
      out.push(`<li${pad}>${inlineMd(line.replace(/^\d+\.\s+/, ""), sessionId)}</li>`);
      continue;
    }

    closeBlocks();
    out.push(`<p>${inlineMd(line, sessionId)}</p>`);
  }

  if (inCode) {
    out.push(`<pre><code>${esc(codeBuf.join("\n"))}</code></pre>`);
  }
  closeBlocks();
  return out.join("\n");
}
