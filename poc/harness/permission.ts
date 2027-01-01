// Offline ACP v1 client. The caller supplies the pending requests for one prompt turn.
function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new Error("Invalid ACP permission request");
}

export function denyPending(sessionId: string, requests: unknown[], cancel = false) {
  if (!validId(sessionId)) invalid();
  const pending = new Map<string | number, string | undefined>();
  for (const request of requests) {
    if (!record(request) || request.jsonrpc !== "2.0" || request.method !== "session/request_permission") invalid();
    const { id, params } = request;
    if (!(validId(id) || (typeof id === "number" && Number.isSafeInteger(id))) || pending.has(id)) invalid();
    if (!record(params) || params.sessionId !== sessionId || !record(params.toolCall)
        || !validId(params.toolCall.toolCallId) || !Array.isArray(params.options)) invalid();

    const ids = new Set<string>();
    let reject: string | undefined;
    for (const option of params.options) {
      if (!record(option) || !validId(option.optionId) || ids.has(option.optionId)
          || typeof option.name !== "string" || typeof option.kind !== "string") invalid();
      ids.add(option.optionId);
      if (option.kind === "reject_once") reject ??= option.optionId;
    }
    // Never persist a choice on the user's behalf. Cancel the entire turn if
    // even one request has no one-time rejection option.
    if (!reject) cancel = true;
    pending.set(id, reject);
  }

  const replies = Array.from(pending, ([id, optionId]) => ({
    jsonrpc: "2.0", id, result: { outcome: cancel
      ? { outcome: "cancelled" }
      : { outcome: "selected", optionId } },
  }));
  return cancel
    ? [{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }, ...replies]
    : replies;
}
