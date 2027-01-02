import { esc } from "../markdown.js";
import { computeDomPinNumbers } from "../state.js";

export function renderVisual(root, state, ctx) {
  if (!state || !root) return;
  const controlsEl = root.querySelector("#visual-controls");
  const shellEl = root.querySelector("#live-iframe-shell");
  const staticEl = root.querySelector("#visual-static");
  const iframeEl = shellEl?.querySelector("#live-app-iframe");
  const noticeEl = shellEl?.querySelector("#live-handshake-notice");
  const labelEl = shellEl?.querySelector("#live-iframe-label");
  if (!controlsEl || !shellEl || !staticEl) return;

  const v = state.visual;
  if (!v) {
    controlsEl.innerHTML = "";
    shellEl.hidden = true;
    if (iframeEl && iframeEl.dataset.mountedProxyUrl) {
      iframeEl.removeAttribute("src");
      delete iframeEl.dataset.mountedProxyUrl;
    }
    staticEl.innerHTML = `<div class="empty"><p><strong>No screenshot or live app attached yet.</strong></p><p>Re-run baton with <code>--before before.png --after after.png</code> for visual comparison or <code>--url http://localhost:3000</code> to inspect your live app.</p></div>`;
    return;
  }

  const readOnly = Boolean(ctx.isReadOnly);
  const pinNumbers = computeDomPinNumbers(state.annotations);
  const domPins = state.annotations.filter(
    (ann) => ann.surface === "dom" && typeof ann.xPct === "number" && typeof ann.yPct === "number",
  );
  const pinNum = (pin, fallbackIdx) => pinNumbers.get(pin.id) ?? fallbackIdx + 1;
  const beforeStale =
    typeof v.beforeRound === "number" && v.beforeRound < state.roundNumber
      ? ` <span class="chip pending round-stale-chip">from R${v.beforeRound}</span>`
      : "";
  const afterStale =
    typeof v.afterRound === "number" && v.afterRound < state.roundNumber
      ? ` <span class="chip pending round-stale-chip">from R${v.afterRound}</span>`
      : "";
  const pinsHtml = domPins
    .map(
      (pin, idx) => {
        const num = pinNum(pin, idx);
        return `<button type="button" class="pin-marker ${esc(pin.status)}" data-pin-id="${esc(pin.id)}" style="left:${pin.xPct}%;top:${pin.yPct}%" aria-label="Pin ${num}: ${esc(pin.comment)}" title="${esc(pin.comment)}">${num}</button>`;
      },
    )
    .join("");
  const draftPinHtml =
    !readOnly &&
    ctx.activeComposer &&
    ctx.activeComposer.surface === "dom" &&
    typeof ctx.activeComposer.xPct === "number"
      ? `<span class="pin-marker draft" aria-label="New draft pin" style="left:${ctx.activeComposer.xPct}%;top:${ctx.activeComposer.yPct}%">+</span>`
      : "";

  let controlsHtml = "";
  let showIframe = false;

  if (v.appUrl) {
    const mode = ctx.liveMode;
    const modeButtons = `
      <div class="visual-toolbar">
        <div class="btn-row">
          <button type="button" class="${mode === "iframe" ? "primary" : ""}" data-live-mode="iframe">Embedded Live App</button>
          <button type="button" class="${mode === "tab" ? "primary" : ""}" data-live-mode="tab">Companion Tab</button>
          <button type="button" class="${mode === "snippet" ? "primary" : ""}" data-live-mode="snippet">Snippet Fallback</button>
        </div>
        ${v.proxyUrl ? `<a class="chip" href="${esc(v.proxyUrl)}" target="_blank" rel="noreferrer">Open Proxied App ↗</a>` : ""}
      </div>`;

    let liveBody = "";
    if (v.proxyError && mode !== "snippet") {
      liveBody = `<div class="diff-notice">${esc(v.proxyError)} Use <strong>Snippet Fallback</strong> or open <a href="${esc(v.appUrl)}" target="_blank" rel="noreferrer">${esc(v.appUrl)}</a> directly.</div>`;
    } else if (mode === "iframe" && v.proxyUrl) {
      showIframe = true;
    } else if (mode === "tab" && v.proxyUrl) {
      liveBody = `
        <div class="surface-note">
          <strong>Companion Tab mode:</strong> open the proxied app in its own full-viewport tab so modals, responsive breakpoints, and auth flows behave normally. Pins sync back here live over SSE.
          <div class="btn-row" style="margin-top:8px">
            <a class="primary" style="text-decoration:none;display:inline-block;padding:6px 12px;border-radius:6px;font-size:12.5px" href="${esc(v.proxyUrl)}" target="_blank" rel="noreferrer">Open ${esc(v.proxyUrl)} ↗</a>
          </div>
        </div>`;
    } else {
      const tag = `<script src="${v.snippetUrl}" defer></script>`;
      const bookmarklet = `javascript:(()=>{const s=document.createElement('script');s.src='${v.snippetUrl}';document.head.appendChild(s);})();`;
      liveBody = `
        <div class="surface-note">
          <strong>Snippet fallback:</strong> for apps that cannot run behind the loopback proxy (strict HTTPS, service workers, custom hosts), add this tag in dev HTML or run it from DevTools Console / bookmarklet:
          <div class="snippet-box" style="margin-top:8px">${esc(tag)}</div>
          <div class="btn-row" style="margin-top:8px">
            <button type="button" data-copy-text="${esc(tag)}">Copy &lt;script&gt; tag</button>
            <button type="button" data-copy-text="${esc(bookmarklet)}">Copy bookmarklet URL</button>
          </div>
        </div>`;
    }

    controlsHtml = modeButtons + liveBody;
  }

  controlsEl.innerHTML = controlsHtml;

  // Keep the iframe mounted permanently so SSE updates, tab switches, and pin saves never reload it.
  if (iframeEl) {
    if (v.appUrl && v.proxyUrl && !v.proxyError) {
      if (labelEl) {
        labelEl.textContent = `Live App Proxy (${v.proxyUrl}) — click Inspect in bottom-right pill (Alt+Shift+C)`;
      }
      if (iframeEl.dataset.mountedProxyUrl !== v.proxyUrl) {
        iframeEl.src = v.proxyUrl;
        iframeEl.dataset.mountedProxyUrl = v.proxyUrl;
      }
    } else if (iframeEl.dataset.mountedProxyUrl) {
      iframeEl.removeAttribute("src");
      delete iframeEl.dataset.mountedProxyUrl;
    }
  }
  shellEl.hidden = !showIframe;
  const authBannerEl = shellEl?.querySelector("#auth-cookie-banner");
  if (authBannerEl) {
    authBannerEl.hidden = !(showIframe && v.authCookieWarning);
  }
  if (noticeEl) {
    noticeEl.hidden = !(showIframe && ctx.iframeTimedOut);
  }
  if (iframeEl) {
    const vp = ctx.iframeViewport || "full";
    iframeEl.style.width = vp === "full" ? "100%" : `${vp}px`;
    shellEl.querySelectorAll("[data-viewport]").forEach((btn) => {
      const active = btn.dataset.viewport === vp;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  }

  const primaryImgUrl = v.afterUrl ?? v.beforeUrl;
  const canCompare = Boolean(v.beforeUrl && v.afterUrl);
  let staticHtml = "";

  if (canCompare || primaryImgUrl) {
    const toolbarHtml = canCompare
      ? `
        <div class="visual-toolbar">
          <div class="btn-row">
            <button type="button" class="${ctx.visualMode === "side" ? "primary" : ""}" data-visual-mode="side">Side-by-Side</button>
            <button type="button" class="${ctx.visualMode === "slider" ? "primary" : ""}" data-visual-mode="slider">Overlay Slider</button>
          </div>
          ${
            ctx.visualMode === "slider"
              ? `
                <label class="slider-wrap">
                  <span>Before</span>
                  <input id="visual-slider" type="range" min="0" max="100" value="${ctx.sliderPct}" />
                  <span>After</span>
                </label>`
              : ""
          }
        </div>`
      : "";

    let stageHtml = "";
    if (canCompare && ctx.visualMode === "slider") {
      stageHtml = `
        <div class="visual-frame">
          <div class="visual-frame-head">Before / After Overlay (${ctx.sliderPct}% after)</div>
          <div class="pin-stage" data-pin-stage="1" data-pin-target="${esc(v.label)}">
            <img src="${esc(v.beforeUrl)}" alt="Before" />
            <img src="${esc(v.afterUrl)}" alt="After" class="pin-overlay-after" style="clip-path:inset(0 0 0 ${100 - ctx.sliderPct}%)" />
            <button type="button" class="slider-handle" id="slider-handle" style="left:${100 - ctx.sliderPct}%" aria-label="Drag to compare before and after"></button>
            ${pinsHtml}
            ${draftPinHtml}
          </div>
        </div>`;
    } else if (canCompare) {
      stageHtml = `
        <div class="visual-grid">
          <div class="visual-frame">
            <div class="visual-frame-head">Before${beforeStale}</div>
            <div class="pin-stage" data-pin-stage="1" data-pin-target="${esc(v.label)} (before)">
              <img src="${esc(v.beforeUrl)}" alt="Before" />
              ${domPins
                .filter((p) => String(p.target).endsWith("(before)"))
                .map((pin) => {
                  const num = pinNum(pin, domPins.indexOf(pin));
                  return `<button type="button" class="pin-marker ${esc(pin.status)}" data-pin-id="${esc(pin.id)}" style="left:${pin.xPct}%;top:${pin.yPct}%" aria-label="Pin ${num}: ${esc(pin.comment)}" title="${esc(pin.comment)}">${num}</button>`;
                })
                .join("")}
            </div>
          </div>
          <div class="visual-frame">
            <div class="visual-frame-head">After${readOnly ? "" : " (click to pin feedback)"}${afterStale}</div>
            <div class="pin-stage" data-pin-stage="1" data-pin-target="${esc(v.label)}">
              <img src="${esc(v.afterUrl)}" alt="After" />
              ${domPins
                .filter((p) => !String(p.target).endsWith("(before)"))
                .map((pin) => {
                  const num = pinNum(pin, domPins.indexOf(pin));
                  return `<button type="button" class="pin-marker ${esc(pin.status)}" data-pin-id="${esc(pin.id)}" style="left:${pin.xPct}%;top:${pin.yPct}%" aria-label="Pin ${num}: ${esc(pin.comment)}" title="${esc(pin.comment)}">${num}</button>`;
                })
                .join("")}
              ${draftPinHtml}
            </div>
          </div>
        </div>`;
    } else {
      stageHtml = `
        <div class="visual-frame">
          <div class="visual-frame-head">${esc(v.label)}${readOnly ? "" : " (click to pin feedback)"}${v.afterUrl ? afterStale : beforeStale}</div>
          <div class="pin-stage" data-pin-stage="1" data-pin-target="${esc(v.label)}">
            <img src="${esc(primaryImgUrl)}" alt="${esc(v.label)}" />
            ${pinsHtml}
            ${draftPinHtml}
          </div>
        </div>`;
    }

    const composerHtml =
      !readOnly && ctx.activeComposer && ctx.activeComposer.surface === "dom"
        ? ctx.renderComposer(ctx.activeComposer)
        : "";

    staticHtml = toolbarHtml + stageHtml + composerHtml;
  }

  staticEl.innerHTML = staticHtml;
}
