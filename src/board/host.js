import { projectComparison } from "./project.js";
import { board, comparison } from "./session.js";

function makePreviewLookup(previews, requiredKeys = []) {
  if (typeof previews === "function") {
    return card => {
      const doc = previews(card);
      if (typeof doc !== "string" || !doc) throw new Error("Missing preview");
      return doc;
    };
  }
  const map = previews instanceof Map
    ? new Map(previews)
    : new Map(Object.entries(previews ?? {}));
  for (const key of requiredKeys) {
    const doc = map.get(key);
    if (typeof doc !== "string" || !doc) throw new Error("Missing preview");
  }
  return card => {
    const candidates = typeof card === "string"
      ? [card]
      : [card.previewKey, card.placementId, card.id, card.optionId, card.designId].filter(k => typeof k === "string");
    for (const key of candidates) {
      const doc = map.get(key);
      if (typeof doc === "string" && doc) return doc;
    }
    throw new Error("Missing preview");
  };
}

// Mount inside the merchant's authenticated host. Supports both pinned
// comparison boards (0..N options) and multi-page infinite storefront boards.
// Only the host has access to Designs, renderers and proposal records.
export function boardHost(options) {
  const { origin, db, pair, member, previews, boardId, projectId, storeId, title, items, resolveAccess, forkDesign } = options;
  if (pair !== undefined) {
    const sync = comparison({ db, pair, projectId, boardId });
    const requiredKeys = Array.isArray(pair.options)
      ? pair.options.map(option => option.previewKey ?? option.placementId ?? option.id)
      : [];
    const preview = makePreviewLookup(previews, requiredKeys);
    const active = { sync, member, preview, allowMutations: false, allowFork: false };
    return transport(origin, () => active);
  }
  const requiredKeys = Array.isArray(items)
    ? items.map(item => item.previewKey ?? item.designId ?? item.placementId ?? item.id)
    : [];
  const preview = makePreviewLookup(previews, requiredKeys);
  const validatePlacement = item => {
    try {
      preview(item);
    } catch {
      throw new Error("Invalid fork");
    }
  };
  const sync = board({
    db, storeId, boardId, projectId, title, items, resolveAccess, forkDesign, validatePlacement,
  });
  const active = { sync, member, preview, allowMutations: true, allowFork: typeof forkDesign === "function" };
  const handle = transport(origin, () => active);
  // Trusted server-only add operation; never accepts browser-supplied records over HTTP.
  handle.add = (request, { boardVersion, item, x, y }) => sync(
    conn => member(request, conn),
    { op: "add", boardVersion, item, ...(x !== undefined && { x }), ...(y !== undefined && { y }) },
  );
  return handle;
}

// Save and option are trusted server operations, never browser-supplied data.
export function projectBoard(options) {
  const { save, resolve, option } = projectComparison(options);
  return { save, option, handle: transport(options.origin, resolve) };
}

const deniedErrors = new Set([
  "Access denied",
  "Resource unavailable",
  "Project unavailable",
  "Comparison unavailable",
]);

const badRequestErrors = new Set([
  "Invalid position",
  "Unknown placement",
  "Invalid placement",
  "Invalid change",
  "Invalid order",
  "Duplicate placement",
  "Invalid fork",
  "Fork unsupported",
]);

function validChange(change, allowMutations, allowFork) {
  if (change === undefined) return true;
  if (!change || typeof change !== "object") return false;
  if (Object.hasOwn(change, "op")) {
    if (!allowMutations) return false;
    const { op } = change;
    if (op === "reorder") {
      return Object.hasOwn(change, "boardVersion") && Array.isArray(change.order) &&
        change.order.every(id => typeof id === "string") &&
        Object.keys(change).every(key => ["op", "boardVersion", "order"].includes(key));
    }
    if (op === "duplicate" || op === "fork") {
      if (op === "fork" && !allowFork) return false;
      return Object.hasOwn(change, "boardVersion") &&
        typeof change.sourceId === "string" && typeof change.placementId === "string" &&
        (change.label === undefined || typeof change.label === "string") &&
        Object.keys(change).every(key => ["op", "boardVersion", "sourceId", "placementId", "label", "x", "y"].includes(key));
    }
    return false;
  }
  return typeof change.id === "string" && Object.hasOwn(change, "version") &&
    Object.keys(change).every(key => ["id", "version", "x", "y", "remove"].includes(key));
}

function projectCard(card, includePreviews, preview) {
  // Never spread option records into the browser response.
  const projected = {
    id: card.placementId ?? card.id,
    by: card.by,
    label: card.label,
    version: card.version,
    x: card.x,
    y: card.y,
    preview: includePreviews ? preview(card) : undefined,
  };
  for (const field of ["placementId", "optionId", "designId", "revisionId", "page", "route", "group", "kind", "resource", "forkedFrom", "original"]) {
    if (card[field] !== undefined) projected[field] = card[field];
  }
  return projected;
}

function transport(origin, resolve) {
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  const deny = status => new Response(null, { status, headers });

  return async request => {
    if (request.method !== "POST" || new URL(request.url).origin !== origin ||
        request.headers.get("origin") !== origin ||
        request.headers.get("content-type") !== "application/json") return deny(403);
    let body;
    try {
      body = await request.json();
    } catch {
      return deny(400);
    }
    const { change, includePreviews } = body ?? {};
    if (typeof includePreviews !== "boolean") return deny(400);
    try {
      const resolved = await resolve(request);
      if (!validChange(change, Boolean(resolved.allowMutations), Boolean(resolved.allowFork))) return deny(400);
      const state = await resolved.sync(db => resolved.member(request, db), change);
      const cards = state.cards.map(card => projectCard(card, includePreviews, resolved.preview));
      return Response.json({ ...state, cards }, { headers });
    } catch (error) {
      if (deniedErrors.has(error?.message)) return deny(403);
      if (badRequestErrors.has(error?.message)) return deny(400);
      return deny(503);
    }
  };
}
