import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const inspectorSource = readFileSync(join(rootDir, "public", "inspector.js"), "utf8");

type Listener = (event: unknown) => void;

class MockClassList {
  private set = new Set<string>();
  constructor(initial = "") {
    for (const cls of initial.split(/\s+/).filter(Boolean)) this.set.add(cls);
  }
  add(...items: string[]) {
    for (const item of items) this.set.add(item);
  }
  remove(...items: string[]) {
    for (const item of items) this.set.delete(item);
  }
  toggle(item: string, force?: boolean) {
    const next = force === undefined ? !this.set.has(item) : Boolean(force);
    if (next) this.set.add(item);
    else this.set.delete(item);
    return next;
  }
  contains(item: string) {
    return this.set.has(item);
  }
  [Symbol.iterator]() {
    return this.set[Symbol.iterator]();
  }
}

function unescapeCss(value: string): string {
  return value.replace(/\\(.)/g, "$1");
}

function splitSelectorList(sel: string): string[] {
  const parts: string[] = [];
  let buf = "";
  let quote = "";
  let depth = 0;
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i];
    if (quote) {
      buf += ch;
      if (ch === "\\" && i + 1 < sel.length) {
        buf += sel[++i];
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
    } else if (ch === "[") {
      depth += 1;
      buf += ch;
    } else if (ch === "]") {
      depth -= 1;
      buf += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(buf.trim());
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function matchesSimple(el: MockElement, raw: string): boolean {
  let s = raw.trim();
  if (!s) return false;
  if (s === "*") return true;

  // Pseudo :nth-of-type(N)
  const nthMatch = s.match(/:nth-of-type\((\d+)\)/);
  if (nthMatch) {
    const idx = Number.parseInt(nthMatch[1], 10);
    const parent = el.parentElement;
    if (!parent) return false;
    const sameTag = parent.children.filter((c) => c.tagName === el.tagName);
    if (sameTag.indexOf(el) + 1 !== idx) return false;
    s = s.replace(nthMatch[0], "");
  }

  // Attribute selectors [name], [name="val"], [name^="val"]
  const attrRe = /\[([a-zA-Z_:][\w:.-]*)(?:(\^=|=)(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\]]+)))?\]/g;
  let am: RegExpExecArray | null;
  const withoutAttrs = s.replace(attrRe, (full, name, op, dq, sq, uq) => {
    am = [full] as RegExpExecArray;
    void am;
    const actual = el.getAttribute(name);
    if (actual === null) return "\u0000FAIL\u0000";
    if (!op) return "";
    const expected = unescapeCss(dq ?? sq ?? uq ?? "");
    if (op === "=") return actual === expected ? "" : "\u0000FAIL\u0000";
    if (op === "^=") return actual.startsWith(expected) ? "" : "\u0000FAIL\u0000";
    return "\u0000FAIL\u0000";
  });
  if (withoutAttrs.includes("\u0000FAIL\u0000")) return false;

  // Tag, #id, .class
  const idMatch = withoutAttrs.match(/#((?:\\.|[\w-])+)/);
  if (idMatch && el.id !== unescapeCss(idMatch[1])) return false;

  const classRe = /\.((?:\\.|[\w-])+)/g;
  let cm: RegExpExecArray | null;
  while ((cm = classRe.exec(withoutAttrs))) {
    if (!el.classList.contains(unescapeCss(cm[1]))) return false;
  }

  const tagPart = withoutAttrs
    .replace(/#(?:\\.|[\w-])+/g, "")
    .replace(/\.(?:\\.|[\w-])+/g, "")
    .trim();
  if (tagPart && el.tagName.toLowerCase() !== tagPart.toLowerCase()) return false;

  return true;
}

function matchesSelector(el: MockElement, selector: string): boolean {
  const branches = splitSelectorList(selector);
  return branches.some((branch) => {
    // Support ">" child combinator chain
    const parts = branch.split(/\s*>\s*/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) return false;
    let curr: MockElement | null = el;
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (!curr || !matchesSimple(curr, parts[i])) return false;
      curr = curr.parentElement;
    }
    return true;
  });
}

class MockElement {
  nodeType = 1;
  tagName: string;
  id = "";
  classList: MockClassList;
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  style: Record<string, string> = {};
  hidden = false;
  value = "";
  title = "";
  type = "";
  tabIndex = 0;
  isContentEditable = false;
  textContent = "";
  innerText = "";
  scrollIntoViewCalls = 0;
  focused = false;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<{ fn: Listener; capture: boolean }>>();
  private _innerHTML = "";
  private _shadowRoot: MockShadowRoot | null = null;
  shadowMode: string | null = null;
  rect = { left: 40, top: 60, right: 180, bottom: 100, x: 40, y: 60, width: 140, height: 40 };

  constructor(tagName: string, attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    this.classList = new MockClassList(attrs.class ?? "");
    for (const [k, v] of Object.entries(attrs)) {
      this.setAttribute(k, v);
    }
  }

  get attributes(): Array<{ name: string; value: string }> {
    const out: Array<{ name: string; value: string }> = [];
    for (const [name, value] of this.attrs.entries()) out.push({ name, value });
    return out;
  }

  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(val: string) {
    this._innerHTML = val;
    this.children = [];
  }

  get outerHTML(): string {
    const tag = this.tagName.toLowerCase();
    const attrStr = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join("");
    const body = this.innerText || this.textContent || "";
    return `<${tag}${attrStr}>${body}</${tag}>`;
  }

  get shadowRoot(): null {
    // Closed shadow DOM never exposes shadowRoot externally.
    return this.shadowMode === "closed" ? null : (this._shadowRoot as unknown as null);
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attrs.set(name, str);
    if (name === "id") this.id = str;
    if (name === "class") this.classList = new MockClassList(str);
    if (name === "value") this.value = str;
    if (name === "type") this.type = str;
    if (name === "title") this.title = str;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "id") this.id = "";
    if (name === "value") this.value = "";
  }

  appendChild<T extends MockElement>(child: T): T {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  contains(target: unknown): boolean {
    let curr = target as MockElement | null;
    while (curr) {
      if (curr === this) return true;
      curr = curr.parentElement ?? null;
    }
    return false;
  }

  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }

  closest(selector: string): MockElement | null {
    let curr: MockElement | null = this;
    while (curr) {
      if (matchesSelector(curr, selector)) return curr;
      curr = curr.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  cloneNode(_deep = false): MockElement {
    const clone = new MockElement(this.tagName);
    for (const [k, v] of this.attrs.entries()) clone.setAttribute(k, v);
    clone.innerText = this.innerText;
    clone.textContent = this.textContent;
    return clone;
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  scrollIntoView() {
    this.scrollIntoViewCalls += 1;
  }

  focus() {
    this.focused = true;
  }

  attachShadow(init: { mode: string }): MockShadowRoot {
    this.shadowMode = init.mode;
    this._shadowRoot = new MockShadowRoot();
    return this._shadowRoot;
  }

  addEventListener(type: string, fn: Listener, capture = false) {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture: Boolean(capture) });
    this.listeners.set(type, list);
  }

  dispatchEvent(event: Record<string, unknown>) {
    const evt = {
      target: this,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      stopImmediatePropagation() {
        this.immediateStopped = true;
      },
      composedPath() {
        return [this];
      },
      ...event,
    };
    const list = this.listeners.get(String(event.type)) ?? [];
    for (const entry of list) {
      entry.fn(evt);
    }
    return evt;
  }
}

class MockShadowRoot {
  private _innerHTML = "";
  elementsById = new Map<string, MockElement>();

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(val: string) {
    this._innerHTML = val;
    this.elementsById.clear();
    const re = /<([a-z][a-z0-9-]*)\b[^>]*\bid="([^"]+)"[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(val))) {
      const el = new MockElement(m[1], { id: m[2] });
      if (/\bhidden\b/i.test(m[0])) el.hidden = true;
      this.elementsById.set(m[2], el);
    }
  }

  getElementById(id: string): MockElement | null {
    return this.elementsById.get(id) ?? null;
  }
}

interface SandboxOptions {
  scriptSrc?: string | null;
  route?: string;
  origin?: string;
  isIframe?: boolean;
  serviceWorkerActive?: boolean;
  duplicateActive?: boolean;
  fetchImpl?: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
  computedStyles?: Record<string, string>;
}

function createInspectorSandbox(opts: SandboxOptions = {}) {
  const {
    scriptSrc = "http://127.0.0.1:4444/inspector.js?session=my-sess&token=tok-123&target=http://localhost:3000",
    route = "/tasks?view=board",
    origin = "http://localhost:3000",
    isIframe = true,
    serviceWorkerActive = false,
    duplicateActive = false,
    computedStyles = { color: "rgb(17, 24, 39)", fontSize: "14px", display: "block" },
  } = opts;

  const urlObj = new URL(route, origin);
  const documentElement = new MockElement("html");
  const body = new MockElement("body");
  documentElement.appendChild(body);

  const postedMessages: Array<{ msg: unknown; targetOrigin: string }> = [];
  const fetchCalls: Array<{ url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }> = [];
  const eventSources: Array<{
    url: string;
    onopen: (() => void) | null;
    onerror: (() => void) | null;
    onmessage: ((evt: { data: string }) => void) | null;
  }> = [];

  const docListeners = new Map<string, Listener[]>();
  const winListeners = new Map<string, Listener[]>();
  const timers: Array<{ fn: () => void; ms: number }> = [];

  const fetchMock =
    opts.fetchImpl ??
    (async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      fetchCalls.push({ url, init });
      return { ok: true, status: 201, text: async () => '{"id":"ann-new"}' };
    });

  class MockEventSource {
    url: string;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((evt: { data: string }) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      eventSources.push(this);
    }
  }

  class MockMutationObserver {
    observe() {}
  }

  const documentMock = {
    currentScript: scriptSrc === null ? null : { src: scriptSrc },
    documentElement,
    body,
    createElement: (tag: string) => new MockElement(tag),
    getElementById: (id: string) => documentElement.querySelector(`#${id}`),
    querySelector: (sel: string) => documentElement.querySelector(sel),
    querySelectorAll: (sel: string) => documentElement.querySelectorAll(sel),
    addEventListener: (type: string, fn: Listener) => {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const windowMock: Record<string, unknown> = {
    __BATON_INSPECTOR_ACTIVE__: duplicateActive,
    location: {
      origin: urlObj.origin,
      pathname: urlObj.pathname,
      search: urlObj.search,
      hash: urlObj.hash,
    },
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 2,
    scrollX: 12,
    scrollY: 34,
    CSS: { escape: (v: string) => String(v).replace(/([^\w-])/g, "\\$1") },
    getComputedStyle: () => computedStyles,
    addEventListener: (type: string, fn: Listener) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };

  windowMock.parent = isIframe
    ? {
        postMessage: (msg: unknown, targetOrigin: string) => {
          postedMessages.push({ msg, targetOrigin });
        },
      }
    : windowMock;

  const historyMock = {
    pushState: (_s: unknown, _t: string, nextUrl?: string) => {
      if (nextUrl) {
        const next = new URL(nextUrl, origin);
        const loc = windowMock.location as Record<string, string>;
        loc.pathname = next.pathname;
        loc.search = next.search;
        loc.hash = next.hash;
      }
    },
    replaceState: () => {},
  };

  const context = vm.createContext({
    window: windowMock,
    document: documentMock,
    Element: MockElement,
    navigator: serviceWorkerActive ? { serviceWorker: { controller: {} } } : {},
    history: historyMock,
    EventSource: MockEventSource,
    MutationObserver: MockMutationObserver,
    fetch: fetchMock,
    URL,
    requestAnimationFrame: (cb: () => void) => cb(),
    setTimeout: (fn: () => void, ms = 0) => {
      const id = timers.push({ fn, ms });
      return id;
    },
    clearTimeout: () => {},
  });

  const run = () => {
    vm.runInContext(inspectorSource, context, { filename: "public/inspector.js" });
  };

  const fireDoc = (type: string, event: Record<string, unknown>) => {
    const evt = {
      defaultPrevented: false,
      propagationStopped: false,
      immediateStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() { this.immediateStopped = true; },
      composedPath() { return event.target ? [event.target] : []; },
      ...event,
      type,
    };
    for (const fn of docListeners.get(type) ?? []) fn(evt);
    return evt;
  };

  const fireWin = (type: string, event: Record<string, unknown>) => {
    const evt = {
      defaultPrevented: false,
      propagationStopped: false,
      immediateStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() { this.immediateStopped = true; },
      composedPath() { return event.target ? [event.target] : []; },
      ...event,
      type,
    };
    for (const fn of winListeners.get(type) ?? []) fn(evt);
    return evt;
  };

  const flushTimers = (maxMs = Infinity) => {
    const remaining: Array<{ fn: () => void; ms: number }> = [];
    while (timers.length > 0) {
      const next = timers.shift()!;
      if (next.ms <= maxMs) next.fn();
      else remaining.push(next);
    }
    timers.push(...remaining);
  };

  const getHost = () => documentElement.querySelector('[data-baton-inspector="1"]');
  const getShadowEl = (id: string) => {
    const host = getHost() as (MockElement & { _shadowRoot?: MockShadowRoot }) | null;
    assert.ok(host, "inspector host not mounted");
    const sr = (host as unknown as { _shadowRoot: MockShadowRoot })._shadowRoot;
    return sr.getElementById(id)!;
  };

  return {
    run,
    windowMock,
    documentElement,
    body,
    historyMock,
    postedMessages,
    fetchCalls,
    eventSources,
    fireDoc,
    fireWin,
    flushTimers,
    getHost,
    getShadowEl,
  };
}

describe("inspector.js in Node vm sandbox", () => {
  it("guards against duplicate injection, missing script src, and missing session/token", () => {
    const dup = createInspectorSandbox({ duplicateActive: true });
    dup.run();
    assert.equal(dup.getHost(), null);

    const noScript = createInspectorSandbox({ scriptSrc: null });
    noScript.run();
    assert.equal(noScript.getHost(), null);

    const missingToken = createInspectorSandbox({
      scriptSrc: "http://127.0.0.1:4444/inspector.js?session=s1",
    });
    missingToken.run();
    assert.equal(missingToken.getHost(), null);
    assert.equal(missingToken.eventSources.length, 0);
  });

  it("mounts closed shadow DOM, posts baton:ready only in iframe, tracks SW and SSE warnings", () => {
    const framed = createInspectorSandbox({ isIframe: true, serviceWorkerActive: true });
    framed.run();

    const host = framed.getHost();
    assert.ok(host, "host should be mounted");
    assert.equal(host.shadowMode, "closed");
    assert.equal(host.shadowRoot, null, "closed shadowRoot must not be exposed on host");

    assert.equal(framed.postedMessages.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(framed.postedMessages[0])), {
      msg: { type: "baton:ready", sessionId: "my-sess", route: "/tasks?view=board" },
      targetOrigin: "*",
    });

    assert.equal(framed.getShadowEl("sw-warn").hidden, false);
    assert.equal(framed.eventSources.length, 1);
    assert.equal(framed.eventSources[0].url, "http://127.0.0.1:4444/api/sessions/my-sess/events");

    framed.eventSources[0].onerror?.();
    assert.equal(framed.getShadowEl("sse-warn").hidden, false);
    framed.eventSources[0].onopen?.();
    assert.equal(framed.getShadowEl("sse-warn").hidden, true);

    const topLevel = createInspectorSandbox({ isIframe: false, serviceWorkerActive: false });
    topLevel.run();
    assert.equal(topLevel.postedMessages.length, 0);
    assert.equal(topLevel.getShadowEl("sw-warn").hidden, true);
  });

  it("toggles inspect mode via pill button, Alt+Shift+C (ignoring text inputs), and Escape", () => {
    const sb = createInspectorSandbox();
    sb.run();

    const btnInspect = sb.getShadowEl("btn-inspect");
    const target = sb.body.appendChild(new MockElement("button", { "data-testid": "save-btn" }));
    target.innerText = "Save";

    btnInspect.dispatchEvent({ type: "click" });
    assert.equal(btnInspect.classList.contains("active"), true);
    assert.equal(btnInspect.textContent, "Inspecting…");

    // Hover highlights element and shows tooltip
    sb.fireDoc("pointermove", { target });
    assert.equal(sb.getShadowEl("highlight").style.display, "block");
    assert.equal(sb.getShadowEl("tooltip").textContent, '[data-testid="save-btn"]');

    // Inspector's own events are ignored
    sb.getShadowEl("tooltip").textContent = "keep";
    sb.fireDoc("pointermove", { target: sb.getHost() });
    assert.equal(sb.getShadowEl("tooltip").textContent, "keep");

    // Escape exits inspect mode
    sb.fireDoc("keydown", { key: "Escape", target: sb.body });
    assert.equal(btnInspect.classList.contains("active"), false);
    assert.equal(sb.getShadowEl("highlight").style.display, "none");

    // Alt+Shift+C ignored when typing inside input
    const input = new MockElement("input");
    sb.fireDoc("keydown", { altKey: true, shiftKey: true, code: "KeyC", target: input });
    assert.equal(btnInspect.classList.contains("active"), false);

    // Alt+Shift+C toggles on when focus is on body
    sb.fireDoc("keydown", { altKey: true, shiftKey: true, code: "KeyC", target: sb.body });
    assert.equal(btnInspect.classList.contains("active"), true);

    // Mouse down/up/click are intercepted during inspect mode
    const down = sb.fireWin("pointerdown", { target });
    assert.equal(down.defaultPrevented, true);
    assert.equal(down.propagationStopped, true);
    assert.equal(down.immediateStopped, true);
  });

  it("generates stable selectors with fallbacks, skips auto IDs and Tailwind classes, and posts expected payload", async () => {
    const sb = createInspectorSandbox();
    sb.run();

    // Element with testid, stable id, aria-label, role, React fiber hint, and sensitive-named attr
    const btn = sb.body.appendChild(
      new MockElement("button", {
        "data-testid": 'hero-"cta"',
        id: "submit-order",
        role: "button",
        "aria-label": "Submit Order",
        class: "flex px-4 text-sm a1b2c3d4 cta-primary",
        "data-token": "super-secret",
        onclick: "alert(1)",
        value: "should-strip",
      }),
    );
    btn.innerText = "  Submit   Order  ";
    btn.tabIndex = 0;
    (btn as unknown as Record<string, unknown>).__reactFiber$abc = {
      type: { displayName: "OrderButton" },
      return: { type: function CheckoutCard() {}, return: null },
    };

    sb.fireDoc("keydown", { altKey: true, shiftKey: true, code: "KeyC", target: sb.body });
    sb.fireWin("click", { target: btn });

    assert.equal(sb.getShadowEl("popover").style.display, "block");
    assert.match(sb.getShadowEl("pop-meta").textContent, /CheckoutCard > OrderButton/);

    // Blank comment must not POST
    sb.getShadowEl("pop-text").value = "   ";
    sb.getShadowEl("pop-save").dispatchEvent({ type: "click" });
    await Promise.resolve();
    assert.equal(sb.fetchCalls.length, 0);

    // Valid comment posts full ReviewDecision DOM anchor shape
    sb.getShadowEl("pop-text").value = "Increase contrast on CTA";
    sb.getShadowEl("pop-save").dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));

    assert.equal(sb.fetchCalls.length, 1);
    const call = sb.fetchCalls[0];
    assert.equal(call.url, "http://127.0.0.1:4444/api/sessions/my-sess/annotations");
    assert.equal(call.init?.method, "POST");
    assert.equal(call.init?.headers?.["x-baton-token"], "tok-123");

    const payload = JSON.parse(call.init!.body!);
    assert.equal(payload.surface, "dom");
    assert.equal(payload.target, "/tasks?view=board");
    assert.equal(payload.source, "inspector");
    assert.equal(payload.comment, "Increase contrast on CTA");
    assert.equal(payload.anchor, "CheckoutCard > OrderButton (button)");

    const dom = payload.dom;
    assert.equal(dom.url, "http://localhost:3000/tasks?view=board");
    assert.equal(dom.selector, '[data-testid="hero-\\"cta\\""]');
    assert.deepEqual(dom.fallbackSelectors, [
      "#submit-order",
      'button[role="button"][aria-label="Submit Order"]',
      "#submit-order",
    ].filter((v, i, arr) => arr.indexOf(v) === i));
    assert.equal(dom.testId, 'hero-"cta"');
    assert.equal(dom.textSnippet, "Submit Order");
    assert.equal(dom.accessibleName, "Submit Order");
    assert.deepEqual(dom.ariaAttributes, { "aria-label": "Submit Order" });
    assert.equal(dom.componentHint, "CheckoutCard > OrderButton");
    assert.deepEqual(dom.viewport, { width: 1280, height: 720, devicePixelRatio: 2 });
    assert.deepEqual(dom.scrollOffset, { x: 12, y: 34 });
    assert.deepEqual(dom.boundingBox, { x: 40, y: 60, width: 140, height: 40 });
    assert.equal(dom.elementHtml.includes("onclick"), false, "onclick handler must be stripped");
    assert.equal(dom.elementHtml.includes("data-token"), false, "secret/token attr must be stripped");
    assert.equal(dom.elementHtml.includes("value="), false, "value attr must be stripped");
    assert.equal(dom.elementHtml.length <= 400, true);

    // Popover closes and inspect mode resets on save
    assert.equal(sb.getShadowEl("popover").style.display, "none");
    assert.equal(sb.getShadowEl("btn-inspect").classList.contains("active"), false);
  });

  it("skips auto-generated IDs and uses semantic class + nth-of-type fallback path, capping elementHtml at 400 chars", async () => {
    const sb = createInspectorSandbox();
    sb.run();

    const section = sb.body.appendChild(new MockElement("section", { id: ":r1a:" }));
    section.appendChild(new MockElement("div", { class: "flex gap-2 card-item" }));
    const second = section.appendChild(
      new MockElement("div", {
        id: "radix-99",
        class: "p-4 card-item",
        "data-long": "x".repeat(600),
      }),
    );
    second.innerText = "Second card";

    sb.fireDoc("keydown", { altKey: true, shiftKey: true, code: "KeyC", target: sb.body });
    sb.fireWin("click", { target: second });
    sb.getShadowEl("pop-text").value = "Adjust spacing";
    sb.getShadowEl("popover").dispatchEvent({ type: "keydown", key: "Enter", metaKey: true });
    await new Promise((r) => setImmediate(r));

    const payload = JSON.parse(sb.fetchCalls[0].init!.body!);
    assert.equal(payload.dom.selector.includes(":r1a:"), false);
    assert.equal(payload.dom.selector.includes("radix-99"), false);
    assert.equal(payload.dom.selector.includes("p-4"), false);
    assert.match(payload.dom.selector, /div\.card-item:nth-of-type\(2\)/);
    assert.equal(payload.dom.elementHtml.length, 400);
  });

  it("redacts sensitive elements and their descendants and surfaces POST errors in popover", async () => {
    const sb = createInspectorSandbox({
      fetchImpl: async () => ({
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ error: "Invalid token" }),
      }),
    });
    sb.run();

    const wrapper = sb.body.appendChild(new MockElement("div", { "data-private": "1" }));
    const child = wrapper.appendChild(new MockElement("span", { "data-testid": "secret-val" }));
    child.innerText = "sk-live-123456";

    sb.fireDoc("keydown", { altKey: true, shiftKey: true, code: "KeyC", target: sb.body });
    sb.fireWin("click", { target: child });
    sb.getShadowEl("pop-text").value = "Mask this";
    sb.getShadowEl("pop-save").dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));

    // Error banner stays visible and popover stays open
    assert.equal(sb.getShadowEl("pop-error").hidden, false);
    assert.equal(sb.getShadowEl("pop-error").textContent, "Could not save pin: Invalid token");
    assert.equal(sb.getShadowEl("popover").style.display, "block");

    // Capture password input via successful fetch
    const sbOk = createInspectorSandbox();
    sbOk.run();
    const pwd = sbOk.body.appendChild(
      new MockElement("input", {
        type: "password",
        value: "hunter2",
        "aria-label": "Secret Password hunter2",
        "aria-description": "hidden token",
        title: "hunter2",
      }),
    );
    pwd.innerText = "hunter2";

    sbOk.fireDoc("keydown", { altKey: true, shiftKey: true, code: "KeyC", target: sbOk.body });
    sbOk.fireWin("click", { target: pwd });
    sbOk.getShadowEl("pop-text").value = "Check input";
    sbOk.getShadowEl("pop-save").dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));

    const pwdPayload = JSON.parse(sbOk.fetchCalls[0].init!.body!);
    assert.equal(pwdPayload.dom.textSnippet, "[redacted]");
    assert.equal(pwdPayload.dom.elementHtml, "<input>[redacted]</input>");
    assert.equal(pwdPayload.dom.accessibleName, undefined);
    assert.equal(pwdPayload.dom.ariaAttributes, undefined);

    // Also verify descendant of [data-private] is redacted
    const privWrap = sbOk.body.appendChild(new MockElement("div", { "data-private": "" }));
    const privText = privWrap.appendChild(new MockElement("span"));
    privText.innerText = "4242-4242";
    sbOk.fireDoc("keydown", { altKey: true, shiftKey: true, code: "KeyC", target: sbOk.body });
    sbOk.fireWin("click", { target: privText });
    sbOk.getShadowEl("pop-text").value = "Hide card";
    sbOk.getShadowEl("pop-save").dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));

    const privPayload = JSON.parse(sbOk.fetchCalls[1].init!.body!);
    assert.equal(privPayload.dom.textSnippet, "[redacted]");
    assert.equal(privPayload.dom.elementHtml, "<span>[redacted]</span>");
  });

  it("renders pins via SSE using fallback selectors, counts off-route pins, updates on pushState, and pulses on baton:focus", () => {
    const sb = createInspectorSandbox({ route: "/tasks?view=list" });
    sb.run();

    const target = sb.body.appendChild(new MockElement("div", { id: "real-card" }));
    const es = sb.eventSources[0];
    es.onmessage?.({
      data: JSON.stringify({
        type: "snapshot",
        session: {
          annotations: [
            {
              id: "pin-1",
              surface: "dom",
              anchor: "Card",
              comment: "Same pathname, changed query",
              status: "reopened",
              dom: {
                route: "/tasks?view=board",
                selector: "#missing-primary",
                fallbackSelectors: ["#real-card"],
              },
            },
            {
              id: "pin-2",
              surface: "dom",
              anchor: "Other",
              comment: "Elsewhere",
              status: "open",
              dom: {
                route: "/settings",
                selector: "#other",
                fallbackSelectors: [],
              },
            },
          ],
        },
      }),
    });

    assert.equal(sb.getShadowEl("btn-pins").textContent, "Pins (2)");
    assert.equal(sb.getShadowEl("off-route").hidden, false);
    assert.equal(sb.getShadowEl("off-route").textContent, "1 elsewhere");

    const pinsLayer = sb.getShadowEl("pins-layer");
    assert.equal(pinsLayer.children.length, 1);
    assert.match(pinsLayer.children[0].title, /matched pathname; query changed/);

    // Baton focus message pulses target via fallback selector
    sb.fireWin("message", { data: { type: "baton:focus", id: "pin-1" } });
    sb.flushTimers(250);
    assert.equal(target.scrollIntoViewCalls, 1);
    assert.equal(sb.getShadowEl("pulse").style.display, "block");
    sb.flushTimers(2000);
    assert.equal(sb.getShadowEl("pulse").style.display, "none");

    // Navigating to /settings swaps which pin is off-route
    sb.historyMock.pushState(null, "", "/settings");
    assert.equal(sb.getShadowEl("off-route").textContent, "2 elsewhere");

    // Toggle pins off hides off-route warning
    sb.getShadowEl("btn-pins").dispatchEvent({ type: "click" });
    assert.equal(sb.getShadowEl("off-route").hidden, true);
    assert.equal(pinsLayer.children.length, 0);

    // Removing annotation updates count
    es.onmessage?.({ data: JSON.stringify({ type: "annotation_removed", id: "pin-2" }) });
    assert.equal(sb.getShadowEl("btn-pins").textContent, "Pins (1)");
  });

  it("opens interactive pin popover with verdict, accept/edit/remove actions, and Escape close", async () => {
    const sb = createInspectorSandbox({ route: "/tasks" });
    sb.run();

    sb.body.appendChild(new MockElement("button", { id: "cta-btn" }));
    const es = sb.eventSources[0];
    es.onmessage?.({
      data: JSON.stringify({
        type: "snapshot",
        session: {
          annotations: [
            {
              id: "pin-a",
              surface: "dom",
              anchor: "CTA",
              comment: "Darken hover",
              status: "addressed",
              dom: {
                route: "/tasks",
                selector: "#cta-btn",
                fallbackSelectors: [],
              },
            },
          ],
          resolutions: {
            "pin-a": {
              annotationId: "pin-a",
              verdict: "fixed",
              resolvedInRound: 2,
              explanation: "Updated hover token.",
            },
          },
        },
      }),
    });

    const pinsLayer = sb.getShadowEl("pins-layer");
    assert.equal(pinsLayer.children.length, 1);
    pinsLayer.children[0].dispatchEvent({ type: "click" });

    assert.equal(sb.getShadowEl("pin-popover").style.display, "block");
    assert.match(sb.getShadowEl("pin-pop-head").textContent, /#1 · CTA \[addressed\]/);
    assert.equal(sb.getShadowEl("pin-pop-comment").textContent, "Darken hover");
    assert.equal(sb.getShadowEl("pin-pop-verdict").hidden, false);
    assert.match(sb.getShadowEl("pin-pop-verdict").textContent, /fixed \(R2\): Updated hover token\./);

    // Accept fix sends PATCH
    sb.getShadowEl("pin-pop-accept").dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));
    assert.equal(sb.fetchCalls.length, 1);
    assert.equal(sb.fetchCalls[0].init?.method, "PATCH");
    assert.equal(sb.fetchCalls[0].url, "http://127.0.0.1:4444/api/sessions/my-sess/annotations/pin-a");
    assert.deepEqual(JSON.parse(sb.fetchCalls[0].init!.body!), { status: "accepted" });
    assert.match(sb.getShadowEl("pin-pop-head").textContent, /\[accepted\]/);

    // Edit sends PATCH comment
    sb.getShadowEl("pin-pop-edit").dispatchEvent({ type: "click" });
    sb.getShadowEl("pin-pop-edit-text").value = "Darken hover further";
    sb.getShadowEl("pin-pop-save-edit").dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));
    assert.equal(sb.fetchCalls.length, 2);
    assert.deepEqual(JSON.parse(sb.fetchCalls[1].init!.body!), { comment: "Darken hover further" });
    assert.equal(sb.getShadowEl("pin-pop-comment").textContent, "Darken hover further");

    // Escape closes popover
    sb.fireDoc("keydown", { key: "Escape", target: sb.body });
    assert.equal(sb.getShadowEl("pin-popover").style.display, "none");

    // Re-open and remove sends DELETE
    pinsLayer.children[0].dispatchEvent({ type: "click" });
    sb.getShadowEl("pin-pop-remove").dispatchEvent({ type: "click" });
    await new Promise((r) => setImmediate(r));
    assert.equal(sb.fetchCalls.length, 3);
    assert.equal(sb.fetchCalls[2].init?.method, "DELETE");
    assert.equal(sb.getShadowEl("pin-popover").style.display, "none");
    assert.equal(sb.getShadowEl("btn-pins").textContent, "Pins (0)");
  });
});
