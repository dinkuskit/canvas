import assert from "node:assert/strict";
import test from "node:test";
import {
  BOARD_ROLES,
  MAX_ATTACHMENT_BYTES,
  MAX_HIBERNATION_TAGS,
  MAX_HIBERNATION_TAG_CHARS,
  MAX_WS_PAYLOAD_BYTES,
  assertNoPersistedPreview,
  authorizeAction,
  boardTagForKey,
  checkAttachmentByteLimit,
  checkPayloadByteLimit,
  matchesBoardScope,
  normalizeBoardScope,
  normalizeRole,
  safeCloseArgs,
  sessionTagForId,
  utf8ByteLength,
  validateClientMessage,
  validateHibernationTags,
} from "../../src/transport/guards.js";

test("exact 16384 UTF-8 bytes accepted and 16385 rejected across ASCII, multibyte UTF-8, and binary buffers", () => {
  assert.equal(MAX_WS_PAYLOAD_BYTES, 16_384);

  // ASCII exact boundary
  const asciiExact = "a".repeat(16_384);
  const asciiOver = "a".repeat(16_385);
  assert.deepEqual(checkPayloadByteLimit(asciiExact), { ok: true, bytes: 16_384, maxBytes: 16_384 });
  assert.deepEqual(checkPayloadByteLimit(asciiOver), {
    ok: false,
    code: "PAYLOAD_TOO_LARGE",
    bytes: 16_385,
    maxBytes: 16_384,
  });

  // 2-byte UTF-8 ("é" = 2 UTF-8 bytes, 1 UTF-16 code unit)
  const twoByteExact = "é".repeat(8_192);
  assert.equal(twoByteExact.length, 8_192);
  assert.equal(utf8ByteLength(twoByteExact), 16_384);
  assert.equal(checkPayloadByteLimit(twoByteExact).ok, true);
  const twoByteOver = twoByteExact + "a";
  assert.equal(twoByteOver.length, 8_193);
  assert.equal(utf8ByteLength(twoByteOver), 16_385);
  assert.equal(checkPayloadByteLimit(twoByteOver).ok, false);

  // 3-byte UTF-8 ("中" = 3 UTF-8 bytes, 1 UTF-16 code unit)
  // 5461 * 3 = 16383 bytes
  const threeByteExact = "中".repeat(5_461) + "x";
  assert.equal(threeByteExact.length, 5_462);
  assert.equal(utf8ByteLength(threeByteExact), 16_384);
  assert.equal(checkPayloadByteLimit(threeByteExact).ok, true);
  const threeByteOver = "中".repeat(5_461) + "xy";
  assert.equal(utf8ByteLength(threeByteOver), 16_385);
  assert.equal(checkPayloadByteLimit(threeByteOver).ok, false);

  // 4-byte UTF-8 emoji ("🚀" = 4 UTF-8 bytes, 2 UTF-16 code units)
  const emojiExact = "🚀".repeat(4_096);
  assert.equal(emojiExact.length, 8_192);
  assert.equal(utf8ByteLength(emojiExact), 16_384);
  assert.equal(checkPayloadByteLimit(emojiExact).ok, true);
  const emojiOver = emojiExact + "a";
  assert.equal(emojiOver.length, 8_193);
  assert.equal(utf8ByteLength(emojiOver), 16_385);
  assert.equal(checkPayloadByteLimit(emojiOver).ok, false);

  // Binary ArrayBuffer and Uint8Array exact boundary
  assert.equal(checkPayloadByteLimit(new Uint8Array(16_384)).ok, true);
  assert.equal(checkPayloadByteLimit(new Uint8Array(16_385)).ok, false);
  assert.equal(checkPayloadByteLimit(new ArrayBuffer(16_384)).ok, true);
  assert.equal(checkPayloadByteLimit(new ArrayBuffer(16_385)).ok, false);
});

test("attachment byte guard enforces 16384-byte limit and forbids persisted previews", () => {
  assert.equal(MAX_ATTACHMENT_BYTES, 16_384);
  const base = { v: 1, storeId: "shop", boardId: "b1", label: "" };
  const overhead = utf8ByteLength(JSON.stringify(base));
  const exact = { ...base, label: "x".repeat(16_384 - overhead) };
  assert.equal(utf8ByteLength(JSON.stringify(exact)), 16_384);
  assert.equal(checkAttachmentByteLimit(exact).ok, true);

  const over = { ...base, label: "x".repeat(16_385 - overhead) };
  assert.equal(utf8ByteLength(JSON.stringify(over)), 16_385);
  assert.equal(checkAttachmentByteLimit(over).code, "ATTACHMENT_TOO_LARGE");

  const withPreview = { ...base, preview: "<h1>no</h1>" };
  assert.equal(checkAttachmentByteLimit(withPreview).code, "PERSISTED_PREVIEW_FORBIDDEN");
});

test("hibernation tags enforce Cloudflare limits (<= 10 tags, <= 256 chars) and isolate keys", async () => {
  assert.equal(MAX_HIBERNATION_TAGS, 10);
  assert.equal(MAX_HIBERNATION_TAG_CHARS, 256);

  assert.equal(validateHibernationTags(Array.from({ length: 10 }, (_, i) => `t${i}`)).ok, true);
  assert.equal(validateHibernationTags(Array.from({ length: 11 }, (_, i) => `t${i}`)).code, "TOO_MANY_TAGS");
  assert.equal(validateHibernationTags(["a".repeat(256)]).ok, true);
  assert.equal(validateHibernationTags(["a".repeat(257)]).code, "INVALID_TAG_VALUE");
  assert.equal(validateHibernationTags([""]).code, "INVALID_TAG_VALUE");

  const scopeA = normalizeBoardScope({ storeId: "store-a", boardId: "shared-id" });
  const scopeB = normalizeBoardScope({ storeId: "store-b", boardId: "shared-id" });
  const tagA = await boardTagForKey(scopeA.boardKey);
  const tagB = await boardTagForKey(scopeB.boardKey);
  assert.notEqual(tagA, tagB);
  assert.ok(tagA.length <= 256);
  const sessTag = await sessionTagForId("raw-secret-session-token");
  assert.equal(sessTag.includes("raw-secret-session-token"), false);
  assert.ok(sessTag.length <= 256);
});

test("role guard enforces viewer read-only before writes and broadcasts and fails closed on unknown roles", () => {
  assert.equal(normalizeRole("editor"), BOARD_ROLES.EDITOR);
  assert.equal(normalizeRole("viewer"), BOARD_ROLES.VIEWER);
  assert.equal(normalizeRole("admin"), null);
  assert.equal(normalizeRole(""), null);
  assert.equal(normalizeRole(undefined), null);

  // Viewer allowed only read-only actions
  assert.equal(authorizeAction("viewer", "sync").ok, true);
  assert.equal(authorizeAction("viewer", "ping").ok, true);
  for (const forbidden of ["drag", "drag_end", "move", "remove", "board_op"]) {
    const res = authorizeAction("viewer", forbidden);
    assert.equal(res.ok, false, `viewer must be denied ${forbidden}`);
    assert.equal(res.code, "FORBIDDEN_READ_ONLY");
  }

  // Editor allowed read-only, ephemeral broadcasts, and mutations
  assert.equal(authorizeAction("editor", "drag").mutating, false);
  assert.equal(authorizeAction("editor", "drag").broadcasts, true);
  assert.equal(authorizeAction("editor", "move").mutating, true);
  assert.equal(authorizeAction("editor", "move").broadcasts, true);

  // Unknown role or action fails closed
  assert.equal(authorizeAction("owner", "sync").code, "INVALID_ROLE");
  assert.equal(authorizeAction("editor", "publish").code, "UNKNOWN_ACTION");
});

test("scope matching isolates boards across storeId and projectId even with identical boardId", () => {
  const s1 = normalizeBoardScope({ storeId: "store-1", boardId: "home", projectId: "proj-1" });
  const s2 = normalizeBoardScope({ storeId: "store-2", boardId: "home", projectId: "proj-1" });
  const s3 = normalizeBoardScope({ storeId: "store-1", boardId: "home", projectId: "proj-2" });
  assert.equal(matchesBoardScope(s1, s1), true);
  assert.equal(matchesBoardScope(s1, s2), false);
  assert.equal(matchesBoardScope(s1, s3), false);
});

test("message validation accepts sinceSeq=0, rejects server-only board_op add, out-of-range coords, and nested previews", () => {
  assert.deepEqual(validateClientMessage({ type: "sync", sinceSeq: 0 }), {
    ok: true,
    message: { type: "sync", sinceSeq: 0 },
  });
  assert.equal(validateClientMessage({ type: "sync", sinceSeq: -1 }).code, "INVALID_SINCE_SEQ");
  assert.equal(validateClientMessage({ type: "sync", sinceSeq: 1.5 }).code, "INVALID_SINCE_SEQ");
  assert.equal(validateClientMessage({ type: "sync", sinceSeq: "0" }).code, "INVALID_SINCE_SEQ");

  assert.equal(validateClientMessage({ type: "move", cardId: "card-1", x: 100, y: -50, version: null }).ok, true);
  assert.equal(validateClientMessage({ type: "move", cardId: "card-1", x: 1_000_001, y: 0, version: 1 }).code, "INVALID_MOVE");
  assert.equal(validateClientMessage({ type: "move", cardId: "card-1", x: NaN, y: 0, version: 1 }).code, "INVALID_MOVE");

  // Server-only `add` must not be accepted over client WebSocket
  assert.equal(
    validateClientMessage({ type: "board_op", op: "add", boardVersion: 1, item: {} }).code,
    "INVALID_BOARD_OP",
  );
  assert.equal(
    validateClientMessage({ type: "board_op", op: "reorder", boardVersion: 2, order: ["a", "b"] }).ok,
    true,
  );

  // Persisted preview fields forbidden anywhere in payload
  assert.equal(
    validateClientMessage({ type: "move", cardId: "c1", x: 1, y: 2, version: 1, preview: "<html>" }).code,
    "PERSISTED_PREVIEW_FORBIDDEN",
  );
  assert.throws(() => assertNoPersistedPreview({ nested: [{ srcdoc: "<p>hi</p>" }] }), /PERSISTED_PREVIEW_FORBIDDEN/);
});

test("safeCloseArgs strips non-sendable WebSocket close codes per Cloudflare Hibernation docs", () => {
  assert.deepEqual(safeCloseArgs(1000, "Done"), [1000, "Done"]);
  assert.deepEqual(safeCloseArgs(4403, "Revoked"), [4403, "Revoked"]);
  for (const nonSendable of [1004, 1005, 1006, 1015, 999, 5000, undefined]) {
    assert.deepEqual(safeCloseArgs(nonSendable, "ignored"), []);
  }
});
