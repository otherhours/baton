export function sessionApiBase(sessionId) {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

export function buildAuthHeaders(authToken, extraHeaders = {}) {
  return {
    "content-type": "application/json",
    ...(authToken ? { "x-baton-token": authToken } : {}),
    ...extraHeaders,
  };
}

export function buildSessionUrl(sessionId, viewingRound = null) {
  const base = sessionApiBase(sessionId);
  return viewingRound ? `${base}?round=${viewingRound}` : base;
}

export function buildExportUrl(sessionId, format = "md") {
  return `${sessionApiBase(sessionId)}/export?format=${encodeURIComponent(format)}`;
}

export function buildAnswerPayload({ state, qid, draft = undefined, domValues = null }) {
  const prev = state?.answers?.[qid];
  const q = state?.questions?.find((item) => item.id === qid);

  let selected = prev?.selected ?? (q?.defaultSelected ? [...q.defaultSelected] : []);
  if (domValues?.choiceCount > 0) {
    if (q?.kind === "multi") {
      selected = [...domValues.checkedValues];
    } else {
      selected = domValues.checkedValues.length > 0 ? [domValues.checkedValues[0]] : [];
    }
  }

  const note = domValues?.hasNoteEl ? domValues.noteValue : draft?.note ?? prev?.note ?? "";
  const text = domValues?.hasTextEl ? domValues.textValue : draft?.text ?? prev?.text;

  return {
    questionId: qid,
    selected,
    ...(text !== undefined ? { text } : {}),
    note,
  };
}

export function createApiClient({ authToken = "", fetchImpl = globalThis.fetch } = {}) {
  async function request(path, options = {}) {
    const headers = buildAuthHeaders(authToken, options.headers ?? {});
    const res = await fetchImpl(path, { ...options, headers });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(text || `HTTP ${res.status}`);
    }
    return res.json();
  }

  return {
    request,
    getSession(sessionId, viewingRound = null) {
      return request(buildSessionUrl(sessionId, viewingRound));
    },
    postAnnotation(sessionId, body) {
      return request(`${sessionApiBase(sessionId)}/annotations`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    patchAnnotation(sessionId, id, body) {
      return request(`${sessionApiBase(sessionId)}/annotations/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
    },
    deleteAnnotation(sessionId, id) {
      return request(`${sessionApiBase(sessionId)}/annotations/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    },
    postAnswer(sessionId, payload) {
      return request(`${sessionApiBase(sessionId)}/answers`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },
    postFocus(sessionId, body) {
      return request(`${sessionApiBase(sessionId)}/focus`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    postSubmit(sessionId, body) {
      return request(`${sessionApiBase(sessionId)}/submit`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    postReset(sessionId) {
      return request(`${sessionApiBase(sessionId)}/reset`, { method: "POST" });
    },
    closeSession(sessionId) {
      return request(`${sessionApiBase(sessionId)}/close`, { method: "POST" });
    },
    listSessions() {
      return request("/api/sessions");
    },
    shutdown() {
      return request("/api/shutdown", { method: "POST" });
    },
  };
}
