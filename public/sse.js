export function reduceSseEvent(currentState, evt, { viewingRound = null } = {}) {
  if (!evt || !evt.type) {
    return { state: currentState, effects: { render: "none" } };
  }

  if (
    evt.type === "snapshot" ||
    evt.type === "reset" ||
    evt.type === "session_updated" ||
    evt.type === "round_updated"
  ) {
    if (viewingRound !== null && evt.type === "snapshot") {
      return { state: currentState, effects: { render: "none" } };
    }
    const nextState = evt.session;
    const isUpdate = evt.type === "session_updated" || evt.type === "round_updated";
    return {
      state: nextState,
      effects: {
        render: "all",
        viewingRound: null,
        clearPending: evt.type === "reset",
        clearNotes: evt.type === "reset",
        clearNotesIfEmpty: isUpdate,
        hideOutput: isUpdate,
        clearComposer: isUpdate,
        liveMode: nextState?.visual?.liveMode ?? null,
        syncDiffScope: true,
        seedDefaults: true,
        autoSelectTabIfNeeded: true,
      },
    };
  }

  if (evt.type === "annotation_added") {
    if (!currentState) return { state: currentState, effects: { render: "none" } };
    const exists = currentState.annotations.some((a) => a.id === evt.annotation.id);
    const annotations = exists
      ? currentState.annotations
      : [...currentState.annotations, evt.annotation];
    return {
      state: { ...currentState, annotations },
      effects: { render: "all" },
    };
  }

  if (evt.type === "annotation_updated") {
    if (!currentState) return { state: currentState, effects: { render: "none" } };
    const annotations = currentState.annotations.map((a) =>
      a.id === evt.annotation.id ? evt.annotation : a,
    );
    return {
      state: { ...currentState, annotations },
      effects: { render: "all" },
    };
  }

  if (evt.type === "annotation_removed") {
    if (!currentState) return { state: currentState, effects: { render: "none" } };
    const annotations = currentState.annotations.filter((a) => a.id !== evt.id);
    const resolutions = { ...(currentState.resolutions ?? {}) };
    delete resolutions[evt.id];
    return {
      state: { ...currentState, annotations, resolutions },
      effects: { render: "all" },
    };
  }

  if (evt.type === "resolution_updated") {
    if (!currentState) return { state: currentState, effects: { render: "none" } };
    const resolutions = {
      ...(currentState.resolutions ?? {}),
      [evt.resolution.annotationId]: evt.resolution,
    };
    const annotations = evt.annotation
      ? currentState.annotations.map((a) => (a.id === evt.annotation.id ? evt.annotation : a))
      : currentState.annotations;
    return {
      state: { ...currentState, annotations, resolutions },
      effects: { render: "all" },
    };
  }

  if (evt.type === "answer_updated") {
    if (!currentState) return { state: currentState, effects: { render: "none" } };
    const answers = {
      ...(currentState.answers ?? {}),
      [evt.answer.questionId]: evt.answer,
    };
    return {
      state: { ...currentState, answers },
      effects: {
        render: "planAndTray",
        deleteSeededId: evt.answer.questionId,
      },
    };
  }

  if (evt.type === "focus_annotation") {
    const ann = currentState?.annotations?.find((a) => a.id === evt.id) ?? null;
    return {
      state: currentState,
      effects: {
        render: "none",
        focusAnnotation: ann,
      },
    };
  }

  if (evt.type === "submitted") {
    if (!currentState) return { state: currentState, effects: { render: "none" } };
    const delivered = evt.agentListening !== false;
    return {
      state: {
        ...currentState,
        lastDecision: evt.decision,
        phase: evt.phase ?? currentState.phase,
        lastSubmittedToAgent: evt.agentListening,
      },
      effects: {
        render: "trayAndHeader",
        announce:
          evt.decision.decision === "annotated" && !delivered
            ? `Round ${evt.decision.roundNumber} feedback saved. No agent is listening.`
            : `Round ${evt.decision.roundNumber} submitted: ${evt.decision.decision}`,
      },
    };
  }

  if (evt.type === "waiter_changed") {
    if (!currentState) return { state: currentState, effects: { render: "none" } };
    return {
      state: { ...currentState, agentListening: Boolean(evt.agentListening) },
      effects: { render: "trayAndHeader" },
    };
  }

  if (evt.type === "sessions_changed") {
    if (!currentState) return { state: currentState, effects: { render: "none" } };
    return {
      state: { ...currentState, activeSessions: evt.activeSessions },
      effects: { render: "header" },
    };
  }

  if (evt.type === "closed") {
    return {
      state: currentState,
      effects: { render: "none", closed: true },
    };
  }

  return { state: currentState, effects: { render: "none" } };
}

export function createSseController({
  getEventsUrl,
  onEvent,
  onOpen,
  onError,
  EventSourceImpl = globalThis.EventSource,
}) {
  let eventSource = null;

  function close() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  }

  function connect() {
    close();
    const es = new EventSourceImpl(getEventsUrl());
    eventSource = es;
    es.onopen = () => onOpen?.();
    es.onerror = () => onError?.();
    es.onmessage = (msg) => {
      const evt = JSON.parse(msg.data);
      onEvent?.(evt, es);
    };
    return es;
  }

  return { connect, close };
}
