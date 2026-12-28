export {
  BOARD_ROLES,
  MAX_ATTACHMENT_BYTES,
  MAX_AUTO_RESPONSE_CHARS,
  MAX_COORD,
  MAX_HIBERNATION_TAGS,
  MAX_HIBERNATION_TAG_CHARS,
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_CODES,
  assertNoPersistedPreview,
  authorizeAction,
  boardTagForKey,
  checkAttachmentByteLimit,
  checkPayloadByteLimit,
  containsPersistedPreviewField,
  isValidCardId,
  isValidCoord,
  isValidSinceSeq,
  isValidVersion,
  matchesBoardScope,
  normalizeBoardScope,
  normalizeRole,
  safeCloseArgs,
  sessionTagForId,
  utf8ByteLength,
  validateClientMessage,
  validateHibernationTags,
} from "./guards.js";

export { DEFAULT_MAX_REPLAY_EVENTS, createReplayLog } from "./replay.js";

export {
  DEFAULT_PING_MESSAGE,
  DEFAULT_PONG_MESSAGE,
  configureHibernationAutoResponse,
  createBoardSocketTransport,
} from "./hibernation.js";

export {
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  buildWebSocketUrl,
  computeBackoffDelay,
  createBoardTransportClient,
} from "./client.js";
