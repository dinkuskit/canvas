import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { BudgetGate, isBridgeBudgetError, runWithBudget, SANDBOX_BRIDGE_LIMIT } from "../src/budget.ts";

const DEFAULT_CEILING = 27;

/**
 * Independent outer host-boundary bridge spy (D3). Never shares runtime code
 * with plugin/src/budget.ts so the plugin gate cannot act as its own oracle.
 */
function createOuterSpy(rawCtx, { limit = SANDBOX_BRIDGE_LIMIT, label = "host-spy" } = {}) {
  let calls = 0;
  let overflowError = null;
  const trace = [];

  const debit = name => {
    calls += 1;
    trace.push(name);
    if (calls > limit) {
      const error = new Error(`${label}: sandbox bridge call ${calls} exceeded ${limit} (${name})`);
      if (!overflowError) overflowError = error;
      throw error;
    }
  };

  const wrapNs = (target, nsName) => {
    if (!target || typeof target !== "object") return target;
    return new Proxy(target, {
      get(obj, key) {
        const value = Reflect.get(obj, key, obj);
        if (typeof value !== "function") return value;
        return (...args) => {
          debit(`${nsName}.${String(key)}`);
          return value.apply(obj, args);
        };
      },
    });
  };

  const storage = rawCtx.storage && typeof rawCtx.storage === "object"
    ? new Proxy(rawCtx.storage, {
        get(obj, col) {
          const table = Reflect.get(obj, col, obj);
          return table && typeof table === "object" ? wrapNs(table, `storage.${String(col)}`) : table;
        },
      })
    : rawCtx.storage;

  const ctx = {
    ...rawCtx,
    ...(rawCtx.storage ? { storage } : {}),
    ...(rawCtx.kv ? { kv: wrapNs(rawCtx.kv, "kv") } : {}),
    ...(rawCtx.settings ? { settings: wrapNs(rawCtx.settings, "settings") } : {}),
    ...(rawCtx.http ? { http: wrapNs(rawCtx.http, "http") } : {}),
    ...(rawCtx.email ? { email: wrapNs(rawCtx.email, "email") } : {}),
    ...(rawCtx.cron ? { cron: wrapNs(rawCtx.cron, "cron") } : {}),
    ...(rawCtx.log ? { log: wrapNs(rawCtx.log, "log") } : {}),
    ...(rawCtx.users ? { users: wrapNs(rawCtx.users, "users") } : {}),
    ...(rawCtx.media ? { media: wrapNs(rawCtx.media, "media") } : {}),
    ...(rawCtx.content ? { content: wrapNs(rawCtx.content, "content") } : {}),
  };

  const assertWithinBudget = () => {
    if (overflowError) throw overflowError;
    if (calls > limit) {
      throw new Error(`${label}: sandbox bridge calls ${calls} exceeded ${limit}`);
    }
  };

  return {
    ctx,
    get calls() { return calls; },
    get trace() { return trace.slice(); },
    assertWithinBudget,
  };
}

async function withOuterBridgeSpy(rawCtx, options, fn) {
  const spy = createOuterSpy(rawCtx, options);
  try {
    const result = await fn(spy.ctx, spy);
    return { result, calls: spy.calls, trace: spy.trace };
  } finally {
    spy.assertWithinBudget();
  }
}

function encodeTestCursor(index) {
  return `cursor:${index}`;
}

function decodeTestCursor(cursor) {
  if (!cursor) return 0;
  const match = /^cursor:(\d+)$/.exec(cursor);
  if (!match) throw new Error(`Invalid cursor: ${cursor}`);
  return Number(match[1]);
}

function matchesWhere(value, where) {
  if (!where) return true;
  for (const [field, cond] of Object.entries(where)) {
    const actual = value[field];
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      if ("gt" in cond && !(actual > cond.gt)) return false;
      if ("gte" in cond && !(actual >= cond.gte)) return false;
      if ("lt" in cond && !(actual < cond.lt)) return false;
      if ("lte" in cond && !(actual <= cond.lte)) return false;
      if ("in" in cond && !cond.in.includes(actual)) return false;
      continue;
    }
    if (actual !== cond) return false;
  }
  return true;
}

function makeCollection({ ignoreWhere = false, maxPageSize = 100, onGetVersioned, onCompareAndSet, onCompareAndDelete } = {}) {
  const rows = new Map();
  let revSeq = 0;

  return {
    rows,
    seed(id, data) {
      rows.set(id, { value: structuredClone(data), revision: `rev-${++revSeq}` });
    },
    async get(id) {
      return rows.has(id) ? structuredClone(rows.get(id).value) : null;
    },
    async put(id, data) {
      rows.set(id, { value: structuredClone(data), revision: `rev-${++revSeq}` });
    },
    async delete(id) {
      return rows.delete(id);
    },
    async getVersioned(id) {
      if (onGetVersioned) await onGetVersioned(id, rows);
      return rows.has(id) ? structuredClone(rows.get(id)) : null;
    },
    async compareAndSet(id, expectedRevision, data) {
      if (onCompareAndSet) {
        const override = await onCompareAndSet(id, expectedRevision, data, rows);
        if (override !== undefined) return override;
      }
      const current = rows.get(id);
      if ((current?.revision ?? null) !== expectedRevision) return { applied: false };
      const next = { value: structuredClone(data), revision: `rev-${++revSeq}` };
      rows.set(id, next);
      return { applied: true, revision: next.revision };
    },
    async compareAndDelete(id, expectedRevision) {
      if (onCompareAndDelete) await onCompareAndDelete(id, expectedRevision, rows);
      const current = rows.get(id);
      if (!current || current.revision !== expectedRevision) return { applied: false };
      rows.delete(id);
      return { applied: true };
    },
    async updateIf(id, { where = {}, set = {} }) {
      const current = rows.get(id);
      if (!current || !matchesWhere(current.value, where)) return { applied: false };
      const next = { value: { ...structuredClone(current.value), ...structuredClone(set) }, revision: `rev-${++revSeq}` };
      rows.set(id, next);
      return { applied: true, data: structuredClone(next.value) };
    },
    async query(opts = {}) {
      const limit = Math.min(opts.limit ?? 50, maxPageSize);
      const entries = [...rows.entries()]
        .map(([id, row]) => ({ id, data: structuredClone(row.value) }))
        .filter(item => ignoreWhere || matchesWhere(item.data, opts.where));
      if (opts.orderBy?.createdAt) {
        const dir = opts.orderBy.createdAt === "desc" ? -1 : 1;
        entries.sort((a, b) => dir * String(a.data.createdAt ?? "").localeCompare(String(b.data.createdAt ?? "")) || a.id.localeCompare(b.id));
      }
      const offset = decodeTestCursor(opts.cursor);
      const slice = entries.slice(offset, offset + limit);
      const hasMore = offset + limit < entries.length;
      return {
        items: slice,
        hasMore,
        ...(hasMore ? { cursor: encodeTestCursor(offset + slice.length) } : {}),
      };
    },
  };
}

function makeKv({ onCompareAndSet } = {}) {
  const entries = new Map();
  let revSeq = 0;
  return {
    entries,
    async get(key) {
      return entries.has(key) ? structuredClone(entries.get(key).value) : null;
    },
    async set(key, value) {
      entries.set(key, { value: structuredClone(value), revision: `kv-${++revSeq}` });
    },
    async delete(key) {
      return entries.delete(key);
    },
    async getVersioned(key) {
      return entries.has(key) ? structuredClone(entries.get(key)) : null;
    },
    async compareAndSet(key, expectedRevision, value) {
      const current = entries.get(key);
      if ((current?.revision ?? null) !== expectedRevision) return { applied: false };
      const next = { value: structuredClone(value), revision: `kv-${++revSeq}` };
      entries.set(key, next);
      if (onCompareAndSet) await onCompareAndSet(key, value, next, entries);
      return { applied: true, revision: next.revision };
    },
    async compareAndDelete(key, expectedRevision) {
      const current = entries.get(key);
      if (!current || current.revision !== expectedRevision) return { applied: false };
      entries.delete(key);
      return { applied: true };
    },
  };
}

function makeFullContext({ boardUrl = "https://board.example/open", sharesOpts, proposalsOpts, kvOpts } = {}) {
  const scheduled = [];
  const shares = makeCollection(sharesOpts);
  const proposals = makeCollection(proposalsOpts);
  const kv = makeKv(kvOpts);
  const noopAsync = async () => null;
  const ctx = {
    plugin: { id: "dinkus-canvas", version: "0.1.0" },
    site: { url: "https://shop.example", name: "Shop", locale: "en" },
    url: path => `https://shop.example${path}`,
    storage: { shares, proposals },
    kv,
    settings: { get: async key => (key === "boardUrl" ? boardUrl : null) },
    http: { fetch: async () => new Response("ok") },
    email: { send: noopAsync },
    cron: {
      scheduled,
      schedule: async (name, opts) => {
        const idx = scheduled.findIndex(item => item.name === name);
        const task = { name, schedule: opts.schedule, data: opts.data };
        if (idx === -1) scheduled.push(task);
        else scheduled[idx] = task;
      },
      cancel: async name => {
        const idx = scheduled.findIndex(item => item.name === name);
        if (idx !== -1) scheduled.splice(idx, 1);
      },
      list: async () => scheduled.map(item => ({ ...item, nextRunAt: "", lastRunAt: null })),
    },
    log: { debug: noopAsync, info: noopAsync, warn: noopAsync, error: noopAsync },
    users: { get: noopAsync, getByEmail: noopAsync, list: async () => ({ items: [], hasMore: false }) },
    media: { get: noopAsync, list: async () => ({ items: [], hasMore: false }) },
    content: { get: noopAsync, list: async () => ({ items: [], hasMore: false }) },
  };
  return { ctx, shares, proposals, kv, scheduled };
}

function makeExpiredShare(index, nowMs = Date.now()) {
  const createdAt = new Date(nowMs - (1000 + index) * 60_000).toISOString();
  const expiresAt = new Date(nowMs - (index + 1) * 1_000).toISOString();
  return {
    v: 2,
    entryId: `page-${index}`,
    target: { field: "title" },
    label: "Page title",
    text: `Expired headline ${index}`,
    limit: 160,
    sharedBy: "Pat",
    createdAt,
    expiresAt,
    primaryDesignId: `dsn_exp_${index}`,
    designs: [{
      placementId: `plc_exp_${index}`,
      designId: `dsn_exp_${index}`,
      pageId: `page-${index}`,
      pageTitle: `Page ${index}`,
      route: `/page-${index}`,
      revisionId: `rev_exp_${index}`,
      target: { field: "title" },
      label: "Page title",
      before: `Expired headline ${index}`,
      text: `Expired headline ${index}`,
      limit: 160,
      by: "Pat",
      createdAt,
    }],
  };
}

function makeLiveShare(index, nowMs = Date.now()) {
  const createdAt = new Date(nowMs - 60_000).toISOString();
  const expiresAt = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
  return {
    v: 2,
    entryId: `live-page-${index}`,
    target: { field: "title" },
    label: "Page title",
    text: `Live headline ${index}`,
    limit: 160,
    sharedBy: "Pat",
    createdAt,
    expiresAt,
    primaryDesignId: `dsn_live_${index}`,
    designs: [{
      placementId: "shared-headline",
      designId: `dsn_live_${index}`,
      pageId: `live-page-${index}`,
      pageTitle: `Live Page ${index}`,
      route: "/live",
      revisionId: "rev_live",
      target: { field: "title" },
      label: "Page title",
      before: `Live headline ${index}`,
      text: `Live headline ${index}`,
      limit: 160,
      by: "Pat",
      createdAt,
    }],
  };
}

function editorPanelRoute(input) {
  return {
    input,
    request: { url: "https://shop.example/_emdash/api/plugins/dinkus-canvas/editor/panel", method: "POST", headers: {} },
    user: { id: "user-1", name: "Pat" },
    ui: { surface: "content-editor-panel", entry: { collection: "pages", id: "home" } },
  };
}

test("outer host-boundary finally spy meters all 10 namespaces, catches swallowed overflows, and verifies BudgetGate algebra", async () => {
  const { ctx } = makeFullContext();

  // Outer spy meters all 10 namespaces including nested storage collections and detached methods.
  const { calls } = await withOuterBridgeSpy(ctx, { label: "all-10-namespaces" }, async metered => {
    const getSetting = metered.settings.get;
    await getSetting("boardUrl");
    await metered.storage.shares.get("missing");
    await metered.kv.get("k");
    await metered.http.fetch("https://example.invalid");
    await metered.email.send({ to: "pat@example.test", subject: "s", text: "t" });
    await metered.cron.list();
    await metered.log.info("ok");
    await metered.users.get("u1");
    await metered.media.get("m1");
    await metered.content.get("pages", "home");
  });
  assert.equal(calls, 10);

  // Even when a handler catches the 31st-call error, the outer spy finally still rejects.
  await assert.rejects(
    () => withOuterBridgeSpy(ctx, { label: "swallowed-31" }, async metered => {
      for (let i = 0; i < 30; i += 1) {
        await metered.storage.shares.get(`s-${i}`);
      }
      try {
        await metered.kv.get("overflow");
      } catch {
        // Swallowed inside handler.
      }
      return { ok: true };
    }),
    /swallowed-31: sandbox bridge call 31 exceeded 30 \(kv\.get\)/,
  );

  // BudgetGate reservation algebra & fail-closed behavior.
  const gate = new BudgetGate(ctx, "gate-algebra");
  for (const invalid of [-1, 0.5, NaN, Infinity, 31]) {
    assert.throws(() => gate.canAfford(invalid), RangeError);
    await assert.rejects(() => gate.reserve(invalid, async () => {}), RangeError);
  }
  assert.equal(gate.canAfford(0), true);
  assert.equal(gate.canAfford(30), true);

  // Unknown bridge surface fails closed.
  assert.throws(() => gate.ctx.unknownSurface, /unknown bridge surface "unknownSurface"/);

  // Scoped and nested reservations never manufacture capacity and release unused room.
  await gate.reserve(5, async (scopedCtx, scope) => {
    assert.equal(gate.reserved, 5);
    assert.equal(gate.remaining(), 25);
    await scopedCtx.settings.get("boardUrl");
    assert.equal(gate.spent, 1);
    assert.equal(gate.reserved, 4);
    assert.equal(gate.remaining(), 25);
    await scope.reserve(2, async nestedCtx => {
      assert.equal(gate.reserved, 4);
      assert.equal(gate.remaining(), 25);
      await nestedCtx.kv.get("k1");
    });
    // Unused 1 from nested returned to parent scope.
    assert.equal(gate.spent, 2);
    assert.equal(gate.reserved, 3);
    assert.equal(gate.remaining(), 25);
  });
  assert.equal(gate.spent, 2);
  assert.equal(gate.reserved, 0);
  assert.equal(gate.remaining(), 28);

  // Exhaustion is symbol-branded and counts failed bridge calls without refund.
  const failingCtx = {
    ...ctx,
    kv: {
      ...ctx.kv,
      get: async () => { throw new Error("kv down"); },
    },
  };
  await assert.rejects(
    () => runWithBudget(failingCtx, "exhaust", async (bCtx, bGate) => {
      await assert.rejects(() => bCtx.kv.get("boom"), /kv down/);
      assert.equal(bGate.spent, 1, "failed bridge call must remain debited");
      for (let i = 0; i < 29; i += 1) {
        await bCtx.settings.get("boardUrl");
      }
      await bCtx.settings.get("boardUrl");
    }),
    err => isBridgeBudgetError(err),
  );
});

test("manifest completeness: every declared route and hook executes within <= 27 calls under outer spy", async () => {
  const manifest = JSON.parse(await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8"));
  const declaredRoutes = manifest.routes.map(r => (typeof r === "string" ? r : r.name)).sort();
  const declaredHooks = manifest.hooks.map(h => (typeof h === "string" ? h : h.name)).sort();

  assert.deepEqual(declaredRoutes, Object.keys(plugin.routes).sort());
  assert.deepEqual(declaredHooks, Object.keys(plugin.hooks).sort());
  assert.deepEqual(declaredRoutes, ["admin", "board/open", "board/propose", "editor/panel"]);
  assert.deepEqual(declaredHooks, ["cron", "plugin:activate", "plugin:install"]);

  const { ctx, shares } = makeFullContext();
  const shareId = crypto.randomUUID();
  shares.seed(shareId, makeLiveShare(1));

  const counts = {};
  for (const hookName of declaredHooks) {
    const res = await withOuterBridgeSpy(ctx, { label: `hook:${hookName}` }, metered =>
      plugin.hooks[hookName](hookName === "cron" ? { name: "canvas-share-cleanup", scheduledAt: new Date().toISOString() } : {}, metered),
    );
    counts[`hook:${hookName}`] = res.calls;
    assert.ok(res.calls <= DEFAULT_CEILING, `hook:${hookName} used ${res.calls} > ${DEFAULT_CEILING}`);
  }

  const routeInputs = {
    admin: { input: { type: "page_load" } },
    "editor/panel": editorPanelRoute({ type: "panel_load" }),
    "board/open": { input: { share: shareId } },
    "board/propose": { input: { share: shareId, text: "Suggested new headline" }, user: { id: "u1", name: "Collab" } },
  };
  for (const routeName of declaredRoutes) {
    const res = await withOuterBridgeSpy(ctx, { label: `route:${routeName}` }, metered =>
      plugin.routes[routeName].handler(routeInputs[routeName], metered),
    );
    counts[`route:${routeName}`] = res.calls;
    assert.ok(res.calls <= DEFAULT_CEILING, `route:${routeName} used ${res.calls} > ${DEFAULT_CEILING}`);
  }
  assert.deepEqual(counts, {
    "hook:cron": 2,
    "hook:plugin:activate": 1,
    "hook:plugin:install": 1,
    "route:admin": 3,
    "route:board/open": 2,
    "route:board/propose": 3,
    "route:editor/panel": 3,
  });
});

test("read/render paths with 28+ expired shares do zero inline deletes and stay <= 27 calls", async () => {
  const nowMs = Date.now();

  // 1. Indexed where-filtering store with 50 expired shares + 1 live share.
  const indexed = makeFullContext();
  for (let i = 0; i < 50; i += 1) indexed.shares.seed(crypto.randomUUID(), makeExpiredShare(i, nowMs));
  const liveId = crypto.randomUUID();
  indexed.shares.seed(liveId, makeLiveShare(1, nowMs));

  const panelIndexed = await withOuterBridgeSpy(indexed.ctx, { label: "panel-50-expired-indexed" }, metered =>
    plugin.routes["editor/panel"].handler(editorPanelRoute({ type: "panel_load" }), metered),
  );
  assert.equal(panelIndexed.calls, 3);
  assert.equal(indexed.shares.rows.size, 51, "read path must not delete expired shares");
  assert.equal(panelIndexed.trace.some(c => c.includes("delete") || c.includes("put") || c.includes("compareAndSet")), false);

  const adminIndexed = await withOuterBridgeSpy(indexed.ctx, { label: "admin-50-expired-indexed" }, metered =>
    plugin.routes.admin.handler({ input: { type: "page_load" } }, metered),
  );
  assert.equal(adminIndexed.calls, 3);
  assert.equal(indexed.shares.rows.size, 51);

  // 2. Unfiltered paginated store (ignores where, page size 10) with 28 expired shares + 0 live shares.
  const unfiltered = makeFullContext({ sharesOpts: { ignoreWhere: true, maxPageSize: 10 } });
  for (let i = 0; i < 28; i += 1) unfiltered.shares.seed(crypto.randomUUID(), makeExpiredShare(i, nowMs));

  const panelUnfiltered = await withOuterBridgeSpy(unfiltered.ctx, { label: "panel-28-expired-unfiltered" }, metered =>
    plugin.routes["editor/panel"].handler(editorPanelRoute({ type: "panel_load" }), metered),
  );
  assert.equal(panelUnfiltered.calls, 5, "2 calls + 3 pages of 10 = 5 calls");
  assert.equal(unfiltered.shares.rows.size, 28, "must leave all 28 expired shares untouched on read");
  assert.equal(panelUnfiltered.trace.some(c => c.includes("delete")), false);
  assert.equal(
    panelUnfiltered.result.blocks.some(b => b.type === "actions" && b.elements.some(e => e.action_id === "unshare")),
    false,
    "expired shares must be filtered out in memory",
  );
});

test("truncated scans refuse duplicate live board creation, multi-page live share is reused, and concurrent share creates only 1 board", async () => {
  const nowMs = Date.now();
  const draft = {
    entryId: "home",
    baseRevision: "rev-1",
    fields: { title: "Home", layout: [] },
  };
  const shareSubmit = editorPanelRoute({
    type: "form_submit",
    action_id: "share",
    values: { target: "title", variant: "Fresh Headline" },
    draft,
  });

  // 1. Truncated scan: 600 expired shares in an unfiltered store (maxPageSize 100 > 5 scan pages -> truncated).
  const truncatedStore = makeFullContext({ sharesOpts: { ignoreWhere: true, maxPageSize: 100 } });
  for (let i = 0; i < 600; i += 1) truncatedStore.shares.seed(crypto.randomUUID(), makeExpiredShare(i, nowMs));
  // Even if a live share sits beyond the scan cap, truncated scan must refuse creating a duplicate board!
  const hiddenLiveId = crypto.randomUUID();
  truncatedStore.shares.seed(hiddenLiveId, {
    ...makeLiveShare(999, nowMs),
    createdAt: new Date(nowMs).toISOString(),
  });

  const truncatedRes = await withOuterBridgeSpy(truncatedStore.ctx, { label: "share-truncated-scan" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmit, metered),
  );
  assert.ok(truncatedRes.calls <= DEFAULT_CEILING, `expected <= ${DEFAULT_CEILING}, got ${truncatedRes.calls}`);
  assert.equal(truncatedRes.result.toast?.type, "error");
  assert.match(truncatedRes.result.toast?.message ?? "", /cleanup/i);
  assert.equal(truncatedStore.shares.rows.size, 601, "must create 0 duplicate live boards when scan truncates");

  // 2. Live share on page 2 behind 28 expired shares (maxPageSize 20): finds and updates existing live board!
  const behindExpired = makeFullContext({ sharesOpts: { ignoreWhere: true, maxPageSize: 20 } });
  for (let i = 0; i < 28; i += 1) behindExpired.shares.seed(crypto.randomUUID(), makeExpiredShare(i, nowMs));
  const existingLiveId = crypto.randomUUID();
  behindExpired.shares.seed(existingLiveId, makeLiveShare(1, nowMs));

  const updateRes = await withOuterBridgeSpy(behindExpired.ctx, { label: "share-behind-28-expired" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmit, metered),
  );
  assert.ok(updateRes.calls <= DEFAULT_CEILING, `expected <= ${DEFAULT_CEILING}, got ${updateRes.calls}`);
  assert.equal(updateRes.result.toast?.type, "success");
  assert.equal(behindExpired.shares.rows.size, 29, "must reuse existing live board rather than creating a second");
  assert.equal(behindExpired.shares.rows.get(existingLiveId).value.designs.length, 2);

  // 3. Non-truncated 28 expired shares + 0 live shares: creates 1 live board without inline deletes.
  const nonTruncated = makeFullContext({ sharesOpts: { ignoreWhere: true, maxPageSize: 100 } });
  for (let i = 0; i < 28; i += 1) nonTruncated.shares.seed(crypto.randomUUID(), makeExpiredShare(i, nowMs));
  const createdRes = await withOuterBridgeSpy(nonTruncated.ctx, { label: "share-28-expired-non-truncated" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmit, metered),
  );
  assert.ok(createdRes.calls <= DEFAULT_CEILING, `expected <= ${DEFAULT_CEILING}, got ${createdRes.calls}`);
  assert.equal(createdRes.result.toast?.type, "success");
  assert.equal(nonTruncated.shares.rows.size, 29);

  // 4. Concurrent share creation when 0 live shares exist: KV fence guarantees at most 1 live board!
  const concurrent = makeFullContext();
  const submitB = editorPanelRoute({
    type: "form_submit",
    action_id: "share",
    values: { target: "title", variant: "Competing Headline" },
    draft,
  });
  const [resA, resB] = await Promise.all([
    withOuterBridgeSpy(concurrent.ctx, { label: "concurrent-share-a" }, metered =>
      plugin.routes["editor/panel"].handler(shareSubmit, metered),
    ),
    withOuterBridgeSpy(concurrent.ctx, { label: "concurrent-share-b" }, metered =>
      plugin.routes["editor/panel"].handler(submitB, metered),
    ),
  ]);
  assert.ok(resA.calls <= DEFAULT_CEILING);
  assert.ok(resB.calls <= DEFAULT_CEILING);
  assert.equal(concurrent.shares.rows.size, 1, "concurrent share creation must produce exactly 1 live board");
});

test("bounded conditional cron sweep cleans 28+ expired shares within <= 27 calls/tick and preserves concurrently renewed shares", async () => {
  const nowMs = Date.now();
  const renewedId = crypto.randomUUID();
  let renewedTriggered = false;

  const { ctx, shares, kv } = makeFullContext({
    sharesOpts: {
      onGetVersioned: async (id, rows) => {
        if (id === renewedId && !renewedTriggered) {
          renewedTriggered = true;
          // Simulate concurrent renewal right before compareAndDelete runs.
          const current = rows.get(id);
          if (current) {
            rows.set(id, {
              value: { ...current.value, expiresAt: new Date(nowMs + 86_400_000).toISOString() },
              revision: "rev-renewed",
            });
          }
        }
      },
    },
  });

  // Seed 30 expired shares, 1 share about to be renewed concurrently, and 1 live share.
  for (let i = 0; i < 30; i += 1) shares.seed(crypto.randomUUID(), makeExpiredShare(i, nowMs));
  shares.seed(renewedId, makeExpiredShare(999, nowMs));
  const liveId = crypto.randomUUID();
  shares.seed(liveId, makeLiveShare(1, nowMs));

  const tickCalls = [];
  for (let tick = 0; tick < 6; tick += 1) {
    const res = await withOuterBridgeSpy(ctx, { label: `cron-tick-${tick}` }, metered =>
      plugin.hooks.cron({ name: "canvas-share-cleanup", scheduledAt: new Date(nowMs).toISOString() }, metered),
    );
    tickCalls.push(res.calls);
    assert.ok(res.calls <= DEFAULT_CEILING, `cron tick ${tick} used ${res.calls} > ${DEFAULT_CEILING}`);
    if (shares.rows.size === 2 && !kv.entries.has("share_cleanup_cursor")) break;
  }

  assert.equal(renewedTriggered, true, "concurrent renewal scenario should have exercised conditional delete protection");
  assert.equal(shares.rows.has(liveId), true, "live share must survive cron sweep");
  assert.equal(shares.rows.has(renewedId), true, "concurrently renewed share must survive conditional delete");
  assert.equal(shares.rows.size, 2, "all 30 non-renewed expired shares must be deleted");
  assert.equal(kv.entries.has("share_cleanup_cursor"), false, "cursor must clear after sweep completes");
  assert.ok(tickCalls.length >= 3, `expected multi-tick bounded sweep, ran ${tickCalls.length} ticks (${tickCalls.join(",")})`);
});

test("board_open with 60 designs across 30 and 60 distinct pages stays <= 27 calls and preserves wire contract", async () => {
  const nowMs = Date.now();

  for (const pageCount of [30, 60]) {
    const { ctx, shares, proposals } = makeFullContext();
    const shareId = crypto.randomUUID();
    const designs = Array.from({ length: pageCount }, (_, i) => ({
      placementId: i === 0 ? "shared-headline" : `plc_${i}`,
      designId: `dsn_${i}`,
      pageId: `page-${i}`,
      pageTitle: `Page ${i}`,
      route: `/page-${i}`,
      revisionId: `rev_${i}`,
      target: { field: "title" },
      label: "Page title",
      before: `Before ${i}`,
      text: `Headline ${i}`,
      limit: 160,
      by: "Pat",
      createdAt: new Date(nowMs + i).toISOString(),
    }));

    shares.seed(shareId, {
      v: 2,
      entryId: "page-0",
      target: { field: "title" },
      label: "Page title",
      text: "Headline 0",
      limit: 160,
      sharedBy: "Pat",
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      primaryDesignId: "dsn_0",
      designs,
    });

    for (let i = 0; i < pageCount; i += 1) {
      proposals.seed(crypto.randomUUID(), {
        entryId: `page-${i}`,
        target: { field: "title" },
        label: "Page title",
        before: `Before ${i}`,
        text: `Board reply ${i}`,
        by: "Collab",
        source: "board",
        status: "open",
        designId: `dsn_${i}`,
        createdAt: new Date(nowMs + i).toISOString(),
      });
      proposals.seed(crypto.randomUUID(), {
        entryId: `page-${i}`,
        target: { field: "title" },
        label: "Page title",
        before: `Before ${i}`,
        text: `Editor reply ${i}`,
        by: "Pat",
        source: "editor",
        status: "open",
        createdAt: new Date(nowMs + i).toISOString(),
      });
    }

    const res = await withOuterBridgeSpy(ctx, { label: `board-open-P${pageCount}` }, metered =>
      plugin.routes["board/open"].handler({ input: { share: shareId } }, metered),
    );
    assert.equal(res.calls, 2, `board/open with P=${pageCount} must take 2 bridge calls, took ${res.calls}`);
    assert.deepEqual(
      Object.keys(res.result).sort(),
      ["boardId", "designs", "expiresAt", "label", "limit", "proposals", "text", "title"],
    );
    assert.equal(res.result.designs.length, pageCount);
    assert.equal(res.result.proposals.length, pageCount);
  }

  // Paginated board_open across 250 board proposals (3 pages of 100) stays <= 27 calls without dropping proposals.
  const { ctx, shares, proposals } = makeFullContext();
  const shareId = crypto.randomUUID();
  const designs = Array.from({ length: 60 }, (_, i) => ({
    placementId: `plc_${i}`,
    designId: `dsn_${i}`,
    pageId: `page-${i}`,
    pageTitle: `Page ${i}`,
    route: `/page-${i}`,
    revisionId: `rev_${i}`,
    target: { field: "title" },
    label: "Page title",
    before: `Before ${i}`,
    text: `Headline ${i}`,
    limit: 160,
    by: "Pat",
    createdAt: new Date(nowMs + i).toISOString(),
  }));
  shares.seed(shareId, {
    v: 2,
    entryId: "page-0",
    target: { field: "title" },
    label: "Page title",
    text: "Headline 0",
    limit: 160,
    sharedBy: "Pat",
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
    primaryDesignId: "dsn_0",
    designs,
  });
  for (let i = 0; i < 250; i += 1) {
    const p = i % 60;
    proposals.seed(crypto.randomUUID(), {
      entryId: `page-${p}`,
      target: { field: "title" },
      label: "Page title",
      before: `Before ${p}`,
      text: `Reply ${i}`,
      by: "Collab",
      source: "board",
      status: "open",
      designId: `dsn_${p}`,
      createdAt: new Date(nowMs + i).toISOString(),
    });
  }
  const pagedRes = await withOuterBridgeSpy(ctx, { label: "board-open-250-proposals" }, metered =>
    plugin.routes["board/open"].handler({ input: { share: shareId } }, metered),
  );
  assert.equal(pagedRes.calls, 4, "1 share.get + 3 proposals.query pages = 4 calls");
  assert.equal(pagedRes.result.proposals.length, 250);
});

test("in-progress active_share claim blocks concurrent overwrite until row exists, reclaims stale leases, and releases on failure", async () => {
  const draft = {
    entryId: "home",
    baseRevision: "rev-1",
    fields: { title: "Home", layout: [] },
  };
  const shareSubmitA = editorPanelRoute({
    type: "form_submit",
    action_id: "share",
    values: { target: "title", variant: "Headline A" },
    draft,
  });
  const shareSubmitB = editorPanelRoute({
    type: "form_submit",
    action_id: "share",
    values: { target: "title", variant: "Headline B" },
    draft,
  });

  // 1. Deterministic pause: request A claims active_share and pauses before inserting its shares row.
  let resolveClaimed;
  const aClaimed = new Promise(resolve => { resolveClaimed = resolve; });
  let releaseInsert;
  const allowInsert = new Promise(resolve => { releaseInsert = resolve; });
  let pausedOnce = false;

  const paused = makeFullContext({
    sharesOpts: {
      onCompareAndSet: async (_id, expectedRevision) => {
        if (expectedRevision === null && !pausedOnce) {
          pausedOnce = true;
          resolveClaimed();
          await allowInsert;
        }
      },
    },
  });

  const promiseA = withOuterBridgeSpy(paused.ctx, { label: "in-progress-claim-a" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmitA, metered),
  );
  await aClaimed;

  const claimSnapshot = structuredClone(paused.kv.entries.get("active_share"));
  assert.ok(claimSnapshot, "request A must hold active_share claim before inserting row");
  assert.equal(claimSnapshot.value.state, "pending");
  assert.equal(paused.shares.rows.size, 0, "request A has not inserted shares row yet");

  // While A is paused between KV claim and share insert, request B arrives.
  const resB = await withOuterBridgeSpy(paused.ctx, { label: "in-progress-claim-b" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmitB, metered),
  );
  assert.ok(resB.calls <= DEFAULT_CEILING);
  assert.equal(resB.result.toast?.type, "error");
  assert.match(resB.result.toast?.message ?? "", /try again/i);
  assert.deepEqual(
    paused.kv.entries.get("active_share"),
    claimSnapshot,
    "request B must not overwrite request A's active in-progress claim",
  );
  assert.equal(paused.shares.rows.size, 0, "request B must not create a competing live board");

  // Resume request A: it inserts its shares row and promotes the claim to active.
  releaseInsert();
  const resA = await promiseA;
  assert.ok(resA.calls <= DEFAULT_CEILING);
  assert.equal(resA.result.toast?.type, "success");
  assert.equal(paused.shares.rows.size, 1, "exactly 1 live board must exist");
  assert.equal(paused.shares.rows.has(claimSnapshot.value.shareId), true);
  assert.equal(paused.kv.entries.get("active_share")?.value?.state, "active");

  // Retrying request B after A finishes reuses A's single live board.
  const retryB = await withOuterBridgeSpy(paused.ctx, { label: "in-progress-claim-b-retry" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmitB, metered),
  );
  assert.ok(retryB.calls <= DEFAULT_CEILING);
  assert.equal(retryB.result.toast?.type, "success");
  assert.equal(paused.shares.rows.size, 1);
  assert.equal(paused.shares.rows.get(claimSnapshot.value.shareId).value.designs.length, 2);

  // Stopping sharing on the active board and immediately re-sharing (<30s) works without lockout.
  const designsAfterRetry = paused.shares.rows.get(claimSnapshot.value.shareId).value.designs;
  for (const design of designsAfterRetry) {
    const unshareRes = await withOuterBridgeSpy(paused.ctx, { label: "unshare-before-reshare" }, metered =>
      plugin.routes["editor/panel"].handler(editorPanelRoute({
        type: "block_action",
        action_id: "unshare",
        value: `${claimSnapshot.value.shareId}:${design.designId}`,
        draft,
      }), metered),
    );
    assert.equal(unshareRes.result.toast?.type, "success");
  }
  assert.equal(paused.shares.rows.size, 0);
  const reshareRes = await withOuterBridgeSpy(paused.ctx, { label: "immediate-reshare" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmitA, metered),
  );
  assert.ok(reshareRes.calls <= DEFAULT_CEILING);
  assert.equal(reshareRes.result.toast?.type, "success");
  assert.equal(paused.shares.rows.size, 1, "unshare + immediate re-share must succeed");

  // 2. Stale/abandoned in-progress claim (>30s old, missing row) is reclaimed cleanly.
  const stale = makeFullContext();
  const staleNow = Date.now();
  await stale.kv.set("active_share", {
    shareId: crypto.randomUUID(),
    expiresAt: new Date(staleNow + 7 * 24 * 60 * 60 * 1000).toISOString(),
    claimedAt: new Date(staleNow - 31_000).toISOString(),
    leaseUntil: new Date(staleNow - 1_000).toISOString(),
    state: "pending",
  });
  const reclaimedRes = await withOuterBridgeSpy(stale.ctx, { label: "reclaim-stale-claim" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmitA, metered),
  );
  assert.ok(reclaimedRes.calls <= DEFAULT_CEILING);
  assert.equal(reclaimedRes.result.toast?.type, "success");
  assert.equal(stale.shares.rows.size, 1);
  assert.equal(stale.kv.entries.get("active_share")?.value?.state, "active");

  // 3. Create failure releases the pending claim immediately so the next request succeeds without waiting.
  let failCreateOnce = true;
  const releaseOnFail = makeFullContext({
    sharesOpts: {
      onCompareAndSet: async (_id, expectedRevision) => {
        if (expectedRevision === null && failCreateOnce) {
          failCreateOnce = false;
          return { applied: false };
        }
      },
    },
  });
  const failedCreate = await withOuterBridgeSpy(releaseOnFail.ctx, { label: "create-fail-release" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmitA, metered),
  );
  assert.ok(failedCreate.calls <= DEFAULT_CEILING);
  assert.equal(failedCreate.result.toast?.type, "error");
  assert.equal(releaseOnFail.kv.entries.has("active_share"), false, "pending claim must be released on create failure");
  const afterRelease = await withOuterBridgeSpy(releaseOnFail.ctx, { label: "after-release-succeeds" }, metered =>
    plugin.routes["editor/panel"].handler(shareSubmitB, metered),
  );
  assert.ok(afterRelease.calls <= DEFAULT_CEILING);
  assert.equal(afterRelease.result.toast?.type, "success");
  assert.equal(releaseOnFail.shares.rows.size, 1);
});

test("removeSharedDesign retries transient concurrent edits within budget and surfaces unresolved conflicts without false stopped toast", async () => {
  const nowMs = Date.now();
  const createdAt = new Date(nowMs - 10_000).toISOString();
  const expiresAt = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
  const draft = {
    entryId: "home",
    baseRevision: "rev-1",
    fields: { title: "Home", layout: [] },
  };
  const makeDesign = (id, pageId, text) => ({
    placementId: `plc_${id}`,
    designId: id,
    pageId,
    pageTitle: `Page ${pageId}`,
    route: `/${pageId}`,
    revisionId: `rev_${id}`,
    target: { field: "title" },
    label: "Page title",
    before: text,
    text,
    limit: 160,
    by: "Pat",
    createdAt,
  });

  // 1. Transient concurrent edit during compareAndDelete: another editor adds design-2 right before attempt 1.
  // Bounded retry re-reads, removes design-1 via compareAndSet, and preserves design-2.
  const shareId1 = crypto.randomUUID();
  let injectedDeleteConflict = false;
  const retryDelete = makeFullContext({
    sharesOpts: {
      onCompareAndDelete: async (id, _expectedRev, rows) => {
        if (id === shareId1 && !injectedDeleteConflict) {
          injectedDeleteConflict = true;
          const current = rows.get(id);
          const updated = structuredClone(current.value);
          updated.designs.push(makeDesign("dsn_concurrent", "about", "Concurrent About Headline"));
          rows.set(id, { value: updated, revision: "rev-concurrent-edit-1" });
        }
      },
    },
  });
  const d1 = makeDesign("dsn_home", "home", "Home Headline");
  retryDelete.shares.seed(shareId1, {
    v: 2,
    entryId: "home",
    target: d1.target,
    label: d1.label,
    text: d1.text,
    limit: d1.limit,
    sharedBy: "Pat",
    createdAt,
    expiresAt,
    primaryDesignId: d1.designId,
    designs: [d1],
  });

  const retryDeleteRes = await withOuterBridgeSpy(retryDelete.ctx, { label: "unshare-bounded-retry-delete" }, metered =>
    plugin.routes["editor/panel"].handler(editorPanelRoute({
      type: "block_action",
      action_id: "unshare",
      value: `${shareId1}:dsn_home`,
      draft,
    }), metered),
  );
  assert.equal(injectedDeleteConflict, true);
  assert.ok(retryDeleteRes.calls <= DEFAULT_CEILING);
  assert.equal(retryDeleteRes.result.toast?.type, "success");
  assert.match(retryDeleteRes.result.toast?.message ?? "", /Sharing stopped/);
  assert.deepEqual(
    retryDelete.shares.rows.get(shareId1)?.value?.designs.map(d => d.designId),
    ["dsn_concurrent"],
    "bounded retry must remove target design while preserving concurrently added design",
  );

  // 2. Transient concurrent edit during compareAndSet (multi-design share): attempt 1 conflicts, attempt 2 succeeds.
  const shareId2 = crypto.randomUUID();
  let injectedSetConflict = false;
  const retrySet = makeFullContext({
    sharesOpts: {
      onCompareAndSet: async (id, _expectedRev, _data, rows) => {
        if (id === shareId2 && !injectedSetConflict) {
          injectedSetConflict = true;
          const current = rows.get(id);
          const updated = structuredClone(current.value);
          updated.designs.push(makeDesign("dsn_third", "pricing", "Pricing Headline"));
          rows.set(id, { value: updated, revision: "rev-concurrent-edit-2" });
        }
      },
    },
  });
  const d2a = makeDesign("dsn_home_2", "home", "Home 2");
  const d2b = makeDesign("dsn_about_2", "about", "About 2");
  retrySet.shares.seed(shareId2, {
    v: 2,
    entryId: "home",
    target: d2a.target,
    label: d2a.label,
    text: d2a.text,
    limit: d2a.limit,
    sharedBy: "Pat",
    createdAt,
    expiresAt,
    primaryDesignId: d2a.designId,
    designs: [d2a, d2b],
  });

  const retrySetRes = await withOuterBridgeSpy(retrySet.ctx, { label: "unshare-bounded-retry-set" }, metered =>
    plugin.routes["editor/panel"].handler(editorPanelRoute({
      type: "block_action",
      action_id: "unshare",
      value: `${shareId2}:dsn_home_2`,
      draft,
    }), metered),
  );
  assert.equal(injectedSetConflict, true);
  assert.ok(retrySetRes.calls <= DEFAULT_CEILING);
  assert.equal(retrySetRes.result.toast?.type, "success");
  assert.match(retrySetRes.result.toast?.message ?? "", /Sharing stopped/);
  assert.deepEqual(
    retrySet.shares.rows.get(shareId2)?.value?.designs.map(d => d.designId),
    ["dsn_about_2", "dsn_third"],
  );

  // 3. Unresolved concurrent conflict across all bounded attempts: never report "Sharing stopped".
  const shareId3 = crypto.randomUUID();
  let conflictBumps = 0;
  const unresolved = makeFullContext({
    sharesOpts: {
      onCompareAndDelete: async (id, _expectedRev, rows) => {
        if (id === shareId3) {
          conflictBumps += 1;
          const current = rows.get(id);
          rows.set(id, { value: structuredClone(current.value), revision: `rev-bump-${conflictBumps}` });
        }
      },
    },
  });
  const d3 = makeDesign("dsn_stuck", "home", "Still Shared Headline");
  unresolved.shares.seed(shareId3, {
    v: 2,
    entryId: "home",
    target: d3.target,
    label: d3.label,
    text: d3.text,
    limit: d3.limit,
    sharedBy: "Pat",
    createdAt,
    expiresAt,
    primaryDesignId: d3.designId,
    designs: [d3],
  });

  const unresolvedPanel = await withOuterBridgeSpy(unresolved.ctx, { label: "unshare-unresolved-panel" }, metered =>
    plugin.routes["editor/panel"].handler(editorPanelRoute({
      type: "block_action",
      action_id: "unshare",
      value: `${shareId3}:dsn_stuck`,
      draft,
    }), metered),
  );
  assert.equal(conflictBumps, 3, "must stop after bounded 3 retry attempts");
  assert.ok(unresolvedPanel.calls <= DEFAULT_CEILING);
  assert.equal(unresolvedPanel.result.toast?.type, "error");
  assert.doesNotMatch(unresolvedPanel.result.toast?.message ?? "", /Sharing stopped/i);
  assert.match(unresolvedPanel.result.toast?.message ?? "", /try again/i);
  assert.equal(unresolved.shares.rows.has(shareId3), true, "design remains shared after unresolved conflict");
  assert.equal(
    unresolvedPanel.result.blocks.some(b => b.type === "actions" && b.elements.some(e => e.action_id === "unshare")),
    true,
    "panel must keep Stop sharing action visible while design remains shared",
  );

  // Overview route also surfaces actionable retry error instead of false "Sharing stopped".
  const unresolvedOverview = await withOuterBridgeSpy(unresolved.ctx, { label: "unshare-unresolved-overview" }, metered =>
    plugin.routes.admin.handler({
      input: { type: "block_action", action_id: "unshare", value: `${shareId3}:dsn_stuck` },
    }, metered),
  );
  assert.ok(unresolvedOverview.calls <= DEFAULT_CEILING);
  assert.equal(unresolvedOverview.result.toast?.type, "error");
  assert.doesNotMatch(unresolvedOverview.result.toast?.message ?? "", /Sharing stopped/i);
  assert.match(unresolvedOverview.result.toast?.message ?? "", /try again/i);

  // 4. Already-removed share still reports stopped in editorPanel.
  const alreadyGone = await withOuterBridgeSpy(unresolved.ctx, { label: "unshare-already-removed" }, metered =>
    plugin.routes["editor/panel"].handler(editorPanelRoute({
      type: "block_action",
      action_id: "unshare",
      value: `${crypto.randomUUID()}:dsn_missing`,
      draft,
    }), metered),
  );
  assert.ok(alreadyGone.calls <= DEFAULT_CEILING);
  assert.equal(alreadyGone.result.toast?.type, "success");
  assert.match(alreadyGone.result.toast?.message ?? "", /Sharing stopped/);
});
