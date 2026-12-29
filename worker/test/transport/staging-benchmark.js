import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { measureBoard } from "./browser-driver.js";

const DEFAULT_POLL_INTERVAL_MS = 650;
const DEFAULT_METADATA_REFRESH_INTERVAL_MS = 10_000;

const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;
const SYNTHETIC_BOARD_PREFIX = "bench-synthetic-";
const PRODUCTION_HOST_RE = /(^|[.-])(prod|production|live|www)([.-]|$)/;
const DISPOSABLE_LABEL = /(^|-)(staging|sandbox|disposable|ephemeral|test)(-|$)/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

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

function allowedOrigin(raw, local) {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (raw !== url.origin || url.origin === "null") return false;
  if (local) return url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port;
  return url.protocol === "https:" && !url.port && !PRODUCTION_HOST_RE.test(url.hostname) &&
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname) && DISPOSABLE_LABEL.test(url.hostname.split(".")[0]);
}

const fail = code => ({ ok: false, code });

export function validateStagingTargetConfig(env, { local = false } = {}) {
  if (env.CANVAS_STAGING_BENCH_RUN !== "1") return fail("BENCH_NOT_ENABLED");
  if (env.CANVAS_STAGING_DISPOSABLE !== "1") return fail("DISPOSABLE_NOT_CONFIRMED");
  if (Object.keys(env).some(key => /^CANVAS_STAGING_(HEADER|COOKIE|TOKEN|AUTH|PROFILE|STORAGE)/i.test(key))) {
    return fail("AUTH_INPUT_FORBIDDEN");
  }
  const targetOrigin = env.CANVAS_STAGING_TARGET_URL;
  const site = env.CANVAS_STAGING_SITE_ORIGIN;
  if (!allowedOrigin(targetOrigin, local) || !allowedOrigin(site, local)) return fail("UNSAFE_ORIGIN");
  if (new URL(targetOrigin).host !== env.CANVAS_STAGING_CONFIRM_HOST) return fail("TARGET_HOST_UNCONFIRMED");
  const expectedRevision = env.CANVAS_STAGING_EXPECTED_REVISION;
  if (!HEX_SHA_40_RE.test(expectedRevision)) return fail("INVALID_EXPECTED_REVISION");
  const plugin = env.CANVAS_STAGING_PLUGIN_ID ?? "";
  const boardId = env.CANVAS_STAGING_SYNTHETIC_BOARD_ID ?? "";
  const share = boardId.slice(SYNTHETIC_BOARD_PREFIX.length);
  if (!boardId.startsWith(SYNTHETIC_BOARD_PREFIX) || !UUID.test(share) || !/^[A-Za-z0-9_.:-]{1,128}$/.test(plugin)) {
    return fail("INVALID_SYNTHETIC_TARGET");
  }
  const moveCount = Number(env.CANVAS_STAGING_MOVE_COUNT ?? 24);
  const idleWindowMs = Number(env.CANVAS_STAGING_IDLE_WINDOW_MS ?? 30_000);
  const seed = Number(env.CANVAS_STAGING_SEED ?? 20261228);
  if (!Number.isInteger(moveCount) || moveCount < 4 || moveCount > 200 || !Number.isInteger(seed) ||
      !Number.isInteger(idleWindowMs) || idleWindowMs < 1500 || idleWindowMs > 300_000) return fail("INVALID_WORKLOAD");
  return { ok: true, config: { local, targetOrigin, expectedRevision: expectedRevision.toLowerCase(),
    target: { site, plugin, share }, moveCount, idleWindowMs, seed } };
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
 * with one poll period of headroom so a single-card snapshot need not coalesce moves.
 */
export function generateVariedSendDelays({
  count = 24,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  seed = 20261228,
  minDelayMs = pollIntervalMs + 25,
  maxDelayMs = minDelayMs + pollIntervalMs,
} = {}) {
  const rand = createSeededRandom(seed);
  const delays = [];
  const quartilesSeen = new Set();
  let cumulativeMs = 0;

  for (let i = 0; i < count; i++) {
    const delay = Math.round(minDelayMs + rand() * (maxDelayMs - minDelayMs));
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
  if (beforeInstanceId !== afterInstanceId && socketStayedConnected && afterRuntime.bootedAt > beforeRuntime.bootedAt) {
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
      status: socketStayedConnected ? "unknown" : "instance_changed_after_reconnect",
      realCloudEvictionProven: false,
      socketStayedConnected,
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

export function serverDeltas(before, after) {
  const result = { status: "unknown" };
  for (const key of ["doRequests", "sqliteRowsRead", "sqliteRowsWritten"]) {
    const a = before?.[key], b = after?.[key];
    const valid = Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b >= a;
    result[key] = valid ? b - a : null;
    if (valid) result.status = "observed";
  }
  return result;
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
    metadataRefreshIntervalMs: DEFAULT_METADATA_REFRESH_INTERVAL_MS, // connectBoard periodic authoritative /api/state refresh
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
    metadataRefreshIntervalMs: DEFAULT_METADATA_REFRESH_INTERVAL_MS, // connectBoard periodic authoritative /api/state refresh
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
  const idleMetadataRefreshesPerHour = idleAssumptions.metadataRefreshIntervalMs > 0
    ? idleAssumptions.peers * (3_600_000 / idleAssumptions.metadataRefreshIntervalMs)
    : 0;
  const idleWsTransportOnly = computeBreakdown({
    workerRequests: idleWsUpgrades,
    workerCpuMs: idleWsUpgrades * 2,
    doBillableRequests: idleWsUpgrades + (idleWsIncomingSyncs / rates.wsIncomingBillingRatio),
    doActiveSeconds: (idleWsUpgrades * idleAssumptions.wsReconnectActiveMs) / 1000,
    sqliteRowsRead: idleWsUpgrades * idleAssumptions.wsReconnectSqliteReads,
    sqliteRowsWritten: idleWsUpgrades * idleAssumptions.wsReconnectSqliteWrites,
  });
  const idleWsHibernation = computeBreakdown({
    workerRequests: idleWsUpgrades + idleMetadataRefreshesPerHour,
    workerCpuMs: idleWsUpgrades * 2 + idleMetadataRefreshesPerHour * idleAssumptions.workerCpuMsPerPoll,
    doBillableRequests:
      idleWsUpgrades +
      (idleWsIncomingSyncs / rates.wsIncomingBillingRatio) +
      idleMetadataRefreshesPerHour,
    doActiveSeconds:
      (idleWsUpgrades * idleAssumptions.wsReconnectActiveMs +
        idleMetadataRefreshesPerHour * idleAssumptions.doActiveMsPerPoll) / 1000,
    sqliteRowsRead:
      idleWsUpgrades * idleAssumptions.wsReconnectSqliteReads +
      idleMetadataRefreshesPerHour * idleAssumptions.sqliteReadsPerPoll,
    sqliteRowsWritten:
      idleWsUpgrades * idleAssumptions.wsReconnectSqliteWrites +
      idleMetadataRefreshesPerHour * idleAssumptions.sqliteWritesPerPoll,
  });

  // Active board-hour
  const activePollsPerHour = activeAssumptions.peers * (3_600_000 / activeAssumptions.pollIntervalMs);
  const activeMovesPerHour = activeAssumptions.movesPerMinute * 60;
  const activeDragsPerHour = activeAssumptions.ephemeralDragFramesPerMinute * 60;
  const activeMetadataRefreshesPerHour = activeAssumptions.metadataRefreshIntervalMs > 0
    ? activeAssumptions.peers * (3_600_000 / activeAssumptions.metadataRefreshIntervalMs)
    : 0;

  const activePolling = computeBreakdown({
    workerRequests: activePollsPerHour + activeMovesPerHour,
    workerCpuMs: (activePollsPerHour + activeMovesPerHour) * activeAssumptions.workerCpuMsPerPoll,
    doBillableRequests: activePollsPerHour + activeMovesPerHour,
    doActiveSeconds: ((activePollsPerHour + activeMovesPerHour) * activeAssumptions.doActiveMsPerPoll) / 1000,
    sqliteRowsRead: activePollsPerHour * activeAssumptions.sqliteReadsPerPoll + activeMovesPerHour * activeAssumptions.sqliteReadsPerMove,
    sqliteRowsWritten: activePollsPerHour * activeAssumptions.sqliteWritesPerPoll + activeMovesPerHour * activeAssumptions.sqliteWritesPerMove,
  });

  const activeWsIncomingMessages = activeMovesPerHour + activeDragsPerHour;
  const activeWsTransportOnly = computeBreakdown({
    workerRequests: activeAssumptions.wsUpgradesPerActiveHour,
    workerCpuMs: activeAssumptions.wsUpgradesPerActiveHour * 2,
    doBillableRequests: activeAssumptions.wsUpgradesPerActiveHour + (activeWsIncomingMessages / rates.wsIncomingBillingRatio),
    doActiveSeconds: (activeWsIncomingMessages * activeAssumptions.doActiveMsPerWsMessage) / 1000,
    sqliteRowsRead: activeMovesPerHour * activeAssumptions.sqliteReadsPerMove,
    sqliteRowsWritten: activeMovesPerHour * activeAssumptions.sqliteWritesPerMove + activeDragsPerHour * activeAssumptions.sqliteWritesPerDrag,
  });
  const activeWsHibernation = computeBreakdown({
    workerRequests: activeAssumptions.wsUpgradesPerActiveHour + activeMetadataRefreshesPerHour,
    workerCpuMs:
      activeAssumptions.wsUpgradesPerActiveHour * 2 +
      activeMetadataRefreshesPerHour * activeAssumptions.workerCpuMsPerPoll,
    doBillableRequests:
      activeAssumptions.wsUpgradesPerActiveHour +
      (activeWsIncomingMessages / rates.wsIncomingBillingRatio) +
      activeMetadataRefreshesPerHour,
    doActiveSeconds:
      (activeWsIncomingMessages * activeAssumptions.doActiveMsPerWsMessage +
        activeMetadataRefreshesPerHour * activeAssumptions.doActiveMsPerPoll) / 1000,
    sqliteRowsRead:
      activeMovesPerHour * activeAssumptions.sqliteReadsPerMove +
      activeMetadataRefreshesPerHour * activeAssumptions.sqliteReadsPerPoll,
    sqliteRowsWritten:
      activeMovesPerHour * activeAssumptions.sqliteWritesPerMove +
      activeDragsPerHour * activeAssumptions.sqliteWritesPerDrag +
      activeMetadataRefreshesPerHour * activeAssumptions.sqliteWritesPerPoll,
  });

  return {
    pricingRates: rates,
    notes: [
      "Marginal per-board-hour cost beyond Workers Paid monthly included allocations; excludes the $5/mo base subscription.",
      "Outgoing WebSocket frames and setWebSocketAutoResponse('ping','pong') frames incur $0 DO compute and 0 GB-s duration per official docs.",
      "Incoming WebSocket frames are billed at 20:1 against DO compute requests per official docs.",
      "Ephemeral drag frames incur 0 SQLite writes on the WebSocket path.",
      "websocketHibernation includes the shipped connectBoard periodic authoritative /api/state metadata refresh (default 10s per peer, including presence SQLite writes); websocketTransportOnly isolates the WebSocket transport layer without periodic metadata refreshes.",
    ],
    idleBoardHour: {
      assumptions: idleAssumptions,
      polling650ms: idlePolling,
      websocketHibernation: idleWsHibernation,
      websocketTransportOnly: idleWsTransportOnly,
    },
    activeBoardHour: {
      assumptions: activeAssumptions,
      polling650ms: activePolling,
      websocketHibernation: activeWsHibernation,
      websocketTransportOnly: activeWsTransportOnly,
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
  } catch {
    return fail("HEALTH_UNREACHABLE");
  }
  if (!response.ok || response.redirected) return fail("HEALTH_HTTP_ERROR");
  const data = await response.json().catch(() => null);
  if (typeof data?.revision !== "string" || !HEX_SHA_40_RE.test(data.revision)) return fail("REVISION_UNAVAILABLE");
  if (data.revision.toLowerCase() !== expectedRevision) return fail("REVISION_MISMATCH");
  if (data.ok !== true || data.service !== "dinkus-canvas-board" || data.disposable !== true) {
    return fail("DISPOSABLE_TARGET_UNVERIFIED");
  }
  return { ok: true };
}

export async function runSyntheticStagingBenchmark({ env = process.env, local = false, fetchImpl = fetch, headless = false } = {}) {
  const gate = validateStagingTargetConfig(env, { local });
  if (!gate.ok) return { ok: false, phase: "safety_gate", error: gate };
  const cfg = gate.config;
  let browser;
  let phase = "revision_check";
  async function checkRevision() {
    phase = "revision_check";
    const result = await verifyTargetRevision({ ...cfg, fetchImpl });
    if (!result.ok) throw result;
  }
  try {
    await checkRevision();
    phase = "browser_launch";
    const req = createRequire(import.meta.url);
    let playwright;
    try {
      playwright = req("playwright");
    } catch {
      playwright = req("@playwright/test");
    }
    browser = await playwright.chromium.launch({ headless: local && headless });
    phase = "manual_login";
    if (!local || !headless) console.error("Complete ordinary EmDash sign-in and consent in both fresh windows (5 min). Do not interact afterwards.");
    const pages = await Promise.all([0, 1].map(async () => {
      const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
      const page = await context.newPage();
      // Keep bootstrap + auth intact but prevent the UI's extra polling loop.
      await page.route(`${cfg.targetOrigin}/assets/app.js`, route => route.abort());
      await page.goto(`${cfg.targetOrigin}/open?${new URLSearchParams(cfg.target)}`, { waitUntil: "commit" });
      await page.waitForURL(`${cfg.targetOrigin}/board`, { timeout: 300_000 });
      return page;
    }));
    await checkRevision();
    phase = "browser_measurement";
    const schedule = generateVariedSendDelays({ count: cfg.moveCount, seed: cfg.seed });
    const { websocket, polling650ms, reconnectFromZero, idleProbe } = await measureBoard(pages, cfg, schedule);
    await checkRevision();
    for (const result of [websocket, polling650ms]) {
      result.latency = summarizeLatencies(result.samples);
      delete result.samples;
      result.droppedCount = cfg.moveCount - result.latency.count;
      result.serverTelemetry = serverDeltas(result.before, result.after);
      delete result.before;
      delete result.after;
    }
    websocket.reconnectFromZero = reconnectFromZero;
    const { beforeRuntime, afterRuntime } = idleProbe;
    websocket.hibernationEvidence = classifyHibernationEvidence({
      ...idleProbe,
      simulated: local && beforeRuntime && afterRuntime && beforeRuntime.instanceId !== afterRuntime.instanceId,
    });
    return {
      ok: !websocket.droppedCount && !polling650ms.droppedCount && reconnectFromZero.ok && idleProbe.socketStayedConnected,
      measurementScope: {
        harness: "transport_client_only",
        includesPeriodicMetadataRefresh: false,
        note: "Aborts /assets/app.js and measures createBoardTransportClient directly; shipped-board periodic 10s /api/state metadata refresh is accounted for in costModel.*.websocketHibernation.",
      },
      target: { local, origin: cfg.targetOrigin, revision: cfg.expectedRevision },
      sendTiming: schedule, websocket, polling650ms, costModel: modelBoardHourCost(),
    };
  } catch (error) {
    // Never print Playwright errors, URLs, response bodies or page content.
    return { ok: false, phase, error: phase === "revision_check" && error?.ok === false ? error : fail("BENCHMARK_FAILED") };
  } finally {
    await browser?.close().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const result = args.length === 0 || (args.length === 1 && args[0] === "--local")
    ? await runSyntheticStagingBenchmark({ local: args.length === 1 }) : fail("INVALID_ARGUMENTS");
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}
