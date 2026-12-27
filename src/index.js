import { ContentRepository, PluginStorageRepository, RevisionRepository } from "emdash";
import { hasPermission } from "@emdash-cms/auth";

const blockKey = "store-home-opener";
const collection = "pages";
const ttl = 5 * 60 * 1000;

function check(condition, message = "Design unavailable") {
  if (!condition) throw new Error(message);
}

function opener(data) {
  const matches = data.layout?.filter(block => block._key === blockKey);
  check(matches?.length === 1 && matches[0]._type === "home_opener" && matches[0]._version === 1);
  check(typeof matches[0].headline === "string");
  return matches[0];
}

function bound(review, saved) {
  return saved && Object.keys(saved).every(k => saved[k] === review[k]) &&
    Object.keys(saved).length === Object.keys(review).length;
}

// Construct per request. The merchant's host binds the store, Home entry
// and authenticated actor. Never accept these dependencies from a client.
export function canvas({ db, storeId, entryId, actor, now = Date.now }) {
  check([storeId, entryId].every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)));
  const design = { v: 1, storeId, owner: "canvas", kind: "design", id: entryId };

  async function authorized(trx) {
    const user = await actor(trx);
    check(user?.id && user.storeId === storeId && hasPermission(user, "content:read_drafts") &&
      hasPermission(user, "content:edit_any"), "Access denied");
    const storage = new PluginStorageRepository(trx, "dinkus-canvas", "reviews", []);
    const key = JSON.stringify([storeId, entryId, user.id]);
    return { actorId: user.id, storage, key };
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
    const block = opener(revision.data);
    const view = {
      resource: { ...design, revision: revision.id },
      base: revision.id !== current ? null : JSON.stringify([page.version, page.updatedAt, page.liveRevisionId, page.draftRevisionId]),
      headline: block.headline,
      historical: revision.id !== current,
      draft: revision.id === page.draftRevisionId,
    };
    return { pages, revisions, page, revision, block, view };
  }

  return {
    async open(ref) {
      await authorized(db);
      return (await load(db, ref)).view;
    },

    async review(base, headline) {
      const { actorId, storage, key } = await authorized(db);
      const { view } = await load(db);
      check(view.base === base, "Page changed. Reopen the design.");
      check(typeof headline === "string" && headline.trim() && headline.length <= 160 &&
        headline !== view.headline, "Enter a new headline of up to 160 characters.");
      const pending = {
        id: crypto.randomUUID(), storeId, actorId, entryId, blockKey, base,
        before: view.headline, headline, expires: now() + ttl,
      };
      const row = await storage.getVersioned(key);
      const result = await storage.compareAndSet(key, row?.revision ?? null, {
        pending, receipt: row?.value.receipt ?? null,
      });
      check(result.applied, "Review changed. Try again.");
      return pending;
    },

    async save(review) {
      return db.transaction().execute(async trx => {
        const { actorId, storage, key } = await authorized(trx);
        const row = await storage.getVersioned(key);
        const pending = row?.value.pending;
        check(bound(review, pending) && pending.expires > now(), "Review expired or changed");
        const { pages, revisions, page, revision, block, view } = await load(trx);
        check(view.base === pending.base && view.headline === pending.before, "Page changed. Reopen the design.");
        block.headline = pending.headline;
        const draft = await revisions.create({ collection, entryId, data: revision.data, authorId: actorId });
        // Compare the exact version, updated time, live and draft pointers in EmDash.
        check(await pages.stageDraftRevision(collection, entryId, draft.id, page), "Page changed");
        const receipt = { id: pending.id, resource: { ...design, revision: draft.id } };
        check((await storage.compareAndSet(key, row.revision, { receipt })).applied, "Review changed");
        return receipt.resource;
      });
    },

    // Resolve a lost save response before offering any further action.
    async outcome(id) {
      const { storage, key } = await authorized(db);
      const receipt = (await storage.get(key))?.receipt;
      if (!receipt || receipt.id !== id) return null;
      return (await load(db, receipt.resource)).view.resource;
    },
  };
}
