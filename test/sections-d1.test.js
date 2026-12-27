import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Kysely } from "kysely";
import { PluginStorageRepository, RevisionRepository } from "emdash";
import { canvas } from "../src/index.js";
import { projectBoard } from "../src/board/host.js";
import { comparison } from "../src/board/session.js";
import { store } from "./helpers/store.js";
import { projects } from "./board/projects.js";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "cloudflare:workers"
      ? { shortCircuit: true, url: "data:text/javascript,export const env = {}" }
      : next(specifier, context);
  },
});
const { env } = await import("cloudflare:workers");
const { createDialect } = await import("@emdash-cms/cloudflare/db/d1");
hooks.deregister();

function mixedLayout() {
  return [
    {
      _type: "store_hero",
      _version: 1,
      _key: "hero-main",
      eyebrow: "New season",
      headline: "Built for daily use",
      deck: "Durable essentials designed to travel lightly from studio to trail.",
    },
    {
      _type: "spec_table",
      _version: 1,
      _key: "product-specs",
      heading: "Dimensions and care",
    },
  ];
}

test("projectBoard saves and reopens deck (>160 chars) and heading comparisons with isolated placement keys on D1", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", d1Databases: ["DB"], cf: false,
  }));
  t.after(() => mf.dispose());
  env.DB = await mf.getD1Database("DB");
  const db = new Kysely({ dialect: createDialect({ binding: "DB" }) });
  const { pages, page, user } = await store(t, db);
  const revisions = new RevisionRepository(db);
  const nextData = { ...page.data, layout: mixedLayout() };
  await pages.update("pages", page.id, { data: nextData });
  const initialRev = await revisions.create({
    collection: "pages",
    entryId: page.id,
    data: nextData,
    authorId: user.id,
  });
  await db.updateTable("ec_pages")
    .set({ live_revision_id: initialRev.id, draft_revision_id: null, version: page.version + 1 })
    .where("id", "=", page.id)
    .execute();
  const make = (overrides = {}) => canvas({
    db, storeId: "demo", entryId: page.id, coEditing: false, actor: () => user, ...overrides,
  });

  const ws = projects(db, () => true, async ref => !!await make({ blockKey: "hero-main", field: "deck" }).open(ref));
  const projectId = await ws.create("Homepage sections");
  const deckView = await make({ blockKey: "hero-main", field: "deck" }).open();
  const deckA = "Thoughtfully built essentials for everyday routines and weekend trips. ".repeat(3).trim();
  const deckB = "Lightweight gear tested across shifting seasons and long commutes. ".repeat(3).trim();
  assert.ok(deckA.length > 160 && deckB.length > 160);
  const targetFor = v => ({
    design: v.resource, base: v.base, blockKey: v.blockKey, blockType: v.blockType,
    blockVersion: v.blockVersion, field: v.field, before: v.value,
  });
  const deckPair = {
    resource: deckView.resource,
    base: deckView.base,
    block: "hero-main",
    field: "deck",
    options: [
      { id: "deck-a", by: "Mira", label: "Travel angle", value: deckA, target: targetFor(deckView) },
      { id: "deck-b", by: "Jon", label: "Commute angle", text: deckB, target: targetFor(deckView) },
    ],
  };
  const previews = { "deck-a": `<p>${deckA}</p>`, "deck-b": `<p>${deckB}</p>` };
  const origin = "https://board.example";
  const req = change => new Request(origin, {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ includePreviews: true, change }),
  });
  const board = projectBoard({
    origin, db, projectId, resource: deckView.resource,
    workspace: () => ws,
    member: () => ({ ...user, name: "Mira" }),
  });
  await board.save(req(), deckPair, previews);
  const openedDeck = await (await projectBoard({
    origin, db, projectId, resource: deckView.resource,
    workspace: () => ws,
    member: () => ({ ...user, name: "Mira" }),
  }).handle(req())).json();
  assert.equal(openedDeck.original, deckView.value);
  assert.equal(openedDeck.cards.length, 2);
  assert.ok(openedDeck.cards[0].preview.includes(deckA));
  assert.ok(openedDeck.cards[1].preview.includes(deckB));
  assert.equal(openedDeck.cards[0].value, undefined);

  // Field-level length limit enforced on comparison sync (eyebrow max 80 chars).
  const eyebrowView = await make({ blockKey: "hero-main", field: "eyebrow" }).open();
  const badEyebrowPair = {
    resource: eyebrowView.resource,
    base: eyebrowView.base,
    block: "hero-main",
    field: "eyebrow",
    options: [
      { id: "eye-a", by: "Mira", label: "Too long", value: "x".repeat(81), target: targetFor(eyebrowView) },
      { id: "eye-b", by: "Jon", label: "Valid", value: "Seasonal", target: targetFor(eyebrowView) },
    ],
  };
  const badSync = comparison({ db, pair: badEyebrowPair });
  await assert.rejects(badSync(() => user), /Invalid comparison/);

  // Placement keys for hero-main eyebrow and deck are independent.
  const eyebrowPair = {
    ...badEyebrowPair,
    options: [
      { id: "opt-1", by: "Mira", label: "A", value: "New", target: targetFor(eyebrowView) },
      { id: "opt-2", by: "Jon", label: "B", value: "Fresh", target: targetFor(eyebrowView) },
    ],
  };
  const deckPairSameIds = {
    ...deckPair,
    options: [
      { id: "opt-1", by: "Mira", label: "A", value: deckA, target: targetFor(deckView) },
      { id: "opt-2", by: "Jon", label: "B", value: deckB, target: targetFor(deckView) },
    ],
  };
  const eyeSync = comparison({ db, pair: eyebrowPair });
  const deckSync = comparison({ db, pair: deckPairSameIds });
  await eyeSync(() => ({ ...user, name: "Mira" }), { id: "opt-1", version: null, x: 42, y: 11 });
  const deckCards = (await deckSync(() => ({ ...user, name: "Mira" }))).cards;
  assert.equal(deckCards[0].x, 0);
  assert.equal(deckCards[0].y, 0);

  // Confirm editing a section heading through canvas works end-to-end on D1.
  const specPort = make({ blockKey: "product-specs" });
  const specView = await specPort.open();
  await specPort.save(await specPort.review(specView.base, "Care and dimensions"));
  assert.equal((await specPort.open()).value, "Care and dimensions");

  // Backward compatibility 1: pre-upgrade headline snapshot checksum ({ id, headline, label, by })
  // matches identical retry through projectBoard.save on D1.
  const heroView = await make({ blockKey: "hero-main" }).open();
  const legacyProjectId = await ws.create("Pre-upgrade headline retry");
  const legacyKey = JSON.stringify(["demo", legacyProjectId, page.id, heroView.resource.revision]);
  const legacyTargetFor = v => ({
    design: v.resource, base: v.base, before: v.value, blockKey: v.blockKey,
    field: v.field, blockType: v.blockType, blockVersion: v.blockVersion,
  });
  const legacyPair = {
    resource: heroView.resource,
    block: "hero-main",
    base: heroView.base,
    options: [
      { id: "opt-a", headline: "Headline A", label: "A", by: "Mira", target: legacyTargetFor(heroView) },
      { id: "opt-b", headline: "Headline B", label: "B", by: "Jon", target: legacyTargetFor(heroView) },
    ],
  };
  const legacyDocs = { "opt-a": "<h1>Headline A</h1>", "opt-b": "<h1>Headline B</h1>" };
  const legacyData = { v: 1, pair: legacyPair, documents: legacyDocs };
  const digestBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([legacyKey, legacyData])));
  const legacyChecksum = btoa(String.fromCharCode(...new Uint8Array(digestBytes)));
  const comparisons = new PluginStorageRepository(db, "dinkus-canvas", "comparisons", []);
  await comparisons.put(legacyKey, { data: legacyData, checksum: legacyChecksum });
  const legacyBoard = projectBoard({
    origin, db, projectId: legacyProjectId, resource: heroView.resource,
    workspace: () => ws,
    member: () => ({ ...user, name: "Mira" }),
  });
  await legacyBoard.save(req(), legacyPair, legacyDocs);
  assert.equal((await comparisons.get(legacyKey)).checksum, legacyChecksum);

  // Backward compatibility 2: omitted pair.field and explicit field: "headline" share placements.
  const implicitSync = comparison({ db, pair: legacyPair });
  const moved = await implicitSync(() => ({ ...user, name: "Mira" }), { id: "opt-a", version: null, x: 77, y: -15 });
  const explicitSync = comparison({ db, pair: { ...legacyPair, field: "headline" } });
  const reopened = await explicitSync(() => ({ ...user, name: "Mira" }));
  assert.equal(reopened.cards[0].x, 77);
  assert.equal(reopened.cards[0].y, -15);
  assert.equal(reopened.cards[0].version, moved.cards[0].version);
});
