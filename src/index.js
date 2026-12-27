import { commitDraft } from "./draft-commit.js";
import { bound, isLegacy, matchesTarget } from "./hero.js";
import { ContentRepository, PluginStorageRepository, RevisionRepository } from "emdash";
import { hasRoomNotifier } from "emdash/internal/co-editing/notifications";
import { hasPermission } from "@emdash-cms/auth";

const collection = "pages";
const ttl = 5 * 60 * 1000;

function check(condition, message = "Design unavailable") {
  if (!condition) throw new Error(message);
}

function hero(data, blockKey) {
  check(Array.isArray(data.layout));
  const supported = block => block?._version === 1 &&
    (block._type === "home_opener" || block._type === "store_hero");
  // A host can omit the key only on pages with a single supported hero.
  if (blockKey === undefined) {
    const candidates = data.layout.filter(supported);
    check(candidates.length === 1);
    blockKey = candidates[0]._key;
  }
  check(typeof blockKey === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(blockKey));
  const matches = data.layout.filter(block => block?._key === blockKey);
  check(matches.length === 1 && supported(matches[0]) && typeof matches[0].headline === "string");
  return matches[0];
}

// Construct per request. The merchant's host binds the store, Home entry
// and authenticated actor. Never accept these dependencies from a client.
export function canvas({ db, storeId, entryId, actor, coEditing, blockKey, resolveOption, now = Date.now }) {
  check([storeId, entryId].every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)));
  const design = { v: 1, storeId, owner: "canvas", kind: "design", id: entryId };

  async function authorized(trx) {
    const user = await actor(trx);
    check(typeof user?.id === "string" && user.id && user.storeId === storeId && hasPermission(user, "content:read_drafts") &&
      hasPermission(user, "content:edit_any"), "Access denied");
    const storage = new PluginStorageRepository(trx, "dinkus-canvas", "reviews", []);
    const key = JSON.stringify([storeId, entryId, user.id]);
    return { actorId: user.id, role: user.role, storage, key };
  }

  async function load(trx, ref) {
    const pages = new ContentRepository(trx);
    const revisions = new RevisionRepository(trx);
    const page = await pages.findById(collection, entryId);
    check(page?.slug === "home" && page.status === "published" && page.liveRevisionId && !page.scheduledAt);
    const current = page.draftRevisionId ?? page.liveRevisionId;
    if (ref !== undefined) {
      check(ref && Object.entries(design).every(([k, v]) => ref[k] === v) &&
        typeof ref.revision === "string" && ref.revision.length > 0 && Object.keys(ref).length === 6);
    }
    const revision = await revisions.findById(ref?.revision ?? current);
    check(revision?.collection === collection && revision.entryId === entryId);
    const block = hero(revision.data, blockKey);
    const identity = { blockKey: block._key, blockType: block._type, blockVersion: block._version };
    // Preserve old proposal bases for the original opener. A review based
    // on another instance on the very same page must also be stale.
    const base = [page.version, page.updatedAt, page.liveRevisionId, page.draftRevisionId];
    if (!isLegacy(identity)) base.push(block._key, block._type, block._version);
    const view = {
      resource: { ...design, revision: revision.id },
      base: revision.id !== current ? null : JSON.stringify(base),
      ...identity,
      headline: block.headline,
      historical: revision.id !== current,
      draft: revision.id === page.draftRevisionId,
    };
    return { page, revision, block, view };
  }

  const standalone = () => coEditing === false && !hasRoomNotifier();

  // The host resolves an immutable option under the current project and
  // proposal permissions. Never accept its headline or target from the card.
  async function resolve(id, view) {
    check(typeof resolveOption === "function" && typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
    const choice = await resolveOption(id);
    check(choice?.id === id);
    const { by, label, target, headline } = choice;
    check([by, label].every(text => typeof text === "string" && text.trim() && text.length <= 160));
    check(matchesTarget(target, view), "Option changed. Reopen the board.");
    return { option: { id, by, label }, headline };
  }

  async function prepare(base, headline, id) {
    const { actorId, storage, key } = await authorized(db);
    const { view } = await load(db);
    check(view.base === base, "Page changed. Reopen the design.");
    let option;
    if (id !== undefined) {
      const choice = await resolve(id, view);
      option = choice.option;
      headline = choice.headline;
    }
    check(typeof headline === "string" && headline.trim() && headline.length <= 160 &&
      headline !== view.headline, "Enter a new headline of up to 160 characters.");
    const pending = {
      id: crypto.randomUUID(), storeId, actorId, entryId, base,
      blockKey: view.blockKey, blockType: view.blockType, blockVersion: view.blockVersion, field: "headline",
      before: view.headline, headline, expires: now() + ttl,
      ...(option && { option }),
      ...(!standalone() && { proposalOnly: true }),
    };
    const row = await storage.getVersioned(key);
    const result = await storage.compareAndSet(key, row?.revision ?? null, {
      pending, receipt: row?.value.receipt ?? null,
    });
    check(result.applied, "Review changed. Try again.");
    return pending;
  }

  return {
    async open(ref) {
      await authorized(db);
      return (await load(db, ref)).view;
    },

    review(base, headline) {
      return prepare(base, headline);
    },

    reviewOption(base, id) {
      return prepare(base, undefined, id);
    },

    async save(review) {
      const { actorId, role, storage, key } = await authorized(db);
      // A native room may accept pending edits after a standalone save.
      // Checking isOpen() cannot exclude a concurrent join.
      check(standalone(), "Use the native editor while co-editing is available.");
      const row = await storage.getVersioned(key);
      const pending = row?.value.pending;
      check(bound(review, pending) && pending.actorId === actorId && pending.storeId === storeId &&
        pending.entryId === entryId, "Review expired or changed");
      const { page, revision, block, view } = await load(db);
      check(pending.blockKey === view.blockKey && pending.blockType === view.blockType &&
        pending.blockVersion === view.blockVersion && pending.field === "headline" &&
        view.base === pending.base && view.headline === pending.before, "Page changed. Reopen the design.");
      if (pending.option) {
        const choice = await resolve(pending.option.id, view);
        check(bound(choice.option, pending.option) && choice.headline === pending.headline,
          "Option changed. Reopen the board.");
      }
      check(!pending.proposalOnly && standalone(), "Use the native editor while co-editing is available.");
      check(pending.expires > now(), "Review expired or changed");
      block.headline = pending.headline;
      return commitDraft(db, { page, data: revision.data, role, key, row, design });
    },

    // Resolve a lost save response before offering any further action.
    async outcome(id) {
      const { storage, key } = await authorized(db);
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return null;
      const receipts = new PluginStorageRepository(db, "dinkus-canvas", "receipts", []);
      const saved = await receipts.get(id);
      if (saved) return saved.key === key ? (await load(db, saved.resource)).view.resource : null;
      // Compatibility with reviews saved before per-review receipts.
      const receipt = (await storage.get(key))?.receipt;
      if (!receipt || receipt.id !== id) return null;
      return (await load(db, receipt.resource)).view.resource;
    },
  };
}
