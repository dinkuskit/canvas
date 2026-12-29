import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CanvasBoardRoom, createWorkerHandler } from "../src/index.js";
import { WS_CLOSE_CODES, boardKeyFor } from "../src/room.js";

function makeRoomSql(db) {
  return {
    exec(query, ...params) {
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        return { toArray: () => stmt.all(...params) };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
}

function createFakeWs(tags = []) {
  let attachment = null;
  const sent = [];
  let closed = null;
  return {
    readyState: 1,
    tags,
    sent,
    get closed() { return closed; },
    serializeAttachment(att) { attachment = structuredClone(att); },
    deserializeAttachment() { return attachment ? structuredClone(attachment) : null; },
    send(data) {
      if (closed) throw new Error("Socket closed");
      sent.push(typeof data === "string" && data !== "pong" ? JSON.parse(data) : data);
    },
    close(code, reason) {
      if (closed) return;
      this.readyState = 3;
      closed = { code, reason };
    },
  };
}

function createRoomWithSockets(db, envOverrides = {}, fetchImpl = fetch) {
  const sockets = [];
  const ctx = {
    storage: { sql: makeRoomSql(db) },
    acceptWebSocket(ws, tags) {
      ws.tags = [...tags];
      sockets.push(ws);
    },
    getWebSockets(tag) {
      if (!tag) return sockets.filter(ws => ws.readyState === 1);
      return sockets.filter(ws => ws.readyState === 1 && ws.tags.includes(tag));
    },
  };
  const room = new CanvasBoardRoom(ctx, envOverrides, { fetchImpl });
  return { room, ctx, sockets };
}

function cookiePair(response, name) {
  const all = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie")].filter(Boolean);
  for (const raw of all) {
    const pair = raw.split(";")[0];
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return null;
}

function createFakeEmDash(siteOrigin, { designs } = {}) {
  const codes = new Map();
  const tokens = new Map();
  const proposals = [];
  const activeDesigns = designs ?? [
    {
      placementId: "card-hero",
      designId: "dsn-hero",
      pageId: "home",
      pageTitle: "Home",
      route: "/",
      revisionId: "rev-home-1",
      label: "Hero Headline",
      before: "Northline Field Gear",
      text: "Find your trail",
      limit: 160,
      by: "Mira",
      createdAt: "2026-12-28T00:00:00.000Z",
    },
  ];

  const fetchImpl = async (urlStr, init = {}) => {
    const url = new URL(urlStr);
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({ resource: `${siteOrigin}/_emdash/api/mcp`, authorization_servers: [siteOrigin] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        registration_endpoint: `${siteOrigin}/_emdash/api/oauth/register`,
        authorization_endpoint: `${siteOrigin}/_emdash/oauth/authorize`,
        token_endpoint: `${siteOrigin}/_emdash/api/oauth/token`,
        revocation_endpoint: `${siteOrigin}/_emdash/api/oauth/token/revoke`,
      });
    }
    if (url.pathname === "/_emdash/api/oauth/register") {
      const body = JSON.parse(init.body);
      return Response.json({ client_id: "client-gen", redirect_uris: body.redirect_uris, scope: body.scope }, { status: 201 });
    }
    if (url.pathname === "/_emdash/api/oauth/token") {
      const body = JSON.parse(init.body);
      const saved = codes.get(body.code);
      if (!saved) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
      if (challenge !== saved.challenge) return Response.json({ error: "invalid_verifier" }, { status: 400 });
      codes.delete(body.code);
      const accessToken = `tok_${randomUUID()}`;
      tokens.set(accessToken, { scope: saved.scope, share: saved.share });
      return Response.json({
        access_token: accessToken,
        refresh_token: `ref_${randomUUID()}`,
        scope: saved.scope,
        expires_in: 3600,
      });
    }
    if (url.pathname === "/_emdash/api/mcp") {
      const token = (init.headers?.Authorization ?? "").replace(/^Bearer /, "");
      if (!tokens.has(token)) {
        return Response.json({ jsonrpc: "2.0", id: 1, error: { message: "INVALID_TOKEN" } }, { status: 401 });
      }
      const rpc = JSON.parse(init.body);
      if (rpc.params.name === "dinkus-canvas__board_open") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                boardId: rpc.params.arguments.share,
                title: "Northline Board",
                expiresAt: "2027-01-04T00:00:00.000Z",
                designs: activeDesigns,
                proposals,
              }),
            }],
          },
        });
      }
      if (rpc.params.name === "dinkus-canvas__board_propose") {
        const entry = { id: randomUUID(), text: rpc.params.arguments.text, by: "Mira", status: "open" };
        proposals.push(entry);
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify({ id: entry.id, status: "open" }) }] },
        });
      }
    }
    return new Response("Not Found", { status: 404 });
  };

  return {
    fetchImpl,
    proposals,
    issueCode(authUrl, share) {
      const u = new URL(authUrl);
      const code = `code_${randomUUID()}`;
      codes.set(code, { challenge: u.searchParams.get("code_challenge"), scope: u.searchParams.get("scope"), share });
      return { code, state: u.searchParams.get("state") };
    },
  };
}

async function signIn(worker, env, fake, { workerOrigin, siteOrigin, pluginId = "dinkus-canvas", share }) {
  const openRes = await worker.fetch(
    new Request(`${workerOrigin}/open?site=${encodeURIComponent(siteOrigin)}&plugin=${pluginId}&share=${share}`),
    env,
  );
  assert.equal(openRes.status, 302);
  const nonceCookie = cookiePair(openRes, "canvas_oauth_nonce");
  const { code, state } = fake.issueCode(openRes.headers.get("location"), share);
  const cbRes = await worker.fetch(
    new Request(`${workerOrigin}/callback?code=${code}&state=${state}`, { headers: { Cookie: nonceCookie } }),
    env,
  );
  assert.equal(cbRes.status, 302);
  const sessionCookie = cookiePair(cbRes, "canvas_board_session");
  return { cookie: sessionCookie, sessionId: sessionCookie.split("=")[1] };
}

test("writer-generation guard rejects stale HTTP and WS writes after rewind even when restored card version matches (v7 -> v8 -> restore v7)", async t => {
  const siteOrigin = "https://northline.example";
  const workerOrigin = "https://board.example";
  const pluginId = "dinkus-canvas";
  const share = randomUUID();
  const target = { site: siteOrigin, plugin: pluginId, share };
  const fake = createFakeEmDash(siteOrigin);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());

  const { room, ctx } = createRoomWithSockets(db, { ALLOWED_EMDASH_ORIGINS: siteOrigin }, fake.fetchImpl);
  const env = {
    ALLOWED_EMDASH_ORIGINS: siteOrigin,
    BOARD_WS_ENABLED: "1",
    BOARD_STATE: {
      idFromName: name => name,
      get: () => room,
    },
  };
  const worker = createWorkerHandler({ fetchImpl: fake.fetchImpl });

  const mira = await signIn(worker, env, fake, { workerOrigin, siteOrigin, share });
  const jon = await signIn(worker, env, fake, { workerOrigin, siteOrigin, share });

  const postState = (cookie, body) => worker.fetch(
    new Request(`${workerOrigin}/api/state`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, ...body }),
    }),
    env,
  );

  // Advance card-hero to v7 (Save A at x=170, y=270), then to v8 (Save B at x=880, y=980).
  let version = null;
  for (let i = 1; i <= 7; i++) {
    const res = await postState(mira.cookie, {
      writerGeneration: 1,
      change: { id: "card-hero", version, x: 100 + i * 10, y: 200 + i * 10 },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.conflict, false);
    assert.equal(data.writerGeneration, 1);
    version = data.cards[0].version;
  }
  assert.equal(version, 7);

  // Save B advances card-hero from v7 -> v8.
  const saveBRes = await postState(jon.cookie, {
    writerGeneration: 1,
    change: { id: "card-hero", version: 7, x: 880, y: 980 },
  });
  assert.equal(saveBRes.status, 200);
  const saveBData = await saveBRes.json();
  assert.equal(saveBData.cards[0].version, 8);
  assert.equal(saveBData.cards[0].x, 880);

  // Attach a live gen-1 WebSocket socket to the room before restore.
  const boardKey = boardKeyFor(siteOrigin, pluginId, share);
  const boardTag = `board:${createHash("sha256").update(boardKey).digest("hex")}`;
  const sessTag = `sess:${createHash("sha256").update(mira.sessionId).digest("hex")}`;
  const staleWs = createFakeWs();
  ctx.acceptWebSocket(staleWs, [boardTag, sessTag]);
  staleWs.serializeAttachment({
    v: 1,
    boardKey,
    siteOrigin,
    pluginId,
    shareId: share,
    sessionId: mira.sessionId,
    actorId: "actor-mira",
    label: "Mira",
    role: "editor",
    writerGeneration: 1,
    expiresAt: Date.now() + 60_000,
    connectedAt: Date.now(),
    lastAuthCheckAt: Date.now(),
  });

  // Restore Save A: card-hero is back at (170, 270) v7, and card-removed is tombstoned.
  const restoreRes = await room.fetch(new Request("https://board.internal/board/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      siteOrigin,
      pluginId,
      shareId: share,
      cards: [{ id: "card-hero", x: 170, y: 270, version: 7 }],
      removedCardIds: ["card-removed"],
    }),
  }));
  assert.equal(restoreRes.status, 200);
  const restoreData = await restoreRes.json();
  assert.equal(restoreData.writerGeneration, 2);
  assert.equal(restoreData.retiredGeneration, 1);
  assert.equal(restoreData.retiredSockets, 1);
  assert.deepEqual(restoreData.cards, [{ id: "card-hero", x: 170, y: 270, version: 7 }]);

  // The gen-1 WebSocket was immediately retired with GENERATION_MISMATCH + close code 4412.
  assert.equal(staleWs.closed?.code, WS_CLOSE_CODES.GENERATION_MISMATCH);
  assert.equal(staleWs.sent[0].type, "error");
  assert.equal(staleWs.sent[0].code, "GENERATION_MISMATCH");
  assert.equal(staleWs.sent[0].reauthRequired, true);
  assert.equal(staleWs.sent[0].writerGeneration, 2);

  // 1. Stale HTTP tab submitting v7 (EXACT match to restored card!) under old writerGeneration: 1 -> 409 GENERATION_MISMATCH.
  const staleGen1Res = await postState(mira.cookie, {
    writerGeneration: 1,
    change: { id: "card-hero", version: 7, x: 999, y: 999 },
  });
  assert.equal(staleGen1Res.status, 409);
  const staleGen1Data = await staleGen1Res.json();
  assert.equal(staleGen1Data.error, "GENERATION_MISMATCH");
  assert.equal(staleGen1Data.reauthRequired, true);
  assert.equal(staleGen1Data.writerGeneration, 2);
  assert.equal(staleGen1Data.receivedGeneration, 1);

  // 2. Stale HTTP tab omitting writerGeneration after restore -> ALSO 409 GENERATION_MISMATCH.
  const omittedGenRes = await postState(mira.cookie, {
    change: { id: "card-hero", version: 7, x: 777, y: 777 },
  });
  assert.equal(omittedGenRes.status, 409);
  const omittedGenData = await omittedGenRes.json();
  assert.equal(omittedGenData.error, "GENERATION_MISMATCH");
  assert.equal(omittedGenData.reauthRequired, true);
  assert.equal(omittedGenData.writerGeneration, 2);

  // 3. Stale HTTP /api/propose under old generation -> 409 GENERATION_MISMATCH and 0 proposals sent.
  const staleProposeRes = await worker.fetch(
    new Request(`${workerOrigin}/api/propose`, {
      method: "POST",
      headers: { Cookie: mira.cookie, Origin: workerOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ target, text: "Stale proposal", writerGeneration: 1 }),
    }),
    env,
  );
  assert.equal(staleProposeRes.status, 409);
  const staleProposeData = await staleProposeRes.json();
  assert.equal(staleProposeData.error, "GENERATION_MISMATCH");
  assert.equal(staleProposeData.reauthRequired, true);
  assert.equal(staleProposeData.writerGeneration, 2);
  assert.equal(fake.proposals.length, 0);

  // 4. Stale WS message (simulating hibernation wake with gen-1 attachment) carrying v7 -> rejected & closed 4412.
  const wakingStaleWs = createFakeWs();
  wakingStaleWs.serializeAttachment({
    v: 1,
    boardKey,
    siteOrigin,
    pluginId,
    shareId: share,
    sessionId: mira.sessionId,
    actorId: "actor-mira",
    label: "Mira",
    role: "editor",
    writerGeneration: 1,
    expiresAt: Date.now() + 60_000,
    connectedAt: Date.now(),
    lastAuthCheckAt: Date.now(),
  });
  await room.webSocketMessage(
    wakingStaleWs,
    JSON.stringify({ type: "move", cardId: "card-hero", x: 555, y: 555, version: 7, clientOpId: "stale-ws-1" }),
  );
  assert.equal(wakingStaleWs.closed?.code, WS_CLOSE_CODES.GENERATION_MISMATCH);
  assert.equal(wakingStaleWs.sent[0].code, "GENERATION_MISMATCH");
  assert.equal(wakingStaleWs.sent[0].reauthRequired, true);
  assert.equal(wakingStaleWs.sent[0].clientOpId, "stale-ws-1");

  // 5. Late AI/client message carrying old writerGeneration: 1 over a freshly reconnected gen-2 socket -> rejected without closing socket or mutating state.
  const freshWs = createFakeWs();
  ctx.acceptWebSocket(freshWs, [boardTag, sessTag]);
  freshWs.serializeAttachment({
    v: 1,
    boardKey,
    siteOrigin,
    pluginId,
    shareId: share,
    sessionId: jon.sessionId,
    actorId: "actor-jon",
    label: "Jon",
    role: "editor",
    writerGeneration: 2,
    expiresAt: Date.now() + 60_000,
    connectedAt: Date.now(),
    lastAuthCheckAt: Date.now(),
  });
  await room.webSocketMessage(
    freshWs,
    JSON.stringify({
      type: "move",
      cardId: "card-hero",
      x: 444,
      y: 444,
      version: 7,
      writerGeneration: 1,
      clientOpId: "late-ai-msg",
    }),
  );
  assert.equal(freshWs.closed, null);
  assert.equal(freshWs.sent[0].type, "error");
  assert.equal(freshWs.sent[0].code, "GENERATION_MISMATCH");
  assert.equal(freshWs.sent[0].reauthRequired, true);
  assert.equal(freshWs.sent[0].writerGeneration, 2);
  assert.equal(freshWs.sent[0].clientOpId, "late-ai-msg");

  // 6. Removed card can never be resurrected under gen 1 OR gen 2.
  const resurrectGen2 = room.applyCardMove({
    boardKey,
    move: { id: "card-removed", x: 10, y: 10, version: null },
    validCardIds: ["card-hero", "card-removed"],
    actorId: "actor-jon",
    now: Date.now(),
  });
  assert.equal(resurrectGen2.conflict, true);
  assert.equal(resurrectGen2.card, null);

  // Confirm card-hero is STILL untouched at Save A (170, 270) v7.
  const resyncRes = await postState(mira.cookie, {});
  assert.equal(resyncRes.status, 200);
  const resyncData = await resyncRes.json();
  assert.equal(resyncData.writerGeneration, 2);
  assert.deepEqual(
    { x: resyncData.cards[0].x, y: resyncData.cards[0].y, version: resyncData.cards[0].version },
    { x: 170, y: 270, version: 7 },
  );

  // 7. Reauthorized collaborator submits move under writerGeneration: 2 -> SUCCEEDS!
  const validGen2Res = await postState(mira.cookie, {
    writerGeneration: 2,
    change: { id: "card-hero", version: 7, x: 215, y: 315 },
  });
  assert.equal(validGen2Res.status, 200);
  const validGen2Data = await validGen2Res.json();
  assert.equal(validGen2Data.conflict, false);
  assert.equal(validGen2Data.writerGeneration, 2);
  assert.equal(validGen2Data.cards[0].x, 215);
  assert.equal(validGen2Data.cards[0].y, 315);
  assert.equal(validGen2Data.cards[0].version, 8);

  // 8. Writer generation persists monotonically across room restart / re-instantiation.
  const { room: restartedRoom } = createRoomWithSockets(db, { ALLOWED_EMDASH_ORIGINS: siteOrigin }, fake.fetchImpl);
  assert.equal(restartedRoom.getWriterGeneration(boardKey), 2);
  const secondRestore = await restartedRoom.restoreBoard({
    boardKey,
    cards: [{ id: "card-hero", x: 170, y: 270, version: 7 }],
    now: Date.now(),
  });
  assert.equal(secondRestore.writerGeneration, 3);
  assert.equal(restartedRoom.getWriterGeneration(boardKey), 3);
});
