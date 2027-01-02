import { esc } from "../markdown.js";
import { parseEvidenceDiffRef } from "../state.js";

/**
 * Renders a clickable evidence chip for walkthrough and tray verdict cards.
 * Keeps `diff`, `visual`, `dom`, and `command` refs consistent across views.
 */
export function renderEvidenceChip(res, annId, { includeNote = false } = {}) {
  if (!res?.evidence?.ref) return "";
  const ev = res.evidence;
  const noteSuffix = includeNote && ev.note ? ` — ${ev.note}` : "";
  const label = `${ev.kind}: ${ev.ref}${noteSuffix}`;

  if (ev.kind === "diff") {
    const parsed = parseEvidenceDiffRef(ev.ref);
    if (parsed?.file) {
      const lineAttr = parsed.line ? ` data-jump-line="${parsed.line}"` : "";
      return [
        `<button type="button" class="chip evidence-link"`,
        ` data-jump-evidence-diff="1" data-jump-file="${esc(parsed.file)}"${lineAttr}`,
        ` title="Jump to diff location">${esc(label)}</button>`,
      ].join("");
    }
  }

  if (ev.kind === "visual") {
    return [
      `<button type="button" class="chip evidence-link"`,
      ` data-tab="visual"`,
      ` title="Open Visual &amp; Live App">${esc(label)}</button>`,
    ].join("");
  }

  if (ev.kind === "dom" && annId) {
    return [
      `<button type="button" class="chip evidence-link"`,
      ` data-jump-ann="${esc(annId)}"`,
      ` title="Focus element in Visual &amp; Live App">${esc(label)}</button>`,
    ].join("");
  }

  if (ev.kind === "command") {
    return [
      `<button type="button" class="chip evidence-link"`,
      ` data-copy-text="${esc(ev.ref)}"`,
      ` title="Copy command">${esc(label)}</button>`,
    ].join("");
  }

  return `<div class="evidence-text">${esc(label)}</div>`;
}
