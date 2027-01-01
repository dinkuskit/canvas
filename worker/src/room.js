// Self-contained SQLite Durable Object with Cloudflare WebSocket Hibernation API.
// Zero module imports so standalone DO harnesses (such as legacy migration tests)
// can embed room.js directly without additional module bindings.

const PENDING_TTL_MS = 10 * 60 * 1000;
const PRESENCE_TTL_MS = 15 * 1000;
const SHARD_PREFIX_RE = /^([0-9a-f]{32})\./;
const SHARE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLIENT_OP_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const BOARD_ROLES = Object.freeze({
  EDITOR: "editor",
  VIEWER: "viewer",
});

export const MAX_COORD = 1e6;
export const MIN_VIEWPORT_WIDTH = 320;
export const MAX_VIEWPORT_WIDTH = 1600;
export const MIN_VIEWPORT_HEIGHT = 400;
export const MAX_VIEWPORT_HEIGHT = 1600;
export const MAX_WS_PAYLOAD_BYTES = 16_384;
export const MAX_ATTACHMENT_BYTES = 16_384;
export const MAX_HIBERNATION_TAGS = 10;
export const MAX_HIBERNATION_TAG_CHARS = 256;
export const DEFAULT_MAX_REPLAY_EVENTS = 256;
export const DEFAULT_PING_MESSAGE = "ping";
export const DEFAULT_PONG_MESSAGE = "pong";

export const WS_CLOSE_CODES = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  UNAUTHORIZED: 4401,
  ACCESS_REVOKED: 4403,
  BOARD_MISMATCH: 4409,
  GENERATION_MISMATCH: 4412,
});

const FORBIDDEN_PREVIEW_KEYS = new Set(["preview", "previews", "srcdoc", "previewhtml"]);
const FORBIDDEN_CREDENTIAL_KEYS = new Set([
  "accesstoken",
  "refreshtoken",
  "verifier",
  "token",
  "cookie",
  "authorization",
]);
const NON_SENDABLE_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isLoopback(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

export function normalizeOrigin(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("*")) return null;
  let url;
  try { url = new URL(trimmed); } catch { return null; }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
  const allowedProto = url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname));
  return allowedProto ? url.origin : null;
}

/** Parses ALLOWED_EMDASH_ORIGINS (comma-separated exact origins). Fails closed if empty. */
export function parseAllowedOrigins(raw) {
  const set = new Set();
  if (typeof raw !== "string") return set;
  for (const part of raw.split(",")) {
    const normalized = normalizeOrigin(part);
    if (normalized) set.add(normalized);
  }
  return set;
}

export function parseReadOnlyShares(raw) {
  const shares = new Set();
  let all = false;
  if (typeof raw !== "string") return { all, shares };
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === "*") {
      all = true;
      continue;
    }
    if (SHARE_ID_RE.test(trimmed)) shares.add(trimmed.toLowerCase());
  }
  return { all, shares };
}

export function isReadOnlyByEnv(env, shareId) {
  if (env?.BOARD_ROLE_MODE === "viewer" || env?.BOARD_ROLE_MODE === "read-only") return true;
  const parsed = parseReadOnlyShares(env?.BOARD_READ_ONLY_SHARES);
  if (parsed.all) return true;
  return typeof shareId === "string" && parsed.shares.has(shareId.toLowerCase());
}

/**
 * Resolves effective board role from trusted server configuration and EmDash MCP
 * responses only. Preserves historical editor access when no restriction is set
 * and can only narrow editor -> viewer (never elevate or trust client input).
 */
export function resolveSessionRole(session, sharedData, env) {
  if (isReadOnlyByEnv(env, session?.shareId)) return BOARD_ROLES.VIEWER;
  if (sharedData?.role === BOARD_ROLES.VIEWER || sharedData?.readOnly === true) {
    return BOARD_ROLES.VIEWER;
  }
  return BOARD_ROLES.EDITOR;
}

export function isAuthOrShareDenial(result) {
  if (result.status === 401 || result.status === 403) return true;
  if (result.data?.error === "SHARE_UNAVAILABLE" || result.data?.error === "INVALID_INPUT") return true;
  // EmDash MCP tool denial returns HTTP 200 with isError=true (string message from EmDash).
  if (result.status === 200 && result.ok === false && result.error !== "INVALID_MCP_RESPONSE") return true;
  return false;
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(String(value)));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** Calls one Canvas MCP tool on EmDash (`board_open` or `board_propose`). */
export async function callMcpTool({
  siteOrigin,
  accessToken,
  pluginId,
  toolName,
  args,
  fetchImpl = fetch,
  allowedTools = ["board_open", "board_propose"],
}) {
  if (!Array.isArray(allowedTools) || !allowedTools.includes(toolName)) {
    throw new Error("DISALLOWED_TOOL");
  }
  const response = await fetchImpl(`${siteOrigin}/_emdash/api/mcp`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: `${pluginId}__${toolName}`, arguments: args },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    return { ok: false, status: 502, error: "REDIRECT_REJECTED" };
  }
  const text = await response.text();
  const payloadLine = text.startsWith("{")
    ? text
    : text.split("\n").find(line => line.startsWith("data:"))?.slice(5);
  let body = null;
  try { body = payloadLine ? JSON.parse(payloadLine) : null; } catch { body = null; }
  const contentText = body?.result?.content?.[0]?.text;
  if (!response.ok || !body?.result || body.result.isError) {
    return { ok: false, status: response.status, error: contentText ?? body?.error?.message ?? "MCP_DENIED" };
  }
  try {
    return { ok: true, status: response.status, data: JSON.parse(contentText) };
  } catch {
    return { ok: false, status: 502, error: "INVALID_MCP_RESPONSE" };
  }
}

/** Normalizes authorized designs from board_open, synthesizing 1 fallback card only for legacy v1 mocks. */
export function normalizeDesigns(sharedData) {
  if (Array.isArray(sharedData?.designs)) {
    return sharedData.designs.map(d => ({
      placementId: String(d.placementId),
      designId: String(d.designId),
      pageId: String(d.pageId),
      pageTitle: String(d.pageTitle || d.pageId),
      route: typeof d.route === "string" ? d.route : "",
      revisionId: String(d.revisionId || ""),
      label: String(d.label || "Headline"),
      before: typeof d.before === "string" ? d.before : String(d.text ?? ""),
      text: String(d.text ?? ""),
      limit: typeof d.limit === "number" ? d.limit : 160,
      by: String(d.by || "Editor"),
      createdAt: String(d.createdAt || ""),
      ...(isValidViewportDim(d.w) && { w: clampViewportWidth(d.w) }),
      ...(isValidViewportDim(d.h) && { h: clampViewportHeight(d.h) }),
    }));
  }
  return [{
    placementId: "shared-headline",
    designId: "",
    pageId: "home",
    pageTitle: String(sharedData?.label || "Page"),
    route: "",
    revisionId: "",
    label: String(sharedData?.label || "Headline"),
    before: String(sharedData?.text ?? ""),
    text: String(sharedData?.text ?? ""),
    limit: typeof sharedData?.limit === "number" ? sharedData.limit : 160,
    by: "Editor",
    createdAt: "",
  }];
}

export function mergeBoardCards(designs, persistedCards, renderPreview = null, removedCardIds = null) {
  const removedSet = removedCardIds instanceof Set
    ? new Set(removedCardIds)
    : new Set(Array.isArray(removedCardIds) ? removedCardIds : []);
  const savedById = new Map();
  for (const c of persistedCards ?? []) {
    if (c?.removed) removedSet.add(c.id);
    else if (c) savedById.set(c.id, c);
  }
  const cards = [];
  for (let i = 0; i < designs.length; i++) {
    const d = designs[i];
    if (removedSet.has(d.placementId)) continue;
    const saved = savedById.get(d.placementId);
    const x = saved ? saved.x : (i % 3) * 520;
    const y = saved ? saved.y : Math.floor(i / 3) * 448;
    const w = isValidViewportDim(saved?.w)
      ? clampViewportWidth(saved.w)
      : (isValidViewportDim(d.w) ? clampViewportWidth(d.w) : undefined);
    const h = isValidViewportDim(saved?.h)
      ? clampViewportHeight(saved.h)
      : (isValidViewportDim(d.h) ? clampViewportHeight(d.h) : undefined);
    const version = saved ? saved.version : null;
    cards.push({
      id: d.placementId,
      placementId: d.placementId,
      ...(d.designId && { designId: d.designId }),
      pageId: d.pageId,
      ...(d.revisionId && { revisionId: d.revisionId }),
      page: d.pageTitle || d.pageId,
      ...(d.route && { route: d.route }),
      group: d.pageId,
      kind: "page",
      label: d.label,
      by: d.by || "Editor",
      original: d.before || undefined,
      text: d.text,
      limit: d.limit ?? 160,
      x,
      y,
      ...(w !== undefined && { w }),
      ...(h !== undefined && { h }),
      version,
      ...(typeof renderPreview === "function" && { preview: renderPreview(d) }),
    });
  }
  return cards;
}

function validCoord(v) {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_COORD;
}

function isValidViewportDim(v) {
  return typeof v === "number" && Number.isFinite(v) && Number.isInteger(v);
}

function isValidOptionalViewportDim(v) {
  return v === undefined || isValidViewportDim(v);
}

function clampViewportWidth(v) {
  return Math.max(MIN_VIEWPORT_WIDTH, Math.min(MAX_VIEWPORT_WIDTH, v));
}

function clampViewportHeight(v) {
  return Math.max(MIN_VIEWPORT_HEIGHT, Math.min(MAX_VIEWPORT_HEIGHT, v));
}

function isValidVersion(v) {
  return v === null || (typeof v === "number" && Number.isInteger(v) && v >= 0);
}

function isValidSinceSeq(v) {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isValidGeneration(v) {
  return typeof v === "number" && Number.isInteger(v) && v >= 1;
}

function isValidOptionalGeneration(v) {
  return v === undefined || isValidGeneration(v);
}

function isValidCardId(v) {
  return typeof v === "string" && v.length > 0 && v.length <= 128;
}

function isValidOptionalClientOpId(v) {
  return v === undefined || (typeof v === "string" && CLIENT_OP_ID_RE.test(v));
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function makeInstanceId() {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

export function boardKeyFor(siteOrigin, pluginId, shareId) {
  return JSON.stringify([siteOrigin, pluginId, shareId]);
}

export function utf8ByteLength(input) {
  if (typeof input === "string") return textEncoder.encode(input).byteLength;
  if (input instanceof ArrayBuffer) return input.byteLength;
  if (ArrayBuffer.isView(input)) return input.byteLength;
  throw new TypeError("Unsupported payload type");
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

function containsForbiddenKeys(value, forbiddenSet, maxDepth = 12) {
  const stack = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (depth > maxDepth) return true;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) stack.push({ node: node[i], depth: depth + 1 });
      continue;
    }
    for (const key of Object.keys(node)) {
      if (forbiddenSet.has(key.toLowerCase())) return true;
      stack.push({ node: node[key], depth: depth + 1 });
    }
  }
  return false;
}

export function containsPersistedPreviewField(value) {
  return containsForbiddenKeys(value, FORBIDDEN_PREVIEW_KEYS);
}

export function checkAttachment(attachment) {
  if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
    return { ok: false, code: "INVALID_ATTACHMENT" };
  }
  if (containsPersistedPreviewField(attachment)) {
    return { ok: false, code: "PERSISTED_PREVIEW_FORBIDDEN" };
  }
  if (containsForbiddenKeys(attachment, FORBIDDEN_CREDENTIAL_KEYS)) {
    return { ok: false, code: "ATTACHMENT_CREDENTIAL_FORBIDDEN" };
  }
  let serialized;
  try {
    serialized = JSON.stringify(attachment);
  } catch {
    return { ok: false, code: "INVALID_ATTACHMENT" };
  }
  const bytes = utf8ByteLength(serialized);
  if (bytes > MAX_ATTACHMENT_BYTES) {
    return { ok: false, code: "ATTACHMENT_TOO_LARGE", bytes };
  }
  return { ok: true, bytes };
}

export function validateHibernationTags(tags) {
  if (!Array.isArray(tags) || tags.length > MAX_HIBERNATION_TAGS) {
    return { ok: false, code: "INVALID_TAGS" };
  }
  for (const tag of tags) {
    if (typeof tag !== "string" || !tag.length || tag.length > MAX_HIBERNATION_TAG_CHARS) {
      return { ok: false, code: "INVALID_TAG_VALUE" };
    }
  }
  return { ok: true, tags };
}

export function safeCloseArgs(code, reason = "") {
  if (typeof code === "number" && Number.isInteger(code) &&
      code >= 1000 && code < 5000 && !NON_SENDABLE_CLOSE_CODES.has(code)) {
    return [code, typeof reason === "string" ? reason.slice(0, 120) : ""];
  }
  return [];
}

function safeSend(ws, data) {
  try {
    ws.send(typeof data === "string" ? data : JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

function safeClose(ws, code, reason) {
  try {
    ws.close(...safeCloseArgs(code, reason));
  } catch {
    // Ignore close errors on already-closed sockets.
  }
}

function decodeRawMessage(rawMessage) {
  if (typeof rawMessage === "string") return rawMessage;
  if (rawMessage instanceof ArrayBuffer) return textDecoder.decode(rawMessage);
  if (ArrayBuffer.isView(rawMessage)) return textDecoder.decode(rawMessage);
  return null;
}

export function validateClientMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return { ok: false, code: "INVALID_MESSAGE" };
  }
  if (containsPersistedPreviewField(msg)) {
    return { ok: false, code: "PERSISTED_PREVIEW_FORBIDDEN" };
  }
  const { type } = msg;
  if (type === "ping") return { ok: true, message: { type: "ping" } };
  if (!isValidOptionalGeneration(msg.writerGeneration)) {
    return { ok: false, code: "INVALID_GENERATION" };
  }
  const gen = msg.writerGeneration !== undefined ? { writerGeneration: msg.writerGeneration } : {};
  if (type === "sync") {
    if (!isValidSinceSeq(msg.sinceSeq)) return { ok: false, code: "INVALID_SINCE_SEQ" };
    return { ok: true, message: { type: "sync", sinceSeq: msg.sinceSeq, ...gen } };
  }
  if (type === "drag") {
    if (!isValidCardId(msg.cardId) || !validCoord(msg.x) || !validCoord(msg.y) ||
        !isValidOptionalViewportDim(msg.w) || !isValidOptionalViewportDim(msg.h)) {
      return { ok: false, code: "INVALID_DRAG" };
    }
    return {
      ok: true,
      message: {
        type: "drag",
        cardId: msg.cardId,
        x: msg.x,
        y: msg.y,
        ...(msg.w !== undefined && { w: clampViewportWidth(msg.w) }),
        ...(msg.h !== undefined && { h: clampViewportHeight(msg.h) }),
        ...gen,
      },
    };
  }
  if (type === "drag_end") {
    if (!isValidCardId(msg.cardId)) return { ok: false, code: "INVALID_DRAG" };
    const hasCoords = msg.x !== undefined || msg.y !== undefined;
    if (hasCoords && (!validCoord(msg.x) || !validCoord(msg.y))) {
      return { ok: false, code: "INVALID_DRAG" };
    }
    if (!isValidOptionalViewportDim(msg.w) || !isValidOptionalViewportDim(msg.h)) {
      return { ok: false, code: "INVALID_DRAG" };
    }
    return {
      ok: true,
      message: {
        type: "drag_end",
        cardId: msg.cardId,
        ...(hasCoords && { x: msg.x, y: msg.y }),
        ...(msg.w !== undefined && { w: clampViewportWidth(msg.w) }),
        ...(msg.h !== undefined && { h: clampViewportHeight(msg.h) }),
        ...gen,
      },
    };
  }
  if (type === "move") {
    if (!isValidCardId(msg.cardId) || !validCoord(msg.x) || !validCoord(msg.y) ||
        !isValidOptionalViewportDim(msg.w) || !isValidOptionalViewportDim(msg.h) ||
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
        ...(msg.w !== undefined && { w: clampViewportWidth(msg.w) }),
        ...(msg.h !== undefined && { h: clampViewportHeight(msg.h) }),
        version: msg.version,
        ...(msg.clientOpId !== undefined && { clientOpId: msg.clientOpId }),
        ...gen,
      },
    };
  }
  if (type === "remove") {
    return { ok: false, code: "REMOVE_NOT_ALLOWED" };
  }
  return { ok: false, code: "UNKNOWN_ACTION" };
}

async function boardTagForKey(boardKey) {
  return `board:${await sha256Hex(boardKey)}`;
}

async function sessionTagForId(sessionId) {
  return `sess:${await sha256Hex(sessionId)}`;
}

function isValidAttachmentShape(att) {
  return Boolean(
    att &&
    typeof att === "object" &&
    att.v === 1 &&
    typeof att.boardKey === "string" && att.boardKey &&
    typeof att.siteOrigin === "string" && att.siteOrigin &&
    typeof att.pluginId === "string" && att.pluginId &&
    typeof att.shareId === "string" && att.shareId &&
    typeof att.sessionId === "string" && att.sessionId &&
    typeof att.actorId === "string" && att.actorId &&
    typeof att.label === "string" && att.label &&
    (att.role === BOARD_ROLES.EDITOR || att.role === BOARD_ROLES.VIEWER) &&
    Number.isFinite(att.expiresAt) &&
    isValidOptionalGeneration(att.writerGeneration) &&
    att.boardKey === boardKeyFor(att.siteOrigin, att.pluginId, att.shareId),
  );
}

function parseMaxReplayEvents(env) {
  const raw = Number(env?.BOARD_WS_MAX_REPLAY_EVENTS);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 1024) return raw;
  return DEFAULT_MAX_REPLAY_EVENTS;
}

/** SQLite-backed Durable Object storing OAuth sessions, card placements, presence, and Hibernation WebSockets. */
export class CanvasBoardRoom {
  constructor(ctx, env, { fetchImpl = fetch } = {}) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.env = env ?? {};
    this.fetchImpl = fetchImpl;
    this.instanceId = makeInstanceId();
    this.bootedAt = Date.now();
    this.maxReplayEvents = parseMaxReplayEvents(this.env);
    this.telemetry = {
      doRequests: 0,
      sqliteRowsRead: 0,
      sqliteRowsWritten: 0,
      hasSqliteCounters: false,
    };

    if (typeof ctx?.setWebSocketAutoResponse === "function" &&
        typeof globalThis.WebSocketRequestResponsePair === "function") {
      ctx.setWebSocketAutoResponse(
        new globalThis.WebSocketRequestResponsePair(DEFAULT_PING_MESSAGE, DEFAULT_PONG_MESSAGE),
      );
    }

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_pending (
        state TEXT PRIMARY KEY,
        browser_nonce TEXT NOT NULL,
        site_origin TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        share_id TEXT NOT NULL,
        verifier TEXT NOT NULL,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        token_endpoint TEXT NOT NULL,
        revoke_endpoint TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        site_origin TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        share_id TEXT NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        token_endpoint TEXT NOT NULL,
        revoke_endpoint TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cards (
        board_key TEXT NOT NULL,
        card_id TEXT NOT NULL,
        x REAL NOT NULL,
        y REAL NOT NULL,
        w INTEGER,
        h INTEGER,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (board_key, card_id)
      );
      CREATE TABLE IF NOT EXISTS presence (
        board_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        label TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (board_key, session_id)
      );
      CREATE TABLE IF NOT EXISTS board_migrations (
        board_key TEXT PRIMARY KEY,
        migrated_at INTEGER NOT NULL
      );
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
      CREATE TABLE IF NOT EXISTS board_generations (
        board_key TEXT PRIMARY KEY,
        writer_generation INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS removed_cards (
        board_key TEXT NOT NULL,
        card_id TEXT NOT NULL,
        removed_at INTEGER NOT NULL,
        PRIMARY KEY (board_key, card_id)
      );
    `);

    for (const col of ["w", "h"]) {
      try {
        this.sql.exec(`ALTER TABLE cards ADD COLUMN ${col} INTEGER`);
      } catch (err) {
        if (!/duplicate column/i.test(String(err?.message ?? err))) throw err;
      }
    }
  }

  execSql(query, ...params) {
    const cursor = this.sql.exec(query, ...params);
    if (Number.isInteger(cursor?.rowsRead) && Number.isInteger(cursor?.rowsWritten)) {
      this.telemetry.hasSqliteCounters = true;
      this.telemetry.sqliteRowsRead += cursor.rowsRead;
      this.telemetry.sqliteRowsWritten += cursor.rowsWritten;
    }
    return cursor;
  }

  queryRows(query, ...params) {
    const cursor = this.sql.exec(query, ...params);
    const rows = cursor.toArray();
    if (Number.isInteger(cursor?.rowsRead) && Number.isInteger(cursor?.rowsWritten)) {
      this.telemetry.hasSqliteCounters = true;
      this.telemetry.sqliteRowsRead += cursor.rowsRead;
      this.telemetry.sqliteRowsWritten += cursor.rowsWritten;
    }
    return rows;
  }

  telemetrySnapshot() {
    return {
      doRequests: this.telemetry.doRequests,
      ...(this.telemetry.hasSqliteCounters && {
        sqliteRowsRead: this.telemetry.sqliteRowsRead,
        sqliteRowsWritten: this.telemetry.sqliteRowsWritten,
      }),
    };
  }

  runtimeMeta() {
    return { instanceId: this.instanceId, bootedAt: this.bootedAt };
  }

  getReplayMeta(boardKey) {
    const rows = this.queryRows(
      "SELECT latest_seq, pruned_through_seq FROM board_ws_meta WHERE board_key = ?",
      boardKey,
    );
    if (!rows.length) return { latestSeq: 0, prunedThroughSeq: 0 };
    return {
      latestSeq: Number(rows[0].latest_seq),
      prunedThroughSeq: Number(rows[0].pruned_through_seq),
    };
  }

  getWriterGeneration(boardKey) {
    const rows = this.queryRows(
      "SELECT writer_generation FROM board_generations WHERE board_key = ?",
      boardKey,
    );
    if (!rows.length) return 1;
    return Number(rows[0].writer_generation);
  }

  checkWriterGeneration(boardKey, suppliedGeneration, { isWrite = false } = {}) {
    const currentGeneration = this.getWriterGeneration(boardKey);
    if (suppliedGeneration !== undefined) {
      if (!isValidGeneration(suppliedGeneration)) {
        return { ok: false, status: 400, code: "INVALID_GENERATION", writerGeneration: currentGeneration };
      }
      if (suppliedGeneration !== currentGeneration) {
        return {
          ok: false,
          status: 409,
          code: "GENERATION_MISMATCH",
          reauthRequired: true,
          writerGeneration: currentGeneration,
          receivedGeneration: suppliedGeneration,
        };
      }
      return { ok: true, writerGeneration: currentGeneration };
    }
    if (isWrite && currentGeneration > 1) {
      return {
        ok: false,
        status: 409,
        code: "GENERATION_MISMATCH",
        reauthRequired: true,
        writerGeneration: currentGeneration,
      };
    }
    return { ok: true, writerGeneration: currentGeneration };
  }

  async retireSocketsForBoard(boardKey, nextGeneration, reason = "Writer generation changed") {
    const sockets = await this.scopedSockets(boardKey);
    let closed = 0;
    for (const { ws, attachment } of sockets) {
      const attGen = attachment.writerGeneration ?? 1;
      if (attGen === nextGeneration) continue;
      safeSend(ws, {
        type: "error",
        code: "GENERATION_MISMATCH",
        reauthRequired: true,
        writerGeneration: nextGeneration,
        receivedGeneration: attGen,
      });
      safeClose(ws, WS_CLOSE_CODES.GENERATION_MISMATCH, reason);
      closed++;
    }
    return closed;
  }

  async restoreBoard({ boardKey, cards, removedCardIds = [], minGeneration, now = Date.now() }) {
    if (!Array.isArray(cards) || !Array.isArray(removedCardIds) || !isValidOptionalGeneration(minGeneration)) {
      return { ok: false, status: 400, error: "INVALID_RESTORE" };
    }
    const seenIds = new Set();
    const normalizedCards = [];
    for (const card of cards) {
      if (!card || typeof card !== "object" || !isValidCardId(card.id) ||
          !validCoord(card.x) || !validCoord(card.y) ||
          !isValidOptionalViewportDim(card.w) || !isValidOptionalViewportDim(card.h) ||
          typeof card.version !== "number" || !Number.isInteger(card.version) || card.version < 1 ||
          seenIds.has(card.id)) {
        return { ok: false, status: 400, error: "INVALID_RESTORE" };
      }
      seenIds.add(card.id);
      normalizedCards.push({
        id: card.id,
        x: card.x,
        y: card.y,
        w: card.w !== undefined ? clampViewportWidth(card.w) : null,
        h: card.h !== undefined ? clampViewportHeight(card.h) : null,
        version: card.version,
      });
    }
    const normalizedRemoved = [];
    const seenRemoved = new Set();
    for (const id of removedCardIds) {
      if (!isValidCardId(id) || seenIds.has(id) || seenRemoved.has(id)) {
        return { ok: false, status: 400, error: "INVALID_RESTORE" };
      }
      seenRemoved.add(id);
      normalizedRemoved.push(id);
    }

    // Preserve removal history across subsequent restores and refuse to resurrect
    // any previously tombstoned card.
    const existingRemoved = new Set(this.listRemovedCardIds(boardKey));
    for (const card of normalizedCards) {
      if (existingRemoved.has(card.id)) {
        return { ok: false, status: 409, error: "TOMBSTONED_CARD_RESURRECTION_FORBIDDEN" };
      }
    }

    const currentGen = this.getWriterGeneration(boardKey);
    const nextGen = Math.max(currentGen + 1, minGeneration ?? 0);
    const meta = this.getReplayMeta(boardKey);
    const nextSeq = meta.latestSeq + 1;

    this.execSql("DELETE FROM cards WHERE board_key = ?", boardKey);
    for (const card of normalizedCards) {
      this.execSql(
        "INSERT INTO cards (board_key, card_id, x, y, w, h, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        boardKey, card.id, card.x, card.y, card.w, card.h, card.version, now,
      );
    }
    for (const id of normalizedRemoved) {
      this.execSql(
        "INSERT OR IGNORE INTO removed_cards (board_key, card_id, removed_at) VALUES (?, ?, ?)",
        boardKey, id, now,
      );
    }
    this.execSql("DELETE FROM board_ws_events WHERE board_key = ?", boardKey);
    this.execSql(
      `INSERT OR REPLACE INTO board_ws_meta (board_key, latest_seq, pruned_through_seq)
       VALUES (?, ?, ?)`,
      boardKey, nextSeq, nextSeq,
    );
    this.execSql(
      `INSERT OR REPLACE INTO board_generations (board_key, writer_generation, updated_at)
       VALUES (?, ?, ?)`,
      boardKey, nextGen, now,
    );
    this.execSql("DELETE FROM presence WHERE board_key = ?", boardKey);

    const retiredSockets = await this.retireSocketsForBoard(boardKey, nextGen);
    return {
      ok: true,
      status: 200,
      writerGeneration: nextGen,
      retiredGeneration: currentGen,
      seq: nextSeq,
      retiredSockets,
      cards: this.listPersistedCards(boardKey),
      removedCardIds: this.listRemovedCardIds(boardKey),
    };
  }

  appendReplayEvent(boardKey, kind, payload, now) {
    if (containsPersistedPreviewField(payload)) {
      throw new Error("PERSISTED_PREVIEW_FORBIDDEN");
    }
    const payloadJson = JSON.stringify(payload);
    const sizeCheck = checkPayloadByteLimit(payloadJson, MAX_WS_PAYLOAD_BYTES);
    if (!sizeCheck.ok) throw new Error(sizeCheck.code);

    const meta = this.getReplayMeta(boardKey);
    const nextSeq = meta.latestSeq + 1;
    const minRetainedSeq = nextSeq > this.maxReplayEvents ? nextSeq - this.maxReplayEvents + 1 : 1;
    const nextPrunedThrough = Math.max(meta.prunedThroughSeq, minRetainedSeq - 1);

    this.execSql(
      `INSERT INTO board_ws_events (board_key, seq, kind, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      boardKey, nextSeq, kind, payloadJson, now,
    );
    if (nextPrunedThrough > meta.prunedThroughSeq) {
      this.execSql(
        "DELETE FROM board_ws_events WHERE board_key = ? AND seq <= ?",
        boardKey, nextPrunedThrough,
      );
    }
    this.execSql(
      `INSERT OR REPLACE INTO board_ws_meta (board_key, latest_seq, pruned_through_seq)
       VALUES (?, ?, ?)`,
      boardKey, nextSeq, nextPrunedThrough,
    );
    return {
      seq: nextSeq,
      kind,
      payload: JSON.parse(payloadJson),
      createdAt: now,
    };
  }

  readReplay(boardKey, sinceSeq) {
    const { latestSeq, prunedThroughSeq } = this.getReplayMeta(boardKey);
    if (sinceSeq > latestSeq) {
      return { mode: "snapshot", reason: "SEQ_AHEAD", latestSeq };
    }
    if (sinceSeq < prunedThroughSeq) {
      return { mode: "snapshot", reason: "TRUNCATED", latestSeq };
    }
    if (sinceSeq === latestSeq) {
      return { mode: "replay", fromSeq: sinceSeq, latestSeq, events: [] };
    }
    const rows = this.queryRows(
      `SELECT seq, kind, payload_json, created_at
       FROM board_ws_events
       WHERE board_key = ? AND seq > ?
       ORDER BY seq ASC`,
      boardKey, sinceSeq,
    );
    const expectedCount = latestSeq - sinceSeq;
    if (rows.length !== expectedCount || Number(rows[0].seq) !== sinceSeq + 1) {
      return { mode: "snapshot", reason: "GAP_DETECTED", latestSeq };
    }
    return {
      mode: "replay",
      fromSeq: sinceSeq,
      latestSeq,
      events: rows.map(row => ({
        seq: Number(row.seq),
        kind: row.kind,
        payload: JSON.parse(row.payload_json),
        createdAt: Number(row.created_at),
      })),
    };
  }

  listPersistedCards(boardKey) {
    return this.queryRows(
      "SELECT card_id, x, y, w, h, version FROM cards WHERE board_key = ? ORDER BY card_id",
      boardKey,
    ).map(r => ({
      id: r.card_id,
      x: r.x,
      y: r.y,
      ...(r.w !== null && r.w !== undefined && { w: r.w }),
      ...(r.h !== null && r.h !== undefined && { h: r.h }),
      version: r.version,
    }));
  }

  listRemovedCardIds(boardKey) {
    return this.queryRows(
      "SELECT card_id FROM removed_cards WHERE board_key = ? ORDER BY card_id",
      boardKey,
    ).map(r => r.card_id);
  }

  applyCardMove({ boardKey, move, validCardIds, actorId, clientOpId, now }) {
    if (move.remove) return { error: "REMOVE_NOT_ALLOWED", status: 400 };
    if (!isValidCardId(move.id) || !validCoord(move.x) || !validCoord(move.y) ||
        !isValidOptionalViewportDim(move.w) || !isValidOptionalViewportDim(move.h) ||
        !isValidVersion(move.version)) {
      return { error: "INVALID_POSITION", status: 400 };
    }
    if (Array.isArray(validCardIds) && !validCardIds.includes(move.id)) {
      return { error: "UNKNOWN_PLACEMENT", status: 400 };
    }
    const tombstoned = this.queryRows(
      "SELECT 1 FROM removed_cards WHERE board_key = ? AND card_id = ?",
      boardKey, move.id,
    );
    if (tombstoned.length) {
      return { conflict: true, card: null };
    }
    const existing = this.queryRows(
      "SELECT x, y, w, h, version FROM cards WHERE board_key = ? AND card_id = ?",
      boardKey, move.id,
    );
    const suppliedW = move.w !== undefined ? clampViewportWidth(move.w) : null;
    const suppliedH = move.h !== undefined ? clampViewportHeight(move.h) : null;
    let nextCard;
    if (!existing.length) {
      if (move.version !== null) {
        return { conflict: true, card: null };
      }
      this.execSql(
        "INSERT INTO cards (board_key, card_id, x, y, w, h, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
        boardKey, move.id, move.x, move.y, suppliedW, suppliedH, now,
      );
      nextCard = {
        id: move.id,
        x: move.x,
        y: move.y,
        ...(suppliedW !== null && { w: suppliedW }),
        ...(suppliedH !== null && { h: suppliedH }),
        version: 1,
      };
    } else if (existing[0].version !== move.version) {
      return {
        conflict: true,
        card: {
          id: move.id,
          x: existing[0].x,
          y: existing[0].y,
          ...(existing[0].w !== null && existing[0].w !== undefined && { w: existing[0].w }),
          ...(existing[0].h !== null && existing[0].h !== undefined && { h: existing[0].h }),
          version: existing[0].version,
        },
      };
    } else {
      const nextW = suppliedW !== null ? suppliedW : (existing[0].w ?? null);
      const nextH = suppliedH !== null ? suppliedH : (existing[0].h ?? null);
      this.execSql(
        "UPDATE cards SET x = ?, y = ?, w = ?, h = ?, version = version + 1, updated_at = ? WHERE board_key = ? AND card_id = ? AND version = ?",
        move.x, move.y, nextW, nextH, now, boardKey, move.id, move.version,
      );
      nextCard = {
        id: move.id,
        x: move.x,
        y: move.y,
        ...(nextW !== null && { w: nextW }),
        ...(nextH !== null && { h: nextH }),
        version: move.version + 1,
      };
    }

    const currentGen = this.getWriterGeneration(boardKey);
    const eventPayload = {
      type: "move",
      cardId: nextCard.id,
      x: nextCard.x,
      y: nextCard.y,
      ...(nextCard.w !== undefined && { w: nextCard.w }),
      ...(nextCard.h !== undefined && { h: nextCard.h }),
      version: nextCard.version,
      writerGeneration: currentGen,
      ...(clientOpId !== undefined && { clientOpId }),
      ...(actorId && { actorId }),
      card: nextCard,
    };
    const entry = this.appendReplayEvent(boardKey, "move", eventPayload, now);
    return { conflict: false, card: nextCard, entry };
  }

  getWebSocketsByTag(tag) {
    if (typeof this.ctx?.getWebSockets !== "function") return [];
    return this.ctx.getWebSockets(tag) ?? [];
  }

  async scopedSockets(boardKey) {
    const tag = await boardTagForKey(boardKey);
    const list = this.getWebSocketsByTag(tag);
    const matched = [];
    for (const ws of list) {
      let attachment = null;
      try {
        attachment = ws.deserializeAttachment?.() ?? null;
      } catch {
        attachment = null;
      }
      if (isValidAttachmentShape(attachment) && attachment.boardKey === boardKey) {
        matched.push({ ws, attachment });
      }
    }
    return matched;
  }

  async collectPresence(boardKey, now, excludeWs = null) {
    const httpRows = this.queryRows(
      "SELECT session_id, label FROM presence WHERE board_key = ? AND seen_at > ? ORDER BY seen_at DESC",
      boardKey, now - PRESENCE_TTL_MS,
    );
    const seenSessions = new Set();
    const activeActors = new Set();
    const people = [];
    const sockets = await this.scopedSockets(boardKey);
    for (const { ws, attachment } of sockets) {
      if (excludeWs && ws === excludeWs) continue;
      if (ws.readyState !== undefined && ws.readyState !== 1) continue;
      if (attachment.expiresAt <= now) continue;
      if (attachment.actorId) activeActors.add(attachment.actorId);
      if (seenSessions.has(attachment.sessionId)) continue;
      seenSessions.add(attachment.sessionId);
      people.push(attachment.label);
    }
    for (const row of httpRows) {
      if (seenSessions.has(row.session_id)) continue;
      seenSessions.add(row.session_id);
      people.push(row.label);
    }
    return { people, activeActorIds: [...activeActors] };
  }

  async collectPeople(boardKey, now, excludeWs = null) {
    return (await this.collectPresence(boardKey, now, excludeWs)).people;
  }

  async lookupSession(sessionId, now) {
    if (SHARD_PREFIX_RE.test(sessionId) || !this.env?.BOARD_STATE) {
      const rows = this.queryRows("SELECT * FROM sessions WHERE session_id = ?", sessionId);
      if (!rows.length) return null;
      const row = rows[0];
      if (row.expires_at <= now) {
        this.execSql("DELETE FROM sessions WHERE session_id = ?", sessionId);
        this.execSql("DELETE FROM presence WHERE session_id = ?", sessionId);
        return null;
      }
      return {
        sessionId: row.session_id,
        siteOrigin: row.site_origin,
        pluginId: row.plugin_id,
        shareId: row.share_id,
        accessToken: row.access_token,
        refreshToken: row.refresh_token,
        tokenEndpoint: row.token_endpoint,
        revokeEndpoint: row.revoke_endpoint,
        clientId: row.client_id,
        scope: row.scope,
        expiresAt: row.expires_at,
      };
    }
    const legacy = this.env.BOARD_STATE.get(this.env.BOARD_STATE.idFromName("board-v1"));
    const res = await legacy.fetch(new Request("https://board.internal/session/get", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }));
    const data = await res.json().catch(() => null);
    return data?.session ?? null;
  }

  async deleteSessionRecord(sessionId) {
    this.execSql("DELETE FROM sessions WHERE session_id = ?", sessionId);
    this.execSql("DELETE FROM presence WHERE session_id = ?", sessionId);
    if (!SHARD_PREFIX_RE.test(sessionId) && this.env?.BOARD_STATE) {
      const legacy = this.env.BOARD_STATE.get(this.env.BOARD_STATE.idFromName("board-v1"));
      await legacy.fetch(new Request("https://board.internal/session/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId }),
      })).catch(() => null);
    }
  }

  async revokeSocketsForSession(
    sessionId,
    reason = "Access revoked",
    broadcastPresence = true,
    closeCode = WS_CLOSE_CODES.ACCESS_REVOKED,
  ) {
    const tag = await sessionTagForId(sessionId);
    const sockets = this.getWebSocketsByTag(tag);
    const affectedBoards = new Map();
    const errorCode = closeCode === WS_CLOSE_CODES.BOARD_MISMATCH
      ? "BOARD_SCOPE_MISMATCH"
      : "ACCESS_REVOKED";
    let closed = 0;
    for (const ws of sockets) {
      let attachment = null;
      try {
        attachment = ws.deserializeAttachment?.() ?? null;
      } catch {
        attachment = null;
      }
      if (attachment?.boardKey) {
        if (!affectedBoards.has(attachment.boardKey)) affectedBoards.set(attachment.boardKey, new Set());
        if (attachment.actorId) affectedBoards.get(attachment.boardKey).add(attachment.actorId);
      }
      safeSend(ws, { type: "error", code: errorCode });
      safeClose(ws, closeCode, reason);
      closed++;
    }
    if (closed > 0 && broadcastPresence) {
      const now = Date.now();
      for (const [boardKey, actorIds] of affectedBoards) {
        const people = await this.collectPeople(boardKey, now);
        await this.broadcastPresence(boardKey, people, now, sessionId, null, {
          disconnectedActorIds: [...actorIds],
        });
      }
    }
    return closed;
  }

  async reauthorizeAttachment(attachment, now = Date.now()) {
    const checkNow = Math.max(now, Date.now());
    if (attachment.expiresAt <= checkNow) {
      await this.deleteSessionRecord(attachment.sessionId);
      return { ok: false, retryable: false, code: "ACCESS_REVOKED" };
    }
    const session = await this.lookupSession(attachment.sessionId, checkNow);
    if (!session) {
      return { ok: false, retryable: false, code: "ACCESS_REVOKED" };
    }
    if (session.siteOrigin !== attachment.siteOrigin ||
        session.pluginId !== attachment.pluginId ||
        session.shareId !== attachment.shareId) {
      return { ok: false, retryable: false, code: "BOARD_SCOPE_MISMATCH" };
    }
    const allowedOrigins = parseAllowedOrigins(this.env.ALLOWED_EMDASH_ORIGINS);
    if (!allowedOrigins.has(session.siteOrigin)) {
      await this.deleteSessionRecord(attachment.sessionId);
      return { ok: false, retryable: false, code: "ACCESS_REVOKED" };
    }
    let shared;
    try {
      shared = await callMcpTool({
        siteOrigin: session.siteOrigin,
        accessToken: session.accessToken,
        pluginId: session.pluginId,
        toolName: "board_open",
        args: { share: session.shareId },
        fetchImpl: this.fetchImpl,
        allowedTools: ["board_open"],
      });
    } catch {
      return { ok: false, retryable: true, code: "UPSTREAM_UNAVAILABLE" };
    }
    if (attachment.expiresAt <= Date.now()) {
      await this.deleteSessionRecord(attachment.sessionId);
      return { ok: false, retryable: false, code: "ACCESS_REVOKED" };
    }
    if (!shared.ok || shared.data?.error) {
      if (isAuthOrShareDenial(shared)) {
        await this.deleteSessionRecord(attachment.sessionId);
        return { ok: false, retryable: false, code: "ACCESS_REVOKED" };
      }
      return { ok: false, retryable: true, code: "UPSTREAM_UNAVAILABLE" };
    }
    const role = resolveSessionRole(session, shared.data, this.env);
    const designs = normalizeDesigns(shared.data);
    return {
      ok: true,
      role,
      designs,
      proposals: Array.isArray(shared.data.proposals) ? shared.data.proposals : [],
      sharedData: shared.data,
      session,
    };
  }

  async broadcastPresence(
    boardKey,
    _people,
    now,
    excludeSessionId = null,
    excludeWs = null,
    { disconnectedActorIds = [] } = {},
  ) {
    const sockets = await this.scopedSockets(boardKey);
    const currentGeneration = this.getWriterGeneration(boardKey);
    const authorized = [];
    const clearedActors = new Set(
      Array.isArray(disconnectedActorIds) ? disconnectedActorIds.filter(Boolean) : [],
    );
    const revokedSessions = new Set();

    for (const { ws, attachment } of sockets) {
      if (excludeWs && ws === excludeWs) continue;
      if (excludeSessionId && attachment.sessionId === excludeSessionId) continue;
      if (ws.readyState !== undefined && ws.readyState !== 1) continue;
      if (revokedSessions.has(attachment.sessionId)) continue;
      const attGen = attachment.writerGeneration ?? 1;
      if (attGen !== currentGeneration) {
        if (attachment.actorId) clearedActors.add(attachment.actorId);
        safeSend(ws, {
          type: "error",
          code: "GENERATION_MISMATCH",
          reauthRequired: true,
          writerGeneration: currentGeneration,
          receivedGeneration: attGen,
        });
        safeClose(ws, WS_CLOSE_CODES.GENERATION_MISMATCH, "Writer generation changed");
        continue;
      }
      const checkNow = Math.max(now, Date.now());
      const auth = await this.reauthorizeAttachment(attachment, checkNow);
      if (!auth.ok) {
        if (!auth.retryable) {
          revokedSessions.add(attachment.sessionId);
          if (attachment.actorId) clearedActors.add(attachment.actorId);
          const closeCode = auth.code === "BOARD_SCOPE_MISMATCH"
            ? WS_CLOSE_CODES.BOARD_MISMATCH
            : WS_CLOSE_CODES.ACCESS_REVOKED;
          await this.revokeSocketsForSession(attachment.sessionId, "Access revoked", false, closeCode);
        }
        continue;
      }
      if (auth.role !== attachment.role) {
        const updated = { ...attachment, role: auth.role, lastAuthCheckAt: Date.now() };
        if (checkAttachment(updated).ok) ws.serializeAttachment(updated);
      }
      authorized.push(ws);
    }

    if (!authorized.length) return;
    const { people, activeActorIds } = await this.collectPresence(boardKey, Math.max(now, Date.now()), excludeWs);
    const encoded = JSON.stringify({
      type: "presence",
      people,
      activeActorIds,
      ...(clearedActors.size > 0 && { disconnectedActorIds: [...clearedActors] }),
    });
    for (const ws of authorized) {
      safeSend(ws, encoded);
    }
  }

  async broadcastToBoard(boardKey, payload, now, { excludeWs = null, verifyRecipients = true } = {}) {
    const sockets = await this.scopedSockets(boardKey);
    if (!sockets.length) return 0;
    const currentGeneration = this.getWriterGeneration(boardKey);
    const encoded = JSON.stringify(payload);
    let sent = 0;
    const revokedActors = new Set();
    for (const { ws, attachment } of sockets) {
      if (excludeWs && ws === excludeWs) continue;
      if (ws.readyState !== undefined && ws.readyState !== 1) continue;
      const attGen = attachment.writerGeneration ?? 1;
      if (attGen !== currentGeneration) {
        if (attachment.actorId) revokedActors.add(attachment.actorId);
        safeSend(ws, {
          type: "error",
          code: "GENERATION_MISMATCH",
          reauthRequired: true,
          writerGeneration: currentGeneration,
          receivedGeneration: attGen,
        });
        safeClose(ws, WS_CLOSE_CODES.GENERATION_MISMATCH, "Writer generation changed");
        continue;
      }
      const checkNow = Math.max(now, Date.now());
      if (verifyRecipients) {
        const auth = await this.reauthorizeAttachment(attachment, checkNow);
        if (!auth.ok) {
          if (auth.retryable) {
            safeSend(ws, { type: "error", code: "UPSTREAM_UNAVAILABLE", retryable: true });
          } else {
            if (attachment.actorId) revokedActors.add(attachment.actorId);
            const closeCode = auth.code === "BOARD_SCOPE_MISMATCH"
              ? WS_CLOSE_CODES.BOARD_MISMATCH
              : WS_CLOSE_CODES.ACCESS_REVOKED;
            await this.revokeSocketsForSession(attachment.sessionId, "Access revoked", false, closeCode);
          }
          continue;
        }
        if (auth.role !== attachment.role) {
          const updated = { ...attachment, role: auth.role, lastAuthCheckAt: Date.now() };
          if (checkAttachment(updated).ok) ws.serializeAttachment(updated);
        }
      }
      if (safeSend(ws, encoded)) sent++;
    }
    if (revokedActors.size > 0) {
      const freshNow = Date.now();
      const people = await this.collectPeople(boardKey, freshNow);
      await this.broadcastPresence(boardKey, people, freshNow, null, null, {
        disconnectedActorIds: [...revokedActors],
      });
    }
    return sent;
  }

  async buildSnapshotFrame({ attachment, designs, proposals, reason, latestSeq, writerGeneration, now }) {
    const persisted = this.listPersistedCards(attachment.boardKey);
    const removedCardIds = this.listRemovedCardIds(attachment.boardKey);
    const cards = mergeBoardCards(designs, persisted, null, removedCardIds);
    if (containsPersistedPreviewField(cards)) {
      throw new Error("PERSISTED_PREVIEW_FORBIDDEN");
    }
    const { people, activeActorIds } = await this.collectPresence(attachment.boardKey, now);
    const currentGen = writerGeneration ?? this.getWriterGeneration(attachment.boardKey);
    return {
      type: "snapshot",
      reason,
      seq: latestSeq,
      writerGeneration: currentGen,
      boardId: attachment.shareId,
      cards,
      proposals: Array.isArray(proposals) ? proposals : [],
      people,
      activeActorIds,
      role: attachment.role,
      runtime: this.runtimeMeta(),
    };
  }

  async sendReplayOrSnapshot({ ws, attachment, sinceSeq, designs, proposals, writerGeneration, now }) {
    const currentGen = writerGeneration ?? this.getWriterGeneration(attachment.boardKey);
    const result = this.readReplay(attachment.boardKey, sinceSeq);
    if (result.mode === "replay") {
      const { people, activeActorIds } = await this.collectPresence(attachment.boardKey, now);
      let cards;
      if (Array.isArray(designs)) {
        const removedCardIds = this.listRemovedCardIds(attachment.boardKey);
        cards = mergeBoardCards(designs, this.listPersistedCards(attachment.boardKey), null, removedCardIds);
        if (containsPersistedPreviewField(cards)) {
          throw new Error("PERSISTED_PREVIEW_FORBIDDEN");
        }
      }
      safeSend(ws, {
        type: "replay",
        fromSeq: result.fromSeq,
        latestSeq: result.latestSeq,
        writerGeneration: currentGen,
        events: result.events,
        ...(cards !== undefined && { cards }),
        proposals: Array.isArray(proposals) ? proposals : [],
        people,
        activeActorIds,
        role: attachment.role,
        runtime: this.runtimeMeta(),
      });
      return;
    }
    const frame = await this.buildSnapshotFrame({
      attachment,
      designs,
      proposals,
      reason: result.reason,
      latestSeq: result.latestSeq,
      writerGeneration: currentGen,
      now,
    });
    safeSend(ws, frame);
  }

  async handleWsConnect(request, now) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "UPGRADE_REQUIRED" }, { status: 426 });
    }
    const rawMeta = request.headers.get("x-board-connect");
    let meta = null;
    try {
      meta = rawMeta ? JSON.parse(rawMeta) : null;
    } catch {
      meta = null;
    }
    if (!meta || typeof meta !== "object" ||
        typeof meta.siteOrigin !== "string" || typeof meta.pluginId !== "string" ||
        typeof meta.shareId !== "string" || typeof meta.sessionId !== "string" ||
        typeof meta.actorId !== "string" ||
        (meta.role !== BOARD_ROLES.EDITOR && meta.role !== BOARD_ROLES.VIEWER) ||
        !Number.isFinite(meta.expiresAt)) {
      return Response.json({ error: "INVALID_CONNECT_META" }, { status: 400 });
    }
    if (meta.sinceSeq !== undefined && !isValidSinceSeq(meta.sinceSeq)) {
      return Response.json({ error: "INVALID_SINCE_SEQ" }, { status: 400 });
    }

    const boardKey = boardKeyFor(meta.siteOrigin, meta.pluginId, meta.shareId);
    const genCheck = this.checkWriterGeneration(boardKey, meta.writerGeneration, { isWrite: false });
    if (!genCheck.ok) {
      return Response.json(
        {
          error: genCheck.code,
          ...(genCheck.reauthRequired && { reauthRequired: true }),
          writerGeneration: genCheck.writerGeneration,
          ...(genCheck.receivedGeneration !== undefined && { receivedGeneration: genCheck.receivedGeneration }),
        },
        { status: genCheck.status },
      );
    }
    const writerGeneration = genCheck.writerGeneration;
    const label = typeof meta.label === "string" && meta.label.trim()
      ? meta.label.trim().slice(0, 48)
      : "Collaborator";
    const attachment = {
      v: 1,
      boardKey,
      siteOrigin: meta.siteOrigin,
      pluginId: meta.pluginId,
      shareId: meta.shareId,
      sessionId: meta.sessionId,
      actorId: meta.actorId,
      label,
      role: meta.role,
      writerGeneration,
      expiresAt: meta.expiresAt,
      connectedAt: now,
      lastAuthCheckAt: now,
    };
    const attachCheck = checkAttachment(attachment);
    if (!attachCheck.ok) {
      return Response.json({ error: attachCheck.code }, { status: 400 });
    }

    const boardTag = await boardTagForKey(boardKey);
    const sessionTag = await sessionTagForId(meta.sessionId);
    const tagCheck = validateHibernationTags([boardTag, sessionTag]);
    if (!tagCheck.ok) {
      return Response.json({ error: tagCheck.code }, { status: 500 });
    }

    let designs = Array.isArray(meta.designs) ? meta.designs : null;
    let proposals = Array.isArray(meta.proposals) ? meta.proposals : [];
    if (!designs && (!meta.reconnect || meta.sinceSeq !== undefined)) {
      const auth = await this.reauthorizeAttachment(attachment, now);
      if (!auth.ok) {
        return Response.json({ error: auth.code }, { status: auth.retryable ? 503 : 403 });
      }
      attachment.role = auth.role;
      designs = auth.designs;
      proposals = auth.proposals;
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, tagCheck.tags);
    server.serializeAttachment(attachment);

    if (!meta.reconnect) {
      const replayMeta = this.getReplayMeta(boardKey);
      const frame = await this.buildSnapshotFrame({
        attachment,
        designs,
        proposals,
        reason: "INITIAL",
        latestSeq: replayMeta.latestSeq,
        writerGeneration,
        now,
      });
      safeSend(server, frame);
    } else if (meta.sinceSeq !== undefined) {
      await this.sendReplayOrSnapshot({
        ws: server,
        attachment,
        sinceSeq: meta.sinceSeq,
        designs: designs ?? [],
        proposals,
        writerGeneration,
        now,
      });
    }

    const people = await this.collectPeople(boardKey, now);
    await this.broadcastPresence(boardKey, people, now, null, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, rawMessage) {
    this.telemetry.doRequests++;
    const now = Date.now();

    // 1. Exact UTF-8 byte guard BEFORE JSON.parse, auth, SQLite, or broadcast.
    const sizeCheck = checkPayloadByteLimit(rawMessage, MAX_WS_PAYLOAD_BYTES);
    if (!sizeCheck.ok) {
      safeSend(ws, {
        type: "error",
        code: sizeCheck.code,
        bytes: sizeCheck.bytes,
        maxBytes: sizeCheck.maxBytes,
      });
      return;
    }

    // 2. Fallback static ping/pong if runtime auto-response did not intercept.
    if (rawMessage === DEFAULT_PING_MESSAGE) {
      safeSend(ws, DEFAULT_PONG_MESSAGE);
      return;
    }

    const decoded = decodeRawMessage(rawMessage);
    if (decoded === null) {
      safeSend(ws, { type: "error", code: "INVALID_PAYLOAD_TYPE" });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(decoded);
    } catch {
      safeSend(ws, { type: "error", code: "INVALID_JSON" });
      return;
    }

    // 3. Recover and validate compact credential-free attachment.
    let attachment = null;
    try {
      attachment = ws.deserializeAttachment?.() ?? null;
    } catch {
      attachment = null;
    }
    if (!isValidAttachmentShape(attachment)) {
      safeSend(ws, { type: "error", code: "BOARD_SCOPE_MISMATCH" });
      safeClose(ws, WS_CLOSE_CODES.BOARD_MISMATCH, "Board scope mismatch");
      return;
    }

    // 4. Validate message schema and forbid preview markup.
    const msgCheck = validateClientMessage(parsed);
    if (!msgCheck.ok) {
      safeSend(ws, { type: "error", code: msgCheck.code });
      return;
    }
    const message = msgCheck.message;

    // 5. JSON ping probe verifies session still exists & is unexpired without writing.
    if (message.type === "ping") {
      const currentGen = this.getWriterGeneration(attachment.boardKey);
      const attGen = attachment.writerGeneration ?? 1;
      if (attGen !== currentGen) {
        safeSend(ws, {
          type: "error",
          code: "GENERATION_MISMATCH",
          reauthRequired: true,
          writerGeneration: currentGen,
          receivedGeneration: attGen,
        });
        safeClose(ws, WS_CLOSE_CODES.GENERATION_MISMATCH, "Writer generation changed");
        return;
      }
      if (attachment.expiresAt <= now || !(await this.lookupSession(attachment.sessionId, now))) {
        safeSend(ws, { type: "error", code: "ACCESS_REVOKED" });
        safeClose(ws, WS_CLOSE_CODES.ACCESS_REVOKED, "Access revoked");
        const people = await this.collectPeople(attachment.boardKey, now, ws);
        await this.broadcastPresence(attachment.boardKey, people, now, attachment.sessionId, ws, {
          disconnectedActorIds: [attachment.actorId],
        });
        return;
      }
      safeSend(ws, { type: "pong", writerGeneration: currentGen, runtime: this.runtimeMeta() });
      return;
    }

    // 5b. Writer-generation rewind guard BEFORE any reauth, write, drag, or broadcast.
    const currentGeneration = this.getWriterGeneration(attachment.boardKey);
    const attachmentGeneration = attachment.writerGeneration ?? 1;
    if (attachmentGeneration !== currentGeneration) {
      safeSend(ws, {
        type: "error",
        code: "GENERATION_MISMATCH",
        reauthRequired: true,
        writerGeneration: currentGeneration,
        receivedGeneration: attachmentGeneration,
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
      });
      safeClose(ws, WS_CLOSE_CODES.GENERATION_MISMATCH, "Writer generation changed");
      return;
    }
    if (message.writerGeneration !== undefined && message.writerGeneration !== currentGeneration) {
      safeSend(ws, {
        type: "error",
        code: "GENERATION_MISMATCH",
        reauthRequired: true,
        writerGeneration: currentGeneration,
        receivedGeneration: message.writerGeneration,
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
      });
      return;
    }

    // 6. Reauthorize via existing EmDash MCP / session logic BEFORE writes or broadcasts.
    const auth = await this.reauthorizeAttachment(attachment, now);
    if (!auth.ok) {
      if (auth.retryable) {
        safeSend(ws, { type: "error", code: auth.code, retryable: true });
        return;
      }
      const closeCode = auth.code === "BOARD_SCOPE_MISMATCH"
        ? WS_CLOSE_CODES.BOARD_MISMATCH
        : WS_CLOSE_CODES.ACCESS_REVOKED;
      safeSend(ws, { type: "error", code: auth.code });
      safeClose(ws, closeCode, "Access revoked");
      if (auth.code === "ACCESS_REVOKED") {
        await this.revokeSocketsForSession(attachment.sessionId, "Access revoked", false, closeCode);
      }
      const people = await this.collectPeople(attachment.boardKey, now, ws);
      await this.broadcastPresence(attachment.boardKey, people, now, attachment.sessionId, ws, {
        disconnectedActorIds: [attachment.actorId],
      });
      return;
    }

    const effectiveAttachment = {
      ...attachment,
      role: auth.role,
      writerGeneration: currentGeneration,
      lastAuthCheckAt: now,
    };
    if (checkAttachment(effectiveAttachment).ok) {
      ws.serializeAttachment(effectiveAttachment);
    }

    // Recheck generation after async EmDash reauthorization so an in-flight restore
    // retires the writer before any state change or broadcast can occur.
    const postAuthGeneration = this.getWriterGeneration(effectiveAttachment.boardKey);
    if (postAuthGeneration !== currentGeneration) {
      safeSend(ws, {
        type: "error",
        code: "GENERATION_MISMATCH",
        reauthRequired: true,
        writerGeneration: postAuthGeneration,
        receivedGeneration: currentGeneration,
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
      });
      safeClose(ws, WS_CLOSE_CODES.GENERATION_MISMATCH, "Writer generation changed");
      return;
    }

    // 7. Read-only sync is allowed for both editor and viewer.
    if (message.type === "sync") {
      await this.sendReplayOrSnapshot({
        ws,
        attachment: effectiveAttachment,
        sinceSeq: message.sinceSeq,
        designs: auth.designs,
        proposals: auth.proposals,
        writerGeneration: postAuthGeneration,
        now,
      });
      return;
    }

    // 8. Server-enforced viewer restriction BEFORE any write or broadcast.
    if (effectiveAttachment.role !== BOARD_ROLES.EDITOR) {
      safeSend(ws, {
        type: "error",
        code: "FORBIDDEN_READ_ONLY",
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
      });
      return;
    }

    const validCardIds = auth.designs.map(d => d.placementId);

    // 9. Ephemeral drag preview: 0 SQLite writes, 0 seq increments, authorized peers only.
    if (message.type === "drag" || message.type === "drag_end") {
      const tombstoned = this.queryRows(
        "SELECT 1 FROM removed_cards WHERE board_key = ? AND card_id = ?",
        effectiveAttachment.boardKey, message.cardId,
      );
      if (!validCardIds.includes(message.cardId) || tombstoned.length) {
        safeSend(ws, { type: "error", code: "UNKNOWN_PLACEMENT" });
        return;
      }
      const frame = {
        type: message.type,
        cardId: message.cardId,
        ...(message.x !== undefined && { x: message.x, y: message.y }),
        ...(message.w !== undefined && { w: message.w }),
        ...(message.h !== undefined && { h: message.h }),
        actorId: effectiveAttachment.actorId,
        label: effectiveAttachment.label,
      };
      await this.broadcastToBoard(effectiveAttachment.boardKey, frame, now, {
        excludeWs: ws,
        verifyRecipients: true,
      });
      return;
    }

    // 10. Persistent versioned move shared with HTTP /board/state.
    const result = this.applyCardMove({
      boardKey: effectiveAttachment.boardKey,
      move: {
        id: message.cardId,
        x: message.x,
        y: message.y,
        ...(message.w !== undefined && { w: message.w }),
        ...(message.h !== undefined && { h: message.h }),
        version: message.version,
      },
      validCardIds,
      actorId: effectiveAttachment.actorId,
      clientOpId: message.clientOpId,
      now,
    });
    if (result.error) {
      safeSend(ws, {
        type: "error",
        code: result.error,
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
      });
      return;
    }
    if (result.conflict) {
      const meta = this.getReplayMeta(effectiveAttachment.boardKey);
      safeSend(ws, {
        type: "ack",
        ok: false,
        conflict: true,
        seq: meta.latestSeq,
        writerGeneration: postAuthGeneration,
        ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
        ...(result.card !== undefined && { card: result.card }),
      });
      return;
    }

    safeSend(ws, {
      type: "ack",
      ok: true,
      conflict: false,
      seq: result.entry.seq,
      writerGeneration: postAuthGeneration,
      event: result.entry,
      ...(message.clientOpId !== undefined && { clientOpId: message.clientOpId }),
    });
    await this.broadcastToBoard(
      effectiveAttachment.boardKey,
      { type: "event", seq: result.entry.seq, writerGeneration: postAuthGeneration, event: result.entry },
      now,
      { excludeWs: ws, verifyRecipients: true },
    );
  }

  async webSocketClose(ws, code, reason) {
    let attachment = null;
    try {
      attachment = ws.deserializeAttachment?.() ?? null;
    } catch {
      attachment = null;
    }
    safeClose(ws, code, reason);
    if (isValidAttachmentShape(attachment)) {
      const now = Date.now();
      const people = await this.collectPeople(attachment.boardKey, now, ws);
      await this.broadcastPresence(attachment.boardKey, people, now, null, ws, {
        disconnectedActorIds: [attachment.actorId],
      });
    }
  }

  async webSocketError(ws) {
    let attachment = null;
    try {
      attachment = ws.deserializeAttachment?.() ?? null;
    } catch {
      attachment = null;
    }
    safeClose(ws);
    if (isValidAttachmentShape(attachment)) {
      const now = Date.now();
      const people = await this.collectPeople(attachment.boardKey, now, ws);
      await this.broadcastPresence(attachment.boardKey, people, now, null, ws, {
        disconnectedActorIds: [attachment.actorId],
      });
    }
  }

  async fetch(request) {
    this.telemetry.doRequests++;
    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === "/ws/connect" && request.method === "GET") {
      return this.handleWsConnect(request, now);
    }

    if (request.method !== "POST") return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return Response.json({ error: "INVALID_JSON" }, { status: 400 });

    if (url.pathname === "/pending/put") {
      this.execSql("DELETE FROM oauth_pending WHERE expires_at <= ?", now);
      if (typeof body.browserNonce !== "string" || !body.browserNonce) {
        return Response.json({ error: "INVALID_NONCE" }, { status: 400 });
      }
      this.execSql(
        `INSERT OR REPLACE INTO oauth_pending
         (state, browser_nonce, site_origin, plugin_id, share_id, verifier, client_id, redirect_uri, token_endpoint, revoke_endpoint, resource, scope, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        body.state, body.browserNonce, body.siteOrigin, body.pluginId, body.shareId, body.verifier,
        body.clientId, body.redirectUri, body.tokenEndpoint, body.revokeEndpoint,
        body.resource, body.scope, now + PENDING_TTL_MS,
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/pending/consume") {
      this.execSql("DELETE FROM oauth_pending WHERE expires_at <= ?", now);
      if (typeof body.browserNonce !== "string" || !body.browserNonce) {
        return Response.json({ flow: null, error: "MISSING_NONCE" });
      }
      const rows = this.queryRows("SELECT * FROM oauth_pending WHERE state = ?", body.state);
      if (!rows.length) return Response.json({ flow: null });
      const row = rows[0];
      if (!constantTimeEqual(row.browser_nonce, body.browserNonce)) {
        return Response.json({ flow: null, error: "NONCE_MISMATCH" });
      }
      this.execSql("DELETE FROM oauth_pending WHERE state = ?", body.state);
      return Response.json({
        flow: {
          state: row.state,
          siteOrigin: row.site_origin,
          pluginId: row.plugin_id,
          shareId: row.share_id,
          verifier: row.verifier,
          clientId: row.client_id,
          redirectUri: row.redirect_uri,
          tokenEndpoint: row.token_endpoint,
          revokeEndpoint: row.revoke_endpoint,
          resource: row.resource,
          scope: row.scope,
        },
      });
    }

    if (url.pathname === "/session/put") {
      this.execSql("DELETE FROM sessions WHERE expires_at <= ?", now);
      this.execSql(
        `INSERT INTO sessions
         (session_id, site_origin, plugin_id, share_id, access_token, refresh_token, token_endpoint, revoke_endpoint, client_id, scope, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        body.sessionId, body.siteOrigin, body.pluginId, body.shareId, body.accessToken,
        body.refreshToken ?? null, body.tokenEndpoint, body.revokeEndpoint,
        body.clientId, body.scope, now, now + body.expiresIn * 1000,
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/session/get") {
      const rows = this.queryRows("SELECT * FROM sessions WHERE session_id = ?", body.sessionId);
      if (!rows.length) return Response.json({ session: null });
      const row = rows[0];
      if (row.expires_at <= now) {
        this.execSql("DELETE FROM sessions WHERE session_id = ?", body.sessionId);
        this.execSql("DELETE FROM presence WHERE session_id = ?", body.sessionId);
        return Response.json({ session: null });
      }
      return Response.json({
        session: {
          sessionId: row.session_id,
          siteOrigin: row.site_origin,
          pluginId: row.plugin_id,
          shareId: row.share_id,
          accessToken: row.access_token,
          refreshToken: row.refresh_token,
          tokenEndpoint: row.token_endpoint,
          revokeEndpoint: row.revoke_endpoint,
          clientId: row.client_id,
          scope: row.scope,
          expiresAt: row.expires_at,
        },
      });
    }

    if (url.pathname === "/session/delete") {
      this.execSql("DELETE FROM sessions WHERE session_id = ?", body.sessionId);
      this.execSql("DELETE FROM presence WHERE session_id = ?", body.sessionId);
      if (typeof body.sessionId === "string" && body.sessionId) {
        await this.revokeSocketsForSession(body.sessionId, "Access revoked");
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/ws/revoke") {
      const closed = typeof body.sessionId === "string" && body.sessionId
        ? await this.revokeSocketsForSession(body.sessionId, "Access revoked")
        : 0;
      return Response.json({ ok: true, closed });
    }

    if (url.pathname === "/presence/delete") {
      this.execSql("DELETE FROM presence WHERE session_id = ?", body.sessionId);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/board/migration-status") {
      const boardKey = boardKeyFor(body.siteOrigin, body.pluginId, body.shareId);
      const rows = this.queryRows("SELECT 1 FROM board_migrations WHERE board_key = ?", boardKey);
      return Response.json({ migrated: rows.length > 0 });
    }

    if (url.pathname === "/board/export") {
      const boardKey = boardKeyFor(body.siteOrigin, body.pluginId, body.shareId);
      return Response.json({ cards: this.listPersistedCards(boardKey) });
    }

    if (url.pathname === "/board/migrate") {
      const boardKey = boardKeyFor(body.siteOrigin, body.pluginId, body.shareId);
      const done = this.queryRows("SELECT 1 FROM board_migrations WHERE board_key = ?", boardKey);
      if (!done.length) {
        for (const card of Array.isArray(body.cards) ? body.cards : []) {
          if (typeof card?.id === "string" && card.id && validCoord(card.x) && validCoord(card.y) &&
              isValidOptionalViewportDim(card.w) && isValidOptionalViewportDim(card.h) &&
              Number.isInteger(card.version) && card.version >= 1) {
            this.execSql(
              "INSERT OR IGNORE INTO cards (board_key, card_id, x, y, w, h, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              boardKey,
              card.id,
              card.x,
              card.y,
              card.w !== undefined ? clampViewportWidth(card.w) : null,
              card.h !== undefined ? clampViewportHeight(card.h) : null,
              card.version,
              now,
            );
          }
        }
        this.execSql(
          "INSERT OR IGNORE INTO board_migrations (board_key, migrated_at) VALUES (?, ?)",
          boardKey, now,
        );
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/board/generation") {
      if (typeof body.siteOrigin !== "string" || typeof body.pluginId !== "string" ||
          typeof body.shareId !== "string") {
        return Response.json({ error: "INVALID_BOARD_REQUEST" }, { status: 400 });
      }
      const boardKey = boardKeyFor(body.siteOrigin, body.pluginId, body.shareId);
      return Response.json({ writerGeneration: this.getWriterGeneration(boardKey) });
    }

    if (url.pathname === "/board/restore") {
      if (typeof body.siteOrigin !== "string" || typeof body.pluginId !== "string" ||
          typeof body.shareId !== "string") {
        return Response.json({ error: "INVALID_BOARD_REQUEST" }, { status: 400 });
      }
      const boardKey = boardKeyFor(body.siteOrigin, body.pluginId, body.shareId);
      const restored = await this.restoreBoard({
        boardKey,
        cards: body.cards,
        removedCardIds: body.removedCardIds ?? [],
        minGeneration: body.minGeneration,
        now,
      });
      if (!restored.ok) {
        return Response.json({ error: restored.error }, { status: restored.status });
      }
      return Response.json(restored);
    }

    if (url.pathname === "/board/state") {
      const { siteOrigin, pluginId, shareId, sessionId, label, validCardIds, actorId } = body;
      const move = body.change ?? body.move ?? null;
      if (typeof siteOrigin !== "string" || typeof pluginId !== "string" ||
          typeof shareId !== "string" || typeof sessionId !== "string") {
        return Response.json({ error: "INVALID_BOARD_REQUEST" }, { status: 400 });
      }
      const boardKey = boardKeyFor(siteOrigin, pluginId, shareId);
      const suppliedGeneration = body.writerGeneration ?? move?.writerGeneration;
      const genCheck = this.checkWriterGeneration(boardKey, suppliedGeneration, { isWrite: Boolean(move) });
      if (!genCheck.ok) {
        return Response.json(
          {
            error: genCheck.code,
            ...(genCheck.reauthRequired && { reauthRequired: true }),
            writerGeneration: genCheck.writerGeneration,
            ...(genCheck.receivedGeneration !== undefined && { receivedGeneration: genCheck.receivedGeneration }),
          },
          { status: genCheck.status },
        );
      }
      let conflict = false;
      let acceptedEntry = null;
      if (move) {
        const result = this.applyCardMove({
          boardKey,
          move,
          validCardIds,
          actorId: typeof actorId === "string" ? actorId : undefined,
          now,
        });
        if (result.error) {
          return Response.json({ error: result.error }, { status: result.status });
        }
        conflict = result.conflict;
        acceptedEntry = result.entry ?? null;
      }
      const peerLabel = typeof label === "string" && label.trim() ? label.trim().slice(0, 48) : "Collaborator";
      this.execSql(
        "INSERT OR REPLACE INTO presence (board_key, session_id, label, seen_at) VALUES (?, ?, ?, ?)",
        boardKey, sessionId, peerLabel, now,
      );
      this.execSql("DELETE FROM presence WHERE seen_at <= ?", now - PRESENCE_TTL_MS);

      if (acceptedEntry) {
        await this.broadcastToBoard(
          boardKey,
          {
            type: "event",
            seq: acceptedEntry.seq,
            writerGeneration: genCheck.writerGeneration,
            event: acceptedEntry,
          },
          now,
          { verifyRecipients: true },
        );
      }

      const cards = this.listPersistedCards(boardKey);
      const removedCardIds = this.listRemovedCardIds(boardKey);
      const people = await this.collectPeople(boardKey, now);
      const meta = this.getReplayMeta(boardKey);
      return Response.json({
        cards,
        removedCardIds,
        conflict,
        people,
        seq: meta.latestSeq,
        writerGeneration: genCheck.writerGeneration,
        telemetry: this.telemetrySnapshot(),
      });
    }

    return Response.json({ error: "NOT_FOUND" }, { status: 404 });
  }
}
