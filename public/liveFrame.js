export function shouldShowHandshakeNotice({ state, liveMode, iframeTimedOut, readyUrls }) {
  const proxyUrl = state?.visual?.proxyUrl;
  return Boolean(
    state?.visual?.appUrl &&
      proxyUrl &&
      !state?.visual?.proxyError &&
      liveMode === "iframe" &&
      iframeTimedOut &&
      !readyUrls?.has(proxyUrl),
  );
}

export function isValidReadyMessage({
  eventData,
  eventSource,
  eventOrigin,
  iframeContentWindow,
  proxyUrl,
}) {
  if (eventData?.type !== "baton:ready") return false;
  if (eventSource && iframeContentWindow && eventSource !== iframeContentWindow) return false;
  if (proxyUrl) {
    try {
      const expectedOrigin = new URL(proxyUrl).origin;
      if (eventOrigin && eventOrigin !== expectedOrigin) return false;
    } catch {}
  }
  return true;
}

export function computeSliderFromPointer(clientX, rect) {
  if (!rect || !rect.width) return null;
  const leftPct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
  const sliderPct = Math.round(100 - leftPct);
  return { leftPct, sliderPct };
}

export function applySliderVisuals(sliderPct, { leftPct = 100 - sliderPct, scoped = false, syncInput = false } = {}) {
  const stage = scoped ? document.querySelector("#visual-static .pin-stage") : document;
  if (!stage) return;
  const overlay = stage.querySelector(".pin-overlay-after");
  if (overlay) overlay.style.clipPath = `inset(0 0 0 ${leftPct}%)`;
  const handle = scoped
    ? stage.querySelector("#slider-handle")
    : document.getElementById("slider-handle");
  if (handle) handle.style.left = `${leftPct}%`;
  if (syncInput) {
    const input = document.getElementById("visual-slider");
    if (input) input.value = String(sliderPct);
  }
  const head = scoped
    ? document.querySelector("#visual-static .visual-frame-head")
    : document.querySelector(".visual-frame-head");
  if (head && head.textContent.includes("Overlay")) {
    head.textContent = `Before / After Overlay (${sliderPct}% after)`;
  }
}

export function createLiveFrameController({
  getState,
  getLiveMode,
  timeoutMs = 2500,
  getNoticeEl = () => document.getElementById("live-handshake-notice"),
  getIframeEl = () => document.getElementById("live-app-iframe"),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}) {
  let iframeTimer = null;
  let iframeTimedOut = false;
  let lastMountedProxyUrl = null;
  const iframeReadyByUrl = new Set();

  function updateHandshakeNotice() {
    const noticeEl = getNoticeEl();
    if (!noticeEl) return;
    noticeEl.hidden = !shouldShowHandshakeNotice({
      state: getState(),
      liveMode: getLiveMode(),
      iframeTimedOut,
      readyUrls: iframeReadyByUrl,
    });
  }

  function clearTimerIfAny() {
    if (iframeTimer !== null) {
      clearTimer(iframeTimer);
      iframeTimer = null;
    }
  }

  function scheduleHandshakeCheck() {
    clearTimerIfAny();
    const state = getState();
    const proxyUrl = state?.visual?.proxyUrl;
    if (!proxyUrl || getLiveMode() !== "iframe" || state?.visual?.proxyError) {
      iframeTimedOut = false;
      updateHandshakeNotice();
      return;
    }
    if (iframeReadyByUrl.has(proxyUrl)) {
      iframeTimedOut = false;
      updateHandshakeNotice();
      return;
    }
    iframeTimedOut = false;
    updateHandshakeNotice();
    iframeTimer = setTimer(() => {
      if (getState()?.visual?.proxyUrl !== proxyUrl || getLiveMode() !== "iframe") return;
      if (iframeReadyByUrl.has(proxyUrl)) return;
      iframeTimedOut = true;
      updateHandshakeNotice();
    }, timeoutMs);
  }

  function handleWindowMessage(event) {
    const proxyUrl = getState()?.visual?.proxyUrl;
    const iframe = getIframeEl();
    if (
      !isValidReadyMessage({
        eventData: event.data,
        eventSource: event.source,
        eventOrigin: event.origin,
        iframeContentWindow: iframe?.contentWindow,
        proxyUrl,
      })
    ) {
      return false;
    }
    if (proxyUrl) iframeReadyByUrl.add(proxyUrl);
    clearTimerIfAny();
    iframeTimedOut = false;
    updateHandshakeNotice();
    return true;
  }

  function syncMountedProxy(nextProxyUrl, isVisualTabActive) {
    const proxyChanged = nextProxyUrl !== lastMountedProxyUrl;
    if (proxyChanged) {
      lastMountedProxyUrl = nextProxyUrl;
      if (isVisualTabActive && getLiveMode() === "iframe") {
        scheduleHandshakeCheck();
      }
    }
    return proxyChanged;
  }

  function reload() {
    const iframe = getIframeEl();
    const mountedUrl = iframe?.dataset?.mountedProxyUrl || getState()?.visual?.proxyUrl;
    if (iframe && mountedUrl) {
      iframeReadyByUrl.delete(mountedUrl);
      iframe.src = mountedUrl;
      scheduleHandshakeCheck();
    }
  }

  function reset() {
    clearTimerIfAny();
    iframeTimedOut = false;
    lastMountedProxyUrl = null;
    iframeReadyByUrl.clear();
  }

  return {
    isTimedOut: () => iframeTimedOut,
    updateHandshakeNotice,
    scheduleHandshakeCheck,
    handleWindowMessage,
    syncMountedProxy,
    reload,
    reset,
  };
}
