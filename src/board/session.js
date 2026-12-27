import { PluginStorageRepository } from "emdash";
import { canvas } from "../index.js";
import { fieldLimit, isLegacy, matchesTarget, optionText } from "../hero.js";

// Experimental, one coordinator per comparison. The host supplies immutable,
// merchant-owned alternatives and resolves current board membership from the
// session on every call. Entry access is independently checked by Canvas.
export function comparison({ db, pair, projectId, now = Date.now }) {
  const { resource, base, block: blockKey, field: pairField, options } = structuredClone(pair);
  const { storeId, id: entryId, revision } = resource;
  const ids = options.map(option => option.id);
  const boardField = pairField;
  if (typeof base !== "string" || !base || options.length !== 2 || new Set(ids).size !== 2 ||
      options.some(o => {
        const text = optionText(o);
        return typeof o.id !== "string" || !/^[a-z0-9-]{1,64}$/.test(o.id) || typeof text !== "string" ||
          !text.trim() || text.length > 320;
      })) throw new Error("Invalid comparison");
  const positions = new PluginStorageRepository(db, "dinkus-canvas", "placements", []);
  const present = new Map();

  return async function sync(member, change) {
    const user = await member(db);
    if (!user?.id || user.storeId !== storeId) throw new Error("Access denied");
    const editor = canvas({ db, storeId, entryId, blockKey, field: boardField, actor: () => user });
    const view = await editor.open(resource);
    const limit = fieldLimit(view.blockType, view.field);
    if (options.some(o => optionText(o).length > limit)) throw new Error("Invalid comparison");
    const placement = [storeId, entryId, revision];
    if (!isLegacy(view)) {
      placement.push(view.blockKey);
      if (pairField !== undefined || view.field !== "headline") placement.push(view.field);
    }
    if (projectId !== undefined) placement.unshift("project", projectId);
    // Pinned comparisons remain readable even when a newer draft exists.
    const pinned = { ...view, base };
    for (const { target } of options) {
      if (target === undefined && isLegacy(view)) continue;
      if (!matchesTarget(target, pinned)) throw new Error("Invalid comparison");
    }
    const cards = [];
    let conflict = false;
    if (change && !ids.includes(change.id)) throw new Error("Unknown placement");
    for (const [index, option] of options.entries()) {
      const key = JSON.stringify([...placement, ...ids, option.id]);
      let row = await positions.getVersioned(key);
      if (change && option.id === change.id) {
        const { x, y, version, remove } = change;
        if (remove !== true && ![x, y].every(v => Number.isFinite(v) && Math.abs(v) <= 1e6)) {
          throw new Error("Invalid position");
        }
        const point = remove === true ? { removed: true } : { x, y };
        conflict = row?.value.removed || version !== (row?.revision ?? null) ||
          !(await positions.compareAndSet(key, version, point)).applied;
        row = await positions.getVersioned(key);
      }
      if (!row?.value.removed) {
        cards.push({ ...option, ...(row?.value ?? { x: index * 520, y: 0 }), version: row?.revision ?? null });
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
