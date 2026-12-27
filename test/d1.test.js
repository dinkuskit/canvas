import { checkRollback } from "./d1-cases.js";
import { RevisionRepository } from "emdash";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Kysely } from "kysely";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { store } from "./helpers/store.js";

// Bridge only the Workers environment import. All statements, including
// migrations, run against the disposable workerd D1 binding.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "cloudflare:workers"
      ? { shortCircuit: true, url: "data:text/javascript,export const env = {}" }
      : next(specifier, context);
  },
});
const { env } = await import("cloudflare:workers");
const { createDialect, createRequestScopedDb } = await import("@emdash-cms/cloudflare/db/d1");
hooks.deregister();

test("local D1", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", d1Databases: ["DB"], cf: false,
  }));
  t.after(() => mf.dispose());
  env.DB = await mf.getD1Database("DB");
  const db = new Kysely({ dialect: createDialect({ binding: "DB" }) });
  const fixture = await store(t, db);
  await t.test("raw binding rolls back the batch on a missed write or interruption", async () => {
    await checkRollback(fixture);
  });

  const { connect, user, page, pages } = fixture;
  const { db: session } = createRequestScopedDb({
    config: { binding: "DB", session: "primary-first" },
    isAuthenticated: true, isWrite: true,
    cookies: {}, url: new URL("https://example.test"),
  });
  t.after(() => session.destroy());
  const phone = connect({ db: session });
  const laptop = connect({ actor: () => ({ ...user, id: "other-editor" }) });
  const history = () => new RevisionRepository(db).findByEntry("pages", page.id);
  const adapter = session.getExecutor().adapter;

  await t.test("request-scoped and raw editors race on the same base", async () => {
    const count = (await history()).length;
    const { base } = await phone.open();
    const a = await phone.review(base, "Phone");
    const b = await laptop.review(base, "Laptop");
    const results = await Promise.allSettled([phone.save(a), laptop.save(b)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.match(results.find(r => r.status === "rejected").reason.message, /Page changed/);
    assert.equal((await history()).length, count + 1);
  });

  await t.test("two devices submitting one review consume it once", async () => {
    const count = (await history()).length;
    const review = await phone.review((await phone.open()).base, "Single use");
    const results = await Promise.allSettled([phone.save(review), connect().save(review)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.deepEqual(await connect().outcome(review.id), results.find(r => r.status === "fulfilled").value);
    assert.equal((await history()).length, count + 1);
  });

  await t.test("native pointer change and superseding review between read and batch", async t => {
    const count = (await history()).length;
    const { base } = await phone.open();
    const a = await phone.review(base, "Review A");
    const batch = adapter.executeAtomicBatch.bind(adapter);
    let b;
    t.mock.method(adapter, "executeAtomicBatch", async queries => {
      b = await connect().review(base, "Review B");
      return batch(queries);
    }, { times: 1 });
    await assert.rejects(phone.save(a), /review changed/);
    assert.equal(await phone.outcome(a.id), null);
    assert.equal((await phone.open()).base, base);
    t.mock.method(adapter, "executeAtomicBatch", async queries => {
      await db.updateTable("ec_pages").set({ draft_revision_id: null }).where("id", "=", page.id).execute();
      return batch(queries);
    }, { times: 1 });
    await assert.rejects(phone.save(b), /Page changed/);
    assert.equal(await phone.outcome(b.id), null);
    assert.equal((await pages.findById("pages", page.id)).draftRevisionId, null);
    assert.equal((await history()).length, count);
  });

  await t.test("recover a committed save after disconnect and a later save", async t => {
    const count = (await history()).length;
    const a = await phone.review((await phone.open()).base, "Spring");
    const batch = adapter.executeAtomicBatch.bind(adapter);
    t.mock.method(adapter, "executeAtomicBatch", async queries => {
      await batch(queries);
      throw new Error("response lost");
    }, { times: 1 });
    await assert.rejects(phone.save(a), /response lost/);
    const first = (await connect().open()).resource;
    await assert.rejects(connect().save(a), /expired or changed/);
    await phone.save(await phone.review((await phone.open()).base, "Summer"));
    assert.deepEqual(await connect().outcome(a.id), first);
    assert.equal((await connect().open(first)).headline, "Spring");
    assert.equal(await laptop.outcome(a.id), null);
    assert.equal((await history()).length, count + 2);
    const current = await pages.findById("pages", page.id);
    assert.equal(current.liveRevisionId, page.liveRevisionId);
    assert.deepEqual(current.data, page.data);
  });

  await t.test("a withdrawn option leaves no revision or receipt", async () => {
    const { resource: design, base, headline: before } = await phone.open();
    const target = { design, base, before, blockKey: "store-home-opener", field: "headline" };
    const choice = { id: "a", label: "Option A", by: "Mira", headline: "Local favorites", target };
    let allowed = true;
    const editor = connect({ db: session, resolveOption: () => allowed ? choice : null });
    const count = (await history()).length;
    const review = await editor.reviewOption(base, choice.id);
    allowed = false;
    await assert.rejects(editor.save(review));
    assert.equal(await editor.outcome(review.id), null);
    assert.equal((await history()).length, count);
    allowed = true;
    const confirmed = await editor.reviewOption(base, choice.id);
    const saved = await editor.save(confirmed);
    assert.deepEqual(await connect().outcome(confirmed.id), saved);
    assert.equal((await history()).length, count + 1);
  });

  await t.test("a mixed layout stages only the keyed StoreHero headline", async () => {
    const revisions = new RevisionRepository(db);
    const current = await pages.findById("pages", page.id);
    const before = await revisions.findById(current.draftRevisionId);
    const hero = { _key: "banner", _type: "store_hero", _version: 1, layout: "compact",
      headline: (await phone.open()).headline, primary_href: "/catalog" };
    before.data.layout.unshift(hero);
    const mixed = await revisions.create({
      collection: "pages", entryId: page.id, data: before.data, authorId: user.id,
    });
    assert.ok(await pages.stageDraftRevision("pages", page.id, mixed.id, current));
    const editor = connect({ db: session, blockKey: hero._key });
    const pending = await editor.review((await editor.open()).base, "One selected hero");
    const other = connect({ blockKey: "store-home-opener" });
    await assert.rejects(other.save(pending), /Page changed/);
    const design = await editor.save(pending);
    assert.deepEqual(await editor.outcome(pending.id), design);
    hero.headline = pending.headline;
    assert.deepEqual((await revisions.findById(design.revision)).data, before.data);
    assert.equal((await pages.findById("pages", page.id)).liveRevisionId, page.liveRevisionId);
  });
});
