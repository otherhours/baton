export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(raw, sessionId) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("#") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return trimmed;
  }
  if (/^[a-zA-Z]+:/.test(trimmed)) {
    // Block javascript:, data:, vbscript:, etc.
    return "";
  }
  if (sessionId && /\.(png|jpe?g|svg|webp|gif)$/i.test(trimmed)) {
    return `/api/sessions/${encodeURIComponent(sessionId)}/asset?ref=${encodeURIComponent(trimmed)}`;
  }
  return trimmed;
}

export function inlineMd(text, sessionId) {
  // Extract inline code spans first so markers inside backticks stay literal.
  const codes = [];
  let s = String(text ?? "").replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codes.push(`<code>${esc(code)}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });

  s = esc(s);

  // Images
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt, src) => {
    const resolved = safeHref(src, sessionId);
    if (!resolved) return esc(alt);
    return `<img src="${esc(resolved)}" alt="${esc(alt)}" loading="lazy" />`;
  });

  // Links
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) => {
    const safe = safeHref(href, sessionId);
    if (!safe) return label;
    const ext = /^https?:/i.test(safe) ? ' target="_blank" rel="noreferrer"' : "";
    return `<a href="${esc(safe)}"${ext}>${label}</a>`;
  });

  s = s
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, "$1<em>$2</em>");

  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codes[Number(i)] ?? "");
  return s;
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
      codeLang = fenceMatch[2].trim();
      codeBuf = [];
      continue;
    }
    if (inCode && trimmed.startsWith(codeFence.repeat(3))) {
      const cls = codeLang ? ` class="language-${esc(codeLang)}"` : "";
      const codeHtml = `<pre><code${cls}>${esc(codeBuf.join("\n"))}</code></pre>`;
      if (codeLang.toLowerCase() === "mermaid") {
        out.push(`<div class="mermaid-block"><span class="mermaid-badge">mermaid source</span>${codeHtml}</div>`);
      } else {
        out.push(codeHtml);
      }
      inCode = false;
      codeFence = "";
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

    if (line.startsWith("|") && line.endsWith("|")) {
      if (/^\|[\s-:|]+\|$/.test(line)) continue;
      if (listType) { out.push(`</${listType}>`); listType = null; }
      flushQuote();
      const cells = line.split("|").slice(1, -1).map((c) => inlineMd(c.trim(), sessionId));
      if (!inTable) {
        out.push(`<div class="table-wrap"><table><thead><tr>${cells.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>`);
        inTable = true;
      } else {
        out.push(`<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`);
      }
      continue;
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
