// Opt-in transport exercise, not a Worker, login implementation or cloud test.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createBoardSocketTransport } from "../../src/transport/hibernation.js";
import { runSyntheticStagingBenchmark } from "./staging-benchmark.js";

const { WebSocketServer } = createRequire(import.meta.url)("ws");
const revision = "f".repeat(40); // Fixture sentinel, not a built revision.
const share = "00000000-0000-4000-8000-000000000001";

test("two Chromium clients over loopback HTTP and WS, including seq-zero replay and idle restart", async t => {
  const db = new DatabaseSync(":memory:");
  const sockets = new WebSocketServer({ noServer: true });
  const server = createServer();
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    server.close();
    db.close();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const target = { site: origin, plugin: "canvas", share };
  const query = new URLSearchParams(target).toString();
  let card = { id: "synthetic-card", version: null, x: 0, y: 0 };
  const wsMoves = [], httpMoves = [];
  function apply({ x, y, version }, moves) {
    assert.equal(version, card.version);
    moves.push([x, y]);
    card = { ...card, x, y, version: (version ?? 0) + 1 };
    return { card };
  }
  const makeTransport = () => createBoardSocketTransport({
    ctx: {
      acceptWebSocket() {},
      getWebSockets: () => [...sockets.clients].filter(s => s.readyState === 1),
    },
    sql: { exec(query, ...args) {
      if (!args.length) return db.exec(query);
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) return { toArray: () => stmt.all(...args) };
      stmt.run(...args);
    } },
    boardScope: { storeId: "synthetic", boardId: share },
    recheckAccess: () => ({ ok: true, role: "editor" }),
    getSnapshot: () => ({ cards: [card] }),
    applyMutation: (_, m) => apply(m, wsMoves),
  });
  let transport = makeTransport();
  let upgrades = 0, probes = 0, polls = 0, healthChecks = 0, documents = 0;
  server.on("upgrade", (req, socket, head) => {
    assert.equal(req.headers.origin, origin);
    const reconnect = upgrades === 2;
    assert.equal(req.url, `/api/ws?${query}${reconnect ? "&reconnect=1" : ""}`);
    sockets.handleUpgrade(req, socket, head, ws => {
      const id = `fixture-${++upgrades}`;
      let attachment;
      ws.serializeAttachment = value => { attachment = structuredClone(value); };
      ws.deserializeAttachment = () => structuredClone(attachment);
      const accepted = transport.acceptConnection({ serverSocket: ws, sessionId: id, actorId: id, reconnect });
      ws.on("message", async raw => {
        await accepted;
        const message = raw.toString();
        if (message === '{"type":"ping"}' && ++probes === 2) transport = makeTransport();
        await transport.handleMessage(ws, message);
      });
    });
  });
  server.on("request", async (req, res) => {
    const json = value => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (req.url === "/health") {
      healthChecks++;
      return json({ ok: true, service: "dinkus-canvas-board", disposable: true, revision });
    }
    // Static synthetic documents only. No accounts, cookies or OAuth in this fixture.
    if (req.url === `/open?${query}`) return res.writeHead(302, { Location: "/board" }).end();
    if (req.url === "/board") {
      const bootstrap = { target: ++documents === 2 ? { ...target, plugin: "other" } : target, cards: [card] };
      return res.writeHead(200, { "Content-Type": "text/html" }).end(
        `<script type="application/json" id="board-bootstrap">${JSON.stringify(bootstrap)}</script>`);
    }
    if (/^\/assets\/transport\/(client|guards|hibernation|replay)\.js$/.test(req.url)) {
      const source = await readFile(new URL(`../../src/${req.url.slice(8)}`, import.meta.url));
      return res.writeHead(200, { "Content-Type": "text/javascript" }).end(source);
    }
    if (req.url === "/api/state" && req.method === "POST") {
      assert.equal(req.headers.origin, origin);
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      assert.deepEqual(request.target, target);
      if (request.change) apply(request.change, httpMoves);
      else polls++;
      return json({ boardId: share, cards: [card], saved: true, current: true, conflict: false });
    }
    res.writeHead(404).end();
  });
  const run = () => runSyntheticStagingBenchmark({ local: true, headless: true, env: {
    CANVAS_STAGING_BENCH_RUN: "1", CANVAS_STAGING_DISPOSABLE: "1",
    CANVAS_STAGING_TARGET_URL: origin, CANVAS_STAGING_CONFIRM_HOST: new URL(origin).host,
    CANVAS_STAGING_SITE_ORIGIN: origin, CANVAS_STAGING_PLUGIN_ID: target.plugin,
    CANVAS_STAGING_EXPECTED_REVISION: revision, CANVAS_STAGING_SYNTHETIC_BOARD_ID: `bench-synthetic-${share}`,
    CANVAS_STAGING_MOVE_COUNT: "4", CANVAS_STAGING_IDLE_WINDOW_MS: "1500",
  } });
  const mismatch = await run();
  assert.equal(mismatch.phase, "browser_measurement");
  assert.equal(upgrades + polls + httpMoves.length, 0);
  healthChecks = 0;
  const result = await run();
  const { costModel, ...report } = result;
  t.diagnostic(JSON.stringify(report));
  assert.equal(result.ok, true);
  assert.equal(healthChecks, 3);
  assert.equal(upgrades, 3);
  assert.deepEqual(wsMoves.slice(3, -1), httpMoves);
  assert.deepEqual(wsMoves[2], wsMoves.at(-1));
  assert.equal(httpMoves.length, 4);
  assert.ok(polls > 6);
  const { websocket, polling650ms } = result;
  assert.equal(websocket.reconnectFromZero.counts.syncs, 1);
  assert.equal(websocket.hibernationEvidence.status, "simulated_local_eviction");
  assert.equal(websocket.hibernationEvidence.realCloudEvictionProven, false);
  assert.equal(websocket.active.counts.acceptedMoves, 4);
  assert.equal(websocket.idle.counts.httpRequests, 0);
  assert.ok(polling650ms.idle.counts.httpRequests >= 2);
  assert.equal(polling650ms.active.counts.httpMoves, 4);
  assert.equal(polling650ms.serverTelemetry.status, "unknown");
});
