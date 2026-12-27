import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { PluginStorageRepository, RevisionRepository } from "emdash";
import { comparison } from "../src/board/session.js";
import { store } from "./helpers/store.js";

const hero = {
  _type: "store_hero", _version: 1, _key: "feature", headline: "Same headline",
  layout: "split", image: { id: "cover", alt: "A field" }, overlay_strength: "medium",
  primary_href: "/browse", facts: [{ label: "Sharing", value: "Optional" }],
};
const sibling = { _type: "home_opener", _version: 1, _key: "first", headline: hero.headline };

async function setup(t) {
  const fixture = await store(t);
  const { db, pages, page } = fixture;
  const revisions = new RevisionRepository(db);
  async function stage(layout, authorId = fixture.user.id) {
    const current = await pages.findById("pages", page.id);
    const revision = await revisions.create({
      collection: "pages", entryId: page.id, data: { ...page.data, layout }, authorId,
    });
    assert.ok(await pages.stageDraftRevision("pages", page.id, revision.id, current));
    return revision;
  }
  return { ...fixture, stage, revisions };
}

test("a host selects one supported, uniquely keyed instance", async t => {
  const { connect, stage } = await setup(t);
  const editor = connect({ blockKey: hero._key });
  for (const layout of [
    [], [hero, hero], [hero, { ...hero, _type: "other" }], [{ ...hero, _version: 2 }],
    [{ ...hero, _key: "" }], [{ ...hero, _type: "other" }], [{ ...hero, headline: 42 }],
  ]) {
    await stage(layout);
    await assert.rejects(editor.open(), /unavailable/);
    await assert.rejects(connect().open(), /unavailable/);
  }
  await stage([hero]);
  assert.equal((await editor.open()).blockKey, hero._key);
  await stage([sibling, hero]);
  await assert.rejects(connect().open(), /unavailable/);
  await assert.rejects(connect({ blockKey: "absent" }).open(), /unavailable/);
  const view = await editor.open();
  assert.equal(view.blockKey, hero._key);
  assert.equal(view.blockType, hero._type);
  assert.equal(view.blockVersion, 1);
  const other = connect({ blockKey: sibling._key });
  assert.equal((await other.open()).blockType, "home_opener");
  await assert.rejects(other.review(view.base, "Wrong block"), /Page changed/);
  const pending = await editor.review(view.base, "Seasonal arrivals");
  await assert.rejects(other.save(pending), /Page changed/);
  await stage([hero, sibling]);
  await assert.rejects(editor.save(pending), /Page changed/);
  assert.equal((await editor.open()).headline, hero.headline);
});

test("omitting blockKey never follows another hero or an ambiguous legacy key", async t => {
  const { connect, stage, home } = await setup(t);
  const original = home.data.layout.find(block => block._key === "store-home-opener");
  for (const layout of [
    [sibling], [hero], [original, original], [original, { ...original, _type: "other" }],
    [{ ...hero, _key: original._key }], [{ ...original, _type: "other" }],
    [{ ...original, _version: 2 }], [{ ...original, headline: 42 }],
  ]) {
    await stage(layout);
    await assert.rejects(connect().open(), /unavailable/);
  }
  await stage([original]);
  for (const blockKey of ["", null, 1, "unavailable", "not valid"]) {
    await assert.rejects(connect({ blockKey }).open(), /unavailable/);
  }
});

test("a legacy host recovers old designs and options but must preview again before saving", async t => {
  const { db, user, page, home, stage, pages, revisions, connect } = await setup(t);
  const blockKey = "store-home-opener";
  const original = home.data.layout.find(block => block._key === blockKey);
  const previous = await stage([sibling, original, hero]);
  const current = await pages.findById("pages", page.id);

  // Persist the pre-selection shapes, independent of the new editor's output.
  const key = JSON.stringify([user.storeId, page.id, user.id]);
  const resource = { v: 1, storeId: user.storeId, owner: "canvas", kind: "design", id: page.id, revision: previous.id };
  const base = JSON.stringify([current.version, current.updatedAt, current.liveRevisionId, current.draftRevisionId]);
  const pending = {
    id: crypto.randomUUID(), storeId: user.storeId, actorId: user.id, entryId: page.id, blockKey, base,
    before: original.headline, headline: "Before the upgrade", expires: Date.now() + 300000,
  };
  const receipt = { id: crypto.randomUUID(), resource };
  const reviews = new PluginStorageRepository(db, "dinkus-canvas", "reviews", []);
  const receipts = new PluginStorageRepository(db, "dinkus-canvas", "receipts", []);
  assert.ok((await reviews.compareAndSet(key, null, { pending, receipt })).applied);
  const savedId = crypto.randomUUID();
  assert.ok((await receipts.compareAndSet(savedId, null, { key, resource })).applied);
  const option = {
    id: "season", by: "Designer", label: "New season", headline: "New arrivals",
    target: { design: resource, base, blockKey, field: "headline", before: original.headline },
  };

  const editor = connect({ resolveOption: () => option });
  const view = await editor.open(resource);
  assert.equal(view.blockKey, blockKey);
  assert.equal(view.base, base);
  assert.deepEqual(view, await connect({ blockKey }).open());
  assert.deepEqual(await editor.outcome(receipt.id), resource);
  assert.deepEqual(await editor.outcome(savedId), resource);
  await assert.rejects(editor.save(pending), /Page changed/);
  assert.equal(await editor.outcome(pending.id), null);
  assert.deepEqual(await pages.findById("pages", page.id), current);

  const fresh = await editor.reviewOption(base, option.id);
  const saved = await editor.save(fresh);
  const expected = structuredClone(previous.data);
  expected.layout[1].headline = option.headline;
  assert.deepEqual((await revisions.findById(saved.revision)).data, expected);
  assert.deepEqual(await connect().outcome(savedId), resource);
  const prior = await connect().open(resource);
  assert.equal(prior.historical, true);
  assert.equal(prior.headline, original.headline);
  assert.equal((await pages.findById("pages", page.id)).liveRevisionId, page.liveRevisionId);
});

test("board and reviewed options bind the type, version and exact field even with a legacy key", async t => {
  const { db, user, stage, connect } = await setup(t);
  const blockKey = "store-home-opener";
  await stage([sibling, { ...hero, _key: blockKey }]);
  const editor = connect({ blockKey, resolveOption: () => choice });
  const { resource, base, headline } = await editor.open();
  const target = { design: resource, base, before: headline, blockKey, blockType: "store_hero",
    blockVersion: 1, field: "headline" };
  const choice = { id: "a", by: "Mira", label: "A", headline: "New arrivals", target };
  const pair = { block: blockKey, resource, base, options: [choice, { ...choice, id: "b" }] };
  const sync = () => comparison({ db, pair })(() => user);
  assert.equal((await sync()).cards.length, 2);
  const room = connect({ blockKey, coEditing: true, resolveOption: () => choice });
  const preview = await room.reviewOption(base, choice.id);
  assert.equal(preview.proposalOnly, true);
  await assert.rejects(editor.save(preview), /native editor/);
  const pending = await editor.reviewOption(base, choice.id);
  const { blockType, blockVersion, ...legacy } = target;
  for (const changed of [legacy, { ...target, blockType: "home_opener" },
    { ...target, blockVersion: 2 }, { ...target, field: "deck" }, { ...target, blockKey: sibling._key }]) {
    choice.target = changed;
    await assert.rejects(sync(), /Invalid comparison/);
    await assert.rejects(editor.reviewOption(base, choice.id), /Option changed/);
    await assert.rejects(editor.save(pending), /Option changed/);
  }
  choice.target = target;
  const saved = await editor.save(pending);
  assert.equal((await editor.open(saved)).headline, choice.headline);
});

test("a manual mobile edit changes only the marked StoreHero headline after a reorder", async t => {
  const { stage, connect, page, pages, revisions } = await setup(t);
  await stage([hero, sibling]);
  const revision = await stage([sibling, hero]);
  const port = () => connect({ blockKey: hero._key });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, offline: true });
  tab.setDefaultTimeout(5000);
  for (const op of ["open", "review", "save", "outcome"]) {
    await tab.exposeFunction("canvas_" + op, (...args) => port()[op](...args));
  }
  const tag = '<h2 data-canvas-field="headline">Same headline</h2>';
  await tab.setContent(`<meta name="viewport" content="width=device-width"><main data-canvas>
    <section data-canvas-block="first">${tag}</section>
    <section data-canvas-block="feature"><div>${tag}</div></section></main>`);
  await tab.addStyleTag({ path: "src/editor.css" });
  await tab.addScriptTag({ type: "module", content: await readFile("src/editor.js", "utf8") + `
    window.mount = mountEditor;
    await mountEditor(document.querySelector("main"), {
      open: canvas_open, review: canvas_review, save: canvas_save, outcome: canvas_outcome
    });` });
  await tab.locator('[data-canvas-block="feature"] .canvas-headline').tap();
  await tab.getByLabel("Headline", { exact: true }).fill("Updated on mobile");
  await tab.getByRole("button", { name: "Preview" }).tap();
  await tab.getByRole("button", { name: "Save draft" }).waitFor();
  assert.equal(await tab.locator('[data-canvas-block="first"]').textContent(), hero.headline);
  assert.equal((await port().open()).resource.revision, revision.id);
  await tab.screenshot({ path: "runs/selected-hero.png" });
  await tab.getByRole("button", { name: "Save draft" }).tap();
  await tab.getByText(/Draft saved/).waitFor();
  const saved = await port().open();
  const expected = structuredClone(revision.data);
  expected.layout[1].headline = "Updated on mobile";
  assert.deepEqual((await revisions.findById(saved.resource.revision)).data, expected);
  assert.equal((await pages.findById("pages", page.id)).liveRevisionId, page.liveRevisionId);

  const rejected = await tab.evaluate(async tag => {
    const cases = [tag + tag, '<h1>Unmarked</h1>', '<p data-canvas-field="headline"></p>',
      '<section data-canvas-block="first">' + tag + '</section>'];
    return Promise.all(cases.map(async html => {
      const root = document.createElement("main");
      root.innerHTML = '<section data-canvas-block="feature">' + html + '</section>';
      return window.mount(root, { open: canvas_open }).catch(error => error.message);
    }));
  }, tag);
  assert.deepEqual(rejected, Array(4).fill("Expected one hero headline"));
});

test("reconnecting to a room-enabled page preserves the other editor's reordered draft", async t => {
  const { db, user, stage, connect, page, pages, revisions } = await setup(t);
  const first = await stage([hero, sibling]);
  const blockKey = hero._key;
  const mira = () => allowed ? { ...user, name: "Mira" } : null;
  const jon = () => ({ ...user, name: "Jon", id: "other-editor" });
  let allowed = true;
  const room = actor => connect({ blockKey, coEditing: true, actor, resolveOption: () => options[1] });
  const { resource, base } = await room(mira).open();
  assert.deepEqual(await room(jon).open(), await room(mira).open());
  const target = { design: resource, base, before: hero.headline, blockKey,
    blockType: hero._type, blockVersion: 1, field: "headline" };
  const options = [
    { id: "mine", label: "A", by: "Mira", headline: "Open today", target },
    { id: "idea", label: "B", by: "Pi fixture", headline: "Weekend favorites", target },
  ];
  let time = 0;
  const pair = { resource, base, options, block: blockKey };
  const sync = comparison({ db, pair, now: () => time });
  assert.equal((await sync(mira)).current, true);
  assert.deepEqual((await sync(jon)).people.sort(), ["Jon", "Mira"]);
  const preview = await room(mira).reviewOption(base, "idea");
  assert.equal(preview.proposalOnly, true);

  // Mira stops polling. Jon stages the CMS revision through EmDash, outside Canvas.
  time += 6000;
  assert.deepEqual((await sync(jon)).people, ["Jon"]);
  const change = { ...hero, headline: "Jon's edit" };
  const newer = await stage([sibling, change], jon().id);
  const reconnected = await sync(mira);
  assert.equal(reconnected.current, false);
  assert.equal(reconnected.original, hero.headline);
  assert.equal((await room(mira).open()).headline, change.headline);
  await assert.rejects(room(mira).reviewOption(base, "idea"), /Page changed/);
  await assert.rejects(room(mira).save(preview), /native editor/);
  await assert.rejects(connect({ blockKey }).save(preview), /Page changed/);
  const card = reconnected.cards.find(c => c.id === "idea");
  const remove = { id: card.id, version: card.version, remove: true };
  assert.equal((await sync(mira, remove)).cards.length, 1);
  assert.equal((await sync(jon)).cards.length, 1);
  assert.equal(options[1].headline, "Weekend favorites");
  assert.deepEqual((await revisions.findById(first.id)).data.layout, [hero, sibling]);
  allowed = false;
  await assert.rejects(sync(mira), /Access denied/);
  await assert.rejects(room(mira).open(resource), /Access denied/);
  const current = await pages.findById("pages", page.id);
  assert.equal(current.draftRevisionId, newer.id);
  assert.deepEqual((await revisions.findById(newer.id)).data.layout, [sibling, change]);
  assert.equal(current.liveRevisionId, page.liveRevisionId);
  assert.deepEqual(current.data, page.data);
});
