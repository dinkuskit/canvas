// Reusable WebSocket transport guards aligned with Canvas board semantics and
// Cloudflare Durable Objects WebSocket Hibernation limits.
// Uses Web/Workers standard APIs only (no Node-only imports).

export const MAX_WS_PAYLOAD_BYTES = 16_384;
export const MAX_ATTACHMENT_BYTES = 16_384;
export const MAX_HIBERNATION_TAGS = 10;
export const MAX_HIBERNATION_TAG_CHARS = 256;
export const MAX_AUTO_RESPONSE_CHARS = 2_048;
export const MAX_COORD = 1e6;

export const BOARD_ROLES = Object.freeze({
  EDITOR: "editor",
  VIEWER: "viewer",
});

export const WS_CLOSE_CODES = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  UNAUTHORIZED: 4401,
  ACCESS_REVOKED: 4403,
  BOARD_MISMATCH: 4409,
});

const READ_ONLY_ACTIONS = new Set(["sync", "ping"]);
const EPHEMERAL_BROADCAST_ACTIONS = new Set(["drag", "drag_end"]);
const PERSISTENT_MUTATION_ACTIONS = new Set(["move", "remove", "board_op"]);
const ALLOWED_BOARD_OPS = new Set(["reorder", "duplicate", "fork"]);
const FORBIDDEN_PREVIEW_KEYS = new Set(["preview", "previews", "srcdoc", "previewhtml"]);
const NON_SENDABLE_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);

const CARD_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const CLIENT_OP_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const textEncoder = new TextEncoder();

export function utf8ByteLength(input) {
  if (typeof input === "string") {
    return textEncoder.encode(input).byteLength;
  }
  if (input instanceof ArrayBuffer) {
    return input.byteLength;
  }
  if (ArrayBuffer.isView(input)) {
    return input.byteLength;
  }
  throw new TypeError("Unsupported payload type; expected string, ArrayBuffer, or ArrayBufferView");
}

export function checkPayloadByteLimit(rawMessage, maxBytes = MAX_WS_PAYLOAD_BYTES) {
  let bytes;
  try {
    bytes = utf8ByteLength(rawMessage);
  } catch {
    return { ok: false, code: "INVALID_PAYLOAD_TYPE", bytes: 0, maxBytes };
  }
  if (bytes > maxBytes) {
    return { ok: false, code: "PAYLOAD_TOO_LARGE", bytes, maxBytes };
  }
  return { ok: true, bytes, maxBytes };
}

export function containsPersistedPreviewField(value, maxDepth = 12) {
  const stack = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (depth > maxDepth) return true;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
      continue;
    }
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_PREVIEW_KEYS.has(key.toLowerCase())) {
        return true;
      }
      stack.push({ node: node[key], depth: depth + 1 });
    }
  }
  return false;
}

export function assertNoPersistedPreview(value) {
  if (containsPersistedPreviewField(value)) {
    throw new Error("PERSISTED_PREVIEW_FORBIDDEN");
  }
}

export function checkAttachmentByteLimit(attachment, maxBytes = MAX_ATTACHMENT_BYTES) {
  if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
    return { ok: false, code: "INVALID_ATTACHMENT", bytes: 0, maxBytes };
  }
  if (containsPersistedPreviewField(attachment)) {
    return { ok: false, code: "PERSISTED_PREVIEW_FORBIDDEN", bytes: 0, maxBytes };
  }
  let serialized;
  try {
    serialized = JSON.stringify(attachment);
  } catch {
    return { ok: false, code: "INVALID_ATTACHMENT", bytes: 0, maxBytes };
  }
  const bytes = utf8ByteLength(serialized);
  if (bytes > maxBytes) {
    return { ok: false, code: "ATTACHMENT_TOO_LARGE", bytes, maxBytes };
  }
  return { ok: true, bytes, maxBytes };
}

export function validateHibernationTags(tags) {
  if (!Array.isArray(tags)) {
    return { ok: false, code: "INVALID_TAGS" };
  }
  if (tags.length > MAX_HIBERNATION_TAGS) {
    return { ok: false, code: "TOO_MANY_TAGS", maxTags: MAX_HIBERNATION_TAGS };
  }
  for (const tag of tags) {
    if (typeof tag !== "string" || tag.length === 0 || tag.length > MAX_HIBERNATION_TAG_CHARS) {
      return { ok: false, code: "INVALID_TAG_VALUE", maxChars: MAX_HIBERNATION_TAG_CHARS };
    }
  }
  return { ok: true, tags };
}

export function normalizeRole(role) {
  if (role === BOARD_ROLES.EDITOR) return BOARD_ROLES.EDITOR;
  if (role === BOARD_ROLES.VIEWER) return BOARD_ROLES.VIEWER;
  return null;
}

/**
 * Enforces role authorization before any durable storage write or peer broadcast.
 * Viewer role is strictly read-only: permitted only on `sync` and `ping`.
 */
export function authorizeAction(role, action) {
  const normalized = normalizeRole(role);
  if (!normalized) {
    return { ok: false, code: "INVALID_ROLE" };
  }
  if (typeof action !== "string") {
    return { ok: false, code: "UNKNOWN_ACTION" };
  }
  if (READ_ONLY_ACTIONS.has(action)) {
    return { ok: true, role: normalized, mutating: false, broadcasts: false };
  }
  if (EPHEMERAL_BROADCAST_ACTIONS.has(action)) {
    if (normalized !== BOARD_ROLES.EDITOR) {
      return { ok: false, code: "FORBIDDEN_READ_ONLY" };
    }
    return { ok: true, role: normalized, mutating: false, broadcasts: true };
  }
  if (PERSISTENT_MUTATION_ACTIONS.has(action)) {
    if (normalized !== BOARD_ROLES.EDITOR) {
      return { ok: false, code: "FORBIDDEN_READ_ONLY" };
    }
    return { ok: true, role: normalized, mutating: true, broadcasts: true };
  }
  return { ok: false, code: "UNKNOWN_ACTION" };
}

export function normalizeBoardScope({ storeId, boardId, projectId = null }) {
  if (typeof storeId !== "string" || !storeId.trim() || storeId.length > 256) {
    throw new Error("INVALID_STORE_ID");
  }
  if (typeof boardId !== "string" || !boardId.trim() || boardId.length > 256) {
    throw new Error("INVALID_BOARD_ID");
  }
  if (projectId !== null && projectId !== undefined &&
      (typeof projectId !== "string" || !projectId.trim() || projectId.length > 128)) {
    throw new Error("INVALID_PROJECT_ID");
  }
  const normalizedProjectId = projectId ?? null;
  const boardKey = JSON.stringify([storeId, normalizedProjectId, boardId]);
  return Object.freeze({
    storeId,
    boardId,
    projectId: normalizedProjectId,
    boardKey,
  });
}

export function matchesBoardScope(candidate, expectedScope) {
  if (!candidate || typeof candidate !== "object" || !expectedScope || typeof expectedScope !== "object") {
    return false;
  }
  return (
    candidate.storeId === expectedScope.storeId &&
    candidate.boardId === expectedScope.boardId &&
    (candidate.projectId ?? null) === (expectedScope.projectId ?? null) &&
    candidate.boardKey === expectedScope.boardKey
  );
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(text));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/** Deterministic, fixed-length Hibernation tag (70 ASCII chars <= 256 limit). */
export async function boardTagForKey(boardKey) {
  if (typeof boardKey !== "string" || !boardKey) {
    throw new Error("INVALID_BOARD_KEY");
  }
  return `board:${await sha256Hex(boardKey)}`;
}

/** Deterministic, opaque session tag (69 ASCII chars <= 256 limit) without exposing raw session IDs. */
export async function sessionTagForId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("INVALID_SESSION_ID");
  }
  return `sess:${await sha256Hex(sessionId)}`;
}

export function isValidCoord(value) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_COORD;
}

export function isValidCardId(value) {
  return typeof value === "string" && CARD_ID_RE.test(value);
}

export function isValidVersion(value) {
  return value === null || (typeof value === "number" && Number.isInteger(value) && value >= 0);
}

export function isValidSinceSeq(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isValidOptionalClientOpId(value) {
  return value === undefined || (typeof value === "string" && CLIENT_OP_ID_RE.test(value));
}

export function validateClientMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return { ok: false, code: "INVALID_MESSAGE" };
  }
  if (containsPersistedPreviewField(msg)) {
    return { ok: false, code: "PERSISTED_PREVIEW_FORBIDDEN" };
  }
  const { type } = msg;
  if (typeof type !== "string") {
    return { ok: false, code: "INVALID_MESSAGE_TYPE" };
  }
  if (type === "ping") {
    return { ok: true, message: { type: "ping" } };
  }
  if (type === "sync") {
    if (!isValidSinceSeq(msg.sinceSeq)) {
      return { ok: false, code: "INVALID_SINCE_SEQ" };
    }
    return { ok: true, message: { type: "sync", sinceSeq: msg.sinceSeq } };
  }
  if (type === "drag") {
    if (!isValidCardId(msg.cardId) || !isValidCoord(msg.x) || !isValidCoord(msg.y)) {
      return { ok: false, code: "INVALID_DRAG" };
    }
    return { ok: true, message: { type: "drag", cardId: msg.cardId, x: msg.x, y: msg.y } };
  }
  if (type === "drag_end") {
    if (!isValidCardId(msg.cardId)) {
      return { ok: false, code: "INVALID_DRAG" };
    }
    const hasCoords = msg.x !== undefined || msg.y !== undefined;
    if (hasCoords && (!isValidCoord(msg.x) || !isValidCoord(msg.y))) {
      return { ok: false, code: "INVALID_DRAG" };
    }
    return {
      ok: true,
      message: {
        type: "drag_end",
        cardId: msg.cardId,
        ...(hasCoords && { x: msg.x, y: msg.y }),
      },
    };
  }
  if (type === "move") {
    if (!isValidCardId(msg.cardId) || !isValidCoord(msg.x) || !isValidCoord(msg.y) ||
        !isValidVersion(msg.version) || !isValidOptionalClientOpId(msg.clientOpId)) {
      return { ok: false, code: "INVALID_MOVE" };
    }
    return {
      ok: true,
      message: {
        type: "move",
        cardId: msg.cardId,
        x: msg.x,
        y: msg.y,
        version: msg.version,
        ...(msg.clientOpId !== undefined && { clientOpId: msg.clientOpId }),
      },
    };
  }
  if (type === "remove") {
    if (!isValidCardId(msg.cardId) || !isValidVersion(msg.version) ||
        !isValidOptionalClientOpId(msg.clientOpId)) {
      return { ok: false, code: "INVALID_REMOVE" };
    }
    return {
      ok: true,
      message: {
        type: "remove",
        cardId: msg.cardId,
        version: msg.version,
        ...(msg.clientOpId !== undefined && { clientOpId: msg.clientOpId }),
      },
    };
  }
  if (type === "board_op") {
    if (!ALLOWED_BOARD_OPS.has(msg.op) || !isValidVersion(msg.boardVersion) ||
        !isValidOptionalClientOpId(msg.clientOpId)) {
      return { ok: false, code: "INVALID_BOARD_OP" };
    }
    if (msg.op === "reorder") {
      if (!Array.isArray(msg.order) || !msg.order.every(isValidCardId)) {
        return { ok: false, code: "INVALID_BOARD_OP" };
      }
      return {
        ok: true,
        message: {
          type: "board_op",
          op: "reorder",
          boardVersion: msg.boardVersion,
          order: [...msg.order],
          ...(msg.clientOpId !== undefined && { clientOpId: msg.clientOpId }),
        },
      };
    }
    if (msg.op === "duplicate" || msg.op === "fork") {
      const hasCoords = msg.x !== undefined || msg.y !== undefined;
      if (!isValidCardId(msg.sourceId) || !isValidCardId(msg.placementId) ||
          (msg.label !== undefined && (typeof msg.label !== "string" || !msg.label.trim() || msg.label.length > 160)) ||
          (hasCoords && (!isValidCoord(msg.x) || !isValidCoord(msg.y)))) {
        return { ok: false, code: "INVALID_BOARD_OP" };
      }
      return {
        ok: true,
        message: {
          type: "board_op",
          op: msg.op,
          boardVersion: msg.boardVersion,
          sourceId: msg.sourceId,
          placementId: msg.placementId,
          ...(msg.label !== undefined && { label: msg.label }),
          ...(hasCoords && { x: msg.x, y: msg.y }),
          ...(msg.clientOpId !== undefined && { clientOpId: msg.clientOpId }),
        },
      };
    }
  }
  return { ok: false, code: "UNKNOWN_ACTION" };
}

/**
 * Normalizes close arguments per Cloudflare Hibernation WebSocket docs so
 * `webSocketClose` never passes non-sendable codes (1004, 1005, 1006, 1015).
 */
export function safeCloseArgs(code, reason = "") {
  if (typeof code === "number" && Number.isInteger(code) &&
      code >= 1000 && code < 5000 && !NON_SENDABLE_CLOSE_CODES.has(code)) {
    const safeReason = typeof reason === "string" ? reason.slice(0, 120) : "";
    return [code, safeReason];
  }
  return [];
}
