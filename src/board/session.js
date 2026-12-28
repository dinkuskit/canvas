import { hasPermission } from "@emdash-cms/auth";
import { PluginStorageRepository } from "emdash";
import { canvas } from "../index.js";
import { fieldLimit, isLegacy, matchesTarget, optionText } from "../hero.js";

const MAX_PLACEMENTS = 200;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const BOARD_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const PLACEMENT_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const OPTION_ID_RE = /^[a-z0-9-]{1,64}$/;

export function boardStorageKey(boardId, placementId) {
  return JSON.stringify([boardId, placementId]);
}

function defaultPosition(index) {
  return { x: (index % 3) * 520, y: Math.floor(index / 3) * 448 };
}

function validCoord(v) {
  return Number.isFinite(v) && Math.abs(v) <= 1e6;
}

function validOptionalText(value, max = 160) {
  return value === undefined || (typeof value === "string" && value.trim().length > 0 && value.length <= max);
}

function validateResourceRef(resource, storeId) {
  if (resource === undefined) return undefined;
  if (!resource || typeof resource !== "object" || resource.v !== 1 || resource.storeId !== storeId ||
      typeof resource.owner !== "string" || !ID_RE.test(resource.owner) ||
      typeof resource.kind !== "string" || !ID_RE.test(resource.kind) ||
      typeof resource.id !== "string" || !BOARD_ID_RE.test(resource.id) ||
      typeof resource.revision !== "string" || !resource.revision.trim() || resource.revision.length > 128) {
    throw new Error("Invalid placement");
  }
  return {
    v: 1,
    storeId: resource.storeId,
    owner: resource.owner,
    kind: resource.kind,
    id: resource.id,
    revision: resource.revision,
  };
}

function normalizePlacement(raw, storeId, defaultSlot) {
  if (!raw || typeof raw !== "object") throw new Error("Invalid placement");
  const placementId = raw.placementId ?? raw.id;
  if (typeof placementId !== "string" || !PLACEMENT_ID_RE.test(placementId)) {
    throw new Error("Invalid placement");
  }
  const designId = raw.designId ?? raw.resource?.id ?? placementId;
  if (typeof designId !== "string" || !BOARD_ID_RE.test(designId)) {
    throw new Error("Invalid placement");
  }
  if (![raw.label, raw.by].every(s => typeof s === "string" && s.trim() && s.length <= 160)) {
    throw new Error("Invalid placement");
  }
  for (const field of ["revisionId", "page", "route", "group", "kind", "previewKey"]) {
    if (!validOptionalText(raw[field], 160)) throw new Error("Invalid placement");
  }
  if (!validOptionalText(raw.original, 320)) throw new Error("Invalid placement");
  const resource = validateResourceRef(raw.resource, storeId);
  let forkedFrom;
  if (raw.forkedFrom !== undefined) {
    if (!raw.forkedFrom || typeof raw.forkedFrom !== "object" ||
        typeof raw.forkedFrom.placementId !== "string" || !PLACEMENT_ID_RE.test(raw.forkedFrom.placementId) ||
        typeof raw.forkedFrom.designId !== "string" || !BOARD_ID_RE.test(raw.forkedFrom.designId) ||
        (raw.forkedFrom.revisionId !== null && raw.forkedFrom.revisionId !== undefined &&
          (typeof raw.forkedFrom.revisionId !== "string" || !raw.forkedFrom.revisionId.trim()))) {
      throw new Error("Invalid placement");
    }
    forkedFrom = {
      placementId: raw.forkedFrom.placementId,
      designId: raw.forkedFrom.designId,
      revisionId: raw.forkedFrom.revisionId ?? null,
    };
  }
  const revisionId = raw.revisionId ?? resource?.revision;
  const slot = Number.isInteger(raw.slot) && raw.slot >= 0 ? raw.slot : defaultSlot;
  return {
    id: placementId,
    placementId,
    designId,
    ...(revisionId !== undefined && { revisionId }),
    label: raw.label,
    by: raw.by,
    ...(raw.page !== undefined && { page: raw.page }),
    ...(raw.route !== undefined && { route: raw.route }),
    ...(raw.group !== undefined && { group: raw.group }),
    ...(raw.kind !== undefined && { kind: raw.kind }),
    ...(raw.previewKey !== undefined && { previewKey: raw.previewKey }),
    ...(raw.original !== undefined && { original: raw.original }),
    ...(resource !== undefined && { resource }),
    ...(forkedFrom !== undefined && { forkedFrom }),
    ...(slot !== undefined && { slot }),
  };
}

async function scanLegacyKeys(positions, placementScope) {
  const byOption = new Map();
  let cursor;
  while (true) {
    const page = await positions.query({ limit: 100, ...(cursor && { cursor }) });
    for (const item of page.items) {
      let parsed;
      try {
        parsed = JSON.parse(item.id);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed) || parsed.length !== placementScope.length + 3) continue;
      let matches = true;
      for (let i = 0; i < placementScope.length; i++) {
        if (parsed[i] !== placementScope[i]) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;
      const [p0, p1, opt] = parsed.slice(placementScope.length);
      if (typeof p0 !== "string" || typeof p1 !== "string" || typeof opt !== "string") continue;
      if (opt !== p0 && opt !== p1) continue;
      const list = byOption.get(opt) ?? [];
      list.push({ key: item.id, pair: [p0, p1] });
      byOption.set(opt, list);
    }
    if (!page.hasMore || !page.cursor) break;
    cursor = page.cursor;
  }
  return byOption;
}

async function inspectLegacyPlacement(positions, placementScope, ids, optionId, legacyCache) {
  if (!legacyCache.index) {
    legacyCache.index = await scanLegacyKeys(positions, placementScope);
  }
  const candidates = legacyCache.index.get(optionId) ?? [];
  const exactKey = ids.length === 2 ? JSON.stringify([...placementScope, ...ids, optionId]) : null;
  const exactCandidate = exactKey ? candidates.find(c => c.key === exactKey) : null;
  const hasMultipleLegacyPairs = candidates.length > 1;
  // When multiple distinct legacy ordered-pair rows coexist for the same
  // (scope, optionId), preserve each existing pair's independent row so a move
  // or removal in AB never overwrites or hides AC's pre-existing layout.
  if (exactCandidate && hasMultipleLegacyPairs) {
    return {
      isolatedKey: exactKey,
      row: await positions.getVersioned(exactKey),
    };
  }
  if (exactCandidate) {
    return {
      isolatedKey: null,
      row: await positions.getVersioned(exactKey),
    };
  }
  if (!candidates.length) {
    return { isolatedKey: null, row: null };
  }
  const idSet = new Set(ids);
  let chosen = null;
  for (const candidate of candidates) {
    const partner = candidate.pair[0] === optionId ? candidate.pair[1] : candidate.pair[0];
    if (idSet.has(partner)) chosen = candidate;
  }
  chosen ??= candidates[candidates.length - 1];
  return {
    isolatedKey: null,
    row: await positions.getVersioned(chosen.key),
  };
}

// Experimental, one coordinator per comparison. Supports 0 (safe empty state)
// and 1..N placements with decoupled [boardId, placementId] coordinates and
// backward-compatible read fallback for legacy ordered-pair keys.
export function comparison({ db, pair, projectId, boardId, now = Date.now }) {
  const { resource, base, block: blockKey, field: pairField, options, boardId: pairBoardId } = structuredClone(pair);
  const { storeId, id: entryId, revision } = resource;
  const explicitBoardId = boardId ?? pairBoardId;
  if (explicitBoardId !== undefined && (typeof explicitBoardId !== "string" || !BOARD_ID_RE.test(explicitBoardId))) {
    throw new Error("Invalid comparison");
  }
  if (typeof base !== "string" || !base || !Array.isArray(options) || options.length > MAX_PLACEMENTS) {
    throw new Error("Invalid comparison");
  }
  const ids = options.map(option => option.id);
  const placementIds = options.map(option => option.placementId ?? option.id);
  if (new Set(placementIds).size !== options.length ||
      options.some((o, i) => {
        const text = optionText(o);
        const pid = placementIds[i];
        return typeof o.id !== "string" || !OPTION_ID_RE.test(o.id) ||
          typeof pid !== "string" || !PLACEMENT_ID_RE.test(pid) ||
          (o.designId !== undefined && (typeof o.designId !== "string" || !BOARD_ID_RE.test(o.designId))) ||
          typeof text !== "string" || !text.trim() || text.length > 320;
      })) {
    throw new Error("Invalid comparison");
  }
  const boardField = pairField;
  const positions = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);
  const present = new Map();

  return async function sync(member, change) {
    const user = await member(db);
    if (!user?.id || user.storeId !== storeId) throw new Error("Access denied");
    const editor = canvas({ db, storeId, entryId, blockKey, field: boardField, actor: () => user });
    const view = await editor.open(resource);
    const limit = fieldLimit(view.blockType, view.field);
    if (options.some(o => optionText(o).length > limit)) throw new Error("Invalid comparison");
    const placementScope = [storeId, entryId, revision];
    if (!isLegacy(view)) {
      placementScope.push(view.blockKey);
      if (view.field !== "headline") placementScope.push(view.field);
    }
    if (projectId !== undefined) placementScope.unshift("project", projectId);
    const resolvedBoardId = explicitBoardId !== undefined
      ? ["board", storeId, projectId ?? null, explicitBoardId]
      : placementScope;
    // Pinned comparisons remain readable even when a newer draft exists.
    const pinned = { ...view, base };
    for (const { target } of options) {
      if (target === undefined && isLegacy(view)) continue;
      if (!matchesTarget(target, pinned)) throw new Error("Invalid comparison");
    }
    const cards = [];
    let conflict = false;
    if (change && !placementIds.includes(change.id)) throw new Error("Unknown placement");
    const legacyCache = { index: null };
    for (const [index, option] of options.entries()) {
      const pid = placementIds[index];
      const canonicalKey = boardStorageKey(resolvedBoardId, pid);
      let row = await positions.getVersioned(canonicalKey);
      let legacy = { isolatedKey: null, row: null };
      if (explicitBoardId === undefined) {
        if (row === null || ids.length === 2) {
          legacy = await inspectLegacyPlacement(positions, placementScope, ids, option.id, legacyCache);
        }
      }
      const isolatedKey = legacy.isolatedKey;
      let effectiveRow = isolatedKey ? legacy.row : (row ?? legacy.row);
      if (change && pid === change.id) {
        const { x, y, version, remove } = change;
        if (remove !== true && ![x, y].every(validCoord)) {
          throw new Error("Invalid position");
        }
        const point = remove === true ? { removed: true } : { x, y };
        if (isolatedKey) {
          conflict = legacy.row?.value.removed || version !== (legacy.row?.revision ?? null) ||
            !(await positions.compareAndSet(isolatedKey, version, point)).applied;
          effectiveRow = await positions.getVersioned(isolatedKey);
        } else if (row !== null) {
          conflict = row.value.removed || version !== row.revision ||
            !(await positions.compareAndSet(canonicalKey, version, point)).applied;
          row = await positions.getVersioned(canonicalKey);
          effectiveRow = row;
        } else if (legacy.row !== null) {
          conflict = legacy.row.value.removed || version !== legacy.row.revision ||
            !(await positions.compareAndSet(canonicalKey, null, point)).applied;
          row = await positions.getVersioned(canonicalKey);
          effectiveRow = row ?? legacy.row;
        } else {
          conflict = version !== null ||
            !(await positions.compareAndSet(canonicalKey, null, point)).applied;
          row = await positions.getVersioned(canonicalKey);
          effectiveRow = row;
        }
      }
      if (!effectiveRow?.value.removed) {
        const slot = Number.isInteger(option.slot) && option.slot >= 0 ? option.slot : index;
        const identity = option.placementId !== undefined && option.placementId !== option.id
          ? { id: pid, placementId: pid, optionId: option.id }
          : {};
        cards.push({
          ...option,
          ...identity,
          ...(effectiveRow?.value ?? defaultPosition(slot)),
          version: effectiveRow?.revision ?? null,
        });
      }
    }
    const time = now();
    present.set(user.id, { name: user.name, seen: time });
    for (const [id, peer] of present) if (time - peer.seen >= 5000) present.delete(id);
    return {
      ...(projectId !== undefined && { saved: true }),
      cards, conflict, revision, original: view.headline, current: view.base === base,
      people: Array.from(present.values(), peer => peer.name),
    };
  };
}

// Infinite 0..N multi-page board coordinator with decoupled boardId,
// placementId, designId, and revisionId. Coordinates persist independently
// under [resolvedBoardId, placementId]; structural edits (add, reorder,
// duplicate, fork) use board-level CAS without rewriting card coordinates.
export function board({
  db,
  storeId,
  boardId,
  projectId,
  title = "Storefront Overview",
  items = [],
  resolveAccess,
  forkDesign,
  validatePlacement,
  now = Date.now,
}) {
  if (typeof storeId !== "string" || !ID_RE.test(storeId) ||
      typeof boardId !== "string" || !BOARD_ID_RE.test(boardId) ||
      (projectId !== undefined && (typeof projectId !== "string" || !ID_RE.test(projectId))) ||
      !Array.isArray(items) || items.length > MAX_PLACEMENTS) {
    throw new Error("Invalid board");
  }
  const initialPlacements = items.map((item, idx) => normalizePlacement(item, storeId, idx));
  if (new Set(initialPlacements.map(p => p.placementId)).size !== initialPlacements.length) {
    throw new Error("Duplicate placement");
  }
  const resolvedBoardId = ["board", storeId, projectId ?? null, boardId];
  const manifestKey = JSON.stringify(resolvedBoardId);
  const manifests = new PluginStorageRepository(db, "dinkus-canvas", "boards", []);
  const positions = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);
  const present = new Map();

  function nextSlotFor(placements) {
    let maxSlot = -1;
    for (let i = 0; i < placements.length; i++) {
      const slot = Number.isInteger(placements[i].slot) ? placements[i].slot : i;
      if (slot > maxSlot) maxSlot = slot;
    }
    return maxSlot + 1;
  }

  async function sync(member, change) {
    const user = await member(db);
    if (typeof user?.id !== "string" || !user.id || user.storeId !== storeId ||
        !hasPermission(user, "content:read_drafts") || !hasPermission(user, "content:edit_any")) {
      throw new Error("Access denied");
    }
    if (typeof resolveAccess === "function") {
      const ok = await resolveAccess(user, db);
      if (ok === false) throw new Error("Access denied");
    }

    let manifestRow = await manifests.getVersioned(manifestKey);
    let placements = manifestRow ? manifestRow.value.placements : initialPlacements;
    let boardVersion = manifestRow?.revision ?? null;
    let conflict = false;

    if (change?.op) {
      const { op } = change;
      if (op === "add") {
        if (placements.length >= MAX_PLACEMENTS) throw new Error("Invalid change");
        const nextItem = normalizePlacement(change.item, storeId, nextSlotFor(placements));
        if (change.x !== undefined || change.y !== undefined) {
          if (![change.x, change.y].every(validCoord)) throw new Error("Invalid position");
        }
        const existingPos = await positions.getVersioned(boardStorageKey(resolvedBoardId, nextItem.placementId));
        if (placements.some(p => p.placementId === nextItem.placementId) || existingPos?.value.removed) {
          throw new Error("Duplicate placement");
        }
        if (typeof validatePlacement === "function") await validatePlacement(nextItem);
        const nextManifest = {
          v: 2,
          boardId,
          storeId,
          ...(projectId !== undefined && { projectId }),
          placements: [...placements, nextItem],
        };
        const applied = change.boardVersion === boardVersion &&
          (await manifests.compareAndSet(manifestKey, boardVersion, nextManifest)).applied;
        if (applied) {
          if (change.x !== undefined && change.y !== undefined) {
            await positions.compareAndSet(
              boardStorageKey(resolvedBoardId, nextItem.placementId),
              null,
              { x: change.x, y: change.y },
            );
          }
        } else {
          conflict = true;
        }
        manifestRow = await manifests.getVersioned(manifestKey);
        placements = manifestRow ? manifestRow.value.placements : initialPlacements;
        boardVersion = manifestRow?.revision ?? null;
      } else if (op === "reorder") {
        const { order } = change;
        const activeIds = [];
        const tombstoned = [];
        const slotted = placements.map((p, idx) => (
          Number.isInteger(p.slot) && p.slot >= 0 ? p : { ...p, slot: idx }
        ));
        for (const p of slotted) {
          const pos = await positions.getVersioned(boardStorageKey(resolvedBoardId, p.placementId));
          if (pos?.value.removed) tombstoned.push(p);
          else activeIds.push(p.placementId);
        }
        const allIds = slotted.map(p => p.placementId);
        const matchesAll = Array.isArray(order) && order.length === allIds.length &&
          new Set(order).size === allIds.length && order.every(id => allIds.includes(id));
        const matchesActive = Array.isArray(order) && order.length === activeIds.length &&
          new Set(order).size === activeIds.length && order.every(id => activeIds.includes(id));
        if (!matchesAll && !matchesActive) {
          throw new Error("Invalid order");
        }
        const byId = new Map(slotted.map(p => [p.placementId, p]));
        const nextPlacements = matchesAll
          ? order.map(id => byId.get(id))
          : [...order.map(id => byId.get(id)), ...tombstoned];
        const nextManifest = {
          v: 2,
          boardId,
          storeId,
          ...(projectId !== undefined && { projectId }),
          placements: nextPlacements,
        };
        const applied = change.boardVersion === boardVersion &&
          (await manifests.compareAndSet(manifestKey, boardVersion, nextManifest)).applied;
        if (!applied) conflict = true;
        manifestRow = await manifests.getVersioned(manifestKey);
        placements = manifestRow ? manifestRow.value.placements : initialPlacements;
        boardVersion = manifestRow?.revision ?? null;
      } else if (op === "duplicate" || op === "fork") {
        if (placements.length >= MAX_PLACEMENTS) throw new Error("Invalid change");
        if (op === "fork" && typeof forkDesign !== "function") {
          throw new Error("Fork unsupported");
        }
        const source = placements.find(p => p.placementId === change.sourceId);
        if (!source) throw new Error("Unknown placement");
        const sourcePos = await positions.getVersioned(boardStorageKey(resolvedBoardId, source.placementId));
        if (sourcePos?.value.removed) throw new Error("Unknown placement");
        const newId = change.placementId;
        if (typeof newId !== "string" || !PLACEMENT_ID_RE.test(newId)) throw new Error("Invalid placement");
        const newPos = await positions.getVersioned(boardStorageKey(resolvedBoardId, newId));
        if (placements.some(p => p.placementId === newId) || newPos?.value.removed) {
          throw new Error("Duplicate placement");
        }
        if (change.x !== undefined || change.y !== undefined) {
          if (![change.x, change.y].every(validCoord)) throw new Error("Invalid position");
        }
        if (change.boardVersion !== boardVersion) {
          conflict = true;
        } else {
          let nextItem;
          const nextSlot = nextSlotFor(placements);
          if (op === "duplicate") {
            const { forkedFrom: _drop, slot: _slot, ...copyBase } = source;
            nextItem = normalizePlacement({
              ...copyBase,
              id: newId,
              placementId: newId,
              label: change.label ?? source.label,
            }, storeId, nextSlot);
          } else {
            const forked = await forkDesign({ source: structuredClone(source), user, db, placementId: newId });
            if (!forked || typeof forked.designId !== "string" || !BOARD_ID_RE.test(forked.designId) ||
                forked.designId === source.designId) {
              throw new Error("Invalid fork");
            }
            const nextRevision = forked.revisionId ?? (forked.resource ? forked.resource.revision : undefined);
            const { slot: _slot, resource: _sourceResource, ...forkBase } = source;
            nextItem = normalizePlacement({
              ...forkBase,
              id: newId,
              placementId: newId,
              designId: forked.designId,
              revisionId: nextRevision,
              label: change.label ?? forked.label ?? `${source.label} (Fork)`,
              by: forked.by ?? user.name ?? source.by,
              previewKey: forked.previewKey ?? forked.designId,
              ...(forked.resource !== undefined && { resource: forked.resource }),
              forkedFrom: {
                placementId: source.placementId,
                designId: source.designId,
                revisionId: source.revisionId ?? null,
              },
            }, storeId, nextSlot);
          }
          if (typeof validatePlacement === "function") await validatePlacement(nextItem);
          const nextManifest = {
            v: 2,
            boardId,
            storeId,
            ...(projectId !== undefined && { projectId }),
            placements: [...placements, nextItem],
          };
          const applied = (await manifests.compareAndSet(manifestKey, boardVersion, nextManifest)).applied;
          if (applied) {
            if (change.x !== undefined && change.y !== undefined) {
              await positions.compareAndSet(
                boardStorageKey(resolvedBoardId, nextItem.placementId),
                null,
                { x: change.x, y: change.y },
              );
            }
          } else {
            conflict = true;
          }
        }
        manifestRow = await manifests.getVersioned(manifestKey);
        placements = manifestRow ? manifestRow.value.placements : initialPlacements;
        boardVersion = manifestRow?.revision ?? null;
      } else {
        throw new Error("Invalid change");
      }
    } else if (change) {
      if (!placements.some(p => p.placementId === change.id)) throw new Error("Unknown placement");
    }

    const cards = [];
    for (const [index, item] of placements.entries()) {
      const key = boardStorageKey(resolvedBoardId, item.placementId);
      let row = await positions.getVersioned(key);
      if (change && !change.op && item.placementId === change.id) {
        const { x, y, version, remove } = change;
        if (remove !== true && ![x, y].every(validCoord)) {
          throw new Error("Invalid position");
        }
        const point = remove === true ? { removed: true } : { x, y };
        conflict = row?.value.removed || version !== (row?.revision ?? null) ||
          !(await positions.compareAndSet(key, version, point)).applied;
        row = await positions.getVersioned(key);
      }
      if (!row?.value.removed) {
        const { slot, ...publicItem } = item;
        const effectiveSlot = Number.isInteger(slot) && slot >= 0 ? slot : index;
        cards.push({
          ...publicItem,
          ...(row?.value ?? defaultPosition(effectiveSlot)),
          version: row?.revision ?? null,
        });
      }
    }

    const time = now();
    present.set(user.id, { name: user.name, seen: time });
    for (const [id, peer] of present) if (time - peer.seen >= 5000) present.delete(id);
    return {
      ...(projectId !== undefined && { saved: true }),
      boardId,
      boardVersion,
      title,
      cards,
      conflict,
      people: Array.from(present.values(), peer => peer.name),
    };
  }

  sync.boardId = resolvedBoardId;
  sync.storageKey = placementId => boardStorageKey(resolvedBoardId, placementId);
  return sync;
}
