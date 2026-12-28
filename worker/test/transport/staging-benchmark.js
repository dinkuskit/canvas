// Runnable, strictly-gated synthetic staging benchmark for opt-in Canvas Board
// WebSocket Hibernation transport vs existing 650ms polling.
//
// Safety invariants:
// - Never runs unless CANVAS_STAGING_BENCH_RUN=1 and CANVAS_STAGING_DISPOSABLE=1.
// - Never touches production; requires explicit disposable target URL, hostname
//   confirmation, synthetic board prefix, and exact 40-char git revision match.
// - Never uses magic auth bypasses or logs session cookies/credentials.
// - Never claims local simulation or browser throttling as real cloud eviction
//   or real mobile device evidence.

import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { DEFAULT_POLL_INTERVAL_MS } from "../../src/transport/client.js";

const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;
const SYNTHETIC_BOARD_PREFIX = "bench-synthetic-";
const PRODUCTION_HOST_RE = /(^|\.)(prod|production|live|www)\./i;
const DISPOSABLE_HOST_HINT_RE = /(staging|stage|sandbox|dev|preview|ephemeral|disposable|test|workers\.dev)/i;
const FORBIDDEN_MAGIC_HEADER_RE = /^x-(magic|bypass|test-auth|skip-auth|fake-auth)/i;

/**
 * Official Cloudflare Workers Paid Plan & Durable Objects SQLite marginal
 * overage rates (after monthly included allocations; $5/mo base subscription
 * excluded from per-board-hour marginal cost).
 *
 * Official documentation checked 2026-12-28:
 * - https://developers.cloudflare.com/workers/platform/pricing/
 * - https://developers.cloudflare.com/durable-objects/platform/pricing/
 *
 * Every coefficient is configurable by passing `pricing` overrides to
 * `modelBoardHourCost()`.
 */
export const CLOUDFLARE_PAID_PLAN_DEFAULTS = Object.freeze({
  sourceDocs: Object.freeze([
    "https://developers.cloudflare.com/workers/platform/pricing/",
    "https://developers.cloudflare.com/durable-objects/platform/pricing/",
  ]),
  docsCheckedDate: "2026-12-28",
  currency: "USD",
  monthlyBaseSubscriptionExcludedUsd: 5.0,
  workerRequestPerMillionUsd: 0.30, // 10M/mo included; WS upgrade = 1 req, WS msgs = 0
  workerCpuMsPerMillionUsd: 0.02, // 30M CPU-ms/mo included
  doRequestPerMillionUsd: 0.15, // 1M/mo included; incoming WS msgs billed at 20:1
  doDurationPerMillionGbSecUsd: 12.50, // 400k GB-s/mo included; 0 GB-s while hibernated
  doMemoryGb: 0.125, // 128 MB allocated per active DO
  doSqliteRowReadPerMillionUsd: 0.001, // 25B/mo included
  doSqliteRowWritePerMillionUsd: 1.00, // 50M/mo included
  wsIncomingBillingRatio: 20, // 20 incoming WS messages = 1 billable DO request
});

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

export function validateStagingTargetConfig(env = process.env, { allowLoopback = false } = {}) {
  if (env.CANVAS_STAGING_BENCH_RUN !== "1") {
    return { ok: false, code: "BENCH_NOT_ENABLED", message: "Set CANVAS_STAGING_BENCH_RUN=1 to run the staging benchmark." };
  }
  if (env.CANVAS_STAGING_DISPOSABLE !== "1") {
    return { ok: false, code: "DISPOSABLE_NOT_CONFIRMED", message: "Set CANVAS_STAGING_DISPOSABLE=1 to confirm target is disposable." };
  }
  const rawUrl = env.CANVAS_STAGING_TARGET_URL;
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, code: "MISSING_TARGET_URL", message: "CANVAS_STAGING_TARGET_URL is required." };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: "INVALID_TARGET_URL", message: "CANVAS_STAGING_TARGET_URL is not a valid URL." };
  }
  if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    return { ok: false, code: "INVALID_TARGET_URL", message: "Target URL must be a clean origin without credentials, query, or hash." };
  }
  const loopback = isLoopbackHost(parsedUrl.hostname);
  if (loopback && !allowLoopback) {
    return { ok: false, code: "LOOPBACK_NOT_ALLOWED", message: "Loopback targets require explicit local test mode (allowLoopback: true)." };
  }
  if (!loopback && parsedUrl.protocol !== "https:") {
    return { ok: false, code: "HTTPS_REQUIRED", message: "Staging target URL must use https://." };
  }
  if (!loopback && PRODUCTION_HOST_RE.test(parsedUrl.hostname)) {
    return { ok: false, code: "PRODUCTION_TARGET_FORBIDDEN", message: "Refusing production-like hostname." };
  }
  if (!loopback && !DISPOSABLE_HOST_HINT_RE.test(parsedUrl.hostname)) {
    return {
      ok: false,
      code: "TARGET_NOT_MARKED_STAGING",
      message: "Hostname must clearly indicate a disposable staging/sandbox/dev/preview/workers.dev environment.",
    };
  }
  if (env.CANVAS_STAGING_CONFIRM_HOST !== parsedUrl.hostname) {
    return {
      ok: false,
      code: "TARGET_HOST_UNCONFIRMED",
      message: `Set CANVAS_STAGING_CONFIRM_HOST=${parsedUrl.hostname} to confirm the exact disposable host.`,
    };
  }

  const expectedRevision = (env.CANVAS_STAGING_EXPECTED_REVISION ?? "").trim();
  if (!HEX_SHA_40_RE.test(expectedRevision)) {
    return {
      ok: false,
      code: "INVALID_EXPECTED_REVISION",
      message: "CANVAS_STAGING_EXPECTED_REVISION must be a 40-character git commit SHA.",
    };
  }

  const boardId = (env.CANVAS_STAGING_SYNTHETIC_BOARD_ID ?? `${SYNTHETIC_BOARD_PREFIX}${randomUUID()}`).trim();
  if (!boardId.startsWith(SYNTHETIC_BOARD_PREFIX) || boardId.length > 96) {
    return {
      ok: false,
      code: "NON_SYNTHETIC_BOARD_ID",
      message: `Board ID must start with "${SYNTHETIC_BOARD_PREFIX}" to guarantee no real data is touched.`,
    };
  }

  // Reject any magic auth bypass env vars if supplied.
  for (const key of Object.keys(env)) {
    if (key.startsWith("CANVAS_STAGING_HEADER_") && FORBIDDEN_MAGIC_HEADER_RE.test(key.slice("CANVAS_STAGING_HEADER_".length).replaceAll("_", "-"))) {
      return { ok: false, code: "MAGIC_AUTH_FORBIDDEN", message: "Magic auth bypass headers are forbidden." };
    }
  }

  return {
    ok: true,
    config: {
      targetOrigin: parsedUrl.origin,
      hostname: parsedUrl.hostname,
      expectedRevision: expectedRevision.toLowerCase(),
      boardId,
      cookieA: env.CANVAS_STAGING_COOKIE_A ?? "",
      cookieB: env.CANVAS_STAGING_COOKIE_B ?? "",
      moveCount: Math.max(4, Math.min(200, Number.parseInt(env.CANVAS_STAGING_MOVE_COUNT ?? "24", 10) || 24)),
      pollIntervalMs: Math.max(50, Number.parseInt(env.CANVAS_STAGING_POLL_INTERVAL_MS ?? String(DEFAULT_POLL_INTERVAL_MS), 10) || DEFAULT_POLL_INTERVAL_MS),
      idleWindowMs: Math.max(0, Number.parseInt(env.CANVAS_STAGING_IDLE_WINDOW_MS ?? "30000", 10) || 30_000),
      seed: Number.parseInt(env.CANVAS_STAGING_SEED ?? "20261228", 10) || 20261228,
    },
  };
}

/** Deterministic Mulberry32 PRNG for reproducible non-phase-biased send schedules. */
export function createSeededRandom(seed = 20261228) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates varied inter-send delays spanning the full polling phase [0, pollIntervalMs)
 * plus mixed burst and quiet pauses to avoid phase-biased latency measurements.
 */
export function generateVariedSendDelays({
  count = 24,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  seed = 20261228,
  minDelayMs = 25,
  maxDelayMs = Math.round(pollIntervalMs * 1.45),
} = {}) {
  const rand = createSeededRandom(seed);
  const delays = [];
  const quartilesSeen = new Set();
  let cumulativeMs = 0;

  for (let i = 0; i < count; i++) {
    // Mix bursts (every 4th move) with phase-uniform jitter across [minDelayMs, maxDelayMs]
    let delay;
    if (i % 4 === 1) {
      delay = Math.round(minDelayMs + rand() * Math.max(10, Math.min(140, pollIntervalMs * 0.25)));
    } else {
      delay = Math.round(minDelayMs + rand() * Math.max(1, maxDelayMs - minDelayMs));
    }
    delays.push(delay);
    cumulativeMs += delay;
    const phase = cumulativeMs % pollIntervalMs;
    const quartile = Math.min(3, Math.floor((phase / pollIntervalMs) * 4));
    quartilesSeen.add(quartile);
  }

  const mean = delays.reduce((a, b) => a + b, 0) / Math.max(1, delays.length);
  const variance = delays.reduce((acc, d) => acc + ((d - mean) ** 2), 0) / Math.max(1, delays.length);
  return {
    seed,
    pollIntervalMs,
    delaysMs: delays,
    minDelayMs: delays.length ? Math.min(...delays) : 0,
    maxDelayMs: delays.length ? Math.max(...delays) : 0,
    stddevMs: Number(Math.sqrt(variance).toFixed(2)),
    pollingPhaseQuartilesCovered: quartilesSeen.size,
  };
}

export function summarizeLatencies(samplesMs) {
  const valid = samplesMs.filter(v => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (!valid.length) {
    return { count: 0, minMs: null, p50Ms: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const percentile = p => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: Number(percentile(0.50).toFixed(2)),
    p95Ms: Number(percentile(0.95).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    meanMs: Number(mean.toFixed(2)),
  };
}

export function classifyHibernationEvidence({
  beforeRuntime = null,
  afterRuntime = null,
  socketStayedConnected = false,
  simulated = false,
} = {}) {
  const beforeInstanceId = beforeRuntime?.instanceId ?? null;
  const afterInstanceId = afterRuntime?.instanceId ?? null;
  if (simulated) {
    return {
      status: "simulated_local_eviction",
      realCloudEvictionProven: false,
      socketStayedConnected: Boolean(socketStayedConnected),
      beforeInstanceId,
      afterInstanceId,
    };
  }
  if (!beforeInstanceId || !afterInstanceId) {
    return {
      status: "unknown",
      realCloudEvictionProven: false,
      socketStayedConnected: Boolean(socketStayedConnected),
      beforeInstanceId,
      afterInstanceId,
    };
  }
  if (beforeInstanceId !== afterInstanceId && socketStayedConnected) {
    return {
      status: "observed_eviction_and_wake",
      realCloudEvictionProven: true,
      socketStayedConnected: true,
      beforeInstanceId,
      afterInstanceId,
      beforeBootedAt: beforeRuntime.bootedAt ?? null,
      afterBootedAt: afterRuntime.bootedAt ?? null,
    };
  }
  if (beforeInstanceId !== afterInstanceId) {
    return {
      status: "instance_changed_after_reconnect",
      realCloudEvictionProven: false,
      socketStayedConnected: false,
      beforeInstanceId,
      afterInstanceId,
    };
  }
  return {
    status: "no_eviction_observed",
    realCloudEvictionProven: false,
    socketStayedConnected: Boolean(socketStayedConnected),
    beforeInstanceId,
    afterInstanceId,
  };
}

export function normalizeServerTelemetry(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      status: "unknown",
      doRequests: null,
      sqliteRowsRead: null,
      sqliteRowsWritten: null,
    };
  }
  const hasAny = Number.isFinite(raw.doRequests) ||
    Number.isFinite(raw.sqliteRowsRead) ||
    Number.isFinite(raw.sqliteRowsWritten);
  if (!hasAny) {
    return {
      status: "unknown",
      doRequests: null,
      sqliteRowsRead: null,
      sqliteRowsWritten: null,
    };
  }
  return {
    status: "observed",
    doRequests: Number.isFinite(raw.doRequests) ? raw.doRequests : null,
    sqliteRowsRead: Number.isFinite(raw.sqliteRowsRead) ? raw.sqliteRowsRead : null,
    sqliteRowsWritten: Number.isFinite(raw.sqliteRowsWritten) ? raw.sqliteRowsWritten : null,
  };
}

/**
 * Models marginal USD cost per idle and active board-hour for 650ms HTTP polling
 * vs opt-in WebSocket Hibernation using explicit, configurable Paid Plan rates.
 */
export function modelBoardHourCost({
  pricing = {},
  idle = {},
  active = {},
} = {}) {
  const rates = { ...CLOUDFLARE_PAID_PLAN_DEFAULTS, ...pricing };

  const idleAssumptions = {
    peers: 2,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    workerCpuMsPerPoll: 1.5,
    doActiveMsPerPoll: 8,
    sqliteReadsPerPoll: 4, // session + cards + presence
    sqliteWritesPerPoll: 2, // presence upsert + expiry delete in current room.js
    wsUpgradesPerIdleHour: 0, // already connected at hour start
    wsReconnectsPerIdleHour: 0.25, // conservative periodic mobile/network churn
    wsAutoResponsePingIntervalSec: 25, // answered at edge; 0 DO wake, 0 duration, 0 SQLite
    wsReconnectActiveMs: 12,
    wsReconnectSqliteReads: 4,
    wsReconnectSqliteWrites: 0,
    ...idle,
  };

  const activeAssumptions = {
    peers: 2,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    movesPerMinute: 12, // committed card drops/edits per minute across peers
    ephemeralDragFramesPerMinute: 120, // live drag frames/min (0 SQLite writes on WS)
    workerCpuMsPerPoll: 1.5,
    doActiveMsPerPoll: 10,
    doActiveMsPerWsMessage: 5,
    sqliteReadsPerPoll: 4,
    sqliteWritesPerPoll: 2,
    sqliteReadsPerMove: 3,
    sqliteWritesPerMove: 3, // card update + replay event + meta update
    sqliteWritesPerDrag: 0, // ephemeral drags never touch SQLite
    wsUpgradesPerActiveHour: 2, // 2 peers connect once
    ...active,
  };

  function computeBreakdown({
    workerRequests,
    workerCpuMs,
    doBillableRequests,
    doActiveSeconds,
    sqliteRowsRead,
    sqliteRowsWritten,
  }) {
    const doGbSec = doActiveSeconds * rates.doMemoryGb;
    const workerRequestsUsd = (workerRequests / 1_000_000) * rates.workerRequestPerMillionUsd;
    const workerCpuUsd = (workerCpuMs / 1_000_000) * rates.workerCpuMsPerMillionUsd;
    const doRequestsUsd = (doBillableRequests / 1_000_000) * rates.doRequestPerMillionUsd;
    const doDurationUsd = (doGbSec / 1_000_000) * rates.doDurationPerMillionGbSecUsd;
    const doSqliteReadsUsd = (sqliteRowsRead / 1_000_000) * rates.doSqliteRowReadPerMillionUsd;
    const doSqliteWritesUsd = (sqliteRowsWritten / 1_000_000) * rates.doSqliteRowWritePerMillionUsd;
    const totalMarginalUsd =
      workerRequestsUsd + workerCpuUsd + doRequestsUsd + doDurationUsd + doSqliteReadsUsd + doSqliteWritesUsd;

    return {
      quantities: {
        workerRequests: Math.round(workerRequests),
        workerCpuMs: Number(workerCpuMs.toFixed(2)),
        doBillableRequests: Number(doBillableRequests.toFixed(2)),
        doGbSec: Number(doGbSec.toFixed(4)),
        sqliteRowsRead: Math.round(sqliteRowsRead),
        sqliteRowsWritten: Math.round(sqliteRowsWritten),
      },
      usd: {
        workerRequestsUsd: Number(workerRequestsUsd.toFixed(8)),
        workerCpuUsd: Number(workerCpuUsd.toFixed(8)),
        doRequestsUsd: Number(doRequestsUsd.toFixed(8)),
        doDurationUsd: Number(doDurationUsd.toFixed(8)),
        doSqliteReadsUsd: Number(doSqliteReadsUsd.toFixed(8)),
        doSqliteWritesUsd: Number(doSqliteWritesUsd.toFixed(8)),
        totalMarginalUsd: Number(totalMarginalUsd.toFixed(8)),
      },
    };
  }

  // Idle board-hour
  const idlePollsPerHour = idleAssumptions.peers * (3_600_000 / idleAssumptions.pollIntervalMs);
  const idlePolling = computeBreakdown({
    workerRequests: idlePollsPerHour,
    workerCpuMs: idlePollsPerHour * idleAssumptions.workerCpuMsPerPoll,
    doBillableRequests: idlePollsPerHour,
    doActiveSeconds: (idlePollsPerHour * idleAssumptions.doActiveMsPerPoll) / 1000,
    sqliteRowsRead: idlePollsPerHour * idleAssumptions.sqliteReadsPerPoll,
    sqliteRowsWritten: idlePollsPerHour * idleAssumptions.sqliteWritesPerPoll,
  });

  const idleWsUpgrades = idleAssumptions.wsUpgradesPerIdleHour + idleAssumptions.wsReconnectsPerIdleHour;
  const idleWsIncomingSyncs = idleAssumptions.wsReconnectsPerIdleHour;
  const idleWsHibernation = computeBreakdown({
    workerRequests: idleWsUpgrades,
    workerCpuMs: idleWsUpgrades * 2,
    doBillableRequests: idleWsUpgrades + (idleWsIncomingSyncs / rates.wsIncomingBillingRatio),
    doActiveSeconds: (idleWsUpgrades * idleAssumptions.wsReconnectActiveMs) / 1000,
    sqliteRowsRead: idleWsUpgrades * idleAssumptions.wsReconnectSqliteReads,
    sqliteRowsWritten: idleWsUpgrades * idleAssumptions.wsReconnectSqliteWrites,
  });

  // Active board-hour
  const activePollsPerHour = activeAssumptions.peers * (3_600_000 / activeAssumptions.pollIntervalMs);
  const activeMovesPerHour = activeAssumptions.movesPerMinute * 60;
  const activeDragsPerHour = activeAssumptions.ephemeralDragFramesPerMinute * 60;

  const activePolling = computeBreakdown({
    workerRequests: activePollsPerHour + activeMovesPerHour,
    workerCpuMs: (activePollsPerHour + activeMovesPerHour) * activeAssumptions.workerCpuMsPerPoll,
    doBillableRequests: activePollsPerHour + activeMovesPerHour,
    doActiveSeconds: ((activePollsPerHour + activeMovesPerHour) * activeAssumptions.doActiveMsPerPoll) / 1000,
    sqliteRowsRead: activePollsPerHour * activeAssumptions.sqliteReadsPerPoll + activeMovesPerHour * activeAssumptions.sqliteReadsPerMove,
    sqliteRowsWritten: activePollsPerHour * activeAssumptions.sqliteWritesPerPoll + activeMovesPerHour * activeAssumptions.sqliteWritesPerMove,
  });

  const activeWsIncomingMessages = activeMovesPerHour + activeDragsPerHour;
  const activeWsHibernation = computeBreakdown({
    workerRequests: activeAssumptions.wsUpgradesPerActiveHour,
    workerCpuMs: activeAssumptions.wsUpgradesPerActiveHour * 2,
    doBillableRequests: activeAssumptions.wsUpgradesPerActiveHour + (activeWsIncomingMessages / rates.wsIncomingBillingRatio),
    doActiveSeconds: (activeWsIncomingMessages * activeAssumptions.doActiveMsPerWsMessage) / 1000,
    sqliteRowsRead: activeMovesPerHour * activeAssumptions.sqliteReadsPerMove,
    sqliteRowsWritten: activeMovesPerHour * activeAssumptions.sqliteWritesPerMove + activeDragsPerHour * activeAssumptions.sqliteWritesPerDrag,
  });

  return {
    pricingRates: rates,
    notes: [
      "Marginal per-board-hour cost beyond Workers Paid monthly included allocations; excludes the $5/mo base subscription.",
      "Outgoing WebSocket frames and setWebSocketAutoResponse('ping','pong') frames incur $0 DO compute and 0 GB-s duration per official docs.",
      "Incoming WebSocket frames are billed at 20:1 against DO compute requests per official docs.",
      "Ephemeral drag frames incur 0 SQLite writes on the WebSocket path.",
    ],
    idleBoardHour: {
      assumptions: idleAssumptions,
      polling650ms: idlePolling,
      websocketHibernation: idleWsHibernation,
    },
    activeBoardHour: {
      assumptions: activeAssumptions,
      polling650ms: activePolling,
      websocketHibernation: activeWsHibernation,
    },
  };
}

export async function verifyTargetRevision({ targetOrigin, expectedRevision, fetchImpl = fetch }) {
  let response;
  try {
    response = await fetchImpl(`${targetOrigin}/health`, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return { ok: false, code: "HEALTH_UNREACHABLE", message: err?.message ?? "Health request failed" };
  }
  if (!response.ok) {
    return { ok: false, code: "HEALTH_HTTP_ERROR", status: response.status };
  }
  const data = await response.json().catch(() => null);
  const actualRevision = typeof data?.revision === "string" ? data.revision.trim().toLowerCase() : null;
  if (!actualRevision) {
    return { ok: false, code: "REVISION_UNAVAILABLE", message: "/health response must include exact 40-char `revision`." };
  }
  if (actualRevision !== expectedRevision.toLowerCase()) {
    return {
      ok: false,
      code: "REVISION_MISMATCH",
      expectedRevision: expectedRevision.toLowerCase(),
      actualRevision,
    };
  }
  return { ok: true, revision: actualRevision, health: data };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Runs the gated synthetic staging benchmark against a verified disposable target
 * or a local loopback harness (for unit tests of the measurement code).
 */
export async function runSyntheticStagingBenchmark({
  env = process.env,
  allowLoopback = false,
  fetchImpl = fetch,
  wsDriver = null,
  pollDriver = null,
  sleepImpl = sleep,
  now = () => performance.now(),
  pricing = {},
  simulatedEviction = false,
} = {}) {
  const gate = validateStagingTargetConfig(env, { allowLoopback });
  if (!gate.ok) {
    return { ok: false, phase: "safety_gate", error: gate };
  }
  const cfg = gate.config;

  const revCheck = await verifyTargetRevision({
    targetOrigin: cfg.targetOrigin,
    expectedRevision: cfg.expectedRevision,
    fetchImpl,
  });
  if (!revCheck.ok) {
    return { ok: false, phase: "revision_check", error: revCheck };
  }

  if (!wsDriver || !pollDriver) {
    return {
      ok: false,
      phase: "driver_required",
      error: {
        code: "STAGE_DRIVER_NOT_WIRED",
        message: "Phase 2 must wire concrete staging WebSocket and HTTP polling drivers after unified Worker integration.",
      },
    };
  }

  const schedule = generateVariedSendDelays({
    count: cfg.moveCount,
    pollIntervalMs: cfg.pollIntervalMs,
    seed: cfg.seed,
  });

  // 1. Measure opt-in WebSocket path with varied send timing
  const wsLatencies = [];
  const wsExpectedIds = [];
  const wsObservedIds = new Set();
  const wsClientCounts = { upgrades: 0, framesSent: 0, framesReceived: 0, pingsSent: 0 };

  const wsSession = await wsDriver.connectPair({
    targetOrigin: cfg.targetOrigin,
    boardId: cfg.boardId,
    cookieA: cfg.cookieA,
    cookieB: cfg.cookieB,
  });
  wsClientCounts.upgrades += 2;

  for (let i = 0; i < schedule.delaysMs.length; i++) {
    await sleepImpl(schedule.delaysMs[i]);
    const opId = `ws-op-${i + 1}`;
    wsExpectedIds.push(opId);
    const t0 = now();
    wsClientCounts.framesSent++;
    const delivered = await wsSession.sendAndAwaitPeer({ opId, x: (i + 1) * 17, y: (i + 1) * 11 });
    if (delivered?.received) {
      wsClientCounts.framesReceived++;
      wsObservedIds.add(opId);
      wsLatencies.push(Math.max(0, (delivered.receivedAt ?? now()) - t0));
    }
  }
  const wsDroppedCount = wsExpectedIds.filter(id => !wsObservedIds.has(id)).length;

  // 2. Measure reconnect after background/resume at seq=0 and replay convergence
  const reconnectResult = await wsSession.testReconnectFromZero({
    targetOrigin: cfg.targetOrigin,
    boardId: cfg.boardId,
    movesWhileOffline: 3,
  });

  // 3. Idle window + eviction/wake probe (distinguishing real vs simulated vs unknown)
  const beforeRuntime = await wsSession.probeRuntime();
  if (cfg.idleWindowMs > 0) {
    await sleepImpl(cfg.idleWindowMs);
    wsClientCounts.pingsSent++;
  }
  const afterProbe = await wsSession.probeAfterIdle();
  const hibernationEvidence = classifyHibernationEvidence({
    beforeRuntime,
    afterRuntime: afterProbe?.runtime ?? null,
    socketStayedConnected: Boolean(afterProbe?.socketStayedConnected),
    simulated: Boolean(simulatedEviction || afterProbe?.simulated),
  });
  const wsServerTelemetry = normalizeServerTelemetry(await wsSession.readServerTelemetry?.());
  await wsSession.close();

  // 4. Measure existing 650ms polling baseline with the exact same varied send timing
  const pollLatencies = [];
  const pollExpectedIds = [];
  const pollObservedIds = new Set();
  const pollClientCounts = { httpRequests: 0 };

  const pollSession = await pollDriver.connectPair({
    targetOrigin: cfg.targetOrigin,
    boardId: `${cfg.boardId}-poll`,
    pollIntervalMs: cfg.pollIntervalMs,
    cookieA: cfg.cookieA,
    cookieB: cfg.cookieB,
  });

  for (let i = 0; i < schedule.delaysMs.length; i++) {
    await sleepImpl(schedule.delaysMs[i]);
    const opId = `poll-op-${i + 1}`;
    pollExpectedIds.push(opId);
    const t0 = now();
    const delivered = await pollSession.sendAndAwaitPeer({ opId, x: (i + 1) * 17, y: (i + 1) * 11 });
    pollClientCounts.httpRequests += delivered?.httpRequests ?? 1;
    if (delivered?.received) {
      pollObservedIds.add(opId);
      pollLatencies.push(Math.max(0, (delivered.receivedAt ?? now()) - t0));
    }
  }
  const pollDroppedCount = pollExpectedIds.filter(id => !pollObservedIds.has(id)).length;
  const pollServerTelemetry = normalizeServerTelemetry(await pollSession.readServerTelemetry?.());
  await pollSession.close();

  const costModel = modelBoardHourCost({ pricing });
  const totalDropped = wsDroppedCount + pollDroppedCount + (reconnectResult?.droppedCount ?? 0);
  const ok = totalDropped === 0 && Boolean(reconnectResult?.ok);

  // Never include cookies or credentials in the returned report!
  return {
    ok,
    target: {
      origin: cfg.targetOrigin,
      revision: revCheck.revision,
      syntheticBoardId: cfg.boardId,
      disposableConfirmed: true,
    },
    sendTiming: {
      seed: schedule.seed,
      moveCount: schedule.delaysMs.length,
      minDelayMs: schedule.minDelayMs,
      maxDelayMs: schedule.maxDelayMs,
      stddevMs: schedule.stddevMs,
      pollingPhaseQuartilesCovered: schedule.pollingPhaseQuartilesCovered,
    },
    websocket: {
      latency: summarizeLatencies(wsLatencies),
      droppedCount: wsDroppedCount,
      clientObserved: wsClientCounts,
      serverTelemetry: wsServerTelemetry,
      reconnectFromZero: reconnectResult,
      hibernationEvidence,
    },
    polling650ms: {
      pollIntervalMs: cfg.pollIntervalMs,
      latency: summarizeLatencies(pollLatencies),
      droppedCount: pollDroppedCount,
      clientObserved: pollClientCounts,
      serverTelemetry: pollServerTelemetry,
    },
    costModel,
    deviceEvidenceDisclaimer:
      "Synthetic harness results are NOT mobile device evidence. Run separate registered-phone Wi-Fi and cellular passes per docs/board-websocket-testing.md.",
  };
}

// CLI entrypoint (gated — never executes network calls unless explicitly enabled).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runSyntheticStagingBenchmark({ env: process.env, allowLoopback: false });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}
