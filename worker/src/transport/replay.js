// Bounded SQLite-backed event replay log for opt-in board WebSocket transport.
// Preserves exact sinceSeq=0 replay (events 1..N) when unpruned and deterministic
// snapshot fallback on truncation or sequence discontinuity.

import {
  MAX_WS_PAYLOAD_BYTES,
  assertNoPersistedPreview,
  checkPayloadByteLimit,
  isValidSinceSeq,
} from "./guards.js";

export const DEFAULT_MAX_REPLAY_EVENTS = 256;

export function createReplayLog(sql, { maxEvents = DEFAULT_MAX_REPLAY_EVENTS, now = Date.now } = {}) {
  if (!sql || typeof sql.exec !== "function") {
    throw new Error("INVALID_SQL_STORAGE");
  }
  if (!Number.isInteger(maxEvents) || maxEvents < 1) {
    throw new Error("INVALID_MAX_EVENTS");
  }

  sql.exec(`
    CREATE TABLE IF NOT EXISTS board_ws_meta (
      board_key TEXT PRIMARY KEY,
      latest_seq INTEGER NOT NULL,
      pruned_through_seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS board_ws_events (
      board_key TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (board_key, seq)
    );
  `);

  function getMeta(boardKey) {
    if (typeof boardKey !== "string" || !boardKey) {
      throw new Error("INVALID_BOARD_KEY");
    }
    const rows = sql.exec(
      "SELECT latest_seq, pruned_through_seq FROM board_ws_meta WHERE board_key = ?",
      boardKey,
    ).toArray();
    if (!rows.length) {
      return { latestSeq: 0, prunedThroughSeq: 0 };
    }
    return {
      latestSeq: Number(rows[0].latest_seq),
      prunedThroughSeq: Number(rows[0].pruned_through_seq),
    };
  }

  function appendEvent({ boardKey, kind, payload }) {
    if (typeof boardKey !== "string" || !boardKey) {
      throw new Error("INVALID_BOARD_KEY");
    }
    if (typeof kind !== "string" || !kind.trim() || kind.length > 64) {
      throw new Error("INVALID_EVENT_KIND");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("INVALID_EVENT_PAYLOAD");
    }
    assertNoPersistedPreview(payload);
    const payloadJson = JSON.stringify(payload);
    const sizeCheck = checkPayloadByteLimit(payloadJson, MAX_WS_PAYLOAD_BYTES);
    if (!sizeCheck.ok) {
      throw new Error(sizeCheck.code);
    }

    const meta = getMeta(boardKey);
    const nextSeq = meta.latestSeq + 1;
    const createdAt = now();
    const minRetainedSeq = nextSeq > maxEvents ? nextSeq - maxEvents + 1 : 1;
    const nextPrunedThrough = Math.max(meta.prunedThroughSeq, minRetainedSeq - 1);

    sql.exec(
      `INSERT INTO board_ws_events (board_key, seq, kind, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      boardKey,
      nextSeq,
      kind,
      payloadJson,
      createdAt,
    );
    if (nextPrunedThrough > meta.prunedThroughSeq) {
      sql.exec(
        "DELETE FROM board_ws_events WHERE board_key = ? AND seq <= ?",
        boardKey,
        nextPrunedThrough,
      );
    }
    sql.exec(
      `INSERT OR REPLACE INTO board_ws_meta (board_key, latest_seq, pruned_through_seq)
       VALUES (?, ?, ?)`,
      boardKey,
      nextSeq,
      nextPrunedThrough,
    );

    return {
      seq: nextSeq,
      kind,
      payload: JSON.parse(payloadJson),
      createdAt,
      prunedThroughSeq: nextPrunedThrough,
    };
  }

  /**
   * Computes bounded replay vs snapshot fallback for an explicit reconnect.
   * Explicitly handles `sinceSeq === 0`: replays events `1..latestSeq` whenever
   * `prunedThroughSeq === 0`, and falls back to snapshot when event 1 was pruned.
   */
  function readReplay({ boardKey, sinceSeq }) {
    if (!isValidSinceSeq(sinceSeq)) {
      throw new Error("INVALID_SINCE_SEQ");
    }
    const { latestSeq, prunedThroughSeq } = getMeta(boardKey);
    const earliestRetainedSeq = latestSeq > prunedThroughSeq ? prunedThroughSeq + 1 : null;

    if (sinceSeq > latestSeq) {
      return {
        mode: "snapshot",
        reason: "SEQ_AHEAD",
        fromSeq: sinceSeq,
        latestSeq,
        earliestRetainedSeq,
        prunedThroughSeq,
        events: [],
        truncated: true,
      };
    }

    if (sinceSeq < prunedThroughSeq) {
      return {
        mode: "snapshot",
        reason: "TRUNCATED",
        fromSeq: sinceSeq,
        latestSeq,
        earliestRetainedSeq,
        prunedThroughSeq,
        events: [],
        truncated: true,
      };
    }

    if (sinceSeq === latestSeq) {
      return {
        mode: "replay",
        reason: null,
        fromSeq: sinceSeq,
        latestSeq,
        earliestRetainedSeq,
        prunedThroughSeq,
        events: [],
        truncated: false,
      };
    }

    const rows = sql.exec(
      `SELECT seq, kind, payload_json, created_at
       FROM board_ws_events
       WHERE board_key = ? AND seq > ?
       ORDER BY seq ASC`,
      boardKey,
      sinceSeq,
    ).toArray();

    const expectedCount = latestSeq - sinceSeq;
    if (rows.length !== expectedCount || Number(rows[0].seq) !== sinceSeq + 1) {
      return {
        mode: "snapshot",
        reason: "GAP_DETECTED",
        fromSeq: sinceSeq,
        latestSeq,
        earliestRetainedSeq,
        prunedThroughSeq,
        events: [],
        truncated: true,
      };
    }

    const events = rows.map(row => ({
      seq: Number(row.seq),
      kind: row.kind,
      payload: JSON.parse(row.payload_json),
      createdAt: Number(row.created_at),
    }));

    return {
      mode: "replay",
      reason: null,
      fromSeq: sinceSeq,
      latestSeq,
      earliestRetainedSeq,
      prunedThroughSeq,
      events,
      truncated: false,
    };
  }

  return {
    maxEvents,
    getMeta,
    appendEvent,
    readReplay,
  };
}
