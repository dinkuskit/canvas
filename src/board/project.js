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

function previewFor(previews, item) {
  if (!previews || typeof previews !== "object") return undefined;
  const candidates = [item.previewKey, item.placementId, item.id, item.designId].filter(k => typeof k === "string");
  for (const key of candidates) {
    if (Object.hasOwn(previews, key) && typeof previews[key] === "string" && previews[key].trim()) {
      return previews[key];
    }
  }
  return undefined;
}

function snapshot({ resource, block, base, field, boardId, options }, previews) {
  if (!Array.isArray(options)) throw new Error("Invalid comparison");
  const documentEntries = [];
  const choices = options.map(item => {
    const { id, headline, value, text, label, by, target, placementId, designId, revisionId, page, route, group, kind, forkedFrom } = item;
    const html = previewFor(previews, item);
    if (![by, label].every(s => typeof s === "string" && s.trim() && s.length <= 160) ||
        typeof html !== "string" || !html.trim()) throw new Error("Missing preview");
    const choice = { id, ...(headline !== undefined && { headline }), label, by };
    if (value !== undefined) choice.value = value;
    if (text !== undefined) choice.text = text;
    if (placementId !== undefined) choice.placementId = placementId;
    if (designId !== undefined) choice.designId = designId;
    if (revisionId !== undefined) choice.revisionId = revisionId;
    if (page !== undefined) choice.page = page;
    if (route !== undefined) choice.route = route;
    if (group !== undefined) choice.group = group;
    if (kind !== undefined) choice.kind = kind;
    if (forkedFrom !== undefined) choice.forkedFrom = forkedFrom;
    if (target !== undefined) {
      const { design, base, before, blockKey, blockType, blockVersion, field } = target;
      choice.target = {
        design, base, before, blockKey, field,
        ...(Object.hasOwn(target, "blockType") && { blockType }),
        ...(Object.hasOwn(target, "blockVersion") && { blockVersion }),
      };
    }
    documentEntries.push([choice.placementId ?? choice.id, html]);
    return choice;
  });
  return {
    v: 1,
    pair: {
      resource,
      block,
      base,
      ...(field !== undefined && { field }),
      ...(boardId !== undefined && { boardId }),
      options: choices,
    },
    documents: Object.fromEntries(documentEntries),
  };
}

// One immutable comparison per project and exact Design. The host binds
// both, provides a request-scoped Workspace and verifies access to all
// options and project editing on every request.
export function projectComparison({ db, projectId, resource, workspace, member, boardId }) {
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
    const sync = comparison({ db, pair: data.pair, projectId, boardId });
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

  let activeBoard;
  async function resolve(request) {
    await workspace(request).open(projectId, ref);
    if (!activeBoard) {
      const { data: { pair, documents } } = await read();
      activeBoard ??= {
        sync: comparison({ db, pair, projectId, boardId }),
        member: req => editor(req, pair),
        preview: card => {
          const id = typeof card === "string" ? card : (card.placementId ?? card.id);
          const doc = Object.hasOwn(documents, id)
            ? documents[id]
            : (card?.optionId && Object.hasOwn(documents, card.optionId) ? documents[card.optionId] : documents[card?.id]);
          if (typeof doc !== "string" || !doc.trim()) throw new Error("Comparison unavailable");
          return policy + doc.replace(/^<!doctype html>/i, "");
        },
      };
    }
    return activeBoard;
  }

  async function restore(request, restoreOptions = {}) {
    const active = await resolve(request);
    return active.sync.restore(conn => active.member(request, conn), restoreOptions);
  }

  return { save, resolve, option, restore };
}
