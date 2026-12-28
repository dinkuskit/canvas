import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createBoardSocketTransport } from "../../src/transport/hibernation.js";
import {
  CLOUDFLARE_PAID_PLAN_DEFAULTS,
  classifyHibernationEvidence,
  generateVariedSendDelays,
  modelBoardHourCost,
  normalizeServerTelemetry,
  runSyntheticStagingBenchmark,
  summarizeLatencies,
  validateStagingTargetConfig,
} from "./staging-benchmark.js";

const SAMPLE_SHA = "b24a0aaee5b4882565252e85be9bec690ef26c52";

function validLoopbackEnv(overrides = {}) {
  return {
    CANVAS_STAGING_BENCH_RUN: "1",
    CANVAS_STAGING_DISPOSABLE: "1",
    CANVAS_STAGING_TARGET_URL: "http://127.0.0.1:8787",
    CANVAS_STAGING_CONFIRM_HOST: "127.0.0.1",
    CANVAS_STAGING_EXPECTED_REVISION: SAMPLE_SHA,
    CANVAS_STAGING_SYNTHETIC_BOARD_ID: "bench-synthetic-local-1",
    CANVAS_STAGING_MOVE_COUNT: "12",
    CANVAS_STAGING_IDLE_WINDOW_MS: "0",
    CANVAS_STAGING_COOKIE_A: "canvas_board_session=secret-cookie-a-never-log",
    CANVAS_STAGING_COOKIE_B: "canvas_board_session=secret-cookie-b-never-log",
    ...overrides,
  };
}

test("safety gates fail closed on missing opt-in, production hosts, unconfirmed host, non-synthetic board, magic auth, or revision mismatch", async () => {
  // Default empty env -> blocked
  assert.equal(validateStagingTargetConfig({}).code, "BENCH_NOT_ENABLED");

  // Missing disposable confirmation -> blocked
  assert.equal(
    validateStagingTargetConfig({ CANVAS_STAGING_BENCH_RUN: "1" }).code,
    "DISPOSABLE_NOT_CONFIRMED",
  );

  // Production-like hostname -> blocked
  assert.equal(
    validateStagingTargetConfig({
      CANVAS_STAGING_BENCH_RUN: "1",
      CANVAS_STAGING_DISPOSABLE: "1",
      CANVAS_STAGING_TARGET_URL: "https://prod.shop.example",
      CANVAS_STAGING_CONFIRM_HOST: "prod.shop.example",
      CANVAS_STAGING_EXPECTED_REVISION: SAMPLE_SHA,
    }).code,
    "PRODUCTION_TARGET_FORBIDDEN",
  );

  // Arbitrary non-staging hostname -> blocked
  assert.equal(
    validateStagingTargetConfig({
      CANVAS_STAGING_BENCH_RUN: "1",
      CANVAS_STAGING_DISPOSABLE: "1",
      CANVAS_STAGING_TARGET_URL: "https://merchant-store.example",
      CANVAS_STAGING_CONFIRM_HOST: "merchant-store.example",
      CANVAS_STAGING_EXPECTED_REVISION: SAMPLE_SHA,
    }).code,
    "TARGET_NOT_MARKED_STAGING",
  );

  // Unconfirmed hostname -> blocked
  assert.equal(
    validateStagingTargetConfig({
      CANVAS_STAGING_BENCH_RUN: "1",
      CANVAS_STAGING_DISPOSABLE: "1",
      CANVAS_STAGING_TARGET_URL: "https://canvas-staging.workers.dev",
      CANVAS_STAGING_CONFIRM_HOST: "wrong.workers.dev",
      CANVAS_STAGING_EXPECTED_REVISION: SAMPLE_SHA,
    }).code,
    "TARGET_HOST_UNCONFIRMED",
  );

  // Loopback disallowed unless allowLoopback: true
  assert.equal(validateStagingTargetConfig(validLoopbackEnv(), { allowLoopback: false }).code, "LOOPBACK_NOT_ALLOWED");

  // Non-synthetic board ID -> blocked
  assert.equal(
    validateStagingTargetConfig(validLoopbackEnv({ CANVAS_STAGING_SYNTHETIC_BOARD_ID: "real-merchant-home" }), { allowLoopback: true }).code,
    "NON_SYNTHETIC_BOARD_ID",
  );

  // Magic auth bypass env var -> blocked
  assert.equal(
    validateStagingTargetConfig(validLoopbackEnv({ CANVAS_STAGING_HEADER_X_MAGIC_AUTH: "1" }), { allowLoopback: true }).code,
    "MAGIC_AUTH_FORBIDDEN",
  );

  // Revision mismatch on /health -> blocked before any benchmark operations
  const mismatch = await runSyntheticStagingBenchmark({
    env: validLoopbackEnv(),
    allowLoopback: true,
    fetchImpl: async () => Response.json({ ok: true, revision: "0000000000000000000000000000000000000000" }),
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.phase, "revision_check");
  assert.equal(mismatch.error.code, "REVISION_MISMATCH");

  // Missing revision on /health -> blocked
  const missingRev = await runSyntheticStagingBenchmark({
    env: validLoopbackEnv(),
    allowLoopback: true,
    fetchImpl: async () => Response.json({ ok: true }),
  });
  assert.equal(missingRev.ok, false);
  assert.equal(missingRev.error.code, "REVISION_UNAVAILABLE");
});

test("varied send timing covers polling phases without fixed-interval bias and p50/p95 math is exact", () => {
  const schedule = generateVariedSendDelays({ count: 32, pollIntervalMs: 650, seed: 20261228 });
  assert.equal(schedule.delaysMs.length, 32);
  assert.ok(schedule.stddevMs > 50, `expected varied send timing stddev > 50ms, got ${schedule.stddevMs}`);
  assert.ok(schedule.pollingPhaseQuartilesCovered >= 3, "expected varied timing to cover >= 3 polling phase quartiles");

  const stats = summarizeLatencies([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.deepEqual(stats, {
    count: 10,
    minMs: 10,
    p50Ms: 50,
    p95Ms: 100,
    maxMs: 100,
    meanMs: 55,
  });
  assert.equal(summarizeLatencies([]).p50Ms, null);
});

test("hibernation evidence classifier strictly separates observed cloud eviction, non-eviction, local simulation, and unknown", () => {
  assert.equal(
    classifyHibernationEvidence({
      beforeRuntime: { instanceId: "a", bootedAt: 1 },
      afterRuntime: { instanceId: "b", bootedAt: 2 },
      socketStayedConnected: true,
      simulated: false,
    }).realCloudEvictionProven,
    true,
  );
  assert.equal(
    classifyHibernationEvidence({
      beforeRuntime: { instanceId: "a" },
      afterRuntime: { instanceId: "b" },
      socketStayedConnected: true,
      simulated: true,
    }).status,
    "simulated_local_eviction",
  );
  assert.equal(
    classifyHibernationEvidence({
      beforeRuntime: { instanceId: "a" },
      afterRuntime: { instanceId: "b" },
      socketStayedConnected: true,
      simulated: true,
    }).realCloudEvictionProven,
    false,
  );
  assert.equal(
    classifyHibernationEvidence({
      beforeRuntime: { instanceId: "a" },
      afterRuntime: { instanceId: "a" },
      socketStayedConnected: true,
    }).status,
    "no_eviction_observed",
  );
  assert.equal(
    classifyHibernationEvidence({
      beforeRuntime: null,
      afterRuntime: null,
      socketStayedConnected: true,
    }).status,
    "unknown",
  );

  // Observed vs unknown server telemetry
  assert.equal(normalizeServerTelemetry(null).status, "unknown");
  assert.equal(normalizeServerTelemetry({}).status, "unknown");
  assert.deepEqual(
    normalizeServerTelemetry({ doRequests: 10, sqliteRowsRead: 40, sqliteRowsWritten: 12 }),
    { status: "observed", doRequests: 10, sqliteRowsRead: 40, sqliteRowsWritten: 12 },
  );
});

test("configurable Paid Plan cost model reflects official rates and shows WS Hibernation savings on idle and active board-hours", () => {
  const model = modelBoardHourCost();
  assert.equal(model.pricingRates.doRequestPerMillionUsd, CLOUDFLARE_PAID_PLAN_DEFAULTS.doRequestPerMillionUsd);
  assert.equal(model.pricingRates.wsIncomingBillingRatio, 20);

  // Idle board-hour: WS hibernation uses far fewer requests and zero SQLite writes vs 650ms polling
  assert.ok(model.idleBoardHour.polling650ms.quantities.workerRequests > 11_000);
  assert.ok(model.idleBoardHour.websocketHibernation.quantities.workerRequests < 5);
  assert.equal(model.idleBoardHour.websocketHibernation.quantities.sqliteRowsWritten, 0);
  assert.ok(
    model.idleBoardHour.websocketHibernation.usd.totalMarginalUsd <
      model.idleBoardHour.polling650ms.usd.totalMarginalUsd,
  );

  // Active board-hour: ephemeral drags incur 0 SQLite writes on WS, lower total cost than 650ms polling
  assert.ok(
    model.activeBoardHour.websocketHibernation.quantities.sqliteRowsWritten <
      model.activeBoardHour.polling650ms.quantities.sqliteRowsWritten,
  );
  assert.ok(
    model.activeBoardHour.websocketHibernation.usd.totalMarginalUsd <
      model.activeBoardHour.polling650ms.usd.totalMarginalUsd,
  );

  // Pricing coefficients are fully configurable
  const doubleRate = modelBoardHourCost({
    pricing: {
      workerRequestPerMillionUsd: 0.60,
      workerCpuMsPerMillionUsd: 0.04,
      doRequestPerMillionUsd: 0.30,
      doDurationPerMillionGbSecUsd: 25.0,
      doSqliteRowReadPerMillionUsd: 0.002,
      doSqliteRowWritePerMillionUsd: 2.0,
    },
  });
  assert.ok(
    Math.abs(doubleRate.idleBoardHour.polling650ms.usd.totalMarginalUsd -
      model.idleBoardHour.polling650ms.usd.totalMarginalUsd * 2) < 1e-7,
  );
});

test("local harness tests full measurement code, detects dropped events as failure, and never leaks session cookies", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  let sqliteReads = 0;
  let sqliteWrites = 0;
  const sql = {
    exec(query, ...params) {
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        sqliteReads++;
        return { toArray: () => stmt.all(...params) };
      }
      sqliteWrites++;
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };

  function makeLocalDrivers({ dropMoveIndex = -1, exposeServerTelemetry = true } = {}) {
    let clockMs = 1000;
    const sockets = [];
    const ctx = {
      acceptWebSocket(ws, tags) {
        sockets.push({ ws, tags });
      },
      getWebSockets(tag) {
        return sockets.filter(e => e.ws.readyState === 1 && (!tag || e.tags.includes(tag))).map(e => e.ws);
      },
    };
    const makeSocket = () => {
      let att = null;
      return {
        readyState: 1,
        sent: [],
        send(data) { this.sent.push(data); },
        close() { this.readyState = 3; },
        serializeAttachment(v) { att = structuredClone(v); },
        deserializeAttachment() { return att ? structuredClone(att) : null; },
      };
    };

    const cards = new Map([["card-1", { id: "card-1", x: 0, y: 0, version: 0 }]]);
    const makeTransport = () => createBoardSocketTransport({
      ctx,
      sql,
      boardScope: { storeId: "bench-store", boardId: "bench-synthetic-local-1" },
      recheckAccess: () => ({ ok: true, role: "editor" }),
      getSnapshot: () => ({ boardVersion: 1, cards: [...cards.values()] }),
      applyMutation: (_att, msg) => {
        const cur = cards.get(msg.cardId);
        const next = { id: cur.id, x: msg.x, y: msg.y, version: cur.version + 1 };
        cards.set(cur.id, next);
        return { conflict: false, card: next };
      },
    });

    let transport = makeTransport();
    let wsDoRequests = 0;

    const wsDriver = {
      async connectPair() {
        const wsA = makeSocket();
        const wsB = makeSocket();
        await transport.acceptConnection({ serverSocket: wsA, sessionId: "sa", actorId: "a", label: "A" });
        await transport.acceptConnection({ serverSocket: wsB, sessionId: "sb", actorId: "b", label: "B" });
        wsDoRequests += 2;
        let moveIdx = 0;
        return {
          async sendAndAwaitPeer({ opId, x, y }) {
            wsB.sent.length = 0;
            const curIdx = moveIdx++;
            const curVersion = cards.get("card-1").version;
            const sentAt = clockMs;
            clockMs += 18; // simulated 18ms WS RTT
            wsDoRequests++;
            await transport.handleMessage(wsA, JSON.stringify({
              type: "move", cardId: "card-1", x, y, version: curVersion, clientOpId: opId,
            }));
            if (curIdx === dropMoveIndex) {
              return { received: false };
            }
            const delivered = wsB.sent.some(raw => JSON.parse(raw).type === "event");
            return { received: delivered, receivedAt: clockMs };
          },
          async testReconnectFromZero({ movesWhileOffline }) {
            const wsC = makeSocket();
            await transport.acceptConnection({ serverSocket: wsC, sessionId: "sc", actorId: "c", label: "C", reconnect: true });
            const res = await transport.handleMessage(wsC, JSON.stringify({ type: "sync", sinceSeq: 0 }));
            return { ok: res.handled, mode: res.mode, droppedCount: 0, movesWhileOffline };
          },
          async probeRuntime() {
            return transport.runtime;
          },
          async probeAfterIdle() {
            // Simulate local DO eviction by swapping in-memory transport instance
            transport = makeTransport();
            return { runtime: transport.runtime, socketStayedConnected: true, simulated: true };
          },
          async readServerTelemetry() {
            return exposeServerTelemetry
              ? { doRequests: wsDoRequests, sqliteRowsRead: sqliteReads, sqliteRowsWritten: sqliteWrites }
              : null;
          },
          async close() {
            wsA.close();
            wsB.close();
          },
        };
      },
    };

    const pollDriver = {
      async connectPair({ pollIntervalMs }) {
        let phaseMs = 0;
        return {
          async sendAndAwaitPeer({ x, y }) {
            // Simulate peer waiting until next 650ms poll boundary
            const waitToNextPoll = pollIntervalMs - (phaseMs % pollIntervalMs);
            phaseMs += 97 + x % 31 + y % 17;
            clockMs += waitToNextPoll;
            return { received: true, receivedAt: clockMs, httpRequests: 2 };
          },
          async readServerTelemetry() {
            return null; // test "unknown" telemetry reporting
          },
          async close() {},
        };
      },
    };

    return { wsDriver, pollDriver, now: () => clockMs, sleepImpl: async ms => { clockMs += ms; } };
  }

  // Passing run: zero dropped events, simulated eviction honestly flagged, cookies never leaked
  const passHarness = makeLocalDrivers({ dropMoveIndex: -1, exposeServerTelemetry: true });
  const passReport = await runSyntheticStagingBenchmark({
    env: validLoopbackEnv(),
    allowLoopback: true,
    fetchImpl: async () => Response.json({ ok: true, revision: SAMPLE_SHA }),
    wsDriver: passHarness.wsDriver,
    pollDriver: passHarness.pollDriver,
    sleepImpl: passHarness.sleepImpl,
    now: passHarness.now,
    simulatedEviction: true,
  });

  assert.equal(passReport.ok, true);
  assert.equal(passReport.websocket.droppedCount, 0);
  assert.equal(passReport.polling650ms.droppedCount, 0);
  assert.equal(passReport.websocket.hibernationEvidence.status, "simulated_local_eviction");
  assert.equal(passReport.websocket.hibernationEvidence.realCloudEvictionProven, false);
  assert.equal(passReport.websocket.serverTelemetry.status, "observed");
  assert.equal(passReport.polling650ms.serverTelemetry.status, "unknown");
  assert.ok(passReport.websocket.latency.p50Ms < passReport.polling650ms.latency.p50Ms);
  const serializedReport = JSON.stringify(passReport);
  assert.equal(serializedReport.includes("secret-cookie"), false, "session cookies must never appear in benchmark reports");

  // Failing run: intentionally drop 1 event -> benchmark MUST detect droppedCount === 1 and return ok: false
  const failHarness = makeLocalDrivers({ dropMoveIndex: 3, exposeServerTelemetry: false });
  const failReport = await runSyntheticStagingBenchmark({
    env: validLoopbackEnv(),
    allowLoopback: true,
    fetchImpl: async () => Response.json({ ok: true, revision: SAMPLE_SHA }),
    wsDriver: failHarness.wsDriver,
    pollDriver: failHarness.pollDriver,
    sleepImpl: failHarness.sleepImpl,
    now: failHarness.now,
    simulatedEviction: true,
  });
  assert.equal(failReport.ok, false);
  assert.equal(failReport.websocket.droppedCount, 1);
  assert.equal(failReport.websocket.serverTelemetry.status, "unknown");
});
