// Reusable Cloudflare Durable Object WebSocket Hibernation transport helper.
// Designed to be composed by the unified Canvas Board Durable Object in Phase 2.
// Uses Web/Workers standard APIs only and holds no timers so the DO can hibernate.

import {
  MAX_AUTO_RESPONSE_CHARS,
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_CODES,
  assertNoPersistedPreview,
  authorizeAction,
  boardTagForKey,
  checkAttachmentByteLimit,
  checkPayloadByteLimit,
  isValidSinceSeq,
  matchesBoardScope,
  normalizeBoardScope,
  normalizeRole,
  safeCloseArgs,
  sessionTagForId,
  validateClientMessage,
  validateHibernationTags,
} from "./guards.js";
import { DEFAULT_MAX_REPLAY_EVENTS, createReplayLog } from "./replay.js";

export const DEFAULT_PING_MESSAGE = "ping";
export const DEFAULT_PONG_MESSAGE = "pong";

const textDecoder = new TextDecoder();

function makeInstanceId() {
  if (typeof crypto?.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function safeSend(ws, data) {
  try {
    ws.send(typeof data === "string" ? data : JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

function safeClose(ws, code, reason) {
  try {
    const args = safeCloseArgs(code, reason);
    ws.close(...args);
  } catch {
    // Ignore close errors on already-closed sockets.
  }
}

function decodeRawMessage(rawMessage) {
  if (typeof rawMessage === "string") return rawMessage;
  if (rawMessage instanceof ArrayBuffer) return textDecoder.decode(rawMessage);
  if (ArrayBuffer.isView(rawMessage)) return textDecoder.decode(rawMessage);
  return null;
}

/**
 * Configures Cloudflare Durable Object Hibernation auto-response for static
 * application-level ping/pong so keepalives do not wake a hibernating DO.
 */
export function configureHibernationAutoResponse(
  ctx,
  {
    request = DEFAULT_PING_MESSAGE,
    response = DEFAULT_PONG_MESSAGE,
    PairCtor = globalThis.WebSocketRequestResponsePair,
  } = {},
) {
  if (typeof request !== "string" || !request || request.length > MAX_AUTO_RESPONSE_CHARS ||
      typeof response !== "string" || !response || response.length > MAX_AUTO_RESPONSE_CHARS) {
    throw new Error("INVALID_AUTO_RESPONSE_PAIR");
  }
  if (typeof ctx?.setWebSocketAutoResponse !== "function" || typeof PairCtor !== "function") {
    return false;
  }
  ctx.setWebSocketAutoResponse(new PairCtor(request, response));
  return true;
}

export function createBoardSocketTransport({
  ctx,
  sql,
  boardScope,
  recheckAccess,
  applyMutation,
  getSnapshot,
  maxPayloadBytes = MAX_WS_PAYLOAD_BYTES,
  maxReplayEvents = DEFAULT_MAX_REPLAY_EVENTS,
  authRecheckIntervalMs = 0,
  pingMessage = DEFAULT_PING_MESSAGE,
  pongMessage = DEFAULT_PONG_MESSAGE,
  now = Date.now,
}) {
  if (!ctx || typeof ctx.acceptWebSocket !== "function" || typeof ctx.getWebSockets !== "function") {
    throw new Error("INVALID_HIBERNATION_CTX");
  }
  if (typeof recheckAccess !== "function") {
    throw new Error("MISSING_RECHECK_ACCESS");
  }
  if (typeof applyMutation !== "function") {
    throw new Error("MISSING_APPLY_MUTATION");
  }
  if (typeof getSnapshot !== "function") {
    throw new Error("MISSING_GET_SNAPSHOT");
  }

  const scope = normalizeBoardScope(boardScope);
  const replayLog = createReplayLog(sql, { maxEvents: maxReplayEvents, now });
  const instanceId = makeInstanceId();
  const bootedAt = now();
  let cachedBoardTag = null;

  configureHibernationAutoResponse(ctx, { request: pingMessage, response: pongMessage });

  async function getBoardTag() {
    if (!cachedBoardTag) {
      cachedBoardTag = await boardTagForKey(scope.boardKey);
    }
    return cachedBoardTag;
  }

  function runtimeMeta() {
    return { instanceId, bootedAt };
  }

  async function scopedSockets() {
    const tag = await getBoardTag();
    const list = ctx.getWebSockets(tag) ?? [];
    const matched = [];
    for (const ws of list) {
      let attachment = null;
      try {
        attachment = ws.deserializeAttachment?.() ?? null;
      } catch {
        attachment = null;
      }
      if (attachment && matchesBoardScope(attachment, scope)) {
        matched.push({ ws, attachment });
      }
    }
    return matched;
  }

  async function collectPeople(excludeWs = null) {
    const sockets = await scopedSockets();
    const seenActors = new Set();
    const people = [];
    for (const { ws, attachment } of sockets) {
      if (excludeWs && ws === excludeWs) continue;
      if (ws.readyState !== undefined && ws.readyState !== 1) continue;
      const key = attachment.actorId ?? attachment.sessionId;
      if (seenActors.has(key)) continue;
      seenActors.add(key);
      people.push({
        actorId: attachment.actorId,
        label: attachment.label,
        role: attachment.role,
      });
    }
    return people;
  }

  async function broadcastToBoard(payload, { excludeWs = null } = {}) {
    const sockets = await scopedSockets();
    const encoded = JSON.stringify(payload);
    let sent = 0;
    for (const { ws } of sockets) {
      if (excludeWs && ws === excludeWs) continue;
      if (ws.readyState !== undefined && ws.readyState !== 1) continue;
      if (safeSend(ws, encoded)) sent++;
    }
    return sent;
  }

  async function buildSnapshotFrame(attachment, reason, latestSeq) {
    const snapshot = await getSnapshot(attachment);
    if (!snapshot || typeof snapshot !== "object") {
      throw new Error("INVALID_SNAPSHOT");
    }
    assertNoPersistedPreview(snapshot);
    const people = await collectPeople();
    return {
      type: "snapshot",
      reason,
      seq: latestSeq,
      boardId: scope.boardId,
      ...(snapshot.boardVersion !== undefined && { boardVersion: snapshot.boardVersion }),
      cards: Array.isArray(snapshot.cards) ? snapshot.cards : [],
      people,
      role: attachment.role,
      runtime: runtimeMeta(),
    };
  }

  async function acceptConnection({
    serverSocket,
    sessionId,
    actorId,
    label = "Collaborator",
    reconnect = false,
    sinceSeq = undefined,
  }) {
    if (!serverSocket || typeof serverSocket.serializeAttachment !== "function") {
      throw new Error("INVALID_SERVER_SOCKET");
    }
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256) {
      return { ok: false, status: 400, code: "INVALID_SESSION_ID" };
    }
    if (typeof actorId !== "string" || !actorId.trim() || actorId.length > 256) {
      return { ok: false, status: 400, code: "INVALID_ACTOR_ID" };
    }
    if (sinceSeq !== undefined && !isValidSinceSeq(sinceSeq)) {
      return { ok: false, status: 400, code: "INVALID_SINCE_SEQ" };
    }

    const authCandidate = {
      storeId: scope.storeId,
      boardId: scope.boardId,
      projectId: scope.projectId,
      boardKey: scope.boardKey,
      sessionId,
      actorId,
    };

    let authResult;
    try {
      authResult = await recheckAccess(authCandidate, { action: "connect", now: now() });
    } catch {
      return { ok: false, status: 503, code: "UPSTREAM_UNAVAILABLE", retryable: true };
    }
    if (!authResult?.ok) {
      if (authResult?.retryable) {
        return { ok: false, status: 503, code: authResult.code ?? "UPSTREAM_UNAVAILABLE", retryable: true };
      }
      return { ok: false, status: 403, code: authResult?.code ?? "ACCESS_REVOKED", retryable: false };
    }
    const role = normalizeRole(authResult.role);
    if (!role) {
      return { ok: false, status: 403, code: "INVALID_ROLE", retryable: false };
    }

    const peerLabel = typeof label === "string" && label.trim() ? label.trim().slice(0, 48) : "Collaborator";
    const ts = now();
    const attachment = {
      v: 1,
      storeId: scope.storeId,
      boardId: scope.boardId,
      projectId: scope.projectId,
      boardKey: scope.boardKey,
      sessionId,
      actorId,
      label: peerLabel,
      role,
      connectedAt: ts,
      lastAuthCheckAt: ts,
    };

    const attachCheck = checkAttachmentByteLimit(attachment);
    if (!attachCheck.ok) {
      return { ok: false, status: 400, code: attachCheck.code };
    }

    const boardTag = await getBoardTag();
    const sessionTag = await sessionTagForId(sessionId);
    const tagCheck = validateHibernationTags([boardTag, sessionTag]);
    if (!tagCheck.ok) {
      return { ok: false, status: 500, code: tagCheck.code };
    }

    ctx.acceptWebSocket(serverSocket, tagCheck.tags);
    serverSocket.serializeAttachment(attachment);

    if (!reconnect) {
      // Initial open sends exactly one authoritative snapshot; no duplicate sync frame.
      const meta = replayLog.getMeta(scope.boardKey);
      const frame = await buildSnapshotFrame(attachment, "INITIAL", meta.latestSeq);
      safeSend(serverSocket, frame);
    } else if (sinceSeq !== undefined) {
      // Explicit reconnect with inline sinceSeq sends exactly one replay or snapshot.
      await sendReplayOrSnapshot(serverSocket, attachment, sinceSeq);
    }
    // When reconnect=true and sinceSeq is omitted, wait for client's single explicit
    // `{ type: "sync", sinceSeq }` message so initial open and reconnect never duplicate.

    const people = await collectPeople();
    await broadcastToBoard({ type: "presence", people }, { excludeWs: serverSocket });

    return { ok: true, status: 101, attachment };
  }

  async function sendReplayOrSnapshot(ws, attachment, sinceSeq) {
    const result = replayLog.readReplay({ boardKey: scope.boardKey, sinceSeq });
    if (result.mode === "replay") {
      const people = await collectPeople();
      safeSend(ws, {
        type: "replay",
        fromSeq: result.fromSeq,
        latestSeq: result.latestSeq,
        events: result.events,
        people,
        role: attachment.role,
        runtime: runtimeMeta(),
      });
      return { mode: "replay", count: result.events.length, latestSeq: result.latestSeq };
    }
    const frame = await buildSnapshotFrame(attachment, result.reason, result.latestSeq);
    safeSend(ws, frame);
    return { mode: "snapshot", reason: result.reason, latestSeq: result.latestSeq };
  }

  async function handleMessage(ws, rawMessage) {
    // 1. Exact UTF-8 byte guard BEFORE JSON.parse, writes, or broadcasts.
    const sizeCheck = checkPayloadByteLimit(rawMessage, maxPayloadBytes);
    if (!sizeCheck.ok) {
      safeSend(ws, {
        type: "error",
        code: sizeCheck.code,
        bytes: sizeCheck.bytes,
        maxBytes: sizeCheck.maxBytes,
      });
      return { handled: false, code: sizeCheck.code };
    }

    // 2. Fallback ping/pong for environments without runtime auto-response.
    if (rawMessage === pingMessage) {
      safeSend(ws, pongMessage);
      return { handled: true, type: "pong" };
    }

    const decoded = decodeRawMessage(rawMessage);
    if (decoded === null) {
      safeSend(ws, { type: "error", code: "INVALID_PAYLOAD_TYPE" });
      return { handled: false, code: "INVALID_PAYLOAD_TYPE" };
    }

    let parsed;
    try {
      parsed = JSON.parse(decoded);
    } catch {
      safeSend(ws, { type: "error", code: "INVALID_JSON" });
      return { handled: false, code: "INVALID_JSON" };
    }

    // 3. Validate attachment and enforce same-store / same-board isolation.
    let attachment = null;
    try {
      attachment = ws.deserializeAttachment?.() ?? null;
    } catch {
      attachment = null;
    }
    if (!attachment || !matchesBoardScope(attachment, scope)) {
      safeSend(ws, { type: "error", code: "BOARD_SCOPE_MISMATCH" });
      safeClose(ws, WS_CLOSE_CODES.BOARD_MISMATCH, "Board scope mismatch");
      return { handled: false, code: "BOARD_SCOPE_MISMATCH" };
    }

    // 4. Validate message schema and forbid persisted previews.
    const msgCheck = validateClientMessage(parsed);
    if (!msgCheck.ok) {
      safeSend(ws, { type: "error", code: msgCheck.code });
      return { handled: false, code: msgCheck.code };
    }
    const message = msgCheck.message;

    if (message.type === "ping") {
      safeSend(ws, { type: "pong", runtime: runtimeMeta() });
      return { handled: true, type: "pong" };
    }

    // 5. Recheck current permission and role BEFORE any durable write or broadcast.
    const ts = now();
    const isReadOnlyAction = message.type === "sync";
    const needsAuthRecheck = !isReadOnlyAction ||
      authRecheckIntervalMs <= 0 ||
      ts - (attachment.lastAuthCheckAt ?? 0) >= authRecheckIntervalMs;

    let effectiveAttachment = attachment;
    if (needsAuthRecheck) {
      let authResult;
      try {
        authResult = await recheckAccess(attachment, { action: message.type, now: ts });
      } catch {
        safeSend(ws, { type: "error", code: "UPSTREAM_UNAVAILABLE", retryable: true });
        return { handled: false, code: "UPSTREAM_UNAVAILABLE", retryable: true };
      }
      if (!authResult?.ok) {
        if (authResult?.retryable) {
          safeSend(ws, {
            type: "error",
            code: authResult.code ?? "UPSTREAM_UNAVAILABLE",
            retryable: true,
          });
          return { handled: false, code: "UPSTREAM_UNAVAILABLE", retryable: true };
        }
        safeSend(ws, { type: "error", code: authResult?.code ?? "ACCESS_REVOKED" });
        safeClose(ws, WS_CLOSE_CODES.ACCESS_REVOKED, "Access revoked");
        const people = await collectPeople(ws);
        await broadcastToBoard({ type: "presence", people }, { excludeWs: ws });
        return { handled: false, code: "ACCESS_REVOKED" };
      }
      const nextRole = normalizeRole(authResult.role);
      if (!nextRole) {
        safeSend(ws, { type: "error", code: "INVALID_ROLE" });
        safeClose(ws, WS_CLOSE_CODES.ACCESS_REVOKED, "Invalid role");
        return { handled: false, code: "INVALID_ROLE" };
      }
      effectiveAttachment = {
        ...attachment,
        role: nextRole,
        lastAuthCheckAt: ts,
      };
      const attachCheck = checkAttachmentByteLimit(effectiveAttachment);
      if (!attachCheck.ok) {
        safeSend(ws, { type: "error", code: attachCheck.code });
        return { handled: false, code: attachCheck.code };
      }
      ws.serializeAttachment(effectiveAttachment);
    }

    // 6. Enforce viewer read-only BEFORE writes AND broadcasts.
    const roleCheck = authorizeAction(effectiveAttachment.role, message.type);
    if (!roleCheck.ok) {
      safeSend(ws, {
        type: "error",
        code: roleCheck.code,
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
      });
      return { handled: false, code: roleCheck.code };
    }

    // 7. Dispatch authorized message.
    if (message.type === "sync") {
      const outcome = await sendReplayOrSnapshot(ws, effectiveAttachment, message.sinceSeq);
      return { handled: true, type: "sync", ...outcome };
    }

    if (message.type === "drag" || message.type === "drag_end") {
      // Ephemeral drag: zero SQLite writes, zero seq increment, broadcast only to peers.
      const frame = {
        type: message.type,
        cardId: message.cardId,
        ...(message.x !== undefined && { x: message.x, y: message.y }),
        actorId: effectiveAttachment.actorId,
        label: effectiveAttachment.label,
      };
      const delivered = await broadcastToBoard(frame, { excludeWs: ws });
      return { handled: true, type: message.type, persisted: false, delivered };
    }

    // Persistent mutations: move, remove, board_op.
    const mutationResult = await applyMutation(effectiveAttachment, message);
    if (!mutationResult || typeof mutationResult !== "object") {
      safeSend(ws, {
        type: "error",
        code: "MUTATION_FAILED",
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
      });
      return { handled: false, code: "MUTATION_FAILED" };
    }
    if (mutationResult.error) {
      safeSend(ws, {
        type: "error",
        code: mutationResult.error,
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
      });
      return { handled: false, code: mutationResult.error };
    }

    if (mutationResult.conflict) {
      const meta = replayLog.getMeta(scope.boardKey);
      if (mutationResult.card !== undefined) assertNoPersistedPreview(mutationResult.card);
      if (mutationResult.cards !== undefined) assertNoPersistedPreview(mutationResult.cards);
      safeSend(ws, {
        type: "ack",
        ok: false,
        conflict: true,
        seq: meta.latestSeq,
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
        ...(mutationResult.card !== undefined && { card: mutationResult.card }),
        ...(mutationResult.cards !== undefined && { cards: mutationResult.cards }),
        ...(mutationResult.boardVersion !== undefined && { boardVersion: mutationResult.boardVersion }),
      });
      return { handled: true, type: message.type, conflict: true, seq: meta.latestSeq };
    }

    const eventPayload = mutationResult.eventPayload ?? {
      ...message,
      actorId: effectiveAttachment.actorId,
      ...(mutationResult.card !== undefined && { card: mutationResult.card }),
      ...(mutationResult.boardVersion !== undefined && { boardVersion: mutationResult.boardVersion }),
    };
    const entry = replayLog.appendEvent({
      boardKey: scope.boardKey,
      kind: message.type,
      payload: eventPayload,
    });

    safeSend(ws, {
      type: "ack",
      ok: true,
      conflict: false,
      seq: entry.seq,
      event: entry,
      ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
    });
    const delivered = await broadcastToBoard(
      { type: "event", seq: entry.seq, event: entry },
      { excludeWs: ws },
    );
    return { handled: true, type: message.type, conflict: false, seq: entry.seq, delivered };
  }

  async function handleClose(ws, code, reason) {
    safeClose(ws, code, reason);
    const people = await collectPeople(ws);
    await broadcastToBoard({ type: "presence", people }, { excludeWs: ws });
  }

  async function handleError(ws) {
    safeClose(ws);
    const people = await collectPeople(ws);
    await broadcastToBoard({ type: "presence", people }, { excludeWs: ws });
  }

  async function revokeConnections({ sessionId, actorId, reason = "Access revoked" } = {}) {
    if (!sessionId && !actorId) return 0;
    const sockets = await scopedSockets();
    const closed = new Set();
    for (const { ws, attachment } of sockets) {
      if ((sessionId && attachment.sessionId === sessionId) ||
          (actorId && attachment.actorId === actorId)) {
        safeSend(ws, { type: "error", code: "ACCESS_REVOKED" });
        safeClose(ws, WS_CLOSE_CODES.ACCESS_REVOKED, reason);
        closed.add(ws);
      }
    }
    if (closed.size > 0) {
      const remaining = (await collectPeople()).filter(p =>
        !(actorId && p.actorId === actorId),
      );
      const allSockets = await scopedSockets();
      const encoded = JSON.stringify({ type: "presence", people: remaining });
      for (const { ws } of allSockets) {
        if (closed.has(ws)) continue;
        if (ws.readyState !== undefined && ws.readyState !== 1) continue;
        safeSend(ws, encoded);
      }
    }
    return closed.size;
  }

  return {
    scope,
    replayLog,
    get runtime() {
      return runtimeMeta();
    },
    acceptConnection,
    handleMessage,
    handleClose,
    handleError,
    revokeConnections,
    collectPeople,
  };
}
