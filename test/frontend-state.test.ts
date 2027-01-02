import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDiffComposer,
  buildPinComposer,
  buildPlanComposer,
  buildWalkthroughComposer,
} from "../public/actions.js";
import {
  buildAnswerPayload,
  buildAuthHeaders,
  buildExportUrl,
  buildSessionUrl,
  createApiClient,
  sessionApiBase,
} from "../public/api.js";
import {
  applyDraftSnapshot,
  computeDraftSnapshot,
  createAnswerSaver,
  renderComposer,
} from "../public/drafts.js";
import {
  computeSliderFromPointer,
  createLiveFrameController,
  isValidReadyMessage,
  shouldShowHandshakeNotice,
} from "../public/liveFrame.js";
import { reduceSseEvent } from "../public/sse.js";
import {
  buildDiffRangeComposer,
  buildRenderContext,
  computeDefaultDiffScope,
  computeDomPinNumbers,
  computeSettledDefaults,
  createInitialUiState,
  getApproveConfirmationMessage,
  getPhaseTag,
  isReadOnly,
  isRowInDiffRange,
  parseEvidenceDiffRef,
  pickInitialTab,
  resetUiStateForSessionSwitch,
  stepCursor,
} from "../public/state.js";
import {
  formatDocumentTitle,
  formatRoundOptionText,
  formatSessionOptionText,
} from "../public/views.js";

describe("public/state.js", () => {
  it("computes readOnly state for historical snapshots and non-latest rounds", () => {
    assert.equal(isReadOnly(null, null), false);
    assert.equal(isReadOnly({ isHistorical: true, rounds: [{ roundNumber: 2 }] }, null), true);
    assert.equal(isReadOnly({ isHistorical: false, rounds: [{ roundNumber: 1 }, { roundNumber: 2 }] }, 1), true);
    assert.equal(isReadOnly({ isHistorical: false, rounds: [{ roundNumber: 1 }, { roundNumber: 2 }] }, 2), false);
    assert.equal(isReadOnly({ isHistorical: false, rounds: [{ roundNumber: 1 }, { roundNumber: 2 }] }, null), false);
  });

  it("computes default diff scope and resets user choice when round changes", () => {
    const r2Delta = { roundNumber: 2, deltaFromPrevious: { fromRound: 1 } };
    assert.deepEqual(
      computeDefaultDiffScope(r2Delta, { lastSeenRound: null, diffScope: "all", diffScopeUserChosen: false }),
      { lastSeenRound: 2, diffScope: "delta", diffScopeUserChosen: false },
    );
    // Respects explicit user choice within the same round
    assert.deepEqual(
      computeDefaultDiffScope(r2Delta, { lastSeenRound: 2, diffScope: "all", diffScopeUserChosen: true }),
      { lastSeenRound: 2, diffScope: "all", diffScopeUserChosen: true },
    );
    // Resets user choice when advancing to round 3
    const r3Delta = { roundNumber: 3, deltaFromPrevious: { fromRound: 2 } };
    assert.deepEqual(
      computeDefaultDiffScope(r3Delta, { lastSeenRound: 2, diffScope: "all", diffScopeUserChosen: true }),
      { lastSeenRound: 3, diffScope: "delta", diffScopeUserChosen: false },
    );
    // Round 1 without delta stays "all"
    assert.deepEqual(
      computeDefaultDiffScope({ roundNumber: 1, deltaFromPrevious: null }, {}),
      { lastSeenRound: 1, diffScope: "all", diffScopeUserChosen: false },
    );
  });

  it("picks initial tab, seeds settled defaults only when editable, and steps cursors safely", () => {
    assert.equal(pickInitialTab({ summary: { source: "agent" }, visual: { appUrl: "http://localhost:3000" } }), "walkthrough");
    assert.equal(pickInitialTab({ summary: { source: "derived" }, visual: { appUrl: "http://localhost:3000" } }), "visual");
    assert.equal(pickInitialTab({ summary: { source: "derived" }, planPath: "plan.md" }), "plan");
    assert.equal(pickInitialTab({ summary: { source: "derived" } }), "walkthrough");

    const state = {
      isHistorical: false,
      rounds: [{ roundNumber: 1 }],
      questions: [
        { id: "Q1", settled: true, defaultSelected: ["Opt A"] },
        { id: "Q2", settled: true, defaultSelected: ["Already answered"] },
        { id: "Q3", settled: false, defaultSelected: ["Not settled"] },
        { id: "Q4", settled: true, defaultSelected: [] },
      ],
      answers: { Q2: { questionId: "Q2", selected: ["Custom"] } },
    };
    const seeded = computeSettledDefaults(state, null, "2027-01-01T00:00:00.000Z");
    assert.deepEqual(seeded, [
      {
        questionId: "Q1",
        answer: { questionId: "Q1", selected: ["Opt A"], updatedAt: "2027-01-01T00:00:00.000Z" },
      },
    ]);
    assert.deepEqual(computeSettledDefaults({ ...state, isHistorical: true }, null), []);

    assert.equal(stepCursor(-1, 0, 1), -1);
    assert.equal(stepCursor(-1, 3, 1), 0);
    assert.equal(stepCursor(2, 3, 1), 0);
    assert.equal(stepCursor(0, 3, -1), 2);
  });

  it("formats approval warning, phase tag, render context, and session-switch reset", () => {
    assert.equal(getApproveConfirmationMessage({ annotations: [], questions: [], answers: {} }), null);
    assert.equal(
      getApproveConfirmationMessage({
        annotations: [{ status: "open" }, { status: "reopened" }, { status: "accepted" }],
        questions: [{ id: "Q1", settled: false }, { id: "Q2", settled: true }],
        answers: {},
      }),
      "Approve anyway? There are still 2 open/re-opened annotation(s) and 1 unanswered plan question(s).",
    );
    assert.equal(getPhaseTag("reviewing"), "Waiting");
    assert.equal(getPhaseTag("working"), "Working");
    assert.equal(getPhaseTag("approved"), "Approved");
    assert.equal(getPhaseTag("dismissed"), "Dismissed");

    const ui = createInitialUiState({ sessionId: "s1", token: "t1" });
    ui.viewingRound = 1;
    ui.activeComposer = { surface: "diff" };
    ui.showOutput = true;
    ui.diffScope = "delta";
    ui.diffScopeUserChosen = true;
    ui.lastSeenRound = 2;
    ui.trayFilter = "open";
    ui.didAutoSelect = true;
    ui.annCursor = 2;
    ui.fileCursor = 1;

    const ctx = buildRenderContext(ui, { isHistorical: false, rounds: [{ roundNumber: 2 }] }, () => "", true);
    assert.equal(ctx.isReadOnly, true);
    assert.equal(ctx.iframeTimedOut, true);

    resetUiStateForSessionSwitch(ui);
    assert.equal(ui.viewingRound, null);
    assert.equal(ui.activeComposer, null);
    assert.equal(ui.showOutput, false);
    assert.equal(ui.diffScope, "all");
    assert.equal(ui.diffScopeUserChosen, false);
    assert.equal(ui.lastSeenRound, null);
    assert.equal(ui.trayFilter, "all");
    assert.equal(ui.didAutoSelect, false);
    assert.equal(ui.annCursor, -1);
    assert.equal(ui.fileCursor, -1);
    assert.equal(ui.expandedDeltaFiles.size, 0);

    const pinNums = computeDomPinNumbers([
      { id: "d1", surface: "diff" },
      { id: "m1", surface: "dom" },
      { id: "p1", surface: "plan" },
      { id: "m2", surface: "dom" },
    ]);
    assert.equal(pinNums.get("m1"), 1);
    assert.equal(pinNums.get("m2"), 2);
    assert.equal(pinNums.has("d1"), false);

    assert.deepEqual(parseEvidenceDiffRef("src/app.ts:42"), { file: "src/app.ts", line: 42 });
    assert.deepEqual(parseEvidenceDiffRef("src/app.ts:10-20"), { file: "src/app.ts", line: 10 });
    assert.deepEqual(parseEvidenceDiffRef("src/app.ts"), { file: "src/app.ts", line: null });
    assert.equal(parseEvidenceDiffRef("  "), null);

    const sampleFile = {
      path: "src/app.ts",
      lines: [
        { kind: "hunk", text: "@@ -1,2 +1,3 @@" },
        { kind: "del", oldLine: 1, text: "const oldA = 1;" },
        { kind: "del", oldLine: 2, text: "const oldB = 2;" },
        { kind: "add", newLine: 1, text: "const newA = 1;" },
        { kind: "add", newLine: 2, text: "const newB = 2;" },
        { kind: "add", newLine: 3, text: "const newC = 3;" },
      ],
    };

    // Single line collapses to line N with no diffLineEnd
    const single = buildDiffRangeComposer(sampleFile, 3, 3);
    assert.equal(single.anchor, "line 1");
    assert.equal(single.diffLineStart, 1);
    assert.equal(single.diffLineEnd, undefined);
    assert.equal(single.side, "new");

    // Reverse range (5 -> 3) computes lines 1-3 and anchors at row 5
    const multi = buildDiffRangeComposer(sampleFile, 5, 3);
    assert.equal(multi.anchor, "lines 1-3");
    assert.equal(multi.diffLineStart, 1);
    assert.equal(multi.diffLineEnd, 3);
    assert.equal(multi.side, "new");
    assert.equal(multi.rangeStartIdx, 3);
    assert.equal(multi.rangeEndIdx, 5);
    assert.equal(multi.rangeAnchorRowIdx, 5);
    assert.match(multi.diffLineText, /newA[\s\S]*newB[\s\S]*newC/);

    // All-deletion range uses side "old"
    const delRange = buildDiffRangeComposer(sampleFile, 1, 2);
    assert.equal(delRange.side, "old");
    assert.equal(delRange.anchor, "lines 1-2");
    assert.equal(delRange.diffLineStart, 1);
    assert.equal(delRange.diffLineEnd, 2);

    // Mixed del + add range uses side "new" and ignores hunk row
    const mixed = buildDiffRangeComposer(sampleFile, 0, 4);
    assert.equal(mixed.side, "new");
    assert.equal(mixed.diffLineStart, 1);
    assert.equal(mixed.diffLineEnd, 2);

    assert.equal(isRowInDiffRange(multi, "src/app.ts", 4), true);
    assert.equal(isRowInDiffRange(multi, "src/app.ts", 2), false);
    assert.equal(isRowInDiffRange(multi, "other.ts", 4), false);
  });
});

describe("public/api.js", () => {
  it("builds encoded URLs, auth headers, and answer payloads across single/multi/text", () => {
    assert.equal(sessionApiBase("repo/a b"), "/api/sessions/repo%2Fa%20b");
    assert.equal(buildSessionUrl("s1", 2), "/api/sessions/s1?round=2");
    assert.equal(buildSessionUrl("s1", null), "/api/sessions/s1");
    assert.equal(buildExportUrl("s1", "json"), "/api/sessions/s1/export?format=json");
    assert.deepEqual(buildAuthHeaders("tok", { "x-extra": "1" }), {
      "content-type": "application/json",
      "x-baton-token": "tok",
      "x-extra": "1",
    });

    const state = {
      questions: [
        { id: "Q1", kind: "multi", defaultSelected: ["A"] },
        { id: "Q2", kind: "single" },
        { id: "Q3", kind: "text" },
      ],
      answers: { Q3: { selected: [], text: "prev", note: "prev-note" } },
    };

    assert.deepEqual(
      buildAnswerPayload({
        state,
        qid: "Q1",
        domValues: { choiceCount: 2, checkedValues: ["A", "B"], hasNoteEl: true, noteValue: "n", hasTextEl: false },
      }),
      { questionId: "Q1", selected: ["A", "B"], note: "n" },
    );
    assert.deepEqual(
      buildAnswerPayload({
        state,
        qid: "Q2",
        domValues: { choiceCount: 2, checkedValues: ["X", "Y"], hasNoteEl: false, noteValue: "", hasTextEl: false },
      }),
      { questionId: "Q2", selected: ["X"], note: "" },
    );
    assert.deepEqual(
      buildAnswerPayload({
        state,
        qid: "Q3",
        draft: { text: "draft-text", note: "draft-note" },
        domValues: { choiceCount: 0, checkedValues: [], hasNoteEl: false, noteValue: "", hasTextEl: false },
      }),
      { questionId: "Q3", selected: [], text: "draft-text", note: "draft-note" },
    );
  });

  it("sends authenticated requests and surfaces error responses", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createApiClient({
      authToken: "secret",
      fetchImpl: async (url: string, init: RequestInit = {}) => {
        calls.push({ url, init });
        if (url.endsWith("/fail")) {
          return new Response("boom", { status: 500 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const res = await client.postAnswer("s/1", { questionId: "Q1", selected: [] });
    assert.deepEqual(res, { ok: true });
    assert.equal(calls[0].url, "/api/sessions/s%2F1/answers");
    assert.equal((calls[0].init.headers as Record<string, string>)["x-baton-token"], "secret");
    await assert.rejects(() => client.request("/fail"), /boom/);
  });
});

describe("public/drafts.js", () => {
  it("escapes composer markup and round-trips composer + question draft focus/selection", () => {
    const html = renderComposer({ surface: "diff", target: "a.ts", anchor: `<script>alert(1)</script>` });
    assert.equal(/<script>/i.test(html), false);
    assert.match(html, /&lt;script&gt;/);

    const makeInput = (value: string, dataset: Record<string, string> = {}) => {
      let focused = false;
      let range: [number, number] | null = null;
      return {
        value,
        dataset,
        selectionStart: 2,
        selectionEnd: 5,
        focus: () => { focused = true; },
        setSelectionRange: (s: number, e: number) => { range = [s, e]; },
        isFocused: () => focused,
        getRange: () => range,
      };
    };

    const composerBefore = makeInput("hello world");
    const qNoteBefore = makeInput("note draft", { questionNote: "Q1" });
    const drafts = new Map<string, { text?: string; note?: string }>([["Q1", { note: "old" }]]);

    const snap = computeDraftSnapshot({
      activeElement: qNoteBefore,
      composerEl: composerBefore,
      draftQuestionValues: drafts,
      querySelector: (sel) => (sel === '[data-question-note="Q1"]' ? qNoteBefore : null),
    });
    assert.equal(drafts.get("Q1")?.note, "note draft");
    assert.equal(snap.composer?.value, "hello world");
    assert.equal(snap.composer?.focused, false);

    const composerAfter = makeInput("");
    const qNoteAfter = makeInput("");
    applyDraftSnapshot(snap, {
      draftQuestionValues: drafts,
      getElementById: (id) => (id === "composer-text" ? composerAfter : null),
      querySelector: (sel) => (sel === '[data-question-note="Q1"]' ? qNoteAfter : null),
    });
    assert.equal(composerAfter.value, "hello world");
    assert.equal(composerAfter.isFocused(), false);
    assert.equal(qNoteAfter.value, "note draft");
    assert.equal(qNoteAfter.isFocused(), true);
    assert.deepEqual(qNoteAfter.getRange(), [2, 5]);
  });

  it("preserves newer draft values during in-flight save races and flushes seeded defaults", async () => {
    const timers: Array<{ id: number; fn: () => void }> = [];
    let nextId = 1;
    const resolvers: Array<() => void> = [];
    const sent: Array<Record<string, unknown>> = [];

    const state = {
      questions: [{ id: "Q1", kind: "text" }, { id: "Q2", kind: "single", defaultSelected: ["Yes"] }],
      answers: {},
    };
    let readOnly = false;

    const saver = createAnswerSaver({
      getState: () => state,
      getReadOnly: () => readOnly,
      getSessionId: () => "sess",
      apiClient: {
        postAnswer: (_sid: string, payload: Record<string, unknown>) => {
          sent.push(payload);
          return new Promise((resolve) => {
            resolvers.push(() => resolve({ ok: true }));
          });
        },
      },
      delayMs: 400,
      querySelector: () => null,
      querySelectorAll: () => [],
      setTimer: (fn: () => void) => {
        const id = nextId++;
        timers.push({ id, fn });
        return id;
      },
      clearTimer: (id: number) => {
        const idx = timers.findIndex((t) => t.id === id);
        if (idx !== -1) timers.splice(idx, 1);
      },
    });

    // User types v1, triggers saveNow, then types v2 BEFORE v1 resolves.
    saver.recordDraft("Q1", "text", "v1");
    saver.scheduleSave("Q1");
    assert.equal(timers.length, 1);

    const p1 = saver.saveNow("Q1");
    assert.equal(timers.length, 0, "saveNow must cancel pending debounce timer");
    assert.equal(sent[0].text, "v1");

    saver.recordDraft("Q1", "text", "v2");
    resolvers.shift()!();
    await p1;
    assert.equal(saver.draftQuestionValues.get("Q1")?.text, "v2", "stale save must not clear newer draft");

    // Matching-version save clears the draft entry.
    const p2 = saver.saveNow("Q1");
    assert.equal(sent[1].text, "v2");
    resolvers.shift()!();
    await p2;
    assert.equal(saver.draftQuestionValues.has("Q1"), false);

    // flushAll saves seeded defaults too.
    saver.markSeeded("Q2");
    const flushPromise = saver.flushAll();
    assert.equal(sent.length, 3);
    assert.equal(sent[2].questionId, "Q2");
    resolvers.shift()!();
    await flushPromise;

    // readOnly blocks scheduling and saving
    readOnly = true;
    saver.scheduleSave("Q1");
    assert.equal(timers.length, 0);
    await saver.saveNow("Q1");
    assert.equal(sent.length, 3);
  });
});

describe("public/liveFrame.js", () => {
  it("validates baton:ready origin/source, computes slider clamp, and manages handshake timer", () => {
    const iframeWin = { tag: "iframe" };
    assert.equal(
      isValidReadyMessage({
        eventData: { type: "baton:ready" },
        eventSource: iframeWin,
        eventOrigin: "http://127.0.0.1:41234",
        iframeContentWindow: iframeWin,
        proxyUrl: "http://127.0.0.1:41234/app",
      }),
      true,
    );
    assert.equal(
      isValidReadyMessage({
        eventData: { type: "baton:ready" },
        eventSource: { tag: "other" },
        eventOrigin: "http://127.0.0.1:41234",
        iframeContentWindow: iframeWin,
        proxyUrl: "http://127.0.0.1:41234/app",
      }),
      false,
    );
    assert.equal(
      isValidReadyMessage({
        eventData: { type: "baton:ready" },
        eventSource: iframeWin,
        eventOrigin: "https://evil.example",
        iframeContentWindow: iframeWin,
        proxyUrl: "http://127.0.0.1:41234/app",
      }),
      false,
    );

    assert.equal(computeSliderFromPointer(10, { left: 0, width: 0 }), null);
    assert.deepEqual(computeSliderFromPointer(-50, { left: 0, width: 200 }), { leftPct: 0, sliderPct: 100 });
    assert.deepEqual(computeSliderFromPointer(150, { left: 0, width: 200 }), { leftPct: 75, sliderPct: 25 });

    const proxyUrl = "http://127.0.0.1:41234";
    assert.equal(
      shouldShowHandshakeNotice({
        state: { visual: { appUrl: "http://localhost:3000", proxyUrl } },
        liveMode: "iframe",
        iframeTimedOut: true,
        readyUrls: new Set(),
      }),
      true,
    );
    assert.equal(
      shouldShowHandshakeNotice({
        state: { visual: { appUrl: "http://localhost:3000", proxyUrl } },
        liveMode: "iframe",
        iframeTimedOut: true,
        readyUrls: new Set([proxyUrl]),
      }),
      false,
    );

    const noticeEl = { hidden: true };
    const iframeEl = { contentWindow: iframeWin, src: "", dataset: { mountedProxyUrl: proxyUrl } };
    let pendingTimer: (() => void) | null = null;
    const ctrl = createLiveFrameController({
      getState: () => ({ visual: { appUrl: "http://localhost:3000", proxyUrl } }),
      getLiveMode: () => "iframe",
      getNoticeEl: () => noticeEl,
      getIframeEl: () => iframeEl,
      setTimer: (fn: () => void) => { pendingTimer = fn; return 1; },
      clearTimer: () => { pendingTimer = null; },
    });

    ctrl.syncMountedProxy(proxyUrl, true);
    assert.ok(pendingTimer);
    pendingTimer!();
    assert.equal(ctrl.isTimedOut(), true);
    assert.equal(noticeEl.hidden, false);

    assert.equal(
      ctrl.handleWindowMessage({
        data: { type: "baton:ready" },
        source: iframeWin,
        origin: proxyUrl,
      }),
      true,
    );
    assert.equal(ctrl.isTimedOut(), false);
    assert.equal(noticeEl.hidden, true);

    ctrl.reload();
    assert.equal(iframeEl.src, proxyUrl);
    assert.ok(pendingTimer, "reload must clear ready state and reschedule handshake check");
  });
});

describe("public/sse.js, public/actions.js, public/views.js", () => {
  it("reduces SSE events cleanly without mutating prior state", () => {
    const base = {
      roundNumber: 1,
      phase: "reviewing",
      annotations: [{ id: "a1", status: "open", comment: "old" }],
      resolutions: { a1: { annotationId: "a1", verdict: "fixed" } },
      answers: {},
    };

    // Ignore live snapshot while viewing historical round
    const ignored = reduceSseEvent(base, { type: "snapshot", session: { ...base, roundNumber: 2 } }, { viewingRound: 1 });
    assert.equal(ignored.state, base);
    assert.equal(ignored.effects.render, "none");

    // Reset clears pending answers and notes
    const resetRes = reduceSseEvent(base, { type: "reset", session: { ...base, annotations: [] } });
    assert.equal(resetRes.effects.clearPending, true);
    assert.equal(resetRes.effects.clearNotes, true);

    // Dedupes annotation_added
    const dup = reduceSseEvent(base, { type: "annotation_added", annotation: { id: "a1" } });
    assert.equal(dup.state.annotations.length, 1);

    // Removes annotation and its resolution
    const removed = reduceSseEvent(base, { type: "annotation_removed", id: "a1" });
    assert.equal(removed.state.annotations.length, 0);
    assert.equal("a1" in removed.state.resolutions, false);
    assert.equal(base.annotations.length, 1, "original state must stay immutable");

    // Submitted triggers announcement
    const submitted = reduceSseEvent(base, {
      type: "submitted",
      phase: "working",
      decision: { roundNumber: 1, decision: "annotated" },
    });
    assert.equal(submitted.state.phase, "working");
    assert.equal(submitted.effects.announce, "Round 1 submitted: annotated");
    assert.equal(reduceSseEvent(base, { type: "closed" }).effects.closed, true);
  });

  it("builds composers and header labels accurately", () => {
    assert.deepEqual(buildPinComposer({ clientX: 50, clientY: 25, rect: { left: 0, top: 0, width: 200, height: 100 }, target: "Hero" }), {
      surface: "dom",
      target: "Hero",
      anchor: "pin (25%, 25%)",
      xPct: 25,
      yPct: 25,
      source: "webview",
    });
    assert.deepEqual(buildWalkthroughComposer({ walkthroughComment: "ch1", walkthroughLabel: "Auth" }), {
      surface: "walkthrough",
      target: "ch1",
      anchor: "Auth",
      source: "webview",
    });
    assert.deepEqual(buildPlanComposer(null, "Scope"), {
      surface: "plan",
      target: "plan",
      anchor: "section: Scope",
      source: "webview",
    });
    assert.deepEqual(
      buildDiffComposer({ diffTarget: "a.ts", diffAnchor: "line 3", diffSide: "new", diffLineNum: "3", diffLineText: "hi" }),
      {
        surface: "diff",
        target: "a.ts",
        anchor: "line 3",
        side: "new",
        diffLineStart: 3,
        diffLineText: "hi",
        source: "webview",
      },
    );

    assert.equal(formatDocumentTitle({ phase: "reviewing", sessionId: "demo" }), "[Waiting] baton — demo");
    assert.equal(formatSessionOptionText({ phase: "working", label: "repo", roundNumber: 2, openAnnotationCount: 3 }), "[working] repo · R2 (3 open)");
    assert.equal(formatRoundOptionText({ roundNumber: 2, decision: "annotated" }, true), "Round 2 (current) · annotated");
  });
});
