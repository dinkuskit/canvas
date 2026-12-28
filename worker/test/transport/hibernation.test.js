import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_CODES,
  utf8ByteLength,
} from "../../src/transport/guards.js";
import {
  DEFAULT_PING_MESSAGE,
  DEFAULT_PONG_MESSAGE,
  configureHibernationAutoResponse,
  createBoardSocketTransport,
} from "../../src/transport/hibernation.js";

function createTestSql() {
  const db = new DatabaseSync(":memory:");
  let writeCount = 0;
  const sql = {
    exec(query, ...params) {
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        return { toArray: () => stmt.all(...params) };
      }
      writeCount++;
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
  return {
    db,
    sql,
    get writeCount() {
      return writeCount;
    },
    close: () => db.close(),
  };
}

function createMockHibernationCtx() {
  const entries = []; // { ws, tags }
  let autoResponse = null;

  function makeSocket(name) {
    let attachment = null;
    const sent = [];
    let closed = null;
    const ws = {
      name,
      readyState: 1,
      sent,
      get closed() {
        return closed;
      },
      send(data) {
        if (this.readyState !== 1) throw new Error("Socket closed");
        sent.push(data);
      },
      close(code, reason) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        closed = { code, reason };
      },
      serializeAttachment(val) {
        // Mimics structured clone semantics (mutations after call not retained).
        attachment = structuredClone(val);
      },
      deserializeAttachment() {
        return attachment === null ? null : structuredClone(attachment);
      },
      parsedSent() {
        return sent.map(item => (item === DEFAULT_PONG_MESSAGE ? item : JSON.parse(item)));
      },
      clearSent() {
        sent.length = 0;
      },
    };
    return ws;
  }

  const ctx = {
    acceptWebSocket(ws, tags = []) {
      entries.push({ ws, tags: [...tags] });
    },
    getWebSockets(tag) {
      return entries
        .filter(e => e.ws.readyState !== 3 && (!tag || e.tags.includes(tag)))
        .map(e => e.ws);
    },
    getTags(ws) {
      const found = entries.find(e => e.ws === ws);
      if (!found) throw new Error("WebSocket not accepted");
      return [...found.tags];
    },
    setWebSocketAutoResponse(pair) {
      autoResponse = pair;
    },
    getWebSocketAutoResponse() {
      return autoResponse;
    },
  };

  return { ctx, makeSocket };
}

function createBoardModel() {
  const cards = new Map([
    ["card-1", { id: "card-1", x: 0, y: 0, version: 0 }],
    ["card-2", { id: "card-2", x: 520, y: 0, version: 0 }],
  ]);
  let mutationCalls = 0;

  return {
    get mutationCalls() {
      return mutationCalls;
    },
    getSnapshot() {
      return {
        boardVersion: 1,
        cards: [...cards.values()].map(c => ({ ...c })),
      };
    },
    applyMutation(attachment, msg) {
      mutationCalls++;
      if (msg.type === "move") {
        const cur = cards.get(msg.cardId);
        if (!cur) return { error: "UNKNOWN_CARD" };
        if (cur.version !== msg.version) {
          return { conflict: true, card: { ...cur } };
        }
        const next = { id: cur.id, x: msg.x, y: msg.y, version: cur.version + 1 };
        cards.set(cur.id, next);
        return { conflict: false, card: next };
      }
      if (msg.type === "remove") {
        const cur = cards.get(msg.cardId);
        if (!cur) return { error: "UNKNOWN_CARD" };
        if (cur.version !== msg.version) {
          return { conflict: true, card: { ...cur } };
        }
        cards.delete(cur.id);
        return { conflict: false, card: { id: cur.id, removed: true, version: cur.version + 1 } };
      }
      return { conflict: false };
    },
  };
}

test("hibernation auto-response registers ping/pong pair and fallback ping incurs zero SQLite writes", async t => {
  const env = createTestSql();
  t.after(env.close);
  const { ctx, makeSocket } = createMockHibernationCtx();
  const model = createBoardModel();

  class FakePair {
    constructor(req, res) {
      this.req = req;
      this.res = res;
    }
  }
  assert.equal(configureHibernationAutoResponse(ctx, { PairCtor: FakePair }), true);
  assert.equal(ctx.getWebSocketAutoResponse().req, DEFAULT_PING_MESSAGE);
  assert.equal(ctx.getWebSocketAutoResponse().res, DEFAULT_PONG_MESSAGE);

  const transport = createBoardSocketTransport({
    ctx,
    sql: env.sql,
    boardScope: { storeId: "store-1", boardId: "board-1" },
    recheckAccess: () => ({ ok: true, role: "editor" }),
    applyMutation: model.applyMutation,
    getSnapshot: model.getSnapshot,
  });

  const ws = makeSocket("editor");
  const accepted = await transport.acceptConnection({
    serverSocket: ws,
    sessionId: "sess-1",
    actorId: "actor-1",
    label: "Mira",
  });
  assert.equal(accepted.ok, true);
  // Initial open sends exactly one snapshot frame (no duplicate sync).
  assert.equal(ws.parsedSent().length, 1);
  assert.equal(ws.parsedSent()[0].type, "snapshot");
  assert.equal(ws.parsedSent()[0].reason, "INITIAL");
  assert.equal(ws.parsedSent()[0].seq, 0);

  ws.clearSent();
  const writesBefore = env.writeCount;
  const pingRes = await transport.handleMessage(ws, "ping");
  assert.equal(pingRes.handled, true);
  assert.deepEqual(ws.sent, ["pong"]);
  assert.equal(env.writeCount, writesBefore);
});

test("exact 16384-byte UTF-8 frame (including multibyte) accepted and 16385-byte frame rejected before parse/writes/broadcasts", async t => {
  const env = createTestSql();
  t.after(env.close);
  const { ctx, makeSocket } = createMockHibernationCtx();
  const model = createBoardModel();
  let authChecks = 0;

  const transport = createBoardSocketTransport({
    ctx,
    sql: env.sql,
    boardScope: { storeId: "store-1", boardId: "board-bytes" },
    recheckAccess: () => {
      authChecks++;
      return { ok: true, role: "editor" };
    },
    applyMutation: model.applyMutation,
    getSnapshot: model.getSnapshot,
  });

  const editor = makeSocket("editor");
  const peer = makeSocket("peer");
  await transport.acceptConnection({ serverSocket: editor, sessionId: "s1", actorId: "a1", label: "Mira" });
  await transport.acceptConnection({ serverSocket: peer, sessionId: "s2", actorId: "a2", label: "Jon" });
  editor.clearSent();
  peer.clearSent();

  // Construct an exact 16,384 UTF-8 byte valid JSON move message padded with spaces (trailing whitespace)
  // AND a multibyte emoji-padded frame where .length < 16384!
  const baseObj = { type: "board_op", op: "duplicate", boardVersion: 1, sourceId: "card-1", placementId: "card-dup", label: "🚀" };
  const baseJson = JSON.stringify(baseObj);
  const padExact = MAX_WS_PAYLOAD_BYTES - utf8ByteLength(baseJson);
  const exact16384 = baseJson + " ".repeat(padExact);
  assert.equal(utf8ByteLength(exact16384), 16_384);
  assert.ok(exact16384.length < 16_384, "multibyte emoji makes UTF-16 length strictly less than 16384");

  const okRes = await transport.handleMessage(editor, exact16384);
  assert.equal(okRes.handled, true);
  assert.equal(okRes.seq, 1);
  assert.equal(peer.parsedSent().some(m => m.type === "event" && m.seq === 1), true);

  // Now test 16,385 UTF-8 bytes (still UTF-16 length < 16384 because of multibyte emoji!)
  editor.clearSent();
  peer.clearSent();
  const authBefore = authChecks;
  const writesBefore = env.writeCount;
  const mutationsBefore = model.mutationCalls;

  const over16385 = exact16384 + " ";
  assert.equal(utf8ByteLength(over16385), 16_385);
  assert.ok(over16385.length < 16_384, "UTF-16 string.length is still < 16384 despite 16385 UTF-8 bytes");

  const rejectRes = await transport.handleMessage(editor, over16385);
  assert.equal(rejectRes.handled, false);
  assert.equal(rejectRes.code, "PAYLOAD_TOO_LARGE");
  assert.equal(editor.parsedSent()[0].code, "PAYLOAD_TOO_LARGE");
  assert.equal(editor.parsedSent()[0].bytes, 16_385);
  assert.equal(authChecks, authBefore, "byte guard must run before auth/parse");
  assert.equal(model.mutationCalls, mutationsBefore, "byte guard must run before writes");
  assert.equal(env.writeCount, writesBefore, "byte guard must incur zero SQLite writes");
  assert.equal(peer.sent.length, 0, "byte guard must run before broadcasts");
});

test("viewer role is strictly read-only before writes and broadcasts, including mid-session role downgrade", async t => {
  const env = createTestSql();
  t.after(env.close);
  const { ctx, makeSocket } = createMockHibernationCtx();
  const model = createBoardModel();
  const roles = new Map([["a-viewer", "viewer"], ["a-editor", "editor"]]);

  const transport = createBoardSocketTransport({
    ctx,
    sql: env.sql,
    boardScope: { storeId: "store-1", boardId: "board-roles" },
    recheckAccess: att => ({ ok: true, role: roles.get(att.actorId) }),
    applyMutation: model.applyMutation,
    getSnapshot: model.getSnapshot,
  });

  const viewer = makeSocket("viewer");
  const editor = makeSocket("editor");
  await transport.acceptConnection({ serverSocket: viewer, sessionId: "sv", actorId: "a-viewer", label: "Viewer" });
  await transport.acceptConnection({ serverSocket: editor, sessionId: "se", actorId: "a-editor", label: "Editor" });
  viewer.clearSent();
  editor.clearSent();

  const writesBefore = env.writeCount;
  const attempts = [
    { type: "drag", cardId: "card-1", x: 10, y: 20 },
    { type: "drag_end", cardId: "card-1", x: 10, y: 20 },
    { type: "move", cardId: "card-1", x: 10, y: 20, version: 0, clientOpId: "op-1" },
    { type: "remove", cardId: "card-1", version: 0, clientOpId: "op-2" },
    { type: "board_op", op: "reorder", boardVersion: 1, order: ["card-2", "card-1"] },
  ];

  for (const frame of attempts) {
    const res = await transport.handleMessage(viewer, JSON.stringify(frame));
    assert.equal(res.handled, false);
    assert.equal(res.code, "FORBIDDEN_READ_ONLY");
  }
  assert.equal(model.mutationCalls, 0, "viewer must never invoke applyMutation");
  assert.equal(env.writeCount, writesBefore, "viewer must incur zero SQLite writes");
  assert.equal(editor.sent.length, 0, "viewer must never trigger broadcasts to other peers");

  // Viewer CAN still sync
  viewer.clearSent();
  const syncRes = await transport.handleMessage(viewer, JSON.stringify({ type: "sync", sinceSeq: 0 }));
  assert.equal(syncRes.handled, true);
  assert.equal(viewer.parsedSent()[0].type, "replay");

  // Editor succeeds before downgrade, then gets downgraded mid-session to viewer
  const okMove = await transport.handleMessage(editor, JSON.stringify({
    type: "move", cardId: "card-1", x: 55, y: 66, version: 0, clientOpId: "ed-1",
  }));
  assert.equal(okMove.handled, true);
  assert.equal(okMove.seq, 1);

  roles.set("a-editor", "viewer");
  viewer.clearSent();
  editor.clearSent();
  const writesAfterDowngrade = env.writeCount;
  const mutationsAfterDowngrade = model.mutationCalls;

  const blockedAfterDowngrade = await transport.handleMessage(editor, JSON.stringify({
    type: "drag", cardId: "card-1", x: 80, y: 90,
  }));
  assert.equal(blockedAfterDowngrade.handled, false);
  assert.equal(blockedAfterDowngrade.code, "FORBIDDEN_READ_ONLY");
  assert.equal(editor.deserializeAttachment().role, "viewer");
  assert.equal(model.mutationCalls, mutationsAfterDowngrade);
  assert.equal(env.writeCount, writesAfterDowngrade);
  assert.equal(viewer.sent.length, 0);
});

test("ephemeral drags broadcast to peers without writing SQLite or incrementing seq", async t => {
  const env = createTestSql();
  t.after(env.close);
  const { ctx, makeSocket } = createMockHibernationCtx();
  const model = createBoardModel();

  const transport = createBoardSocketTransport({
    ctx,
    sql: env.sql,
    boardScope: { storeId: "store-1", boardId: "board-drags" },
    recheckAccess: att => ({ ok: true, role: att.actorId === "v1" ? "viewer" : "editor" }),
    applyMutation: model.applyMutation,
    getSnapshot: model.getSnapshot,
  });

  const editorA = makeSocket("editorA");
  const editorB = makeSocket("editorB");
  const viewerC = makeSocket("viewerC");
  await transport.acceptConnection({ serverSocket: editorA, sessionId: "sa", actorId: "e1", label: "Mira" });
  await transport.acceptConnection({ serverSocket: editorB, sessionId: "sb", actorId: "e2", label: "Jon" });
  await transport.acceptConnection({ serverSocket: viewerC, sessionId: "sc", actorId: "v1", label: "Sora" });
  editorA.clearSent();
  editorB.clearSent();
  viewerC.clearSent();

  const writesBefore = env.writeCount;
  const dragRes = await transport.handleMessage(editorA, JSON.stringify({
    type: "drag", cardId: "card-1", x: 123, y: 456,
  }));
  assert.equal(dragRes.handled, true);
  assert.equal(dragRes.persisted, false);
  assert.equal(dragRes.delivered, 2);
  assert.equal(env.writeCount, writesBefore, "ephemeral drag must incur zero SQLite writes");
  assert.equal(model.mutationCalls, 0);
  assert.equal(transport.replayLog.getMeta(transport.scope.boardKey).latestSeq, 0);
  assert.equal(editorA.sent.length, 0, "sender must not receive echo of own drag");
  assert.deepEqual(editorB.parsedSent()[0], {
    type: "drag", cardId: "card-1", x: 123, y: 456, actorId: "e1", label: "Mira",
  });
  assert.deepEqual(viewerC.parsedSent()[0], {
    type: "drag", cardId: "card-1", x: 123, y: 456, actorId: "e1", label: "Mira",
  });
});

test("seq=0 explicit reconnect replays 1..N with no duplicate sync on open, and truncation falls back to snapshot", async t => {
  const env = createTestSql();
  t.after(env.close);
  const { ctx, makeSocket } = createMockHibernationCtx();
  const model = createBoardModel();

  const transport = createBoardSocketTransport({
    ctx,
    sql: env.sql,
    boardScope: { storeId: "store-1", boardId: "board-replay" },
    maxReplayEvents: 3,
    recheckAccess: () => ({ ok: true, role: "editor" }),
    applyMutation: model.applyMutation,
    getSnapshot: model.getSnapshot,
  });

  const editorA = makeSocket("editorA");
  const editorB = makeSocket("editorB");
  await transport.acceptConnection({ serverSocket: editorA, sessionId: "sa", actorId: "a1", label: "Mira" });
  await transport.acceptConnection({ serverSocket: editorB, sessionId: "sb", actorId: "a2", label: "Jon" });
  assert.equal(editorB.parsedSent().length, 1);
  assert.equal(editorB.parsedSent()[0].seq, 0);

  // Editor B disconnects while at seq = 0
  await transport.handleClose(editorB, 1006, "");

  // Editor A commits 3 moves (seq 1, 2, 3 — fits within maxReplayEvents=3)
  for (let i = 0; i < 3; i++) {
    await transport.handleMessage(editorA, JSON.stringify({
      type: "move", cardId: "card-1", x: (i + 1) * 10, y: 0, version: i,
    }));
  }

  // Editor B reconnects explicitly: reconnect=true sends ZERO unsolicited snapshot on open,
  // then explicit `{ type: "sync", sinceSeq: 0 }` returns exact events 1..3!
  const editorB2 = makeSocket("editorB2");
  await transport.acceptConnection({
    serverSocket: editorB2,
    sessionId: "sb",
    actorId: "a2",
    label: "Jon",
    reconnect: true,
  });
  assert.equal(editorB2.sent.length, 0, "reconnect=true without inline sinceSeq must not send duplicate snapshot on open");

  const syncZero = await transport.handleMessage(editorB2, JSON.stringify({ type: "sync", sinceSeq: 0 }));
  assert.equal(syncZero.mode, "replay");
  assert.equal(editorB2.parsedSent().length, 1);
  assert.equal(editorB2.parsedSent()[0].type, "replay");
  assert.equal(editorB2.parsedSent()[0].fromSeq, 0);
  assert.equal(editorB2.parsedSent()[0].latestSeq, 3);
  assert.deepEqual(editorB2.parsedSent()[0].events.map(e => e.seq), [1, 2, 3]);

  // Editor A commits 2 more moves (seq 4, 5 -> events 1 & 2 pruned!)
  for (let i = 3; i < 5; i++) {
    await transport.handleMessage(editorA, JSON.stringify({
      type: "move", cardId: "card-1", x: (i + 1) * 10, y: 0, version: i,
    }));
  }

  // Peer C reconnects with inline sinceSeq=0 -> truncated -> receives authoritative snapshot (no previews)
  const peerC = makeSocket("peerC");
  await transport.acceptConnection({
    serverSocket: peerC,
    sessionId: "sc",
    actorId: "a3",
    label: "Sora",
    reconnect: true,
    sinceSeq: 0,
  });
  assert.equal(peerC.parsedSent().length, 1);
  assert.equal(peerC.parsedSent()[0].type, "snapshot");
  assert.equal(peerC.parsedSent()[0].reason, "TRUNCATED");
  assert.equal(peerC.parsedSent()[0].seq, 5);
  assert.equal(peerC.parsedSent()[0].cards.find(c => c.id === "card-1").x, 50);
});

test("cross-store isolation, transient 503 recovery, hard revocation, and simulated DO eviction/wake", async t => {
  const env = createTestSql();
  t.after(env.close);
  const { ctx, makeSocket } = createMockHibernationCtx();
  const modelA = createBoardModel();
  const modelB = createBoardModel();

  let authMode = "ok"; // ok | outage | revoked
  const recheckA = att => {
    if (att.actorId === "a2" && authMode === "outage") return { ok: false, retryable: true };
    if (att.actorId === "a2" && authMode === "revoked") return { ok: false, retryable: false };
    return { ok: true, role: "editor" };
  };

  // Two boards with IDENTICAL boardId on two different stores sharing ctx & SQLite
  const transportA = createBoardSocketTransport({
    ctx,
    sql: env.sql,
    boardScope: { storeId: "store-a", boardId: "shared-board" },
    recheckAccess: recheckA,
    applyMutation: modelA.applyMutation,
    getSnapshot: modelA.getSnapshot,
  });
  const transportB = createBoardSocketTransport({
    ctx,
    sql: env.sql,
    boardScope: { storeId: "store-b", boardId: "shared-board" },
    recheckAccess: () => ({ ok: true, role: "editor" }),
    applyMutation: modelB.applyMutation,
    getSnapshot: modelB.getSnapshot,
  });

  const wsA1 = makeSocket("a1");
  const wsA2 = makeSocket("a2");
  const wsB1 = makeSocket("b1");
  await transportA.acceptConnection({ serverSocket: wsA1, sessionId: "sa1", actorId: "a1", label: "Mira" });
  await transportA.acceptConnection({ serverSocket: wsA2, sessionId: "sa2", actorId: "a2", label: "Jon" });
  await transportB.acceptConnection({ serverSocket: wsB1, sessionId: "sb1", actorId: "b1", label: "StoreB" });
  wsA1.clearSent();
  wsA2.clearSent();
  wsB1.clearSent();

  // Move on store-a must NEVER leak to store-b
  await transportA.handleMessage(wsA1, JSON.stringify({ type: "move", cardId: "card-1", x: 77, y: 88, version: 0 }));
  assert.equal(wsA2.parsedSent().some(m => m.type === "event" && m.seq === 1), true);
  assert.equal(wsB1.sent.length, 0, "store-b must receive zero events from store-a");

  // Presenting a store-b socket to store-a transport fails closed with BOARD_MISMATCH (4409)
  const crossRes = await transportA.handleMessage(wsB1, JSON.stringify({ type: "sync", sinceSeq: 0 }));
  assert.equal(crossRes.code, "BOARD_SCOPE_MISMATCH");
  assert.equal(wsB1.closed.code, WS_CLOSE_CODES.BOARD_MISMATCH);

  // Transient upstream 503 preserves socket & recovers cleanly
  wsA2.clearSent();
  authMode = "outage";
  const tempRes = await transportA.handleMessage(wsA2, JSON.stringify({
    type: "move", cardId: "card-1", x: 99, y: 99, version: 1,
  }));
  assert.equal(tempRes.code, "UPSTREAM_UNAVAILABLE");
  assert.equal(tempRes.retryable, true);
  assert.equal(wsA2.readyState, 1, "transient outage must not close socket");

  authMode = "ok";
  wsA2.clearSent();
  const recovered = await transportA.handleMessage(wsA2, JSON.stringify({
    type: "move", cardId: "card-1", x: 99, y: 99, version: 1,
  }));
  assert.equal(recovered.handled, true);
  assert.equal(recovered.seq, 2);

  // Simulated local DO eviction + wake (in-memory transport replaced; SQLite + ctx attachments survive)
  const prevInstanceId = transportA.runtime.instanceId;
  const transportA_woken = createBoardSocketTransport({
    ctx,
    sql: env.sql,
    boardScope: { storeId: "store-a", boardId: "shared-board" },
    recheckAccess: recheckA,
    applyMutation: modelA.applyMutation,
    getSnapshot: modelA.getSnapshot,
  });
  assert.notEqual(transportA_woken.runtime.instanceId, prevInstanceId);

  // Surviving socket wsA1 works immediately after wake using deserialized attachment
  wsA1.clearSent();
  const afterWake = await transportA_woken.handleMessage(wsA1, JSON.stringify({
    type: "move", cardId: "card-1", x: 111, y: 222, version: 2,
  }));
  assert.equal(afterWake.handled, true);
  assert.equal(afterWake.seq, 3);

  // Hard revocation immediately closes wsA2 with 4403 before any write or broadcast
  wsA1.clearSent();
  wsA2.clearSent();
  const writesBeforeRevoke = env.writeCount;
  authMode = "revoked";
  const revokedRes = await transportA_woken.handleMessage(wsA2, JSON.stringify({
    type: "move", cardId: "card-1", x: 999, y: 999, version: 3,
  }));
  assert.equal(revokedRes.code, "ACCESS_REVOKED");
  assert.equal(wsA2.closed.code, WS_CLOSE_CODES.ACCESS_REVOKED);
  assert.equal(env.writeCount, writesBeforeRevoke);
  assert.equal(wsA1.parsedSent().some(m => m.type === "event"), false);

  // Active revocation helper disconnects remaining socket immediately
  const closedCount = await transportA_woken.revokeConnections({ actorId: "a1" });
  assert.equal(closedCount, 1);
  assert.equal(wsA1.closed.code, WS_CLOSE_CODES.ACCESS_REVOKED);

  // Verify SQLite contains zero persisted previews
  const allRows = env.db.prepare("SELECT payload_json FROM board_ws_events").all();
  assert.equal(allRows.length, 3);
  for (const row of allRows) {
    assert.equal(row.payload_json.toLowerCase().includes("preview"), false);
    assert.equal(row.payload_json.toLowerCase().includes("srcdoc"), false);
  }
});
