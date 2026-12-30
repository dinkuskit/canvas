import { hasPermission } from "@emdash-cms/auth";
import { PluginStorageRepository } from "emdash";
import { canvas } from "../index.js";
import { fieldLimit, isLegacy, matchesTarget, optionText } from "../hero.js";

const MAX_PLACEMENTS = 200;
const MAX_FORK_REBASE_ATTEMPTS = 8;
const MAX_GENERATION_CAS_ATTEMPTS = 8;
const MIN_VIEWPORT_W = 320;
const MAX_VIEWPORT_W = 1600;
const MIN_VIEWPORT_H = 400;
const MAX_VIEWPORT_H = 1600;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const BOARD_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const PLACEMENT_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
const OPTION_ID_RE = /^[a-z0-9-]{1,64}$/;

function validId(value, re) {
  return typeof value === "string" && re.test(value);
}

function validGeneration(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function generationMismatch(writerGeneration, receivedGeneration) {
  return Object.assign(new Error("Generation mismatch"), {
    code: "GENERATION_MISMATCH",
    reauthRequired: true,
    writerGeneration,
    ...(receivedGeneration !== undefined && { receivedGeneration }),
  });
}

function tombstoneResurrectionForbidden(placementId) {
  return Object.assign(new Error("TOMBSTONED_CARD_RESURRECTION_FORBIDDEN"), {
    code: "TOMBSTONED_CARD_RESURRECTION_FORBIDDEN",
    placementId,
  });
}

function createGenerationStore(db, resolvedBoardId, now) {
  const generations = new PluginStorageRepository(db, "dinkus-canvas", "generations", []);
  const generationKey = JSON.stringify(resolvedBoardId);

  async function read() {
    const row = await generations.getVersioned(generationKey);
    if (row === null) return { row: null, generation: 1 };
    const gen = row.value?.generation;
    if (!validGeneration(gen)) throw new Error("Invalid generation");
    return { row, generation: gen };
  }

  function assertGeneration(currentGeneration, suppliedGeneration, isWrite) {
    if (suppliedGeneration !== undefined) {
      if (!validGeneration(suppliedGeneration)) throw new Error("Invalid generation");
      if (suppliedGeneration !== currentGeneration) {
        throw generationMismatch(currentGeneration, suppliedGeneration);
      }
      return;
    }
    if (isWrite && currentGeneration > 1) {
      throw generationMismatch(currentGeneration, undefined);
    }
  }

  async function advance({ minGeneration, reason } = {}) {
    if (minGeneration !== undefined && !validGeneration(minGeneration)) {
      throw new Error("Invalid generation");
    }
    for (let attempt = 0; attempt < MAX_GENERATION_CAS_ATTEMPTS; attempt++) {
      const { row, generation: current } = await read();
      const next = Math.max(current + 1, minGeneration ?? 0);
      const record = {
        v: 1,
        generation: next,
        retiredBefore: next,
        restoredAt: now(),
        ...(typeof reason === "string" && reason.trim() && { reason: reason.trim().slice(0, 160) }),
      };
      const result = await generations.compareAndSet(generationKey, row?.revision ?? null, record);
      if (result.applied) {
        return { writerGeneration: next, retiredGeneration: current };
      }
    }
    throw new Error("Generation changed");
  }

  async function syncTo(targetGeneration, reason) {
    if (!validGeneration(targetGeneration)) throw new Error("Invalid generation");
    for (let attempt = 0; attempt < MAX_GENERATION_CAS_ATTEMPTS; attempt++) {
      const { row, generation: current } = await read();
      if (row !== null && current >= targetGeneration) {
        return { writerGeneration: current, retiredGeneration: current };
      }
      const next = Math.max(current, targetGeneration);
      const record = {
        v: 1,
        generation: next,
        retiredBefore: next,
        restoredAt: now(),
        ...(typeof reason === "string" && reason.trim() && { reason: reason.trim().slice(0, 160) }),
      };
      const result = await generations.compareAndSet(generationKey, row?.revision ?? null, record);
      if (result.applied) {
        return { writerGeneration: next, retiredGeneration: current };
      }
    }
    throw new Error("Generation changed");
  }

  return { read, assertGeneration, advance, syncTo };
}

function normalizeRestorePlacements(placements) {
  if (placements === undefined) return null;
  const entries = [];
  if (Array.isArray(placements)) {
    for (const item of placements) {
      if (!item || typeof item !== "object" || !validId(item.id, PLACEMENT_ID_RE)) {
        throw new Error("Invalid placement");
      }
      if (item.removed === true) {
        entries.push({ id: item.id, value: { removed: true } });
      } else {
        if (![item.x, item.y].every(validCoord) || !validOptionalDims(item)) throw new Error("Invalid position");
        entries.push({ id: item.id, value: { x: item.x, y: item.y, ...extractDims(item) } });
      }
    }
    return entries;
  }
  if (placements && typeof placements === "object") {
    for (const [id, point] of Object.entries(placements)) {
      if (!validId(id, PLACEMENT_ID_RE) || !point || typeof point !== "object") {
        throw new Error("Invalid placement");
      }
      if (point.removed === true) {
        entries.push({ id, value: { removed: true } });
      } else {
        if (![point.x, point.y].every(validCoord) || !validOptionalDims(point)) throw new Error("Invalid position");
        entries.push({ id, value: { x: point.x, y: point.y, ...extractDims(point) } });
      }
    }
    return entries;
  }
  throw new Error("Invalid placement");
}

export function boardStorageKey(boardId, placementId) {
  return JSON.stringify([boardId, placementId]);
}

function defaultPosition(index) {
  return { x: (index % 3) * 520, y: Math.floor(index / 3) * 448 };
}

function validCoord(v) {
  return Number.isFinite(v) && Math.abs(v) <= 1e6;
}

function validOptionalDim(v) {
  return v === undefined || (typeof v === "number" && Number.isFinite(v) && Number.isInteger(v));
}

function validOptionalDims(obj) {
  return validOptionalDim(obj?.w) && validOptionalDim(obj?.h);
}

function clampViewportW(v) {
  return Math.max(MIN_VIEWPORT_W, Math.min(MAX_VIEWPORT_W, v));
}

function clampViewportH(v) {
  return Math.max(MIN_VIEWPORT_H, Math.min(MAX_VIEWPORT_H, v));
}

function extractDims(source, fallback) {
  const w = source?.w !== undefined
    ? clampViewportW(source.w)
    : (fallback?.w !== undefined ? clampViewportW(fallback.w) : undefined);
  const h = source?.h !== undefined
    ? clampViewportH(source.h)
    : (fallback?.h !== undefined ? clampViewportH(fallback.h) : undefined);
  return {
    ...(w !== undefined && { w }),
    ...(h !== undefined && { h }),
  };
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
  if (!validId(placementId, PLACEMENT_ID_RE)) {
    throw new Error("Invalid placement");
  }
  const designId = raw.designId ?? raw.resource?.id ?? placementId;
  if (!validId(designId, BOARD_ID_RE)) {
    throw new Error("Invalid placement");
  }
  if (![raw.label, raw.by].every(s => typeof s === "string" && s.trim() && s.length <= 160)) {
    throw new Error("Invalid placement");
  }
  for (const field of ["revisionId", "page", "route", "group", "kind", "previewKey"]) {
    if (!validOptionalText(raw[field], 160)) throw new Error("Invalid placement");
  }
  if (!validOptionalText(raw.original, 320)) throw new Error("Invalid placement");
  if (!validOptionalDims(raw)) throw new Error("Invalid placement");
  const dims = extractDims(raw);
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
    ...dims,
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
      key: exactKey,
      hasMultipleLegacyPairs: true,
      row: await positions.getVersioned(exactKey),
    };
  }
  if (exactCandidate) {
    return {
      isolatedKey: null,
      key: exactKey,
      hasMultipleLegacyPairs: false,
      row: await positions.getVersioned(exactKey),
    };
  }
  if (!candidates.length) {
    return { isolatedKey: null, key: null, hasMultipleLegacyPairs: false, row: null };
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
    key: chosen.key,
    hasMultipleLegacyPairs,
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
  if (explicitBoardId !== undefined && !validId(explicitBoardId, BOARD_ID_RE)) {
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
        return !validId(o.id, OPTION_ID_RE) ||
          !validId(pid, PLACEMENT_ID_RE) ||
          (o.designId !== undefined && !validId(o.designId, BOARD_ID_RE)) ||
          !validOptionalDims(o) ||
          typeof text !== "string" || !text.trim() || text.length > 320;
      })) {
    throw new Error("Invalid comparison");
  }
  const boardField = pairField;
  const positions = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);
  const present = new Map();

  function resolveScope(view) {
    const placementScope = [storeId, entryId, revision];
    if (!isLegacy(view)) {
      placementScope.push(view.blockKey);
      if (view.field !== "headline") placementScope.push(view.field);
    }
    if (projectId !== undefined) placementScope.unshift("project", projectId);
    const resolvedBoardId = explicitBoardId !== undefined
      ? ["board", storeId, projectId ?? null, explicitBoardId]
      : placementScope;
    return { placementScope, resolvedBoardId };
  }

  async function authorizeMember(member) {
    const user = await member(db);
    if (!user?.id || user.storeId !== storeId) throw new Error("Access denied");
    const editor = canvas({ db, storeId, entryId, blockKey, field: boardField, actor: () => user });
    const view = await editor.open(resource);
    return { user, view };
  }

  async function sync(member, change, opts) {
    const { user, view } = await authorizeMember(member);
    const limit = fieldLimit(view.blockType, view.field);
    if (options.some(o => optionText(o).length > limit)) throw new Error("Invalid comparison");
    const { placementScope, resolvedBoardId } = resolveScope(view);
    const generationStore = createGenerationStore(db, resolvedBoardId, now);
    const { generation: writerGeneration } = await generationStore.read();
    const suppliedGen = change?.writerGeneration ?? opts?.writerGeneration;
    generationStore.assertGeneration(writerGeneration, suppliedGen, Boolean(change));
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
        if (remove !== true && (![x, y].every(validCoord) || !validOptionalDims(change))) {
          throw new Error("Invalid position");
        }
        const { generation: latestGen } = await generationStore.read();
        if (latestGen !== writerGeneration) {
          throw generationMismatch(latestGen, suppliedGen ?? writerGeneration);
        }
        const point = remove === true
          ? { removed: true }
          : { x, y, ...extractDims(change, effectiveRow?.value) };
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
          ...extractDims(option),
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
      writerGeneration,
      people: Array.from(present.values(), peer => peer.name),
    };
  }

  sync.restore = async function restore(member, restoreOptions = {}) {
    const { view } = await authorizeMember(member);
    if (restoreOptions.minGeneration !== undefined && !validGeneration(restoreOptions.minGeneration)) {
      throw new Error("Invalid generation");
    }
    const { placementScope, resolvedBoardId } = resolveScope(view);
    const generationStore = createGenerationStore(db, resolvedBoardId, now);
    const restored = normalizeRestorePlacements(restoreOptions.placements);
    const restoredById = new Map();
    if (restored !== null) {
      for (const entry of restored) {
        if (!placementIds.includes(entry.id)) throw new Error("Unknown placement");
        restoredById.set(entry.id, entry.value);
      }
    }
    // Validate existing generation record, resolve authoritative storage keys
    // (including coexisting isolated legacy AB/AC rows), and reject any attempt
    // to resurrect an existing tombstone BEFORE any write.
    await generationStore.read();
    const legacyCache = { index: null };
    const resolvedEntries = new Map();
    const tombstonedIds = new Set();
    for (const [index, option] of options.entries()) {
      const pid = placementIds[index];
      const slot = Number.isInteger(option.slot) && option.slot >= 0 ? option.slot : index;
      const canonicalKey = boardStorageKey(resolvedBoardId, pid);
      const canonicalRow = await positions.getVersioned(canonicalKey);
      let legacy = { isolatedKey: null, key: null, hasMultipleLegacyPairs: false, row: null };
      if (explicitBoardId === undefined) {
        legacy = await inspectLegacyPlacement(positions, placementScope, ids, option.id, legacyCache);
      }
      const targetKey = legacy.isolatedKey ?? canonicalKey;
      const effectiveRow = legacy.isolatedKey ? legacy.row : (canonicalRow ?? legacy.row);
      resolvedEntries.set(pid, { canonicalKey, targetKey, legacy, slot });
      if (effectiveRow?.value?.removed === true) {
        tombstonedIds.add(pid);
        if (restoredById.has(pid) && restoredById.get(pid).removed !== true) {
          throw tombstoneResurrectionForbidden(pid);
        }
      }
    }

    if (restored !== null || restoreOptions.clearUnspecified === true) {
      for (const pid of placementIds) {
        const { canonicalKey, targetKey, legacy, slot } = resolvedEntries.get(pid);
        if (restoredById.has(pid)) {
          if (!tombstonedIds.has(pid)) {
            await positions.put(targetKey, restoredById.get(pid));
          }
        } else if (restoreOptions.clearUnspecified === true && !tombstonedIds.has(pid)) {
          if (explicitBoardId === undefined && legacy.hasMultipleLegacyPairs) {
            // Preserve sibling legacy rows untouched while resetting this pair to defaults
            // so the next sync never falls back to a sibling pair's coordinates.
            await positions.put(targetKey, defaultPosition(slot));
          } else {
            await positions.delete(canonicalKey);
            if (explicitBoardId === undefined && legacy.key !== null && legacy.row?.value?.removed !== true) {
              await positions.delete(legacy.key);
            }
          }
        }
      }
    }
    const result = await generationStore.advance({
      minGeneration: restoreOptions.minGeneration,
      reason: restoreOptions.reason,
    });
    present.clear();
    return result;
  };

  return sync;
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
  discardFork,
  validatePlacement,
  now = Date.now,
}) {
  if (!validId(storeId, ID_RE) ||
      !validId(boardId, BOARD_ID_RE) ||
      (projectId !== undefined && !validId(projectId, ID_RE)) ||
      !Array.isArray(items) || items.length > MAX_PLACEMENTS) {
    throw new Error("Invalid board");
  }
  const initialPlacements = items.map((item, idx) => normalizePlacement(item, storeId, idx));
  if (new Set(initialPlacements.map(p => p.placementId)).size !== initialPlacements.length) {
    throw new Error("Duplicate placement");
  }
  if (typeof validatePlacement === "function") {
    for (const item of initialPlacements) validatePlacement(item, "init");
  }
  const resolvedBoardId = ["board", storeId, projectId ?? null, boardId];
  const manifestKey = JSON.stringify(resolvedBoardId);
  const manifests = new PluginStorageRepository(db, "dinkus-canvas", "boards", []);
  const positions = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);
  const generationStore = createGenerationStore(db, resolvedBoardId, now);
  const present = new Map();

  async function partitionPlacements(list) {
    const live = [];
    const tombstoned = [];
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      const slotted = Number.isInteger(raw.slot) && raw.slot >= 0 ? raw : { ...raw, slot: i };
      const pos = await positions.getVersioned(boardStorageKey(resolvedBoardId, slotted.placementId));
      if (pos?.value.removed) tombstoned.push(slotted);
      else live.push(slotted);
    }
    return { live, tombstoned };
  }

  function nextSlotFor(livePlacements) {
    const usedSlots = new Set();
    for (let i = 0; i < livePlacements.length; i++) {
      const slot = Number.isInteger(livePlacements[i].slot) && livePlacements[i].slot >= 0
        ? livePlacements[i].slot
        : i;
      usedSlots.add(slot);
    }
    let candidate = 0;
    while (usedSlots.has(candidate)) candidate++;
    return candidate;
  }

  function buildManifest(list, generation = 1) {
    return {
      v: 2,
      boardId,
      storeId,
      ...(projectId !== undefined && { projectId }),
      writerGeneration: generation,
      placements: list,
    };
  }

  async function readBoardState() {
    const [manifestRow, genInfo] = await Promise.all([
      manifests.getVersioned(manifestKey),
      generationStore.read(),
    ]);
    const manifestGen = manifestRow?.value?.writerGeneration;
    if (manifestGen !== undefined && !validGeneration(manifestGen)) {
      throw new Error("Invalid generation");
    }
    const writerGeneration = Math.max(genInfo.generation, manifestGen ?? 1);
    return { manifestRow, genInfo, writerGeneration };
  }

  async function saveInitialPosition(placementId, change, slot) {
    const hasCoords = change.x !== undefined && change.y !== undefined;
    const dims = extractDims(change);
    const hasDims = dims.w !== undefined || dims.h !== undefined;
    if (hasCoords || hasDims) {
      const coords = hasCoords ? { x: change.x, y: change.y } : defaultPosition(slot);
      await positions.compareAndSet(
        boardStorageKey(resolvedBoardId, placementId),
        null,
        { ...coords, ...dims },
      );
    }
  }

  function buildForkedItem(source, forked, user, newId, labelOverride, slot) {
    if (!forked || typeof forked.designId !== "string" || !BOARD_ID_RE.test(forked.designId) ||
        forked.designId === source.designId) {
      throw new Error("Invalid fork");
    }
    const nextRevision = forked.revisionId ?? (forked.resource ? forked.resource.revision : undefined);
    const { slot: _slot, resource: _sourceResource, ...forkBase } = source;
    return normalizePlacement({
      ...forkBase,
      id: newId,
      placementId: newId,
      designId: forked.designId,
      revisionId: nextRevision,
      label: labelOverride ?? forked.label ?? `${source.label} (Fork)`,
      by: forked.by ?? user.name ?? source.by,
      previewKey: forked.previewKey ?? forked.designId,
      ...(forked.resource !== undefined && { resource: forked.resource }),
      forkedFrom: {
        placementId: source.placementId,
        designId: source.designId,
        revisionId: source.revisionId ?? null,
      },
    }, storeId, slot);
  }

  function cloneCleanupPayload(forked) {
    const plain = Object.fromEntries(
      Object.entries(forked).filter(([, value]) => typeof value !== "function"),
    );
    try {
      return structuredClone(plain);
    } catch {
      return plain;
    }
  }

  async function cleanupForkedDraft(forked, source, user, placementId, reason) {
    const hooks = [];
    if (typeof forked?.cleanup === "function") hooks.push(() => forked.cleanup({ reason }));
    if (typeof forked?.discard === "function") hooks.push(() => forked.discard({ reason }));
    if (typeof discardFork === "function") {
      hooks.push(() => discardFork({
        forked: cloneCleanupPayload(forked),
        source: structuredClone(source),
        user,
        db,
        placementId,
        reason,
      }));
    }
    let firstError = null;
    for (const run of hooks) {
      try {
        await run();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== null) throw firstError;
  }

  async function authorizeBoardMember(member) {
    const user = await member(db);
    if (typeof user?.id !== "string" || !user.id || user.storeId !== storeId ||
        !hasPermission(user, "content:read_drafts") || !hasPermission(user, "content:edit_any")) {
      throw new Error("Access denied");
    }
    if (typeof resolveAccess === "function") {
      const ok = await resolveAccess(user, db);
      if (ok === false) throw new Error("Access denied");
    }
    return user;
  }

  async function sync(member, change, opts) {
    const user = await authorizeBoardMember(member);
    let { manifestRow, writerGeneration } = await readBoardState();
    const suppliedGen = change?.writerGeneration ?? opts?.writerGeneration;
    generationStore.assertGeneration(writerGeneration, suppliedGen, Boolean(change));

    let placements = manifestRow ? manifestRow.value.placements : initialPlacements;
    let boardVersion = manifestRow?.revision ?? null;
    let conflict = false;

    const assertStillCurrentGeneration = async () => {
      const { writerGeneration: latestGen } = await readBoardState();
      if (latestGen !== writerGeneration) {
        throw generationMismatch(latestGen, suppliedGen ?? writerGeneration);
      }
    };

    if (change?.op) {
      const { op } = change;
      if (op === "add") {
        const nextItemBase = normalizePlacement(change.item, storeId, 0);
        if (change.x !== undefined || change.y !== undefined) {
          if (![change.x, change.y].every(validCoord)) throw new Error("Invalid position");
        }
        if (!validOptionalDims(change)) throw new Error("Invalid position");
        if (change.boardVersion !== boardVersion) {
          conflict = true;
        } else {
          const { live } = await partitionPlacements(placements);
          if (live.length >= MAX_PLACEMENTS) throw new Error("Invalid change");
          const slot = Number.isInteger(change.item?.slot) && change.item.slot >= 0
            ? change.item.slot
            : nextSlotFor(live);
          const nextItem = { ...nextItemBase, slot };
          const existingPos = await positions.getVersioned(boardStorageKey(resolvedBoardId, nextItem.placementId));
          if (placements.some(p => p.placementId === nextItem.placementId) || existingPos?.value.removed) {
            throw new Error("Duplicate placement");
          }
          if (typeof validatePlacement === "function") await validatePlacement(nextItem);
          await assertStillCurrentGeneration();
          const applied = (await manifests.compareAndSet(
            manifestKey,
            boardVersion,
            buildManifest([...live, nextItem], writerGeneration),
          )).applied;
          if (applied) {
            await saveInitialPosition(nextItem.placementId, change, nextItem.slot);
          } else {
            await assertStillCurrentGeneration();
            conflict = true;
          }
        }
        ({ manifestRow, writerGeneration } = await readBoardState());
        placements = manifestRow ? manifestRow.value.placements : initialPlacements;
        boardVersion = manifestRow?.revision ?? null;
      } else if (op === "reorder") {
        const { order } = change;
        if (!Array.isArray(order) || order.some(id => !validId(id, PLACEMENT_ID_RE)) ||
            new Set(order).size !== order.length) {
          throw new Error("Invalid order");
        }
        if (change.boardVersion !== boardVersion) {
          conflict = true;
        } else {
          const { live, tombstoned } = await partitionPlacements(placements);
          const allIdSet = new Set([...live, ...tombstoned].map(p => p.placementId));
          const orderSet = new Set(order);
          if (!order.every(id => allIdSet.has(id)) || !live.every(p => orderSet.has(p.placementId))) {
            throw new Error("Invalid order");
          }
          const byId = new Map(live.map(p => [p.placementId, p]));
          const nextPlacements = order.filter(id => byId.has(id)).map(id => byId.get(id));
          await assertStillCurrentGeneration();
          const applied = (await manifests.compareAndSet(
            manifestKey,
            boardVersion,
            buildManifest(nextPlacements, writerGeneration),
          )).applied;
          if (!applied) {
            await assertStillCurrentGeneration();
            conflict = true;
          }
        }
        ({ manifestRow, writerGeneration } = await readBoardState());
        placements = manifestRow ? manifestRow.value.placements : initialPlacements;
        boardVersion = manifestRow?.revision ?? null;
      } else if (op === "duplicate" || op === "fork") {
        if (op === "fork" && typeof forkDesign !== "function") {
          throw new Error("Fork unsupported");
        }
        if (!validId(change.sourceId, PLACEMENT_ID_RE)) throw new Error("Unknown placement");
        const newId = change.placementId;
        if (!validId(newId, PLACEMENT_ID_RE)) throw new Error("Invalid placement");
        if (!validOptionalText(change.label, 160)) throw new Error("Invalid placement");
        if (change.x !== undefined || change.y !== undefined) {
          if (![change.x, change.y].every(validCoord)) throw new Error("Invalid position");
        }
        if (!validOptionalDims(change)) throw new Error("Invalid position");
        if (change.boardVersion !== boardVersion) {
          conflict = true;
        } else {
          const { live } = await partitionPlacements(placements);
          if (live.length >= MAX_PLACEMENTS) throw new Error("Invalid change");
          const source = live.find(p => p.placementId === change.sourceId);
          if (!source) throw new Error("Unknown placement");
          const newPos = await positions.getVersioned(boardStorageKey(resolvedBoardId, newId));
          if (placements.some(p => p.placementId === newId) || newPos?.value.removed) {
            throw new Error("Duplicate placement");
          }
          if (op === "duplicate") {
            const { forkedFrom: _drop, slot: _slot, ...copyBase } = source;
            const nextItem = normalizePlacement({
              ...copyBase,
              id: newId,
              placementId: newId,
              previewKey: source.previewKey ?? source.placementId,
              label: change.label ?? source.label,
            }, storeId, nextSlotFor(live));
            if (typeof validatePlacement === "function") await validatePlacement(nextItem);
            await assertStillCurrentGeneration();
            const applied = (await manifests.compareAndSet(
              manifestKey,
              boardVersion,
              buildManifest([...live, nextItem], writerGeneration),
            )).applied;
            if (applied) {
              await saveInitialPosition(nextItem.placementId, change, nextItem.slot);
            } else {
              await assertStillCurrentGeneration();
              conflict = true;
            }
          } else {
            const forked = await forkDesign({ source: structuredClone(source), user, db, placementId: newId });
            let cleaned = false;
            let committed = false;
            const cleanupOnce = async reason => {
              if (cleaned || committed || !forked || typeof forked !== "object") return;
              cleaned = true;
              await cleanupForkedDraft(forked, source, user, newId, reason);
            };
            try {
              const assertForkGeneration = async () => {
                const { writerGeneration: latestGen } = await readBoardState();
                if (latestGen !== writerGeneration) {
                  await cleanupOnce("generation_mismatch");
                  throw generationMismatch(latestGen, suppliedGen ?? writerGeneration);
                }
              };
              await assertForkGeneration();
              let candidateItem = buildForkedItem(source, forked, user, newId, change.label, nextSlotFor(live));
              if (typeof validatePlacement === "function") await validatePlacement(candidateItem);
              await assertForkGeneration();
              let applied = (await manifests.compareAndSet(
                manifestKey,
                boardVersion,
                buildManifest([...live, candidateItem], writerGeneration),
              )).applied;

              if (!applied) {
                await assertForkGeneration();
                for (let attempt = 0; attempt < MAX_FORK_REBASE_ATTEMPTS; attempt++) {
                  const { manifestRow: latestRow, writerGeneration: rebaseGen } = await readBoardState();
                  if (rebaseGen !== writerGeneration) {
                    await cleanupOnce("generation_mismatch");
                    throw generationMismatch(rebaseGen, suppliedGen ?? writerGeneration);
                  }
                  const latestPlacements = latestRow ? latestRow.value.placements : initialPlacements;
                  const latestVersion = latestRow?.revision ?? null;
                  const { live: latestLive } = await partitionPlacements(latestPlacements);
                  const latestSource = latestLive.find(p => p.placementId === source.placementId);
                  const newPlacementPos = await positions.getVersioned(boardStorageKey(resolvedBoardId, newId));
                  const canRebase =
                    latestLive.length < MAX_PLACEMENTS &&
                    latestSource &&
                    latestSource.designId === source.designId &&
                    (latestSource.revisionId ?? undefined) === (source.revisionId ?? undefined) &&
                    !latestPlacements.some(p => p.placementId === newId) &&
                    !newPlacementPos?.value.removed;
                  if (!canRebase) break;
                  candidateItem = { ...candidateItem, slot: nextSlotFor(latestLive) };
                  if (typeof validatePlacement === "function") await validatePlacement(candidateItem);
                  await assertForkGeneration();
                  applied = (await manifests.compareAndSet(
                    manifestKey,
                    latestVersion,
                    buildManifest([...latestLive, candidateItem], writerGeneration),
                  )).applied;
                  if (applied) break;
                  await assertForkGeneration();
                }
              }

              if (applied) {
                committed = true;
                await saveInitialPosition(candidateItem.placementId, change, candidateItem.slot);
              } else {
                await cleanupOnce("conflict");
                conflict = true;
              }
            } catch (error) {
              try {
                await cleanupOnce("error");
              } catch {
                // Preserve the validation or storage failure that aborted the fork.
              }
              throw error;
            }
          }
        }
        ({ manifestRow, writerGeneration } = await readBoardState());
        placements = manifestRow ? manifestRow.value.placements : initialPlacements;
        boardVersion = manifestRow?.revision ?? null;
      } else {
        throw new Error("Invalid change");
      }
    } else if (change) {
      if (!placements.some(p => p.placementId === change.id)) {
        const removedPos = await positions.getVersioned(boardStorageKey(resolvedBoardId, change.id));
        if (!removedPos?.value.removed) throw new Error("Unknown placement");
        if (change.remove !== true && (![change.x, change.y].every(validCoord) || !validOptionalDims(change))) {
          throw new Error("Invalid position");
        }
        conflict = true;
      }
    }

    const cards = [];
    for (const [index, item] of placements.entries()) {
      const key = boardStorageKey(resolvedBoardId, item.placementId);
      let row = await positions.getVersioned(key);
      if (change && !change.op && item.placementId === change.id) {
        const { x, y, version, remove } = change;
        if (remove !== true && (![x, y].every(validCoord) || !validOptionalDims(change))) {
          throw new Error("Invalid position");
        }
        await assertStillCurrentGeneration();
        const point = remove === true
          ? { removed: true }
          : { x, y, ...extractDims(change, row?.value) };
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
      writerGeneration,
      title,
      cards,
      conflict,
      people: Array.from(present.values(), peer => peer.name),
    };
  }

  sync.restore = async function restore(member, restoreOptions = {}) {
    await authorizeBoardMember(member);
    // Validate ALL restore inputs upfront BEFORE mutating any persisted storage.
    if (restoreOptions.minGeneration !== undefined && !validGeneration(restoreOptions.minGeneration)) {
      throw new Error("Invalid generation");
    }
    let restoredItems = null;
    if (restoreOptions.items !== undefined) {
      if (!Array.isArray(restoreOptions.items) || restoreOptions.items.length > MAX_PLACEMENTS) {
        throw new Error("Invalid board");
      }
      restoredItems = restoreOptions.items.map((item, idx) => normalizePlacement(item, storeId, idx));
      if (new Set(restoredItems.map(p => p.placementId)).size !== restoredItems.length) {
        throw new Error("Duplicate placement");
      }
      if (typeof validatePlacement === "function") {
        for (const item of restoredItems) await validatePlacement(item);
      }
    }
    const restoredPlacements = normalizeRestorePlacements(restoreOptions.placements);
    // Reject any attempt to resurrect an existing tombstone via `items` or `placements`
    // BEFORE mutating manifest, placements, or writerGeneration.
    if (restoredItems !== null) {
      for (const item of restoredItems) {
        const existingPos = await positions.getVersioned(boardStorageKey(resolvedBoardId, item.placementId));
        if (existingPos?.value?.removed === true) {
          throw tombstoneResurrectionForbidden(item.placementId);
        }
      }
    }
    const existingTombstones = new Set();
    if (restoredPlacements !== null) {
      for (const entry of restoredPlacements) {
        const existingPos = await positions.getVersioned(boardStorageKey(resolvedBoardId, entry.id));
        if (existingPos?.value?.removed === true) {
          if (entry.value.removed !== true) {
            throw tombstoneResurrectionForbidden(entry.id);
          }
          existingTombstones.add(entry.id);
        }
      }
    }
    await readBoardState();

    // Atomically advance the manifest CAS record with the next writerGeneration so any
    // concurrent structural edit paused in validation fails manifest CAS cleanly.
    let committed = null;
    for (let attempt = 0; attempt < MAX_GENERATION_CAS_ATTEMPTS; attempt++) {
      const { manifestRow, writerGeneration: currentGen } = await readBoardState();
      const nextGen = Math.max(currentGen + 1, restoreOptions.minGeneration ?? 0);
      const nextPlacements = restoredItems ?? (manifestRow ? manifestRow.value.placements : initialPlacements);
      const result = await manifests.compareAndSet(
        manifestKey,
        manifestRow?.revision ?? null,
        buildManifest(nextPlacements, nextGen),
      );
      if (result.applied) {
        committed = { writerGeneration: nextGen, retiredGeneration: currentGen };
        break;
      }
    }
    if (!committed) throw new Error("Generation changed");

    if (restoredPlacements !== null) {
      for (const entry of restoredPlacements) {
        if (existingTombstones.has(entry.id)) continue;
        await positions.put(boardStorageKey(resolvedBoardId, entry.id), entry.value);
      }
    }
    await generationStore.syncTo(committed.writerGeneration, restoreOptions.reason);
    present.clear();
    return committed;
  };

  sync.boardId = resolvedBoardId;
  sync.storageKey = placementId => boardStorageKey(resolvedBoardId, placementId);
  return sync;
}
