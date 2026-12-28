import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { connectBoard, createBoardTransportClient } from "../src/board/view.js";
import { runSyntheticStagingBenchmark } from "../worker/test/transport/staging-benchmark.js";

const PLUGIN_ID = "dinkus-canvas";
const BENCH_REVISION = "1".repeat(40);
const textEncoder = new TextEncoder();

function cookiePair(response, name) {
  const all = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie")].filter(Boolean);
  for (const raw of all) {
    const pair = raw.split(";")[0];
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return null;
}

/**
 * Simulates only the external EmDash OAuth + MCP origin over loopback HTTP.
 * All Worker routes, cookies, origin checks, and SQLite Durable Object state run
 * through the actual built Worker in Miniflare/workerd.
 */
async function startFakeEmDash(t, { designs = null } = {}) {
  const codes = new Map();
  const tokens = new Map();
  const shareRoles = new Map();
  const nextUserConfig = [];
  const proposals = [];
  const revokedTokens = [];
  const mcpCalls = [];
  const stoppedShares = new Set();
  let outage503 = false;
  let customDesigns = designs;

  const defaultDesigns = share => customDesigns ?? [{
    placementId: "card-hero",
    designId: "design-hero",
    pageId: "home",
    pageTitle: "Home",
    route: "/",
    revisionId: "rev-1",
    label: "Hero Headline",
    before: "Original Headline",
    text: "Autumn Screening",
    limit: 160,
    by: "Editor",
    createdAt: "2026-12-28T00:00:00.000Z",
  }];

  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, origin);
    const json = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };

    let bodyText = "";
    if (req.method === "POST") {
      for await (const chunk of req) bodyText += chunk;
    }

    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return json(200, { resource: `${origin}/_emdash/api/mcp`, authorization_servers: [origin] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, {
        registration_endpoint: `${origin}/_emdash/api/oauth/register`,
        authorization_endpoint: `${origin}/_emdash/oauth/authorize`,
        token_endpoint: `${origin}/_emdash/api/oauth/token`,
        revocation_endpoint: `${origin}/_emdash/api/oauth/token/revoke`,
      });
    }
    if (url.pathname === "/_emdash/api/oauth/register" && req.method === "POST") {
      const body = JSON.parse(bodyText);
      return json(201, { client_id: "emdash-client", redirect_uris: body.redirect_uris, scope: body.scope });
    }
    if (url.pathname === "/_emdash/oauth/authorize" && req.method === "GET") {
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state");
      const challenge = url.searchParams.get("code_challenge");
      const scope = url.searchParams.get("scope");
      const code = `code_${randomUUID()}`;
      const cfg = nextUserConfig.shift() ?? {};
      codes.set(code, { challenge, scope, role: cfg.role ?? null, expiresIn: cfg.expiresIn ?? 3600 });
      const callbackUrl = new URL(redirectUri);
      callbackUrl.searchParams.set("code", code);
      callbackUrl.searchParams.set("state", state);
      res.writeHead(302, { Location: callbackUrl.href });
      return res.end();
    }
    if (url.pathname === "/_emdash/api/oauth/token" && req.method === "POST") {
      const body = JSON.parse(bodyText);
      const saved = codes.get(body.code);
      if (!saved) return json(400, { error: "invalid_grant" });
      const expected = createHash("sha256").update(body.code_verifier).digest("base64url");
      if (expected !== saved.challenge) return json(400, { error: "invalid_verifier" });
      codes.delete(body.code);
      const accessToken = `tok_${randomUUID()}`;
      tokens.set(accessToken, { scope: saved.scope, role: saved.role });
      return json(200, {
        access_token: accessToken,
        refresh_token: `ref_${randomUUID()}`,
        scope: saved.scope,
        expires_in: saved.expiresIn,
      });
    }
    if (url.pathname === "/_emdash/api/oauth/token/revoke" && req.method === "POST") {
      const body = JSON.parse(bodyText);
      revokedTokens.push(body.token);
      tokens.delete(body.token);
      return json(200, { ok: true });
    }
    if (url.pathname === "/_emdash/api/mcp" && req.method === "POST") {
      if (outage503) {
        res.writeHead(503, { "Content-Type": "text/plain" });
        return res.end("Upstream unavailable");
      }
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const grant = tokens.get(token);
      if (!grant) return json(401, { jsonrpc: "2.0", id: 1, error: { message: "INVALID_TOKEN" } });
      const rpc = JSON.parse(bodyText);
      const tool = rpc.params?.name ?? "";
      const args = rpc.params?.arguments ?? {};
      mcpCalls.push({ tool, token, args });

      if (tool === `${PLUGIN_ID}__board_open`) {
        if (stoppedShares.has(args.share)) {
          return json(200, {
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ error: "SHARE_UNAVAILABLE" }) }] },
          });
        }
        const effectiveRole = grant.role ?? shareRoles.get(args.share) ?? null;
        return json(200, {
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                boardId: args.share,
                title: "Synthetic Board",
                expiresAt: "2027-01-04T00:00:00.000Z",
                designs: defaultDesigns(args.share),
                proposals,
                ...(effectiveRole && { role: effectiveRole }),
              }),
            }],
          },
        });
      }
      if (tool === `${PLUGIN_ID}__board_propose`) {
        if (stoppedShares.has(args.share)) {
          return json(200, {
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ error: "SHARE_UNAVAILABLE" }) }] },
          });
        }
        const entry = { id: randomUUID(), text: args.text, by: "Collaborator", status: "open" };
        proposals.push(entry);
        return json(200, {
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ id: entry.id, status: "open" }) }] },
        });
      }
      return json(200, { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "DENIED" }] } });
    }
    res.writeHead(404).end();
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    proposals,
    revokedTokens,
    mcpCalls,
    queueNextUser(cfg) { nextUserConfig.push(cfg); },
    latestToken() { return [...tokens.keys()].at(-1); },
    setTokenRole(token, role) {
      const entry = tokens.get(token);
      if (entry) entry.role = role;
    },
    revokeToken(token) { tokens.delete(token); },
    stopShare(share) { stoppedShares.add(share); },
    setOutage503(flag) { outage503 = flag; },
    setDesigns(next) { customDesigns = next; },
    addProposal(entry) { proposals.push(entry); },
    proposeCount() { return mcpCalls.filter(c => c.tool === `${PLUGIN_ID}__board_propose`).length; },
  };
}

async function startBuiltWorker(t, { allowedOrigins, bindings = {}, persistDir = null } = {}) {
  const opts = convertV4MiniflareOptions({
    name: "dinkus-canvas-board",
    modules: [
      { type: "ESModule", path: "worker/src/index.js" },
      { type: "ESModule", path: "worker/src/auth.js" },
      { type: "ESModule", path: "worker/src/room.js" },
      { type: "ESModule", path: "worker/src/board-assets.js" },
    ],
    modulesRoot: "worker/src",
    compatibilityDate: "2026-10-01",
    durableObjects: {
      BOARD_STATE: { className: "CanvasBoardRoom", useSQLite: true },
    },
    bindings: {
      ALLOWED_EMDASH_ORIGINS: allowedOrigins,
      ...bindings,
    },
    host: "127.0.0.1",
    port: 0,
  });
  if (persistDir) opts.resourcePersistencePath = persistDir;
  const mf = new Miniflare(opts);
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await mf.dispose();
  };
  t.after(dispose);
  const url = await mf.ready;
  return { mf, origin: url.origin, dispose };
}

/** Runs real /open -> EmDash OAuth PKCE -> /callback to obtain a genuine session cookie. */
async function signIn(workerOrigin, fake, { share, plugin = PLUGIN_ID, role = null, expiresIn = 3600 } = {}) {
  fake.queueNextUser({ role, expiresIn });
  const openRes = await fetch(
    `${workerOrigin}/open?${new URLSearchParams({ site: fake.origin, plugin, share })}`,
    { redirect: "manual" },
  );
  assert.equal(openRes.status, 302);
  const nonceCookie = cookiePair(openRes, "canvas_oauth_nonce");
  assert.ok(nonceCookie, "expected OAuth browser nonce cookie");

  const authRes = await fetch(openRes.headers.get("location"), { redirect: "manual" });
  assert.equal(authRes.status, 302);

  const cbRes = await fetch(authRes.headers.get("location"), {
    redirect: "manual",
    headers: { Cookie: nonceCookie },
  });
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("location"), "/board");
  const sessionCookie = cookiePair(cbRes, "canvas_board_session");
  assert.ok(sessionCookie, "expected session cookie after OAuth callback");
  return { cookie: sessionCookie, token: fake.latestToken() };
}

async function postState(workerOrigin, cookie, target, extra = {}) {
  const res = await fetch(`${workerOrigin}/api/state`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: workerOrigin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ target, ...extra }),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function postPropose(workerOrigin, cookie, target, text) {
  const res = await fetch(`${workerOrigin}/api/propose`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: workerOrigin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ target, text }),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

/** Opens a real WebSocket through Miniflare's workerd runtime and Hibernation DO. */
async function openWs(mf, workerOrigin, cookie, target, { reconnect = false, sinceSeq = undefined, origin = workerOrigin } = {}) {
  const qs = new URLSearchParams(target);
  if (reconnect) qs.set("reconnect", "1");
  if (sinceSeq !== undefined) qs.set("sinceSeq", String(sinceSeq));
  const res = await mf.dispatchFetch(`${workerOrigin}/api/ws?${qs}`, {
    headers: {
      Upgrade: "websocket",
      Origin: origin,
      ...(cookie && { Cookie: cookie }),
    },
  });
  if (res.status !== 101) {
    return { status: res.status, data: await res.json().catch(() => null), ws: null };
  }
  const ws = res.webSocket;
  ws.accept();
  const queue = [];
  const waiters = [];
  let closedInfo = null;
  const closeWaiters = [];

  ws.addEventListener("message", event => {
    const raw = event.data;
    const item = typeof raw === "string" && raw !== "pong" ? JSON.parse(raw) : raw;
    if (waiters.length) waiters.shift()(item);
    else queue.push(item);
  });
  ws.addEventListener("close", event => {
    closedInfo = { code: event.code, reason: event.reason };
    while (closeWaiters.length) closeWaiters.shift()(closedInfo);
  });

  const nextFrame = (timeoutMs = 5_000) => {
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for WS frame"));
      }, timeoutMs);
      function onMsg(item) {
        clearTimeout(timer);
        resolve(item);
      }
      waiters.push(onMsg);
    });
  };

  const nextMatching = async (predicate, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const frame = await nextFrame(Math.max(50, deadline - Date.now()));
      if (predicate(frame)) return frame;
    }
    throw new Error("Timed out waiting for matching WS frame");
  };

  const expectNoFrame = async (waitMs = 200) => {
    await new Promise(resolve => setTimeout(resolve, waitMs));
    assert.equal(queue.length, 0, `expected 0 frames, got: ${JSON.stringify(queue)}`);
  };

  const waitForClose = (label = "", timeoutMs = 5_000) => {
    if (closedInfo) return Promise.resolve(closedInfo);
    const err = new Error(`Timed out waiting for WS close${label ? ` (${label})` : ""}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(err), timeoutMs);
      closeWaiters.push(info => { clearTimeout(timer); resolve(info); });
    });
  };

  return {
    status: 101,
    ws,
    queue,
    nextFrame,
    nextMatching,
    expectNoFrame,
    waitForClose,
    send: payload => ws.send(typeof payload === "string" || payload instanceof ArrayBuffer || ArrayBuffer.isView(payload) ? payload : JSON.stringify(payload)),
    close: (code = 1000, reason = "done") => { try { ws.close(code, reason); } catch { /* ignore */ } },
  };
}

function buildExactMultibyteMove(cardId, version, x, y, targetBytes, char) {
  const charBytes = textEncoder.encode(char).byteLength;
  const base = JSON.stringify({ type: "move", cardId, x, y, version, pad: "" });
  const baseBytes = textEncoder.encode(base).byteLength;
  const remaining = targetBytes - baseBytes;
  assert.ok(remaining > 0);
  const count = Math.floor(remaining / charBytes);
  const rem = remaining - count * charBytes;
  const pad = char.repeat(count) + "a".repeat(rem);
  const encoded = JSON.stringify({ type: "move", cardId, x, y, version, pad });
  assert.equal(textEncoder.encode(encoded).byteLength, targetBytes);
  assert.ok(encoded.length < targetBytes, "expected UTF-16 string length < UTF-8 byte length");
  return encoded;
}

test("built Worker in workerd: opt-in WS, 16384/16385 multibyte, viewer enforcement, HTTP+WS consistency, drags, replay, revocation, and isolation", async t => {
  const fakeA = await startFakeEmDash(t);
  const fakeB = await startFakeEmDash(t);
  const share = randomUUID();
  const readOnlyShare = randomUUID();

  // 1. Default Worker (BOARD_WS_ENABLED unset) keeps 650ms HTTP polling and rejects /api/ws with 404
  const defaultWorker = await startBuiltWorker(t, { allowedOrigins: fakeA.origin });
  const defaultHealth = await (await fetch(`${defaultWorker.origin}/health`)).json();
  assert.equal(defaultHealth.wsEnabled, false);
  assert.equal("disposable" in defaultHealth, false);
  const defaultUser = await signIn(defaultWorker.origin, fakeA, { share });
  const targetA = { site: fakeA.origin, plugin: PLUGIN_ID, share };
  const blockedWs = await openWs(defaultWorker.mf, defaultWorker.origin, defaultUser.cookie, targetA);
  assert.equal(blockedWs.status, 404);
  assert.equal(blockedWs.data.error, "WEBSOCKET_DISABLED");
  await defaultWorker.dispose();

  // 2. Opt-in Worker with real SQLite DO, bounded replay=3, disposable telemetry, and read-only share config
  const worker = await startBuiltWorker(t, {
    allowedOrigins: `${fakeA.origin},${fakeB.origin}`,
    bindings: {
      BOARD_WS_ENABLED: "1",
      BOARD_DISPOSABLE_TARGET: "1",
      BOARD_BUILD_REVISION: BENCH_REVISION,
      BOARD_WS_MAX_REPLAY_EVENTS: "3",
      BOARD_READ_ONLY_SHARES: readOnlyShare,
    },
  });

  const editor = await signIn(worker.origin, fakeA, { share });
  const peer = await signIn(worker.origin, fakeA, { share });
  const viewer = await signIn(worker.origin, fakeA, { share, role: "viewer" });

  // Origin / auth / target checks on /api/ws
  assert.equal((await openWs(worker.mf, worker.origin, editor.cookie, targetA, { origin: "https://evil.example" })).status, 403);
  assert.equal((await openWs(worker.mf, worker.origin, null, targetA)).status, 401);
  assert.equal((await openWs(worker.mf, worker.origin, editor.cookie, { ...targetA, share: randomUUID() })).status, 409);

  // Connect Editor, Peer, and Viewer via real Hibernation WebSockets
  const editorWs = await openWs(worker.mf, worker.origin, editor.cookie, targetA);
  assert.equal(editorWs.status, 101);
  const editorSnap = await editorWs.nextFrame();
  assert.equal(editorSnap.type, "snapshot");
  assert.equal(editorSnap.reason, "INITIAL");
  assert.equal(editorSnap.seq, 0);
  assert.equal(editorSnap.role, "editor");
  assert.equal(editorSnap.cards[0].preview, undefined, "WS snapshot must never include preview HTML");

  const peerWs = await openWs(worker.mf, worker.origin, peer.cookie, targetA);
  assert.equal(peerWs.status, 101);
  const peerSnap = await peerWs.nextFrame();
  assert.equal(peerSnap.type, "snapshot");
  assert.equal(peerSnap.seq, 0);
  // Drain presence broadcast on editorWs
  await editorWs.nextMatching(f => f.type === "presence");

  const viewerWs = await openWs(worker.mf, worker.origin, viewer.cookie, targetA);
  assert.equal(viewerWs.status, 101);
  const viewerSnap = await viewerWs.nextFrame();
  assert.equal(viewerSnap.type, "snapshot");
  assert.equal(viewerSnap.role, "viewer");
  await editorWs.nextMatching(f => f.type === "presence");
  await peerWs.nextMatching(f => f.type === "presence");

  // Keepalive ping/pong (Hibernation auto-response / fallback)
  editorWs.send("ping");
  assert.equal(await editorWs.nextFrame(), "pong");

  // Snapshot telemetry baseline before rejected operations
  const getTelemetry = async () => (await postState(worker.origin, editor.cookie, targetA)).data;

  // 3. Viewer restrictions on ALL paths (WS move, WS drag, HTTP move, HTTP propose) -> 0 mutation, 0 SQLite writes, 0 broadcast
  const beforeViewer = await getTelemetry();
  viewerWs.send({ type: "move", cardId: "card-hero", x: 50, y: 60, version: null, role: "editor", clientOpId: "v-1" });
  const viewerMoveErr = await viewerWs.nextFrame();
  assert.equal(viewerMoveErr.type, "error");
  assert.equal(viewerMoveErr.code, "FORBIDDEN_READ_ONLY");
  assert.equal(viewerMoveErr.clientOpId, "v-1");

  viewerWs.send({ type: "drag", cardId: "card-hero", x: 55, y: 65 });
  assert.equal((await viewerWs.nextFrame()).code, "FORBIDDEN_READ_ONLY");

  const httpViewerMove = await postState(worker.origin, viewer.cookie, targetA, {
    change: { id: "card-hero", x: 50, y: 60, version: null },
  });
  assert.equal(httpViewerMove.status, 403);
  assert.equal(httpViewerMove.data.error, "FORBIDDEN_READ_ONLY");

  const httpViewerPropose = await postPropose(worker.origin, viewer.cookie, targetA, "Viewer proposal");
  assert.equal(httpViewerPropose.status, 403);
  assert.equal(httpViewerPropose.data.error, "FORBIDDEN_READ_ONLY");
  assert.equal(fakeA.proposeCount(), 0);

  await editorWs.expectNoFrame(120);
  await peerWs.expectNoFrame(120);

  // Server env BOARD_READ_ONLY_SHARES also enforces viewer even when EmDash returns default editor access
  const envViewer = await signIn(worker.origin, fakeA, { share: readOnlyShare });
  const readOnlyTarget = { site: fakeA.origin, plugin: PLUGIN_ID, share: readOnlyShare };
  assert.equal((await postState(worker.origin, envViewer.cookie, readOnlyTarget)).data.role, "viewer");
  assert.equal((await postState(worker.origin, envViewer.cookie, readOnlyTarget, {
    change: { id: "card-hero", x: 10, y: 10, version: null },
  })).status, 403);
  assert.equal((await postPropose(worker.origin, envViewer.cookie, readOnlyTarget, "Blocked")).status, 403);
  assert.equal(fakeA.proposeCount(), 0);

  // 4. Exact 16,385-byte multibyte frame (🚀 4-byte, 中 3-byte, é 2-byte) rejected BEFORE parse with 0 side effects
  for (const ch of ["🚀", "中", "é"]) {
    const over16385 = buildExactMultibyteMove("card-hero", null, 111, 222, 16_385, ch);
    editorWs.send(over16385);
    const err = await editorWs.nextFrame();
    assert.equal(err.type, "error");
    assert.equal(err.code, "PAYLOAD_TOO_LARGE");
    assert.equal(err.bytes, 16_385);
    assert.equal(err.maxBytes, 16_384);
  }
  // Oversize binary ArrayBuffer (16,385 bytes) also rejected before parse
  editorWs.send(new Uint8Array(16_385));
  assert.equal((await editorWs.nextFrame()).code, "PAYLOAD_TOO_LARGE");
  // Preview markup rejected with 0 side effects
  editorWs.send({ type: "move", cardId: "card-hero", x: 1, y: 2, version: null, preview: "<h1>bad</h1>" });
  assert.equal((await editorWs.nextFrame()).code, "PERSISTED_PREVIEW_FORBIDDEN");
  await peerWs.expectNoFrame(120);

  const afterRejected = await getTelemetry();
  assert.equal(afterRejected.cards[0].version, null, "no mutation from rejected viewer/oversize/preview ops");
  assert.equal(afterRejected.seq, 0, "seq unchanged after rejected ops");
  // Telemetry write delta across only the two read-only telemetry probes is bounded by presence writes (0 card/event writes).
  assert.equal(beforeViewer.seq, 0);

  // 5. Ephemeral drag preview: delivered live to authorized peers with 0 SQLite writes and 0 seq increment
  const beforeDrag = await getTelemetry();
  editorWs.send({ type: "drag", cardId: "card-hero", x: 333, y: 444 });
  const peerDrag = await peerWs.nextFrame();
  assert.equal(peerDrag.type, "drag");
  assert.equal(peerDrag.cardId, "card-hero");
  assert.equal(peerDrag.x, 333);
  assert.equal(peerDrag.y, 444);
  const viewerDrag = await viewerWs.nextFrame();
  assert.equal(viewerDrag.type, "drag");
  assert.equal(viewerDrag.x, 333);

  editorWs.send({ type: "drag_end", cardId: "card-hero", x: 333, y: 444 });
  assert.equal((await peerWs.nextFrame()).type, "drag_end");
  assert.equal((await viewerWs.nextFrame()).type, "drag_end");

  // Confirm 0 seq increment and 0 card mutation after ephemeral drags
  const afterDrag = await getTelemetry();
  assert.equal(afterDrag.seq, 0);
  assert.equal(afterDrag.cards[0].version, null);
  // Compare against a plain no-drag probe delta to verify drags wrote 0 SQLite rows!
  const probeOnly = await getTelemetry();
  const singleProbeWrites = probeOnly.telemetry.sqliteRowsWritten - afterDrag.telemetry.sqliteRowsWritten;
  assert.equal(afterDrag.telemetry.sqliteRowsWritten - beforeDrag.telemetry.sqliteRowsWritten, singleProbeWrites,
    "ephemeral drag/drag_end must perform 0 SQLite writes");

  // 6. Exact 16,384-byte multibyte (🚀) move is ACCEPTED -> version 1, seq 1, broadcast cleanly without padding
  const exact16384 = buildExactMultibyteMove("card-hero", null, 120, 240, 16_384, "🚀");
  editorWs.send(exact16384);
  const ack1 = await editorWs.nextFrame();
  assert.equal(ack1.type, "ack");
  assert.equal(ack1.ok, true);
  assert.equal(ack1.seq, 1);
  assert.deepEqual(ack1.event.payload.card, { id: "card-hero", x: 120, y: 240, version: 1 });
  assert.equal("pad" in ack1.event.payload, false);

  const peerEv1 = await peerWs.nextFrame();
  assert.equal(peerEv1.type, "event");
  assert.equal(peerEv1.seq, 1);
  assert.deepEqual(peerEv1.event.payload.card, { id: "card-hero", x: 120, y: 240, version: 1 });
  const viewerEv1 = await viewerWs.nextFrame();
  assert.equal(viewerEv1.seq, 1);

  // 7. HTTP POST /api/state move advances version 1 -> 2 and seq 1 -> 2 and broadcasts to WS peers
  const httpMove2 = await postState(worker.origin, editor.cookie, targetA, {
    change: { id: "card-hero", version: 1, x: 260, y: 310 },
  });
  assert.equal(httpMove2.status, 200);
  assert.equal(httpMove2.data.conflict, false);
  assert.equal(httpMove2.data.seq, 2);
  assert.equal(httpMove2.data.cards[0].version, 2);

  for (const sock of [editorWs, peerWs, viewerWs]) {
    const ev2 = await sock.nextFrame();
    assert.equal(ev2.type, "event");
    assert.equal(ev2.seq, 2);
    assert.deepEqual(ev2.event.payload.card, { id: "card-hero", x: 260, y: 310, version: 2 });
  }

  // 8. Stale version rejected on BOTH WS and HTTP with 0 mutation, 0 seq increment, 0 broadcast
  const beforeStale = await getTelemetry();
  editorWs.send({ type: "move", cardId: "card-hero", x: 999, y: 999, version: 1, clientOpId: "stale-1" });
  const staleAck = await editorWs.nextFrame();
  assert.equal(staleAck.type, "ack");
  assert.equal(staleAck.ok, false);
  assert.equal(staleAck.conflict, true);
  assert.equal(staleAck.seq, 2);
  assert.equal(staleAck.card.version, 2);
  await peerWs.expectNoFrame(120);
  const afterStale = await getTelemetry();
  assert.equal(afterStale.telemetry.sqliteRowsWritten - beforeStale.telemetry.sqliteRowsWritten, singleProbeWrites,
    "stale WS move must perform 0 SQLite writes");

  const staleHttp = await postState(worker.origin, editor.cookie, targetA, {
    change: { id: "card-hero", version: 1, x: 888, y: 888 },
  });
  assert.equal(staleHttp.data.conflict, true);
  assert.equal(staleHttp.data.seq, 2);
  assert.equal(staleHttp.data.cards[0].version, 2);
  await peerWs.expectNoFrame(120);

  // 9. Exact reconnect replay from sinceSeq=0 (events 1..3), then bounded truncation -> preview-free snapshot
  peerWs.close();
  await peerWs.waitForClose();
  await editorWs.nextMatching(f => f.type === "presence");

  // Commit move 3 while peer is offline (seq 3, maxReplayEvents = 3 so events 1..3 still retained!)
  editorWs.send({ type: "move", cardId: "card-hero", x: 300, y: 350, version: 2, clientOpId: "m3" });
  assert.equal((await editorWs.nextMatching(f => f.type === "ack")).seq, 3);
  assert.equal((await viewerWs.nextMatching(f => f.type === "event")).seq, 3);

  const peerReconnected = await openWs(worker.mf, worker.origin, peer.cookie, targetA, { reconnect: true });
  assert.equal(peerReconnected.status, 101);
  // Explicit reconnect=1 sends no unrequested snapshot
  await peerReconnected.expectNoFrame(100);
  peerReconnected.send({ type: "sync", sinceSeq: 0 });
  const replay0 = await peerReconnected.nextFrame();
  assert.equal(replay0.type, "replay");
  assert.equal(replay0.fromSeq, 0);
  assert.equal(replay0.latestSeq, 3);
  assert.deepEqual(replay0.events.map(e => e.seq), [1, 2, 3]);
  await editorWs.nextMatching(f => f.type === "presence");
  await viewerWs.nextMatching(f => f.type === "presence");

  // Commit moves 4 and 5 so event 1..2 are pruned (maxReplayEvents = 3 retains 3..5)
  editorWs.send({ type: "move", cardId: "card-hero", x: 340, y: 390, version: 3, clientOpId: "m4" });
  assert.equal((await editorWs.nextMatching(f => f.type === "ack")).seq, 4);
  assert.equal((await peerReconnected.nextMatching(f => f.type === "event")).seq, 4);
  assert.equal((await viewerWs.nextMatching(f => f.type === "event")).seq, 4);

  editorWs.send({ type: "move", cardId: "card-hero", x: 380, y: 420, version: 4, clientOpId: "m5" });
  assert.equal((await editorWs.nextMatching(f => f.type === "ack")).seq, 5);
  assert.equal((await peerReconnected.nextMatching(f => f.type === "event")).seq, 5);
  assert.equal((await viewerWs.nextMatching(f => f.type === "event")).seq, 5);

  // sinceSeq=0 now predates prunedThroughSeq=2 -> authoritative preview-free TRUNCATED snapshot
  peerReconnected.send({ type: "sync", sinceSeq: 0 });
  const truncSnap = await peerReconnected.nextFrame();
  assert.equal(truncSnap.type, "snapshot");
  assert.equal(truncSnap.reason, "TRUNCATED");
  assert.equal(truncSnap.seq, 5);
  assert.equal(truncSnap.cards[0].version, 5);
  assert.equal(truncSnap.cards[0].preview, undefined);

  // sinceSeq ahead of server -> SEQ_AHEAD snapshot
  peerReconnected.send({ type: "sync", sinceSeq: 99 });
  const aheadSnap = await peerReconnected.nextFrame();
  assert.equal(aheadSnap.type, "snapshot");
  assert.equal(aheadSnap.reason, "SEQ_AHEAD");
  assert.equal(aheadSnap.seq, 5);

  // 10. Cross-store isolation: same share UUID on fakeB has completely separate room, seq, cards, and broadcasts
  const storeBUser = await signIn(worker.origin, fakeB, { share });
  const targetB = { site: fakeB.origin, plugin: PLUGIN_ID, share };
  const storeBWs = await openWs(worker.mf, worker.origin, storeBUser.cookie, targetB);
  assert.equal(storeBWs.status, 101);
  const storeBSnap = await storeBWs.nextFrame();
  assert.equal(storeBSnap.seq, 0);
  assert.equal(storeBSnap.cards[0].version, null);

  // Editor on store A moves -> store B sees NOTHING
  editorWs.send({ type: "move", cardId: "card-hero", x: 400, y: 450, version: 5, clientOpId: "m6" });
  assert.equal((await editorWs.nextFrame()).seq, 6);
  assert.equal((await peerReconnected.nextFrame()).seq, 6);
  assert.equal((await viewerWs.nextFrame()).seq, 6);
  await storeBWs.expectNoFrame(150);
  storeBWs.close();

  // 11. Mid-session editor -> viewer downgrade enforced immediately
  fakeA.setTokenRole(peer.token, "viewer");
  peerReconnected.send({ type: "move", cardId: "card-hero", x: 1, y: 1, version: 6, clientOpId: "downgraded" });
  assert.equal((await peerReconnected.nextFrame()).code, "FORBIDDEN_READ_ONLY");
  await editorWs.expectNoFrame(100);

  // 12. Revoked peer receives ZERO subsequent broadcasts and closes with 4403
  fakeA.revokeToken(viewer.token);
  editorWs.send({ type: "move", cardId: "card-hero", x: 410, y: 460, version: 6, clientOpId: "after-revoke" });
  assert.equal((await editorWs.nextMatching(f => f.type === "ack")).seq, 7);
  assert.equal((await peerReconnected.nextMatching(f => f.type === "event")).seq, 7);
  const viewerClose = await viewerWs.waitForClose();
  assert.equal(viewerClose.code, 4403);
  assert.ok(viewerWs.queue.some(f => f.type === "error" && f.code === "ACCESS_REVOKED"));
  assert.equal(viewerWs.queue.some(f => f.type === "event" || f.type === "drag"), false,
    "revoked peer must never receive broadcasts after revocation");

  // 13. Transient 503 stays retryable without closing socket or destroying session
  fakeA.setOutage503(true);
  editorWs.send({ type: "move", cardId: "card-hero", x: 420, y: 470, version: 7, clientOpId: "outage" });
  const err503 = await editorWs.nextMatching(f => f.type === "error");
  assert.equal(err503.code, "UPSTREAM_UNAVAILABLE");
  assert.equal(err503.retryable, true);
  fakeA.setOutage503(false);
  editorWs.send({ type: "move", cardId: "card-hero", x: 420, y: 470, version: 7, clientOpId: "recovered" });
  assert.equal((await editorWs.nextMatching(f => f.type === "ack")).seq, 8);
  assert.equal((await peerReconnected.nextMatching(f => f.type === "event")).seq, 8);

  // 14. Signout immediately revokes active WS with 4403
  const signoutRes = await fetch(`${worker.origin}/api/signout`, {
    method: "POST",
    redirect: "manual",
    headers: {
      Cookie: peer.cookie,
      Origin: worker.origin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(targetA).toString(),
  });
  assert.equal(signoutRes.status, 302);
  assert.equal((await peerReconnected.waitForClose()).code, 4403);
  assert.ok(peerReconnected.queue.some(f => f.type === "error" && f.code === "ACCESS_REVOKED"));

  // 15. Expired session receives ZERO broadcasts, gets ACCESS_REVOKED, and closes with 4403
  const shortLived = await signIn(worker.origin, fakeA, { share, expiresIn: 1 });
  const shortWs = await openWs(worker.mf, worker.origin, shortLived.cookie, targetA);
  assert.equal(shortWs.status, 101);
  await shortWs.nextFrame(); // snapshot
  shortWs.send("ping");
  assert.equal(await shortWs.nextFrame(), "pong");
  await new Promise(resolve => setTimeout(resolve, 1_150));
  editorWs.send({ type: "move", cardId: "card-hero", x: 450, y: 500, version: 8, clientOpId: "after-expiry" });
  assert.equal((await editorWs.nextMatching(f => f.type === "ack")).seq, 9);
  const expiredErr = await shortWs.nextFrame();
  assert.equal(expiredErr.type, "error");
  assert.equal(expiredErr.code, "ACCESS_REVOKED");
  assert.equal((await shortWs.waitForClose("expired")).code, 4403);
  assert.equal(shortWs.queue.some(f => f.type === "event" || f.type === "drag"), false,
    "expired session must never receive broadcasts");
  assert.equal((await openWs(worker.mf, worker.origin, shortLived.cookie, targetA)).status, 401);

  editorWs.close();
});

test("built Worker in workerd: SQLite DO restart persistence preserves sessions, coordinates, and replay log", async t => {
  const persistDir = await mkdtemp(join(tmpdir(), "canvas-do-persist-"));
  t.after(() => rm(persistDir, { recursive: true, force: true }));
  const fake = await startFakeEmDash(t);
  const share = randomUUID();
  const target = { site: fake.origin, plugin: PLUGIN_ID, share };

  // Boot instance 1, sign in, commit 2 moves over WS, capture runtime instanceId
  const worker1 = await startBuiltWorker(t, {
    allowedOrigins: fake.origin,
    bindings: { BOARD_WS_ENABLED: "1" },
    persistDir,
  });
  const user = await signIn(worker1.origin, fake, { share });
  const ws1 = await openWs(worker1.mf, worker1.origin, user.cookie, target);
  const snap1 = await ws1.nextFrame();
  assert.equal(snap1.seq, 0);
  const instance1 = snap1.runtime.instanceId;

  ws1.send({ type: "move", cardId: "card-hero", x: 111, y: 222, version: null, clientOpId: "p1" });
  assert.equal((await ws1.nextFrame()).seq, 1);
  ws1.send({ type: "move", cardId: "card-hero", x: 333, y: 444, version: 1, clientOpId: "p2" });
  assert.equal((await ws1.nextFrame()).seq, 2);
  ws1.close();
  await worker1.dispose();

  // Boot brand-new workerd instance 2 against the SAME SQLite persistence directory
  const worker2 = await startBuiltWorker(t, {
    allowedOrigins: fake.origin,
    bindings: { BOARD_WS_ENABLED: "1" },
    persistDir,
  });
  const stateAfter = await postState(worker2.origin, user.cookie, target);
  assert.equal(stateAfter.status, 200);
  assert.equal(stateAfter.data.seq, 2);
  assert.equal(stateAfter.data.cards[0].version, 2);
  assert.equal(stateAfter.data.cards[0].x, 333);
  assert.equal(stateAfter.data.cards[0].y, 444);

  const ws2 = await openWs(worker2.mf, worker2.origin, user.cookie, target, { reconnect: true });
  assert.equal(ws2.status, 101);
  ws2.send({ type: "sync", sinceSeq: 0 });
  const replay = await ws2.nextFrame();
  assert.equal(replay.type, "replay");
  assert.equal(replay.latestSeq, 2);
  assert.deepEqual(replay.events.map(e => e.seq), [1, 2]);
  assert.notEqual(replay.runtime.instanceId, instance1);
  ws2.close();
});

test("mounted board UI in real Chromium over built Worker: live WS sync, revocation wipe, and 650ms polling fallback", async t => {
  const fake = await startFakeEmDash(t);
  const share = randomUUID();
  const target = { site: fake.origin, plugin: PLUGIN_ID, share };
  const worker = await startBuiltWorker(t, {
    allowedOrigins: fake.origin,
    bindings: { BOARD_WS_ENABLED: "1" },
  });

  const browser = await chromium.launch();
  t.after(() => browser.close());

  const openTab = async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    page.on("console", msg => {
      if (msg.type() === "error" && /Content Security Policy|Refused to/i.test(msg.text())) {
        errors.push(msg.text());
      }
    });
    return { context, page, errors };
  };

  // Tab A and Tab B open /open -> OAuth -> /callback -> /board (opt-in WS "auto" mode)
  const tabA = await openTab();
  const tabB = await openTab();
  let wsUpgradesB = 0;
  let statePollsB = 0;
  tabB.page.on("websocket", () => { wsUpgradesB++; });
  tabB.page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/state") statePollsB++;
  });

  await tabA.page.goto(`${worker.origin}/open?${new URLSearchParams(target)}`);
  await tabA.page.waitForURL(`${worker.origin}/board`);
  const tokenA = fake.latestToken();
  await tabA.page.locator("article[data-id='card-hero']").waitFor();

  await tabB.page.goto(`${worker.origin}/open?${new URLSearchParams(target)}`);
  await tabB.page.waitForURL(`${worker.origin}/board`);
  const tokenB = fake.latestToken();
  await tabB.page.locator("article[data-id='card-hero']").waitFor();

  assert.equal(wsUpgradesB, 1, "expected opt-in WebSocket upgrade on Tab B");
  assert.ok(tokenA && tokenB && tokenA !== tokenB);

  // Drag card on Tab A -> Tab B updates live over WS
  const box = await tabA.page.locator("article[data-id='card-hero']").boundingBox();
  await tabA.page.mouse.move(box.x + 80, box.y + 80);
  await tabA.page.mouse.down();
  await tabA.page.mouse.move(box.x + 220, box.y + 160, { steps: 6 });
  await tabA.page.mouse.up();

  await tabB.page.waitForFunction(() => {
    const el = document.querySelector("article[data-id='card-hero']");
    return el && Number(el.dataset.x) > 50;
  });
  const committedX = await tabB.page.locator("article[data-id='card-hero']").evaluate(el => Number(el.dataset.x));

  // Abandoned drag: Tab C starts dragging without pointer-up and disconnects -> Tab B snaps back to committedX
  const tabC = await openTab();
  await tabC.page.goto(`${worker.origin}/open?${new URLSearchParams(target)}`);
  await tabC.page.waitForURL(`${worker.origin}/board`);
  await tabC.page.locator("article[data-id='card-hero']").waitFor();
  const boxC = await tabC.page.locator("article[data-id='card-hero']").boundingBox();
  await tabC.page.mouse.move(boxC.x + 80, boxC.y + 80);
  await tabC.page.mouse.down();
  // Deliver one full preview past the 40ms throttle, not a timing-dependent subset of small steps.
  await tabC.page.waitForFunction(() => performance.now() >= 40);
  await tabC.page.mouse.move(boxC.x + 260, boxC.y + 120);
  await tabB.page.waitForFunction(baseX => {
    const el = document.querySelector("article[data-id='card-hero']");
    return el && Number(el.dataset.x) > baseX + 50;
  }, committedX);
  await tabC.context.close();
  await tabB.page.waitForFunction(baseX => {
    const el = document.querySelector("article[data-id='card-hero']");
    return el && Number(el.dataset.x) === baseX;
  }, committedX);

  // Revoke Tab B's token in EmDash, then commit a move from Tab A -> Tab B wipes DOM and stops retrying!
  fake.revokeToken(tokenB);
  await tabA.page.mouse.move(box.x + 220, box.y + 160);
  await tabA.page.mouse.down();
  await tabA.page.mouse.move(box.x + 300, box.y + 200, { steps: 4 });
  await tabA.page.mouse.up();

  await tabB.page.locator("footer [role='status']").getByText("Access removed · check project permissions").waitFor();
  assert.equal(await tabB.page.locator("article").count(), 0, "revoked tab must wipe card DOM");
  const upgradesAfterRevoke = wsUpgradesB;
  const pollsAfterRevoke = statePollsB;
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(wsUpgradesB, upgradesAfterRevoke, "no WS reconnect loop after revocation");
  assert.equal(statePollsB, pollsAfterRevoke, "no polling fallback after revocation");
  assert.deepEqual(tabA.errors, []);
  assert.deepEqual(tabB.errors, []);

  // Fallback test: when WS transport fails, auto mode falls back cleanly to 650ms HTTP polling
  const tabFallback = await openTab();
  let fallbackPolls = 0;
  let wsAttempts = 0;
  await tabFallback.page.routeWebSocket(/\/api\/ws/, ws => {
    wsAttempts++;
    ws.close({ code: 1006, reason: "transport failed" });
  });
  tabFallback.page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/state") fallbackPolls++;
  });
  await tabFallback.page.goto(`${worker.origin}/open?${new URLSearchParams(target)}`);
  await tabFallback.page.waitForURL(`${worker.origin}/board`);
  await tabFallback.page.locator("footer [role='status']").getByText("Saved to project").waitFor();
  assert.ok(wsAttempts >= 2, `expected WS upgrade attempts before fallback, got ${wsAttempts}`);
  const pollsAtConnect = fallbackPolls;
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.ok(fallbackPolls >= pollsAtConnect + 2, `expected 650ms HTTP polling fallback, got ${fallbackPolls} polls`);
  assert.deepEqual(tabFallback.errors, []);
});

test("mounted board in Chromium: six metadata refreshes in 60s of simulated idle after WS snapshot", async t => {
  const fake = await startFakeEmDash(t);
  const target = { site: fake.origin, plugin: PLUGIN_ID, share: randomUUID() };
  const worker = await startBuiltWorker(t, {
    allowedOrigins: fake.origin,
    bindings: { BOARD_WS_ENABLED: "1" },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const start = new Date("2026-12-28T00:00:00Z");
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 1000));
  const requests = [];
  const sockets = [];
  let snapshots = 0;
  page.on("websocket", ws => {
    sockets.push(ws);
    ws.on("framereceived", ({ payload }) => {
      if (payload !== "pong" && JSON.parse(payload).type === "snapshot") snapshots++;
    });
  });
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/state") requests.push(req.postDataJSON());
  });
  await page.goto(`${worker.origin}/open?${new URLSearchParams(target)}`);
  await page.locator("article[data-id='card-hero']").waitFor();
  assert.equal(snapshots, 1);
  assert.deepEqual(requests.map(r => r.includePreviews), [true], "initial hydration is outside idle");
  requests.length = 0;
  for (let tick = 1; tick <= 6; tick++) {
    // Wait for the mounted app to render each response before advancing the browser clock again.
    const previous = await page.locator(".proposal-list li").elementHandle();
    await page.clock.runFor(10_000);
    await page.waitForFunction(el => !el.isConnected, previous, { timeout: 5000 });
    assert.equal(requests.length, tick);
  }
  assert.ok(requests.every(r => r.includePreviews === false && !r.change));
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].isClosed(), false);
  t.diagnostic(`Mounted /board: ${snapshots} snapshot, ${requests.length} idle /api/state requests in 60 simulated seconds (initial hydration excluded)`);
});

test("runnable staging benchmark executes end-to-end against actual built Worker in workerd", { timeout: 60_000 }, async t => {
  const fake = await startFakeEmDash(t);
  const share = randomUUID();
  const worker = await startBuiltWorker(t, {
    allowedOrigins: fake.origin,
    bindings: {
      BOARD_WS_ENABLED: "1",
      BOARD_DISPOSABLE_TARGET: "1",
      BOARD_BUILD_REVISION: BENCH_REVISION,
    },
  });

  const result = await runSyntheticStagingBenchmark({
    local: true,
    headless: true,
    env: {
      CANVAS_STAGING_BENCH_RUN: "1",
      CANVAS_STAGING_DISPOSABLE: "1",
      CANVAS_STAGING_TARGET_URL: worker.origin,
      CANVAS_STAGING_CONFIRM_HOST: new URL(worker.origin).host,
      CANVAS_STAGING_SITE_ORIGIN: fake.origin,
      CANVAS_STAGING_PLUGIN_ID: PLUGIN_ID,
      CANVAS_STAGING_EXPECTED_REVISION: BENCH_REVISION,
      CANVAS_STAGING_SYNTHETIC_BOARD_ID: `bench-synthetic-${share}`,
      CANVAS_STAGING_MOVE_COUNT: "4",
      CANVAS_STAGING_IDLE_WINDOW_MS: "1500",
    },
  });

  assert.equal(result.ok, true, `benchmark failed: ${JSON.stringify(result)}`);
  assert.equal(result.target.revision, BENCH_REVISION);
  assert.equal(result.websocket.droppedCount, 0);
  assert.equal(result.polling650ms.droppedCount, 0);
  assert.equal(result.websocket.reconnectFromZero.ok, true);
  assert.equal(result.websocket.reconnectFromZero.droppedCount, 0);
  assert.equal(result.websocket.reconnectFromZero.counts.syncs, 1);
  assert.equal(result.websocket.active.counts.acceptedMoves, 4);
  assert.equal(result.polling650ms.active.counts.httpMoves, 4);
  assert.equal(result.websocket.idle.counts.httpRequests, 0);
  assert.ok(result.polling650ms.idle.counts.httpRequests >= 2);
  // Real workerd SQLite telemetry counters observed separately from modeled cost
  assert.equal(result.websocket.serverTelemetry.status, "observed");
  assert.equal(result.polling650ms.serverTelemetry.status, "observed");
  assert.ok(result.websocket.serverTelemetry.sqliteRowsWritten < result.polling650ms.serverTelemetry.sqliteRowsWritten);
  // Local workerd run never claims real cloud eviction
  assert.equal(result.websocket.hibernationEvidence.realCloudEvictionProven, false);
  assert.equal(result.measurementScope.harness, "transport_client_only");
  assert.equal(result.measurementScope.includesPeriodicMetadataRefresh, false);
  assert.equal(result.costModel.pricingRates.wsIncomingBillingRatio, 20);
  assert.ok(result.costModel.idleBoardHour.websocketHibernation.quantities.workerRequests >= 720);
  assert.ok(result.costModel.idleBoardHour.websocketHibernation.quantities.sqliteRowsWritten >= 1_440);
  assert.equal(result.costModel.idleBoardHour.websocketTransportOnly.quantities.sqliteRowsWritten, 0);
});

test("built Worker in workerd: presence reauthorizes recipients (4403), clears disconnected actor drags, and carries fresh metadata on replay", async t => {
  const fake = await startFakeEmDash(t);
  const share = randomUUID();
  const target = { site: fake.origin, plugin: PLUGIN_ID, share };
  const worker = await startBuiltWorker(t, {
    allowedOrigins: fake.origin,
    bindings: { BOARD_WS_ENABLED: "1" },
  });

  const peerA = await signIn(worker.origin, fake, { share });
  const peerB = await signIn(worker.origin, fake, { share });
  const wsA = await openWs(worker.mf, worker.origin, peerA.cookie, target);
  const wsB = await openWs(worker.mf, worker.origin, peerB.cookie, target);
  assert.equal(wsA.status, 101);
  assert.equal(wsB.status, 101);
  await wsA.nextFrame(); // initial snapshot
  await wsB.nextFrame(); // initial snapshot
  wsB.send("ping");
  assert.equal(await wsB.nextFrame(), "pong");
  await wsA.nextMatching(f => f.type === "presence");

  // Revoke Peer B's EmDash token while its Worker session stays unexpired, then connect Peer C
  fake.revokeToken(peerB.token);
  const peerC = await signIn(worker.origin, fake, { share });
  const wsC = await openWs(worker.mf, worker.origin, peerC.cookie, target);
  assert.equal(wsC.status, 101);
  await wsC.nextFrame(); // initial snapshot

  // Peer B must receive ZERO presence frames and must close with 4403 ACCESS_REVOKED
  const closeB = await wsB.waitForClose();
  assert.equal(closeB.code, 4403);
  assert.equal(wsB.queue.some(f => f.type === "presence"), false, "revoked peer must never receive presence broadcast");
  assert.ok(wsB.queue.some(f => f.type === "error" && f.code === "ACCESS_REVOKED"));

  // Drain Peer A's presence update from Peer C connecting
  await wsA.nextMatching(f => f.type === "presence");

  // Connect Peer D, revoke Peer D's token, then close Peer A -> webSocketClose presence fanout must also reject Peer D with 4403
  const peerD = await signIn(worker.origin, fake, { share });
  const wsD = await openWs(worker.mf, worker.origin, peerD.cookie, target);
  assert.equal(wsD.status, 101);
  await wsD.nextFrame(); // initial snapshot
  wsD.send("ping");
  assert.equal(await wsD.nextFrame(), "pong");
  await wsA.nextMatching(f => f.type === "presence");
  await wsC.nextMatching(f => f.type === "presence");

  // Peer A sends a drag preview, Peer D's token is revoked, and Peer A disconnects abruptly WITHOUT drag_end
  wsA.send({ type: "drag", cardId: "card-hero", x: 320, y: 240 });
  const dragFrame = await wsC.nextMatching(f => f.type === "drag");
  assert.ok(dragFrame.actorId, "drag frame must carry sender actorId");
  fake.revokeToken(peerD.token);
  wsA.close();
  await wsA.waitForClose();

  // Revoked Peer D must receive ZERO presence frames on webSocketClose and close with 4403
  const closeD = await wsD.waitForClose();
  assert.equal(closeD.code, 4403);
  assert.equal(wsD.queue.some(f => f.type === "presence"), false, "revoked peer must never receive presence on peer disconnect");
  assert.ok(wsD.queue.some(f => f.type === "error" && f.code === "ACCESS_REVOKED"));

  // Peer C receives presence with disconnectedActorIds containing Peer A's actorId
  const presenceAfterClose = await wsC.nextMatching(
    f => f.type === "presence" && Array.isArray(f.disconnectedActorIds) && f.disconnectedActorIds.includes(dragFrame.actorId),
  );
  assert.equal(presenceAfterClose.activeActorIds.includes(dragFrame.actorId), false);

  // Update EmDash shared designs & proposals, then verify reconnect replay delivers updated metadata
  fake.setDesigns([
    {
      placementId: "card-hero",
      designId: "design-hero",
      pageId: "home",
      pageTitle: "Home",
      route: "/",
      revisionId: "rev-2",
      label: "Hero Headline v2",
      before: "Original Headline",
      text: "Updated Headline",
      limit: 160,
      by: "Editor",
      createdAt: "2026-12-28T01:00:00.000Z",
    },
    {
      placementId: "card-footer",
      designId: "design-footer",
      pageId: "footer",
      pageTitle: "Footer",
      route: "/footer",
      revisionId: "rev-1",
      label: "Footer Copy",
      before: "Old Footer",
      text: "New Footer",
      limit: 160,
      by: "Editor",
      createdAt: "2026-12-28T01:00:00.000Z",
    },
  ]);
  fake.addProposal({ id: "prop-1", text: "Ship rev-2", by: "Editor", status: "approved" });

  wsC.close();
  await wsC.waitForClose();
  const wsC2 = await openWs(worker.mf, worker.origin, peerC.cookie, target, { reconnect: true });
  wsC2.send({ type: "sync", sinceSeq: 0 });
  const replay = await wsC2.nextMatching(f => f.type === "replay");
  assert.deepEqual(replay.cards.map(c => `${c.id}@${c.revisionId}`), ["card-hero@rev-2", "card-footer@rev-1"]);
  assert.equal(replay.proposals.length, 1);
  assert.equal(replay.proposals[0].status, "approved");
  wsC2.close();
});

function fakeWebSocketClass(sockets) {
  return class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(data) { this.sent.push(data); }
    close(code = 1000, reason = "") {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    }
    emit(msg) {
      const data = typeof msg === "string" ? msg : JSON.stringify(msg);
      this.dispatchEvent(Object.assign(new Event("message"), { data }));
    }
  };
}

async function startRetryClient(options = {}) {
  const sockets = [];
  const timers = new Map();
  let polls = 0;
  const client = createBoardTransportClient({
    mode: "auto",
    wsUrl: "ws://127.0.0.1/api/ws",
    WebSocketCtor: fakeWebSocketClass(sockets),
    keepaliveIntervalMs: 0,
    random: () => 1,
    setTimer(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimer(fn) { timers.delete(fn); },
    poll() { polls++; },
    ...options,
  });
  client.start();
  await Promise.resolve(); // Fake socket opens in a microtask.
  return {
    client, sockets, timers,
    get polls() { return polls; },
    get ws() { return sockets.at(-1); },
    async tick(ms) {
      assert.deepEqual([...timers.values()], [ms]);
      const [fn] = timers.keys();
      timers.delete(fn);
      fn();
      await Promise.resolve();
    },
  };
}

test("auto counts open then 1006 before sync and falls back to 650ms polling", async () => {
  const h = await startRetryClient();
  h.ws.close(1006);
  await h.tick(250);
  h.ws.close(1006);
  assert.equal(h.client.activeTransport, "polling");
  assert.equal(h.polls, 1);
  await Promise.resolve();
  await h.tick(650);
  assert.equal(h.polls, 2);
  assert.equal(h.sockets.length, 2);
  h.client.stop();
  assert.equal(h.timers.size, 0);
});

test("WebSocket-only pre-sync retries back off across five open/1006 cycles", async () => {
  const h = await startRetryClient({ mode: "websocket" });
  for (const delay of [250, 500, 1000, 2000, 4000]) {
    h.ws.close(1006);
    await h.tick(delay);
  }
  assert.equal(h.sockets.length, 6);
  assert.equal(h.polls, 0);
  h.client.stop();
});

test("pre-sync retries back off until a usable snapshot or contiguous reconnect replay", async () => {
  const h = await startRetryClient({ maxWsFailuresBeforeFallback: 3 });
  h.ws.emit("pong");
  h.ws.emit({ type: "presence", people: [] });
  h.ws.emit({ type: "snapshot", seq: -1, cards: [] });
  h.ws.emit({ type: "snapshot", seq: 0 });
  h.ws.emit({ type: "snapshot", seq: 0, cards: [null] });
  h.ws.emit({ type: "replay", fromSeq: 0, latestSeq: 0, events: [] });
  h.ws.close(1006);
  await h.tick(250);
  assert.equal(h.client.stats.hasSyncedOnce, false);
  assert.deepEqual(h.ws.sent, []);
  h.ws.close(1006);
  await h.tick(500);
  h.ws.emit({ type: "snapshot", seq: 0, cards: [] });
  h.ws.close(1006);
  await h.tick(250);
  assert.deepEqual(h.ws.sent, [JSON.stringify({ type: "sync", sinceSeq: 0 })]);
  h.ws.emit({ type: "replay", fromSeq: 0, latestSeq: 2, events: [{ seq: 2 }] });
  h.ws.close(1006);
  await h.tick(500);
  assert.equal(h.client.lastSeq, 0);
  const move = { seq: 1, payload: { card: { id: "card-hero", x: 10, y: 20, version: 1 } } };
  h.ws.emit({ type: "replay", fromSeq: 0, latestSeq: 1, events: [move] });
  assert.equal(h.client.lastSeq, 1);
  h.ws.close(1006);
  await h.tick(250);
  assert.deepEqual(h.ws.sent, [JSON.stringify({ type: "sync", sinceSeq: 1 })]);
  h.ws.emit({ type: "replay", fromSeq: 1, latestSeq: 1, events: [] });

  // The healthy socket disconnects, then three consecutive reconnects fail before sync.
  for (const delay of [250, 500, 1000]) {
    h.ws.close(1006);
    await h.tick(delay);
  }
  h.ws.close(1006);
  assert.equal(h.client.activeTransport, "polling");
  assert.equal(h.polls, 1);
  h.client.stop();
});

test("pre-sync revocation is terminal even at the auto fallback threshold", async () => {
  for (const code of [4401, 4403, 4409, "ACCESS_REVOKED", "BOARD_SCOPE_MISMATCH"]) {
    const h = await startRetryClient();
    h.ws.close(1006);
    await h.tick(250);
    if (typeof code === "number") h.ws.close(code);
    else h.ws.emit({ type: "error", code });
    h.client.resume();
    h.client.start();
    await h.client.pollNow();
    assert.equal(h.client.state, "revoked");
    assert.equal(h.polls, 0);
    assert.equal(h.sockets.length, 2);
    assert.equal(h.timers.size, 0);
  }
});

test("transport client and connectBoard recover sequence gaps/503s, retain events during hydration, retry transient 503 hydration, and refresh EmDash metadata", async () => {
  // 1. Sequence gap recovery & uncorrelated 503 backoff resync in createBoardTransportClient
  const sockets = [];
  const FakeWebSocket = fakeWebSocketClass(sockets);
  const applied = [];
  const client = createBoardTransportClient({
    mode: "websocket",
    wsUrl: "ws://127.0.0.1/api/ws",
    WebSocketCtor: FakeWebSocket,
    keepaliveIntervalMs: 0,
    reconnectBaseMs: 20,
    reconnectMaxMs: 40,
    random: () => 0,
    onEvent(ev) { applied.push(ev); },
  });
  client.start();
  await new Promise(resolve => setTimeout(resolve, 10));
  const ws = sockets.at(-1);
  ws.emit({ type: "snapshot", seq: 0, boardId: "b1", cards: [] });
  assert.equal(client.lastSeq, 0);

  // Server skipped seq 1 due to recipient 503, then delivers seq 2: client must detect gap and sync sinceSeq=0
  ws.emit({ type: "error", code: "UPSTREAM_UNAVAILABLE", retryable: true });
  ws.emit({ type: "event", seq: 2, event: { seq: 2, payload: { card: { id: "card-b", x: 20, y: 20, version: 1 } } } });
  assert.equal(client.lastSeq, 0, "must not advance lastSeq past skipped event 1");
  assert.equal(applied.length, 0, "must not apply out-of-order seq 2 before recovering seq 1");
  const syncFrames = ws.sent.map(s => JSON.parse(s)).filter(f => f.type === "sync");
  assert.equal(syncFrames.length, 1);
  assert.equal(syncFrames[0].sinceSeq, 0);

  // Server replies with replay [1, 2] -> both events apply in order
  ws.emit({
    type: "replay",
    fromSeq: 0,
    latestSeq: 2,
    events: [
      { seq: 1, payload: { card: { id: "card-a", x: 10, y: 10, version: 1 } } },
      { seq: 2, payload: { card: { id: "card-b", x: 20, y: 20, version: 1 } } },
    ],
  });
  assert.equal(client.lastSeq, 2);
  assert.deepEqual(applied.map(e => e.seq), [1, 2]);

  // Uncorrelated 503 with NO subsequent event must still trigger delayed backoff sync sinceSeq=2
  ws.emit({ type: "error", code: "UPSTREAM_UNAVAILABLE", retryable: true });
  await new Promise(resolve => setTimeout(resolve, 40));
  const syncFramesAfter503 = ws.sent.map(s => JSON.parse(s)).filter(f => f.type === "sync");
  assert.equal(syncFramesAfter503.length, 2);
  assert.equal(syncFramesAfter503[1].sinceSeq, 2);
  client.stop();

  // 2. connectBoard: retain events during hydration, retry transient 503 hydration, and refresh authoritative metadata
  const originalFetch = globalThis.fetch;
  const originalWS = globalThis.WebSocket;
  const cbSockets = [];
  class MockWS extends FakeWebSocket {
    constructor(url) {
      super(url);
      cbSockets.push(this);
    }
  }

  let fetchAttempt = 0;
  let releaseHydration = null;
  const hydrationInFlight = new Promise(resolve => { releaseHydration = resolve; });
  let emdashRev = "rev-1";
  let emdashProposals = [];
  let extraCard = false;

  globalThis.WebSocket = MockWS;
  globalThis.fetch = async (_url, init) => {
    fetchAttempt++;
    const body = JSON.parse(init.body);
    // Attempt 1: transient 503 on initial preview hydration
    if (fetchAttempt === 1) {
      return new Response(JSON.stringify({ error: "UPSTREAM_UNAVAILABLE" }), { status: 503 });
    }
    // Attempt 2: hold open so a peer WS event arrives during hydration, then resolve with older coordinates
    if (fetchAttempt === 2) {
      await hydrationInFlight;
    }
    const cards = [
      {
        id: "card-hero",
        placementId: "card-hero",
        designId: "design-hero",
        revisionId: emdashRev,
        label: emdashRev === "rev-2" ? "Hero v2" : "Hero v1",
        by: "Editor",
        x: 0,
        y: 0,
        version: null,
        ...(body.includePreviews && { preview: `<p>${emdashRev}</p>` }),
      },
      ...(extraCard ? [{
        id: "card-extra",
        placementId: "card-extra",
        designId: "design-extra",
        revisionId: "rev-1",
        label: "Extra Card",
        by: "Editor",
        x: 520,
        y: 0,
        version: null,
        ...(body.includePreviews && { preview: "<p>extra</p>" }),
      }] : []),
    ];
    return new Response(JSON.stringify({
      boardId: "b1",
      cards,
      proposals: emdashProposals,
      people: ["Collaborator A"],
      role: "editor",
      saved: true,
      current: true,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const emitted = [];
    let disconnectedCalls = 0;
    const sync = connectBoard("/api/state", {
      transport: "websocket",
      wsUrl: "ws://127.0.0.1/api/ws",
      hydrationRetryBaseMs: 25,
      hydrationRetryMaxMs: 50,
      metadataRefreshIntervalMs: 50,
    });
    const handle = sync.connect({
      onState(state) { emitted.push(state); },
      onDisconnected() { disconnectedCalls++; },
      onAccessEnded() { throw new Error("unexpected revocation"); },
    });

    await new Promise(resolve => setTimeout(resolve, 10));
    const ws2 = cbSockets.at(-1);
    ws2.emit({
      type: "snapshot",
      seq: 0,
      boardId: "b1",
      cards: [{ id: "card-hero", revisionId: "rev-1", label: "Hero v1", by: "Editor", x: 0, y: 0, version: null }],
      proposals: [],
      people: ["Collaborator A"],
      role: "editor",
    });

    // Wait for first 503 failure + retry to start attempt 2
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(disconnectedCalls >= 1, "transient 503 should notify disconnected");
    assert.equal(emitted.length, 0, "board has not hydrated yet");

    // Peer move arrives WHILE attempt 2 hydration is in-flight!
    ws2.emit({
      type: "event",
      seq: 1,
      event: { seq: 1, payload: { card: { id: "card-hero", x: 240, y: 160, version: 1 } } },
    });
    releaseHydration();

    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(emitted.length >= 1, "retry must hydrate board after transient 503");
    const firstState = emitted.at(-1);
    assert.equal(firstState.cards[0].x, 240, "in-flight WS move must survive snapshot hydration");
    assert.equal(firstState.cards[0].y, 160);
    assert.equal(firstState.cards[0].version, 1);
    assert.equal(firstState.cards[0].preview, "<p>rev-1</p>");

    // Now mutate EmDash metadata while WS stays healthy: bump revision, add 2nd design, add proposal
    emdashRev = "rev-2";
    extraCard = true;
    emdashProposals = [{ id: "p-2", text: "Approved edit", status: "approved" }];
    await new Promise(resolve => setTimeout(resolve, 120));

    const refreshed = emitted.at(-1);
    assert.equal(refreshed.cards.length, 2, "authoritative metadata refresh must add new EmDash design");
    assert.equal(refreshed.cards[0].revisionId, "rev-2");
    assert.equal(refreshed.cards[0].preview, "<p>rev-2</p>");
    assert.equal(refreshed.cards[0].x, 240, "metadata refresh must preserve newer live WS coordinates");
    assert.equal(refreshed.cards[0].version, 1);
    assert.equal(refreshed.cards[1].preview, "<p>extra</p>");
    assert.equal(refreshed.proposals[0].status, "approved");

    handle.stop();
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWS;
  }
});
