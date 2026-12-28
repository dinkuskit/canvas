import { PluginStorageRepository } from "emdash";
import { canvas } from "../index.js";
import { bound, fieldLimit, isLegacy, matchesTarget, optionText } from "../hero.js";
import { comparison } from "./session.js";

// Only trusted host renders. The inert, sandboxed preview has no network
// dependencies after a restart. Keep all page data and proposal records out.
const policy = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'">`;

async function checksum(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (bytes.length > 1000000) throw new Error("Comparison too large");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

function snapshot({ resource, block, base, field, options }, previews) {
  const choices = options.map(({ id, headline, value, text, label, by, target }) => {
    if (![by, label].every(s => typeof s === "string" && s.trim() && s.length <= 160) ||
        typeof previews[id] !== "string" || !previews[id].trim()) throw new Error("Missing preview");
    const choice = { id, ...(headline !== undefined && { headline }), label, by };
    if (value !== undefined) choice.value = value;
    if (text !== undefined) choice.text = text;
    if (target !== undefined) {
      const { design, base, before, blockKey, blockType, blockVersion, field } = target;
      choice.target = {
        design, base, before, blockKey, field,
        ...(Object.hasOwn(target, "blockType") && { blockType }),
        ...(Object.hasOwn(target, "blockVersion") && { blockVersion }),
      };
    }
    return choice;
  });
  const documents = Object.fromEntries(choices.map(({ id }) => [id, previews[id]]));
  return { v: 1, pair: { resource, block, base, ...(field !== undefined && { field }), options: choices }, documents };
}

// One immutable comparison per project and exact Design. The host binds
// both, provides a request-scoped Workspace and verifies access to both
// options and project editing on every request.
export function projectComparison({ db, projectId, resource, workspace, member }) {
  const ref = structuredClone(resource);
  const key = JSON.stringify([ref.storeId, projectId, ref.id, ref.revision]);
  const storage = new PluginStorageRepository(db, "dinkus-canvas", "comparisons", []);
  const editor = (request, pair) => member(request, db, projectId, pair.options.map(o => o.id));

  async function read(required = true) {
    const saved = await storage.get(key);
    if (!required && saved === null) return null;
    if (saved?.data?.v !== 1 || !bound(ref, saved.data.pair.resource) ||
        saved.checksum !== await checksum([key, saved.data])) throw new Error("Comparison unavailable");
    return saved;
  }

  async function save(request, pair, previews) {
    if (!bound(ref, pair.resource)) throw new Error("Design changed");
    const data = structuredClone(snapshot(pair, previews));
    const digest = await checksum([key, data]);
    const sync = comparison({ db, pair: data.pair, projectId });
    const check = async () => {
      if (!(await sync(() => editor(request, data.pair))).current) throw new Error("Design changed");
    };
    await check();
    const existing = await read(false);
    if (existing && existing.checksum !== digest) throw new Error("Comparison changed");
    // A plain Design link is valid on its own. An interrupted add can be
    // retried. Never create a board before Workspace allows the edit.
    const projects = workspace(request);
    await projects.add(projectId, ref);
    await projects.open(projectId, ref);
    await check();
    if (!existing) await storage.compareAndSet(key, null, { data, checksum: digest });
    if ((await read()).checksum !== digest) throw new Error("Comparison changed");
    return projects.open(projectId, ref);
  }

  async function option(request, id) {
    await workspace(request).open(projectId, ref);
    const { data: { pair } } = await read();
    const user = await editor(request, pair);
    if (!user?.id || user.storeId !== ref.storeId) throw new Error("Access denied");
    const view = await canvas({
      db, storeId: ref.storeId, entryId: ref.id, blockKey: pair.block,
      field: pair.field, actor: () => user,
    }).open(ref);
    if (typeof id !== "string" || !/^[a-z0-9-]{1,64}$/.test(id)) return null;
    const choice = pair.options.find(item => item.id === id);
    if (!choice) return null;
    const text = optionText(choice);
    const limit = fieldLimit(view.blockType, view.field);
    if (typeof text !== "string" || !text.trim() || text.length > limit) {
      throw new Error("Comparison unavailable");
    }
    const pinned = { ...view, base: pair.base };
    if ((choice.target !== undefined || !isLegacy(view)) && !matchesTarget(choice.target, pinned)) {
      throw new Error("Comparison unavailable");
    }
    return structuredClone(choice);
  }

  let board;
  async function resolve(request) {
    await workspace(request).open(projectId, ref);
    if (!board) {
      const { data: { pair, documents } } = await read();
      board ??= {
        sync: comparison({ db, pair, projectId }),
        member: req => editor(req, pair),
        preview: id => policy + documents[id].replace(/^<!doctype html>/i, ""),
      };
    }
    return board;
  }
  return { save, resolve, option };
}
