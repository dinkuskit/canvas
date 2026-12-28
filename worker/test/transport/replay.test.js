import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createReplayLog } from "../../src/transport/replay.js";

function createTestSql() {
  const db = new DatabaseSync(":memory:");
  let writes = 0;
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
      writes++;
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
  return {
    db,
    sql,
    get writes() {
      return writes;
    },
    close: () => db.close(),
  };
}

test("sinceSeq=0 replays events 1..N when unpruned and returns empty replay on fresh board", t => {
  const env = createTestSql();
  t.after(env.close);
  const log = createReplayLog(env.sql, { maxEvents: 5 });
  const boardKey = JSON.stringify(["store-a", null, "board-1"]);

  // Empty board at seq 0
  const initial = log.readReplay({ boardKey, sinceSeq: 0 });
  assert.deepEqual(initial, {
    mode: "replay",
    reason: null,
    fromSeq: 0,
    latestSeq: 0,
    earliestRetainedSeq: null,
    prunedThroughSeq: 0,
    events: [],
    truncated: false,
  });

  // Append 3 events
  log.appendEvent({ boardKey, kind: "move", payload: { cardId: "c1", x: 10, y: 20, version: 1 } });
  log.appendEvent({ boardKey, kind: "move", payload: { cardId: "c1", x: 30, y: 40, version: 2 } });
  log.appendEvent({ boardKey, kind: "move", payload: { cardId: "c2", x: 50, y: 60, version: 1 } });

  // Explicit reconnect with sinceSeq=0 MUST replay events 1..3 (not skip due to falsy 0)
  const fromZero = log.readReplay({ boardKey, sinceSeq: 0 });
  assert.equal(fromZero.mode, "replay");
  assert.equal(fromZero.truncated, false);
  assert.equal(fromZero.fromSeq, 0);
  assert.equal(fromZero.latestSeq, 3);
  assert.deepEqual(fromZero.events.map(e => e.seq), [1, 2, 3]);
  assert.equal(fromZero.events[0].payload.x, 10);
  assert.equal(fromZero.events[2].payload.cardId, "c2");
});

test("bounded replay prunes old events and falls back to snapshot on truncation or seq-ahead", t => {
  const env = createTestSql();
  t.after(env.close);
  const log = createReplayLog(env.sql, { maxEvents: 3 });
  const boardKey = JSON.stringify(["store-a", null, "board-bounded"]);

  for (let i = 1; i <= 5; i++) {
    log.appendEvent({ boardKey, kind: "move", payload: { cardId: "c1", x: i * 10, y: 0, version: i } });
  }

  // Only seq 3, 4, 5 remain; prunedThroughSeq = 2
  assert.deepEqual(log.getMeta(boardKey), { latestSeq: 5, prunedThroughSeq: 2 });

  // sinceSeq=0 -> truncated (events 1 & 2 missing) -> snapshot fallback
  const fromZero = log.readReplay({ boardKey, sinceSeq: 0 });
  assert.equal(fromZero.mode, "snapshot");
  assert.equal(fromZero.reason, "TRUNCATED");
  assert.equal(fromZero.truncated, true);
  assert.equal(fromZero.latestSeq, 5);
  assert.equal(fromZero.earliestRetainedSeq, 3);
  assert.deepEqual(fromZero.events, []);

  // sinceSeq=1 -> truncated (event 2 missing) -> snapshot fallback
  const fromOne = log.readReplay({ boardKey, sinceSeq: 1 });
  assert.equal(fromOne.mode, "snapshot");
  assert.equal(fromOne.reason, "TRUNCATED");

  // sinceSeq=2 -> exact boundary! Client already saw 2; events 3, 4, 5 are all retained -> replay!
  const fromTwo = log.readReplay({ boardKey, sinceSeq: 2 });
  assert.equal(fromTwo.mode, "replay");
  assert.equal(fromTwo.truncated, false);
  assert.deepEqual(fromTwo.events.map(e => e.seq), [3, 4, 5]);

  // sinceSeq=5 -> caught up -> empty replay
  const atHead = log.readReplay({ boardKey, sinceSeq: 5 });
  assert.equal(atHead.mode, "replay");
  assert.deepEqual(atHead.events, []);

  // sinceSeq=99 -> ahead of server -> snapshot fallback
  const ahead = log.readReplay({ boardKey, sinceSeq: 99 });
  assert.equal(ahead.mode, "snapshot");
  assert.equal(ahead.reason, "SEQ_AHEAD");
  assert.equal(ahead.truncated, true);
});

test("replay log isolates boards across stores, survives re-instantiation, and rejects persisted previews/oversized payloads", t => {
  const env = createTestSql();
  t.after(env.close);
  const log1 = createReplayLog(env.sql, { maxEvents: 10 });
  const keyA = JSON.stringify(["store-a", null, "same-board"]);
  const keyB = JSON.stringify(["store-b", null, "same-board"]);

  log1.appendEvent({ boardKey: keyA, kind: "move", payload: { cardId: "c1", x: 1, y: 2, version: 1 } });
  log1.appendEvent({ boardKey: keyA, kind: "move", payload: { cardId: "c1", x: 3, y: 4, version: 2 } });
  log1.appendEvent({ boardKey: keyB, kind: "move", payload: { cardId: "c9", x: 9, y: 9, version: 1 } });

  // Simulate DO wake by constructing a fresh replay log handle on the same SQLite database
  const log2 = createReplayLog(env.sql, { maxEvents: 10 });
  const replayA = log2.readReplay({ boardKey: keyA, sinceSeq: 0 });
  const replayB = log2.readReplay({ boardKey: keyB, sinceSeq: 0 });
  assert.deepEqual(replayA.events.map(e => e.payload.cardId), ["c1", "c1"]);
  assert.deepEqual(replayB.events.map(e => e.payload.cardId), ["c9"]);

  // Reject persisted preview fields before any SQLite write
  const writesBefore = env.writes;
  assert.throws(
    () => log2.appendEvent({ boardKey: keyA, kind: "move", payload: { cardId: "c1", preview: "<h1>leak</h1>" } }),
    /PERSISTED_PREVIEW_FORBIDDEN/,
  );
  // Reject oversized (>16384 UTF-8 bytes) event payload before any SQLite write
  assert.throws(
    () => log2.appendEvent({ boardKey: keyA, kind: "move", payload: { cardId: "c1", note: "🚀".repeat(4_096) } }),
    /PAYLOAD_TOO_LARGE/,
  );
  assert.equal(env.writes, writesBefore);
});
