import assert from "node:assert/strict";
import test from "node:test";
import { deliverySamples } from "./browser-driver.js";
import {
  classifyHibernationEvidence, generateVariedSendDelays, modelBoardHourCost,
  serverDeltas, runSyntheticStagingBenchmark, summarizeLatencies, validateStagingTargetConfig,
} from "./staging-benchmark.js";

const revision = "b24a0aaee5b4882565252e85be9bec690ef26c52";
const staging = {
  CANVAS_STAGING_BENCH_RUN: "1",
  CANVAS_STAGING_DISPOSABLE: "1",
  CANVAS_STAGING_TARGET_URL: "https://board-staging.example",
  CANVAS_STAGING_CONFIRM_HOST: "board-staging.example",
  CANVAS_STAGING_SITE_ORIGIN: "https://shop-sandbox.example",
  CANVAS_STAGING_PLUGIN_ID: "canvas",
  CANVAS_STAGING_EXPECTED_REVISION: revision,
  CANVAS_STAGING_SYNTHETIC_BOARD_ID: "bench-synthetic-00000000-0000-4000-8000-000000000001",
};
const loopback = {
  ...staging,
  CANVAS_STAGING_TARGET_URL: "http://127.0.0.1:8787",
  CANVAS_STAGING_CONFIRM_HOST: "127.0.0.1:8787",
  CANVAS_STAGING_SITE_ORIGIN: "http://127.0.0.1:4321",
};

test("explicit disposable target, mode, canonical origins, and share are required before any I/O", async () => {
  assert.equal(validateStagingTargetConfig({}).code, "BENCH_NOT_ENABLED");
  assert.equal(validateStagingTargetConfig(staging).ok, true);
  assert.equal(validateStagingTargetConfig(loopback, { local: true }).ok, true);
  assert.equal(validateStagingTargetConfig(loopback).ok, false);
  assert.equal(validateStagingTargetConfig(staging, { local: true }).ok, false);
  let requests = 0;
  const invalid = [
    ...Object.keys(staging).map(k => ({ [k]: undefined })),
    { CANVAS_STAGING_COOKIE_A: "" }, { CANVAS_STAGING_HEADER_X_MAGIC_AUTH: "" },
    { CANVAS_STAGING_EXPECTED_REVISION: "abc123" }, { CANVAS_STAGING_CONFIRM_HOST: "other.example" },
    { CANVAS_STAGING_SYNTHETIC_BOARD_ID: "bench-synthetic-../../other" },
    { CANVAS_STAGING_PLUGIN_ID: "foo&site=other" }, { CANVAS_STAGING_SITE_ORIGIN: "https://live.example" },
    { CANVAS_STAGING_IDLE_WINDOW_MS: "0" }, { CANVAS_STAGING_MOVE_COUNT: "NaN" },
    ...["https://prod-staging.example", "https://test.production.example", "https://contest.workers.dev",
      "https://stagingfoo.example", "https://example.workers.dev", "https://test.example/path",
      "https://test.example?", "https://test.example#", "https://a@test.example", "http://test.example",
      "https://test.example:8443", "https://127.0.0.1", "http://127.0.0.1:8787"].map(url => ({
      CANVAS_STAGING_TARGET_URL: url, CANVAS_STAGING_CONFIRM_HOST: new URL(url).host,
    })),
  ];
  for (const override of invalid) {
    const result = await runSyntheticStagingBenchmark({ env: { ...staging, ...override }, fetchImpl: () => requests++ });
    assert.equal(result.phase, "safety_gate");
  }
  assert.equal(requests, 0);
});

test("health rejects redirects, wrong service/revision, absent disposable signal and untrusted errors before launch", async () => {
  const health = { service: "dinkus-canvas-board", ok: true, revision, disposable: true };
  for (const [response, code] of [
    [Response.redirect("https://example.invalid"), "HEALTH_HTTP_ERROR"],
    [Response.json({ ok: true }), "REVISION_UNAVAILABLE"],
    [Response.json({ ...health, revision: "1".repeat(40) }), "REVISION_MISMATCH"],
    [Response.json({ ...health, disposable: undefined }), "DISPOSABLE_TARGET_UNVERIFIED"],
    [Response.json({ ...health, service: "other" }), "DISPOSABLE_TARGET_UNVERIFIED"],
    [null, "HEALTH_UNREACHABLE"],
  ]) {
    let request;
    const result = await runSyntheticStagingBenchmark({ env: staging, fetchImpl: async (url, options) => {
      request = [url, options.redirect];
      if (!response) throw new Error("private error");
      return response;
    } });
    assert.deepEqual(request, ["https://board-staging.example/health", "error"]);
    assert.deepEqual(result, { ok: false, phase: "revision_check", error: { ok: false, code } });
  }
});

test("only exact receive-side observations count, not stale snapshots, duplicate polls, replay or a different event", () => {
  const sent = [1, 2, 3, 4].map(version => ({ id: "placement", x: 1, y: 2, version, at: 100, op: `move-${version}` }));
  const received = sent.map(m => ({ ...m, at: 110, seq: m.version }));
  received[1].replayed = true;
  received[2].op = "other";
  received[3].x++;
  received.push({ ...received[0], at: 120 }, { ...received[3], id: "other", x: 1 });
  assert.deepEqual(deliverySamples(sent, received, true), [10, null, null, null]);
  assert.deepEqual(deliverySamples(sent, received, false), [10, 10, 10, null]);
  assert.equal(summarizeLatencies(deliverySamples(sent, [], true)).count, 0);
});

test("seeded schedule spans polling phases, nearest-rank p50/p95 exclude losses", () => {
  const schedule = generateVariedSendDelays();
  assert.deepEqual(schedule, generateVariedSendDelays());
  assert.equal(schedule.pollIntervalMs, 650);
  assert.ok(schedule.stddevMs > 50 && schedule.pollingPhaseQuartilesCovered >= 3);
  assert.deepEqual(summarizeLatencies([10, 20, 30, 40, 50, null, 60, 70, 80, 90, 100]), {
    count: 10, minMs: 10, p50Ms: 50, p95Ms: 100, maxMs: 100, meanMs: 55,
  });
  assert.equal(summarizeLatencies([]).p50Ms, null);
});

test("runtime change alone, simulation, missing metadata and reconnect are not cloud eviction proof", () => {
  const beforeRuntime = { instanceId: "a", bootedAt: 1 };
  const afterRuntime = { instanceId: "b", bootedAt: 2 };
  const evidence = { beforeRuntime, afterRuntime, socketStayedConnected: true };
  assert.equal(classifyHibernationEvidence(evidence).status, "observed_eviction_and_wake");
  for (const params of [{ simulated: true }, { afterRuntime: null }, { afterRuntime: beforeRuntime }, { socketStayedConnected: false }]) {
    assert.equal(classifyHibernationEvidence({ ...evidence, ...params }).realCloudEvictionProven, false);
  }
  assert.equal(serverDeltas(null, null).status, "unknown");
  assert.equal(serverDeltas({ doRequests: 3 }, { doRequests: 2 }).status, "unknown");
  assert.deepEqual(serverDeltas({ sqliteRowsWritten: 4 }, { sqliteRowsWritten: 4 }), {
    status: "observed", doRequests: null, sqliteRowsRead: null, sqliteRowsWritten: 0,
  });
});

test("modeled idle/active cost remains configurable and separate from measured counts", () => {
  const model = modelBoardHourCost();
  assert.equal(model.pricingRates.wsIncomingBillingRatio, 20);
  assert.ok(model.idleBoardHour.polling650ms.quantities.workerRequests > 11_000);
  // Complete shipped-board WS idle model includes periodic 10s /api/state metadata refresh (720 req/hr, 1440 presence writes/hr for 2 peers)
  assert.ok(model.idleBoardHour.websocketHibernation.quantities.workerRequests >= 720);
  assert.ok(model.idleBoardHour.websocketHibernation.quantities.sqliteRowsWritten >= 1_440);
  // Transport-only breakdown isolates the WebSocket layer without periodic metadata refreshes
  assert.equal(model.idleBoardHour.websocketTransportOnly.quantities.sqliteRowsWritten, 0);
  for (const { polling650ms, websocketHibernation, websocketTransportOnly } of [model.idleBoardHour, model.activeBoardHour]) {
    assert.ok(websocketTransportOnly.quantities.sqliteRowsWritten < websocketHibernation.quantities.sqliteRowsWritten);
    assert.ok(websocketHibernation.quantities.sqliteRowsWritten < polling650ms.quantities.sqliteRowsWritten);
    assert.ok(websocketHibernation.usd.totalMarginalUsd < polling650ms.usd.totalMarginalUsd);
  }
  const freeRequests = modelBoardHourCost({ pricing: { workerRequestPerMillionUsd: 0 } });
  assert.equal(freeRequests.idleBoardHour.polling650ms.usd.workerRequestsUsd, 0);
});
