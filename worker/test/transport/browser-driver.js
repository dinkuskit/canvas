import { setTimeout as sleep } from "node:timers/promises";

// Runs in each authenticated /board document. Only the client module URL and
// socket path are provisional; the HTTP contract follows the unified board.
async function install({ targetOrigin, target, pollIntervalMs }) {
  function check(value) {
    if (!value) throw new Error("Board contract mismatch");
  }
  check(location.href === `${targetOrigin}/board`);
  const bootstrap = JSON.parse(document.querySelector("#board-bootstrap").textContent);
  check(["site", "plugin", "share"].every(k => bootstrap.target[k] === target[k]));
  const { createBoardTransportClient } = await import("/assets/transport/client.js");
  const url = new URL("/api/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.search = new URLSearchParams(target);
  const now = () => performance.timeOrigin + performance.now();
  let client, socket, snapshot, replay, pong, ack, failed = false;
  let counts = { httpRequests: 0, acceptedMoves: 0 };
  const count = key => { counts[key] = (counts[key] ?? 0) + 1; };
  const received = [];
  const card = state => {
    check(state.boardId === target.share && state.cards.length === 1);
    const { id, x, y, version } = state.cards[0];
    check(id && id === bootstrap.cards[0].id && (version === null || Number.isSafeInteger(version)));
    return { id, x, y, version };
  };
  async function state(change, probe = false) {
    count("httpRequests");
    if (change) count("httpMoves");
    const response = await fetch("/api/state", {
      method: "POST", mode: "same-origin", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ target, change, includePreviews: false }),
    });
    check(response.ok);
    const data = await response.json();
    check(!data.conflict && data.current === true && data.saved === true);
    const placement = card(data);
    if (!probe) return placement;
    const { doRequests, sqliteRowsRead, sqliteRowsWritten } = data.telemetry ?? {};
    return { placement, counters: { doRequests, sqliteRowsRead, sqliteRowsWritten } };
  }
  async function until(ready) {
    const end = now() + 10_000;
    while (!ready()) {
      check(!failed && now() < end);
      await new Promise(resolve => setTimeout(resolve, 8));
    }
    check(!failed);
  }
  class MeteredSocket extends WebSocket {
    constructor(endpoint) {
      super(endpoint);
      socket = this;
      this.addEventListener("open", () => count("upgrades"));
      this.addEventListener("close", () => count("closes"));
      this.addEventListener("message", ({ data }) => {
        count("framesReceived");
        if (data !== "pong") {
          const frame = JSON.parse(data);
          if (frame.type === "pong") pong = frame;
        }
      });
    }
    send(data) {
      super.send(data);
      count("framesSent");
      if (data === "ping") count("keepalives");
      else if (JSON.parse(data).type === "sync") count("syncs");
    }
  }
  window.bench = {
    async start(mode) {
      snapshot = null;
      received.length = 0;
      let nextPoll;
      client = createBoardTransportClient({
        mode, wsUrl: url.href, WebSocketCtor: MeteredSocket, pollIntervalMs,
        // Match mountBoard's start-to-start interval, skipping busy ticks.
        poll() { nextPoll = now() + pollIntervalMs; return state(); },
        setTimer(fn, delay) {
          if (mode !== "polling") return setTimeout(fn, delay);
          while (nextPoll < now()) nextPoll += pollIntervalMs;
          return setTimeout(fn, nextPoll - now());
        },
        onPollState(value) { snapshot = value; received.push({ ...value, at: now() }); },
        onSnapshot(frame) { snapshot = card(frame); },
        onAck(frame) { ack = frame; },
        onEvent({ seq, payload }, { replayed }) {
          received.push({ ...payload.card, seq, op: payload.clientOpId, replayed, at: now() });
        },
        onReplay(frame) { replay = frame; },
        onError() { failed = true; }, onRevoked() { failed = true; },
      });
      client.start();
      await until(() => snapshot);
      if (mode === "websocket") check(client.lastSeq === 0 && client.stats.syncFramesSent === 0);
      return snapshot;
    },
    async move({ id, x, y, version, op }) {
      check(!failed);
      const at = now();
      let saved;
      if (client.activeTransport === "websocket") {
        ack = null;
        check(client.send({ type: "move", cardId: id, x, y, version, clientOpId: op }).ok);
        await until(() => ack);
        check(ack.ok && ack.clientOpId === op && ack.seq === (version ?? 0) + 1);
        saved = ack.event.payload.card;
      } else {
        saved = await state({ id, x, y, version });
      }
      check(saved.id === id && saved.x === x && saved.y === y && saved.version === (version ?? 0) + 1);
      count("acceptedMoves");
      return at;
    },
    async pause() {
      check(client.lastSeq === 0);
      client.pause();
      socket.close(1000, "Background");
      await until(() => socket.readyState === WebSocket.CLOSED);
    },
    async resume() {
      const at = now();
      client.resume();
      await until(() => replay);
      check(client.stats.syncFramesSent === 1 && replay.fromSeq === 0 && replay.latestSeq === 3);
      return { elapsedMs: Math.round(now() - at), events: received };
    },
    async probe() {
      pong = null;
      check(client.send({ type: "ping" }).ok);
      await until(() => pong);
      const { instanceId, bootedAt } = pong.runtime ?? {};
      return typeof instanceId === "string" && Number.isFinite(bootedAt) ? { instanceId, bootedAt } : null;
    },
    async stop() {
      client.stop();
      if (socket) await until(() => socket.readyState === WebSocket.CLOSED);
    },
    take() {
      check(!failed);
      const result = counts;
      counts = { httpRequests: 0, acceptedMoves: 0 };
      return result;
    },
    received, state,
    counters: () => state(undefined, true),
  };
}

function sameCard(a, b) {
  return a && b && a.id === b.id && a.version === b.version && a.x === b.x && a.y === b.y;
}

export function deliverySamples(sent, received, websocket) {
  return sent.map(move => {
    const found = received.find(event => sameCard(move, event) && event.at >= move.at &&
      (!websocket || (!event.replayed && event.op === move.op && event.seq === move.version)));
    return found ? found.at - move.at : null;
  });
}

export async function measureBoard(pages, cfg, schedule) {
  const [sender, peer] = pages;
  const both = (fn, arg) => Promise.all(pages.map(p => p.evaluate(fn, arg)));
  await both(install, { targetOrigin: cfg.targetOrigin, target: cfg.target, pollIntervalMs: schedule.pollIntervalMs });
  const [first, second] = await both(() => window.bench.state());
  if (!sameCard(first, second) || first.version !== null) throw new Error("Expected one fresh shared placement");
  let current = first;
  async function move(x, y, op) {
    const at = await sender.evaluate(m => window.bench.move(m), { ...current, x, y, op });
    current = { id: first.id, x, y, version: (current.version ?? 0) + 1 };
    return { ...current, at, op };
  }
  async function start(mode) {
    const cards = await both(m => window.bench.start(m), mode);
    if (!cards.every(c => sameCard(current, c))) throw new Error("Different board or stale placement");
  }
  async function counters() {
    const { placement, counters } = await peer.evaluate(() => window.bench.counters());
    if (!sameCard(current, placement)) throw new Error("Unexpected committed placement");
    return counters;
  }
  async function takeCounts() {
    const total = {};
    for (const counts of await both(() => window.bench.take())) {
      for (const [key, n] of Object.entries(counts)) total[key] = (total[key] ?? 0) + n;
    }
    return total;
  }
  await start("websocket");
  const setup = await takeCounts();
  const cdp = await peer.context().newCDPSession(peer);
  await peer.evaluate(() => window.bench.pause());
  await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
  const offline = [];
  try {
    for (let i = 1; i <= 3; i++) offline.push(await move(-i, -i, `offline-${i}`));
  } finally {
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
  }
  const { events, elapsedMs } = await peer.evaluate(() => window.bench.resume());
  const droppedCount = offline.filter((m, i) => !sameCard(m, events[i]) || !events[i].replayed ||
    events[i].op !== m.op || events[i].seq !== i + 1).length;
  const reconnectFromZero = { ok: !droppedCount && events.length === 3, droppedCount, elapsedMs, counts: await takeCounts() };

  async function active(ws) {
    const before = await counters();
    const setup = await takeCounts();
    const sent = [];
    const start = performance.now();
    let due = start;
    for (const [i, delay] of schedule.delaysMs.entries()) {
      due += delay;
      await sleep(Math.max(0, due - performance.now()));
      sent.push(await move((i + 1) * 17, (i + 1) * 11, `move-${i + 1}`));
    }
    // Don't serialize the schedule on receiver delivery. Allow two final polls.
    await sleep(schedule.pollIntervalMs * 2);
    const received = await peer.evaluate(() => window.bench.received);
    return {
      before, setup, samples: deliverySamples(sent, received, ws),
      sentOffsetsMs: sent.map(m => Math.round(m.at - sent[0].at)),
      active: { durationMs: Math.round(performance.now() - start), counts: await takeCounts() },
    };
  }
  async function idle() {
    const start = performance.now();
    await sleep(cfg.idleWindowMs);
    return { durationMs: Math.round(performance.now() - start), counts: await takeCounts() };
  }
  const websocket = { initial: setup, ...await active(true) };
  const beforeRuntime = await peer.evaluate(() => window.bench.probe());
  const before = await takeCounts();
  websocket.idle = await idle();
  const afterRuntime = await peer.evaluate(() => window.bench.probe());
  const after = await takeCounts();
  const socketStayedConnected = [before, websocket.idle.counts, after].every(c => !c.closes && !c.upgrades);
  const idleProbe = { beforeRuntime, afterRuntime, socketStayedConnected };
  websocket.probes = { before, after };
  websocket.after = await counters();
  // Restore the same start point, outside both measurement windows.
  await move(-3, -3, "reset");
  await both(() => window.bench.stop());
  websocket.teardown = await takeCounts();
  await start("polling");
  const polling650ms = { ...await active(false), idle: await idle() };
  await both(() => window.bench.stop());
  polling650ms.after = await counters();
  polling650ms.teardown = await takeCounts();
  return { websocket, polling650ms, reconnectFromZero, idleProbe };
}
