(() => {
  if (window.__BATON_INSPECTOR_ACTIVE__) return;
  window.__BATON_INSPECTOR_ACTIVE__ = true;

  const scriptEl = document.currentScript;
  if (!scriptEl || !scriptEl.src) return;
  const scriptUrl = new URL(scriptEl.src);
  const batonOrigin = scriptUrl.origin;
  const sessionId = scriptUrl.searchParams.get("session") || "";
  const token = scriptUrl.searchParams.get("token") || "";
  const targetOrigin = scriptUrl.searchParams.get("target") || window.location.origin;

  if (!sessionId || !token) return;

  const apiBase = `${batonOrigin}/api/sessions/${encodeURIComponent(sessionId)}`;
  const reviewUrl = `${batonOrigin}/s/${encodeURIComponent(sessionId)}`;

  const STYLE_KEYS = [
    "display",
    "position",
    "color",
    "backgroundColor",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "lineHeight",
    "padding",
    "margin",
    "gap",
    "border",
    "borderRadius",
    "boxShadow",
    "opacity",
  ];

  const AUTO_ID_RE = /^(:r[0-9a-z]+:|radix-|ember\d+|react-|__)/i;
  const SENSITIVE_SELECTOR =
    'input[type="password"], input[type="hidden"], [autocomplete^="cc-"], [data-sensitive], [data-private]';

  let inspectMode = false;
  let showPins = true;
  let annotations = [];
  let resolutions = {};
  let hoveredEl = null;
  let selectedEl = null;
  let activePinAnnId = null;
  let rafPending = false;
  let popoverOpen = false;
  let activePulseTimer = null;

  const host = document.createElement("div");
  host.setAttribute("data-baton-inspector", "1");
  host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  document.documentElement.appendChild(host);

  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `
    <style>
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      * { box-sizing: border-box; }
      .highlight {
        position: fixed;
        pointer-events: none;
        border: 2px solid #c44522;
        background: rgba(196, 69, 34, 0.14);
        border-radius: 4px;
        display: none;
        z-index: 2;
      }
      .pulse {
        position: fixed;
        pointer-events: none;
        border: 3px solid #d97706;
        background: rgba(217, 119, 6, 0.18);
        border-radius: 6px;
        display: none;
        z-index: 4;
      }
      .tooltip {
        position: fixed;
        pointer-events: none;
        background: #1b1814;
        color: #f4efe6;
        font-size: 11px;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        padding: 3px 7px;
        border-radius: 4px;
        max-width: 340px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        display: none;
        z-index: 3;
        box-shadow: 0 2px 8px rgba(0,0,0,0.3);
      }
      .pin {
        position: fixed;
        width: 22px;
        height: 22px;
        border-radius: 999px;
        background: #c44522;
        color: #ffffff;
        border: 2px solid #fffdf9;
        font-size: 11px;
        font-weight: 700;
        display: flex;
        align-items: center;
        justify-content: center;
        transform: translate(-50%, -50%);
        pointer-events: auto;
        cursor: pointer;
        box-shadow: 0 2px 6px rgba(0,0,0,0.28);
        z-index: 2;
      }
      .pin.accepted { background: #166534; color: #ffffff; }
      .pin.addressed { background: #0f766e; color: #ffffff; }
      .pin.deferred { background: #5c5449; color: #ffffff; }
      .pin.reopened, .pin.disputed { background: #fbbf24; color: #141210; }
      .pill {
        position: fixed;
        right: 16px;
        bottom: 16px;
        pointer-events: auto;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        border-radius: 999px;
        background: #1b1814;
        color: #f4efe6;
        font-size: 12px;
        box-shadow: 0 6px 20px rgba(0,0,0,0.3);
        z-index: 10;
      }
      .pill button, .pill a {
        all: unset;
        cursor: pointer;
        font-size: 11.5px;
        font-weight: 500;
        padding: 3px 8px;
        border-radius: 999px;
        background: rgba(255,255,255,0.12);
        color: #f9fafb;
      }
      .pill button:hover, .pill a:hover { background: rgba(255,255,255,0.22); }
      .pill button:focus-visible, .pill a:focus-visible { outline: 2px solid #fbbf24; outline-offset: 2px; }
      .pill button.active { background: #c44522; color: #fff; }
      .pill .warn { color: #fbbf24; font-size: 11px; }
      .popover {
        position: fixed;
        pointer-events: auto;
        width: 300px;
        background: #ffffff;
        color: #111827;
        border: 1px solid #d1d5db;
        border-radius: 10px;
        padding: 10px;
        box-shadow: 0 12px 30px rgba(0,0,0,0.24);
        display: none;
        z-index: 20;
      }
      .pop-meta {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 10.5px;
        color: #4b5563;
        margin-bottom: 6px;
        word-break: break-word;
      }
      .popover textarea {
        width: 100%;
        min-height: 64px;
        font: inherit;
        font-size: 12.5px;
        border: 1px solid #d1d5db;
        border-radius: 6px;
        padding: 6px 8px;
        resize: vertical;
        color: #111827;
        background: #f9fafb;
      }
      .pop-error {
        margin-top: 6px;
        padding: 5px 7px;
        border-radius: 6px;
        border: 1px solid #fecaca;
        background: #fef2f2;
        color: #b91c1c;
        font-size: 11.5px;
        line-height: 1.35;
      }
      .pop-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 6px; }
      .pop-actions button {
        font: inherit;
        font-size: 12px;
        padding: 4px 10px;
        border-radius: 6px;
        border: 1px solid #d1d5db;
        background: #fff;
        color: #111827;
        cursor: pointer;
      }
      .pop-actions button.save { background: #c44522; border-color: #c44522; color: #fff; }
      .pop-actions button.accept { background: #166534; border-color: #166534; color: #fff; }
      .pop-actions button.danger { color: #b91c1c; border-color: #fecaca; background: #fff; }
      .pin-pop-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 6px;
      }
      .pin-pop-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 999px;
        background: #c44522;
        color: #fff;
        font-size: 10.5px;
        font-weight: 700;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      .pin-pop-comment {
        font-size: 12.5px;
        line-height: 1.4;
        color: #111827;
        margin-bottom: 6px;
        word-break: break-word;
      }
      .pin-pop-verdict {
        font-size: 11.5px;
        line-height: 1.35;
        color: #1f2937;
        background: #f3f4f6;
        border: 1px solid #e5e7eb;
        border-radius: 6px;
        padding: 6px 8px;
        margin-bottom: 6px;
        word-break: break-word;
      }
      .pins-layer { position: fixed; inset: 0; pointer-events: none; z-index: 1; }
    </style>
    <div class="pins-layer" id="pins-layer"></div>
    <div class="highlight" id="highlight"></div>
    <div class="pulse" id="pulse"></div>
    <div class="tooltip" id="tooltip"></div>
    <div class="popover" id="popover">
      <div class="pop-meta" id="pop-meta"></div>
      <textarea id="pop-text" placeholder="Describe what should change on this element..."></textarea>
      <div class="pop-error" id="pop-error" hidden></div>
      <div class="pop-actions">
        <button type="button" id="pop-cancel">Cancel</button>
        <button type="button" class="save" id="pop-save">Save Pin</button>
      </div>
    </div>
    <div class="popover" id="pin-popover">
      <div class="pin-pop-head">
        <span class="pop-meta" id="pin-pop-head" style="margin:0"></span>
        <button type="button" id="pin-pop-close" title="Close" style="all:unset;cursor:pointer;font-size:13px;padding:0 4px;color:#4b5563">×</button>
      </div>
      <div class="pin-pop-comment" id="pin-pop-comment"></div>
      <div id="pin-pop-edit-wrap" hidden>
        <textarea id="pin-pop-edit-text" placeholder="Edit pin comment..."></textarea>
        <div class="pop-actions">
          <button type="button" id="pin-pop-cancel-edit">Cancel</button>
          <button type="button" class="save" id="pin-pop-save-edit">Save</button>
        </div>
      </div>
      <div class="pin-pop-verdict" id="pin-pop-verdict" hidden></div>
      <div class="pop-error" id="pin-pop-error" hidden></div>
      <div class="pop-actions" id="pin-pop-actions" style="flex-wrap:wrap;justify-content:flex-start">
        <button type="button" class="accept" id="pin-pop-accept">Accept fix</button>
        <button type="button" id="pin-pop-reopen">Re-open</button>
        <button type="button" id="pin-pop-edit">Edit</button>
        <button type="button" class="danger" id="pin-pop-remove">Remove</button>
      </div>
    </div>
    <div class="pill" id="pill">
      <span style="font-weight:700;font-family:ui-monospace,monospace;">baton</span>
      <button type="button" id="btn-inspect" title="Toggle inspect mode (Alt+Shift+C)">Inspect</button>
      <button type="button" id="btn-pins">Pins (0)</button>
      <span id="off-route" class="warn" hidden></span>
      <span id="sse-warn" class="warn" hidden title="Live connection to baton lost; pins may be stale">SSE off</span>
      <span id="sw-warn" class="warn" hidden title="Service worker active; use Snippet Fallback if HTML looks stale">SW</span>
      <a href="${reviewUrl}" target="_blank" rel="noreferrer">Review ↗</a>
    </div>
  `;

  const highlightEl = shadow.getElementById("highlight");
  const pulseEl = shadow.getElementById("pulse");
  const tooltipEl = shadow.getElementById("tooltip");
  const popoverEl = shadow.getElementById("popover");
  const popMetaEl = shadow.getElementById("pop-meta");
  const popTextEl = shadow.getElementById("pop-text");
  const popErrorEl = shadow.getElementById("pop-error");
  const pinPopoverEl = shadow.getElementById("pin-popover");
  const pinPopHeadEl = shadow.getElementById("pin-pop-head");
  const pinPopCommentEl = shadow.getElementById("pin-pop-comment");
  const pinPopVerdictEl = shadow.getElementById("pin-pop-verdict");
  const pinPopEditWrapEl = shadow.getElementById("pin-pop-edit-wrap");
  const pinPopEditTextEl = shadow.getElementById("pin-pop-edit-text");
  const pinPopErrorEl = shadow.getElementById("pin-pop-error");
  const pinPopActionsEl = shadow.getElementById("pin-pop-actions");
  const pinPopAcceptBtn = shadow.getElementById("pin-pop-accept");
  const pinPopReopenBtn = shadow.getElementById("pin-pop-reopen");
  const pinPopEditBtn = shadow.getElementById("pin-pop-edit");
  const pinPopSaveEditBtn = shadow.getElementById("pin-pop-save-edit");
  const pinPopCancelEditBtn = shadow.getElementById("pin-pop-cancel-edit");
  const pinPopRemoveBtn = shadow.getElementById("pin-pop-remove");
  const pinPopCloseBtn = shadow.getElementById("pin-pop-close");
  const pinsLayer = shadow.getElementById("pins-layer");
  const btnInspect = shadow.getElementById("btn-inspect");
  const btnPins = shadow.getElementById("btn-pins");
  const offRouteEl = shadow.getElementById("off-route");
  const sseWarnEl = shadow.getElementById("sse-warn");
  const swWarnEl = shadow.getElementById("sw-warn");

  if (navigator.serviceWorker?.controller) {
    swWarnEl.hidden = false;
  }

  function currentRoute() {
    return `${window.location.pathname}${window.location.search}${window.location.hash}`;
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(value);
    }
    return String(value).replace(/([^\w-])/g, "\\$1");
  }

  function isUniqueSelector(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  }

  function routePathname(route) {
    if (!route) return "";
    return String(route).split(/[?#]/, 1)[0] || "/";
  }

  const TAILWIND_UTILITY_RE =
    /^(?:block|inline|inline-block|inline-flex|inline-grid|flex|grid|table|hidden|contents|flow-root|static|fixed|absolute|relative|sticky|visible|invisible|collapse|truncate|uppercase|lowercase|capitalize|underline|italic|antialiased|grow|shrink|wrap|nowrap|container|prose|sr-only|border|rounded|shadow|ring|outline|transition|transform|filter|blur|backdrop|(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|w|h|min-w|max-w|min-h|max-h|size|gap|gap-x|gap-y|space-x|space-y|inset|top|right|bottom|left|z|order|col|row|flex|grid-cols|grid-rows|items|justify|content|self|place|text|font|leading|tracking|bg|from|via|to|border|divide|rounded|shadow|ring|outline|opacity|overflow|cursor|pointer-events|select|resize|whitespace|break|align|object|aspect|duration|delay|ease|animate|fill|stroke|basis)-)/;

  function getStableClasses(el) {
    return [...(el.classList || [])]
      .filter(
        (c) =>
          c.length > 1 &&
          c.length < 36 &&
          !/[[\]:/!]/.test(c) &&
          !/^[a-z0-9]{8,}$/.test(c) &&
          !TAILWIND_UTILITY_RE.test(c),
      )
      .slice(0, 2);
  }

  function buildShortPath(el) {
    if (el === document.body) return "body";
    const segments = [];
    let curr = el;
    let anchoredAtBody = false;
    while (curr && curr.nodeType === 1 && curr !== document.body && segments.length < 12) {
      const tag = curr.tagName.toLowerCase();
      if (curr.id && !AUTO_ID_RE.test(curr.id) && isUniqueSelector(`#${cssEscape(curr.id)}`)) {
        segments.unshift(`#${cssEscape(curr.id)}`);
        break;
      }
      let seg = tag;
      const classes = getStableClasses(curr);
      if (classes.length > 0) {
        seg += classes.map((c) => `.${cssEscape(c)}`).join("");
      }
      const parent = curr.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter((child) => child.tagName === curr.tagName);
        if (sameTag.length > 1) {
          seg += `:nth-of-type(${sameTag.indexOf(curr) + 1})`;
        }
      }
      segments.unshift(seg);
      const joined = segments.join(" > ");
      if (isUniqueSelector(joined)) return joined;
      if (parent === document.body) {
        anchoredAtBody = true;
        break;
      }
      curr = parent;
    }
    if (anchoredAtBody || (curr === document.body && segments[0] !== "body")) {
      segments.unshift("body");
    }
    return segments.join(" > ") || el.tagName.toLowerCase();
  }

  function buildSelectors(el) {
    const candidates = [];
    for (const attr of ["data-testid", "data-test", "data-cy"]) {
      const val = el.getAttribute(attr);
      if (val) {
        const sel = `[${attr}="${val.replace(/"/g, '\\"')}"]`;
        if (isUniqueSelector(sel)) candidates.push(sel);
      }
    }
    if (el.id && !AUTO_ID_RE.test(el.id)) {
      const sel = `#${cssEscape(el.id)}`;
      if (isUniqueSelector(sel)) candidates.push(sel);
    }
    const role = el.getAttribute("role");
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel) {
      const sel = `${el.tagName.toLowerCase()}${role ? `[role="${role}"]` : ""}[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`;
      if (isUniqueSelector(sel)) candidates.push(sel);
    }
    candidates.push(buildShortPath(el));
    const unique = [...new Set(candidates)];
    return {
      selector: unique[0] || el.tagName.toLowerCase(),
      fallbackSelectors: unique.slice(1, 4),
    };
  }

  function getComponentHint(el) {
    try {
      const keys = Object.keys(el);
      const reactKey = keys.find(
        (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"),
      );
      if (reactKey) {
        const names = [];
        let fiber = el[reactKey];
        let steps = 0;
        while (fiber && steps < 40 && names.length < 3) {
          const t = fiber.type;
          const name = typeof t === "function" ? t.displayName || t.name : typeof t === "object" && t ? t.displayName || t.render?.name : "";
          if (name && !/^(Fragment|Provider|Consumer|Context|Anonymous)$/i.test(name)) {
            if (names[0] !== name) names.unshift(name);
          }
          fiber = fiber.return;
          steps += 1;
        }
        if (names.length > 0) return names.join(" > ");
      }

      if (el.__vueParentComponent) {
        const names = [];
        let inst = el.__vueParentComponent;
        let steps = 0;
        while (inst && steps < 25 && names.length < 3) {
          const name = inst.type?.name || inst.type?.__name;
          if (name && names[0] !== name) names.unshift(name);
          inst = inst.parent;
          steps += 1;
        }
        if (names.length > 0) return names.join(" > ");
      }

      const astroAttr = [...(el.attributes || [])].find((a) => a.name.startsWith("data-astro-cid-"));
      if (astroAttr) return `Astro (${astroAttr.name})`;
      const shopifySection = el.closest?.("[id^='shopify-section-']");
      if (shopifySection) return `Shopify (${shopifySection.id.replace(/^shopify-section-/, "")})`;
    } catch {
      // ignore framework introspection failures
    }
    return undefined;
  }

  function isSensitiveElement(el) {
    try {
      return Boolean(el.matches(SENSITIVE_SELECTOR) || el.closest("[data-private], [data-sensitive]"));
    } catch {
      return false;
    }
  }

  function getSafeElementHtml(el, sensitive) {
    if (sensitive) return `<${el.tagName.toLowerCase()}>[redacted]</${el.tagName.toLowerCase()}>`;
    try {
      const clone = el.cloneNode(false);
      if ("value" in clone) clone.removeAttribute("value");
      for (const attr of [...(clone.attributes || [])]) {
        if (/^on/i.test(attr.name) || /secret|token|password/i.test(attr.name)) {
          clone.removeAttribute(attr.name);
        }
      }
      const outer = clone.outerHTML || "";
      return outer.slice(0, 400);
    } catch {
      return "";
    }
  }

  function captureDomAnchor(el) {
    const rect = el.getBoundingClientRect();
    const { selector, fallbackSelectors } = buildSelectors(el);
    const sensitive = isSensitiveElement(el);
    const cs = window.getComputedStyle(el);
    const computedStyles = {};
    for (const key of STYLE_KEYS) {
      if (cs[key]) computedStyles[key] = String(cs[key]).slice(0, 80);
    }
    const textRaw = sensitive ? "[redacted]" : (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    const ariaAttributes = {};
    if (!sensitive) {
      for (const attr of [...(el.attributes || [])]) {
        if (attr.name.startsWith("aria-") && Object.keys(ariaAttributes).length < 12) {
          ariaAttributes[attr.name] = String(attr.value).slice(0, 80);
        }
      }
    }
    const labelledBy = sensitive ? null : el.getAttribute("aria-labelledby");
    const labelledByText = labelledBy
      ? labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() || "")
          .filter(Boolean)
          .join(" ")
      : "";
    const assocLabel =
      !sensitive && el.id
        ? document.querySelector(`label[for="${cssEscape(el.id)}"]`)?.textContent?.trim() || ""
        : "";
    const computedAccessibleName = sensitive
      ? undefined
      : el.getAttribute("aria-label") ||
        labelledByText ||
        assocLabel ||
        el.getAttribute("alt") ||
        el.getAttribute("title") ||
        textRaw.slice(0, 120) ||
        undefined;
    const route = currentRoute();
    return {
      url: `${targetOrigin}${route}`,
      route,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
      },
      scrollOffset: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      selector,
      fallbackSelectors,
      tagName: el.tagName.toLowerCase(),
      role: el.getAttribute("role") || undefined,
      accessibleName: computedAccessibleName,
      ariaAttributes: Object.keys(ariaAttributes).length > 0 ? ariaAttributes : undefined,
      tabIndex: typeof el.tabIndex === "number" ? el.tabIndex : undefined,
      textSnippet: textRaw ? textRaw.slice(0, 120) : undefined,
      testId: el.getAttribute("data-testid") || el.getAttribute("data-test") || el.getAttribute("data-cy") || undefined,
      componentHint: getComponentHint(el),
      boundingBox: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      computedStyles,
      elementHtml: getSafeElementHtml(el, sensitive),
    };
  }

  function findElementForDom(dom) {
    if (!dom) return null;
    const candidates = [dom.selector, ...(dom.fallbackSelectors || [])].filter(Boolean);
    for (const sel of candidates) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch {
        // ignore invalid selector
      }
    }
    return null;
  }

  function positionBox(boxEl, rect) {
    boxEl.style.left = `${rect.left}px`;
    boxEl.style.top = `${rect.top}px`;
    boxEl.style.width = `${rect.width}px`;
    boxEl.style.height = `${rect.height}px`;
    boxEl.style.display = "block";
  }

  function setInspectMode(next) {
    inspectMode = next;
    btnInspect.classList.toggle("active", inspectMode);
    btnInspect.textContent = inspectMode ? "Inspecting…" : "Inspect";
    if (!inspectMode && !popoverOpen) {
      highlightEl.style.display = "none";
      tooltipEl.style.display = "none";
    }
  }

  function computeDomPinNumbers(list) {
    const map = new Map();
    let n = 0;
    for (const ann of list || []) {
      if (ann && ann.surface === "dom" && ann.id && !map.has(ann.id)) {
        n += 1;
        map.set(ann.id, n);
      }
    }
    return map;
  }

  function renderPins() {
    const pinNumbers = computeDomPinNumbers(annotations);
    const domAnns = annotations.filter((a) => a.surface === "dom" && a.dom);
    btnPins.textContent = `Pins (${domAnns.length})`;
    pinsLayer.innerHTML = "";
    if (!showPins) {
      offRouteEl.hidden = true;
      return;
    }

    const route = currentRoute();
    const pathname = routePathname(route);
    let offRouteCount = 0;

    domAnns.forEach((ann, idx) => {
      const exactRoute = ann.dom.route === route;
      const samePathname = !exactRoute && routePathname(ann.dom.route) === pathname;
      if (!exactRoute && !samePathname) {
        offRouteCount += 1;
        return;
      }
      const el = findElementForDom(ann.dom);
      if (!el) {
        offRouteCount += 1;
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        offRouteCount += 1;
        return;
      }
      if (
        rect.bottom < 0 ||
        rect.top > window.innerHeight ||
        rect.right < 0 ||
        rect.left > window.innerWidth
      ) {
        return;
      }
      const pinNum = pinNumbers.get(ann.id) || idx + 1;
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = `pin ${ann.status || "open"}`;
      pin.textContent = String(pinNum);
      pin.title = samePathname
        ? `${ann.anchor}: ${ann.comment} (matched pathname; query changed)`
        : `${ann.anchor}: ${ann.comment}`;
      pin.style.left = `${Math.max(12, Math.min(window.innerWidth - 12, rect.right - 4))}px`;
      pin.style.top = `${Math.max(12, Math.min(window.innerHeight - 12, rect.top + 4))}px`;
      pin.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        pulseElement(el);
        openPinPopover(ann, el, pinNum);
      });
      pinsLayer.appendChild(pin);
    });

    if (offRouteCount > 0) {
      offRouteEl.hidden = false;
      offRouteEl.textContent = `${offRouteCount} elsewhere`;
    } else {
      offRouteEl.hidden = true;
    }
  }

  function scheduleRenderPins() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      renderPins();
    });
  }

  function pulseElement(el) {
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const show = () => {
      const rect = el.getBoundingClientRect();
      positionBox(pulseEl, rect);
      if (activePulseTimer) clearTimeout(activePulseTimer);
      activePulseTimer = setTimeout(() => {
        pulseEl.style.display = "none";
      }, 1600);
    };
    setTimeout(show, 250);
  }

  function closePinPopover() {
    activePinAnnId = null;
    pinPopoverEl.style.display = "none";
    pinPopErrorEl.hidden = true;
    pinPopErrorEl.textContent = "";
    pinPopEditWrapEl.hidden = true;
    pinPopCommentEl.hidden = false;
    pinPopActionsEl.hidden = false;
  }

  function renderPinPopoverContent(ann, pinNum) {
    pinPopHeadEl.textContent = `#${pinNum} · ${ann.anchor} [${ann.status || "open"}]`;
    pinPopCommentEl.textContent = ann.comment || "";
    const res = resolutions[ann.id];
    if (res) {
      pinPopVerdictEl.textContent = `${res.verdict} (R${res.resolvedInRound}): ${res.explanation}`;
      pinPopVerdictEl.hidden = false;
    } else {
      pinPopVerdictEl.hidden = true;
      pinPopVerdictEl.textContent = "";
    }
    pinPopAcceptBtn.hidden = ann.status === "accepted";
    pinPopReopenBtn.hidden = ann.status === "reopened";
  }

  function openPinPopover(ann, el, pinNum) {
    if (!ann) return;
    closePopover();
    activePinAnnId = ann.id;
    renderPinPopoverContent(ann, pinNum);
    pinPopErrorEl.hidden = true;
    pinPopErrorEl.textContent = "";
    pinPopEditWrapEl.hidden = true;
    pinPopCommentEl.hidden = false;
    pinPopActionsEl.hidden = false;
    const rect = el.getBoundingClientRect();
    const top = rect.bottom + 8 + 180 > window.innerHeight ? Math.max(12, rect.top - 180) : rect.bottom + 8;
    const left = Math.max(12, Math.min(window.innerWidth - 316, rect.left));
    pinPopoverEl.style.top = `${top}px`;
    pinPopoverEl.style.left = `${left}px`;
    pinPopoverEl.style.display = "block";
  }

  function refreshActivePinPopover() {
    if (!activePinAnnId) return;
    const ann = annotations.find((a) => a.id === activePinAnnId);
    if (!ann) {
      closePinPopover();
      return;
    }
    const pinNum = computeDomPinNumbers(annotations).get(ann.id) || 1;
    renderPinPopoverContent(ann, pinNum);
  }

  function openPopoverFor(el) {
    closePinPopover();
    selectedEl = el;
    popoverOpen = true;
    const anchor = captureDomAnchor(el);
    positionBox(highlightEl, el.getBoundingClientRect());
    tooltipEl.style.display = "none";

    const labelParts = [];
    if (anchor.componentHint) labelParts.push(anchor.componentHint);
    labelParts.push(anchor.selector);
    popMetaEl.textContent = labelParts.join(" · ");
    popTextEl.value = "";
    popErrorEl.hidden = true;
    popErrorEl.textContent = "";

    const rect = el.getBoundingClientRect();
    const top = rect.bottom + 8 + 150 > window.innerHeight ? Math.max(12, rect.top - 160) : rect.bottom + 8;
    const left = Math.max(12, Math.min(window.innerWidth - 316, rect.left));
    popoverEl.style.top = `${top}px`;
    popoverEl.style.left = `${left}px`;
    popoverEl.style.display = "block";
    popTextEl.focus();
  }

  function closePopover() {
    popoverOpen = false;
    selectedEl = null;
    popErrorEl.hidden = true;
    popErrorEl.textContent = "";
    popoverEl.style.display = "none";
    if (!inspectMode) highlightEl.style.display = "none";
  }

  function isOwnNode(target) {
    return target === host || host.contains(target);
  }

  function isFromInspectorEvent(e) {
    if (isOwnNode(e.target)) return true;
    const path = e.composedPath ? e.composedPath() : [];
    return path.includes(host);
  }

  document.addEventListener(
    "pointermove",
    (e) => {
      if (!inspectMode || popoverOpen || isFromInspectorEvent(e)) return;
      const el = e.target;
      if (!(el instanceof Element)) return;
      hoveredEl = el;
      const rect = el.getBoundingClientRect();
      positionBox(highlightEl, rect);
      const hint = getComponentHint(el);
      const { selector } = buildSelectors(el);
      tooltipEl.textContent = hint ? `${hint} · ${selector}` : selector;
      tooltipEl.style.display = "block";
      tooltipEl.style.left = `${Math.max(8, Math.min(window.innerWidth - 350, rect.left))}px`;
      tooltipEl.style.top = `${rect.top > 28 ? rect.top - 24 : rect.bottom + 6}px`;
    },
    true,
  );

  for (const evtName of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
    window.addEventListener(
      evtName,
      (e) => {
        if (!inspectMode || popoverOpen || isFromInspectorEvent(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      },
      true,
    );
  }

  window.addEventListener(
    "click",
    (e) => {
      if (!inspectMode || popoverOpen || isFromInspectorEvent(e)) return;
      const el = e.target instanceof Element ? e.target : hoveredEl;
      if (!el) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      openPopoverFor(el);
    },
    true,
  );

  document.addEventListener("keydown", (e) => {
    const tag = e.target?.tagName?.toLowerCase();
    const editing = tag === "input" || tag === "textarea" || e.target?.isContentEditable;
    if (e.altKey && e.shiftKey && e.code === "KeyC" && !editing) {
      e.preventDefault();
      setInspectMode(!inspectMode);
      return;
    }
    if (e.key === "Escape") {
      if (activePinAnnId) closePinPopover();
      else if (popoverOpen) closePopover();
      else if (inspectMode) setInspectMode(false);
    }
  });

  btnInspect.addEventListener("click", () => {
    if (popoverOpen) closePopover();
    setInspectMode(!inspectMode);
  });

  btnPins.addEventListener("click", () => {
    showPins = !showPins;
    btnPins.classList.toggle("active", showPins);
    renderPins();
  });

  async function savePopover() {
    const comment = popTextEl.value.trim();
    if (!comment || !selectedEl) return;
    popErrorEl.hidden = true;
    popErrorEl.textContent = "";
    const dom = captureDomAnchor(selectedEl);
    const anchorLabel = dom.componentHint
      ? `${dom.componentHint} (${dom.tagName})`
      : `${dom.tagName} ${dom.selector}`.slice(0, 120);
    try {
      const res = await fetch(`${apiBase}/annotations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-baton-token": token,
        },
        body: JSON.stringify({
          surface: "dom",
          target: dom.route,
          anchor: anchorLabel,
          dom,
          comment,
          source: "inspector",
        }),
      });
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const text = await res.text();
          if (text) {
            detail = text.slice(0, 160);
            try {
              const parsed = JSON.parse(text);
              if (parsed && parsed.error) detail = String(parsed.error);
            } catch {
              // keep raw text snippet
            }
          }
        } catch {
          // keep HTTP status
        }
        popErrorEl.textContent = `Could not save pin: ${detail}`;
        popErrorEl.hidden = false;
        return;
      }
      closePopover();
      setInspectMode(false);
    } catch (err) {
      popErrorEl.textContent = `Could not save pin: ${err instanceof Error ? err.message : "Network error"}`;
      popErrorEl.hidden = false;
    }
  }

  popoverEl.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      closePopover();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void savePopover();
    }
  });
  popoverEl.addEventListener("keyup", (e) => {
    e.stopPropagation();
  });

  async function mutatePin(label, method, path, body) {
    pinPopErrorEl.hidden = true;
    pinPopErrorEl.textContent = "";
    try {
      const res = await fetch(`${apiBase}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-baton-token": token,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const text = await res.text();
          if (text) {
            detail = text.slice(0, 160);
            try {
              const parsed = JSON.parse(text);
              if (parsed && parsed.error) detail = String(parsed.error);
            } catch {}
          }
        } catch {}
        pinPopErrorEl.textContent = `Could not ${label}: ${detail}`;
        pinPopErrorEl.hidden = false;
        return null;
      }
      return await res.text();
    } catch (err) {
      pinPopErrorEl.textContent = `Could not ${label}: ${err instanceof Error ? err.message : "Network error"}`;
      pinPopErrorEl.hidden = false;
      return null;
    }
  }

  pinPopCloseBtn.addEventListener("click", () => closePinPopover());

  pinPopAcceptBtn.addEventListener("click", async () => {
    if (!activePinAnnId) return;
    const id = activePinAnnId;
    const ok = await mutatePin("accept pin", "PATCH", `/annotations/${encodeURIComponent(id)}`, {
      status: "accepted",
    });
    if (ok !== null) {
      const ann = annotations.find((a) => a.id === id);
      if (ann) ann.status = "accepted";
      refreshActivePinPopover();
      scheduleRenderPins();
    }
  });

  pinPopReopenBtn.addEventListener("click", async () => {
    if (!activePinAnnId) return;
    const id = activePinAnnId;
    const ok = await mutatePin("re-open pin", "PATCH", `/annotations/${encodeURIComponent(id)}`, {
      status: "reopened",
    });
    if (ok !== null) {
      const ann = annotations.find((a) => a.id === id);
      if (ann) ann.status = "reopened";
      refreshActivePinPopover();
      scheduleRenderPins();
    }
  });

  pinPopEditBtn.addEventListener("click", () => {
    const ann = annotations.find((a) => a.id === activePinAnnId);
    if (!ann) return;
    pinPopEditTextEl.value = ann.comment || "";
    pinPopCommentEl.hidden = true;
    pinPopActionsEl.hidden = true;
    pinPopEditWrapEl.hidden = false;
    pinPopEditTextEl.focus();
  });

  pinPopCancelEditBtn.addEventListener("click", () => {
    pinPopEditWrapEl.hidden = true;
    pinPopCommentEl.hidden = false;
    pinPopActionsEl.hidden = false;
  });

  pinPopSaveEditBtn.addEventListener("click", async () => {
    if (!activePinAnnId) return;
    const nextComment = pinPopEditTextEl.value.trim();
    if (!nextComment) return;
    const id = activePinAnnId;
    const ok = await mutatePin("update pin", "PATCH", `/annotations/${encodeURIComponent(id)}`, {
      comment: nextComment,
    });
    if (ok !== null) {
      const ann = annotations.find((a) => a.id === id);
      if (ann) ann.comment = nextComment;
      pinPopEditWrapEl.hidden = true;
      pinPopCommentEl.hidden = false;
      pinPopActionsEl.hidden = false;
      refreshActivePinPopover();
      scheduleRenderPins();
    }
  });

  pinPopRemoveBtn.addEventListener("click", async () => {
    if (!activePinAnnId) return;
    const id = activePinAnnId;
    const ok = await mutatePin("remove pin", "DELETE", `/annotations/${encodeURIComponent(id)}`);
    if (ok !== null) {
      annotations = annotations.filter((a) => a.id !== id);
      delete resolutions[id];
      closePinPopover();
      scheduleRenderPins();
    }
  });

  pinPopoverEl.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      closePinPopover();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !pinPopEditWrapEl.hidden) {
      e.preventDefault();
      pinPopSaveEditBtn.click();
    }
  });
  pinPopoverEl.addEventListener("keyup", (e) => {
    e.stopPropagation();
  });

  shadow.getElementById("pop-cancel").addEventListener("click", () => closePopover());

  shadow.getElementById("pop-save").addEventListener("click", () => {
    void savePopover();
  });

  // Track SPA route changes and scroll/resize to keep pins attached.
  for (const method of ["pushState", "replaceState"]) {
    const orig = history[method];
    history[method] = function (...args) {
      const result = orig.apply(this, args);
      scheduleRenderPins();
      return result;
    };
  }
  window.addEventListener("popstate", scheduleRenderPins);
  window.addEventListener("hashchange", scheduleRenderPins);
  window.addEventListener("scroll", scheduleRenderPins, true);
  window.addEventListener("resize", scheduleRenderPins);

  const observer = new MutationObserver(scheduleRenderPins);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: false });

  window.addEventListener("message", (event) => {
    if (event.data?.type === "baton:focus") {
      const ann = annotations.find((a) => a.id === event.data.id);
      if (ann?.dom) {
        const el = findElementForDom(ann.dom);
        if (el) pulseElement(el);
      }
    }
  });

  function connectSse() {
    const es = new EventSource(`${apiBase}/events`);
    es.onopen = () => {
      sseWarnEl.hidden = true;
    };
    es.onerror = () => {
      sseWarnEl.hidden = false;
    };
    es.onmessage = (msg) => {
      try {
        const evt = JSON.parse(msg.data);
        if (
          evt.type === "snapshot" ||
          evt.type === "session_updated" ||
          evt.type === "round_updated" ||
          evt.type === "reset"
        ) {
          annotations = evt.session.annotations || [];
          resolutions = evt.session.resolutions || {};
          refreshActivePinPopover();
          scheduleRenderPins();
        } else if (evt.type === "annotation_added") {
          if (!annotations.some((a) => a.id === evt.annotation.id)) {
            annotations.push(evt.annotation);
          }
          scheduleRenderPins();
        } else if (evt.type === "annotation_updated") {
          const idx = annotations.findIndex((a) => a.id === evt.annotation.id);
          if (idx !== -1) annotations[idx] = evt.annotation;
          refreshActivePinPopover();
          scheduleRenderPins();
        } else if (evt.type === "resolution_updated") {
          if (evt.resolution?.annotationId) {
            resolutions[evt.resolution.annotationId] = evt.resolution;
          }
          if (evt.annotation) {
            const idx = annotations.findIndex((a) => a.id === evt.annotation.id);
            if (idx !== -1) annotations[idx] = evt.annotation;
            else annotations.push(evt.annotation);
          }
          refreshActivePinPopover();
          scheduleRenderPins();
        } else if (evt.type === "annotation_removed") {
          annotations = annotations.filter((a) => a.id !== evt.id);
          delete resolutions[evt.id];
          refreshActivePinPopover();
          scheduleRenderPins();
        } else if (evt.type === "focus_annotation") {
          const ann = annotations.find((a) => a.id === evt.id);
          if (ann?.dom) {
            const el = findElementForDom(ann.dom);
            if (el) pulseElement(el);
          }
        }
      } catch {
        // ignore malformed SSE event
      }
    };
  }

  connectSse();

  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: "baton:ready", sessionId, route: currentRoute() }, "*");
  }
})();
