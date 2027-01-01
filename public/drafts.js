import { buildAnswerPayload } from "./api.js";
import { esc } from "./markdown.js";

function escapeCss(value) {
  if (typeof globalThis.CSS?.escape === "function") {
    return globalThis.CSS.escape(value);
  }
  return String(value).replace(/([^\w-])/g, "\\$1");
}

export function renderComposer(c) {
  return `
    <div class="composer">
      <div style="font-size:12px;color:var(--muted)">
        Add note on <strong>[${esc(c.surface)}]</strong> <code>${esc(c.target)}</code> — ${esc(c.anchor)}
      </div>
      <textarea id="composer-text" placeholder="Write review note... (Cmd/Ctrl+Enter to save)"></textarea>
      <div class="btn-row">
        <button type="button" class="primary" id="composer-save">Save Comment</button>
        <button type="button" id="composer-cancel">Cancel</button>
      </div>
    </div>`;
}

export function computeDraftSnapshot({
  activeElement = null,
  composerEl = null,
  draftQuestionValues = new Map(),
  querySelector = () => null,
} = {}) {
  const composer = composerEl
    ? {
        value: composerEl.value,
        focused: activeElement === composerEl,
        start: composerEl.selectionStart,
        end: composerEl.selectionEnd,
      }
    : null;

  let focusedQuestion = null;
  if (activeElement?.dataset?.questionText) {
    focusedQuestion = {
      kind: "text",
      qid: activeElement.dataset.questionText,
      start: activeElement.selectionStart,
      end: activeElement.selectionEnd,
    };
  } else if (activeElement?.dataset?.questionNote) {
    focusedQuestion = {
      kind: "note",
      qid: activeElement.dataset.questionNote,
      start: activeElement.selectionStart,
      end: activeElement.selectionEnd,
    };
  }

  for (const [qid, draft] of draftQuestionValues.entries()) {
    const escaped = escapeCss(qid);
    const textEl = querySelector(`[data-question-text="${escaped}"]`);
    if (textEl && draft.text !== undefined) draft.text = textEl.value;
    const noteEl = querySelector(`[data-question-note="${escaped}"]`);
    if (noteEl && draft.note !== undefined) draft.note = noteEl.value;
  }

  return { composer, focusedQuestion };
}

export function applyDraftSnapshot(
  snapshot,
  {
    draftQuestionValues = new Map(),
    getElementById = () => null,
    querySelector = () => null,
  } = {},
) {
  if (!snapshot) return;
  if (snapshot.composer) {
    const composerEl = getElementById("composer-text");
    if (composerEl) {
      composerEl.value = snapshot.composer.value;
      if (snapshot.composer.focused) {
        composerEl.focus();
        if (
          typeof snapshot.composer.start === "number" &&
          typeof snapshot.composer.end === "number"
        ) {
          try {
            composerEl.setSelectionRange(snapshot.composer.start, snapshot.composer.end);
          } catch {}
        }
      }
    }
  }

  for (const [qid, draft] of draftQuestionValues.entries()) {
    const escaped = escapeCss(qid);
    if (draft.text !== undefined) {
      const textEl = querySelector(`[data-question-text="${escaped}"]`);
      if (textEl) textEl.value = draft.text;
    }
    if (draft.note !== undefined) {
      const noteEl = querySelector(`[data-question-note="${escaped}"]`);
      if (noteEl) noteEl.value = draft.note;
    }
  }

  if (snapshot.focusedQuestion) {
    const fq = snapshot.focusedQuestion;
    const escaped = escapeCss(fq.qid);
    const selector =
      fq.kind === "text"
        ? `[data-question-text="${escaped}"]`
        : `[data-question-note="${escaped}"]`;
    const el = querySelector(selector);
    if (el) {
      el.focus();
      if (typeof fq.start === "number" && typeof fq.end === "number") {
        try {
          el.setSelectionRange(fq.start, fq.end);
        } catch {}
      }
    }
  }
}

export function captureDraftInputs(draftQuestionValues) {
  return computeDraftSnapshot({
    activeElement: document.activeElement,
    composerEl: document.getElementById("composer-text"),
    draftQuestionValues,
    querySelector: (sel) => document.querySelector(sel),
  });
}

export function restoreDraftInputs(snapshot, draftQuestionValues) {
  applyDraftSnapshot(snapshot, {
    draftQuestionValues,
    getElementById: (id) => document.getElementById(id),
    querySelector: (sel) => document.querySelector(sel),
  });
}

function readDomAnswerValues(qid, querySelector, querySelectorAll) {
  const escaped = escapeCss(qid);
  const noteEl = querySelector(`[data-question-note="${escaped}"]`);
  const textEl = querySelector(`[data-question-text="${escaped}"]`);
  const choiceEls = [...querySelectorAll(`[data-question-id="${escaped}"]`)];
  return {
    choiceCount: choiceEls.length,
    checkedValues: choiceEls.filter((el) => el.checked).map((el) => el.value),
    hasNoteEl: Boolean(noteEl),
    noteValue: noteEl ? noteEl.value : "",
    hasTextEl: Boolean(textEl),
    textValue: textEl ? textEl.value : undefined,
  };
}

export function createAnswerSaver({
  getState,
  getReadOnly,
  getSessionId,
  apiClient,
  delayMs = 400,
  querySelector = (sel) => document.querySelector(sel),
  querySelectorAll = (sel) => document.querySelectorAll(sel),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}) {
  const pendingAnswerTimers = new Map();
  const dirtyQuestionIds = new Set();
  const seededDefaultIds = new Set();
  const inflightAnswerSaves = new Set();
  const draftQuestionValues = new Map(); // qid -> { text?: string, note?: string }
  const questionDraftVersions = new Map(); // qid -> monotonic integer

  function clear() {
    for (const timer of pendingAnswerTimers.values()) clearTimer(timer);
    pendingAnswerTimers.clear();
    dirtyQuestionIds.clear();
    seededDefaultIds.clear();
    draftQuestionValues.clear();
    questionDraftVersions.clear();
  }

  function markSeeded(qid) {
    seededDefaultIds.add(qid);
  }

  function unmarkSeeded(qid) {
    seededDefaultIds.delete(qid);
  }

  function recordDraft(qid, field, value) {
    questionDraftVersions.set(qid, (questionDraftVersions.get(qid) ?? 0) + 1);
    const prevDraft = draftQuestionValues.get(qid) ?? {};
    draftQuestionValues.set(qid, { ...prevDraft, [field]: value });
  }

  function saveNow(qid) {
    const state = getState();
    if (!state || getReadOnly()) return Promise.resolve();
    const timer = pendingAnswerTimers.get(qid);
    if (timer !== undefined) {
      clearTimer(timer);
      pendingAnswerTimers.delete(qid);
    }
    dirtyQuestionIds.delete(qid);
    seededDefaultIds.delete(qid);
    const version = questionDraftVersions.get(qid) ?? 0;
    const domValues = readDomAnswerValues(qid, querySelector, querySelectorAll);
    const payload = buildAnswerPayload({
      state,
      qid,
      draft: draftQuestionValues.get(qid),
      domValues,
    });

    const req = apiClient
      .postAnswer(getSessionId(), payload)
      .then((res) => {
        if ((questionDraftVersions.get(qid) ?? 0) === version) {
          draftQuestionValues.delete(qid);
        }
        return res;
      })
      .finally(() => {
        inflightAnswerSaves.delete(req);
      });
    inflightAnswerSaves.add(req);
    return req;
  }

  function scheduleSave(qid) {
    if (getReadOnly()) return;
    dirtyQuestionIds.add(qid);
    const existing = pendingAnswerTimers.get(qid);
    if (existing !== undefined) clearTimer(existing);
    const timer = setTimer(() => {
      pendingAnswerTimers.delete(qid);
      void saveNow(qid);
    }, delayMs);
    pendingAnswerTimers.set(qid, timer);
  }

  async function flushAll() {
    if (!getState() || getReadOnly()) return;
    const ids = new Set([
      ...pendingAnswerTimers.keys(),
      ...dirtyQuestionIds,
      ...seededDefaultIds,
    ]);
    for (const qid of ids) {
      void saveNow(qid);
    }
    if (inflightAnswerSaves.size > 0) {
      await Promise.all([...inflightAnswerSaves]);
    }
  }

  return {
    draftQuestionValues,
    clear,
    markSeeded,
    unmarkSeeded,
    recordDraft,
    saveNow,
    scheduleSave,
    flushAll,
  };
}
