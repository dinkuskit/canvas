import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_POLL_INTERVAL_MS,
  buildWebSocketUrl,
  computeBackoffDelay,
  createBoardTransportClient,
} from "../../src/transport/client.js";
import { WS_CLOSE_CODES } from "../../src/transport/guards.js";

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimer(fn, delay) {
      const id = nextId++;
      tasks.set(id, { id, fn, delay });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    get pending() {
      return [...tasks.values()];
    },
    runAll() {
      const batch = [...tasks.values()];
      tasks.clear();
      for (const task of batch) task.fn();
    },
    runFirst() {
      const first = tasks.values().next().value;
      if (!first) return null;
      tasks.delete(first.id);
      first.fn();
      return first;
    },
  };
}

function createFakeWebSocketHarness() {
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.listeners = new Map();
      instances.push(this);
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send(data) {
      this.sent.push(data);
    }
    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit("close", { code, reason });
    }
    emit(type, event = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
    open() {
      this.readyState = 1;
      this.emit("open", {});
    }
    receive(data) {
      this.emit("message", { data: typeof data === "string" ? data : JSON.stringify(data) });
    }
    drop(code = 1006, reason = "") {
      this.readyState = 3;
      this.emit("close", { code, reason });
    }
  }
  return { FakeWebSocket, instances };
}

test("default transport mode preserves 650ms polling and auto mode falls back cleanly when WS upgrade fails", async () => {
  assert.equal(DEFAULT_POLL_INTERVAL_MS, 650);
  const timers = createFakeTimers();
  let polls = 0;

  const pollingClient = createBoardTransportClient({
    poll: async () => ({ cards: [], pollNumber: ++polls }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  pollingClient.start();
  await Promise.resolve();
  assert.equal(pollingClient.activeTransport, "polling");
  assert.equal(polls, 1);
  assert.equal(timers.pending[0].delay, 650);
  pollingClient.stop();

  // Auto mode falls back to 650ms polling after configured WS upgrade failures
  const wsHarness = createFakeWebSocketHarness();
  const autoTimers = createFakeTimers();
  let autoPolls = 0;
  const autoClient = createBoardTransportClient({
    mode: "auto",
    wsUrl: "https://board.example/api/ws",
    poll: async () => ({ cards: [], pollNumber: ++autoPolls }),
    maxWsFailuresBeforeFallback: 2,
    WebSocketCtor: wsHarness.FakeWebSocket,
    setTimer: autoTimers.setTimer,
    clearTimer: autoTimers.clearTimer,
    random: () => 0.5,
  });
  autoClient.start();
  assert.equal(wsHarness.instances.length, 1);
  wsHarness.instances[0].drop(1006); // failure 1 -> schedules backoff
  autoTimers.runFirst();
  assert.equal(wsHarness.instances.length, 2);
  wsHarness.instances[1].drop(1006); // failure 2 -> falls back to 650ms polling!
  await Promise.resolve();
  assert.equal(autoClient.activeTransport, "polling");
  assert.equal(autoClient.state, "polling");
  assert.equal(autoPolls, 1);
  assert.equal(autoTimers.pending[0].delay, 650);
  autoClient.stop();
});

test("initial open sends no duplicate sync, reconnect at seq=0 replays 1..N, and background/resume resyncs", () => {
  const timers = createFakeTimers();
  const wsHarness = createFakeWebSocketHarness();
  const receivedEvents = [];
  const snapshots = [];

  const client = createBoardTransportClient({
    mode: "websocket",
    wsUrl: "https://board.example/api/ws",
    WebSocketCtor: wsHarness.FakeWebSocket,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    random: () => 0,
    onSnapshot: s => snapshots.push(s),
    onEvent: (ev, meta) => receivedEvents.push({ seq: ev.seq, replayed: meta.replayed }),
  });

  client.start();
  const ws1 = wsHarness.instances[0];
  assert.equal(ws1.url, buildWebSocketUrl("https://board.example/api/ws", { reconnect: false }));
  ws1.open();
  // Initial open must NOT send a duplicate sync frame!
  assert.deepEqual(ws1.sent, []);
  assert.equal(client.stats.syncFramesSent, 0);

  // Server pushes single initial snapshot at seq = 0
  ws1.receive({ type: "snapshot", reason: "INITIAL", seq: 0, cards: [] });
  assert.equal(snapshots.length, 1);
  assert.equal(client.lastSeq, 0);

  // Connection drops (close code 1006) while client is at seq = 0
  ws1.drop(1006);
  timers.runFirst();
  const ws2 = wsHarness.instances[1];
  assert.equal(ws2.url, buildWebSocketUrl("https://board.example/api/ws", { reconnect: true }));
  ws2.open();

  // Explicit reconnect sends ONE `{ type: "sync", sinceSeq: 0 }`!
  assert.deepEqual(ws2.sent.map(s => JSON.parse(s)), [{ type: "sync", sinceSeq: 0 }]);
  assert.equal(client.stats.syncFramesSent, 1);

  ws2.receive({
    type: "replay",
    fromSeq: 0,
    latestSeq: 3,
    events: [{ seq: 1 }, { seq: 2 }, { seq: 3 }],
  });
  assert.equal(client.lastSeq, 3);
  assert.deepEqual(receivedEvents, [
    { seq: 1, replayed: true },
    { seq: 2, replayed: true },
    { seq: 3, replayed: true },
  ]);

  // Background / resume (simulating mobile OS dropping socket while backgrounded)
  client.pause({ closeSocket: true });
  assert.equal(client.state, "paused");
  assert.equal(timers.pending.length, 0);
  client.resume();
  const ws3 = wsHarness.instances[2];
  assert.equal(ws3.url, buildWebSocketUrl("https://board.example/api/ws", { reconnect: true }));
  ws3.open();
  assert.deepEqual(ws3.sent.map(s => JSON.parse(s)), [{ type: "sync", sinceSeq: 3 }]);
  client.stop();
});

test("revocation close code halts client without reconnecting or falling back, and client enforces 16384-byte & preview guards", () => {
  const timers = createFakeTimers();
  const wsHarness = createFakeWebSocketHarness();
  let revokedEvent = null;
  let pollCalls = 0;

  const client = createBoardTransportClient({
    mode: "auto",
    wsUrl: "https://board.example/api/ws",
    poll: async () => {
      pollCalls++;
      return { cards: [] };
    },
    WebSocketCtor: wsHarness.FakeWebSocket,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onRevoked: detail => {
      revokedEvent = detail;
    },
  });

  client.start();
  const ws1 = wsHarness.instances[0];
  ws1.open();

  // Client rejects oversized multibyte payload and persisted preview before ws.send
  assert.equal(client.send({ type: "drag", cardId: "c1", x: 1, y: 2, extra: "🚀".repeat(4_096) }).code, "PAYLOAD_TOO_LARGE");
  assert.throws(() => client.send({ type: "move", cardId: "c1", x: 1, y: 2, preview: "<h1>no</h1>" }), /PERSISTED_PREVIEW_FORBIDDEN/);
  assert.equal(ws1.sent.length, 0);

  // Server revokes access with close code 4403
  ws1.drop(WS_CLOSE_CODES.ACCESS_REVOKED, "Access revoked");
  assert.equal(client.state, "revoked");
  assert.equal(revokedEvent.code, WS_CLOSE_CODES.ACCESS_REVOKED);
  assert.equal(timers.pending.length, 0, "revoked client must schedule zero reconnect or poll timers");
  assert.equal(pollCalls, 0, "revoked client must not fall back to polling");

  // Verify backoff + jitter bounds
  const d0Min = computeBackoffDelay({ attempt: 0, baseMs: 250, maxMs: 10_000, random: () => 0 });
  const d0Max = computeBackoffDelay({ attempt: 0, baseMs: 250, maxMs: 10_000, random: () => 1 });
  assert.equal(d0Min, 125);
  assert.equal(d0Max, 250);
  const dCap = computeBackoffDelay({ attempt: 12, baseMs: 250, maxMs: 10_000, random: () => 1 });
  assert.equal(dCap, 10_000);
});
