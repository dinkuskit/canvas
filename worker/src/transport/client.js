// Reusable opt-in client transport helper with 650ms polling fallback,
// no duplicate sync on initial open, exact sinceSeq=0 reconnect replay,
// backoff + jitter, background/resume handling, and revocation stop.

import {
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_CODES,
  assertNoPersistedPreview,
  checkPayloadByteLimit,
} from "./guards.js";
import { DEFAULT_PING_MESSAGE, DEFAULT_PONG_MESSAGE } from "./hibernation.js";

export const DEFAULT_POLL_INTERVAL_MS = 650;
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;
export const DEFAULT_RECONNECT_BASE_MS = 250;
export const DEFAULT_RECONNECT_MAX_MS = 10_000;

const REVOCATION_CLOSE_CODES = new Set([
  WS_CLOSE_CODES.UNAUTHORIZED,
  WS_CLOSE_CODES.ACCESS_REVOKED,
  WS_CLOSE_CODES.BOARD_MISMATCH,
]);

export function computeBackoffDelay({
  attempt = 0,
  baseMs = DEFAULT_RECONNECT_BASE_MS,
  maxMs = DEFAULT_RECONNECT_MAX_MS,
  random = Math.random,
} = {}) {
  const safeAttempt = Math.max(0, Math.min(20, Number.isFinite(attempt) ? Math.floor(attempt) : 0));
  const capped = Math.min(maxMs, baseMs * (2 ** safeAttempt));
  const r = Math.max(0, Math.min(1, Number(random())));
  return Math.round(capped * (0.5 + 0.5 * r));
}

export function buildWebSocketUrl(baseUrl, { reconnect = false } = {}) {
  const url = new URL(baseUrl);
  if (reconnect) {
    url.searchParams.set("reconnect", "1");
  } else {
    url.searchParams.delete("reconnect");
  }
  return url.toString();
}

export function createBoardTransportClient({
  mode = "polling",
  wsUrl = null,
  poll = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  keepaliveIntervalMs = DEFAULT_KEEPALIVE_INTERVAL_MS,
  reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
  reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  maxWsFailuresBeforeFallback = 2,
  pingMessage = DEFAULT_PING_MESSAGE,
  pongMessage = DEFAULT_PONG_MESSAGE,
  maxPayloadBytes = MAX_WS_PAYLOAD_BYTES,
  WebSocketCtor = globalThis.WebSocket,
  setTimer = globalThis.setTimeout,
  clearTimer = globalThis.clearTimeout,
  random = Math.random,
  onSnapshot = () => {},
  onReplay = () => {},
  onEvent = () => {},
  onDrag = () => {},
  onPresence = () => {},
  onAck = () => {},
  onError = () => {},
  onPollState = () => {},
  onStatus = () => {},
  onRevoked = () => {},
} = {}) {
  if (!["polling", "websocket", "auto"].includes(mode)) {
    throw new Error("INVALID_TRANSPORT_MODE");
  }
  if ((mode === "polling" || mode === "auto") && typeof poll !== "function") {
    throw new Error("MISSING_POLL_HANDLER");
  }
  if ((mode === "websocket" || mode === "auto") && typeof wsUrl !== "string") {
    throw new Error("MISSING_WS_URL");
  }

  let state = "idle"; // idle | connecting | open | polling | paused | revoked | stopped
  let activeTransport = mode === "polling" ? "polling" : "websocket";
  let socket = null;
  let hasSyncedOnce = false;
  let lastSeq = null;
  let reconnectAttempt = 0;
  let consecutiveOpenFailures = 0;
  let reconnectTimer = null;
  let keepaliveTimer = null;
  let pollTimer = null;
  let pollInFlight = false;
  let paused = false;
  let syncFramesSent = 0;
  let pingsSent = 0;
  let pongsReceived = 0;

  function clearAllTimers() {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
    if (keepaliveTimer !== null) {
      clearTimer(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (pollTimer !== null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
  }

  function setStatus(nextState, detail = {}) {
    state = nextState;
    onStatus({ state, transport: activeTransport, lastSeq, ...detail });
  }

  function revoke(detail) {
    clearAllTimers();
    if (socket) {
      const prev = socket;
      socket = null;
      try {
        prev.close(WS_CLOSE_CODES.NORMAL, "Revoked");
      } catch {
        // ignore
      }
    }
    setStatus("revoked", detail);
    onRevoked(detail);
  }

  function scheduleKeepalive() {
    if (keepaliveTimer !== null) {
      clearTimer(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (paused || state !== "open" || keepaliveIntervalMs <= 0) return;
    keepaliveTimer = setTimer(() => {
      keepaliveTimer = null;
      if (paused || state !== "open" || !socket) return;
      try {
        socket.send(pingMessage);
        pingsSent++;
      } catch {
        // close handler will trigger reconnect
      }
      scheduleKeepalive();
    }, keepaliveIntervalMs);
  }

  function sendFrame(payload) {
    if (!socket || state !== "open") {
      return { ok: false, code: "NOT_CONNECTED" };
    }
    assertNoPersistedPreview(payload);
    const encoded = JSON.stringify(payload);
    const sizeCheck = checkPayloadByteLimit(encoded, maxPayloadBytes);
    if (!sizeCheck.ok) {
      return { ok: false, code: sizeCheck.code, bytes: sizeCheck.bytes, maxBytes: sizeCheck.maxBytes };
    }
    socket.send(encoded);
    if (payload.type === "sync") syncFramesSent++;
    return { ok: true, bytes: sizeCheck.bytes };
  }

  function handleIncoming(raw) {
    if (state === "stopped" || state === "revoked") return;
    if (raw === pongMessage) {
      pongsReceived++;
      return;
    }
    let msg;
    try {
      msg = typeof raw === "string" ? JSON.parse(raw) : JSON.parse(String(raw));
    } catch {
      onError({ code: "INVALID_SERVER_JSON" });
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "pong") {
      pongsReceived++;
      return;
    }
    if (msg.type === "snapshot") {
      hasSyncedOnce = true;
      if (Number.isInteger(msg.seq) && msg.seq >= 0) {
        lastSeq = msg.seq;
      }
      onSnapshot(msg);
      return;
    }
    if (msg.type === "replay") {
      hasSyncedOnce = true;
      if (Number.isInteger(msg.latestSeq) && msg.latestSeq >= 0) {
        lastSeq = msg.latestSeq;
      }
      if (Array.isArray(msg.events)) {
        for (const ev of msg.events) {
          if (Number.isInteger(ev?.seq)) {
            lastSeq = Math.max(lastSeq ?? 0, ev.seq);
          }
          onEvent(ev, { replayed: true });
        }
      }
      onReplay(msg);
      return;
    }
    if (msg.type === "event") {
      if (Number.isInteger(msg.seq)) {
        lastSeq = Math.max(lastSeq ?? 0, msg.seq);
      }
      onEvent(msg.event ?? msg, { replayed: false });
      return;
    }
    if (msg.type === "ack") {
      if (Number.isInteger(msg.seq)) {
        lastSeq = Math.max(lastSeq ?? 0, msg.seq);
      }
      onAck(msg);
      return;
    }
    if (msg.type === "drag" || msg.type === "drag_end") {
      onDrag(msg);
      return;
    }
    if (msg.type === "presence") {
      onPresence(msg);
      return;
    }
    if (msg.type === "error") {
      if (msg.code === "ACCESS_REVOKED" || msg.code === "BOARD_SCOPE_MISMATCH") {
        revoke({ code: msg.code });
        return;
      }
      onError(msg);
    }
  }

  function startPolling(reason = "polling") {
    if (state === "stopped" || state === "revoked") return;
    clearAllTimers();
    if (socket) {
      const prev = socket;
      socket = null;
      try {
        prev.close(WS_CLOSE_CODES.NORMAL, "Fallback to polling");
      } catch {
        // ignore
      }
    }
    activeTransport = "polling";
    setStatus("polling", { reason });
    void runPollCycle();
  }

  async function runPollCycle(change) {
    if (state === "stopped" || state === "revoked" || paused || activeTransport !== "polling") return;
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const data = await poll(change);
      if (state === "stopped" || state === "revoked") return;
      onPollState(data);
    } catch (err) {
      if (state === "stopped" || state === "revoked") return;
      if (err?.status === 401 || err?.status === 403) {
        revoke({ code: "ACCESS_REVOKED", status: err.status });
        return;
      }
      onError({ code: "POLL_ERROR", error: err });
    } finally {
      pollInFlight = false;
      if (state === "polling" && !paused && activeTransport === "polling") {
        pollTimer = setTimer(() => {
          pollTimer = null;
          void runPollCycle();
        }, pollIntervalMs);
      }
    }
  }

  function openWebSocket() {
    if (state === "stopped" || state === "revoked" || paused) return;
    if (typeof WebSocketCtor !== "function") {
      if (mode === "auto") {
        startPolling("websocket_unsupported");
        return;
      }
      onError({ code: "WEBSOCKET_UNSUPPORTED" });
      return;
    }

    activeTransport = "websocket";
    const isReconnect = hasSyncedOnce;
    const url = buildWebSocketUrl(wsUrl, { reconnect: isReconnect });
    setStatus("connecting", { reconnect: isReconnect, attempt: reconnectAttempt });

    let ws;
    try {
      ws = new WebSocketCtor(url);
    } catch (err) {
      consecutiveOpenFailures++;
      if (mode === "auto" && consecutiveOpenFailures >= maxWsFailuresBeforeFallback) {
        startPolling("websocket_construct_failed");
        return;
      }
      scheduleReconnect();
      return;
    }

    socket = ws;
    let opened = false;

    ws.addEventListener("open", () => {
      if (socket !== ws || state === "stopped" || state === "revoked") return;
      opened = true;
      reconnectAttempt = 0;
      consecutiveOpenFailures = 0;
      setStatus("open", { reconnect: isReconnect });
      // Never send a duplicate sync on initial open; on explicit reconnect, always
      // pass the exact lastSeq (including lastSeq === 0!) so events 1..N replay.
      if (isReconnect && Number.isInteger(lastSeq) && lastSeq >= 0) {
        sendFrame({ type: "sync", sinceSeq: lastSeq });
      }
      scheduleKeepalive();
    });

    ws.addEventListener("message", event => {
      if (socket !== ws) return;
      handleIncoming(event.data);
    });

    ws.addEventListener("close", event => {
      if (socket !== ws) return;
      socket = null;
      if (keepaliveTimer !== null) {
        clearTimer(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (state === "stopped" || state === "revoked") return;
      const code = event?.code ?? 1006;
      const reason = event?.reason ?? "";
      if (REVOCATION_CLOSE_CODES.has(code)) {
        revoke({ code, reason });
        return;
      }
      if (!opened) {
        consecutiveOpenFailures++;
        if (mode === "auto" && consecutiveOpenFailures >= maxWsFailuresBeforeFallback) {
          startPolling("websocket_upgrade_failed");
          return;
        }
      }
      if (paused) {
        setStatus("paused", { closeCode: code });
        return;
      }
      scheduleReconnect(code);
    });

    ws.addEventListener("error", () => {
      if (socket !== ws) return;
      // Close event handles fallback/reconnect transitions.
    });
  }

  function scheduleReconnect(closeCode = null) {
    if (state === "stopped" || state === "revoked" || paused) return;
    if (reconnectTimer !== null) return;
    const delayMs = computeBackoffDelay({
      attempt: reconnectAttempt,
      baseMs: reconnectBaseMs,
      maxMs: reconnectMaxMs,
      random,
    });
    reconnectAttempt++;
    setStatus("connecting", { reconnect: hasSyncedOnce, delayMs, closeCode });
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      openWebSocket();
    }, delayMs);
  }

  function start() {
    if (state !== "idle") return;
    paused = false;
    if (mode === "polling") {
      startPolling("configured_polling");
      return;
    }
    openWebSocket();
  }

  function pause({ closeSocket = false } = {}) {
    if (state === "stopped" || state === "revoked") return;
    paused = true;
    clearAllTimers();
    if (closeSocket && socket) {
      const prev = socket;
      socket = null;
      try {
        prev.close(WS_CLOSE_CODES.GOING_AWAY, "Backgrounded");
      } catch {
        // ignore
      }
    }
    setStatus("paused");
  }

  function resume() {
    if (state === "stopped" || state === "revoked" || !paused) return;
    paused = false;
    if (activeTransport === "polling") {
      setStatus("polling", { reason: "resumed" });
      void runPollCycle();
      return;
    }
    if (socket && socket.readyState === 1) {
      setStatus("open", { resumed: true });
      try {
        socket.send(pingMessage);
        pingsSent++;
      } catch {
        // fallback to reconnect below if needed
      }
      scheduleKeepalive();
      return;
    }
    reconnectAttempt = 0;
    openWebSocket();
  }

  function stop() {
    if (state === "stopped") return;
    clearAllTimers();
    if (socket) {
      const prev = socket;
      socket = null;
      try {
        prev.close(WS_CLOSE_CODES.NORMAL, "Client stopped");
      } catch {
        // ignore
      }
    }
    setStatus("stopped");
  }

  return {
    start,
    pause,
    resume,
    stop,
    send: sendFrame,
    pollNow: change => runPollCycle(change),
    get state() {
      return state;
    },
    get activeTransport() {
      return activeTransport;
    },
    get lastSeq() {
      return lastSeq;
    },
    get stats() {
      return {
        state,
        activeTransport,
        hasSyncedOnce,
        lastSeq,
        syncFramesSent,
        pingsSent,
        pongsReceived,
        reconnectAttempt,
      };
    },
  };
}
