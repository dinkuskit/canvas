import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { RevisionRepository } from "emdash";
import { canvas } from "../src/index.js";
import { store } from "./helpers/store.js";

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
      _type: "home_opener",
      _version: 1,
      _key: "store-home-opener",
      eyebrow: "Featured",
      headline: "Welcome home",
      deck: "Simple goods chosen carefully for everyday spaces.",
    },
    {
      _type: "query_card",
      _version: 1,
      _key: "featured-grid",
      heading: "Popular picks",
    },
    {
      _type: "collapsible_section",
      _version: 1,
      _key: "faq-section",
      heading: "Shipping details",
    },
    {
      _type: "spec_table",
      _version: 1,
      _key: "product-specs",
      heading: "Dimensions and care",
    },
  ];
}

async function seedMixed(t, customDb) {
  const ctx = await store(t, customDb);
  const { db, pages, page, user } = ctx;
  const revisions = new RevisionRepository(db);
  const layout = mixedLayout();
  const nextData = { ...page.data, layout };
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
  const freshPage = await pages.findById("pages", page.id);
  const make = (overrides = {}) => canvas({
    db,
    storeId: "demo",
    entryId: page.id,
    coEditing: false,
    actor: () => user,
    ...overrides,
  });
  return { ...ctx, page: freshPage, layout, revisions, make };
}

test("defaults, field limits, cross-field isolation, and alias handling across all section blocks", async t => {
  const { page, revisions, make } = await seedMixed(t);

  // Default field omission: hero -> headline, section blocks -> heading.
  assert.equal((await make({ blockKey: "hero-main" }).open()).field, "headline");
  assert.equal((await make({ blockKey: "featured-grid" }).open()).field, "heading");
  assert.equal((await make({ blockKey: "faq-section" }).open()).field, "heading");
  assert.equal((await make({ blockKey: "product-specs" }).open()).field, "heading");

  // Unsupported field/block combinations fail closed.
  await assert.rejects(make({ blockKey: "hero-main", field: "heading" }).open(), /unavailable/);
  await assert.rejects(make({ blockKey: "featured-grid", field: "eyebrow" }).open(), /unavailable/);
  await assert.rejects(make({ blockKey: "faq-section", field: "deck" }).open(), /unavailable/);
  await assert.rejects(make({ blockKey: "product-specs", field: "headline" }).open(), /unavailable/);
  await assert.rejects(make({ blockKey: "hero-main", field: "__proto__" }).open(), /unavailable/);
  // Keyless access still only resolves store-home-opener headline (or explicit hero field on that key).
  assert.equal((await make().open()).blockKey, "store-home-opener");
  assert.equal((await make().open()).field, "headline");

  // Field length limits enforced per field contract.
  const eyebrowPort = make({ blockKey: "hero-main", field: "eyebrow" });
  const eyebrowView = await eyebrowPort.open();
  await assert.rejects(eyebrowPort.review(eyebrowView.base, "x".repeat(81)), /Enter a new eyebrow of up to 80 characters\./);
  const deckPort = make({ blockKey: "hero-main", field: "deck" });
  const deckView = await deckPort.open();
  await assert.rejects(deckPort.review(deckView.base, "x".repeat(321)), /Enter a new deck of up to 320 characters\./);
  const headingPort = make({ blockKey: "featured-grid", field: "heading" });
  const headingView = await headingPort.open();
  await assert.rejects(headingPort.review(headingView.base, "x".repeat(161)), /Enter a new heading of up to 160 characters\./);

  // Legacy store-home-opener target omitting blockType/blockVersion must NOT authorize eyebrow/deck.
  const legacyEyebrowPort = make({
    field: "eyebrow",
    resolveOption: async () => {
      const v = await make({ field: "eyebrow" }).open();
      return {
        id: "opt-leg", by: "Designer", label: "Legacy attempt", value: "Updated eyebrow",
        target: { design: v.resource, base: v.base, blockKey: "store-home-opener", field: "eyebrow", before: v.value },
      };
    },
  });
  await assert.rejects(
    legacyEyebrowPort.reviewOption((await legacyEyebrowPort.open()).base, "opt-leg"),
    /Option changed/
  );

  // Review from one field cannot be saved through another field's editor port.
  const eyebrowReview = await eyebrowPort.review(eyebrowView.base, "Spring drop");
  await assert.rejects(make({ blockKey: "hero-main", field: "headline" }).save(eyebrowReview), /Page changed/);

  // Saving eyebrow, deck (>160 chars), and all three section headings updates only the targeted field.
  const longDeck = "Crafted for daily errands and long weekends alike. ".repeat(5).trim();
  assert.ok(longDeck.length > 160 && longDeck.length <= 320);
  let lastData = (await revisions.findById(page.liveRevisionId)).data;
  const edits = [
    { blockKey: "hero-main", field: "eyebrow", next: "Spring drop", index: 0, prop: "eyebrow" },
    { blockKey: "hero-main", field: "deck", next: longDeck, index: 0, prop: "deck" },
    { blockKey: "featured-grid", field: "heading", next: "Customer favorites", index: 2, prop: "heading" },
    { blockKey: "faq-section", field: "heading", next: "Care and delivery", index: 3, prop: "heading" },
    { blockKey: "product-specs", field: "heading", next: "Materials and sizing", index: 4, prop: "heading" },
  ];
  for (const edit of edits) {
    const port = make({ blockKey: edit.blockKey, field: edit.field });
    const v = await port.open();
    assert.equal(v.value, lastData.layout[edit.index][edit.prop]);
    assert.equal(v.headline, v.value);
    const saved = await port.save(await port.review(v.base, edit.next));
    const revData = (await revisions.findById(saved.revision)).data;
    const expected = structuredClone(lastData);
    expected.layout[edit.index][edit.prop] = edit.next;
    assert.deepEqual(revData, expected);
    lastData = revData;
  }

  // resolveOption accepts value, text, or headline alias and rejects conflicting aliases.
  const specPort = make({
    blockKey: "product-specs",
    resolveOption: async id => {
      const v = await make({ blockKey: "product-specs" }).open();
      const target = {
        design: v.resource, base: v.base, blockKey: v.blockKey, blockType: v.blockType,
        blockVersion: v.blockVersion, field: "heading", before: v.value,
      };
      if (id === "opt-value") return { id, by: "Mira", label: "Value alias", value: "Full specifications", target };
      if (id === "opt-text") return { id, by: "Jon", label: "Text alias", text: "Quick reference", target };
      if (id === "opt-conflict") return { id, by: "Bad", label: "Mismatch", value: "One", headline: "Two", target };
      return null;
    },
  });
  const specView = await specPort.open();
  await assert.rejects(specPort.reviewOption(specView.base, "opt-conflict"), /unavailable/);
  const textReview = await specPort.reviewOption(specView.base, "opt-text");
  assert.equal(textReview.headline, "Quick reference");
  await specPort.save(textReview);
  assert.equal((await specPort.open()).value, "Quick reference");

  const valueView = await specPort.open();
  const valueReview = await specPort.reviewOption(valueView.base, "opt-value");
  assert.equal(valueReview.headline, "Full specifications");
  await specPort.save(valueReview);
  assert.equal((await specPort.open()).value, "Full specifications");
});

test("mountEditor edits store_hero eyebrow/deck and section headings via data-canvas-block/field on desktop and mobile", async t => {
  const { page, revisions, make } = await seedMixed(t);
  const editorSrc = await readFile("src/editor.js", "utf8");
  const editorCss = await readFile("src/editor.css", "utf8");
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function runViewport(width, height, isMobile, blockKey, field, expectedTag, nextValue) {
    const port = make({ blockKey, field });
    const context = await browser.newContext({ viewport: { width, height }, isMobile, hasTouch: isMobile });
    t.after(() => context.close());
    const tab = await context.newPage();
    tab.setDefaultTimeout(5000);
    await tab.route("**/*", route => route.abort());
    await tab.exposeFunction("canvasOpen", ref => port.open(ref));
    await tab.exposeFunction("canvasReview", (base, value) => port.review(base, value));
    await tab.exposeFunction("canvasSave", pending => port.save(pending));
    await tab.exposeFunction("canvasOutcome", id => port.outcome(id));
    const current = (await revisions.findById((await port.open()).resource.revision)).data.layout;
    const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <div id="root">
        <section data-canvas-block="hero-main">
          <p data-canvas-field="eyebrow">${current[0].eyebrow}</p>
          <h1 data-canvas-field="headline">${current[0].headline}</h1>
          <p data-canvas-field="deck">${current[0].deck}</p>
        </section>
        <section data-canvas-block="featured-grid">
          <h2 data-canvas-field="heading">${current[2].heading}</h2>
        </section>
        <section data-canvas-block="faq-section">
          <summary data-canvas-field="heading">${current[3].heading}</summary>
        </section>
        <section data-canvas-block="product-specs">
          <h2 data-canvas-field="heading">${current[4].heading}</h2>
        </section>
      </div>`;
    await tab.setContent(html);
    await tab.addStyleTag({ content: editorCss });
    await tab.addScriptTag({
      type: "module",
      content: `${editorSrc}
        mountEditor(document.querySelector("#root"), {
          open: canvasOpen,
          review: canvasReview,
          save: canvasSave,
          outcome: canvasOutcome,
        });`,
    });
    const control = tab.locator(`[data-canvas-block="${blockKey}"] [data-canvas-field="${field}"] button.canvas-headline`);
    await control.click();
    const input = tab.locator(`.canvas-panel form ${expectedTag}`);
    await input.waitFor();
    await input.fill(nextValue);
    await tab.getByRole("button", { name: "Preview", exact: true }).click();
    await tab.getByRole("button", { name: "Save draft", exact: true }).click();
    await tab.getByText("Draft saved · Your live page is unchanged", { exact: true }).waitFor();
    assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const updated = await port.open();
    assert.equal(updated.value, nextValue);
  }

  await runViewport(390, 844, true, "hero-main", "eyebrow", "input", "Autumn drop");
  await runViewport(1366, 900, false, "hero-main", "deck", "textarea", "Updated deck copy for testing multiline field support cleanly.");
  await runViewport(390, 844, true, "faq-section", "heading", "input", "Returns and shipping");
  await runViewport(1366, 900, false, "product-specs", "heading", "input", "Technical specifications");

  // Confirm live revision remains completely untouched.
  const latest = await revisions.findById(page.liveRevisionId);
  assert.equal(latest.data.layout[0].eyebrow, "New season");
  assert.equal(latest.data.layout[3].heading, "Shipping details");
  assert.equal(latest.data.layout[4].heading, "Dimensions and care");
});
